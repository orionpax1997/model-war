/**
 * 合成一帧。两套坐标系叠在一起:
 *
 * 1. **逻辑像素**(960×540):战场与浅溪画在这里,再 2× 最近邻放大到成片。像素边缘因此永远对齐。
 * 2. **成片像素**(1920×1080):展位、立绘、数据牌、文字直接画在这层。文字若也先画小再放大,
 *    字号翻倍、笔画变糊。
 *
 * 顺序即遮挡关系:浅溪 → 战场底板 → 战场动态 → 2× 放大 → 开场暗罩 → 展位/开场。
 *
 * 暗罩画在**放大之后、展位之前**:它只压暗战场,不压暗人物——开场时四个人必须从第一帧
 * 就看得清,被压暗的只是背景。
 */

import { createCanvas, GlobalFonts, type Canvas } from "@napi-rs/canvas";
import type { MapDefinition, ReplayResultLine } from "@model-war/replay";

import {
  boundsOf,
  createBackdrop,
  drawBattlefield,
  creekArt,
  ARENA_W,
  FRAME_H,
  FRAME_W,
  LOGIC_H,
  LOGIC_W,
  SIDE,
  type Battlefield,
} from "./battlefield.js";
import { paintBattleFx, paintResultWorkers } from "./battle-fx-draw.js";
import type { FilmMotion, FxPlan } from "./battle-fx-layer.js";
import type { MotionFacing, MotionFrame } from "./motion.js";
import { loadPack, type Pack } from "./pixel-assets.js";
import type { FrameView, SeatView } from "./replay-frame.js";
import { drawResult } from "./result-screen.js";
import { RESULT_FRAMES } from "./timeline.js";
import {
  boothsOf,
  drawOpening,
  drawSettled,
  loadStage,
  openingVeil,
  settledStateOf,
  type Booth,
  type CombatPlan,
  type EliminationPlan,
  type Portrait,
  type StageAssets,
} from "./watch-screen.js";
import { FONT_FAMILY } from "./watch-style.js";

export { FONT_FAMILY, FRAME_HEIGHT, FRAME_WIDTH } from "./watch-style.js";

const REGISTERED = { done: false };

export const registerFont = (fontPath: string): void => {
  if (REGISTERED.done) return;
  REGISTERED.done = true;
  try {
    if (GlobalFonts.registerFromPath(fontPath, FONT_FAMILY) === null) {
      process.stderr.write(`modelwar render: 无法注册字体 ${fontPath},将使用系统字体\n`);
    }
  } catch (cause) {
    process.stderr.write(`modelwar render: 无法注册字体 ${fontPath}: ${String(cause)}\n`);
  }
};

/** 已装载的一局:逻辑画布、成片画布、地图、素材包、座位表、开场素材。每局建一次。 */
export type Surface = Battlefield & {
  /** 成片画布(1920×1080)。 */
  readonly frame: Canvas;
  readonly frameCtx: ReturnType<Canvas["getContext"]>;
  readonly backdrop: Canvas;
  readonly creekLeft: Canvas | undefined;
  readonly creekRight: Canvas | undefined;
  readonly booths: readonly Booth[];
  readonly portraits: ReadonlyMap<number, Portrait>;
  readonly stage: StageAssets | undefined;
  /**
   * 出局时间表:座位 → 已经出局了几帧。装载一局时算一次(它读帧序列与 `alive`)。
   * 没传时每个座位都按在场画——单帧绘图与截图对比因此仍然只吃「战场 + 展位」。
   */
  readonly eliminations?: EliminationPlan;
  /**
   * 累计战绩计划(K/D):装载一局时预计算(它读整局 ticks 的死亡事件)。
   * 没传时数据牌战绩退化成 `0/0`——单帧绘图与截图对比因此仍然只吃「战场 + 展位」。
   */
  readonly combat?: CombatPlan;
  /** 开场顶部横幅的赛季名(如「S1 赛季」);缺省不画。 */
  readonly seasonLabel?: string;
  /** 横幅副标题(如「15 模型 · 5460 局」);缺省只有标题一行。 */
  readonly seasonNote?: string;
  veil?: Canvas;
};

/** 素材包缺图时立绘位是空的,展位与数据牌照常补上——换图不改布局。 */
export const createSurface = (
  map: MapDefinition,
  seats: readonly SeatView[],
  pack?: Pack,
  portraits: ReadonlyMap<number, Portrait> = new Map(),
  stage?: StageAssets,
  eliminations?: EliminationPlan,
  combat?: CombatPlan,
  seasonLabel?: string,
  seasonNote?: string,
): Surface => {
  const loaded = pack ?? loadPack();
  const canvas = createCanvas(LOGIC_W, LOGIC_H);
  const base: Battlefield = {
    ctx: canvas.getContext("2d"),
    canvas,
    map,
    pack: loaded,
    seats,
    cellW: ARENA_W / map.size,
    cellH: LOGIC_H / map.size,
    boundX: boundsOf(map.size, ARENA_W),
    boundY: boundsOf(map.size, LOGIC_H),
  };
  const frame = createCanvas(FRAME_W, FRAME_H);
  const backdrop = createBackdrop(base);
  return {
    ...base,
    frame,
    frameCtx: frame.getContext("2d"),
    backdrop,
    // 两侧浅溪是素材贴图,装载一次、逐帧贴图。
    creekLeft: creekArt(base).left,
    creekRight: creekArt(base).right,
    booths: boothsOf(seats),
    portraits,
    stage,
    ...(eliminations === undefined ? {} : { eliminations }),
    ...(combat === undefined ? {} : { combat }),
    ...(seasonLabel === undefined ? {} : { seasonLabel }),
    ...(seasonNote === undefined ? {} : { seasonNote }),
  };
};

/** 装载开场素材。包目录与 `pack.json` 同层;缺 `stage.json` 时开场退化为无立绘版。 */
export const stageOf = (pack: Pack): StageAssets | undefined => {
  try {
    return loadStage(pack.dir);
  } catch {
    return undefined;
  }
};

export const encodePng = (surface: Surface): Buffer =>
  surface.frame.toBuffer("image/png", { compressionLevel: 1 });

/**
 * 成片阶段。`opening` 画亮相与归位,`battle` 画稳态战场与展位,`result` 画结算画面
 * (左栏颁奖 + 终局战场,另一块画面,不是战斗帧加叠层)。
 */
export type Pace = "opening" | "battle" | "result";

export type Paint = {
  readonly view: FrameView;
  readonly frameCount: number;
  readonly result: ReplayResultLine | undefined;
  readonly maxHpOf: (type: string) => number;
  readonly captureTicks: number;
  readonly stage?: Pace;
  /** 开场暗罩不透明度(0 = 战场完全显清,>0 = 压暗)。只在 `opening` 阶段生效。 */
  readonly veil?: number;
  /** 开场归位进度(0 = 四角亮相,1 = 就位)。战斗帧不填,等同 1。 */
  readonly showcase?: number;
  /**
   * 战场动效计划。缺省时不画动效层——单帧绘图与截图对比因此仍然只吃「战场 + 展位」。
   */
  readonly fx?: FxPlan;
  /**
   * 这一帧的行进插值:单位 id → 画在哪。缺省时每个单位都定格在自己的格子上,
   * 单帧绘图与截图对比因此仍然能复现「回放那一格」的画面。
   */
  readonly motion?: MotionFrame | undefined;
  /**
   * 这一帧静止单位的朝向(由 `motion.ts` 的 `MotionPlan.facingOf` 给)。
   *
   * 与 `motion` 分开是因为它们回答两件事:`motion` 说「正在走、走成什么样」,这一份说
   * 「没在走,但脸朝哪边」。合成一份就得给每个静止单位也编一个位置条目。
   */
  readonly facing?: MotionFacing | undefined;
  /**
   * 与 `motion` 同一帧、同一份计划,只是已换成成片坐标:动效层(农民剪影与血条)画在那层。
   * 两处必须由同一次换算得出,否则剪影与战场层的人会差一像素。
   */
  readonly fxMotion?: FilmMotion;
  /**
   * 战场层不画农民。动效层会用农夫剪影(空手/抬镐/端篮)重画它们,同一个人不能出现两次。
   * 只在带动效层时打开。
   */
  readonly skipWorkers?: boolean;
};

export const shortModelName = (model: string): string => model.replace(/v\d+.*$/, "").slice(0, 14);

/** 画一帧。顺序见文件头。 */
export const paintFrame = (
  surface: Surface,
  paint: Paint,
  mode: string,
  replayPath: string,
): void => {
  void mode;
  void replayPath;
  const ctx = surface.ctx;
  ctx.clearRect(0, 0, LOGIC_W, LOGIC_H);
  ctx.imageSmoothingEnabled = false;

  // 结算帧的战场层不画农民:农民由动效层手绘的那一套重画(见下 `paintResultWorkers`)。
  // 素材包里没有农民贴图,所以他要是落到 `paintArt` 上就会变成另一种人。
  const resultStage = paint.stage === "result" && paint.result !== undefined;
  const fieldPaint: Paint = resultStage ? { ...paint, skipWorkers: true } : paint;

  // 战场底板只覆盖中央区;两侧留给浅溪。
  ctx.save();
  ctx.translate(SIDE, 0);
  ctx.drawImage(surface.backdrop, 0, 0);
  drawBattlefield(surface, fieldPaint);
  ctx.restore();

  // 结算帧到此为止:成片帧是另一块画面(整幅覆盖),浅溪、占点弧与展位都不属于它。
  // 逻辑画布只用来提供「终局战场」那张图,缩放着贴进结算页的地图框。
  if (resultStage && paint.result !== undefined) {
    const fxFrame = paint.fx?.frameOf(paint.view.index);
    const drawn = drawResult({
      ctx: surface.frameCtx,
      stage: surface.stage,
      backdrop: surface.pack.art("resultBackdrop"),
      map: surface.canvas,
      mapName: surface.map.name,
      endTick: paint.view.tick.tick,
      result: paint.result,
      seats: surface.seats,
      // 结算段就是帧序列的尾 `RESULT_FRAMES` 帧:画内进度由它算,不另外传一份。
      at: paint.view.index - (paint.frameCount - RESULT_FRAMES),
      ...(paint.fx === undefined || fxFrame === undefined
        ? {}
        : {
            paintWorkers: (box) => {
              paintResultWorkers(surface.frameCtx, fxFrame, {
                colors: paint.fx!.colors,
                box,
                ...(paint.fxMotion === undefined ? {} : { motion: paint.fxMotion }),
              });
            },
          }),
    });
    if (drawn) return;
  }

  // 2× 放大到成片。之后一切都在成片坐标里画。
  const frame = surface.frameCtx;
  frame.imageSmoothingEnabled = false;
  frame.drawImage(surface.canvas, 0, 0, FRAME_W, FRAME_H);

  // 浅溪是**成片尺寸**的烘焙贴图,直接画在成片层,与战场边缘相接。
  // 它们的宽度已经是 206 输出像素,不能再走逻辑层二次放大。
  if (surface.creekLeft !== undefined) frame.drawImage(surface.creekLeft, 0, 0);
  if (surface.creekRight !== undefined) {
    frame.drawImage(surface.creekRight, FRAME_W - surface.creekRight.width, 0);
  }

  // 动效层在成片坐标里画(格点已投影成片),所以放在放大之后、展位之前。
  // 它只存在于战斗帧:开场帧与结算停留帧不重播别人的受击。
  const fx = paint.fx?.frameOf(paint.view.index);
  if (paint.fx !== undefined && fx !== undefined) {
    paintBattleFx(frame, fx, {
      captureTicks: paint.captureTicks,
      maxHp: paint.maxHpOf,
      colors: paint.fx.colors,
      artOf: paint.fx.artOf,
      ...(paint.fxMotion === undefined ? {} : { motion: paint.fxMotion }),
    });
  }

  if (paint.stage === "opening") {
    const strength = paint.veil ?? 0;
    if (strength > 0) {
      const veil = surface.veil ?? (surface.veil = openingVeil(surface.seats));
      frame.save();
      frame.globalAlpha = strength;
      frame.drawImage(veil, 0, 0);
      frame.restore();
    }
    drawOpening(
      frame,
      surface.stage,
      surface.seats,
      paint.view.tick,
      surface.portraits,
      paint.view.timeSec,
      surface.combat,
      surface.seasonLabel,
      surface.seasonNote,
    );
  } else {
    for (const booth of surface.booths) {
      const seat = surface.seats.find((candidate) => candidate.seat === booth.seat);
      if (seat === undefined) continue;
      // 判据只有一条:`tick.players[seat].alive`。它由 `settledStateOf` 读,
      // 这里只负责把「出局了几帧」递进去——数事件或数单位都会把 economy-dead 误判成淘汰。
      drawSettled(
        frame,
        surface.stage,
        seat,
        booth,
        paint.view.tick,
        surface.portraits.get(booth.seat),
        settledStateOf(
          paint.view.tick,
          booth.seat,
          surface.eliminations?.ageOf(paint.view.index, booth.seat) ?? 0,
        ),
        surface.combat,
      );
    }
  }
};

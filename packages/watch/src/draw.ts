/**
 * 一帧 → 一张 1920×1080 画面。
 *
 * ── 画的是什么,以及为什么是这些 ──
 *
 * 验收只有两条:**终局一眼能定胜负**、**中段战斗咬得住**。能同时满足这两条的最少元素是:
 * 地形(墙)、四色单位(带血条)、点位(基地/资源点、占领进度、产线)、领地底色、
 * 以及左右两块 HUD(四座资源与存活、终局名次)。缺哪一样都有具体症状,所以每一样都留着:
 *
 * - 高对比底色(`#2e353d` 平原 / `#5d6673` 墙):更暗的底(试过 `#1d2126`)整片糊在一起;
 * - 领地底色(点位周围约 4×4 格的座色 20%):「谁在赢」从「数色块」变成一眼可辨,
 *   而再高的不透明度会盖住地形与单位;
 * - 单位半径按兵种、头顶 5px 血条:单位密集的局面(70+ 同屏)仍分得清兵种与残血。
 *
 * 这些是**视觉取值**,不是规则参数:改它们只影响观感,不影响任何结算。
 *
 * ── 这里是唯一会用浮点的地方 ──
 *
 * 引擎禁浮点(结算确定性),而绘图不是结算:格宽 `mapSize / size` 必然是小数。所以浮点
 * **只允许出现在本文件与 `render.ts` 的进度换算里**,`timeline`/`manifest` 那两层保持整数语义。
 */

import { createCanvas, GlobalFonts, type SKRSContext2D } from "@napi-rs/canvas";

import type { MapDefinition, ReplayResultLine } from "@model-war/replay";

import { colorOfSeat, type FrameView } from "./replay-frame.js";

/** 画面尺寸。ticket 定的是 1080p,不随回放变化。 */
export const FRAME_WIDTH = 1920;
export const FRAME_HEIGHT = 1080;

/** 左右 HUD 的宽度。地图吃掉中间那一块。 */
const HUD_LEFT = 260;
const HUD_RIGHT = 260;

/** 配色。语义见文件头;取值的理由见原型 findings,不在代码里再论证一遍。 */
const COLOR_PAGE = "#23282e";
const COLOR_PLAIN = "#2e353d";
const COLOR_WALL = "#5d6673";
const COLOR_GRID = "rgba(255, 255, 255, 0.05)";
const COLOR_TEXT = "#ffffff";
const COLOR_TEXT_DIM = "#bbbbbb";
const COLOR_TEXT_FAINT = "#667788";
const COLOR_FINAL = "#f1c40f";

/**
 * 领地底色的透明度。`33` 是 20%:再低看不见「谁在赢」,再高就盖住了地形与单位。
 * ASS 之外的十六进制色这里是 `#rrggbbaa` 形态(`@napi-rs/canvas` 认 CSS 颜色)。
 */
const TERRITORY_ALPHA = "33";

/** 兵种 → 绘制半径(px)。worker 最小、melee 最大,与 HP 阶梯一致,肉眼可按大小分辨兵种。 */
const UNIT_RADIUS: Readonly<Record<string, number>> = {
  worker: 6,
  ranged: 8,
  cavalry: 9,
  melee: 10,
};

/** 单位血条高度(px)。原型里 5px 在 1080p 下够读。 */
const HP_BAR_HEIGHT = 5;

/** 字体名。显式注册过一次家族名,`Fontname` 就不依赖 fontconfig 的猜。 */
export const FONT_FAMILY = "Noto Sans CJK SC";

/**
 * 注册中文字体。**只做一次**:重复注册会累积家族,而字体解析变慢对逐帧绘制是实数。
 *
 * 字体缺失时**不抛错也不静默**:写一行提示,画面里中文会变方块——这条必须在跑的时候看得见,
 * 否则「中文渲染正常」会变成一条没人复核的假设。
 */
const REGISTERED = { done: false };

export const registerFont = (fontPath: string): void => {
  if (REGISTERED.done) {
    return;
  }
  REGISTERED.done = true;
  try {
    GlobalFonts.registerFromPath(fontPath, FONT_FAMILY);
  } catch (cause) {
    process.stderr.write(
      `modelwar render: 中文字体 ${fontPath} 注册失败(${
        cause instanceof Error ? cause.message : String(cause)
      }),画面里的中文可能渲染成方块\n`,
    );
  }
};

/** 一张画布 + 它的上下文,以及地图的几何。逐帧复用同一份,避免每帧重建画布。 */
export type Surface = {
  readonly ctx: SKRSContext2D;
  readonly map: MapDefinition;
  /** 地图那一块的正方形边长(px),以及左上角原点。 */
  readonly mapSize: number;
  readonly originX: number;
  readonly originY: number;
  readonly cell: number;
};

export const createSurface = (map: MapDefinition): Surface => {
  const canvas = createCanvas(FRAME_WIDTH, FRAME_HEIGHT);
  const ctx = canvas.getContext("2d");
  const mapSize = FRAME_WIDTH - HUD_LEFT - HUD_RIGHT;
  return {
    ctx,
    map,
    mapSize,
    originX: HUD_LEFT,
    originY: (FRAME_HEIGHT - mapSize) / 2,
    cell: mapSize / map.size,
  };
};

/** 画布 → PNG 字节。压缩档位与行过滤器取 Chromium 的 preset(实测 12ms/帧,默认档 78ms/帧)。 */
export const encodePng = (surface: Surface): Buffer => {
  const canvas = surface.ctx.canvas;
  return canvas.toBuffer("image/png", { compressionLevel: 1 });
};

/**
 * 一帧要画的一切,除地形与几何之外。
 *
 * - `result` 缺失时终局那几栏画「进行中」,不编造名次;
 * - `maxHpOf` / `captureTicks` 是**规则参数**,由装载期从 `rulesets/<版本>.json` 灌入
 *   (理由见 `rules.ts` 文件头),本文件不写死任何数值。
 */
export type Paint = {
  readonly view: FrameView;
  readonly frameCount: number;
  readonly result: ReplayResultLine | undefined;
  readonly maxHpOf: (type: string) => number;
  readonly captureTicks: number;
};

/** 座位短名:HUD 只有 260px 宽,模型名必须截短,但截断方式要稳定。 */
export const shortModelName = (model: string): string => model.replace(/v\d+.*$/, "").slice(0, 14);

const toPixel = (
  surface: Surface,
  x: number,
  y: number,
): { readonly cx: number; readonly cy: number } => ({
  cx: surface.originX + x * surface.cell + surface.cell / 2,
  cy: surface.originY + y * surface.cell + surface.cell / 2,
});

/** 地形与网格:只与地图有关,每帧都画(画布是复用的,不清屏会叠影)。 */
const drawTerrain = (surface: Surface): void => {
  const { ctx, map, cell, mapSize, originX, originY } = surface;
  ctx.fillStyle = COLOR_PAGE;
  ctx.fillRect(0, 0, FRAME_WIDTH, FRAME_HEIGHT);
  ctx.fillStyle = COLOR_PLAIN;
  ctx.fillRect(originX, originY, mapSize, mapSize);

  ctx.fillStyle = COLOR_WALL;
  map.terrain.forEach((row, y) => {
    for (let x = 0; x < row.length; x += 1) {
      if (row[x] === "#") {
        ctx.fillRect(
          originX + x * cell,
          originY + y * cell,
          Math.ceil(cell) + 1,
          Math.ceil(cell) + 1,
        );
      }
    }
  });

  ctx.strokeStyle = COLOR_GRID;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let gx = 1; gx < map.size; gx += 1) {
    ctx.moveTo(originX + gx * cell, originY);
    ctx.lineTo(originX + gx * cell, originY + mapSize);
  }
  for (let gy = 1; gy < map.size; gy += 1) {
    ctx.moveTo(originX, originY + gy * cell);
    ctx.lineTo(originX + mapSize, originY + gy * cell);
  }
  ctx.stroke();
};

/**
 * 领地底色:以点位为中心的半透明方块。
 *
 * 原型里这是「Voronoi 近似」——一个点位的势力范围画成它周围约 4×4 格。它不是规则意义上的
 * 领土分(领土分以回放 `result.territoryScores` 为准),只是「谁点了哪片」的可视化。
 * 画面上不写成领土分,避免两个数混成一个。
 */
const drawTerritory = (surface: Surface, view: FrameView): void => {
  const { ctx, cell } = surface;
  for (const site of view.tick.sites) {
    if (site.owner < 0) {
      continue;
    }
    const { cx, cy } = toPixel(surface, site.x, site.y);
    ctx.fillStyle = `${colorOfSeat(site.owner)}${TERRITORY_ALPHA}`;
    ctx.fillRect(cx - cell * 2, cy - cell * 2, cell * 4, cell * 4);
  }
};

/** 点位:基地大方块 + 白边、资源点小方块、占领进度弧、产线倒计时数字。 */
const drawSites = (surface: Surface, view: FrameView, captureTicks: number): void => {
  const { ctx, cell } = surface;
  for (const site of view.tick.sites) {
    const { cx, cy } = toPixel(surface, site.x, site.y);
    const isBase = site.kind === "base";
    const radius = isBase ? cell * 0.75 : cell * 0.5;
    ctx.fillStyle = colorOfSeat(site.owner);
    ctx.beginPath();
    ctx.roundRect(cx - radius, cy - radius, radius * 2, radius * 2, 3);
    ctx.fill();
    if (isBase) {
      ctx.strokeStyle = COLOR_TEXT;
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    if (site.progress > 0 && site.progressOwner >= 0) {
      const fraction = Math.min(1, site.progress / captureTicks);
      ctx.strokeStyle = COLOR_TEXT;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(cx, cy, radius + 5, -Math.PI / 2, -Math.PI / 2 + fraction * Math.PI * 2);
      ctx.stroke();
    }
    if (site.producing !== null) {
      ctx.fillStyle = COLOR_TEXT;
      ctx.font = `11px "${FONT_FAMILY}"`;
      ctx.textAlign = "center";
      ctx.fillText(String(site.producing.remainingTicks), cx, cy - radius - 6);
    }
  }
};

/** 单位:底白圈 + 座色圆 + 头顶血条(比例按血条颜色分档:绿/黄/红)。 */
const drawUnits = (surface: Surface, view: FrameView, maxHp: (type: string) => number): void => {
  const { ctx } = surface;
  for (const unit of view.tick.units) {
    const { cx, cy } = toPixel(surface, unit.x, unit.y);
    const radius = UNIT_RADIUS[unit.type] ?? 7;
    ctx.fillStyle = COLOR_TEXT;
    ctx.beginPath();
    ctx.arc(cx, cy, radius + 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = colorOfSeat(unit.owner);
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fill();

    const fraction = Math.max(0, Math.min(1, unit.hp / Math.max(1, maxHp(unit.type))));
    ctx.fillStyle = "#000000";
    ctx.fillRect(cx - radius, cy - radius - 10, radius * 2, HP_BAR_HEIGHT);
    ctx.fillStyle = fraction > 0.5 ? "#2ecc71" : fraction > 0.25 ? "#f1c40f" : "#e74c3c";
    ctx.fillRect(cx - radius, cy - radius - 10, radius * 2 * fraction, HP_BAR_HEIGHT);
  }
};

/** 左 HUD:`tick` / 单位数 / 事件累计 + 四座(色块、短名、资源、存活、终局名次)。 */
const drawLeftHud = (surface: Surface, paint: Paint): void => {
  const { ctx } = surface;
  const { view, result } = paint;
  ctx.textAlign = "left";
  ctx.fillStyle = COLOR_TEXT;
  ctx.font = `bold 26px "${FONT_FAMILY}"`;
  ctx.fillText(`tick ${String(view.tick.tick)}`, 20, 44);
  ctx.font = `17px "${FONT_FAMILY}"`;
  ctx.fillStyle = COLOR_TEXT_DIM;
  ctx.fillText(
    `单位 ${String(view.tick.units.length)} · 帧 ${String(view.index + 1)}/${String(paint.frameCount)}`,
    20,
    62,
  );

  view.seats.forEach((seat, at) => {
    const y = 110 + at * 86;
    const player = view.tick.players.find((candidate) => candidate.index === seat.seat);
    ctx.fillStyle = seat.color;
    ctx.fillRect(20, y - 20, 16, 16);
    ctx.fillStyle = COLOR_TEXT;
    ctx.font = `bold 19px "${FONT_FAMILY}"`;
    ctx.fillText(shortModelName(seat.model), 46, y - 6);
    ctx.font = `15px "${FONT_FAMILY}"`;
    ctx.fillStyle = player?.alive === true ? COLOR_TEXT_DIM : "#777777";
    ctx.fillText(
      `资源 ${String(player?.resources ?? 0)} · ${player?.alive === true ? "存活" : "已淘汰"}`,
      46,
      y + 16,
    );
    if (result !== undefined) {
      ctx.fillStyle = COLOR_FINAL;
      ctx.font = `bold 15px "${FONT_FAMILY}"`;
      ctx.fillText(
        `名次 #${String(result.rankings[seat.seat] ?? 0)} · ${String(result.territoryScores[seat.seat] ?? 0)}分`,
        46,
        y + 36,
      );
    }
  });
};

/** 右 HUD:本帧事件 + 终局名次表。终局未到时显示「进行中」,不预填。 */
const drawRightHud = (surface: Surface, paint: Paint): void => {
  const { ctx, originX, mapSize } = surface;
  const { view, result } = paint;
  const left = originX + mapSize + 30;
  ctx.textAlign = "left";
  ctx.fillStyle = COLOR_TEXT;
  ctx.font = `bold 16px "${FONT_FAMILY}"`;
  ctx.fillText("事件", left, 40);

  const events =
    view.tick.events.map((event) => `${event.kind} #${String(event.subjectId)}`).join("  ") || "—";
  ctx.font = `13px "${FONT_FAMILY}"`;
  ctx.fillStyle = COLOR_TEXT_DIM;
  ctx.fillText(events.slice(0, 60), left, 62);

  if (result === undefined) {
    ctx.fillStyle = COLOR_FINAL;
    ctx.font = `bold 15px "${FONT_FAMILY}"`;
    ctx.fillText("终局:进行中", left, 120);
    return;
  }
  ctx.fillStyle = COLOR_FINAL;
  ctx.font = `bold 15px "${FONT_FAMILY}"`;
  ctx.fillText(`终局: ${result.reason}`, left, 120);
  ctx.fillStyle = COLOR_TEXT_DIM;
  ctx.font = `13px "${FONT_FAMILY}"`;
  view.seats.forEach((seat, at) => {
    ctx.fillText(
      `${shortModelName(seat.model)} #${String(result.rankings[seat.seat] ?? 0)}`,
      left,
      144 + at * 20,
    );
  });
};

/** 页脚:地图名 / 时间映射 / 回放来源。取值为画面自证,不是装饰。 */
const drawFooter = (surface: Surface, mode: string, replayPath: string): void => {
  const { ctx } = surface;
  ctx.fillStyle = COLOR_TEXT_FAINT;
  ctx.font = `12px "${FONT_FAMILY}"`;
  ctx.textAlign = "left";
  ctx.fillText(
    `${surface.map.name} · ${mode} · 回放 ${replayPath.split("/").slice(-2).join("/")}`,
    20,
    FRAME_HEIGHT - 16,
  );
};

/**
 * 画一帧。全部绘制都是**确定性**的:输入只有(回放行, 地图, 样式常量),
 * 没有时钟、随机数、字体协商以外的外部状态。
 */
export const paintFrame = (
  surface: Surface,
  paint: Paint,
  mode: string,
  replayPath: string,
): void => {
  drawTerrain(surface);
  drawTerritory(surface, paint.view);
  drawSites(surface, paint.view, paint.captureTicks);
  drawUnits(surface, paint.view, paint.maxHpOf);
  drawLeftHud(surface, paint);
  drawRightHud(surface, paint);
  drawFooter(surface, mode, replayPath);
};

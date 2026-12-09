/**
 * 结算画面:片尾 3 秒把「最后一帧静止不动」换成一张结果页 —— 左栏颁奖(胜者大立绘 +
 * 名次栈),右侧完整终局战场。
 *
 * ── 为什么它是一块独立画面,不是战斗帧加一层叠层 ──
 *
 * 结算帧要回答的问题和战斗帧不同:战斗帧回答「此刻战况如何」,结算帧回答「这局谁赢了」。
 * 叠在战斗帧上就得同时容下四座展位、两侧浅溪与一块名次牌,画面会挤成一团,而战斗帧的展位
 * 已经占掉了左栏。所以结算帧**不画展位、不画浅溪、不画动效**,只有左栏 + 一块地图。
 *
 * ── 地图从逻辑画布取,不从成片帧取 ──
 *
 * 成片帧里躺着动效(血条、描边扫亮)与浅溪贴图,把它们缩进地图框里等于把上一 tick 的战斗
 * 痕迹当成终局快照的一部分。逻辑画布(960×540)只含地形与据点,是「终局战场」本身。
 *
 * 单位里**只有农民**被重画一次:它在整个视频里都只有动效层手绘的那一种外观(素材包里
 * 没有它的贴图),所以和地图一起缩下去会变成另一种人。农民因此由 `paintWorkers` 在**成片
 * 坐标**里画进同一个框,尺寸与战斗帧一致;占点弧与血条不画——那两样说的是「此刻正在
 * 发生什么」,而结片面回答的是「这局谁赢了」。
 *
 * ── 名次只有一份真源 ──
 *
 * `rankings[i]` 是**座位 i 的名次**(1 起、可并列),不是名次序号。本文件所有名次都从它读,
 * `territoryScores` 不参与排序:拿领土分自己排一遍就是在回放之外另立一套名次,两套一旦分叉,
 * 画面上没有任何一处会显示这个错位。
 */

import { createCanvas, type Canvas, type SKRSContext2D } from "@napi-rs/canvas";
import type { ReplayOutcomeReason, ReplayResultLine } from "@model-war/replay";

import { ARENA_W, LOGIC_H, SIDE } from "./battlefield.js";
import type { ResultMapBox } from "./battle-fx-draw.js";
import type { PackImage } from "./pixel-assets.js";
import { familyOf, type SeatView } from "./replay-frame.js";
import {
  drawStandIn,
  labelOf,
  type Portrait,
  type StageAssets,
  type StagePose,
} from "./watch-screen.js";
import { FONT_FAMILY } from "./watch-style.js";

/** 结算画面的配色,取自选定的那张定帧。与 `watch-style.ts` 是两套外观,不互相借。 */
const CREAM = "#f4eedb";
const MUTED = "#b8c7bc";
const INK = "#142321";

/** 左栏外框与地图框(成片坐标),逐字来自定帧。 */
const PANEL = { x: 28, y: 27, width: 400, height: 1026 } as const;
const PANEL_X = 52;
const MAP_BOX = { x: 449, y: 27, width: 1433, height: 1026 } as const;
/** 地图外框相对地图框外扩 5 px(定帧:框 (444,22,1443,1036) 对地图 (449,27,1433,1026))。 */
const MAP_FRAME = 5;
/** 展开过渡的起点:满帧战场区(206,0,1508,1080)。 */
const MAP_FROM = { x: 206, y: 0, width: 1508, height: 1080 } as const;
/** 展开过渡帧数。走完之后地图就停在 `MAP_BOX`。 */
export const RESULT_SLIDE_FRAMES = 12;

/** 冠军台与立绘的落位(成片坐标)。 */
const STAGE = { cx: 228, platformTop: 559, platformWidth: 304, foot: 591, height: 334 } as const;
/** 名次栈:首行 y 与行距。 */
const RANKS_TOP = 750;
const RANK_PITCH = 66;

const font = (size: number, bold = false): string =>
  `${bold ? "700" : "400"} ${String(size)}px "${FONT_FAMILY}"`;

/** 一行名次。`label` 是这一行的文案(并列时写「并列第 N」)。 */
export type RankingRow = {
  readonly seat: number;
  readonly rank: number;
  /** 同一名次出现多行时为真:回放给的是竞争名次,不许重排成 1,1,2。 */
  readonly tied: boolean;
  readonly label: string;
};

/**
 * `rankings` + 座位表 → 名次栈的行数组。排序按名次升序、同名次按座位号升序。
 *
 * 抽成纯函数:名次语义(`rankings[i]` 是座位 i 的名次)与并列表案都能单独断言,不必比像素。
 */
export const rankingRowsOf = (
  rankings: readonly number[],
  seats: readonly SeatView[],
): readonly RankingRow[] => {
  const known: { seat: number; rank: number }[] = [];
  for (const seat of seats) {
    const rank = rankings[seat.seat];
    if (typeof rank === "number") known.push({ seat: seat.seat, rank });
  }
  known.sort((left, right) => left.rank - right.rank || left.seat - right.seat);
  const counts = new Map<number, number>();
  for (const entry of known) counts.set(entry.rank, (counts.get(entry.rank) ?? 0) + 1);
  return known.map((entry) => {
    const tied = (counts.get(entry.rank) ?? 0) > 1;
    return { ...entry, tied, label: `${tied ? "并列第" : "第"} ${String(entry.rank)} 名` };
  });
};

/** 结算页的判据:标题、第一名算不算胜者、冠军是谁、名次栈。 */
export type ResultView = {
  readonly title: string;
  /**
   * 第一名就是胜者,冠军用 victory 姿态。只有 `victory` / `shortcut` 为真:`timeout` 与
   * `all-eliminated` 的第一名是「层内最前」,不是胜者——结算页因此不称它「胜者」。
   */
  readonly crowned: boolean;
  readonly champion: SeatView;
  /** 冠军台下方那一行(23px、单行)。 */
  readonly championLabel: string;
  readonly rows: readonly RankingRow[];
};

/** 有胜者的两种原因。其余两种的第一名不许用胜利姿态。 */
const CROWNING: ReadonlySet<ReplayOutcomeReason> = new Set(["victory", "shortcut"]);

/**
 * 终局 → 结算页要显示的文案与人。
 *
 * 座位表取不到冠军座位(理论上不会发生)时返回 undefined,由调用方退回战斗帧绘制,
 * 不编造一张没有冠军的排名表。
 */
export const resultViewOf = (
  result: ReplayResultLine,
  seats: readonly SeatView[],
): ResultView | undefined => {
  const rows = rankingRowsOf(result.rankings, seats);
  const first = rows[0];
  if (first === undefined) return undefined;
  const champion = seats.find((seat) => seat.seat === first.seat);
  if (champion === undefined) return undefined;
  const crowned = CROWNING.has(result.reason);
  const title = crowned ? "胜者" : result.reason === "timeout" ? "超时结算" : "全员出局";
  return {
    title,
    crowned,
    champion,
    championLabel: crowned ? first.label : `${first.label} · 未获胜`,
    rows,
  };
};

// --- 绘制原语:与定帧同一条折线、同一组颜色 ---------------------------------

type Box = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

/** 裁角外框:内填 + 2 px 棱边 + 顶部一道暗线。 */
const panelFrame = (ctx: SKRSContext2D, box: Box, fill: string, edge: string): void => {
  const { x, y, width, height } = box;
  const a = x + width - 1;
  const b = y + height - 1;
  const cut = 10;
  const points: readonly (readonly [number, number])[] = [
    [x + cut, y],
    [a - cut, y],
    [a - cut, y + 3],
    [a - 3, y + 3],
    [a - 3, y + cut],
    [a, y + cut],
    [a, b - cut],
    [a - 3, b - cut],
    [a - 3, b - 3],
    [a - cut, b - 3],
    [a - cut, b],
    [x + cut, b],
    [x + cut, b - 3],
    [x + 3, b - 3],
    [x + 3, b - cut],
    [x, b - cut],
    [x, y + cut],
    [x + 3, y + cut],
    [x + 3, y + 3],
    [x + cut, y + 3],
  ];
  ctx.beginPath();
  points.forEach(([px, py], at) => {
    if (at === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  });
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.strokeStyle = edge;
  ctx.lineWidth = 2;
  ctx.stroke();
  solid(ctx, x + cut + 7, y + 5, a - cut - 7 - (x + cut + 7), 2, "#304740");
};

const hairline = (
  ctx: SKRSContext2D,
  x: number,
  y: number,
  width: number,
  color = "#526662",
): void => solid(ctx, x, y, width, 1, color);

const solid = (
  ctx: SKRSContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  color: string,
): void => {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, width, height);
};

/** 右上角那三道渐短的斜刻度(方向 -1 = 向左收)。 */
const tickMarks = (ctx: SKRSContext2D, x: number, y: number, direction: 1 | -1): void => {
  [35, 15, 7].forEach((length, at) => {
    const origin = direction === 1 ? x + at * 5 : x - at * 5 - length;
    solid(ctx, origin, y + at * 5, length, 2, "#687a6c");
  });
};

/** 眉栏:一个色块 + 一行小字。 */
const panelLabel = (ctx: SKRSContext2D, x: number, y: number, text: string): void => {
  solid(ctx, x, y + 4, 10, 10, "#a6bb91");
  ctx.font = font(19, true);
  ctx.fillStyle = MUTED;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(text, x + 22, y);
};

/** 阵营色竖条:4 px 宽、圆角 2。 */
const stripe = (ctx: SKRSContext2D, x: number, y: number, height: number, color: string): void => {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(x, y, 4, height, 2);
  ctx.fill();
};

/**
 * 写一行字;给了 `width` 就逐级缩字号直到塞进去。
 *
 * 与定帧一致:名字长度不定(有 `ernie-5.5-flash-preview` 这种),缩字号比截断好——
 * 截断后的名字看起来像另一个模型。
 */
const say = (
  ctx: SKRSContext2D,
  text: string,
  x: number,
  y: number,
  size: number,
  options: {
    readonly bold?: boolean;
    readonly color?: string;
    readonly align?: "left" | "center";
    readonly width?: number;
  } = {},
): void => {
  let face = size;
  ctx.font = font(face, options.bold ?? false);
  while (options.width !== undefined && ctx.measureText(text).width > options.width && face > 8) {
    face -= 1;
    ctx.font = font(face, options.bold ?? false);
  }
  ctx.fillStyle = options.color ?? CREAM;
  ctx.textAlign = options.align ?? "left";
  ctx.textBaseline = "top";
  ctx.fillText(text, x, y);
  ctx.textAlign = "left";
};

/** 等比缩放到指定高度的立绘/贴图。像素画关掉插值,边缘才不糊。 */
const scaleToHeight = (image: PackImage, height: number): Canvas => {
  const width = Math.max(1, Math.round((image.width * height) / image.height));
  const out = createCanvas(width, height);
  const ctx = out.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(image.image as unknown as Canvas, 0, 0, width, height);
  return out;
};

/** 等比缩放到指定宽度的贴图(石台用它:定帧按宽度定尺寸)。 */
const scaleToWidth = (image: PackImage, width: number): Canvas => {
  const height = Math.max(1, Math.round((image.height * width) / image.width));
  const out = createCanvas(width, height);
  const ctx = out.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(image.image as unknown as Canvas, 0, 0, width, height);
  return out;
};

// --- 画面 ---------------------------------------------------------------------

export type ResultPaint = {
  readonly ctx: SKRSContext2D;
  readonly stage: StageAssets | undefined;
  /** 结算页底纹(`kits/result-backdrop.png`)。缺席时铺一层底色,不画半张图。 */
  readonly backdrop: PackImage | undefined;
  /** 终局战场的逻辑画布(960×540)。 */
  readonly map: Canvas;
  readonly mapName: string;
  readonly endTick: number;
  readonly result: ReplayResultLine;
  readonly seats: readonly SeatView[];
  /** 结算段的第几帧(0 起)。地图展开只在头 `RESULT_SLIDE_FRAMES` 帧发生。 */
  readonly at: number;
  /**
   * 地图贴完之后的重叠层(农民)。它拿到的是**地图这一帧实际贴到的矩形**,所以展开过渡
   * 期间农民跟着框一起缩放,不会有一帧又对不上。不给则只画地图。
   */
  readonly paintWorkers?: (box: ResultMapBox) => void;
};

/**
 * 冠军立绘该用哪一种姿态。无胜者(`timeout` / `all-eliminated`)时返回 undefined,
 * 由调用方退回在场态。
 *
 * 抽成纯函数:用户要求「第一名不等于胜者,所以不用胜利姿态」,它是一条能被单独断言的事实,
 * 不该只住在绘图函数的一个 `if` 里。
 */
export const championPoseOf = (view: ResultView): StagePose | undefined =>
  view.crowned ? "victory" : undefined;

/**
 * 冠军位该用哪一张图。有胜者就取该族的 victory 姿态(缺席时退回在场态),无胜者就在场态。
 *
 * 抽成纯函数「第一名不等于胜者,所以不用胜利姿态」是一条能被单独断言的事实,
 * 不该只住在绘图函数的一个 `if` 里。
 */
export const championArtOf = (
  stage: StageAssets | undefined,
  champion: SeatView,
  view: ResultView,
): Portrait | undefined => {
  const family = familyOf(champion.model);
  const pose = championPoseOf(view);
  return (
    (pose === undefined ? undefined : stage?.poseOf(family, pose)) ?? stage?.portraitOf(family)
  );
};

/** 冠军立绘:有胜者用该族的 victory 姿态大图,否则用在场态;两者都缺就画印记。 */
const drawChampion = (
  ctx: SKRSContext2D,
  paint: ResultPaint,
  champion: SeatView,
  view: ResultView,
): void => {
  const art = championArtOf(paint.stage, champion, view);
  if (art === undefined) {
    ctx.imageSmoothingEnabled = true;
    drawStandIn(ctx, champion, STAGE.cx, STAGE.foot, STAGE.height / 190);
    return;
  }
  const image = art.large ?? art.image;
  const scaled = scaleToHeight(image, STAGE.height);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(scaled, Math.round(STAGE.cx - scaled.width / 2), STAGE.foot - STAGE.height);
};

/** 冠军台:10 级渐宽的台阶 + 石台贴图。台阶先画,石台压在它上面。 */
const drawPodium = (ctx: SKRSContext2D, stage: StageAssets | undefined): void => {
  for (let step = 0; step < 10; step += 1) {
    const pad = 78 + step * 8;
    solid(ctx, pad, 585 + step * 3, 456 - pad * 2, 3, "#1f322c");
  }
  if (stage === undefined) return;
  const platform = scaleToWidth(stage.platform, STAGE.platformWidth);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(platform, STAGE.cx - STAGE.platformWidth / 2, STAGE.platformTop);
};

/** 左栏:颁奖区 + 名次栈 + 底注。 */
const drawPanel = (ctx: SKRSContext2D, paint: ResultPaint, view: ResultView): void => {
  panelFrame(ctx, PANEL, "#162522", "#586f65");
  const x = PANEL_X;
  panelLabel(ctx, x, 52, "对局结算");
  tickMarks(ctx, PANEL.x + PANEL.width, 54, -1);

  say(ctx, view.title, x, 101, 64, { bold: true });
  hairline(ctx, x, 191, 351);

  stripe(ctx, x, 210, 33, view.champion.color);
  say(ctx, labelOf(view.champion), x + 17, 213, 34, { bold: true, width: 335 });

  drawPodium(ctx, paint.stage);
  drawChampion(ctx, paint, view.champion, view);
  say(ctx, view.championLabel, STAGE.cx, 681, 23, { bold: true, align: "center", width: 351 });
  hairline(ctx, x, 719, 351);

  view.rows.slice(1).forEach((row, at) => {
    const seat = paint.seats.find((candidate) => candidate.seat === row.seat);
    const y = RANKS_TOP + at * RANK_PITCH;
    say(ctx, String(row.rank).padStart(2, "0"), x + 2, y + 1, 29, { bold: true, color: MUTED });
    // 并列标记挂在名次数字下面:数字列只有两位数宽,写不下「并列第 N」。
    if (row.tied) say(ctx, "并列", x + 1, y + 31, 12, { color: MUTED });
    if (seat !== undefined) stripe(ctx, x + 52, y, 29, seat.color);
    say(ctx, seat === undefined ? "" : labelOf(seat), x + 69, y + 3, 24, { width: 280 });
    hairline(ctx, x, y + 48, 351, "#344943");
  });

  say(ctx, `${paint.mapName}  /  第 ${String(paint.endTick)} 回合`, x, 1008, 19, { color: MUTED });
};

/**
 * 地图框内那块战场的矩形(成片坐标)。展开过渡的头 `RESULT_SLIDE_FRAMES` 帧从满帧战场区收到框内。
 *
 * 抽成纯函数:地图贴图与农民落位必须用**同一个**矩形。两处各算一次就会有一帧农民站歪,
 * 而那不会有任何报错。
 */
export const resultMapBoxOf = (at: number): ResultMapBox => {
  const t = Math.min(1, (at + 1) / RESULT_SLIDE_FRAMES);
  const q = 1 - (1 - t) ** 3;
  const mix = (from: number, to: number): number => Math.round(from + (to - from) * q);
  return {
    x: mix(MAP_FROM.x, MAP_BOX.x),
    y: mix(MAP_FROM.y, MAP_BOX.y),
    width: mix(MAP_FROM.width, MAP_BOX.width),
    height: mix(MAP_FROM.height, MAP_BOX.height),
  };
};

/** 地图框与终局战场。头 `RESULT_SLIDE_FRAMES` 帧从满帧战场区收缩到框内。 */
const drawMap = (ctx: SKRSContext2D, paint: ResultPaint): void => {
  panelFrame(
    ctx,
    {
      x: MAP_BOX.x - MAP_FRAME,
      y: MAP_BOX.y - MAP_FRAME,
      width: MAP_BOX.width + MAP_FRAME * 2,
      height: MAP_BOX.height + MAP_FRAME * 2,
    },
    "#31433b",
    "#627a6e",
  );
  const box = resultMapBoxOf(paint.at);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(paint.map, SIDE, 0, ARENA_W, LOGIC_H, box.x, box.y, box.width, box.height);
  paint.paintWorkers?.(box);
};

/** 结算页的尺寸:底纹与铺底色的范围。 */
const FULL = { width: 1920, height: 1080 } as const;
/**
 * 画一帧结算画面。本函数整幅覆盖画布,调用方不必先擦掉战斗帧。
 *
 * 座位表或名次取不到时什么都不画并返回 false——让调用方退回战斗帧绘制,不交一张半成品。
 */
export const drawResult = (paint: ResultPaint): boolean => {
  const view = resultViewOf(paint.result, paint.seats);
  if (view === undefined) return false;
  const { ctx } = paint;
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  if (paint.backdrop === undefined) solid(ctx, 0, 0, FULL.width, FULL.height, INK);
  else ctx.drawImage(paint.backdrop.image as unknown as Canvas, 0, 0);
  drawPanel(ctx, paint, view);
  drawMap(ctx, paint);
  ctx.restore();
  return true;
};

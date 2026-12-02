/**
 * 战场动效的**绘制层**。坐标一律是成片像素(1920×1080),格点由 `battlefield.ts` 的
 * `cellCenter` 投影成片后传入。
 *
 * ── 这三样是用户选的，不要顺手改 ──
 *
 * 1. **农民 C｜草帽农夫**:剪影认身份(草帽 + 斗篷),阵营色只染衣裳。空手时手上什么都没有,
 *    采集时抬镐,带货时篮子端在身前。用三态区分而不是给小车加货箱——加货箱的小车被读成
 *    「一开始就是满的」。
 * 2. **占点 C｜描边扫亮**:进度用脚下一圈十段填格(只画前半边,免得在屋顶或矿堆上拉一条亮线)。
 *    归属改变时一道亮边沿**据点自身剪影**扫下去,随后回落到该阵营色。不放旗、不放浮空徽章、
 *    不放地面波纹。
 * 3. **交战 A｜头顶宽条**:受伤后在头顶出一条高对比连续条,挡住别的条或单位就挪位,
 *    死亡即移除。只画回放确认过的受击与阵亡,不画攻击者、武器、弹道。
 *
 * ── 为什么动效手绘而据点仍用素材贴图 ──
 *
 * 单位姿态(抬镐/端篮/迈步)在素材里没有,而这几样动效必须读得出「正在做什么」,所以农民
 * 与瞬时动效都在 2 像素网格上手绘(`box`),密度与素材一致。据点剪影必须取**素材贴图本身**
 * 的像素:描边扫亮要贴着真正的屋顶与墙走,手画一栋楼就成了另一栋。
 */

import type { SKRSContext2D } from "@napi-rs/canvas";

import { ARENA_W, LOGIC_H, SIDE } from "./battlefield.js";
import { BRASS, INK, shadeOf, SKIN, WHEAT } from "./unit-palette.js";
import type { FilmMotion } from "./battle-fx-layer.js";
import type {
  ActiveCue,
  CaptureState,
  DamageState,
  FxFrame,
  Point,
  WorkerState,
} from "./battle-fx.js";
import { DAMAGE_FRAMES } from "./battle-fx.js";

const TAU = Math.PI * 2;
const clamp = (value: number): number => Math.max(0, Math.min(1, value));
/** 对齐到 2 像素网格:与素材的像素密度一致,放大后不出灰边。 */
const snap = (value: number): number => Math.round(value / 2) * 2;
const ease = (value: number): number => 1 - (1 - value) ** 2;

const LIGHT = "#fff2c8";
const STRAW = "#ffdc8b";
const SOOT = "#49362c";
const SPARK = "#ff9d60";
const STONE = "#bcc6bc";

/** 一个 2 像素块。 */
const box = (ctx: SKRSContext2D, color: string, x: number, y: number, w = 2, h = w): void => {
  ctx.fillStyle = color;
  ctx.fillRect(snap(x), snap(y), w, h);
};

const fade = (ctx: SKRSContext2D, alpha: number, draw: () => void): void => {
  ctx.save();
  ctx.globalAlpha = clamp(alpha);
  draw();
  ctx.restore();
};

/** 按字符行画点阵字形。`colors` 是字符 → 颜色,空格与未知字符透明。 */
const glyph = (
  ctx: SKRSContext2D,
  x: number,
  y: number,
  rows: readonly string[],
  colors: Readonly<Record<string, string>>,
  side = 1,
): void => {
  for (let j = 0; j < rows.length; j += 1) {
    const row = rows[j] ?? "";
    for (let i = 0; i < row.length; i += 1) {
      const color = colors[row[i] ?? ""];
      if (color !== undefined) box(ctx, color, x + side * i * 2, y + j * 2, 2);
    }
  }
};

/** 一笔像素线:按步长铺 2 px 块,不依赖矢量的抗锯齿。 */
const line = (
  ctx: SKRSContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: string,
  size = 2,
): void => {
  const count = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) / 2));
  for (let i = 0; i <= count; i += 1) {
    const t = i / count;
    box(ctx, color, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, size, size);
  }
};

/** 四段弧(带缺口),用来画有方向的环。 */
const ring = (
  ctx: SKRSContext2D,
  x: number,
  y: number,
  rx: number,
  ry: number,
  color: string,
  length: number,
  turn = 0,
): void => {
  for (let i = 0; i < 4; i += 1) {
    const start = (i * TAU) / 4 + turn;
    let previous: readonly [number, number] | undefined;
    for (let j = 0; j <= 8; j += 1) {
      const angle = start + (j * length) / 8;
      const current: readonly [number, number] = [
        x + rx * Math.cos(angle),
        y + ry * Math.sin(angle),
      ];
      if (previous !== undefined)
        line(ctx, previous[0], previous[1], current[0], current[1], color);
      previous = current;
    }
  }
};

/** 散开的像素粒。`travel` 是散开半径,`p` 是进度。 */
const mote = (
  ctx: SKRSContext2D,
  x: number,
  y: number,
  count: number,
  travel: number,
  p: number,
  colors: readonly string[],
  size = 2,
): void => {
  for (let i = 0; i < count; i += 1) {
    const angle = (i * TAU) / count + 0.37;
    const radius = 2 + travel * ease(p) * (0.64 + ((i * 7) % 5) * 0.12);
    const arc = -Math.sin(Math.PI * p) * (2 + (i % 3) * 2);
    const color = colors[i % colors.length] ?? STRAW;
    box(
      ctx,
      color,
      x + Math.cos(angle) * radius,
      y + Math.sin(angle) * radius * 0.55 + arc,
      size,
      size,
    );
  }
};

// ---------------------------------------------------------------------------
// 农民 C｜草帽农夫
// ---------------------------------------------------------------------------

const TOOL_POSES: readonly (readonly [number, number])[] = [
  [1, -10],
  [4, -12],
  [7, -8],
  [9, -4],
  [9, 0],
  [5, -3],
];

/** 抬镐:手柄 + 石头镐头,镐头跟着 `age` 抡一圈;落点处溅出矿粒。 */
const drawTool = (ctx: SKRSContext2D, at: Point, flip: number, age: number): void => {
  const [dx, dy] = TOOL_POSES[Math.min(age, TOOL_POSES.length - 1)] ?? [1, -10];
  const handX = at.x + flip * 6;
  const handY = at.y - 9;
  const tipX = handX + flip * dx;
  const tipY = handY + dy;
  for (let i = 1; i <= 5; i += 1) {
    const mx = handX + ((tipX - handX) * i) / 5;
    const my = handY + ((tipY - handY) * i) / 5;
    box(ctx, INK, mx, my, 4, 4);
    box(ctx, BRASS, mx, my, 2, 2);
  }
  glyph(
    ctx,
    tipX - flip * 3,
    tipY - 4,
    [".kk.", "kslk", ".kkk"],
    { k: INK, s: STONE, l: LIGHT },
    flip,
  );
  if (age >= 3) {
    fade(ctx, 1 - (age - 3) * 0.24, () => {
      box(ctx, WHEAT, at.x + flip * (14 + age), at.y - 7 - age, 4, 2);
      box(ctx, LIGHT, at.x + flip * (11 + age), at.y - 5 + (age - 3) * 2, 2, 2);
    });
  }
};

/**
 * 一个农民。`phase` 是它所在 tick 的第几帧(驱动迈步与抬镐)。
 *
 * 剪影固定(草帽 + 斗篷 + 短腿),阵营色只染衣裳;`facing` 是朝向(0 时朝右)。
 * 带货时篮子端在身前,采集时抬镐,其余时手上什么都没有——三态必须一眼分得开。
 */
export const drawFarmer = (
  ctx: SKRSContext2D,
  worker: WorkerState,
  color: string,
  phase: number,
  /** 行进中的抬起高度(成片像素)。人抬起时影子留在地上,所以只有剪影与篮子被抬。 */
  lift = 0,
): void => {
  const { at } = worker;
  const flip = worker.facing === -1 ? -1 : 1;
  const stride = worker.moved && phase >= 3;
  ctx.fillStyle = "rgba(50,70,50,0.31)";
  ctx.beginPath();
  ctx.ellipse(at.x, at.y + 1, 8, 2, 0, 0, TAU);
  ctx.fill();
  ctx.save();
  ctx.translate(0, -lift);
  glyph(
    ctx,
    at.x - flip * 8,
    at.y - 20,
    [
      "...kkk...",
      "..klllk..",
      ".klllllk.",
      "kkbbbbkkk",
      "..kslkk..",
      "..kkck...",
      ".kdcckk..",
      ".kdcdbk..",
      ...(stride ? ["..kk.kk..", ".kk...kk."] : ["..kdk.k..", "..kk.kk.."]),
    ],
    { k: INK, b: BRASS, c: color, d: shadeOf(color), s: SKIN, l: WHEAT },
    flip,
  );
  if (worker.gathering) drawTool(ctx, at, flip, phase);
  if (worker.carrying > 0 && !worker.gathering) {
    // 篮子端在身前(朝向前方),不是背在肩上的包裹。
    glyph(
      ctx,
      at.x + flip * 2,
      at.y - 15,
      ["..klk..", ".kllbk.", "kbllblk", "kbbbblk", ".kbbbk.", "..kkk.."],
      { k: INK, b: "#986640", l: WHEAT },
      flip,
    );
  }
  ctx.restore();
};

// ---------------------------------------------------------------------------
// 瞬时动效
// ---------------------------------------------------------------------------

const impact = (ctx: SKRSContext2D, cue: ActiveCue): void => {
  const p = cue.age / 7;
  if (p >= 1) return;
  const { x, y } = cue.at;
  const tilt = cue.tilt ?? 1;
  fade(ctx, 1 - p * 0.9, () => {
    // 受击者身上一处局部磕碰。不是攻击者,也不是弹道。
    if (cue.age < 4) {
      line(ctx, x - 9 * tilt, y - 1, x + 8 * tilt, y - 14, SOOT, 4);
      line(ctx, x - 8 * tilt, y - 2, x + 7 * tilt, y - 15, STRAW, 2);
    }
    if (cue.age <= 2) {
      const q = cue.age === 1 ? 8 : 6;
      box(ctx, SOOT, x - 4, y - 6, 10, 6);
      box(ctx, SPARK, x - q, y - 6, 2 * q + 2, 2);
      box(ctx, STRAW, x, y - 6 - q, 2, 2 * q + 2);
      box(ctx, LIGHT, x - 2, y - 8, 4, 4);
    }
    mote(ctx, x, y - 6, 6, 16, p, [STRAW, LIGHT, SPARK]);
  });
};

const destroyed = (ctx: SKRSContext2D, cue: ActiveCue): void => {
  const p = cue.age / 12;
  if (p >= 1) return;
  const { x, y } = cue.at;
  fade(ctx, (1 - p) * 0.9, () => {
    ring(ctx, x, y + 2, 4 + 11 * ease(p), 2 + 5 * p, "#cfad79", 0.47, 0.18);
    mote(ctx, x, y, 6, 16, p, [SOOT, cue.color ?? SPARK, "#c8b18a"], cue.age < 4 ? 4 : 2);
  });
};

const gather = (ctx: SKRSContext2D, cue: ActiveCue): void => {
  if (cue.source === undefined || cue.beat !== true || cue.age < 2 || cue.age >= 6) return;
  const { x, y, source } = { ...cue, x: cue.at.x, y: cue.at.y };
  if (source === undefined) return;
  const side = source.x < x ? -1 : 1;
  // 只画飞向矿堆的矿粒;镐本身由农民那层画(同一个人不能有两只手)。
  fade(ctx, 1 - (cue.age - 2) / 5, () => {
    mote(ctx, x + side * 8, y - 4, 4, 9, (cue.age - 2) / 4, ["#ddb15e", "#fff0b3", "#a5c184"]);
  });
};

const deposit = (ctx: SKRSContext2D, cue: ActiveCue): void => {
  const p = cue.age / 12;
  if (p >= 1) return;
  const { source } = cue;
  const { x, y } = cue.at;
  fade(ctx, 1 - p * 0.85, () => {
    // 几粒货从农民身上落进收货方脚下;不画横跨地图的轨迹。
    for (let i = 0; i < 3; i += 1) {
      const q = clamp(p * 1.35 - i * 0.2);
      const dx = source === undefined ? -7 : Math.max(-20, Math.min(20, source.x - x));
      const dy = source === undefined ? 3 : Math.max(-14, Math.min(14, source.y - y));
      const bx = x + dx * (1 - q) + i * 2;
      const by = y + dy * (1 - q) - Math.sin(q * Math.PI) * 12;
      box(ctx, SOOT, bx + 2, by - 2, i === 0 ? 4 : 2, i === 0 ? 4 : 2);
      box(ctx, i === 0 ? LIGHT : STRAW, bx, by - 4, i === 0 ? 6 : 4, i === 0 ? 6 : 4);
    }
    if (cue.age >= 5) ring(ctx, x, y + 2, 9 + cue.age, 3 + cue.age / 3, "#e4bd71", 0.43, 0.2);
  });
};

const depleted = (ctx: SKRSContext2D, cue: ActiveCue): void => {
  const p = cue.age / 16;
  if (p >= 1) return;
  fade(ctx, 0.75 * (1 - p), () =>
    mote(ctx, cue.at.x, cue.at.y + 2, 5, 13, p, ["#d4c2a2", "#aa987a"]),
  );
};

const spawn = (ctx: SKRSContext2D, cue: ActiveCue): void => {
  const p = cue.age / 9;
  if (p >= 1) return;
  fade(ctx, 0.55 * (1 - p), () =>
    mote(ctx, cue.at.x, cue.at.y + 2, 4, 9, p, ["#d4c2a2", "#a5946f"]),
  );
};

/** 据点剪影:剪影外一圈 + 剪影本身,坐标是成片像素。 */
export type CaptureArt = {
  readonly x: number;
  readonly y: number;
  readonly rim: readonly Point[];
  readonly inside: readonly Point[];
};

/**
 * 从一张已涂装的据点贴图里取剪影。
 *
 * `origin` 是这张贴图左上角在**成片坐标**里的位置,必须由调用方按 `drawBattlefield` 的贴法算好
 * (`2*(SIDE + drawX - width/2)`, `2*(foot - height + 1)`)——贴图本身就是逻辑像素,乘 2 是在这里
 * 做的唯一一次换算。混着传逻辑坐标会让描边扫到地图的另一头。
 */
export const silhouetteOf = (
  art: {
    readonly width: number;
    readonly height: number;
    getContext: (id: "2d") => SKRSContext2D;
  },
  origin: { readonly x: number; readonly y: number },
): CaptureArt => {
  const ctx = art.getContext("2d");
  const data = ctx.getImageData(0, 0, art.width, art.height).data;
  const on = (x: number, y: number): boolean =>
    x >= 0 &&
    y >= 0 &&
    x < art.width &&
    y < art.height &&
    (data[(y * art.width + x) * 4 + 3] ?? 0) > 127;
  const left = snap(origin.x);
  const top = snap(origin.y);
  const inside: Point[] = [];
  const rim: Point[] = [];
  for (let y = 0; y < art.height; y += 1) {
    for (let x = 0; x < art.width; x += 1) {
      if (!on(x, y)) continue;
      inside.push({ x: left + x * 2, y: top + y * 2 });
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        if (!on(x + dx, y + dy)) rim.push({ x: left + (x + dx) * 2, y: top + (y + dy) * 2 });
      }
    }
  }
  const unique = [
    ...new Map(rim.map((point) => [`${String(point.x)},${String(point.y)}`, point])).values(),
  ];
  return { x: left, y: top, rim: unique, inside };
};

/** 占点完成:亮边沿据点剪影从上往下扫,随后回落到阵营色。无波纹、无浮空徽章。 */
const captured = (ctx: SKRSContext2D, cue: ActiveCue, art: CaptureArt | undefined): void => {
  const p = cue.age / 21;
  if (p >= 1) return;
  const { x, y } = cue.at;
  const tint = cue.color;
  if (art === undefined) {
    // 剪影取不到时退化成脚下一圈阵营色环——比凭空画一栋楼好。
    fade(ctx, 1 - p, () => {
      ring(ctx, x, y + 5, 15 + 20 * ease(p), 7 + 13 * ease(p), tint ?? LIGHT, 1.02, 0.25);
    });
    return;
  }
  const sweep = art.y + cue.age * 2.5;
  const remaining = (22 - cue.age) / 7;
  for (const point of art.rim) {
    const alpha = 1 - Math.abs(sweep - point.y) / 24;
    if (alpha <= 0) continue;
    fade(ctx, alpha * remaining, () =>
      box(ctx, cue.age < 5 ? LIGHT : (tint ?? LIGHT), point.x, point.y, 2, 2),
    );
  }
  if (cue.age < 13) {
    const band = Math.min(y - 2, sweep);
    for (const point of art.inside) {
      if (Math.abs(point.y - band) >= 3) continue;
      fade(ctx, 0.58 * (1 - cue.age / 14), () => box(ctx, "#fff7ce", point.x, point.y, 2, 2));
    }
  }
};

/** 画顺序:意义大、次数少的盖在常态之上。 */
const ORDER = [
  "captured",
  "depleted",
  "destroyed",
  "spawn",
  "deposit",
  "gather",
  "impact",
] as const;

/** 画这一帧的瞬时动效。`artOf` 给某条占点动效对应的据点剪影。 */
export const paintEffects = (
  ctx: SKRSContext2D,
  active: readonly ActiveCue[],
  artOf: (cue: ActiveCue) => CaptureArt | undefined,
): void => {
  for (const kind of ORDER) {
    for (const cue of active) {
      if (cue.kind !== kind) continue;
      if (kind === "impact") impact(ctx, cue);
      else if (kind === "destroyed") destroyed(ctx, cue);
      else if (kind === "gather") gather(ctx, cue);
      else if (kind === "deposit") deposit(ctx, cue);
      else if (kind === "captured") captured(ctx, cue, artOf(cue));
      else if (kind === "depleted") depleted(ctx, cue);
      else if (kind === "spawn") spawn(ctx, cue);
    }
  }
};

// ---------------------------------------------------------------------------
// 持续状态:占领进度弧 + 交战 A 头顶宽条
// ---------------------------------------------------------------------------

/**
 * 脚下一圈十段进度弧。
 *
 * 只画**前半边**(以 +x 为 0 逆时针半圈),免得在屋顶或矿堆上拉一条亮线;段间留缝,读数靠
 * 缺口而不是靠长度。换人推进时进度从 1 重新走满(回放里 `progress` 就是这么走的),不接着上
 * 一个人的进度画。
 */
export const paintCapture = (
  ctx: SKRSContext2D,
  capture: readonly CaptureState[],
  captureTicks: number,
): void => {
  for (const site of capture) {
    const y = site.at.y + (site.kind === "base" ? 11 : 8);
    const rx = site.kind === "base" ? 17 : 15;
    const lit = (site.progress / captureTicks) * 10;
    for (let i = 0; i < 10; i += 1) {
      const start = 0.14 + (i / 10) * (Math.PI - 0.28);
      const end = 0.14 + ((i + 0.5) / 10) * (Math.PI - 0.28);
      const x1 = site.at.x - rx * Math.cos(start);
      const y1 = y + 6 * Math.sin(start);
      const x2 = site.at.x - rx * Math.cos(end);
      const y2 = y + 6 * Math.sin(end);
      fade(ctx, 0.74, () => line(ctx, x1, y1 + 2, x2, y2 + 2, "#293830", 4));
      fade(ctx, i < lit ? 0.98 : 0.66, () =>
        line(ctx, x1, y1, x2, y2, i < lit ? site.color : "#5d6857"),
      );
    }
  }
};

/** 兵种 → 血条基准。规则集给,渲染器不手抄。 */
export type MaxHp = (type: string) => number;

/** 交战 A 的候选锚位:`[dx, dy]` 相对受击者脚点。第一个是头顶正中。 */
const BAR_SLOTS: readonly (readonly [number, number])[] = [
  [-17, -36],
  [-17, -49],
  [7, -35],
  [-42, -35],
];

type Rect = {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
};

const overlaps = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.w + 2 && a.x + a.w + 2 > b.x && a.y < b.y + b.h + 2 && a.y + a.h + 2 > b.y;

/**
 * 交战 A｜头顶宽血条。
 *
 * 满血时不出条(没有信息),受伤后出一条 34×10 的连续高对比条。条会挡住别的条或单位时就换锚位
 * ——四格弹道池,按脚点 y 从后往前分配,先到先得。挪过位的条从受击者拉一条细杆回去,
 * 否则人会以为那是另一个单位的条。
 */
export const paintDamage = (
  ctx: SKRSContext2D,
  damage: readonly DamageState[],
  maxHp: MaxHp,
  occupied: readonly Point[],
): void => {
  const used: Rect[] = [];
  for (const hurt of damage) {
    if (hurt.age < 0 || hurt.age > DAMAGE_FRAMES) continue;
    const value = hurt.hp / Math.max(1, maxHp(hurt.type));
    if (value >= 1) continue;
    const slots = BAR_SLOTS.map(([dx, dy]) => ({
      x: snap(hurt.at.x + dx),
      y: snap(hurt.at.y + dy),
      w: 34,
      h: 10,
    }));
    const units = occupied
      .filter((point) => point.x !== hurt.at.x || point.y !== hurt.at.y)
      .map((point) => ({ x: point.x - 11, y: point.y - 22, w: 22, h: 25 }));
    const bar =
      slots.find(
        (slot) =>
          !used.some((taken) => overlaps(slot, taken)) &&
          !units.some((unit) => overlaps(slot, unit)),
      ) ??
      slots.find((slot) => !used.some((taken) => overlaps(slot, taken))) ??
      slots[0];
    if (bar === undefined) continue;
    used.push(bar);
    const filled = value <= 0.25 ? "#ff775f" : "#ffe097";
    fade(ctx, Math.min(1, (DAMAGE_FRAMES + 1 - hurt.age) / 7), () => {
      if (bar !== slots[0]) {
        const stem = hurt.at.y - 27;
        box(ctx, "#332c2a", bar.x + 16, Math.min(stem, bar.y + 8), 2, Math.abs(stem - (bar.y + 8)));
      }
      box(ctx, "#242122", bar.x, bar.y, 34, 10);
      box(ctx, "#7b3c3d", bar.x + 2, bar.y + 2, 30, 6);
      const width = Math.max(2, snap(30 * value));
      box(ctx, filled, bar.x + 2, bar.y + 2, width, 6);
      box(ctx, LIGHT, bar.x + 2, bar.y + 2, width, 2);
    });
  }
};

/** 结片面里地图框(成片坐标)。由 `result-screen.ts` 给出,**与地图贴图用的是同一个矩形**。 */
export type ResultMapBox = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

/** 战场在成片里的矩形(1960 前的原尺寸):`MAP_FROM` 与展开前的满帧战场是同一块。 */
const FILM_ARENA = { x: SIDE * 2, width: ARENA_W * 2, height: LOGIC_H * 2 } as const;

/**
 * 成片坐标 → 结片面地图框内的坐标。
 *
 * 地图贴图是从逻辑画布 `SIDE,0,ARENA_W,LOGIC_H` 缩进框里的,所以一个成片脚点要按**同一条**
 * 线性映射平移:先退回到战场矩形里的相对位置,再按框的尺寸放回去。抽成纯函数是为了能单独断言
 * 「框等于满帧战场时映射是恒等」——农民与地形错位不会有任何报错,只会看起来站偏。
 */
export const resultBoxPointOf = (at: Point, box: ResultMapBox): Point => ({
  x: box.x + ((at.x - FILM_ARENA.x) * box.width) / FILM_ARENA.width,
  y: box.y + (at.y * box.height) / FILM_ARENA.height,
});

/**
 * 结片面地图框里的农民:草帽农夫三态与战斗帧同一套(`drawFarmer`),直接画到成片层。
 *
 * ── 为什么农民要单独画,而不是跟地图一起缩 ──
 *
 * 农民在整个视频里只有一种外观:动效层手绘的草帽农夫。素材包里没有它的贴图,
 * 所以结片面没有「跟地图一起缩的那份农民」可用;把它画到逻辑画布上再整幅缩放,会让
 * 这个近 2× 的缩放把 2 px 的剪影糊成一条并让横纵比例不一致。成片层直接画则同一尺寸、
 * 同一剪影,框边裁掉不留半截人。
 *
 * 没有行进插值:结片段的帧共用最后一 tick 的状态,本来就该静止;给了 `motion` 也照用,
 * 免得两个入口对同一份计划给出两种位置。
 */
export const paintResultWorkers = (
  ctx: SKRSContext2D,
  frame: FxFrame,
  options: {
    readonly colors: ReadonlyMap<number, string>;
    readonly box: ResultMapBox;
    readonly motion?: FilmMotion;
  },
): void => {
  const { box } = options;
  const moved = (id: number) => options.motion?.get(id);
  ctx.save();
  ctx.beginPath();
  ctx.rect(box.x, box.y, box.width, box.height);
  ctx.clip();
  for (const [id, worker] of frame.workers) {
    const color = options.colors.get(worker.owner);
    if (color === undefined) continue;
    const step = moved(id);
    const at = resultBoxPointOf(step?.at ?? worker.at, box);
    drawFarmer(
      ctx,
      step === undefined
        ? { ...worker, at }
        : { ...worker, at, moved: true, facing: step.facing === 0 ? worker.facing : step.facing },
      color,
      frame.since,
      step?.lift ?? 0,
    );
  }
  ctx.restore();
};

/**
 * 画这一帧的战场动态层。
 *
 * 顺序即遮挡关系:占领进度弧(贴地) → 瞬时效(尘土、碎屑) → 交战胜条(不遮挡的单位上标)
 * → 农民。农民是「此刻在做什么」的主体,最后画,不被尘土盖住。
 *
 * 结片面不用这个函数:它只画农民(见 `paintResultWorkers`),不画占点弧与血条——那两样是
 * 「此刻正在发生什么」,而结片面回答「这局谁赢了」。
 */
export const paintBattleFx = (
  ctx: SKRSContext2D,
  frame: FxFrame,
  options: {
    readonly captureTicks: number;
    readonly maxHp: MaxHp;
    readonly colors: ReadonlyMap<number, string>;
    readonly artOf: (cue: ActiveCue) => CaptureArt | undefined;
    /**
     * 这一帧的行进插值(单位 id → 成片坐标与抬起高度,已由装配层换算成成片像素)。
     * 农民剪影与血条都从这里取位置:同一份计划、一次换算,不在绘图里第二次算位置。
     * 缺条目 = 这个单位这一帧不插值。
     */
    readonly motion?: FilmMotion;
  },
): void => {
  paintCapture(ctx, frame.capture, options.captureTicks);
  paintEffects(ctx, frame.active, options.artOf);
  const moved = (id: number) => options.motion?.get(id);
  const points = [...frame.workers.entries()].map(([id, worker]) => moved(id)?.at ?? worker.at);
  paintDamage(
    ctx,
    // 血条挂在头顶:它跟人一起抬同一段距离,否则条会从头顶滑到胸口。
    frame.damage.map((hurt) => {
      const step = moved(hurt.unitId);
      return {
        ...hurt,
        at: step === undefined ? hurt.at : { x: step.at.x, y: step.at.y - step.lift },
      };
    }),
    options.maxHp,
    points,
  );
  for (const [id, worker] of frame.workers) {
    const color = options.colors.get(worker.owner);
    if (color === undefined) continue;
    const step = moved(id);
    drawFarmer(
      ctx,
      // 插值期间就是一个正在迈步的单位:`moved`/`facing` 跟着这一步走,而不是滞后一 tick。
      step === undefined
        ? worker
        : {
            ...worker,
            at: step.at,
            moved: true,
            facing: step.facing === 0 ? worker.facing : step.facing,
          },
      color,
      frame.since,
      step?.lift ?? 0,
    );
  }
};

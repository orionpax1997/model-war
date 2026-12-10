/**
 * 绘制层:一帧 → PNG。
 *
 * 断言只打**能证伪的三件事**:① 输出是一张 1920×1080 的 PNG(尺寸写错过一次,
 * 编码器会静默按错尺寸出片);② 同一帧画两次逐字节相同(确定性——观战视频的价值一半在这里);
 * ③ 不同 tick 画出来不同(不是把首帧复用了 N 次,那是「画面不动」的另一种说法)。
 *
 * 不比对像素细节:像素级快照会把任何一次配色微调都变成红,而它想证的不是配色。
 */

import { createHash } from "node:crypto";

import { expect, it } from "vitest";

import type { MapDefinition, ReplayResultLine, ReplayTickLine } from "@model-war/replay";

import { cellCenter } from "./battlefield.js";
import { filmFootOf, fxPlanOf } from "./battle-fx-layer.js";
import { resultBoxPointOf } from "./battle-fx-draw.js";
import {
  createSurface,
  encodePng,
  FRAME_HEIGHT,
  FRAME_WIDTH,
  paintFrame,
  type Paint,
  type Surface,
} from "./draw.js";
import { loadPack } from "./pixel-assets.js";
import { resultMapBoxOf, RESULT_SLIDE_FRAMES } from "./result-screen.js";
import { RESULT_FRAMES } from "./timeline.js";
import type { SeatView } from "./replay-frame.js";

/** 一张最小但合法形状的地图:6×6 平原 + 一格墙。尺寸不做 64——绘制逻辑与 size 无关。 */
const MAP: MapDefinition = {
  name: "probe",
  size: 6,
  rulesetMin: "v1",
  terrain: ["......", "..#...", "......", "......", "......", "......"],
  sites: [
    { id: 0, kind: "base", x: 1, y: 1, initialOwner: 0 },
    { id: 1, kind: "base", x: 4, y: 4, initialOwner: 1 },
    { id: 2, kind: "resource", x: 3, y: 2, initialOwner: null },
  ],
  spawnUnits: [],
  variantSlots: [],
};

const SEATS: readonly SeatView[] = [
  { seat: 0, model: "alpha", color: "#e74c3c" },
  { seat: 1, model: "beta", color: "#3498db" },
  { seat: 2, model: "gamma", color: "#2ecc71" },
  { seat: 3, model: "delta", color: "#f1c40f" },
];

const RESULT: ReplayResultLine = {
  type: "result",
  rankings: [1, 2, 3, 4],
  reason: "shortcut",
  territoryScores: [10, 6, 2, 0],
};

const tick = (at: number, x: number): ReplayTickLine => ({
  type: "tick",
  tick: at,
  players: SEATS.map((seat) => ({
    index: seat.seat as 0 | 1 | 2 | 3,
    resources: 10,
    alive: true,
    exceptionTicks: 0,
  })),
  units: [
    { id: 1, owner: 0, type: "melee", x, y: 2, hp: 12, carrying: 0 },
    { id: 2, owner: 1, type: "worker", x: 3, y: 3, hp: 1, carrying: 2 },
  ],
  sites: [
    { id: 0, kind: "base", x: 1, y: 1, owner: 0, progressOwner: -1, progress: 0, producing: null },
    {
      id: 2,
      kind: "resource",
      x: 3,
      y: 2,
      owner: 1,
      progressOwner: 2,
      progress: 5,
      producing: { type: "worker", remainingTicks: 2 },
    },
  ],
  events: [{ kind: "site-captured", subjectId: 2 }],
  stateHash: "c".repeat(64),
});

const paint = (at: number, x: number): Paint => ({
  view: { index: at, timeSec: at / 30, tick: tick(at, x), seats: SEATS },
  frameCount: 8,
  result: RESULT,
  maxHpOf: (type) => (type === "melee" ? 12 : 2),
  captureTicks: 10,
});

/** PNG 头 16..24 字节是宽高(BigEndian uint32),直接读,不引解码库。 */
const dimensionsOf = (png: Buffer): { readonly width: number; readonly height: number } => ({
  width: png.readUInt32BE(16),
  height: png.readUInt32BE(20),
});

const sha = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

it("画一帧:产出 1920×1080 的 PNG(尺寸是 ticket 的输出契约)", () => {
  const surface = createSurface(MAP, SEATS);
  paintFrame(surface, paint(0, 2), "even", "runs/x/y/replay.jsonl");
  const png = encodePng(surface);
  expect(png.subarray(1, 4).toString("latin1")).toBe("PNG");
  expect(dimensionsOf(png)).toEqual({ width: FRAME_WIDTH, height: FRAME_HEIGHT });
});

it("同一帧画两次逐字节相同:绘制是确定的(没有时钟/随机数进画面)", () => {
  const first = createSurface(MAP, SEATS);
  paintFrame(first, paint(3, 2), "skip", "runs/x/y/replay.jsonl");
  const second = createSurface(MAP, SEATS);
  paintFrame(second, paint(3, 2), "skip", "runs/x/y/replay.jsonl");
  expect(sha(encodePng(first))).toBe(sha(encodePng(second)));
}, 120_000);

it("不同 tick 画出来不同:不是把同一帧复用了 N 次", () => {
  const surface = createSurface(MAP, SEATS);
  paintFrame(surface, paint(0, 1), "even", "runs/x/y/replay.jsonl");
  const head = sha(encodePng(surface));
  paintFrame(surface, paint(5, 4), "even", "runs/x/y/replay.jsonl");
  expect(sha(encodePng(surface))).not.toBe(head);
});

// ---------------------------------------------------------------------------
// 出局:原位谢幕——只改该展位,旁边的战场一格不动。
// ---------------------------------------------------------------------------

/** 与 `SEATS` 同形,但座位 0 已出局;其余一切逐字相同。 */
const fallen = (at: number, x: number): ReplayTickLine => {
  const line = tick(at, x);
  return {
    ...line,
    players: line.players.map((player) =>
      player.index === 0 ? { ...player, alive: false } : player,
    ),
  };
};

/** 一张图的原始像素(RGBA)。比较按**字节**,不按「看起来差不多」。 */
const pixelsOf = (surface: ReturnType<typeof createSurface>): Uint8ClampedArray =>
  surface.frameCtx.getImageData(0, 0, FRAME_WIDTH, FRAME_HEIGHT).data;

/** 座位 0 的展位包围盒(成片坐标):石台 + 立绘 + 数据牌都落在里面,留一圈余量。
 * 数据牌底边在牌高 136 时是 414,盒子下界 440 = 牌底 + 余量,随牌高一起定。 */
const BOOTH_BOX = { left: 0, top: 20, right: 180, bottom: 440 } as const;

it("出局只改自己的展位:其余像素逐字节相同,展位内真的变了", () => {
  // 判据是「原位谢幕」:被淘汰的人在原展位换姿态与文案,旁边的战场不该跟着动。
  // 做成两帧同一 tick 的唯一差别是座位 0 的 `alive`——别的任何差异都是泄漏。
  const alive = createSurface(MAP, SEATS);
  paintFrame(
    alive,
    { ...paint(4, 2), view: { ...paint(4, 2).view, tick: tick(4, 2) } },
    "skip",
    "r",
  );
  const dead = createSurface(MAP, SEATS);
  paintFrame(
    dead,
    { ...paint(4, 2), view: { ...paint(4, 2).view, tick: fallen(4, 2) } },
    "skip",
    "r",
  );

  const a = pixelsOf(alive);
  const b = pixelsOf(dead);
  expect(a.length).toBe(b.length);

  let outside = 0;
  let inside = 0;
  for (let at = 0; at < a.length; at += 4) {
    if (a[at] === b[at] && a[at + 1] === b[at + 1] && a[at + 2] === b[at + 2]) continue;
    const pixel = at / 4;
    const x = pixel % FRAME_WIDTH;
    const y = Math.floor(pixel / FRAME_WIDTH);
    const box = BOOTH_BOX;
    if (x >= box.left && x < box.right && y >= box.top && y < box.bottom) inside += 1;
    else outside += 1;
  }
  // 展位内换了姿态与文案,所以必然有像素变化;展位外一格不该动。
  expect(inside, "出局态没画出任何变化").toBeGreaterThan(0);
  expect(outside, "出局波及了战场:它只该改自己的展位").toBe(0);
}, 120_000);

// ---------------------------------------------------------------------------
// 结算画面里的农民:与战斗帧同一套剪影,不是另一张素材。
// ---------------------------------------------------------------------------

/**
 * 一张带农民的结算帧。
 *
 * `frameCount` 与 `RESULT_FRAMES` 决定这一帧在结算段里的进度:`at = index − (frameCount − RESULT_FRAMES)`。
 * 这里把 index 放在结算段第 20 帧,于是地图框已经展开到位。
 */
const resultPaintOf = (surface: Surface, workerMotion?: Paint["fxMotion"]): Paint => {
  const line = tick(6, 2);
  return {
    view: { index: RESULT_FRAMES + 20, timeSec: 0, tick: line, seats: SEATS },
    frameCount: RESULT_FRAMES + 90,
    result: RESULT,
    maxHpOf: () => 12,
    captureTicks: 10,
    stage: "result",
    fx: fxPlanOf({
      frames: [{ index: RESULT_FRAMES + 20, tick: line, stage: "result" }],
      ticks: [line],
      map: MAP,
      pack: loadPack(),
      colors: new Map(SEATS.map((seat) => [seat.seat, seat.color])),
      cellOf: (x, y) => cellCenter(surface, x, y),
    }),
    ...(workerMotion === undefined ? {} : { fxMotion: workerMotion }),
  };
};

it("结算帧里那个农民是动效层的剪影:站位处画出了草帽农夫,不是空地也不是素材贴图", () => {
  // 农民在整个视频里只有一种外观(动效层手绘的草帽农夫)。素材包里已经没有农民贴图
  // (`kits/worker.png` 已删),所以这条断言真正钉住的是「结算帧也走同一条绘制路径」:
  // 站位处必须出现剪影本身的多档颜色,而不是一整块地面。
  const surface = createSurface(MAP, SEATS);
  paintFrame(surface, resultPaintOf(surface), "skip", "r");
  const result = pixelsOf(surface);

  // 农民该在哪:与绘图走同一条映射(`resultMapBoxOf` + `resultBoxPointOf`)。
  const at = resultBoxPointOf(filmFootOf(...cellCenter(surface, 3, 3)), resultMapBoxOf(20));

  const colors = new Set<string>();
  for (let dy = -20; dy <= 4; dy += 1) {
    for (let dx = -12; dx <= 12; dx += 1) {
      const x = Math.round(at.x + dx);
      const y = Math.round(at.y + dy);
      const index = (y * FRAME_WIDTH + x) * 4;
      colors.add(
        `${String(result[index])},${String(result[index + 1])},${String(result[index + 2])}`,
      );
    }
  }
  // 草帽农夫自己用到墨黑、麦秆黄、肤色与阵营色若干档;地面只有两三种绿。
  expect(colors.size, "结算框里农民站着的位置没有画出剪影").toBeGreaterThanOrEqual(6);
}, 120_000);

it("结算框与农民共用同一个矩形:展开尚未到位时两者一起缩放", () => {
  // 地图贴图与农民是两处代码,矩形各算一次就会有一帧农民站歪——而那不会报错。
  // 这里把「共用」本身断言掉:第 0 帧(刚出现)的框必须比走到位的框大。
  const first = resultMapBoxOf(0);
  const settled = resultMapBoxOf(RESULT_SLIDE_FRAMES);
  expect(first.width).toBeGreaterThan(settled.width);
  expect(first.height).toBeGreaterThan(settled.height);
  // 走到位之后不再变:结片段剩下的帧都停在同一块。
  expect(resultMapBoxOf(RESULT_SLIDE_FRAMES + 40)).toEqual(settled);
  // 恒等映射:框等于满帧战场时,成片脚点原样不动(农民与地形不会错位)。
  const film = { x: 206 + 400, y: 500 };
  const identity = resultBoxPointOf(film, {
    x: 206,
    y: 0,
    width: FRAME_WIDTH - 206 * 2,
    height: FRAME_HEIGHT,
  });
  expect(identity.x).toBeCloseTo(film.x, 5);
  expect(identity.y).toBeCloseTo(film.y, 5);
});

// ---------------------------------------------------------------------------
// 三类战斗单位的剪影:远程与骑兵原本根本没有贴图,画面上完全看不见。
// ---------------------------------------------------------------------------

/** 一个只有三个兵种的 tick:近战、远程、骑兵各一,站在同一行。 */
const troops = (at: number, shift = 0): ReplayTickLine => {
  const line = tick(at, 2);
  return {
    ...line,
    units: [
      { id: 1, owner: 0, type: "melee", x: 2 + shift, y: 2, hp: 12, carrying: 0 },
      { id: 2, owner: 1, type: "ranged", x: 3 + shift, y: 2, hp: 4, carrying: 0 },
      { id: 3, owner: 2, type: "cavalry", x: 4 + shift, y: 2, hp: 6, carrying: 0 },
    ],
  };
};

/** 某单位脚下那一小块里出现过多少种颜色。地面上只有两三种绿,剪影自己是多档的。 */
/**
 * 逐像素数「一个格子上到底画出了多少种颜色」。
 *
 * 纵向只数到脚点**上方 12 像素**:脚下一带是阵营色底光,它是渐变,会扫出一串与色值
 * 相关的档位（同一个兵换阵营色,底光给的色调数不同）。那条判据看的是剪影本身,
 * 把底光算进去就不再是「衣裳换了颜色」而是「两种阵营色渐变出了几种中间色」。
 */
const colorsAround = (
  surface: Surface,
  cell: readonly [number, number],
  radius = { x: 22, y: 30 },
): number => {
  const data = pixelsOf(surface);
  const x0 = (cell[0] + 103) * 2;
  const y0 = (cell[1] + 2) * 2;
  const seen = new Set<string>();
  for (let y = y0 - radius.y; y <= y0 - 12; y += 1) {
    for (let x = x0 - radius.x; x <= x0 + radius.x; x += 1) {
      const at = (y * FRAME_WIDTH + x) * 4;
      if ((data[at + 3] ?? 0) <= 127) continue;
      seen.add(`${String(data[at])},${String(data[at + 1])},${String(data[at + 2])}`);
    }
  }
  return seen.size;
};

it("三类战斗单位都画得出来:远程与骑兵不再是空地(它们原本没有贴图)", () => {
  // 素材包里只有 melee 一张兵种图,远程与骑兵在 `paintArt` 里取不到图就直接 return ——
  // 于是那两类单位在画面上完全不存在,受伤时只剩一条浮空血条。这里逐类断言站位上有剪影。
  const surface = createSurface(MAP, SEATS);
  const line = troops(0);
  paintFrame(surface, { ...paint(0, 2), view: { ...paint(0, 2).view, tick: line } }, "even", "r");
  for (const unit of line.units) {
    const colors = colorsAround(surface, cellCenter(surface, unit.x, unit.y));
    expect(colors, `${unit.type} 站位处没有画出剪影`).toBeGreaterThanOrEqual(6);
  }
}, 120_000);

it("阵营色只染衣裳:同一剪影换阵营色后,不同颜色数不变", () => {
  // 「只染衣裳」意味着剪影的结构(墨线、钢盾、木弩、马身)与阵营色无关。
  // 若整块平涂阵营色,颜色数会塌到两三档;这里要求两版都有同样多的档位。
  const shot = (color: string): number => {
    const seats = SEATS.map((seat) => (seat.seat === 0 ? { ...seat, color } : seat));
    const surface = createSurface(MAP, seats);
    const line = troops(0);
    paintFrame(
      surface,
      { ...paint(0, 2), view: { ...paint(0, 2).view, tick: line, seats } },
      "even",
      "r",
    );
    return colorsAround(surface, cellCenter(surface, 2, 2));
  };
  expect(shot("#4d6bfe")).toBe(shot("#ffc857"));
}, 120_000);

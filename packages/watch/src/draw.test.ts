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

import {
  createSurface,
  encodePng,
  FRAME_HEIGHT,
  FRAME_WIDTH,
  paintFrame,
  type Paint,
} from "./draw.js";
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
});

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

/** 座位 0 的展位包围盒(成片坐标):石台 + 立绘 + 数据牌都落在里面,留一圈余量。 */
const BOOTH_BOX = { left: 0, top: 20, right: 180, bottom: 400 } as const;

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
});

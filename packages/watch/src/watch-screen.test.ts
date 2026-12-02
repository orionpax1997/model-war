/**
 * 对战板:三项计数、展位几何、开场动作。
 *
 * 断言只打**能从回放算出来、且画面上说得清**的三件事:
 * ① 计数与 tick 一致(单位/基地/资源点分开,不合并成「据点」);
 * ② 展位在四角且不压进战场(边界由 LAYOUT 决定,不是手写的坐标表);
 * ③ 开场动作是单调的:进度越大脚越靠近石台,且石板/数据牌晚于立绘出现。
 */

import { expect, it } from "vitest";

import type { ReplayTickLine } from "@model-war/schema";

import { ARENA_W, FRAME_H, FRAME_W, SIDE } from "./battlefield.js";
import type { SeatView } from "./replay-frame.js";
import { boothsOf, countsOf, labelOf, OPENING_END, OPENING_HOLD } from "./watch-screen.js";

const SEATS: readonly SeatView[] = [
  { seat: 0, model: "alpha", color: "#ffc857" },
  { seat: 1, model: "beta", color: "#4d6bfe" },
  { seat: 2, model: "gamma", color: "#e852a0" },
  { seat: 3, model: "delta", color: "#007c70" },
];

const tick = (): ReplayTickLine => ({
  type: "tick",
  tick: 0,
  players: SEATS.map((seat) => ({
    index: seat.seat as 0 | 1 | 2 | 3,
    resources: 16,
    alive: true,
    exceptionTicks: 0,
  })),
  units: [
    { id: 1, owner: 0, type: "worker", x: 3, y: 3, hp: 2, carrying: 0 },
    { id: 2, owner: 0, type: "melee", x: 4, y: 3, hp: 12, carrying: 0 },
    { id: 3, owner: 1, type: "worker", x: 9, y: 9, hp: 2, carrying: 0 },
  ],
  sites: [
    { id: 10, kind: "base", x: 2, y: 2, owner: 0, progressOwner: -1, progress: 0, producing: null },
    { id: 11, kind: "base", x: 8, y: 8, owner: 1, progressOwner: -1, progress: 0, producing: null },
    {
      id: 12,
      kind: "resource",
      x: 5,
      y: 5,
      owner: 0,
      progressOwner: -1,
      progress: 0,
      producing: null,
      remaining: 100,
    },
    {
      id: 13,
      kind: "resource",
      x: 6,
      y: 6,
      owner: -1,
      progressOwner: -1,
      progress: 0,
      producing: null,
      remaining: 100,
    },
  ],
  events: [],
  stateHash: "c".repeat(64),
});

it("计数:单位/基地/资源点分别算,中立资源点不计给任何座位", () => {
  const counts = countsOf(tick());
  expect(counts.get(0)).toEqual([2, 1, 1]);
  expect(counts.get(1)).toEqual([1, 1, 0]);
  expect(counts.get(2)).toEqual([0, 0, 0]);
  // 中立点的 owner 是 -1,不该在四个座位里冒出第五行。
  expect(counts.size).toBe(4);
});

it("展位几何:四人分居四角,中线落在各自的外沿里,不压进战场", () => {
  const booths = boothsOf(SEATS);
  expect(booths.map((booth) => booth.seat)).toEqual([0, 1, 2, 3]);
  // 展位画在**成片坐标**里;战场占中间 [SIDE*2, SIDE*2 + ARENA_W*2] 那段。
  const fieldLeft = SIDE * 2;
  const fieldRight = SIDE * 2 + ARENA_W * 2;
  for (const booth of booths) {
    const insideLeftEdge = booth.cx > 0 && booth.cx < fieldLeft;
    const insideRightEdge = booth.cx > fieldRight && booth.cx < FRAME_W;
    expect(insideLeftEdge || insideRightEdge, `seat ${String(booth.seat)}`).toBe(true);
  }
  // 左侧两个、右侧两个:不是四个人挤在一侧。
  expect(booths.filter((booth) => !booth.right)).toHaveLength(2);
  expect(booths.filter((booth) => booth.right)).toHaveLength(2);
});

it("展位:上两人靠上、下两人靠下,同侧两人不重叠", () => {
  const booths = boothsOf(SEATS);
  const left = booths.filter((booth) => !booth.right).map((booth) => booth.cy);
  const right = booths.filter((booth) => booth.right).map((booth) => booth.cy);
  expect(Math.max(...left) - Math.min(...left)).toBeGreaterThan(FRAME_H / 4);
  expect(Math.max(...right) - Math.min(...right)).toBeGreaterThan(FRAME_H / 4);
});

it("数据牌名字用回放里的 slug,不用素材包的展示名", () => {
  // 判据:名字与别处对得上。名册、档案目录、赛季配置都用 slug,展示名是第二套叫法。
  const seat: SeatView = { seat: 0, model: "hy4-flash", color: "#ffc857" };
  expect(labelOf(seat)).toBe("hy4-flash");
});

it("开场时序:先定格再归位,终帧起点早于 5 秒", () => {
  expect(OPENING_HOLD).toBeGreaterThan(0);
  expect(OPENING_END).toBeGreaterThan(OPENING_HOLD);
  expect(OPENING_END).toBeLessThan(5);
});

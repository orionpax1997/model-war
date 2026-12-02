/**
 * 时间映射:`framesOf` 的两套判据。
 *
 * 断言打的是**选帧结果**(哪几个 tick 成了帧、帧号与时间),不是内部的跳过计数——
 * 后者一改实现就红,而 `check` 真正关心的是「成片里有哪些帧」。
 */

import { expect, it } from "vitest";

import type { ReplayTickLine } from "@model-war/replay";

import { durationSecOf, FPS, framesOf } from "./timeline.js";

const units = (x: number) => [
  { id: 1, owner: 0, type: "worker", x, y: 0, hp: 2, carrying: 0 } as const,
];

const tick = (at: number, options: { x?: number; resources?: number } = {}): ReplayTickLine => ({
  type: "tick",
  tick: at,
  players: [
    { index: 0, resources: options.resources ?? 4, alive: true, exceptionTicks: 0 },
    { index: 1, resources: 4, alive: true, exceptionTicks: 0 },
    { index: 2, resources: 4, alive: true, exceptionTicks: 0 },
    { index: 3, resources: 4, alive: true, exceptionTicks: 0 },
  ],
  units: units(options.x ?? 0),
  sites: [],
  events: [],
  stateHash: `${at}`.padStart(64, "0"),
});

it("even:一 tick 一帧,时间 = 帧号 / 30", () => {
  const frames = framesOf([tick(0), tick(1), tick(2)], "even");
  expect(frames.map((frame) => frame.tick.tick)).toEqual([0, 1, 2]);
  expect(frames.map((frame) => frame.index)).toEqual([0, 1, 2]);
  expect(frames.map((frame) => frame.timeSec)).toEqual([0, 1 / FPS, 2 / FPS]);
  expect(durationSecOf(frames)).toBe(3 / FPS);
});

it("skip:三表全同的连续段只留首帧(单位不动、资源不变)", () => {
  const same = [tick(0), tick(1), tick(2)];
  const frames = framesOf(same, "skip");
  // 三帧三表全同 → 只留首帧,末帧不是首帧 → 补末帧。于是 skip 之后的帧是 [0, 2]。
  expect(frames.map((frame) => frame.tick.tick)).toEqual([0, 2]);
});

it("skip:资源变化也留帧(只比 units 会丢掉这一帧)", () => {
  const frames = framesOf([tick(0), tick(1, { resources: 9 }), tick(2, { resources: 9 })], "skip");
  expect(frames.map((frame) => frame.tick.tick)).toEqual([0, 1, 2]);
});

it("skip:会产生两帧(变化帧与末尾帧),不会把变化帧压没", () => {
  const frames = framesOf([tick(0), tick(1), tick(2), tick(3, { x: 5 }), tick(4)], "skip");
  // 0 与 1/2 全同 → 留 0;3 变了 → 留 3;4 与 3 全同但它是末帧 → 补上。
  expect(frames.map((frame) => frame.tick.tick)).toEqual([0, 3, 4]);
});

it("skip:末尾帧与上一帧全同时仍被保留(终局画面不能丢)", () => {
  const frames = framesOf([tick(0, { x: 3 }), tick(1, { x: 3 })], "skip");
  expect(frames.map((frame) => frame.tick.tick)).toEqual([0, 1]);
});

it("空 tick 序列:两套判据都返回空帧,时长 0 而不是 NaN", () => {
  expect(framesOf([], "even")).toEqual([]);
  expect(framesOf([], "skip")).toEqual([]);
  expect(durationSecOf([])).toBe(0);
});

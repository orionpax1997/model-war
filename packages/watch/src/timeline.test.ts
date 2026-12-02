/**
 * 时间映射:`framesOf` 的两套判据。
 *
 * 断言打的是**选帧结果**(哪几个 tick 成了帧、帧号与时间),不是内部的跳过计数——
 * 后者一改实现就红,而 `check` 真正关心的是「成片里有哪些帧」。
 */

import { expect, it } from "vitest";

import type { ReplayTickLine } from "@model-war/replay";

import { durationSecOf, FPS, framesOf, OPENING_FRAMES, withOpening } from "./timeline.js";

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
  const frames = framesOf([tick(0), tick(1), tick(2)], "even", 1);
  expect(frames.map((frame) => frame.tick.tick)).toEqual([0, 1, 2]);
  expect(frames.map((frame) => frame.index)).toEqual([0, 1, 2]);
  expect(frames.map((frame) => frame.timeSec)).toEqual([0, 1 / FPS, 2 / FPS]);
  expect(durationSecOf(frames)).toBe(3 / FPS);
});

it("skip:三表全同的连续段只留首帧(单位不动、资源不变)", () => {
  const same = [tick(0), tick(1), tick(2)];
  const frames = framesOf(same, "skip", 1);
  // 三帧三表全同 → 只留首帧,末帧不是首帧 → 补末帧。于是 skip 之后的帧是 [0, 2]。
  expect(frames.map((frame) => frame.tick.tick)).toEqual([0, 2]);
});

it("skip:资源变化也留帧(只比 units 会丢掉这一帧)", () => {
  const frames = framesOf(
    [tick(0), tick(1, { resources: 9 }), tick(2, { resources: 9 })],
    "skip",
    1,
  );
  expect(frames.map((frame) => frame.tick.tick)).toEqual([0, 1, 2]);
});

it("skip:会产生两帧(变化帧与末尾帧),不会把变化帧压没", () => {
  const frames = framesOf([tick(0), tick(1), tick(2), tick(3, { x: 5 }), tick(4)], "skip", 1);
  // 0 与 1/2 全同 → 留 0;3 变了 → 留 3;4 与 3 全同但它是末帧 → 补上。
  expect(frames.map((frame) => frame.tick.tick)).toEqual([0, 3, 4]);
});

it("skip:末尾帧与上一帧全同时仍被保留(终局画面不能丢)", () => {
  const frames = framesOf([tick(0, { x: 3 }), tick(1, { x: 3 })], "skip", 1);
  expect(frames.map((frame) => frame.tick.tick)).toEqual([0, 1]);
});

it("速度:只改同一 tick 停几帧,不改选哪些 tick,也不改每帧的 tick 事实", () => {
  const ticks = [tick(0), tick(1), tick(2, { x: 5 })];
  const fast = framesOf(ticks, "skip", 1);
  const slow = framesOf(ticks, "skip", 6);
  // 选帧结果完全相同:慢放不是多画几个 tick,是多停几帧。
  expect(new Set(slow.map((frame) => frame.tick.tick))).toEqual(
    new Set(fast.map((frame) => frame.tick.tick)),
  );
  expect(slow).toHaveLength(fast.length * 6);
  // 同一个 tick 的连续 6 帧必须指向同一份 tick 对象(不是 6 个插值出来的假状态)。
  expect(slow.slice(0, 6).every((frame) => frame.tick === slow[0]!.tick)).toBe(true);
  // 时长按时速放大 6 倍,帧号连续且时间 = 帧号/30。
  expect(durationSecOf(slow)).toBeCloseTo(durationSecOf(fast) * 6, 6);
  expect(slow.map((frame) => frame.index)).toEqual(slow.map((_, at) => at));
  expect(slow[5]!.timeSec).toBeCloseTo(5 / FPS, 6);
});

it("速度:非正或非有限值退回一 tick 一帧,不产生零帧成片", () => {
  // `framesOf` 是纯函数,防御的是直接调用者(参数校验在 render 的 parseOptions 里)。
  for (const speed of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
    const frames = framesOf([tick(0), tick(1)], "skip", speed);
    expect(frames).toHaveLength(2);
  }
});

it("空 tick 序列:两套判据都返回空帧,时长 0 而不是 NaN", () => {
  expect(framesOf([], "even")).toEqual([]);
  expect(framesOf([], "skip")).toEqual([]);
  expect(durationSecOf([])).toBe(0);
});

it("开场:150 帧在前,战斗帧整体后移,时间轴只有一份", () => {
  const battle = framesOf([tick(0), tick(1)], "skip", 1);
  const staged = withOpening(battle);
  expect(staged).toHaveLength(OPENING_FRAMES + 2);
  expect(staged.slice(0, OPENING_FRAMES).every((frame) => frame.stage === "opening")).toBe(true);
  const rest = staged.slice(OPENING_FRAMES);
  expect(rest.every((frame) => frame.stage === "battle")).toBe(true);
  expect(rest.map((frame) => frame.tick.tick)).toEqual([0, 1]);
  // 帧号与时间都从开场之后接着数,不出现两套坐标。
  expect(rest.map((frame) => frame.index)).toEqual([OPENING_FRAMES, OPENING_FRAMES + 1]);
  expect(rest[0]?.timeSec).toBeCloseTo(OPENING_FRAMES / FPS, 6);
});

it("开场动作:归位进度单调不减,且末帧已经就位", () => {
  const battle = framesOf([tick(0)], "even", 1);
  const staged = withOpening(battle);
  const progress = staged
    .filter((frame) => frame.stage === "opening")
    .map((frame) => frame.showcase ?? 0);
  expect(progress[0]).toBe(0);
  expect(progress.at(-1)).toBeCloseTo(1, 6);
  expect(progress.every((value, at) => at === 0 || value >= (progress[at - 1] ?? 0))).toBe(true);
});

it("开场暗罩:起步不透明、末段散尽,且不会为负", () => {
  const battle = framesOf([tick(0)], "even", 1);
  const staged = withOpening(battle);
  const veils = staged.filter((frame) => frame.stage === "opening").map((frame) => frame.veil ?? 0);
  expect(veils[0]).toBeGreaterThan(0);
  expect(veils.at(-1)).toBe(0);
  expect(veils.every((value) => value >= 0 && value <= 1)).toBe(true);
});

it("空帧序列插开场:返回空数组,不凭空造一段开场", () => {
  expect(withOpening([])).toEqual([]);
});

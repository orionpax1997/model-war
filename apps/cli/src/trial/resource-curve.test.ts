/**
 * 资源曲线摘要：纯累积器，喂构造出来的读数帧，断言压出来的四个数。
 *
 * 挂点与「为什么不补收官那一帧」归 `resource-curve.ts` 的头注；这里只钉读数的算法本身
 * （最低 / 最高 / 最长停滞 / 采样窗口）。
 */

import { expect, it } from "vitest";

import { createResourceCurveTracker } from "./resource-curve.js";

const frame = (resources: readonly number[]) => ({
  players: resources.map((value) => ({ resources: value })),
});

it("一帧都没喂过时交回 undefined：缺失不补零", () => {
  expect(createResourceCurveTracker(0).reading()).toBeUndefined();
});

it("最低与最高取窗口内的极值，窗口长度如实记下", () => {
  const tracker = createResourceCurveTracker(1);
  for (const value of [16, 12, 20, 4, 9]) {
    tracker.observe(frame([0, value, 0, 0]));
  }
  expect(tracker.reading()).toEqual({
    min: 4,
    max: 20,
    longestStagnationTicks: 0,
    observedTicks: 5,
  });
});

it("最长停滞数的是相邻两次采样相同的最长连续次数（首次采样不参与）", () => {
  const tracker = createResourceCurveTracker(0);
  // 16 → 16 → 16 是两次停滞；24 → 4 → 4 → 4 → 4 是三次，最长取后者。
  for (const value of [16, 16, 16, 24, 4, 4, 4, 4, 9]) {
    tracker.observe(frame([value, 0, 0, 0]));
  }
  expect(tracker.reading()).toMatchObject({ longestStagnationTicks: 3, observedTicks: 9 });
});

it("从头到尾一条直线：停滞等于窗口减一（「钱一直没动」与「采不到」靠 min === max 区分）", () => {
  const tracker = createResourceCurveTracker(2);
  for (let index = 0; index < 7; index += 1) {
    tracker.observe(frame([0, 0, 5, 0]));
  }
  expect(tracker.reading()).toEqual({
    min: 5,
    max: 5,
    longestStagnationTicks: 6,
    observedTicks: 7,
  });
});

it("只读候选座位：别的座位怎么变都不进摘要", () => {
  const tracker = createResourceCurveTracker(1);
  tracker.observe(frame([3, 16, 3, 3]));
  tracker.observe(frame([0, 16, 40, 40]));
  expect(tracker.reading()).toEqual({
    min: 16,
    max: 16,
    longestStagnationTicks: 1,
    observedTicks: 2,
  });
});

it("快照里没有这个座位时不当作一帧：未知不读成 0", () => {
  const tracker = createResourceCurveTracker(3);
  tracker.observe(frame([16, 16, 16]));
  tracker.observe(frame([16, 16, 16, 8]));
  expect(tracker.reading()).toEqual({
    min: 8,
    max: 8,
    longestStagnationTicks: 0,
    observedTicks: 1,
  });
});

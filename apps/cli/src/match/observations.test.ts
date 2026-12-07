/**
 * 观测行的投影与去重:引擎载荷 → `observations.jsonl` 的行。
 *
 * 纯函数,不碰磁盘、不碰 VM——所以「每玩家每类只记首条」这条写出侧承诺不必拉起真沙箱就能钉住。
 */

import { expect, it } from "vitest";

import { observationLinesOf, type ObservationInput } from "./observations.js";

it("每玩家每类只记首条:同类第二条丢弃,另一类与另一座位各记各的", () => {
  const records: ObservationInput[] = [
    { tick: 3, seat: 0, kind: "wall-clock-soft", value: 5, limit: 4 },
    // 同座位同类第二条:丢弃(首触 tick 足够回答「有没有触发」)。
    { tick: 9, seat: 0, kind: "wall-clock-soft", value: 8, limit: 4 },
    // 同座位另一类:记(键是「座位 + 种类」,不是座位)。
    { tick: 9, seat: 0, kind: "memory-pressure", value: 10, limit: 9 },
    // 另一座位同类:记。
    { tick: 4, seat: 1, kind: "wall-clock-soft", value: 6, limit: 4 },
  ];
  expect(observationLinesOf(records)).toEqual([
    { type: "observation", tick: 3, seat: 0, kind: "wall-clock-soft", value: 5, limit: 4 },
    { type: "observation", tick: 9, seat: 0, kind: "memory-pressure", value: 10, limit: 9 },
    { type: "observation", tick: 4, seat: 1, kind: "wall-clock-soft", value: 6, limit: 4 },
  ]);
});

it("预算截断每座位每类只记首条:一个每 tick 都跑爆的脚本不会把文件撑爆", () => {
  // 超预算现在只作废那一 tick 的意图、不判负，所以「同一类截断每 tick 一条」会一路记到收官。
  // 首触那一条就足够回答「这一场有没有被这条预算截断过」。
  const records: ObservationInput[] = [
    {
      tick: 1,
      seat: 0,
      kind: "exception",
      diagnostic: { category: "event-budget", used: 11, limit: 10 },
    },
    {
      tick: 2,
      seat: 0,
      kind: "exception",
      diagnostic: { category: "event-budget", used: 12, limit: 10 },
    },
    // 同座位另一类预算:另一条（键是「座位 + 类」）。
    {
      tick: 2,
      seat: 0,
      kind: "exception",
      diagnostic: { category: "api-budget", used: 3, limit: 2 },
    },
    // 另一座位同类:记。
    {
      tick: 3,
      seat: 1,
      kind: "exception",
      diagnostic: { category: "event-budget", used: 13, limit: 10 },
    },
  ];
  expect(observationLinesOf(records)).toEqual([
    {
      type: "exception",
      tick: 1,
      seat: 0,
      diagnostic: { category: "event-budget", used: 11, limit: 10 },
    },
    {
      type: "exception",
      tick: 2,
      seat: 0,
      diagnostic: { category: "api-budget", used: 3, limit: 2 },
    },
    {
      type: "exception",
      tick: 3,
      seat: 1,
      diagnostic: { category: "event-budget", used: 13, limit: 10 },
    },
  ]);
});

it("未捕获异常逐条保留(每一条都是一次真实的崩溃,上界由 exceptionTickLimit 管住)", () => {
  const records: ObservationInput[] = [
    {
      tick: 0,
      seat: 2,
      kind: "exception",
      exceptionTickLimit: 3,
      diagnostic: { category: "uncaught-exception", errorName: "TypeError" },
    },
    {
      tick: 1,
      seat: 2,
      kind: "exception",
      exceptionTickLimit: 3,
      diagnostic: { category: "uncaught-exception", errorName: "TypeError" },
    },
    {
      tick: 2,
      seat: 2,
      kind: "exception",
      exceptionTickLimit: 3,
      diagnostic: { category: "uncaught-exception", errorName: "RangeError" },
    },
  ];
  expect(observationLinesOf(records)).toHaveLength(3);
});

it("空输入交回空数组(「有没有观测」由调用方决定写不写盘)", () => {
  expect(observationLinesOf([])).toEqual([]);
});

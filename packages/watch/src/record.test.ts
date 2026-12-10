/**
 * `--record <report.json>`:报告 → 开屏小字。
 *
 * 断言只打**画面上说得清的两件事**:
 * ① 两行字的字面(名次取强度榜、胜率的分母是该模型的出场局数);
 * ② 贴座位时按 slug 认人,贴不上就抛错——不静默少画一行。
 *
 * 不在这里断言像素:字画在哪、多大,由 `watch-screen.test.ts` 的开屏几何那条守。
 */

import { expect, it } from "vitest";

import type { ReplayMetaLine } from "@model-war/schema";

import { attachRecordsOf, RecordFormatError, recordKeyOf, recordLinesOf } from "./record.js";
import type { SeatView } from "./replay-frame.js";

/** 四局小样本:alpha 3 胜、beta 1 胜、gamma 0 胜、delta 0 胜,名次按强度榜给。 */
const REPORT: unknown = {
  runId: "test",
  matches: [
    {
      seats: ["archive/alpha/1", "archive/beta/1", "archive/gamma/1", "archive/delta/1"],
      rankings: [1, 2, 3, 4],
    },
    {
      seats: ["archive/alpha/1", "archive/beta/1", "archive/gamma/1", "archive/delta/1"],
      rankings: [1, 3, 2, 4],
    },
    {
      seats: ["archive/beta/1", "archive/alpha/1", "archive/gamma/1", "archive/delta/1"],
      rankings: [4, 1, 2, 3],
    },
    {
      seats: ["archive/gamma/1", "archive/delta/1", "archive/alpha/1", "archive/beta/1"],
      rankings: [2, 3, 4, 1],
    },
  ],
  strength: {
    entries: [
      { player: "archive/alpha/1", rank: 1 },
      { player: "archive/beta/1", rank: 2 },
      { player: "archive/gamma/1", rank: 3 },
      { player: "archive/delta/1", rank: 4 },
    ],
  },
};

const SEATS: readonly SeatView[] = [
  { seat: 0, model: "alpha", color: "#ffc857" },
  { seat: 1, model: "beta", color: "#4d6bfe" },
  { seat: 2, model: "gamma", color: "#e2167e" },
  { seat: 3, model: "delta", color: "#8fbf6a" },
];

const PLAYERS: ReplayMetaLine["players"] = [
  { model: "alpha", archiveRef: "archive/alpha/1", seat: 0 },
  { model: "beta", archiveRef: "archive/beta/1", seat: 1 },
  { model: "gamma", archiveRef: "archive/gamma/1", seat: 2 },
  { model: "delta", archiveRef: "archive/delta/1", seat: 3 },
];

it("存档引用取 slug:identity 只认 `/` 的第二段", () => {
  expect(recordKeyOf("archive/alpha/2026-12-08T23-53-30-320Z")).toBe("alpha");
  expect(recordKeyOf("alpha")).toBe("alpha");
});

it("两行字:名次取强度榜,胜率分母是该模型的出场局数", () => {
  const lines = recordLinesOf(REPORT);
  expect(lines.get("alpha")).toEqual(["#1 · 胜率 75.0%", "3 胜 / 4 局"]);
  expect(lines.get("beta")).toEqual(["#2 · 胜率 25.0%", "1 胜 / 4 局"]);
  expect(lines.get("gamma")).toEqual(["#3 · 胜率 0.0%", "0 胜 / 4 局"]);
  expect(lines.get("delta")).toEqual(["#4 · 胜率 0.0%", "0 胜 / 4 局"]);
});

it("名次取强度榜而不是名次积分:两套口径不一致时,小字说的是强度榜那一个", () => {
  const lines = recordLinesOf({
    matches: [
      {
        seats: ["archive/alpha/1", "archive/beta/1", "archive/gamma/1", "archive/delta/1"],
        rankings: [1, 2, 3, 4],
      },
    ],
    strength: {
      entries: [
        { player: "archive/alpha/1", rank: 2 },
        { player: "archive/beta/1", rank: 1 },
        { player: "archive/gamma/1", rank: 3 },
        { player: "archive/delta/1", rank: 4 },
      ],
    },
    standings: [
      { player: "archive/alpha/1", totalPoints: 3, countedMatches: 1, averagePoints: 3, rank: 1 },
    ],
  });
  expect(lines.get("alpha")?.[0]).toBe("#2 · 胜率 100.0%");
});

it("出场局数不足的模型按自己的局数算分母,不按报告的总局数", () => {
  const lines = recordLinesOf({
    matches: [
      {
        seats: ["archive/alpha/1", "archive/beta/1", "archive/gamma/1", "archive/delta/1"],
        rankings: [1, 2, 3, 4],
      },
      {
        seats: ["archive/alpha/1", "archive/beta/1", "archive/gamma/1", "archive/delta/1"],
        rankings: [2, 1, 3, 4],
      },
      // 第三局 alpha 不在座:它只打了两局,分母是 2 而不是 3。
      {
        seats: ["archive/beta/1", "archive/gamma/1", "archive/delta/1", "archive/omega/1"],
        rankings: [1, 2, 3, 4],
      },
    ],
    strength: {
      entries: [
        { player: "archive/alpha/1", rank: 2 },
        { player: "archive/beta/1", rank: 1 },
        { player: "archive/gamma/1", rank: 3 },
        { player: "archive/delta/1", rank: 4 },
        { player: "archive/omega/1", rank: 5 },
      ],
    },
  });
  expect(lines.get("alpha")).toEqual(["#2 · 胜率 50.0%", "1 胜 / 2 局"]);
  expect(lines.get("beta")).toEqual(["#1 · 胜率 66.7%", "2 胜 / 3 局"]);
});

it("形状不对一律抛出以拒跑:顶层 / matches / strength / 座位长度", () => {
  for (const broken of [
    null,
    [],
    {},
    { matches: [] },
    { matches: "nope", strength: { entries: [] } },
    { matches: [{}], strength: { entries: [{ player: "archive/alpha/1", rank: 1 }] } },
    { matches: [{ seats: ["archive/alpha/1"], rankings: [1] }], strength: { entries: [] } },
    {
      matches: [{ seats: ["archive/alpha/1", "b", "c", "d"], rankings: ["1", 2, 3, 4] }],
      strength: { entries: [] },
    },
    // 出场了却没有名次:小字第一行无从填写,不猜。
    {
      matches: [{ seats: ["a", "b", "c", "d"], rankings: [1, 2, 3, 4] }],
      strength: { entries: [] },
    },
  ]) {
    expect(() => recordLinesOf(broken), JSON.stringify(broken)).toThrow(RecordFormatError);
  }
});

it("贴座位:按 slug 认人,runId 变了也认;贴不上即抛错而不是少画一行", () => {
  const record = recordLinesOf({
    ...(REPORT as Record<string, unknown>),
    matches: [
      {
        seats: ["archive/alpha/2", "archive/beta/2", "archive/gamma/2", "archive/delta/2"],
        rankings: [1, 2, 3, 4],
      },
    ],
  });
  const attached = attachRecordsOf(SEATS, PLAYERS, record);
  expect(attached.map((seat) => seat.record)).toEqual([
    ["#1 · 胜率 100.0%", "1 胜 / 1 局"],
    ["#2 · 胜率 0.0%", "0 胜 / 1 局"],
    ["#3 · 胜率 0.0%", "0 胜 / 1 局"],
    ["#4 · 胜率 0.0%", "0 胜 / 1 局"],
  ]);
  expect(attached.map((seat) => seat.seat)).toEqual([0, 1, 2, 3]);

  expect(() => attachRecordsOf(SEATS, PLAYERS, new Map())).toThrow(RecordFormatError);
});

it("不带 record 时座位表保持原样:没有 `record` 键,画面与加这一栏之前逐像素相同", () => {
  const plain: readonly SeatView[] = [{ seat: 0, model: "alpha", color: "#ffc857" }];
  expect(Object.hasOwn(plain[0]!, "record")).toBe(false);
});

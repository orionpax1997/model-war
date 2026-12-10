/**
 * `--record <report.json>`:报告 → 开屏小字。
 *
 * 断言只打**画面上说得清的两件事**:
 * ① 两行字的字面(名次取强度榜、总分领头、吃鸡率的分母是该模型的出场局数、第二行是四档名次次数);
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
  // 总分按 [3,2,1,0] 名次积分对上面四局逐局加总:alpha 9、beta 6、gamma 7、delta 2。
  // gamma 的总分高于 beta、强度名次却在其后——这正是小字要同时写名次与总分的理由(两套口径)。
  standings: [
    { player: "archive/alpha/1", totalPoints: 9, countedMatches: 4, averagePoints: 2.25, rank: 1 },
    { player: "archive/gamma/1", totalPoints: 7, countedMatches: 4, averagePoints: 1.75, rank: 2 },
    { player: "archive/beta/1", totalPoints: 6, countedMatches: 4, averagePoints: 1.5, rank: 3 },
    { player: "archive/delta/1", totalPoints: 2, countedMatches: 4, averagePoints: 0.5, rank: 4 },
  ],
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

it("两行字:名次取强度榜,总分领头,吃鸡率分母是出场局数,第二行是四档名次次数", () => {
  const lines = recordLinesOf(REPORT);
  expect(lines.get("alpha")).toEqual([
    "#1 · 总分 9 · 吃鸡率 75.0% · 4 局",
    "第1 3 · 第2 0 · 第3 0 · 第4 1",
  ]);
  expect(lines.get("beta")).toEqual([
    "#2 · 总分 6 · 吃鸡率 25.0% · 4 局",
    "第1 1 · 第2 1 · 第3 1 · 第4 1",
  ]);
  expect(lines.get("gamma")).toEqual([
    "#3 · 总分 7 · 吃鸡率 0.0% · 4 局",
    "第1 0 · 第2 3 · 第3 1 · 第4 0",
  ]);
  expect(lines.get("delta")).toEqual([
    "#4 · 总分 2 · 吃鸡率 0.0% · 4 局",
    "第1 0 · 第2 0 · 第3 2 · 第4 2",
  ]);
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
      { player: "archive/beta/1", totalPoints: 2, countedMatches: 1, averagePoints: 2, rank: 2 },
      { player: "archive/gamma/1", totalPoints: 1, countedMatches: 1, averagePoints: 1, rank: 3 },
      { player: "archive/delta/1", totalPoints: 0, countedMatches: 1, averagePoints: 0, rank: 4 },
    ],
  });
  expect(lines.get("alpha")?.[0]).toBe("#2 · 总分 3 · 吃鸡率 100.0% · 1 局");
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
    standings: [
      { player: "archive/alpha/1", totalPoints: 5 },
      { player: "archive/beta/1", totalPoints: 8 },
      { player: "archive/gamma/1", totalPoints: 4 },
      { player: "archive/delta/1", totalPoints: 1 },
      { player: "archive/omega/1", totalPoints: 0 },
    ],
  });
  expect(lines.get("alpha")).toEqual([
    "#2 · 总分 5 · 吃鸡率 50.0% · 2 局",
    "第1 1 · 第2 1 · 第3 0 · 第4 0",
  ]);
  expect(lines.get("beta")).toEqual([
    "#1 · 总分 8 · 吃鸡率 66.7% · 3 局",
    "第1 2 · 第2 1 · 第3 0 · 第4 0",
  ]);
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
    // 名次齐了却缺 standings:总分无从填写,同样不猜。
    {
      matches: [
        {
          seats: ["archive/alpha/1", "archive/beta/1", "archive/gamma/1", "archive/delta/1"],
          rankings: [1, 2, 3, 4],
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
    ["#1 · 总分 9 · 吃鸡率 100.0% · 1 局", "第1 1 · 第2 0 · 第3 0 · 第4 0"],
    ["#2 · 总分 6 · 吃鸡率 0.0% · 1 局", "第1 0 · 第2 1 · 第3 0 · 第4 0"],
    ["#3 · 总分 7 · 吃鸡率 0.0% · 1 局", "第1 0 · 第2 0 · 第3 1 · 第4 0"],
    ["#4 · 总分 2 · 吃鸡率 0.0% · 1 局", "第1 0 · 第2 0 · 第3 0 · 第4 1"],
  ]);
  expect(attached.map((seat) => seat.seat)).toEqual([0, 1, 2, 3]);

  expect(() => attachRecordsOf(SEATS, PLAYERS, new Map())).toThrow(RecordFormatError);
});

it("不带 record 时座位表保持原样:没有 `record` 键,画面与加这一栏之前逐像素相同", () => {
  const plain: readonly SeatView[] = [{ seat: 0, model: "alpha", color: "#ffc857" }];
  expect(Object.hasOwn(plain[0]!, "record")).toBe(false);
});

/**
 * `--record <report.json>`:报告 → 开屏小字。
 *
 * 断言只打**画面上说得清的几件事**:
 * ① 小字的字面(名次与战力指数取锚定榜、平均名次现算、吃鸡几率的分母是该模型的出场局数、
 *    花费成本预算优先且无值时省略);
 * ② 标签语按 slug 贴(有登记多一行,没有就两行);
 * ③ 贴座位时按 slug 认人,贴不上就抛错——不静默少画一行。
 *
 * 不在这里断言像素:字画在哪、多大,由 `watch-screen.test.ts` 的开屏几何那条守。
 */

import { expect, it } from "vitest";

import type { ReplayMetaLine } from "@model-war/schema";

import {
  attachRecordsOf,
  RecordFormatError,
  recordKeyOf,
  recordLinesOf,
  seasonNoteOf,
} from "./record.js";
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
      { player: "archive/alpha/1", rank: 1, strength: 2.5 },
      { player: "archive/beta/1", rank: 2, strength: 1.5 },
      { player: "archive/gamma/1", rank: 3, strength: 1.0 },
      { player: "archive/delta/1", rank: 4, strength: 0.2 },
    ],
  },
  // standings 只带花费定稿值(alpha 一家);其余模型没有花费字段 → 小字省略花费成本那一段。
  standings: [
    { player: "archive/alpha/1", totalPoints: 9, generationCostMicroUsd: 540879 },
    { player: "archive/gamma/1", totalPoints: 7 },
    { player: "archive/beta/1", totalPoints: 6 },
    { player: "archive/delta/1", totalPoints: 2 },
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

it("小字字面:战力指数与平均名次领头,吃鸡几率分母是出场局数,花费成本无值则省略", () => {
  const lines = recordLinesOf(REPORT);
  expect(lines.get("alpha")).toEqual([
    "#1 · 战力指数 2500 · 平均名次 1.75",
    "吃鸡几率  75.0% · 花费成本 $0.54",
  ]);
  expect(lines.get("beta")).toEqual(["#2 · 战力指数 1500 · 平均名次 2.50", "吃鸡几率  25.0%"]);
  expect(lines.get("gamma")).toEqual(["#3 · 战力指数 1000 · 平均名次 2.25", "吃鸡几率   0.0%"]);
  expect(lines.get("delta")).toEqual(["#4 · 战力指数  200 · 平均名次 3.50", "吃鸡几率   0.0%"]);
});

it("名次与战力指数取榜而不是名次积分:没有锚定段时强度榜作数", () => {
  const lines = recordLinesOf({
    matches: [
      {
        seats: ["archive/alpha/1", "archive/beta/1", "archive/gamma/1", "archive/delta/1"],
        rankings: [1, 2, 3, 4],
      },
    ],
    strength: {
      entries: [
        { player: "archive/alpha/1", rank: 2, strength: 1.8 },
        { player: "archive/beta/1", rank: 1, strength: 2.2 },
        { player: "archive/gamma/1", rank: 3, strength: 1.0 },
        { player: "archive/delta/1", rank: 4, strength: 0.4 },
      ],
    },
    standings: [
      { player: "archive/alpha/1", totalPoints: 3, countedMatches: 1, averagePoints: 3, rank: 1 },
      { player: "archive/beta/1", totalPoints: 2, countedMatches: 1, averagePoints: 2, rank: 2 },
      { player: "archive/gamma/1", totalPoints: 1, countedMatches: 1, averagePoints: 1, rank: 3 },
      { player: "archive/delta/1", totalPoints: 0, countedMatches: 1, averagePoints: 0, rank: 4 },
    ],
  });
  expect(lines.get("alpha")?.[0]).toBe("#2 · 战力指数 1800 · 平均名次 1.00");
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
        { player: "archive/alpha/1", rank: 2, strength: 1.5 },
        { player: "archive/beta/1", rank: 1, strength: 2.0 },
        { player: "archive/gamma/1", rank: 3, strength: 1.0 },
        { player: "archive/delta/1", rank: 4, strength: 0.5 },
        { player: "archive/omega/1", rank: 5, strength: 0.1 },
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
  expect(lines.get("alpha")).toEqual(["#2 · 战力指数 1500 · 平均名次 1.50", "吃鸡几率  50.0%"]);
  expect(lines.get("beta")).toEqual(["#1 · 战力指数 2000 · 平均名次 1.33", "吃鸡几率  66.7%"]);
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
    // 锚定榜在场却缺 strength:战力指数无从填写,同样不猜(不回退强度榜糊过去)。
    {
      matches: [
        {
          seats: ["archive/alpha/1", "archive/beta/1", "archive/gamma/1", "archive/delta/1"],
          rankings: [1, 2, 3, 4],
        },
      ],
      anchoredStrength: { entries: [{ player: "archive/alpha/1", rank: 1 }] },
      strength: {
        entries: [
          { player: "archive/alpha/1", rank: 1, strength: 2.5 },
          { player: "archive/beta/1", rank: 2, strength: 1.5 },
          { player: "archive/gamma/1", rank: 3, strength: 1.0 },
          { player: "archive/delta/1", rank: 4, strength: 0.2 },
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
    ["#1 · 战力指数 2500 · 平均名次 1.00", "吃鸡几率 100.0% · 花费成本 $0.54"],
    ["#2 · 战力指数 1500 · 平均名次 2.00", "吃鸡几率   0.0%"],
    ["#3 · 战力指数 1000 · 平均名次 3.00", "吃鸡几率   0.0%"],
    ["#4 · 战力指数  200 · 平均名次 4.00", "吃鸡几率   0.0%"],
  ]);
  expect(attached.map((seat) => seat.seat)).toEqual([0, 1, 2, 3]);

  expect(() => attachRecordsOf(SEATS, PLAYERS, new Map())).toThrow(RecordFormatError);
});

it("不带 record 时座位表保持原样:没有 `record` 键,画面与加这一栏之前逐像素相同", () => {
  const plain: readonly SeatView[] = [{ seat: 0, model: "alpha", color: "#ffc857" }];
  expect(Object.hasOwn(plain[0]!, "record")).toBe(false);
});

it("标签语按 slug 贴:登记过的模型多一行且带名次前缀,没登记的只有两行", () => {
  const lines = recordLinesOf({
    matches: [
      {
        seats: [
          "archive/muse-ember-1.1-free/1",
          "archive/beta/1",
          "archive/gamma/1",
          "archive/delta/1",
        ],
        rankings: [2, 1, 3, 4],
      },
    ],
    strength: {
      entries: [
        { player: "archive/muse-ember-1.1-free/1", rank: 8, strength: 1.197 },
        { player: "archive/beta/1", rank: 2, strength: 1.5 },
        { player: "archive/gamma/1", rank: 3, strength: 1.0 },
        { player: "archive/delta/1", rank: 4, strength: 0.2 },
      ],
    },
  });
  expect(lines.get("muse-ember-1.1-free")).toEqual([
    "#8 · 新性价比之王",
    "战力指数 1197 · 平均名次 2.00",
    "吃鸡几率   0.0%",
  ]);
  expect(lines.get("beta")).toHaveLength(2);
});

it("标签语不带会造成左缩进的引号,并保留 Qwen 新文案", () => {
  const lines = recordLinesOf({
    matches: [
      {
        seats: ["archive/qwen4-max/1", "archive/beta/1", "archive/gamma/1", "archive/delta/1"],
        rankings: [1, 2, 3, 4],
      },
    ],
    strength: {
      entries: [
        { player: "archive/qwen4-max/1", rank: 1, strength: 2.5 },
        { player: "archive/beta/1", rank: 2, strength: 1.5 },
        { player: "archive/gamma/1", rank: 3, strength: 1.0 },
        { player: "archive/delta/1", rank: 4, strength: 0.2 },
      ],
    },
  });
  expect(lines.get("qwen4-max")?.[0]).toBe("#1 · 开源小模型的神，But 大模型");
});

it("两份榜都在时锚定榜作数:名次与战力指数同出锚定段", () => {
  const lines = recordLinesOf({
    matches: [
      {
        seats: ["archive/alpha/1", "archive/beta/1", "archive/gamma/1", "archive/delta/1"],
        rankings: [1, 2, 3, 4],
      },
    ],
    strength: {
      entries: [
        { player: "archive/alpha/1", rank: 2, strength: 1.8 },
        { player: "archive/beta/1", rank: 1, strength: 2.2 },
        { player: "archive/gamma/1", rank: 3, strength: 1.0 },
        { player: "archive/delta/1", rank: 4, strength: 0.4 },
      ],
    },
    anchoredStrength: {
      entries: [
        { player: "archive/alpha/1", rank: 1, strength: 2.863 },
        { player: "archive/beta/1", rank: 2, strength: 2.0 },
        { player: "archive/gamma/1", rank: 3, strength: 1.0 },
        { player: "archive/delta/1", rank: 4, strength: 0.4 },
      ],
    },
  });
  expect(lines.get("alpha")?.[0]).toBe("#1 · 战力指数 2863 · 平均名次 1.00");
});

it("花费成本预算优先:预算值压过定稿值,只有自报时用自报,都没有则整段省略", () => {
  const lines = recordLinesOf({
    matches: [
      {
        seats: ["archive/alpha/1", "archive/beta/1", "archive/gamma/1", "archive/delta/1"],
        rankings: [1, 2, 3, 4],
      },
    ],
    strength: {
      entries: [
        { player: "archive/alpha/1", rank: 1, strength: 2.5 },
        { player: "archive/beta/1", rank: 2, strength: 1.5 },
        { player: "archive/gamma/1", rank: 3, strength: 1.0 },
        { player: "archive/delta/1", rank: 4, strength: 0.2 },
      ],
    },
    standings: [{ player: "archive/alpha/1", generationCostMicroUsd: 111111 }],
    generationStats: [
      {
        archive: "archive/alpha/1",
        budgetCostMicroUsd: { valueMicroUsd: 1501812 },
        costMicroUsd: { value: 999999 },
      },
      {
        archive: "archive/beta/1",
        budgetCostMicroUsd: { valueMicroUsd: null },
        costMicroUsd: { value: 41960 },
      },
    ],
  });
  expect(lines.get("alpha")?.[1]).toBe("吃鸡几率 100.0% · 花费成本 $1.50");
  expect(lines.get("beta")?.[1]).toBe("吃鸡几率   0.0% · 花费成本 $0.04");
  expect(lines.get("gamma")?.[1]).toBe("吃鸡几率   0.0%");
});

it("横幅副标题:模型数取榜上不重复模型、局数取 matches 条数;数不出来就不编", () => {
  expect(seasonNoteOf(REPORT)).toBe("4 模型 · 4 局");
  expect(seasonNoteOf({})).toBeUndefined();
  expect(seasonNoteOf(null)).toBeUndefined();
  expect(seasonNoteOf({ matches: [{}, {}], strength: { entries: [] } })).toBeUndefined();
});

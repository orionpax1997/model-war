import { expect, it } from "vitest";
import type { RankedMatch } from "./ranker.js";
import { anchoredStrengthBoardOf } from "./strength.js";

/**
 * 锚定强度(`anchoredStrengthBoardOf`)的用例:核心断言是**不变性**——往一季里加入新成员及其
 * 对局后,锚阵容成员的点估计与区间逐位不变;新成员只多一行自己的读数。另断言新成员的估计
 * 确实来自它对阵锚的对局、无证据时留白,与主榜同一条纪律。
 */

const ANCHORS = ["a", "b", "c", "d"] as const;

/** 一局四锚的对局:`ranks[i]` 是 `ANCHORS[i]` 的名次。 */
const quad = (matchId: string, ranks: readonly number[]): RankedMatch => ({
  matchId,
  standings: ANCHORS.map((player, index) => ({ player, rank: ranks[index] ?? 1 })),
});

/** 锚内一季:八局,每名锚各胜两局上下,拟合有据可依。 */
const anchorSeason: readonly RankedMatch[] = [
  quad("a1", [1, 2, 3, 4]),
  quad("a2", [1, 3, 4, 2]),
  quad("a3", [2, 1, 3, 4]),
  quad("a4", [3, 1, 4, 2]),
  quad("a5", [2, 3, 1, 4]),
  quad("a6", [4, 2, 1, 3]),
  quad("a7", [4, 3, 2, 1]),
  quad("a8", [3, 4, 2, 1]),
];

/** 新成员 x 对阵锚三人组的局:x 每局第一,其余按给定次序排 2/3/4。 */
const newcomerMatch = (matchId: string, trio: readonly [string, string, string]): RankedMatch => ({
  matchId,
  standings: [
    { player: "x", rank: 1 },
    { player: trio[0], rank: 2 },
    { player: trio[1], rank: 3 },
    { player: trio[2], rank: 4 },
  ],
});

const newcomerSeason: readonly RankedMatch[] = [
  newcomerMatch("x1", ["a", "b", "c"]),
  newcomerMatch("x2", ["a", "b", "d"]),
  newcomerMatch("x3", ["a", "c", "d"]),
  newcomerMatch("x4", ["b", "c", "d"]),
];

it("加入新成员及其对局后,锚成员的锚定读数逐位不变", () => {
  const base = anchoredStrengthBoardOf(anchorSeason, {
    players: [...ANCHORS],
    anchors: [...ANCHORS],
    bootstrapSamples: 8,
  });
  const extended = anchoredStrengthBoardOf([...anchorSeason, ...newcomerSeason], {
    players: [...ANCHORS, "x"],
    anchors: [...ANCHORS],
    bootstrapSamples: 8,
  });

  expect(extended.anchors).toEqual([...ANCHORS]);
  expect(extended.entries).toHaveLength(5);
  for (const player of ANCHORS) {
    const before = base.entries.find((entry) => entry.player === player);
    const after = extended.entries.find((entry) => entry.player === player);
    expect(after?.rawStrength).toBe(before?.rawStrength);
    expect(after?.strength).toBe(before?.strength);
    expect(after?.matchesPlayed).toBe(before?.matchesPlayed);
    expect(after?.interval).toEqual(before?.interval);
  }
});

it("新成员的读数来自它对阵锚的对局:全胜者估到平均之上", () => {
  const board = anchoredStrengthBoardOf([...anchorSeason, ...newcomerSeason], {
    players: [...ANCHORS, "x"],
    anchors: [...ANCHORS],
    bootstrapSamples: 8,
  });
  const newcomer = board.entries.find((entry) => entry.player === "x");
  expect(newcomer?.matchesPlayed).toBe(4);
  expect(newcomer?.rawStrength ?? 0).toBeGreaterThan(0);
  expect(newcomer?.strength ?? 0).toBeGreaterThan(1.5);
});

it("没有对阵锚的局的新成员留白:零局、零点、区间为空", () => {
  const board = anchoredStrengthBoardOf(anchorSeason, {
    players: [...ANCHORS, "x"],
    anchors: [...ANCHORS],
    bootstrapSamples: 8,
  });
  const newcomer = board.entries.find((entry) => entry.player === "x");
  expect(newcomer?.matchesPlayed).toBe(0);
  expect(newcomer?.rawStrength).toBe(0);
  expect(newcomer?.interval).toEqual({ lower: null, upper: null });
});

it("锚阵容成员不在名册里直接抛错,不静默降级", () => {
  expect(() =>
    anchoredStrengthBoardOf(anchorSeason, {
      players: [...ANCHORS],
      anchors: ["a", "b", "c", "zzz"],
      bootstrapSamples: 8,
    }),
  ).toThrow(/不在本季参赛者名单里/);
});

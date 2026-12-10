/**
 * 比赛上下文包:「本场之前」口径、基地方位、身份对账。
 *
 * 钉三件事:①本场之后的局不进战绩(整季口径的反例);②名次按人均分并列同名次;
 * ③--match-id 指错场时身份对账拒跑,而不是给错场的战绩。
 */

import { expect, it } from "vitest";

import type { MapDefinition, ReplayMetaLine } from "@model-war/schema";

import { matchContextOf, RECENT_N } from "./match-context.js";
import { RecordFormatError } from "./record.js";
import type { SeatView } from "./replay-frame.js";

const SLUGS = ["alpha-1.0-free", "beta", "gamma", "delta"] as const;

const meta: ReplayMetaLine = {
  type: "meta",
  schemaVersion: 1,
  ruleset: "v3",
  quickjsWasiVersion: null,
  sandboxRuntimeHash: null,
  wasiClock: null,
  wasiRandomFill: null,
  wasiTimezoneOffset: null,
  timezoneOffset: "+08:00",
  mapHash: "e".repeat(64),
  seed: 7,
  players: SLUGS.map((slug, seat) => ({
    model: slug,
    archiveRef: `archive/${slug}/run1`,
    seat: seat as ReplayMetaLine["players"][number]["seat"],
  })),
  runner: "stub",
};

const map: MapDefinition = {
  name: "test-map",
  size: 20,
  rulesetMin: "v3",
  terrain: [],
  sites: [
    { id: 0, kind: "base", x: 2, y: 2, initialOwner: 0 },
    { id: 1, kind: "base", x: 17, y: 2, initialOwner: 1 },
    { id: 2, kind: "base", x: 2, y: 17, initialOwner: 2 },
    { id: 3, kind: "base", x: 17, y: 17, initialOwner: 3 },
  ],
  spawnUnits: [],
  variantSlots: [],
};

const seats: readonly SeatView[] = SLUGS.map((model, seat) => ({
  seat,
  model,
  color: `#c${seat}`,
}));

/** 一场报告局。seats 按座位 0..3,scores 是名次积分(与 reporter 的 perMatchScores 同形)。 */
const reportMatch = (
  matchId: string,
  mapName: string,
  rankings: readonly number[],
  scores: readonly number[],
) => ({
  matchId,
  map: mapName,
  seats: SLUGS.map((slug) => `archive/${slug}/run1`),
  rankings: [...rankings],
  perMatchScores: [...scores],
});

const report = (matches: readonly unknown[]) => ({ matches });

it("本场之前:名次/总分/胜场/近N场/该图胜率都只数本场之前的局", () => {
  const source = report([
    reportMatch("m0", "mapA", [1, 2, 3, 4], [3, 2, 1, 0]),
    reportMatch("m1", "mapB", [2, 1, 3, 4], [2, 3, 1, 0]),
    reportMatch("m-target", "mapA", [4, 3, 2, 1], [0, 1, 2, 3]),
    // 本场之后:成绩再好也不进「赛前」战绩。
    reportMatch("m-after", "mapA", [1, 2, 3, 4], [3, 2, 1, 0]),
  ]);
  const context = matchContextOf({ matchId: "m-target", source, meta, map, seats });
  expect(context).toMatchObject({ matchId: "m-target", map: "mapA", beforeScope: "report-order" });

  const [alpha, , gamma, delta] = context.players;
  // alpha:2 局 1 胜 5 分,人均 2.5 与 beta 并列第 1;该图(mapA)只在 m0 出场且胜。
  expect(alpha).toMatchObject({
    seat: 0,
    model: "alpha-1.0-free",
    displayName: "alpha-1.0",
    speechName: "alpha 1.0",
    base: { x: 2, y: 2 },
    screenPosition: "左上",
    before: {
      seasonRank: 1,
      totalPoints: 5,
      played: 2,
      wins: 1,
      recent: { n: RECENT_N, played: 2, wins: 1, winRate: 0.5 },
      mapRecord: { map: "mapA", played: 1, wins: 1, winRate: 1 },
    },
  });
  expect(context.players[1]).toMatchObject({ screenPosition: "右上", before: { seasonRank: 1 } });
  expect(context.players[2]).toMatchObject({ screenPosition: "左下", before: { seasonRank: 3 } });
  expect(delta).toMatchObject({
    screenPosition: "右下",
    before: {
      seasonRank: 4,
      totalPoints: 0,
      wins: 0,
      mapRecord: { played: 1, wins: 0, winRate: 0 },
    },
  });
  expect(gamma!.before.mapRecord).toEqual({ map: "mapA", played: 1, wins: 0, winRate: 0 });
});

it("首场:无人有战绩,胜率是 null 而不是 0(没出场 ≠ 全负)", () => {
  const source = report([reportMatch("m-first", "mapA", [1, 2, 3, 4], [3, 2, 1, 0])]);
  const context = matchContextOf({ matchId: "m-first", source, meta, map, seats });
  for (const player of context.players) {
    expect(player.before.played).toBe(0);
    expect(player.before.seasonRank).toBe(1);
    expect(player.before.recent.winRate).toBeNull();
    expect(player.before.mapRecord.winRate).toBeNull();
  }
});

it("指错场:座位身份与报告对不上即拒跑,不给错场的上下文包", () => {
  const source = report([
    {
      ...reportMatch("m-other", "mapA", [1, 2, 3, 4], [3, 2, 1, 0]),
      seats: ["archive/zeta/run1", ...SLUGS.slice(1).map((slug) => `archive/${slug}/run1`)],
    },
  ]);
  expect(() => matchContextOf({ matchId: "m-other", source, meta, map, seats })).toThrow(
    RecordFormatError,
  );
});

it("报告里没有这个 matchId:拒跑并指明", () => {
  const source = report([reportMatch("m0", "mapA", [1, 2, 3, 4], [3, 2, 1, 0])]);
  expect(() => matchContextOf({ matchId: "nope", source, meta, map, seats })).toThrow(
    /没有对局 nope/,
  );
});

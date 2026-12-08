/**
 * 及格线的五条判据：纯函数直测。
 *
 * 这里**不碰盘、不碰管线**：判决要能一条一条地读、一条一条地试，而「观测行怎么读出来」那一段
 * 由 `candidateMatchFactsOf` 的投影用例钉住。用夹具造事实而不是手写 JSONL：事实的五个字段与
 * 观测行的三个来源（终局摘要、行动事实、产线分解）必须一一对上，抄错一格就测不到真东西。
 */

import { describe, expect, it } from "vitest";

import type { TrialObservationLine } from "@model-war/schema";

import {
  CANDIDATE_HARVEST_FLOOR_PER_MATCH,
  CANDIDATE_SURVIVAL_FLOOR_TICKS,
  candidateMatchFactsOf,
  describeCandidateRejection,
  judgeCandidate,
  type CandidateMatchFacts,
} from "./pass-mark.js";
import { gridPlanFixture } from "./trial-plan.fixture.js";
import { fixtureReadings } from "./trial-grid.fixture.js";

/** 一整张网格的逐场事实；默认是**合格候选**，用例只覆盖它关心的那一格。 */
const factsOf = (
  overrides: Partial<CandidateMatchFacts> = {},
  count: number = gridPlanFixture().matches.length,
): readonly CandidateMatchFacts[] =>
  Array.from({ length: count }, (_, index) => ({
    matchIndex: index,
    rank: 2,
    survivalTicks: 240,
    attackCalls: 7,
    survivingCombatUnits: 1,
    producedCombatUnits: 3,
    harvestedAmount: 240,
    ...overrides,
  }));

const reasonsOf = (facts: readonly CandidateMatchFacts[]) => {
  const verdict = judgeCandidate(facts);
  return verdict.passed ? [] : verdict.reasons;
};

/** 去掉 `actionFacts`：`exactOptionalPropertyTypes` 下「缺席」要真的没有这个键。 */
const withoutActionFacts = (reading: TrialObservationLine): TrialObservationLine => {
  const copy = { ...reading };
  delete copy.actionFacts;
  return copy;
};

describe("及格线：一条都不踩就收下", () => {
  it("有战斗单位、打过仗、局有长有短、名次有起伏的候选通过", () => {
    const facts: readonly CandidateMatchFacts[] = [
      { ...factsOf()[0]!, rank: 1 },
      { ...factsOf()[1]!, rank: 3 },
      { ...factsOf()[2]!, rank: 4 },
      { ...factsOf()[3]!, survivalTicks: 187 },
      { ...factsOf()[4]!, survivalTicks: 600 },
      { ...factsOf()[5]!, attackCalls: 0 },
      { ...factsOf()[6]!, attackCalls: 41 },
      { ...factsOf()[7]!, producedCombatUnits: 0, survivingCombatUnits: 0 },
    ];
    expect(judgeCandidate(facts)).toEqual({ passed: true, reasons: [] });
  });

  it("一格事实都没有时不构成拒收理由（缺场在上游已拦，这里不替它判）", () => {
    expect(judgeCandidate([])).toEqual({ passed: true, reasons: [] });
  });
});

describe("及格线：五条判据各自可测", () => {
  it("只造农民（没造过战斗单位、终局也没有）被拒", () => {
    expect(reasonsOf(factsOf({ producedCombatUnits: 0, survivingCombatUnits: 0 }))).toEqual([
      "no-combat-units",
    ]);
  });

  it("每局都撑不到下限被拒", () => {
    expect(reasonsOf(factsOf({ survivalTicks: CANDIDATE_SURVIVAL_FLOOR_TICKS - 1 }))).toEqual([
      "all-short-matches",
    ]);
  });

  it("八局全垫底被拒", () => {
    expect(reasonsOf(factsOf({ rank: 4 }))).toEqual(["all-last-place"]);
  });

  it("造了兵也打了仗，但八局平均采不到东西：经济没转，照样拒", () => {
    // 盘上形状：产线九成是农民，那些农民却没被派去采矿，靠初始资源造了近战。
    expect(reasonsOf(factsOf({ harvestedAmount: 17 }))).toEqual(["no-economy"]);
  });

  it("一次攻击都没有、而每局都活过下限被拒", () => {
    expect(reasonsOf(factsOf({ attackCalls: 0 }))).toEqual(["no-attack"]);
  });

  it("同时踩几条时按声明顺序全列出来（只报第一条会让处方缺一半）", () => {
    expect(
      reasonsOf(
        factsOf({
          rank: 4,
          survivalTicks: 110,
          attackCalls: 0,
          producedCombatUnits: 0,
          survivingCombatUnits: 0,
          harvestedAmount: 0,
        }),
      ),
    ).toEqual(["no-combat-units", "all-short-matches", "no-economy", "all-last-place"]);
  });
});

describe("及格线：边界与「未知不等于零」", () => {
  it("存活窗口恰好等于下限不算短局", () => {
    expect(reasonsOf(factsOf({ survivalTicks: CANDIDATE_SURVIVAL_FLOOR_TICKS }))).toEqual([]);
  });

  it("只差一 tick 就算短局", () => {
    expect(reasonsOf(factsOf({ survivalTicks: CANDIDATE_SURVIVAL_FLOOR_TICKS - 1 }))).toEqual([
      "all-short-matches",
    ]);
  });

  it("打光了不算「零军队」（造过就说明它有军队，只是没保住）", () => {
    // 盘上真样本：deepseek 的一轮八局终局战斗单位全为 0，却打了 816 次攻击、均分 1.38。
    expect(reasonsOf(factsOf({ producedCombatUnits: 5, survivingCombatUnits: 0 }))).toEqual([]);
  });

  it("v1 观测行没有产线分解：那一格未知，不按「零军队」拒", () => {
    expect(reasonsOf(factsOf({ producedCombatUnits: undefined, survivingCombatUnits: 0 }))).toEqual(
      [],
    );
  });

  it("行动事实缺席：存活窗口与攻击次数未知，短局与零攻击两条都不触发", () => {
    expect(reasonsOf(factsOf({ survivalTicks: undefined, attackCalls: undefined }))).toEqual([]);
  });

  it("零攻击但有一局是秒崩的，不算「活得够久」，那一局留给短局另一条判据", () => {
    const facts = factsOf({ attackCalls: 0 });
    expect(reasonsOf([...facts.slice(1), { ...facts[0]!, survivalTicks: 100 }])).toEqual([]);
  });

  it("终局摘要缺席：名次未知，不按「全垫底」拒", () => {
    expect(reasonsOf(factsOf({ rank: undefined }))).toEqual([]);
  });

  it("八局平均恰好等于采集下限不算「经济没转」", () => {
    expect(reasonsOf(factsOf({ harvestedAmount: CANDIDATE_HARVEST_FLOOR_PER_MATCH }))).toEqual([]);
  });

  it("平均只差一个单位就低于下限", () => {
    expect(reasonsOf(factsOf({ harvestedAmount: CANDIDATE_HARVEST_FLOOR_PER_MATCH - 1 }))).toEqual([
      "no-economy",
    ]);
  });

  it("有一局采集量未知：平均就是未知，不按「经济没转」拒", () => {
    const facts = factsOf({ harvestedAmount: 0 });
    expect(reasonsOf([...facts.slice(1), { ...facts[0]!, harvestedAmount: undefined }])).toEqual(
      [],
    );
  });
});

describe("及格线：逐场事实从观测行投影出来", () => {
  it("座位按计划取（候选在四个座位上轮转，不认「恒 0 号位」），四个字段各就各位", () => {
    const plan = gridPlanFixture();
    const facts = candidateMatchFactsOf(fixtureReadings(plan, "0".repeat(64)), plan);
    expect(facts).toHaveLength(plan.matches.length);
    // 网格里候选坐 0/1/2/3 四个座位各两次：座位取错就会把陪练的名次当成候选的。
    const seats = plan.matches.map((match) => match.candidateSeat);
    expect([...seats].sort((left, right) => left - right)).toEqual([
      0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3,
    ]);
    for (const [index, fact] of facts.entries()) {
      expect(fact).toEqual({
        matchIndex: index,
        rank: 1,
        survivalTicks: CANDIDATE_SURVIVAL_FLOOR_TICKS + 64,
        attackCalls: 12,
        survivingCombatUnits: 1,
        producedCombatUnits: 2,
        harvestedAmount: 60,
      });
    }
    expect(judgeCandidate(facts).passed).toBe(true);
  });

  it("缺了行动事实的那一行：存活窗口与攻击次数是未知，不是零", () => {
    const plan = gridPlanFixture();
    const [first, ...rest] = fixtureReadings(plan, "0".repeat(64));
    expect(first).toBeDefined();
    // `exactOptionalPropertyTypes`：缺席要**去掉键**，不能写成 `undefined`。
    const facts = candidateMatchFactsOf([withoutActionFacts(first!), ...rest], plan);
    expect(facts[0]).toMatchObject({ survivalTicks: undefined, attackCalls: undefined });
    expect(facts[1]).toMatchObject({ survivalTicks: CANDIDATE_SURVIVAL_FLOOR_TICKS + 64 });
  });

  it("v1 行：产线分解是未知，短局那条判据仍按存活窗口工作", () => {
    const plan = gridPlanFixture();
    const readings = fixtureReadings(plan, "0".repeat(64), plan.matches.length, {
      survivalTicks: 110,
    });
    const facts = candidateMatchFactsOf(readings, plan);
    expect(facts[0]?.producedCombatUnits).toBe(2);
    expect(reasonsOf(facts)).toEqual(["all-short-matches"]);
  });

  it("只造农民的观测行（产线与终局都没战斗单位）一路推到拒收理由", () => {
    const plan = gridPlanFixture();
    const facts = candidateMatchFactsOf(
      fixtureReadings(plan, "0".repeat(64), plan.matches.length, {
        producedCombat: 0,
        survivingCombat: 0,
      }),
      plan,
    );
    expect(facts[0]).toMatchObject({ producedCombatUnits: 0, survivingCombatUnits: 0 });
    expect(reasonsOf(facts)).toEqual(["no-combat-units"]);
  });
});

describe("及格线：拒收理由要带上支撑它的数", () => {
  it("短局那一条写出存活窗口的跨度与下限", () => {
    const facts = [
      { ...factsOf()[0]!, survivalTicks: 101 },
      { ...factsOf()[1]!, survivalTicks: 123 },
    ];
    expect(describeCandidateRejection("all-short-matches", facts)).toBe(
      `每局都撑不到 ${String(CANDIDATE_SURVIVAL_FLOOR_TICKS)} tick(2 局存活窗口 101..123 tick)`,
    );
  });

  it("经济那一条写出整张网格的平均与下限", () => {
    const facts = factsOf({ harvestedAmount: 8 });
    expect(describeCandidateRejection("no-economy", facts)).toBe(
      `${String(facts.length)} 局平均只采到 8.0 资源(不到 ${String(CANDIDATE_HARVEST_FLOOR_PER_MATCH)}),经济从未真正运转`,
    );
  });

  it("五条理由各有一句人话（不共用同一句模板）", () => {
    const facts = factsOf();
    const texts = (
      ["no-combat-units", "all-short-matches", "no-attack", "no-economy", "all-last-place"] as const
    ).map((rejection) => describeCandidateRejection(rejection, facts));
    expect(new Set(texts).size).toBe(5);
    expect(texts[0]).toContain("产线订单");
    expect(texts[1]).toContain(String(CANDIDATE_SURVIVAL_FLOOR_TICKS));
    expect(texts[2]).toContain("attack 调用合计为 0");
    expect(texts[3]).toContain("经济从未真正运转");
    expect(texts[4]).toContain("名次 4/4");
  });
});

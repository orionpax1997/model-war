import { sha256Hex } from "./archive.js";
import { canonicalText } from "./trial-grid.js";
import {
  TRIAL_CANDIDATE_ID,
  TRIAL_GRID_MAP_NAMES,
  TRIAL_GRID_SEED_BASE,
  TRIAL_GRID_SEAT_COUNT,
  TRIAL_PLAN_VERSION,
  type TrialPlan,
  type TrialPlanMatch,
  type TrialPlanScript,
} from "@model-war/schema";

/** 三份夹具陪练：id 是角色限定写法（与 `loadSparringPool` 交回的同一形状）。 */
export const fixtureScripts: readonly TrialPlanScript[] = [
  { role: "top", id: "top:alpha", source: "archive:alpha/r1", scriptSha256: "1".repeat(64) },
  { role: "mid", id: "mid:beta", source: "archive:beta/r2", scriptSha256: "2".repeat(64) },
  { role: "last", id: "last:gamma", source: "archive:gamma/r3", scriptSha256: "3".repeat(64) },
] as const;

/**
 * gen 侧测试用的评测网格计划夹具（**不读盘**）。
 *
 * 场序与 runner 的派生规则同形（座位轮转 → 地图），摘要也按同一条规则现算
 * （正文的规范序列化 sha256）：选拔的读入端会 `checkTrialPlan` 一遍，摘要凑合的计划在那一步
 * 就会被拒——夹具得是**真计划**，否则测的就不是消费端而是夹具自己的缺陷。
 */
export const gridPlanFixture = (
  scripts: readonly TrialPlanScript[] = fixtureScripts,
): TrialPlan => {
  const maps = [
    { name: TRIAL_GRID_MAP_NAMES[0], sha256: "a".repeat(64) },
    { name: TRIAL_GRID_MAP_NAMES[1], sha256: "b".repeat(64) },
  ];
  const matches: TrialPlanMatch[] = [];
  const base = [TRIAL_CANDIDATE_ID, scripts[0]!.id, scripts[1]!.id, scripts[2]!.id];
  for (let rotation = 0; rotation < TRIAL_GRID_SEAT_COUNT; rotation += 1) {
    const offset = rotation % TRIAL_GRID_SEAT_COUNT;
    const seats = [
      ...base.slice(offset),
      ...base.slice(0, offset),
    ] as unknown as TrialPlanMatch["seats"];
    for (const [mapIndex, map] of maps.entries()) {
      const matchIndex = rotation * maps.length + mapIndex;
      matches.push({
        matchIndex,
        seed: TRIAL_GRID_SEED_BASE + matchIndex,
        seats,
        candidateSeat: seats.indexOf(TRIAL_CANDIDATE_ID) as 0 | 1 | 2 | 3,
        map: map.name,
        mapSha256: map.sha256,
      });
    }
  }
  const body = {
    version: TRIAL_PLAN_VERSION,
    ruleset: "v2",
    rulesetSha256: "9".repeat(64),
    sandboxRuntimeHash: "8".repeat(64),
    scripts,
    maps,
    matchesPerCandidate: matches.length,
    matches,
  };
  // 摘要 = 正文的规范序列化 sha256（与 runner 的 `hashOf` 同一条规则、同一份写法）。
  return { ...body, planSha256: sha256Hex(canonicalText(body)) };
};

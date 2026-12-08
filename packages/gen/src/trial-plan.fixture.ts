import { sha256Hex } from "./archive.js";
import { canonicalText } from "./trial-grid.js";
import {
  TRIAL_CANDIDATE_ID,
  TRIAL_GRID_COMBO_COUNT,
  TRIAL_GRID_MAP_NAMES,
  TRIAL_GRID_SEED_BASE,
  TRIAL_PLAN_VERSION,
  type TrialPlan,
  type TrialPlanMatch,
  type TrialPlanScript,
} from "@model-war/schema";

/** 四份夹具陪练：id 是角色限定写法（与 `loadSparringPool` 交回的同一形状）。 */
export const fixtureScripts: readonly TrialPlanScript[] = [
  { role: "top", id: "top:alpha", source: "archive:alpha/r1", scriptSha256: "1".repeat(64) },
  { role: "upper", id: "upper:beta", source: "archive:beta/r2", scriptSha256: "2".repeat(64) },
  { role: "lower", id: "lower:gamma", source: "archive:gamma/r3", scriptSha256: "3".repeat(64) },
  { role: "last", id: "last:delta", source: "archive:delta/r4", scriptSha256: "4".repeat(64) },
] as const;

/**
 * gen 侧测试用的评测网格计划夹具（**不读盘**）。
 *
 * 场序与 runner 的派生规则同形（组合 → 地图，座位号 = 角色序、组合 k 让候选坐座位 k），摘要也
 * 按同一条规则现算（正文的规范序列化 sha256）：选拔的读入端会 `checkTrialPlan` 一遍，摘要凑合
 * 的计划在那一步就会被拒——夹具得是**真计划**，否则测的就不是消费端而是夹具自己的缺陷。
 */
export const gridPlanFixture = (
  scripts: readonly TrialPlanScript[] = fixtureScripts,
): TrialPlan => {
  const maps = [
    { name: TRIAL_GRID_MAP_NAMES[0], sha256: "a".repeat(64) },
    { name: TRIAL_GRID_MAP_NAMES[1], sha256: "b".repeat(64) },
    { name: TRIAL_GRID_MAP_NAMES[2], sha256: "c".repeat(64) },
  ];
  const matches: TrialPlanMatch[] = [];
  for (let combo = 0; combo < TRIAL_GRID_COMBO_COUNT; combo += 1) {
    // 座位号 = 角色序；组合 k 让第 k 号角色轮空、候选补进第 k 号座位。
    const seats = scripts.map((script) => script.id) as unknown as [string, string, string, string];
    seats[combo] = TRIAL_CANDIDATE_ID;
    for (const [mapIndex, map] of maps.entries()) {
      const matchIndex = combo * maps.length + mapIndex;
      matches.push({
        matchIndex,
        seed: TRIAL_GRID_SEED_BASE + matchIndex,
        seats: [...seats],
        candidateSeat: combo as 0 | 1 | 2 | 3,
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

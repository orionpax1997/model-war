/**
 * 计划与网格汇总的合同（**单份 JSON 的形状**）：TypeScript 是形状真源，JSON Schema 手工对齐
 * ，跨字段关系不住在这里（归 runner 的 `checkTrialPlan` 与消费端的装载期断言）。
 *
 * 断言对象是外部可观察的形状：必填键集合与类型键集合一致、`additionalProperties: false`、
 * 版本/场数/座位域的常量与类型对齐。正例与缺字段/额外字段反例在 runner 侧的读入测试里跑
 * （那里才有 ajv/zod 的运行时校验器）；这里不引校验器——本包不得依赖任何包。
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import {
  TRIAL_GRID_COMBO_COUNT,
  TRIAL_GRID_MAP_NAMES,
  TRIAL_GRID_SEAT_COUNT,
  TRIAL_GRID_SUMMARY_JSON_SCHEMA,
  TRIAL_GRID_SUMMARY_VERSION,
  TRIAL_MATCHES_PER_CANDIDATE,
  TRIAL_PLAN_JSON_SCHEMA,
  TRIAL_PLAN_VERSION,
  TRIAL_SPARRING_LADDER,
  TRIAL_SPARRING_ROLE_LABELS,
  TRIAL_SPARRING_ROLE_ORDER,
  TRIAL_SPARRING_ROLES,
  type TrialGridMatch,
  type TrialGridScore,
  type TrialGridSummary,
  type TrialPlan,
  type TrialPlanMatch,
  type TrialPlanScript,
} from "./index.js";

type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

type PlanSchema = typeof TRIAL_PLAN_JSON_SCHEMA.properties;
type PlanKeys = keyof TrialPlan;
type SummaryKeys = keyof TrialGridSummary;

// 必填键集合 === 类型键集合：多一个少一个都会在这里红（与 `archive-meta` 同一手法）。
export type PlanRequiredKeysMatchType = Assert<Equals<PlanKeys, keyof PlanSchema>>;
export type PlanMatchKeysMatchType = Assert<
  Equals<keyof TrialPlanMatch, keyof PlanSchema["matches"]["items"]["properties"]>
>;
export type PlanScriptKeysMatchType = Assert<
  Equals<keyof TrialPlanScript, keyof PlanSchema["scripts"]["items"]["properties"]>
>;
export type SummaryRequiredKeysMatchType = Assert<
  Equals<SummaryKeys, keyof typeof TRIAL_GRID_SUMMARY_JSON_SCHEMA.properties>
>;
export type SummaryMatchKeysMatchType = Assert<
  Equals<
    keyof TrialGridMatch,
    keyof typeof TRIAL_GRID_SUMMARY_JSON_SCHEMA.properties.matches.items.properties
  >
>;
export type SummaryScoreKeysMatchType = Assert<
  Equals<
    keyof TrialGridScore,
    keyof typeof TRIAL_GRID_SUMMARY_JSON_SCHEMA.properties.score.properties
  >
>;

it("计划的单份 JSON 形状：闭合、必填齐全、版本与场数是常量", () => {
  expect(TRIAL_PLAN_JSON_SCHEMA.required).toEqual(Object.keys(TRIAL_PLAN_JSON_SCHEMA.properties));
  expect(TRIAL_PLAN_JSON_SCHEMA.additionalProperties).toBe(false);
  expect(TRIAL_PLAN_JSON_SCHEMA.properties.version).toEqual({ const: TRIAL_PLAN_VERSION });
  expect(TRIAL_PLAN_JSON_SCHEMA.properties.matchesPerCandidate).toEqual({
    const: TRIAL_MATCHES_PER_CANDIDATE,
  });
  expect(TRIAL_PLAN_JSON_SCHEMA.properties.matches).toMatchObject({
    type: "array",
    minItems: TRIAL_MATCHES_PER_CANDIDATE,
    maxItems: TRIAL_MATCHES_PER_CANDIDATE,
  });
  expect(TRIAL_PLAN_JSON_SCHEMA.properties.maps).toMatchObject({
    minItems: TRIAL_GRID_MAP_NAMES.length,
    maxItems: TRIAL_GRID_MAP_NAMES.length,
  });
  expect(TRIAL_PLAN_JSON_SCHEMA.properties.scripts).toMatchObject({
    minItems: TRIAL_SPARRING_ROLE_ORDER.length,
    maxItems: TRIAL_SPARRING_ROLE_ORDER.length,
  });
  // 网格的维度：12 = 4 种三份在座的组合 × 3 图（座位不是乘数：候选坐哪由组合号定）。
  expect(TRIAL_MATCHES_PER_CANDIDATE).toBe(12);
  expect(TRIAL_MATCHES_PER_CANDIDATE).toBe(TRIAL_GRID_COMBO_COUNT * TRIAL_GRID_MAP_NAMES.length);
  expect(TRIAL_GRID_MAP_NAMES).toHaveLength(3);
});

it("计划的嵌套形状同样闭合：脚本、地图、场次都不接受额外字段", () => {
  const items = TRIAL_PLAN_JSON_SCHEMA.properties;
  for (const nested of [items.scripts.items, items.maps.items, items.matches.items]) {
    expect(nested.additionalProperties).toBe(false);
    expect(nested.required).toEqual(Object.keys(nested.properties));
  }
  // 座位是定长四元组，候选座位域是 0..3。
  expect(items.matches.items.properties.seats).toMatchObject({ minItems: 4, maxItems: 4 });
  expect(items.matches.items.properties.candidateSeat).toEqual({
    type: "integer",
    minimum: 0,
    maximum: 3,
  });
  // 角色枚举与 TS 联合一致（含历史取值 `benchmark`）。
  expect(items.scripts.items.properties.role).toEqual({ enum: TRIAL_SPARRING_ROLES });
});

it("四份陪练的强弱序：角色表与陪练表逐位对齐，四档各一份", () => {
  // 座位号 = 角色序（runner 的 `buildTrialPlan` 依赖它），所以顺序不是自由排列：角色表的每一项
  // 必须与陪练表同一位置的角色相同，且四份恰好就是这四个角色。
  expect(TRIAL_SPARRING_ROLE_ORDER).toEqual(["top", "upper", "lower", "last"]);
  expect(TRIAL_SPARRING_LADDER.map((identity) => identity.role)).toEqual([
    ...TRIAL_SPARRING_ROLE_ORDER,
  ]);
  expect(new Set(TRIAL_SPARRING_LADDER.map((identity) => identity.id)).size).toBe(4);
  // 组合数 = 座位数：候选座位由组合号一一定住的前提（不等就得重新设计座位分配）。
  expect(TRIAL_GRID_COMBO_COUNT).toBe(TRIAL_GRID_SEAT_COUNT);
  expect(TRIAL_GRID_COMBO_COUNT).toBe(TRIAL_SPARRING_ROLE_ORDER.length);
  // 四份身份逐个钉了字节摘要，且是 64 位小写 hex。
  for (const identity of TRIAL_SPARRING_LADDER)
    expect(identity.scriptSha256).toMatch(/^[0-9a-f]{64}$/);
});

it("角色 → 中文讲法：表盖住全部角色，四档的写法与文档口径一致", () => {
  // 键集合 === 角色枚举：加一档角色而这里没补，编译期（`satisfies`）就该先拦，这条再兜一次读数的口径。
  expect(Object.keys(TRIAL_SPARRING_ROLE_LABELS)).toEqual([...TRIAL_SPARRING_ROLES]);
  // 五档各一种写法（两个角色共用一个中文词，报告与反馈里就分不出是哪一份）。
  expect(new Set(Object.values(TRIAL_SPARRING_ROLE_LABELS)).size).toBe(TRIAL_SPARRING_ROLES.length);
  // 网格用的四档：中文写法就是「榜首 / 次强 / 次弱 / 末位」，换个词 = 换给人看的话术。
  expect(TRIAL_SPARRING_ROLE_ORDER.map((role) => TRIAL_SPARRING_ROLE_LABELS[role])).toEqual([
    "榜首",
    "次强",
    "次弱",
    "末位",
  ]);
});

/**
 * 运行时代码里「角色 → **中文**」这一行的形状：表本身长这样，注释与散文不匹配它。
 * 值里要求有汉字，别的角色键表（例如 runner 的 `SOURCE_PREFIX_BY_ROLE`，值是 `archive:`）不算。
 */
const ROLE_LABEL_PAIR =
  /^\s*(benchmark|top|upper|lower|last)\s*:\s*"[^"]*[\u4e00-\u9fff][^"]*",?$/u;

/** 仓库根（本文件在 `packages/schema/src/` 下）。 */
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

/** `dir` 下的运行时代码，返回**相对仓库根**的路径（`*.test.ts` 与依赖树、构件除外）。 */
const runtimeSourcesUnder = (dir: string): readonly string[] =>
  readdirSync(join(repoRoot, dir), { withFileTypes: true }).flatMap((entry) => {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      return entry.name === "node_modules" || entry.name === "dist"
        ? []
        : runtimeSourcesUnder(relative);
    }
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [relative] : [];
  });

/** 全仓的运行时代码：各包的 `src`（`dist` 是同一份代码的编译产物，不算第二份）。 */
const runtimeSources = (): readonly string[] =>
  ["packages", "apps"].flatMap((root) =>
    readdirSync(join(repoRoot, root), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => runtimeSourcesUnder(`${root}/${entry.name}/src`)),
  );

it("角色 → 中文的表全仓只有一份：消费方从 schema 取，不另抄一张", () => {
  // 这一条不盯取值，盯**份数**：两张同值的表平时看不出来，改四档时只改一张就是静默漂移。
  // 扫的是运行时代码（`*.test.ts` 除外），形状是对象里的一行 `top: "榜首"`——散文里提到
  // 「榜首 / 次强」不算，所以扫到的每一个文件都真的持有一张表。
  const holders = runtimeSources().filter((path) =>
    readFileSync(join(repoRoot, path), "utf8")
      .split("\n")
      .some((line) => ROLE_LABEL_PAIR.test(line)),
  );
  expect(holders).toEqual(["packages/schema/src/trial-plan.ts"]);
});

it("网格汇总的形状：版本与计划同步、计划内联、逐场身份闭合、分数分母恒等于场数", () => {
  expect(TRIAL_GRID_SUMMARY_VERSION).toBe(TRIAL_PLAN_VERSION);
  expect(TRIAL_GRID_SUMMARY_JSON_SCHEMA.required).toEqual(
    Object.keys(TRIAL_GRID_SUMMARY_JSON_SCHEMA.properties),
  );
  expect(TRIAL_GRID_SUMMARY_JSON_SCHEMA.additionalProperties).toBe(false);
  expect(TRIAL_GRID_SUMMARY_JSON_SCHEMA.properties.version).toEqual({
    const: TRIAL_GRID_SUMMARY_VERSION,
  });
  // 计划原样内联：它的形状就是计划那一份（不另立一份会漂移的拷贝）。
  expect(TRIAL_GRID_SUMMARY_JSON_SCHEMA.properties.plan).toBe(TRIAL_PLAN_JSON_SCHEMA);
  // 分数：总分上界 = 场数 × 每场最高 3 分，均分上界仍是 3，分母恒等于场数。
  const score = TRIAL_GRID_SUMMARY_JSON_SCHEMA.properties.score;
  expect(score.additionalProperties).toBe(false);
  expect(score.required).toEqual(Object.keys(score.properties));
  expect(score.properties.totalPoints).toMatchObject({ maximum: 3 * TRIAL_MATCHES_PER_CANDIDATE });
  expect(score.properties.averagePoints).toMatchObject({ minimum: 0, maximum: 3 });
  // 分母归**计划**：形状层给正整数域。钉成 `const TRIAL_MATCHES_PER_CANDIDATE` 会把冻结在
  // 32 场网格上的入库样张读死（`packages/runner/src/fixtures/archive/v3-glyph-cluster/` 与
  // `v4-tool-call/`：候选写着 32，而它们的 `meta` 里没有 `plan`）；真关系由装载期断言判——
  // `.grid.json` 那条在 `packages/gen/src/trial-grid.ts` 的 `parseTrialGridSummary`，档案那条
  // 在 runner 的 `checkGridRelations`。这一条就是那个决定的机器半边。
  expect(score.properties.countedMatches).toEqual({ type: "integer", minimum: 1 });
  expect(TRIAL_GRID_SUMMARY_JSON_SCHEMA.properties.matches).toMatchObject({
    minItems: TRIAL_MATCHES_PER_CANDIDATE,
    maxItems: TRIAL_MATCHES_PER_CANDIDATE,
  });
  const matchItems = TRIAL_GRID_SUMMARY_JSON_SCHEMA.properties.matches.items;
  expect(matchItems.additionalProperties).toBe(false);
  expect(matchItems.required).toEqual(Object.keys(matchItems.properties));
});

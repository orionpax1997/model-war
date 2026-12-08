import { expect, it } from "vitest";

import {
  ACTION_API_NAMES,
  ACTION_EFFECT_NAMES,
  ACTION_ERROR_CODES,
  ACTION_ZERO_CALLS,
  ACTION_ZERO_ERRORS,
  SANDBOX_INJECTED_API_SYMBOL_CATALOG,
  TRIAL_OBSERVATION_JSON_SCHEMA,
  type ActionCallCounts,
  type ActionEffects,
  type ActionErrorCounts,
  type TrialUnitTable,
} from "./index.js";

type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;
type FactsSchema = typeof TRIAL_OBSERVATION_JSON_SCHEMA.properties.actionFacts.properties;

// 名字保持 readonly 定长字面量；JSON Schema 的静态属性与计数类型不能各自漂移。
export type ActionNamesAreReadonlyTuple = Assert<
  Equals<
    typeof ACTION_API_NAMES,
    readonly ["move", "moveTo", "attack", "harvest", "transfer", "spawnUnit"]
  >
>;
export type ActionErrorCodesAreReadonlyTuple = Assert<
  Equals<
    typeof ACTION_ERROR_CODES,
    readonly [
      "ERR_NOT_ENOUGH_RESOURCES",
      "ERR_INVALID_UNIT",
      "ERR_NOT_OWNER",
      "ERR_OUT_OF_RANGE",
      "ERR_INVALID_TARGET",
      "ERR_INVALID_SITE",
      "ERR_BAD_ARGS",
    ]
  >
>;
export type ActionEffectNamesAreReadonlyTuple = Assert<
  Equals<
    typeof ACTION_EFFECT_NAMES,
    readonly [
      "movedSteps",
      "harvestedAmount",
      "deliveredAmount",
      "captureEvents",
      "productionOrdersStarted",
    ]
  >
>;
export type ActionCallSchemaKeysMatchType = Assert<
  Equals<keyof FactsSchema["calls"]["properties"], keyof ActionCallCounts>
>;
export type ActionErrorsSchemaKeysMatchType = Assert<
  Equals<keyof FactsSchema["errors"]["properties"], keyof ActionErrorCounts>
>;
export type ActionErrorCodeSchemaKeysMatchType = Assert<
  Equals<
    keyof FactsSchema["errors"]["properties"][keyof ActionErrorCounts]["properties"],
    keyof ActionErrorCounts[keyof ActionErrorCounts]
  >
>;
export type ActionEffectsSchemaKeysMatchType = Assert<
  Equals<keyof FactsSchema["effects"]["properties"], keyof ActionEffects>
>;
// v2 的兵种分解：键集与终局单位表同一组四个兵种（两处都是「逐兵种计数表」）。
export type ProductionOrdersSchemaKeysMatchType = Assert<
  Equals<keyof FactsSchema["productionOrders"]["properties"], keyof TrialUnitTable>
>;

it("行动事实的行动名与错误码按公开注入面目录逐字投影", () => {
  expect(ACTION_API_NAMES).toEqual(
    SANDBOX_INJECTED_API_SYMBOL_CATALOG.filter((entry) => entry.kind === "action").map(
      (entry) => entry.symbol,
    ),
  );
  expect(ACTION_ERROR_CODES).toEqual(
    SANDBOX_INJECTED_API_SYMBOL_CATALOG.filter((entry) => entry.kind === "error-code").map(
      (entry) => entry.symbol,
    ),
  );
});

it("宿主行动聚合从 schema 公共入口取得完整零值模板", () => {
  expect(ACTION_ZERO_CALLS).toEqual({
    move: 0,
    moveTo: 0,
    attack: 0,
    harvest: 0,
    transfer: 0,
    spawnUnit: 0,
  });
  expect(Object.keys(ACTION_ZERO_ERRORS)).toEqual(ACTION_API_NAMES);
  for (const name of ACTION_API_NAMES) {
    expect(ACTION_ZERO_ERRORS[name]).toEqual({
      ERR_NOT_ENOUGH_RESOURCES: 0,
      ERR_INVALID_UNIT: 0,
      ERR_NOT_OWNER: 0,
      ERR_OUT_OF_RANGE: 0,
      ERR_INVALID_TARGET: 0,
      ERR_INVALID_SITE: 0,
      ERR_BAD_ARGS: 0,
    });
  }
});

it("行动事实从 schema 公共入口提供固定顺序的宿主效果名", () => {
  expect(ACTION_EFFECT_NAMES).toEqual([
    "movedSteps",
    "harvestedAmount",
    "deliveredAmount",
    "captureEvents",
    "productionOrdersStarted",
  ]);
});

it("行动事实 JSON Schema 的固定计数表闭合且只接受非负安全整数", () => {
  const facts = TRIAL_OBSERVATION_JSON_SCHEMA.properties.actionFacts.properties;
  const count = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
  for (const [table, names] of [
    [facts.calls, ACTION_API_NAMES],
    [facts.errors, ACTION_API_NAMES],
    [facts.effects, ACTION_EFFECT_NAMES],
  ] as const) {
    expect(table.type).toBe("object");
    expect(table.additionalProperties).toBe(false);
    expect(table.required).toEqual(names);
    expect(Object.keys(table.properties)).toEqual(names);
  }
  expect(Object.values(facts.calls.properties)).toEqual(ACTION_API_NAMES.map(() => count));
  expect(Object.values(facts.effects.properties)).toEqual(ACTION_EFFECT_NAMES.map(() => count));
  for (const name of ACTION_API_NAMES) {
    const errors = facts.errors.properties[name];
    expect(errors.type).toBe("object");
    expect(errors.additionalProperties).toBe(false);
    expect(errors.required).toEqual(ACTION_ERROR_CODES);
    expect(Object.keys(errors.properties)).toEqual(ACTION_ERROR_CODES);
    expect(Object.values(errors.properties)).toEqual(ACTION_ERROR_CODES.map(() => count));
  }
  expect(facts.observedTicks).toEqual(count);
  expect(facts.missingTicks).toEqual(count);
});

it("行动事实两个版本并存：v2 必带兵种分解，v1 的旧行不带", () => {
  const facts = TRIAL_OBSERVATION_JSON_SCHEMA.properties.actionFacts;
  expect(facts.properties.version).toEqual({ enum: [1, 2] });
  const conditionals = facts.allOf;
  expect(conditionals).toHaveLength(2);
  // 一个 schema 对象只有一个 if/then/else，两条跨字段条件用 allOf 并列。
  expect(conditionals.map((entry) => entry.if)).toEqual([
    { properties: { missingTicks: { const: 0 } } },
    { properties: { version: { const: 2 } } },
  ]);
  expect(conditionals[1]?.then).toEqual({ required: ["productionOrders"] });
  // 那一栏本身仍然是闭合的四键计数表。
  expect(facts.properties.productionOrders.type).toBe("object");
  expect(facts.properties.productionOrders.additionalProperties).toBe(false);
  expect(facts.properties.productionOrders.required).toEqual([
    "worker",
    "melee",
    "ranged",
    "cavalry",
  ]);
});

it("资源曲线摘要的四个数都是非负安全整数，采样窗口至少一帧", () => {
  const observed = TRIAL_OBSERVATION_JSON_SCHEMA.required;
  expect(observed).not.toContain("resourceCurve");
  expect(observed).not.toContain("economyDeadAtTick");
  const curve = TRIAL_OBSERVATION_JSON_SCHEMA.properties.resourceCurve;
  expect(curve.required).toEqual(["min", "max", "longestStagnationTicks", "observedTicks"]);
  expect(curve.additionalProperties).toBe(false);
  const count = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
  expect(curve.properties.min).toEqual(count);
  expect(curve.properties.max).toEqual(count);
  expect(curve.properties.longestStagnationTicks).toEqual(count);
  expect(curve.properties.observedTicks).toEqual({ ...count, minimum: 1 });
  // 「没发生」写成 null，「第 0 tick 发生」写成 0：两者必须都收，且不是同一个值。
  expect(TRIAL_OBSERVATION_JSON_SCHEMA.properties.economyDeadAtTick).toEqual({
    anyOf: [count, { type: "null" }],
  });
});

type TerminalSummary = import("./index.js").TrialTerminalSummary;
type TerminalPlayer = import("./index.js").TrialTerminalPlayer;
type TerminalSchema = typeof TRIAL_OBSERVATION_JSON_SCHEMA.properties.terminalSummary;
export type TerminalSummarySchemaKeysMatchType = Assert<
  Equals<keyof TerminalSchema["properties"], keyof TerminalSummary>
>;
export type TerminalPlayerSchemaKeysMatchType = Assert<
  Equals<keyof TerminalSchema["properties"]["players"]["items"]["properties"], keyof TerminalPlayer>
>;
export type TerminalUnitTableSchemaKeysMatchType = Assert<
  Equals<
    keyof TerminalSchema["properties"]["unitCosts"]["properties"],
    keyof TerminalSummary["unitCosts"]
  >
>;
export type TerminalWeightsSchemaKeysMatchType = Assert<
  Equals<
    keyof TerminalSchema["properties"]["weights"]["properties"],
    keyof TerminalSummary["weights"]
  >
>;
export type TerminalScoreSchemaKeysMatchType = Assert<
  Equals<
    keyof TerminalSchema["properties"]["players"]["items"]["properties"]["score"]["properties"],
    keyof TerminalPlayer["score"]
  >
>;

it("终局数据合同必填键与类型对齐，固定四方而旧记录的摘要可缺失", () => {
  const terminal = TRIAL_OBSERVATION_JSON_SCHEMA.properties.terminalSummary;
  expect(TRIAL_OBSERVATION_JSON_SCHEMA.required).not.toContain("terminalSummary");
  expect(terminal.required).toEqual(Object.keys(terminal.properties));
  expect(terminal.properties.players).toMatchObject({ type: "array", minItems: 4, maxItems: 4 });
  expect(terminal.properties.rankPoints).toMatchObject({ type: "array", minItems: 4, maxItems: 4 });
  const player = terminal.properties.players.items;
  expect(player.required).toEqual(Object.keys(player.properties));
  expect(player.additionalProperties).toBe(false);
  for (const table of [
    terminal.properties.unitCosts,
    terminal.properties.weights,
    player.properties.survivingUnits,
    player.properties.score,
  ]) {
    expect(table.required).toEqual(Object.keys(table.properties));
    expect(table.additionalProperties).toBe(false);
  }
});

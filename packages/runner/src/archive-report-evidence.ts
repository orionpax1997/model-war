import { z } from "zod";
import {
  ACTION_API_NAMES,
  ACTION_EFFECT_NAMES,
  ACTION_ERROR_CODES,
  FAILURE_CLASSIFICATIONS,
  USAGE_ENUM_FIELDS,
  TRIAL_TERMINAL_SUMMARY_JSON_SCHEMA,
  type TrialActionFacts,
  type TrialObservationLine,
  type TrialTerminalPlayer,
  type TrialTerminalSummary,
  type TrialUnitTable,
} from "@model-war/schema";

/** 报告自己的白名单：日志来自旧档或外部文件，不信任 gen 的写出投影。 */
export const objectOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export const numberOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const enumOf = <T extends string>(value: unknown, allowed: readonly T[]): T | null =>
  typeof value === "string" && allowed.includes(value as T) ? (value as T) : null;
/** 报告独立验证语义枚举；未知文本不能影响口径或进入报告。 */
export const usageEnumOf = (
  value: unknown,
  field: keyof typeof USAGE_ENUM_FIELDS,
): string | undefined =>
  value === undefined ? undefined : (enumOf(value, USAGE_ENUM_FIELDS[field]) ?? "unknown");
const statusOf = (value: unknown) =>
  enumOf(objectOf(value).status, ["unverified", "documented", "accepted", "unsupported"]);
const supportOf = (value: unknown) => ({
  official: statusOf(objectOf(value).official),
  channel: statusOf(objectOf(value).channel),
});

export const requestEvidenceOf = (value: unknown, configId: string) => {
  if (value === undefined) return null;
  const evidence = objectOf(value);
  const policy = objectOf(evidence.policy);
  const endpoint = objectOf(policy.endpoint);
  const reasoning = objectOf(policy.reasoning);
  const output = objectOf(policy.output);
  const transport = objectOf(evidence.transport);
  const cache = policy.cache === undefined ? null : objectOf(policy.cache);
  return {
    // 身份来自目录，不接受服务端模型名或任意证据字符串。
    configId,
    configIdMatches: evidence.configId === configId,
    endpointFamily: enumOf(evidence.endpointFamily, [
      "chat-completions",
      "messages",
      "responses",
      "generate-content",
    ]),
    endpoint: {
      family: enumOf(endpoint.family, [
        "chat-completions",
        "messages",
        "responses",
        "generate-content",
      ]),
      ...supportOf(endpoint),
    },
    reasoning: {
      intent: enumOf(reasoning.intent, ["high"]),
      control: enumOf(reasoning.control, [
        "unverified",
        "unsupported",
        "chat-effort",
        "responses-effort",
        "adaptive-effort",
        "thinking-enabled",
        "thinking-level",
      ]),
      budgetTokens: numberOf(reasoning.budgetTokens),
      ...supportOf(reasoning),
    },
    output: {
      field: enumOf(output.field, [
        "server-default",
        "max_tokens",
        "max_completion_tokens",
        "max_output_tokens",
      ]),
      maxTokens: numberOf(output.maxTokens),
      includesReasoning: enumOf(output.includesReasoning, ["yes", "no", "unknown"]),
      ...supportOf(output),
    },
    transport: {
      authentication: enumOf(transport.authentication, ["bearer", "api-key", "both"]),
      versionHeaderRecorded: typeof transport.anthropicVersion === "string",
    },
    cache:
      cache === null
        ? null
        : {
            mode: enumOf(cache.mode, ["none", "ephemeral", "ephemeral-1h"]),
            ...supportOf(cache),
          },
    backendIdentity: "unverified" as const,
  };
};
export type ReportRequestEvidence = ReturnType<typeof requestEvidenceOf>;

// 原协议的未知自由文本不能进入公开报告；披露记录状态而不回显未知值。
const stopValue = (value: unknown, allowed: readonly string[]) => ({
  value: enumOf(value, allowed),
  state:
    value === undefined
      ? "missing"
      : typeof value === "string" && allowed.includes(value)
        ? "recorded"
        : "unknown",
});
export const stopEvidenceOf = (value: unknown) => {
  const log = objectOf(value);
  const details = objectOf(log.stopDetails);
  return {
    finishReason: stopValue(log.finishReason, [
      "stop",
      "length",
      "unknown",
      "incomplete",
      "tool_calls",
      "content_filter",
    ]),
    status: stopValue(details.status, [
      "completed",
      "incomplete",
      "failed",
      "cancelled",
      "queued",
      "in_progress",
    ]),
    reason: stopValue(details.reason, [
      "stop",
      "length",
      "end_turn",
      "max_tokens",
      "stop_sequence",
      "tool_use",
      "pause_turn",
      "refusal",
      "model_context_window_exceeded",
      "max_output_tokens",
      "content_filter",
      "tool_calls",
      "function_call",
    ]),
  };
};
/** 投影值只能是白名单里的数值 / 布尔 / 已知枚举；嵌套对象也走同一套。 */
type ReportParamValue = number | string | boolean | ReportParamObject;
interface ReportParamObject {
  readonly [key: string]: ReportParamValue;
}
const EFFORTS = ["high", "medium", "low", "none", "minimal", "xhigh"] as const;
/** Google 族的三级思考档位（本仓只生产 `high`，读旧档时按同一白名单判）。 */
const THINKING_LEVELS = ["high", "medium", "low", "minimal"] as const;

/**
 * 生成参数的报告投影：**只披露白名单可判定的参数**（数值 / 布尔 / 已知枚举）。
 *
 * 两处同源共用它：`generationLog[].params`（逐轮）与 `optimization.candidates[].params`
 * （存档里「这一阶段实际发出了什么」）。`params` 是端点原生形状、由模型配置手写而来，
 * 所以它可能带自由文本（`stop` / `logit_bias` 的内容），也可能带本报告不认识的键——
 * 前者的值、后者的键名都不透传（hld §8.3：归档报告不公开任意自由文本）。
 */
export const paramsOf = (value: unknown) => {
  const params = objectOf(value);
  const projected: Record<string, ReportParamValue> = {};
  for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens", "seed"]) {
    const number = numberOf(params[key]);
    if (number !== null) projected[key] = number;
  }
  for (const key of ["temperature", "top_p", "presence_penalty", "frequency_penalty"]) {
    const number = params[key];
    if (typeof number === "number" && Number.isFinite(number)) projected[key] = number;
  }
  const effort = enumOf(params.reasoning_effort, EFFORTS);
  if (effort !== null) projected.reasoning_effort = effort;
  for (const key of ["reasoning", "output_config"]) {
    const nestedEffort = enumOf(objectOf(params[key]).effort, EFFORTS);
    if (nestedEffort !== null) projected[key] = { effort: nestedEffort };
  }
  const thinking = objectOf(params.thinking);
  const type = enumOf(thinking.type, ["adaptive", "enabled", "disabled"]);
  if (type !== null) {
    const budget = numberOf(thinking.budget_tokens);
    projected.thinking = { type, ...(budget === null ? {} : { budget_tokens: budget }) };
  }
  // generate-content 族的思考档位与 adaptive 中转扩展：枚举与布尔，没有自由文本。
  const thinkingConfig = objectOf(params.thinkingConfig);
  const thinkingLevel = enumOf(thinkingConfig.thinkingLevel, THINKING_LEVELS);
  const includeThoughts =
    typeof thinkingConfig.includeThoughts === "boolean" ? thinkingConfig.includeThoughts : null;
  if (thinkingLevel !== null || includeThoughts !== null)
    projected.thinkingConfig = {
      ...(thinkingLevel === null ? {} : { thinkingLevel }),
      ...(includeThoughts === null ? {} : { includeThoughts }),
    };
  if (typeof params.forceAdaptiveThinking === "boolean")
    projected.forceAdaptiveThinking = params.forceAdaptiveThinking;
  return {
    values: projected,
    // stop/logit_bias 内容有自由文本，只披露是否配置；未知键连键名都不透传。
    samplingBiasConfigured: [
      "temperature",
      "top_p",
      "seed",
      "presence_penalty",
      "frequency_penalty",
      "stop",
      "logit_bias",
    ].some((key) => Object.hasOwn(params, key)),
  };
};
// runner 是离线文件 consumer，不能为复用验证器依赖唯一联网的 gen 包；
// schema 只拥有纯数据合同。此处与 gen/terminal-summary 独立校验并投影同一合同，
// 保持相同的计分、身份、淘汰时间、competition rank 和并列积分规则。
const terminalSummarySchema = z.fromJSONSchema(
  JSON.parse(JSON.stringify(TRIAL_TERMINAL_SUMMARY_JSON_SCHEMA)) as z.core.JSONSchema.JSONSchema,
);

/**
 * 一场观测的**期待身份**：种子、候选座位与四个座位的选手 id。
 *
 * v1 历史档由旧表（三场单图、候选恒 0 号位、三份基准）给；v2 网格档逐场由计划给——
 * 所以报告不再硬编码「候选恒坐 0 号位」，也不用同一个种子表去卡两版档。
 */
export type ObservationMatch = {
  readonly seed: number;
  readonly candidateSeat: number;
  readonly seats: readonly [string, string, string, string];
};

const consistentPlayer = (
  summary: TrialTerminalSummary,
  player: TrialTerminalPlayer,
  seat: number,
  expectedPlayer: string,
): boolean => {
  const costTerms = [
    player.survivingUnits.worker * summary.unitCosts.worker,
    player.survivingUnits.melee * summary.unitCosts.melee,
    player.survivingUnits.ranged * summary.unitCosts.ranged,
    player.survivingUnits.cavalry * summary.unitCosts.cavalry,
  ];
  const cost = costTerms.reduce((sum, term) => sum + term, 0);
  const bases = player.controlledBases * summary.weights.baseScore;
  const resources = player.controlledResources * summary.weights.resourceScore;
  const units = Math.floor(cost / summary.weights.unitCostDivisor);
  const territory = bases + resources + units;
  return (
    player.seat === seat &&
    player.player === expectedPlayer &&
    [...costTerms, cost, bases, resources, units, territory].every(Number.isSafeInteger) &&
    player.survivingUnitCost === cost &&
    player.score.bases === bases &&
    player.score.resources === resources &&
    player.score.units === units &&
    player.territoryScore === territory &&
    // 步 5 会清空所有淘汰方点位，但异常淘汰可留下单位与单位分。
    (player.alive || (player.controlledBases === 0 && player.controlledResources === 0)) &&
    player.alive === (player.eliminatedAtTick === null) &&
    (player.eliminatedAtTick === null || player.eliminatedAtTick < summary.tick)
  );
};
const consistentRanks = (summary: TrialTerminalSummary): boolean => {
  const players = summary.players;
  const hasWinner = summary.reason === "victory" || summary.reason === "shortcut";
  const first = players.filter((player) => player.rank === 1);
  if (hasWinner && (first.length !== 1 || first[0]?.alive !== true)) return false;
  if (summary.reason === "all-eliminated" && players.some((player) => player.alive)) return false;
  // 步 5 的零/单存活结局先于步 7 timeout，故 timeout 至少两方存活。
  if (summary.reason === "timeout" && players.filter((player) => player.alive).length < 2)
    return false;
  const winner = hasWinner ? first[0] : undefined;
  if (summary.reason === "shortcut" && players.filter((player) => player.alive).length !== 1)
    return false;
  // 步 5 全点位判定需要非空点位表；只核对胜者有点位、非胜者零控点，不猜地图总数。
  if (
    summary.reason === "victory" &&
    (winner === undefined ||
      (winner.controlledBases === 0 && winner.controlledResources === 0) ||
      players.some(
        (player) =>
          player !== winner && (player.controlledBases !== 0 || player.controlledResources !== 0),
      ))
  )
    return false;
  const layer = (player: TrialTerminalPlayer): number =>
    player === winner ? 0 : player.alive ? 1 : 2;
  const key = (player: TrialTerminalPlayer): number =>
    player.alive ? player.territoryScore : (player.eliminatedAtTick ?? 0);
  return players.every((player) => {
    // competition rank = 严格排在本方之前的座位数 + 1；并列不占另一名次。
    const rank =
      1 +
      players.filter(
        (other) =>
          layer(other) < layer(player) ||
          (layer(other) === layer(player) && key(other) > key(player)),
      ).length;
    if (player.rank !== rank) return false;
    const tied = players.filter((other) => other.rank === rank).length;
    const interval = summary.rankPoints.slice(rank - 1, rank - 1 + tied);
    const total = interval.reduce((sum, points) => sum + points, 0);
    // 与生产记账的公共分母一致；安全整数中间值避免浮点舍入伪造积分。
    const scaled = total * (12 / tied);
    return (
      interval.length === tied &&
      Number.isSafeInteger(total) &&
      Number.isSafeInteger(scaled) &&
      player.rankPoints === scaled / 12
    );
  });
};

const unitsOf = (value: TrialUnitTable): TrialUnitTable => ({
  worker: value.worker,
  melee: value.melee,
  ranged: value.ranged,
  cavalry: value.cavalry,
});
const playerOf = (value: TrialTerminalPlayer): TrialTerminalPlayer => ({
  seat: value.seat,
  player: value.player,
  controlledBases: value.controlledBases,
  controlledResources: value.controlledResources,
  survivingUnits: unitsOf(value.survivingUnits),
  survivingUnitCost: value.survivingUnitCost,
  score: { bases: value.score.bases, resources: value.score.resources, units: value.score.units },
  territoryScore: value.territoryScore,
  rank: value.rank,
  rankPoints: value.rankPoints,
  alive: value.alive,
  eliminatedAtTick: value.eliminatedAtTick,
});

/** 优化试跑终局的公共读入边界；非法数据返回 null，缺失不能补成零分。 */
export const parseTerminalSummary = (
  value: unknown,
  expected: ObservationMatch,
): TrialTerminalSummary | null => {
  if (!terminalSummarySchema.safeParse(value).success) return null;
  // 仅在共享 JSON Schema 验证后恢复数据合同；公共出口始终显式逐字段重建。
  const summary = value as TrialTerminalSummary;
  if (
    summary.tick === 0 ||
    !Number.isInteger(expected.seed) ||
    summary.seed !== expected.seed ||
    !summary.players.every((player, seat) =>
      consistentPlayer(summary, player, seat, expected.seats[seat] ?? ""),
    ) ||
    !consistentRanks(summary)
  )
    return null;
  return {
    version: summary.version,
    seed: summary.seed,
    tick: summary.tick,
    reason: summary.reason,
    weights: {
      baseScore: summary.weights.baseScore,
      resourceScore: summary.weights.resourceScore,
      unitCostDivisor: summary.weights.unitCostDivisor,
    },
    unitCosts: unitsOf(summary.unitCosts),
    rankPoints: [
      summary.rankPoints[0],
      summary.rankPoints[1],
      summary.rankPoints[2],
      summary.rankPoints[3],
    ],
    players: [
      playerOf(summary.players[0]),
      playerOf(summary.players[1]),
      playerOf(summary.players[2]),
      playerOf(summary.players[3]),
    ],
  };
};

/**
 * 行动事实的白名单投影。两个版本都原样抄回：v1 只有订单总数，v2 多一栏兵种分解——
 * 「升号即拒读」在这里不成立（观测行是已归档的事实，见 `TrialActionFacts` 头注）。
 */
const actionFactsOf = (facts: TrialActionFacts): TrialActionFacts => {
  const common = {
    scriptSha256: facts.scriptSha256,
    seed: facts.seed,
    seat: facts.seat,
    complete: facts.complete,
    observedTicks: facts.observedTicks,
    missingTicks: facts.missingTicks,
    calls: Object.fromEntries(
      ACTION_API_NAMES.map((name) => [name, facts.calls[name]]),
    ) as TrialActionFacts["calls"],
    errors: Object.fromEntries(
      ACTION_API_NAMES.map((name) => [
        name,
        Object.fromEntries(ACTION_ERROR_CODES.map((code) => [code, facts.errors[name][code]])),
      ]),
    ) as TrialActionFacts["errors"],
    effects: Object.fromEntries(
      ACTION_EFFECT_NAMES.map((name) => [name, facts.effects[name]]),
    ) as TrialActionFacts["effects"],
  };
  // v2 的缺失在读入那道闸就被拒了（`archive-report.ts` 的行动事实校验），这里不再兜底。
  return facts.version === 2
    ? { version: 2, ...common, productionOrders: unitsOf(facts.productionOrders) }
    : { version: 1, ...common };
};

export type ReportObservationInput = Omit<TrialObservationLine, "terminalSummary"> & {
  readonly terminalSummary?: unknown;
};

/** 形状和行动归属验证后投影；终局使用报告独立的纯数据边界，不透传原观测对象。 */
export const observationEvidenceOf = (
  value: ReportObservationInput,
  expected: ObservationMatch,
): TrialObservationLine | null => {
  const summary = Object.hasOwn(value, "terminalSummary")
    ? parseTerminalSummary(value.terminalSummary, expected)
    : undefined;
  if (summary === null) return null;
  const facts = value.actionFacts;
  if (summary !== undefined && facts !== undefined && summary.seed !== facts.seed) return null;
  return {
    matchIndex: value.matchIndex,
    delivered: value.delivered,
    captures: value.captures,
    noScoreSource: value.noScoreSource,
    ...(summary === undefined ? {} : { terminalSummary: summary }),
    // 峰值、资源曲线与经济死亡同一条纪律：逐键抄写，不从原观测对象透传。
    ...(value.territoryPeak === undefined
      ? {}
      : {
          territoryPeak: {
            bases: value.territoryPeak.bases,
            resources: value.territoryPeak.resources,
            baseGain: value.territoryPeak.baseGain,
            resourceGain: value.territoryPeak.resourceGain,
            units: value.territoryPeak.units,
            territoryScore: value.territoryPeak.territoryScore,
            tick: value.territoryPeak.tick,
          },
        }),
    ...(value.resourceCurve === undefined
      ? {}
      : {
          resourceCurve: {
            min: value.resourceCurve.min,
            max: value.resourceCurve.max,
            longestStagnationTicks: value.resourceCurve.longestStagnationTicks,
            observedTicks: value.resourceCurve.observedTicks,
          },
        }),
    ...(Object.hasOwn(value, "economyDeadAtTick")
      ? { economyDeadAtTick: value.economyDeadAtTick }
      : {}),
    ...(facts === undefined ? {} : { actionFacts: actionFactsOf(facts) }),
  };
};

/**
 * 失败档的分类文本:白名单来自 `@model-war/schema` 的 `FAILURE_CLASSIFICATIONS`,
 * 与 `FailureClassification` 类型同一份字面量(类型由那个数组派生)——这里不再手写第二份
 * 枚举,加一档只需改那一个数组。
 * schema 不是 gen:读侧从真源包取形状是真源关系,不违反 hld §3.2 的「runner 不得 import gen」。
 */
export const failureClassificationOf = (value: unknown) =>
  enumOf(value, FAILURE_CLASSIFICATIONS) ?? "unknown";

/**
 * 一次传输尝试的细分（ `AttemptEvidence.failureKind`）：429 / 服务端 / 网络 / 超时。
 *
 * 真源在 `packages/gen/src/transport-error.ts`，而 runner **不得 import gen**（hld §3.2），
 * 日志行又是外部字节——所以这里按白名单独立验证：未知文本不猜成一个分类，也不折进别的格。
 * 返回 `null` = 这一行没记细分（历史档，或成功尝试）。
 */
export const attemptFailureKindOf = (
  value: unknown,
): "rate-limited" | "server" | "network" | "timeout" | null =>
  enumOf(value, ["rate-limited", "server", "network", "timeout"]);

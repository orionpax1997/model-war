import { USAGE_COST_FIELDS, USAGE_NUMERIC_FIELDS, USAGE_ENUM_FIELDS } from "@model-war/schema";
import type { EndpointFamily } from "./config.js";
import type { ModelResponse } from "./model-client.js";
import { isRecord } from "./record.js";
import {
  TransportError,
  transportFailureKindOf,
  type TransportFailureKind,
} from "./transport-error.js";

/** 用量口径：报告靠它选「哪个字段算输入 / 缓存」那一套读法。 */
export type UsageCaliber = "openai" | "anthropic";

/**
 * 端点族 → 用量口径（**缺省值**）。
 *
 * 报告靠 `usage_semantic` 选「哪个字段算输入 / 缓存」那一套读法；本包以前从不写它，于是多路径
 * 都有值时按容器顺序取第一个、冲突时置 `unknown`。端点族是本地已知事实，能给出一个不缺省的默认。
 * 但它不等于上游形状：chat 线协议也可能回 anthropic 字段，所以服务端回显过的口径不被覆盖。
 * Google 的 `usageMetadata` 自成一套，没有对应枚举，不写——不往枚举里塞第四个值。
 */
export const usageCaliberOf = (family: EndpointFamily): UsageCaliber | undefined =>
  family === "messages" ? "anthropic" : family === "generate-content" ? undefined : "openai";

const objectAt = (root: unknown, path: string): Record<string, unknown> => {
  const value =
    path === ""
      ? root
      : path
          .split(".")
          .reduce<unknown>(
            (parent, key) =>
              isRecord(parent) && Object.hasOwn(parent, key) ? parent[key] : undefined,
            root,
          );
  return isRecord(value) ? value : {};
};
const setProjected = (
  root: Record<string, unknown>,
  path: string,
  value: number | string | null,
): void => {
  const parts = path.split(".");
  const key = parts.pop()!;
  let parent = root;
  for (const part of parts) {
    if (!isRecord(parent[part])) parent[part] = {};
    parent = parent[part] as Record<string, unknown>;
  }
  parent[key] = value;
};

/**
 * 渠道标价金额在渠道 usage 里的位置：`opencode` 命名空间下的 `list_cost`（浮点美元）。
 *
 * 这里读的是**一个已知命名空间的已知键**，不是按 provider 名分支：usage 对象本来就带着这个
 * 命名空间，别的渠道没有这个键就跳过。它旁边那些 `tokens.*` / `allowance` 都不进档——前者与
 * 本仓的 token 字段不同源，后者是订阅额度扣减而不是花费。
 */
const LIST_COST_NAMESPACE = "opencode";
const LIST_COST_KEY = "list_cost";

/** 美元 → 微美元。写成整数：禁浮点门禁按字面量判，`1e6` 同样算浮点写法。 */
const MICRO_USD_PER_USD = 1000000;

/** 白名单里**由写侧归一**的键：不从原载荷的同名键拷贝，只认渠道那个已知路径。 */
const NORMALIZED_FIELDS: readonly string[] = USAGE_COST_FIELDS;

/**
 * 渠道这次响应自报的标价（浮点美元）→ 整数微美元；缺键、非数字、负值、超范围一律 `undefined`。
 *
 * 归一发生在写侧、只发生一次：落盘的是渠道**按目录价自报**的金额，不是实际扣费（订阅制下真实
 * 成本体现在额度扣减里）。读侧不重算、也不回写。
 */
const listCostMicroUsdOf = (usage: unknown): number | undefined => {
  const namespace = objectAt(usage, LIST_COST_NAMESPACE);
  if (!Object.hasOwn(namespace, LIST_COST_KEY)) return undefined;
  const value = namespace[LIST_COST_KEY];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  const microUsd = Math.round(value * MICRO_USD_PER_USD);
  return Number.isSafeInteger(microUsd) ? microUsd : undefined;
};

/** 只保留已知数字与语义枚举，不保存模型原文、prompt、错误体；重叠字段不相加。 */
export const projectUsage = (
  usage: unknown,
  caliber?: UsageCaliber,
): Readonly<Record<string, unknown>> | undefined => {
  if (!isRecord(usage)) return undefined;
  const projected: Record<string, unknown> = {};
  for (const [path, fields] of Object.entries(USAGE_NUMERIC_FIELDS)) {
    const parent = objectAt(usage, path);
    for (const key of fields) {
      // 金额不进逐键拷贝：它只由 `opencode.list_cost` 归一而来（函数末尾那一格），
      // 否则一个原载荷里的 `cost_micro_usd` 就能冒充本仓口径。
      if (NORMALIZED_FIELDS.includes(key)) continue;
      if (!Object.hasOwn(parent, key)) continue;
      const value = parent[key];
      if (
        value === null ||
        (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
      )
        setProjected(projected, path === "" ? key : `${path}.${key}`, value);
    }
  }
  for (const [path, allowed] of Object.entries(USAGE_ENUM_FIELDS)) {
    const parts = path.split(".");
    const key = parts.pop()!;
    const parent = objectAt(usage, parts.join("."));
    if (!Object.hasOwn(parent, key)) continue;
    const value = parent[key];
    if (typeof value === "string" && (allowed as readonly string[]).includes(value))
      setProjected(projected, path, value);
  }
  // 端点族口径只补缺省：回显描述的是服务端**实际采用的字段约定**，比我们按线协议推断的单一口径
  // 更贴近事实（Opus 兼容中转就是 chat 线协议 + anthropic 字段）。回显了任一字段就整对保留。
  const echoed =
    Object.hasOwn(projected, "usage_semantic") || Object.hasOwn(projected, "usage_source");
  // 空 usage 不能被口径字段伪装成「有读数」。
  if (caliber !== undefined && !echoed && Object.keys(projected).length > 0) {
    projected.usage_semantic = caliber;
    projected.usage_source = caliber;
  }
  // 金额是**归一出来的一格**，不是原载荷的同名键：渠道报的 `list_cost` 是浮点美元，落盘口径是
  // 整数微美元。放在口径块之后——只有金额、没有 token 的响应不该被口径字段伪装成有 token 读数。
  const costMicroUsd = listCostMicroUsdOf(usage);
  if (costMicroUsd !== undefined) projected.cost_micro_usd = costMicroUsd;
  return Object.keys(projected).length === 0 ? undefined : projected;
};

/**
 * 裁掉渠道自有命名空间（`opencode`），其余原样。
 *
 * 那一块整块不进档：`allowance` 是订阅额度扣减而不是花费，`tokens.*` 与本仓的 token 字段不同源，
 * 混进来就是两套口径互相冒充。金额另由 `listCostMicroUsdOf` 归一成 `cost_micro_usd`。
 */
const withoutChannelNamespace = (usage: Record<string, unknown>): Record<string, unknown> => {
  if (!Object.hasOwn(usage, LIST_COST_NAMESPACE)) return usage;
  const rest = { ...usage };
  delete rest[LIST_COST_NAMESPACE];
  return rest;
};

/**
 * 不投影的分支（模型没有 `generationPolicy`）写的是**原始 usage**：那条路径不按白名单裁剪。
 *
 * 两件事它仍要做，因为它们与「投影还是不投影」无关，只与**落盘口径**有关：
 * 1. 渠道自有命名空间整块裁掉（见 `withoutChannelNamespace`）；
 * 2. 金额那一格与投影路径同源同单位，否则同一个字段会一会儿是整数微美元、一会儿是渠道的
 *    原始浮点，读侧根本无法分辨。有归一值才补，没有就不产生这个键。
 */
export const withChannelCostMicroUsd = (usage: unknown): unknown => {
  if (!isRecord(usage)) return usage;
  const costMicroUsd = listCostMicroUsdOf(usage);
  const kept = withoutChannelNamespace(usage);
  return costMicroUsd === undefined ? kept : { ...kept, cost_micro_usd: costMicroUsd };
};

export type AttemptEvidence = {
  readonly attempt: number;
  readonly outcome: "response" | "transport-error";
  /**
   * 传输失败的细分;只有 `outcome === "transport-error"` 的尝试带它。
   *
   * 为什么不用原始状态码:读侧要的是「这是限流还是服务端坏了」,不是「哪个号段」。而它必须落盘
   * ——否则「重试救回来了」在数据里不存在,而「限流压力」恰恰主要由它体现。
   */
  readonly failureKind?: TransportFailureKind;
  /**
   * 拿到状态码时的原始号段(429 / 500 / 503 …)。
   *
   * `failureKind` 回答「这是哪类事」,它回答「当时到底吐了几号」——两者不能互相代替:同一个
   * `server` 档里,500 与 503 的处方不同(一个多半是上游路由没渠道,一个是对方过载),而过去
   * 只留前者,读档的人只能靠推。网络失败与超时没有状态码,这一格就缺席。
   */
  readonly status?: number;
  readonly finishReason?: string;
  readonly stopDetails?: ModelResponse["stopDetails"];
  readonly usage?: Readonly<Record<string, unknown>>;
};

/** 一条「这次尝试撞了传输失败」的证据。细分由 `TransportError` 自己报,读侧不解析文案。 */
export const transportFailureAttemptEvidence = (
  attempt: number,
  cause: unknown,
): AttemptEvidence =>
  cause instanceof TransportError
    ? {
        attempt,
        outcome: "transport-error",
        failureKind: transportFailureKindOf(cause),
        ...(cause.status === undefined ? {} : { status: cause.status }),
      }
    : { attempt, outcome: "transport-error" };

export const responseAttemptEvidence = (
  attempt: number,
  response: ModelResponse,
  caliber?: UsageCaliber,
): AttemptEvidence => {
  const usage = projectUsage(response.usage, caliber);
  return {
    attempt,
    outcome: "response",
    finishReason: response.finishReason,
    ...(response.stopDetails === undefined
      ? {}
      : {
          stopDetails: {
            ...(response.stopDetails.reason === undefined
              ? {}
              : { reason: response.stopDetails.reason }),
            ...(response.stopDetails.status === undefined
              ? {}
              : { status: response.stopDetails.status }),
          },
        }),
    ...(usage === undefined ? {} : { usage }),
  };
};

/**
 * 按**外部单价表**补录估算成本：把一次会话的 token 按类计价（未缓存输入 / 缓存读 / 缓存写 /
 * 输出），长上下文按阈值换档。
 *
 * ── 为什么价格不写在代码里 ──────────────────────────────────────────────────
 * 渠道价格会变，硬编码进仓库的表过期之后就是在撒谎，而且改价要重编代码。所以价格只从调用方
 * 给的一份 JSON 读入，`source` 与 `retrievedAt` 随表一起走，估算读数自带取证。
 *
 * ── 为什么按类计价，而不是「输入总数 × 单一单价」────────────────────────────
 * 缓存读/写的单价通常只有输入价的几分之一，而长会话里缓存读占输入的大头（`input` 是**总输入**，
 * 含缓存读与缓存写）。拿总输入乘输入价会系统性高估，所以先把输入拆成「未缓存 / 缓存读 / 缓存写」
 * 三段，再各按各的价。
 *
 * ── 为什么估算只在报告层 ────────────────────────────────────────────────────
 * 归档记事实，估算不是事实：它随单价表版本变，且与渠道后台账单天然有差额（失败档、探活、重试
 * 的请求不在归档的成功档里）。所以估算的结果只出现在报告里，**不写回 `meta.json`**；与渠道自报
 * 的标价并列展示、各占一列，**永不相加、永不互相覆盖**。
 *
 * ── 单位上的一个巧合，别写错 ────────────────────────────────────────────────
 * 单价按渠道目录的通行记法：**美元 / 百万 token**。于是
 * `token 数 × 单价 = 微美元`（1 token × 1 美元/百万 token = 1e-6 美元 = 1 微美元），
 * 金额因此可以整数落账、可精确相加，与仓库的计数口径一致。四舍五入只发生一次（逐轮一次）。
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { total, type ReportTotal } from "./report-total.js";

/** 一类 token 的单价（美元 / 百万 token）。 */
export type TokenPrices = {
  readonly input: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly cacheWrite5m?: number;
  readonly cacheWrite1h?: number;
  readonly output: number;
};

/**
 * 长上下文溢价档：请求的总输入超过 `thresholdInputTokens` 时，整轮换用这一组价。
 *
 * 只写要换的那几档，剩下的沿用基础价（渠道目录里 `>100k` 的 override 通常只改输入与输出）。
 * 「超过」是严格大于：等于阈值时仍是基础价，与目录写法一致。
 */
export type LongContextPrices = {
  readonly thresholdInputTokens: number;
  readonly input?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly cacheWrite5m?: number;
  readonly cacheWrite1h?: number;
  readonly output?: number;
};

export type ModelPrices = TokenPrices & {
  readonly longContext?: LongContextPrices;
};

/** 一份外部单价表：按模型 slug（= 存档目录名）查价，表的来源与抓取时刻随表走。 */
export type PricingTable = {
  readonly source: string;
  readonly retrievedAt: string;
  readonly currency: "USD";
  readonly priceUnit: "usd_per_million_tokens";
  readonly models: Readonly<Record<string, ModelPrices>>;
};

const TABLE_KEYS = ["source", "retrievedAt", "currency", "priceUnit", "models"] as const;
const MODEL_KEYS = [
  "input",
  "cacheRead",
  "cacheWrite",
  "cacheWrite5m",
  "cacheWrite1h",
  "output",
  "longContext",
] as const;
const LONG_CONTEXT_KEYS = ["thresholdInputTokens", ...MODEL_KEYS.slice(0, 6)] as const;

/** 表里只认这几档：写错键名（`cache_read`）会被当成错字段挡下来，而不是静默变成「没写价」。 */
const objectAt = (value: unknown, where: string): Readonly<Record<string, unknown>> => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`单价表 ${where} 必须是对象`);
  return value as Readonly<Record<string, unknown>>;
};

const rejectUnknownKeys = (
  value: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  where: string,
): void => {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length === 0) return;
  throw new Error(
    `单价表 ${where} 有不认识的字段 ${unknown.join(" / ")}（允许：${allowed.join(" / ")}）`,
  );
};

const priceOf = (value: unknown, where: string): number => {
  // 负价与非有限值都拒：估算宁可报错，也不产出一个负金额或 NaN。
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new Error(`单价表 ${where} 必须是非负有限数字（美元 / 百万 token）`);
  return value;
};

const pricesOf = (
  value: Readonly<Record<string, unknown>>,
  where: string,
): { readonly [key: string]: number } => {
  const priced: Record<string, number> = {};
  for (const key of MODEL_KEYS.slice(0, 6))
    if (value[key] !== undefined) priced[key] = priceOf(value[key], `${where}.${key}`);
  return priced;
};

const longContextOf = (raw: unknown, where: string): LongContextPrices => {
  const value = objectAt(raw, where);
  rejectUnknownKeys(value, LONG_CONTEXT_KEYS, where);
  const threshold = value.thresholdInputTokens;
  if (typeof threshold !== "number" || !Number.isSafeInteger(threshold) || threshold <= 0)
    throw new Error(`单价表 ${where}.thresholdInputTokens 必须是正整数（总输入超过它即换档）`);
  const prices = pricesOf(value, where);
  if (Object.keys(prices).length === 0)
    throw new Error(`单价表 ${where} 至少要给一档单价（不给就与基础价相同，那是写错的表）`);
  return {
    thresholdInputTokens: threshold,
    ...(prices.input === undefined ? {} : { input: prices.input }),
    ...(prices.cacheRead === undefined ? {} : { cacheRead: prices.cacheRead }),
    ...(prices.cacheWrite === undefined ? {} : { cacheWrite: prices.cacheWrite }),
    ...(prices.cacheWrite5m === undefined ? {} : { cacheWrite5m: prices.cacheWrite5m }),
    ...(prices.cacheWrite1h === undefined ? {} : { cacheWrite1h: prices.cacheWrite1h }),
    ...(prices.output === undefined ? {} : { output: prices.output }),
  };
};

const modelPricesOf = (raw: unknown, where: string): ModelPrices => {
  const value = objectAt(raw, where);
  rejectUnknownKeys(value, MODEL_KEYS, where);
  const input = priceOf(value.input, `${where}.input`);
  const output = priceOf(value.output, `${where}.output`);
  const prices = pricesOf(value, where);
  return {
    input,
    output,
    ...(prices.cacheRead === undefined ? {} : { cacheRead: prices.cacheRead }),
    ...(prices.cacheWrite === undefined ? {} : { cacheWrite: prices.cacheWrite }),
    ...(prices.cacheWrite5m === undefined ? {} : { cacheWrite5m: prices.cacheWrite5m }),
    ...(prices.cacheWrite1h === undefined ? {} : { cacheWrite1h: prices.cacheWrite1h }),
    ...(value.longContext === undefined
      ? {}
      : { longContext: longContextOf(value.longContext, `${where}.longContext`) }),
  };
};

/**
 * 校验并规整一份单价表（纯函数，输入通常来自 `JSON.parse`）。
 *
 * 严格到字段级：多一个键、少一个必填键、单位写错、价格是负价或非数字，都在这里抛错并指明位置。
 * 一份读不懂的价格表比没有表更危险——它会安静地算出一个错的金额，所以宁可让报告失败。
 */
export const parsePricingTable = (raw: unknown): PricingTable => {
  const value = objectAt(raw, "顶层");
  rejectUnknownKeys(value, TABLE_KEYS, "顶层");
  const source = value.source;
  if (typeof source !== "string" || source.trim() === "")
    throw new Error("单价表 source 必须是非空字符串：它是估算的取证之一（哪份目录、哪一版价）");
  const retrievedAt = value.retrievedAt;
  if (typeof retrievedAt !== "string" || !/^\d{4}-\d{2}-\d{2}/u.test(retrievedAt))
    throw new Error(
      "单价表 retrievedAt 必须是 ISO 日期或日期时间（抓取时刻），估算要能说清价的时点",
    );
  if (Number.isNaN(Date.parse(retrievedAt)))
    throw new Error(`单价表 retrievedAt 不是合法时刻：${retrievedAt}`);
  if (value.currency !== "USD")
    throw new Error("单价表 currency 目前只支持 USD（换汇是另一件事，本报告不做）");
  if (value.priceUnit !== "usd_per_million_tokens")
    throw new Error("单价表 priceUnit 必须是 usd_per_million_tokens（单位写错会差 100 万倍）");
  const models = objectAt(value.models, "models");
  const names = Object.keys(models).sort();
  if (names.length === 0) throw new Error("单价表 models 不能为空");
  const priced: Record<string, ModelPrices> = {};
  for (const name of names) {
    if (name.trim() === "") throw new Error("单价表 models 的模型名不能是空串");
    priced[name] = modelPricesOf(models[name], `models.${name}`);
  }
  return {
    source,
    retrievedAt,
    currency: "USD",
    priceUnit: "usd_per_million_tokens",
    models: priced,
  };
};

/** 读盘 + 校验。文件读不到或 JSON 不合法时抛出带路径的错，报告命令据此非零退出。 */
export const readPricingTable = (filePath: string): PricingTable => {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (cause) {
    throw new Error(
      `单价表 ${filePath} 读不到：${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    throw new Error(
      `单价表 ${filePath} 不是合法 JSON：${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  return parsePricingTable(raw);
};

/** 约定单价表在仓库根下的相对位置：`<root>/runs/pricing.json`。 */
export const DEFAULT_PRICING_RELATIVE_PATH = "runs/pricing.json";

/**
 * 给 CLI 薄壳定单价表：显式 `--pricing` 优先；没传时看约定路径 `<root>/runs/pricing.json`，
 * 有就用它，没有才保持「整格缺席」的旧语义。
 *
 * 约定路径放在 `runs/` 下是故意的：`runs/**` 被 gitignore，表仍是外部输入、仍不入库、
 * 仍由使用者按渠道目录自维护——只是把「每次手传路径」换成「在约定位置放一份、平时不用再传」。
 * 约定文件存在但读不懂时与显式传参一样抛错，绝不降级成「没给表」：那会让报告安静地少一列，
 * 读者会以为渠道没报、也没法估。库层（`estimateCostOf` 与各报告函数）不感知这个缺省，
 * 「不给表」在库层依然是整格缺席。
 */
export const readPricingTableOrDefault = (
  root: string,
  explicitPath: string | undefined,
): PricingTable | undefined => {
  if (explicitPath !== undefined) {
    return readPricingTable(resolve(root, explicitPath));
  }
  const defaultPath = join(root, ...DEFAULT_PRICING_RELATIVE_PATH.split("/"));
  return existsSync(defaultPath) ? readPricingTable(defaultPath) : undefined;
};

/** 一轮的 token 读数（只搬数字，缺项是 `null`——这一层不补 0）。 */
export type RoundTokenCounts = {
  readonly round: number;
  /** **总输入**（含缓存读与缓存写）。 */
  readonly input: number | null;
  readonly output: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly cacheWrite5m: number | null;
  readonly cacheWrite1h: number | null;
};

/**
 * 这一轮**为什么没有估算值**（闭集，不写自由文本）。
 *
 * - `model-not-in-table`：模型不在单价表里——该档估算为空，不猜、不用同类平均价兜底；
 * - `usage-incomplete`：拆不开输入（缺总输入 / 缺缓存读 / 表里要按写入计价却没有写入量）；
 * - `token-inconsistency`：拆出来是负数（缓存读 + 缓存写 > 总输入），说明字段口径对不上；
 * - `missing-price`：某类 token 有量、表里却没给它单价——不拿输入价顶替，也不当成免费。
 */
export type RoundCostUnpricedReason =
  | "model-not-in-table"
  | "usage-incomplete"
  | "token-inconsistency"
  | "missing-price";

export type ReportRoundCost = {
  readonly round: number;
  readonly costMicroUsd: number | null;
  /** 用的哪一档价；没有估算值时为 `null`。 */
  readonly tier: "base" | "long-context" | null;
  readonly unpriced: RoundCostUnpricedReason | null;
};

/**
 * 一档档的估算读数。
 *
 * `costMicroUsd` 与 token 合计同一个四格口径（`ReportTotal`）：记到全部轮才给 `value`，否则只给
 * 部分小计与覆盖轮数。`pricingSource` / `pricingRetrievedAt` 是这份钱的取证——价格表换了，读数
 * 就该换，读者得看得出它算的是哪一版价。
 */
export type ReportCostEstimate = {
  readonly pricingSource: string;
  readonly pricingRetrievedAt: string;
  /** 命中的单价表条目；`null` = 这个模型不在表里（这一档不估算）。 */
  readonly modelEntry: string | null;
  /** 该条目的长上下文阈值；`null` = 这一档没有溢价档（不会换价）。 */
  readonly longContextThresholdInputTokens: number | null;
  readonly costMicroUsd: ReportTotal;
  readonly rounds: readonly ReportRoundCost[];
};

const unpriced = (round: number, reason: RoundCostUnpricedReason): ReportRoundCost => ({
  round,
  costMicroUsd: null,
  tier: null,
  unpriced: reason,
});

/** 基础价与长上下文档的合并视图：换档只换表里写出来的那几档，其余沿用基础价。 */
const priceSetOf = (
  entry: ModelPrices,
  tier: "base" | "long-context",
): { readonly [key: string]: number | undefined } =>
  tier === "base"
    ? {
        input: entry.input,
        cacheRead: entry.cacheRead,
        cacheWrite: entry.cacheWrite,
        cacheWrite5m: entry.cacheWrite5m,
        cacheWrite1h: entry.cacheWrite1h,
        output: entry.output,
      }
    : { ...priceSetOf(entry, "base"), ...entry.longContext };

/** 缓存写是否按量计费：表里给了任一写入单价，就说明这一档的写入要钱。 */
const chargesCacheWrite = (entry: ModelPrices): boolean =>
  entry.cacheWrite !== undefined ||
  entry.cacheWrite5m !== undefined ||
  entry.cacheWrite1h !== undefined;

/**
 * 一轮的估算。
 *
 * 输入拆分：`总输入 − 缓存读 − 缓存写` = 未缓存输入。缓存写若在档里没有这一格：
 * - 表里也没有任何写入单价 ⇒ 这一档本来就不单独收写入费（OpenAI 系渠道的前缀缓存就是这样），
 *   于是不减、不计价，两者一致，不存在「该收没收到」的差额；
 * - 表里有写入单价 ⇒ 我们知道写入要钱、却不知道写了多少 ⇒ 这一轮不估算，不去假设它是 0。
 *
 * 缓存写的 TTL 分档（5m / 1h）在档里记到时分别按各档价，没记到时整笔按 `cacheWrite` 价；残余量
 * （总量 − 5m − 1h）仍按 `cacheWrite` 价，所以分档不会把同一批 token 算两遍。
 *
 * `reasoning` 不单独计价：两家的 `output` / `completion_tokens` 本来就含推理 token，另立一项就是
 * 把同一批 token 算两次。
 */
const costOfRound = (round: RoundTokenCounts, entry: ModelPrices): ReportRoundCost => {
  const { input, output, cacheRead, cacheWrite } = round;
  if (input === null || output === null || cacheRead === null)
    return unpriced(round.round, "usage-incomplete");
  if (cacheWrite === null && chargesCacheWrite(entry))
    return unpriced(round.round, "usage-incomplete");
  const writeTotal = cacheWrite ?? 0;
  const uncached = input - cacheRead - writeTotal;
  if (uncached < 0) return unpriced(round.round, "token-inconsistency");

  const tier =
    entry.longContext !== undefined && input > entry.longContext.thresholdInputTokens
      ? "long-context"
      : "base";
  const prices = priceSetOf(entry, tier);

  /** 一类 token 的价钱（微美元）；表里没有这一档的价就整轮不估算。 */
  const charges: number[] = [];
  const charge = (tokens: number, price: number | undefined): boolean => {
    if (tokens === 0) return true;
    if (price === undefined) return false;
    charges.push(tokens * price);
    return true;
  };

  if (!charge(uncached, prices.input)) return unpriced(round.round, "missing-price");
  if (!charge(cacheRead, prices.cacheRead)) return unpriced(round.round, "missing-price");
  if (!charge(output, prices.output)) return unpriced(round.round, "missing-price");

  const split5m = round.cacheWrite5m;
  const split1h = round.cacheWrite1h;
  if (split5m !== null && split1h !== null && split5m + split1h <= writeTotal) {
    if (!charge(split5m, prices.cacheWrite5m ?? prices.cacheWrite))
      return unpriced(round.round, "missing-price");
    if (!charge(split1h, prices.cacheWrite1h ?? prices.cacheWrite))
      return unpriced(round.round, "missing-price");
    if (!charge(writeTotal - split5m - split1h, prices.cacheWrite))
      return unpriced(round.round, "missing-price");
  } else if (split5m !== null && split1h !== null)
    return unpriced(round.round, "token-inconsistency");
  else if (!charge(writeTotal, prices.cacheWrite)) return unpriced(round.round, "missing-price");

  // 微美元 = token 数 × （美元 / 百万 token）；四舍五入只在这里发生一次。
  const costMicroUsd = Math.round(charges.reduce((sum, chargeValue) => sum + chargeValue, 0));
  if (!Number.isSafeInteger(costMicroUsd)) throw new Error("估算金额超出安全整数范围");
  return { round: round.round, costMicroUsd, tier, unpriced: null };
};

/**
 * 一档的估算：查表 → 逐轮计价 → 四格合计。
 *
 * 输入是**纯数字**，不依赖归档的类型形状：这一层的判据就是「给定这些 token 与这份表，算得出
 * 什么数」，与「报告从哪里读 token」是两件事。
 */
export const estimateCostOf = (input: {
  readonly model: string;
  readonly rounds: readonly RoundTokenCounts[];
  readonly expectedRounds: number;
  readonly table: PricingTable;
}): ReportCostEstimate => {
  const entry = Object.hasOwn(input.table.models, input.model)
    ? input.table.models[input.model]
    : undefined;
  const rounds =
    entry === undefined
      ? input.rounds.map((round) => unpriced(round.round, "model-not-in-table"))
      : input.rounds.map((round) => costOfRound(round, entry));
  return {
    pricingSource: input.table.source,
    pricingRetrievedAt: input.table.retrievedAt,
    modelEntry: entry === undefined ? null : input.model,
    longContextThresholdInputTokens: entry?.longContext?.thresholdInputTokens ?? null,
    costMicroUsd: total(
      rounds.map((round) => round.costMicroUsd),
      input.expectedRounds,
    ),
    rounds,
  };
};

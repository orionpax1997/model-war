/**
 * 传输韧性:把「发一次」包成「发到成功或到上限」(hld §2.2.6 / §7.4;契约 §2.1 / §4)。
 *
 * ── 为什么重试层在 `send` 之外,而不是让每个适配器自己退避 ──
 *
 * 「这一轮该不该重发」是一条**与厂商无关的判据**:429 / 网络失败 / 超时都可能重发成功,
 * 其余 4xx 只是浪费。真实适配器(`packages/gen/src/http/client.ts`)只负责把 HTTP 方言翻译成
 * `TransportError{retryable, status, timedOut, retryAfterMs}` 或 `ModelResponse`,退避策略收在这里一处;
 * 四个端点族共享同一套重试语义,不必各写一份。
 *
 * ── 四套预算,互不侵占 ──
 *
 * 原先只有一套预算,429 / 5xx / 网络失败 / 截断都从里面取号。agent 形态把每模型的调用数从 ~15
 * 抬到 30–60,「一次 429 花掉了本该留给网络抖动的耐心」这件事从理论变成常态,所以拆成四类
 * (5xx 那一档是后来加的,理由见下一段):
 *
 * | 类别 | 语义 | 策略 |
 * |---|---|---|
 * | `rate-limited`(429) | 服务端还好,只是现在不给你 | 长预算 + 听 `Retry-After` + 抖动 |
 * | `server`(5xx) | 服务端自己出了差错 | 三枪,`2s → 4s → 8s` |
 * | `connection`(网络失败 / 空闲超时) | 无语义的抖动 | 两枪,`1s → 2s` |
 * | `truncated`(`finishReason=length`) | 模型的输出形状,不是传输失败 | 一枪 |
 *
 * **5xx 曾经一次都不重试**,裁决是「服务端自己坏了,重发只是撞同一堵墙」。那条裁决建立在
 * 「5xx 意味着它一直坏」这个假设上,而中转站把假设打掉了:同一个渠道的 500/503 是**间歇**的
 * (`get_channel_failed` 与上游路由抖动),一枪不发给出的结论只是「这一刻它正好坏了」。所以
 * 5xx 现在有自己的预算,三枪 `2s → 4s → 8s`——比连接级更耐心,因为它是**对方**的时间尺度,
 * 比 429 短,因为它不是「等额度」而是「等它缓一下」。
 *
 * 事实与策略仍然分开住:`TransportError.retryable` 不撒谎(5xx 与 429 都是 `true`),
 * 是否值得等由本文件的 `classifyCause` 决定——两件事各有各的家。
 *
 * ── 不消耗协议轮数 ──
 *
 * 协议轮(`protocolRounds`)只数「校验驱动的迭代」。重试发生在**一次 `send` 之内**:messages
 * 不变、不追加,退避重发成功与否都不涨协议轮数。`pipeline.ts` 只把本包装的**成功**结果当作一轮的响应。
 *
 * ── 退避是工程参数,不进规则集 ──
 *
 * 退避参数(初始间隔 / 倍数 / 上限 / 最大重试 / 抖动)是 **gen 内部常量**:它们是运行韧性参数,
 * 不描述任何对局规则,因此**不进 `rulesets/*.json`**,也不进 `harnessDigest`:
 * 它们是**测量条件的抗噪设置**,不是模型能感知的行为面。
 */

import type { ModelResponse } from "./model-client.js";
import {
  TransportError,
  transportFailureKindOf,
  type TransportFailureKind,
} from "./transport-error.js";

/** 一类退避预算。`maxDelayMs` 是**单次**等待的封顶;`totalBudgetMs` 是**累计**等待的上限。 */
export type RetryBudget = {
  /** 最多重发几次(不含首次)。 */
  readonly maxRetries: number;
  /** 首次重试前的等待(毫秒)。 */
  readonly initialDelayMs: number;
  /** 每次退避的倍数。 */
  readonly multiplier: number;
  /** 单次等待的封顶(毫秒)。 */
  readonly maxDelayMs: number;
  /** 累计等待的上限(毫秒);缺席 = 只受 `maxRetries` 约束。 */
  readonly totalBudgetMs?: number;
};

/**
 * 退避参数(**工程参数,不进 `rulesets/*.json`**)。
 *
 * 第 n 次重试(1 起)前等 `min(initialDelayMs × multiplier^(n-1), maxDelayMs)` 毫秒,
 * 429 另取 `max(上式, Retry-After)` 并叠加向上抖动。
 */
export const RETRY = {
  /** 向上抖动的比例;只作用于 429。0.25 = 最多多等四分之一。 */
  jitterRatio: 0.25,
  /**
   * 429:五枪,单次封顶 60 s,累计封顶 300 s(= 会话总墙钟 3600 s 的 1/12)。
   *
   * 300 s 不是「好数字」,是**认输点**:超过这个量级,重跑一次会话已经比继续等便宜。
   * 配额耗尽型 429(等多久都不会好)由这个上限兜底,速率限制型由 `Retry-After` 兜底。
   */
  rateLimited: {
    maxRetries: 5,
    initialDelayMs: 1_000,
    multiplier: 2,
    maxDelayMs: 60_000,
    totalBudgetMs: 300_000,
  },
  /**
   * 5xx:三枪,`2s → 4s → 8s`,单次封顶 15 s。
   *
   * 单次封顶低是因为它的性质与 429 不同:429 是「等额度」,服务端可能明说要等 60 s;
   * 5xx 是「它刚缓过来没有」,等太久只是把一次会话的墙钟挪到别的模型身上。三枪之后仍然 5xx
   * 就是这一段时间里这条路由不通,会话级续跑(`SESSION_RESUME`)接在后面,那是另一个时间尺度的事。
   */
  server: {
    maxRetries: 3,
    initialDelayMs: 2_000,
    multiplier: 2,
    maxDelayMs: 15_000,
  },
  /** 连接级抖动(网络失败 / 空闲超时):两枪,`1s → 2s`,不设总预算——两枪的总量本来就可忽略。 */
  connection: {
    maxRetries: 2,
    initialDelayMs: 1_000,
    multiplier: 2,
    maxDelayMs: 2_000,
  },
  /** 截断:一枪。one-shot 下第二次仍截断即判传输失败;agent 形态改为格式反馈。 */
  truncation: {
    maxRetries: 1,
    initialDelayMs: 500,
    multiplier: 2,
    maxDelayMs: 2_000,
  },
} as const;

/** 退避预算的四个类别。其余 4xx 与普通 `Error` 不在这张表里——它们重发无益。 */
export type RetryClassification = "rate-limited" | "server" | "connection" | "truncated";

/** 类别 → 预算。两个命名空间刻意不合并:类别是失败的性质,预算是工程参数。 */
const budgetOf = (classification: RetryClassification): RetryBudget => {
  switch (classification) {
    case "rate-limited":
      return RETRY.rateLimited;
    case "server":
      return RETRY.server;
    case "connection":
      return RETRY.connection;
    case "truncated":
      return RETRY.truncation;
  }
};

/** 第 `retry` 次重发前该等多久(毫秒,未含抖动、未含 `Retry-After`)。 */
export const retryDelayMs = (budget: RetryBudget, retry: number): number =>
  Math.min(budget.initialDelayMs * budget.multiplier ** (retry - 1), budget.maxDelayMs);

/** 等待实现。测试注入一个只记录、不真等的实现,断言退避序列而不用真等几秒。 */
export type RetrySleep = (ms: number) => Promise<void>;

/** 抖动源。测试注入 `() => 0` 得到确定的等待序列,注入 `() => 0.999` 验上界。 */
export type RetryRandom = () => number;

const realSleep: RetrySleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** 端口把四家端点族的截断归一到 `"length"`(契约 §2.1):它是「重发同一轮」的判据。 */
export const isTruncated = (response: ModelResponse): boolean => response.finishReason === "length";

/** 重试耗尽 / 不可重试的收口形状。`pipeline.ts` 据它拼出 `transport` 分类的失败。 */
export type TransportFailure = {
  /** 实际尝试次数(含首次);不可重试时恒为 1。 */
  readonly attempts: number;
  /** 每次失败 / 截断各一条诊断,按发生序。 */
  readonly diagnostics: readonly string[];
  /** 一行人类可读原因。 */
  readonly message: string;
  /**
   * 最后一次失败是不是「重发可能成功」那一类。
   *
   * 它与 `attempts` 分开回答两件事:前者是「这事的性质」,后者是「已经花了几枪」。会话级续跑
   * (`loop.ts` 的 `SESSION_RESUME_LIMIT`)只认前一件——不可重试的 4xx 续跑一万次也一样。
   */
  readonly retryable: boolean;
  /** 最后一次失败的细分(连接级 / 429 / 5xx / 截断);普通错误缺席。 */
  readonly kind?: TransportFailureKind;
};

/**
 * 传输重试耗尽却被判定`可以再给一次机会`时,`pipeline.ts` 向上抛的那个错误。
 *
 * ── 为什么需要单独的类,而不是复用 `Error` + 读文案 ──
 *
 * `loop.ts` 要回答「这一次失败该不该续跑整场会话」,而它读不到重试层内部的账(退避序列、
 * 最后一枪的性质)。编进一个类里,则「能不能续」在抛出的那一刻就是可判定的,不必到收口处
 * 再从错误文案里挖。它与 `WallClockExhausted` 同构:两者都是「会话该不该停」的信号,
 * 而普通 `Error`(缺凭证、4xx)不是。
 */
export class TransportExhausted extends Error {
  /** 最后一次失败是否可重试(只有它为真时 loop 才考虑续跑)。 */
  readonly retryable: boolean;
  readonly kind?: TransportFailureKind;

  constructor(
    message: string,
    failure: {
      readonly retryable: boolean;
      readonly kind?: TransportFailureKind;
    },
  ) {
    super(message);
    this.name = "TransportExhausted";
    this.retryable = failure.retryable;
    if (failure.kind !== undefined) {
      this.kind = failure.kind;
    }
  }
}

export type RetryOutcome =
  | { readonly ok: true; readonly response: ModelResponse }
  | { readonly ok: false; readonly failure: TransportFailure };

const messageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** 一条诊断:区分「传输错误(带状态码更好定位)」与「非传输错误(缺凭证等普通 Error)」。 */
const describeError = (cause: unknown): string => {
  if (cause instanceof TransportError) {
    return cause.status === undefined
      ? `传输错误:${cause.message}`
      : `传输错误(HTTP ${String(cause.status)}):${cause.message}`;
  }
  return `非传输错误:${messageOf(cause)}`;
};

/**
 * 策略层:这次失败该不该再发一枪,该进哪套预算。
 *
 * `"fatal"` 不是「不该重发」的同义词——它涵盖三种不同的理由,由 `stopReasonOf` 分别叙述:
 * 请求本身有问题(其余 4xx)、服务端自己坏了(5xx)、以及根本不是传输问题(缺凭证等)。
 */
export const classifyCause = (cause: unknown): RetryClassification | "fatal" => {
  if (!(cause instanceof TransportError) || !cause.retryable) {
    return "fatal";
  }
  // 三种可重试的传输失败各有预算:429 是额度、5xx 是对方缓不缓得过来、其余是连接抖动。
  // 只有「不可重试的 TransportError」(其余 4xx)与普通 `Error`(缺凭证等)归 `fatal`。
  const kind = transportFailureKindOf(cause);
  return kind === "network" || kind === "timeout" ? "connection" : kind;
};

/** 不再重发时,一句话说清是哪种「不再」。 */
const stopReasonOf = (cause: unknown): string => {
  if (!(cause instanceof TransportError)) {
    return `不可重试的错误:${messageOf(cause)}`;
  }
  // 到这里的只有两种情况:400 一类的不可重试状态码,与根本不是传输问题的错误。
  return `不可重试的错误:${messageOf(cause)}`;
};

/**
 * 发到成功或到上限。
 *
 * - 429 → `rateLimited` 预算,等 `max(指数, Retry-After)` 封顶 60 s、叠加上向抖动、累计封顶 300 s。
 * - 5xx → `server` 预算,`2s → 4s → 8s` 三枪(中转站的上游抖动是间歇的,不是「一直坏」)。
 * - 网络失败 / 空闲超时 → `connection` 预算,`1s → 2s` 两枪。
 * - `finishReason === "length"` → `truncation` 预算,一枪。
 * - 其余 4xx / 普通 `Error`(缺凭证)→ **立即**收口,不重发。
 * - 到上限都不抛异常,统一以 `{ ok:false, failure }` 返回,由调用方转成 `transport` 失败
 *   (不是「崩了这一批」)。
 */
export const retryTransport = async (options: {
  readonly send: () => Promise<ModelResponse>;
  /** 注入的等待实现;缺省真等(`realSleep`)。 */
  readonly sleep?: RetrySleep;
  /** 注入的抖动源;缺省 `Math.random`。 */
  readonly random?: RetryRandom;
  /**
   * 截断的处置:**默认由本层重试一枪**(`RETRY.truncation`,one-shot 形态)。
   *
   * 传 `"caller"` 时本层**不碰**截断:响应原样交回调用方。这是 agent 形态要的那一格
   * ——那时模型能自我修正,所以第一次截断的重试归 loop(它要在第二次仍截断时
   * 转格式反馈,而不是继续退避)。
   *
   * 为什么是选项而不是改全局默认:one-shot 路径没有「格式反馈」这条腿,第二次仍截断即判
   * 传输失败(残余风险 2)。两条形态的策略不同,而这里是唯一同时看得见两方的地方。
   */
  readonly truncation?: "retry" | "caller";
}): Promise<RetryOutcome> => {
  const sleep = options.sleep ?? realSleep;
  const random = options.random ?? Math.random;
  const diagnostics: string[] = [];
  const retries: Record<RetryClassification, number> = {
    "rate-limited": 0,
    server: 0,
    connection: 0,
    truncated: 0,
  };
  const waited: Record<RetryClassification, number> = {
    "rate-limited": 0,
    server: 0,
    connection: 0,
    truncated: 0,
  };
  let attempt = 0;
  /** 最后一枪的性质:收口时随 `TransportFailure` 交出去,会话级续跑据它判「值不值得再给一次机会」。 */
  let lastCause: unknown;

  const giveUp = (reason: string): RetryOutcome => ({
    ok: false,
    failure: {
      attempts: attempt,
      diagnostics,
      message: `${reason}(共 ${String(attempt)} 次尝试)`,
      retryable: lastCause instanceof TransportError && lastCause.retryable,
      ...(lastCause instanceof TransportError ? { kind: transportFailureKindOf(lastCause) } : {}),
    },
  });

  for (;;) {
    attempt += 1;
    let classification: RetryClassification;
    let cause: unknown;
    try {
      const response = await options.send();
      if (!isTruncated(response) || options.truncation === "caller") {
        return { ok: true, response };
      }
      // 截断:半截文本直接丢掉,不回喂、不当产物(回喂等于把一段编译不过的文本当模型的回答)。
      classification = "truncated";
      diagnostics.push(`第 ${String(attempt)} 次响应被截断(finishReason=length),丢弃并重发同一轮`);
    } catch (error) {
      const classified = classifyCause(error);
      diagnostics.push(describeError(error));
      lastCause = error;
      if (classified === "fatal") {
        return giveUp(stopReasonOf(error));
      }
      classification = classified;
      cause = error;
    }

    const budget: RetryBudget = budgetOf(classification);
    retries[classification] += 1;
    const retry = retries[classification];
    if (retry > budget.maxRetries) {
      return giveUp(`重试 ${String(retry - 1)} 次后仍失败`);
    }

    const base = retryDelayMs(budget, retry);
    // `Retry-After` 是服务端给的下限:早于它重发只会再撞一次。
    const serverFloor =
      cause instanceof TransportError && cause.retryAfterMs !== undefined ? cause.retryAfterMs : 0;
    const capped = Math.min(Math.max(base, serverFloor), budget.maxDelayMs);
    // 抖动只往上加:不早了服务端要求的时间,却打散了并发进程的重发相位。
    const delayMs =
      classification === "rate-limited"
        ? capped + Math.round(random() * capped * RETRY.jitterRatio)
        : capped;

    if (
      budget.totalBudgetMs !== undefined &&
      waited[classification] + delayMs > budget.totalBudgetMs
    ) {
      return giveUp(
        `退避累计将超过 ${String(budget.totalBudgetMs)}ms 预算,不再等(已等 ${String(waited[classification])}ms)`,
      );
    }
    waited[classification] += delayMs;
    await sleep(delayMs);
  }
};

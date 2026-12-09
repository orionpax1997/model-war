/**
 * `ModelClient` 的真实 HTTP 适配器(hld §2.2.6,唯一允许联网的代码)。
 *
 * ── 零厂商 SDK ──
 *
 * 只走 Node 内置的 `fetch` 与 `TextDecoder`。四家端点族的差异全在 `endpoints.ts` 的翻译层,
 * 这里只管「拼 URL → 挂鉴权头 → POST → 按 content-type 把响应读回 → 按状态码分类失败」。
 * 引厂商 SDK / SSE 库会让依赖面随节点扩张,而本期真正需要的是四条稳定的 HTTP 形状。
 *
 * ── 为什么 chat-completions 走 SSE,而不是一次性 JSON ──
 *
 * 真实赛季实测:单次生成 150–176 s,而网关在 ~130 s 上就回 HTTP 524(origin 超时)——一次性
 * 响应在这条链路上永远读不到。SSE(`text/event-stream`)让字节从头就开始流动,既绕开 origin
 * 的空闲超时,也把「多久算久」从「整次请求多长」改成「两次读到数据之间隔多久」。只有
 * `endpoints.ts` 里声明了 `streaming` 的端点族才走这条路;其余按 content-type 回退到一次性
 * JSON——服务商忽略 `stream`、照旧回整段 JSON 时,同一条代码路径仍然可用。
 *
 * ── 凭证 ──
 *
 * 只从 `process.env[config.credentialEnvVar]` 读,拼成 `Authorization: Bearer <key>`。
 * **绝不**把 key 写进任何错误 / 日志 / 存档:错误消息里只出现变量名与 URL,不出现值。
 * 缺变量时立刻抛一个明确错误(点名变量名),而不是发一个没有鉴权头的请求等 401。
 *
 * ── 失败分类(契约 §2.1)──
 *
 * 429 / 5xx / 网络失败 / **空闲超时** / 流在 `[DONE]` 前断掉 / 帧里带 `error` →
 * `TransportError.retryable = true`(`packages/gen/src/retry.ts` 重发同一轮);其余 4xx → `retryable = false`。
 * 截断(`finishReason === "length"`)不走这里,见 `endpoints.ts`。
 */

import type { ModelConfig } from "../config.js";
import type { ModelClient, ModelResponse } from "../model-client.js";
import { isRecord } from "../record.js";
import { TransportError } from "../transport-error.js";
import { generationParams, generationTransport } from "../generation-policy.js";
import { isDeepStrictEqual } from "node:util";
import { endpointSpec, type StreamAccumulator } from "./endpoints.js";
import type { RequestDumper } from "./request-dump.js";

/**
 * 两次读到数据之间的**空闲**上限(毫秒),不是整次请求的 wall-clock 上限。
 *
 * ── 为什么是空闲口径 ──
 *
 * 慢但一直在出字的生成是合法的:给总时长设限会把它误杀(实测推理型模型单次要 150–176 s),
 * 而真问题(网关 524)本就是「origin 多久没收到字节」的空闲超时。于是计时器在**每次读到一段
 * 数据时重置**:流式下即「两帧之间最多静默这么久」;非流式响应没有中途数据可重置,退化成
 * 「整段响应的上限」,与非流式时代等价。
 *
 * 这是 **gen 内部工程参数**:不进 `rulesets/*.json`(那管对局规则与数值),也不接 `models.yaml`
 * 的 per-model 旋钮——它与 `retry.ts` 的 `RETRY` 同性质,单一真源就是本常量。
 *
 * ── 为什么是 900 s 而不是 300 s ──
 *
 * 思考型模型在**出第一个字之前**什么都不发。Google `generate-content` 族实测:同一请求带
 * `thinkingConfig.thinkingLevel = "high"` 时首帧要等 245 s(短提示、think 19k tokens)到
 * 7 m 38 s(真实生成提示),而 `medium` / `low` 首帧只要 4–14 s。300 s 那条线恰好落在两者
 * 中间,足以把一个“想得很久但活得好好的”请求判成死连接。空闲超时的语义是「多久没字节算死」,
 * 思考期无字节不是死——所以放宽到 900 s,同时仍保留「流中途静默」这层保护。
 */
export const DEFAULT_TIMEOUT_MS = 900_000;

/**
 * 自报家门:opencode go 要求客户端亮明身份,不用通用 SDK 的 User-Agent(见其 go 文档
 * "Where can I use it")。固定串,不跟版本号,避免发版即漂移。
 */
const GEN_USER_AGENT = "modelwar-gen";

/** `createHttpModelClient` 的可选覆盖:测试用极短超时避免拖慢(生产不传)。 */
export type HttpModelClientOptions = {
  /** 覆盖 `DEFAULT_TIMEOUT_MS`(毫秒);缺省用常量。 */
  readonly timeoutMs?: number;
  /**
   * 会话 ID:发 `x-opencode-session` 头。同一模型一次冻结的多轮回喂与重试共用它
   * (服务端做路由与 prompt 缓存);缺省不发这个头。
   */
  readonly sessionId?: string;
  /**
   * 逐轮请求旁录(`request-dump.ts`)。缺席即不录——这是**默认**,取证面必须显式打开
   * (`MODELWAR_DUMP_REQUESTS`),理由见那个文件头。
   */
  readonly dumper?: RequestDumper;
};

/** 拼接 `baseUrl` 与端点路径:去掉 baseUrl 末尾斜杠、补上路径前导斜杠,绝不产生 `//`。 */
const joinUrl = (baseUrl: string, path: string): string => {
  const base = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`;
};

/** 429 与 5xx 是「过一会儿可能成功」的一类;其余 4xx 是请求本身的问题,重发无益。 */
const isRetryableStatus = (status: number): boolean => status === 429 || status >= 500;

/**
 * 把 `Retry-After` 换算成毫秒;缺席或读不懂就返回 `undefined`。
 *
 * RFC 9110 允许两种形态:秒数,或 HTTP-date。读不懂时**静默作废**而不是抛错——这个头是服务端的
 * 建议,不是请求的一部分;因为一个畸形的头打断一次已经花了几十分钟的生成,不划算。
 * 策略层只把它当「下限 + 单次封顶」的输入,所以读不到就退化成纯指数退避。
 */
const retryAfterMsOf = (headers: Headers): number | undefined => {
  const raw = headers.get("retry-after")?.trim();
  if (raw === undefined || raw === "") {
    return undefined;
  }
  if (/^\d+$/.test(raw)) {
    return Number(raw) * 1_000;
  }
  const at = Date.parse(raw);
  if (Number.isNaN(at)) {
    return undefined;
  }
  return Math.max(0, at - Date.now());
};

/** 响应体片段:只用于让错误可诊断,截断到定长,绝不含请求头里的凭证。 */
const bodySnippet = (body: string): string => {
  const trimmed = body.trim();
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed;
};

const reasonOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** 读凭证:缺失即抛明确错误(只点名变量名,不泄露任何值)。 */
const readCredential = (config: ModelConfig): string => {
  const value = process.env[config.credentialEnvVar];
  if (value === undefined || value.length === 0) {
    throw new Error(
      `模型 ${config.slug} 缺凭证:环境变量 ${config.credentialEnvVar} 未设置或为空。` +
        `请导出该变量,或写入 <root>/.env(凭证绝不入库、不进日志)。`,
    );
  }
  return value;
};

/** `content-type` 含 `text/event-stream` 才按 SSE 读;忽略 `stream`、照旧回整段 JSON 时自然回退。 */
const isEventStream = (response: Response): boolean =>
  (response.headers.get("content-type") ?? "").includes("text/event-stream");

/**
 * 取 SSE 一行的 `data:` 载荷;返回 `undefined` 表示这行不成一帧:
 * 空行(帧分隔)、`:` 开头的注释行、`event:` / `id:` 等其它字段行。容忍 CRLF 的行尾 `\r`。
 */
const dataPayloadOf = (line: string): string | undefined => {
  const body = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (!body.startsWith("data:")) {
    return undefined;
  }
  const rest = body.slice("data:".length);
  return rest.startsWith(" ") ? rest.slice(1) : rest;
};

/**
 * 解析一帧 `data:` 载荷。
 *
 * 不是合法 JSON → 网关给了我们不认识的东西(连接噪声 / 被截断的半帧),判可重试;顶层带非空
 * `error`(网关在流中报错)→ 同样判可重试,并把片段留在消息里便于定位。两者都是「重发一次
 * 可能正好避开」的传输故障,故不走 `endpoints.ts` 的翻译层。
 */
const parseSseFrame = (payload: string, url: string): unknown => {
  let frame: unknown;
  try {
    frame = JSON.parse(payload) as unknown;
  } catch {
    throw new TransportError(`端点 ${url} 的流里有一帧不是合法 JSON:${bodySnippet(payload)}`, {
      retryable: true,
    });
  }
  if (isRecord(frame) && frame.error !== undefined && frame.error !== null) {
    throw new TransportError(`端点 ${url} 的流里返回了错误帧:${bodySnippet(payload)}`, {
      retryable: true,
    });
  }
  return frame;
};

/**
 * 一次请求一只空闲时钟:`signal` 交由 fetch 中断,`noteData` 每读到一段数据(响应头 / chunk)
 * 就重置,`didTimeout` 区分「静默超时」与「普通读失败」,`stop` 在读完 / 失败时清理。四件事永远
 * 指向同一只计时器,故收成一个类型,免得散成局部变量、在请求与读流两侧各自漂移。
 */
type IdleTimeout = {
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly noteData: () => void;
  readonly didTimeout: () => boolean;
  readonly stop: () => void;
};

const startIdleTimeout = (timeoutMs: number): IdleTimeout => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const noteData = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  };
  const stop = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  noteData();
  return { timeoutMs, signal: controller.signal, noteData, didTimeout: () => timedOut, stop };
};

/** `readEventStream` 的入参:响应 / 累积器,外加那只贯穿整次请求的空闲时钟。 */
type EventStreamRead = {
  readonly response: Response;
  readonly url: string;
  readonly accumulator: StreamAccumulator;
  readonly idle: IdleTimeout;
  /** 端点族无收尾哨兵:EOF 即收尾(仍要求已读到停止标记,否则算截断)。见 `StreamingEndpoint`。 */
  readonly endsOnStreamClose: boolean;
  /** 取证旁录;关着时整条路径逐字节不变。 */
  readonly dump?: { readonly dumper: RequestDumper; readonly attempt: number };
};

/**
 * 逐帧读 `text/event-stream` 直到 `[DONE]` 或累积器原生收尾,交给累积器拼回统一形状。
 *
 * 帧之间用空行分隔、行尾可能是 `\r\n`,一帧还可能被 TCP 切在两个 chunk 中间——所以按 `\n`
 * 切行、最后一段不完整的留在缓冲里等下一个 chunk,**不假设**「一次 read 正好一帧」。
 *
 * 失败归类:JSON 解析失败 / 错误帧 / `[DONE]` 之前流就结束 → `retryable: true`;空闲超时触发的
 * 中断**不挂 `status`**(与「连接都没建立起来」的超时同一形状),其余读失败挂已知的状态码。
 */
const readEventStream = async (options: EventStreamRead): Promise<ModelResponse> => {
  const { response, url, accumulator, idle, endsOnStreamClose, dump } = options;
  /**
   * 一帧一行落下。
   *
   * 选在**累积器之前**、用 `data:` 之后的原始字符串:排查要的就是线上那份字节,而不是被我们
   * 归一之后的形状。落在这里也顺带盖住了「帧是合法 JSON 但形状不认识」这一类——它到不了任何
   * 抛错点,丢了就再没有痕迹(2026-12-09 `claude-opus-5-5`:`finish_reason: "tool_calls"` 而读侧
   * 零调用,连失败档都只能写「模型没发起调用」)。
   */
  const noteFrame = (payload: string): void => {
    dump?.dumper.writeResponse({
      attempt: dump.attempt,
      receivedAt: new Date().toISOString(),
      status: response.status,
      contentType: response.headers.get("content-type"),
      frame: payload,
    });
  };
  const body = response.body;
  if (body === null) {
    throw new TransportError(`端点 ${url} 声明了 text/event-stream 却没有响应体`, {
      retryable: true,
      status: response.status,
    });
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawDone = false;

  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      idle.noteData();
      buffer += decoder.decode(result.value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const payload = dataPayloadOf(line);
        if (payload === undefined) {
          continue;
        }
        noteFrame(payload);
        if (payload === "[DONE]") {
          sawDone = true;
          break;
        }
        accumulator.push(parseSseFrame(payload, url));
        // 没有 `[DONE]` 的端点族(如 Anthropic 系 `message_stop`)由累积器自己宣布收尾。
        if (accumulator.done?.() === true) {
          sawDone = true;
          break;
        }
      }
      if (sawDone) {
        break;
      }
    }
  } catch (cause) {
    if (cause instanceof TransportError) {
      throw cause;
    }
    const timedOut = idle.didTimeout();
    throw new TransportError(
      timedOut
        ? `端点 ${url} 的流空闲超过 ${String(idle.timeoutMs)}ms 没有数据,已中断`
        : `读 ${url} 的流失败:${reasonOf(cause)}`,
      { retryable: true, timedOut, ...(timedOut ? {} : { status: response.status }) },
    );
  } finally {
    // 已在 `[DONE]` 处提前退出时,去掉尾部未处理的数据并关掉连接;读失败时 cancel 会 reject,忽略。
    await reader.cancel().catch(() => undefined);
  }

  if (sawDone) {
    return accumulator.result();
  }

  // 无哨兵的端点族(Google 系 `:streamGenerateContent?alt=sse`):上游在最后一帧后直接关连接。
  // EOF 即收尾,**但**必须已读到停止标记——`finishReason === "unknown"` 说明候选从未收尾,
  // 那是网关截断,与有哨兵的族同样判可重试。
  const partial = accumulator.result();
  if (!endsOnStreamClose || partial.finishReason === "unknown") {
    throw new TransportError(`端点 ${url} 的流在收尾之前结束(连接被中途切断)`, {
      retryable: true,
      status: response.status,
    });
  }
  return partial;
};

/**
 * 造一个真实 HTTP 客户端。`options` 只用于测试注入超时与旁录;**契约签名是
 * `(config) => ModelClient`**,第二参数可选,不传即用 `DEFAULT_TIMEOUT_MS`、不旁录。
 */
export const createHttpModelClient = (
  config: ModelConfig,
  options: HttpModelClientOptions = {},
): ModelClient => {
  const canonicalParams =
    config.generationPolicy === undefined ? undefined : generationParams(config);
  const { authentication, anthropicVersion } = generationTransport(config);
  const spec = endpointSpec(config.endpointFamily);
  const streaming = spec.streaming;
  // 路径按配置求值(Google 系把模型名与流式动词写进路径)。声明了流式能力就发到流式路径:
  // `buildBody` 也已经换成流式那一份,请求的两半必须指向同一条端点。
  const url = joinUrl(config.baseUrl, (streaming?.path ?? spec.path)(config));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const dumper = options.dumper;

  return {
    send: async (messages, params, sendOptions): Promise<ModelResponse> => {
      if (canonicalParams !== undefined && !isDeepStrictEqual(params, canonicalParams)) {
        throw new Error(`${config.slug}:请求参数与规范政策不一致，拒绝修改采样/推理/输出预算`);
      }
      // ── 工具声明只在声明了工具能力的族上发 ──
      //
      // 这里抛而不是静默丢掉:静默丢掉会让「本族不支持工具调用」与「忘了传声明」在代码里长得
      // 一样,而后者是一个应该当场响的接错。会话级的那道防线在 `pipeline.ts` 的起跑前拒跑
      // (它比本层早得多),两层都要——本层挡的是「有人绕过 pipeline 直调适配器」。
      if (sendOptions?.tools !== undefined && spec.tools === undefined) {
        throw new Error(
          `${config.slug}:端点族 ${config.endpointFamily} 未声明工具调用能力，拒绝带工具声明发请求`,
        );
      }
      const request = sendOptions?.tools === undefined ? undefined : { tools: sendOptions.tools };
      const credential = readCredential(config);
      // 声明了流式能力的端点族一律带流式字段发;响应是不是真流式仍按 content-type 分派。
      const builtBody =
        streaming === undefined
          ? spec.buildBody(config, messages, params, request)
          : streaming.buildBody(config, messages, params, request);
      const body = JSON.stringify(builtBody);
      // 旁录就写在这里:这是**唯一**一处「字节已经定了、还没发出去」的位置。
      //
      // 位置刻意选在 `fetch` 之前而不是 `send` 收尾的 `finally` 里:这条路径有九处抛错(参数
      // 不符、缺工具能力、网络失败、非 2xx、非法 JSON、流中断、读超时……),今天逐处补一个
      // dump 必然漏,而漏掉的恰好会是「失败那次发了什么」——排查时最想要的那一条。
      // 号在这里发一次,响应记录复用同一个号:配对靠它,而不是靠时序。
      const dumpAttempt = dumper === undefined ? undefined : dumper.next();
      if (dumper !== undefined && dumpAttempt !== undefined) {
        dumper.write({
          attempt: dumpAttempt,
          sentAt: new Date().toISOString(),
          url,
          body: builtBody,
        });
      }

      const idle = startIdleTimeout(timeoutMs);

      let response: Response;
      try {
        response = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(authentication === "api-key" ? {} : { authorization: `Bearer ${credential}` }),
            "user-agent": GEN_USER_AGENT,
            ...(authentication === "bearer" ? {} : { "x-api-key": credential }),
            ...(anthropicVersion === undefined ? {} : { "anthropic-version": anthropicVersion }),
            // 有会话 ID 才发这个头:它是 opencode go 的反滥用要求,别的端点收不到也无害,
            // 但缺省不发,保持对旧端点的请求字节不变。
            ...(options.sessionId === undefined ? {} : { "x-opencode-session": options.sessionId }),
          },
          body,
          // 两个中止源合成一条:空闲超时(本层)与会话总墙钟(调用方)。后者是「预算到点,
          // 别再吐 token 了」的那一半——只有本层的空闲超时会拦住安静挂死的连接,却拦不住
          // 一直慢慢吐字节的响应(每读到一段就重置)。
          signal:
            sendOptions?.signal === undefined
              ? idle.signal
              : AbortSignal.any([idle.signal, sendOptions.signal]),
        });
      } catch (cause) {
        // 网络失败 / DNS / 连接被拒 / 空闲超时(手动 abort)都到这里,一律可重试。
        idle.stop();
        const timedOut = idle.didTimeout();
        throw new TransportError(
          timedOut
            ? `请求 ${url} 后 ${String(idle.timeoutMs)}ms 没有收到响应头(空闲超时)`
            : `请求 ${url} 失败:${reasonOf(cause)}`,
          { retryable: true, timedOut },
        );
      }
      // 响应头到了:从这一时刻起重新计空闲。
      idle.noteData();

      try {
        if (response.ok && streaming !== undefined && isEventStream(response)) {
          return await readEventStream({
            response,
            url,
            accumulator: streaming.createAccumulator(),
            idle,
            endsOnStreamClose: streaming.endsOnStreamClose === true,
            ...(dumper === undefined || dumpAttempt === undefined
              ? {}
              : { dump: { dumper, attempt: dumpAttempt } }),
          });
        }

        let rawBody: string;
        try {
          rawBody = await response.text();
        } catch (cause) {
          const timedOut = idle.didTimeout();
          throw timedOut
            ? new TransportError(
                `端点 ${url} 在 ${String(idle.timeoutMs)}ms 内没有读完响应(空闲超时)`,
                { retryable: true, timedOut },
              )
            : new TransportError(`读 ${url} 的响应失败:${reasonOf(cause)}`, {
                retryable: true,
                status: response.status,
              });
        }

        // 非流式路径一次读完,原样落一条——包括非 2xx:那句错误体的前 200 字进的是异常消息,
        // 而排查往往要看后半截(`code` / 分组名 / request id 都在那儿)。
        if (dumper !== undefined && dumpAttempt !== undefined) {
          dumper.writeResponse({
            attempt: dumpAttempt,
            receivedAt: new Date().toISOString(),
            status: response.status,
            contentType: response.headers.get("content-type"),
            body: rawBody,
          });
        }

        if (!response.ok) {
          const retryAfterMs = retryAfterMsOf(response.headers);
          throw new TransportError(
            `端点 ${url} 返回 ${String(response.status)} ${response.statusText}: ${bodySnippet(rawBody)}`,
            {
              retryable: isRetryableStatus(response.status),
              status: response.status,
              ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
            },
          );
        }

        let json: unknown;
        try {
          json = JSON.parse(rawBody) as unknown;
        } catch {
          throw new TransportError(
            `端点 ${url} 返回的不是合法 JSON(HTTP ${String(response.status)})`,
            {
              retryable: false,
              status: response.status,
            },
          );
        }
        return spec.parseResponse(json);
      } finally {
        idle.stop();
      }
    },
  };
};

/**
 * 出站请求旁录:把**真正发出去的那一份请求**原样追加进一份 JSONL。
 *
 * ── 为什么需要它(存档里本该有却没有) ──
 *
 * 存档(`archive/<slug>/<runId>/meta.json`)记的是**投影**:首条 `user` 全文一次、每步的
 * `raw` / `toolCall` / `stdout` / `stderr` 原文。第 N 轮的消息数组是一个确定性函数
 * (`agent/history.ts` 的 `buildHistory` 从头重拼),所以能从存档重建——**能重建不等于留住**:
 * 重建依赖「历史规则没变过」这条假设,而它恰好是最想验证的那一条。工具声明 JSON、`system`
 * 提示词的当次字节、参数字段的位置,在存档里都只是可推。
 *
 * 本模块把 `buildBody` 的产物与 URL 一起落下来,回答「当时究竟发了什么」。
 *
 * ── 为什么后来连响应也录 ──
 *
 * 原先的裁决是「不录响应:模型回了什么已经在 `steps[].raw` 里」。那条裁决漏了一整类事故:
 * `steps[].raw` 只装**正文**,而工具调用不在正文里。2026-12-09 `claude-opus-5-5` 连着三轮
 * 返回 `finish_reason: "tool_calls"`、`completion_tokens` 有值,而我们的读侧交出零条调用——
 * 会话按 `action-parse` 判死,失败档里只剩一句「这一步没有发起任何工具调用」。那份字节在本机
 * 任何地方都不存在,排查只能靠猜。所以响应按**线上原文**落盘:流式逐帧、整包一整条。
 *
 * ── 为什么是环境变量面,而不是 `models.yaml` 或 CLI 旗标 ──
 *
 * 它不开一种能力、不改任何策略,只多写文件;开着与关着时请求行为逐字节不变(调用点包在
 * 「开关开了」的分支里)。挂到 `models.yaml` 是给每季配置面加一个与赛季无关的旋钮;挂到 CLI
 * 是给 `modelwar gen` 加一个选项。`MODELWAR_DUMP_REQUESTS` 是「这台机器的取证开关」,与
 * `packages/tools` 的测法面同一形态。
 *
 * **缺省开**(未设置即用默认目录):取证的价值只在事故发生的当下兑现,事后补开什么都录不到。
 * 2026-12-11 carbon 的整份参赛脚本随墙钟失败丢失——失败档只存了 write 步的 kind,旁录当时
 * 默认关,发出去过的字节在本机任何地方都不存在。裁决由此翻转:缺省开,要关显式
 * `MODELWAR_DUMP_REQUESTS=0`(或空串 / `false`)。
 *
 * ── 目录与命名 ──
 *
 * `<目录>/<runId>/<slug>/request-<序号>.jsonl`,序号从 1 起、按**发送**计数,一次重试一条
 * (重试确实重发,它们的字节可能不同——换参数、换退避后的时间戳都不该被折叠)。默认目录
 * `.requests/`,带点前缀与 `.workspaces/` 同一条理由:一眼看出「不入库的东西」。
 *
 * ── 写盘失败不抛 ──
 *
 * 取证是旁路,它不该让一次正在花钱的生成失败——与 `failure.ts` 的写盘口径一致:打到 stderr,
 * 继续跑。
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** 视为关闭的取值(显式关)。未设置不再算关闭:缺省开,用默认目录。 */
const OFF_VALUES = new Set(["", "0", "false"]);

/**
 * 读开关:返回目录即开启,返回 `undefined` 即关闭。
 *
 * 未设置 → 开,用默认目录(缺省开,见文件头);`1` / `true` 同义;空串 / `0` / `false`
 * (不分大小写)→ 关;其余非空值一律当目录用——路径直接写进环境变量是最省事的形态,
 * 再拆一个 `MODELWAR_DUMP_DIR` 只会让两个变量互相解释。
 */
export const dumpDirFrom = (options: {
  readonly value: string | undefined;
  readonly defaultDir: string;
}): string | undefined => {
  const value = options.value?.trim();
  if (value === undefined) {
    return options.defaultDir;
  }
  if (OFF_VALUES.has(value.toLowerCase())) {
    return undefined;
  }
  return value === "1" || value.toLowerCase() === "true" ? options.defaultDir : value;
};

/**
 * 一条请求记录。字段刻意短,但**不共享 schema**:这份记录只服务排查,不进任何门禁,也不承诺
 * 跨版本兼容——给它定契约的代价会比它省下的排查时间更大。
 */
export type RequestDumpRecord = {
  /** 这一跑里的第几次发送(从 1 起)。 */
  readonly attempt: number;
  readonly sentAt: string;
  readonly url: string;
  /** 发出去的请求体(`buildBody` 的原值)。**不含凭证**:鉴权在头里,头不录。 */
  readonly body: unknown;
};

/**
 * 一条响应记录:整包一体(`body`)或流式一帧(`frame`)。
 *
 * 为什么按**帧**追加而不是攒齐再写:流被对端掐断时恰恰是最想看的那一次,而那时没有任何
 * 「收尾」可以挂在上面。逐帧追加留下的是「当时到底到了哪些帧」,不需要猜。
 */
export type ResponseDumpRecord = {
  /** 与请求记录同一个号:配对靠它。 */
  readonly attempt: number;
  readonly receivedAt: string;
  readonly status: number;
  readonly contentType: string | null;
  readonly body?: string;
  readonly frame?: string;
};

/** 单条记录的长度上限。超了截断并标出原长:排要看的是形状,不是全文。 */
const DUMP_CAP = 200_000;

const capped = (text: string): string =>
  text.length <= DUMP_CAP ? text : `${text.slice(0, DUMP_CAP)}…(截断,原长 ${String(text.length)})`;

/** 录制器:一次会话一份,`next` 发号,`write` 落一条。 */
export type RequestDumper = {
  readonly next: () => number;
  readonly write: (record: RequestDumpRecord) => void;
  readonly writeResponse: (record: ResponseDumpRecord) => void;
};

/**
 * 造一个录制器。目录在这里一次创建(`mkdirSync` 同步,失败就抛)——建不出目录说明「开关开了
 * 但写不了」,这件事该在第一次请求之前就响,而不是每次发送都打一行 stderr。
 */
export const createRequestDumper = (options: {
  readonly dir: string;
  readonly runId: string;
  readonly slug: string;
}): RequestDumper => {
  const dir = join(options.dir, options.runId, options.slug);
  mkdirSync(dir, { recursive: true });
  let counter = 0;
  return {
    next: (): number => {
      counter += 1;
      return counter;
    },
    write: (record: RequestDumpRecord): void => {
      appendOne(join(dir, `request-${String(record.attempt)}.jsonl`), record, dir);
    },
    writeResponse: (record: ResponseDumpRecord): void => {
      appendOne(
        join(dir, `response-${String(record.attempt)}.jsonl`),
        {
          ...record,
          ...(record.body === undefined ? {} : { body: capped(record.body) }),
          ...(record.frame === undefined ? {} : { frame: capped(record.frame) }),
        },
        dir,
      );
    },
  };
};

/** 落一条记录。写盘失败**不抛**:取证是旁路,不该让一次正在花钱的生成失败。 */
const appendOne = (path: string, record: unknown, dir: string): void => {
  try {
    appendFileSync(path, `${JSON.stringify(record)}\n`);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    process.stderr.write(`modelwar gen: 旁录写盘失败(${dir}):${reason}\n`);
  }
};

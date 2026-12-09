/**
 * 冻结脚本存档的组装与**原子落盘**(hld §7.4)。
 *
 * ── 三件套的名字与写盘纪律归本文件 ──
 *
 * 存档 `archive/<modelSlug>/<runId>/` 的拓扑是三件套 `script.ts` / `script.js` / `meta.json`
 * (hld §7.4)。编译步骤(怎么从 `script.ts` 得到 `script.js`)归 `compile.ts`;本文件只认
 * 「三件套叫什么、以什么顺序、落到哪里」,并把这条拓扑做成常量供编译步骤与测试共用。
 *
 * **`archive/<modelSlug>/` 下还有旁挂文件,它们不归本文件**:`failed-<runId>.json`(失败记录,
 * 归 `failure.ts`)与 `observed-<runId>.jsonl`(试跑观测,归 `observations.ts`)。两者与存档目录
 * **同层**而不是目录内——「目录存在 ⇔ 三件套完整」那条不变量因此不受它们影响。
 *
 * ── 为什么临时目录必须建在 `archive/<slug>/` 下 ──
 *
 * `fs.rename` 只在**同一文件系统**内是原子的。若临时目录建在 `os.tmpdir()`(在容器里常是
 * 另一个挂载点),rename 到 `archive/` 会抛 `EXDEV`,恰好破坏「目录存在 ⇔ 三件套完整」这条
 * 不变量。所以临时目录开在 `archive/<slug>/` 的兄弟路径下,与目标同盘。
 *
 * ── 为什么先写 `meta.json` 再 rename、失败一律清理 ──
 *
 * 三件套在临时目录里组装齐(缺一件都不可能进入 rename 那一步),rename 是唯一的「发布」动作:
 * 它要么不发生(临时目录被清理,`archive/<slug>/<runId>/` 不存在),要么一次把完整三件套
 * 呈现出来。于是装载段永远不会看到一个只有 `script.js` 没有 `meta.json` 的半截目录。
 *
 * ── 为什么 `ruleset` 与 `sandboxRuntimeHash` 不进入参 ──
 *
 * 这两个值不是「调用方给的」,而是**本仓常量**:`ruleset` = `RULESET_VERSION`、
 * `sandboxRuntimeHash` = `SANDBOX_RUNTIME_HASH`(契约 §3)。把它们做成入参等于给「填错」
 * 留一条口子,所以由本文件从真源常量直接填——生成管线连传都传不进来。
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  ARCHIVE_SCHEMA_VERSION,
  RULESET_VERSION,
  SANDBOX_RUNTIME_HASH,
  type ArchiveMeta,
  type ArchiveOptimization,
  type ArchiveSelection,
  type ArchiveStep,
  type ArchiveTermination,
  type ArchiveSessionResume,
  type ArchiveValidation,
} from "@model-war/schema";

/** 存档三件套的定名(hld §7.4)。编译步骤与测试都从这里取,不各写一份字面量。 */
export const SCRIPT_SOURCE_NAME = "script.ts";
export const SCRIPT_PRODUCT_NAME = "script.js";
export const ARCHIVE_META_NAME = "meta.json";

/** 临时组装目录的前缀;失败清理后 `archive/<slug>/` 下不应残留任何以它开头的条目。 */
export const STAGING_DIR_PREFIX = ".tmp-";

/** `script.js` / meta 里那些哈希的表示:小写十六进制,由本函数一处算。 */
export const sha256Hex = (bytes: Buffer | string): string =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * agent（v3）形态的写入位：过程记录 + 身份 + 终止原因 + 上下文窗口。
 *
 * 它们成组出现而不是逐个可选：一份 v3 档案必须同批带齐（纪律——身份从第一份
 * agent 档起就写），拆成六个独立可选参数就会造出「只写一半」的档，而那种档没有读法。
 */
export type AgentArchiveInput = {
  /** 过程记录，一步一条。条数就是协议轮数（同一个公式）。 */
  readonly steps: readonly ArchiveStep[];
  /**
   * 起始 prompt：首条 `user` 消息的逐字文本。
   *
   * 分步形态下 `prompts` 恢复原始语义：它装「这个会话是拿哪份 prompt 起的」。起手那一条
   * prompt 就是首条 `user`（任务、目录与三条硬约束）；`system` 是**协议**，不在这里再存一份
   * —— 它在 `prompts/agent-system.md`，归属由 `harnessVersion` / `harnessDigest` 承担。
   * 零步会话不写它（`prompts` 为空数组）。
   */
  readonly firstPrompt: string;
  readonly contextLength: number;
  readonly harnessVersion: string;
  readonly harnessDigest: string;
  readonly termination: ArchiveTermination;
  /** 终止发生在第几步（0 = 一次模型调用都没有成功）。 */
  readonly atStep: number;
  /**
   * 会话级续跑的记录（空数组 = 一次都没断）。
   *
   * 空数组**不落档**:「没断过」与「这份档比这个字段还老」在读侧同义,写一份空数组只是把
   * 两种缺席变成一个噪音。断过就必须写——它是读档人唯一能知道「台上这一跑中间断过」的格子。
   */
  readonly resumed: readonly ArchiveSessionResume[];
};

/**
 * 轮数与起始 prompt 的**唯一公式**（「断言合并成一个公式」）。
 *
 * - 协议轮数 = 一次模型调用数 = `steps.length`；
 * - 起始 prompt 条数 = 零步为零、否则为一。
 *
 * 历史（one-shot）档那边它是 `prompts.length === protocolRounds`；两种形态共用本函数，
 * 于是「两套写入口径」这件事在代码里就不存在。**刻意不提供「步数为 1 的退化分支」**：
 * 那会变成第二套公式，而它不产生任何新信息（已裁决删掉）。
 */
export const archiveRoundFieldsOf = (
  input: AgentArchiveInput,
): {
  readonly protocolRounds: number;
  readonly prompts: readonly string[];
} => ({
  protocolRounds: input.steps.length,
  prompts: input.steps.length > 0 ? [input.firstPrompt] : [],
});

/**
 * 组装 `meta.json`(形状真源:`packages/schema/src/archive-meta.ts`,一字不改)。
 *
 * 十一项必填写死,另有可选的 `channelId` / `startedAt` / `optimization` / `selection`。只填值:字段序即
 * schema 的书写序,`ruleset` / `sandboxRuntimeHash` 从本仓常量填,`scriptSha256` 由调用方现场读
 * `script.js` 字节算出后传入。
 *
 * 轮数与起始 prompt 两种形态各一批入参（判别联合，`steps` 就是判别键）：
 *
 * - one-shot（历史形态）：`prompts` 逐轮一份，`protocolRounds = prompts.length`；
 * - agent（v3）：`steps` 一步一条，`protocolRounds = steps.length`、`prompts` 一条（零步为零条）。
 *
 * 两者都走 `archiveRoundFieldsOf`，所以「协议轮数等于过程记录条数」这条断言在写入侧只有一处。
 */
type BuildArchiveMetaIdentity = {
  readonly model: string;
  readonly modelVersion: string;
  /**
   * 渠道身份(含档位)。必填:生成侧从来都知道自己走的是哪条渠道——
   * 存档里缺它才需要事后靠 `generatedAt` 猜。历史档的 `channelId` 缺席由读入侧的可选类型承担。
   */
  readonly channelId: string;
  readonly generatedAt: string;
  /**
   * 这一局会话的起点时刻(绝对 ISO,与 `generatedAt` 同格式)。
   *
   * 必填入参、可选落档字段:新档必写,历史档没有它由读入侧的可选类型承担。取值由管线在**启动
   * 会话前**用注入时钟取一次——不把 loop 的局部变量提升成结果字段,因为那是纯展示用的时刻,
   * 不该进 agent 循环的返回契约。
   */
  readonly startedAt: string;
  readonly generationLog: readonly string[];
  readonly validation: ArchiveValidation;
  readonly tscVersion: string;
  readonly scriptSha256: string;
  readonly optimization?: ArchiveOptimization;
  readonly selection?: ArchiveSelection;
};

export type BuildArchiveMetaInput = BuildArchiveMetaIdentity &
  (
    | { readonly prompts: readonly string[]; readonly steps?: undefined }
    | ({ readonly prompts?: undefined } & AgentArchiveInput)
  );

export const buildArchiveMeta = (input: BuildArchiveMetaInput): ArchiveMeta => {
  // `steps` 是判别键：有它 = agent（v3），没它 = one-shot。两边的轮数都只走 `archiveRoundFieldsOf`。
  const rounds =
    input.steps === undefined
      ? { protocolRounds: input.prompts.length, prompts: input.prompts }
      : archiveRoundFieldsOf(input);
  const agent = input.steps === undefined ? undefined : input;
  return {
    // 形状版本写在第一个键上：读档按它分派，所以它也是读序列的第一格。
    ...(agent === undefined ? {} : { archiveSchemaVersion: ARCHIVE_SCHEMA_VERSION }),
    model: input.model,
    modelVersion: input.modelVersion,
    channelId: input.channelId,
    generatedAt: input.generatedAt,
    // 会话起点紧跟在冻档时刻之后:两格都是只作留档的绝对时刻,放在一处才看得出它们不是同一个数。
    startedAt: input.startedAt,
    protocolRounds: rounds.protocolRounds,
    prompts: rounds.prompts,
    ...(agent === undefined ? {} : { steps: agent.steps }),
    generationLog: input.generationLog,
    ...(agent === undefined
      ? {}
      : {
          contextLength: agent.contextLength,
          harnessVersion: agent.harnessVersion,
          harnessDigest: agent.harnessDigest,
          termination: agent.termination,
          atStep: agent.atStep,
          ...(agent.resumed.length === 0 ? {} : { resumed: agent.resumed }),
        }),
    ruleset: RULESET_VERSION,
    validation: input.validation,
    tscVersion: input.tscVersion,
    scriptSha256: input.scriptSha256,
    sandboxRuntimeHash: SANDBOX_RUNTIME_HASH,
    ...(input.optimization === undefined ? {} : { optimization: input.optimization }),
    ...(input.selection === undefined ? {} : { selection: input.selection }),
  };
};

/** 在 `archive/<slug>/` 下开一个同文件系统的临时组装目录,返回它的绝对路径。 */
export const openStagingDir = (root: string, slug: string): string => {
  const archiveDir = join(root, "archive", slug);
  mkdirSync(archiveDir, { recursive: true });
  return mkdtempSync(join(archiveDir, STAGING_DIR_PREFIX));
};

/** 失败清理:整棵删掉临时目录。目标不存在时是空操作(`force`),可在 `finally` 里无条件调。 */
export const discardStagingDir = (stagingDir: string): void => {
  rmSync(stagingDir, { recursive: true, force: true });
};

export type CommitResult =
  | { readonly ok: true; readonly dir: string }
  | { readonly ok: false; readonly reason: string };

/**
 * 原子发布:写 `meta.json` → `rename` 到 `archive/<slug>/<runId>/`。
 *
 * 调用前临时目录里必须已有 `script.ts` 与 `script.js`(编译步骤落下的);目标目录已存在
 * (秒级 `runId` 撞车)即拒绝,不覆盖。失败时调用方负责 `discardStagingDir`。
 */
export const commitArchive = (options: {
  readonly root: string;
  readonly slug: string;
  readonly runId: string;
  readonly stagingDir: string;
  readonly meta: ArchiveMeta;
}): CommitResult => {
  const selected = options.meta.selection?.selected;
  if (
    selected !== undefined &&
    (selected.scriptSha256 !== options.meta.scriptSha256 ||
      sha256Hex(readFileSync(join(options.stagingDir, SCRIPT_PRODUCT_NAME))) !==
        selected.scriptSha256 ||
      sha256Hex(readFileSync(join(options.stagingDir, SCRIPT_SOURCE_NAME))) !==
        selected.sourceSha256)
  )
    return { ok: false, reason: "冻结 TS/JS 与选拔胜者身份不一致" };
  const targetDir = join(options.root, "archive", options.slug, options.runId);
  if (existsSync(targetDir)) {
    return { ok: false, reason: `目标存档目录已存在,拒绝覆盖:${targetDir}` };
  }
  writeFileSync(
    join(options.stagingDir, ARCHIVE_META_NAME),
    `${JSON.stringify(options.meta, null, 2)}\n`,
    "utf8",
  );
  renameSync(options.stagingDir, targetDir);
  return { ok: true, dir: targetDir };
};

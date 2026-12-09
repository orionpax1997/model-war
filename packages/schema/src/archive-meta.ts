/**
 * 冻结脚本存档的 `meta.json` 形状(hld §7.4)。**类型与 JSON Schema 同文件、同一次书写**,
 * 纪律与 `map.ts` 一致:TypeScript 是真源、JSON Schema 手工对齐,
 * 漂移由 `apps/cli` 校验器那条缝的双过 fixture 与「必填键集合 === 键联合」的类型级断言兜住。
 *
 * ── 十一项逐项来自 hld §7.4(`docs/hld.md` 的冻结脚本存档一节),不是本文件的取舍 ────────────
 *
 * | hld 的措辞 | 字段 | 为什么是这个形状 |
 * |---|---|---|
 * | 模型名 | `model` | 与 `archive/<modelSlug>/` 的目录名同源(§7.4 的拓扑) |
 * | 模型版本/快照标识 | `modelVersion` | 「版本/快照」是一格:模型那边按快照冻结,不按 git tag 冻结 |
 * | 生成日期 | `generatedAt` | 冻结时刻,只作留档,任何计算都不读它 |
 * | 协议迭代轮数 | `protocolRounds` | 与 `prompts` 的长度**双存**,装载期断言两者相等 |
 * | 完整 prompt(逐轮) | `prompts` | 逐轮 prompt 按轮次先后排列,下标即轮次 |
 * | 生成日志 | `generationLog` | 逐行一条;日志是复现「这份脚本怎么来的」的唯一凭据 |
 * | ruleset 版本 | `ruleset` | 与本仓版本常量、取值文件名三处一致,装载期判 |
 * | 校验结果 | `validation` | 静态校验器(hld §6.2)那次的结论,连同失败条目一起留档 |
 * | tsc 版本 | `tscVersion` | `script.js` 由哪一版 tsc 编译出来,复算要能对上 |
 * | `script.js` 的 sha256 | `scriptSha256` | 复算认的是**编译产物**,不是定版源码 |
 * | sandbox-runtime hash | `sandboxRuntimeHash` | 同一个脚本换一副沙箱跑,结果不保证一致 |
 *
 * ── 可选的 `channelId`:渠道身份,历史档没有它是事实而不是缺陷 ──────────────────
 *
 * 榜键四维是 `rulesetVersion + modelVersion + harnessVersion + channelId`(票 03 的裁决)。
 * `modelVersion` 那一格回答「哪一版模型」,`channelId` 回答「从哪条渠道、哪个档位调到的」——
 * 同一个 `baseUrl`(如 `/provider/v1`)可以挂多个档位,差别在可用 modelId 与配额窗口,
 * 所以它推不出来,必须写入档。
 *
 * **它不进 `required`**:2026-11 之前冻结的档源自还没有这个字段的渠道(opencode),那些档
 * 没有它,回填等于伪造证据。装载期因此不得因缺它拒跑——与 `optimization` / `selection`
 * 同一条纪律:新档写,老档不迁移。
 *
 * ── 可选的 `startedAt`：会话起点,只作留档 ────────────────────────────────
 *
 * 它回答「这一局从几点开始」。不取批次起点：批次起点已编码在 `runId` 里,而多模型串行批次下
 * 批次起点与单个模型的会话起点可差整场时间;步级 `atMs` 的零点正是会话起点,只有取会话起点,
 * 「末步 `atMs + stepMs`」才是这一局的墙钟。
 *
 * 与 `generatedAt` 一样**只作留档**:任何派生指标(命中率、均分、排名)都不读它,绝对时钟不进
 * 确定性路径。它同样不进 `required`(历史档没有它),同样不触发档形状版本升级(可选键的并集
 * 扩展,老档一个字节都不用改)。
 *
 * ── 档案形状版本:一档一读法,不靠猜 ────────────────────────────────────────
 *
 * 本文件里有**三个版本号,各管一件事**:
 *
 * | 版本号 | 管什么 | 落在哪个键 |
 * |---|---|---|
 * | 档案形状版本 | 这份文件按哪种形状读(读兼容契约) | `archiveSchemaVersion` |
 * | 优化段版本 | 优化段内部的形状变体 | `optimization.version` |
 * | harness 身份 | 模型当时面对的世界(叙事版本 + 行为清单哈希) | `harnessVersion` / `harnessDigest` |
 *
 * 三者同进同出会漂移,所以关系写死成断言(装载期判,判据与措辞在 runner 的
 * `archiveShapeIssuesOf` / `validateArchiveCandidateRelations` 一处,**两个读入端共用**):
 * **档案形状版本为 3 时,优化段版本必须是 3 或优化段缺席**;反过来,**带了 agent 字段却缺
 * `archiveSchemaVersion: 3` 即报错**。这两个方向合起来正是「新形状不许被老读法读进去,
 * 老形状不许被悄悄当成新形状」。
 *
 * 为什么不用 JSON Schema 的 `if/then` 表达这条关系:读入端有两条——`apps/cli` 的 ajv 与
 * runner 的 `z.fromJSONSchema`——而后者不支持条件 schema(`if/then/else` 直接报错)。把一条
 * 判据写进只有一半读者能执行的位置,等于让它在一半路径上失效,所以它归装载期断言。
 *
 * ── 形状一次定死:生成管线落地时只填值,不改形状 ───────────────────────────────
 *
 * 这十一项与它们的嵌套形状**由本文件定死**,生成管线(gen 侧那一票)落地时**只填值**。
 * 改字段要走一次有意的变更,像改一个错误码名那样:改一处就波及已经冻结在 `archive/` 里的
 * 每一份 `meta.json`,以及每份引用了它的 `input.json`。**理由写在这里是因为直觉会骗人**:
 * 后来者看到「元数据还差一个字段」时,最自然的动作是往 schema 里加一个够用的键,而那正是
 * 让「形状一次定死」这句话失效的动作。半截字段与放行额外属性的空 schema 同样被禁
 * (`pending.ts` 的头注是那两条纪律的家)。
 *
 * ── 本模块不含运行时代码 ──────────────────────────────────────────────────────
 * 交付的是类型与 JSON Schema 数据。ajv 校验器不在这儿:真源包不依赖任何包,也不能依赖 ajv
 * (hld §3.2)。跨字段判据(版本三处一致、哈希与实测是否相等、
 * 轮数与 prompt 条数是否相等)归 `apps/cli` 的装载期断言。
 */

import {
  ARCHIVE_AGENT_SELECTION_JSON_SCHEMA,
  ARCHIVE_GRID_SELECTION_JSON_SCHEMA,
  ARCHIVE_SELECTION_JSON_SCHEMA,
  type ArchiveSelection,
} from "./selection-plan.js";
import { EVALUATE_CALL_LIMIT } from "./tool-channel.js";
import { TRIAL_GRID_SCORE_JSON_SCHEMA, type TrialGridScore } from "./trial-grid-summary.js";
import {
  TRIAL_PLAN_JSON_SHAPE,
  TRIAL_PLAN_SCRIPT_JSON_SCHEMA,
  TRIAL_SEEDS,
  TRIAL_SPARRING_ROLE_ORDER,
  type TrialPlan,
  type TrialPlanScript,
} from "./trial-plan.js";
import type { JsonValue } from "./index.js";

/**
 * 统一事实优化的跨进程政策；只有数据，没有运行时判定。
 *
 * ── 两版并行，历史档不改写 ──
 *
 * `OPTIMIZATION_VERSION`（v1）= 三场单图试跑：种子是三个固定值，没有计划、没有陪练清单，
 * 候选也没有分数。`OPTIMIZATION_GRID_VERSION`（v2）= 评测网格（每候选整张网格）：计划、
 * 四份陪练身份、每个候选的网格分数与场数、同字节复用的来源都进档。
 *
 * v1 是**历史档的形状**，不是「待迁走的旧东西」：`archive/` 里已冻结的档不迁移、不回填，
 * 读入端按 `version` 分派（见 runner 的 `validateArchiveCandidateRelations` 与
 * `archiveTrialPlanOf`）。所以这里不改 v1 的类型与 const，只另写一版。
 */
export const OPTIMIZATION_VERSION = 1 as const;
export const OPTIMIZATION_GRID_VERSION = 2 as const;
/**
 * v3 = 分步（agent）形态的候选序。
 *
 * 只有 `{version, candidates}`：候选条数 1..3、**没有 `stage`**。`stage` 连同它对应的
 * 阶段机制一起消失，候选的数组下标就是「第几次评测」，胜者取**均分最高**的那一次（并列取较晚）。
 * 阶段概念的其余下游（反馈轮数、跨阶段复用、网格计划与陪练身份）也随之作废，所以 v3 的
 * 优化段里既不写 `feedbackRounds`，也不写 `plan` / `sparring` / `reusedFromStage`。
 */
export const OPTIMIZATION_AGENT_VERSION = 3 as const;
export const OPTIMIZATION_FEEDBACK_ROUNDS = 2 as const;
export const OPTIMIZATION_STAGES = [0, 1, 2] as const;

/**
 * 评测配额（= 一份档案最多几个候选）。三次 `evaluate` 是**上限**，不是下限。
 *
 * ── 它是**派生值**，不是真源 ──
 *
 * 真源在 harness 侧：`tool-channel.ts` 的 `EVALUATE_CALL_LIMIT`（dispatcher 执行的那个数）。
 * 「一次会话最多几次真评测」与「一份档案最多几个候选」是同一个事实的两种读法——候选就是真评出
 * 成绩的 `evaluate`——所以这里只做投影，不另写一个字面量。方向不能反过来：档案形状是消费侧的
 * 记录格式，让它去带动 harness 配额，等于「改 JSON 排版就让榜断代」。
 *
 * 与 `OPTIMIZATION_STAGES.length` 数值相同是巧合而不是同一个事实：那张表是 v1/v2 的
 * 三阶段下标，本常量是分步形态的调用配额。改一个不意味着改另一个。
 */
export const OPTIMIZATION_CANDIDATE_LIMIT = EVALUATE_CALL_LIMIT;

/**
 * 档案形状版本（「三个版本号各管一件事」的第一件：档案级的**读兼容契约**）。
 *
 * 它必填于**新档**、缺席于历史档；装载器与报告按它分派，不认识的版本**拒读**而不是猜。
 * 它是唯一能覆盖「失败档没有优化段」的版本号——优化段版本回答不了「这份文件按哪种形状读」。
 *
 * ── 写侧只写 4，读侧 3 与 4 都认（v3 不迁移）──
 *
 * 4 是协议从「文本围栏块 + fd 3 薄壳」换成「原生 tool calling」那一次：`action.kind` 多了
 * `check` / `probe` 两档，`steps[i]` 多了 `toolCall`（逐字字节的家），`none` 档多了
 * `rejectReason`（这一步被哪一档拒了），`raw` 因此可以是空串。
 *
 * v3 档**照旧可读、不迁移、不回填**：`archive/` 下已经有真档，它们是校准 harness 的证据，
 * 改写它们的形状等于改证据。两个版本的差别只有一条，而且判据只有一处（见 runner 的
 * `archiveShapeIssuesOf` 的 `archive-step-shape`）：**v3 的步里不许出现 `check` / `probe` /
 * `write` / `edit`，也不许带 `toolCall` 或 `action.rejectReason`**——那时这些在世界里根本不存在。
 *
 * ── 加档不升版本：`write` / `edit` 是并集扩展 ──
 *
 * v4 定形状之后又多了 `write` / `edit` 两档动作，而 `ARCHIVE_SCHEMA_VERSION` **仍然记 4**。
 * 理由是判别联合的**并集**扩展：老档一个字节都不用改，它们不会有这两档，读侧照样认得；
 * 而「v3 不许有它们」由 `V4_ONLY_STEP_ACTION_KINDS` 在装载期拒读，不需要第二个版本号。
 * 升一次版本的真实代价是**所有旧档要被读侧重新分类**，而这次没有任何旧档的形状被改动——
 * 为此升号等于用一次伪断代换一句「这次真的改了形状」。
 *
 * 所以常量分两件：`ARCHIVE_SCHEMA_VERSION` 是**写侧**写的那个数，`ARCHIVE_SCHEMA_VERSIONS`
 * 是**读侧**认的那些数。写成一件（`enum` 里含本版的 const）会让「新档写哪个」变成一个巧合。
 */
export const ARCHIVE_SCHEMA_VERSION = 4 as const;

/** 读侧认的形状版本（v3 与 v4 并认）。写侧只写 `ARCHIVE_SCHEMA_VERSION`。 */
export const ARCHIVE_SCHEMA_VERSIONS = [3, ARCHIVE_SCHEMA_VERSION] as const;

/** 一份档案的形状版本：`"legacy"` = 缺席（v1/v2 历史档），其余是两个认得的版本号。 */
export type ArchiveShapeVersion = "legacy" | (typeof ARCHIVE_SCHEMA_VERSIONS)[number];

export type ArchiveOptimizationCandidate = {
  readonly stage: (typeof OPTIMIZATION_STAGES)[number];
  /** 全局 1 起协议轮号，包含诊断修复响应，不包含传输重试。 */
  readonly protocolRound: number;
  /** 相对 archive/<slug>/ 的独占旁挂 basename。 */
  readonly scriptFile: string;
  readonly observationsFile: string;
  readonly scriptSha256: string;
  /**
   * 这一阶段候选**实际发出**的生成参数（`generationParams()` 的返回值，原样落档）。
   * 新档必写；旧档（本字段出现前冻结）没有它，读入侧按可选处理。
   */
  readonly params?: JsonValue;
  /**
   * v2 起必填：这张网格给它的**唯一**分数（网格平均名次积分）。
   * 生成侧不重算分数——它逐字来自该轮的 `<观测文件>.grid.json`（算术真源在 runner 的
   * `trial-score.ts`），v2 的 schema 把这一栏写进 `required`。
   */
  readonly score?: TrialGridScore;
  /**
   * v2 起必填：这张网格的场数（= 计划声明的场数）。
   * 与 `score.countedMatches` 双存，装载期断言两者相等——「少跑几场凑个好看的均分」在形状层就写不出来。
   */
  readonly matchCount?: number;
  /**
   * v2：编译产物字节与**更早阶段**相同时，复用的是哪一阶段的网格结果。
   * 复用不是「跳过校验」：逐场证据必须与来源逐字一致，装载期按它核对来源、字节与分数。
   */
  readonly reusedFromStage?: (typeof OPTIMIZATION_STAGES)[number];
};

/** 计划里的一份陪练身份（四份陪练写进存档时原样搬过来）。 */
export type ArchiveOptimizationSparring = Pick<
  TrialPlanScript,
  "id" | "role" | "source" | "scriptSha256"
>;

/** v1：三场单图试跑（历史档）。种子固定三条；计划与陪练身份在 v2 才有。 */
export type ArchiveOptimizationV1 = {
  readonly version: typeof OPTIMIZATION_VERSION;
  readonly feedbackRounds: typeof OPTIMIZATION_FEEDBACK_ROUNDS;
  readonly trialSeeds: typeof TRIAL_SEEDS;
  /** 装载端校验 stage 顺序、协议轮号递增及最终候选 hash 关系。 */
  readonly candidates: readonly ArchiveOptimizationCandidate[];
};

/**
 * v2：评测网格（每候选整张网格）。
 *
 * 种子**不在这里单列**：网格的种子是逐场事实（`plan.matches[].seed`），计划摘要覆盖它们。
 * 再存一份 `trialSeeds` 就是同一件事的第二个家，而 v2 的种子本来就不是「三个」。
 */
export type ArchiveOptimizationGrid = {
  readonly version: typeof OPTIMIZATION_GRID_VERSION;
  readonly feedbackRounds: typeof OPTIMIZATION_FEEDBACK_ROUNDS;
  /** 完整试跑计划（含 `planSha256`）：这批候选跑的是哪张网格，只由它回答。 */
  readonly plan: TrialPlan;
  /** 陪练身份（与 `plan.scripts` 同形，装载期逐项比对）。 */
  readonly sparring: readonly ArchiveOptimizationSparring[];
  readonly candidates: readonly ArchiveOptimizationCandidate[];
};

export type ArchiveOptimization =
  | ArchiveOptimizationV1
  | ArchiveOptimizationGrid
  | ArchiveOptimizationAgent;

/**
 * 一步**被拒**的那一档（`action.kind === "none"` 里 `rejectReason` 的值域）：零次调用、多于一次
 * 调用、工具名不在声明集合里、`arguments` 不是合法 JSON 或形状不符。
 *
 * ── 为什么这里有一份，而真源在 `packages/gen/src/agent/action.ts` ──
 *
 * 依赖方向是 **gen → schema**（本包不 import 任何包，hld §3.2），所以本包不能引用 gen 的
 * `ACTION_REJECT_REASONS`。而「这一步被哪一种拒绝档拒了」要成为档案里的一格，归档契约就需要
 * 这组名字的枚举，于是它在这里再写一遍。漂移不靠自觉，靠 gen 侧一条类型级断言
 * （`agent/action.ts` 的 `ArchiveRejectReasonsMatchAction`）：任一侧多一个、少一个、改一个字母，
 * `tsc -b` 就红。反方向（schema → gen）不存在——本包不认识 gen，也不需要认识。
 *
 * ── 为什么这组名字值得进档案 ──
 *
 * 四个拒绝原因在过程记录里原本全部塌成 `action.kind === "none"`，档名只活在纠正消息的散文里；
 * 而纠正消息是**给模型的**，读档的人（报告、复盘）看不到是哪一档。四档的处方不同——
 * 「一次都别漏调用」「别并行」「名字拼错」「参数写坏」——所以档名是诊断要指的那件事本身。
 */
export const ARCHIVE_STEP_REJECT_REASONS = [
  "no-tool-call",
  "multiple-tool-calls",
  "unknown-tool",
  "malformed-arguments",
] as const;

export type ArchiveStepRejectReason = (typeof ARCHIVE_STEP_REJECT_REASONS)[number];

/**
 * 一步（一次模型调用）的过程记录条目。
 *
 * 最小键集合现在定死：装载器要靠它判完整性。`raw`（模型原文）与 `result`（结果侧证据）
 * 是可选键—— 已裁决「条目可选键不升形状版本」 沿用同一条先例。
 */
export type ArchiveStepAction =
  /**
   * 这一步调用了 `bash` 工具：`command` 是那次调用 `arguments.command` 的**解析值**（一条命令串，
   * 可以含换行），原样交给一次 `bash -c`。
   *
   * 它是**派生值**，逐字字节的家是 `steps[i].toolCall.argumentsJson`。v4 起这一档的语义收窄成
   * 「真的跑了一个 shell」：`write` / `edit` / `check` / `probe` / `evaluate` / `finish` 都有自己的档，
   * 模型调它们时不再借道 `bash`（新世界里没有一次 `bash -c` 跑过它们）。
   */
  | { readonly kind: "bash"; readonly command: string }
  /**
   * 这一步调用了 `write` 工具：把 `/workspace/script.ts` **整份覆盖**成本次给的 `content`。
   *
   * **v4 后续新增（不升版本）**。独立成档而不记成 `bash` 或 `none`：那是让档案说谎——新世界里
   * 没有一次 `bash -c` 跑过 `write`，而它确实写了一份文件。内容本身不进这一格：逐字字节的家
   * 是 `steps[i].toolCall.argumentsJson`，落盘事实在 `steps[i].stdout`（第一行 `(N chars, M lines)`，
   * 第二行是版本指纹与相对上一版的差异量）。
   * v3 档**拒读**这一档（那时世界里没有这个工具）。
   */
  | { readonly kind: "write" }
  /**
   * 这一步调用了 `edit` 工具：在当前的 `/workspace/script.ts` 上做多块替换（全命中或零改写）。
   *
   * **v4 后续新增（不升版本）**，理由同 `write`。改了几块、失败在第几块都在 `steps[i].stdout` /
   * `steps[i].stderr` 里，那一格不进档案形状。v3 档**拒读**这一档。
   */
  | { readonly kind: "edit" }
  /**
   * 这一步调用了 `check` 工具：tsc + 静态校验，一个候选都不产出。
   *
   * **v4 新增**。独立成档而不记成 `{kind:"bash", command:"check"}`：那是让档案说谎——新世界里
   * 没有一次 `bash -c` 跑过 `check`。读侧因此能把「跑了 4 次 bash」与「check 了 4 次」分开。
   */
  | { readonly kind: "check" }
  /**
   * 这一步调用了 `probe` 工具：拿当前脚本跑完整计划的**前几场**（场数与来历见
   * `probe-limits.ts` 的 `PROBE_MATCH_LIMIT`），回每轨最坏占用读数。
   *
   * **v4 新增**。独立成档而不记成 `{kind:"bash", command:"probe"}`：那是让档案说谎——新世界里
   * 没有一次 `bash -c` 跑过 `probe`。读侧因此能把「跑了 4 次 bash」与「probe 了 4 次」分开。
   *
   * **定档时它是一个没有写者的合法成员，那是有意的**：票 02 定 v4 形状时 `probe` 还没接进
   * dispatcher（写者要到票 08），现在就定型是为了让 `archiveSchemaVersion: 4` **一次定死**，
   * 票 08 接线时不必再动一次版本号。留空窗的代价只有一条——那段时间里 v4 的写者从不产出它，
   * 而读侧认得它。
   *
   * **现在它有写者了**：票 08 已接线，`agent/loop.ts` 把 `probe` 调用归成
   * `{kind: "probe"}`，`host/dispatcher.ts` 与 `host/probe-service.ts` 执行它。
   * v3 档仍**拒读**这一档（v3 的世界里没有这个工具）。
   */
  | { readonly kind: "probe" }
  /** 这一步调用了 `evaluate` 工具：这一次评测产出一个候选（「`evaluate` 即提交」）。 */
  | { readonly kind: "evaluate" }
  /**
   * 这一步以**收工工具**结束：模型调用了 `finish`，会话在这一步之后停下。
   *
   * 枚举值仍叫 `done`：那是 v3 档案形状里的常量，语义是「这一步以收工工具结束」，与工具叫什么
   * 名字无关（工具叫 `finish`，而 `done` 是 bash 保留字）。改名在 v4 上已无版本代价，但读侧与
   * 报告的改动量为零收益——那处不一致已写在唯一需要读它的地方。
   */
  | { readonly kind: "done" }
  /**
   * 这一步**没有可执行的动作**：零次工具调用 / 多于一次 / 工具名不在声明集合里 / `arguments`
   * 不是合法 JSON 或形状不符，或者响应两次都被输出上限截断而转了格式反馈。一条命令都没跑，
   * 但这一步照样计入步数与过程记录（「`done` 不是免费出口」的同一条计数口径：一次
   * 模型调用就是一步）。
   *
   * 为什么不复用 `bash` 加一个空 `command`：空命令在 `bash` 那一格是不合法的（`minLength: 1`），
   * 而放宽它等于让「跑了空 shell」与「什么都没跑」在档案里同形——后者恰恰是校准 harness 时最
   * 想看见的那种步。
   *
   * ── `rejectReason` 挂在**这一档里**，不挂在 `steps[i]` 上 ──
   *
   * 它只对「被某一档拒了」的 `none` 步有意义：`{kind:"bash", rejectReason:…}` 是一句自相矛盾的
   * 话，而挂在 `steps[i]` 上没有任何东西拦得住它。判别联合的这一档就是「被拒」这个前提本身，
   * 写在这里，读侧必须先窄化 `kind` 才够得着它——编译器顺手替契约做了一次检查。
   *
   * 它是**可选**键，缺席有两种含义，读侧不许合并：`none` 却没有它 = 两步截断转了格式反馈（那次
   * 没有「被哪一种拒绝档拒」这回事）；有它 = 那一步的纠正消息属于这一档。
   */
  | { readonly kind: "none"; readonly rejectReason?: ArchiveStepRejectReason };

/**
 * 这一步发起的**那一次工具调用**（v4 新增）：逐字字节的家（「模型看到的字节 = 落盘的
 * 字节」）。
 *
 * ── 为什么它必须存在 ──
 *
 * 工具调用那一轮的 `choices[0].message.content` 通常是空串（模型没说话，只调了一次工具），于是
 * `raw` 会是空串。而那里的真正产物是渠道给的 `tool_calls`，没有这一格就整条丢掉——「模型看到
 * 的字节 = 落盘的字节」当场作废。
 *
 * ── 两个字段的分工 ──
 *
 * `argumentsJson` 是**渠道给的原始 JSON 字符串**，原样落档、不重编码：发回历史时
 * `tool_calls[0].function.arguments` 就是这串字节，所以「发回去的 == 落盘的」重新成立。
 * `action.command` 则是它 `JSON.parse` 之后的派生值（注解）——与 `optimization.candidates`
 * 之于动作标签同一条纪律：逐字字节一个家，解析后的语义另一个家。
 *
 * 渠道给的 `tool_call_id` **不在这里**：那是每次不同的无意义字节，进档案就进了 digest 的路径；
 * 配对 id 由历史构造处确定性派生（`call-<步号>`）。
 */
export type ArchiveStepToolCall = {
  /** 调用的工具名，逐字来自渠道。 */
  readonly name: string;
  /**
   * `arguments` 的**原文**：渠道给的 JSON 字符串，原样落档、不重编码。
   *
   * 空串是合法的（有些渠道对不收参数的工具给 `""`），而它必须是合法 JSON 能解析成对象这一点
   * 由 `action.kind` 回答：能走到 `bash` / `check` / … 就说明这一步的 `arguments` 解析过。
   */
  readonly argumentsJson: string;
};

/** 结果侧证据：这一轮被什么驱动、编译错误码（发送侧证据在 `generationLog` 里）。 */
export type ArchiveStepResult = {
  readonly kind: "tsc" | "contract";
  readonly errorCodes: readonly string[];
};

export type ArchiveStep = {
  /** 步号，1 起；等于 `generationLog` 里那一行的 `round`。 */
  readonly step: number;
  readonly action: ArchiveStepAction;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  /**
   * 模型当时的原始文本 = `message.content`（与发回去的字节同源）。不截断：截它会让模型看到自己
   * 被砍断的代码。
   *
   * **空串在 v4 里是合法的**，而且常见：工具调用那一轮模型常常什么都没说，真正的产物在
   * `toolCall` 里。「`raw` 为空」本身不是丢数据的证据——「`raw` 为空**且** `toolCall` 也缺席」
   * 才是。
   */
  readonly raw?: string;
  /**
   * 这一步发起的那一次工具调用（v4 新增）。逐字字节的家，`action` 是它的派生注解。
   *
   * 缺席有两种：v3 档（那时还没有工具调用信封）、以及一步没跑任何工具（`action.kind === "none"`）。
   */
  readonly toolCall?: ArchiveStepToolCall;
  /** 步起点相对会话起点的偏移（毫秒）。 */
  readonly atMs: number;
  /** 沙箱执行加观测回填（毫秒）。 */
  readonly harnessMs: number;
  readonly result?: ArchiveStepResult;
};

/**
 * v3 的候选：**没有 `stage`**，`step` 是那次 `evaluate` 的步号。
 *
 * 数组下标即「第几次评测」。`optimization` 缺席时（非成功档）没有胜者这回事；
 * 有冻结脚本时，**胜者是均分最高的那一次**（并列取较晚），可以不是末位。
 * `score` / `matchCount` 必填：成绩来自那次 `evaluate` 评的那个版本，且分母不许缩。
 */
export type ArchiveOptimizationCandidateAgent = {
  readonly step: number;
  /** 相对 archive/<slug>/ 的独占旁挂 basename。 */
  readonly scriptFile: string;
  readonly observationsFile: string;
  readonly scriptSha256: string;
  /** 这一次 `evaluate` 时实际发出的生成参数（端点原生形状，原样落档）。 */
  readonly params?: JsonValue;
  readonly score: TrialGridScore;
  readonly matchCount: number;
};

/**
 * 两种形态的候选：one-shot（带 `stage` / `protocolRound`）与 v3（带 `step`）。
 *
 * 失败记录是**两种形态共用**的一份文件（「失败档与成功档同形」），所以它的候选栏
 * 必须容得下两版；读入端按档案形状版本分派（见 runner 的 `failureCandidatesOf`）。
 */
export type AnyArchiveOptimizationCandidate =
  | ArchiveOptimizationCandidate
  | ArchiveOptimizationCandidateAgent;

/** v3：分步形态的候选序（1..3 条，无 `stage`，无计划——网格计划不进这份档案）。 */
export type ArchiveOptimizationAgent = {
  readonly version: typeof OPTIMIZATION_AGENT_VERSION;
  readonly candidates: readonly ArchiveOptimizationCandidateAgent[];
};

/** 一轮协议迭代的完整 prompt。刻意不写成带元字段的对象——见头注「逐轮」那一栏。 */
export type ArchivePrompt = string;

/**
 * 静态校验器那次的结论。
 *
 * **为什么是「结论 + 失败条目」两格,而不是一个布尔**:`passed: true` 单独存在时,
 * 「判了什么」无处可查,而冻结档的用处恰恰是日后回答「这份脚本当时凭什么被放行」。
 * 失败条目是**面向作者**的文本,不是 ajv 诊断(后者由读入端当场现产,不进档)。
 */
export type ArchiveValidation = {
  /** 静态校验器(hld §6.2)那一次是否通过。 */
  readonly passed: boolean;
  /** 失败条目;`passed` 为真时取空数组。两格都必填——「没失败」与「没查」不是同一件事。 */
  readonly errors: readonly string[];
};

/** 冻结脚本 `meta.json` 的全部内容。十一项必填；优化旁证可选，旧档兼容。 */
export type ArchiveMeta = {
  readonly model: string;
  readonly modelVersion: string;
  /**
   * 渠道身份(含档位,如 `commandcode-goat-2026-11`)。
   *
   * 可选:本字段出现前冻结的历史档没有它,那些档仍要能装载、能回放、能进报告。
   * 新档由生成管线必写(配置里的 `channelId` 是必填项)。
   */
  readonly channelId?: string;
  readonly generatedAt: string;
  /**
   * 这一局会话的起点时刻（绝对 ISO，与 `generatedAt` 同格式）。
   *
   * 可选:本字段出现前冻结的历史档没有它,那些档仍要能装载、能进报告。它只作留档——
   * **任何派生指标都不读它**（与 `generatedAt` 同一条纪律:绝对时钟不进确定性路径）。
   *
   * 语义是**会话起点**而不是批次起点:批次起点已编码在 `runId` 里(一个多模型串行批次与其中
   * 单个模型的起点可差整场会话),而步级 `atMs` 的零点正是会话起点——只有取会话起点,
   * 「末步 `atMs + stepMs`」才是这一局的墙钟。
   */
  readonly startedAt?: string;
  /** 协议迭代轮数,与 `prompts` 的长度双存,装载期断言两者相等。 */
  readonly protocolRounds: number;
  /**
   * 起始 prompt 链的逐条文本:one-shot（历史）档下标即轮次、长度等于 `protocolRounds`;v3 档
   * 只有一条（零步会话为零条）。
   *
   * v3 下它装的是「这个会话是拿哪份 prompt 起的」——首条 `user` 的逐字文本。`system` 不在
   * 这里:它是协议,归属由 `harnessVersion` / `harnessDigest` 与 `prompts/agent-system.md` 承担
   * （同一份字节存两处就会滞）。
   */
  readonly prompts: readonly ArchivePrompt[];
  /** 生成日志,逐行一条。 */
  readonly generationLog: readonly string[];
  readonly ruleset: string;
  readonly validation: ArchiveValidation;
  readonly tscVersion: string;
  /** `script.js` 的 sha256(小写十六进制 64 位)。复算认编译产物,不认 `script.ts`。 */
  readonly scriptSha256: string;
  /** 沙箱 runtime 的 hash(小写十六进制 64 位)。 */
  readonly sandboxRuntimeHash: string;
  readonly optimization?: ArchiveOptimization;
  readonly selection?: ArchiveSelection;
  /**
   * 档案形状版本。**新档必写**、历史档缺席。
   *
   * `additionalProperties: false` 与「一档一读法」的冲突由它解开：装载器先看这一格分派，
   * 带 agent 字段却没有它、或写了个不认识的数字，一律拒读（不猜、不降级）。
   */
  readonly archiveSchemaVersion?: (typeof ARCHIVE_SCHEMA_VERSIONS)[number];
  /** 模型席位的上下文窗口（token）。档案自足优先：历史报告不用今天的配置解释昨天的行为。 */
  readonly contextLength?: number;
  /** harness 的叙事版本（如 `bash-mini/0.1`）：人维护的「模型面对的世界」的代号。 */
  readonly harnessVersion?: string;
  /** harness 行为清单的 sha256：动作语法、挂载、配额、观测出口、截断上限…… */
  readonly harnessDigest?: string;
  /** 这一次会话是怎么停的。与落档判据正交：停止原因不决定是否成功。 */
  readonly termination?: ArchiveTermination;
  /** 终止发生在第几步（0 = 一次模型调用都没有成功）。 */
  readonly atStep?: number;
  /**
   * 这一场会话续跑过几次（按发生序；缺席 = 一次都没断）。
   *
   * ── 为何它是文件级而不是行级 ──
   *
   * 断连是一个**会话**层面的事实：那一刻既没有轮次结论，也没有动作被执行。硬把它写成一行日志会
   * 与既有读法打架（那里一行一轮、轮号不得重复），所以它单独占一格。每一条只回答三件事：断在第
   * 几步、断在哪一类、等了多久。
   *
   * 可选：本字段出现前冻结的档没有它，且大多数会话本来就一次都没断（那些档不写空数组，`缺席`
   * 与 `[]` 同义）。
   */
  readonly resumed?: readonly ArchiveSessionResume[];
  /** 过程记录：一步一条，与协议轮数同义（零步会话写 `[]`）。 */
  readonly steps?: readonly ArchiveStep[];
};

/**
 * 终止原因：`done` / 步数耗尽 / 总墙钟耗尽 / 上下文守卫 / 连续三次动作解析失败 /
 * 传输重试耗尽。它只决定循环怎么停，不决定落档——有候选就是成功档。
 *
 * `done` 这一格读作「模型用收工工具结束了会话」（模型侧那条命令叫 `finish`）；名字留在档案形状
 * 里不动，旧档照旧可读。
 */
export const ARCHIVE_TERMINATIONS = [
  "done",
  "max-steps",
  "wall-clock",
  "context",
  "action-parse",
  "transport",
] as const;
export type ArchiveTermination = (typeof ARCHIVE_TERMINATIONS)[number];

/** 传输失败的细分，与 gen 的 `TransportFailureKind` 逐字相同（本包不反向依赖 gen，故在此立表）。 */
export const SESSION_RESUME_KINDS = ["rate-limited", "server", "network", "timeout"] as const;
export type SessionResumeKind = (typeof SESSION_RESUME_KINDS)[number];

/**
 * 一次会话级续跑：在哪一步断的、断在哪一类、等了多久。
 *
 * 轮廓与 gen 的 `SessionResume` 相同，但**不是双写**：那是写入侧的过程形状，这是读侧认的档形状。
 * 保留两条是因为两侧生命周期不同（前者进不了档案、后者要能被旧读器拒读），而字段逐字相同。
 */
export type ArchiveSessionResume = {
  /** 断在第几步（1 起）。**不占步**：续跑成功后这个步号仍会被同一步用掉。 */
  readonly atStep: number;
  readonly kind: SessionResumeKind;
  /** 实测等了多少毫秒（不进 active 墙钟）。 */
  readonly waitMs: number;
};

/**
 * agent 形态**独有**的顶层键（不含 `archiveSchemaVersion` 本身）。
 *
 * 两个用途：装载期判「带 agent 字段却缺 `archiveSchemaVersion: 3`」，以及 v3 的必写清单。
 * 它们排在同一个表里，是因为「哪些键属于新形态」是同一个事实——分成两张表迟早分叉。
 */
export const AGENT_ARCHIVE_FIELD_KEYS = [
  "steps",
  "contextLength",
  "harnessVersion",
  "harnessDigest",
  "termination",
  "atStep",
] as const;

/**
 * agent 形状里**可选**的顶层键：可以缺席的（历史档没写过，或这一场根本没发生）。
 *
 * 与上面那张表分开的理由只有一条：那张表同时是「新档必写」的清单（`AGENT_ARCHIVE_REQUIRED_KEYS`
 * 由它拼出）。把可选键混进去，等于要求每一份新档都写一个空数组——那是把「没断过」与「这个字段
 * 还不存在」压成同一个噪音。它们仍属 agent 独有，所以「带它却缺 `archiveSchemaVersion`」照样拒读。
 */
export const AGENT_ARCHIVE_OPTIONAL_FIELD_KEYS = ["resumed"] as const;

/** v3 档案必须同批写出的键（`archiveSchemaVersion` + 上面六个）。JSON Schema 表达不了条件必填。 */
export const AGENT_ARCHIVE_REQUIRED_KEYS = [
  "archiveSchemaVersion",
  ...AGENT_ARCHIVE_FIELD_KEYS,
] as const;

/** 键序即 `required` 序、`meta.json` 的书写序,不容另定一处。 */
const REQUIRED_KEYS = [
  "model",
  "modelVersion",
  "generatedAt",
  "protocolRounds",
  "prompts",
  "generationLog",
  "ruleset",
  "validation",
  "tscVersion",
  "scriptSha256",
  "sandboxRuntimeHash",
] as const;

/** sha256 的形状:小写十六进制 64 位。散列的**表示**归本 schema,取值比对归装载期。 */
const SHA256 = {
  type: "string",
  pattern: "^[0-9a-f]{64}$",
} as const;

/**
 * 候选一格的属性表（v1 / v2 / 失败记录共用一份写法）。
 *
 * 两版**只差在必填集**：v1（历史档）没有 `score` / `matchCount`，所以它们不进那一版的
 * `required`；v2 必须写。属性表不复制——否则「候选长什么样」就会有两个家。
 */
const OPTIMIZATION_CANDIDATE_PROPERTIES = {
  stage: { type: "integer", enum: OPTIMIZATION_STAGES },
  protocolRound: { type: "integer", minimum: 1 },
  scriptFile: {
    type: "string",
    pattern: "^(?!.*\\.\\.)[A-Za-z0-9][A-Za-z0-9._-]*$",
  },
  observationsFile: {
    type: "string",
    pattern: "^(?!.*\\.\\.)[A-Za-z0-9][A-Za-z0-9._-]*$",
  },
  scriptSha256: SHA256,
  // 故意不进 `required`：本字段出现前冻结的档没有它，旧档要能继续装载。
  // 新档的必写由生成侧（pipeline 的候选构造点）保证，不在 schema 里区分新旧。
  params: {
    type: "object",
    description:
      "这一阶段候选实际发出的生成参数（端点原生形状，原样落档），供事后查证「当时发的是什么」。",
  },
  // v2 起必填（见 `OPTIMIZATION_CANDIDATE_GRID_JSON_SCHEMA`）：分数逐字来自该轮 `.grid.json`。
  score: TRIAL_GRID_SCORE_JSON_SCHEMA,
  // v2 起必填：这张网格跑了多少场。
  //
  // ── 为什么这里是正整数域，不是 `const TRIAL_MATCHES_PER_CANDIDATE` ──
  //
  // 因为**有入库档会被读死**，这不是推论而是可验的事实：`fixtures/archive/v3-glyph-cluster/`
  // 与 `v4-tool-call/` 冻结在 32 场的网格上、候选写着 `matchCount: 32`，而它们的 `meta` 里
  // **没有 `plan`**（v3 起计划搬到候选旁挂的 `.grid.json`）。钉成当前常量（8 场）之后，
  // 这两份档在形状层就被拒，`archive-shape-versions.test.ts` 的「v3/v4 照旧读得出来」当场红。
  // `archive/` 的纪律是「新档写、老档不迁移、照旧可读」，所以形状这一格只管**类型**。
  //
  // ── 那真关系在哪判 ──
  //
  // 不在形状层，在**装载期**，而且分两条路：
  // - `plan` 在档里那一版（v2 网格档）：`runner` 的 `checkGridRelations` 逐候选核
  //   `matchCount === plan.matchesPerCandidate`，不一致就指名拒。
  // - `plan` 不在档里那一版（v3 起）：计划搬到了候选旁挂的 `.grid.json`，写入端由
  //   `packages/gen/src/trial-grid.ts` 的 `parseTrialGridSummary` 拿它与 expected plan 逐字比，
  //   连 `countedMatches` 一起核（不缩分母）；档案这一格由 `checkAgentCandidateRelations`
  //   核步号、独占文件与冻结字节 hash——它**不**比场数，因为 v3 起那件事已经不在 `meta` 里了。
  //
  // 另有一条**不相干**的路：计划**自身**的形状（`trial-plan.ts` 的 `TRIAL_PLAN_JSON_SCHEMA`）
  // 用 `const TRIAL_PLAN_VERSION` 与「能否由事实重建」把异代计划明着拒掉——那是为了在报告里
  // 指名「这份档属于另一条规则」，与候选这一格的可读性无关，别把两件事读成一件。
  matchCount: { type: "integer", minimum: 1 },
  // v2：同字节复用的来源阶段；缺席 = 本轮自己跑了网格。
  reusedFromStage: { type: "integer", enum: OPTIMIZATION_STAGES },
} as const;

/**
 * 候选一格的形状（**宽松那一版**）：v1 档与失败记录用它——历史档没有分数，
 * 失败记录里的候选也可能来自网格之前的中途失败。
 */
export const ARCHIVE_OPTIMIZATION_CANDIDATE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["stage", "protocolRound", "scriptFile", "observationsFile", "scriptSha256"],
  properties: OPTIMIZATION_CANDIDATE_PROPERTIES,
} as const;

/** v2 的候选：在宽松那一版上把 `score` 与 `matchCount` 改成必填。 */
const OPTIMIZATION_CANDIDATE_GRID_JSON_SCHEMA = {
  ...ARCHIVE_OPTIMIZATION_CANDIDATE_JSON_SCHEMA,
  required: [...ARCHIVE_OPTIMIZATION_CANDIDATE_JSON_SCHEMA.required, "score", "matchCount"],
} as const;

/** v1 的优化旁证：三场单图试跑（历史档形状，不迁移、不回填）。 */
const OPTIMIZATION_V1_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["version", "feedbackRounds", "trialSeeds", "candidates"],
  properties: {
    version: { type: "integer", const: OPTIMIZATION_VERSION },
    feedbackRounds: { type: "integer", const: OPTIMIZATION_FEEDBACK_ROUNDS },
    trialSeeds: {
      type: "array",
      minItems: TRIAL_SEEDS.length,
      maxItems: TRIAL_SEEDS.length,
      items: [
        { type: "integer", const: TRIAL_SEEDS[0] },
        { type: "integer", const: TRIAL_SEEDS[1] },
        { type: "integer", const: TRIAL_SEEDS[2] },
      ],
      additionalItems: false,
    },
    candidates: {
      type: "array",
      minItems: OPTIMIZATION_STAGES.length,
      maxItems: OPTIMIZATION_STAGES.length,
      items: ARCHIVE_OPTIMIZATION_CANDIDATE_JSON_SCHEMA,
    },
  },
} as const;

/** v2 的优化旁证：评测网格（计划 + 陪练身份 + 每候选的分数与场次 + 复用来源）。 */
const OPTIMIZATION_GRID_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["version", "feedbackRounds", "plan", "sparring", "candidates"],
  properties: {
    version: { type: "integer", const: OPTIMIZATION_GRID_VERSION },
    feedbackRounds: { type: "integer", const: OPTIMIZATION_FEEDBACK_ROUNDS },
    // 计划正文（不含方言声明）；「能否由事实重建」归 runner 的 `checkTrialPlan`。
    plan: TRIAL_PLAN_JSON_SHAPE,
    sparring: {
      type: "array",
      minItems: TRIAL_SPARRING_ROLE_ORDER.length,
      maxItems: TRIAL_SPARRING_ROLE_ORDER.length,
      items: TRIAL_PLAN_SCRIPT_JSON_SCHEMA,
    },
    candidates: {
      type: "array",
      minItems: OPTIMIZATION_STAGES.length,
      maxItems: OPTIMIZATION_STAGES.length,
      items: OPTIMIZATION_CANDIDATE_GRID_JSON_SCHEMA,
    },
  },
} as const;

/**
 * 一步的动作：判别联合，八档（`bash` / `write` / `edit` / `check` / `probe` / `evaluate` /
 * `done` / `none`）。
 *
 * ── 为什么这里只有**一套** schema，不并排两套（v3 与 v4）──
 *
 * 「v3 档不许有 `check` / `probe`」这条判据需要按 `archiveSchemaVersion` 分派，而分派只能用
 * `if/then` 表达；读入端有两条——`apps/cli` 的 ajv 与 runner 的 `z.fromJSONSchema`——后者不支持
 * 条件 schema（`if/then/else` 直接报错）。并排两套进 `oneOf` 也不行：`oneOf` 要**恰好一条**匹配，
 * 而 v4 的 `bash` 分支是 v3 的 `bash` 分支的超集，两个分支会同时命中。
 *
 * 所以形状这一层收**并集**（八档 + 可选 `toolCall`），按版本的排除写在装载期那一条判据里
 * （runner 的 `archiveShapeIssueOf` / `archiveShapeIssuesOf` 的 `archive-step-shape`，CLI 它渲染成
 * 诊断、runner 它抛成拒读）。代价是「v3 档塞 `{kind:"check"}`」由装载期而不是 ajv 拒；收益是
 * 判据只有一处，而且它能**点名** `check`——ajv 的 `oneOf` 失败给不出这个名字。
 */
const ARCHIVE_STEP_ACTION_JSON_SCHEMA = {
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["kind", "command"],
      properties: {
        kind: { type: "string", const: "bash" },
        command: { type: "string", minLength: 1 },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["kind"],
      properties: { kind: { type: "string", const: "write" } },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["kind"],
      properties: { kind: { type: "string", const: "edit" } },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["kind"],
      properties: { kind: { type: "string", const: "check" } },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["kind"],
      properties: { kind: { type: "string", const: "probe" } },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["kind"],
      properties: { kind: { type: "string", const: "evaluate" } },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["kind"],
      properties: { kind: { type: "string", const: "done" } },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["kind"],
      properties: {
        kind: { type: "string", const: "none" },
        // 可选键(先例:可选键不升形状版本);`enum` 与 gen 侧的
        // `ACTION_REJECT_REASONS` 同源,漂移由 gen 的类型级断言兜住。
        rejectReason: { type: "string", enum: ARCHIVE_STEP_REJECT_REASONS },
      },
    },
  ],
} as const;

/**
 * v4 新增、v3 世界里不存在的那几档动作。装载期按形状版本拒读 v3 里的它们。
 *
 * 名字跟着声明走而不是按时间分拨:`check` / `probe` 是换协议那一次加的，`write` / `edit` 是
 * 后续加的两档——对 v3 来说它们同一件事:那时这个世界里没有它们，所以一视同仁地拒读。
 */
export const V4_ONLY_STEP_ACTION_KINDS = ["check", "probe", "write", "edit"] as const;

/**
 * 一步发起的那一次工具调用（v4 新增）：逐字字节的家。
 *
 * `argumentsJson` **不重编码**——它必须与 `tool_calls[0].function.arguments` 逐字相同，否则
 * 「发回去的 == 落盘的」立刻不成立。它不写 `minLength`：空串是常见形状（不收参数的
 * 工具），而它到底有没有被解析成合法参数由 `action.kind` 回答。
 */
const ARCHIVE_STEP_TOOL_CALL_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "argumentsJson"],
  properties: {
    name: { type: "string", minLength: 1 },
    argumentsJson: { type: "string" },
  },
} as const;

/** 结果侧证据：驱动来源与编译错误码（发送侧证据在 `generationLog` 里，不在这里）。 */
const ARCHIVE_STEP_RESULT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "errorCodes"],
  properties: {
    kind: { type: "string", enum: ["tsc", "contract"] },
    errorCodes: { type: "array", items: { type: "string", minLength: 1 } },
  },
} as const;

/**
 * 一步的过程记录条目：最小键集合现在定死（装载器要靠它判完整性）。
 *
 * `stdout` / `stderr` 不写 `minLength`：空输出是合法事实。`raw` 与 `result` 可选，
 * 且它们的缺席不是「不完整」—— 已把「可选键不升形状版本」定成先例。
 */
export const ARCHIVE_STEP_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["step", "action", "stdout", "stderr", "exitCode", "atMs", "harnessMs"],
  properties: {
    step: { type: "integer", minimum: 1 },
    action: ARCHIVE_STEP_ACTION_JSON_SCHEMA,
    stdout: { type: "string" },
    stderr: { type: "string" },
    exitCode: { type: "integer" },
    raw: { type: "string" },
    toolCall: ARCHIVE_STEP_TOOL_CALL_JSON_SCHEMA,
    atMs: { type: "integer", minimum: 0 },
    harnessMs: { type: "integer", minimum: 0 },
    result: ARCHIVE_STEP_RESULT_JSON_SCHEMA,
  },
} as const;

/** v3 的候选：无 `stage`，`step` 是那次 `evaluate` 的步号；`score` / `matchCount` 必填。 */
export const ARCHIVE_OPTIMIZATION_CANDIDATE_AGENT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["step", "scriptFile", "observationsFile", "scriptSha256", "score", "matchCount"],
  properties: {
    step: { type: "integer", minimum: 1 },
    scriptFile: {
      type: "string",
      pattern: "^(?!.*\\.\\.)[A-Za-z0-9][A-Za-z0-9._-]*$",
    },
    observationsFile: {
      type: "string",
      pattern: "^(?!.*\\.\\.)[A-Za-z0-9][A-Za-z0-9._-]*$",
    },
    scriptSha256: SHA256,
    params: {
      type: "object",
      description: "这一次 `evaluate` 时实际发出的生成参数（端点原生形状，原样落档）。",
    },
    score: TRIAL_GRID_SCORE_JSON_SCHEMA,
    // 同 v2：场数归计划，不钉形状（历史档留在旧网格上，形状必须跨规则修订稳定）。
    // 这一条**是承重的**：v3 / v4 的入库档冻结在 32 场、且 `meta` 里没有 `plan`，钉成当前常量
    // 就会把它们读死；理由与真关系在哪判，见上面 `OPTIMIZATION_CANDIDATE_PROPERTIES.matchCount`。
    matchCount: { type: "integer", minimum: 1 },
  },
} as const;

/** v3 的优化段：只有 `{version, candidates}`；条数 1..3（三次评测是上限，不是下限）。 */
const OPTIMIZATION_AGENT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["version", "candidates"],
  properties: {
    version: { type: "integer", const: OPTIMIZATION_AGENT_VERSION },
    candidates: {
      type: "array",
      minItems: 1,
      maxItems: OPTIMIZATION_CANDIDATE_LIMIT,
      items: ARCHIVE_OPTIMIZATION_CANDIDATE_AGENT_JSON_SCHEMA,
    },
  },
} as const;

/**
 * 冻结脚本存档 `meta.json` 的 JSON Schema(hld §2.2.5:形状定义归真源包所有)。
 *
 * 与 `MAP_JSON_SCHEMA` / `RULESET_JSON_SCHEMA` 同纪律:
 * - `additionalProperties: false` 一律关掉,**含嵌套**(`validation` 那一层)。不关掉的话,
 *   手写 schema 只是一份注释,而且会让人以为「存档已校验」。
 * - 形状之外一概不管:版本三处一致、`scriptSha256` 与实测是否相等、`protocolRounds`
 *   与 `prompts.length` 是否相等,都是**跨字段**判断,draft-07 表达不了,归 `apps/cli`。
 * - **刻意不写放行额外属性的空 schema**,也不写半截字段(理由见头注与 `pending.ts` 头注)。
 */
export const ARCHIVE_META_JSON_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  title: "model-war 冻结脚本存档 meta",
  description:
    "冻结脚本存档的元数据(hld §7.4),十一项全部必填。形状由本文件一次定死,生成管线落地时只填值;" +
    "版本三处一致、产物哈希与实测是否相等、轮数与 prompt 条数是否相等,由 apps/cli 在装载期判," +
    "本 schema 只管单份 JSON 的形状。",
  type: "object",
  additionalProperties: false,
  required: REQUIRED_KEYS,
  properties: {
    archiveSchemaVersion: {
      type: "integer",
      enum: [...ARCHIVE_SCHEMA_VERSIONS],
      description:
        "档案形状版本(读兼容契约)。新档必写、历史档缺席;不认识的版本拒读而不是猜。它与优化段版本、harness 身份三者各管一件事。",
    },
    contextLength: {
      type: "integer",
      minimum: 1,
      description:
        "模型席位的上下文窗口(token)。档案自足优先:历史报告不用今天的 models.yaml 解释昨天的行为。它不进 harnessDigest——窗口是席位的属性,塞进 digest 会让同一个 harness 在两个窗口不同的模型上算出两个身份。",
    },
    harnessVersion: {
      type: "string",
      minLength: 1,
      description: "harness 的叙事版本(如 bash-mini/0.1):人维护的「模型面对的世界」的代号。",
    },
    harnessDigest: {
      ...SHA256,
      description:
        "harness 行为清单的 sha256(动作语法、可见二进制、挂载、网络、配额、服务、观测出口、deadline、截断上限与比例、守卫、工具链、done 语义)。清单不含档案形状与退避参数。",
    },
    termination: {
      enum: ARCHIVE_TERMINATIONS,
      description:
        "这一次会话是怎么停的。与落档判据正交:done / 步数耗尽 / 墙钟耗尽 / 上下文守卫 / 动作解析失败 / 传输耗尽都立即停,有候选就是成功档。",
    },
    atStep: {
      type: "integer",
      minimum: 0,
      description: "终止发生在第几步(0 = 一次模型调用都没有成功)。",
    },
    resumed: {
      type: "array",
      description:
        "会话级续跑的次数与每一笔的代价(缺席 = 一次都没断)。断连发生在传输层,那一刻既没有轮次结论也没有动作,所以不写成日志行(那一行一行一轮、轮号不得重复),而写在这一格。读它的人得知:台上这一跑中间断过、断在哪一步、等了多久。",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["atStep", "kind", "waitMs"],
        properties: {
          atStep: { type: "integer", minimum: 1 },
          kind: { type: "string", enum: SESSION_RESUME_KINDS },
          waitMs: { type: "integer", minimum: 0 },
        },
      },
    },
    steps: {
      type: "array",
      description:
        "过程记录:一步一条(一次模型调用 = 一步),与协议轮数同义,零步会话写空数组。它不进优化段——优化段装的是产物,过程记录装的是经过。",
      items: ARCHIVE_STEP_JSON_SCHEMA,
    },
    model: {
      type: "string",
      minLength: 1,
      description: "模型名。与 archive/<modelSlug>/<runId>/ 的目录名同源(hld §7.4 的拓扑)。",
    },
    modelVersion: {
      type: "string",
      minLength: 1,
      description:
        "模型版本/快照标识。模型侧按**快照**冻结而不按 git tag 冻结,故这是一格而不是两格:同一个版本号对应多份快照时,复算要认的是后者。",
    },
    channelId: {
      type: "string",
      minLength: 1,
      description:
        "渠道身份(含档位,如 commandcode-goat-2026-11)。榜键四维之一:同一 baseUrl 可以挂多个档位,差别在可用 modelId 与配额窗口,从 URL 推不出来。**刻意不进 required**:本字段出现前冻结的历史档没有它,回填等于伪造证据。",
    },
    generatedAt: {
      type: "string",
      minLength: 1,
      description: "生成日期,冻结时刻。只作留档,任何计算都不读它,所以不约束它的具体格式。",
    },
    startedAt: {
      type: "string",
      minLength: 1,
      description:
        "这一局会话的起点时刻(绝对 ISO,与 generatedAt 同格式)。语义是会话起点而不是批次起点——批次起点已编码在 runId 里,而步级 atMs 的零点正是会话起点。**刻意不进 required**:本字段出现前的历史档没有它,缺它是配置代差而不是坏档;回填等于伪造证据。它只作留档,任何派生指标都不读它。",
    },
    protocolRounds: {
      type: "integer",
      minimum: 0,
      description:
        "协议迭代轮数。与 prompts 的长度**双存**,装载期断言两者相等(双存的理由同 spawnTicks:两处都留才既可读又可判)。v3 档案里它等于 steps 的条数(一次模型调用 = 一步 = 一轮),起始 prompt 的条数则是零步为零、否则为一。",
    },
    prompts: {
      type: "array",
      description:
        "起始 prompt 链。one-shot(历史)档下标即轮次、长度等于 protocolRounds;v3 档只有一条(零步会话为零条),装的是首条 user 的逐字文本——system 是协议,不进这里(归 harnessVersion / harnessDigest)。刻意不写成带元字段的对象:现在每轮除了文本没有别的可填字段,一个空框架是负债(同 MapVariantSlot 头注里「不是带语义字段的对象」那一条)。",
      items: { type: "string", minLength: 1 },
    },
    generationLog: {
      type: "array",
      description: "生成日志,逐行一条。",
      items: { type: "string", minLength: 1 },
    },
    ruleset: {
      type: "string",
      pattern: "^v[0-9]+$",
      description:
        "冻结这份脚本时所用的规则集版本。必须与本仓版本常量、rulesets/vN.json 的文件名、docs/rules-vN/ 的目录名一致,装载期错配即拒跑,不静默降级(hld §7.1)。",
    },
    validation: {
      type: "object",
      description:
        "静态校验器(hld §6.2)那一次的结论。结论与失败条目两格都必填:「没失败」与「没查」不是同一件事。",
      additionalProperties: false,
      required: ["passed", "errors"],
      properties: {
        passed: { type: "boolean", description: "静态校验是否通过。" },
        errors: {
          type: "array",
          description: "面向作者的失败条目;通过时取空数组。",
          items: { type: "string", minLength: 1 },
        },
      },
    },
    tscVersion: {
      type: "string",
      minLength: 1,
      description:
        "把 script.ts 编译成 script-mode script.js 的 tsc 版本(hld §6.2/§7.4)。复算要能对上同一版编译器。",
    },
    scriptSha256: {
      ...SHA256,
      description:
        "script.js 的 sha256。**复算认编译产物,不认定版源码**——同一份 script.ts 换一版 tsc 会产出不同的 script.js,所以哈希取在产物这一侧。装载期与实测比对,不等即拒跑。",
    },
    selection: {
      // 与 `optimization` 同一条纪律：三版是**三个完整形状**（各自的 `additionalProperties: false`
      // 与必填集），所以 v1 档带 `plan.seeds` / v2 档带 `plan.scripts` / v3 档带 `stage` 都只能
      // 匹配上自己那一支，而不是被宽松放行。历史档不迁移，三种形状同时合法。
      oneOf: [
        ARCHIVE_SELECTION_JSON_SCHEMA,
        ARCHIVE_GRID_SELECTION_JSON_SCHEMA,
        ARCHIVE_AGENT_SELECTION_JSON_SCHEMA,
      ],
    },
    optimization: {
      // 版本分派：三版是**三个完整形状**（各自的 `additionalProperties: false` 与必填集），
      // 所以 v1 档带 `plan` / v2 档缺 `plan` / v3 档带 `stage` 都只能匹配不上，而不是被宽松放行。
      // 用 `oneOf` 而不是就地改 `const`：历史档不迁移，三种形状同时合法。
      oneOf: [
        OPTIMIZATION_V1_JSON_SCHEMA,
        OPTIMIZATION_GRID_JSON_SCHEMA,
        OPTIMIZATION_AGENT_JSON_SCHEMA,
      ],
    },
    sandboxRuntimeHash: {
      ...SHA256,
      description:
        "沙箱 runtime 的 hash(hld §5)。同一个脚本换一副沙箱跑,结果不保证一致,故它与产物哈希同样是必检项。",
    },
  },
} as const;

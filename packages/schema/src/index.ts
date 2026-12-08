/**
 * schema 包:类型、常量、参数 key 清单与 JSON Schema 的唯一真源(hld §2.2.5)。
 * 约束:本包无运行时代码(hld §3.2),不依赖任何包。
 *
 * **本文件是对外唯一入口**:包里按域分文件,
 * 公共面一律从这里再导出。做成多入口等于对外承诺,将来想收窄就晚了。
 * 因此域文件之间也只经本文件互相看见(仅类型 import,编译后不留痕)。
 */

// 名单类数据(hld §6.2:静态校验器与沙箱 runtime 消费同一份)。经生成器分发到工具包,
// 规则层读的是生成物而不是本包——分界线是「能不能 afford 构建」。
export { ALLOWED_MATH_MEMBERS, BUILTIN_GLOBAL_NAMES } from "./builtin-globals.js";

// 参赛脚本可见面的名单:宿主桥前缀 / 禁列全局名 / 沙箱注入 API 符号表(hld §6.2)。
// 同样经生成器分发到工具包,静态校验器(D)与沙箱执行器(G)读的是同一份。
export {
  FORBIDDEN_GLOBAL_NAMES,
  HOST_BRIDGE_PREFIX,
  SANDBOX_INJECTED_API_SYMBOLS,
  SANDBOX_INJECTED_API_SYMBOL_CATALOG,
} from "./script-surface.js";
export type { InjectedApiSymbolEntry, InjectedApiSymbolKind } from "./script-surface.js";

// 「没生效」的后果:每个错误码落在「丢弃」还是「异常」,以及每类丢的是什么、累计在哪儿。
// 面向模型的「丢弃 vs 异常」对照表与错误码表由它渲染,同一份真源出两处落点。
export {
  SCRIPT_OUTCOME_BY_CODE,
  SCRIPT_OUTCOME_CATALOG,
  SCRIPT_OUTCOME_CLASSES,
} from "./script-outcome.js";
export type {
  ScriptOutcomeClass,
  ScriptOutcomeEntry,
  ScriptOutcomeKind,
} from "./script-outcome.js";

// 沙箱 runtime bundle 的工程常量:产物路径 / 产物字节 sha256 / `quickjs-wasi` 版本。
// 供 `apps/cli`(装载期比对存档 meta)与 `packages/tools`(漂移门禁)两侧共享;
// 引擎不从这里取,以免污染它「恰好一个导出符号 runMatch」的对外面(见 ADR 0007)。
export {
  QUICKJS_WASI_VERSION,
  QUICKJS_WASI_WASM_PATH,
  SANDBOX_RUNTIME_ARTIFACT_PATH,
  SANDBOX_RUNTIME_HASH,
} from "./sandbox-runtime.js";

// 契约包身份:`/contract` 四条挂载字节的整树 sha256。形状与 `SANDBOX_RUNTIME_HASH` 同款
// ——入库常量 + 门禁证明「现算 == 入库」;算法在 `packages/tools/src/contract-tree.ts`(本包不许有依赖,
// 而它要 `node:crypto`)。消费方是生成侧渲染的首条消息末行。
export { CONTRACT_TREE_HASH } from "./contract-identity.js";

// 入库沙箱 rootfs 的工程常量:产物路径 / 期望文件清单 / 整棵树的哈希。
// 供 `packages/gen` 的执行器(rootfs 就是沙箱的根)与 `packages/tools` 的漂移门禁共享;
// 形状照 对 runtime bundle 的处理:产物以字节为准,哈希是手写回来的常量。
export {
  SANDBOX_ROOTFS_BIN_DIR,
  SANDBOX_ROOTFS_CONTRACT_DIR,
  SANDBOX_ROOTFS_DIR,
  SANDBOX_ROOTFS_FILES,
  SANDBOX_ROOTFS_TREE_HASH,
} from "./sandbox-rootfs.js";

// `evaluate` 的会话配额真源。它以前和一条 fd 3 通道的协议体住在一起,通道已删
// (票 03):现在这里只剩这个数,理由与「为什么没跟着通道一起删」写在那个文件头注里。
export { EVALUATE_CALL_LIMIT } from "./tool-channel.js";

// 探针(`probe`)的三个数:覆盖几场 / 贴边阈值 / 会话上限。两个读者在两个包里(gen 执行与记录,
// apps/cli 的入口与文案),所以只能住在这里——形状照 `EVALUATE_CALL_LIMIT` 的先例,理由写在
// 那个文件头注里。
export {
  PROBE_CALL_LIMIT,
  PROBE_MATCH_LIMIT,
  PROBE_NEAR_LIMIT_RATIO,
  PROBE_TRIP_EVIDENCE_MISSED,
  PROBE_TRIP_EVIDENCE_TOTAL,
} from "./probe-limits.js";

// 额度临期的那一句话:两个**进程**都要说(gen 的宿主服务、`apps/cli` 的探针成功档),
// 所以只能住在这里。两处各写一份会漂,而漂的形状是「被拒那档说最后一次机会、成功那档不说」。
export { quotaLastChanceNote } from "./quota-note.js";

// 宿主工具的一次结果(dispatcher 交回、两个服务产出、执行器读)。它以前是那条通道的响应体,
// 现在是一个宿主内的对象——不序列化,所以也没有键序与转义表要守。
export type { ToolOutcome } from "./tool-outcome.js";

/** 规则集版本号。必须与 `docs/rules-vN/` 目录名、`rulesets/vN.json` 的文件名三处一致,
 * 装载期错配即拒跑,不静默降级(hld §7.1)。
 */
export type RulesetVersion = "v1" | "v2" | "v3";

/** 规则集版本真源。各包一律引用本常量,不得各自硬编码字符串。 */
export const RULESET_VERSION: RulesetVersion = "v3";

/**
 * JSON 可表示的值。数据格式定义归本包所有(hld §2.2.5):
 * ruleset / 地图 / 存档 meta / 对局输入 / result / 回放行都是它的形状。
 *
 * 注意:带索引签名的对象类型只接受**type 别名**,不接受 interface
 * (interface 没有隐式索引签名,不能赋给本类型)。凡是要进入回放或 meta 的状态结构,
 * 一律用 `type` 而非 `interface` 声明。
 */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

// 跨进程的两份物化件:冻结脚本存档的 `meta.json` 与单个对局的 `input.json`。
// 形状一次定死,取值随生成 / 物化管线落库(理由写在各自头注里)。
export * from "./archive-meta.js";
export * from "./match-input.js";

// 失败记录的 `failed-<runId>.json`(形状家归真源包,§2.2.5):报告侧从记录本身读失败名单,
// 不新增 `runner → gen` 的反向依赖边;键序即书写序,gen 侧照此序列化。
export * from "./failure-record.js";

// 回放 JSONL 的三行(`meta` / `tick` / `result`,hld §7.5)。形状一次定死,取值由引擎写出。
// 末行 `result` 的终局原因取值域由本模块的 `ReplayOutcomeReason` 定死(09 票销掉 `match-result`)。
export * from "./replay-line.js";

// 观测行:回放**之外**那份 `observations.jsonl` 的一行(墙钟软限 / 内存压力两类只披露的观测),
// 加上「这一 tick 白跑了」的异常详情行(三条预算键的截断读数与未捕获异常的崩溃名)。
// 与回放线同级但独立:它永远不进回放、更不进 `stateHash`(hld §5.3);其中只有未捕获异常那一档
// 累计 `exceptionTicks`。
export * from "./observation-line.js";

// 各域文件(形状 / 参数清单 / 常量表)一律从这里再导出。
export * from "./map.js";
export * from "./pending.js";
export * from "./ruleset.js";
export * from "./ruleset-keys.js";

// 冻结期试跑的逐对局观测与文件前缀，gen 回喂与报告读取共享同一真源。
export * from "./trial-observation.js";
export * from "./trial-plan.js";
// 评测网格的每候选汇总（观测文件旁挂的 `.grid.json`）：身份与计划，不含分数。
export * from "./trial-grid-summary.js";

export * from "./selection-plan.js";
// 选拔的决胜顺序（平均分 → 较晚阶段 → 更早协议轮 → 摘要）：v1 复算、v2 网格选拔、
// 以及 agent 形态「冻结哪一份候选」共用同一处写法。
export * from "./selection-order.js";

export * from "./usage-evidence.js";

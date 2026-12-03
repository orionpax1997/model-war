/**
 * harness 身份:人维护的叙事版本 + 对**显式行为清单**取的 sha256。
 *
 * ── 为什么哈希的是清单,不是源码 ──
 *
 * 源码哈希会因为一次重构就变,那是噪音;清单只在其行为真的改了时变,而那正是「换 harness」
 * 的定义。所以清单里写的是模型面对的世界:动作语法、**工具面**(声明集合、谁收参数、并行调用
 * 被拒、探针回什么读数)、可见二进制、挂载、网络、配额、服务形状、观测出口、deadline、截断
 * 上限与比例、上下文守卫、工具链、收工命令的语义。
 *
 * ── 清单**不含**两样东西 ──
 *
 * 1. **档案形状**(`archiveSchemaVersion`):档案是那个世界留下的**记录**,是消费侧格式。
 *    混进来之后,任何纯序列化的重构都会让榜断代,把「换了 harness」稀释成「改了 JSON 排版」;
 *    而真正的读兼容问题它又解决不了(装载器没法靠一个叙事哈希判断「这份档案能不能读」)。
 * 2. **退避参数**(`RETRY` 的枪数与等待):那是测量条件的抗噪设置,不是模型能感知的行为面。
 *    把 `maxRetries` 从 3 调到 5 就让所有模型的历史成绩不可比,是荒谬的。
 *
 * 单测把这两条写成断言(清单序列化后不含那些名字),因为「清单里没有它」是一件会被人顺手
 * 加回来而没人发现的事。
 *
 * ── 数字不在本文件里再抄一遍 ──
 *
 * 截断上限取自 `truncate.ts`、步数与墙钟取自 `limits.ts`、配额取自真源包的
 * `EVALUATE_CALL_LIMIT` / `PROBE_CALL_LIMIT`、探针的三个数取自 `probe-limits.ts`、单步墙钟取自
 * 执行器、工具名与参数面取自工具声明(`tools.ts`)、挂载与网络**直接取 bwrap 的参数表**。
 * 所以本文件没有第二份取值:改真源,清单跟着变,digest 跟着断代。
 */

import { createHash } from "node:crypto";

import {
  EVALUATE_CALL_LIMIT,
  PROBE_CALL_LIMIT,
  PROBE_MATCH_LIMIT,
  PROBE_NEAR_LIMIT_RATIO,
  SANDBOX_ROOTFS_FILES,
} from "@model-war/schema";

import { ACTION_REJECT_REASONS, type ActionRejectReason } from "./action.js";
import { AGENT_MAX_STEPS, AGENT_TOTAL_WALL_CLOCK_MS, CONTEXT_GUARD } from "./limits.js";
import { bwrapArgv } from "./sandbox/argv.js";
import { DEFAULT_STEP_WALL_CLOCK_MS } from "./sandbox/execute.js";
import { AGENT_TOOLS, HOST_SERVICE_TOOLS, TOOL_NAMES, acceptsArgumentsOf } from "./tools.js";
import {
  OBSERVATION_LIMITS,
  RAW_PATHOLOGICAL_LIMIT_BYTES,
  truncateObservation,
} from "./truncate.js";

/**
 * 人维护的叙事版本。换 harness 时人改它,digest 由门禁算。
 *
 * ── 为什么从 `bash-mini/0.1` 换成 `tool-call/1.0` ──
 *
 * 旧代号里的 `bash-mini` 到后期只剩「一步一个 shell」这一层意思(`mini` 指抄 mini-swe-agent 的
 * 三条铁律),但读者会把它读成「协议还是 bash 那套文本协议」——而协议已经换成原生的工具调用
 * (修订)。代号是给人看的那一半身份,它撒谎与清单撒谎同性质。
 *
 * 读侧**不按它分派**:`harnessVersion` 只是记录,所以换代号不会让任何旧档读不出来;断代的是
 * digest。
 */
export const HARNESS_VERSION = "tool-call/1.0";

/**
 * 宿主受理的工具名:**从工具声明派生**(`tools.ts` 的 `HOST_SERVICE_TOOLS` = 七个声明减 `bash`)。
 *
 * 本文件以前在这里手写一份 `["check","evaluate","finish"]`,与 `tool-channel.ts` 的那一份同名
 * 双份;两份各说一遍「必须是沙箱里真实存在的薄壳」。薄壳已删(票 03),清单与声明现在是同一个
 * 集合的两个投影,所以只留声明那一份。
 *
 * 新世界里宿主受理的是**六个**名字(`write` / `edit` / `check` / `probe` / `evaluate` / `finish`),
 * 它们都不在沙箱的 `bin/` 里——「敲不到」升级成「没有那个路径」(修订②)。其中两个收参数
 * (`write` / `edit`,答案在 `toolSurface.acceptsArguments`),四个不收。
 */
export { HOST_SERVICE_TOOLS };

/**
 * 观测告警里必须出现的**可执行方向**。
 *
 * 它是一份「存在性」清单:每一格在 digest 里的取值是 `present` / `absent`,由真跑一次截断、
 * 看文案里有没有这句话得出。所以删掉一条处方不只是少了一行帮助文本,而是换了一个 harness——
 * 这正是它该有的代价:模型学不会「怎么在 16 KiB 上限下工作」时,harness 的行为已经变了。
 */
export const OBSERVATION_ADVICE_HINTS = [
  "head -c",
  "tail -c",
  "sed -n",
  "grep -n",
  "/workspace/out.txt",
] as const;

/** 清单本身。键名就是「模型面对的世界」的栏目,不按档案的形状排。 */
export type HarnessManifest = {
  /**
   * 动作语法:这一步**恰好一次工具调用**。
   *
   * ── 旧协议的痕迹一个都不要留 ──
   *
   * 清单的作用是「模型当时面对的世界」,所以描述旧协议的那几格(`fenceTag`、`rejectExitCode`、
   * 以及 `finish.stopsRemainingCommands`)全部删了:围栏标记不存在了、拒绝的载体是一次工具结果
   * 而不是 shell 退出码、一次调用就是一个动作所以没有「之后的行」。留着任何一格就是清单在说谎。
   */
  readonly actionSyntax: {
    /** 零次被执行、两次以上也被拒:一步就是一次调用(理由见本文件的头注)。 */
    readonly blocks: "exactly-one-tool-call";
    /** `bash` 的 `command` 是**一条命令串**:换行、`&&`、`for … do … done` 都交给同一个 shell。 */
    readonly multiLine: "one-command-string";
    /** 观测回给模型的角色。有 `tool_call_id` 可配对了,所以是 `tool`(修订)。 */
    readonly observationRole: "tool";
    /** 被拒的形状族:真源在 `action.ts` 的 `ACTION_REJECT_REASONS`,清单不另抄一份。 */
    readonly rejects: readonly ActionRejectReason[];
  };
  /**
   * 收工工具这一格:它是模型发起的一次**工具调用**,不是沙箱里的命令、也不是文本标记。
   *
   * 档案侧的 `action.kind: "done"` / `termination: "done"` 是 v4 形状里的常量,不跟着改名:
   * 改它等于再升一次 `archiveSchemaVersion`,而旧档要照旧可读。
   */
  readonly finish: {
    readonly command: "finish";
    readonly form: "tool-call";
    readonly signal: "tool-result";
    readonly endsSession: true;
    readonly countsAsStep: true;
  };
  readonly visibleBinaries: readonly string[];
  /** bwrap 的参数表:挂载面、命名空间、环境都在里面(直接取自执行器,不抄一份)。 */
  readonly sandboxArgv: readonly string[];
  readonly network: "unshared" | "present";
  /**
   * 配额。三格的计数判据是**调用之前**那一同一个(超限即拒、真执行函数零调用)。
   *
   * 一个已知的例外:`probe` 的**编译不过**那一档不占额度(服务回 `consumesQuota: false`,
   * dispatcher 把计数退回去)。它不进清单里单独一格:`probe` 的额度仍然是本格那个数,
   * 「哪一档不花它」属于回显语义(与描述同档),不是额度取值。
   *
   * `probe` 与 `evaluate` 互不侵占:探针不产出候选、不占那三次里的任何一次。
   */
  readonly quotas: {
    readonly evaluate: number;
    readonly probe: number;
    readonly check: "counts-as-step";
  };
  /**
   * **工具面**:模型这一轮请求里真的看见的那七个声明。
   *
   * 它进清单的理由与别的格一样——它是模型面对的世界的一部分:工具名、谁收参数、并行调用被拒、
   * 探针回什么形状的读数。这些都在 API 层写得下,比叙述文档里一段散文更硬。
   *
   * 四格各自回答一件事:
   * - `tools` / `acceptsArguments`:声明了什么(`AGENT_TOOLS` 派生,不手写第二份);
   * - `descriptions`:声明里那七段**给模型读的散文**(`AGENT_TOOLS` 派生)。它在清单里是因为
   *   它是模型认知面里最直接的那一层:`edit` 的「区间相接是允许的」与「几块相邻请合并成一块」
   *   是两套处方,模型照着后者去拼块,行为就不一样。所以描述文本与工具名同档——改一段描述
   *   就是换了一个模型面对的世界,旧成绩不跨这个点可比(与 `tools.ts` 头注「描述是协议的一部分」
   *   同一句判据;两处曾经不一致:那边说它进 digest,这边根本没进);
   * - `parallelCalls`:一步多次调用的**判据**是拒绝(不是排版偏好);
   * - `probe`:探针的读数事实。它属于**工具面**而不是配额面:模型要知道的不是「能调几次」,
   *   而是「它回的是最坏占用读数、不是二值判定」——后者把「探针绿 = 整张网格通过」变成了
   *   一句假安心(漏检率 2/4)。
   */
  readonly toolSurface: {
    readonly tools: readonly string[];
    readonly acceptsArguments: Readonly<Record<string, boolean>>;
    readonly descriptions: Readonly<Record<string, string>>;
    readonly parallelCalls: "rejected";
    readonly probe: {
      readonly matchLimit: number;
      readonly nearLimitRatio: number;
      readonly returns: "peak-usage";
    };
  };
  readonly services: {
    /**
     * 宿主侧工具:`bash` 之外的全部声明(由 `tools.ts` 的 `HOST_SERVICE_TOOLS` 派生)。
     *
     * 它们**不在沙箱里**:rootfs 的 `bin/` 里没有这六个名字,模型够得着的只有一次工具调用。
     */
    readonly tools: readonly string[];
    readonly shape: "host-side-service";
    /**
     * 参数面:**逐工具**区分,不再是一句「都不收参数」。
     *
     * ── 为什么这一格从前是 `accepted: false` ──
     *
     * 旧世界里四个服务型工具(`check` / `probe` / `evaluate` / `finish`)没有一个收参数,所以
     * 「收不收」是一个**布尔值**事实。`write` / `edit` 进来之后它变成了集合事实:一部分收
     * (`write` 收 `{content}`、`edit` 收 `{edits}`),一部分不收。写成 `accepted: false` 就是清单
     * 在说谎——它会让读侧以为 `write {"content": …}` 是一次该被拒的调用。
     *
     * 于是拆成三件:谁收、被拒的那一类叫什么、被拒的一次吃不吃配额。名字全部从 `TOOL_NAMES` /
     * `acceptsArgumentsOf` 派生,不另手抄一份(手抄的那一份会在声明改名时悄悄分叉)。
     */
    readonly args: {
      /** 收参数的工具(声明里 `acceptsArgumentsOf` 为真的那些)。 */
      readonly accepted: readonly string[];
      /** 不收参数的那些收到的参数一律拒掉:它们做什么由 `/workspace/script.ts` 唯一决定。 */
      readonly rejected: "no-arguments-for-service-tools";
      /** 被拒的那一次不执行、不占 `evaluate` / `probe` 配额。 */
      readonly consumesQuotaOnRefusal: false;
    };
  };
  readonly observation: {
    readonly keys: readonly string[];
    readonly stdout: { readonly limitBytes: number; readonly headRatio: string };
    readonly stderr: { readonly limitBytes: number; readonly headRatio: string };
    readonly raw: { readonly limitBytes: number; readonly rule: "pathological-only" };
    readonly advice: readonly string[];
  };
  readonly deadline: {
    readonly maxSteps: number;
    readonly totalWallClockMs: number;
    readonly stepWallClockMs: number;
  };
  readonly contextGuard: { readonly ratio: string; readonly basis: string };
  readonly toolchain: { readonly check: string };
};

const ratioOf = (headParts: number, parts: number): string =>
  `${String(headParts)}/${String(parts)}`;

/**
 * 造清单。**纯函数**:同一份真源产出同一份字节,没有读盘、没有时钟、没有环境。
 *
 * bwrap 的两条路径参数换成占位符:清单描述的是形状(挂哪儿、什么可写),不是这一台机器上
 * 那个绝对路径——把 `/home/...` 写进身份,会让换一台机器就断代。
 */
export const harnessManifest = (): HarnessManifest => {
  const argv = bwrapArgv({
    command: "<command>",
    workspaceDir: "<workspace>",
    rootfsDir: "<rootfs>",
  });
  // 真跑一次截断,看处方里到底有什么:存在性由此得出,不靠人手同步。
  const advisorySample = truncateObservation(
    "stdout",
    "x".repeat(OBSERVATION_LIMITS.stdout.limitBytes + 1),
  );
  return {
    actionSyntax: {
      blocks: "exactly-one-tool-call",
      multiLine: "one-command-string",
      observationRole: "tool",
      rejects: ACTION_REJECT_REASONS,
    },
    finish: {
      command: "finish",
      form: "tool-call",
      signal: "tool-result",
      endsSession: true,
      countsAsStep: true,
    },
    visibleBinaries: SANDBOX_ROOTFS_FILES.filter((file) => file.startsWith("bin/")),
    sandboxArgv: argv,
    network: argv.includes("--unshare-net") ? "unshared" : "present",
    // 配额取 **dispatcher 执行的那个**常量(`EVALUATE_CALL_LIMIT` / `PROBE_CALL_LIMIT`),不是它的
    // 同值邻居:清单要记录的是「模型撞得到的判据」。
    quotas: { evaluate: EVALUATE_CALL_LIMIT, probe: PROBE_CALL_LIMIT, check: "counts-as-step" },
    toolSurface: {
      // 名字与「收不收参数」都从声明派生(`tools.ts`):这里写第二份就会与声明分叉。
      tools: TOOL_NAMES,
      acceptsArguments: Object.fromEntries(
        TOOL_NAMES.map((name) => [name, acceptsArgumentsOf(name)]),
      ),
      // 描述也派生自声明(不手抄):它就是模型在请求里读到的那几段字节。
      descriptions: Object.fromEntries(AGENT_TOOLS.map((tool) => [tool.name, tool.description])),
      parallelCalls: "rejected",
      probe: {
        matchLimit: PROBE_MATCH_LIMIT,
        nearLimitRatio: PROBE_NEAR_LIMIT_RATIO,
        returns: "peak-usage",
      },
    },
    services: {
      // 名字取自工具声明(`tools.ts` 的 `HOST_SERVICE_TOOLS`),不是本文件的手写副本。
      tools: HOST_SERVICE_TOOLS,
      shape: "host-side-service",
      args: {
        // 收不收参数是**逐工具**的事实:从声明派生,不手写第二份。
        accepted: TOOL_NAMES.filter((name) => acceptsArgumentsOf(name)),
        rejected: "no-arguments-for-service-tools",
        consumesQuotaOnRefusal: false,
      },
    },
    observation: {
      keys: ["stdout", "stderr"],
      stdout: {
        limitBytes: OBSERVATION_LIMITS.stdout.limitBytes,
        headRatio: ratioOf(OBSERVATION_LIMITS.stdout.headParts, OBSERVATION_LIMITS.stdout.parts),
      },
      stderr: {
        limitBytes: OBSERVATION_LIMITS.stderr.limitBytes,
        headRatio: ratioOf(OBSERVATION_LIMITS.stderr.headParts, OBSERVATION_LIMITS.stderr.parts),
      },
      raw: { limitBytes: RAW_PATHOLOGICAL_LIMIT_BYTES, rule: "pathological-only" },
      advice: OBSERVATION_ADVICE_HINTS.map(
        (hint) => `${hint}:${advisorySample.includes(hint) ? "present" : "absent"}`,
      ),
    },
    deadline: {
      maxSteps: AGENT_MAX_STEPS,
      totalWallClockMs: AGENT_TOTAL_WALL_CLOCK_MS,
      stepWallClockMs: DEFAULT_STEP_WALL_CLOCK_MS,
    },
    contextGuard: {
      ratio: ratioOf(CONTEXT_GUARD.numerator, CONTEXT_GUARD.denominator),
      basis: "previous-usage.input-tokens",
    },
    // 工具链只写形状:`check` 用哪一版 tsc 由 harnessVersion 吸收。
    toolchain: { check: "tsc + static-validator" },
  };
};

/**
 * 键序无关的序列化。
 *
 * `JSON.stringify` 的顺序等于书写顺序,于是「把两个键对调一下」就会改变 digest——那笔噪音会
 * 让一次纯整理看起来像换了 harness。排序之后,只有**取值**参与身份。
 */
const stableStringify = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};

/** 对任意一份清单取 digest。测试用它证明「某一格真的参与身份」。 */
export const digestOf = (manifest: HarnessManifest): string =>
  createHash("sha256").update(stableStringify(manifest)).digest("hex");

/**
 * 入库的期望 digest:现算一次、写在这里、由单测证明「现算 == 入库」。
 *
 * 它是**入库常量**而不是运行时现算,与 `SANDBOX_ROOTFS_TREE_HASH` 同一条纪律:判据锚定确切
 * 取值,回填时必须有人有意改这一行,于是「上限变了但没人注意」在 diff 里看得见。
 *
 * ⚠️ 这一版是**协议断代那一版**:清单从「文本围栏块 + fd 3 薄壳通道」的形状换成「原生工具调用」
 * 的形状——删了 `actionSyntax.fenceTag` / `rejectExitCode` 与 `finish.stopsRemainingCommands`,
 * 删了 `services.channelFd` 与 `services.args.exitCode`,`observationRole` 从 `user` 改成 `tool`,
 * `quotas` 多了 `probe`,并新增了整格 `toolSurface`。旧世界与新世界不共用一个身份:同一个称号下的
 * 成绩跨越这个点不可比。
 *
 * ⚠️ 这一版是**工具面断代那一版**:`AGENT_TOOLS` 从五个变七个,多了 `write` / `edit` 两条
 * 声明与它们的描述文本(描述是协议的一部分:它进 digest),`services.args` 从
 * `{accepted:false, consumesQuota:false}` 换成「哪几个收参数」的集合事实。工具名、谁收参数、
 * 拒什么——模型面对的世界在这三处变了,所以同一串模型下的成绩跨越这个点不可比。
 *
 * ⚠️ 这一版是**描述进清单那一版**:`toolSurface.descriptions` 补上了七段工具描述,于是
 * `edit` 的那一句改动(「几块相邻请合并成一块」删掉)真的断代了。之前清单里只有名字与「收不收
 * 参数」,而 `tools.ts` 与上一段都写着「描述是协议的一部分:它进 digest」——那句话当时是假的:
 * 改一段模型每天读到的处方,digest 一个字节都不动。判据以那句头注为准,补上这一格。
 *
 * ⚠️ 这一版是**write 回显可测量那一版**:`write` 的声明多了一句它成功后回什么——两行(读数 + 版本
 * 指纹与相对上一版的差异量)。模型面对的世界多了一件事:写完当场就知道「这一版是什么、比上一版变
 * 了多少」,而不是回头用 `bash` 去把自己刚写下的文件找回来。回显是模型读到的那一层字节(与描述
 * 同档),所以同一个称号下的成绩跨越这个点不可直接比较。
 *
 * ⚠️ 这一版是**`edit` 从「唯一逐字命中」放宽到「两级唯一」那一版**:声明里的承诺面变了三处——
 * `oldText` 的容差(行尾空白与块两端空行可以不一致,缩进不行)、「每块都必须恰好命中一处」那句
 * 现在指的两级判据、以及失败文案多一行定位提示(第几行对不上 / 歧义各在哪几行)。放宽的理由是
 * 第二轮实测:`edit` 只用 2 次,行级改走了 `bash sed -i` 11 次且两次改坏文件——旧判据要求逐字
 * 相同,模型第一下容易对不上,对不上一次就退回肌肉记忆。**承诺面变了就是世界变了**:同一个称号下,
 * 一手「对不上就失败」和一手机「行尾不一致也能对上」的成绩不可直接比较。
 *
 * ⚠️ 这一版是**`edit` 的参数面与声明对齐那一版**:`edit` 的声明多了两句模型照得着的话——
 * 纯删段(`newText` 给空串就是那一段整个被移除),以及 `newText` 那一格的用法说明。判据侧同时
 * 对齐了两件事:`newText` 允许空串(声明里没有 `minLength`,判据不能比声明严),顶层摊开的
 * `{oldText, newText}` 放行到宿主归一(不再是「没跑上匹配就先拒」)。模型面对的世界变了:
 * 「一句话删掉一段」从「判据拒掉」变成「一条正常落盘的调用」,同一个称号下的成绩跨越这个点
 * 不可直接比较。
 *
 * `HARNESS_VERSION` **不动**:`tool-call/1.0` 说的是**协议形状**(一步一次原生工具调用),
 * 而工具面增删不改协议形状——仍然是「一步一个调用、恰好一次」。代号是给人看的叙事,它只该在
 * 协议换代时换。
 *
 * ⚠️ 这一版是**额度不再手抄那一版**:`evaluate` 的声明原本手写「总共只有三次」,`probe` 的
 * 那句也手写「不占三次额度」;两处都改成派生(`EVALUATE_CALL_LIMIT`)。模型的**额度一个字没变**,
 * 变的是那句话的惰性:上限抬到四次时,声明会自己跟上。
 *
 * ⚠️ 这一版是**观测导航那一版**:`evaluate` 的声明与首条消息原先说「逐场一行、最差三场与尾注
 * 都在第二、三、四节」,而渲染出来的观测只有三个**编号**节,尾注是不编号的末段——模型照着
 * 「第四节」去 `sed -n` 取不到任何东西。声明改成与 `renderObservationsNav` 逐字同义(第二节 /
 * 第三节 / 最后那段尾注)。描述是模型读到的那层字节,所以这一处措辞变了就断代。
 *
 * 票 07 的五场真会话必须附上**这一个数**:工具面或提示词任何一处再动,它们就全部作废。
 */
export const HARNESS_DIGEST = "1ef35811185c97350e579ee4699bf391e8c257b05b200670a6511f46377dfe61";

/** 现算的身份:`harnessVersion` + `harnessDigest`,落进档案的就是这两个。 */
export const harnessIdentity = (): { version: string; digest: string } => ({
  version: HARNESS_VERSION,
  digest: digestOf(harnessManifest()),
});

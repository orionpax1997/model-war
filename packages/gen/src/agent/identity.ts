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
import { BASH_GUARD_SCOPE } from "./bash-guard.js";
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
 * 这正是它该有的代价:模型学不会「怎么在 4 KiB 上限下工作」时,harness 的行为已经变了。
 *
 * `sed -n 'a,bp'` 那一格量的是**两步处方的第二步**:它是「行号由上一句 `grep -n` 给出」的
 * 那个形状。写成一组写死的行号(`sed -n '120,180p'`)时这一格会是 `absent`——而那不是措辞
 * 差异:写死行号等于教模型去猜位置,猜一次烧一步。
 */
export const OBSERVATION_ADVICE_HINTS = [
  "head -c",
  "tail -c",
  "grep -n",
  "sed -n 'a,bp'",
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
    /**
     * `bash` 的**前置闸**:哪一种命令串会在执行前就被拦下。
     *
     * 它不是工具面的拒絕档(那四条在 `rejects` 里),而是**执行面前置检查**:调用合法、但宿主
     * 选择不跑。模型面对的世界真的多了一道墙,所以它属于身份。
     *
     * 取值是一个描述而不是清单:`sed -i` 对交付片段的**就地编辑**被拦,而 `sed -n` 读段、
     * 改自己所建的中间结果都不在它的辖区。判据真源在 `bash-guard.ts`。
     */
    readonly bashGuard: typeof BASH_GUARD_SCOPE;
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
   *   一句假安心(漏检的例数见 `probe-limits.ts` 的那两个常量与它的头注)。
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
      bashGuard: BASH_GUARD_SCOPE,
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
 * ⚠️ 这一版是**改几行就用 `edit` 那一版**:三处同一方向的改动,都在回写「哪一种改法该用哪个工具」——
 * `write` 的描述改成「首写与整段重发」并在非局部两档显式指向 `edit`,`edit` 的描述改成「改已有
 * 片段的默认就是它」,`write` 的回显在部分重写 / 整份重写时多回一行 `advice`。理由是一轮 64 步的
 * 实测:12 次 `write` 里 9 次整份重写、`edit` 只用了 4 次,另有 8 次 `bash sed -i`;而整份写入的
 * 内容会跟在之后每一轮历史里,那是 completion 与 prompt 的双重支付。**描写真的变了**(不只是措辞
 * 整理):声明里多了一条「该用哪个工具」的判据、回显多了一种行。
 *
 * ⚠️ 这一版是**`sed -i` 被闸住那一版**:`bash` 在执行前多了一道前置检查——命令串里有
 * `sed -i` / `--in-place` 在改**交付片段**时那一步不跑,只回一句改用什么(`actionSyntax.bashGuard`
 * 是清单里的那一格)。以前那只是一句提示词里的劝阻,而实测里劝阻赢不了:同样一轮 64 步的会话
 * 里 `sed -i` 用了 8 次、其中一次把文件改坏。**模型面对的世界变了**:一条它以前能执行的命令
 * 现在直接被拒,同一称号下的成绩跳越这个点不可直接比较。闸的判据只认「就地编辑」+「点名交付
 * 片段」两件同时成立;`sed -n` 读段与改自建中间结果仍然放行,所以首条消息教的两步法一直是通的。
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
 * ⚠️ 这一版是**网格收紧那一版**:网格从「四陪练(含在位)× 4 组合 = 32 场」收紧成
 * 「三份钉死陪练 × 4 座位 × 2 图 = 8 场」,探针的前缀随之从 8 场变 4 场。模型读到的那两段
 * 描述(`probe` 的场数与场序、`evaluate` 的总场数)都跟着变,所以工具面身份断代——旧档的
 * 读数不跨这个点可比。
 *
 * ⚠️ 这一版是**分段回显那一版**:沙箱每步的 shell 形状从 `bash -c "$1"` 换成了
 * `bash -c "$1" /bin/bash "$2"`(分段壳 + 命令原文两段位置参数)。`sandboxArgv` 是清单里的一格,
 * 所以它跟着断代。**模型面对的世界真的变了**:`a; b` 里前一段失败而整串退 0 时,它现在读得到
 * `[分段] 第 k 处失败 (…) 退 N`;而尾链 `grep` 退 1 时,分段行点名的是 `grep`。同一个称号下,
 * 一手「只见一个退出码」与一手「看得见每一处失败」的成绩不可直接比较。
 *
 * ⚠️ 这一版是**回执范围声明那一版**:`evaluate` 的声明多了一句「这份回执已含本次总分与对差表,
 * 不必回读观测文件」,并把观测文件里那两节改称**逐局明细**(只在要查具体某一局时才取一小段)。
 * 模型面对的世界多了一件事:原来「明细在那份文件里」的导航被读成「完整明细得去拿」,实测里两次
 * 评测之后各花两步去整读它;现在回执自己说清「到这里够了」,而**这件事是真的**(逐场一行与最差
 * 三场的正文确实不在 stdout 上)。回显与声明同属模型读到的那一层字节,所以这一处措辞变了就断代。
 *
 * ⚠️ 这一版是**历史里废版只留量化指纹那一版**:被后续 `write` 取代的那几版不再逐字回传,留在
 * 历史里的只有读数(字符数 / 行数 / sha 短码)与相对上一版的差异量,末版全文保留。这是模型读到
 * 的**输入侧**字节里最大的一处改变(实测轨迹里 13 次 `write` 到末轮累积成 12 份已被取代的全文),
 * 所以同一个称号下的成绩跨越这个点不可直接比较。工具面的名字与参数面一个字没改,`HARNESS_VERSION`
 * 仍不动。
 *
 * 票 07 的五场真会话必须附上**这一个数**:工具面或提示词任何一处再动,它们就全部作废。
 *
 * ⚠️ 这一版是**领土分拆解那一版**:`evaluate` 回执的对差表下面多了两行——`领土拆解(跨格均)`
 * 与 `峰值净增`,观测文件里每一格也多两行(`终局 基地 · 资源 · 单位` 与 `峰值净增 / 毛值最高`)。
 *
 * ── 为什么加这个 ──
 *
 * 回执原来只给「平均领土分 41.2」,而那个数读不出缺哪一块:41.2 可能是四个基地撑的,也可能是
 * 躺着攒了一队兵,两者的下一版改法相反。峰值那一栏补的是另一件事:淘汰时点位全部回归中立,
 * 所以已淘汰者的**终局**领土分恒为 0,「一个点没占到」与「占到 5 个点、后来被打光」在终局
 * 读数里完全同形。峰值把这两件事分开。
 *
 * ── 为什么不记杀敌分 ──
 *
 * 同一个决定里排除了 KD:`unit-destroyed` 事件的形状是 `{kind, subjectId}`,只记被消灭的单位、
 * **不记击杀者**,要补就得改事件形状;更要紧的是任何额外指标都会变成模型的新目标函数——加 KD
 * 它就会为了 KD 送兵,而那些兵本来是去占点的。`rules.md` §7 的胜利条件只有领土分。
 *
 * ── 为什么同时给毛值与净增 ──
 *
 * 每方**开局就带 1 个基地 + 1 个资源点**(地图 `initialOwner`),所以毛值峰值恒 ≥ 1,一个站着
 * 不动的脚本也是「基地 1」。净增扣掉这条基线,回答「除开局之外它自己挣到几个」。
 *
 * ── `峰值领土 → 终局（丢掉 X）` 是这一版真正的判读落点 ──
 *
 * 前两行给的是「挣到多少」,这一行给的是「守不守得住」。实测四方峰值(逐 tick 采全座位,只为
 * 校准这条读数):top 峰值≈终局(一路守住);mid 峰值 17–28 分、终局 1 分;last 峰值 17–27 分、
 * 终局 0 分;而 minimal.ts 峰值恒 6 分 = 开局白送的基线、净增 +0,`tick: 0`——**它一步没动**。
 * 三种完全不同的失败在**终局**读数里都是 0,只在「峰值 → 终局」这一格里分开:
 * 净增 +0 且丢掉 >0 = 从没占到过;净增 >0 且丢掉 >0 = 占到过、守不住。
 *
 * ── 写这一版时抓到的两个真错误 ──
 *
 * ① **峰值按每 tick 开局采,会漏掉收官那一 tick**。`setSnapshot` 在 `step0-dispatch` 里交的是
 * 「这一 tick 还没结算」的局面,所以整局最后一次结算的增量不在任何一帧里;实测 top 峰值 150、
 * 终局 158,差 8 分。修法是 `completed` 时补采 `finalState` 那一帧(补后 top 峰值精确等于终局)。
 * 不补的话,峰值会系统性低估,而且低估的恰好是「最后一刻扩出去的那片地」。
 *
 * ② **读入路径漏抄这一栏,落盘里有、回执里没有,而且不报错**。落盘与投影各是白名单逐键抄写,
 * 写侧加了 `territoryPeak` 而读侧没加,于是 `readTrialObservations` 静默把它丢掉——校验全绿,
 * 回执永远显示「没有峰值栏」。这一版的教训与撤六片段那次同形:**判据只管得住它点名的那条通路**。
 *
 * ⚠️ 再前一版是**工作区回到单文件那一版**:六片段编辑面撤掉了,`/workspace/script.ts` 又是唯一的
 * 交付文件,首轮工作区是空的(没有起手代码可改,第一件事是自己 `write`)。同时 `edit` 失败
 * (`not found`)的回执带了**文件那边**的上下文:含标识符的行号 + 那一处前后几行带行号摊开。
 *
 * ── 为什么撤六片段 ──
 *
 * 六个片段的编辑面把「改一次脚本」的步数乘了 3–6 倍:整份重写从 1 步变成 6–7 步(write 六次
 * 加一次 check),而主线推理的总成本 ≈ 步数 × 约 42 KB 的单步历史。真档对比:单文件时代一轮
 * 30–42 步,六片段那一轮 92 步。省下的只是「读一份 60 行起手代码」的那一两步。
 *
 * ── 为什么 `not found` 要把文件那边的原文给出来 ──
 *
 * 实测里模型收到 `not found` 的下一步固定是 `grep -n '<标识符>' script.ts` 接 `sed -n 'a,bp'`
 * ——两步,只为把「我要改的那一段长什么样」拿回手里。那两步的输入宿主本来就有,所以现在直接
 * 附在回执里。只给行号与一处窗口,不是整份回传:回执的每一行都会进历史、之后每轮重付。
 *
 * ⚠️ 再前一版是**回执多给逐场、命令清单改成闭集那一版**:三件事都落在模型读到的那一层字节上。
 * ① `evaluate` 的回执紧凑化——头条压成 `总分 15 (均 1.88/8场) 第 3/3 次`、对差表改成表头只写
 * 一次的列排、**逐场一行进了回执**(文件里只剩最差三场),那三栏口径搬进观测文件的尾注。
 * ② 首条消息里「没有 `awk`、也没有 `sleep`」那句换成「清单外一律 `command not found`,别试」:
 * 点名两个缺项等于把不可枚举的差集写成可枚举的,模型会接着猜第三个。③ 首条消息加了
 * 「先写第一版 + `check` 绿就立刻 evaluate」。
 *
 * ── 同一版里试过又撤回的那一件 ──
 *
 * `write` 一度在落盘前按差异量拦下「只改几行却整份重发」的那一次(`exitCode 64` + `force` 逃生口)。
 * 撤回的理由是真档量出来的:**判据只管得住它点名的那条通路**。那一轮里模型被拦之后没有转向
 * `edit`(0 次),而是转向 `bash` 的 `cat > x.ts <<'EOF'`(22 次、82,039 字符)——那条路不在判据
 * 辖区里,于是 completion 反而从 72,683 涨到 88,405。所以这一版**没有** `force` 这个参数、
 * `write` 也不会被拦;`script-version.ts` 只报数、不判决。这条写在这里是因为它解释了「为什么
 * 工具面上少了一格看着很有用的东西」——下一个想加拦截的人应当先看这一步的账。
 *
 * 同一个道理在六片段那一版上又应验了一次:判据只管得住它点名的那条通路。`edit` 是「改片段」
 * 被指定要走的路,而当工作区拆成六份、每次小改都得先定位到某一份时,模型干脆整份 `write`
 * 那一份——`edit` 用得更少,单次改动反而更大。撤掉多文件之后 `edit` 的用量回到了历史高位
 * (17 次),因为它重新成为了「改几行」最省事的那条路。
 *
 * ⚠️ 这一版是**stdout 上限收紧那一版**:`OBSERVATION_LIMITS.stdout.limitBytes` 从 16 KiB 降
 * 到 4 KiB(`stderr` 不动),同时截断告警从「四条平行的方向」改成**两步处方**(先 `grep -n`
 * 定位行号、再 `sed -n 'a,bp'` 取小段,`head -c` 的示例字节数也从与上限同额降到留余量的量级)。
 *
 * 为什么这是断代而不是调参:「模型一步能读回多少字节」直接决定它解题的路径——16 KiB 时
 * 一次 `cat` 就能把一节读完,4 KiB 时同样的动作只剩一个头一个尾,它必须学会先定位再取段。
 * 同一串模型在两套上限下的轨迹不可直接比较,而档案里那串身份必须能把它们分开。处方那一段
 * 文案更是直接写进了 `observation.advice` 的逐条存在性(其中 `sed -n 'a,bp'` 量的是「行号
 * 由上一步给出」这个形状),改它就会在清单里当场变 `absent`。
 *
 * ⚠️ 这一版把**成绩归属**从「最后一次 `evaluate`」改成「均分最高的那一次」（并列取较晚）。
 * `finish` 的说明是双写（`agent/tools.ts` 的工具声明与 `agent/host/dispatcher.ts` 的用法行），
 * 改的是模型读到的唯一一处规则：旧文案告诉它「最后一次算数」，新文案告诉它「最高分算数，
 * 越改越差不会推翻已得的成绩」。这会直接改变它在收尾几步的行为（改与不改、回滚与否），
 * 两套说法下的轨迹不可直接比较，因此断代。
 *
 * ⚠️ 这一版是**超预算不再是死刑那一版**（2026-12-07 赛季三 01 号票）：契约正文里
 * 「超预算 → 记一次异常」改成「超预算 → 只作废那一 tick 的意图」，`exceptionTicks` 收窄为
 * 「未捕获异常的次数」。清单跟着变的是 `probe` 声明里的**后果措辞**：「另 N 场仍可能越线」
 * 改成「另 N 场仍可能崩」（描述按声明派生进 `toolSurface.descriptions`），所以 `HARNESS_DIGEST`
 * 跟着变。契约正文自己的身份不在这里——harness 清单不收契约字节，`/contract/rules.md` §8 与
 * `/contract/api.md` 的后果对照表走 `CONTRACT_TREE_HASH`（它已随本票改）。断代而不是调参：
 * 同一串模型在「算得慢会死」与「算得慢只会白跑一 tick」两套规则下会写出不同的脚本（前者会为了
 * 躲判负把循环拆小），两套规则下的轨迹不可直接比较。
 *
 * ⚠️ 这一版是**四份陪练那一版**：网格从「三份钉死陪练每场都在座」换成「四份里每场坐
 * 三份、四种三选一组合各跑两张图」——场数仍是 8，但场序从「座位 → 地图」变成「组合 → 地图」，
 * 每场的三个对手也不再是同一拨。`probe` 的声明因此改口（组合与地图从网格常量派生），
 * `evaluate` 的总场数不变。模型面对的世界真的换了：它不再能靠「摸清这三个固定对手」拿分，
 * 四个组成员的强弱也彼此不同。所以两套阵容下的分数不可直接比较。
 *
 * ⚠️ 这一版是**第三张图那一版**:网格从「四份里坐三份 × 2 图 = 8 场」扩成「× 3 图 = 12 场」。
 * `evaluate` 的声明里那个总场数因此从 8 变 12,`probe` 的前缀(`PROBE_MATCH_LIMIT = 4`)不变——
 * 它一直是「计划的前几场」,与总数无关。模型面对的世界多了三分之一:同一套策略要在环形通路
 * (`ring-road`)上也站得住,而两张旧图测不出「绕行时的抢点」——一张是长墙分割、一张几乎无墙,
 * 两者都不逼它绕。两套网格下的分数不可直接比较。
 *
 * `HARNESS_VERSION` **不动**:`tool-call/1.0` 说的是协议形状,上限与处方不换协议。
 */
export const HARNESS_DIGEST = "564e3b61af7067708ab6ae992a5fcb0b5d4ea22e4d1b6eb0a7716c219c4d104d";

/** 现算的身份:`harnessVersion` + `harnessDigest`,落进档案的就是这两个。 */
export const harnessIdentity = (): { version: string; digest: string } => ({
  version: HARNESS_VERSION,
  digest: digestOf(harnessManifest()),
});

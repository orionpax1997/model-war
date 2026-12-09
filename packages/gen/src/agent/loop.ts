/**
 * 单会话 loop 的骨架:送历史 → 解析动作 → 执行 → 记一步 → 再送。
 *
 * ── 它是**替换**,不是包裹 ──
 *
 * 旧外循环的四项产出(阶段推进、反馈轮数、跨阶段复用、网格计划)都是 one-shot 形态的产物,
 * 一个都不在这里。这里只有线性的一串地址:步 → 动作 → 观测 → 下一步。
 *
 * ── 终止原因与落档判据正交 ──
 *
 * 本函数只回答「循环怎么停」(六个取值),不回答「这次会话成功还是失败」:有候选就是成功档,
 * 一个候选都没有就是失败档,与终止原因无关。所以墙钟耗尽不会被判成失败——那是拿资源约束
 * 当成绩判据。
 *
 * ── 一次模型调用 = 一步,截断重试不占步 ──
 *
 * 被输出上限截断时重发一次,两次调用挂在**同一步**的 `attempts` 上:步钉在「一个
 * 动作加一个观测」上,不是「一次 HTTP 调用」。第二次仍截断就转格式反馈,而不是继续退避——模型
 * 能自我修正,把一个可自我修正的截断升级成整次失败,正好违反上面那条正交性。
 *
 * 传输重试耗尽的那一次调用相反:**不进过程记录、不进协议轮数**,只在 `turns` 里留一条传输末行。
 *
 * ── 本段不启动 bwrap、不联网 ──
 *
 * 执行器是注入的(`AgentExecutor`),模型客户端是注入的(`ModelClient`)。真实接线(沙箱、
 * 宿主服务、网格)在票 03/04/06 的那几侧,本函数不认识它们中的任何一个。
 */

import type { ChatMessage, ModelClient, ModelParams, ModelResponse } from "../model-client.js";
import type { ToolCall, ToolDeclaration } from "./tools.js";
import {
  buildHistory,
  type HistorySeed,
  type HistoryTurn,
  type StepObservation,
} from "./history.js";
import { ACTION_REJECT_EXIT_CODE, parseAction } from "./action.js";
import {
  AGENT_MAX_STEPS,
  AGENT_TOTAL_WALL_CLOCK_MS,
  WallClockExhausted,
  contextGuardTrips,
  inputTokensOf,
} from "./limits.js";
import { clampRaw, truncateObservation, TRUNCATED_RESPONSE_FEEDBACK } from "./truncate.js";
import { TransportExhausted } from "../retry.js";
import type { TransportFailureKind } from "../transport-error.js";
import type {
  AgentExecResult,
  AgentExecutor,
  AgentStep,
  AgentTermination,
  AgentTurnEvidence,
} from "./types.js";
import type { ArchiveStepAction } from "@model-war/schema";
import type { ActionParse } from "./action.js";

/** 连续几次动作解析失败即停:一次是模型手滑,三次是它没读懂协议。 */
export const ACTION_PARSE_FAILURE_LIMIT = 3;

/**
 * 一场会话最多续跑几次。
 *
 * ── 为什么会话还需要一层重试 ──
 *
 * 重试层(`retry.ts`)只在一**步**之内退避几秒,它对「这条链路上游已经通不通」没有任何判断力。
 * 中转站的真样子是:第 7 步连着三枪都是 `network`,而这不代表会话白跑了——已经花掉的 20 分钟、
 * 已经写好的脚本、已经评过的候选都还在,断的只是一条 TCP。所以会话级的「等一下接着跑」是**另一个
 * 时间尺度**的事:它重发的不是一次调用,而是整场会话剩下的部分。
 *
 * 限额是 3:留着的是「抖动」的量级,不是「今天这条链通不通」的量级。第四次断开说明这不是抖动,
 * 那时把 30 分钟耗在重试上,比直接记一场失败更亏——失败档还留着全部证据可读。
 */
export const SESSION_RESUME_LIMIT = 3;

/** 续跑等待的起点与倍数:第 n 次(`0` 起)等 `15s × 2^n`,即 `15s → 30s → 60s`。
 *
 * 不放成一张表:那张表会与 `SESSION_RESUME_LIMIT` 分头漂——加一档限额就得多记一个数。一个是
 * 几何级数时,两个参数就写完了。
 */
export const SESSION_RESUME_DELAY = {
  initialMs: 15_000,
  multiplier: 2,
} as const;

/** 第 `index` 次(`0` 起)续跑前的等待。 */
export const sessionResumeDelayMs = (index: number): number =>
  SESSION_RESUME_DELAY.initialMs * SESSION_RESUME_DELAY.multiplier ** index;

/**
 * 一步的发送结果:成功就带回响应、枪数与模型用时;失败就把原因原样交给调用方(它才判终止)。
 *
 * `cause` 不折成一个布尔位,因为收口处还得分开两种终止原因:墙钟到点(`WallClockExhausted` 归
 * `wall-clock`)与传输耗尽(其余归 `transport`)。把那一分法提到这里,等于让两层各持一份判据。
 */
type StepSend =
  | {
      readonly ok: true;
      readonly response: ModelResponse;
      /** 这一步一共发了几枪(含续跑前后的全部;截断重发也计在内)。 */
      readonly attempts: number;
      /** 模型真在生成的时间;续跑等待与退避都不在内。 */
      readonly sendMs: number;
    }
  | { readonly ok: false; readonly attempts: number; readonly cause: unknown };

/** 缺省的续跑等待:真等(`waitForResume` 缺席的单测里才是这样)。 */
const realResumeWait = async (ms: number): Promise<number> => {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
  return ms;
};

/**
 * 预算读数里那句处方的**两个触发档**的分界:剩余量 / 总量。
 *
 * ── 为什么是**比例**,而不是一个固定数 ──
 *
 * 上一版的起点是 `REMAINING_STEPS_HINT_FROM = 12`,也就是 `AGENT_MAX_STEPS`(120)的 10%:它把
 * 「什么时候该提醒」抄成了一个步数常量。于是「还剩 N 步」绑在 120 步上,而真档里**没有一场会话
 * 走到 108 步**——真正终结会话的是 30 分钟墙钟(快模型一百多步就走完 30 分钟,慢模型十几步
 * 就吃满)。那条阈值从来够不着,读数也就从来没出现在回显里。
 *
 * 所以判据换成比例:`maxSteps` 与 `totalWallClockMs` 都是注入值,比例与它们同源。改上限不需要
 * 动这里,这里也不需要知道 120 或 30 分钟是哪两个数——它因此不进 identity 清单(这不是判据,
 * 是一句处方的分档)。
 */
export const BUDGET_PRESSURE_RATIO = { numerator: 1, denominator: 5 } as const;

/**
 * 剩余预算的读数(`[剩余墙钟 … · 步数余 … 步 | …]`)。
 *
 * ── 墙钟是主、步数是次 ──
 *
 * 真档里模型全程看不见的是墙钟(`AGENT_TOTAL_WALL_CLOCK_MS`,30 分钟):它在第 32 轮之后
 * 一直改脚本、一次 evaluate 都不再发,直到会话被一个它从没见过的把门人关掉。所以读数先报
 * **剩余墙钟**(带「分 / 秒」单位,它不可能被读成步数),步数作为次要信息跟在后面——两者都在
 * 一行里,不靠「临近才出现」。
 *
 * ── 为什么每一步都缀 ──
 *
 * 旧口径只在剩余 ≤ 12 步时缀,理由是「这句话每步都要占一行上下文」。那条理由被真档证伪:
 * 攒额度那 32 轮里,模型手上没有任何一个「还剩多少」的读数,而这正是它把额度当储蓄的原因。
 * 一行 40 来字的读数换掉一次跑满 30 分钟的会话,账是划算的。唯一的例外是收工那一步(会话在
 * 那一步结束,没有下一步可安排,见调用点)。
 *
 * 自己不带前导换行:`observationOf` 按正文是否为空决定要不要那一行分隔。
 */
const budgetHint = (reading: {
  readonly remainingWallClockMs: number;
  readonly remainingSteps: number;
  readonly pressured: boolean;
}): string =>
  `[剩余墙钟 ${wallClockLabel(reading.remainingWallClockMs)} · ` +
  `步数余 ${String(Math.max(0, reading.remainingSteps))} 步 | ` +
  `${budgetAdvice(reading.pressured)}]`;

/**
 * 剩余墙钟的写法:`12 分 05 秒`。秒数补零是为了让两行读数在同一个位置对齐(读侧扫一眼就够)。
 *
 * 向下取整到秒而不是四舍五入:读数宁可早一秒也不许晚一秒——晚的那一秒正好是「以为还有时间」
 * 的那一秒。
 */
const wallClockLabel = (remainingMs: number): string => {
  const totalSeconds = Math.max(0, Math.floor(remainingMs / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes)} 分 ${String(seconds).padStart(2, "0")} 秒`;
};

/**
 * 读数后面那句**带约束的祈使**处方:说清「哪一种改动之后该做哪一件事」,不只给中性陈述。
 *
 * ── 为什么是祈使,而且带约束 ──
 *
 * 「建议 evaluate 或 finish」是一句中性陈述:它把「要不要用、什么时候用」留给模型,而真档里
 * 模型给出的答案是「攒着」。处方的形状因此要有**触发条件**:哪件事做完之后,下一步必须做什么。
 *
 * 两档由 `BUDGET_PRESSURE_RATIO` 定,不写死步数也不写死分钟。
 */
const budgetAdvice = (pressured: boolean): string =>
  pressured
    ? "现在就把手上这版送去 evaluate,再决定要不要继续改——预算不会等你"
    : "小改完先 check;这版明显强于上一版就立刻 evaluate,额度攒着不会变多";

/** 一次会话的入参。所有缝都注入,所以整条 loop 可以在无网络、无沙箱的机器上被钉住。 */
export type AgentLoopRequest = {
  readonly model: ModelClient;
  readonly executor: AgentExecutor;
  /**
   * 本会话的工具声明(`AGENT_TOOLS`)。
   *
   * 由接线方注入而不是本模块 import 常量:loop 不认识「模型看得见的世界」里有哪七个工具,
   * 它只负责把声明原样送到端口上(`SendOptions.tools`)。这样同一份 loop 也能被只声明一个
   * 工具的测试钉住。缺席 = 不带 `tools` 发请求(请求体与工具调用之前逐字节相同)。
   */
  readonly tools?: readonly ToolDeclaration[];
  /** `system`:协议(动作语法、`finish` 收工命令的语义)。 */
  readonly system: string;
  /** 首条 `user`:任务、目录与三条硬约束。 */
  readonly firstUser: string;
  readonly params?: ModelParams;
  /** 模型席位的上下文窗口;缺席即不判守卫(不知道自己离窗口多近)。 */
  readonly contextLength?: number;
  /** 覆盖步数上限(默认 `AGENT_MAX_STEPS`);测试用它把边界压到个位数。 */
  readonly maxSteps?: number;
  /** 覆盖总墙钟(默认 `AGENT_TOTAL_WALL_CLOCK_MS`)。 */
  readonly totalWallClockMs?: number;
  /**
   * 总墙钟的 **active** 口径:已用掉多少该计的时间(退避等待不算)。
   *
   * 由接线方注入,因为它才知道哪些时间该划掉(`pipeline.ts` 用 `BudgetClock` 在退避期间停表)。
   * 缺席时按注入的 `now()` 算,那一档**含**退避——只在没有接线方的单测里成立。
   */
  readonly activeElapsedMs?: () => number;
  /** 时钟注入缝:默认 `Date.now`。测试用它把墙钟推到边界。 */
  readonly now?: () => number;
  /**
   * 会话级续跑的等待实现(默认真等 `setTimeout`)。
   *
   * 接线方在这里停表:续跑的等待是**测量条件的抗噪设置**,与退避同一性质,不该吃模型那 30 分钟。
   * 与 `now` / `activeElapsedMs` 同一套注入道理——loop 不自己摸计时器,否则「停表」只能在
   * 接线方那一侧假装,而那时读数已经偏了。
   *
   * 返回值是**实测**等了多少毫秒(`setTimeout` 只会上晚不会上早),它直接进 `meta.resumed`。
   * 写成 `void` 就只能落一个「打算等多久」,那不是事实。
   */
  readonly waitForResume?: (ms: number) => Promise<number>;
};

/** 一次会话的产出。落档那一步(票 07)只填值,不改形状。 */
export type AgentLoopResult = {
  readonly steps: readonly AgentStep[];
  readonly termination: AgentTermination;
  /** 终止发生在第几步(0 = 一次模型调用都没有成功)。 */
  readonly atStep: number;
  /**
   * 起始 prompt:零步会话为空数组、否则一条。
   *
   * 它装的就是首条 `user` 的逐字文本(`request.firstUser`)。`system` 不在这里:那是**协议**,
   * 不是「这次会话的任务」,它的归属是 `harnessVersion` / `harnessDigest` 与
   * `prompts/agent-system.md`(同一份字节存两处就会漂)。
   *
   * `prompts` 在分步形态下恢复原始语义——「这个会话是拿哪份 prompt 起的」,而不是「每轮发了
   * 什么」;每轮发了什么由 `steps` 与历史规则确定性还原。
   */
  readonly prompts: readonly string[];
  /** 一步一条的发送侧证据(含那条不进步数的传输末行)。 */
  readonly turns: readonly AgentTurnEvidence[];
  /**
   * 这一步里**真评出过成绩**的那次 `evaluate` 的提交身份(宿主服务的事实,loop 只搬运)。
   *
   * 它与 `steps` 分开走:过程记录记的是「经过」(命令、两路输出、退出码),而提交身份是宿主侧
   * 服务知道的一件**别的**事(评的是哪份字节、观测落在哪)。塞进 `steps` 就要给档案形状加格,
   * 那是票 01 定死的契约;混在 `turns` 里又会让「一次模型调用一行」这条口径失真。
   */
  readonly submissions: readonly AgentSubmission[];
  /**
   * 这一场会话续跑过几次(按发生序;空数组 = 一次都没断)。
   *
   * ── 为什么它必须落档 ──
   *
   * 续跑把「一次传输失败」从「整场作废」变成「等一下接着跑」,模型的额度一分不少地保住。但那也让
   * 两份档案外表一样而过程不同——读档的人有权知道台上这一跑中间断过、断了多久。所以它不写进日志行
   * (那里一行一轮,与既有读法冲突),而写进 `meta.json` 的 `resumed`:"断过"是一个**会话级**
   * 的事实,不是某一轮的事实。
   */
  readonly resumed: readonly SessionResume[];
};

/** 一次续跑:在哪一步断的、断在哪一类、等了多久。 */
export type SessionResume = {
  /** 断在第几步(1 起)。它不占步:续跑成功后这个步号仍会被同一步用掉。 */
  readonly atStep: number;
  /** 断在哪一类传输失败(`network` / `timeout` / `server` / `rate-limited`)。 */
  readonly kind: TransportFailureKind;
  /** 等了多少毫秒才重发(实测,不进 active 墙钟)。 */
  readonly waitMs: number;
};

/** 一次 `evaluate` 的提交身份:宿主服务算的,按步号与过程记录对起来。 */
export type AgentSubmission = {
  readonly step: number;
  /** 第几次评测(1 起,dispatcher 的计数器)。 */
  readonly call: number;
  readonly scriptSha256: string;
  readonly hostPath: string;
  readonly observationsPath: string;
  /** 编出这份产物的 tsc 版本（冻结时要写进 `meta.tscVersion`）。 */
  readonly tscVersion: string;
};

/**
 * 没有动作的那一步:命令一条都没跑,但步数与过程记录照记。
 *
 * ── 被拒的那一步**也**要看得见预算 ──
 *
 * 它曾经不缀预算读数,理由是「纠正消息已经说了这一步计入步数」。那条理由不成立:
 * 用户故事 15 说的是**每一步**都看得见预算,而被拒那一步恰恰是最需要看见它的那一处——
 * 模型正在烧预算却没产出任何东西,而这正是 R48 的形状(最后 13 轮一直在动作、一次 evaluate
 * 都没再发)。所以读数与 `observationOf` 那条路同一口径地缀在 `stdout` 上(纠正消息在
 * `stderr`,两路不混),截断那一路同样带。
 */
const noActionObservation = (message: string, hint: string): StepObservation => ({
  stdout: hint,
  stderr: message,
  exitCode: ACTION_REJECT_EXIT_CODE,
});

/** 这一步发起的**那一次**工具调用;零次或多于一次时没有「那一次」可指,回 `undefined`。 */
const toolCallOf = (toolCalls: readonly ToolCall[] | undefined): ToolCall | undefined =>
  toolCalls?.length === 1 ? toolCalls[0] : undefined;

/**
 * 一步的动作类别:从**工具名**推出来,不再从命令文本猜。
 *
 * 旧读法要问「整块去空白后是不是恰好 `evaluate`」,因为那时 `check` / `evaluate` / `finish`
 * 都是 `bash` 里的一条命令——那是唯一能区分它们的信号。新世界里工具名本身就是答案,那条判据
 * (以及它对「`evaluate; 别的东西`」的边界讨论)整个消失。
 *
 * `done` 这一档的名字留在档案形状里(见 `ArchiveStepAction`),工具名是 `finish`:两者是不同的
 * 东西——一个是档案枚举值,一个是模型调的工具。
 */
const actionOf = (parsed: Extract<ActionParse, { kind: "ok" }>): ArchiveStepAction => {
  switch (parsed.tool) {
    case "bash":
      // `parseAction` 只在 `bash` 这一档产出 `command`,别处不会走到这里。
      return { kind: "bash", command: parsed.command ?? "" };
    case "write":
      return { kind: "write" };
    case "edit":
      return { kind: "edit" };
    case "check":
      return { kind: "check" };
    case "probe":
      return { kind: "probe" };
    case "evaluate":
      return { kind: "evaluate" };
    case "finish":
      return { kind: "done" };
  }
};

/**
 * 把一次执行结果并进一步的记录。
 *
 * 截断在**这里**发生(生成侧):`stdout` / `stderr` 一旦截过,落盘的就是模型看到的那份字节,
 * 观测消息也用它渲染——同一个字节串走两条路,不一致在构造上不可能。
 *
 * ── 顺序:先截断、再缀后缀 ──
 *
 * 后缀只有一行(预算读数,不到 90 个字符),而截断有一条 stdout 上限(`truncate.ts` 的
 * `OBSERVATION_LIMITS`)。先截断再缀,后缀永远落在完整的位置上;反过来(先缀再截)在输出
 * 恰好顶到上限时会把后缀连同尾部一起吃掉——那正好是「模型已经快用完预算、它最需要看到还剩
 * 多少」的那一步。所以后缀在截断**之后**拼,且**只缀在 stdout** 上(`stderr` 是错误流,往里
 * 塞一句提示会与「两路输出逐字节落盘」的读法打架)。
 *
 * 被拒 / 截断的那一步走 `noActionObservation`(退出码 64),它**同样**带后缀(理由见那里的
 * 头注:最需要看见预算的那一步正是白烧一步的那一步)。判据落在**调用点**:两条路各自把同一个
 * `budgetHint(budgetReadingAt(step))` 交进去,于是「每一步」在构造上成立,而不是靠两处各写
 * 一遍「后缀怎么拼」。
 */
const observationOf = (executed: AgentExecResult, hint: string): StepObservation => {
  const stdout = truncateObservation("stdout", executed.stdout);
  const stderr = truncateObservation("stderr", executed.stderr);
  if (hint === "") return { stdout, stderr, exitCode: executed.exitCode };
  // 正文非空时另起一行(否则提示会粘在最后一行输出后面);正文为空时它就是那一行内容。
  const tail = stdout === "" ? hint : `\n${hint}`;
  return { stdout: `${stdout}${tail}`, stderr, exitCode: executed.exitCode };
};

/**
 * 跑一场会话。
 *
 * 执行器起不来是**基础设施失败**:`executor` reject 直接向上抛,不折成一次「模型写错了」的
 * 观测——把环境故障解释给模型,等于把归因工作从人挪给模型(残余风险 3)。
 */
export const runAgentSession = async (request: AgentLoopRequest): Promise<AgentLoopResult> => {
  const now = request.now ?? Date.now;
  const maxSteps = request.maxSteps ?? AGENT_MAX_STEPS;
  const totalWallClockMs = request.totalWallClockMs ?? AGENT_TOTAL_WALL_CLOCK_MS;
  const params = request.params ?? {};
  const seed: HistorySeed = {
    system: request.system,
    firstUser: request.firstUser,
  };

  const startedAt = now();
  const steps: AgentStep[] = [];
  const turns: AgentTurnEvidence[] = [];
  const turnHistory: HistoryTurn[] = [];
  const submissions: AgentSubmission[] = [];
  const resumed: SessionResume[] = [];
  let lastInputTokens: number | undefined;
  let parseFailures = 0;
  let termination: AgentTermination = "max-steps";
  let atStep = 0;

  /** 收口:把终止原因与步号记下来,并交回这一步为止的全部证据。 */
  const settle = (reason: AgentTermination, step: number): AgentLoopResult => ({
    steps,
    termination: reason,
    atStep: step,
    prompts: steps.length === 0 ? [] : [request.firstUser],
    turns,
    submissions,
    resumed,
  });

  /**
   * 此刻的预算读数:剩余墙钟(active 口径)+ 剩余步数 + 是否已经进了压力档。
   *
   * 两个口径都从**注入的**输入算,不在这里重算「退避算不算」:
   * - 剩余墙钟 = `totalWallClockMs - activeElapsedMs()`(接线方给的就是那只扣过退避的表,
   *   与 ① 的到点判据、`pipeline.ts` 的 abort 共用一把尺);
   * - 剩余步数 = `maxSteps - step`(步号是循环变量,不另记一份)。
   *
   * 压力档取两者里**更紧**的那一半:比例是同一个(`BUDGET_PRESSURE_RATIO`),拿它的分子分母
   * 乘以各自的总额就得到两条线——不写死「还剩 12 步」也不写死「还剩 6 分钟」。
   */
  const budgetReadingAt = (
    step: number,
  ): {
    remainingWallClockMs: number;
    remainingSteps: number;
    pressured: boolean;
  } => {
    const remainingWallClockMs = Math.max(
      0,
      totalWallClockMs - (request.activeElapsedMs?.() ?? now() - startedAt),
    );
    const remainingSteps = maxSteps - step;
    const { numerator, denominator } = BUDGET_PRESSURE_RATIO;
    const pressured =
      remainingSteps * denominator <= maxSteps * numerator ||
      remainingWallClockMs * denominator <= totalWallClockMs * numerator;
    return { remainingWallClockMs, remainingSteps, pressured };
  };

  /**
   * 一步之内把**能发的都发完**:截断重发一枪,断连则续跑整场会话。
   *
   * ── 为什么这一步抽成一个函数,而不写在 `try` 里 ──
   *
   * 「这一枪死了怎么办」现在有三个答案(截断一枪、连接退避两枪在 `retry.ts`、会话续跑在本层),
   * 而三者共用同一本账:`attempts` 是这一步发了几枪(**含续跑前后的全部**),`sendMs` 只算模型
   * 真在生成的时间(续跑等待不算:那是与退避同性质的测量抗噪时间)。
   *
   * ── 续跑四道闸,缺一不可 ──
   *
   * 只有`可重试的传输失败`+`限额未尽`+`墙钟未尽`才续。墙钟那道最容易被漏:续跑等待是不进 active
   * 墙钟的,如果不再拿 active 读数籤一次,一场会话可以靠一直断连把期限抻到天亮——那就不再是同一
   * 场会话了。
   */
  const sendStep = async (
    atStep: number,
    history: readonly ChatMessage[],
    sendOptions: Parameters<ModelClient["send"]>[2],
  ): Promise<StepSend> => {
    let attempts = 0;
    /** 模型真在生成的时间(不含续跑等待;续跑等待归 `waitForResume` 的那只停表)。 */
    let modelMs = 0;
    for (;;) {
      attempts += 1;
      const sendingAt = now();
      let response: ModelResponse;
      try {
        response = await request.model.send(history, params, sendOptions);
        if (response.finishReason === "length") {
          attempts += 1;
          response = await request.model.send(history, params, sendOptions);
        }
      } catch (cause) {
        modelMs += now() - sendingAt;
        const resumable =
          cause instanceof TransportExhausted &&
          cause.retryable &&
          resumed.length < SESSION_RESUME_LIMIT &&
          (request.activeElapsedMs?.() ?? now() - startedAt) < totalWallClockMs;
        if (!resumable) return { ok: false, attempts, cause };
        const waitMs = sessionResumeDelayMs(resumed.length);
        // 等完才落账:记的是实际等了多久(接线方可能因为预算到点而提前返回)。
        const waitedMs = await (request.waitForResume ?? realResumeWait)(waitMs);
        resumed.push({
          atStep,
          kind: cause.kind ?? "network",
          waitMs: waitedMs,
        });
        // 重发的是**同一份 history**:断在链路传输上时模型那边什么都没发生,历史不该多一个字。
        continue;
      }
      modelMs += now() - sendingAt;
      return { ok: true, response, attempts, sendMs: modelMs };
    }
  };

  for (let step = 1; step <= maxSteps; step += 1) {
    // ① 总墙钟:两项硬约束之一。口径是 **active**:退避等待不算。
    //
    // 注入的 `activeElapsedMs` 由接线方给(它知道哪些时间该划掉);不给时退回实钟——那一档
    // **含**退避,只在没有外循环的测试里成立。
    if ((request.activeElapsedMs?.() ?? now() - startedAt) >= totalWallClockMs) {
      termination = "wall-clock";
      atStep = steps.length;
      break;
    }
    // ② 上下文守卫:用上一轮的精确读数,不估算。
    if (
      request.contextLength !== undefined &&
      lastInputTokens !== undefined &&
      contextGuardTrips(lastInputTokens, request.contextLength)
    ) {
      termination = "context";
      atStep = steps.length;
      break;
    }

    const turnStart = now();
    const atMs = turnStart - startedAt;
    const history = buildHistory(seed, turnHistory);
    // 工具声明是**每次请求**都带的:历史逐轮变长,协议面不变。不传时请求体逐字节不变。
    const sendOptions = request.tools === undefined ? undefined : { tools: request.tools };

    // ③ 调用:截断重发一枪,两枪挂在同一步的 `attempts` 上。
    const sent = await sendStep(step, history, sendOptions);
    if (!sent.ok) {
      // 传输重试耗尽(重试预算在传输层,不在 loop)与「总墙钟到点、调用被中止」都到这里:
      // 这一次调用不进过程记录、不进协议轮数。
      //
      // `attempts` 仍要记:一枪就死与「第一枪被截断、第二枪死在连接上」在诊断上是两件事,
      // 而后者只有这里知道——它没有过程记录条目可挂。续跑过的步把它一并计入:日志行一行一步,
      // 断在中间的几枪与续跑后那几枪是**同一个步**的账。
      //
      // 两种收场共用**同一行日志**(`kind: "transport"`:这一行按传输末行的形状读),差别只在
      // 终止原因:预算到点不是传输运气不好,重跑一次同样的会话也不会更好。半截响应没有别的
      // 落法——它既不是一份响应(没有 `finishReason`、没有被执行的动作),也不是一次手滑。
      turns.push({ kind: "transport", round: step, attempts: sent.attempts });
      termination = sent.cause instanceof WallClockExhausted ? "wall-clock" : "transport";
      atStep = steps.length;
      break;
    }
    const { response, attempts, sendMs } = sent;
    const harnessStart = now();
    // 原文**只算一次**：落进 `steps.raw` 的字节与下一步发回历史里的字节必须是同一份
    // （「与发回去的字节同源」）。分两处各取一次 `response.text` 会在病态保护边界上
    // 悄悄造出两个字节串，而那种不一致在读侧根本看不出来。
    const raw = clampRaw(response.text);
    const observedInputTokens = inputTokensOf(response.usage);
    if (observedInputTokens !== undefined) {
      lastInputTokens = observedInputTokens;
    }
    turns.push({
      kind: "response",
      round: step,
      attempts,
      finishReason: response.finishReason,
      usage: response.usage,
      sendMs,
    });

    // ④ 解析 / 执行。第二次仍被截断时转格式反馈,不再退避。
    let action: ArchiveStepAction = { kind: "none" };
    // 这一步的预算读数:被拒 / 截断 / 执行过三条路共用同一个数(见 `observationOf` 头注)。
    // 在**执行之前**取:它要说的是「你用完这一步之后还剩多少」,而执行本身可能花掉几十秒。
    const stepHint = budgetHint(budgetReadingAt(step));
    let observation = noActionObservation(TRUNCATED_RESPONSE_FEEDBACK, stepHint);
    let result: AgentExecResult["result"];
    // 收工判据是「这一步调用了 `finish` 工具」:它是工具名,不是命令字节里某一行长什么样。
    let done = false;
    if (response.finishReason !== "length") {
      const parsed = parseAction(response.toolCalls ?? []);
      if (parsed.kind === "reject") {
        parseFailures += 1;
        observation = noActionObservation(parsed.correction, stepHint);
        // 被哪一种拒绝档拒了,是**档案里的一格**(`steps[i].action.rejectReason`),不只是纠正消息
        // 正文里的一段散文:纠正消息写给模型,读档的人看的是这一格(两类读者不会去读对方的通道)。
        // 两处都写不是双存——一个是给模型的处方,一个是给读档的诊断标签,它们回答的不是同一件事。
        action = { kind: "none", rejectReason: parsed.reason };
      } else {
        parseFailures = 0;
        // 执行器拿到的是一次**工具调用**:`bash` 由它交给沙箱,其余六个交给宿主的 dispatch。
        // loop 不判断哪一个是谁的事——它只把解析出来的那一次调用原样递下去。
        const executed = await request.executor({
          step,
          call: { name: parsed.tool, argumentsJson: parsed.argumentsJson },
          ...(parsed.command === undefined ? {} : { command: parsed.command }),
        });
        // 收工判据是「宿主收下了这次 `finish`」,不是「模型调了一个叫 finish 的东西」:
        // 被拒的那一次(会话到点、参数误用)不算收工,与旧世界拒绝不置位同理。
        done = executed.done === true;
        action = actionOf(parsed);
        // 预算读数只有 loop 知道:后缀在这里进观测(顺序与判据见 `observationOf` 头注)。
        // 收工那一步不缀:会话在这一步结束,再提醒「还剩多少」是错的话。
        observation = observationOf(executed, done ? "" : stepHint);
        result = executed.result;
        // 宿主服务说「这一次真评出了成绩」时,把提交身份记下来(loop 只搬运)。
        if (executed.submission !== undefined) {
          submissions.push({
            step,
            call: executed.evaluateCall ?? 1,
            scriptSha256: executed.submission.scriptSha256,
            hostPath: executed.submission.hostPath,
            observationsPath: executed.submission.observationsPath,
            tscVersion: executed.submission.tscVersion,
          });
        }
      }
    }
    // `harnessMs` 覆盖沙箱执行与观测回填:sendMs 的补集,两者相加就是整步。
    const harnessMs = now() - harnessStart;
    // 逐字字节的那一格:只在**恰好一次**调用时记(理由见 `steps.push` 那里的注释)。
    const recorded = toolCallOf(response.toolCalls);

    steps.push({
      step,
      action,
      stdout: observation.stdout,
      stderr: observation.stderr,
      exitCode: observation.exitCode,
      atMs,
      harnessMs,
      raw,
      // 逐字字节的家:那一次调用叫什么、`arguments` 原文是什么。**只在这一步恰好一次调用时**记。
      // 零次没有可记的;多于一次则「那一次」这个说法不成立(拒档的 `none` + 退出码 64 说明它们
      // 一次都没执行)。被拒的**单次**调用照样记:字节留下来,读侧才看得见模型当时到底写了什么
      // ,而 `action.kind` 与退出码回答「它有没有被执行」。
      ...(recorded === undefined ? {} : { toolCall: recorded }),
      ...(result === undefined ? {} : { result }),
    });
    turnHistory.push({
      raw,
      ...(response.toolCalls === undefined ? {} : { toolCalls: response.toolCalls }),
      observation,
      ...(response.reasoning === undefined ? {} : { reasoning: response.reasoning }),
    });

    // ⑤ 这一步之后要不要停。
    if (done) {
      termination = "done";
      atStep = step;
      break;
    }
    if (parseFailures >= ACTION_PARSE_FAILURE_LIMIT) {
      termination = "action-parse";
      atStep = step;
      break;
    }
  }

  if (termination === "max-steps" && atStep === 0) {
    atStep = steps.length;
  }
  return settle(termination, atStep);
};

/** 便于接线方判断「这一步是不是有候选」:候选为空即失败档。 */
export const hasCandidates = (result: AgentLoopResult): boolean => result.submissions.length > 0;

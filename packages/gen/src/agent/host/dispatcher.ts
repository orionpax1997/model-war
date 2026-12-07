/**
 * 宿主侧的 **dispatcher**:工具调用的受理端,也是配额与会话墙钟的唯一判据源。
 *
 * ── 它做的三件判定(ADR-0033「宿主是唯一的判据源」) ──
 * 1. 工具名在**白名单**里(工具声明减掉 `bash`,后者由 loop 交给沙箱);
 * 2. `evaluate` 的**调用次数**未超会话上限(默认 `EVALUATE_CALL_LIMIT` = 3),
 *    以及 `probe` 自己的上限(默认 `PROBE_CALL_LIMIT` = 5,与那三次互不侵占);
 * 3. 会话**墙钟**未到点。
 *
 * 三条任一不成立,就回一份 `isError: true` 的结果且**真执行函数一次都不调**。
 *
 * ── 计数在调用之前,但「编译不过」这一档会退回来 ──
 *
 * 两个计数都在 `await` 服务**之前** +1:一次**尝试**就是一次调用,否则「让服务失败」就成了一条
 * 刷额度的路。但「服务跑过了没」与「它会成不会成」是两件事:探针的**编译不过**那一档连子进程
 * 都没起,它是模型下一轮能用 `check` 改掉的**产物**失败。所以服务可以回一句
 * `consumesQuota: false`,计数当场退回;抛错的服务没有这个机会(它会直接上到本文件的 catch),
 * 于是「让服务抛错换免费额度」这条路照旧是死的。
 *
 * ── 模型没有那条路径,而不是「敲不到别的路径」 ──
 *
 * 旧世界靠「沙箱里只有薄壳 + 薄壳只能打宿主」保住这条前提:模型能用 `sh` 语法绕过 PATH,能往
 * 继承的 fd 上写任意字节,宿主只能逐字节校验它。现在 `write` / `edit` / `check` / `probe` /
 * `evaluate` / `finish` **不在沙箱里**:rootfs 的 `bin/` 里没有这六个名字,模型够得着的只有一次
 * 工具调用,而工具调用由宿主分派。前提因此从「敲不到别的路径」升级成「没有那个路径」——这里
 * 不再需要解析任何人写的字节,入参是**结构化的**,不是一段可能被伪造的文本。
 *
 * ── 为什么仍然不信请求里的任何东西 ──
 *
 * 动作层(`agent/action.ts`)已经判过「恰好一次调用、名字在声明集合里、`arguments` 形状对」,
 * 但那是**生成侧**的判据;host 这一层是**执行侧**的判据,它自己再判一遍名字与参数面。两层的
 * 重叠是有意的:动作层决定「这一步要不要执行」,这里决定「执行什么、执行几次」。参数面在两层
 * 都判,读的是同一处真源(`tools.ts` 的 `acceptsArgumentsOf`)。
 *
 * ── 会话墙钟是宿主的判据,不是沙箱单步墙钟 ──
 * 单步墙钟(`sandbox.run` 的 `wallClockMs`)防的是「这一步挂住」,它的语义是**杀进程**,不是
 * deadline。会话墙钟在这里:到点即拒,连执行都不开始——一个已经没时间跑 tsc 的会话,让 tsc
 * 跑起来再被杀掉,只会把「预算耗尽」写成一次莫名其妙的工具失败。
 *
 * 这只表的**表盘不在本模块**:它读调用方递进来的剩余量(`remainingWallClockMs`),与 loop
 * 那句「剩余墙钟 N 分」是同一个数。自算一个绝对 deadline 的话,两个读数会在退避之后分岔。
 *
 * ── 为什么是工厂函数而不是模块级状态 ──
 * `evaluate` 的「三次」是**会话级**的。写成模块级全局,第二个会话会继承第一个会话的计数,而且
 * 并发跑两场会话时计数互相吃。所以每次会话 `createSessionTools(...)` 一次,状态封在闭包里。
 */

import {
  EVALUATE_CALL_LIMIT,
  PROBE_CALL_LIMIT,
  PROBE_MATCH_LIMIT,
  type ToolOutcome,
} from "@model-war/schema";

import { isRecord } from "../../record.js";
import { HOST_SERVICE_TOOLS, acceptsArgumentsOf, type ToolCall, type ToolName } from "../tools.js";
import type { CheckService } from "./check-service.js";
import type { EvaluateService } from "./evaluate-service.js";
import { editScript, writeScript, type EditService, type WriteService } from "./file-service.js";
import type { ProbeService } from "./probe-service.js";

/** 拒绝时用的退出码:与「命令跑了但失败」同档(模型看到的是一次失败的工具调用)。 */
export const REFUSAL_EXIT_CODE = 1;

/** 参数误用的退出码:与「工具不可用」分开,便于读侧把两类拒绝区分开。 */
export const PROTOCOL_EXIT_CODE = 2;

/**
 * 配额用完时的拒绝文案。
 *
 * 文案本身**不是给人读的,是给模型读的**:它要说清「别再试了」与「试了也不会执行」。改的是
 * 载体——旧世界把它塞进一条伪造的 `stderr`(让模型以为命令失败),新世界它是一条
 * `isError: true` 的工具结果。
 */
export const QUOTA_EXHAUSTED_MESSAGE = `evaluate: 工具不可用:本会话的评测额度已用完(${String(EVALUATE_CALL_LIMIT)}/${String(EVALUATE_CALL_LIMIT)} 次)。`;

/**
 * 探针额度用完时的拒绝文案:与 `QUOTA_EXHAUSTED_MESSAGE` **同形**(同一个载体、同一种说法),
 * 只换工具名与那个数。
 *
 * 为什么探针需要有上限:一次探针 ≈ 21.6 s(场数见 `@model-war/schema` 的 `PROBE_MATCH_LIMIT`)。
 * 不设上限,探针就是一条免费的无限循环——模型可以一直问而不付任何代价,会话墙钟会在那里
 * 被吃掉,而它本可以用来改脚本。
 */
export const PROBE_QUOTA_EXHAUSTED_MESSAGE = `probe: 工具不可用:本会话的探针额度已用完(${String(PROBE_CALL_LIMIT)}/${String(PROBE_CALL_LIMIT)} 次)。`;

/** 会话墙钟到点时的拒绝文案(前面拼工具名)。 */
export const SESSION_EXPIRED_MESSAGE = "工具不可用:会话墙钟已到点,这一次不执行。";

/** 白名单之外的工具名。名单从工具声明派生(`tools.ts` 的 `HOST_SERVICE_TOOLS`),不另抄。 */
export const UNKNOWN_TOOL_MESSAGE = `工具不可用:不在受限工具白名单里(${HOST_SERVICE_TOOLS.join(" / ")})。`;

/**
 * 工具参数误用时回的那一句用法。**宿主分派的工具每一个都有一条**,包括收参数的那两个:模型的
 * 参数写坏时,它需要的是「这个工具的参数格长什么样」而不是「你别传参数」。
 *
 * ── 为什么 `bash` 不在这张表里 ──
 *
 * 它不是宿主工具:由 loop 交给沙箱执行,参数面(`{command}`)在动作层与沙箱那一侧判,
 * 宿主根本不碰它的参数——给它写一条「用法」等于声称宿主判过它。这是这张表唯一的例外,
 * 写在这里而不是靠读者从缺项里猜。
 *
 * ── 为什么要有这一条 ──
 *
 * 模型偶尔会先试探用法(`evaluate --help`)。旧世界里那会被当成一次真评测执行——白花 91 秒与
 * 一次额度(`archive/mimo-v2.6-flash/2026-11-18T08-12-18-087Z` 第 8 步)。而「收不收参数」「收什么
 * 形状」是**结构性**事实,不是可以商量的输入:放行多余参数只会让它以为那些参数生效了。
 *
 * 不收参数的四个(`check` / `probe` / `evaluate` / `finish`)那几条写“不接受参数”;`write` / `edit`
 * 这两条写各自的参数格——它们确实收参数,所以用法句子的内容反过来。
 */
export const TOOL_USAGE = {
  check: "用法:check(不接受参数)——检查当前 /workspace/script.ts 的类型与静态校验,计一步。",
  probe:
    `用法:probe(不接受参数)——把当前 /workspace/script.ts 跑完整计划的前 ${String(PROBE_MATCH_LIMIT)} 场,` +
    "回每一条预算轨的最坏占用读数,每条带「占上限的 X%」与判定档(未越线 / 贴边)," +
    `带「第 N/${String(PROBE_CALL_LIMIT)} 次」,计一步、占用一次探针额度` +
    "(编译不过那一次除外:那一发不扣)。",
  evaluate:
    "用法:evaluate(不接受参数)——把当前 /workspace/script.ts 送去跑一次完整评测," +
    "回本次总分与名次积分平均的头条、一句范围声明(这份回执已含总分、对差表与逐场一行,不必回读观测文件)、" +
    "紧凑对差表、每场一行的逐场,以及一行指向观测文件里最差三场与尾注的导航" +
    "(某一场的三栏明细,只在要查具体某一局时取一小段),计一步、占用一次配额。",
  write:
    "用法:write——把当前工作区的 /workspace/script.ts **整份覆盖**。" +
    '只收 {"content": "<整份新内容>"},不传路径,计一步。' +
    "首写与整段重发用它;已有脚本里只改几行请用 edit。",
  edit:
    "用法:edit——在当前的 /workspace/script.ts 上做多块替换。" +
    '收 {"edits": [{"oldText": "…", "newText": "…"}, …]}(顶层摊开的 ' +
    '{"oldText": "…", "newText": "…"} 也认,那是同一块少包一层),不传路径,计一步;' +
    "同一份快照上全部块命中才落盘,任一块对不上则零改写。改已有脚本默认用它,不要用 sed -i。",
  finish:
    "用法:finish(不接受参数)——收工。调用它之后不会有下一轮:会话在这一步结束," +
    "成绩取你**均分最高**的那一版 evaluate(并列时取较晚的那一次),不是最后写的那一版。计一步。",
} as const;

/** 带参数时的拒绝:一句用法 + 点名多出来的参数(不执行、不吃配额)。 */
const argumentRefusal = (
  tool: "check" | "probe" | "evaluate",
  argumentsJson: string,
): ToolOutcome =>
  refusal(
    PROTOCOL_EXIT_CODE,
    `${tool}: ${TOOL_USAGE[tool]}\n` +
      `参数不被接受:${argumentsJson}。` +
      "这些工具都只看当前的 /workspace/script.ts,没有可传的参数。",
  );

/**
 * 收参数那两个工具在执行侧遇到读不懂的参数:一句用法 + 原文(不执行、不吃配额)。
 *
 * 它与 `argumentRefusal` 是两件事而不是一份:那边的主语是「你不该带参数」,这边是「你带的参数
 * 宿主读不了」(坏 JSON、或者 `write` 没给 `content`)。两句话的处方不同。
 */
const argumentShapeRefusal = (tool: "write" | "edit", argumentsJson: string): ToolOutcome =>
  refusal(PROTOCOL_EXIT_CODE, `${tool}: ${TOOL_USAGE[tool]}\n参数读不懂:${argumentsJson}。`);

/**
 * 把 `argumentsJson` 解析成一个普通对象;解不了就回 `undefined`(`write` / `edit` 用)。
 *
 * 为什么在这里解析一次而不是交给服务:
 * 1. `write` 要的是 `content` 那一格本身,而服务只认拼好的对象;
 * 2. 动作层已经把坏 JSON 判成 `malformed-arguments` 了,但那一步**可以被绕过**(跨包的字面量桥
 *    直接 `tools.dispatch`,以及将来的任何非 loop 调用方),所以执行侧是第二道而不是第一道;
 * 3. 解不了时回一句话而不是让 `JSON.parse` 抡出去——那个异常会被折成「工具服务内部错误」,
 *    把一个模型能自己修的格式错记成宿主 env 故障。
 */
const parsedArgumentsOf = (argumentsJson: string): Record<string, unknown> | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson.trim());
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  return parsed;
};

/**
 * 声明里「不收参数」的那个形状,`arguments` 原文是不是就是它。
 *
 * 空串与 `{}` 都算「没带参数」——不少渠道对不收参数的工具给的就是空串,把它判成一次参数误用
 * 会拒掉一条合法调用。动作层已经判过同一件事(它更严格:多余键归 `malformed-arguments`),
 * 这里是执行侧的第二道。
 */
const hasNoArguments = (argumentsJson: string): boolean => {
  const trimmed = argumentsJson.trim();
  return trimmed === "" || trimmed === "{}";
};

/** dispatcher 的依赖:两个服务 + 会话的两个判据。 */
export type SessionToolsOptions = {
  /** 这一步 bind 成 `/workspace` 的宿主目录:服务读的就是它里面的 `script.ts`。 */
  readonly workspaceDir: string;
  /**
   * 会话墙钟**还剩多少毫秒**:宿主到点判据的唯一输入。
   *
   * ── 为什么是剩余量,不是绝对 deadline ──
   *
   * 会话墙钟是**active 口径**:退避等待期间停表(那是重试层的口径——退避是测量条件的抗噪
   * 设置,不是模型的耗时)。一个绝对到点时刻表达不了停表,于是同一个会话里会有两把尺:loop
   * 的回显说「还剩 5 分」(它读停过表的剩余量),而这里按绝对时刻判「已到点」把工具拒掉。
   * 模型只看得见回显,那种矛盾它没有任何办法看出来——这正是「回显撒谎」里最坏的一类。
   *
   * 所以本模块**不自己算时钟**:调用方把它的那只表的剩余量递进来,两处读的是同一个数
   * (`pipeline.ts` 传的是 `budget.remainingMs()`,与 loop 的 `activeElapsedMs` 同源)。
   */
  readonly remainingWallClockMs: () => number;
  readonly check: CheckService;
  readonly evaluate: EvaluateService;
  /**
   * 探针服务。**可选**:跨包的那段字面量桥(`packages/tools` 的 `executor-bridge`)造工具面时
   * 不传它——那一侧归票 04。缺席时 `probe` 是一条 fail-closed 的拒绝(不是静默成功,也不是
   * 当成 `finish`),于是那条桥上"没有探针"这件事与"探针被拒"在读侧是同一件事。
   */
  readonly probe?: ProbeService;
  /**
   * 写通路(`write` / `edit` 的服务体)。**可选且有缺省**:两者只需要 `workspaceDir`,没有 root /
   * model / plan 那类依赖,所以不传就是 `file-service.ts` 的默认实现。
   *
   * 为什么不做成必填:`packages/tools` 的 `executor-bridge.ts` 那段字面量胶水造工具面时也调这个
   * 入口,而它是一段 tsc 看不见的字符串(改它的风险高于收益)。有缺省值的话那边一句都不用动。
   */
  readonly file?: { readonly write: WriteService; readonly edit: EditService };
  /** `evaluate` 的会话上限;缺省 `EVALUATE_CALL_LIMIT`(3)。 */
  readonly evaluateLimit?: number;
  /** `probe` 的会话上限;缺省 `PROBE_CALL_LIMIT`(5)。与 `evaluate` 的额度互不侵占。 */
  readonly probeLimit?: number;
};

/**
 * 一个会话的工具面。
 *
 * `dispatch(step, call)` 收下**这一步的那一次调用**:步号是显式入参,不是会话级的一个槽。
 * 它要用来给候选证据族起名(`observed-<runId>-round-<步>`)——槽的写法要靠「先写进去、执行完
 * 再取走」的时序保住,而时序一旦错位,证据会挂到另一步上,读侧完全看不出来。
 */
export type SessionTools = {
  /**
   * 受理一次工具调用。**永不抛错**:服务抛出的异常折成一条 `isError: true` 的结果。
   *
   * 抛错会让调用方(执行器)把一次「服务坏了」记成「模型这一步挂了」,而两者的处方完全不同:
   * 前者要人去修环境,后者模型能自己改。所以异常在这里收口,带着它自己的那句话。
   */
  readonly dispatch: (step: number, call: ToolCall) => Promise<ToolOutcome>;
  /** 已执行的 `evaluate` 次数(超限被拒的不算)。 */
  readonly evaluateCalls: () => number;
  /** 已执行的 `probe` 次数(超限被拒的不算)。与 `evaluateCalls` 各记各的。 */
  readonly probeCalls: () => number;
  /** 模型有没有通过 `finish` 工具报过「收工」(`termination: "done"` 的唯一真源)。 */
  readonly finishRequested: () => boolean;
  /** 会话墙钟是否已到点。 */
  readonly expired: () => boolean;
  /** 会话墙钟还剩多少毫秒(已到点时为 0)。与 `expired()` 读同一个数。 */
  readonly remainingMs: () => number;
};

/** 一条拒绝结果:`isError: true` + 一段给模型读的文案,`result` 缺席(没有真执行)。 */
const refusal = (exitCode: number, stderr: string): ToolOutcome => ({
  exitCode,
  stdout: "",
  stderr: `${stderr}\n`,
  isError: true,
});

/**
 * 造一个会话的工具面。
 *
 * 会话墙钟的**读数与到点判据是同一个函数**(`options.remainingWallClockMs`):本模块不拥有那只
 * 表,也不定义那个预算的取值——它只回答「现在该拒了吗」。
 */
export const createSessionTools = (options: SessionToolsOptions): SessionTools => {
  const limit = options.evaluateLimit ?? EVALUATE_CALL_LIMIT;
  const probeLimit = options.probeLimit ?? PROBE_CALL_LIMIT;
  // 写通路的缺省实现:它们只读 `workspaceDir`,所以“不传就用真的”在这里不是直觉而是事实。
  const file = options.file ?? { write: writeScript, edit: editScript };
  let evaluateCalls = 0;
  let probeCalls = 0;
  let finish = false;

  // 两个读数读的是**同一个数**:`expired()` 就是「剩余为 0」。它们说两个口径的话会造出
  // 「回显说还有 5 分、工具已经被拒」那一类模型看不见的矛盾(见 `remainingWallClockMs` 的头注)。
  const remainingMs = (): number => Math.max(0, options.remainingWallClockMs());
  const expired = (): boolean => remainingMs() <= 0;

  const dispatch = async (step: number, call: ToolCall): Promise<ToolOutcome> => {
    // 白名单 = 声明减 `bash`(`find` 而不是 `includes`,因为它同时完成类型窄化)。
    const tool: ToolName | undefined = HOST_SERVICE_TOOLS.find((name) => name === call.name);
    if (tool === undefined) {
      // `bash` 也落在这条:它由 loop 交给沙箱执行,不经宿主分派。
      return refusal(REFUSAL_EXIT_CODE, `${call.name}: ${UNKNOWN_TOOL_MESSAGE}`);
    }
    if (expired()) {
      return refusal(REFUSAL_EXIT_CODE, `${tool}: ${SESSION_EXPIRED_MESSAGE}`);
    }

    // 参数面在**执行与计数之前**判:被拒的一次不是一次评测,不扣额度。
    // 判据从工具声明派生(`acceptsArgumentsOf`),与动作层同一个真源。
    if (!acceptsArgumentsOf(tool) && !hasNoArguments(call.argumentsJson)) {
      if (tool === "check" || tool === "probe" || tool === "evaluate") {
        return argumentRefusal(tool, call.argumentsJson);
      }
      // `finish` 是第四个不收参数的:它也走用法句,不自己写一句散文——
      // 「每个宿主工具都有一条用法」否则在四种里有一种不成立。
      return refusal(
        PROTOCOL_EXIT_CODE,
        `finish: ${TOOL_USAGE.finish}\n` +
          `参数不被接受:${call.argumentsJson}。收工是一次没有参数的调用。`,
      );
    }

    switch (tool) {
      // 两个写通路是**显式分支**,不是“不是 bash 就去宿主”的兼底:它们各自有服务、各自要参数面。
      // “声明了但宿主没实现”与“宿主实现了但没声明”两种分岔因此都能被测出来。
      case "write": {
        const parsed = parsedArgumentsOf(call.argumentsJson);
        const content = parsed?.["content"];
        if (typeof content !== "string") return argumentShapeRefusal("write", call.argumentsJson);
        return await file.write({
          workspaceDir: options.workspaceDir,
          content,
        });
      }
      case "edit": {
        const parsed = parsedArgumentsOf(call.argumentsJson);
        if (parsed === undefined) return argumentShapeRefusal("edit", call.argumentsJson);
        // ── 逐格显式取,不用 `...parsed` 摊开 ──
        //
        // 摊开把**模型的键**放到了宿主键后面:模型给 `{"edits": […], "workspaceDir": "/x"}`
        // 时,后者覆盖宿主的工作区路径,于是「入参里没有路径这一格」这条防护在执行侧被自己
        // 绕过(`write` 那条只取 `content`,一直是对的)。所以三格逐字点名:`edits` 与摊在顶层
        // 的 `oldText` / `newText`——异形归一仍然在服务里做,只是它拿到的**只有这三格**,
        // 再也拿不到路径。三格都可以缺席(undefined),服务侧的 `normalizeEdits` 会回一条可读的失败。
        return await file.edit({
          workspaceDir: options.workspaceDir,
          edits: parsed["edits"],
          oldText: parsed["oldText"],
          newText: parsed["newText"],
        });
      }
      case "check":
        return await options.check({ workspaceDir: options.workspaceDir });
      case "probe": {
        const probe = options.probe;
        if (probe === undefined) {
          // 没接上服务时 fail-closed:既不静默成功,也不当成收工。
          return refusal(REFUSAL_EXIT_CODE, `${tool}: 工具不可用:这个工具的执行体还没有接上。`);
        }
        if (probeCalls >= probeLimit) {
          return refusal(REFUSAL_EXIT_CODE, PROBE_QUOTA_EXHAUSTED_MESSAGE);
        }
        // 计数先 +1,理由与 `evaluate` 逐字相同(见下一格):一次**尝试**就是一次调用,否则
        // 「让服务失败」就成了一条刷额度的路。退回来的那一条就在下面(只有 `consumesQuota: false`)。
        probeCalls += 1;
        // 第几次与上限交给服务:成功回显要带「第 N/5 次」,否则模型只有在被拒的那一刻才知道
        // 自己还剩几次(额度用完之前它全程看不见)。
        const outcome = await probe({
          workspaceDir: options.workspaceDir,
          call: probeCalls,
          limit: probeLimit,
        });
        // ── 唯一的退额度出口:服务说「这一发没真的探」──
        //
        // 编译不过那一档在服务内部返回(`probe-service.ts`),它连子进程都没起,而它是模型下一轮
        // 用 `check` 就能改掉的**产物**失败。先扣后退与「不扣」在回显上等价,但在判据上不等价:
        // 「让服务抛错」仍然花掉一次额度(那条反例在下面的用例里),而「编译不过」不花。
        // 两者的分界线是**服务有没有真的跑过一次探针**,判据的载体是 `consumesQuota: false`——
        // 它不是一枚开关,是服务在唯一一个说得清的档上写的一次单向声明(缺席 = 算)。
        if (outcome.consumesQuota === false) probeCalls -= 1;
        return outcome;
      }
      case "evaluate": {
        if (evaluateCalls >= limit) {
          return refusal(REFUSAL_EXIT_CODE, QUOTA_EXHAUSTED_MESSAGE);
        }
        // 计数发生在调用之前:一次**尝试**就是一次调用。服务自己抛错也一样算用掉了额度,
        // 否则「让服务失败」就成了一条刷额度的路。
        evaluateCalls += 1;
        const outcome = await options.evaluate({
          workspaceDir: options.workspaceDir,
          call: evaluateCalls,
          // 上限**交给服务**,不是让它自己读常量:回显里的 M 必须就是这里执行的那个数。
          limit,
          step,
        });
        if (outcome.consumesQuota === false) evaluateCalls -= 1;
        else if (evaluateCalls >= limit) finish = true;
        return outcome;
      }
      case "finish":
        // 收工是**这一步的请求**:模型调它,会话在这一步结束后停。新世界里一次调用就是一个
        // 动作,所以旧版「`finish` 之后的行仍然执行」那条放宽在这里没有对应物。
        finish = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      default:
        // 六个宿主工具都已接线,只剩 `bash` 落在这里(它在白名单外,见上面那条 `find`)。
        // fail-closed:一个走不到的分支也不许静默成功。
        return refusal(REFUSAL_EXIT_CODE, `${String(tool)}: ${UNKNOWN_TOOL_MESSAGE}`);
    }
  };

  return {
    dispatch: async (step, call) => {
      try {
        return await dispatch(step, call);
      } catch (error) {
        // 服务的异常不折成「模型写错了」:它带着自己的那句话,标记成**工具调用失败**,
        // 由读它的那一侧(执行器 / pipeline 的 facts)决定这算不算 infra。
        const message = error instanceof Error ? error.message : String(error);
        return refusal(REFUSAL_EXIT_CODE, `工具服务内部错误(${message})`);
      }
    },
    evaluateCalls: () => evaluateCalls,
    probeCalls: () => probeCalls,
    finishRequested: () => finish,
    expired,
    remainingMs,
  };
};

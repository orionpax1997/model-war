/**
 * `probe` 服务:把当前 `/workspace/script.ts` 拿去跑**完整计划的前 N 场**,回每一条预算轨的
 * 最坏占用读数——不是过/不过。
 *
 * ── 它解决的是哪一类失败(spec「第二个失败面」) ──
 *
 * `evaluate` 是二值的:**拦下**只说明"这份脚本跑不了",而为了得到这一句,一次真评测要跑
 * 74–79 s 并占掉三次配额里的**一次**。真档里 `minimax` 三把 `evaluate` 全花在同一件学不到新东西的
 * 事上(脚本打爆行动预算),三次 ≈ 284 s;而 `check`(tsc + 静态校验,~0.55 s)四次全绿、
 * 看不到任何运行期占用。所以模型手上缺的是一个**便宜且带信息量的自检**:21.6 s,回
 * "最坏那一 tick 用了 480/500(96%)"。
 *
 * ── 为什么它是"读数"而不是一个更便宜的判定 ──
 *
 * 前缀对真档那批预算触限的**漏检率**是这条判据的地基:二值判定在一部分情况下给的是假安心,而
 * "你只用了 24% / 你已贴边 96%"在任何结果下都成立。那两个例数(总例数 / 落在窗口外的例数)
 * 与来历只写在 `@model-war/schema` 的 `probe-limits.ts` 漏检率一段与它的两个常量(本节不复述,
 * 免得两份分叉)。三档文案(已经崩了 / 贴边 / 充裕)与那两句免责在
 * `apps/cli/src/trial/trial.ts` 的 `probeReportOf`。
 *
 * ── 它不占 `evaluate` 的额度,也不产出候选 ──
 *
 * 不写观测、不落候选快照、不碰 `evaluateCalls`。它有自己的计数器(`PROBE_CALL_LIMIT`,
 * 判据在 `dispatcher.ts`,计数在调用**之前** +1),否则一次探针就是一条免费无限循环的路。
 * 本服务只在一档上把那个计数**退掉**(编译不过,见下)。
 *
 * ── 三个拒绝都不白花模型的一次信息机会 ──
 *
 * 1. 没有 `/workspace/script.ts` → 不编译、不跑;
 * 2. 编译不过 → 不跑,回最前面的几条 tsc 诊断(先用 `check` 修掉),**并且这一发不占额度**;
 * 3. 子进程 infra(装载面坏了、网格起不来) → 抛出,由 dispatcher 折成一条 `isError` 结果,
 *    再往上一层的 pipeline 记 infra(候选不该为环境背账)。
 *
 * ── 为什么只有第 2 档退额度,第 1 / 3 档不退 ──
 *
 * 「退不退」的分界是**这一发有没有白烧掉一次真探针**,而判据的载体必须是模型改得动的东西:
 *
 * - 第 2 档是**产物不合格**:模型交上来的那一份编不出产物,服务连子进程都没起。模型下一轮
 *   用 `check` 就能把它改掉,所以烧掉 1/5 的额度只教会它「别再问」。s17 就是这么白烧的
 *   (编译不过的回执由服务内部给出,而 dispatcher 在服务之前就扣了额度)。
 * - 第 1 档与第 3 档**照旧算一次**:第 1 档是一次合法调用落在错误的状态上,第 3 档是基础设施
 *   坏了——后者的判据理由写在 `dispatcher.ts` 的 probe 那一格(让 infra 失败能换来免费额度,
 *   那条路本身就是新的刷法)。
 *
 * 这个决定只由本服务**说出来**(`ProbeOutcome.consumesQuota`),不自己动计数器:计数器是
 * dispatcher 的会话级状态,服务没有它(见下面「计数器不在这里」)。
 *
 * ── 计划从哪儿来:同一个惰性源 ──
 *
 * `deps.plan()` 与 `evaluate` 是**同一个闭包**(`pipeline.ts` 的 `planOf:` 只搬一次)。探针顺手
 * 把它取下来,于是"这张网格是什么"在**第一次 `evaluate` 之前**就被验证过一次:计划搬不出来时,
 * 模型在一次便宜的探针里就知道,而不是把一次 74 s 的评测赔进去。计划对象只用于取覆盖场数的
 * 上界,**不进子进程**(`--expected-plan` 那条比对是 `evaluate` 的判据,不是探针的)。
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  PROBE_MATCH_LIMIT,
  quotaLastChanceNote,
  type ToolOutcome,
  type TrialPlan,
} from "@model-war/schema";

import { SCRIPT_SOURCE_NAME } from "../../archive.js";
import { compileScript, type CompileResult } from "../../compile.js";
import type { TrialProbeScript } from "../../trial.js";
import {
  CHECK_DIAGNOSTIC_LIMIT,
  tscDiagnostics,
  WORKSPACE_SCRIPT_PATH,
  type CompileFn,
} from "./check-service.js";

/** 一次 `probe` 的入参。**没有步号**:探针不落任何带名字的证据,不需要"第几步"来命名。 */
export type ProbeRequest = {
  /** 这一步 bind 成 `/workspace` 的宿主目录:服务读的就是它里面的 `script.ts`。 */
  readonly workspaceDir: string;
  /**
   * 第几次探针(1 起,由 dispatcher 的计数器在调用**之前** +1 得到)与它的上限。
   *
   * 两个数服务自己**都用**:`turnNote`(两句拒绝文案的后缀「（这是第 N/M 次探针）」)就是用它
   * 拼的——一次**尝试**就是一次调用,模型只有在被拒的那一刻才看得见额度是不够的(R48)。
   * 成功那一路的「第 N/M 次探针」不在这里:那段文案住在 `apps/cli/src/trial/trial.ts`,
   * 这两个数沿 `deps.probe` 一并交过去,因为那个进程看不到本会话的历史。
   *
   * ⚠️ 编译不过那一档例外:`call` 收到的是「已经 +1 过的那个数」,而那一发**不算**额度——
   * 所以那一档的回显不能写「这是第 N/M 次探针」(否则说的是下一个数、而不是已用的那个),
   * 它写「第 N/M 次这一发不算,额度仍是 N-1/M」(见 `noChargeTurnNote`)。
   */
  readonly call: number;
  readonly limit: number;
};

/** `createProbeService` 的依赖。 */
export type ProbeServiceDeps = {
  /** 安装根(仓库根)。 */
  readonly root: string;
  /** 正在被生成的模型 slug(候选证据族落在 `archive/<slug>/` 下,探针的计划与它无关)。 */
  readonly model: string;
  /**
   * 本次会话那张网格的计划。**惰性**给,而且与 `evaluate` 是**同一份**(见文件头注):
   * 它只用来取"探针覆盖几场"的上界,不进子进程。
   */
  readonly plan: () => TrialPlan;
  /** 探针的执行缝:生产走 `runTrialProbeScript`(同一个试跑入口的 `--match-limit` 模式)。 */
  readonly probe: TrialProbeScript;
  readonly compile?: CompileFn;
  /** 编译失败时回多少条 tsc 诊断;缺省与 `check` 同档。 */
  readonly diagnosticLimit?: number;
};

/**
 * 一次 `probe` 的结论:协议回执 + 「这一发占不占额度」。
 *
 * `consumesQuota` 只在**一个**档上出现(`false` = 编译不过),缺席一律读作「占额度」。所以它
 * 不是一枚开关,而是一条单向的声明:服务说得出「为什么这一发不值一次额度」时才写它。
 *
 * 为什么由服务**说**、而由 dispatcher **做**:计数器是会话级状态,只住在 dispatcher
 * (见下「计数器不在这里」);服务只回答「这一发有没有真的花掉一次探针」。两件事各有一个人。
 */
export type ProbeOutcome = ToolOutcome & {
  /** `false` = 这一次不算额度(dispatcher 把已经加上去的那一次退回来)。缺席 = 算。 */
  readonly consumesQuota?: boolean;
};

/** 服务形态:给 dispatcher 调的那一个函数。 */
export type ProbeService = (request: ProbeRequest) => Promise<ProbeOutcome>;

/**
 * 造一个 `probe` 服务。
 *
 * 计数器**不在这里**:「本会话已用几次」归 dispatcher(会话级状态,一次会话一份实例)。
 * 这里只负责"探这一次"——它也因此没有可被第二次调用影响的内部状态。
 */
export const createProbeService = (deps: ProbeServiceDeps): ProbeService => {
  const compile = deps.compile ?? compileScript;
  const limit = deps.diagnosticLimit ?? CHECK_DIAGNOSTIC_LIMIT;

  return async (request: ProbeRequest): Promise<ProbeOutcome> => {
    // 两次拒绝也带「第 N/M 次」:一次**尝试**就是一次调用(dispatcher 的计数在调用之前),
    // 而 R48 那个症状是「还剩一次额度却不再用」——它看的是**每一次**回显,不只是成功的那次。
    // 与 `evaluate` 的每一档同口径(那里四个拒绝档都带)。
    //
    // 只剩最后一次时改口成祈使(「现在不用就作废」):这句话的真源在 `@model-war/schema` 的
    // `quota-note.ts`——成功那一档的同一句跑在 `apps/cli` 的子进程里,两处读同一份。
    const lastChance = quotaLastChanceNote(request.call, request.limit);
    const turnNote =
      `（这是第 ${String(request.call)}/${String(request.limit)} 次探针` +
      `${lastChance === "" ? "" : `：${lastChance}`}）`;
    let source: string;
    try {
      source = readFileSync(join(request.workspaceDir, SCRIPT_SOURCE_NAME), "utf8");
    } catch {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `probe:${WORKSPACE_SCRIPT_PATH} 不存在:先把脚本写到那里再探${turnNote}。\n`,
      };
    }

    const stagingDir = mkdtempSync(join(tmpdir(), "model-war-probe-"));
    try {
      const compiled: CompileResult = compile({
        root: deps.root,
        stagingDir,
        source,
      });
      if (!compiled.ok) {
        const entries = tscDiagnostics(compiled.diagnostics).slice(0, limit);
        // 编译不过那一档的「第 N/M 次」要换个写法:dispatcher 把这一发的计数退回去了,再说
        // "这是第 3/5 次探针"就是假话——模型下一轮真探的时候仍然是第 3 次。
        //
        // 临期那句也要按**退过之后**的那个数算(`call - 1`):这一发不花额度,所以「还剩几次」
        // 是 `limit - (call - 1)`。拿退之前那个数去问会多报一格——在只剩最后一次时它会把
        // 「额度只剩最后一次机会」说成「这是最后一次机会」,而模型其实还能再探一次。
        const noChargeLastChance = quotaLastChanceNote(request.call - 1, request.limit);
        const noChargeTurnNote =
          `（第 ${String(request.call)}/${String(request.limit)} 次这一发不算:额度仍是` +
          ` ${String(request.call - 1)}/${String(request.limit)} 次已用` +
          `${noChargeLastChance === "" ? "" : `;${noChargeLastChance}`}）`;
        // 编译不过是**模型能自己修掉的产物失败**,而这一发连子进程都没起:它不该烧掉 1/5 的
        // 额度(s17 就是这么白烧的)。所以回一条「本次不扣额度」的声明,由 dispatcher 把计数
        // 退回去——`consumesQuota: false` 是本文件唯一一处写它,别处都读作「算」。
        return {
          exitCode: 1,
          stdout: "",
          stderr: [
            `probe:提交的脚本编译不过,这一次不探(先用 check 修掉)${noChargeTurnNote}:`,
            ...entries,
          ].join("\n"),
          consumesQuota: false,
        };
      }

      // 计划与 evaluate 同一个惰性源:探针先把它取一次(见文件头注《计划从哪儿来》)。
      const plan = deps.plan();
      const matchLimit = Math.min(PROBE_MATCH_LIMIT, plan.matches.length);
      const result = await deps.probe({
        root: deps.root,
        model: deps.model,
        artifactPath: compiled.jsPath,
        matchLimit,
        // 「第 N/M 次」随这一次读数一起交回:额度用完之前模型全程看不见自己还剩几次。
        call: request.call,
        limit: request.limit,
      });

      // 退出码原样留着:0 = 前 N 场没崩,1 = 已经崩了。**都不是 `isError`**——它是一次
      // 被受理并跑完的工具调用,读数好坏是 `stdout` 里那段文案的事。
      return {
        exitCode: result.passed ? 0 : 1,
        stdout: result.stdout,
        stderr: "",
      };
    } finally {
      // 编译产物只在这一次调用里活着:探针不产出候选,没有要留下的产物字节。
      rmSync(stagingDir, { recursive: true, force: true });
    }
  };
};

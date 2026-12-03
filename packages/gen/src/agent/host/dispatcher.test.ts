/**
 * dispatcher:工具调用的受理端。这一处断言的是**判据**,不是实现。
 *
 * 五类判据,每类都有一个「不成立就等于没有」的反面:
 * 1. **白名单**——名单外的工具名一次执行都不许发生,而且被拒的那一次不落进 `finish`;
 * 2. **配额**——第 4 次 `evaluate` 被拒,且执行函数调用次数停在 3(不是「拒了但先跑完了」);
 * 3. **会话墙钟**——到点即拒,连执行都不开始;
 * 4. **参数面**——四个不收参数的工具收到参数就是被拒,不执行、不吃配额;
 * 5. **失败是 `isError`,不是伪造退出码**——拒绝与「命令跑了但非零退出」在这里分开。
 *
 * 还有一条不属于判据但会让整条分派静默失效:应答函数**永远不能抛**。异常折成一条
 * `isError: true` 的结果,带着它自己的那句话;抛出去会让执行器把「服务坏了」记成「模型这一步
 * 挂了」,而两者的处方完全不同。
 *
 * ── 为什么这里没有「沙箱伪造不出响应」那一组 ──
 *
 * 那一组测的是 fd 3 通道的信任方向:沙箱侧往通道里写「响应形状」的字节,宿主只当它是请求。
 * 通道已删除(票 03),模型手上没有那条 fd,也没有往宿主的请求里塞字节的路——它只能发一次
 * 结构化的工具调用。判据的对象不存在了,用例随之消失,而不是「少测了」。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { PROBE_CALL_LIMIT } from "@model-war/schema";

import { SCRIPT_SOURCE_NAME } from "../../archive.js";
import { harnessManifest } from "../identity.js";
import { HOST_SERVICE_TOOLS, type ToolCall } from "../tools.js";
import type { CheckService } from "./check-service.js";
import {
  createSessionTools,
  PROBE_QUOTA_EXHAUSTED_MESSAGE,
  PROTOCOL_EXIT_CODE,
  QUOTA_EXHAUSTED_MESSAGE,
  REFUSAL_EXIT_CODE,
  SESSION_EXPIRED_MESSAGE,
  TOOL_USAGE,
  UNKNOWN_TOOL_MESSAGE,
  type SessionTools,
} from "./dispatcher.js";
import type { EvaluateService } from "./evaluate-service.js";
import type { ProbeService } from "./probe-service.js";

type Recorder = {
  calls: number;
  requests: Array<{
    workspaceDir: string;
    call?: number;
    limit?: number;
    step?: number;
  }>;
};

const recorder = (): Recorder => ({ calls: 0, requests: [] });

const okCheck =
  (rec: Recorder): CheckService =>
  async (request) => {
    rec.calls += 1;
    rec.requests.push({ workspaceDir: request.workspaceDir });
    return { exitCode: 0, stdout: "类型检查通过(tsc 7.0.2)。\n", stderr: "" };
  };

const okEvaluate =
  (rec: Recorder): EvaluateService =>
  async (request) => {
    rec.calls += 1;
    rec.requests.push({
      workspaceDir: request.workspaceDir,
      call: request.call,
      limit: request.limit,
      step: request.step,
    });
    return {
      exitCode: 0,
      // 桩只搬一段形状真实的 stdout：真文案归 `evaluate-service.test.ts` 与
      // `evaluate-declaration.test.ts`（这里钉的是分派判据，不是文案）。
      stdout:
        "evaluate:本次总分 48（名次积分平均 1.50，按 32 场计，第 1/3 次）；预算未触限（32/32 场）\n",
      stderr: "",
    };
  };

/** 探针服务的桩：记调用次数，回一段三档文案里的"充裕"（形状与真服务一致）。 */
const okProbe =
  (rec: Recorder): ProbeService =>
  async (request) => {
    rec.calls += 1;
    rec.requests.push({
      workspaceDir: request.workspaceDir,
      call: request.call,
      limit: request.limit,
    });
    return {
      exitCode: 0,
      stdout:
        "probe：前 8 场跑完（第 1/5 次探针）。最坏读数：事件 120/500（上限的 24%，未越线）。\n",
      stderr: "",
    };
  };

/** 一次工具调用。四个不收参数的工具都用空对象——与动作层放行的形状一致。 */
const callOf = (name: string, argumentsJson = "{}"): ToolCall => ({
  name,
  argumentsJson,
});

/**
 * 一次分派。步号默认 1:本文件绝大多数判据(白名单、配额、墙钟、参数面)与步号无关,
 * 要步号的用例显式给第二参。
 */
const ask = (tools: SessionTools, call: ToolCall, step = 1) => tools.dispatch(step, call);

/**
 * 一个会话工具面。
 *
 * `remainingWallClockMs` 是**会话墙钟的剩余量**——宿主的到点判据与 loop 的读数读的就是它。
 * 大多数用例给一段恒定的宽裕值;要判边界的用例注入一个可变闭包,于是「还剩 100 ms」与
 * 「已经到点」是同一个会话的两个时刻,而不是两场会话。
 */
const session = (
  options: {
    readonly check?: CheckService;
    readonly evaluate?: EvaluateService;
    readonly probe?: ProbeService;
    readonly remainingWallClockMs?: () => number;
    readonly evaluateLimit?: number;
    readonly probeLimit?: number;
    /** 写通路的落点在它下面:要给真文件时就传一个真目录。 */
    readonly workspaceDir?: string;
  } = {},
) => {
  const check = recorder();
  const evaluate = recorder();
  const probe = recorder();
  const tools = createSessionTools({
    workspaceDir: options.workspaceDir ?? "/tmp/ws",
    remainingWallClockMs: options.remainingWallClockMs ?? (() => 1_000_000),
    check: options.check ?? okCheck(check),
    evaluate: options.evaluate ?? okEvaluate(evaluate),
    probe: options.probe ?? okProbe(probe),
    ...(options.evaluateLimit === undefined ? {} : { evaluateLimit: options.evaluateLimit }),
    ...(options.probeLimit === undefined ? {} : { probeLimit: options.probeLimit }),
  });
  return { tools, check, evaluate, probe };
};

describe("参数:不接受,也不吃配额", () => {
  it("`evaluate` 带参数只回用法:不执行、不扣额度、标成 isError", async () => {
    // 真会话里这样白花过一次 91 秒与一次额度(`archive/mimo-v2.6-flash/2026-11-18T08-12-18-087Z`
    // 第 8 步:`/bin/evaluate --help` 被当成一次真评测跑了一整张网格)。
    const { tools, evaluate } = session();
    const outcome = await ask(tools, callOf("evaluate", '{"args":["--help"]}'));
    expect(outcome.exitCode).toBe(PROTOCOL_EXIT_CODE);
    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("用法:evaluate");
    expect(outcome.stderr).toContain("不接受参数");
    expect(evaluate.calls).toBe(0);
    expect(tools.evaluateCalls()).toBe(0);
  });

  it("`probe` 带参数也只回用法:不执行、不扣探针额度、标成 isError", async () => {
    const { tools, probe } = session();
    const outcome = await ask(tools, callOf("probe", '{"matchLimit":4}'));
    expect(outcome.exitCode).toBe(PROTOCOL_EXIT_CODE);
    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("用法:probe");
    expect(outcome.stderr).toContain("不接受参数");
    expect(probe.calls).toBe(0);
    expect(tools.probeCalls()).toBe(0);
  });

  it("`check` 侧同理:参数被拒,执行函数零调用", async () => {
    const { tools, check } = session();
    const outcome = await ask(tools, callOf("check", '{"args":["-x"]}'));
    expect(outcome.exitCode).toBe(PROTOCOL_EXIT_CODE);
    expect(outcome.stderr).toContain("用法:check");
    expect(check.calls).toBe(0);
  });

  it("`finish` 带参数也被拒:它不置位、不吃任何东西", async () => {
    const { tools } = session();
    const outcome = await ask(tools, callOf("finish", '{"extra":1}'));
    expect(outcome.exitCode).toBe(PROTOCOL_EXIT_CODE);
    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("不接受参数");
    // 被拒的收工不是收工。
    expect(tools.finishRequested()).toBe(false);
  });

  it("空串与 `{}` 都算「没带参数」:一条合法调用不会被拒", async () => {
    const { tools, check } = session();
    expect((await ask(tools, callOf("check", ""))).exitCode).toBe(0);
    expect((await ask(tools, callOf("check", "{}"))).exitCode).toBe(0);
    expect(check.calls).toBe(2);
  });

  it("被拒的参数不占额度:三次带参数的 `evaluate` 之后真评测仍能用满三次", async () => {
    const { tools, evaluate } = session();
    for (let index = 0; index < 3; index += 1) {
      await ask(tools, callOf("evaluate", '{"args":["--help"]}'));
    }
    expect(tools.evaluateCalls()).toBe(0);
    for (let index = 0; index < 3; index += 1) {
      expect((await ask(tools, callOf("evaluate"))).exitCode).toBe(0);
    }
    expect(tools.evaluateCalls()).toBe(3);
    expect(evaluate.calls).toBe(3);
  });
});

describe("步号:随调用绑进来,不经过会话级槽位", () => {
  it("第 7 步调 evaluate,服务收到的 `step` 就是 7", async () => {
    // 候选证据族的名字是 `observed-<runId>-round-<步>`。它以前从「当前步」那个槽里读,
    // 正确性靠「先写进去、执行完再取走」的时序——错位时证据会挂到另一步上,而读侧看不出来。
    const { tools, evaluate } = session();
    await ask(tools, callOf("evaluate"), 7);
    // 上限也随调用交进来:服务印出的 M 必须是 dispatcher 执行的那个数(注入别的数时不能印 3)。
    expect(evaluate.requests[0]).toEqual({
      workspaceDir: "/tmp/ws",
      call: 1,
      limit: 3,
      step: 7,
    });
  });
});

describe("配额与身份清单同源", () => {
  it("第 N+1 次被拒的那个 N,就是 manifest 里记的数", async () => {
    // 「digest 里的配额」与「dispatcher 实际执行的配额」必须是同一件事:两处各写一个 3 时,
    // 档案里说三次、实际能调四次这种漂移在读侧根本看不出来。判据走行为,不走常量比较。
    const { tools } = session();
    const quota = harnessManifest().quotas.evaluate;
    for (let index = 0; index < quota; index += 1) {
      expect((await ask(tools, callOf("evaluate"))).exitCode).toBe(0);
    }
    const refused = await ask(tools, callOf("evaluate"));
    expect(refused.exitCode).toBe(REFUSAL_EXIT_CODE);
    expect(refused.isError).toBe(true);
    expect(refused.stderr).toContain("评测额度已用完");
    expect(tools.evaluateCalls()).toBe(quota);
  });
});

describe("白名单", () => {
  it("宿主工具名单就是声明减 `bash`:六个,`write` / `edit` 也在里面", () => {
    // 名单是**派生**的(`HOST_SERVICE_TOOLS`),这一条钉的是它的宽度:名单宽一位而
    // `switch` 没有对应分支,那个工具会在执行时落进 `default` 的 fail-closed 拒绝——
    // 「声明了但宿主没实现」。反过来 `switch` 多一档而名单少一位则是「实现了但没声明」。
    // 两个方向都由这一条与它下面的行为用例一起钉住。
    expect(HOST_SERVICE_TOOLS).toEqual(["write", "edit", "check", "probe", "evaluate", "finish"]);
    expect(HOST_SERVICE_TOOLS).toHaveLength(6);
    // `bash` 不在名单里:它由 loop 交给沙箱执行,不经宿主分派。
    expect(HOST_SERVICE_TOOLS).not.toContain("bash");
  });

  it("名单外的工具名被拒,两个执行函数零调用,而且不落进 `finish`", async () => {
    const { tools, check, evaluate } = session();
    const outcome = await ask(tools, callOf("rm", '{"args":["-rf","/"]}'));
    expect(outcome.exitCode).toBe(REFUSAL_EXIT_CODE);
    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("白名单");
    expect(outcome.stderr).toContain(UNKNOWN_TOOL_MESSAGE.trim());
    expect(check.calls).toBe(0);
    expect(evaluate.calls).toBe(0);
    expect(tools.finishRequested()).toBe(false);
  });

  it("`bash` 也进不来:它由 loop 交给沙箱,不经宿主分派", async () => {
    const { tools } = session();
    const outcome = await ask(tools, callOf("bash", '{"command":"ls"}'));
    expect(outcome.exitCode).toBe(REFUSAL_EXIT_CODE);
    expect(outcome.isError).toBe(true);
  });

  it("`probe` 没接上执行体时 fail-closed 拒掉,不冒充 `finish`(跨包那条桥的形状)", async () => {
    // 跨包的字面量桥(`packages/tools/src/sandbox-rootfs/executor-bridge.ts`)造工具面时不传
    // `probe`。那条路上它必须**被拒**而不是被当成收工——静默收工看起来完全正常,而模型
    // 那一步其实什么都没做。
    const bare = createSessionTools({
      workspaceDir: "/tmp/ws",
      remainingWallClockMs: () => 1_000_000,
      check: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      evaluate: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    const outcome = await ask(bare, callOf("probe"));
    expect(outcome.exitCode).toBe(REFUSAL_EXIT_CODE);
    expect(outcome.isError).toBe(true);
    expect(bare.finishRequested()).toBe(false);
    // 被拒的那一次不是一次调用:计数不涨。
    expect(bare.probeCalls()).toBe(0);
  });

  it("`check` 没有配额:连叫五次五次都真跑,而且都不是 `isError`", async () => {
    const { tools, check } = session();
    for (let i = 0; i < 5; i += 1) {
      const outcome = await ask(tools, callOf("check"));
      expect(outcome.exitCode).toBe(0);
      expect(outcome.isError).toBeUndefined();
    }
    expect(check.calls).toBe(5);
  });
});

describe("evaluate 的会话级配额", () => {
  it("第 4 次被拒:isError、零执行,而且执行函数调用次数停在 3", async () => {
    const { tools, evaluate } = session();
    for (let i = 0; i < 3; i += 1) {
      expect((await ask(tools, callOf("evaluate"))).exitCode).toBe(0);
    }
    const before = evaluate.calls;
    const refused = await ask(tools, callOf("evaluate"));
    expect(refused.exitCode).toBe(REFUSAL_EXIT_CODE);
    expect(refused.isError).toBe(true);
    expect(refused.stderr).toContain("额度已用完");
    expect(refused.stdout).toBe("");
    expect(refused.result).toBeUndefined();
    // 这是本票最重要的一条断言:不是「拒了但仍然跑了一次」——被拒那一次的执行函数调用数就是 0。
    expect(evaluate.calls - before).toBe(0);
    expect(evaluate.calls).toBe(3);
    expect(tools.evaluateCalls()).toBe(3);
  });

  it("配额用完之后再碰一次也不会让计数涨上去(拒绝不消耗额度)", async () => {
    const { tools } = session();
    for (let i = 0; i < 5; i += 1) await ask(tools, callOf("evaluate"));
    expect(tools.evaluateCalls()).toBe(3);
  });

  it("第几次调用作为入参交给服务(观测文件按它命名)", async () => {
    const { tools, evaluate } = session();
    await ask(tools, callOf("evaluate"));
    await ask(tools, callOf("evaluate"));
    expect(evaluate.requests.map((request) => request.call)).toEqual([1, 2]);
  });

  it("服务抛错的那一次也算用掉了额度:否则「让服务失败」就是刷额度的路", async () => {
    // ⚠️ 这条反例是**判据本身**,不是实现细节:计数发生在 `await evaluate(...)` 之前,
    // 所以「让服务抛错」换不来一次免费额度。挪动那一行就会让这条用例红。
    const failing: EvaluateService = async () => {
      throw new Error("网格起不来");
    };
    const { tools } = session({ evaluate: failing });
    const outcome = await ask(tools, callOf("evaluate"));
    expect(outcome.exitCode).toBe(REFUSAL_EXIT_CODE);
    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("网格起不来");
    expect(tools.evaluateCalls()).toBe(1);
  });

  it("配额是每个会话一份,不是模块级全局", async () => {
    const first = session();
    const second = session();
    for (let i = 0; i < 3; i += 1) await ask(first.tools, callOf("evaluate"));
    expect((await ask(first.tools, callOf("evaluate"))).exitCode).toBe(REFUSAL_EXIT_CODE);
    // 第二个会话从零开始:计数不在模块上。
    expect((await ask(second.tools, callOf("evaluate"))).exitCode).toBe(0);
    expect(second.evaluate.calls).toBe(1);
  });
});

describe("会话墙钟", () => {
  it("到点即拒:六个工具都零执行,`evaluate` 的计数也不消耗,`finish` 也不置位", async () => {
    const { tools, check, evaluate, probe } = session({ remainingWallClockMs: () => 0 });
    expect(tools.expired()).toBe(true);
    expect(tools.remainingMs()).toBe(0);
    // 六个宿主工具一个都不例外:`write` / `edit` 也在这里,尽管它们只动宿主的工作区文件——
    // 一个已经没时间继续的会话不该还在写盘。
    for (const tool of ["write", "edit", "check", "probe", "evaluate", "finish"]) {
      const outcome = await ask(tools, callOf(tool));
      expect(outcome.exitCode).toBe(REFUSAL_EXIT_CODE);
      expect(outcome.isError).toBe(true);
      expect(outcome.stderr).toContain(SESSION_EXPIRED_MESSAGE.trim());
    }
    expect(check.calls).toBe(0);
    expect(evaluate.calls).toBe(0);
    expect(probe.calls).toBe(0);
    expect(tools.evaluateCalls()).toBe(0);
    expect(tools.probeCalls()).toBe(0);
    // 到点的会话里调 `finish` 不是收工:它没被受理。
    expect(tools.finishRequested()).toBe(false);
  });

  it("到点之前照跑;跨过那一刻之后当场转拒", async () => {
    let remaining = 100;
    const { tools, check } = session({ remainingWallClockMs: () => remaining });
    expect(tools.remainingMs()).toBe(100);
    expect(tools.expired()).toBe(false);
    expect((await ask(tools, callOf("check"))).exitCode).toBe(0);
    remaining = 0;
    const refused = await ask(tools, callOf("check"));
    expect(refused.exitCode).toBe(REFUSAL_EXIT_CODE);
    expect(refused.isError).toBe(true);
    expect(check.calls).toBe(1);
  });
});

describe("finish 与异常", () => {
  it("`finish` 是合法调用,什么也不执行,并让会话记下它被受理过", async () => {
    const { tools, check, evaluate } = session();
    expect(tools.finishRequested()).toBe(false);
    const outcome = await ask(tools, callOf("finish"));
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe("");
    expect(outcome.isError).toBeUndefined();
    expect(tools.finishRequested()).toBe(true);
    expect(check.calls).toBe(0);
    expect(evaluate.calls).toBe(0);
  });

  it("服务抛错被折成一条 isError 结果,分派函数自己不抛", async () => {
    const failing: CheckService = async () => {
      throw new Error("tsc 起不来");
    };
    const { tools } = session({ check: failing });
    const outcome = await ask(tools, callOf("check"));
    expect(outcome.exitCode).toBe(REFUSAL_EXIT_CODE);
    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("tsc 起不来");
  });

  it("拒绝文案就是送给模型的那一句:`stderr` 以换行收尾,`stdout` 为空", async () => {
    // 这一条钉的是「载体换了、字没换」:旧世界把它塞进一条伪造的命令 stderr,新世界它是一条
    // 被拒的工具调用输出——模型读到的两路文本仍是同一份(观测渲染按这两格走)。
    const { tools } = session();
    const outcome = await ask(tools, callOf("evaluate", '{"x":1}'));
    expect(outcome.stdout).toBe("");
    expect(outcome.stderr.endsWith("\n")).toBe(true);
    expect(outcome.stderr).toContain("evaluate");
  });

  it("配额拒绝的文案与导出常量逐字相同(它是给模型读的,不许在别处另写一份)", async () => {
    const { tools } = session();
    for (let i = 0; i < 3; i += 1) await ask(tools, callOf("evaluate"));
    expect((await ask(tools, callOf("evaluate"))).stderr).toBe(`${QUOTA_EXHAUSTED_MESSAGE}\n`);
  });
});

// ── probe 的额度与「互不侵占」(票 08 判据 4) ─────────────────────────────────
//
// 两条额度各记各的:探针不产出候选、不占 `evaluate` 那三次里的任何一次,反之亦然。
// 计数同样发生在调用**之前**(理由与 evaluate 逐字相同)。

describe("probe 的会话级配额", () => {
  // 身份清单的 `quotas.probe` 那格归票 06(`harnessManifest()` 的形状与 `HARNESS_DIGEST` 是
  // 入库常量,本票不动它)。所以这里判的是**dispatcher 执行的那个常量**本身:两处不许各写一个数。
  it("第 N+1 次被拒的那个 N 就是 PROBE_CALL_LIMIT(执行的那个数)", async () => {
    const { tools, probe } = session();
    const quota = PROBE_CALL_LIMIT;
    for (let index = 0; index < quota; index += 1) {
      expect((await ask(tools, callOf("probe"))).exitCode).toBe(0);
    }
    const refused = await ask(tools, callOf("probe"));
    expect(refused.exitCode).toBe(REFUSAL_EXIT_CODE);
    expect(refused.isError).toBe(true);
    expect(refused.stderr).toContain("探针额度已用完");
    expect(tools.probeCalls()).toBe(quota);
    // 被拒的那一次执行函数零调用。
    expect(probe.calls).toBe(quota);
  });

  it("每一次 probe 都把「第几次」与上限交给服务:模型不必等到被拒才知道剩几次", async () => {
    // 额度只在用完那一刻才可见，是 R48 的一个侧面：剩一次时模型不知道自己还剩一次。
    // 计数在调用**之前**做，所以第一次送下去的就是 1，第五次是 5。
    const { tools, probe } = session();
    for (let index = 0; index < PROBE_CALL_LIMIT; index += 1) {
      expect((await ask(tools, callOf("probe"))).exitCode).toBe(0);
    }
    expect(probe.requests.map((request) => request.call)).toEqual([1, 2, 3, 4, 5]);
    expect(probe.requests.map((request) => request.limit)).toEqual(
      Array.from({ length: PROBE_CALL_LIMIT }, () => PROBE_CALL_LIMIT),
    );
  });

  it("第 6 次 probe 被拒且**服务未被调用**(不是「拒了但先跑完了」)", async () => {
    const { tools, probe } = session();
    for (let index = 0; index < 5; index += 1) {
      expect((await ask(tools, callOf("probe"))).exitCode).toBe(0);
    }
    const before = probe.calls;
    const refused = await ask(tools, callOf("probe"));
    expect(refused.exitCode).toBe(REFUSAL_EXIT_CODE);
    expect(refused.isError).toBe(true);
    expect(refused.stdout).toBe("");
    expect(probe.calls - before).toBe(0);
    expect(tools.probeCalls()).toBe(5);
    // 文案与导出的常量逐字相同(它是给模型读的,不许在别处另写一份)。
    expect(refused.stderr).toBe(`${PROBE_QUOTA_EXHAUSTED_MESSAGE}\n`);
  });

  it("连续 5 次 probe 之后 evaluateCalls 仍是 0(互不侵占", async () => {
    const { tools, evaluate } = session();
    for (let index = 0; index < 5; index += 1) await ask(tools, callOf("probe"));
    expect(tools.probeCalls()).toBe(5);
    expect(tools.evaluateCalls()).toBe(0);
    expect(evaluate.calls).toBe(0);
    // 三次真评测照样可用满。
    for (let index = 0; index < 3; index += 1) {
      expect((await ask(tools, callOf("evaluate"))).exitCode).toBe(0);
    }
    expect(tools.evaluateCalls()).toBe(3);
  });

  it("连续 3 次 evaluate 之后 probeCalls 仍是 0(反方向同样不侵占)", async () => {
    const { tools } = session();
    for (let index = 0; index < 3; index += 1) await ask(tools, callOf("evaluate"));
    expect(tools.evaluateCalls()).toBe(3);
    expect(tools.probeCalls()).toBe(0);
    for (let index = 0; index < 5; index += 1) {
      expect((await ask(tools, callOf("probe"))).exitCode).toBe(0);
    }
    expect(tools.probeCalls()).toBe(5);
  });

  it("服务抛错的那一次也算用掉了探针额度", async () => {
    // ⚠️ 这条反例是**判据本身**,不是实现细节:计数发生在 `await probe(...)` 之前,
    // 所以「让服务抛错」换不来一次免费额度。它与下面「编译不过不扣额度」共享同一道分界:
    // 退额度只给**服务自己说出「这一发没真的探」**的那一档(`consumesQuota: false`),
    // 而抛错的服务根本没机会说——它会直接上到 dispatcher 的 catch。
    const failing: ProbeService = async () => {
      throw new Error("网格起不来");
    };
    const { tools } = session({ probe: failing });
    const outcome = await ask(tools, callOf("probe"));
    expect(outcome.exitCode).toBe(REFUSAL_EXIT_CODE);
    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("网格起不来");
    expect(tools.probeCalls()).toBe(1);
  });

  /**
   * s17:一次**编译不过**的 probe 之后,额度读数仍是「第 1/5 次」。
   *
   * ── 这一条与上一条的分界是什么 ──
   *
   * 上一条是**基础设施异常**(服务抛错):它必须继续花掉额度,否则「让服务失败」就是一条
   * 刷额度的路(`dispatcher.ts` 那格注释的理由)。这一条是**模型能自己修的产物失败**:
   * 服务连子进程都没起就回了「编译不过」,额度不应该被它烧掉。
   *
   * ── 判据为什么落在「额度读数」而不是内部计数器 ──
   *
   * 模型能看见的只有两个数:`probeCalls()` 这个读数(它下一轮真探时收到的「第 N/5 次」)与
   * 回执里的那句话。所以断言这两处:编译不过之后下一发真探仍然是 1,而不是 2。
   */
  it("一次编译不过的 probe 不扣额度:下一发真探仍是第 1/5 次(s17)", async () => {
    const rec = recorder();
    const ok = okProbe(rec);
    // 第一发编译不过(服务自己声明「这一发没真的探」),之后的照旧。
    let first = true;
    const probe: ProbeService = async (request) => {
      if (!first) return await ok(request);
      first = false;
      rec.calls += 1;
      rec.requests.push({ workspaceDir: request.workspaceDir, call: request.call });
      return {
        exitCode: 1,
        stdout: "",
        stderr: "probe:提交的脚本编译不过,这一次不探;这一发不算。\n",
        consumesQuota: false,
      };
    };
    const { tools } = session({ probe });

    expect((await ask(tools, callOf("probe"))).exitCode).toBe(1);
    // 额度读数没动:编译不过那一次不算一次探针。
    expect(tools.probeCalls()).toBe(0);

    // 下一发真探拿到的是 1/5,不是 2/5——这就是模型读到的那一格。
    expect((await ask(tools, callOf("probe"))).exitCode).toBe(0);
    expect(rec.requests.map((request) => request.call)).toEqual([1, 1]);
    expect(tools.probeCalls()).toBe(1);
  });

  it("编译不过不扣额度不会成为刷额度的路:连 6 发都编译不过之后额度的仍未消耗", async () => {
    // 反方向:退额度只退**那一次真的没探的那一发**。编译不过本身确实什么也没跑(0.5s 的 tsc),
    // 所以连着六发都是它时额度一格没动是**对的**——它不是一条能吃时间的路(探针 21.6 s 发生在
    // 后面那一半,而那一半没跑),下面的断言同时钉住「服务确实被叫了 6 次」:不是「被拒 5 次之后
    // 第 6 次没执行」那种假绿。
    const rec = recorder();
    const compileFails: ProbeService = async (request) => {
      rec.calls += 1;
      rec.requests.push({ workspaceDir: request.workspaceDir, call: request.call });
      return {
        exitCode: 1,
        stdout: "",
        stderr: "probe:提交的脚本编译不过,这一次不探。\n",
        consumesQuota: false,
      };
    };
    const { tools } = session({ probe: compileFails });
    for (let index = 0; index < PROBE_CALL_LIMIT + 1; index += 1) {
      // 每一次都被受理、都真的叫了服务(回 exitCode 1 而不是额度用完的 isError 拒绝)。
      const outcome = await ask(tools, callOf("probe"));
      expect(outcome.isError).toBeUndefined();
    }
    // 服务被叫了 6 次,而每一次拿到的都是同一个「第 1/5 次」。
    expect(rec.calls).toBe(PROBE_CALL_LIMIT + 1);
    expect(new Set(rec.requests.map((request) => request.call))).toEqual(new Set([1]));
    expect(tools.probeCalls()).toBe(0);
  });
});

// ── write / edit:两条写通路也在分派里,而且不是被兜底吞掉的 ─────────────────────
//
// 这一组的夹具**不注入假实现**:工作区是真的临时目录,服务是真的 `file-service`
// (`SessionToolsOptions.file` 的缺省值)。理由:`write` / `edit` 能不能执行,断言的对象是
// 「文件里落了什么字节 + 回给模型哪句话」,而假实现只能证明「我们调了那个函数」——那是实现细节。
//
// 这一组同时钉另一件事:两个名字在 `switch` 里是**显式分支**,不是「不是 bash 就去宿主」那种兜底。
// 兜底的特征是「删掉分支也照样绿」——这里的每条用例都会在删掉对应 `case` 之后变红。

const scratch = mkdtempSync(join(tmpdir(), "modelwar-dispatcher-file-"));

afterAll(() => rmSync(scratch, { force: true, recursive: true }));

/** 一个真工作区:里面**没有** `script.ts`(要给「文件不存在」的用例留出这个状态)。 */
const workspaceOf = (name: string): string => mkdtempSync(join(scratch, `${name}-`));

const scriptOf = (workspaceDir: string): string => join(workspaceDir, SCRIPT_SOURCE_NAME);

/** 一次带真参数的调用:参数原文逐字给,分派侧自己解析(与渠道给的一模一样)。 */
const writeCall = (content: string): ToolCall => ({
  name: "write",
  argumentsJson: JSON.stringify({ content }),
});

const editCall = (...blocks: readonly { oldText: string; newText: string }[]): ToolCall => ({
  name: "edit",
  argumentsJson: JSON.stringify({ edits: blocks }),
});

describe("write / edit:写通路归宿主,落点在 workspaceDir/script.ts", () => {
  it("`write` 整份覆盖:文件里就是那些字节,回显带 (N chars, M lines)", async () => {
    const workspaceDir = workspaceOf("write-ok");
    const { tools } = session({ workspaceDir });
    const content = "export const tick = () => {};\n";
    const outcome = await ask(tools, writeCall(content));
    expect(outcome.exitCode).toBe(0);
    expect(outcome.isError).toBeUndefined();
    // 逐字落盘:`content` 是唯一真源,不重编码、不加尾巴。
    expect(readFileSync(scriptOf(workspaceDir), "utf8")).toBe(content);
    // 回显的读数让模型不必回头 `wc`(`M` 按 `split("\n")` 数,末尾换行多算一行)。
    expect(outcome.stdout).toContain("Successfully wrote");
    expect(outcome.stdout).toContain(`(${String(content.length)} chars, 2 lines)`);
  });

  it("`edit` 在 `write` 落下的字节上改一处:同一份快照全命中,回显带块数", async () => {
    const workspaceDir = workspaceOf("edit-ok");
    const { tools } = session({ workspaceDir });
    await ask(tools, writeCall("const a = 1;\nconst b = 2;\n"));
    const outcome = await ask(
      tools,
      editCall({ oldText: "const b = 2;", newText: "const b = 20;" }),
    );
    expect(outcome.exitCode).toBe(0);
    expect(outcome.isError).toBeUndefined();
    expect(readFileSync(scriptOf(workspaceDir), "utf8")).toBe("const a = 1;\nconst b = 20;\n");
    expect(outcome.stdout).toContain("Successfully edited");
    expect(outcome.stdout).toContain("1 blocks");
  });

  it("顶层摊开的 `{oldText, newText}` 经分派能落盘(少包一层不是「没有动作」)", async () => {
    // 这一条是**外部可观察**的那一半:渠道把改法摊在顶层(`{oldText, newText}`,没有 `edits`),
    // 而两个判据(动作层的形状、宿主侧的参数面)都不能在这一层把它判成「没有动作」——
    // 归一只在服务里做,执行侧把这三格原样递下去,文件就该真的变。
    const workspaceDir = workspaceOf("edit-flat");
    const { tools } = session({ workspaceDir });
    await ask(tools, writeCall("const a = 1;\nconst b = 2;\n"));
    const outcome = await ask(tools, {
      name: "edit",
      argumentsJson: JSON.stringify({ oldText: "const b = 2;", newText: "const b = 42;" }),
    });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.isError).toBeUndefined();
    expect(readFileSync(scriptOf(workspaceDir), "utf8")).toBe("const a = 1;\nconst b = 42;\n");
    expect(outcome.stdout).toContain("1 blocks");
  });

  it("`newText` 是空串时那一段被删掉,文件其余字节一个不动", async () => {
    // 纯删段(把一整段删掉)在这里必须是**一条正常落盘**的调用:声明里 `newText` 没有
    // `minLength`,所以判据不许比声明严。
    const workspaceDir = workspaceOf("edit-delete-block");
    const { tools } = session({ workspaceDir });
    const source = "keep\n// 整段不要了\nconst dead = 1;\nkeep2\n";
    await ask(tools, writeCall(source));
    const outcome = await ask(
      tools,
      editCall({ oldText: "// 整段不要了\nconst dead = 1;\n", newText: "" }),
    );
    expect(outcome.exitCode).toBe(0);
    expect(readFileSync(scriptOf(workspaceDir), "utf8")).toBe("keep\nkeep2\n");
  });

  it("`edit` 的**块级**失败经分派出来是一条 isError,并且点名第几块", async () => {
    // 这一条钉的是分工:块级失败不是 `malformed-arguments`(那不是「这一步被拒」,是「这次改写
    // 没成」),所以它必须作为一条**工具结果**回到模型手里,带着它唯一能用的信息——第几块。
    const workspaceDir = workspaceOf("edit-block-fail");
    const { tools } = session({ workspaceDir });
    await ask(tools, writeCall("const a = 1;\n"));
    const outcome = await ask(
      tools,
      editCall(
        { oldText: "const a = 1;", newText: "const a = 2;" },
        { oldText: "不存在的文本", newText: "x" },
      ),
    );
    expect(outcome.exitCode).toBe(1);
    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("block 2: not found");
    // 零改写:第一块对得上也不落盘(全命中才写),所以文件还是原来那份。
    expect(readFileSync(scriptOf(workspaceDir), "utf8")).toBe("const a = 1;\n");
  });

  it("`edit` 的交叉块也点名:`block 1: overlaps block 2`", async () => {
    // 「相邻允许、交叉拒绝」那条形状在分派侧也要看得见:它决定了模型下一轮是「合并成一块」
    // 还是「拆成两条调用」。
    const workspaceDir = workspaceOf("edit-overlap");
    const { tools } = session({ workspaceDir });
    await ask(tools, writeCall("abcdef\n"));
    const outcome = await ask(
      tools,
      editCall({ oldText: "abcd", newText: "X" }, { oldText: "cdef", newText: "Y" }),
    );
    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("overlaps");
    expect(readFileSync(scriptOf(workspaceDir), "utf8")).toBe("abcdef\n");
  });

  it("模型给的 `workspaceDir` 覆盖不了宿主的工作区:路径这一格不在参数面上", async () => {
    // 托开的写法(`{workspaceDir, ...parsed}`)把**模型的键**放到了宿主键后面,于是
    // `{"edits": […], "workspaceDir": "/tmp/evil"}` 会直接改到别处去。判据不是「实现里写了什么」,
    // 而是「工作区外面一个文件都没落下来」。
    const workspaceDir = workspaceOf("edit-path-escape");
    const evilDir = join(scratch, "evil-escape");
    rmSync(evilDir, { recursive: true, force: true });
    const { tools } = session({ workspaceDir });
    await ask(tools, writeCall("const a = 1;\n"));
    const outcome = await ask(tools, {
      name: "edit",
      argumentsJson: JSON.stringify({
        edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }],
        workspaceDir: evilDir,
      }),
    });
    // 宿主那条路径赢:改写落在真工作区里。
    expect(outcome.exitCode).toBe(0);
    expect(readFileSync(scriptOf(workspaceDir), "utf8")).toBe("const a = 2;\n");
    // 工作区之外**一个文件都没有**:`/tmp/evil` 那个目录根本没被建出来。
    expect(existsSync(evilDir)).toBe(false);
  });

  it("`edit` 的块有多余键时在执行侧就被点名(与声明面同一口径)", async () => {
    // 曾经这里写过「多余键不影响落盘」,而工具声明里那块写的是 `additionalProperties: false`:
    // 同一个事实两个家。以声明面为准——多余键回一句可读的失败,不静默按两个键落盘。
    const workspaceDir = workspaceOf("edit-extra-key");
    const { tools } = session({ workspaceDir });
    await ask(tools, writeCall("const a = 1;\n"));
    const outcome = await ask(tools, {
      name: "edit",
      argumentsJson: JSON.stringify({
        edits: [{ oldText: "const a = 1;", newText: "const a = 2;", extra: 1 }],
      }),
    });
    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("第 1 块");
    expect(outcome.stderr).toContain("多余");
    expect(outcome.stderr).toContain("extra");
    // 零改写:文件还是原来那份。
    expect(readFileSync(scriptOf(workspaceDir), "utf8")).toBe("const a = 1;\n");
  });

  it("`argumentsJson` 是坏 JSON 时回一句可读的拒绝:不抛、不写盘、标成 isError", async () => {
    // 动作层已经把它判成 `malformed-arguments` 了,但执行侧是**第二道**:跨包那条字面量桥
    // (`executor-bridge`)直接调 `tools.dispatch`,那一步不经过动作层。让 `JSON.parse` 抛出去
    // 会被折成「工具服务内部错误」,把模型能自己修的格式错记成宿主环境故障。
    const workspaceDir = workspaceOf("bad-json");
    const { tools } = session({ workspaceDir });
    for (const tool of ["write", "edit"]) {
      const outcome = await ask(tools, { name: tool, argumentsJson: '{"content": ' });
      expect(outcome.exitCode).toBe(PROTOCOL_EXIT_CODE);
      expect(outcome.isError).toBe(true);
      expect(outcome.stderr).toContain(`用法:${tool}`);
      expect(outcome.stderr).toContain("参数读不懂");
    }
    // 一次都没写:没有半成品文件。
    expect(() => readFileSync(scriptOf(workspaceDir), "utf8")).toThrow(/ENOENT/u);
  });

  it("`write` 缺 `content` 时同样是一条可读拒绝,不是一次空写", async () => {
    // 空写会**清空** script.ts:把「参数写坏」变成「文件没了」是比拒绝更坏的处方。
    const workspaceDir = workspaceOf("write-no-content");
    const { tools } = session({ workspaceDir });
    await ask(tools, writeCall("const a = 1;\n"));
    for (const argumentsJson of ["{}", '{"path":"/etc/passwd"}', '{"content":123}']) {
      const outcome = await ask(tools, { name: "write", argumentsJson });
      expect(outcome.exitCode).toBe(PROTOCOL_EXIT_CODE);
      expect(outcome.isError).toBe(true);
      expect(outcome.stderr).toContain("参数读不懂");
    }
    expect(readFileSync(scriptOf(workspaceDir), "utf8")).toBe("const a = 1;\n");
  });

  it("会话墙钟到点之后 `write` 也不执行:文件不会被建出来", async () => {
    // 会话墙钟判在**名字与参数面之后、任何服务之前**:一个已经没时间继续的会话不该还在写盘。
    // 这一条与 `check` / `evaluate` 那一组同源,只是落点从「服务零调用」换成「文件不存在」。
    const workspaceDir = workspaceOf("write-expired");
    const { tools } = session({ workspaceDir, remainingWallClockMs: () => 0 });
    const outcome = await ask(tools, writeCall("const a = 1;\n"));
    expect(outcome.exitCode).toBe(REFUSAL_EXIT_CODE);
    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain(SESSION_EXPIRED_MESSAGE.trim());
    expect(() => readFileSync(scriptOf(workspaceDir), "utf8")).toThrow(/ENOENT/u);
  });

  it("用法文案与收参数的事实一致:`write` 说参数格,`edit` 说块形状", () => {
    // 它是**给模型读的**:参数写坏时它照着这句话就能改对,而「不接受参数」那种话在这里是错的。
    expect(TOOL_USAGE.write).toContain("content");
    expect(TOOL_USAGE.edit).toContain("edits");
    for (const usage of [TOOL_USAGE.write, TOOL_USAGE.edit]) {
      expect(usage).not.toContain("不接受参数");
    }
  });
});

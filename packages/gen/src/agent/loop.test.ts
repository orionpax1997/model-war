/**
 * loop 骨架的单测:全部终止分支 + 历史形状 + 单入口计数 + 截断重试归并 + 配额拒绝可见。
 *
 * 三样都是**假**的:模型(`stubClient`)、执行器、时钟。所以这些用例不启动 bwrap、不联网,
 * 也因此能逐字断言「发出去的到底是什么」「落下来的是什么」——history 与 steps 都在 loop 的
 * 输出面上,不需要读它的内部。
 *
 * ── 动作是**一次工具调用**,不是一段文本 ──
 *
 * 夹具用 `toolCall(name, argumentsJson)` 造响应:参数是**原始 JSON 字符串**,与渠道同形。桩不帮忙
 * 序列化,否则「`argumentsJson` 是逐字字节」那条断言会在夹具里被中和掉。
 */

import { expect, it } from "vitest";

import type { ChatMessage, ModelResponse } from "../model-client.js";
import { fail, reply, stubClient, toolCall } from "../stub-client.js";
import { ACTION_REJECT_EXIT_CODE } from "./action.js";
import { AGENT_MAX_STEPS, WallClockExhausted } from "./limits.js";
import {
  ACTION_PARSE_FAILURE_LIMIT,
  SESSION_RESUME_DELAY,
  hasCandidates,
  runAgentSession,
  type AgentLoopRequest,
} from "./loop.js";
import { TransportExhausted } from "../retry.js";
import type { TransportFailureKind } from "../transport-error.js";
import { OBSERVATION_LIMITS, TRUNCATED_RESPONSE_FEEDBACK } from "./truncate.js";
import type { AgentExecRequest, AgentExecResult } from "./types.js";

const SYSTEM = "协议:每一步一次工具调用";
const FIRST_USER = "任务:/workspace 里写 script.ts";

/** 一条合法动作的工具调用数组(`reply` 的额外参数用它,`toolCall` 用它造整步)。 */
const ACTION_TOOL_CALLS = [{ name: "bash", argumentsJson: '{"command":"ls /contract"}' }];

/** 一条合法动作:一次 `bash` 调用。 */
const ACTION = toolCall("bash", '{"command":"ls /contract"}');

/** 收工:一次 `finish` 调用。 */
const FINISH = toolCall("finish", "{}");

/** 一次「真评出成绩」的 evaluate 交回的提交身份:候选的两半里,loop 只搬运这一半。 */
const SUBMISSION = {
  scriptSha256: "0".repeat(64),
  hostPath: "/tmp/ws/script.ts",
  observationsPath: "/workspace/.observations/1.md",
  tscVersion: "7.0.2",
};

/** 假执行器:按序回放结果,并把每次请求原样记下来。 */
const fakeExecutor = (steps: readonly (AgentExecResult | (() => AgentExecResult))[]) => {
  const requests: AgentExecRequest[] = [];
  const executor = async (request: AgentExecRequest): Promise<AgentExecResult> => {
    requests.push(request);
    const next = steps[requests.length - 1];
    if (next === undefined) {
      throw new Error(`假执行器剧本已用尽:第 ${String(requests.length)} 次调用`);
    }
    return typeof next === "function" ? next() : next;
  };
  return { requests, executor };
};

const OK: AgentExecResult = { stdout: "", stderr: "", exitCode: 0 };

/**
 * 宿主**收下了**那次 `finish` 时执行器交回的形状。
 *
 * `done` 是宿主侧的事实(`SessionTools.finishRequested()`),不是 loop 从工具名猜的:被拒的
 * `finish`(会话到点、参数误用)回的是 `{ ...OK, isError: true }`,会话不该结束。所以夹具必须
 * 显式给这一位,否则「收工」这条判据在单测里根本没有被测到。
 */
const FINISHED: AgentExecResult = { ...OK, done: true };

/**
 * 每一步回显末尾那行**预算读数**的形状:`[剩余墙钟 28 分 30 秒 · 步数余 8 步 | …]`。
 *
 * 三个捕获组是判据落点:墙钟的分钟与秒(单位把「分/秒」和「步」分开,读数不会被读成步数)、
 * 剩余步数(次要信息)。处方那一段不在这里捕——它是给模型读的话,措辞会改,而前三个数是读数。
 */
const BUDGET_LINE = /\[剩余墙钟 (\d+) 分 (\d{2}) 秒 · 步数余 (\d+) 步 \| [^\]]+\]/u;

/** 手控时钟:只在测试显式推进时前进,于是墙钟边界是确定的。 */
const clockOf = () => {
  let elapsed = 0;
  return {
    now: () => elapsed,
    advance: (ms: number) => {
      elapsed += ms;
    },
  };
};

const requestOf = (
  input: Partial<AgentLoopRequest> & Pick<AgentLoopRequest, "model">,
): AgentLoopRequest => ({
  executor: fakeExecutor([]).executor,
  system: SYSTEM,
  firstUser: FIRST_USER,
  ...input,
});

it("`finish` 收工:动作照跑、步照记,终止原因是 done", async () => {
  const model = stubClient([ACTION, FINISH]);
  const executor = fakeExecutor([OK, FINISHED]);
  const result = await runAgentSession(requestOf({ model, executor: executor.executor }));

  expect(result.termination).toBe("done");
  expect(result.atStep).toBe(2);
  // 收工那一步的 `action.kind` 是档案形状里的 `"done"`:那与工具名 `finish` 不是同一个东西
  // (一个是档案枚举值,一个是模型调的工具;改名等于升档案形状版本,而收益是零)。
  expect(result.steps.map((step) => step.action)).toEqual([
    { kind: "bash", command: "ls /contract" },
    { kind: "done" },
  ]);
  expect(result.prompts).toEqual([FIRST_USER]);
});

it("被拒的 `finish` 不是收工:会话照常往下走", async () => {
  // 宿主拒绝那一次调用(会话到点 / 参数误用)时 `done` 缺席。旧实现判「模型调了一个叫
  // finish 的东西」就停,于是「墙钟到点的会话里模型发一次 finish」会被记成正常收工。
  const model = stubClient([FINISH, ACTION]);
  const executor = fakeExecutor([
    {
      stdout: "",
      stderr: "工具不可用:会话墙钟已到点,这一次不执行。\n",
      exitCode: 1,
      isError: true,
    },
    OK,
  ]);
  const result = await runAgentSession(
    requestOf({ model, executor: executor.executor, maxSteps: 2 }),
  );

  expect(result.termination).toBe("max-steps");
  expect(result.steps).toHaveLength(2);
});

it("`action.kind` 是工具名的投影:write / edit / check / probe / evaluate 各归各档", async () => {
  // 五档一条:`write` / `edit` 是**真的落地**的两档(它们不是 `none`,也不是借用 `bash`),
  // 后面三档各自一档。`action.kind` 是 `toolCall.name` 的投影而不是从命令文本猜的——这条断言
  // 是那个投影的唯一落点,新工具进来时它必须跟着长。
  const model = stubClient([
    toolCall("write", '{"content":"const a = 1;\\n"}'),
    toolCall("edit", '{"edits":[{"oldText":"const a = 1;","newText":"const a = 2;"}]}'),
    toolCall("check", "{}"),
    toolCall("probe", "{}"),
    toolCall("evaluate", "{}"),
  ]);
  const executor = fakeExecutor([OK, OK, OK, OK, OK]);
  const result = await runAgentSession(
    requestOf({ model, executor: executor.executor, maxSteps: 5 }),
  );
  expect(result.steps.map((step) => step.action)).toEqual([
    { kind: "write" },
    { kind: "edit" },
    { kind: "check" },
    { kind: "probe" },
    { kind: "evaluate" },
  ]);
  // 五者都不经 `bash -c`:执行器收到的是**工具名 + 参数原文**,`command` 那一格缺席
  // (它只对 `bash` 有值)。
  expect(executor.requests.map((request) => request.call.name)).toEqual([
    "write",
    "edit",
    "check",
    "probe",
    "evaluate",
  ]);
  expect(executor.requests.map((request) => request.command)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  // 参数原文逐字落步:`write`/`edit` 的字节就是模型写下的那串,不重编码。
  expect(result.steps[0]?.toolCall).toEqual({
    name: "write",
    argumentsJson: '{"content":"const a = 1;\\n"}',
  });
  expect(result.steps[1]?.toolCall?.name).toBe("edit");
});

it("档案逐字、历史逐字:被取代的 write 在两处都是原文,前缀不被我们改断", async () => {
  const first = '{"content":"const a = 1;\\n"}';
  const second = '{"content":"const a = 2;\\n"}';
  const model = stubClient([toolCall("write", first), toolCall("write", second), FINISH]);
  const result = await runAgentSession(
    requestOf({ model, executor: fakeExecutor([OK, OK, FINISHED]).executor }),
  );

  // 档案:两次 `write` 的字节都逐字在。
  expect(result.steps[0]?.toolCall).toEqual({
    name: "write",
    argumentsJson: first,
  });
  expect(result.steps[1]?.toolCall).toEqual({
    name: "write",
    argumentsJson: second,
  });

  // 历史(第三次 send):第一次那份仍是全文逐字——废版占位已被撤,它曾把已发的前缀改断,
  // 导致三次缓存翻车。
  const assistants = (model.calls[2]?.messages ?? []).filter((m) => m.role === "assistant");
  const firstSent = assistants[0]?.toolCalls?.[0]?.argumentsJson ?? "";
  const secondSent = assistants[1]?.toolCalls?.[0]?.argumentsJson ?? "";
  expect(firstSent).toBe(first);
  expect(secondSent).toBe(second);
});

it("`toolCall` 原样落步:`argumentsJson` 逐字不改写,`raw` 可以是空串", async () => {
  // 渠道给的是原始 JSON 文本,含它自己的空格与转义写法。重编码会改掉它,而发回下一轮用的就是
  // 这串字节——重编码等于「发回去的 ≠ 落盘的」。
  const argumentsJson = '{ "command" : "ls -la /contract" }';
  const model = stubClient([toolCall("bash", argumentsJson)]);
  const result = await runAgentSession(
    requestOf({ model, executor: fakeExecutor([OK]).executor, maxSteps: 1 }),
  );
  const step = result.steps[0];
  expect(step?.toolCall).toEqual({ name: "bash", argumentsJson });
  // 工具调用那一轮模型什么都没说:`raw` 空串是合法的,不是丢数据。
  expect(step?.raw).toBe("");
  expect(step?.action).toEqual({ kind: "bash", command: "ls -la /contract" });
});

it("步数耗尽:max-steps,步号等于上限,不多打一次模型", async () => {
  const model = stubClient([ACTION, ACTION]);
  const executor = fakeExecutor([OK, OK]);
  const result = await runAgentSession(
    requestOf({ model, executor: executor.executor, maxSteps: 2 }),
  );

  expect(result.termination).toBe("max-steps");
  expect(result.atStep).toBe(2);
  expect(result.steps).toHaveLength(2);
  expect(model.calls).toHaveLength(2);
});

it("每一步回显都带剩余墙钟读数:它不是临近才出现的告示,而是全程的仪表", async () => {
  // 真档（第二轮的 71 条请求）里模型能读对「第 N/3 次」额度，却**全程看不见**真正终结会话的
  // 30 分钟墙钟——「还剩 N 步」绑在 120 步的 10% 上，而那场会话二十几步就吃满了墙钟。所以判据
  // 不是「临近时有没有提醒」，是**每一步**（含被拒、含截断）的 stdout 末尾都有一行读数，且读数
  // 里的墙钟随时间递减。
  const clock = clockOf();
  const model = stubClient(Array.from({ length: 4 }, () => ACTION));
  const executor = fakeExecutor([
    () => {
      clock.advance(90_000);
      return OK;
    },
    () => {
      clock.advance(90_000);
      return OK;
    },
    () => {
      clock.advance(90_000);
      return OK;
    },
    () => {
      clock.advance(90_000);
      return OK;
    },
  ]);
  const result = await runAgentSession(
    requestOf({
      model,
      executor: executor.executor,
      maxSteps: 10,
      totalWallClockMs: 30 * 60 * 1_000,
      now: clock.now,
    }),
  );

  // 四步都看得见，而且形如 `[剩余墙钟 28 分 30 秒 · 步数余 8 步 | …]`：墙钟在前、步数在后，
  // 单位把两者分开（「分 秒」不会被读成步数）。
  const readings = result.steps.map((step) => BUDGET_LINE.exec(step.stdout ?? ""));
  expect(readings.every((match) => match !== null)).toBe(true);
  expect(readings.map((match) => `${match?.[1]} 分 ${match?.[2]} 秒`)).toEqual([
    "30 分 00 秒",
    "28 分 30 秒",
    "27 分 00 秒",
    "25 分 30 秒",
  ]);
  // 步数是**次要信息**：它在同一行里，但墙钟先说话。
  expect(readings.map((match) => match?.[3])).toEqual(["9", "8", "7", "6"]);
});

it("旧轮的形状（最后 13 轮零 evaluate）:读数全程都在，尾段换祈使", async () => {
  // 回归 (a)：上一轮真档的最后 13 轮一直在改脚本、一次 evaluate 都没再发（R48），而旧 harness
  // 在这 13 轮里**一个字都没说**——它的阈值是「还剩 12 步」，而那场会话二十几步就吃满了墙钟，
  // 离 120 步还远。这里用墙钟复现同一段尾段：每一步 2 分钟，预算 30 分钟。
  const clock = clockOf();
  const model = stubClient([...Array.from({ length: 14 }, () => ACTION), FINISH]);
  const executor = fakeExecutor([
    ...Array.from({ length: 14 }, () => () => {
      clock.advance(2 * 60 * 1000);
      return OK;
    }),
    FINISHED,
  ]);
  const result = await runAgentSession(
    requestOf({
      model,
      executor: executor.executor,
      totalWallClockMs: 30 * 60 * 1_000,
      now: clock.now,
    }),
  );

  expect(result.termination).toBe("done");
  // 尾段那 14 步每一步都在，而且剩的是**墙钟**（分 / 秒）而不是步数。
  const tails = result.steps.slice(0, 14).map((step) => step.stdout ?? "");
  expect(tails.filter((stdout) => BUDGET_LINE.test(stdout))).toHaveLength(14);
  // 前 12 步是常态处方：把「哪一件事做完之后该做什么」说清，而不是中性的「建议 evaluate」。
  for (const stdout of tails.slice(0, 12)) {
    expect(stdout).toContain("小改完先 check");
  }
  // 第 13 / 14 步（剩余墙钟 6 分 / 4 分，进了 20% 的档）换成祈使。
  for (const stdout of tails.slice(12)) {
    expect(stdout).toContain("现在就把手上这版送去 evaluate");
  }
  // 读数确实进了墙钟的 20% 档（30 分钟 × 20% = 6 分钟），而步数还余 106 步。
  const last = BUDGET_LINE.exec(tails.at(-1) ?? "");
  expect(`${last?.[1]} 分 ${last?.[2]} 秒`).toBe("4 分 00 秒");
  expect(Number(last?.[3])).toBe(106);
});

it("现轮的形状（32 轮零 evaluate）:每一条回显都报剩余墙钟,墙钟才是那个把门人", async () => {
  // 回归 (b)：第二轮真档里 32 轮零 evaluate、8 次 write 白烧 73,869 token（占总量 50.9%），
  // 而会话是被**墙钟**关掉的——不是被 120 步。判据因此是「32 条回显里有没有那行墙钟读数」，
  // 以及「最后几步的处方是不是祈使」。步数上限用真值（120），于是那条尾巴不可能是步数逼出来的。
  const clock = clockOf();
  const model = stubClient([...Array.from({ length: 32 }, () => ACTION), FINISH]);
  const executor = fakeExecutor([
    ...Array.from({ length: 32 }, () => () => {
      clock.advance(50_000);
      return OK;
    }),
    FINISHED,
  ]);
  const result = await runAgentSession(
    requestOf({
      model,
      executor: executor.executor,
      totalWallClockMs: 30 * 60 * 1_000,
      now: clock.now,
    }),
  );

  const tails = result.steps.slice(0, 32).map((step) => step.stdout ?? "");
  // 三十二条里一条不缺：这就是「全程可见」的读数面。
  expect(tails.filter((stdout) => BUDGET_LINE.test(stdout))).toHaveLength(32);
  // 32 × 50 s = 26 分 40 秒用掉，缺口就在墙钟上；步数还剩 88 步，离 120 步很远。
  const last = BUDGET_LINE.exec(tails.at(-1) ?? "");
  expect(`${last?.[1]} 分 ${last?.[2]} 秒`).toBe("4 分 10 秒");
  expect(Number(last?.[3])).toBe(88);
  // 只有最后三步进 pressure 档（剩余墙钟 ≤ 6 分钟 = 30 分钟的 20%）。
  expect(tails.filter((stdout) => stdout.includes("现在就把手上这版送去 evaluate"))).toHaveLength(
    3,
  );
  // 而且那条尾巴**不是**因为步数临近才出现的：整场离步数墙还有 88 步。
  expect(tails.every((stdout) => !stdout.includes("步数余 0 步"))).toBe(true);
});

it("收工那一步不缀读数:会话在这一步结束,再提醒一次是错的话", async () => {
  const model = stubClient([ACTION, ACTION, ACTION]);
  const executor = fakeExecutor([OK, OK, { ...OK, done: true }]);
  const result = await runAgentSession(
    requestOf({ model, executor: executor.executor, maxSteps: 4 }),
  );
  expect(result.termination).toBe("done");
  // 前两步真跑了动作 → 有读数；收工那一步没有。
  expect(result.steps[1]?.stdout).toMatch(BUDGET_LINE);
  expect(result.steps[2]?.stdout).toBe("");
});

it("读数在截断之后拼：顶到 stdout 上限的输出照样看得见剩余墙钟", async () => {
  // 先截断再缀（`observationOf` 头注里的那个判断）:反过来做的话,输出恰好顶满上限时后缀会
  // 连同尾部一起被吃掉——而那正是模型最需要看到它的一步。
  const huge = "x".repeat(40_000);
  const model = stubClient([ACTION, ACTION]);
  const executor = fakeExecutor([{ stdout: huge, stderr: "", exitCode: 0 }, OK]);
  const result = await runAgentSession(
    requestOf({ model, executor: executor.executor, maxSteps: 13 }),
  );
  const first = result.steps[0]?.stdout ?? "";
  expect(first).toContain("[观测被截断]");
  expect(
    first.endsWith("| 小改完先 check;这版明显强于上一版就立刻 evaluate,额度攒着不会变多]"),
  ).toBe(true);
  expect(BUDGET_LINE.test(first)).toBe(true);
});

it("连续被拒的步也带读数:白烧一步的那一步最需要看见预算（US15「每一步」）", async () => {
  // 用户故事 15 说的是**每一步**都看得见预算。被拒那一步曾经不缀，理由是「纠正消息已经说了
  // 这一步计入步数」——但那正是最需要看见预算的一步：模型在烧预算、什么都没产出，而那条理由
  // 描述的正是 R48 的形状（最后 13 轮一直在动作、一次 evaluate 都没再发）。
  const model = stubClient([toolCall("bash", "{oops"), ACTION, toolCall("bash", "{oops"), ACTION]);
  const executor = fakeExecutor([OK, OK]);
  const result = await runAgentSession(
    requestOf({ model, executor: executor.executor, maxSteps: 4 }),
  );
  // 被拒的两步（第 1 / 第 3 步）都带读数，而且步数余得对（剩 3 / 1 步）。
  expect(result.steps[0]?.exitCode).toBe(ACTION_REJECT_EXIT_CODE);
  expect(BUDGET_LINE.exec(result.steps[0]?.stdout ?? "")?.[3]).toBe("3");
  expect(BUDGET_LINE.exec(result.steps[2]?.stdout ?? "")?.[3]).toBe("1");
  // 读数只缀 stdout：纠正消息在 stderr 上原样留着，两路不混（读侧逐字节读得到）。
  expect(result.steps[0]?.stderr).toContain("arguments 不能用");
  expect(result.steps[0]?.stderr).not.toContain("剩余墙钟");
  expect(result.steps[2]?.stderr).not.toContain("剩余墙钟");
  // 真跑了的第 2 步同样带读数（剩 2 步）；最后一步（剩 0 步）也在——它是这一场最后一条回显。
  expect(BUDGET_LINE.exec(result.steps[1]?.stdout ?? "")?.[3]).toBe("2");
  expect(BUDGET_LINE.exec(result.steps[3]?.stdout ?? "")?.[3]).toBe("0");
});

it("总墙钟耗尽:下一步开始前就停下,不把已跑完的步算丢", async () => {
  const clock = clockOf();
  const model = stubClient([ACTION, ACTION, ACTION, ACTION]);
  const executor = fakeExecutor([
    () => {
      clock.advance(200);
      return OK;
    },
    () => {
      clock.advance(200);
      return OK;
    },
    () => {
      clock.advance(200);
      return OK;
    },
  ]);
  const result = await runAgentSession(
    requestOf({
      model,
      executor: executor.executor,
      totalWallClockMs: 500,
      maxSteps: 10,
      now: clock.now,
    }),
  );

  // 600 ms 时第四次调用前判超时:前三步留下,第四步从未发生。
  expect(result.termination).toBe("wall-clock");
  expect(result.atStep).toBe(3);
  expect(result.steps).toHaveLength(3);
  expect(model.calls).toHaveLength(3);
});

it("总墙钟用 **active** 口径:退避那段时间不进账(实钟没走也照样到点)", async () => {
  // 接线方(`pipeline.ts`)的预算是「退避期间停表」的,它把 active 读数注进来。这里只验 loop
  // 用的是那把尺子:实钟一格没走,active 已经超了 —— 该停,而且第一次检查就停。
  const model = stubClient([ACTION, ACTION]);
  const executor = fakeExecutor([OK]);
  let active = 0;
  const result = await runAgentSession(
    requestOf({
      model,
      executor: executor.executor,
      totalWallClockMs: 500,
      activeElapsedMs: () => {
        active += 600;
        return active;
      },
      maxSteps: 10,
    }),
  );

  expect(result.termination).toBe("wall-clock");
  expect(result.steps).toEqual([]);
  expect(model.calls).toHaveLength(0);
});

it("调用被总墙钟中止:终止原因是 wall-clock,而那一行日志照旧留着", async () => {
  // 半截响应既不是一份响应(没有 `finishReason`、没有被执行的动作),也不是一次手滑;
  // 它按传输末行的形状留一行,终止原因单独记 —— 重跑一次同样的会话不会更好,多给时间才会。
  const model = {
    send: async (): Promise<ModelResponse> => {
      throw new WallClockExhausted("会话总墙钟已到点:进行中的调用被中止");
    },
  };
  const result = await runAgentSession(requestOf({ model, executor: fakeExecutor([]).executor }));

  expect(result.termination).toBe("wall-clock");
  expect(result.steps).toEqual([]);
  expect(result.atStep).toBe(0);
  // 那一行日志在:形状是传输末行(读侧据此判「未收敛日志只能是传输末行」)。
  expect(result.turns.map((turn) => turn.kind)).toEqual(["transport"]);
  expect(result.turns[0]).toMatchObject({ round: 1, attempts: 1 });
});

it("上下文守卫:上一轮读数到窗口 80% 即停,不是估算", async () => {
  const model = stubClient([
    reply("", {
      toolCalls: ACTION_TOOL_CALLS,
      usage: { prompt_tokens: 8_000 },
    }),
    ACTION,
  ]);
  const executor = fakeExecutor([OK]);
  const result = await runAgentSession(
    requestOf({
      model,
      executor: executor.executor,
      contextLength: 10_000,
      maxSteps: 10,
    }),
  );

  // 8000 × 5 = 40000 = 10000 × 4:恰好落在边界上就停。
  expect(result.termination).toBe("context");
  expect(result.atStep).toBe(1);
  expect(result.steps).toHaveLength(1);
  expect(model.calls).toHaveLength(1);
});

it("读数没到 80% 时不触发守卫", async () => {
  const model = stubClient([
    reply("", {
      toolCalls: ACTION_TOOL_CALLS,
      usage: { prompt_tokens: 7_999 },
    }),
    ACTION,
  ]);
  const executor = fakeExecutor([OK, OK]);
  const result = await runAgentSession(
    requestOf({
      model,
      executor: executor.executor,
      contextLength: 10_000,
      maxSteps: 2,
    }),
  );
  expect(result.termination).toBe("max-steps");
  expect(result.steps).toHaveLength(2);
});

it("连续三次 `malformed-arguments` 即停:每步都是 none + 退出码 64,一条命令都没跑", async () => {
  const model = stubClient([
    toolCall("bash", "{oops"),
    toolCall("bash", '{"command": ""}'),
    toolCall("bash", '{"command": "ls", "extra": 1}'),
  ]);
  const executor = fakeExecutor([]);
  const result = await runAgentSession(
    requestOf({ model, executor: executor.executor, maxSteps: 10 }),
  );

  expect(ACTION_PARSE_FAILURE_LIMIT).toBe(3);
  expect(result.termination).toBe("action-parse");
  expect(result.atStep).toBe(3);
  expect(result.steps).toHaveLength(3);
  expect(executor.requests).toHaveLength(0);
  for (const step of result.steps) {
    // 被拒的**哪一档**是档案里的一格,不只是纠正消息里的一段散文:三次都是 `malformed-arguments`。
    expect(step.action).toEqual({
      kind: "none",
      rejectReason: "malformed-arguments",
    });
    expect(step.exitCode).toBe(ACTION_REJECT_EXIT_CODE);
    expect(step.stderr).toContain("arguments 不能用");
    // 被拒的那一次调用的字节仍落档:读侧看得见模型当时写的到底是什么。
    expect(step.toolCall).toBeDefined();
  }
  // 纠正消息进了历史,模型下一步能看见自己违反了哪一条(逐次累积)。信封是 `tool`(观测消息
  // 回答的是上一次调用),不是 `user`。
  expect(model.calls[1]?.messages.at(-1)?.role).toBe("tool");
  expect(model.calls[1]?.messages.at(-1)?.content).toContain("{oops");
});

it("四档拒绝各自计一步,并且都回纠正消息", async () => {
  const model = stubClient([
    reply("只说不动"),
    reply("只说不动", {
      toolCalls: [
        { name: "bash", argumentsJson: '{"command":"ls"}' },
        { name: "check", argumentsJson: "{}" },
      ],
    }),
    toolCall("shell", '{"command":"ls"}'),
  ]);
  const result = await runAgentSession(
    requestOf({ model, executor: fakeExecutor([]).executor, maxSteps: 10 }),
  );
  expect(result.termination).toBe("action-parse");
  // 四档各自的名字都落了档:读侧不必再从纠正消息的措辞反推「这一步踩的是哪一条」。
  expect(result.steps.map((step) => step.action)).toEqual([
    { kind: "none", rejectReason: "no-tool-call" },
    { kind: "none", rejectReason: "multiple-tool-calls" },
    { kind: "none", rejectReason: "unknown-tool" },
  ]);
  expect(result.steps[0]?.stderr).toContain("没有发起任何工具调用");
  expect(result.steps[1]?.stderr).toContain("发起了 2 次工具调用");
  expect(result.steps[2]?.stderr).toContain("`shell`");
  // 多次调用的那一步没有「那一次」可指,所以不记 `toolCall`。
  expect(result.steps[1]?.toolCall).toBeUndefined();
  expect(result.steps[2]?.toolCall).toEqual({
    name: "shell",
    argumentsJson: '{"command":"ls"}',
  });
});

it("解析失败不是「连续」时清零:两次失败一次成功,不会停在第三次失败上", async () => {
  const model = stubClient([
    reply("只说不动"),
    reply("只说不动"),
    ACTION,
    reply("只说不动"),
    reply("只说不动"),
    ACTION,
  ]);
  const executor = fakeExecutor([OK, OK]);
  const result = await runAgentSession(
    requestOf({ model, executor: executor.executor, maxSteps: 6 }),
  );
  expect(result.termination).toBe("max-steps");
  expect(result.steps).toHaveLength(6);
});

it("传输耗尽立即停:那次调用不进过程记录、不进协议轮数,零步会话的 prompt 为空", async () => {
  const model = stubClient([fail(new Error("ECONNRESET"))]);
  const result = await runAgentSession(requestOf({ model, executor: fakeExecutor([]).executor }));

  expect(result.termination).toBe("transport");
  expect(result.atStep).toBe(0);
  expect(result.steps).toEqual([]);
  expect(result.prompts).toEqual([]);
  expect(result.turns).toEqual([{ kind: "transport", round: 1, attempts: 1 }]);
});

it("跑过几步之后才传输耗尽:已跑完的步留着,传输末行不进 steps", async () => {
  const model = stubClient([ACTION, fail(new Error("ECONNRESET"))]);
  const executor = fakeExecutor([OK]);
  const result = await runAgentSession(requestOf({ model, executor: executor.executor }));

  expect(result.termination).toBe("transport");
  expect(result.atStep).toBe(1);
  expect(result.steps).toHaveLength(1);
  expect(result.turns.map((turn) => turn.kind)).toEqual(["response", "transport"]);
  expect(result.prompts).toEqual([FIRST_USER]);
});

it("截断重试并入同一步:第二次成功就照常执行,attempts 是 2", async () => {
  const model = stubClient([reply('{"command":"ls /contract', { finishReason: "length" }), ACTION]);
  const executor = fakeExecutor([OK]);
  // 时钟冻结:`sendMs` 的断言是「这一行记了模型的耗时」,不是「耗时恰好不是 0」——
  // 拿真钟去断言 0 会让这条用例在机器忙的时候随机红(两次 `Date.now()` 之间过了 1 ms)。
  const result = await runAgentSession(
    requestOf({
      model,
      executor: executor.executor,
      maxSteps: 1,
      now: () => 0,
    }),
  );

  expect(result.steps).toHaveLength(1);
  expect(result.steps[0]?.action).toEqual({
    kind: "bash",
    command: "ls /contract",
  });
  expect(result.turns).toEqual([
    {
      kind: "response",
      round: 1,
      attempts: 2,
      finishReason: "tool_calls",
      usage: {},
      sendMs: 0,
    },
  ]);
  // 第一次被截断的响应没有执行,执行的只有第二次那一次调用。
  expect(executor.requests).toHaveLength(1);
});

it("第二次仍截断:转格式反馈,不执行也不退避,步照记", async () => {
  const model = stubClient([
    reply("ls", { finishReason: "length" }),
    reply("ls", { finishReason: "length" }),
  ]);
  const executor = fakeExecutor([]);
  const result = await runAgentSession(
    requestOf({ model, executor: executor.executor, maxSteps: 1 }),
  );

  expect(result.steps).toHaveLength(1);
  // 一个 `none` 步**没有** `rejectReason`:两次截断转格式反馈不是「被哪一档拒了」,两者在档案里
  // 必须分得开(读侧靠这一格判「诊断里要不要报档名」)。
  expect(result.steps[0]?.action).toEqual({ kind: "none" });
  expect(result.steps[0]?.stderr).toBe(TRUNCATED_RESPONSE_FEEDBACK);
  expect(result.steps[0]?.exitCode).toBe(ACTION_REJECT_EXIT_CODE);
  expect(executor.requests).toHaveLength(0);
  expect(result.turns[0]).toMatchObject({
    attempts: 2,
    finishReason: "length",
  });
  expect(result.termination).toBe("max-steps");
});

it("历史形状:system + 首条 user + 每步一对(assistant 原文与调用 + tool 观测),原文不改写", async () => {
  const model = stubClient([
    reply("第一步先说一句", { toolCalls: ACTION_TOOL_CALLS }),
    ACTION,
    FINISH,
  ]);
  const executor = fakeExecutor([
    { stdout: "README\n", stderr: "", exitCode: 0 },
    { stdout: "", stderr: "error TS2322\n", exitCode: 1 },
    OK,
  ]);
  await runAgentSession(requestOf({ model, executor: executor.executor }));

  expect(model.calls[0]?.messages.map((message) => message.role)).toEqual(["system", "user"]);
  expect(model.calls[1]?.messages.map((message) => message.role)).toEqual([
    "system",
    "user",
    "assistant",
    "tool",
  ]);
  expect(model.calls[2]?.messages.map((message) => message.role)).toEqual([
    "system",
    "user",
    "assistant",
    "tool",
    "assistant",
    "tool",
  ]);
  // assistant 那一条是模型当时写的原文 + 它发起的调用(逐字字节)。
  expect(model.calls[2]?.messages[2]?.content).toBe("第一步先说一句");
  expect(model.calls[2]?.messages[2]?.toolCalls).toEqual(ACTION_TOOL_CALLS);
  // 观测那一条带上了落盘的字节。
  expect(model.calls[2]?.messages[3]?.content).toContain("README");
});

it("steps 条数 = 协议轮数 = 响应条数,且首条 prompt 只存一份", async () => {
  const model = stubClient([ACTION, ACTION, FINISH]);
  const executor = fakeExecutor([OK, OK, FINISHED]);
  const result = await runAgentSession(requestOf({ model, executor: executor.executor }));

  expect(result.steps).toHaveLength(3);
  expect(result.turns.filter((turn) => turn.kind === "response")).toHaveLength(3);
  expect(result.turns.map((turn) => (turn.kind === "response" ? turn.round : undefined))).toEqual([
    1, 2, 3,
  ]);
  expect(result.prompts).toEqual([FIRST_USER]);
});

it("观测截断在生成侧:落盘的字节就是模型看到的字节", async () => {
  const huge = "x".repeat(20_000);
  const model = stubClient([ACTION]);
  const executor = fakeExecutor([{ stdout: huge, stderr: "", exitCode: 0 }]);
  const result = await runAgentSession(
    requestOf({ model, executor: executor.executor, maxSteps: 1 }),
  );

  const step = result.steps[0];
  expect(step?.stdout).toContain("[观测被截断]");
  expect(Buffer.byteLength(step?.stdout ?? "", "utf8")).toBeLessThan(
    OBSERVATION_LIMITS.stdout.limitBytes + 2_000,
  );
  // 原文不截断(20 KB 远低于病态保护的 64 KiB);这里它本来就是空串(只发了工具调用)。
  expect(step?.raw).toBe("");
});

it("配额拒绝是模型可见的:宿主那条文案原样进观测", async () => {
  const refusal = "evaluate: 配额已用尽(3/3),这一次没有执行。";
  const model = stubClient([toolCall("evaluate", "{}"), FINISH]);
  const executor = fakeExecutor([
    { stdout: "", stderr: refusal, exitCode: 1, isError: true },
    FINISHED,
  ]);
  const result = await runAgentSession(requestOf({ model, executor: executor.executor }));

  // 被拒的那一次**仍然记成 evaluate 动作**:动作种类归解析层(那一次调用的确是 evaluate),
  // 而配额拒绝是宿主侧的结论(`isError` + 那段文案)。
  expect(result.steps[0]?.action).toEqual({ kind: "evaluate" });
  expect(result.steps[0]?.stderr).toBe(refusal);
  // 被拒的那一次没有提交身份:配额没用掉,也没有成绩。
  expect(result.submissions).toEqual([]);
  // 下一步的观测里就有它:模型看得到「我这次评测没执行」。
  expect(model.calls[1]?.messages.at(-1)?.content).toContain(refusal);
});

it("一次真评出成绩的 evaluate 把提交身份记下来,步号即候选条目的步号", async () => {
  const model = stubClient([toolCall("evaluate", "{}")]);
  const executor = fakeExecutor([{ ...OK, submission: SUBMISSION, evaluateCall: 1 }]);
  const result = await runAgentSession(
    requestOf({ model, executor: executor.executor, maxSteps: 1 }),
  );
  // loop 只搬运:候选的 score 与 matchCount 归网格(`scoreFromCandidateEvidence`),它一个字都不猜。
  expect(result.submissions).toEqual([{ step: 1, call: 1, ...SUBMISSION }]);
});

it("执行请求带的是那一次调用本身,`command` 是它的派生值", async () => {
  // 模型写循环时,收尾的 `done` 是 bash 的语法,不是宿主的标记:命令串原样下去,一个字节都不改。
  // `call.argumentsJson` 是那串字节的**家**(原样下去、原样落档),`command` 是解析后的派生值。
  const command = "for f in a b; do\n  echo $f\ndone\necho 之后照跑";
  const argumentsJson = JSON.stringify({ command });
  const model = stubClient([toolCall("bash", argumentsJson)]);
  const executor = fakeExecutor([OK]);
  await runAgentSession(requestOf({ model, executor: executor.executor }));

  expect(executor.requests[0]).toEqual({
    step: 1,
    call: { name: "bash", argumentsJson },
    command,
  });
});

it("结果侧证据原样落步,没有结果时不写空壳", async () => {
  const model = stubClient([ACTION, ACTION]);
  const executor = fakeExecutor([{ ...OK, result: { kind: "tsc", errorCodes: ["TS2322"] } }, OK]);
  const result = await runAgentSession(
    requestOf({ model, executor: executor.executor, maxSteps: 2 }),
  );
  expect(result.steps[0]?.result).toEqual({
    kind: "tsc",
    errorCodes: ["TS2322"],
  });
  expect("result" in (result.steps[1] ?? {})).toBe(false);
});

it("原文与发回去的字节同源:病态保护生效时两处仍是同一份", async () => {
  const huge = "x".repeat(70_000);
  const calls: (readonly ChatMessage[])[] = [];
  const responses: ModelResponse[] = [
    {
      text: huge,
      finishReason: "stop",
      usage: {},
      toolCalls: ACTION_TOOL_CALLS,
    },
    {
      text: "",
      finishReason: "tool_calls",
      usage: {},
      toolCalls: [{ name: "finish", argumentsJson: "{}" }],
    },
  ];
  const model = {
    send: async (messages: readonly ChatMessage[]): Promise<ModelResponse> => {
      calls.push([...messages]);
      const next = responses[calls.length - 1];
      if (next === undefined) throw new Error("剧本已用尽");
      return next;
    },
  };
  const executor = fakeExecutor([OK, OK]);
  const result = await runAgentSession(requestOf({ model, executor: executor.executor }));

  const raw = result.steps[0]?.raw ?? "";
  expect(raw).toContain("病态保护上限");
  // 落盘的那一份与下一步发回去的那一份逐字节相同(不是「两份都各自 clamp 过」)。
  expect(calls[1]?.[2]?.content).toBe(raw);
  // 观测仍是完整跑出来的输出,没有被原文的病态保护牵连（那一行只有预算读数本身）。
  expect(result.steps[0]?.stdout).toMatch(BUDGET_LINE);
});

it("推理随消息带走但不落过程记录", async () => {
  const reasoning: ModelResponse["reasoning"] = {
    carry: "signed",
    blocks: [{ type: "thinking", thinking: "内部推理", signature: "sig-loop" }],
    dropped: 0,
  };
  const calls: (readonly ChatMessage[])[] = [];
  const responses: ModelResponse[] = [
    {
      text: "",
      finishReason: "tool_calls",
      usage: {},
      toolCalls: ACTION_TOOL_CALLS,
      reasoning,
    },
    {
      text: "",
      finishReason: "tool_calls",
      usage: {},
      toolCalls: [{ name: "finish", argumentsJson: "{}" }],
    },
  ];
  const model = {
    send: async (messages: readonly ChatMessage[]): Promise<ModelResponse> => {
      calls.push([...messages]);
      const next = responses[calls.length - 1];
      if (next === undefined) throw new Error("剧本已用尽");
      return next;
    },
  };
  const executor = fakeExecutor([OK, OK]);
  const result = await runAgentSession(requestOf({ model, executor: executor.executor }));

  // 第二步发出去的历史里,assistant 带着那一份不透明推理。
  expect(calls[1]?.[2]?.reasoning).toEqual(reasoning);
  // 但它不进过程记录:签名与加密块对读侧没有意义,也不该涨档案体积。
  expect(JSON.stringify(result.steps)).not.toContain("sig-loop");
});

it("执行器起不来是基础设施失败:直接抛,不折成一条「模型写错了」的观测", async () => {
  const model = stubClient([ACTION]);
  const executor = async (): Promise<AgentExecResult> => {
    throw new Error("沙箱执行器起不来");
  };
  await expect(runAgentSession(requestOf({ model, executor }))).rejects.toThrow(/沙箱执行器起不来/);
});

it("单入口与调用计数:有动作的步数 == 执行器被调用次数 == 模型被调用次数", async () => {
  const model = stubClient([ACTION, ACTION, ACTION]);
  const executor = fakeExecutor([OK, OK, OK]);
  const result = await runAgentSession(
    requestOf({ model, executor: executor.executor, maxSteps: 3 }),
  );

  expect(result.steps).toHaveLength(3);
  expect(executor.requests).toHaveLength(3);
  expect(model.calls).toHaveLength(3);
  // 步号从 1 起、连续、与协议轮号一一对应(报告侧左连接的前提)。
  expect(executor.requests.map((request) => request.step)).toEqual([1, 2, 3]);
  expect(result.turns.map((turn) => (turn.kind === "response" ? turn.round : -1))).toEqual([
    1, 2, 3,
  ]);
});

it("零步会话:maxSteps 为 0 时一次调用都没有,形状仍然合法", async () => {
  const model = stubClient([]);
  const result = await runAgentSession(
    requestOf({ model, executor: fakeExecutor([]).executor, maxSteps: 0 }),
  );

  expect(result.termination).toBe("max-steps");
  expect(result.atStep).toBe(0);
  expect(result.steps).toEqual([]);
  expect(result.prompts).toEqual([]);
  expect(model.calls).toHaveLength(0);
});

it("atMs 是相对会话起点的偏移,harnessMs 是 sendMs 的补集", async () => {
  const clock = clockOf();
  const model = {
    send: async (): Promise<ModelResponse> => {
      clock.advance(100);
      return {
        text: "",
        finishReason: "tool_calls",
        usage: {},
        toolCalls: ACTION_TOOL_CALLS,
      };
    },
  };
  const executor = fakeExecutor([
    () => {
      clock.advance(30);
      return OK;
    },
    () => {
      clock.advance(30);
      return OK;
    },
  ]);
  const result = await runAgentSession(
    requestOf({
      model,
      executor: executor.executor,
      maxSteps: 2,
      now: clock.now,
    }),
  );

  // 第一步:起点 0,模型 100ms,沙箱 30ms。
  expect(result.steps[0]).toMatchObject({ atMs: 0, harnessMs: 30 });
  // 第二步:起点就是第一步结束的时刻(130)。
  expect(result.steps[1]).toMatchObject({ atMs: 130, harnessMs: 30 });
  // sendMs + harnessMs 就是整步。
  for (const [index, step] of result.steps.entries()) {
    const turn = result.turns[index];
    expect(turn?.kind).toBe("response");
    if (turn?.kind !== "response") return;
    const nextAt = result.steps[index + 1]?.atMs;
    if (nextAt !== undefined) {
      expect(nextAt - step.atMs).toBe(turn.sendMs + step.harnessMs);
    }
  }
});

it("默认步数上限取自常量(不在这里写第二个 120)", async () => {
  expect(AGENT_MAX_STEPS).toBe(120);
});

it("有没有候选就是成功档与失败档的分界(与终止原因无关)", async () => {
  const model = stubClient([toolCall("evaluate", "{}")]);
  const withCandidate = await runAgentSession(
    requestOf({
      model,
      maxSteps: 1,
      executor: fakeExecutor([{ ...OK, submission: SUBMISSION, evaluateCall: 1 }]).executor,
    }),
  );
  expect(hasCandidates(withCandidate)).toBe(true);

  const empty = await runAgentSession(
    requestOf({
      model: stubClient([ACTION]),
      maxSteps: 1,
      executor: fakeExecutor([OK]).executor,
    }),
  );
  expect(empty.termination).toBe("max-steps");
  expect(hasCandidates(empty)).toBe(false);
});

it("截断重试那一枪死在连接上:transport 末行仍记下用了两枪", async () => {
  const model = stubClient([
    reply("ls", { finishReason: "length" }),
    fail(new Error("ECONNRESET")),
  ]);
  const result = await runAgentSession(requestOf({ model, executor: fakeExecutor([]).executor }));

  expect(result.termination).toBe("transport");
  expect(result.steps).toEqual([]);
  // 与「一枪就死」在诊断上是两件事:后者是运气,前者先说「模型话太多」。
  expect(result.turns).toEqual([{ kind: "transport", round: 1, attempts: 2 }]);
});

// ── 会话级续跑(断连不等于整场作废) ──────────────────────────────────────────
//
// 重试层(`retry.ts`)只在一**步**之内退避几秒;它救不回来的是「这条链路上游通了不通」。
// 那时会话级的答案是「等一下接着跑」:重发的不是一次调用,而是同一份 history——模型那边什么都
// 没发生,历史不该多一个字。

/** 一次「重试层已经耗尽了,但性质上还可以再给一次机会」的传输失败。 */
const exhausted = (kind: TransportFailureKind = "network"): TransportExhausted =>
  new TransportExhausted("重试 2 次后仍失败(共 3 次尝试)", {
    retryable: true,
    kind,
  });

/** 只记录、不真等的续跑等待:断言「等了多久」而不用花 15 秒。 */
const resumeRecorder = () => {
  const waits: number[] = [];
  return {
    waits,
    waitForResume: async (ms: number): Promise<number> => {
      waits.push(ms);
      return ms;
    },
  };
};

it("断在可重试的传输失败上:等一会儿接着跑,断的那一步不重复计步", async () => {
  // 剧本:第 1 步跑完 → 第 2 步首发耗尽 → 续跑后同一步第二次成功 → 第 3 步收工。
  const model = stubClient([ACTION, fail(exhausted()), ACTION, FINISH]);
  const executor = fakeExecutor([OK, OK, FINISHED]);
  const { waits, waitForResume } = resumeRecorder();
  const result = await runAgentSession(
    requestOf({ model, executor: executor.executor, waitForResume }),
  );

  expect(result.termination).toBe("done");
  // 三步:断掉的那一步没有白占一格(步是模型的动作预算,不是链路的运气)。
  expect(result.steps.map((step) => step.action.kind)).toEqual(["bash", "bash", "done"]);
  // 账仍算在同一步上:两枪(一次耗尽、一次续跑成功)。
  expect(result.turns.map((turn) => [turn.kind, turn.round, turn.attempts])).toEqual([
    ["response", 1, 1],
    ["response", 2, 2],
    ["response", 3, 1],
  ]);
  expect(waits).toEqual([SESSION_RESUME_DELAY.initialMs]);
  // 档案要能自证:断在第 2 步、断在网络级、等了多久。
  expect(result.resumed).toEqual([
    { atStep: 2, kind: "network", waitMs: SESSION_RESUME_DELAY.initialMs },
  ]);
});

it("续跑等待按 15s → 30s → 60s 递增,第 4 次断开就收口", async () => {
  const model = stubClient([
    fail(exhausted()),
    fail(exhausted()),
    fail(exhausted()),
    fail(exhausted()),
  ]);
  const { waits, waitForResume } = resumeRecorder();
  const result = await runAgentSession(
    requestOf({ model, executor: fakeExecutor([]).executor, waitForResume }),
  );

  expect(result.termination).toBe("transport");
  expect(result.atStep).toBe(0);
  // 限额是「抖动」的量级,不是「今天这条链通不通」的量级。
  expect(waits).toEqual([15_000, 30_000, 60_000]);
  expect(result.resumed).toHaveLength(3);
  // 四枪全算在同一行上:这一行是「本来要成为第 1 步」的账。
  expect(result.turns).toEqual([{ kind: "transport", round: 1, attempts: 4 }]);
});

it("不可重试的传输失败不续跑:400 续跑一万次也一样", async () => {
  const model = stubClient([
    fail(
      new TransportExhausted("不可重试的错误:HTTP 400", {
        retryable: false,
        kind: "server",
      }),
    ),
  ]);
  const { waits, waitForResume } = resumeRecorder();
  const result = await runAgentSession(
    requestOf({ model, executor: fakeExecutor([]).executor, waitForResume }),
  );

  expect(result.termination).toBe("transport");
  expect(waits).toEqual([]);
  expect(result.resumed).toEqual([]);
});

it("墙钟到点不再续跑:续跑等待不进 active 墙钟,但额度用完了就是完了", async () => {
  const clock = clockOf();
  const model = {
    send: async (): Promise<ModelResponse> => {
      // 这一枪本身把 active 墙钟推过了上限。
      clock.advance(2_000);
      throw exhausted();
    },
  };
  const { waits, waitForResume } = resumeRecorder();
  const result = await runAgentSession(
    requestOf({
      model,
      executor: fakeExecutor([]).executor,
      totalWallClockMs: 1_000,
      activeElapsedMs: () => clock.now(),
      now: () => clock.now(),
      waitForResume,
    }),
  );

  expect(result.termination).toBe("transport");
  expect(waits).toEqual([]);
  expect(result.resumed).toEqual([]);
});

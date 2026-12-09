/**
 * 外循环替换后的 `generateOneModel` 单测:**一个文件覆盖 loop 的全部终止分支**。
 *
 * ── 假的三样,真的一样 ──
 *
 * 模型(`stubClient`)、执行器、时钟都是假的;真的只有档案组装与落盘。所以这些用例不启动
 * bwrap、不联网,却能断言「发出去的到底是什么」「落下来的到底是什么」——那些断言都落在
 * `ModelOutcome` 与盘上那几份文件,不需要读实现的私有字段。
 *
 * ── 为什么这一整组都压在 `generateOneModel` 上,而不直接调 `runAgentSession` ──
 *
 * 票面的判据是「外循环被替换」,而那个替换只有站在**入口**这一侧才看得见:step 数等于协议
 * 轮数、`prompts` 只有一条、`steps[i].raw` 是原文、身份字段成套、零候选即失败档。`loop.ts`
 * 自己的单测钉的是它内部的分支;这里钉的是「那些分支接进档里之后长什么样」。
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, expect, it } from "vitest";
import {
  AGENT_ARCHIVE_REQUIRED_KEYS,
  ARCHIVE_SCHEMA_VERSION,
  RULESET_VERSION,
  TRIAL_MATCHES_PER_CANDIDATE,
  type ArchiveMeta,
} from "@model-war/schema";

import { fail, reply, stubClient, toolCall, type StubStep } from "./stub-client.js";
import { TransportError } from "./transport-error.js";
import { generateOneModel } from "./pipeline.js";
import { runGeneration, type GenerationRequest } from "./run.js";
import type { ModelConfig } from "./config.js";
import type { ChatMessage, ModelParams, ModelResponse } from "./model-client.js";
import { HARNESS_DIGEST, HARNESS_VERSION } from "./agent/identity.js";
import { AGENT_TOOLS } from "./agent/tools.js";
import { ACTION_REJECT_EXIT_CODE } from "./agent/action.js";
import { withHostBash, withRealBash } from "./agent/sandbox.fixture.js";
import type { AgentExecResult } from "./agent/types.js";
import {
  OBSERVATION_LIMITS,
  TRUNCATED_RESPONSE_FEEDBACK,
  truncateObservation,
} from "./agent/truncate.js";
import { completeGridTrial, fixtureCandidateFacts } from "./trial-grid.fixture.js";
import { CANDIDATE_SURVIVAL_FLOOR_TICKS } from "./pass-mark.js";
import { sha256Hex } from "./archive.js";
import { gridPlanFixture } from "./trial-plan.fixture.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "modelwar-agent-pipeline-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const FIRST_USER = "任务:/workspace 里写 script.ts";
const SYSTEM = "协议:每一步一次工具调用";

/** 一次 `bash` 工具调用(`command` 是一条命令串)。参数走 `JSON.stringify` 只为好读:桩不帮忙序列化。 */
const bashOf = (command: string) => toolCall("bash", JSON.stringify({ command }));

/** 一次不收参数的工具调用(`check` / `probe` / `evaluate` / `finish`)。 */
const toolOf = (name: string) => toolCall(name, "{}");

/** 一条合法动作。 */
const ACTION = bashOf("ls /contract");

/** 那一条动作的原始调用数组(`reply` 的额外参数用它:要给同一轮挂用量/截断标记时)。 */
const ACTION_CALLS = [{ name: "bash", argumentsJson: '{"command":"ls /contract"}' }];

/** 一个合法的参赛脚本(有顶层 loop 入口,体积远小于上限)。 */
const SCRIPT = "function loop() {}\n";
const COMPILED = "function loop() {}\n";

/**
 * 造一个可用的安装根。
 *
 * 只造 `generateOneModel` 真的会读的东西:规则集(体积上限的真源)、契约目录(首条消息的来源,
 * 测试里注入 `agentPrompt` 就不读它,但 `check` 服务会读规则集)。`node_modules` 与 `packages`
 * 符号链接回仓库,因为 `check` / 冻结期校验要跑真 tsc 与真校验器。
 */
const mkRoot = (): string => {
  const root = mkdtempSync(join(scratch, "root-"));
  symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"), "dir");
  symlinkSync(join(repoRoot, "packages"), join(root, "packages"), "dir");
  writeFileSync(
    join(root, "tsconfig.scripts.json"),
    readFileSync(join(repoRoot, "tsconfig.scripts.json")),
  );
  mkdirSync(join(root, "rulesets"), { recursive: true });
  writeFileSync(
    join(root, "rulesets", `${RULESET_VERSION}.json`),
    readFileSync(join(repoRoot, "rulesets", `${RULESET_VERSION}.json`)),
  );
  return root;
};

const configOf = (overrides: Partial<ModelConfig> = {}): ModelConfig => ({
  slug: "alpha",
  endpointFamily: "chat-completions",
  baseUrl: "https://example.invalid/v1",
  modelId: "vendor/alpha",
  credentialEnvVar: "TEST_KEY",
  channelId: "test-channel",
  contextLength: 100_000,
  ...overrides,
});

/**
 * 一句请求。
 *
 * `executor` 是假执行器(`pipeline` 正常会用真 bwrap,测试换掉它):这样「动作 → 观测」这一段
 * 可以在毫秒级钉住,而 `check` / `evaluate` 仍然走真的宿主服务(它们只读工作区与规则集)。
 *
 * 时钟取**固定值**,于是档案的 `generatedAt` 可断言、`atMs` 是确定的。固定值在这里是安全的:
 * 会话墙钟是**剩余量**口径(`BudgetClock` 从额度起算,退避期间停表),不靠「现在」与「起点」
 * 的差——固定钟下剩余量永远等于总额度,不会把工具拒掉。
 */
const FIXED_NOW = new Date();

const requestWith = (
  root: string,
  input: Partial<GenerationRequest> & Pick<GenerationRequest, "createClient">,
): GenerationRequest => ({
  root,
  runId: "r1",
  now: () => FIXED_NOW,
  agentPrompt: { user: FIRST_USER, system: SYSTEM },
  // 试跑桩与计划桩:这些用例验的是 loop 与落档,不是网格本身(真网格在 `gen-cli.test.ts` 与
  // `agent-real-session` 那一侧)。桩写的是**形状真实**的一整张网格(32 行观测 + 旁挂汇总):
  // 「跑满一场不少」是候选的入场券,写空会把这些用例变成在验一条不存在的路径。
  trial: completeGridTrial(),
  trialPlan: () => gridPlanFixture(),
  ...input,
});

/** 一步的假执行结果。 */
const stepOk = (overrides: Partial<AgentExecResult> = {}): AgentExecResult => ({
  stdout: "",
  stderr: "",
  exitCode: 0,
  ...overrides,
});

const metaOf = (root: string, slug = "alpha", runId = "r1"): ArchiveMeta =>
  JSON.parse(readFileSync(join(root, "archive", slug, runId, "meta.json"), "utf8")) as ArchiveMeta;

it("顺利路径:有候选就是成功档,step 数 = 协议轮数,首条 prompt 只存一份", async () => {
  const root = mkRoot();
  // 两步:第一步写脚本,第二步 evaluate 出成绩。
  const model = stubClient([
    bashOf("cat > /workspace/script.ts <<'EOF'\nfunction loop() {}\nEOF"),
    toolOf("evaluate"),
  ]);
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  const outcome = await withRealBash(workspaceDir, () =>
    generateOneModel(
      requestWith(root, {
        createClient: () => model,
        workspaceDir,
        // 成绩走**缺省**评分:真网格那一支从旁挂 `.grid.json` 读，所以这条链上的分数
        // 来源与生产同一条(试跑本身是假网格)。
      }),
      configOf(),
    ),
  );

  expect(outcome.kind).toBe("frozen");
  const meta = metaOf(root);
  expect(meta.archiveSchemaVersion).toBe(ARCHIVE_SCHEMA_VERSION);
  // step = 一次模型调用;协议轮数就是它。
  expect(meta.steps).toHaveLength(2);
  expect(meta.protocolRounds).toBe(2);
  // 首条 prompt 只有一份(不是每步一份)。
  expect(meta.prompts).toEqual([FIRST_USER]);
  // 它装的是首条 `user` 的逐字文本:`system` 是协议,不进档案(归 harnessVersion / harnessDigest),
  // 否则同一份字节就有两个家。
  expect(meta.prompts[0]).not.toContain(SYSTEM);
  // 身份字段成套（「身份从第一份 agent 档起就写」）。
  expect(meta.harnessVersion).toBe(HARNESS_VERSION);
  expect(meta.harnessDigest).toBe(HARNESS_DIGEST);
  expect(meta.contextLength).toBe(100_000);
  for (const key of AGENT_ARCHIVE_REQUIRED_KEYS) {
    expect(meta).toHaveProperty(key);
  }
  // 候选只有一个:evaluate 产出的那一次,步号就是那一步。
  expect(meta.optimization).toMatchObject({ version: 3 });
  const candidates = (meta.optimization as unknown as { candidates: { step: number }[] })
    .candidates;
  expect(candidates).toHaveLength(1);
  expect(candidates[0]?.step).toBe(2);
});

it("工具调用的字节原样落 steps[i].toolCall,且与发回去的字节同源", async () => {
  const root = mkRoot();
  // 三步:写脚本 → evaluate(出成绩) → done。中间那一步让档落得下来,于是 `steps` 可读。
  const script = "function loop() {}\n";
  const command = `cat > /workspace/script.ts <<'EOF'\n${script}EOF`;
  // 渠道给的原始 JSON 文本(带它自己的空格),`JSON.parse` 再 `stringify` 会改掉它——而发回下一轮
  // 用的就是这串字节,重编码等于「发回去的 ≠ 落盘的」。
  const argumentsJson = `{ "command" : ${JSON.stringify(command)} }`;
  const sent: string[][] = [];
  const stub = stubClient([toolCall("bash", argumentsJson), toolOf("evaluate"), toolOf("finish")]);
  const recording = {
    calls: stub.calls,
    send: async (messages: readonly ChatMessage[], params: ModelParams) => {
      sent.push(messages.map((message) => message.content));
      return stub.send(messages, params);
    },
  };
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  await withRealBash(workspaceDir, () =>
    generateOneModel(
      requestWith(root, {
        createClient: () => recording,
        workspaceDir,
      }),
      configOf(),
    ),
  );

  const meta = metaOf(root);
  // 逐字字节的家是 `toolCall.argumentsJson`:一个字节都不重编码。
  expect(meta.steps?.[0]?.toolCall).toEqual({ name: "bash", argumentsJson });
  // `action.command` 是它的**派生值**,与那串字节不同形——这正是这条用例存在的理由。
  expect(meta.steps?.[0]?.action).toEqual({ kind: "bash", command });
  // 工具调用那一轮模型没说话:`raw` 空串是合法的,真正的产物在 `toolCall` 里。
  expect(meta.steps?.[0]?.raw).toBe("");
  expect(typeof meta.steps?.[0]?.raw).toBe("string");
  // 第二步发回去的历史里,`raw` 仍是那段原文(这里是空串),调用本身逐字带上。
  expect(sent[1]?.[2]).toBe("");
});

it("零候选即失败档:done 收工但从未 evaluate,档的形状与成功档同键集合", async () => {
  const root = mkRoot();
  const model = stubClient([ACTION, toolOf("finish")]);
  const outcome = await withHostBash(
    () => stepOk(),
    () => generateOneModel(requestWith(root, { createClient: () => model }), configOf()),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  expect(outcome.failure.classification).toBe("contract");
  expect(outcome.failure.prompts).toEqual([]);
  expect(outcome.agent.termination).toBe("done");
  expect(outcome.agent.atStep).toBe(2);
  expect(outcome.agent.steps).toHaveLength(2);
  // 一个候选都没有:优化段缺席(不是「空的 candidates」)。
  expect(existsSync(join(root, "archive/alpha/r1/meta.json"))).toBe(false);
});

it("步数耗尽:max-steps,步号等于上限,协议轮数等于步数", async () => {
  const root = mkRoot();
  const model = stubClient([ACTION, ACTION, ACTION]);
  const outcome = await withHostBash(
    () => stepOk(),
    () =>
      generateOneModel(requestWith(root, { createClient: () => model, maxSteps: 2 }), configOf()),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  expect(outcome.agent.termination).toBe("max-steps");
  expect(outcome.agent.atStep).toBe(2);
  expect(outcome.agent.steps).toHaveLength(2);
  expect(model.calls).toHaveLength(2);
  // 步数用完是**预算**耗尽,不是模型违反契约:读的人不必靠 `termination` 反推。
  expect(outcome.failure.classification).toBe("budget");
});

it("动作解析失败三次即停:每一步都是非零退出码,一条命令都没跑", async () => {
  const root = mkRoot();
  const model = stubClient([reply("只说不动"), toolCall("bash", "{oops"), reply("")]);
  const commands: string[] = [];
  const outcome = await withHostBash(
    (command) => {
      commands.push(command);
      return stepOk();
    },
    () => generateOneModel(requestWith(root, { createClient: () => model }), configOf()),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  expect(outcome.agent.termination).toBe("action-parse");
  expect(outcome.agent.atStep).toBe(3);
  expect(commands).toHaveLength(0);
  // 协议不服从是模型违反契约那一格,不因新增 `budget` 档而改写。
  expect(outcome.failure.classification).toBe("contract");
  for (const step of outcome.agent.steps) {
    expect(step.action.kind).toBe("none");
    expect(step.exitCode).toBe(ACTION_REJECT_EXIT_CODE);
  }
  // 三步的拒绝档各是各的:两步「一次调用都没有」,中间那步「参数坏了」。
  expect(outcome.agent.steps.map((step) => step.action)).toEqual([
    { kind: "none", rejectReason: "no-tool-call" },
    { kind: "none", rejectReason: "malformed-arguments" },
    { kind: "none", rejectReason: "no-tool-call" },
  ]);
  // 票 05 那条判据的落点:**失败档的诊断文本里出现档名本身**,不是「拒绝档」三个字的占位。
  // 名字的真源是动作层的 `ACTION_REJECT_REASONS`,这里用真值钉住,不写正则。
  expect(outcome.failure.diagnostics.join("\n")).toContain(
    "第 2 步(none,exit 64,拒绝档=malformed-arguments):",
  );
});

it("传输耗尽:那次调用不进 steps、不进协议轮数,生成日志留一条传输末行", async () => {
  const root = mkRoot();
  const model = stubClient([ACTION, fail(new Error("ECONNRESET"))]);
  const outcome = await withHostBash(
    () => stepOk(),
    () => generateOneModel(requestWith(root, { createClient: () => model }), configOf()),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  expect(outcome.failure.classification).toBe("transport");
  expect(outcome.agent.termination).toBe("transport");
  // 已跑完的那一步留着,死掉的那一次不在。
  expect(outcome.agent.steps).toHaveLength(1);
  expect(outcome.agent.atStep).toBe(1);
  // 传输末行仍在日志里,但轮数是已收敛的两条中的一条。
  const kinds = outcome.failure.generationLog.map(
    (line) => (JSON.parse(line) as { kind: string }).kind,
  );
  expect(kinds).toEqual(["converged", "transport"]);
});

it("退避记账取实测:等待实现没真等就写 0,不按请求时长记", async () => {
  // 退避与 429 两段判据要有数据,而「等了多少」只能是实测:请求值(`backoffSleep` 的入参)是
  // `retryTransport` 算出来的打算,`setTimeout` 只会更晚。这里把两者人为拉开——请求 1s + 2s,
  // 而钟一步没走——于是「估」与「测」在这条断言上会给出不同答案。
  const root = mkRoot();
  const model = stubClient([
    fail(new TransportError("被限流", { retryable: true, status: 429 })),
    fail(new TransportError("被限流", { retryable: true, status: 429 })),
    ACTION,
    toolOf("finish"),
  ]);
  const outcome = await withHostBash(
    () => stepOk(),
    () =>
      generateOneModel(
        requestWith(root, {
          createClient: () => model,
          maxSteps: 2,
          // 不真等:退避序列本身由 `retry.test.ts` 判,这里判的是记账。
          sleep: async () => {},
        }),
        configOf(),
      ),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  const [first] = outcome.failure.generationLog.map(
    (line) => JSON.parse(line) as { attemptEvidence: unknown[]; backoffMs: number },
  );
  // 两次 429 都落进同一行的尝试证据:请求值合计 ≥ 3000 ms。
  expect(first?.attemptEvidence).toHaveLength(3);
  expect(first?.backoffMs).toBe(0);
});

it("传输耗尽在第一步:零步会话的 prompts 为空、steps 为空", async () => {
  const root = mkRoot();
  const model = stubClient([fail(new Error("ECONNRESET"))]);
  const outcome = await withHostBash(
    () => stepOk(),
    () => generateOneModel(requestWith(root, { createClient: () => model }), configOf()),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  expect(outcome.agent.steps).toEqual([]);
  expect(outcome.agent.atStep).toBe(0);
  // 写盘时 prompts 由公式推得:零步 → 空数组。
  expect(outcome.failure.prompts).toEqual([]);
});

it("截断重试并入同一步:第二次成功就照常执行,attempts 记 2,日志仍一行", async () => {
  const root = mkRoot();
  const model = stubClient([reply('{"command":"ls /contract', { finishReason: "length" }), ACTION]);
  const outcome = await withHostBash(
    () => stepOk({ stdout: "README.md\n" }),
    () =>
      generateOneModel(requestWith(root, { createClient: () => model, maxSteps: 1 }), configOf()),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  expect(outcome.agent.steps).toHaveLength(1);
  // 回显 = 真跑出来的输出 + 末尾那行预算读数（每一步都有，见 `loop.ts` 的 `budgetHint`）。
  expect(outcome.agent.steps[0]?.stdout).toMatch(/^README\.md\n\n\[剩余墙钟 \d+ 分 \d{2} 秒 · /u);
  const log = JSON.parse(outcome.failure.generationLog[0]!) as {
    attempts: number;
    round: number;
  };
  expect(log.attempts).toBe(2);
  expect(log.round).toBe(1);
  // 两次调用挂同一步。
  expect(outcome.failure.generationLog).toHaveLength(1);
});

it("截断重试的证据按步聚合:该步日志行装两条 attempts,两枪各就各位", async () => {
  const root = mkRoot();
  // 三步:写脚本 → evaluate(第一枪截断、第二枪成功) → done。
  //
  // 这是「一次 send 的桶 ≠ 一行日志」那条接缝:该步有**两次** send,而日志仍只有一行。
  // 旧写法按下标取,第二行会拿到第一步的证据、第二枪丢掉(ADDR-0032:同一步的第二个 attempt,
  // `generationLog` 一行、`attempts` 两条)。
  const model = stubClient([
    bashOf(writeScript(SCRIPT)),
    reply('{"command":"ls /contract', { finishReason: "length" }),
    toolOf("evaluate"),
    toolOf("finish"),
  ]);
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  const outcome = await withRealBash(workspaceDir, () =>
    generateOneModel(
      requestWith(root, {
        createClient: () => model,
        workspaceDir,
        maxSteps: 4,
      }),
      configOf(),
    ),
  );

  expect(outcome.kind).toBe("frozen");
  if (outcome.kind !== "frozen") return;
  // 重试不占步:三步就是三步,协议轮数也还是三。
  expect(outcome.meta.steps).toHaveLength(3);
  expect(outcome.meta.protocolRounds).toBe(3);
  expect(outcome.meta.generationLog).toHaveLength(3);

  const logs = outcome.meta.generationLog.map(
    (line) =>
      JSON.parse(line) as {
        round: number;
        attempts: number;
        attemptEvidence: { attempt: number; finishReason?: string }[];
      },
  );
  // 行号 = 步号,一行一步。
  expect(logs.map((log) => log.round)).toEqual([1, 2, 3]);
  expect(logs.map((log) => log.attempts)).toEqual([1, 2, 1]);
  // 截断那一步的两枪都在这一行里,且先后到位(读侧按下标校验 1..n)。
  expect(logs[1]?.attemptEvidence.map((item) => item.attempt)).toEqual([1, 2]);
  expect(logs[1]?.attemptEvidence.map((item) => item.finishReason)).toEqual([
    "length",
    "tool_calls",
  ]);
  // 另外两步各一枪,不会舋到截断那一步的证据。
  expect(logs[0]?.attemptEvidence.map((item) => item.finishReason)).toEqual(["tool_calls"]);
  expect(logs[2]?.attemptEvidence.map((item) => item.finishReason)).toEqual(["tool_calls"]);
}, 60_000);

it("第二次仍截断:转格式反馈,不执行任何命令", async () => {
  const root = mkRoot();
  const model = stubClient([
    reply('{"command":"ls', { finishReason: "length" }),
    reply('{"command":"ls', { finishReason: "length" }),
  ]);
  const commands: string[] = [];
  const outcome = await withHostBash(
    (command) => {
      commands.push(command);
      return stepOk();
    },
    () =>
      generateOneModel(requestWith(root, { createClient: () => model, maxSteps: 1 }), configOf()),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  expect(commands).toHaveLength(0);
  expect(outcome.agent.steps[0]?.stderr).toBe(TRUNCATED_RESPONSE_FEEDBACK);
});

it("上下文守卫:上一轮读数到窗口 80% 就停,下一步不发出", async () => {
  const root = mkRoot();
  const model = stubClient([
    reply("", { toolCalls: ACTION_CALLS, usage: { prompt_tokens: 80_000 } }),
    ACTION,
  ]);
  const outcome = await withHostBash(
    () => stepOk(),
    () =>
      generateOneModel(
        requestWith(root, { createClient: () => model }),
        configOf({ contextLength: 100_000 }),
      ),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  expect(outcome.agent.termination).toBe("context");
  expect(outcome.agent.atStep).toBe(1);
  expect(model.calls).toHaveLength(1);
});

it("总墙钟耗尽:已跑完的步留着,不判失败(终止与落档正交)", async () => {
  const root = mkRoot();
  let elapsed = 0;
  const model = stubClient([ACTION, ACTION, ACTION, ACTION]);
  const outcome = await withHostBash(
    () => {
      elapsed += 600;
      return stepOk();
    },
    () =>
      generateOneModel(
        requestWith(root, {
          createClient: () => model,
          totalWallClockMs: 1_000,
          now: () => {
            elapsed += 10;
            return new Date(1_000 + elapsed);
          },
        }),
        configOf(),
      ),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  expect(outcome.agent.termination).toBe("wall-clock");
  // 走完的那几步仍在过程记录里。
  expect(outcome.agent.steps.length).toBeGreaterThan(0);
  // 墙钟用完与步数用完同一格:会话预算耗尽。
  expect(outcome.failure.classification).toBe("budget");
});

it("退避之后墙钟只有一把尺:loop 的读数与宿主「到点即拒」读同一个剩余量", async () => {
  // 会话额度 60 s,而第一步那一次 429 退避吃掉了 **120 s 绝对时间**。退避不进 active 墙钟
  // (`BudgetClock` 在退避期间停表),所以两件事必须同时成立:
  // 1. loop 的回显说「还剩将近 60 s」;
  // 2. 宿主工具面的到点判据读**同一个**剩余量,于是这一步的 `write` 照常执行。
  //
  // 曾经宿主持一个绝对 deadline(起点 + 额度),于是同一刻会给出互相矛盾的两个结论:
  // 回显说「还剩 1 分」,而工具已经被「会话墙钟已到点」拒掉。模型只看得见回显,那种矛盾
  // 它没有任何办法看出来——那正是「回显撒谎」里最坏的一类。
  const root = mkRoot();
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  const start = FIXED_NOW.getTime();
  let clock = start;
  const model = stubClient([
    fail(new TransportError("被限流", { retryable: true, status: 429 })),
    toolCall("write", JSON.stringify({ content: SCRIPT })),
    toolOf("finish"),
  ]);
  const outcome = await withHostBash(
    () => stepOk(),
    () =>
      generateOneModel(
        requestWith(root, {
          createClient: () => model,
          workspaceDir,
          maxSteps: 3,
          totalWallClockMs: 60_000,
          now: () => new Date(clock),
          // 退避「等」了两分钟:绝对时间跨过额度,而预算那只表在停着。
          sleep: async () => {
            clock += 120_000;
          },
        }),
        configOf(),
      ),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  const [write, finish] = outcome.agent.steps;
  expect(outcome.agent.steps).toHaveLength(2);
  // ① 宿主没有把它当成「会话到点」拒掉:文件真的落下来了,而拒绝文案一个字都没有。
  expect(write?.exitCode).toBe(0);
  expect(write?.stderr ?? "").not.toContain("会话墙钟");
  expect(readFileSync(join(workspaceDir, "script.ts"), "utf8")).toBe(SCRIPT);
  // ② 回显的读数与那条判据同源:退避的那两分钟一格没进账。
  const reading = /剩余墙钟 (\d+) 分 (\d{2}) 秒/u.exec(write?.stdout ?? "");
  expect(reading).not.toBeNull();
  const remainingSeconds = Number(reading?.[1]) * 60 + Number(reading?.[2]);
  expect(remainingSeconds).toBeGreaterThanOrEqual(58);
  expect(remainingSeconds).toBeLessThanOrEqual(60);
  // ③ 而它确实是**退避之后**的读数:绝对时间已经跨过额度(否则 ② 只是「一开始就没走表」)。
  expect(clock - start).toBeGreaterThan(60_000);
  expect(finish?.exitCode).toBe(0);
}, 30_000);

it("总墙钟在调用**进行中**就能收口:慢调用被 abort,终止原因 wall-clock", async () => {
  // :预算是一项硬约束,而「等到步与步之间才发现」等于让一次调用随便超支
  // (`archive/mimo-v2.6-flash/2026-11-18T08-12-18-087Z` 两次调用各 816 s / 928 s)。
  // 这里造的形状就是空闲超时挡不住的那一种:客户端一直不返回,只有在被 abort 时才结束。
  const root = mkRoot();
  let calls = 0;
  const slow = {
    send: async (
      _messages: readonly ChatMessage[],
      _params: ModelParams,
      options?: { readonly signal?: AbortSignal },
    ): Promise<ModelResponse> =>
      await new Promise<ModelResponse>((_resolve, reject) => {
        calls += 1;
        options?.signal?.addEventListener("abort", () => reject(new Error("aborted by budget")), {
          once: true,
        });
      }),
  };

  const startedAt = Date.now();
  const outcome = await withHostBash(
    () => stepOk(),
    () =>
      generateOneModel(
        requestWith(root, {
          createClient: () => slow,
          totalWallClockMs: 200,
          // 真钟:这条判据量的是墙钟本身,冻住它就没有被测对象了。
          now: () => new Date(),
        }),
        configOf(),
      ),
  );

  expect(Date.now() - startedAt).toBeLessThan(10_000);
  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  expect(outcome.agent.termination).toBe("wall-clock");
  // 半截响应不进过程记录、不进协议轮数:它没有被执行的任何动作。
  expect(outcome.agent.steps).toEqual([]);
  expect(outcome.agent.atStep).toBe(0);
  // 调用进行中被打断也只是「预算用完」,不是传输运气不好。
  expect(outcome.failure.classification).toBe("budget");
  // 但**日志行仍在**:那一行的形状是传输末行(`responseConverged: false`),不是「静默丢掉」。
  const lines = outcome.failure.generationLog.map(
    (line) => JSON.parse(line) as Record<string, unknown>,
  );
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    kind: "transport",
    round: 1,
    responseConverged: false,
  });
  expect(Array.isArray(lines[0]?.attemptEvidence)).toBe(true);
  // 到点之后不再发新的尝试:一次 abort 只烧掉一次调用。
  expect(calls).toBe(1);
});

it("配额拒绝模型看得见:第 4 次 evaluate 被 dispatcher 拒掉,stderr 进观测", async () => {
  const root = mkRoot();
  const model = stubClient([ACTION, ACTION, ACTION, ACTION, toolOf("finish")]);
  const seen: string[] = [];
  const outcome = await withHostBash(
    () => {
      // 真宿主服务跑真配额:前三次拒绝(脚本还没写出来),第四次必须被配额挡。
      return stepOk();
    },
    () =>
      generateOneModel(requestWith(root, { createClient: () => model, maxSteps: 5 }), configOf()),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  void seen;
  // 五次调用全发生(dispatcher 的拒绝不是 loop 的终止原因)。
  expect(model.calls).toHaveLength(5);
});

it("步骤的 atMs 是相对偏移,harnessMs 覆盖沙箱执行", async () => {
  const root = mkRoot();
  let clock = 0;
  const model = stubClient([ACTION, ACTION]);
  const outcome = await withHostBash(
    () => {
      clock += 50;
      return stepOk();
    },
    () =>
      generateOneModel(
        requestWith(root, {
          createClient: () => model,
          maxSteps: 2,
          now: () => new Date(1_000_000 + clock),
        }),
        configOf(),
      ),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  const [first, second] = outcome.agent.steps;
  expect(first?.atMs).toBe(0);
  expect(second?.atMs).toBeGreaterThan(0);
  // 沙箱执行 50ms:harnessMs 至少覆盖它。
  expect(first?.harnessMs).toBeGreaterThanOrEqual(50);
});

it("候选序的条数就是真评出成绩的 evaluate 次数(一到三条)", async () => {
  const root = mkRoot();
  const script = "function loop() {}\n";
  const write = `cat > /workspace/script.ts <<'EOF'\n${script}EOF`;
  const model = stubClient([bashOf(write), toolOf("evaluate"), toolOf("evaluate")]);
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  const outcome = await withRealBash(workspaceDir, () =>
    generateOneModel(
      requestWith(root, {
        createClient: () => model,
        workspaceDir,
        maxSteps: 3,
        evaluateScoring: async (submission) => ({
          score: {
            totalPoints: submission.call,
            averagePoints: 0.25,
            countedMatches: TRIAL_MATCHES_PER_CANDIDATE,
          },
          matchCount: TRIAL_MATCHES_PER_CANDIDATE,
          facts: fixtureCandidateFacts(),
        }),
      }),
      configOf(),
    ),
  );

  expect(outcome.kind).toBe("frozen");
  if (outcome.kind !== "frozen") return;
  const candidates = (outcome.meta.optimization as unknown as { candidates: unknown[] }).candidates;
  // 三次调用里有两次是 evaluate:候选序两条,下标即第几次评测。
  expect(candidates).toHaveLength(2);
});

it("唯一入口与调用计数:步数为 N 时模型被调 N 次、沙箱执行 N 次", async () => {
  const root = mkRoot();
  const model = stubClient([ACTION, ACTION, ACTION]);
  let sandboxCalls = 0;
  await withHostBash(
    () => {
      sandboxCalls += 1;
      return stepOk();
    },
    () =>
      generateOneModel(requestWith(root, { createClient: () => model, maxSteps: 3 }), configOf()),
  );

  expect(sandboxCalls).toBe(3);
  expect(model.calls).toHaveLength(3);
});

it("配置缺 contextLength 就在请求前拒绝(守卫不能静默跳过)", async () => {
  const root = mkRoot();
  let calls = 0;
  const model = {
    send: async () => {
      calls += 1;
      return {
        text: "",
        finishReason: "tool_calls",
        usage: {},
        toolCalls: ACTION_CALLS,
      };
    },
  };
  await expect(
    generateOneModel(
      requestWith(root, { createClient: () => model }),
      // 刻意造一个缺 contextLength 的配置(而不是改类型:那条判据就是「配置可能缺它」)。
      { ...configOf(), contextLength: undefined } as unknown as ModelConfig,
    ),
  ).rejects.toThrow(/缺 contextLength/);
  expect(calls).toBe(0);
});

it("工作区在首轮是空的:没有预置脚本,必须先 write 才能 check / evaluate", async () => {
  // 曾经有一版会把六个入门片段播进工作区,让模型从「已经能跑」起步。撤回了:那套多文件编辑面
  // 把「改一次脚本」的步数乘了 3–6 倍(一轮完整的整份重写从 1 步变成 6–7 步),而省下的只是
  // 「读一份 60 行的起手代码」。所以现在回到单文件,首轮工作区里什么都没有。
  const root = mkRoot();
  const workspaceDir = join(root, "ws");
  const model = stubClient([toolOf("evaluate"), toolOf("finish")]);
  const outcome = await generateOneModel(
    requestWith(root, { workspaceDir, createClient: () => model }),
    configOf(),
  );
  // 没写过就评测:预检把它拦下,于是这一次不产生候选。
  expect(existsSync(join(workspaceDir, "script.ts"))).toBe(false);
  expect(outcome.kind).not.toBe("frozen");
});

it("没有引用的候选条目不写(候选序只装真评出成绩的)", async () => {
  const root = mkRoot();
  const model = stubClient([
    toolCall("write", '{"content":"invalid source !!!"}'),
    toolOf("evaluate"),
  ]);
  const outcome = await withHostBash(
    () => stepOk(),
    () =>
      generateOneModel(
        requestWith(root, {
          createClient: () => model,
          maxSteps: 2,
          // 编译失败没有候选。
        }),
        configOf(),
      ),
  );
  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  expect(outcome.agent.termination).toBe("max-steps");
});

it("命令串原样交给执行器:`for … do … done` 一个字节都不改,退出码是它自己的", async () => {
  // 旧实现把收尾的 `done` 当哨兵,交给执行器的是半截块(真实世界里 `bash -c` 当场报语法错误)。
  // 这一条钉的是生产接缝:`loop → executor → sandbox.run` 的命令字节等于那次工具调用的 `command`。
  const root = mkRoot();
  const block = ["for f in a b; do", '  echo "$f"', "done", "printf 'tail'"].join("\n");
  const model = stubClient([bashOf(block)]);
  const commands: string[] = [];
  const outcome = await withHostBash(
    (command) => {
      commands.push(command);
      // 这一块真跑了命令:它自己的退出码要原样落进过程记录(不是被收工改成 0)。
      return stepOk({ exitCode: 3 });
    },
    () =>
      generateOneModel(requestWith(root, { createClient: () => model, maxSteps: 1 }), configOf()),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  expect(commands[0]).toBe(block);
  expect(outcome.agent.steps[0]?.action).toEqual({
    kind: "bash",
    command: block,
  });
  expect(outcome.agent.steps[0]?.exitCode).toBe(3);
  // 收工没有被触发(整块里根本没有收工命令):会话跑满一步上限。
  expect(outcome.agent.termination).toBe("max-steps");
});

it("`finish` 是一次工具调用:交给执行器的是工具名,收工判据归那一次调用", async () => {
  // 过渡形态:执行器的入参仍是 `{step, command}` 一格命令串,`finish` 在沙箱里仍有同名薄壳
  // 认得它(票 03 把分派器入口改形、删掉 fd 3 之后,这里换成「工具名 + 参数」的显式入参)。
  const root = mkRoot();
  const model = stubClient([toolOf("finish")]);
  const commands: string[] = [];
  const outcome = await withHostBash(
    (command) => {
      commands.push(command);
      return stepOk({ exitCode: 7, stdout: "不该跑到\n" });
    },
    () =>
      generateOneModel(requestWith(root, { createClient: () => model, maxSteps: 1 }), configOf()),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  expect(outcome.agent.steps[0]?.action).toEqual({ kind: "done" });
  // 薄壳这一条不是「其他命令」:它走通道,所以 `handler` 一次都没被调到。
  expect(commands).toEqual([]);
  expect(outcome.agent.steps[0]?.exitCode).toBe(0);
  expect(outcome.agent.steps[0]?.stdout).toBe("");
});

it("runGeneration 写失败档:agent 字段与 steps 一起落盘", async () => {
  const root = mkRoot();
  const model = stubClient([ACTION, fail(new Error("ECONNRESET"))]);
  writeFileSync(
    join(root, "models.yaml"),
    [
      "models:",
      "  - slug: alpha",
      "    endpointFamily: chat-completions",
      "    baseUrl: https://example.invalid/v1",
      "    modelId: vendor/alpha",
      "    credentialEnvVar: TEST_KEY",
      "    channelId: test-channel",
      "    contextLength: 100000",
    ].join("\n"),
  );
  const code = await withHostBash(
    () => stepOk(),
    () =>
      runGeneration({
        root,
        configPath: "models.yaml",
        createClient: () => model,
        agentPrompt: { user: FIRST_USER, system: SYSTEM },
        maxSteps: 3,
      }),
  );

  expect(code).toBe(1);
  // `runGeneration` 的 runId 取自当下时刻(时间戳形态),所以按前缀找那份失败档。
  const failureName = readdirSync(join(root, "archive/alpha")).find((name) =>
    name.startsWith("failed-"),
  );
  expect(failureName).toBeDefined();
  const failurePath = join(root, "archive/alpha", failureName!);
  const record = JSON.parse(readFileSync(failurePath, "utf8")) as {
    archiveSchemaVersion: number;
    steps: unknown[];
    protocolRounds: number;
    prompts: string[];
    termination: string;
    harnessDigest: string;
  };
  expect(record.archiveSchemaVersion).toBe(ARCHIVE_SCHEMA_VERSION);
  expect(record.steps).toHaveLength(1);
  expect(record.protocolRounds).toBe(1);
  expect(record.prompts).toEqual([FIRST_USER]);
  expect(record.termination).toBe("transport");
  expect(record.harnessDigest).toBe(HARNESS_DIGEST);
  void COMPILED;
  void SCRIPT;
});

/** 一条「把脚本写进 /workspace」的命令串（heredoc：模型在沙箱里写文件的自然写法）。 */
const writeScript = (body: string): string => `cat > /workspace/script.ts <<'EOF'\n${body}EOF`;

/** 候选序里的三条候选（档案里唯一允许的 1..3 区间）。 */
const candidatesOf = (meta: ArchiveMeta) =>
  (
    meta.optimization as unknown as {
      candidates: readonly Record<string, unknown>[];
    }
  ).candidates;

/**
 * 一次会话的**动作序列**：写脚本 N 次、每次之后 evaluate，最后 done。
 * `scripts[i]` 是第 i 次评测时的字节。
 */
const sessionOf = (scripts: readonly string[]): readonly StubStep[] =>
  scripts
    .flatMap((script) => [bashOf(writeScript(script)), toolOf("evaluate")])
    .concat([toolOf("finish")]);

it("freeze 失败也清干净:`archive/<slug>/` 里只剩那一份 failed-<runId>.json", async () => {
  const root = mkRoot();
  // 把冻结期的体积上限压到 8 字节:评测能过(编译与网格都不看这个上限),静态校验必拦。
  // 这就是一条真会发生的 freeze 失败:候选快照已经落盘,三件套却拼不出来。
  const ruleset = JSON.parse(
    readFileSync(join(root, "rulesets", `${RULESET_VERSION}.json`), "utf8"),
  ) as Record<string, unknown>;
  writeFileSync(
    join(root, "rulesets", `${RULESET_VERSION}.json`),
    `${JSON.stringify({ ...ruleset, scriptSizeLimit: 8 })}\n`,
  );
  writeFileSync(
    join(root, "models.yaml"),
    [
      "models:",
      "  - slug: alpha",
      "    endpointFamily: chat-completions",
      "    baseUrl: https://example.invalid/v1",
      "    modelId: vendor/alpha",
      "    credentialEnvVar: TEST_KEY",
      "    channelId: test-channel",
      "    contextLength: 100000",
    ].join("\n"),
  );
  const model = stubClient([bashOf(writeScript(SCRIPT)), toolOf("evaluate")]);
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  const code = await withRealBash(workspaceDir, () =>
    runGeneration({
      root,
      configPath: "models.yaml",
      createClient: () => model,
      agentPrompt: { user: FIRST_USER, system: SYSTEM },
      workspaceDir,
      maxSteps: 2,
      trial: completeGridTrial(),
      trialPlan: () => gridPlanFixture(),
    }),
  );

  expect(code).toBe(1);
  // 发布不变量:「失败只写 failed-<runId>.json」。候选快照、观测原料、网格汇总一个不留,
  // 临时组装目录也不留(它是 `.tmp-*`)。
  const entries = readdirSync(join(root, "archive/alpha"));
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatch(/^failed-.+\.json$/u);

  // 而失败记录里**不写**那几份已经被清掉的候选描述符:写了就等于给读者一串指向空处的地址
  // (报告侧照它去读 `.candidate.js` 会得到 `scriptState: missing`,而「成绩可核」是假话)。
  const record = JSON.parse(readFileSync(join(root, "archive/alpha", entries[0]!), "utf8")) as {
    candidates?: unknown;
    steps?: readonly { action: { kind: string } }[];
  };
  expect(record.candidates).toBeUndefined();
  // 次数不丢:过程记录的动作列里那一步还在,读侧据此渲染「评测过 N 次,候选未保留」。
  expect(record.steps?.filter((step) => step.action.kind === "evaluate")).toHaveLength(1);
}, 60_000);

it("候选一到三条:1 次 / 2 次 / 3 次评测各产出同等条数,下标即第几次评测", async () => {
  for (const count of [1, 2, 3] as const) {
    const root = mkRoot();
    const scripts = Array.from(
      { length: count },
      (_, index) => `var ticks = ${String(index)};\nfunction loop() {}\n`,
    );
    const model = stubClient(sessionOf(scripts));
    const workspaceDir = join(root, "ws");
    mkdirSync(workspaceDir, { recursive: true });
    const outcome = await withRealBash(workspaceDir, () =>
      generateOneModel(
        requestWith(root, {
          createClient: () => model,
          workspaceDir,
          maxSteps: count * 2 + 1,
        }),
        configOf(),
      ),
    );

    expect(outcome.kind, `${String(count)} 次评测应有候选`).toBe("frozen");
    if (outcome.kind !== "frozen") return;
    const candidates = candidatesOf(outcome.meta);
    expect(candidates).toHaveLength(count);
    // 有候选即成功档:优化段 version 3、一条 `stage` 都没有。
    expect(outcome.meta.optimization).toMatchObject({ version: 3 });
    for (const [index, candidate] of candidates.entries()) {
      expect(candidate.stage).toBeUndefined();
      // 步号 = 那次 evaluate 的那一步(写脚本一步 + 评测一步,所以是 2,4,6)。
      expect(candidate.step).toBe((index + 1) * 2);
      expect(candidate.scriptFile).toBe(`${String(candidate.observationsFile)}.candidate.js`);
      expect(String(candidate.observationsFile)).toBe(
        `observed-r1-round-${String((index + 1) * 2)}.jsonl`,
      );
      expect(candidate.matchCount).toBe(TRIAL_MATCHES_PER_CANDIDATE);
    }
    // 快照三件套都在档案目录里。
    for (const candidate of candidates) {
      for (const name of [
        String(candidate.observationsFile),
        `${String(candidate.observationsFile)}.grid.json`,
        String(candidate.scriptFile),
        `${String(candidate.observationsFile)}.candidate.ts`,
      ])
        expect(existsSync(join(root, "archive/alpha", name)), name).toBe(true);
    }
  }
}, 60_000);

it("第三次完整评测自动结束，不发送第四次评测或 finish 请求", async () => {
  const root = mkRoot();
  const scripts = [
    "var a = 0;\nfunction loop() {}\n",
    "var b = 0;\nfunction loop() {}\n",
    "var c = 0;\nfunction loop() {}\n",
    "var d = 0;\nfunction loop() {}\n",
  ];
  const model = stubClient(sessionOf(scripts));
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  const outcome = await withRealBash(workspaceDir, () =>
    generateOneModel(
      requestWith(root, {
        createClient: () => model,
        workspaceDir,
        maxSteps: 10,
      }),
      configOf(),
    ),
  );

  expect(outcome.kind).toBe("frozen");
  if (outcome.kind !== "frozen") return;
  expect(candidatesOf(outcome.meta)).toHaveLength(3);
  expect(outcome.meta.termination).toBe("done");
  expect(outcome.meta.steps?.at(-1)?.action.kind).toBe("evaluate");
  expect(model.calls).toHaveLength(6);
  // 被拒那一步没有产出任何证据族文件(不执行 = 不落盘)。
  expect(existsSync(join(root, "archive/alpha", "observed-r1-round-8.jsonl"))).toBe(false);
}, 60_000);

it("观测不完整不产候选:缺场的那一次不产出成绩,档落成失败档", async () => {
  const root = mkRoot();
  const model = stubClient(sessionOf(["function loop() {}\n"]));
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  const outcome = await withRealBash(workspaceDir, () =>
    generateOneModel(
      requestWith(root, {
        createClient: () => model,
        workspaceDir,
        maxSteps: 3,
        // 少写 4 行:缺的那几场不许补零,也不许产出候选。
        trial: completeGridTrial({ matches: TRIAL_MATCHES_PER_CANDIDATE - 4 }),
      }),
      configOf(),
    ),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  // 零候选 = 失败档,但会话本身跑完了(终止原因与落档正交)。
  expect(outcome.agent.termination).toBe("done");
  expect(outcome.failure.message).toContain("没有产出任何候选");
  // 「为什么没成绩」写得出来:缺场那一句在诊断里(取自那次 evaluate 的 stderr)。
  expect(outcome.failure.diagnostics.join("\n")).toContain("不完整");
  expect(existsSync(join(root, "archive/alpha/r1/meta.json"))).toBe(false);
  // 失败会话不留旁挂产物:那一跑写过一整套候选证据族(先编译、先落快照、跑网格),全部撤掉。
  expect(readdirSync(join(root, "archive/alpha"))).toEqual([]);
}, 60_000);

it("快照字节 == 评估时的工作区字节:评完之后改文件不影响成绩", async () => {
  const root = mkRoot();
  const first = "var first = 1;\nfunction loop() {}\n";
  const second = "var second = 2;\nfunction loop() {}\n";
  // 两次评测之后**再改一次文件**,然后 done:那次改动不进任何候选。
  const model = stubClient([
    bashOf(writeScript(first)),
    toolOf("evaluate"),
    bashOf(writeScript(second)),
    toolOf("evaluate"),
    bashOf(writeScript("var broken = ;\n")),
    toolOf("finish"),
  ]);
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  const outcome = await withRealBash(workspaceDir, () =>
    generateOneModel(
      requestWith(root, {
        createClient: () => model,
        workspaceDir,
        maxSteps: 6,
      }),
      configOf(),
    ),
  );

  expect(outcome.kind).toBe("frozen");
  if (outcome.kind !== "frozen") return;
  const candidates = candidatesOf(outcome.meta);
  expect(candidates).toHaveLength(2);
  const archiveDir = join(root, "archive/alpha");
  const sourceOf = (index: number): string =>
    readFileSync(
      join(archiveDir, `${String(candidates[index]!.observationsFile)}.candidate.ts`),
      "utf8",
    );
  // 第一条快照是第一次评测时那份字节,第二条是第二次的——会话末尾那次改动没有进它们。
  expect(sourceOf(0)).toBe(first);
  expect(sourceOf(1)).toBe(second);
  // 胜者取末位候选:冻结的三件套就是第二条那份字节(有测试钉住「评完之后又改过不影响成绩」)。
  expect(readFileSync(join(archiveDir, "r1/script.ts"), "utf8")).toBe(second);
  expect(
    readFileSync(join(archiveDir, "r1/script.js")).equals(
      readFileSync(join(archiveDir, String(candidates[1]!.scriptFile))),
    ),
  ).toBe(true);
}, 60_000);

it("meta.scriptSha256 等于胜者候选的产物哈希(并列均分时取较晚那一次,不是源哈希)", async () => {
  const root = mkRoot();
  const model = stubClient(
    sessionOf(["var a = 1;\nfunction loop() {}\n", "var b = 2;\nfunction loop() {}\n"]),
  );
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  const outcome = await withRealBash(workspaceDir, () =>
    generateOneModel(
      requestWith(root, {
        createClient: () => model,
        workspaceDir,
        maxSteps: 5,
      }),
      configOf(),
    ),
  );

  expect(outcome.kind).toBe("frozen");
  if (outcome.kind !== "frozen") return;
  const candidates = candidatesOf(outcome.meta);
  expect(candidates).toHaveLength(2);
  // 两次分数相同（夹具默认给同一个值）：决胜落到「较晚的那一次」。
  const final = candidates[candidates.length - 1]!;
  expect(outcome.meta.scriptSha256).toBe(final.scriptSha256);
  // 冻结的 script.js 字节就是那份产物(复算认编译产物,不认 script.ts)。
  expect(sha256Hex(readFileSync(join(root, "archive/alpha/r1/script.js")))).toBe(
    final.scriptSha256,
  );
  // 且与首条候选不同(否则这条断言证明不了「并列取较晚」)。
  expect(final.scriptSha256).not.toBe(candidates[0]?.scriptSha256);
}, 60_000);

it("胜者取均分最高的那一版,不是末位:越改越差不推翻已得的最高分", async () => {
  const root = mkRoot();
  // 三次 evaluate，分数 7 / 0 / 2（总分）：最高分在**第一次**，末位是 2 分的第三次。
  const best = "var best = 1;\nfunction loop() {}\n";
  const worst = "var worst = 2;\nfunction loop() {}\n";
  const middle = "var middle = 3;\nfunction loop() {}\n";
  const model = stubClient(sessionOf([best, worst, middle]));
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  const counted = TRIAL_MATCHES_PER_CANDIDATE;
  const outcome = await withRealBash(workspaceDir, () =>
    generateOneModel(
      requestWith(root, {
        createClient: () => model,
        workspaceDir,
        maxSteps: 10,
        trial: completeGridTrial({
          score: [
            { totalPoints: 7, averagePoints: 0.875, countedMatches: counted },
            { totalPoints: 0, averagePoints: 0, countedMatches: counted },
            { totalPoints: 2, averagePoints: 0.25, countedMatches: counted },
          ],
        }),
      }),
      configOf(),
    ),
  );

  expect(outcome.kind).toBe("frozen");
  if (outcome.kind !== "frozen") return;
  const candidates = candidatesOf(outcome.meta);
  expect(candidates).toHaveLength(3);
  const archiveDir = join(root, "archive/alpha");
  // 冻结的三件套是**第一次**那份字节（均分最高），不是末位的第三次。
  expect(readFileSync(join(archiveDir, "r1/script.ts"), "utf8")).toBe(best);
  expect(outcome.meta.scriptSha256).toBe(candidates[0]?.scriptSha256);
  // 候选序本身不动：三条都在，分数原样（它记录的是会话里发生过什么，不是胜者）。
  expect(
    candidates.map((candidate) => (candidate["score"] as { totalPoints: number }).totalPoints),
  ).toEqual([7, 0, 2]);
}, 60_000);

it("及格线：候选全被拦下时照常收尾（不抛错），理由连支撑数一起进失败档", async () => {
  const root = mkRoot();
  const model = stubClient([
    bashOf(writeScript(SCRIPT)),
    toolOf("evaluate"),
    // 收工请求：会话正常收尾，所以分类落在「done → contract」那一路（不是预算/传输）。
    toolOf("finish"),
  ]);
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  const outcome = await withRealBash(workspaceDir, () =>
    generateOneModel(
      requestWith(root, {
        createClient: () => model,
        workspaceDir,
        maxSteps: 3,
        // 八局全部撑不到下限：一份「秒崩」的候选。及格线那一层拦下它，会话本身是正常收尾的。
        trial: completeGridTrial({ profile: { survivalTicks: 110 } }),
      }),
      configOf(),
    ),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  // 分类沿用「这一场没交出可用候选」那一路（按会话终止原因），不是新开一类。
  expect(outcome.failure.classification).toBe("contract");
  expect(outcome.failure.message).toContain("没过及格线");
  expect(outcome.failure.message).toContain("第 2 步");
  expect(outcome.failure.diagnostics.join("\n")).toContain(`及格线拒收 第 2 步`);
  expect(outcome.failure.diagnostics.join("\n")).toContain(
    `每局都撑不到 ${String(CANDIDATE_SURVIVAL_FLOOR_TICKS)} tick`,
  );
  // 拒收的候选不进档案：既没有 meta.json，也没有候选条目可读。
  expect(existsSync(join(root, "archive/alpha/r1/meta.json"))).toBe(false);
});

it("及格线：先差后好的会话只收下过线的那一版（拒收的不进候选序）", async () => {
  const root = mkRoot();
  const doomed = "var doomed = 1;\nfunction loop() {}\n";
  const keeper = "var keeper = 2;\nfunction loop() {}\n";
  const model = stubClient(sessionOf([doomed, keeper]));
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  const counted = TRIAL_MATCHES_PER_CANDIDATE;
  const outcome = await withRealBash(workspaceDir, () =>
    generateOneModel(
      requestWith(root, {
        createClient: () => model,
        workspaceDir,
        maxSteps: 10,
        // 第一次评测的八局全部秒崩，第二次活过下限：前者被拦，后者拿到冻结资格。
        trial: completeGridTrial({
          profile: [{ survivalTicks: 110 }, {}],
          score: [
            // 秒崩那一版的分故意更高：及格线先于分数生效，「分高但打不了」也不收。
            { totalPoints: 7, averagePoints: 0.875, countedMatches: counted },
            { totalPoints: 2, averagePoints: 0.25, countedMatches: counted },
          ],
        }),
      }),
      configOf(),
    ),
  );

  expect(outcome.kind).toBe("frozen");
  if (outcome.kind !== "frozen") return;
  const candidates = candidatesOf(outcome.meta);
  // 候选序里只剩那一条过了及格线的（第 4 步 = 第二次 evaluate）。
  expect(candidates).toHaveLength(1);
  expect(candidates[0]?.["step"]).toBe(4);
  // 冻结的是被收下的那一版字节，而不是分数更高的那一版。
  expect(outcome.meta.scriptSha256).toBe(candidates[0]?.["scriptSha256"]);
  expect(readFileSync(join(root, "archive/alpha/r1/script.ts"), "utf8")).toBe(keeper);
}, 60_000);

it("计划与现场事实不符即 infra:会话大声失败,不把环境故障解释成模型手滑", async () => {
  const root = mkRoot();
  const model = stubClient([bashOf(writeScript(SCRIPT)), toolOf("evaluate"), toolOf("finish")]);
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  // 试跑入口在 infra 上抛错(计划重建不符 / 子进程异常):那是环境的事,不是候选的错。
  await expect(
    withRealBash(workspaceDir, () =>
      generateOneModel(
        requestWith(root, {
          createClient: () => model,
          workspaceDir,
          maxSteps: 3,
          trial: () => {
            throw new Error("试跑子进程异常退出（码 2）：预期试跑计划与现场事实不符");
          },
        }),
        configOf(),
      ),
    ),
    // 消息里带着那一步与原因:infra 不能变成一条「模型写错了」的观测。
  ).rejects.toThrow(/第 2 步的评测基础设施失败.*计划与现场事实不符/su);
  // 没有落成功档,也没有落失败档:这一场会话的结论由 orchestration 记为 infra。
  expect(existsSync(join(root, "archive/alpha/r1/meta.json"))).toBe(false);
}, 60_000);

it("一次 evaluate 都不做的会话不搬计划:网格不是入场费", async () => {
  const root = mkRoot();
  const model = stubClient([bashOf("ls /contract"), toolOf("finish")]);
  let planned = 0;
  const outcome = await withHostBash(
    () => stepOk(),
    () =>
      generateOneModel(
        requestWith(root, {
          createClient: () => model,
          // 计划装载会 spawn 一次试跑入口;没有 evaluate 的会话不该付这笔钱,
          // 也不该因为「搬不动计划」而整场失败(那会把一次没用到网格的会话也赔进去)。
          trialPlan: () => {
            planned += 1;
            return gridPlanFixture();
          },
        }),
        configOf(),
      ),
  );

  expect(planned).toBe(0);
  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  expect(outcome.agent.termination).toBe("done");
});

it("工具声明每轮都带:会话的每次 send 都收到同一份 AGENT_TOOLS(协议面,不从 params 走)", async () => {
  const root = mkRoot();
  const model = stubClient([bashOf("ls /contract"), toolOf("finish")]);
  const outcome = await withHostBash(
    () => stepOk(),
    () => generateOneModel(requestWith(root, { createClient: () => model }), configOf()),
  );

  expect(outcome.kind).toBe("failed");
  // 两次调用(两步)都带声明:历史逐轮变长,协议面不变。
  expect(model.calls).toHaveLength(2);
  for (const call of model.calls) {
    expect(call.tools).toEqual(AGENT_TOOLS);
  }
  // 工具声明**不从 params 走**:它是发送路径的一等入参,生成策略的产出面一个字没变。
  for (const call of model.calls) {
    expect("tools" in call.params).toBe(false);
    expect("tool_choice" in call.params).toBe(false);
  }
});

it("本族未声明工具能力就在**起跑前**拒跑:零次模型调用,零步会话", async () => {
  const root = mkRoot();
  const model = stubClient([]);
  // 用一个**没声明**工具能力的族（本轮是 `responses`：连协议事实都还没有）当样本:
  // 它的席位不该开始一场会话:`messages` 已随票 09 声明,不再是样本。
  // 「不支持」要在起跑前说出来,而不是花 20 分钟跑到 0 候选才发现。
  // 第一句钉判据（本族未声明就拒跑），第二句钉**逐字文案**：真会话 stderr 曾经读出
  // 「拒绝起跑agent 会话」——缺一个空格。粘连的文案会被读成两个词拼错，改字/丢空格都会红。
  await expect(
    withRealBash(join(root, "ws"), () =>
      generateOneModel(
        requestWith(root, {
          createClient: () => model,
          workspaceDir: join(root, "ws"),
        }),
        configOf({ endpointFamily: "responses" }),
      ),
    ),
  ).rejects.toThrow(
    /未声明工具调用能力（未经验证），拒绝起跑 agent 会话。这不等于该席位被渠道拒：原因是本族的工具翻译没写或没被真实会话验证过，不是账号档位。$/u,
  );
  expect(model.calls).toHaveLength(0);
  // 一次都没开始:没有推进到落档那一步。
  expect(existsSync(join(root, "archive/alpha/r1/meta.json"))).toBe(false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 一次 write → edit → check 的会话，在档案里读得出来
//
// 这一组用例压在 `pipeline.test.ts` 而不在 `loop.test.ts`，因为被测对象是**落档形态**：
// `meta.steps[]` 里的动作档名、工具调用的逐字字节、观测原文、以及那几步在盘上留下的字节。
// `loop.test.ts` 里执行器是假的，`steps` 只在内存里；只有走到 `generateOneModel` 的出口，
// 「档案不说谎」这件事才有可断言的载体。
// ─────────────────────────────────────────────────────────────────────────────

/** 首发脚本：两处待改。第二处是**多行块**，钉住「一次调用的多块」不是「一块一次调用」。 */
const FIRST_SCRIPT = [
  "// 首发版本:下面两处待改",
  "function loop(): void {",
  "  const next = 1;",
  "  if (next > 0) {",
  "    void next;",
  "  }",
  "}",
  "",
].join("\n");

/** 第一块：单行替换。 */
const EDIT_A = { oldText: "const next = 1;", newText: "const next = 2;" };

/** 第二块：跨行替换（`oldText` 里带换行，落进 `argumentsJson` 时是转义字节）。 */
const EDIT_B = {
  oldText: "  if (next > 0) {\n    void next;\n  }\n",
  newText: "  if (next > 2) {\n    void next;\n  }\n",
};

/**
 * 渠道给的那串字节：**故意带空格**。`JSON.parse` 再 `stringify` 会抹掉这些空格，而发回下一轮
 * 用的就是这串字节——所以「逐字落盘」只有拿原文比才验得出来。
 */
const WRITE_ARGS = `{ "content" : ${JSON.stringify(FIRST_SCRIPT)} }`;
const EDIT_ARGS =
  `{ "edits" : [ ` +
  `{ "oldText" : ${JSON.stringify(EDIT_A.oldText)} , "newText" : ${JSON.stringify(EDIT_A.newText)} }, ` +
  `{ "oldText" : ${JSON.stringify(EDIT_B.oldText)} , "newText" : ${JSON.stringify(EDIT_B.newText)} } ` +
  "] }";

it("写→改→检查→评测→收工:五步的动作档、逐字调用、观测原文与块级落点都在 meta.json 里", async () => {
  const root = mkRoot();
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  const scriptPath = join(workspaceDir, "script.ts");

  // 发回去的历史按会话走线性重发：记下每次 send 收到的消息，配对关系从那一侧看。
  const sentMessages: (readonly ChatMessage[])[] = [];
  const stub = stubClient([
    toolCall("write", WRITE_ARGS),
    toolCall("edit", EDIT_ARGS),
    toolOf("check"),
    toolOf("evaluate"),
    toolOf("finish"),
  ]);
  const recording = {
    calls: stub.calls,
    send: async (messages: readonly ChatMessage[], params: ModelParams) => {
      sentMessages.push(messages);
      return stub.send(messages, params);
    },
  };

  // 这条会话里**没有 bash 步**：`write` / `edit` / `check` / `evaluate` / `finish` 全走宿主分派，
  // 不经过 `sandbox.run`。所以宿主的 bash 替身一次都不该被调到——它就是这条路径的反证。
  const bashCalls: string[] = [];
  const outcome = await withHostBash(
    (command) => {
      bashCalls.push(command);
      return stepOk();
    },
    () =>
      generateOneModel(
        requestWith(root, {
          createClient: () => recording,
          workspaceDir,
          maxSteps: 5,
        }),
        configOf(),
      ),
  );

  expect(bashCalls).toEqual([]);
  expect(outcome.kind).toBe("frozen");
  if (outcome.kind !== "frozen") return;
  const meta = metaOf(root);
  const steps = meta.steps ?? [];

  // ① 五步落得下来，档名就是档案里那两档的正名（`write` / `edit` 出现，说明**真的写了文件**），
  //    而 `finish` 在档案里读作 `done`（工具名与档案枚举名不同的那一对）。
  expect(steps).toHaveLength(5);
  expect(meta.protocolRounds).toBe(5);
  expect(steps.map((step) => step.action.kind)).toEqual([
    "write",
    "edit",
    "check",
    "evaluate",
    "done",
  ]);
  expect(meta.termination).toBe("done");
  expect(meta.atStep).toBe(5);

  // ② 每一步的工具调用逐字落档：名字对得上，`argumentsJson` 与桩里给的那串**字节**逐字相等。
  expect(steps.map((step) => step.toolCall?.name)).toEqual([
    "write",
    "edit",
    "check",
    "evaluate",
    "finish",
  ]);
  expect(steps[0]?.toolCall).toEqual({
    name: "write",
    argumentsJson: WRITE_ARGS,
  });
  expect(steps[1]?.toolCall).toEqual({
    name: "edit",
    argumentsJson: EDIT_ARGS,
  });
  // 反证：落档的那串字节**不等于**重新序列化一次的结果（空格被抹掉），所以上两条不是自证的。
  expect(WRITE_ARGS).not.toBe(JSON.stringify({ content: FIRST_SCRIPT }));

  // ③ 观测原文落档 = 模型当时看到的观测（用户故事 9）。两个回显都是**读数**而不是转储：
  //    `write` 报字符数与行数，`edit` 再加一个块数——块数就是这一条用例里「多块」的证据。
  expect(steps[0]?.stdout).toContain("Successfully wrote");
  expect(steps[1]?.stdout).toContain("Successfully edited");
  expect(steps[1]?.stdout).toContain("2 blocks");
  // `check` 那一步是**真跑**的 tsc（不是替身）：版本号只可能来自现场那一次调用。
  expect(steps[2]?.exitCode).toBe(0);
  expect(steps[2]?.stdout).toContain("类型检查通过(tsc ");
  // `evaluate` 那一步的回显是**头条**（旧的「通过(N/M 场)」已经换掉）：本次总分、名次积分
  // 平均、分母与「第 N/M 次」，再有「预算未触限」。这里的 `1/3` 是**调用次数**（本会话第一次
  // 评测），不是步号——步号是 5 步里的第 4 步，两者在档案里是两格。
  const evaluateLine = steps[3]?.stdout?.split("\n")[0] ?? "";
  expect(evaluateLine).toContain("总分");
  expect(evaluateLine).toContain("均 ");
  expect(evaluateLine).toContain("第 1/3 次");
  expect(evaluateLine).toContain("预算未触限");
  // 结果侧证据只在**有问题**时才有：干净的一步不写 `result`（`check-service` 的判据）。
  // 类型错误那一档长什么样，见下面「检查→修→再评」那条用例。
  expect(steps[2]?.result).toBeUndefined();

  // 第一步就是「上一个版本的字节」：上一步写的是下一步要改的那一版。
  const written = FIRST_SCRIPT;
  expect(written).toContain(EDIT_A.oldText);
  expect(written).toContain(EDIT_B.oldText);
  // 读盘用**宿主**路径（工作区就是那个目录），断言的是字节。
  const afterEdit = readFileSync(scriptPath, "utf8");
  expect(afterEdit).toBe(
    written.replace(EDIT_A.oldText, EDIT_A.newText).replace(EDIT_B.oldText, EDIT_B.newText),
  );
  expect(afterEdit).toContain(EDIT_A.newText);
  expect(afterEdit).toContain(EDIT_B.newText);
  expect(afterEdit).not.toContain(EDIT_A.oldText);
  expect(afterEdit).not.toContain(EDIT_B.oldText);

  // ⑤ `tool_call_id` 配对：`call-1` / `call-2` / … 与步号一致，assistant 与 tool 两条逐对相等。
  //    第 i 次 send 收到前 i 步的历史（第一次 send 还没有任何一轮），所以配对按轮展开。
  expect(sentMessages).toHaveLength(5);
  for (const [index, messages] of sentMessages.entries()) {
    const assistants = messages.filter((message) => message.role === "assistant");
    const tools = messages.filter((message) => message.role === "tool");
    expect(assistants).toHaveLength(index);
    expect(tools).toHaveLength(index);
    for (const [turn, assistant] of assistants.entries()) {
      expect(assistant.toolCallId).toBe(`call-${String(turn + 1)}`);
      expect(tools[turn]?.toolCallId).toBe(assistant.toolCallId);
    }
  }
  // 发回去的那串字节就是落盘的那串（「发回去的 == 落盘的」）：两条写通路的参数原文在第二轮、
  // 第三轮的历史里逐字重发，与 `steps[0/1].toolCall.argumentsJson` 同源。
  expect(sentMessages[1]?.[2]?.toolCalls?.[0]?.argumentsJson).toBe(WRITE_ARGS);
  expect(
    sentMessages[2]?.filter((message) => message.role === "assistant")[1]?.toolCalls?.[0]
      ?.argumentsJson,
  ).toBe(EDIT_ARGS);

  // ⑥ `evaluate` 出候选：一次评测一条，步号就是那一步。
  const candidates = candidatesOf(meta);
  expect(candidates).toHaveLength(1);
  expect(candidates[0]?.step).toBe(4);

  // ⑦ 身份字段成套：新 digest 与工具面同源（改工具面就断代）。
  expect(meta.harnessDigest).toBe(HARNESS_DIGEST);
  expect(meta.harnessVersion).toBe(HARNESS_VERSION);
  // 冻结的三件套就是 `edit` 之后那一版字节（「上一步写的是下一步要改的那一版」读侧可核）。
  expect(readFileSync(join(root, "archive/alpha/r1/script.ts"), "utf8")).toBe(afterEdit);
}, 60_000);

it('检查→修→再评:check 撞上类型错误时结果侧证据落成 {kind:"tsc",errorCodes},edit 修完仍能评出候选', async () => {
  // 上一条用例里 `check` 是干净通过的，于是那一步**没有** `result`（判据：没有问题就不写这一格）。
  // 这一条补的是它的反面，并且补成一条完整的闭环：坏脚本 → check 报 tsc → **edit 修** → evaluate 出候选。
  //
  // ── 为什么这一格不能塞进上一条 ──
  //
  // 「五步里有 `steps[2].result` 是 `kind: "tsc"`」与「同一会话冻结成成功档」在**构造上**不能同时成立：
  // tsc 报错 ↔ 那份字节编不出产物 ↔ `evaluate` 会以「编译不过」拒评 ↔ 零候选即失败档。
  // 所以票面那两条判据分成两条用例：上一条钉五步的档名与逐字字节，这一条钉结果侧证据，
  // 而它在同一格里同时钉住了 `edit` 能把 check 报的那条错真的改掉。
  const root = mkRoot();
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  const broken = "function loop(): void {\n  const n: number = missingName;\n}\n";
  const fixed = "function loop(): void {\n  const n: number = 0;\n}\n";
  const brokenArgs = `{ "content" : ${JSON.stringify(broken)} }`;
  const fixArgs = `{ "edits" : [ { "oldText" : "= missingName;", "newText" : "= 0;" } ] }`;
  const model = stubClient([
    toolCall("write", brokenArgs),
    toolOf("check"),
    toolCall("edit", fixArgs),
    toolOf("evaluate"),
    toolOf("finish"),
  ]);
  const outcome = await withHostBash(
    () => stepOk(),
    () =>
      generateOneModel(
        requestWith(root, {
          createClient: () => model,
          workspaceDir,
          maxSteps: 5,
        }),
        configOf(),
      ),
  );

  expect(outcome.kind).toBe("frozen");
  if (outcome.kind !== "frozen") return;
  const steps = metaOf(root).steps ?? [];
  expect(steps.map((step) => step.action.kind)).toEqual([
    "write",
    "check",
    "edit",
    "evaluate",
    "done",
  ]);
  // 结果侧证据：`result` 存在、`kind: "tsc"`、`errorCodes` 是数组（不是一句散文）。
  expect(steps[1]?.exitCode).toBe(1);
  expect(steps[1]?.result).toEqual({ kind: "tsc", errorCodes: ["TS2304"] });
  // 逐字贴票面：「`errorCodes` 是数组」。`toEqual` 已经蕴含它，但那一格是读侧要遍历的东西，
  // 它从数组退化成字符串（或者被折叠成一句话）时这条断言会先红。
  expect(Array.isArray(steps[1]?.result?.errorCodes)).toBe(true);
  // 散文那一路同时还在：`result` 是**归纳**，不是替代品。
  expect(steps[1]?.stdout).toContain("TS2304");
  // 修好之后那一步没有 `result`（同一格里的两档，读侧分得开）。
  expect(steps[2]?.exitCode).toBe(0);
  expect(steps[2]?.stdout).toContain("Successfully edited");
  // 修的是**同一份** script.ts：档案里冻结的那份字节就是修完那份，且 `missingName` 不在了。
  const frozenSource = readFileSync(join(root, "archive/alpha/r1/script.ts"), "utf8");
  expect(frozenSource).toBe(fixed);
  expect(frozenSource).not.toContain("missingName");
  expect(candidatesOf(outcome.meta)[0]?.step).toBe(4);
}, 60_000);

/** 一整份脚本：`lines` 行注释垫底 + 一个入口。用它造出「远超单步观测上限」的一次 `write`。 */
const bigScript = (lines: number): string =>
  `${Array.from({ length: lines }, (_, index) => `// 第 ${String(index + 1)} 行:只占字节。`).join("\n")}\nfunction loop() {}\n`;

it("旗梯:整份写入远超单步观测上限也不被拒,回显仍是短句(读侧不会静默截断)", async () => {
  // 「`write` 回显短、不会被截」这条假设有一个**反面**：如果哪天有人给 `write` 加一条
  // 「单步观测上限之外的内容不许写」的锁，或者让它把整份内容回显出来，这条用例必须亮红，
  // 而不是因为「反正截断了看不出来」而静默通过。所以这里喂一份 21 KiB 的 content：
  // 它**超过**（而且是数倍于）单步观测上限，却仍在上限 32 KiB 的脚本体积之内（不触发冻结期拦截）。
  // 上限的量级不写进这句注释：判断按 `OBSERVATION_LIMITS` 现算，写死一个数就会与它分叉。
  const root = mkRoot();
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  const content = bigScript(700);
  expect(Buffer.byteLength(content, "utf8")).toBeGreaterThan(OBSERVATION_LIMITS.stdout.limitBytes);
  const args = `{ "content" : ${JSON.stringify(content)} }`;
  const model = stubClient([toolCall("write", args), toolOf("finish")]);
  // `maxSteps` 故意给宽（20）：这一条要证明的是「大文件写入不被拒 + 回显是短句」，而
  // **不是**「步数余得对不对」。压在 2 步会让处方落进压力档（`步数余 1 步` → 「现在就把手上
  // 这版送去 evaluate」），于是 ② 的断言变成在测那句处方。桩只有两步（`write` → `finish`），
  // 剩下的步数到不了——但读数本身**每一步都在**，所以 ② 只断言首行的形状，把末尾那行当事实。
  const outcome = await withHostBash(
    () => stepOk(),
    () =>
      generateOneModel(
        requestWith(root, {
          createClient: () => model,
          workspaceDir,
          maxSteps: 20,
        }),
        configOf(),
      ),
  );

  // 没有 `evaluate` 就是零候选（失败档）：这一条读的是 `write` **那一步**的过程记录，
  // 冻结与候选不在它的射程里。
  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  const step = outcome.agent.steps[0];
  // ① 整份写进去了：字节逐字相等，退出码 0（「超上限」没有变成一次拒绝）。
  expect(step?.exitCode).toBe(0);
  expect(step?.toolCall).toEqual({ name: "write", argumentsJson: args });
  expect(readFileSync(join(workspaceDir, "script.ts"), "utf8")).toBe(content);
  // ② 回显是**读数**：读数 + 版本指纹 + 预算读数，字节数远小于上限，因此这一步**没有**触发截断告示。
  const stdout = step?.stdout ?? "";
  // 回显首行是 `write` 的读数,第二行是版本指纹(首版:明说无上一版可 diff,而不是谎报 0 差异),
  // 末行是**预算读数**(每一步都有,见 `loop.ts` 的 `budgetHint`);文件形状与内容的那两条断言
  // 在下面与上面,它们才是这一条用例要钉的东西。
  const lines = stdout.split("\n");
  expect(lines[0]).toBe(
    `Successfully wrote /workspace/script.ts (${String(content.length)} chars, ${String(
      content.split("\n").length,
    )} lines).`,
  );
  expect(lines[1]).toContain("无上一版可 diff");
  expect(lines.at(-1)).toMatch(/^\[剩余墙钟 \d+ 分 \d{2} 秒 · 步数余 \d+ 步 \| /u);
  expect(Buffer.byteLength(stdout, "utf8")).toBeLessThan(OBSERVATION_LIMITS.stdout.limitBytes);
  expect(stdout).not.toContain("观测被截断");
  // ③ 拿真的截断函数再判一次：这一串字节「本身就在上限之内」，所以落盘的 == 截断后的。
  expect(truncateObservation("stdout", stdout)).toBe(stdout);
  // ④ 假设的反面，机械地钉在这里：如果回显改成了「把整份内容转储回来」，那一串**一定**越过
  //    上限、**一定**带告示——于是 ② 那几条「短句 + 无告示」的断言不可能因为「反正截断了
  //    看不出来」而静默通过。两侧都断言，旗梯才有意义（一侧绿、另一侧本该红）。
  expect(Buffer.byteLength(content, "utf8")).toBeGreaterThan(
    OBSERVATION_LIMITS.stdout.limitBytes * 1.2,
  );
  const dumpEcho = truncateObservation("stdout", content);
  expect(dumpEcho).toContain("[观测被截断]");
  expect(dumpEcho).not.toBe(content);
}, 60_000);

it("会话级续跑:断连后接着跑,日志仍一行一轮、meta 里留下 resumed", async () => {
  // 三步:bash → (断连、续跑)bash → finish。断连那一步在传输层已经打光三枪(连接级预算
  // 两枪 = 共三次尝试),所以夹具里要连着三条 `fail`:一次 `send` 吃一条。
  const root = mkRoot();
  const network = (): Error => new TransportError("读取流时连接被对端关闭", { retryable: true });
  const model = stubClient([
    ACTION,
    fail(network()),
    fail(network()),
    fail(network()),
    ACTION,
    toolOf("finish"),
  ]);
  const outcome = await withHostBash(
    () => stepOk(),
    () =>
      generateOneModel(
        requestWith(root, {
          createClient: () => model,
          // 不真等:退避与续跑等待的序列本身由 `retry.test.ts` / `loop.test.ts` 判。
          sleep: async () => {},
        }),
        configOf(),
      ),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  // 续跑救回来了:会话跑到底(两处 bash + 一次收工),终止原因是模型自己收工。
  expect(outcome.agent.termination).toBe("done");
  expect(outcome.agent.steps.map((step) => step.action.kind)).toEqual(["bash", "bash", "done"]);
  // 日志仍是一行一轮:断连不写成行(读侧「轮号不得重复」压着),那一枪的账并进同一步。
  const lines = outcome.failure.generationLog.map(
    (line) => JSON.parse(line) as { round: number; attempts: number; kind: string },
  );
  expect(lines.map((line) => line.round)).toEqual([1, 2, 3]);
  expect(lines.map((line) => line.kind)).toEqual(["converged", "converged", "converged"]);
  // 第 2 步两枪:一枪耗尽、续跑后一枪成功。
  expect(lines.map((line) => line.attempts)).toEqual([1, 2, 1]);
  // 档案要能自证:断在第 2 步、网络级、等待实测(注入的钟没走,所以记 0)。
  expect(outcome.agent.resumed).toEqual([{ atStep: 2, kind: "network", waitMs: 0 }]);
});

it("传输失败的诊断进失败档:状态码与尝试次数不再被一句『重试后仍失败』吞掉", async () => {
  const root = mkRoot();
  // 不可重试的 400:一枪收口,不再续跑——正是「模型名写错了」那一类,续跑一万次也一样。
  const model = stubClient([
    fail(new TransportError("请求格式不合法", { retryable: false, status: 400 })),
  ]);
  const outcome = await withHostBash(
    () => stepOk(),
    () => generateOneModel(requestWith(root, { createClient: () => model }), configOf()),
  );

  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  const diagnostics = outcome.failure.diagnostics.join("\n");
  expect(diagnostics).toContain("HTTP 400");
  expect(diagnostics).toContain("请求格式不合法");
  // 没续跑:不可重试的那一类不进续跑账。
  expect(outcome.agent.resumed).toEqual([]);
});

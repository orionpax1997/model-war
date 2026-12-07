import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it, vi } from "vitest";
import { RULESET_VERSION, type ArchiveMeta } from "@model-war/schema";
import {
  completeGridTrial,
  createHttpModelClient,
  generateOneModel,
  gridPlanFixture,
  type ModelConfig,
} from "@model-war/gen";
import { readArchiveReports, runArchiveReport } from "@model-war/runner";
import { withRealBash } from "@model-war/gen/testing";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "usage-report-pipeline-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const script = "function loop() {}\n";
const secret = "PRIVATE_USAGE_PROMPT_CREDENTIAL_PROVIDER_BODY";
const fixtures = [
  {
    name: "Opus 兼容响应的枚举、重叠字段和缓存写",
    usage: {
      usage_semantic: "openai",
      usage_source: "anthropic",
      prompt_tokens: 27772,
      completion_tokens: 3292,
      total_tokens: 31064,
      input_tokens: 27772,
      output_tokens: 0,
      prompt_tokens_details: {
        cached_tokens: 0,
        cached_creation_tokens: 27768,
        cache_write_tokens: 27768,
      },
      completion_tokens_details: { reasoning_tokens: 0 },
      billing_usage: {
        source: "claude_messages",
        semantic: "anthropic",
        claude_usage: {
          input_tokens: 4,
          cache_creation_input_tokens: 27768,
          cache_read_input_tokens: 0,
          output_tokens: 3292,
          cache_creation: { ephemeral_5m_input_tokens: 27768 },
        },
      },
    },
    readings: {
      input: { value: 27772 },
      output: { value: 3292, conflict: true },
      cacheRead: { value: 0 },
      cacheWrite: { value: 27768 },
      reasoning: { value: 0 },
    },
  },
  {
    name: "Haiku thinking_tokens",
    usage: { output_tokens_details: { thinking_tokens: 13094 } },
    readings: {
      reasoning: { value: 13094, source: "usage.output_tokens_details.thinking_tokens" },
      input: { value: null, state: "missing" },
    },
  },
  {
    name: "Luna cache_write_tokens",
    usage: { input_tokens_details: { cache_write_tokens: 20392 } },
    readings: {
      cacheWrite: { value: 20392, source: "usage.input_tokens_details.cache_write_tokens" },
    },
  },
  {
    name: "Anthropic 明确口径优先对应字段，不累加重叠的 prompt/output",
    usage: {
      usage_semantic: "anthropic",
      usage_source: "anthropic",
      prompt_tokens: 100,
      input_tokens: 4,
      cache_read_input_tokens: 6,
      cache_creation_input_tokens: 10,
      completion_tokens: 0,
      output_tokens: 9,
      completion_tokens_details: { reasoning_tokens: 0 },
      output_tokens_details: { thinking_tokens: 8 },
      cache_creation: { ephemeral_5m_input_tokens: 6, ephemeral_1h_input_tokens: 4 },
    },
    readings: {
      input: { value: 20 },
      output: { value: 9 },
      cacheRead: { value: 6 },
      cacheWrite: { value: 10 },
      reasoning: { value: 8 },
    },
  },
  {
    name: "billing_usage-only 保留完整输入分量及缓存时长明细",
    usage: {
      billing_usage: {
        semantic: "anthropic",
        source: "claude_messages",
        claude_usage: {
          input_tokens: 4,
          cache_read_input_tokens: 6,
          cache_creation_input_tokens: 10,
          output_tokens: 9,
          cache_creation: { ephemeral_5m_input_tokens: 6, ephemeral_1h_input_tokens: 4 },
        },
      },
    },
    readings: {
      input: { value: 20 },
      output: { value: 9 },
      cacheRead: { value: 6 },
      cacheWrite: { value: 10 },
    },
  },
  {
    name: "OpenAI input_tokens 总输入口径与显式 null，不被缓存写别名覆盖",
    usage: {
      usage_semantic: "openai",
      input_tokens: 12,
      output_tokens: 7,
      prompt_tokens_details: { cached_creation_tokens: null, cache_write_tokens: 4 },
    },
    readings: {
      input: { value: 12, state: "recorded" },
      output: { value: 7 },
      cacheWrite: { value: null, state: "null" },
    },
  },
  {
    name: "原生输入缺缓存分量仍未知，不把缺失写成零",
    usage: { usage_semantic: "anthropic", input_tokens: 4, output_tokens: 9 },
    readings: {
      input: { value: null, state: "missing" },
      cacheRead: { value: null, state: "missing" },
      cacheWrite: { value: null, state: "missing" },
      // 渠道没报金额:读数为空,不是 0。
      costMicroUsd: { value: null, state: "missing" },
    },
  },
  {
    name: "渠道标价 list_cost 归一成整数微美元，原始命名空间不进档",
    usage: {
      prompt_tokens: 12,
      completion_tokens: 7,
      opencode: {
        billing_source: "CHANNEL_OWNED_USAGE_MARKER",
        // 渠道按目录价标的浮点美元(实测就是这种量级)。
        list_cost: 0.000068,
        // 订阅额度扣减不是花费:单位与语义都没核实过,不落。
        allowance: { input: 1 },
        tokens: { input: 3, output: 199 },
      },
    },
    /** 落盘金额（整数微美元）:68 = 0.000068 × 1000000。 */
    storedCostMicroUsd: 68,
    readings: {
      input: { value: 12 },
      costMicroUsd: { value: 68, source: "usage.cost_micro_usd", state: "recorded" },
    },
  },
];

/**
 * 一条 chat-completions 的 `tool_calls` 响应消息(不收参数的工具):线协议全形状。
 *
 * 夹具走**真 HTTP 适配器**,所以这里的字节就是渠道形状:解析那一侧读
 * `message.tool_calls[].function.{name,arguments}`,`arguments` 是**字符串**(不在这里解析)。
 */
const wireToolCall = (name: string) => ({
  content: null,
  tool_calls: [{ id: "call-1", type: "function", function: { name, arguments: "{}" } }],
});

const evidence = {
  official: { status: "documented" as const, source: "offline-fixture/official-contract" },
  channel: { status: "accepted" as const, source: "offline-fixture/channel-contract" },
};

/** 一次生成需要的最小工作区:安装面 + 规则集(用例自己注入首条消息,故不需要 docs/)。 */
const makeRoot = (): string => {
  const root = mkdtempSync(join(scratch, "root-"));
  for (const relative of ["node_modules", "packages", "tsconfig.scripts.json"])
    symlinkSync(join(repoRoot, relative), join(root, relative));
  mkdirSync(join(root, "rulesets"));
  writeFileSync(
    join(root, `rulesets/${RULESET_VERSION}.json`),
    readFileSync(join(repoRoot, `rulesets/${RULESET_VERSION}.json`)),
  );
  return root;
};

it.each(fixtures)(
  "真实 HTTP 响应→生成冻结记录→公开报告：$name",
  async ({ usage, readings, storedCostMicroUsd }) => {
    const root = makeRoot();
    const config: ModelConfig = {
      slug: "alpha",
      endpointFamily: "chat-completions",
      modelId: "fixture/model",
      baseUrl: "https://offline.invalid/v1",
      credentialEnvVar: "USAGE_REPORT_TEST_KEY",
      channelId: "usage-report-test-channel",
      contextLength: 100000,
      generationPolicy: {
        endpoint: { family: "chat-completions", ...evidence },
        reasoning: {
          intent: "high",
          control: "unverified",
          ...evidence,
          channel: { status: "unverified", source: "offline-fixture/unverified-channel" },
        },
        output: { field: "server-default", includesReasoning: "unknown", ...evidence },
        transport: { authentication: "bearer" },
      },
    };
    // 使用真实 HTTP 适配器与线协议解析；唯一替换的是 fetch 返回的离线响应字节。
    // 一步:直接 evaluate(脚本由测试预置在工作区里)。
    //
    // 这些用例验的是 **HTTP 响应 → 档案 → 报告的 usage 投影**,不是 loop 怎么攒脚本;所以让
    // 会话只有一步,那一步的响应就带着要验的 usage。`script.ts` 预置在工作区,于是一次
    // `evaluate` 就能提交。
    const bodies = [
      JSON.stringify({
        choices: [
          {
            message: {
              // 写脚本与 evaluate 必须是**两次工具调用**(一步恰好一次):`evaluate` 那一次才算提交;
              // 把两件事塞进同一次 `bash` 的 `command` 里只是跑了一个 shell(动作边界)。
              content: "",
              tool_calls: [
                {
                  id: "call-1",
                  type: "function",
                  function: {
                    name: "bash",
                    arguments: JSON.stringify({
                      command: `cat > /workspace/script.ts <<'EOF'\n${script}EOF`,
                    }),
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: {
          ...usage,
          prompt: secret,
          api_key: secret,
          provider_error: secret,
          arbitrary: { input_tokens: 99999, payload: secret },
        },
      }),
      JSON.stringify({
        choices: [{ message: wireToolCall("evaluate"), finish_reason: "tool_calls" }],
        // 后续步骤不带 usage:这些用例的合计口径都对着**第一步**那一条响应。
        usage: null,
      }),
      // 第三步收工:不 `finish` 的话会话会一直跑后续 evaluate 直到步数耗尽(每次都是一次调用)。
      JSON.stringify({
        choices: [{ message: wireToolCall("finish"), finish_reason: "tool_calls" }],
        // 后续步骤不带 usage:这些用例的合计口径都对着**第一步**那一条响应。
        usage: null,
      }),
    ];
    let call = 0;
    const fetch = vi.fn(async () => {
      const body = bodies[call] ?? bodies[bodies.length - 1]!;
      call += 1;
      return new Response(body, { headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("USAGE_REPORT_TEST_KEY", secret);
    const workspaceDir = join(root, "ws");
    mkdirSync(workspaceDir, { recursive: true });
    try {
      const outcome = await withRealBash(workspaceDir, () =>
        generateOneModel(
          {
            root,
            runId: "r1",
            agentPrompt: { user: "任务:写 script.ts", system: "协议:每一步一个动作块" },
            createClient: createHttpModelClient,
            workspaceDir,
            // 时钟取**当下**:会话墙钟 = 起点 + 1800s,固定在过去会让第一次工具调用就被判
            // 「会话已到点」,而那与被测的 usage 投影毫无关系。
            now: () => new Date(),
            trial: completeGridTrial(),
            trialPlan: () => gridPlanFixture(),
          },
          config,
        ),
      );
      expect(outcome.kind).toBe("frozen");
      // 三步 = 三次 HTTP 调用(一步一次):写脚本 → evaluate → done。usage 取第一条日志行。
      expect(fetch).toHaveBeenCalledTimes(3);
      const meta: ArchiveMeta = JSON.parse(
        readFileSync(join(root, "archive/alpha/r1/meta.json"), "utf8"),
      );
      const log = JSON.parse(meta.generationLog[0]!);
      // 落盘的是**投影后**的用量：渠道自有命名空间（`opencode`）整块不进档，里面的 `list_cost`
      // 另归一成整数微美元写成 `cost_micro_usd`；端点族在服务端没给口径时补一个（chat 族 → openai），
      // 回显了任一字段就整对保留。
      const expectedUsage: Record<string, unknown> = { ...usage };
      delete expectedUsage["opencode"];
      if (storedCostMicroUsd !== undefined) expectedUsage["cost_micro_usd"] = storedCostMicroUsd;
      const echoed = Object.hasOwn(usage, "usage_semantic") || Object.hasOwn(usage, "usage_source");
      if (!echoed) {
        expectedUsage["usage_semantic"] = "openai";
        expectedUsage["usage_source"] = "openai";
      }
      expect(log.usage).toEqual(expectedUsage);
      expect(log.attemptEvidence[0].usage).toEqual(expectedUsage);
      expect(JSON.stringify(meta.generationLog)).not.toContain(secret);
      // 金额只以整数微美元落盘：渠道的浮点标价与它旁边的 `tokens.*` / `allowance` 都不进档。
      expect(JSON.stringify(meta.generationLog)).not.toContain("CHANNEL_OWNED_USAGE_MARKER");
      expect(JSON.stringify(meta.generationLog)).not.toContain("list_cost");
      expect(JSON.stringify(meta.generationLog)).not.toContain("allowance");
      const [report] = readArchiveReports(root);
      expect(report?.rounds[0]?.usage).toMatchObject(readings);
      expect(report?.rounds[0]?.attempts[0]?.usage).toMatchObject(readings);
      // 会话有三步、只有第一步带 usage。合计因此是 `null` 而不是第一步那个数:报告侧的既定纪律
      // 是「缺数据渲染 null,不渲染零」——把 1 步的读数冒充 3 步的合计,正是它在防的那种假。
      expect(report?.rounds).toHaveLength(3);
      for (const [metric, reading] of Object.entries(readings)) {
        const total = report?.totals[metric as keyof typeof report.totals];
        expect(total).toMatchObject({
          recordedTotal: reading.value,
          recordedRounds: reading.value === null ? 0 : 1,
          expectedRounds: 3,
        });
        // 只有「三步都带读数」口径才给 value;这里只有一步,所以缺席。
        expect(total?.value).toBeNull();
      }
      for (const json of [true, false]) {
        const output: string[] = [];
        const errors: string[] = [];
        expect(
          await runArchiveReport(["--root", root, ...(json ? ["--json"] : [])], {
            stdout: (text) => output.push(text),
            stderr: (text) => errors.push(text),
          }),
        ).toBe(0);
        expect(errors).toEqual([]);
        expect(output.join("")).not.toContain(secret);
        if (json) {
          const [first] = JSON.parse(output.join("")) as [
            { rounds: { usage: unknown }[]; totals: { costMicroUsd: unknown } },
          ];
          expect(first.rounds[0]?.usage).toMatchObject(readings);
          // `--json` 的合计与 token 指标同形：渠道没报时 `value` 为 null，不补 0。
          expect(first.totals.costMicroUsd).toMatchObject({
            recordedTotal: storedCostMicroUsd ?? null,
            recordedRounds: storedCostMicroUsd === undefined ? 0 : 1,
            expectedRounds: 3,
            value: null,
          });
        } else {
          expect(output.join("")).toContain("不相加作账单");
          // Markdown 合计节里这一行与 token 指标并列；缺数据时它写 null，不写 0。
          expect(output.join("")).toContain(
            `- 渠道标价（微美元）：null（已记录小计 ${storedCostMicroUsd ?? "null"}；覆盖 ${storedCostMicroUsd === undefined ? 0 : 1}/3）`,
          );
        }
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  },
);

it("未声明工具能力的族：起跑前拒跑并点名「本族未声明工具能力」,一次模型调用都不发", async () => {
  const root = makeRoot();
  const config: ModelConfig = {
    slug: "alpha",
    // 用 `responses` 当样本:它是今天唯一还没拿到协议事实的族(`messages` 已随票 09 声明)。
    endpointFamily: "responses",
    modelId: "fixture/model",
    baseUrl: "https://offline.invalid/v1",
    credentialEnvVar: "USAGE_REPORT_TEST_KEY",
    channelId: "usage-report-test-channel",
    contextLength: 100000,
    // ── 政策要跟着族走 ──
    //
    // `cache.mode: ephemeral-1h` 与 `output.field: max_tokens` 只有 messages 族合法。把它
    // 原样搬到 `responses` 会让「政策无效」先于「未声明工具能力」抛出,用例就测错了东西。
    generationPolicy: {
      endpoint: { family: "responses", ...evidence },
      reasoning: {
        intent: "high",
        control: "responses-effort",
        ...evidence,
      },
      // 不写 `maxTokens`:这一族要的是 `max_output_tokens`,而本用例不关心预算。
      output: { field: "server-default", includesReasoning: "unknown", ...evidence },
      transport: { authentication: "bearer" },
    },
  };
  const fetch = vi.fn(
    async () =>
      new Response(JSON.stringify({ content: [], stop_reason: "end_turn", usage: null }), {
        headers: { "content-type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetch);
  vi.stubEnv("USAGE_REPORT_TEST_KEY", secret);
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  try {
    // ── 这条用例以「拒跑」为被测行为,不是以 usage 投影为被测行为 ──
    //
    // 该席位挂的族没有声明工具能力(翻译没写,或写了但没被真实会话验证过)。所以 agent
    // 会话在**起跑前**被拒(`assertToolSurface`),而不是花 20 分钟跑到 0 候选才发现。
    //
    // 订正:这里原先写「该席位带不带 `tools` 都是 403,零证据」——那两次 403 是链路故障,
    // 复测三步全 200。
    //
    // 它原先覆盖的三件事仍然各有自己的家,没有丢:
    // - 缓存断点进请求体 → `packages/gen/src/http/endpoints.test.ts`(messages 族 buildBody);
    // - 口径 `anthropic` 的投影 → `packages/gen/src/generation-policy.test.ts` 的 `projectUsage`;
    // - 报告侧 `缓存写 1h` 的渲染 → `packages/runner/src/archive-report.test.ts`。
    await expect(
      withRealBash(workspaceDir, () =>
        generateOneModel(
          {
            root,
            runId: "r1",
            agentPrompt: { user: "任务:写 script.ts", system: "协议:每一步一个动作块" },
            createClient: createHttpModelClient,
            workspaceDir,
            now: () => new Date(),
            trial: completeGridTrial(),
            trialPlan: () => gridPlanFixture(),
          },
          config,
        ),
      ),
    ).rejects.toThrow(/端点位 responses 未声明工具调用能力/);
    // 拒跑在第一次模型调用之前:一分钱没花,也没有落任何档。
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(join(root, "archive/alpha/r1/meta.json"))).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

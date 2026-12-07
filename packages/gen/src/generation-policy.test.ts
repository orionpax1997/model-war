import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { loadModelsConfig, type ModelConfig } from "./config.js";
import {
  generationParams,
  generationRequestEvidence,
  parseGenerationPolicy,
} from "./generation-policy.js";
import { policyFixture } from "./generation-policy.fixture.js";
import { projectUsage, usageCaliberOf, withChannelCostMicroUsd } from "./generation-evidence.js";

const canonical = `models:
  - slug: fixture
    endpointFamily: chat-completions
    baseUrl: https://fixture.invalid/v1
    modelId: fixture/model
    credentialEnvVar: UNREAD_KEY
    channelId: fixture-channel
    generationPolicy:
      endpoint:
        family: chat-completions
        official:
          status: unverified
          source: offline-fixture/endpoint
        channel:
          status: accepted
          source: offline-fixture/channel
      reasoning:
        intent: high
        control: unverified
        official:
          status: unverified
          source: offline-fixture/unverified-reasoning
        channel:
          status: unverified
          source: offline-fixture/unverified-channel
      output:
        field: server-default
        includesReasoning: unknown
        official:
          status: unverified
          source: offline-fixture/output
        channel:
          status: unverified
          source: offline-fixture/channel-output
      transport:
        authentication: bearer
`;
const scratch = mkdtempSync(join(tmpdir(), "modelwar-policy-"));
afterAll(() => rmSync(scratch, { force: true, recursive: true }));

it.each([
  ["非法推理控制", "control: unverified", "control: mystery", /reasoning.control/],
  ["未验证不冒充支持", "control: unverified", "control: chat-effort", /未验证或明确不支持/],
  ["未验证与不支持分开", "control: unverified", "control: unsupported", /明确不支持证据/],
  ["端点映射冲突", "family: chat-completions", "family: responses", /endpoint.family/],
  [
    "输出字段冲突",
    "field: server-default",
    "field: max_output_tokens\n        maxTokens: 8192",
    /output.field/,
  ],
  [
    "未知默认上限不可伪造",
    "field: server-default",
    "field: server-default\n        maxTokens: 99999",
    /服务端默认/,
  ],
  [
    "非法版本头",
    "authentication: bearer",
    "authentication: bearer\n        anthropicVersion: tomorrow",
    /anthropicVersion/,
  ],
  ["未知字段", "intent: high", "intent: high\n        temperature: 0", /temperature:未知字段/],
  ["空证据", "source: offline-fixture/unverified-reasoning", 'source: ""', /source/],
  [
    "禁止透传覆盖",
    "    generationPolicy:",
    "    params:\n      temperature: 0\n    generationPolicy:",
    /不可与 params 混用/,
  ],
])("加载前诊断：%s", (_label, before, after, error) => {
  const path = join(scratch, "invalid.yaml");
  writeFileSync(path, canonical.replace(before, after));
  expect(() => loadModelsConfig(path)).toThrow(error);
});

const fixtureModel = (family: ModelConfig["endpointFamily"]): ModelConfig => ({
  slug: "fixture",
  endpointFamily: family,
  baseUrl: "https://fixture.invalid/v1",
  modelId: "fixture/model",
  credentialEnvVar: "UNREAD_KEY",
  channelId: "fixture-channel",
  generationPolicy: policyFixture(family),
});

it("官方声明不能替代代理的能力证据；未经验证不发送 native high", () => {
  const model = fixtureModel("responses");
  const policy = policyFixture("responses");
  expect(() =>
    generationParams({
      ...model,
      generationPolicy: {
        ...policy,
        reasoning: {
          ...policy.reasoning,
          channel: { status: "unverified", source: "channel not checked" },
        },
      },
    }),
  ).toThrow("未验证");
});

it("明确不支持是可见诊断，不降档、不改端点", () => {
  const model = fixtureModel("responses");
  const policy = policyFixture("responses");
  const config = {
    ...model,
    generationPolicy: {
      ...policy,
      reasoning: {
        ...policy.reasoning,
        control: "unsupported" as const,
        channel: { status: "unsupported" as const, source: "fixture rejects reasoning" },
      },
    },
  };
  expect(generationParams(config)).toEqual({ max_output_tokens: 8192 });
  expect(generationRequestEvidence(config)?.diagnostics).toContain(
    "high 未发送：渠道明确不支持推理控制",
  );
});

it.each(["chat-completions", "messages", "responses", "generate-content"] as const)(
  "能力映射与非法组合校验：%s",
  (family) => {
    const model = fixtureModel(family);
    expect(generationParams(model)).toEqual(
      family === "chat-completions"
        ? { reasoning_effort: "high", max_completion_tokens: 8192 }
        : family === "generate-content"
          ? {
              max_output_tokens: 8192,
              thinkingConfig: { thinkingLevel: "high", includeThoughts: true },
            }
          : family === "responses"
            ? { reasoning: { effort: "high" }, max_output_tokens: 8192 }
            : {
                thinking: { type: "adaptive" },
                output_config: { effort: "high" },
                max_tokens: 8192,
              },
    );
    expect(() =>
      generationParams({
        ...model,
        generationPolicy: {
          ...policyFixture(family),
          reasoning: {
            ...policyFixture(family).reasoning,
            control: family === "responses" ? "chat-effort" : "responses-effort",
          },
        },
      }),
    ).toThrow("不兼容");
  },
);

it("adaptive 中转扩展 forceAdaptiveThinking 显式声明，不污染默认映射", () => {
  const model = {
    ...fixtureModel("messages"),
    generationPolicy: policyFixture("messages", "adaptive-effort"),
  };
  expect(generationParams(model)).toEqual({
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
    max_tokens: 8192,
  });
  expect(
    generationParams({
      ...model,
      generationPolicy: {
        ...model.generationPolicy,
        reasoning: { ...model.generationPolicy.reasoning, forceAdaptiveThinking: true },
      },
    }),
  ).toEqual({
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
    forceAdaptiveThinking: true,
    max_tokens: 8192,
  });
  expect(() =>
    generationParams({
      ...model,
      generationPolicy: {
        ...policyFixture("messages", "thinking-enabled"),
        reasoning: {
          ...policyFixture("messages", "thinking-enabled").reasoning,
          forceAdaptiveThinking: true,
        },
      },
    }),
  ).toThrow("forceAdaptiveThinking");
  const issues: string[] = [];
  parseGenerationPolicy(
    {
      ...model.generationPolicy,
      reasoning: { ...model.generationPolicy.reasoning, forceAdaptiveThinking: "yes" },
    },
    "messages",
    "fixture",
    issues,
  );
  expect(issues.join()).toContain("forceAdaptiveThinking");
});

it("Google 族的三级思考档位写作 generationConfig.thinkingConfig，且不能溢到其他族", () => {
  const model = fixtureModel("generate-content");
  expect(generationParams(model)).toEqual({
    max_output_tokens: 8192,
    // `includeThoughts` 让思考增量成帧:没有它,长提示下网关会在静默期把连接掐掉。
    thinkingConfig: { thinkingLevel: "high", includeThoughts: true },
  });
  for (const family of ["chat-completions", "messages", "responses"] as const) {
    expect(() =>
      generationParams({
        ...fixtureModel(family),
        generationPolicy: policyFixture(family, "thinking-level"),
      }),
    ).toThrow("不兼容");
  }
});

it("开关式 thinking 保持自身语义，预算必须合法且不越输出上限", () => {
  const model = {
    ...fixtureModel("messages"),
    generationPolicy: policyFixture("messages", "thinking-enabled"),
  };
  expect(generationParams(model)).toEqual({
    thinking: { type: "enabled", budget_tokens: 2048 },
    max_tokens: 8192,
  });
  const issues: string[] = [];
  parseGenerationPolicy(
    {
      ...model.generationPolicy,
      reasoning: { ...model.generationPolicy.reasoning, budgetTokens: 8192 },
    },
    "messages",
    "fixture",
    issues,
  );
  expect(issues.join()).toContain("小于输出预算");
});

it("用量仅保留已回报白名单，不把缺字段补零，不累加推理与总量", () => {
  expect(projectUsage(undefined)).toBeUndefined();
  expect(projectUsage({})).toBeUndefined();
  expect(
    projectUsage({
      input_tokens: 12,
      output_tokens: 7,
      total_tokens: 19,
      output_tokens_details: { reasoning_tokens: 5, prompt: "SECRET" },
      provider_error: "SECRET",
      api_key: "SECRET",
      completion_tokens: -1,
    }),
  ).toEqual({
    input_tokens: 12,
    output_tokens: 7,
    total_tokens: 19,
    output_tokens_details: { reasoning_tokens: 5 },
  });
});

it("用量对象深度与枚举闭合；已知 billing/cache/thinking 数字保留，嵌套载荷与非法数值不透传", () => {
  const secret = "PRIVATE_PROVIDER_PAYLOAD";
  expect(
    projectUsage({
      usage_semantic: "openai",
      usage_source: "anthropic",
      output_tokens_details: {
        thinking_tokens: 13094,
        prompt: secret,
        output_tokens_details: { thinking_tokens: 99 },
      },
      input_tokens_details: {
        cache_write_tokens: 20392,
        cached_tokens: Number.MAX_SAFE_INTEGER + 1,
      },
      prompt_tokens_details: { cached_creation_tokens: null },
      billing_usage: {
        source: "claude_messages",
        semantic: "anthropic",
        error: secret,
        claude_usage: {
          input_tokens: 4,
          output_tokens: 9,
          cache_creation: {
            ephemeral_5m_input_tokens: 6,
            ephemeral_1h_input_tokens: 4,
            body: secret,
          },
          prompt: secret,
        },
        arbitrary: { input_tokens: 99999 },
      },
      reasoning_tokens: Infinity,
      cache_write_tokens: -1,
      thinking_tokens: 1.5,
    }),
  ).toEqual({
    usage_semantic: "openai",
    usage_source: "anthropic",
    output_tokens_details: { thinking_tokens: 13094 },
    input_tokens_details: { cache_write_tokens: 20392 },
    prompt_tokens_details: { cached_creation_tokens: null },
    billing_usage: {
      source: "claude_messages",
      semantic: "anthropic",
      claude_usage: {
        input_tokens: 4,
        output_tokens: 9,
        cache_creation: { ephemeral_5m_input_tokens: 6, ephemeral_1h_input_tokens: 4 },
      },
    },
  });
  expect(
    projectUsage({
      usage_semantic: secret,
      usage_source: secret,
      billing_usage: { source: secret, semantic: secret, claude_usage: { output_tokens: 3 } },
    }),
  ).toEqual({ billing_usage: { claude_usage: { output_tokens: 3 } } });
});

const cacheDecision = {
  mode: "ephemeral-1h",
  official: { status: "documented", source: "offline-fixture/cache-official" },
  channel: { status: "accepted", source: "offline-fixture/cache-channel" },
} as const;

it("缓存段只对 messages 族合法，且需要渠道证据；未知键与非法档位都拦下", () => {
  const parse = (
    family: ModelConfig["endpointFamily"],
    cache: unknown,
  ): { policy: ReturnType<typeof parseGenerationPolicy>; issues: string[] } => {
    const issues: string[] = [];
    const policy = parseGenerationPolicy(
      { ...policyFixture(family), cache },
      family,
      "fixture",
      issues,
    );
    return { policy, issues };
  };
  expect(parse("messages", cacheDecision).policy?.cache).toEqual(cacheDecision);
  expect(parse("messages", cacheDecision).issues).toEqual([]);
  expect(parse("messages", { ...cacheDecision, mode: "none" }).issues).toEqual([]);
  // cache_control 是 Messages 族的前缀断点语义；chat 族跟随服务端默认，不在这里干预。
  expect(parse("chat-completions", cacheDecision).issues.join()).toContain("仅 messages 族");
  expect(
    parse("messages", {
      ...cacheDecision,
      channel: { status: "unverified", source: "未测" },
    }).issues.join(),
  ).toContain("不能声明缓存断点");
  expect(parse("messages", { ...cacheDecision, mode: "ephemeral-2h" }).issues.join()).toContain(
    "cache.mode",
  );
  expect(parse("messages", { ...cacheDecision, control: "accepted" }).issues.join()).toContain(
    "cache.control:未知字段",
  );
  expect(parse("messages", { mode: "ephemeral-1h" }).issues.join()).toContain("cache.official");
});

it("缓存段进请求意图证据，不进请求参数：断点是 body 形状，由端点族自己摆", () => {
  const model = {
    ...fixtureModel("messages"),
    generationPolicy: { ...policyFixture("messages"), cache: cacheDecision },
  };
  expect(generationParams(model)).toEqual({
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
    max_tokens: 8192,
  });
  expect(generationRequestEvidence(model)?.policy.cache).toEqual(cacheDecision);
  expect(generationRequestEvidence(fixtureModel("messages"))?.policy.cache).toBeUndefined();
});

it("按端点族补用量口径：messages=anthropic，chat/responses=openai，Google 族没有对应枚举不写", () => {
  expect(
    projectUsage({ input_tokens: 4, cache_read_input_tokens: 6 }, usageCaliberOf("messages")),
  ).toEqual({
    input_tokens: 4,
    cache_read_input_tokens: 6,
    usage_semantic: "anthropic",
    usage_source: "anthropic",
  });
  for (const family of ["chat-completions", "responses"] as const) {
    expect(projectUsage({ prompt_tokens: 11 }, usageCaliberOf(family))).toEqual({
      prompt_tokens: 11,
      usage_semantic: "openai",
      usage_source: "openai",
    });
  }
  expect(projectUsage({ promptTokenCount: 5 }, usageCaliberOf("generate-content"))).toEqual({
    promptTokenCount: 5,
  });
  // 回显的是服务端实际采用的字段约定（线协议 ≠ 上游形状，Opus 兼容中转就是 chat 线协议 +
  // anthropic 字段），比按端点族推断更贴近事实：回显了任一字段就整对保留，端点族只补缺省。
  expect(
    projectUsage(
      { usage_semantic: "openai", usage_source: "anthropic", input_tokens: 4 },
      "anthropic",
    ),
  ).toEqual({ input_tokens: 4, usage_semantic: "openai", usage_source: "anthropic" });
  expect(projectUsage({ usage_semantic: "openai", input_tokens: 4 }, "anthropic")).toEqual({
    input_tokens: 4,
    usage_semantic: "openai",
  });
  // 空 usage 不因口径字段而变成「有读数」。
  expect(projectUsage({}, "anthropic")).toBeUndefined();
});

it("渠道标价只从 opencode.list_cost 归一成整数微美元；不读 allowance，不信任原载荷的同名键", () => {
  // 渠道报的浮点美元 → 整数微美元（×1000000 四舍五入）；旁边那两块不进档：
  // `tokens.*` 与本仓的 token 字段不同源，`allowance` 是订阅额度扣减而不是花费。
  expect(
    projectUsage({
      prompt_tokens: 12,
      opencode: {
        list_cost: 0.000068,
        allowance: { input: 1 },
        tokens: { input: 3, output: 199 },
      },
    }),
  ).toEqual({ prompt_tokens: 12, cost_micro_usd: 68 });
  // 四舍五入，不是截断；多次调用累加的读数因此可精确相加。
  expect(projectUsage({ opencode: { list_cost: 0.0000165 } })).toEqual({ cost_micro_usd: 17 });
  // 缺键、非数字、负数、非有限值都不产生这一格（不补 0）。
  for (const usage of [
    { prompt_tokens: 12 },
    { opencode: {} },
    { opencode: { list_cost: null } },
    { opencode: { list_cost: "0.000068" } },
    { opencode: { list_cost: -0.000068 } },
    { opencode: { list_cost: Number.POSITIVE_INFINITY } },
  ])
    expect(projectUsage(usage)?.cost_micro_usd).toBeUndefined();
  // 只有金额、金额又不合法时，整块 usage 就等于没投影出任何读数。
  expect(projectUsage({ opencode: { list_cost: null } })).toBeUndefined();
  // 原载荷里的同名键不被当权威：没有 `opencode.list_cost` 就没有金额。
  expect(projectUsage({ cost_micro_usd: 68, prompt_tokens: 12 })).toEqual({ prompt_tokens: 12 });
});

it("没有 generationPolicy 时写的原始 usage 同样裁掉渠道命名空间，只补归一后的金额", () => {
  // 「原始 usage」这条分支不按白名单裁剪，但渠道自有命名空间整块不进档：里面的 `allowance`
  // 是订阅额度扣减、`tokens.*` 与本仓 token 字段不同源。金额那一格与投影路径同源同单位。
  expect(
    withChannelCostMicroUsd({
      prompt_tokens: 12,
      completion_tokens: 7,
      opencode: {
        billing_source: "CHANNEL_OWNED_USAGE_MARKER",
        list_cost: 0.000068,
        allowance: { input: 1 },
        tokens: { input: 3, output: 199 },
      },
    }),
  ).toEqual({ prompt_tokens: 12, completion_tokens: 7, cost_micro_usd: 68 });
  // 渠道没报金额：命名空间照样裁掉，也不会凭空多个 `cost_micro_usd: 0`。
  expect(withChannelCostMicroUsd({ prompt_tokens: 12, opencode: { list_cost: null } })).toEqual({
    prompt_tokens: 12,
  });
  // 没有命名空间的原始载荷原样返回（同一个对象，不做无谓拷贝）。
  const plain = { prompt_tokens: 12 };
  expect(withChannelCostMicroUsd(plain)).toBe(plain);
  // 非对象原样返回：这条分支不做形状校验，那是读侧的事。
  expect(withChannelCostMicroUsd(undefined)).toBeUndefined();
});

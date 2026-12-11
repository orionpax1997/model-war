/**
 * 四端点族的**纯翻译**单测:不经网络,只喂 `buildBody` / `parseResponse` 输入,断言请求体形状与
 * 归一后的 `ModelResponse`。网络行为(鉴权头、状态码分类、超时)在 `client.test.ts` 用本地假端点覆盖。
 */

import { expect, it } from "vitest";
import type { ModelConfig } from "../config.js";
import { policyFixture } from "../generation-policy.fixture.js";
import type { ChatMessage } from "../model-client.js";
import { AGENT_TOOLS } from "../agent/tools.js";
import { endpointSpec } from "./endpoints.js";

const config = (family: ModelConfig["endpointFamily"]): ModelConfig => ({
  slug: "model-x",
  endpointFamily: family,
  baseUrl: "https://example.invalid/v1",
  modelId: "vendor/model-x",
  credentialEnvVar: "TEST_KEY",
  channelId: "test-channel",
});

/** Google 族的模型 id 直接进路径,用真实形状的 id 才能看见路径是不是拼对了。 */
const geminiConfig: ModelConfig = { ...config("generate-content"), modelId: "gemini-4-argon" };

it("四条端点族的路径各自钉死", () => {
  expect(endpointSpec("chat-completions").path(config("chat-completions"))).toBe(
    "/chat/completions",
  );
  expect(endpointSpec("messages").path(config("messages"))).toBe("/messages");
  expect(endpointSpec("responses").path(config("responses"))).toBe("/responses");
  // Google 把模型名写进路径,故路径是真源里的函数而不是常量串。
  expect(endpointSpec("generate-content").path(geminiConfig)).toBe(
    "/models/gemini-4-argon:generateContent",
  );
});

it("chat-completions 请求体:无工具声明时仍只有 model + messages + params 三个键(逐字)", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "s" },
    { role: "user", content: "u" },
  ];
  // 「不带工具声明的请求字节与今天完全一致」是票 01 的硬约束:一次性形态那条路一个字不动。
  // 所以这里驳的不仅是「多不多 tools」,而是整份请求体的键集合。
  expect(
    endpointSpec("chat-completions").buildBody(config("chat-completions"), messages, {
      temperature: 0.2,
    }),
  ).toEqual({
    model: "vendor/model-x",
    messages: [
      { role: "system", content: "s" },
      { role: "user", content: "u" },
    ],
    temperature: 0.2,
  });
  // 声明的缺省也是「没有」:空数组不等于「带上一个空 tools」。
  expect(
    endpointSpec("chat-completions").buildBody(
      config("chat-completions"),
      messages,
      {},
      {
        tools: [],
      },
    ),
  ).toEqual({ model: "vendor/model-x", messages });
});

it("chat-completions 请求体:有工具声明时多 tools 与 tool_choice,且 params 压不过声明", () => {
  const messages: ChatMessage[] = [{ role: "user", content: "u" }];
  const body = endpointSpec("chat-completions").buildBody(
    config("chat-completions"),
    messages,
    // 生成策略的产出面完全可能恰好带同名键(这里是故意的反例):它**压不动**协议。
    { temperature: 0.2, tools: [], tool_choice: "none" },
    { tools: AGENT_TOOLS },
  );
  expect(body.tool_choice).toBe("auto");
  const tools = body.tools as readonly { type: string; function: Record<string, unknown> }[];
  expect(tools).toHaveLength(7);
  expect(tools.map((tool) => tool.function.name)).toEqual([
    "bash",
    "write",
    "edit",
    "check",
    "probe",
    "evaluate",
    "finish",
  ]);
  for (const tool of tools) expect(tool.type).toBe("function");
  // 声明逐字进请求体的 `function`(名字 / 描述 / 参数 Schema 都不重写)。
  expect(tools[0]?.function).toEqual({
    name: AGENT_TOOLS[0].name,
    description: AGENT_TOOLS[0].description,
    parameters: AGENT_TOOLS[0].parameters,
  });
  expect(body.temperature).toBe(0.2);
  expect(body.model).toBe("vendor/model-x");
});

it("chat-completions 响应:取 choices[0].message.content / finish_reason / usage", () => {
  const response = endpointSpec("chat-completions").parseResponse({
    choices: [{ message: { content: "脚本正文" }, finish_reason: "length" }],
    usage: { total_tokens: 11 },
  });
  expect(response).toMatchObject({
    text: "脚本正文",
    finishReason: "length",
    usage: { total_tokens: 11 },
  });
});

it("chat-completions 缺停止字段时保持未知，不伪造 stop", () => {
  expect(endpointSpec("chat-completions").parseResponse({})).toMatchObject({
    text: "",
    finishReason: "unknown",
    usage: undefined,
  });
  expect(endpointSpec("chat-completions").parseResponse("not an object")).toMatchObject({
    text: "",
    finishReason: "unknown",
    usage: undefined,
  });
});

/**
 * 一次**真**工具调用响应的形状(`xiaomi/mimo-v2.6-flash` 与 `tencent/hy4-flash` 的实测读音,
 * 只留断言要用的键)。
 *
 * ── 这条夹具是 inkling 那场的死因 ──
 *
 * `archive/inkling-2-small/failed-2026-11-19T10-54-29-233Z.json` 里 `steps[0..2].raw === ""`、
 * `finishReason: "tool_calls"`、`completion_tokens: 55`、`termination: "action-parse"`、0 候选。
 * 模型**不是没说话**,它说的话全在 `tool_calls` 里,而旧解析器只读 `content`——于是「55 个 token
 * 的产物」在档案里是一条 0 字节的步。改完之后它必须是活的:`text: ""` 但 `toolCalls` 在场。
 *
 * 两个键同时可给:实测 `hy4-flash` 在 `finish_reason: "tool_calls"` 时 `content` 是一段短文本
 * (78 字符),`mimo-v2.6-flash` 那边是 `null`。两种形状都要能读。
 */
const TOOL_CALL_RESPONSE = {
  choices: [
    {
      finish_reason: "tool_calls",
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1b5d910870c9444ca6fea2d4",
            type: "function",
            function: {
              name: "bash",
              arguments: '{"command": "ls -la /contract; echo ---; wc -l /contract/*.md"}',
            },
          },
        ],
      },
    },
  ],
  usage: { prompt_tokens: 1360, completion_tokens: 55, total_tokens: 1415 },
};

it("chat-completions 响应:`content: null` + `finish_reason: tool_calls` → text 空串 + toolCalls 在场", () => {
  const response = endpointSpec("chat-completions").parseResponse(TOOL_CALL_RESPONSE);
  expect(response).toEqual({
    text: "",
    toolCalls: [
      {
        name: "bash",
        argumentsJson: '{"command": "ls -la /contract; echo ---; wc -l /contract/*.md"}',
      },
    ],
    finishReason: "tool_calls",
    usage: { prompt_tokens: 1360, completion_tokens: 55, total_tokens: 1415 },
    stopDetails: { reason: "tool_calls" },
  });
});

it("chat-completions 响应:同时说话与调用时两个键各盖一件事,`arguments` 逐字不重编码", () => {
  // 渠道给的原始字节里带它自己的空格与转义写法;`JSON.parse` 再 `JSON.stringify` 会改掉它,
  // 而下一轮发回历史用的就是这串字节(「与发回去的字节同源」)。
  const argumentsJson = '{ "command" : "printf \\u003cb\\u003e" }';
  const response = endpointSpec("chat-completions").parseResponse({
    ...TOOL_CALL_RESPONSE,
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          content: "我先看一下契约。",
          tool_calls: [
            {
              id: "chatcmpl-tool-97e8f97317c35d2e",
              function: { name: "bash", arguments: argumentsJson },
            },
            // 缺 `function.name` 的那一格丢掉:说不出调了什么,不是一个可判定的动作。
            { id: "x", function: { arguments: "{}" } },
          ],
        },
      },
    ],
  });
  expect(response.text).toBe("我先看一下契约。");
  expect(response.toolCalls).toEqual([{ name: "bash", argumentsJson }]);
});

it("chat-completions 响应:零次调用时不挂 `toolCalls` 空壳", () => {
  const response = endpointSpec("chat-completions").parseResponse({
    choices: [{ message: { content: "只说不动" }, finish_reason: "stop" }],
  });
  expect("toolCalls" in response).toBe(false);
  // 显式空数组则归一成缺席:两种写法是同一个事实,不该在读侧长得不一样。
  expect(
    "toolCalls" in
      endpointSpec("chat-completions").parseResponse({
        choices: [{ message: { content: "", tool_calls: [] } }],
      }),
  ).toBe(false);
});

it("chat-completions 请求消息:assistant 的 `tool_calls` 与 tool 角色的 `tool_call_id` 按角色分支写", () => {
  const messages: ChatMessage[] = [
    { role: "user", content: "读契约" },
    {
      role: "assistant",
      content: "",
      // 配对基准 id:两处(assistant 的 `tool_calls[i].id` 与 tool 的 `tool_call_id`)都由它派生。
      toolCallId: "call-1",
      toolCalls: [{ name: "bash", argumentsJson: '{"command": "cat /contract/README.md"}' }],
    },
    { role: "tool", toolCallId: "call-1", content: "exit code: 0" },
  ];
  const body = endpointSpec("chat-completions").buildBody(
    config("chat-completions"),
    messages,
    {},
    { tools: AGENT_TOOLS },
  );
  expect(body.messages).toEqual([
    { role: "user", content: "读契约" },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          // `id` 是**必填**:缺它渠道回 400 `messages.N.tool_calls.0.id expected string`
          // (2026-11-20 真请求探针)。值是我们自己确定性派生的,不是渠道给的。
          id: "call-1",
          type: "function",
          function: { name: "bash", arguments: '{"command": "cat /contract/README.md"}' },
        },
      ],
    },
    { role: "tool", content: "exit code: 0", tool_call_id: "call-1" },
  ]);
});

it("chat-completions 请求消息:同一轮多条调用各有 id,首条就是配对基准", () => {
  // 一步只执行一次调用(票 02 的判据),但历史里可能出现一轮多条(那一步被拒、照样回喂)。
  // 每条都必须有 `id`——两条共用一个 id 会让工具消息的归属不可读。
  const body = endpointSpec("chat-completions").buildBody(
    config("chat-completions"),
    [
      {
        role: "assistant",
        content: "",
        toolCallId: "call-7",
        toolCalls: [
          { name: "bash", argumentsJson: "{}" },
          { name: "bash", argumentsJson: "{}" },
        ],
      },
    ],
    {},
  );
  const calls = (body.messages as { tool_calls: { id: string }[] }[])[0]?.tool_calls;
  expect(calls?.map((call) => call.id)).toEqual(["call-7", "call-7-1"]);
});

it("chat-completions 请求消息:缺 `toolCallId` 时也写 id(漏掉这个键就是上游 400)", () => {
  const body = endpointSpec("chat-completions").buildBody(
    config("chat-completions"),
    [{ role: "assistant", content: "", toolCalls: [{ name: "bash", argumentsJson: "{}" }] }],
    {},
  );
  const calls = (body.messages as { tool_calls: { id?: string }[] }[])[0]?.tool_calls;
  expect(calls?.[0]?.id).toBe("call-0");
});

it("三族声明了工具能力且形状互不相同;responses 仍未声明", () => {
  // 形状是「这一族怎么把工具翻译」的名字,不是端点名:三族的 wire 形状不同,所以值不同。
  expect(endpointSpec("chat-completions").tools).toEqual({ shape: "function-json-schema" });
  expect(endpointSpec("messages").tools).toEqual({ shape: "anthropic-input-schema" });
  expect(endpointSpec("generate-content").tools).toEqual({
    shape: "google-function-declaration",
  });
  // `responses` 连协议事实都还没有,仍不声明(席位在起跑前拒跑)。generate-content 的翻译按
  // Google API 形状新写、声明在案,但 zen 网关的真实接受度待 roundtrip 探测回填(见 endpoints.ts)。
  expect(endpointSpec("responses").tools).toBeUndefined();
});

it("responses 族遇到 `tool` 角色观测消息时当场抬错,不发一个上游认不出的 body", () => {
  // 这道防线是「上层忘了起跑前拒跑」的最后一层:一个能发出去但意思错了的 body,在报告里
  // 与「模型写错了」同形。
  expect(() =>
    endpointSpec("responses").buildBody(
      config("responses"),
      [{ role: "tool", toolCallId: "call-1", content: "x" }],
      {},
    ),
  ).toThrow(/不支持工具调用/);
});

it("generate-content 族:没有配对 assistant 的 `tool` 观测消息仍当场抬错(历史构造应成对)", () => {
  // 翻译之后 `tool` 不再一律抬错(零调用那一步的观测是普通 user 文本),但孤儿观测仍是
  // 接线错误:functionResponse 没有 functionCall 可配对,上游只能 400。
  expect(() =>
    endpointSpec("generate-content").buildBody(
      geminiConfig,
      [{ role: "tool", toolCallId: "call-1", content: "x" }],
      {},
    ),
  ).toThrow(/没有配对 assistant/);
});

it("messages 族:没有配对 assistant 的 `tool` 观测消息仍当场抬错(历史构造应成对)", () => {
  // 翻译之后 `tool` 不再一律抛错(零调用的那一步,观测是普通 user 文本),但「孤儿 tool 消息」
  // 仍是接线错误:发出去就是一个没有 `tool_use` 可配对的 `tool_result`,上游 400。
  expect(() =>
    endpointSpec("messages").buildBody(
      config("messages"),
      [{ role: "tool", toolCallId: "call-1", content: "x" }],
      {},
    ),
  ).toThrow(/没有配对 assistant/);
});

it("generate-content 请求体:带工具声明时挂 functionDeclarations 与 ANY 的 toolConfig", () => {
  const body = endpointSpec("generate-content").buildBody(
    geminiConfig,
    [{ role: "user", content: "x" }],
    {},
    {
      tools: [
        {
          name: "bash",
          description: "run a command",
          parameters: {
            type: "object",
            properties: {
              command: { type: "string" },
              env: {
                type: "object",
                properties: { k: { type: "string" } },
                additionalProperties: false,
              },
            },
            required: ["command"],
            additionalProperties: false,
          },
        },
      ],
    },
  );
  // additionalProperties 不在 Google Schema 子集里(顶层与嵌套都须在翻译层剔除,否则整请求
  // 被上游 400,2026-12-11 carbon 实测);其余参数形状原样透传。
  expect(body.tools).toEqual([
    {
      functionDeclarations: [
        {
          name: "bash",
          description: "run a command",
          parameters: {
            type: "object",
            properties: {
              command: { type: "string" },
              env: { type: "object", properties: { k: { type: "string" } } },
            },
            required: ["command"],
          },
        },
      ],
    },
  ]);
  // ANY 与 chat 族的 tool_choice:"required" 同义:会话循环每步等一条调用。
  expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: "ANY" } });
});

it("generate-content 历史:assistant 的调用翻成 functionCall 段,观测按配对翻成 functionResponse", () => {
  const body = endpointSpec("generate-content").buildBody(
    geminiConfig,
    [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "",
        toolCallId: "call-1",
        toolCalls: [{ name: "bash", argumentsJson: '{"command":"ls"}' }],
      },
      { role: "tool", toolCallId: "call-1", content: "exit 0" },
      { role: "user", content: "next" },
    ],
    {},
  );
  expect(body.contents).toEqual([
    { role: "user", parts: [{ text: "hi" }] },
    { role: "model", parts: [{ functionCall: { name: "bash", args: { command: "ls" } } }] },
    {
      role: "user",
      parts: [
        { functionResponse: { name: "bash", response: { result: "exit 0" } } },
        { text: "next" },
      ],
    },
  ]);
});

it("generate-content 历史:多调用被拒步逐段补齐 functionResponse,坏参数兜底空对象", () => {
  const body = endpointSpec("generate-content").buildBody(
    geminiConfig,
    [
      {
        role: "assistant",
        content: "",
        toolCallId: "call-1",
        toolCalls: [
          { name: "bash", argumentsJson: '{"command":"a"}' },
          { name: "bash", argumentsJson: "not json" },
        ],
      },
      { role: "tool", toolCallId: "call-1", content: "真实观测" },
    ],
    {},
  );
  const contents = body.contents as { role: string; parts: Record<string, unknown>[] }[];
  expect(contents[0]?.parts).toEqual([
    { functionCall: { name: "bash", args: { command: "a" } } },
    { functionCall: { name: "bash", args: {} } },
  ]);
  const responses = contents[1]?.parts as { functionResponse: { response: { result: string } } }[];
  expect(responses[0]?.functionResponse.response.result).toBe("真实观测");
  expect(responses[1]?.functionResponse.response.result).toContain("没有为本次调用执行");
});

it("generate-content 历史:零调用那一步的观测当普通 user 文本,不发孤儿 functionResponse", () => {
  const body = endpointSpec("generate-content").buildBody(
    geminiConfig,
    [
      { role: "assistant", content: "你好" },
      { role: "tool", toolCallId: "call-1", content: "纠正说明" },
    ],
    {},
  );
  expect(body.contents).toEqual([
    { role: "model", parts: [{ text: "你好" }] },
    { role: "user", parts: [{ text: "纠正说明" }] },
  ]);
});

it("generate-content 响应:functionCall 段读回 toolCalls,缺 name 的段丢掉", () => {
  const response = endpointSpec("generate-content").parseResponse({
    candidates: [
      {
        content: {
          parts: [
            { functionCall: { name: "bash", args: { command: "ls" } } },
            { functionCall: { args: { command: "x" } } },
          ],
        },
        finishReason: "STOP",
      },
    ],
  });
  expect(response.toolCalls).toEqual([{ name: "bash", argumentsJson: '{"command":"ls"}' }]);
});

it("generate-content 流式:跨帧同名段浅合并 args,同帧两段记为两次调用", () => {
  const accumulator = requireStreaming("generate-content").createAccumulator();
  const frame = (parts: unknown[]) => ({ candidates: [{ content: { parts } }] });
  accumulator.push(frame([{ functionCall: { name: "bash", args: { command: "ls" } } }]));
  accumulator.push(frame([{ functionCall: { name: "bash", args: { cwd: "/tmp" } } }]));
  accumulator.push(
    frame([
      { functionCall: { name: "bash", args: { command: "a" } } },
      { functionCall: { name: "bash", args: { command: "b" } } },
    ]),
  );
  expect(accumulator.result().toolCalls).toEqual([
    { name: "bash", argumentsJson: '{"command":"a","cwd":"/tmp"}' },
    { name: "bash", argumentsJson: '{"command":"b"}' },
  ]);
});

it("generate-content 响应:thoughtSignature 按调用序号读回签名回传条目", () => {
  const response = endpointSpec("generate-content").parseResponse({
    candidates: [
      {
        content: {
          parts: [
            { thought: true, text: "思考", thoughtSignature: "sig-text" },
            { thoughtSignature: "sig-1", functionCall: { name: "bash", args: { command: "ls" } } },
          ],
        },
        finishReason: "STOP",
      },
    ],
  });
  expect(response.toolCalls).toEqual([{ name: "bash", argumentsJson: '{"command":"ls"}' }]);
  expect(response.reasoning).toEqual({
    carry: "signed",
    blocks: [
      { signature: "sig-text", callIndex: -1 },
      { signature: "sig-1", callIndex: 0 },
    ],
    dropped: 0,
  });
});

it("generate-content 历史:functionCall 段带回其 thoughtSignature", () => {
  // 缺签名时上游整请求 400(carbon 实测),所以回放必须逐段贴回:第 i 个调用段带第 i 份签名。
  const body = endpointSpec("generate-content").buildBody(
    geminiConfig,
    [
      {
        role: "assistant",
        content: "",
        toolCallId: "call-1",
        reasoning: {
          carry: "signed",
          blocks: [{ signature: "sig-1", callIndex: 0 }],
          dropped: 0,
        },
        toolCalls: [{ name: "bash", argumentsJson: '{"command":"ls"}' }],
      },
      { role: "tool", toolCallId: "call-1", content: "ok" },
    ],
    {},
  );
  const contents = body.contents as { role: string; parts: Record<string, unknown>[] }[];
  expect(contents[0]?.parts).toEqual([
    { thoughtSignature: "sig-1", functionCall: { name: "bash", args: { command: "ls" } } },
  ]);
});

it("generate-content 流式:thoughtSignature 随帧累积进 reasoning 回传", () => {
  const accumulator = requireStreaming("generate-content").createAccumulator();
  accumulator.push({
    candidates: [
      {
        content: {
          parts: [
            { thoughtSignature: "sig-9", functionCall: { name: "bash", args: { command: "ls" } } },
          ],
        },
        finishReason: "STOP",
      },
    ],
  });
  expect(accumulator.result().reasoning).toEqual({
    carry: "signed",
    blocks: [{ signature: "sig-9", callIndex: 0 }],
    dropped: 0,
  });
});

it("messages 请求体:system 抽到顶层,不进 messages;max_tokens 缺省由工程常量兜底", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "第一条系统提示" },
    { role: "system", content: "第二条系统提示" },
    { role: "user", content: "u" },
  ];
  const body = endpointSpec("messages").buildBody(config("messages"), messages, {
    temperature: 0.4,
  });
  expect(body).toEqual({
    model: "vendor/model-x",
    max_tokens: 8192,
    temperature: 0.4,
    messages: [{ role: "user", content: "u" }],
    system: "第一条系统提示\n\n第二条系统提示",
  });
});

it("messages 请求体:params 里的 max_tokens 覆盖缺省;无 system 时不挂 system 键", () => {
  const body = endpointSpec("messages").buildBody(
    config("messages"),
    [{ role: "user", content: "u" }],
    {
      max_tokens: 512,
    },
  );
  expect(body.max_tokens).toBe(512);
  expect("system" in body).toBe(false);
});

/**
 * 缓存断点的配置面：只给 messages 族写这一段，其余族不写（缺省即不干预）。
 * 这里用 fixture 证据声明，不冒充生产模型的渠道证据。
 */
const cachedConfig = (
  family: ModelConfig["endpointFamily"],
  mode: "none" | "ephemeral" | "ephemeral-1h",
): ModelConfig => ({
  ...config(family),
  generationPolicy: {
    ...policyFixture(family),
    cache: {
      mode,
      official: { status: "documented", source: "offline-fixture/cache-official" },
      channel: { status: "accepted", source: "offline-fixture/cache-channel" },
    },
  },
});

it("messages 缓存断点:system 与最后一条 user 消息的最后一个块打 cache_control(1h)", () => {
  const body = endpointSpec("messages").buildBody(
    cachedConfig("messages", "ephemeral-1h"),
    [
      { role: "system", content: "契约前缀" },
      { role: "user", content: "第一轮" },
      { role: "assistant", content: "第一版脚本" },
      { role: "user", content: "第二轮" },
    ],
    { max_tokens: 512 },
  );
  const control = { type: "ephemeral", ttl: "1h" };
  expect(body.system).toEqual([{ type: "text", text: "契约前缀", cache_control: control }]);
  // 断点在前缀末尾：中间消息保持字符串载荷，只有最后一条消息的最后一个块挂标记。
  expect(body.messages).toEqual([
    { role: "user", content: "第一轮" },
    { role: "assistant", content: "第一版脚本" },
    { role: "user", content: [{ type: "text", text: "第二轮", cache_control: control }] },
  ]);
});

it("messages 缓存断点:ephemeral 不带 ttl;mode none、未配置、非 messages 族都保持字符串载荷", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "s" },
    { role: "user", content: "u" },
  ];
  const ephemeral = endpointSpec("messages").buildBody(
    cachedConfig("messages", "ephemeral"),
    messages,
    {},
  );
  expect(ephemeral.system).toEqual([
    { type: "text", text: "s", cache_control: { type: "ephemeral" } },
  ]);
  expect(ephemeral.messages).toEqual([
    { role: "user", content: [{ type: "text", text: "u", cache_control: { type: "ephemeral" } }] },
  ]);
  for (const candidate of [
    endpointSpec("messages").buildBody(cachedConfig("messages", "none"), messages, {}),
    endpointSpec("messages").buildBody(config("messages"), messages, {}),
  ]) {
    expect(candidate.system).toBe("s");
    expect(candidate.messages).toEqual([{ role: "user", content: "u" }]);
  }
  // chat 族的服务端默认缓存已经生效，加任何缓存参数都是多余干预。
  expect(
    endpointSpec("chat-completions").buildBody(
      cachedConfig("chat-completions", "ephemeral-1h"),
      messages,
      {},
    ),
  ).toEqual({
    model: "vendor/model-x",
    messages: [
      { role: "system", content: "s" },
      { role: "user", content: "u" },
    ],
  });
});

it("messages 流式请求体同样带缓存断点，stream 不覆盖断点", () => {
  const body = requireStreaming("messages").buildBody(
    cachedConfig("messages", "ephemeral-1h"),
    [{ role: "user", content: "u" }],
    { max_tokens: 512 },
  );
  expect(body).toEqual({
    model: "vendor/model-x",
    max_tokens: 512,
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "u", cache_control: { type: "ephemeral", ttl: "1h" } }],
      },
    ],
    stream: true,
  });
});

it("messages 响应:content 里只拼 type=text 的块;stop_reason 归一", () => {
  const spec = endpointSpec("messages");
  const response = spec.parseResponse({
    content: [
      { type: "text", text: "ab" },
      { type: "thinking", thinking: "忽略我" },
      { type: "text", text: "cd" },
    ],
    stop_reason: "max_tokens",
    usage: { output_tokens: 9 },
  });
  expect(response).toMatchObject({
    text: "abcd",
    finishReason: "length",
    usage: { output_tokens: 9 },
  });
});

it("messages 响应:end_turn → stop,stop_sequence → stop,未知原因透传,缺 stop_reason → unknown", () => {
  const spec = endpointSpec("messages");
  const reason = (stopReason: string | undefined): string =>
    spec.parseResponse(stopReason === undefined ? {} : { stop_reason: stopReason }).finishReason;
  expect(reason("end_turn")).toBe("stop");
  expect(reason("stop_sequence")).toBe("stop");
  expect(reason("pause_turn")).toBe("pause_turn");
  expect(reason(undefined)).toBe("unknown");
});

it("responses 请求体:model + input(含 system);params 透传", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "s" },
    { role: "user", content: "u" },
  ];
  expect(
    endpointSpec("responses").buildBody(config("responses"), messages, { temperature: 0.1 }),
  ).toEqual({
    model: "vendor/model-x",
    temperature: 0.1,
    input: [
      { role: "system", content: "s" },
      { role: "user", content: "u" },
    ],
  });
});

it("responses 响应:拼 output 里 message 的 output_text;completed → stop;incomplete → length", () => {
  const spec = endpointSpec("responses");
  const output = [
    { type: "reasoning", summary: [] },
    {
      type: "message",
      role: "assistant",
      content: [
        { type: "output_text", text: "part1" },
        { type: "output_text", text: "part2" },
      ],
    },
  ];
  expect(
    spec.parseResponse({ status: "completed", output, usage: { total_tokens: 3 } }),
  ).toMatchObject({
    text: "part1part2",
    finishReason: "stop",
    usage: { total_tokens: 3 },
  });
  expect(
    spec.parseResponse({
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output,
    }).finishReason,
  ).toBe("length");
  expect(
    spec.parseResponse({ incomplete_details: { reason: "max_output_tokens" }, output })
      .finishReason,
  ).toBe("length");
});

// ── 流式能力:chat-completions 与 messages 声明;responses 缺省即非流式 ─────────────

// 声明了流式能力的族缺一个,直接抛比把 `undefined` 当成功更能指出问题。
const requireStreaming = (family: ModelConfig["endpointFamily"]) => {
  const streaming = endpointSpec(family).streaming;
  if (streaming === undefined) {
    throw new Error(`${family} 没有声明流式能力`);
  }
  return streaming;
};

it("流式能力是可选字段:chat-completions / messages / generate-content 声明,responses 缺省即非流式", () => {
  expect(endpointSpec("chat-completions").streaming).toBeDefined();
  expect(endpointSpec("messages").streaming).toBeDefined();
  expect(endpointSpec("generate-content").streaming).toBeDefined();
  expect(endpointSpec("responses").streaming).toBeUndefined();
});

it("generate-content 不拼流式路径:请求走 :generateContent,累积器仅在上游回 SSE 时兜底", () => {
  const streaming = requireStreaming("generate-content");
  // zen 的 streamGenerateContent?alt=sse 实测每步约 2 分钟(carbon,输出才几十 token),
  // 整场撞 30 分钟墙钟;同一端点非流式路径同形状请求 11 秒级返回。故声明里不带 path,
  // 客户端回退 spec.path 的非流式路径。
  expect(streaming.path).toBeUndefined();
  expect(endpointSpec("generate-content").path(geminiConfig)).toBe(
    "/models/gemini-4-argon:generateContent",
  );
  // 无哨兵:万一上游回帧,最后一条数据帧后直接关连接仍能收尾。
  expect(streaming.endsOnStreamClose).toBe(true);
});

it("chat-completions 流式请求体 = 非流式体 + stream:true + include_usage;params 同名键压不过本层", () => {
  const body = requireStreaming("chat-completions").buildBody(
    config("chat-completions"),
    [
      { role: "system", content: "s" },
      { role: "user", content: "u" },
    ],
    { temperature: 0.2, stream: false, stream_options: { include_usage: false } },
  );
  expect(body).toEqual({
    model: "vendor/model-x",
    messages: [
      { role: "system", content: "s" },
      { role: "user", content: "u" },
    ],
    temperature: 0.2,
    stream: true,
    stream_options: { include_usage: true },
  });
});

it("chat-completions 流累积器:只拼 delta.content,忽略 reasoning_content", () => {
  const accumulator = requireStreaming("chat-completions").createAccumulator();
  accumulator.push({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
  accumulator.push({ choices: [{ delta: { reasoning_content: "The" }, finish_reason: null }] });
  accumulator.push({ choices: [{ delta: { reasoning_content: " answer is" } }] });
  accumulator.push({ choices: [{ delta: { content: "脚本" }, finish_reason: null }] });
  accumulator.push({ choices: [{ delta: { content: "正文" }, finish_reason: null }] });
  accumulator.push({ choices: [{ delta: {}, finish_reason: "stop" }] });

  expect(accumulator.result()).toMatchObject({
    text: "脚本正文",
    finishReason: "stop",
    usage: undefined,
  });
});

it("chat-completions 流累积器:`delta.tool_calls` 按 index 拼分片,结果与非流式逐字相等", () => {
  // 一次真工具调用切成 3 帧:首帧只带 `name`(`arguments` 是空串),中帧把 `arguments` 分两片。
  // 这是上游的**真形状**——SSE 是一串增量,不是一整份 JSON。
  const argumentsJson = '{"command": "ls -la /contract; echo ---; wc -l /contract/*.md"}';
  const accumulator = requireStreaming("chat-completions").createAccumulator();
  accumulator.push({
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call_1b5d910870c9444ca6fea2d4",
              type: "function",
              function: { name: "bash", arguments: "" },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  });
  accumulator.push({
    choices: [
      {
        index: 0,
        delta: { tool_calls: [{ index: 0, function: { arguments: argumentsJson.slice(0, 20) } }] },
        finish_reason: null,
      },
    ],
  });
  accumulator.push({
    choices: [
      {
        index: 0,
        delta: { tool_calls: [{ index: 0, function: { arguments: argumentsJson.slice(20) } }] },
        finish_reason: null,
      },
    ],
  });
  accumulator.push({
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 1360, completion_tokens: 55 },
  });

  const streamed = accumulator.result();
  // 两边比的是**整份统一形状**:走不走流式不能得到两个 `argumentsJson`——那串字节要原样
  // 发回下一轮,而「发回去的 == 落盘的」不允许两个读法各造一份。
  expect(streamed).toEqual(
    endpointSpec("chat-completions").parseResponse({
      choices: [
        {
          index: 0,
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_1b5d910870c9444ca6fea2d4",
                type: "function",
                function: { name: "bash", arguments: argumentsJson },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 1360, completion_tokens: 55 },
    }),
  );
  expect(streamed.toolCalls).toEqual([{ name: "bash", argumentsJson }]);
  expect(streamed.text).toBe("");
});

it("chat-completions 流累积器:多个调用按 index 归位,不因交错抵达而串成一串", () => {
  // 实测 `mimo-v2.6-flash` 一次回两条调用。分片交错时若按「推一个到末尾」聚合,
  // 第二个调用的参数会被接到第一个后面,而那是一个**看起来像模型写坏了 JSON** 的假象。
  const accumulator = requireStreaming("chat-completions").createAccumulator();
  accumulator.push({
    choices: [
      {
        delta: {
          tool_calls: [
            { index: 0, function: { name: "bash", arguments: '{"command": "' } },
            { index: 1, function: { name: "check", arguments: "{" } },
          ],
        },
      },
    ],
  });
  accumulator.push({
    choices: [
      {
        delta: {
          tool_calls: [
            { index: 1, function: { arguments: "}" } },
            { index: 0, function: { arguments: 'ls"}' } },
          ],
        },
      },
    ],
  });
  expect(accumulator.result().toolCalls).toEqual([
    { name: "bash", argumentsJson: '{"command": "ls"}' },
    { name: "check", argumentsJson: "{}" },
  ]);
});

it("chat-completions 流累积器:usage 取最后一个非空帧,`usage:null` 中途帧不清掉它", () => {
  const accumulator = requireStreaming("chat-completions").createAccumulator();
  accumulator.push({ choices: [{ delta: { content: "x" }, finish_reason: null }] });
  accumulator.push({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  accumulator.push({ choices: [], usage: null });
  accumulator.push({
    choices: [],
    usage: {
      prompt_tokens: 17800,
      completion_tokens: 900,
      completion_tokens_details: { reasoning_tokens: 640 },
    },
  });

  expect(accumulator.result()).toMatchObject({
    text: "x",
    finishReason: "unknown",
    usage: {
      prompt_tokens: 17800,
      completion_tokens: 900,
      completion_tokens_details: { reasoning_tokens: 640 },
    },
  });
});

it("chat-completions 流累积器:finish_reason 取最后一个非空值(截断的 length),非终点帧的 null 不算", () => {
  const accumulator = requireStreaming("chat-completions").createAccumulator();
  accumulator.push({ choices: [{ delta: { content: "半截" }, finish_reason: null }] });
  accumulator.push({ choices: [{ delta: {}, finish_reason: "length" }] });
  expect(accumulator.result()).toMatchObject({
    text: "半截",
    finishReason: "length",
    usage: undefined,
  });
});

it("messages 流式请求体 = 非流式体 + stream:true;params 同名键压不过本层", () => {
  const body = requireStreaming("messages").buildBody(
    config("messages"),
    [{ role: "user", content: "u" }],
    { max_tokens: 512, stream: false },
  );
  expect(body).toEqual({
    model: "vendor/model-x",
    max_tokens: 512,
    messages: [{ role: "user", content: "u" }],
    stream: true,
  });
});

it("messages 流累积器:只拼 text_delta,thinking_delta/签名不进正文;message_stop 收尾", () => {
  const accumulator = requireStreaming("messages").createAccumulator();
  expect(accumulator.done?.()).toBe(false);
  accumulator.push({ type: "message_start", message: { usage: { input_tokens: 32 } } });
  accumulator.push({ type: "content_block_start", index: 0, content_block: { type: "text" } });
  accumulator.push({
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "先想" },
  });
  accumulator.push({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "脚本" },
  });
  accumulator.push({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "正文" },
  });
  accumulator.push({
    type: "message_delta",
    delta: { stop_reason: "end_turn" },
    usage: { output_tokens: 2 },
  });
  expect(accumulator.done?.()).toBe(false);
  accumulator.push({ type: "message_stop" });
  expect(accumulator.done?.()).toBe(true);
  expect(accumulator.result()).toMatchObject({
    text: "脚本正文",
    finishReason: "stop",
    usage: { input_tokens: 32, output_tokens: 2 },
    stopDetails: { reason: "end_turn" },
  });
});

it("messages 流累积器:max_tokens → length;空累积器与非流式缺字段同一缺省", () => {
  const accumulator = requireStreaming("messages").createAccumulator();
  accumulator.push({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: {} });
  accumulator.push({ type: "message_stop" });
  expect(accumulator.result()).toMatchObject({ text: "", finishReason: "length" });
  expect(requireStreaming("messages").createAccumulator().result()).toMatchObject({
    text: "",
    finishReason: "unknown",
    usage: undefined,
  });
});

it("chat-completions 流累积器:一帧都没喂 / 空帧 → 与非流式缺字段时同一缺省", () => {
  expect(requireStreaming("chat-completions").createAccumulator().result()).toMatchObject({
    text: "",
    finishReason: "unknown",
    usage: undefined,
  });
  const accumulator = requireStreaming("chat-completions").createAccumulator();
  accumulator.push({ choices: [{ delta: {}, finish_reason: "" }] });
  accumulator.push("not an object");
  expect(accumulator.result()).toMatchObject({
    text: "",
    finishReason: "unknown",
    usage: undefined,
  });
});

// ── generate-content(Google Gemini 系)──────────────────────────────

it("generate-content 请求体:system 抽到 systemInstruction,assistant 换名 model,参数进 generationConfig", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "第一条系统提示" },
    { role: "system", content: "第二条系统提示" },
    { role: "user", content: "契约" },
    { role: "assistant", content: "上一轮回复" },
    { role: "user", content: "诊断反馈" },
  ];
  expect(
    endpointSpec("generate-content").buildBody(geminiConfig, messages, {
      temperature: 0.5,
      max_output_tokens: 4096,
    }),
  ).toEqual({
    systemInstruction: { parts: [{ text: "第一条系统提示\n\n第二条系统提示" }] },
    contents: [
      { role: "user", parts: [{ text: "契约" }] },
      { role: "model", parts: [{ text: "上一轮回复" }] },
      { role: "user", parts: [{ text: "诊断反馈" }] },
    ],
    generationConfig: { temperature: 0.5, maxOutputTokens: 4096 },
  });
});

it("generate-content 请求体:无 system / 无参数时不挂空壳;同角色连续轮次合并成多段", () => {
  const body = endpointSpec("generate-content").buildBody(
    geminiConfig,
    [
      { role: "user", content: "a" },
      { role: "user", content: "b" },
    ],
    {},
  );
  expect(body).toEqual({ contents: [{ role: "user", parts: [{ text: "a" }, { text: "b" }] }] });
  expect("systemInstruction" in body).toBe(false);
  expect("generationConfig" in body).toBe(false);
});

it("generate-content 响应:拼 parts 正文、跳过 thought 段;MAX_TOKENS 归一 length;usageMetadata 原样保留", () => {
  const response = endpointSpec("generate-content").parseResponse({
    candidates: [
      {
        content: {
          role: "model",
          parts: [{ text: "先想", thought: true }, { text: "脚本" }, { text: "正文" }],
        },
        finishReason: "MAX_TOKENS",
      },
    ],
    usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 900, thoughtsTokenCount: 640 },
  });
  expect(response).toEqual({
    text: "脚本正文",
    finishReason: "length",
    usage: { promptTokenCount: 17, candidatesTokenCount: 900, thoughtsTokenCount: 640 },
    stopDetails: { reason: "MAX_TOKENS" },
  });
});

it.each([
  [{ candidates: [{ finishReason: "STOP" }] }, "stop", { reason: "STOP" }],
  [{ candidates: [{ finishReason: "SAFETY" }] }, "content_filter", { reason: "SAFETY" }],
  // 整段被拒时没有候选,只能读 promptFeedback.blockReason。
  [
    { promptFeedback: { blockReason: "PROHIBITED_CONTENT" } },
    "content_filter",
    { reason: "PROHIBITED_CONTENT" },
  ],
  [{ candidates: [{ finishReason: "OTHER" }] }, "OTHER", { reason: "OTHER" }],
  [{}, "unknown", {}],
] as const)("generate-content 停止原因归一并保留原值：%j", (body, finishReason, stopDetails) => {
  expect(endpointSpec("generate-content").parseResponse(body)).toMatchObject({
    text: "",
    finishReason,
    stopDetails,
    usage: undefined,
  });
});

it("generate-content 流累积器:无收尾哨兵,正文/停止原因/usage 与非流式同形", () => {
  const streaming = requireStreaming("generate-content");
  const accumulator = streaming.createAccumulator();
  expect(accumulator.done).toBeUndefined();
  accumulator.push({
    candidates: [{ content: { role: "model", parts: [{ text: "先想", thought: true }] } }],
  });
  accumulator.push({ candidates: [{ content: { parts: [{ text: "脚本" }] } }] });
  accumulator.push({
    candidates: [{ content: { parts: [{ text: "正文" }] } }],
    usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 2 },
  });
  // 收尾帧可能不带正文,停止原因与全量 usage 都在它身上。
  accumulator.push({
    candidates: [{ content: { parts: [] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 900, thoughtsTokenCount: 640 },
  });
  expect(accumulator.result()).toEqual({
    text: "脚本正文",
    finishReason: "stop",
    usage: { promptTokenCount: 17, candidatesTokenCount: 900, thoughtsTokenCount: 640 },
    stopDetails: { reason: "STOP" },
  });
  expect(streaming.createAccumulator().result()).toMatchObject({
    text: "",
    finishReason: "unknown",
    usage: undefined,
  });
});

it.each([
  [
    "chat-completions",
    { choices: [{ finish_reason: "content_filter" }] },
    "content_filter",
    { reason: "content_filter" },
  ],
  ["messages", { stop_reason: "max_tokens" }, "length", { reason: "max_tokens" }],
  ["messages", { stop_reason: "refusal" }, "refusal", { reason: "refusal" }],
  [
    "responses",
    { status: "incomplete", incomplete_details: { reason: "content_filter" } },
    "incomplete",
    { status: "incomplete", reason: "content_filter" },
  ],
  ["responses", { status: "failed" }, "failed", { status: "failed" }],
  ["responses", {}, "unknown", {}],
] as const)("停止证据保持原协议值：%s %j", (family, body, finishReason, stopDetails) => {
  expect(endpointSpec(family).parseResponse(body)).toMatchObject({
    finishReason,
    stopDetails,
    usage: undefined,
  });
});

// ── messages 族的工具翻译(Anthropic 形状)────────────────────────────────────
//
// 判据全部来自 `probes/messages-tool-roundtrip/` 的三步真请求:声明是
// `{name, description, input_schema}`,结果在 `content[]` 的 `tool_use` 块里且 `input` 是**对象**,
// 观测是 `role:"user"` + `tool_result` 块。

it("messages 请求体:工具声明是 `{name, description, input_schema}`,schema 原样搬", () => {
  const body = endpointSpec("messages").buildBody(
    config("messages"),
    [{ role: "user", content: "u" }],
    {},
    { tools: AGENT_TOOLS },
  );
  const tools = body.tools as { name: string; description: string; input_schema: unknown }[];
  expect(tools.map((tool) => tool.name)).toEqual(AGENT_TOOLS.map((tool) => tool.name));
  // 原样搬:没有 `{type:"function", function:{…}}` 那层包裹,也没有重建 schema。
  const bash = tools.find((tool) => tool.name === "bash");
  expect(bash?.input_schema).toEqual(AGENT_TOOLS.find((tool) => tool.name === "bash")?.parameters);
  // 不收参数的工具靠 `additionalProperties:false` 表达,重建 schema 会把它丢掉。
  const check = tools.find((tool) => tool.name === "check");
  expect(check?.input_schema).toMatchObject({ additionalProperties: false });
  // `tool_choice` 在本族是对象,不是 chat 族那个字符串。
  expect(body.tool_choice).toEqual({ type: "auto" });
});

// ── 七个工具的声明在两个族的线上形状里**原样活着** ───────────────────────────
//
// 这一组挡的不是翻译逻辑(上面两条已经盯住),是**声明本身的可移植性**:同一份 `parameters`
// 要在 chat 族(`tools[i].function.parameters`)与 messages 族(`tools[i].input_schema`)里逐字
// 相等,而且只用四个端点族都认识的 JSON Schema 键。
//
// 为什么需要它:`write` / `edit` 是新增的两个**收参**工具,它们的 schema 是手写的嵌套对象。
// 手写 schema 最容易混进的是**渠道专有键**(`strict`、`$schema`、`x-` 前缀),那种键在签下它的
// 那一族里合法,到另一族的校验器下就是整条请求 400——而 400 发生在真会话里,不是在这里。

/** 断言层的窄化:数组外的对象。这里用 predicate 而不是 `as`,断言文件不考类型断言强转。 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 取一个未知值的 `key` 字段:不是对象就给 `undefined`(缺键与不是对象在这里是同一件事)。 */
const fieldOf = (value: unknown, key: string): unknown =>
  isRecord(value) ? value[key] : undefined;

/**
 * 本仓四个端点族都认识的 JSON Schema 键。
 *
 * 这份白名单是**逐族核对过的交集**,不是「JSON Schema 规范里的键」:规范里还有
 * `$schema` / `$id` / `definitions` / `dependentRequired` 那一大批,但只要有一族不认,
 * 它进了声明就是把请求推向 400。所以往里加一个键要回答的问题是「四个族都认吗」,
 * 而这件事只能由写的人回答——于是判据做两件事:未知键在这里红,已知键在这里留下理由。
 *
 * `strict`(OpenAI 的 `function.strict`)、`x-` 前缀的自定义键、`$schema` 都不在里面——
 * 这正是这一条要挡的东西:它们在签下它们的那一族里合法,到别家就是整张请求被拒。
 */
const PORTABLE_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "description",
  "items",
  "minItems",
  "minimum",
  "maximum",
  "enum",
  "oneOf",
  "anyOf",
  "const",
  "pattern",
  "title",
  "maxItems",
  "minLength",
  "maxLength",
]);

/**
 * 递归收集一份 schema 里**关键字位置**上的所有键名。
 *
 * 只认位置,不认名字:`properties` 的值是「属性名 → schema」的映射,那里的键是属性名
 * (`content` / `edits` / `oldText`),不是关键字,所以那些名字不进来而它们的值进来。
 * 不区分这一层的话,白名单要么把属性名也收成关键字(于是它是一个不断变长、没有判断的表),
 * 要么误报——两条路都会把这条断言变成噪音。
 */
const schemaKeywordsOf = (schema: unknown): readonly string[] => {
  if (Array.isArray(schema)) return schema.flatMap((entry) => schemaKeywordsOf(entry));
  if (!isRecord(schema)) return [];
  return Object.entries(schema).flatMap(([key, value]) => {
    const children = key === "properties" && isRecord(value) ? Object.values(value) : [value];
    return [key, ...children.flatMap((child) => schemaKeywordsOf(child))];
  });
};

/** chat 族线上形状里第 `name` 个工具的 `parameters`。 */
const chatSchemaOf = (name: string): unknown => {
  const body = endpointSpec("chat-completions").buildBody(
    config("chat-completions"),
    [{ role: "user", content: "u" }],
    {},
    { tools: AGENT_TOOLS },
  );
  const tools = fieldOf(body, "tools");
  if (!Array.isArray(tools)) throw new Error("chat 族没写出 tools");
  const tool = tools.find((entry) => fieldOf(fieldOf(entry, "function"), "name") === name);
  return fieldOf(fieldOf(tool, "function"), "parameters");
};

/** messages 族线上形状里第 `name` 个工具的 `input_schema`。 */
const messagesSchemaOf = (name: string): unknown => {
  const body = endpointSpec("messages").buildBody(
    config("messages"),
    [{ role: "user", content: "u" }],
    {},
    { tools: AGENT_TOOLS },
  );
  const tools = fieldOf(body, "tools");
  if (!Array.isArray(tools)) throw new Error("messages 族没写出 tools");
  return fieldOf(
    tools.find((entry) => fieldOf(entry, "name") === name),
    "input_schema",
  );
};

/** 声明那一侧的 `parameters`:断言比两边是不是同一份,而不是「线上那份看起来对不对」。 */
const declaredSchemaOf = (name: string): unknown =>
  AGENT_TOOLS.find((tool) => tool.name === name)?.parameters;

it("七个工具的 `parameters` 在两个族的线上形状里原样活着:同一份 schema、闭合、只用可移植的键", () => {
  // 1. **逐字进两族的线上形状**。`toEqual` 而不是「包含」:多一个键、少一个键、嵌套层改一层
  // 都算换了声明。键序也钉(`JSON.stringify`):两族都是原样搬,所以那串字节必须相等。
  for (const tool of AGENT_TOOLS) {
    const declared = declaredSchemaOf(tool.name);
    expect(chatSchemaOf(tool.name), `chat 族的 ${tool.name}.parameters 不是声明那份`).toEqual(
      declared,
    );
    expect(
      messagesSchemaOf(tool.name),
      `messages 族的 ${tool.name}.input_schema 不是声明那份`,
    ).toEqual(declared);
    expect(
      JSON.stringify(chatSchemaOf(tool.name)),
      `两族对 ${tool.name} 给出的不是同一份 schema(键序也算)`,
    ).toBe(JSON.stringify(messagesSchemaOf(tool.name)));
  }

  // 2. **`write` / `edit` 是新增的两个收参工具**,它们的 schema 是手写的嵌套对象。“原样搬
  // schema”这条纪律的存在理由就是这一位会被重建丢掉(`messagesToolsField` 的注释),所以它
  // 在线上形状里必须真的在——包括 `edit` 块形状那一层。
  for (const name of ["write", "edit"] as const) {
    for (const [family, schema] of [
      ["chat-completions", chatSchemaOf(name)],
      ["messages", messagesSchemaOf(name)],
    ] as const) {
      expect(fieldOf(schema, "additionalProperties"), `${family} 族的 ${name} 丢了闭合标记`).toBe(
        false,
      );
    }
  }
  // `edit` 的块形状自己也是闭合对象:重建 schema 时它是第二个会丢 `additionalProperties`
  // 的地方。两族共享同一份声明,所以只查 chat 那份就够。
  const editBlock = fieldOf(fieldOf(fieldOf(chatSchemaOf("edit"), "properties"), "edits"), "items");
  expect(fieldOf(editBlock, "additionalProperties"), "edit 的块形状丢了闭合标记").toBe(false);

  // 3. **不依赖渠道专有键**。混进 `strict` / `$schema` / `x-*` 这类键,在认它的那一族里合法,
  // 到别家就是整张请求被拒——而拒绝发生在真会话里,不是在这里。白名单而不是「检查某几个名字
  // 不在里面」:后者只挡当时想到的那几个。
  for (const name of ["write", "edit"] as const) {
    for (const [family, schema] of [
      ["chat-completions", chatSchemaOf(name)],
      ["messages", messagesSchemaOf(name)],
    ] as const) {
      const keywords = schemaKeywordsOf(schema);
      // 正向对照:递归真的走到了嵌套那一层。不通的话下一句是一句空话。
      expect(keywords.length, `${family} 族的 ${name} schema 没被递归收集到`).toBeGreaterThan(3);
      expect(
        keywords.filter((key) => !PORTABLE_SCHEMA_KEYS.has(key)),
        `${family} 族的 ${name} schema 里有渠道专有键`,
      ).toEqual([]);
    }
  }
});

it("messages 请求体:没有工具声明时不写 tools / tool_choice", () => {
  const body = endpointSpec("messages").buildBody(
    config("messages"),
    [{ role: "user", content: "u" }],
    {},
  );
  expect("tools" in body).toBe(false);
  expect("tool_choice" in body).toBe(false);
});

it("messages 请求消息:assistant 的 `toolCalls` 变成 `tool_use` 块,`input` 是对象", () => {
  const body = endpointSpec("messages").buildBody(
    config("messages"),
    [
      { role: "user", content: "读契约" },
      {
        role: "assistant",
        content: "",
        toolCallId: "call-1",
        toolCalls: [{ name: "bash", argumentsJson: '{"command":"cat /contract/README.md"}' }],
      },
      { role: "tool", toolCallId: "call-1", content: "exit code: 0" },
    ],
    {},
  );
  expect(body.messages).toEqual([
    { role: "user", content: "读契约" },
    {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "call-1",
          name: "bash",
          // 对象,不是字符串——本族与 chat 族最实质的差别。
          input: { command: "cat /contract/README.md" },
        },
      ],
    },
    // 观测包成 user 消息里的 `tool_result` 块,且该块在数组最前面。
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "call-1", content: "exit code: 0" }],
    },
  ]);
});

it("messages 请求消息:空正文不发 text 块;三样全空时整条 assistant 不发", () => {
  const body = endpointSpec("messages").buildBody(
    config("messages"),
    [
      { role: "user", content: "u" },
      // 只调工具不说话:正文空,不该出现空的 text 块。
      {
        role: "assistant",
        content: "",
        toolCallId: "call-2",
        toolCalls: [{ name: "check", argumentsJson: "{}" }],
      },
      { role: "tool", toolCallId: "call-2", content: "ok" },
      // 什么都没说、也没调用:空 `content` 数组会被拒,整条不发。
      { role: "assistant", content: "", toolCallId: "call-3" },
    ],
    {},
  );
  const wire = body.messages as { role: string; content: unknown }[];
  expect(wire[1]).toEqual({
    role: "assistant",
    content: [{ type: "tool_use", id: "call-2", name: "check", input: {} }],
  });
  // 末条空 assistant 没有落地(`call-3` 的观测也不存在,所以就是三条)。
  expect(wire).toHaveLength(3);
});

it("messages 请求消息:坏 `argumentsJson` 兜底成 `{}`,不抛", () => {
  // `malformed-arguments` 拒绝档之后原始 `toolCalls` 仍进历史,所以坏 JSON 到得了这一层。
  for (const argumentsJson of ["{", "[]", "null", '"x"', "3"]) {
    const body = endpointSpec("messages").buildBody(
      config("messages"),
      [
        {
          role: "assistant",
          content: "",
          toolCallId: "call-4",
          toolCalls: [{ name: "bash", argumentsJson }],
        },
      ],
      {},
    );
    const wire = body.messages as { content: { input?: unknown }[] }[];
    expect(wire[0]?.content[0]?.input).toEqual({});
  }
});

it("messages 请求消息:被拒的多调用步按 id 补齐 `tool_result`,会话不会因此 400", () => {
  // `multiple-tool-calls` 那一档:模型一步发两条,一条都不执行,而历史里只有一条观测
  // (id 是首条的 `call-7`)。本族要求每个 `tool_use` 都有结果,所以第二条补一句事实 + `is_error`。
  const body = endpointSpec("messages").buildBody(
    config("messages"),
    [
      {
        role: "assistant",
        content: "",
        toolCallId: "call-7",
        toolCalls: [
          { name: "bash", argumentsJson: '{"command":"ls"}' },
          { name: "check", argumentsJson: "{}" },
        ],
      },
      { role: "tool", toolCallId: "call-7", content: "这一步没有可用动作:一次只接受一条调用" },
    ],
    {},
  );
  const wire = body.messages as {
    role: string;
    content: { id?: string; tool_use_id?: string }[];
  }[];
  // assistant 那轮的 `tool_use` 块 id 与 `tool_result` 的 `tool_use_id` 逐字相等。
  expect(wire[0]?.content.map((block) => block.id)).toEqual(["call-7", "call-7-1"]);
  expect(wire[1]?.role).toBe("user");
  expect(wire[1]?.content).toEqual([
    {
      type: "tool_result",
      tool_use_id: "call-7",
      content: "这一步没有可用动作:一次只接受一条调用",
    },
    {
      type: "tool_result",
      tool_use_id: "call-7-1",
      content: "这一步没有为本次调用执行任何动作:一步只执行一条调用,其余归拒绝档。",
      is_error: true,
    },
  ]);
});

it("messages 请求消息:零调用的那一步,观测是普通 user 文本而不是孤儿 `tool_result`", () => {
  // `no-tool-call` 那一档:模型一步零调用,而历史构造仍给观测派一个 `call-<步>` 的 id。
  // 照 id 翻成 `tool_result` 就是一个没有 `tool_use` 可配对的块 → 400。
  const body = endpointSpec("messages").buildBody(
    config("messages"),
    [
      { role: "user", content: "开始" },
      { role: "assistant", content: "我先看一下契约", toolCallId: "call-8" },
      { role: "tool", toolCallId: "call-8", content: "这一步没有可用动作:请调用工具" },
      { role: "user", content: "继续" },
    ],
    {},
  );
  expect(body.messages).toEqual([
    { role: "user", content: "开始" },
    { role: "assistant", content: "我先看一下契约" },
    // 文本观测与后面那条 user 合并成一条:本族要求 user / assistant 交替。
    {
      role: "user",
      content: [
        { type: "text", text: "这一步没有可用动作:请调用工具" },
        { type: "text", text: "继续" },
      ],
    },
  ]);
});

it("messages 响应:读 `tool_use` 块成 `toolCalls`,`stop_reason` 归一成 tool_calls", () => {
  const response = endpointSpec("messages").parseResponse({
    content: [
      { type: "text", text: "我来查一下" },
      { type: "tool_use", id: "toolu_01", name: "bash", input: { command: "ls -la /" } },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 401, output_tokens: 50 },
  });
  expect(response.text).toBe("我来查一下");
  // 本族没有原文字节可取,`argumentsJson` 只能是 `input` 的重新编码。
  expect(response.toolCalls).toEqual([{ name: "bash", argumentsJson: '{"command":"ls -la /"}' }]);
  // 与 chat 族同一个词:跨族读侧不必认两个。
  expect(response.finishReason).toBe("tool_calls");
  // 渠道原话仍可读。
  expect(response.stopDetails).toEqual({ reason: "tool_use" });
});

it("messages 流:按 index 拼 `input_json_delta`,在 `stop_reason: tool_use` 收官", () => {
  const accumulator = endpointSpec("messages").streaming?.createAccumulator();
  if (accumulator === undefined) throw new Error("messages 族应声明流式");
  const frames = [
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_02", name: "bash", input: {} },
    },
    // 参数分片回来,`index` 才是键——本帧位次不是。
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"command":' },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '"ls"}' },
    },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  ];
  for (const frame of frames) accumulator.push(frame);
  const result = accumulator.result();
  expect(result.toolCalls).toEqual([{ name: "bash", argumentsJson: '{"command":"ls"}' }]);
  // 不收参数的工具没有 `input_json_delta` 帧:参数全在起始块的 `input: {}` 里,所以交 `"{}"`
  // 而不是空字符串——后者不是合法 JSON,而档案里这一格叫「原始 JSON 字符串」。
  const bare = endpointSpec("messages").streaming?.createAccumulator();
  if (bare === undefined) throw new Error("messages 族应声明流式");
  bare.push({
    type: "content_block_start",
    index: 0,
    content_block: { type: "tool_use", id: "toolu_03", name: "check", input: {} },
  });
  bare.push({ type: "content_block_stop", index: 0 });
  bare.push({ type: "message_delta", delta: { stop_reason: "tool_use" } });
  expect(bare.result().toolCalls).toEqual([{ name: "check", argumentsJson: "{}" }]);
  expect(result.finishReason).toBe("tool_calls");
  expect(result.stopDetails).toEqual({ reason: "tool_use" });
  expect(accumulator.done?.()).toBe(true);
});

/**
 * 「服务端说这一轮有调用,读侧一条也没看见」那场事故(2026-12-09 `claude-opus-5-5` 第 5 步:
 * `finish_reason: "tool_calls"`、`completion_tokens: 46`,而我们交出 0 条 → `no-tool-call` 三连拒
 * → `termination: action-parse`,0 候选)。
 *
 * 两个读法各自只认自己的格子——流式只读 `delta`、整包只读 `message`——而线上形状不保证守这条
 * 分工。下面三条把它们钉死:两条兜底读法各一条,`arguments` 给成对象时归一而不是丢掉。
 */
it("chat-completions 流累积器:调用整条落在 `choice.message`(而不是 `delta`)时照样读出来", () => {
  const accumulator = requireStreaming("chat-completions").createAccumulator();
  accumulator.push({
    choices: [
      {
        index: 0,
        delta: { content: "先 check。" },
        // 流式帧里出现 `message` 不合规,但渠道就那么回了:丢掉它等于把「有调用」读成「没调用」。
        message: {
          tool_calls: [{ id: "call_x", function: { name: "check", arguments: "{}" } }],
        },
        finish_reason: "tool_calls",
      },
    ],
  });
  const result = accumulator.result();
  expect(result.toolCalls).toEqual([{ name: "check", argumentsJson: "{}" }]);
  expect(result.finishReason).toBe("tool_calls");
});

it("chat-completions 整包:`message` 里没有调用时兜底读 `delta`(上游把两条路的形状混了)", () => {
  const response = endpointSpec("chat-completions").parseResponse({
    choices: [
      {
        finish_reason: "tool_calls",
        message: { content: null },
        delta: {
          tool_calls: [{ id: "call_y", function: { name: "bash", arguments: '{"command":"ls"}' } }],
        },
      },
    ],
  });
  expect(response.toolCalls).toEqual([{ name: "bash", argumentsJson: '{"command":"ls"}' }]);
});

it("chat-completions:`function.arguments` 给成对象时归一成 JSON 串,不丢整个调用", () => {
  // 字符串形态必须**逐字不改**(重心在于「与发回去的字节同源」),对象形态只能序列化——
  // 但两种都是同一份事实,不能因为写法不同就把这次调用判成不存在。
  const parsed = endpointSpec("chat-completions").parseResponse({
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          tool_calls: [
            { id: "call_z", function: { name: "bash", arguments: { command: "ls -la" } } },
          ],
        },
      },
    ],
  });
  expect(parsed.toolCalls).toEqual([{ name: "bash", argumentsJson: '{"command":"ls -la"}' }]);

  const accumulator = requireStreaming("chat-completions").createAccumulator();
  accumulator.push({
    choices: [
      {
        index: 0,
        delta: { tool_calls: [{ index: 0, function: { name: "check", arguments: {} } }] },
        finish_reason: "tool_calls",
      },
    ],
  });
  expect(accumulator.result().toolCalls).toEqual([{ name: "check", argumentsJson: "{}" }]);
});

it("chat-completions:两处都没有调用时仍交出零条——不凭空造一个动作", () => {
  // 兜底读法不是「猜」:`finish_reason` 说 `tool_calls` 但线上哪一格都没有调用,这一轮就是没有
  // 可执行的动作,由动作层按 `no-tool-call` 判(它计一步、回纠正消息),这里不许编一个出来。
  const response = endpointSpec("chat-completions").parseResponse({
    choices: [{ finish_reason: "tool_calls", message: { content: "我想先读一遍。" } }],
  });
  expect("toolCalls" in response).toBe(false);
  expect(response.finishReason).toBe("tool_calls");
});

it("chat-completions:不收参数的工具给的是空 `arguments` → 归一成 `{}`,不丢这次调用", () => {
  // 线上原样(2026-12-09 `claude-opus-5-5`,取自响应旁录):
  //   {"delta":{"tool_calls":[{"index":1,"function":{"name":"check","arguments":""}}]},
  //    "finish_reason":null}
  //   {"delta":{},"finish_reason":"tool_calls"}
  // 空串不是「坏的 JSON」而是「没有参数」;把它当坏格丢掉的后果是服务端说「这一轮有调用」、
  // 读侧说「一条也没有」——`no-tool-call` 三连拒,整场会话判 `action-parse`。
  const accumulator = requireStreaming("chat-completions").createAccumulator();
  accumulator.push({
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [{ index: 1, id: "toolu_01", function: { name: "check", arguments: "" } }],
        },
        finish_reason: null,
      },
    ],
  });
  accumulator.push({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
  expect(accumulator.result().toolCalls).toEqual([{ name: "check", argumentsJson: "{}" }]);

  // 整包同理:空串与缺席、`{}` 在语义上是同一件事。
  expect(
    endpointSpec("chat-completions").parseResponse({
      choices: [
        {
          finish_reason: "tool_calls",
          message: { tool_calls: [{ id: "x", function: { name: "check", arguments: "" } }] },
        },
      ],
    }).toolCalls,
  ).toEqual([{ name: "check", argumentsJson: "{}" }]);

  // 反例:连名字都没有的那一格仍然丢掉——凑一个空名字只会把上游的呲变成 `unknown-tool`。
  expect(
    "toolCalls" in
      endpointSpec("chat-completions").parseResponse({
        choices: [
          {
            finish_reason: "tool_calls",
            message: { tool_calls: [{ id: "y", function: { arguments: "" } }] },
          },
        ],
      }),
  ).toBe(false);
});

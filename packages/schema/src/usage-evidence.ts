/** 用量证据的纯数据白名单；生成写出与报告读入各自验证外部值，不共享执行代码。
 * cache/reasoning 与总量可能重叠；这些字段是证据，不是可累加的账单。
 */
const TOKEN_FIELDS = [
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "input_tokens",
  "output_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
  "reasoning_tokens",
  "thinking_tokens",
  "cached_tokens",
  "cached_creation_tokens",
  "cache_write_tokens",
  "audio_tokens",
  "accepted_prediction_tokens",
  "rejected_prediction_tokens",
  // Google `usageMetadata` 用 camelCase 且自带总量（prompt + candidates + thoughts），
  // 与上面两家的字段并列保留：同一指标的不同拼写，不重新配名、也不相加。
  "promptTokenCount",
  "candidatesTokenCount",
  "totalTokenCount",
  "thoughtsTokenCount",
  "cachedContentTokenCount",
  "toolUsePromptTokenCount",
] as const;
const CACHE_CREATION_FIELDS = ["ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens"] as const;

/**
 * 渠道标价金额的落盘键：**整数微美元**。
 *
 * 它是渠道**按目录价自报**的金额，**不是实际扣费**——订阅制下真实成本体现在额度扣减里，
 * 不在这一格。所以它只作留档：报告的任何派生指标（命中率、均分、排名）都不读它。
 *
 * 为什么是整数而不是浮点美元：本仓的计数口径是「安全非负整数」，而渠道报的
 * `opencode.list_cost` 是形如 `6.8e-05` 的浮点美元。写侧归一一次（×1000000 四舍五入成微美元），
 * 读数才可精确相加、可逐轮比较；原始 `opencode` 命名空间仍然不进档（里面的 `tokens.*` 与本仓
 * 的 token 字段不同源，混用会让两套口径互相冒充）。
 */
export const USAGE_COST_FIELDS = ["cost_micro_usd"] as const;

/** 根级（`usage.*`）的数字键：token 计数 + 渠道标价金额。金额没有嵌套形态，只在这一层。 */
const ROOT_NUMERIC_FIELDS = [...TOKEN_FIELDS, ...USAGE_COST_FIELDS] as const;

/** 对象路径 -> 可保留的数字键；仅允许这些有限深度的已知对象。 */
export const USAGE_NUMERIC_FIELDS = {
  "": ROOT_NUMERIC_FIELDS,
  prompt_tokens_details: TOKEN_FIELDS,
  completion_tokens_details: TOKEN_FIELDS,
  input_tokens_details: TOKEN_FIELDS,
  output_tokens_details: TOKEN_FIELDS,
  cache_creation: CACHE_CREATION_FIELDS,
  "billing_usage.claude_usage": TOKEN_FIELDS,
  "billing_usage.claude_usage.cache_creation": CACHE_CREATION_FIELDS,
} as const;

export const USAGE_ENUM_FIELDS = {
  usage_semantic: ["openai", "anthropic"],
  usage_source: ["openai", "anthropic"],
  "billing_usage.semantic": ["anthropic"],
  "billing_usage.source": ["claude_messages"],
} as const;

/**
 * 每项是同一指标的备选来源，不相加；顺序保持旧档报告的优先级。
 * `cacheWrite5m` / `cacheWrite1h` 是例外：它们是写入量的组成明细，不是总量的备选来源。
 */
export const USAGE_READING_PATHS = {
  input: ["prompt_tokens", "input_tokens", "promptTokenCount"],
  output: [
    "completion_tokens",
    "output_tokens",
    "billing_usage.claude_usage.output_tokens",
    "candidatesTokenCount",
  ],
  cacheRead: [
    "prompt_tokens_details.cached_tokens",
    "input_tokens_details.cached_tokens",
    "cache_read_input_tokens",
    "billing_usage.claude_usage.cache_read_input_tokens",
    "cachedContentTokenCount",
  ],
  cacheWrite: [
    "prompt_tokens_details.cached_creation_tokens",
    "prompt_tokens_details.cache_write_tokens",
    "input_tokens_details.cache_write_tokens",
    "cache_creation_input_tokens",
    "billing_usage.claude_usage.cache_creation_input_tokens",
  ],
  // 写入量的 TTL 分档是**组成明细，不是备选来源**：总量 = 5m + 1h，
  // 跟总量放进同一个路径列会让每个正常响应都被判成「冲突」。
  cacheWrite5m: [
    "cache_creation.ephemeral_5m_input_tokens",
    "billing_usage.claude_usage.cache_creation.ephemeral_5m_input_tokens",
  ],
  cacheWrite1h: [
    "cache_creation.ephemeral_1h_input_tokens",
    "billing_usage.claude_usage.cache_creation.ephemeral_1h_input_tokens",
  ],
  reasoning: [
    "completion_tokens_details.reasoning_tokens",
    "output_tokens_details.reasoning_tokens",
    "output_tokens_details.thinking_tokens",
    "thoughtsTokenCount",
  ],
  /** 渠道标价金额（整数微美元，写侧从 `opencode.list_cost` 归一而来）。**不是**账单金额。 */
  costMicroUsd: ["cost_micro_usd"],
} as const;

/** Anthropic 的三项互斥输入分量；缺任何一项都不能补零。 */
export const USAGE_ANTHROPIC_INPUT_PATHS = [
  "input_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
] as const;
export const USAGE_BILLING_INPUT_PATHS = [
  "billing_usage.claude_usage.input_tokens",
  "billing_usage.claude_usage.cache_read_input_tokens",
  "billing_usage.claude_usage.cache_creation_input_tokens",
] as const;

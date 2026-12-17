/**
 * 按外部单价表补录估算成本：手算一致、缺价为空、长上下文换档、两口径不混。
 *
 * ── 断言从哪进 ──
 *
 * 全部从**外部观察面**进：一份临时 `archive/` 根 + 一份单价表 → `readArchiveReports` /
 * `runArchiveReport`（真 CLI 处理器，参数就是命令行参数）。不测内部函数调用顺序、不测中间对象
 * 形状——「给定这些 token 与这份表，报告里的金额是多少」才是这张票的判据。
 *
 * ── 为什么金额能逐分对上 ──
 *
 * 单价单位是「美元 / 百万 token」，于是 `token 数 × 单价` 直接就是微美元，`765` 这样的整数
 * 可以手算出来写进断言（四舍五入只在逐轮末尾发生一次）。每一条用例的选择都让手算没有小数尾巴。
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, expect, it } from "vitest";

import { readArchiveReports, runArchiveReport } from "./archive-report.js";
import { backfillSeasonReport } from "./scheduler.js";
import { parsePricingTable, readPricingTable, type PricingTable } from "./cost-estimate.js";

const scratch = mkdtempSync(join(tmpdir(), "modelwar-cost-estimate-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PRICING_PATH = fileURLToPath(
  new URL("./fixtures/pricing/channel-catalog.json", import.meta.url),
);
/** 入库夹具：只读一次，用例之间共享（它不被改写）。 */
const TABLE = readPricingTable(PRICING_PATH);

const rootOf = (): string => mkdtempSync(join(scratch, "root-"));

/**
 * 写一份**历史档**（无 `archiveSchemaVersion`，因而不要求 `steps`）：估算只读 `generationLog` 的
 * usage，与过程记录无关，所以这里用最省的那一版形状。
 */
const writeArchive = (
  root: string,
  model: string,
  logs: readonly unknown[],
  protocolRounds = logs.length,
): string => {
  const dir = join(root, "archive", model, "r1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "meta.json"),
    JSON.stringify({
      model,
      modelVersion: "snapshot-1",
      generatedAt: "2026-12-06T00:00:00Z",
      ruleset: "v2",
      protocolRounds,
      prompts: Array.from({ length: protocolRounds }, (_, index) => `prompt ${index + 1}`),
      generationLog: logs.map((log) => JSON.stringify(log)),
      validation: { passed: true, errors: [] },
      tscVersion: "7.0.2",
      scriptSha256: "a".repeat(64),
      sandboxRuntimeHash: "b".repeat(64),
    }),
  );
  return dir;
};

/** 一轮 Anthropic 形态的用量：总输入 = 未缓存 + 缓存读 + 缓存写（读侧按三项相加认这个和）。 */
const anthropicRound = (input: {
  readonly round: number;
  readonly uncached: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheWrite5m?: number;
  readonly cacheWrite1h?: number;
  readonly output: number;
}): unknown => ({
  round: input.round,
  responseConverged: true,
  sendMs: 10,
  usage: {
    input_tokens: input.uncached,
    cache_read_input_tokens: input.cacheRead,
    cache_creation_input_tokens: input.cacheWrite,
    ...(input.cacheWrite5m === undefined && input.cacheWrite1h === undefined
      ? {}
      : {
          cache_creation: {
            ...(input.cacheWrite5m === undefined
              ? {}
              : { ephemeral_5m_input_tokens: input.cacheWrite5m }),
            ...(input.cacheWrite1h === undefined
              ? {}
              : { ephemeral_1h_input_tokens: input.cacheWrite1h }),
          },
        }),
    output_tokens: input.output,
    usage_semantic: "anthropic",
    usage_source: "anthropic",
  },
});

/** 一轮 OpenAI 形态的用量：`prompt_tokens` 是**总输入**（含缓存读）。 */
const openaiRound = (input: {
  readonly round: number;
  readonly prompt: number;
  readonly cached: number;
  readonly cacheWrite?: number;
  readonly output: number;
}): unknown => ({
  round: input.round,
  responseConverged: true,
  sendMs: 10,
  usage: {
    prompt_tokens: input.prompt,
    completion_tokens: input.output,
    prompt_tokens_details: {
      cached_tokens: input.cached,
      ...(input.cacheWrite === undefined ? {} : { cache_write_tokens: input.cacheWrite }),
    },
    usage_semantic: "openai",
    usage_source: "openai",
  },
});

const markdownOf = async (root: string, extra: readonly string[] = []): Promise<string> => {
  let markdown = "";
  const code = await runArchiveReport(["--root", root, ...extra], {
    stdout: (text) => {
      markdown += text;
    },
    stderr: () => {},
  });
  expect(code).toBe(0);
  return markdown;
};

/** `pricing: null` = 不给表（`undefined` 会落到默认值上，所以这里用 `null` 当哨兵）。 */
const reportOf = (
  root: string,
  model: string,
  pricing: PricingTable | null = TABLE,
): ReturnType<typeof readArchiveReports>[number] => {
  const [report] = readArchiveReports(root, {
    model,
    ...(pricing === null ? {} : { pricing }),
  });
  if (report === undefined) throw new Error(`没有读到 ${model} 的报告`);
  return report;
};

// ── 手算一致：三类 token 各按各的价 ─────────────────────────────────────────

it("估算按未缓存输入 / 缓存读 / 缓存写 / 输出分别计价，金额与手算逐分相同", () => {
  const root = rootOf();
  // 未缓存 300 × 1 + 缓存读 600 × 0.1 + 写 5m 60 × 1.25 + 写 1h 40 × 2 + 输出 50 × 5
  // = 300 + 60 + 75 + 80 + 250 = 765 微美元。
  writeArchive(root, "claude-haiku-5-5", [
    anthropicRound({
      round: 1,
      uncached: 300,
      cacheRead: 600,
      cacheWrite: 100,
      cacheWrite5m: 60,
      cacheWrite1h: 40,
      output: 50,
    }),
  ]);

  const report = reportOf(root, "claude-haiku-5-5");
  expect(report.estimate?.costMicroUsd).toEqual({
    value: 765,
    recordedTotal: 765,
    recordedRounds: 1,
    expectedRounds: 1,
  });
  expect(report.estimate?.rounds).toEqual([
    { round: 1, costMicroUsd: 765, tier: "base", unpriced: null },
  ]);
  // 口径出自哪份表、哪一时点：估算自带取证。
  expect(report.estimate?.pricingSource).toBe(TABLE.source);
  expect(report.estimate?.pricingRetrievedAt).toBe(TABLE.retrievedAt);
});

it("不用「输入总数 × 单一单价」粗算：粗算会把缓存读按输入价算，系统性偏高", () => {
  const root = rootOf();
  writeArchive(root, "claude-haiku-5-5", [
    anthropicRound({
      round: 1,
      uncached: 300,
      cacheRead: 600,
      cacheWrite: 100,
      cacheWrite5m: 60,
      cacheWrite1h: 40,
      output: 50,
    }),
  ]);
  const report = reportOf(root, "claude-haiku-5-5");
  // 粗算 = 总输入 1000 × 输入价 1 + 输出 50 × 5 = 1250；正确估算 765（缓存读只有 0.1 的价）。
  expect(report.totals.input.value).toBe(1000);
  expect(report.estimate?.costMicroUsd.value).toBe(765);
  expect(report.estimate?.costMicroUsd.value).not.toBe(1250);
});

it("表里没给缓存写单价（这一档不单独收写入费）时，归档缺写入量仍能计价", () => {
  const root = rootOf();
  // 未缓存 600 × 0.6 + 缓存读 400 × 0.11 + 输出 20 × 2.2 = 360 + 44 + 44 = 448 微美元。
  writeArchive(root, "glm-5.4", [openaiRound({ round: 1, prompt: 1000, cached: 400, output: 20 })]);
  const report = reportOf(root, "glm-5.4");
  expect(report.estimate?.costMicroUsd.value).toBe(448);
  expect(report.estimate?.rounds[0]?.tier).toBe("base");
});

// ── 长上下文溢价档 ──────────────────────────────────────────────────────────

it("总输入超过表里的阈值时整轮换档，阈值以下仍按基础价", () => {
  const root = rootOf();
  writeArchive(
    root,
    "claude-haiku-5-5",
    [
      // 基础档：未缓存 300 × 1 + 读 600 × 0.1 + 输出 50 × 5 = 300 + 60 + 250 = 610。
      anthropicRound({ round: 1, uncached: 300, cacheRead: 600, cacheWrite: 0, output: 50 }),
      // 长上下文档（总输入 200000 > 100000）：未缓存 30000 × 2 + 读 150000 × 0.2
      // + 写 20000 × 1.25（写入档未在 override 里给出，沿用基础价）+ 输出 1000 × 10
      // = 60000 + 30000 + 25000 + 10000 = 125000。
      anthropicRound({
        round: 2,
        uncached: 30000,
        cacheRead: 150000,
        cacheWrite: 20000,
        output: 1000,
      }),
    ],
    2,
  );

  const report = reportOf(root, "claude-haiku-5-5");
  expect(report.estimate?.rounds).toEqual([
    { round: 1, costMicroUsd: 610, tier: "base", unpriced: null },
    { round: 2, costMicroUsd: 125000, tier: "long-context", unpriced: null },
  ]);
  expect(report.estimate?.costMicroUsd.value).toBe(125610);
  expect(report.estimate?.longContextThresholdInputTokens).toBe(100000);
});

// ── 缺价就空着：不猜、不拿平均价兜底 ────────────────────────────────────────

it("模型不在单价表里 → 该档估算为空，不拿其他模型的价兜底", () => {
  const root = rootOf();
  writeArchive(root, "mystery-model", [
    openaiRound({ round: 1, prompt: 1000, cached: 400, output: 20 }),
  ]);
  const report = reportOf(root, "mystery-model");
  expect(report.estimate?.modelEntry).toBeNull();
  expect(report.estimate?.costMicroUsd).toEqual({
    value: null,
    recordedTotal: null,
    recordedRounds: 0,
    expectedRounds: 1,
  });
  expect(report.estimate?.rounds).toEqual([
    { round: 1, costMicroUsd: null, tier: null, unpriced: "model-not-in-table" },
  ]);
});

it("表里有写入 token 却没有写入价 → 那一轮不估算（不拿输入价顶替，也不当成免费）", () => {
  const root = rootOf();
  writeArchive(root, "glm-5.4", [
    openaiRound({ round: 1, prompt: 1000, cached: 400, cacheWrite: 50, output: 20 }),
  ]);
  const report = reportOf(root, "glm-5.4");
  expect(report.estimate?.rounds).toEqual([
    { round: 1, costMicroUsd: null, tier: null, unpriced: "missing-price" },
  ]);
  expect(report.estimate?.costMicroUsd.value).toBeNull();
});

it("表里按写入计价而归档没有写入量 → 那一轮不估算，不去假设它是 0", () => {
  const root = rootOf();
  // 这一档的表里有写入单价（写入是要钱的），而这一轮的用量里根本没有写入这一格：
  // 知道「要钱」却不知道「写了多少」，于是不估算——不拿 0 填空，也不拿输入价顶替。
  writeArchive(root, "claude-haiku-5-5", [
    openaiRound({ round: 1, prompt: 900, cached: 600, output: 50 }),
  ]);
  const report = reportOf(root, "claude-haiku-5-5");
  expect(report.estimate?.rounds[0]?.unpriced).toBe("usage-incomplete");
});

it("缓存读比总输入还多（口径对不上）→ 不估算，不产出负金额", () => {
  const root = rootOf();
  writeArchive(
    root,
    "glm-5.4",
    [
      {
        round: 1,
        responseConverged: true,
        usage: {
          prompt_tokens: 100,
          completion_tokens: 5,
          prompt_tokens_details: { cached_tokens: 200 },
          usage_semantic: "openai",
        },
      },
    ],
    1,
  );
  const report = reportOf(root, "glm-5.4");
  expect(report.estimate?.rounds[0]?.unpriced).toBe("token-inconsistency");
});

it("只记到一部分轮时给部分小计与覆盖轮数，不把不完整的和当成完整的", () => {
  const root = rootOf();
  writeArchive(
    root,
    "glm-5.4",
    [
      openaiRound({ round: 1, prompt: 1000, cached: 400, output: 20 }),
      { round: 2, responseConverged: true, usage: { prompt_tokens: null } },
    ],
    3,
  );
  const report = reportOf(root, "glm-5.4");
  expect(report.estimate?.costMicroUsd).toEqual({
    value: null,
    recordedTotal: 448,
    recordedRounds: 1,
    expectedRounds: 3,
  });
});

// ── 两种口径：分列、不相加、不覆盖 ──────────────────────────────────────────

it("渠道自报金额与估算并列而不混：自报值原样保留，估算单独算，没有相加的第三个数", () => {
  const root = rootOf();
  writeArchive(root, "glm-5.4", [
    {
      ...(openaiRound({ round: 1, prompt: 1000, cached: 400, output: 20 }) as Record<
        string,
        unknown
      >),
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 400 },
        // 渠道自报的标价（估算会是 448：按目录价重算的结果与渠道当时报的数不必相等）。
        cost_micro_usd: 500,
      },
    },
  ]);
  const report = reportOf(root, "glm-5.4");
  expect(report.totals.costMicroUsd.value).toBe(500);
  expect(report.estimate?.costMicroUsd.value).toBe(448);
  // 报告里没有「合计」一列把两者相加：500 + 448 = 948 不该在任何地方出现。
  expect(JSON.stringify(report)).not.toContain("948");
});

// ── 不给表：不崩、不凭空出金额、不动归档 ────────────────────────────────────

it("不给单价表时报告不出估算，归档 meta 一个字节都不变", () => {
  const root = rootOf();
  const dir = writeArchive(root, "glm-5.4", [
    openaiRound({ round: 1, prompt: 1000, cached: 400, output: 20 }),
  ]);
  const before = readFileSync(join(dir, "meta.json"));

  const report = reportOf(root, "glm-5.4", null);
  // 没给表不是「estimate: null」，而是**这一格不存在**：报告 JSON 里连键都没有。
  expect(report).not.toHaveProperty("estimate");
  expect(JSON.stringify(report)).not.toContain("estimate");

  // 给了表也一样：估算只在报告层派生，不写回归档。
  reportOf(root, "glm-5.4");
  expect(readFileSync(join(dir, "meta.json")).equals(before)).toBe(true);
});

it("估算不参与任何派生指标：命中率、合计、分数与不给表时逐字段相同", () => {
  const root = rootOf();
  writeArchive(root, "glm-5.4", [
    openaiRound({ round: 1, prompt: 1000, cached: 400, output: 20 }),
    openaiRound({ round: 2, prompt: 2000, cached: 1500, output: 40 }),
  ]);
  const withPricing = reportOf(root, "glm-5.4");
  const withoutPricing = reportOf(root, "glm-5.4", null);
  // 摘掉估算那一格之后，两份报告的**每一个字段**都相同：估算不是任何派生指标的输入。
  const { estimate, ...rest } = withPricing;
  expect(estimate).toBeDefined();
  expect(rest).toEqual(withoutPricing);
  expect(withoutPricing).not.toHaveProperty("estimate");
  expect(withPricing.cacheHitRate).toEqual(withoutPricing.cacheHitRate);
});

// ── 渲染：标为「估算」、写清来源与覆盖范围 ──────────────────────────────────

it("Markdown 把估算标为「估算」并声明来源、取得日期与覆盖范围", async () => {
  const root = rootOf();
  writeArchive(root, "glm-5.4", [openaiRound({ round: 1, prompt: 1000, cached: 400, output: 20 })]);
  const markdown = await markdownOf(root, ["--pricing", PRICING_PATH]);

  expect(markdown).toContain("估算成本（微美元）：448");
  expect(markdown).toContain("来源：测试夹具");
  expect(markdown).toContain("取得：2026-12-06");
  // 覆盖范围必须写在报告正面：只算归档里存在的记录，失败档/探活/重试不在其中。
  expect(markdown).toContain("失败档、探活与重试的请求不在其中");
  expect(markdown).toContain("不据此对账");
  // 两种口径分列、不相加。
  expect(markdown).toContain("两种口径");
  expect(markdown).toContain("永不相加");
});

it("Markdown 逐档写清命中的条目与未定价的原因", async () => {
  const root = rootOf();
  writeArchive(root, "mystery-model", [
    openaiRound({ round: 1, prompt: 1000, cached: 400, output: 20 }),
  ]);
  const markdown = await markdownOf(root, ["--pricing", PRICING_PATH]);
  expect(markdown).toContain("单价表条目 不在表里");
  expect(markdown).toContain("未定价 1 轮（模型不在单价表里=1）");
});

it("不给 --pricing 时 Markdown 里没有任何估算字样（没有表就没有金额列）", async () => {
  const root = rootOf();
  writeArchive(root, "glm-5.4", [openaiRound({ round: 1, prompt: 1000, cached: 400, output: 20 })]);
  const markdown = await markdownOf(root);
  expect(markdown).not.toContain("估算");
});

// ── 缺省约定路径：不传 --pricing 时认 <root>/runs/pricing.json ──────────────

/** 把入库夹具原样放到临时根的约定位置，模拟使用者在 runs/ 下维护的那份表。 */
const writeDefaultPricing = (root: string): void => {
  mkdirSync(join(root, "runs"), { recursive: true });
  writeFileSync(join(root, "runs", "pricing.json"), readFileSync(PRICING_PATH, "utf8"));
};

it("不传 --pricing 时默认加载约定路径的单价表并出估算", async () => {
  const root = rootOf();
  writeArchive(root, "glm-5.4", [openaiRound({ round: 1, prompt: 1000, cached: 400, output: 20 })]);
  writeDefaultPricing(root);
  const markdown = await markdownOf(root);
  expect(markdown).toContain("估算成本（微美元）：448");
  expect(markdown).toContain("来源：测试夹具");
});

it("显式 --pricing 优先于约定路径的单价表", async () => {
  const root = rootOf();
  writeArchive(root, "glm-5.4", [openaiRound({ round: 1, prompt: 1000, cached: 400, output: 20 })]);
  writeDefaultPricing(root);
  writeFileSync(
    join(root, "explicit-pricing.json"),
    JSON.stringify({
      source: "显式表",
      retrievedAt: "2026-12-07",
      currency: "USD",
      priceUnit: "usd_per_million_tokens",
      models: { "glm-5.4": { input: 1, cacheRead: 0.1, output: 2 } },
    }),
  );
  // 未缓存 600 × 1 + 缓存读 400 × 0.1 + 输出 20 × 2 = 680。
  const markdown = await markdownOf(root, ["--pricing", "explicit-pricing.json"]);
  expect(markdown).toContain("估算成本（微美元）：680");
  expect(markdown).toContain("来源：显式表");
  expect(markdown).not.toContain("来源：测试夹具");
});

it("约定路径的单价表读不懂就非零退出，不降级成没有表", async () => {
  const root = rootOf();
  writeArchive(root, "glm-5.4", [openaiRound({ round: 1, prompt: 1000, cached: 400, output: 20 })]);
  mkdirSync(join(root, "runs"), { recursive: true });
  writeFileSync(join(root, "runs", "pricing.json"), "不是 JSON");
  let stderr = "";
  const code = await runArchiveReport(["--root", root], {
    stdout: () => {},
    stderr: (text) => {
      stderr += text;
    },
  });
  expect(code).toBe(1);
  expect(stderr).toContain("pricing.json");
  expect(stderr).toContain("不是合法 JSON");
});

// ── 赛季报告离线补算：只写生成侧估算、对局与强度逐字不动 ─────────────────────

/** 写一份最小赛季报告（补算只读 `generationStats[].archive`，其余字段原样保留）。 */
const writeSeasonReport = (root: string): string => {
  const dir = join(root, "runs", "2026-s1");
  mkdirSync(dir, { recursive: true });
  const reportPath = join(dir, "report.json");
  writeFileSync(
    reportPath,
    JSON.stringify({
      runId: "r1",
      ruleset: "v2",
      masterSeed: "m",
      rankPoints: [3, 2, 1, 0],
      matches: [],
      standings: [],
      strength: { method: "fixture", bootstrapSamples: 1, entries: [] },
      generationStats: [{ archive: "archive/glm-5.4/r1" }],
      validationFailures: [],
      matchIssues: [],
    }),
  );
  return reportPath;
};

it("backfill 只补算估算字段写回 report.json/report.md，其余字段不动", async () => {
  const root = rootOf();
  writeArchive(root, "glm-5.4", [openaiRound({ round: 1, prompt: 1000, cached: 400, output: 20 })]);
  const reportPath = writeSeasonReport(root);
  writeDefaultPricing(root);

  const code = await backfillSeasonReport([
    "--root",
    root,
    "--season-report",
    "runs/2026-s1/report.json",
  ]);
  expect(code).toBe(0);

  const written = JSON.parse(readFileSync(reportPath, "utf8")) as {
    strength: unknown;
    pricing?: { source: string };
    generationStats: readonly { estimatedCostMicroUsd?: { value: number | null } }[];
  };
  expect(written.pricing?.source).toContain("测试夹具");
  expect(written.generationStats[0]?.estimatedCostMicroUsd?.value).toBe(448);
  expect(written.strength).toEqual({ method: "fixture", bootstrapSamples: 1, entries: [] });
  expect(readFileSync(join(root, "runs", "2026-s1", "report.md"), "utf8")).toContain("估算");
});

it("backfill 没有任何单价表时非零退出，不空跑一趟还报成功", async () => {
  const root = rootOf();
  writeArchive(root, "glm-5.4", [openaiRound({ round: 1, prompt: 1000, cached: 400, output: 20 })]);
  writeSeasonReport(root);
  const code = await backfillSeasonReport([
    "--root",
    root,
    "--season-report",
    "runs/2026-s1/report.json",
  ]);
  expect(code).toBe(1);
});

// ── 单价表本身：读不懂就报错，不降级成「没给表」 ────────────────────────────

it("单价表字段缺失、键名写错、负价、单位写错、阈值非正都被拒", () => {
  const base = {
    source: "目录",
    retrievedAt: "2026-12-06",
    currency: "USD",
    priceUnit: "usd_per_million_tokens",
    models: { alpha: { input: 1, output: 2 } },
  };
  expect(() => parsePricingTable(base)).not.toThrow();
  const broken: readonly unknown[] = [
    { ...base, source: "" },
    { ...base, retrievedAt: "昨天" },
    { ...base, currency: "CNY" },
    { ...base, priceUnit: "usd_per_token" },
    { ...base, models: {} },
    { ...base, models: { alpha: { input: -1, output: 2 } } },
    { ...base, models: { alpha: { input: 1 } } },
    { ...base, models: { alpha: { input: 1, output: 2, cache_read: 0.1 } } },
    { ...base, unexpected: true },
    {
      ...base,
      models: {
        alpha: { input: 1, output: 2, longContext: { thresholdInputTokens: 0, input: 2 } },
      },
    },
    {
      ...base,
      models: { alpha: { input: 1, output: 2, longContext: { thresholdInputTokens: 1000 } } },
    },
  ];
  for (const table of broken)
    expect(() => parsePricingTable(table), JSON.stringify(table)).toThrow(/单价表/u);
});

it("--pricing 指向读不懂的表时非零退出（不静默降级成「没给表」）", async () => {
  const root = rootOf();
  writeArchive(root, "glm-5.4", [openaiRound({ round: 1, prompt: 1000, cached: 400, output: 20 })]);
  const badPath = join(root, "bad-pricing.json");
  writeFileSync(badPath, JSON.stringify({ source: "目录", models: {} }));
  let stderr = "";
  const code = await runArchiveReport(["--root", root, "--pricing", badPath], {
    stdout: () => {},
    stderr: (text) => {
      stderr += text;
    },
  });
  expect(code).toBe(1);
  expect(stderr).toContain("单价表");
});

it("--json 输出里估算与渠道标价各在各的字段，估算自带表来源与取得时刻", async () => {
  const root = rootOf();
  writeArchive(root, "glm-5.4", [openaiRound({ round: 1, prompt: 1000, cached: 400, output: 20 })]);
  let stdout = "";
  const code = await runArchiveReport(["--root", root, "--pricing", PRICING_PATH, "--json"], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: () => {},
  });
  expect(code).toBe(0);
  const [report] = JSON.parse(stdout) as readonly Record<string, unknown>[];
  expect(report?.estimate).toMatchObject({
    modelEntry: "glm-5.4",
    pricingRetrievedAt: "2026-12-06",
    costMicroUsd: { value: 448 },
  });
  const totals = report?.totals as Record<string, { value: number | null }>;
  expect(totals.costMicroUsd?.value).toBeNull();
});

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { RULESET_VERSION } from "@model-war/schema";
import type { FailureRecord, ReplayEvent, ReplayLine } from "@model-war/schema";
import { ReplayReadError } from "@model-war/replay";
import type { RankedMatch, RankPoints } from "./ranker.js";
import { rankSeason } from "./ranker.js";
import { strengthBoardOf } from "./strength.js";
import { parsePricingTable } from "./cost-estimate.js";
import {
  readFailureRecords,
  readGenerationStats,
  renderNarrative,
  renderReportJson,
  renderReportMarkdown,
  selectRepresentativeMatches,
  summarizeNarrative,
  writeReportArtifacts,
  writeReportJson,
  type MatchIssue,
  type ModelGenerationStat,
  type SeasonMatchReport,
  type SeasonReport,
} from "./reporter.js";
import { scheduleSeason, type SeasonSchedulerDeps } from "./scheduler.js";

/**
 * `report.json` 的形状与「从写出的文件独立重算排名」(hld §8.2、§8.3)。
 *
 * 断言对象是**落盘后的文件**与它的内容,不是内部函数调用。「独立重算排名」那条尤其只从磁盘读
 * `report.json`,只用它的 `matches[].rankings` + `seats` + 顶层 `rankPoints` 重跑
 * `rankSeason`,与报告里的 `standings` 逐字段相等——证明报告端到端可复算。
 */

const scratch = mkdtempSync(join(tmpdir(), "modelwar-reporter-"));
afterAll(() => {
  rmSync(scratch, { force: true, recursive: true });
});

const MODELS = ["alpha", "beta", "gamma", "delta"] as const;

/** 默认的存档 meta:最早的 11 键形状(无 `archiveSchemaVersion`、无步、无会话起点、无金额)。 */
const legacyMetaOf = (model: string): Record<string, unknown> => ({
  model,
  modelVersion: "snapshot-1",
  generatedAt: "2026-01-01T00:00:00Z",
  protocolRounds: 1,
  prompts: [`prompt ${model}`],
  generationLog: [`generated ${model}`],
  ruleset: RULESET_VERSION,
  validation: { passed: true, errors: [] },
  tscVersion: "7.0.2",
  scriptSha256: "a".repeat(64),
  sandboxRuntimeHash: "b".repeat(64),
});

/**
 * 一份 v4（agent 形状）档的 meta：3 步 + 3 轮日志，读数够填满生成侧统计表的每一列。
 *
 * 步的 `atMs` / `harnessMs` 与日志的 `sendMs` / `usage` 都是定值——这一层只验「搬运与渲染」，
 * 算术的真源在归档报告的测试里（比如命中率 = 缓存读 / 总输入）。
 *
 * `extras` 补上会话起点与金额两格（写侧投影后落盘的那两格）；缺省不写——那是旧档的形状，
 * 两列在表里该写成占位。
 */
const agentMetaOf = (
  model: string,
  extras: { readonly startedAt?: string; readonly costMicroUsdPerRound?: number } = {},
): Record<string, unknown> => ({
  archiveSchemaVersion: 4,
  model,
  modelVersion: "snapshot-1",
  generatedAt: "2026-01-01T00:00:00.000Z",
  ...(extras.startedAt === undefined ? {} : { startedAt: extras.startedAt }),
  protocolRounds: 3,
  prompts: ["# contract\n"],
  steps: [1, 2, 3].map((step) => ({
    step,
    action: { kind: "evaluate" },
    stdout: "evaluate:通过\n",
    stderr: "",
    exitCode: 0,
    raw: "",
    atMs: (step - 1) * 10_000,
    harnessMs: 500,
  })),
  generationLog: [1, 2, 3].map((round) =>
    JSON.stringify({
      round,
      kind: "converged",
      responseConverged: true,
      model: "snapshot-1",
      params: {},
      sendMs: 1_000,
      usage: {
        prompt_tokens: 1_000,
        completion_tokens: 50,
        prompt_tokens_details: { cached_tokens: 600 },
        // 写侧投影后的整数微美元（渠道 `opencode.list_cost` 归一而来），读侧不重算。
        ...(extras.costMicroUsdPerRound === undefined
          ? {}
          : { cost_micro_usd: extras.costMicroUsdPerRound }),
      },
      finishReason: "tool_calls",
      attempts: 1,
    }),
  ),
  ruleset: RULESET_VERSION,
  validation: { passed: true, errors: [] },
  tscVersion: "7.0.2",
  scriptSha256: "a".repeat(64),
  sandboxRuntimeHash: "b".repeat(64),
});

/** 造一个最小赛季根:4 份存档 + 1 张地图 + season.yaml(1 组合 × 1 图 × 4 种子)。 */
const buildSeasonRoot = (
  metaOf: (model: string) => Record<string, unknown> = legacyMetaOf,
): { readonly root: string; readonly configPath: string } => {
  const root = mkdtempSync(join(scratch, "root-"));
  for (const model of MODELS) {
    const dir = join(root, "archive", model, "r1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "script.js"), "function loop(){ return []; }\n");
    const meta = metaOf(model);
    writeFileSync(join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  }
  mkdirSync(join(root, "maps"), { recursive: true });
  writeFileSync(join(root, "maps", "arena.json"), `${JSON.stringify({ name: "arena" })}\n`);
  writeFileSync(
    join(root, "season.yaml"),
    [
      'masterSeed: "seed-1"',
      `ruleset: ${RULESET_VERSION}`,
      "seeds: 4",
      "outputDir: runs/fixture",
      "maps:",
      "  - arena",
      "participants:",
      ...MODELS.map((model) => `  - archive/${model}/r1`),
      "",
    ].join("\n"),
  );
  return { root, configPath: "season.yaml" };
};

/** 可控 match 桩:按 `(局目录名, 第几次尝试)` 决定退出码;码 0 时写一份合法回放。 */
const scriptedSpawn = (
  plan: (matchName: string, attempt: number) => number | null,
): SeasonSchedulerDeps => {
  const attempts = new Map<string, number>();
  return {
    spawnMatch: async (inputPath) => {
      const matchName = basename(dirname(inputPath));
      const attempt = (attempts.get(matchName) ?? 0) + 1;
      attempts.set(matchName, attempt);
      const code = plan(matchName, attempt);
      if (code === 0) {
        const replay = [
          JSON.stringify({ type: "meta", schemaVersion: 1, ruleset: "v1" }),
          JSON.stringify({
            type: "result",
            rankings: [1, 2, 3, 4],
            reason: "timeout",
            territoryScores: [0, 0, 0, 0],
          }),
          "",
        ].join("\n");
        writeFileSync(join(dirname(inputPath), "replay.jsonl"), replay);
      }
      return { code };
    },
  };
};

/** 跑一季并读回**写出的** `report.json`(临时根,真文件)。 */
const runAndReadReport = async (
  plan: (matchName: string, attempt: number) => number | null = () => 0,
  metaOf: (model: string) => Record<string, unknown> = legacyMetaOf,
): Promise<SeasonReport> => {
  const { root, configPath } = buildSeasonRoot(metaOf);
  const code = await scheduleSeason(
    { root, configPath },
    { spawnMatch: scriptedSpawn(plan).spawnMatch },
  );
  expect(code).toBe(0);
  const written = readFileSync(join(root, "runs/fixture/report.json"), "utf8");
  return JSON.parse(written) as SeasonReport;
};

/** 只用报告自身的 `matches`(rankings + seats)与顶层 `rankPoints` 重算排名。 */
const recomputeStandings = (report: SeasonReport): ReturnType<typeof rankSeason> => {
  const players = [...new Set(report.matches.flatMap((match) => [...match.seats]))];
  return rankSeason(
    report.matches.map((match) => ({
      matchId: match.matchId,
      standings: match.seats.map((player, seat) => ({
        player,
        rank: match.rankings[seat] ?? 0,
      })),
    })),
    { players, rankPoints: report.rankPoints },
  );
};

it("renderReportJson 是纯函数:同输入恒同输出、末尾换行且可解析", () => {
  const report: SeasonReport = {
    runId: "2026-01-01T00-00-00-000Z",
    ruleset: "v1",
    masterSeed: "seed-1",
    rankPoints: [3, 2, 1, 0] as RankPoints,
    matches: [
      {
        matchId: "c0-arena-s0",
        inputPath: "runs/fixture/matches/c0-arena-s0/input.json",
        comboId: "c0",
        mapIndex: 0,
        seedIndex: 0,
        map: "arena",
        seed: 42,
        seats: ["archive/alpha/r1", "archive/beta/r1", "archive/gamma/r1", "archive/delta/r1"],
        rankings: [1, 2, 3, 4],
        reason: "timeout",
        perMatchScores: [3, 2, 1, 0],
      },
    ],
    standings: [],
    // 强度段是本票新增的一栏:这里只要一个形状合法的空榜,序列化与反序列化对它一视同仁。
    strength: strengthBoardOf([], { players: [] }),
    generationStats: [],
    validationFailures: [],
    matchIssues: [],
  };
  const text = renderReportJson(report);
  expect(text).toBe(renderReportJson(report));
  expect(text.endsWith("\n")).toBe(true);
  expect(JSON.parse(text)).toEqual(report);
});

it("writeReportJson 落盘到磁盘:读回的文件与渲染文本逐字节相同", () => {
  const root = mkdtempSync(join(scratch, "write-"));
  const report = JSON.parse(renderReportJson(emptyReport())) as SeasonReport;
  const path = join(root, "nested", "report.json");
  writeReportJson(path, report);
  expect(readFileSync(path, "utf8")).toBe(renderReportJson(report));
});

it("只凭写出的 report.json 的 matches + rankPoints 重算,与 standings 逐字段相等", async () => {
  const report = await runAndReadReport();
  expect(report.matches).toHaveLength(4);
  expect(report.standings).toHaveLength(MODELS.length);
  expect(recomputeStandings(report)).toEqual(report.standings);
});

it("被剔除的失败局不进 matches、不计入分母,重算仍与 standings 一致", async () => {
  // 首发即退 2、重跑仍退 2 → 该局剔除;其余 3 局照常。
  const report = await runAndReadReport((name) => (name.endsWith("-arena-s0") ? 2 : 0));
  expect(report.matches).toHaveLength(3);
  expect(report.matchIssues).toHaveLength(1);
  expect(report.matchIssues[0]?.excludedFromRanking).toBe(true);
  // 剔除的局不在 matches(因而不在重算输入里),分母随之为 3。
  expect(report.standings.every((entry) => entry.countedMatches === 3)).toBe(true);
  expect(recomputeStandings(report)).toEqual(report.standings);
});

const emptyReport = (): SeasonReport => ({
  runId: "r",
  ruleset: "v1",
  masterSeed: "m",
  rankPoints: [3, 2, 1, 0],
  matches: [],
  standings: [],
  strength: strengthBoardOf([], { players: [] }),
  generationStats: [],
  validationFailures: [],
  matchIssues: [],
});

// ── 叙事 narrative/<对局>.md ────────────────────────────────────────────────

const ROSTER = ["alpha", "beta", "gamma", "delta"] as const;

/** 一份四方 meta 行:座位 0..3 = alpha/beta/gamma/delta(座位 → 模型名的唯一映射源)。 */
const metaLine = (): ReplayLine => ({
  type: "meta",
  schemaVersion: 1,
  ruleset: "v1",
  timezoneOffset: "+00:00",
  mapHash: "0".repeat(16),
  seed: 7,
  players: ROSTER.map((model, seat) => ({
    model,
    archiveRef: `archive/${model}/r1`,
    seat: seat as 0 | 1 | 2 | 3,
  })),
  runner: "stub",
  quickjsWasiVersion: null,
  sandboxRuntimeHash: null,
  wasiClock: null,
  wasiRandomFill: null,
  wasiTimezoneOffset: null,
});

const tickLine = (tick: number, events: readonly ReplayEvent[]): ReplayLine => ({
  type: "tick",
  tick,
  players: [],
  units: [],
  sites: [],
  events,
  stateHash: "x",
});

it("renderNarrative 是 events 的纯函数:同集合同文本,反转 events 也不变", () => {
  const events: readonly ReplayEvent[] = [
    { kind: "victory", subjectId: 0 },
    { kind: "first-contact", subjectId: 3 },
    { kind: "unit-destroyed", subjectId: 9 },
  ];
  const forward = [metaLine(), tickLine(5, events)];
  const reversed = [metaLine(), tickLine(5, [...events].reverse())];
  expect(renderNarrative(forward)).toBe(renderNarrative(forward));
  expect(renderNarrative(reversed)).toBe(renderNarrative(forward));
});

it("renderNarrative 渲染七种事件,座位级事件映到模型名,单位 / 点位只给数值 id", () => {
  const events: readonly ReplayEvent[] = [
    { kind: "exception", subjectId: 1 },
    { kind: "first-contact", subjectId: 7 },
    { kind: "unit-destroyed", subjectId: 8 },
    { kind: "site-captured", subjectId: 5 },
    { kind: "economy-dead", subjectId: 2 },
    { kind: "player-eliminated", subjectId: 3 },
    { kind: "victory", subjectId: 0 },
  ];
  const md = renderNarrative([metaLine(), tickLine(20, events)]);
  expect(md).toContain("beta 异常出局");
  expect(md).toContain("首触 · 单位 #7");
  expect(md).toContain("单位 #8 阵亡");
  expect(md).toContain("点位 #5 易主");
  expect(md).toContain("gamma 经济死亡");
  expect(md).toContain("delta 出局");
  expect(md).toContain("alpha 获胜");
  // 抬头明说信息上限:只读 events 流、不回溯状态。
  expect(md).toContain("只读回放的 `events` 流");
  expect(md).toContain("不重解析 `units` / `sites`");
});

it("renderNarrative 对没有 events / 没有名册的 meta 也不崩", () => {
  const bare = { type: "meta", schemaVersion: 1, ruleset: "v1" } as unknown as ReplayLine;
  const md = renderNarrative([bare, tickLine(1, [])]);
  expect(md).toContain("- (本局无事件)");
});

it("summarizeNarrative 取前三条时间线并标注总数", () => {
  const events: readonly ReplayEvent[] = [
    { kind: "first-contact", subjectId: 1 },
    { kind: "unit-destroyed", subjectId: 2 },
    { kind: "victory", subjectId: 0 },
    { kind: "unit-destroyed", subjectId: 3 },
  ];
  const summary = summarizeNarrative(renderNarrative([metaLine(), tickLine(3, events)]));
  expect(summary).toContain("首触 · 单位 #1");
  expect(summary).toContain("共 4 条事件");
});

// ── report.md ────────────────────────────────────────────────────────────────

const matchReport = (
  matchId: string,
  rankings: readonly [number, number, number, number],
): SeasonMatchReport => ({
  matchId,
  inputPath: `runs/fixture/matches/${matchId}/input.json`,
  comboId: "c0",
  mapIndex: 0,
  seedIndex: Number(matchId.slice(-1)),
  map: "arena",
  seed: 100,
  seats: ["archive/alpha/r1", "archive/beta/r1", "archive/gamma/r1", "archive/delta/r1"],
  rankings,
  reason: "timeout",
  perMatchScores: [3, 2, 1, 0],
});

/** 名次表 → 两个口径共用的输入形状(`rankSeason` / `rankByStrength` 同形)。 */
const rankedOf = (matches: readonly SeasonMatchReport[]): RankedMatch[] =>
  matches.map((match) => ({
    matchId: match.matchId,
    standings: match.seats.map((player, seat) => ({
      player,
      rank: match.rankings[seat] ?? 1,
    })),
  }));

/** 手工名次表:给出 standings 与强度段（强度段一律由真函数算,不手搓读数）。 */
const reportOf = (
  matches: readonly SeasonMatchReport[],
  standings: SeasonReport["standings"],
): SeasonReport => ({
  ...emptyReport(),
  matches,
  standings,
  strength: strengthBoardOf(rankedOf(matches), {
    players: ROSTER.map((model) => `archive/${model}/r1`),
    bootstrapSamples: 50,
  }),
});

/** 四局、四模型各赢一局的名次表:好让代表性选择逐局取一。 */
const reportWithFourWinners = (): SeasonReport =>
  reportOf(
    [
      matchReport("c0-arena-s0", [1, 2, 3, 4]),
      matchReport("c0-arena-s1", [2, 1, 3, 4]),
      matchReport("c0-arena-s2", [3, 2, 1, 4]),
      matchReport("c0-arena-s3", [4, 2, 3, 1]),
    ],
    ROSTER.map((model, index) => ({
      player: `archive/${model}/r1`,
      totalPoints: 4 - index,
      countedMatches: 4,
      averagePoints: (4 - index) / 4,
      rank: index + 1,
    })),
  );

/**
 * 强弱分明的一季:alpha 每局第一、delta 每局垫底(24 局)。
 *
 * 用来验主榜的另一侧：分得出来时不该有「分不出来」的标记,且强度分的序与名次一致的序相同。
 */
const reportWithClearOrder = (): SeasonReport =>
  reportOf(
    Array.from({ length: 24 }, (_unused, index) =>
      matchReport(`c0-arena-s${String(index).padStart(2, "0")}`, [1, 2, 3, 4]),
    ),
    ROSTER.map((model, index) => ({
      player: `archive/${model}/r1`,
      totalPoints: (3 - index) * 24,
      countedMatches: 24,
      averagePoints: 3 - index,
      rank: index + 1,
    })),
  );

it("selectRepresentativeMatches 挑法确定:逐模型取其最好名次的一局,去重取前 limit 篇", () => {
  const report = reportWithFourWinners();
  expect(selectRepresentativeMatches(report)).toEqual([
    "c0-arena-s0",
    "c0-arena-s1",
    "c0-arena-s2",
  ]);
  expect(selectRepresentativeMatches(report)).toEqual(selectRepresentativeMatches(report));
});

const failureRecordFixture = (overrides: Partial<FailureRecord> = {}): FailureRecord => ({
  model: "alpha",
  modelVersion: "snapshot-1",
  generatedAt: "2026-01-01T00:00:00Z",
  runId: "gen-run-1",
  ruleset: "v1",
  classification: "tsc",
  protocolRounds: 5,
  prompts: ["prompt 1"],
  generationLog: ["log 1"],
  diagnostics: ["diag 1"],
  message: "编译没过",
  ...overrides,
});

const matchIssueFixture = (): MatchIssue => ({
  matchId: "c0-arena-s0",
  inputPath: "runs/fixture/matches/c0-arena-s0/input.json",
  comboId: "c0",
  mapIndex: 0,
  seedIndex: 0,
  map: "arena",
  seed: 100,
  reason: "engine-crash",
  exitCode: 2,
  rerunCount: 1,
  excludedFromRanking: true,
});

it("report.md 必须写明「强度分是模型输出,不是实测名次」,且两份失败分两节、各带来源指针", () => {
  const report: SeasonReport = {
    ...reportWithFourWinners(),
    validationFailures: [failureRecordFixture()],
    matchIssues: [matchIssueFixture()],
  };
  const md = renderReportMarkdown({
    report,
    representatives: [{ matchId: "c0-arena-s0", summary: "t1 · alpha 获胜" }],
  });

  // 口径翻新:旧版是「反例词一律不许出现」,现在是「这句声明必须出现」。
  // 允许出现「区间」「模型输出」这类措辞;不许的是把模型输出说成实测名次。
  expect(md).toContain("强度分是模型输出,不是实测名次");
  // 主榜表头:强度分与区间在前,对局均分退成参考列(两栏并列、不调和)。
  expect(md).toContain(RANKING_HEADER);
  // 四局各有一名胜者 = 死热的一季:相邻名次分不出来,标记必须落在表的行上。
  // (断言「行」而不是整篇:`分不出来` 在表头的说明句里也有,那不算标记。)
  expect(dataRowsOf(md, RANKING_HEADER).some((row) => row.includes("分不出来"))).toBe(true);

  // 规则版本标注 + 代表性叙事引用。
  expect(md).toContain("规则版本 `v1`");
  expect(md).toContain("[c0-arena-s0](narrative/c0-arena-s0.md)");

  // 两节分开、不合并:失败记录的指针落在校验失败节内,且在对局问题节之前。
  expect(md).toContain("## 校验失败名单");
  expect(md).toContain("## 对局问题清单");
  const failHeading = md.indexOf("## 校验失败名单");
  const failPointer = md.indexOf("`archive/alpha/failed-gen-run-1.json`");
  const issueHeading = md.indexOf("## 对局问题清单");
  expect(failHeading).toBeGreaterThanOrEqual(0);
  expect(failHeading).toBeLessThan(failPointer);
  expect(failPointer).toBeLessThan(issueHeading);
  // 对局问题条目带回输入路径指针。
  expect(md).toContain("> 来源:§8.4 执行期披露");
  expect(md).toContain("`runs/fixture/matches/c0-arena-s0/input.json`");
});

/** 主榜表头(强度分与区间在前,对局均分是参考列)。 */
const RANKING_HEADER =
  "| 强度名次 | 模型 | 强度分 | 95% 区间 | 与下一名 | 均分名次 | 赛季总分 | 有效局数 | 对局均分 |";

it("report.md 主榜:强弱分明时不写「分不出来」,参考列仍按名次积分记账", () => {
  const report = reportWithClearOrder();
  const md = renderReportMarkdown({ report, representatives: [] });

  expect(md).toContain("强度分是模型输出,不是实测名次");
  const rows = dataRowsOf(md, RANKING_HEADER);
  expect(rows).toHaveLength(ROSTER.length);
  // 强弱分明 → 相邻名次都分得出来,一行都不挂标记。
  expect(rows.every((row) => !row.includes("分不出来"))).toBe(true);
  // 行序 = 强度降序(名次与会话里的强弱一致):alpha 第一、delta 末位。
  expect(rows[0]).toMatch(/^\| 1 \| alpha \|/);
  expect(rows[3]).toMatch(/^\| 4 \| delta \|/);
  // 均分列与旧版同一份数学:总分 / 有效局数 = 3 / 2 / 1 / 0。
  for (const [index, row] of rows.entries()) {
    const cells = row.split("|").map((cell) => cell.trim());
    // cells[0] 与末位是首尾空串;`赛季总分` / `有效局数` / `对局均分` 是 7 / 8 / 9 三格。
    expect(cells[7]).toBe(String((3 - index) * 24));
    expect(cells[8]).toBe("24");
    expect(cells[9]).toBe(String(3 - index));
  }
});

it("report.md 主榜:一局都没打的档留「—」而不按 0 分计,并列在表尾点名", () => {
  const report: SeasonReport = {
    ...emptyReport(),
    standings: ROSTER.map((model) => ({
      player: `archive/${model}/r1`,
      totalPoints: 0,
      countedMatches: 0,
      averagePoints: 0,
      rank: 1,
    })),
    strength: strengthBoardOf([], { players: ROSTER.map((model) => `archive/${model}/r1`) }),
  };
  const md = renderReportMarkdown({ report, representatives: [] });
  const rows = dataRowsOf(md, RANKING_HEADER);
  expect(rows).toHaveLength(ROSTER.length);
  for (const row of rows) {
    const cells = row.split("|").map((cell) => cell.trim());
    expect(cells[1]).toBe("—"); // 名次:没有证据就没有名次
    expect(cells[3]).toBe("—"); // 强度分
    expect(cells[4]).toBe("—"); // 区间
    expect(cells[8]).toBe("0"); // 有效局数
  }
  expect(md).toContain("本季一局都没打的档");
});

it("report.md 主榜:有效局数取参考列的 countedMatches,不借强度段的参与局数", () => {
  // 两栏同名不同义:强度段的 `matchesPlayed` 是「按局重抽样」的分母,参考列的
  // `countedMatches` 是名次积分记账的有效局数。这一列的说明句自称「逐格取自 standings」,
  // 所以即使两者分叉,表里那一格也必须跟 standings 走——否则这一列就不是它自称的那一列。
  const matches = [matchReport("c0-arena-s0", [1, 2, 3, 4])];
  const counted: Record<string, number> = { alpha: 7, beta: 5, gamma: 3, delta: 2 };
  const report: SeasonReport = {
    ...emptyReport(),
    matches,
    standings: ROSTER.map((model, index) => ({
      player: `archive/${model}/r1`,
      totalPoints: counted[model]! * 2,
      countedMatches: counted[model]!,
      averagePoints: 2,
      rank: index + 1,
    })),
    strength: strengthBoardOf(rankedOf(matches), {
      players: ROSTER.map((model) => `archive/${model}/r1`),
      bootstrapSamples: 20,
    }),
  };
  const rows = dataRowsOf(renderReportMarkdown({ report, representatives: [] }), RANKING_HEADER);
  expect(rows).toHaveLength(ROSTER.length);
  for (const row of rows) {
    const cells = row.split("|").map((cell) => cell.trim());
    const model = cells[2]!;
    expect(cells[8]).toBe(String(counted[model]));
    // 强度段里每人的参与局数都是 1(只跑了一局),与参考列的值一一不同:
    // 这一格若回退成 `entry.matchesPlayed`,上面那条断言就会红。
    expect(cells[8]).not.toBe("1");
  }
});

it("renderReportMarkdown 是纯函数:同输入恒同输出", () => {
  const input = { report: reportWithFourWinners(), representatives: [] };
  expect(renderReportMarkdown(input)).toBe(renderReportMarkdown(input));
});

// ── 落盘端到端(每局叙事 + report.md + 校验失败名单读盘) ────────────────────

it("落盘端到端:每局都有 narrative/<对局>.md,report.md 引用它们并含两份名单", async () => {
  const { root, configPath } = buildSeasonRoot();
  // alpha 是本季参赛模型:它遗留的陈旧失败记录**不该**进名单(hld §8.3 口径)。
  writeFileSync(
    join(root, "archive", "alpha", "failed-gen-run-1.json"),
    `${JSON.stringify(failureRecordFixture(), null, 2)}\n`,
  );
  // epsilon 不是本季参赛模型:它的失败记录**要**进名单并带来源指针。
  mkdirSync(join(root, "archive", "epsilon"), { recursive: true });
  writeFileSync(
    join(root, "archive", "epsilon", "failed-gen-run-2.json"),
    `${JSON.stringify(failureRecordFixture({ model: "epsilon", runId: "gen-run-2" }), null, 2)}\n`,
  );
  const code = await scheduleSeason(
    { root, configPath },
    { spawnMatch: scriptedSpawn(() => 0).spawnMatch },
  );
  expect(code).toBe(0);

  const report = JSON.parse(
    readFileSync(join(root, "runs/fixture/report.json"), "utf8"),
  ) as SeasonReport;
  // 只剩非参赛 slug 的那条;参赛 slug alpha 的陈旧记录被排除。
  expect(report.validationFailures).toHaveLength(1);
  expect(report.validationFailures[0]?.model).toBe("epsilon");

  for (const match of report.matches) {
    const narrativePath = join(root, "runs/fixture/narrative", `${match.matchId}.md`);
    expect(existsSync(narrativePath), `${match.matchId} 缺叙事`).toBe(true);
    expect(readFileSync(narrativePath, "utf8")).toContain("只读回放的 `events` 流");
  }

  const reportMd = readFileSync(join(root, "runs/fixture/report.md"), "utf8");
  expect(reportMd).toContain("## 排名");
  expect(reportMd).toContain("## 校验失败名单");
  expect(reportMd).toContain("## 对局问题清单");
  // 收录非参赛 slug 的指针;不收录本季已参赛 slug 的陈旧指针。
  expect(reportMd).toContain("`archive/epsilon/failed-gen-run-2.json`");
  expect(reportMd).not.toContain("`archive/alpha/failed-gen-run-1.json`");
  expect(reportMd).toContain("alpha");
  // report.md 只引用代表性几篇(不是全部),但仍指向 narrative/ 下的对局文件。
  expect(reportMd).toContain("narrative/");
  expect(reportMd).toMatch(/\[c[0-9a-f]+-arena-s\d\]\(narrative\/c[0-9a-f]+-arena-s\d\.md\)/);
});

// ── 生成侧统计表（行 = 参赛档，列 = 模型 / 步数 / 墙钟 / 请求 / 沙箱 / token / 命中率 / 起点 / 金额） ──

/** Markdown 里一张表的**数据行**：表头与分隔行之后，以 `|` 开头直到下一个空行。 */
const dataRowsOf = (markdown: string, header: string): readonly string[] => {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line === header);
  if (start < 0) return [];
  const rows: string[] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith("| ")) break;
    rows.push(line);
  }
  return rows;
};

const GENERATION_HEADER =
  "| 模型 | 步数 | 墙钟 | 模型请求耗时 | 沙箱耗时 | 输入 | 输出 | 缓存命中率 | 生成起点 | 渠道标价(微美元) |";

it("生成侧统计:4 个参赛档各一行,读数与归档报告同一口径(report.json + report.md 同源)", async () => {
  const report = await runAndReadReport(() => 0, agentMetaOf);

  // 行 = 参赛档，序 = 排名表序（这里是同名次并列时的确定序）。
  expect(report.generationStats.map((stat) => stat.model)).toEqual(
    report.standings.map((entry) => entry.player.slice("archive/".length, -"/r1".length)),
  );
  expect(report.generationStats).toHaveLength(MODELS.length);
  for (const stat of report.generationStats) {
    expect(stat.state).toBe("recorded");
    // 步数、墙钟 = max(atMs + sendMs + harnessMs)，随归档报告的过程记录读出来。
    expect(stat.steps).toBe(3);
    expect(stat.sessionWallClockMs).toBe(21_500);
    // 四格合计：3 轮全记到才给 value（部分覆盖时 value 为 null，不补 0）。
    expect(stat.sendMs).toEqual({
      value: 3_000,
      recordedTotal: 3_000,
      recordedRounds: 3,
      expectedRounds: 3,
    });
    expect(stat.harnessMs).toEqual({
      value: 1_500,
      recordedTotal: 1_500,
      recordedRounds: 3,
      expectedRounds: 3,
    });
    expect(stat.input).toEqual({
      value: 3_000,
      recordedTotal: 3_000,
      recordedRounds: 3,
      expectedRounds: 3,
    });
    expect(stat.output).toEqual({
      value: 150,
      recordedTotal: 150,
      recordedRounds: 3,
      expectedRounds: 3,
    });
    // 命中率 = 缓存读 / 总输入 = 1800 / 3000，分母单列。
    expect(stat.cacheHitRate).toMatchObject({ value: 0.6, recordedRounds: 3, expectedRounds: 3 });
  }

  // Markdown 那一节与 JSON 是同一份数据：表头 + 四行。
  const { root, configPath } = buildSeasonRoot(agentMetaOf);
  expect(
    await scheduleSeason({ root, configPath }, { spawnMatch: scriptedSpawn(() => 0).spawnMatch }),
  ).toBe(0);
  const md = readFileSync(join(root, "runs/fixture/report.md"), "utf8");
  expect(md).toContain("## 参赛模型的生成侧统计");
  expect(md).toContain("同一条解析路径");
  expect(dataRowsOf(md, GENERATION_HEADER)).toHaveLength(MODELS.length);
  expect(md).toContain("| 3000 | 1500 | 3000 | 150 | 60.0% |");
});

it("生成侧统计:旧档没有会话起点与金额时两列写占位,不报错也不丢行", async () => {
  const { root, configPath } = buildSeasonRoot(legacyMetaOf);
  expect(
    await scheduleSeason({ root, configPath }, { spawnMatch: scriptedSpawn(() => 0).spawnMatch }),
  ).toBe(0);

  const report = JSON.parse(
    readFileSync(join(root, "runs/fixture/report.json"), "utf8"),
  ) as SeasonReport;
  expect(report.generationStats).toHaveLength(MODELS.length);
  for (const stat of report.generationStats) {
    // 旧档没有起点：null（不是 0、也不拿 `generatedAt` 顶上）。
    expect(stat.startedAt).toBeNull();
    // 金额那一格在 `totals` 里**恒在**（与其余四格同形）：这一档没记到金额 = 全空小计
    // （`value` 与 `recordedTotal` 皆 null、记到 0 轮），既不是 0，也不被折叠成 `null`。
    expect(stat.costMicroUsd).toEqual({
      value: null,
      recordedTotal: null,
      recordedRounds: 0,
      // = `legacyMetaOf` 的 protocolRounds（旧档没有过程记录，期望轮数就来自这一格）。
      expectedRounds: 1,
    });
    // 没有过程记录的老档：步数与墙钟写 null（不是 0 步 / 0 毫秒）。
    expect(stat.steps).toBeNull();
    expect(stat.sessionWallClockMs).toBeNull();
  }

  const md = readFileSync(join(root, "runs/fixture/report.md"), "utf8");
  const rows = dataRowsOf(md, GENERATION_HEADER);
  expect(rows).toHaveLength(MODELS.length);
  for (const row of rows) {
    // 「生成起点」写「未记录」，「金额」写空值占位——两列在字段落地前就能正确渲染。
    expect(row).toContain("| 未记录 | — |");
  }
  // 现有几节照旧（加表不改它们的语义与渲染）。
  expect(md).toContain("## 排名");
  expect(md).toContain("## 校验失败名单");
  expect(md).toContain("## 对局问题清单");
});

it("生成侧统计:真档带会话起点与渠道标价时两列自动有值（走 readGenerationStats,不手搓 stat）", () => {
  const STARTED_AT = "2026-12-06T10:28:58.088Z";
  const COST_PER_ROUND = 68;
  const { root } = buildSeasonRoot((model) =>
    agentMetaOf(model, { startedAt: STARTED_AT, costMicroUsdPerRound: COST_PER_ROUND }),
  );

  // 真解析路径：`readGenerationStats` → 逐档归档报告（与 `modelwar report` 同一条）。
  const stats = readGenerationStats(root, ["archive/alpha/r1"]);
  expect(stats).toHaveLength(1);
  expect(stats[0]?.state).toBe("recorded");
  // 起点原样搬自 meta 的 `startedAt`（绝对 ISO 串，不拿 `generatedAt` 顶替）。
  expect(stats[0]?.startedAt).toBe(STARTED_AT);
  // 金额 = 3 轮各 68 微美元的四格合计：三列全记到才给 `value`。
  expect(stats[0]?.costMicroUsd).toEqual({
    value: COST_PER_ROUND * 3,
    recordedTotal: COST_PER_ROUND * 3,
    recordedRounds: 3,
    expectedRounds: 3,
  });

  // 同一份读数在 report.md 那一行也是数字（不是「未记录」/「—」）。
  const md = renderReportMarkdown({
    report: { ...emptyReport(), generationStats: stats },
    representatives: [],
  });
  const [row] = dataRowsOf(md, GENERATION_HEADER);
  expect(row).toContain(`| ${STARTED_AT} | ${COST_PER_ROUND * 3} |`);
});

// 渲染那一层单独验覆盖率：真档那条路径只造得出「全记到」的合计，部分覆盖的格子得直接喂。
it("生成侧统计:金额只记到部分轮时写≈小计与覆盖轮数（不把部分和当完整的）", () => {
  const stat: ModelGenerationStat = {
    archive: "archive/alpha/r1",
    model: "alpha",
    runId: "r1",
    state: "recorded",
    steps: 12,
    sessionWallClockMs: 934_221,
    sendMs: { value: 812_334, recordedTotal: 812_334, recordedRounds: 12, expectedRounds: 12 },
    harnessMs: { value: 121_887, recordedTotal: 121_887, recordedRounds: 12, expectedRounds: 12 },
    input: { value: 4_211_332, recordedTotal: 4_211_332, recordedRounds: 12, expectedRounds: 12 },
    output: { value: 88_123, recordedTotal: 88_123, recordedRounds: 12, expectedRounds: 12 },
    cacheHitRate: {
      value: 0.6231,
      recordedValue: 0.6231,
      cacheReadTotal: 2_624_000,
      inputTotal: 4_211_332,
      recordedRounds: 12,
      expectedRounds: 12,
    },
    startedAt: "2026-12-06T10:28:58.088Z",
    // 只覆盖 10/12 轮：给部分小计与覆盖轮数，不把不完整的和当成完整的。
    costMicroUsd: { value: null, recordedTotal: 5_412, recordedRounds: 10, expectedRounds: 12 },
    // 这一季没给单价表：估算那一列整个不出现（不是「估算为 0」）。
    estimatedCostMicroUsd: null,
  };
  const md = renderReportMarkdown({
    report: { ...emptyReport(), generationStats: [stat] },
    representatives: [],
  });
  const [row] = dataRowsOf(md, GENERATION_HEADER);
  expect(row).toContain("| alpha | 12 | 934221 | 812334 | 121887 | 4211332 | 88123 | 62.3% |");
  expect(row).toContain("2026-12-06T10:28:58.088Z");
  expect(row).toContain("≈5412（已记 10/12 轮）");
});

/** 一份只给 alpha 的单价表：未缓存输入 1 / 缓存读 0.1 / 输出 5（美元 / 百万 token）。 */
const PRICING_ALPHA = parsePricingTable({
  source: "测试目录（示例数字）",
  retrievedAt: "2026-12-06",
  currency: "USD",
  priceUnit: "usd_per_million_tokens",
  models: { alpha: { input: 1, cacheRead: 0.1, output: 5 } },
});

it("生成侧统计:给了单价表就多一列估算,与渠道自报并列而不相加", () => {
  const { root } = buildSeasonRoot((model) => agentMetaOf(model, { costMicroUsdPerRound: 68 }));
  const stats = readGenerationStats(root, ["archive/alpha/r1"], PRICING_ALPHA);
  // 每轮：未缓存 400 × 1 + 缓存读 600 × 0.1 + 输出 50 × 5 = 710；三轮全记到才有合计。
  expect(stats[0]?.estimatedCostMicroUsd).toEqual({
    value: 2_130,
    recordedTotal: 2_130,
    recordedRounds: 3,
    expectedRounds: 3,
  });
  // 渠道自报那一格照旧是它自己的数（68 × 3）：两种口径各在各的字段里。
  expect(stats[0]?.costMicroUsd?.value).toBe(204);

  const md = renderReportMarkdown({
    report: {
      ...emptyReport(),
      generationStats: stats,
      pricing: { source: PRICING_ALPHA.source, retrievedAt: PRICING_ALPHA.retrievedAt },
    },
    representatives: [],
  });
  // 两列并排：自报在左、估算在右，各自是一个数。
  expect(md).toContain("渠道标价(微美元)");
  expect(md).toContain("估算(微美元)");
  expect(md).toContain("| 204 | 2130 |");
  // 口径写在表前：不相加、不据此对账（失败档 / 探活 / 重试不在归档里）。
  expect(md).toContain("不相加");
  expect(md).toContain("失败档、探活与重试的请求不在其中");
  expect(md).not.toContain("2334");
});

it("生成侧统计:没给单价表时估算那一列整个不出现(不留一列恒空的占位)", () => {
  const { root } = buildSeasonRoot((model) => agentMetaOf(model));
  const stats = readGenerationStats(root, ["archive/alpha/r1"], undefined);
  // 没给表 = 这一格不存在（不是 `null`）：报告 JSON 里连键都没有。
  expect(stats[0]).not.toHaveProperty("estimatedCostMicroUsd");
  expect(JSON.stringify(stats)).not.toContain("estimatedCostMicroUsd");
  const md = renderReportMarkdown({
    report: { ...emptyReport(), generationStats: stats },
    representatives: [],
  });
  expect(md).not.toContain("估算");
  expect(dataRowsOf(md, GENERATION_HEADER)).toHaveLength(1);
});

it("readGenerationStats:模型不在单价表里时估算为空(不拿其他模型的价兜底)", () => {
  const { root } = buildSeasonRoot((model) => agentMetaOf(model));
  const stats = readGenerationStats(root, ["archive/beta/r1"], PRICING_ALPHA);
  expect(stats[0]?.estimatedCostMicroUsd).toEqual({
    value: null,
    recordedTotal: null,
    recordedRounds: 0,
    expectedRounds: 3,
  });
});

it("readGenerationStats:读不出的参赛档留占位行,不伪造读数", () => {
  const root = mkdtempSync(join(scratch, "stats-"));
  const stats = readGenerationStats(root, ["archive/ghost/r1", "not-an-archive-ref"]);
  expect(stats.map((stat) => stat.state)).toEqual(["unreadable", "unreadable"]);
  expect(stats[0]?.model).toBe("ghost");
  expect(stats[0]?.steps).toBeNull();
  expect(stats[0]?.sendMs).toBeNull();
});

it("readFailureRecords:只收录 slug 不属于本季参赛集的失败记录", () => {
  const root = mkdtempSync(join(scratch, "failures-"));
  for (const slug of ["alpha", "epsilon"]) {
    mkdirSync(join(root, "archive", slug), { recursive: true });
  }
  writeFileSync(
    join(root, "archive", "alpha", "failed-gen-run-1.json"),
    JSON.stringify(failureRecordFixture()),
  );
  writeFileSync(
    join(root, "archive", "epsilon", "failed-gen-run-2.json"),
    JSON.stringify(failureRecordFixture({ model: "epsilon", runId: "gen-run-2" })),
  );

  const records = readFailureRecords(root, new Set(["alpha"]));
  expect(records.map((record) => record.model)).toEqual(["epsilon"]);
});

// ── S2:每局都有叙事(含被剔除的失败局) ───────────────────────────────────────

it("S2:被剔除的失败局也有一篇 narrative(说明被排除),成功局叙事照旧齐全", async () => {
  const { root, configPath } = buildSeasonRoot();
  // s0 首发退 2、重跑仍退 2 → 该局剔除(桩不写回放,模拟崩溃局没有回放)。
  const code = await scheduleSeason(
    { root, configPath },
    { spawnMatch: scriptedSpawn((name) => (name.endsWith("-arena-s0") ? 2 : 0)).spawnMatch },
  );
  expect(code).toBe(0);

  const report = JSON.parse(
    readFileSync(join(root, "runs/fixture/report.json"), "utf8"),
  ) as SeasonReport;
  expect(report.matches).toHaveLength(3);
  expect(report.matchIssues).toHaveLength(1);

  // 被剔除的局也有叙事,内容说明「被排除」与原因,不静默缺文件。
  const excludedPath = join(
    root,
    "runs/fixture/narrative",
    `${report.matchIssues[0]?.matchId ?? ""}.md`,
  );
  expect(existsSync(excludedPath)).toBe(true);
  const excluded = readFileSync(excludedPath, "utf8");
  expect(excluded).toContain("已排除出排名");
  expect(excluded).toContain("引擎崩溃");

  // 每个成功局也都有叙事。
  for (const match of report.matches) {
    expect(existsSync(join(root, "runs/fixture/narrative", `${match.matchId}.md`))).toBe(true);
  }
});

// ── S3:reporter 经 @model-war/replay 的 parseReplay 读回放 ────────────────────

it("S3:reporter 读回放走 parseReplay——坏回放抛 ReplayReadError(而非就地实现的行读取)", () => {
  const outputDir = mkdtempSync(join(scratch, "bad-replay-"));
  const matchId = "c0-arena-s0";
  mkdirSync(join(outputDir, "matches", matchId), { recursive: true });
  writeFileSync(join(outputDir, "matches", matchId, "replay.jsonl"), "{ 这不是合法 JSON\n");
  const report: SeasonReport = { ...emptyReport(), matches: [matchReport(matchId, [1, 2, 3, 4])] };
  expect(() => writeReportArtifacts(outputDir, report)).toThrow(ReplayReadError);
});

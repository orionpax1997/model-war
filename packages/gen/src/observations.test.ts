/**
 * 试跑观测的路径与严格读取：验证当前候选身份、闭合字段和计数自洽，
 * 并确保缺失的行动事实不会被反馈解释为零。生成历史与固定两次机会归 pipeline seam。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ACTION_API_NAMES,
  ACTION_ERROR_CODES,
  FAILURE_RECORD_PREFIX,
  TRIAL_BENCHMARK_IDS,
  TRIAL_GRID_MAP_NAMES,
  TRIAL_PLAYER_IDS,
  type TrialActionFacts,
  type TrialObservationLine,
  type TrialPlan,
  type TrialPlanMatch,
  type TrialPlanScript,
  type TrialTerminalSummary,
} from "@model-war/schema";
import { afterAll, expect, it } from "vitest";

import {
  observationsPathOf,
  readTrialObservations,
  renderObservationsNav,
  renderReceiptScope,
  renderScoreHeadline,
  renderScoreSourceFeedback,
  renderScoreSourceSummary,
  scoreHeadlineOf,
} from "./observations.js";
import { terminalSummaryFixture } from "./terminal-summary.fixture.js";
import { fixtureScripts, gridPlanFixture } from "./trial-plan.fixture.js";

/**
 * 渲染格式的夹具：固定两张图 × 四组合 = 8 场。
 *
 * 生产网格现在是三张图 12 场（`TRIAL_MATCHES_PER_CANDIDATE`），但本文件断言的是**渲染格式**
 * ——对差表格数、逐场行序、最差三场的排序键——与图数无关。把夹具钉在两张图上，那些「第 7 个
 * 对局」一类的期望就不必随生产网格的数字改；网格形状本身由 `trial-plan.test.ts` 钉。
 */
const twoMapPlan = (): TrialPlan => {
  const base = gridPlanFixture();
  const matches = base.matches.filter((entry) => entry.map !== TRIAL_GRID_MAP_NAMES[2]);
  return {
    ...base,
    maps: base.maps.slice(0, 2),
    matchesPerCandidate: matches.length,
    matches: matches.map((entry, index) => ({ ...entry, matchIndex: index })),
  };
};

/** 网格计划的第一场：观测行里的种子/候选座位与终局四方身份都按它给期望。 */
const plan = twoMapPlan();
const match = plan.matches[0]!;
const summaryFixture = (seed: number = match.seed) =>
  terminalSummaryFixture(seed, "timeout", match.seats);

it("落在 archive/<slug>/ 下,与三件套目录、失败记录同一层(不在 <runId>/ 里)", () => {
  expect(observationsPathOf("/install", "alpha", "2026-01-01T00-00-00-000Z")).toBe(
    join("/install", "archive", "alpha", "observed-2026-01-01T00-00-00-000Z.jsonl"),
  );
});

it("前缀与后缀都让报告侧「只扫 failed-*.json」那条过滤器扫不到它", () => {
  // 报告侧按 `failed-` 前缀 + `.json` 后缀挑失败记录(`packages/runner/src/reporter.ts`);
  // 两个特征各错开一个,新增旁挂文件就不会被那条过滤器误当成失败记录。
  const name = basename(observationsPathOf("/install", "alpha", "r1"));
  expect(name.startsWith(FAILURE_RECORD_PREFIX)).toBe(false);
  expect(name.endsWith(".json")).toBe(false);
});

it("纯路径计算:调用它不建目录也不落文件(写盘是入口那一侧的事)", () => {
  const root = mkdtempSync(`${tmpdir()}/modelwar-gen-observations-`);
  const path = observationsPathOf(root, "alpha", "r1");
  expect(existsSync(path)).toBe(false);
  expect(existsSync(join(root, "archive", "alpha"))).toBe(false);
});

const actionScratch = mkdtempSync(`${tmpdir()}/modelwar-action-reading-`);
afterAll(() => rmSync(actionScratch, { recursive: true, force: true }));
const candidateHash = "a".repeat(64);
const completeActionReading = () => ({
  matchIndex: 0,
  delivered: 0,
  captures: 0,
  noScoreSource: true,
  actionFacts: {
    version: 1,
    scriptSha256: candidateHash,
    seed: match.seed,
    seat: match.candidateSeat,
    complete: true,
    observedTicks: 2,
    missingTicks: 0,
    calls: { move: 0, moveTo: 0, attack: 0, harvest: 0, transfer: 0, spawnUnit: 0 },
    errors: Object.fromEntries(
      ACTION_API_NAMES.map((name) => [
        name,
        Object.fromEntries(ACTION_ERROR_CODES.map((code) => [code, 0])),
      ]),
    ),
    effects: {
      movedSteps: 0,
      harvestedAmount: 0,
      deliveredAmount: 0,
      captureEvents: 0,
      productionOrdersStarted: 0,
    },
  },
});

it("行动事实不能声称零个已观测执行tick却有已观测调用", () => {
  const reading = completeActionReading();
  reading.actionFacts.observedTicks = 0;
  reading.actionFacts.calls.harvest = 1;
  const path = join(actionScratch, "impossible-coverage.jsonl");
  writeFileSync(path, JSON.stringify(reading) + "\n");
  expect(() => readTrialObservations(path, candidateHash, plan)).toThrow("行动事实协议");
});

it.each<[string, Record<string, unknown>]>([
  ["其他候选hash", { scriptSha256: "b".repeat(64) }],
  ["错误seed", { seed: match.seed + 1 }],
  ["错误座位", { seat: (match.candidateSeat + 1) % 4 }],
  // v1 与 v2 都是已知版本；不认识的是 v3。
  ["未知版本", { version: 3 }],
  // v2 声称有兵种分解却没写：Schema 的 allOf 条件在读取端也照判。
  ["v2缺兵种分解", { version: 2 }],
  ["额外诊断字段", { coordinates: [12, 34] }],
  ["负计数", { observedTicks: -1 }],
  ["非整数计数", { observedTicks: 1.5 }],
  ["不安全整数", { observedTicks: Number.MAX_SAFE_INTEGER + 1 }],
  ["不完整却标记完整", { missingTicks: 1 }],
  ["完整却标记不完整", { complete: false }],
  ["动作字段缺失", { calls: { harvest: 0 } }],
  [
    "错误数大于调用数",
    {
      errors: {
        ...completeActionReading().actionFacts.errors,
        harvest: { ...completeActionReading().actionFacts.errors.harvest, ERR_INVALID_SITE: 1 },
      },
    },
  ],
  [
    "未知错误码",
    {
      errors: {
        ...completeActionReading().actionFacts.errors,
        harvest: { ...completeActionReading().actionFacts.errors.harvest, ERR_UNKNOWN: 0 },
      },
    },
  ],
  [
    "结算效果额外字段",
    {
      effects: {
        ...completeActionReading().actionFacts.effects,
        cause: "blocked",
      },
    },
  ],
])("正式读取拒绝行动事实违约：%s", (name, overrides) => {
  const reading = completeActionReading();
  const path = join(actionScratch, `${name}.jsonl`);
  writeFileSync(
    path,
    JSON.stringify({
      ...reading,
      actionFacts: { ...reading.actionFacts, ...overrides },
    }) + "\n",
  );
  expect(() => readTrialObservations(path, candidateHash, plan)).toThrow("行动事实协议");
});

it("v2 行动事实与新增两栏都读得回来：白名单逐键抄写，不在读取端静默丢掉", () => {
  const reading = completeActionReading();
  const actionFacts = {
    ...reading.actionFacts,
    version: 2 as const,
    productionOrders: { worker: 3, melee: 1, ranged: 0, cavalry: 0 },
  };
  const withFacts = { ...reading, actionFacts };
  const row = {
    ...withFacts,
    resourceCurve: { min: 2, max: 16, longestStagnationTicks: 4, observedTicks: 11 },
    economyDeadAtTick: null,
  };
  const path = join(actionScratch, "v2-extra-columns.jsonl");
  writeFileSync(path, JSON.stringify(row) + "\n");
  // 「写得出、读不回」是这一格最容易犯的错（写侧加了栏而读侧没加，校验全绿、回执永远看不见）。
  expect(readTrialObservations(path, candidateHash, plan)).toEqual([row]);
});

it("经济死亡时刻读回来仍是 0：不与「没发生」（null）混成一个值", () => {
  const reading = completeActionReading();
  const path = join(actionScratch, "economy-dead-at-zero.jsonl");
  writeFileSync(path, JSON.stringify({ ...reading, economyDeadAtTick: 0 }) + "\n");
  const readings = readTrialObservations(path, candidateHash, plan);
  expect(readings?.[0]?.economyDeadAtTick).toBe(0);
});

it("不完整事实仍可读，但反馈不把未观测行动写成零或发送部分计数", () => {
  const reading = completeActionReading();
  reading.actionFacts.complete = false;
  reading.actionFacts.missingTicks = 1;
  reading.actionFacts.calls.harvest = 17;
  const path = join(actionScratch, "partial.jsonl");
  writeFileSync(path, JSON.stringify(reading) + "\n");
  const readings = readTrialObservations(path, candidateHash, plan);
  expect(readings).toHaveLength(1);
  const feedback = renderScoreSourceFeedback(readings ?? [], plan);
  expect(feedback).toContain("行动事实不完整");
  expect(feedback).toContain("缺失 tick=1");
  expect(feedback).not.toContain("harvest：调用");
  expect(feedback).not.toContain("harvestedAmount=");
});

it("读取完整保留真实终局与行动身份，行动不完整不抹去已完成成绩", () => {
  const reading = completeActionReading();
  reading.actionFacts.complete = false;
  reading.actionFacts.missingTicks = 1;
  const terminalSummary = summaryFixture();
  const path = join(actionScratch, "terminal-completed.jsonl");
  writeFileSync(path, JSON.stringify({ ...reading, terminalSummary }) + "\n");
  const readings = readTrialObservations(path, candidateHash, plan);
  expect(readings).toEqual([{ ...reading, terminalSummary }]);
  const feedback = renderScoreSourceFeedback(readings ?? [], plan);
  expect(feedback).toContain("行动事实不完整");
  expect(feedback).toContain(
    `终局事实：seed=${String(match.seed)}，已执行 tick=1，结束原因=timeout`,
  );
  expect(feedback.match(/领土分=6，名次=1，名次积分=1.5/g)).toHaveLength(4);
});

it.each<[string, unknown]>([
  ["null", null],
  ["部分摘要", { seed: 101 }],
  ["与计划给的seed错配", summaryFixture(match.seed + 1)],
  [
    "伪造计分",
    {
      ...summaryFixture(),
      players: [
        { ...summaryFixture().players[0], territoryScore: 99 },
        ...summaryFixture().players.slice(1),
      ],
    },
  ],
  [
    "伪造并列积分",
    {
      ...summaryFixture(),
      players: [
        { ...summaryFixture().players[0], rankPoints: 3 },
        ...summaryFixture().players.slice(1),
      ],
    },
  ],
  ["上游原文", { ...summaryFixture(), providerRaw: "HOST_SECRET" }],
  [
    "嵌套额外字段",
    {
      ...summaryFixture(),
      weights: { ...summaryFixture().weights, sourceText: "HOST_SECRET" },
    },
  ],
])("观测读取严格拒绝终局违约且不输出原文：%s", (_name, terminalSummary) => {
  const path = join(actionScratch, "terminal-invalid.jsonl");
  writeFileSync(path, JSON.stringify({ ...completeActionReading(), terminalSummary }) + "\n");
  expect(() => readTrialObservations(path, candidateHash, plan)).toThrow(/试跑观测协议/);
  try {
    readTrialObservations(path, candidateHash, plan);
  } catch (error) {
    expect(String(error)).not.toContain("HOST_SECRET");
  }
});

it("反馈展示四方完整计分依据与真实淘汰残留，不推断策略或泄漏额外原文", () => {
  const terminalSummary = summaryFixture();
  terminalSummary.tick = 10;
  Object.assign(terminalSummary.players[0], {
    alive: false,
    eliminatedAtTick: 0,
    controlledBases: 0,
    controlledResources: 0,
    survivingUnits: { worker: 0, melee: 0, ranged: 0, cavalry: 2 },
    survivingUnitCost: 32,
    score: { bases: 0, resources: 0, units: 5 },
    territoryScore: 5,
    rank: 4,
    rankPoints: 0,
  });
  for (const player of terminalSummary.players.slice(1)) {
    player.rank = 1;
    player.rankPoints = 2;
  }
  const feedback = renderScoreSourceFeedback(
    [{ matchIndex: 0, delivered: 0, captures: 0, noScoreSource: true, terminalSummary }],
    plan,
  );
  expect(feedback).toContain("计分权重：基地=4，资源点=1，单位造价除数=6");
  expect(feedback).toContain(
    "单位造价：worker=4，melee=8，ranged=12，cavalry=16；名次积分表=3 / 2 / 1 / 0",
  );
  expect(feedback).toContain(
    "座位=0，身份=candidate，控制基地=0，控制资源点=0，存活单位：worker=0，melee=0，ranged=0，cavalry=2；存活单位总造价=32，基地分=0，资源点分=0，单位分=5，领土分=5，名次=4，名次积分=0，存活=false，淘汰 tick=0",
  );
  for (const [seat, player] of match.seats.slice(1).entries()) {
    expect(feedback).toContain(
      `座位=${seat + 1}，身份=${player}，控制基地=1，控制资源点=1，存活单位：worker=2，melee=0，ranged=0，cavalry=0；存活单位总造价=8，基地分=4，资源点分=1，单位分=1，领土分=6，名次=1，名次积分=2，存活=true，淘汰 tick=无`,
    );
  }
  expect(feedback).not.toMatch(/请检查|建议|应该|坐标|策略诊断/);
});

it("旧观测终局缺失明确未知，反馈直接接收不可信摘要也不补零或泄漏", () => {
  const reading = { matchIndex: 0, delivered: 0, captures: 0, noScoreSource: true };
  const path = join(actionScratch, "terminal-legacy.jsonl");
  writeFileSync(path, JSON.stringify(reading) + "\n");
  expect(readTrialObservations(path, candidateHash, plan)).toEqual([reading]);
  const invalid = summaryFixture();
  invalid.players[1].player = "HOST_SECRET";
  for (const value of [reading, { ...reading, terminalSummary: invalid }]) {
    const feedback = renderScoreSourceFeedback([value], plan);
    expect(feedback).toContain("终局成绩未知");
    expect(feedback).not.toMatch(/领土分=|名次=|HOST_SECRET/);
  }
});

// ── 三层反馈（对差表 / 逐场一行 / 最差三场）─────────────────────────────────

/**
 * 四方领土分由调用方给的终局：名次与名次积分按领土分降序推出（timeout、四方都活着）。
 *
 * 构造时保证 `领土分 = 基地×4 + 资源点×1 + 单位分`（两个 worker = 8 造价 → 单位分 1），
 * 于是它经得起终局读入端的同一套跨字段校验——反馈里的数字不会因夹具宽松而失真。
 */
const rankedSummary = (
  seed: number,
  seats: readonly [string, string, string, string],
  territories: readonly [number, number, number, number],
): TrialTerminalSummary => {
  const units = 1;
  const order = [...territories].sort((left, right) => right - left);
  return {
    version: 1,
    seed,
    tick: 1,
    reason: "timeout",
    weights: { baseScore: 4, resourceScore: 1, unitCostDivisor: 6 },
    unitCosts: { worker: 4, melee: 8, ranged: 12, cavalry: 16 },
    rankPoints: [3, 2, 1, 0],
    players: territories.map((territory, seat) => {
      const rest = territory - units;
      const bases = rest >= 4 ? 1 : 0;
      const resources = rest - bases * 4;
      const rank = order.indexOf(territory) + 1;
      return {
        seat: seat as 0 | 1 | 2 | 3,
        player: seats[seat]!,
        controlledBases: bases,
        controlledResources: resources,
        survivingUnits: { worker: 2, melee: 0, ranged: 0, cavalry: 0 },
        survivingUnitCost: 8,
        score: { bases: bases * 4, resources, units },
        territoryScore: territory,
        rank,
        rankPoints: [3, 2, 1, 0][rank - 1]!,
        alive: true,
        eliminatedAtTick: null,
      };
    }) as unknown as TrialTerminalSummary["players"],
  };
};

/** 每格一条读数的整张网格：四方领土分按座位给（候选的名次随它在哪个座位而变）。 */
const gridReadingsOf = (
  gridPlan: TrialPlan,
  pick: (index: number) => readonly [number, number, number, number],
): TrialObservationLine[] =>
  gridPlan.matches.map((each, index) => ({
    matchIndex: each.matchIndex,
    delivered: 0,
    captures: 0,
    noScoreSource: true,
    terminalSummary: rankedSummary(each.seed, each.seats, pick(index)),
  }));

/** 去掉终局（`exactOptionalPropertyTypes` 下不能用 `undefined` 覆写可选键）。 */
const withoutTerminal = (reading: TrialObservationLine): TrialObservationLine => ({
  matchIndex: reading.matchIndex,
  delivered: reading.delivered,
  captures: reading.captures,
  noScoreSource: reading.noScoreSource,
  ...(reading.actionFacts === undefined ? {} : { actionFacts: reading.actionFacts }),
});

/** 去掉行动事实，保留终局。 */
const withoutActions = (reading: TrialObservationLine): TrialObservationLine => ({
  matchIndex: reading.matchIndex,
  delivered: reading.delivered,
  captures: reading.captures,
  noScoreSource: reading.noScoreSource,
  ...(reading.terminalSummary === undefined ? {} : { terminalSummary: reading.terminalSummary }),
});

const SECTION_DIFF = "一、对差表";
const SECTION_MATCHES = "二、逐场一行";
const SECTION_WORST = "三、最差三场";
const cellLines = (feedback: string): string[] =>
  feedback.split("\n").filter((line) => /^ {2}座位\d \/ /.test(line));
const matchLines = (feedback: string): string[] =>
  feedback.split("\n").filter((line) => /^ {2}#\d{2} \| /.test(line));
const detailLines = (feedback: string): string[] =>
  feedback.split("\n").filter((line) => line.startsWith("- 第 "));
/** 最差三场展开的场次（1 起，与「第 N 个对局」一致）。 */
const detailIndexes = (feedback: string): number[] =>
  detailLines(feedback).map((line) => Number(/^- 第 (\d+) 个对局/.exec(line)?.[1]));

it("三层结构：对差表 8 格（座位 × 地图）+ 逐场一行 = 计划场数 + 只展开最差三场", () => {
  const gridPlan = twoMapPlan();
  const feedback = renderScoreSourceFeedback(
    gridReadingsOf(gridPlan, () => [93, 58, 14, 10]),
    gridPlan,
  );

  expect(feedback).toContain("试跑观测：本候选实际完成的 8 个对局。");
  // 首行还带一句**处方**:这份文件是逐局明细,判这一版好坏不必读它(票 14 的另一半)。
  // 它必须与 `prompts/agent.md` 的「观测文件只在回显没告诉你那一件事时才打开」同义——
  // 因为模型打开这份文件时,那句指引与 `evaluate` 的回执都已经不在视野里了。
  expect(feedback.split("\n")[0]).toContain("逐局明细");
  expect(feedback.split("\n")[0]).toContain("不必读这里");
  expect(feedback).toContain(SECTION_DIFF);
  expect(feedback).toContain(SECTION_MATCHES);
  expect(feedback).toContain(SECTION_WORST);

  // 对差表：4 座位 × 2 图 = 8 行，行序先座位后地图（与计划的地图序一致）。
  const cells = cellLines(feedback);
  expect(cells).toHaveLength(8);
  expect(cells.map((line) => line.slice(2, line.indexOf("：")))).toEqual([
    "座位0 / corridor-split",
    "座位0 / open-clash",
    "座位1 / corridor-split",
    "座位1 / open-clash",
    "座位2 / corridor-split",
    "座位2 / open-clash",
    "座位3 / corridor-split",
    "座位3 / open-clash",
  ]);
  // 每格都带与上一次评测的对照列；第一次评测没有上一次就明写，而不是留空或按 0 算。
  for (const cell of cells) expect(cell).toContain("与上一次评测同一格：无上一次评测。");
  // 每格的聚合事实：每格 1 局的均值与末位局数（候选在 0 号位时领土分 93 居首）。
  expect(cells[0]).toContain(
    "座位0 / corridor-split：1 局，平均名次 1.00，平均名次积分 3.00，平均领土分 93.00（第一名 93.00，分差 0.00），末位 0 局",
  );

  // 逐场一行：一行一场，行数 = 计划场数；每行都是「图、座位、名次、四方领土分、结束原因」。
  const rows = matchLines(feedback);
  expect(rows).toHaveLength(gridPlan.matches.length);
  expect(rows[0]).toBe("  #00 | corridor-split | 座位0 | 1 | 93/58/14/10 | timeout");
  // #06/#07 是组合 3 的两场：候选坐 3 号位（领土分 10，末位）。
  expect(rows[6]).toBe("  #06 | corridor-split | 座位3 | 4 | 93/58/14/10 | timeout");
  expect(rows[7]).toBe("  #07 | open-clash | 座位3 | 4 | 93/58/14/10 | timeout");

  // 最差三场：候选坐 3 号位的两场（领土分 10，0 分）最差，再取坐 2 号位（14，1 分）里
  // 场次靠前的那一场 #4。
  expect(detailLines(feedback)).toHaveLength(3);
  expect(detailIndexes(feedback)).toEqual([7, 8, 5]);

  // 缩小网格：对差表只铺计划里实际出现的格，不凭空补齐 4 × 2。
  const reduced: TrialPlan = {
    ...gridPlan,
    matchesPerCandidate: 2,
    matches: gridPlan.matches.slice(0, 2),
  };
  const reducedText = renderScoreSourceFeedback(
    gridReadingsOf(reduced, () => [93, 58, 14, 10]),
    reduced,
  );
  expect(cellLines(reducedText).map((line) => line.slice(2, line.indexOf("：")))).toEqual([
    "座位0 / corridor-split",
    "座位0 / open-clash",
  ]);
  expect(matchLines(reducedText)).toHaveLength(2);
});

it("对差表的同格变化按评测给：Δ = 本次评测 − 上一次评测（含方向与符号）", () => {
  const gridPlan = twoMapPlan();
  const current = gridReadingsOf(gridPlan, () => [93, 58, 14, 10]);
  const previous = gridReadingsOf(gridPlan, () => [58, 93, 12, 9]);
  const feedback = renderScoreSourceFeedback(current, gridPlan, previous);
  const cellOf = (seat: number, map: string): string =>
    feedback.split("\n").find((line) => line.startsWith(`  座位${String(seat)} / ${map}：`)) ?? "";

  // 座位0：上一次评测 58 分排第 2（与第一名差 35），本次 93 分排第 1（差 0）→ 积分 +1、分差 −35。
  expect(cellOf(0, "corridor-split")).toContain("平均名次积分 3.00");
  expect(cellOf(0, "corridor-split")).toContain("Δ平均名次积分 +1.00，Δ分差 -35.00");
  // 座位1 反过来：积分 −1、分差 +35（差距扩大）。
  expect(cellOf(1, "open-clash")).toContain("Δ平均名次积分 -1.00，Δ分差 +35.00");
  // 每个格都带变化，不只是其中一格。
  expect(feedback.match(/与上一次评测同一格：Δ平均名次积分 [+-]/g)).toHaveLength(8);

  // 没有上一次评测（第一次回喂）：八格都写「无上一次评测」，全文不出现 Δ。
  const first = renderScoreSourceFeedback(current, gridPlan);
  expect(first.match(/与上一次评测同一格：无上一次评测。/g)).toHaveLength(8);
  expect(first).not.toContain("Δ平均名次积分");
});

it("最差三场顺序确定：先名次积分升序、再领土分升序、最后场次升序（改输入顺序结果不变）", () => {
  const gridPlan = twoMapPlan();
  // 组合 3 的两场（#06/#07）候选都在 3 号位、都是末位 0 分，领土分分别为 10 与 12：于是这
  // 两场的先后只能由**领土分升序**定（10 在前），第三场取自下一个积分档（组合 2，1 分）。
  const readings = gridReadingsOf(gridPlan, (index) =>
    index === 7 ? [93, 58, 14, 12] : [93, 58, 14, 10],
  );
  const forward = renderScoreSourceFeedback(readings, gridPlan);
  expect(detailIndexes(forward)).toEqual([7, 8, 5]);
  // 输入顺序（读数数组的顺序）不影响任何一层：对差表、逐场行、最差三场都逐字相同。
  expect(renderScoreSourceFeedback([...readings].reverse(), gridPlan)).toBe(forward);
  expect(
    renderScoreSourceFeedback(
      [...readings].sort(() => 1),
      gridPlan,
    ),
  ).toBe(forward);
});

it("覆盖缺失单独说明、不补零：缺终局的格不给平均，逐场行与明细都写未知", () => {
  const gridPlan = twoMapPlan();
  const full = gridReadingsOf(gridPlan, () => [93, 58, 14, 10]);
  // 第 0 场（座位0 / corridor-split 的一格）缺终局：其余三局仍进平均，覆盖缺口单独说。
  const partial = full.map((reading) =>
    reading.matchIndex === 0 ? withoutTerminal(reading) : reading,
  );
  const feedback = renderScoreSourceFeedback(partial, gridPlan);
  // 这一格只有 1 局，且那一局缺终局：整格都不可用。
  expect(cellLines(feedback)[0]).toContain("终局未知，未将缺失解释为零");
  expect(matchLines(feedback)[0]).toBe("  #00 | corridor-split | 座位0 | 未知 | 未知 | 未知");
  // 终局未知的场次不进最差三场排序，也不当作零分。
  expect(detailIndexes(feedback)).toEqual([7, 8, 5]);

  // 全部缺终局：每格都写明「终局未知、未将缺失解释为零」，没有任何平均数字。
  const stripped = full.map(withoutTerminal);
  const unknown = renderScoreSourceFeedback(stripped, gridPlan);
  expect(unknown).toContain(
    "覆盖 8/8 场(终局可用 0) · 行动事实完整 0/8;行动事实缺失 8 场（#00 / #01 / #02 / #03 / #04 … 共 8 场）,不完整 0 场——一律不补零",
  );
  for (const cell of cellLines(unknown))
    expect(cell).toContain("终局未知，未将缺失解释为零，不报告平均名次与平均领土分");
  expect(unknown).not.toMatch(/平均名次 \d|平均领土分 \d|分差 \d/);
  expect(unknown.match(/终局成绩未知（缺少有效终局事实），未将缺失解释为零。/g)).toHaveLength(3);

  // 缺行动事实与行动事实不完整照旧如实说明（沿用既有文案的语义）。
  const noActions = renderScoreSourceFeedback(full.map(withoutActions), gridPlan);
  expect(noActions.match(/行动事实缺失，未将缺失解释为零。/g)).toHaveLength(3);
  // 全文不给因果结论与策略建议。
  for (const text of [feedback, unknown, noActions])
    expect(text).not.toMatch(/请检查|建议|应该|坐标|策略诊断|因为|导致/);
});

// ── 陪练池身份与镜像标注（spec：反馈必须写明跟谁打、字节相同）─────────

it("反馈写明陪练池身份：角色、role:slug、装载来源", () => {
  const gridPlan = gridPlanFixture(productionScripts);
  const feedback = renderScoreSourceFeedback(
    gridReadingsOf(gridPlan, () => [93, 58, 14, 10]),
    gridPlan,
  );
  expect(feedback).toContain("陪练池（四份钉死的对手，每场三份在座");
  // 四份身份都要能被读出来（角色、id、来源），不是只写「四个对手」。
  expect(feedback).toContain("  榜首 top:claude-opus-5-5 ← archive:claude-opus-5-5/r1");
  expect(feedback).toContain("  次强 upper:deepseek-v4.1-flash ← archive:deepseek-v4.1-flash/r2");
  expect(feedback).toContain("  次弱 lower:minimax-m3.1-flash ← archive:minimax-m3.1-flash/r3");
  expect(feedback).toContain("  末位 last:glm-5.3-flash ← archive:glm-5.3-flash/r4");
  // 每场只坐三份，所以「轮空」这件事必须说清在哪儿看：逐场的座位表。
  expect(feedback).toContain("轮空哪一份见座位表");
  // 陪练是钉死的冻结存档：同名候选与它不是同一份字节。
  expect(feedback).toContain("同名候选（给这个模型自己生成时）是另一份字节");
});

it("候选与某位陪练字节相同时逐场标注「本场对手与你字节相同」", () => {
  const gridPlan = twoMapPlan();
  const readings = gridReadingsOf(gridPlan, () => [93, 58, 14, 10]);
  // 候选字节 = 夹具里 `lower:gamma` 的摘要（`scripts[2]` 的摘要就是 "3" × 64）。
  const mirrored = fixtureScripts[2]!.scriptSha256;
  const feedback = renderScoreSourceFeedback(readings, gridPlan, undefined, mirrored);
  const marked = matchLines(feedback).filter((line) => line.includes("本场对手与你字节相同"));
  // 四份里每场坐三份：`lower:gamma` 轮空一场组合（两张图），其余六场都在座。
  const playing = gridPlan.matches.filter((match) => match.seats.includes("lower:gamma"));
  expect(playing).toHaveLength(6);
  expect(marked).toHaveLength(playing.length);
  // 表头解释这句话怎么读（镜像局是确定性重演，照跑）。
  expect(feedback).toContain(
    "「本场对手与你字节相同」= 候选编译产物与该场某位对手的脚本摘要相同，镜像局照跑",
  );
  // 字节无从得知（未给候选摘要）就不标注：不拿名字或分数猜（表头那句解释不算逐场标注）。
  expect(
    matchLines(renderScoreSourceFeedback(readings, gridPlan)).some((line) =>
      line.includes("本场对手与你字节相同"),
    ),
  ).toBe(false);
});

/** 一场的行动事实（与执行器写出的形状同构：seed / 座位按计划给）。 */
const actionFactsAt = (each: TrialPlanMatch, complete = true): TrialActionFacts =>
  ({
    ...completeActionReading().actionFacts,
    version: 1,
    scriptSha256: candidateHash,
    seed: each.seed,
    seat: each.candidateSeat,
    complete,
    observedTicks: complete ? 5 : 3,
    missingTicks: complete ? 0 : 2,
  }) as TrialActionFacts;

it("行动事实覆盖按全网格声明：完整/缺失/不完整的场数与被点名的场次，不只最差三场", () => {
  const gridPlan = twoMapPlan();
  const base = gridReadingsOf(gridPlan, () => [93, 58, 14, 10]);
  // #02 / #07 没有行动事实、#05 行动事实不完整，其余 5 场完整。#07 同时落在最差三场里：
  // 「缺口清单」是**全网格**的，#02 不在最差三场里也照旧被点名。
  const readings = base.map((reading) => {
    const each = gridPlan.matches[reading.matchIndex]!;
    if (reading.matchIndex === 2 || reading.matchIndex === 7) return reading;
    return { ...reading, actionFacts: actionFactsAt(each, reading.matchIndex !== 5) };
  });
  const feedback = renderScoreSourceFeedback(readings, gridPlan);
  expect(feedback).toContain(
    "覆盖 8/8 场 · 行动事实完整 5/8;行动事实缺失 2 场（#02 / #07）,不完整 1 场（#05）——一律不补零",
  );
  // 被点名的缺口不在最差三场里（#04/#05/#06），所以这不是「只说了最差三场」。
  expect(detailIndexes(feedback)).toEqual([7, 8, 5]);
  // 缺失与不完整仍然照旧单独说明，不补零、不写成 0。
  expect(feedback).toContain("行动事实缺失，未将缺失解释为零。");

  // 缺口多时写数量 + 前几个：列表再长也不把反馈撑爆（体积上限另有用例）。
  const manyMissing = base.map((reading) =>
    reading.matchIndex < 2
      ? reading
      : { ...reading, actionFacts: actionFactsAt(gridPlan.matches[reading.matchIndex]!) },
  );
  expect(renderScoreSourceFeedback(manyMissing, gridPlan)).toContain(
    "覆盖 8/8 场 · 行动事实完整 6/8;行动事实缺失 2 场（#00 / #01）,不完整 0 场——一律不补零",
  );
});

/** 生产口径的四份陪练身份：role 限定的 slug 比夹具长，量体积要用接近真实的字串。 */
const productionScripts: readonly TrialPlanScript[] = [
  {
    role: "top",
    id: "top:claude-opus-5-5",
    source: "archive:claude-opus-5-5/r1",
    scriptSha256: "1".repeat(64),
  },
  {
    role: "upper",
    id: "upper:deepseek-v4.1-flash",
    source: "archive:deepseek-v4.1-flash/r2",
    scriptSha256: "2".repeat(64),
  },
  {
    role: "lower",
    id: "lower:minimax-m3.1-flash",
    source: "archive:minimax-m3.1-flash/r3",
    scriptSha256: "3".repeat(64),
  },
  {
    role: "last",
    id: "last:glm-5.3-flash",
    source: "archive:glm-5.3-flash/r4",
    scriptSha256: "4".repeat(64),
  },
];

/** 整张网格反馈的体积上限：8 行逐场 + 两格对差表 + 三场明细，按现有格式约 3 千字符。 */
const FEEDBACK_CHAR_LIMIT = 9_000;

it("体积守上限：整张网格的反馈不超过 9 000 字符", () => {
  const gridPlan = gridPlanFixture(productionScripts);
  const readings = gridReadingsOf(gridPlan, () => [93, 58, 14, 10]);
  const first = renderScoreSourceFeedback(readings, gridPlan);
  // 带上一次评测对照的第二次回喂是对差表最长的一版（八格都要写 Δ），所以上限按它守。
  const second = renderScoreSourceFeedback(readings, gridPlan, readings);
  // 最坏一版：候选字节恰好等于其中一份陪练（24 场逐行多一句镜像标注）。
  const mirrored = renderScoreSourceFeedback(
    readings,
    gridPlan,
    readings,
    productionScripts[0]!.scriptSha256,
  );
  expect(first.length).toBeLessThanOrEqual(FEEDBACK_CHAR_LIMIT);
  expect(second.length).toBeLessThanOrEqual(FEEDBACK_CHAR_LIMIT);
  expect(mirrored.length).toBeLessThanOrEqual(FEEDBACK_CHAR_LIMIT);
  // 下界只防夹具退化成空文本：真跑出来的长度记在提交正文。
  expect(second.length).toBeGreaterThan(first.length);
  expect(mirrored.length).toBeGreaterThan(second.length);
  expect(first.length).toBeGreaterThan(1_000);
});

// ── 用真实历史归档的观测重建一份反馈（人工核对用；CI 没有 archive/ 时整条跳过）──

/** v1 计划（三场单图、候选 0 号位、三份基准）：历史归档的观测按它读。 */
const v1ArchivePlan = (): TrialPlan => ({
  version: 1,
  ruleset: "v2",
  rulesetSha256: "9".repeat(64),
  sandboxRuntimeHash: "8".repeat(64),
  scripts: TRIAL_BENCHMARK_IDS.map((id) => ({
    id,
    role: "benchmark" as const,
    source: `benchmark:${id}`,
    scriptSha256: "f".repeat(64),
  })),
  maps: [{ name: "corridor-split", sha256: "a".repeat(64) }],
  matchesPerCandidate: 3,
  matches: [101, 202, 303].map((seed, matchIndex) => ({
    matchIndex,
    seed,
    seats: [...TRIAL_PLAYER_IDS] as unknown as [string, string, string, string],
    candidateSeat: 0 as const,
    map: "corridor-split",
    mapSha256: "a".repeat(64),
  })),
  planSha256: "0".repeat(64),
});

/**
 * 归档里候选末位的那一份观测（2026-10-13 三场、四方终局齐、行动事实完整）。
 *
 * 读的是入库副本：`packages/runner/src/fixtures/archive/v1-observed-minimax/` 把
 * `archive/minimax-m3.1-flash/observed-2026-10-13T13-48-45-729Z.jsonl` 逐字节抄了一份，并保住
 * `<slug>/observed-<runId>.jsonl` 这个与 `<runId>/` 同级的位置。`archive/` 不入库，按它守卫
 * 只会让这一例在干净克隆上沉默地 skip——而「`readTrialObservations` 读得动真档形状」正是它证的事。
 *
 * 为什么不裁行内字段：`readTrialObservations` 对每一行做闭合字段与计数自洽校验，把观测裁成
 * 只留被断言用到的字段，等于把被测的「读得动」换成「读得动我造的形状」。
 */
const archiveObservations = fileURLToPath(
  new URL(
    "../../runner/src/fixtures/archive/v1-observed-minimax/archive/minimax-m3.1-flash/observed-2026-10-13T13-48-45-729Z.jsonl",
    import.meta.url,
  ),
);

it("历史归档的观测（入库副本）重建三层反馈：事实可读、无多出来的解读", () => {
  const planOfArchive = v1ArchivePlan();
  const first = JSON.parse(readFileSync(archiveObservations, "utf8").split("\n")[0] ?? "{}") as {
    actionFacts?: { scriptSha256?: string };
  };
  const readings = readTrialObservations(
    archiveObservations,
    first.actionFacts?.scriptSha256 ?? "",
    planOfArchive,
  );
  expect(readings).toHaveLength(3);
  const feedback = renderScoreSourceFeedback(readings ?? [], planOfArchive);

  expect(feedback).toContain(SECTION_DIFF);
  expect(feedback).toContain(SECTION_MATCHES);
  expect(feedback).toContain(SECTION_WORST);
  // v1 三场是同一格（座位0 / corridor-split）：候选末位、与第一名差 58。
  expect(cellLines(feedback)).toEqual([
    expect.stringContaining(
      "座位0 / corridor-split：3 局，平均名次 4.00，平均名次积分 0.00，平均领土分 0.00（第一名 58.00，分差 58.00），末位 3 局",
    ),
  ]);
  expect(matchLines(feedback)[0]).toBe("  #00 | corridor-split | 座位0 | 4 | 0/58/0/4 | timeout");
  expect(detailLines(feedback)).toHaveLength(3);
  expect(feedback).toContain("终局事实：seed=101，已执行 tick=600，结束原因=timeout");
  expect(feedback).not.toMatch(/请检查|建议|应该|坐标|策略诊断/);
});

// ── 头条：Σ 名次积分 / 均分 / 「第 N 次」 ───────────────────────────────────────
//
// 这一块的判据是**口径**而不是算术细节：Σ 只累加终局可用的场次（缺失不补零），而均分的
// **分母恒为计划场数**——它与档案里的 `TrialGridScore.averagePoints` 必须是同一个数，
// 否则模型读到的「我的分数」和最终成绩不是一件事。一场都不可用时只报「未知」，不写成 0 分。

it("头条：Σ 只累加终局可用场次，均分的分母是计划场数（与档案同源）", () => {
  const gridPlan = twoMapPlan();
  // 网格按组合轮换候选座位，所以 93 分居首的那一方不总是候选：整张 8 场下来均分 1.50。
  const full = gridReadingsOf(gridPlan, () => [93, 58, 14, 10]);
  const whole = scoreHeadlineOf(full, gridPlan);
  expect(whole.knownMatches).toBe(8);
  expect(whole.countedMatches).toBe(gridPlan.matches.length);
  expect(whole.totalPoints).toBe(12);
  expect(whole.averagePoints).toBe(1.5);
  // 数学自洽：均分 = 总分 / 分母。
  expect(whole.averagePoints * whole.countedMatches).toBe(whole.totalPoints);

  // 缺 4 场：分母**不变**（仍是 8 —— 那就是档案里的那个数），「终局可用几场」单独记一格。
  const partial = scoreHeadlineOf(full.slice(0, 4), gridPlan);
  expect(partial.knownMatches).toBe(4);
  expect(partial.countedMatches).toBe(gridPlan.matches.length);
  expect(partial.countedMatches * partial.averagePoints).toBe(partial.totalPoints);
  // 分母恒等于计划场数：缩分母这件事在这里就写不出来（缺场时均分因此**变低**，不是变好看）。
  expect(partial.averagePoints).toBeLessThan(whole.averagePoints);
});

it("头条文案紧凑：总分 / 均分与分母 / 第 N 次三格；缺场时把「终局可用几场」并进括号", () => {
  const gridPlan = twoMapPlan();
  const full = gridReadingsOf(gridPlan, () => [93, 58, 14, 10]);
  expect(renderScoreHeadline(full, gridPlan, 2, 3)).toBe("总分 12 (均 1.50/8场) 第 2/3 次");
  // 缺 4 场：分母仍是 8（与档案同源），缺的那几场并进同一个括号——两个事实都要在，
  // 而缩分母不许隐形。
  const partial = renderScoreHeadline(full.slice(0, 4), gridPlan, 2, 3);
  expect(partial).toContain("均 1.25/8场");
  expect(partial).not.toContain("均 1.25/4场");
  expect(partial).toContain("终局可用 4 场");
  // 终局全缺：不补零、不给一个"0 分"的假成绩，而且那句「不将缺失解释为零」逐字留着。
  const noTerminal = full.map(withoutTerminal);
  expect(renderScoreHeadline(noTerminal, gridPlan, 1, 3)).toContain("总分未知");
  expect(renderScoreHeadline(noTerminal, gridPlan, 1, 3)).toContain("未将缺失解释为零");
  expect(renderScoreHeadline(noTerminal, gridPlan, 1, 3)).toContain("第 1/3 次");
});

it("总分的写法:整数原样、半数一位(`47.5` 不是 `47.50`),均分才是两位", () => {
  // 总分是「Σ 每场名次积分」,场数与单场分值都固定,所以它只可能是整数或 x.5——两位小数在这一
  // 格里没有信息量。头注一直这么写,而实现曾经是 `toFixed(2)`,于是 47.5 印成 47.50。
  const gridPlan = twoMapPlan();
  const full = gridReadingsOf(gridPlan, () => [93, 58, 14, 10]);
  // 整张网格下来均分 1.5,总分 12(整数)。
  expect(renderScoreHeadline(full, gridPlan, 1, 3)).toContain("总分 12 (");
  // 四方全并列的那一场:每方 1.5 分(区间均分),所以那一场的 Σ 就是 1.5 —— 半数,
  // 印 `1.5` 而不是 `1.50`。
  const first = gridPlan.matches[0]!;
  const tied: TrialObservationLine[] = [
    {
      matchIndex: first.matchIndex,
      delivered: 0,
      captures: 0,
      noScoreSource: true,
      terminalSummary: terminalSummaryFixture(first.seed, "timeout", first.seats),
    },
  ];
  expect(scoreHeadlineOf(tied, gridPlan).totalPoints).toBe(1.5);
  const half = renderScoreHeadline(tied, gridPlan, 1, 3);
  expect(half).toContain("总分 1.5 (");
  expect(half).not.toContain("1.50 (");
  // 均分仍走两位小数:它才是 `1.4583` 那一种,不是半数能表达的(1.5 / 8 = 0.1875 → 0.19)。
  expect(half).toContain("均 0.19/8场");
});

it("导航行是简短的一行:落在哪个文件、文件里只剩哪一节、怎么取到它", () => {
  const nav = renderObservationsNav("/workspace/.observations/2.md");
  expect(nav).toContain("/workspace/.observations/2.md");
  // 回执已经含对差表与逐场一行，所以文件里只剩第三节与尾注——导航必须说这件事（说反了
  // 模型就会去找一节已经不在文件里的东西）。
  expect(nav).toContain(SECTION_WORST);
  expect(nav).toContain("尾注");
  expect(nav).toContain("grep -n");
  expect(nav).toContain("sed -n");
  // 它是**简短**的一行:旧导航把 `sed -n '/^二、/,/^三、/p'` 整句写进常驻上下文，
  // 而每一轮都要重付。体量守一条上限（含路径与两条命令）。
  expect(nav.length).toBeLessThan(160);
  expect(nav).not.toContain("完整观测");
});

it("回执范围声明说的是真的:回执含对差表与逐场一行，文件只剩最差三场", () => {
  const scope = renderReceiptScope();
  // 三样**真的在**回执里的东西必须被点名。
  expect(scope).toContain("总分");
  expect(scope).toContain(SECTION_DIFF);
  expect(scope).toContain(SECTION_MATCHES);
  // 而文件那一侧的账也要说对:只剩第三节。
  expect(scope).toContain(SECTION_WORST);
  // 反证:不许再说「逐场一行在文件里」——那句在逐场一行进了回执之后就是假话。
  expect(scope).not.toContain("二、逐场一行与三、最差三场是逐局明细");
});

/**
 * 「峰值 → 终局（丢掉 X）」那一格是**守不住**的唯一现身读法：淘汰时点位全部回归中立，
 * 只看终局时「一个点没占到」与「占到又丢光」都是 0。所以这一格必须有断言，
 * 否则改坏了没人发现——它读错了，模型就会把「没动过」当成「动过但守不住」，或反过来。
 */
it("回执报「峰值领土 → 终局（丢掉）」，让「占到又丢光」与「没占到」分开", () => {
  // 候选中期握 3 个基地 5 个资源(4×3+5=17 分),终局全部归零:典型的「占到又丢光」。
  const terminalSummary = summaryFixture();
  const reading = {
    ...completeActionReading(),
    terminalSummary,
    territoryPeak: {
      bases: 4,
      resources: 6,
      baseGain: 3,
      resourceGain: 5,
      units: 2,
      territoryScore: 17,
      tick: 40,
    },
  };
  const path = join(actionScratch, "peak-lost.jsonl");
  writeFileSync(path, JSON.stringify(reading) + "\n");
  const readings = readTrialObservations(path, candidateHash, plan);
  const summary = renderScoreSourceSummary(readings ?? [], plan);
  // fixture 的候选终局领土分是 6(四方并列),峰值 17 → 丢掉 11。
  expect(summary).toContain("峰值领土 17.00 → 终局 6.00");
  expect(summary).toContain("丢掉 11.00");
  // 净增那一栏必须同时在场:丢掉 >0 且净增 >0 才是「占到过」,光看丢掉分不出这两种失败。
  expect(summary).toContain("峰值净增");
});

it("没有峰值栏的旧读数明说缺席，不把缺失写成 0 或「丢掉 0」", () => {
  const reading = { ...completeActionReading(), terminalSummary: summaryFixture() };
  const path = join(actionScratch, "peak-absent.jsonl");
  writeFileSync(path, JSON.stringify(reading) + "\n");
  const readings = readTrialObservations(path, candidateHash, plan);
  const summary = renderScoreSourceSummary(readings ?? [], plan);
  // 不许编一个「丢掉 0」——那会把「没采到」说成「守住了」。
  expect(summary).toContain("没有峰值栏");
  expect(summary).not.toContain("丢掉 0.00");
});

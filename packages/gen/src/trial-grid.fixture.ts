/**
 * 假试跑用的**跑满整张网格**夹具（`TrialProbe` 的一种实现，只给测试与 gate 用）。
 *
 * ── 为什么单测需要它 ──
 *
 * 一次 `evaluate` 的判据里有一半是**网格的形状**：计划场数齐不齐、观测行归不归这份产物、旁挂的
 * `.grid.json` 说的是不是这张计划。用「跑一个真子进程」验这些，单测就从毫秒级变成分钟级；用
 * 「什么都不写」验，验的又不是那条路径。所以这里造一份**形状真实**的网格：满网格的观测（每行带
 * 终局事实与行动事实）、一份与计划逐字同源的 `.grid.json`、产物摘要按本次编译产物现算。
 *
 * ── 它不猜计划 ──
 *
 * 计划由调用方给（服务把它交给探针，见 `TrialProbe.plan`）：假网格必须与**本次会话那张计划**
 * 同源，否则 `readTrialObservations` 第一行就会拒——那说明夹具与生产路径对不上，正是它该报的。
 *
 * 分数按夹具的终局事实算：四方并列第一 → 每场 1.5 分，整张网格平均 1.5。它不是「真的跑出来的
 * 分数」（算术真源在 runner 的 `trial-score.ts`），只是形状合法的一份读数。
 */

import { readFileSync, writeFileSync } from "node:fs";

import {
  ACTION_API_NAMES,
  ACTION_ERROR_CODES,
  TRIAL_GRID_SUMMARY_VERSION,
  type TrialGridScore,
  type TrialObservationLine,
  type TrialPlan,
  type TrialTerminalSummary,
} from "@model-war/schema";

import { sha256Hex } from "./archive.js";
import type { CandidateMatchFacts } from "./pass-mark.js";
import { CANDIDATE_SURVIVAL_FLOOR_TICKS, candidateMatchFactsOf } from "./pass-mark.js";
import { terminalSummaryFixture } from "./terminal-summary.fixture.js";
import { gridSummaryPathOf } from "./trial-grid.js";
import { gridPlanFixture } from "./trial-plan.fixture.js";
import type { TrialProbe } from "./trial.js";

/** 夹具网格的分数：夹具的终局事实是「四方并列第一」，每场 1.5 分。 */
export const FIXTURE_AVERAGE_POINTS = 1.5;

/**
 * 夹具一局的 tick 数，也是候选的存活窗口。
 *
 * 它必须**撑过及格线的下限**（`CANDIDATE_SURVIVAL_FLOOR_TICKS`），否则夹具本身就成了一份
 * 「全部超短局」的候选，每个走默认参数的用例都会在及格线那一层被拒。写成「下限 + 64」而不是
 * 字面量：阈值重定之后夹具自动跟着走，不会反过来把阈值钉住。
 */
const FIXTURE_MATCH_TICKS = CANDIDATE_SURVIVAL_FLOOR_TICKS + 64;

/**
 * 夹具一格的**及格线画像**：默认是「合格候选」（造过兵、打过仗、活过下限、名次前列）。
 *
 * 四个数一改，观测行与终局事实一起跟着变，所以用例只需要声明「这一格该长什么样」，
 * 不必自己拼一份 JSONL。
 */
export type FixtureCandidateProfile = {
  /** 候选的存活窗口（同时是这一局的 tick）。低于及格线下限就是「秒崩」那一格。 */
  readonly survivalTicks?: number;
  /** 整局 `attack` 调用次数。 */
  readonly attackCalls?: number;
  /** 产线订单里造过的战斗单位数（计在 melee 上；worker 恒 8）。 */
  readonly producedCombat?: number;
  /** 四方终局仍存活的战斗单位数（计在 melee 上）。 */
  readonly survivingCombat?: number;
  /** 整局真正采到手的资源量（同时是 `harvest` 的调用次数）。低于及格线那一条的下限就是「经济没转」。 */
  readonly harvested?: number;
};

const survivalTicksOf = (profile: FixtureCandidateProfile): number =>
  profile.survivalTicks ?? FIXTURE_MATCH_TICKS;

const zeroCalls = () =>
  Object.fromEntries(ACTION_API_NAMES.map((name) => [name, 0])) as Record<
    (typeof ACTION_API_NAMES)[number],
    number
  >;

const zeroErrors = () =>
  Object.fromEntries(
    ACTION_API_NAMES.map((name) => [
      name,
      Object.fromEntries(ACTION_ERROR_CODES.map((code) => [code, 0])),
    ]),
  ) as Record<
    (typeof ACTION_API_NAMES)[number],
    Record<(typeof ACTION_ERROR_CODES)[number], number>
  >;

/**
 * 夹具里那一场的行动事实：完整、零错误，数值跟着画像走。
 *
 * 写 v2（带按兵种分解的 `productionOrders`）而不是 v1：及格线里「零军队」那一条只认产线分解，
 * 写 v1 就等于把那条判据在夹具上永远关掉。`productionOrdersStarted` 与分解逐项同源。
 */
const fixtureActionFacts = (
  scriptSha256: string,
  seed: number,
  seat: 0 | 1 | 2 | 3,
  profile: FixtureCandidateProfile,
) => {
  const productionOrders = {
    worker: 8,
    melee: profile.producedCombat ?? 2,
    ranged: 0,
    cavalry: 0,
  };
  const produced = productionOrders.worker + productionOrders.melee;
  return {
    version: 2 as const,
    scriptSha256,
    seed,
    seat,
    complete: true,
    observedTicks: survivalTicksOf(profile),
    missingTicks: 0,
    calls: {
      ...zeroCalls(),
      moveTo: 40,
      attack: profile.attackCalls ?? 12,
      harvest: profile.harvested ?? 60,
      transfer: 2,
      spawnUnit: produced,
    },
    errors: zeroErrors(),
    effects: {
      movedSteps: 40,
      harvestedAmount: profile.harvested ?? 60,
      deliveredAmount: profile.harvested ?? 60,
      productionOrdersStarted: produced,
      captureEvents: 0,
    },
    productionOrders,
  };
};

/**
 * 夹具那一局的终局事实：四方同形、并列第一（所以总分仍是 `FIXTURE_AVERAGE_POINTS × 场数`）。
 *
 * 存活单位与造价、单位分、领土分、名次积分必须互相自洽（`parseTrialTerminalSummary` 会复算），
 * 所以这里不手写那几个派生数，而是照终局摘要的公式算一遍。
 */
const fixtureTerminalSummary = (
  seed: number,
  seats: TrialPlan["matches"][number]["seats"],
  profile: FixtureCandidateProfile,
): TrialTerminalSummary => {
  const base = terminalSummaryFixture(seed, "timeout", seats);
  const survivingUnits = { worker: 2, melee: profile.survivingCombat ?? 1, ranged: 0, cavalry: 0 };
  const survivingUnitCost =
    survivingUnits.worker * base.unitCosts.worker +
    survivingUnits.melee * base.unitCosts.melee +
    survivingUnits.ranged * base.unitCosts.ranged +
    survivingUnits.cavalry * base.unitCosts.cavalry;
  const score = {
    bases: base.weights.baseScore,
    resources: base.weights.resourceScore,
    units: Math.floor(survivingUnitCost / base.weights.unitCostDivisor),
  };
  const territoryScore = score.bases + score.resources + score.units;
  const player = (seat: 0 | 1 | 2 | 3, id: string) => ({
    seat,
    player: id,
    controlledBases: 1,
    controlledResources: 1,
    survivingUnits,
    survivingUnitCost,
    score,
    territoryScore,
    rank: 1,
    rankPoints: 1.5,
    alive: true,
    eliminatedAtTick: null as number | null,
  });
  return {
    ...base,
    tick: survivalTicksOf(profile),
    players: [
      player(0, seats[0]),
      player(1, seats[1]),
      player(2, seats[2]),
      player(3, seats[3]),
    ] as const,
  };
};

/** 一份夹具网格的观测行：计划前 `count` 场各一行，其余场次缺席（= 缺场那条路径）。 */
export const fixtureReadings = (
  plan: TrialPlan,
  scriptSha256: string,
  count: number = plan.matches.length,
  profile: FixtureCandidateProfile = {},
): readonly TrialObservationLine[] =>
  plan.matches.slice(0, count).map((match) => ({
    matchIndex: match.matchIndex,
    // 交付量跟采集量走：真实观测里这两栏几乎总是相等（盘上 1264 行只有 1 行差 20，是两套结算口径的边界），
    // 所以夹具不能一边写「采了 60」一边写「交付 0」——那是造一行现实中不存在的读数。
    delivered: profile.harvested ?? 60,
    captures: 0,
    noScoreSource: (profile.harvested ?? 60) === 0,
    actionFacts: fixtureActionFacts(scriptSha256, match.seed, match.candidateSeat, profile),
    terminalSummary: fixtureTerminalSummary(match.seed, match.seats, profile),
  }));

/**
 * 按画像直接造出「及格线要读的逐场事实」，不经落盘。
 *
 * 注入式评分接缝（`evaluateScoring`）不走观测文件，但它在生产路径上同样要交代一格事实；
 * 用例拿它声明「这些候选是合格的」。它与 `fixtureReadings` **同源**（后者现造行，
 * `candidateMatchFactsOf` 再投影），所以两边的数不会各说一套。
 */
export const fixtureCandidateFacts = (
  count: number = gridPlanFixture().matches.length,
  profile: FixtureCandidateProfile = {},
): readonly CandidateMatchFacts[] => {
  const plan = gridPlanFixture();
  return candidateMatchFactsOf(fixtureReadings(plan, "0".repeat(64), count, profile), plan);
};

/** 一整张网格的观测文本（一行一场，JSONL）。 */
export const fixtureObservationsText = (
  plan: TrialPlan,
  scriptSha256: string,
  count?: number,
  profile?: FixtureCandidateProfile,
): string =>
  fixtureReadings(plan, scriptSha256, count, profile)
    .map((reading) => `${JSON.stringify(reading)}\n`)
    .join("");

/** 一份与计划逐字同源的网格汇总（`.grid.json` 的形状）。 */
export const fixtureGridSummary = (
  plan: TrialPlan,
  scriptSha256: string,
  score?: TrialGridScore,
) => ({
  version: TRIAL_GRID_SUMMARY_VERSION,
  plan,
  scriptSha256,
  score: score ?? {
    totalPoints: plan.matchesPerCandidate * FIXTURE_AVERAGE_POINTS,
    averagePoints: FIXTURE_AVERAGE_POINTS,
    countedMatches: plan.matchesPerCandidate,
  },
  matches: plan.matches.map((match) => ({
    matchIndex: match.matchIndex,
    seed: match.seed,
    candidateSeat: match.candidateSeat,
    map: match.map,
    mapSha256: match.mapSha256,
  })),
});

/** 假试跑的入参；`score` 只影响 `.grid.json`（候选条目里的成绩就来自它）。 */
export type CompleteGridTrialOptions = {
  /** 计划；缺省用 `gridPlanFixture()`（与服务交过来的那份同源时更好，见文件头注）。 */
  readonly plan?: TrialPlan;
  /** 试跑结论：`false` = 预算触限（拦下）。缺省通过。 */
  readonly passed?: boolean;
  /** 试跑 stdout 的首行会成为 stdout 上的判定行（拦下时是原因）。 */
  readonly stdout?: string;
  /** 写几行观测：少于计划场数就是「缺场」。缺省写满。 */
  readonly matches?: number;
  /** 完全不写观测与汇总（试跑入口没落盘那条路径）。 */
  readonly writeEvidence?: boolean;
  /**
   * `.grid.json` 里的成绩；缺省按夹具的终局事实给。给**序列**时按调用序号取（超出取最后一项）：
   * 会话里的候选分数可以不单调（先高后低），而「冻结哪一版」正是按分数选的。
   */
  readonly score?: TrialGridScore | readonly TrialGridScore[];
  /**
   * 观测行里的及格线画像；缺省是「合格候选」。给**序列**时与 `score` 同一条规矩（按调用序号取）：
   * 会话里先差后好的候选应当能被及格线拦住、再由后一个好候选拿到冻结资格。
   */
  readonly profile?: FixtureCandidateProfile | readonly FixtureCandidateProfile[];
  /** 记下每次调用（用例据此断言「试跑真的被调了几次」）。 */
  readonly calls?: Array<{ readonly artifactPath: string; readonly observationsPath: string }>;
};

/**
 * 造一个「跑满整张网格」的假试跑探针。
 *
 * 它会：按调用方给的产物现算摘要 → 把观测与汇总写进 `observationsPath`（与真入口同一约定）
 * → 回一个结论。判据全在消费端（服务与 pipeline），这里只造形状。
 */
export const completeGridTrial = (options: CompleteGridTrialOptions = {}): TrialProbe => {
  /** 本会话第几次试跑（0 起）；`score` / `profile` 给序列时按它取。 */
  let call = 0;
  return (request) => {
    const plan = options.plan ?? request.plan ?? gridPlanFixture();
    const scriptSha256 = sha256Hex(readFileSync(request.artifactPath));
    options.calls?.push({
      artifactPath: request.artifactPath,
      observationsPath: request.observationsPath,
    });
    const score = Array.isArray(options.score)
      ? options.score[Math.min(call, options.score.length - 1)]
      : options.score;
    const profile = Array.isArray(options.profile)
      ? options.profile[Math.min(call, options.profile.length - 1)]
      : options.profile;
    call += 1;
    if (options.writeEvidence !== false) {
      writeFileSync(
        request.observationsPath,
        fixtureObservationsText(plan, scriptSha256, options.matches, profile),
        "utf8",
      );
      writeFileSync(
        gridSummaryPathOf(request.observationsPath),
        `${JSON.stringify(fixtureGridSummary(plan, scriptSha256, score))}\n`,
        "utf8",
      );
    }
    return {
      passed: options.passed ?? true,
      stdout: options.stdout ?? `试跑通过：${String(plan.matches.length)} 场无未捕获异常。\n`,
    };
  };
};

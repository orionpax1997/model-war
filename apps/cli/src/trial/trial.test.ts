/**
 * 冻结期试跑的纯判定与反馈文案（不经引擎、不起 VM）。
 *
 * 断言对象只有对外可观察的东西：给定一组已记录的触限，verdict 给出过/拦、反馈文本里有没有
 * "第几场、第几 tick 崩的"，以及**预算触限只留痕不拦**（超限不判负，试跑不该因此拒收）。
 * 真沙箱那一侧（触限怎么被记录下来）由 `match-run` 经真实 `runMatch` + 桩执行器覆盖，
 * 入口脚本（真 VM 跑三场）由手工冒烟与 `gen-cli` e2e 覆盖。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { buildTrialPlan, type BuildTrialPlanInput } from "@model-war/runner";
import {
  PROBE_CALL_LIMIT,
  PROBE_MATCH_LIMIT,
  PROBE_NEAR_LIMIT_RATIO,
  PROBE_TRIP_EVIDENCE_MISSED,
  PROBE_TRIP_EVIDENCE_TOTAL,
  TRIAL_CANDIDATE_ID,
  TRIAL_GRID_MAP_NAMES,
  TRIAL_GRID_SEED_BASE,
  TRIAL_MATCHES_PER_CANDIDATE,
} from "@model-war/schema";

import {
  candidateSeatOfPlan,
  probeQuotaOf,
  probeReportOf,
  renderBudgetTripObservations,
  renderScoreSourceObservation,
  renderTrialFeedback,
  verdictOfTrips,
  type RecordedTrip,
} from "./trial.js";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

/** 网格计划的构造事实（摘要取固定假值：判定与文案不需要真字节）。 */
const facts: BuildTrialPlanInput = {
  ruleset: "v2",
  rulesetSha256: "9".repeat(64),
  sandboxRuntimeHash: "8".repeat(64),
  scripts: [
    { role: "top", id: "top:alpha", source: "archive:alpha/r1", scriptSha256: "1".repeat(64) },
    { role: "upper", id: "upper:beta", source: "archive:beta/r2", scriptSha256: "2".repeat(64) },
    { role: "lower", id: "lower:gamma", source: "archive:gamma/r3", scriptSha256: "3".repeat(64) },
    { role: "last", id: "last:delta", source: "archive:delta/r4", scriptSha256: "4".repeat(64) },
  ],
  maps: [
    { name: TRIAL_GRID_MAP_NAMES[0], sha256: "f".repeat(64) },
    { name: TRIAL_GRID_MAP_NAMES[1], sha256: "e".repeat(64) },
    { name: TRIAL_GRID_MAP_NAMES[2], sha256: "c".repeat(64) },
  ],
};
const plan = buildTrialPlan(facts);
/** 候选座位由计划给（组合 i 让候选坐座位 i），判定按它收窄。 */
const candidateSeatOf = (matchIndex: number): 0 | 1 | 2 | 3 =>
  plan.matches[matchIndex]?.candidateSeat ?? 0;

const trip = (
  partial: Partial<RecordedTrip> & { readonly track: RecordedTrip["track"] },
): RecordedTrip => ({
  matchIndex: 0,
  tick: 10,
  seat: 0,
  value: 812,
  limit: 800,
  ...partial,
});

it("网格计划：满场、每格一个种子、三张图、四份角色限定陪练、候选四座位各三次", () => {
  expect(plan.matches).toHaveLength(TRIAL_MATCHES_PER_CANDIDATE);
  expect(plan.matches.map((match) => match.seed)).toEqual(
    Array.from({ length: TRIAL_MATCHES_PER_CANDIDATE }, (_, index) => TRIAL_GRID_SEED_BASE + index),
  );
  expect(new Set(plan.matches.map((match) => match.seed)).size).toBe(TRIAL_MATCHES_PER_CANDIDATE);
  expect(plan.maps.map((map) => map.name)).toEqual([...TRIAL_GRID_MAP_NAMES]);
  expect(plan.scripts.map((script) => script.id)).toEqual([
    "top:alpha",
    "upper:beta",
    "lower:gamma",
    "last:delta",
  ]);
  // 候选在四个座位各三次（每个组合三张图），不是各一次。
  const seatCounts = new Map<number, number>();
  for (const match of plan.matches)
    seatCounts.set(match.candidateSeat, (seatCounts.get(match.candidateSeat) ?? 0) + 1);
  expect([...seatCounts.keys()].sort((left, right) => left - right)).toEqual([0, 1, 2, 3]);
  expect([...seatCounts.values()]).toEqual([3, 3, 3, 3]);
  for (const match of plan.matches) {
    expect(match.seats[match.candidateSeat]).toBe(TRIAL_CANDIDATE_ID);
    expect(TRIAL_GRID_MAP_NAMES).toContain(match.map);
  }
});

it("对手登记漂移断言：基准脚本与两张图的字节都在安装面上", () => {
  // 基准仍是行为对照（选拔与回归在用）；网格的两张图必须在 maps/ 下。
  for (const name of ["corridor-split", "open-clash"]) {
    expect(existsSync(join(repoRoot, "maps", `${name}.json`)), name).toBe(true);
  }
});

it("无触限 → 通过，反馈写明场数、地图与种子（05 会重写渲染，这里只钉事实来源）", () => {
  const verdict = verdictOfTrips([]);
  expect(verdict.passed).toBe(true);
  const feedback = renderTrialFeedback(verdict, plan);
  expect(feedback).toContain("试跑通过");
  expect(feedback).toContain(`${String(TRIAL_MATCHES_PER_CANDIDATE)} 场`);
  expect(feedback).toContain(TRIAL_GRID_MAP_NAMES[0]);
  expect(feedback).toContain(TRIAL_GRID_MAP_NAMES[1]);
  expect(feedback).toContain(String(TRIAL_GRID_SEED_BASE));
  expect(feedback).toContain(String(TRIAL_GRID_SEED_BASE + TRIAL_MATCHES_PER_CANDIDATE - 1));
});

it("候选座预算触限(事件 / API / 内存)→ 不拦:超限不判负,试跑不该拒收", () => {
  // 新规则下超预算只作废那一 tick 的意图（`rules.md` §8）。试跑若照旧零容忍，新规则在试跑
  // 阶段就被旧判据拦死——所以这三条轨一次都不许把 verdict 翻成 false。
  const verdict = verdictOfTrips(
    [
      trip({ matchIndex: 1, tick: 42, track: "eventTickLimit", value: 55000, limit: 50000 }),
      trip({ matchIndex: 2, tick: 118, track: "apiCallTickLimit", value: 812, limit: 800 }),
      trip({ matchIndex: 3, tick: 9, track: "memoryTickCeiling", value: 600000, limit: 524288 }),
    ],
    candidateSeatOf,
  );
  expect(verdict.passed, "预算触限不该打回候选").toBe(true);
});

it("预算触限的留痕:写明第几场、第几 tick、哪项预算、读数/上限,并注明不判负", () => {
  // 「只记录」不是「不记录」：这三行是「这一版在哪一场超了多少」的唯一出处。
  const lines = renderBudgetTripObservations([
    trip({ matchIndex: 1, tick: 42, track: "eventTickLimit", value: 55000, limit: 50000 }),
    trip({ matchIndex: 2, tick: 118, track: "apiCallTickLimit", value: 812, limit: 800 }),
  ]);
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain("第 2 场");
  expect(lines[0]).toContain("第 42 tick");
  expect(lines[0]).toContain("控制流事件计数");
  expect(lines[0]).toContain("55000");
  expect(lines[0]).toContain("50000");
  expect(lines[0]).toContain("不拦");
  expect(lines[1]).toContain("API 调用计数");
  // 空输入给空数组（不是一条空行）。
  expect(renderBudgetTripObservations([])).toEqual([]);
});

it("对手座位超限 → 通过（基准健康假设：对手的触限不算候选的账）", () => {
  const verdict = verdictOfTrips(
    [
      trip({
        matchIndex: 0,
        tick: 5,
        track: "eventTickLimit",
        seat: 2,
        value: 60000,
        limit: 50000,
      }),
    ],
    candidateSeatOf,
  );
  expect(verdict.passed).toBe(true);
});

it("候选座崩了 → 拦，反馈写明第几场、第几 tick，并说清「崩了」不是「算得慢」", () => {
  const verdict = verdictOfTrips(
    [trip({ matchIndex: 0, tick: 7, track: "uncaughtException", value: 1, limit: 1 })],
    candidateSeatOf,
  );
  expect(verdict.passed, "未捕获异常是唯一会判负的轨，试跑盯的就是它").toBe(false);
  if (verdict.passed) return;
  expect(verdict.trip.matchIndex).toBe(0);
  expect(verdict.trip.tick).toBe(7);
  const feedback = renderTrialFeedback(verdict, plan);
  expect(feedback).toContain("试跑未通过");
  expect(feedback).toContain("第 1 场");
  expect(feedback).toContain("第 7 tick");
  expect(feedback).toContain("未被吞掉的异常");
  expect(feedback).toContain("预算超限只作废那一 tick 的意图，不判负");
  expect(feedback).toContain("isError");
});

it("候选座内存触限 → 通过（内存判罚线也只作废那一 tick 的意图）", () => {
  const verdict = verdictOfTrips(
    [trip({ matchIndex: 1, tick: 9, track: "memoryTickCeiling", value: 600000, limit: 524288 })],
    candidateSeatOf,
  );
  expect(verdict.passed).toBe(true);
});

it("多场多触限 → 报首崩的那一场（先到的场优先），预算触限不进结论", () => {
  const verdict = verdictOfTrips(
    [
      // 第 1 场先触预算、第 3 场才崩：结论必须是第 3 场那次崩溃，预算那一条不参与。
      trip({ matchIndex: 0, tick: 50, track: "eventTickLimit", value: 55000, limit: 50000 }),
      // 第 3 场（matchIndex 2）的候选坐在计划给的座位——座位来自计划，不是恒 0。
      trip({
        matchIndex: 2,
        tick: 300,
        track: "uncaughtException",
        value: 1,
        limit: 1,
        seat: candidateSeatOf(2),
      }),
    ],
    candidateSeatOf,
  );
  expect(verdict.passed).toBe(false);
  if (verdict.passed) return;
  expect(verdict.trip.matchIndex).toBe(2);
  const feedback = renderTrialFeedback(verdict, plan);
  expect(feedback).toContain("第 3 场");
  expect(feedback).not.toContain("控制流事件计数");
});

it("无得分来源观测：命中给留痕文案（写明第几场、注明不拦），未命中给 null", () => {
  const hit = renderScoreSourceObservation(1, {
    delivered: 0,
    captures: 0,
    noScoreSource: true,
  });
  expect(hit).toContain("第 2 场");
  expect(hit).toContain("不拦");
  expect(
    renderScoreSourceObservation(0, { delivered: 20, captures: 0, noScoreSource: false }),
  ).toBeNull();
  expect(
    renderScoreSourceObservation(0, { delivered: 0, captures: 1, noScoreSource: false }),
  ).toBeNull();
});

// ── 探针的三档文案(判据 1 / 2 / 3) ───────────────────────────────────────────
//
// 票面引的那两个夹具**都不存在**(`budget-mismatch.test.ts` 全仓无;`minimax` 那份
// `observed-*-round-21.jsonl.candidate.ts` 也没有 —— 那一跑三次 evaluate 全被预算拦下,
// 没有产出候选)。所以判据 2 与判据 3 的夹具在这里**按形状构造**:一份"会越线"的 trips 与一份
// "前 8 场不越线、后 24 场才越线"的 trips。判定与文案都不需要 VM,故它们属于这一格。

/** 探针的上限:计划里那三条轨都启用着(与 `budgetOf(ruleset)` 同一形状)。 */
const PROBE_LIMITS = { eventTickLimit: 50000, apiCallTickLimit: 800, memoryTickCeiling: 524288 };

it("探针场数、贴边阈值与会话上限的取值都在 schema 里,且与文案用的数一致", () => {
  // 场数必须**小于整张网格**：相等时探针就是一次更慢、不产出候选的 evaluate。
  expect(PROBE_MATCH_LIMIT).toBeLessThan(TRIAL_MATCHES_PER_CANDIDATE);
  expect(TRIAL_MATCHES_PER_CANDIDATE % PROBE_MATCH_LIMIT).toBe(0);
  expect(PROBE_NEAR_LIMIT_RATIO).toBe(0.8);
  expect(PROBE_CALL_LIMIT).toBe(5);
});

it("判据 1（地基）：只用约 60% 预算 → 「充裕」档，三条轨的读数都报出来且非零", () => {
  const report = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips: [],
    peakUsage: { eventCount: 30000, apiCalls: 480, memoryBytes: 300000 },
    limits: PROBE_LIMITS,
  });
  expect(report.verdict.passed).toBe(true);
  expect(report.nearLimit).toBe(false);
  const text = report.text;
  // 前 PROBE_MATCH_LIMIT 场（形状取自计划，不手写）。
  // 三档的开头都是同一个 `head`（形状那句话也在里面），充裕档不再另写一遍。
  expect(text).toContain(`前 ${String(PROBE_MATCH_LIMIT)} 场`);
  expect(text).toContain("最坏读数");
  // 三条轨的最坏读数都在，且带「占上限的 X%」与**判定档**。
  // 判定档不是只在 ≥80% 才出现的那句提醒：每一条读数都写自己「未越线 / 贴边」。
  expect(text).toContain("事件 30000/50000（上限的 60%，未越线）");
  expect(text).toContain("API 480/800（上限的 60%，未越线）");
  expect(text).toContain("内存 0.3/0.5 MB（上限的 57%，未越线）");
  // 读数非零（这一条是整张票的地基：二值时代这里什么数都没有）。
  expect(text).not.toContain("事件 0/");
  expect(text).not.toContain("API 0/");
  // 充裕档必须自带两句免责。
  expect(text).toContain(`这不等于整张 ${String(TRIAL_MATCHES_PER_CANDIDATE)} 场通过`);
  // 「前缀会漏」那句：场数与其他例数都从 `probe-limits.ts` 的常量**派生**（那组读数的唯一一份），
  // 文案里**不逐场列号**，这一条盯的就是那个边界。
  expect(text).toContain(`前缀只看得到这 ${String(PROBE_MATCH_LIMIT)} 场：真档`);
  expect(text).toContain(
    `${String(PROBE_TRIP_EVIDENCE_TOTAL - PROBE_TRIP_EVIDENCE_MISSED)}/${String(PROBE_TRIP_EVIDENCE_TOTAL)}`,
  );
  expect(text).not.toContain("第 1、8、25、11 场");
});

it("充裕档与贴边档提醒读数只对应旧版本，但 probe 只在可能推高预算时复测", () => {
  // 真档（mimo 2026-11-20）第 18 步读到充裕就把脚本整份重写、第 22 步直接 evaluate，
  // 白烧一次（总共三次）。充裕档原本没有这句话，贴边档原本只有「先降下来再 evaluate」。
  const ample = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips: [],
    peakUsage: { eventCount: 30000, apiCalls: 480, memoryBytes: 300000 },
    limits: PROBE_LIMITS,
  });
  expect(ample.nearLimit).toBe(false);
  expect(ample.text).toContain("重新 probe");
  expect(ample.text).toContain("只对应这版脚本");

  const nearLimit = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips: [],
    peakUsage: { eventCount: 48000, apiCalls: 100, memoryBytes: 200000 },
    limits: PROBE_LIMITS,
  });
  expect(nearLimit.nearLimit).toBe(true);
  expect(nearLimit.text).toContain("重新 probe");
});

it("已崩档不催复测：那一档与 evaluate 的拦下话术逐字同源，不许多一句", () => {
  // 崩了该做的是改，不是复测；加一句就与 `renderTrialFeedback` 的逐字复用不再一致。
  const seat = candidateSeatOfPlan(plan)(0);
  const report = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips: [{ matchIndex: 0, tick: 102, seat, track: "uncaughtException", value: 1, limit: 1 }],
    peakUsage: { eventCount: 61234, apiCalls: 120 },
    limits: PROBE_LIMITS,
  });
  expect(report.text).not.toContain("重新 probe");
});

it("判据 2（已崩）：一位候选在第 1 场某 tick 崩了 → 「已经崩了」+ evaluate 的同一段话术", () => {
  // 夹具按形状构造：候选在第 1 场（matchIndex 0）坐在计划给的座位上。
  const seat = candidateSeatOfPlan(plan)(0);
  const trips: readonly RecordedTrip[] = [
    { matchIndex: 0, tick: 102, seat, track: "uncaughtException", value: 1, limit: 1 },
  ];
  const report = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips,
    peakUsage: { eventCount: 61234, apiCalls: 120 },
    limits: PROBE_LIMITS,
  });
  expect(report.verdict.passed).toBe(false);
  expect(report.nearLimit).toBe(true);
  const text = report.text;
  expect(text).toContain("已经崩了");
  expect(text).toContain("第 1 场");
  expect(text).toContain("第 102 tick");
  // 逐字复用：这一档里那一段与 evaluate 拦下时的文案**完全一致**（只换场数那句话）。
  if (report.verdict.passed) return;
  expect(text).toContain(renderTrialFeedback(report.verdict, plan));
});

it("判据 2 的反例（不许删）：预算触限不进判定——同一份 trips 换成预算轨就是「充裕」档", () => {
  // 这一条与上一条成对：同一场、同一 tick，只把轨名从崩溃换成预算触限，判定必须翻成「通过」。
  // 少了它，「预算触限不再打回」就只是散文里的一句话。
  const seat = candidateSeatOfPlan(plan)(0);
  const report = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips: [
      { matchIndex: 0, tick: 102, seat, track: "eventTickLimit", value: 61234, limit: 50000 },
    ],
    peakUsage: { eventCount: 61234, apiCalls: 120 },
    limits: PROBE_LIMITS,
  });
  expect(report.verdict.passed, "预算触限不判负,evaluate 也不会因此打回").toBe(true);
  expect(report.text).not.toContain("已经崩了");
  // 但它仍然留痕：哪一场、哪一 tick、超了多少。
  expect(report.text).toContain("预算触限");
  expect(report.text).toContain("只作废那一 tick 的意图，不判负");
  expect(report.text).toContain("61234");
});

it("判据 3（假绿反例，不许删）：窗口内没崩、窗口外崩了 → 「充裕」/「贴边」+ 两句免责", () => {
  // 同一条坑：崩溃落在探针窗口**之外**，窗口内抓不到。
  const outside = TRIAL_MATCHES_PER_CANDIDATE - 1;
  const seat = candidateSeatOfPlan(plan)(outside);
  const trips: readonly RecordedTrip[] = [
    { matchIndex: outside, tick: 73, seat, track: "uncaughtException", value: 1, limit: 1 },
  ];
  const report = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips,
    peakUsage: { eventCount: 12000, apiCalls: 200 },
    limits: PROBE_LIMITS,
  });
  // 探针只看前缀 → 那一条不在窗口里，判"没崩"。
  expect(report.verdict.passed).toBe(true);
  // 但文案必须写出「这不等于整张网格通过」，否则模型会把绿色读成"整张过了"。
  expect(report.text).toContain(`这不等于整张 ${String(TRIAL_MATCHES_PER_CANDIDATE)} 场通过`);
  expect(report.text).toContain(
    `另 ${String(TRIAL_MATCHES_PER_CANDIDATE - PROBE_MATCH_LIMIT)} 场若崩了`,
  );
});

it("判据 3 的另一半：候选座位判据用的是**完整计划**（裁剪计划这条会挂）", () => {
  // 窗口外那一场的候选坐哪个座位由计划给（网格里逐场轮转，不恒 0）。
  const outside = TRIAL_MATCHES_PER_CANDIDATE - 1;
  const seatOutside = candidateSeatOfPlan(plan)(outside);
  const tripOutside: RecordedTrip = {
    matchIndex: outside,
    tick: 73,
    seat: seatOutside,
    track: "uncaughtException",
    value: 1,
    limit: 1,
  };

  // ① 完整计划 + 全部 trips：拦下（真判定）。
  expect(verdictOfTrips([tripOutside], candidateSeatOfPlan(plan)).passed).toBe(false);

  // ② 这一份 trips 在**裁剪过的计划**下会静默假绿：`matches[outside]` 缺席 → 兜底座位 0 →
  //    座位 `seatOutside` 的触限对不上 → 判成通过。这正是坑①，一句断言钉住它。
  const cropped: typeof plan = {
    ...plan,
    matches: plan.matches.slice(0, PROBE_MATCH_LIMIT),
    matchesPerCandidate: PROBE_MATCH_LIMIT,
  };
  const lenient = verdictOfTrips(
    [tripOutside],
    (index) => cropped.matches[index]?.candidateSeat ?? 0,
  );
  // 只有候选真的不坐 0 号位时这条反例才「绿成假的」。
  if (seatOutside !== 0) {
    expect(lenient.passed).toBe(true);
  }
  // ③ 而按完整计划查座位**不会**给出那个兜底：它要么是计划里的座位，要么大声失败。
  expect(candidateSeatOfPlan(plan)(outside)).toBe(seatOutside);
  expect(() => candidateSeatOfPlan(cropped)(outside)).toThrow(
    new RegExp(`计划里没有第 ${String(outside)} 场`),
  );
});

it("贴边档：任一条轨 ≥ 80% 即切档，且带「已经贴边」与那句改法提示", () => {
  const report = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips: [],
    peakUsage: { eventCount: 48000, apiCalls: 100, memoryBytes: 200000 },
    limits: PROBE_LIMITS,
  });
  expect(report.verdict.passed).toBe(true);
  expect(report.nearLimit).toBe(true);
  expect(report.text).toContain("已经贴边");
  expect(report.text).toContain("48000/50000（上限的 96%，贴边）");
  // 贴边档报出这一轮的覆盖形状（座位数 × 地图数，由计划派生）。
  expect(report.text).toContain(
    `前 ${String(PROBE_MATCH_LIMIT)} 场（${String(2)} 座位 × ${String(TRIAL_GRID_MAP_NAMES.length)} 地图）`,
  );
  // 充裕档的那句"最坏读数全表"不出现（贴边档只点贴边的那几条）。
  expect(report.text).not.toContain("API 100/800");
  // 免责两句照样在：贴边也不是"整张通过"。
  expect(report.text).toContain(`这不等于整张 ${String(TRIAL_MATCHES_PER_CANDIDATE)} 场通过`);
  // 催复测那句也在这档（充裕档见上一条用例）。
  expect(report.text).toContain("重新 probe");
});

it("R31：50% 的读数必须显式写「未越线」——它有余量，不是一个要优化的指标", () => {
  // 真档现象：模型读到 `事件 25000/50000（50%）`，把它当成「有问题、要降」的目标，连着几轮
  // 去优化一条还有一半余量的轨。处方是给每条读数一个**显式判定档**：没有「未越线」三个字，
  // 一个百分比在文案里长得就像一个待修的指标。
  const report = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips: [],
    peakUsage: { eventCount: 25000, apiCalls: 400, memoryBytes: 200000 },
    limits: PROBE_LIMITS,
  });
  expect(report.verdict.passed).toBe(true);
  expect(report.nearLimit).toBe(false);
  expect(report.text).toContain("事件 25000/50000（上限的 50%，未越线）");
  // 而且整句里不许出现「贴边」：50% 不该被读成贴边。
  expect(report.text).not.toContain("贴边");
  // 另两条同档的轨也各自带标记（不是只给「最坏那条」标记）。
  expect(report.text).toContain("API 400/800（上限的 50%，未越线）");
});

it("判定档的边界：79% 是「未越线」，80% 是「贴边」（阈值只有一个，`PROBE_NEAR_LIMIT_RATIO`）", () => {
  const below = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips: [],
    peakUsage: { eventCount: 39500, apiCalls: 10 },
    limits: PROBE_LIMITS,
  });
  expect(below.text).toContain("上限的 79%，未越线");
  expect(below.nearLimit).toBe(false);

  const at = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips: [],
    peakUsage: { eventCount: 40000, apiCalls: 10 },
    limits: PROBE_LIMITS,
  });
  // 40000 / 50000 = 80%：判定档与 `nearLimit` 在同一个边界上切（文案不许与判据分家）。
  expect(at.text).toContain("上限的 80%，贴边");
  expect(at.nearLimit).toBe(true);
});

it("配额解析：两个 flag 都在且是正整数才提次数，缺一侧或非法就退回旧档", () => {
  // 计数器在 gen 的 dispatcher（会话级状态），入口是一次子进程、看不到本会话的历史。
  // 解析因此是纯判定，边界在这里钉：缺一侧不能硬编一个 1/5（那是假话）。
  expect(probeQuotaOf("2", "5")).toEqual({ call: 2, limit: 5 });
  expect(probeQuotaOf(undefined, "5")).toBeUndefined();
  expect(probeQuotaOf("2", undefined)).toBeUndefined();
  // 非正整数与「第几次超过上限」都不提次数：说出「第 7/5 次」比不说更糟。
  expect(probeQuotaOf("0", "5")).toBeUndefined();
  expect(probeQuotaOf("-1", "5")).toBeUndefined();
  expect(probeQuotaOf("1.5", "5")).toBeUndefined();
  expect(probeQuotaOf("abc", "5")).toBeUndefined();
  expect(probeQuotaOf("7", "5")).toBeUndefined();
});

it("配额：给了「第 N/5 次」就写进 head，不给就照旧（入口自己数不出来）", () => {
  const withQuota = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips: [],
    peakUsage: { eventCount: 25000, apiCalls: 400 },
    limits: PROBE_LIMITS,
    quota: { call: 2, limit: PROBE_CALL_LIMIT },
  });
  expect(withQuota.text).toContain("（第 2/5 次探针）");
  const without = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips: [],
    peakUsage: { eventCount: 25000, apiCalls: 400 },
    limits: PROBE_LIMITS,
  });
  expect(without.text).not.toContain("次探针");
});

it("探针成功那一路也带临期那句：只剩最后一次时 head 里直说「现在不用就作废」", () => {
  // 探针成功那一段文案跑在**子进程**里（`--probe-call` / `--probe-limit` 由 gen 的 dispatcher
  // 带下来），所以它与 gen 侧两个服务的拒绝档必须读同一句话——两处各写一份会漂，而漂的形状是
  // 「被拒那档说最后一次机会、成功那档不说」，也就是模型最可能看见的那一版没有临期提示。
  const report = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips: [],
    peakUsage: { eventCount: 25000, apiCalls: 400 },
    limits: PROBE_LIMITS,
    quota: { call: 4, limit: PROBE_CALL_LIMIT },
  });
  expect(report.text.split("。")[0]).toContain("最后一次机会");
  expect(report.text).toContain("现在不用就作废");
  // 这一发就是最后一次：换一句「用完就作废」。
  const final = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips: [],
    peakUsage: { eventCount: 25000, apiCalls: 400 },
    limits: PROBE_LIMITS,
    quota: { call: 5, limit: PROBE_CALL_LIMIT },
  });
  expect(final.text).toContain("再调会被直接拒");
});

it("没采到读数时不假装全 0：缺席就写「没采到」，不写 0/50000", () => {
  const report = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips: [],
    limits: PROBE_LIMITS,
  });
  expect(report.text).toContain("没采到任何占用读数");
  expect(report.text).not.toContain("0/");
  expect(report.text).toContain(`这不等于整张 ${String(TRIAL_MATCHES_PER_CANDIDATE)} 场通过`);
});

it("未启用的轨不显示（预算键缺席 → 那一栏不出现，而不是 `0/0`）", () => {
  const report = probeReportOf({
    plan,
    matchCount: PROBE_MATCH_LIMIT,
    trips: [],
    peakUsage: { eventCount: 1000, apiCalls: 20, memoryBytes: 100000 },
    limits: { eventTickLimit: 50000 },
  });
  expect(report.text).toContain("事件 1000/50000");
  expect(report.text).not.toContain("API");
  expect(report.text).not.toContain("内存");
});

/**
 * 评测网格的执行器（真引擎，**缩小网格**）：2 座位 × 1 图 = 2 场。
 *
 * ── 为什么这里只跑 2 场 ──
 *
 * 整张网格是 8 场（3 份候选 × 8 = 24 场），那是门禁/慢速测试的量级。
 * 单元测试要钉的是**执行器形状**：按计划逐格建四个真 VM、每格一行观测、种子/座位/摘要取自
 * 计划、作废重跑、不早停、汇总与计划逐字一致。2 场足够覆盖这些，且耗时可忽略。
 *
 * ── 为什么手写计划而不是 `buildTrialPlan` ──
 *
 * `buildTrialPlan` 只会造满网格的计划（那是生产语义）。缩小网格是测试用的夹具，所以这里
 * 直接给一份 2 场的计划；执行器不重建计划（重建归入口的 `--expected-plan`）。
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, expect, it } from "vitest";
import {
  PROBE_MATCH_LIMIT,
  QUICKJS_WASI_WASM_PATH,
  RULESET_VERSION,
  SANDBOX_RUNTIME_ARTIFACT_PATH,
  TRIAL_CANDIDATE_ID,
  TRIAL_GRID_MAP_NAMES,
  TRIAL_GRID_SEED_BASE,
  TRIAL_MATCHES_PER_CANDIDATE,
  TRIAL_PLAN_VERSION,
  type JsonValue,
  type MapDefinition,
  type Ruleset,
  type TrialPlan,
  type TrialPlanMatch,
  type TrialPlanScript,
} from "@model-war/schema";
import { buildTrialPlan, rotateSeats } from "@model-war/runner";

import { validateTrialObservation } from "../validator.js";
import {
  gridSummaryPathOf,
  runTrialGrid,
  runTrialGridSubset,
  summaryOfGrid,
  trialScriptSha256,
  writeTrialGridSummary,
} from "./grid.js";
import type { LoadedTrial, LoadedTrialMap, LoadedTrialOpponent } from "./load.js";
import { trialObservationLines, writeTrialObservations } from "./observations.js";
import { verdictOfTrips } from "./trial.js";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "modelwar-trial-grid-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

/**
 * 四份夹具陪练（生产形状：榜首 / 次强 / 次弱 / 末位），脚本取自仓库里的真基准（真策略，不是空壳）。
 *
 * 缩小网格只用到前三份；第四份给「整张网格」那一条用例（含「候选与某份陪练字节相同」）。
 */
const fixtureOpponents = (): readonly LoadedTrialOpponent[] => {
  const roles = ["top", "upper", "lower", "last"] as const;
  const benchmarks = [
    "cell-a-melee-pressure",
    "cell-b-expansion-economy",
    "cell-c-claim-no-harvest",
    "cell-a-melee-pressure",
  ] as const;
  return roles.map((role, index) => {
    const name = benchmarks[index]!;
    const bytes = readFileSync(join(repoRoot, "benchmarks", name, "script.js"));
    return {
      script: {
        id: `${role}:fixture-${name}`,
        role,
        source: `archive:fixture-${name}/r${String(index)}`,
        scriptSha256: sha256(bytes),
      },
      code: bytes.toString("utf8"),
    };
  });
};

/** 装载面：两张图 + 四份夹具陪练 + 真 runtime/wasm（缩小网格只用到第一张图与前三份）。 */
const fixtureLoaded = (options: {
  readonly candidateCode: string;
  readonly ruleset?: Partial<Ruleset>;
}): LoadedTrial => {
  const rulesetPath = join(repoRoot, "rulesets", `${RULESET_VERSION}.json`);
  const ruleset: Ruleset = { ...readJson<Ruleset>(rulesetPath), ...options.ruleset };
  const maps = TRIAL_GRID_MAP_NAMES.map((name): LoadedTrialMap => {
    const path = join(repoRoot, "maps", `${name}.json`);
    return {
      name,
      definition: readJson<MapDefinition>(path),
      sha256: sha256(readFileSync(path)),
    };
  });
  const runtimeCode = readFileSync(join(repoRoot, SANDBOX_RUNTIME_ARTIFACT_PATH), "utf8");
  return {
    ruleset,
    rulesetSha256: sha256(readFileSync(rulesetPath)),
    sandboxRuntimeHash: sha256(runtimeCode),
    maps,
    opponents: fixtureOpponents(),
    runtimeCode,
    wasmBytes: readFileSync(join(repoRoot, QUICKJS_WASI_WASM_PATH)),
    candidateCode: options.candidateCode,
  };
};

/** 缩小网格（2 场、单图）：候选坐 0 与 1 号位，其余座位按角色序填。 */
const reducedPlan = (loaded: LoadedTrial): TrialPlan => {
  const scripts: readonly TrialPlanScript[] = loaded.opponents.map((entry) => entry.script);
  const base = [TRIAL_CANDIDATE_ID, scripts[0]!.id, scripts[1]!.id, scripts[2]!.id] as const;
  const map = loaded.maps[0]!;
  const matches: TrialPlanMatch[] = [0, 1].map((rotation) => {
    const seats = rotateSeats(base, rotation);
    return {
      matchIndex: rotation,
      seed: TRIAL_GRID_SEED_BASE + rotation,
      seats,
      candidateSeat: seats.indexOf(TRIAL_CANDIDATE_ID) as 0 | 1 | 2 | 3,
      map: map.name,
      mapSha256: map.sha256,
    };
  });
  return {
    version: TRIAL_PLAN_VERSION,
    ruleset: RULESET_VERSION,
    rulesetSha256: loaded.rulesetSha256,
    sandboxRuntimeHash: loaded.sandboxRuntimeHash,
    scripts,
    maps: [{ name: map.name, sha256: map.sha256 }],
    matchesPerCandidate: matches.length,
    matches,
    // 夹具不重建计划：摘要只需是形状合法的十六进制串（重建归入口的 `--expected-plan`）。
    planSha256: "0".repeat(64),
  };
};

const candidateSeatOf =
  (plan: TrialPlan) =>
  (matchIndex: number): 0 | 1 | 2 | 3 =>
    plan.matches[matchIndex]?.candidateSeat ?? 0;

it(
  "缩小网格跑满：每格一行观测（种子/座位/摘要取自计划），终局事实齐全，汇总与计划逐字一致",
  { timeout: 60_000 },
  async () => {
    const candidateCode = "function loop() { move(999999, 1, 0); }\n";
    // 只跑 4 个 tick：断言的是证据形状，不是对局长度。
    const loaded = fixtureLoaded({ candidateCode, ruleset: { tickLimit: 4 } });
    const plan = reducedPlan(loaded);
    expect(plan.matches.map((match) => match.candidateSeat)).toEqual([0, 3]);

    const { readings, trips } = await runTrialGrid(loaded, plan);
    expect(trips).toHaveLength(0);
    expect(readings.map((reading) => reading.matchIndex)).toEqual([0, 1]);
    const scriptSha256 = trialScriptSha256(loaded);
    for (const [index, reading] of readings.entries()) {
      const match = plan.matches[index]!;
      expect(reading.actionFacts?.seed).toBe(match.seed);
      expect(reading.actionFacts?.seat).toBe(match.candidateSeat);
      expect(reading.actionFacts?.scriptSha256).toBe(scriptSha256);
      expect(reading.actionFacts?.complete).toBe(true);
      // 终局四方身份 = 本场座位表（候选在哪一格由计划说）。
      expect(reading.terminalSummary?.seed).toBe(match.seed);
      expect(reading.terminalSummary?.players.map((player) => player.player)).toEqual([
        ...match.seats,
      ]);
      // 观测行过 CLI 的 ajv 校验（含 `seat: 0..3` 的放宽）。
      const lines = trialObservationLines([reading]);
      const validated = validateTrialObservation(JSON.parse(lines[0]!) as JsonValue);
      expect(validated.ok, validated.ok ? "" : validated.modelDiagnostics.join(" / ")).toBe(true);
    }

    // 汇总 = 计划的投影：形状、逐场身份、候选摘要都对得上。
    const summary = summaryOfGrid(plan, scriptSha256, readings);
    expect(summary.version).toBe(TRIAL_PLAN_VERSION);
    expect(summary.plan).toBe(plan);
    expect(summary.scriptSha256).toBe(scriptSha256);
    expect(summary.matches).toEqual(
      plan.matches.map((match) => ({
        matchIndex: match.matchIndex,
        seed: match.seed,
        candidateSeat: match.candidateSeat,
        map: match.map,
        mapSha256: match.mapSha256,
      })),
    );

    // 分数由 runner 的同一套算术填（本文件不重算）：分母恒等于计划声明的场数。
    expect(summary.score.countedMatches).toBe(plan.matchesPerCandidate);
    expect(summary.score.totalPoints).toBeGreaterThanOrEqual(0);
    expect(summary.score.totalPoints).toBeLessThanOrEqual(3 * plan.matchesPerCandidate);
    expect(summary.score.averagePoints).toBe(summary.score.totalPoints / plan.matchesPerCandidate);

    // 落盘：观测一行一场、汇总就在观测文件旁边，读回来与写出去逐字一致。
    const observationsPath = join(scratch, "reduced", "observed-r1.jsonl");
    mkdirSync(join(scratch, "reduced"), { recursive: true });
    expect(writeTrialObservations(observationsPath, trialObservationLines(readings)).ok).toBe(true);
    expect(writeTrialGridSummary(gridSummaryPathOf(observationsPath), summary).ok).toBe(true);
    const written = readFileSync(observationsPath, "utf8").trim().split("\n");
    expect(written).toHaveLength(2);
    expect(JSON.parse(readFileSync(gridSummaryPathOf(observationsPath), "utf8"))).toEqual(
      JSON.parse(JSON.stringify(summary)),
    );
  },
);

it(
  "预算触限也跑满：不早停，后场照样有观测，且不判负（触限只留痕）",
  { timeout: 60_000 },
  async () => {
    // 每 tick 801 次 API 调用 → 候选座位每 tick 触发 API 轨。超限只作废那一 tick 的意图：
    // 触限照样被记进 `trips`（留痕的出处），但它不把候选打回。
    const loaded = fixtureLoaded({
      candidateCode: "function loop() { for (var i = 0; i < 801; i++) move(999999, 1, 0); }\n",
      ruleset: { tickLimit: 4 },
    });
    const plan = reducedPlan(loaded);
    const { readings, trips } = await runTrialGrid(loaded, plan);
    expect(readings).toHaveLength(2);
    expect(trips.length, "触限照样被记录下来(这是留痕的唯一出处)").toBeGreaterThan(0);
    expect(trips.every((trip) => trip.track === "apiCallTickLimit")).toBe(true);
    expect(verdictOfTrips(trips, candidateSeatOf(plan)).passed, "预算触限不判负").toBe(true);
    // 两场的读数都在（早停会让后一场没有读数，那在网格里等于丢样本）。
    expect(readings.map((reading) => reading.matchIndex)).toEqual([0, 1]);
    for (const reading of readings) {
      expect(reading.terminalSummary).toBeDefined();
      expect(reading.actionFacts?.complete).toBe(true);
    }
  },
);

it("候选崩了才打回：未捕获异常那条轨进判定", { timeout: 60_000 }, async () => {
  const loaded = fixtureLoaded({
    candidateCode: 'function loop() { throw new Error("boom"); }\n',
    ruleset: { tickLimit: 4 },
  });
  const plan = reducedPlan(loaded);
  const { trips } = await runTrialGrid(loaded, plan);
  const crashes = trips.filter((trip) => trip.track === "uncaughtException");
  expect(crashes.length).toBeGreaterThan(0);
  expect(verdictOfTrips(trips, candidateSeatOf(plan)).passed).toBe(false);
});

/**
 * 候选与某份陪练**字节相同**（被生成的模型就是那一位时的那一路）：整张网格照跑。
 *
 * 真档里这种情形是会发生的：四份陪练之一是 `deepseek-v4.1-flash` 的冻结旧档，而候选可能正好
 * 是给这个模型生成的新版本——极端情况下两者的字节还完全相同。计划把它们分成两个身份
 * （`candidate` 与 `upper:deepseek-v4.1-flash`），所以这事儿不需要特殊分支；这条用例证的是
 * 「不需要分支」这句话本身：八场齐全、每场四座互异、汇总照算。
 */
it("候选与某份陪练字节相同：整张网格照跑，两个身份不互相顶替", { timeout: 120_000 }, async () => {
  // 用「次强」那份陪练的字节当候选（同族 + 同字节的最坏情形）。
  const sameFamily = fixtureOpponents()[1]!;
  const loaded = fixtureLoaded({ candidateCode: sameFamily.code, ruleset: { tickLimit: 4 } });
  const plan = buildTrialPlan({
    ruleset: RULESET_VERSION,
    rulesetSha256: loaded.rulesetSha256,
    sandboxRuntimeHash: loaded.sandboxRuntimeHash,
    scripts: loaded.opponents.map((entry) => entry.script),
    maps: loaded.maps.map((map) => ({ name: map.name, sha256: map.sha256 })),
  });
  expect(plan.matches).toHaveLength(TRIAL_MATCHES_PER_CANDIDATE);
  expect(trialScriptSha256(loaded)).toBe(sameFamily.script.scriptSha256);

  const { readings } = await runTrialGrid(loaded, plan);
  expect(readings.map((reading) => reading.matchIndex)).toEqual(
    plan.matches.map((match) => match.matchIndex),
  );
  for (const [index, reading] of readings.entries()) {
    const match = plan.matches[index]!;
    // 四座互异：同字节的陪练不会把候选那一格顶掉。
    expect(new Set(match.seats).size).toBe(4);
    expect(match.seats[match.candidateSeat]).toBe(TRIAL_CANDIDATE_ID);
    // 终局四方身份就是计划里的座位表：候选仍叫 candidate，同族那份仍是 `<role>:<slug>`。
    expect(reading.terminalSummary?.players.map((player) => player.player)).toEqual([
      ...match.seats,
    ]);
  }
  // 汇总照算：分母恒等于计划场数，不是「有一场算不出来」。
  const summary = summaryOfGrid(plan, trialScriptSha256(loaded), readings);
  expect(summary.score.countedMatches).toBe(TRIAL_MATCHES_PER_CANDIDATE);
});

/**
 * 探针那条路的探针形状：一份恰好 `PROBE_MATCH_LIMIT` 场的缩小计划（单图、座位轮转）。
 *
 * 只跑 4 个 tick：断言的是"跑了几场"，不是对局长度。
 */
const probeShapedPlan = (loaded: LoadedTrial): TrialPlan => {
  const scripts: readonly TrialPlanScript[] = loaded.opponents.map((entry) => entry.script);
  const map = loaded.maps[0]!;
  const base = [TRIAL_CANDIDATE_ID, ...scripts.slice(0, 3).map((script) => script.id)] as [
    string,
    string,
    string,
    string,
  ];
  const matches: TrialPlanMatch[] = Array.from({ length: PROBE_MATCH_LIMIT }, (_, index) => {
    const rotation = index % 4;
    const seats = rotateSeats(base, rotation);
    return {
      matchIndex: index,
      seed: TRIAL_GRID_SEED_BASE + index,
      seats,
      candidateSeat: seats.indexOf(TRIAL_CANDIDATE_ID) as 0 | 1 | 2 | 3,
      map: map.name,
      mapSha256: map.sha256,
    };
  });
  return {
    version: TRIAL_PLAN_VERSION,
    ruleset: RULESET_VERSION,
    rulesetSha256: loaded.rulesetSha256,
    sandboxRuntimeHash: loaded.sandboxRuntimeHash,
    scripts,
    maps: [{ name: map.name, sha256: map.sha256 }],
    matchesPerCandidate: matches.length,
    matches,
    planSha256: "0".repeat(64),
  };
};

it("判据 6（不早停）：第 1 场就触限，探针那条路仍跑满整张网格", { timeout: 120_000 }, async () => {
  const loaded = fixtureLoaded({
    // 每 tick 801 次 API 调用（上限 800）：候选座位在第 1 场第 1 个非空 tick 就触限。
    candidateCode: "function loop() { for (var i = 0; i < 801; i++) move(999999, 1, 0); }\n",
    ruleset: { tickLimit: 4 },
  });
  const plan = probeShapedPlan(loaded);
  expect(plan.matches).toHaveLength(PROBE_MATCH_LIMIT);
  const ran = await runTrialGridSubset(loaded, plan, plan.matches.length, false);
  // 首场就有触限——早停会在这里停下。
  expect(ran.trips.some((trip) => trip.matchIndex === 0)).toBe(true);
  // 但探针要的是跑完前缀的峰值：计划里每一场都跑。
  expect(ran.matchesRun).toBe(plan.matches.length);
  expect(ran.readings.map((reading) => reading.matchIndex)).toEqual(
    Array.from({ length: plan.matches.length }, (_, index) => index),
  );
});

it("宿主执行异常（wasm 编译失败）大声抛出：不写半截证据", { timeout: 60_000 }, async () => {
  const loaded = fixtureLoaded({
    candidateCode: "function loop() {}\n",
    ruleset: { tickLimit: 1 },
  });
  const plan = reducedPlan(loaded);
  const original = WebAssembly.compile;
  Object.defineProperty(WebAssembly, "compile", {
    value: async () => {
      throw new Error("host-wasm-failure");
    },
    configurable: true,
  });
  try {
    await expect(runTrialGrid(loaded, plan)).rejects.toThrow("host-wasm-failure");
  } finally {
    Object.defineProperty(WebAssembly, "compile", { value: original, configurable: true });
  }
});

it("汇总拒绝缺场与多场：不缩分母、不补零", async () => {
  const loaded = fixtureLoaded({
    candidateCode: "function loop() {}\n",
    ruleset: { tickLimit: 1 },
  });
  const plan = reducedPlan(loaded);
  const { readings } = await runTrialGrid(loaded, plan);
  const scriptSha256 = trialScriptSha256(loaded);
  expect(() => summaryOfGrid(plan, scriptSha256, readings.slice(1))).toThrow(/缺少计划里的第 0 场/);
  expect(() => summaryOfGrid(plan, scriptSha256, [...readings, readings[0]!])).toThrow(
    /多出计划之外|同一场出现了多条读数/,
  );
});

it("观测写盘失败只交回原因，不改判定也不写半截文件", () => {
  const path = join(scratch, "missing-directory", "observed-r1.jsonl");
  const written = writeTrialObservations(path, ['{"matchIndex":0}']);
  expect(written.ok).toBe(false);
  if (written.ok) return;
  expect(written.reason.length).toBeGreaterThan(0);
});

// ── 子集运行（探针那条路）：收窄循环范围，不裁计划 ──────────────────────────────
//
// 以下三条钉的是"探针跑前缀"这件事的形状，不是占用读数的准不准（那归引擎侧）。

it("子集只跑前 N 场：计划对象逐字节不动，座位仍取自计划", { timeout: 60_000 }, async () => {
  const loaded = fixtureLoaded({
    candidateCode: "function loop() { move(999999, 1, 0); }\n",
    ruleset: { tickLimit: 4 },
  });
  const plan = reducedPlan(loaded);
  const before = JSON.stringify(plan);
  const ran = await runTrialGridSubset(loaded, plan, 1, false);
  expect(ran.matchesRun).toBe(1);
  expect(ran.readings.map((reading) => reading.matchIndex)).toEqual([0]);
  // 计划一个字节都没变：这是「探针不许碰计划」那条判据的读数面。
  expect(JSON.stringify(plan)).toBe(before);
  // 座位来自计划（不是恒 0）。
  expect(ran.readings[0]?.actionFacts?.seat).toBe(plan.matches[0]?.candidateSeat);
});

it(
  "stopOnFirstTrip 只对判负那条轨生效：预算触限不早停，崩了才早停",
  { timeout: 60_000 },
  async () => {
    // ① 每 tick 801 次 API 调用：两场都在候选座位上触限，但触限不判负 → 开关打开也跑满。
    const flooded = fixtureLoaded({
      candidateCode: "function loop() { for (var i = 0; i < 801; i++) move(999999, 1, 0); }\n",
      ruleset: { tickLimit: 4 },
    });
    const floodedPlan = reducedPlan(flooded);
    const all = await runTrialGridSubset(flooded, floodedPlan, floodedPlan.matches.length, false);
    expect(all.trips.length).toBeGreaterThan(0);
    // 第 1 场就触限了，但后一场照样跑、照样有读数。
    expect(all.matchesRun).toBe(floodedPlan.matches.length);
    expect(all.readings.map((reading) => reading.matchIndex)).toEqual([0, 1]);
    const notStopped = await runTrialGridSubset(
      flooded,
      floodedPlan,
      floodedPlan.matches.length,
      true,
    );
    expect(notStopped.matchesRun, "预算触限不进判定,开关对它无效").toBe(floodedPlan.matches.length);

    // ② 同一份网格、候选每 tick 抛未捕获异常：早停在这一场（唯一一处早停，且只有显式要求才发生）。
    const crashing = fixtureLoaded({
      candidateCode: 'function loop() { throw new Error("boom"); }\n',
      ruleset: { tickLimit: 4 },
    });
    const crashingPlan = reducedPlan(crashing);
    const stopped = await runTrialGridSubset(
      crashing,
      crashingPlan,
      crashingPlan.matches.length,
      true,
    );
    expect(stopped.matchesRun).toBe(1);
    expect(stopped.readings).toHaveLength(1);
  },
);

it("子集运行也交回占用读数（探针的三档文案就靠它）", { timeout: 60_000 }, async () => {
  // 每 tick 80 次 API 调用（上限 800）：不越线，但读数非零。上限按 1 场缩放不是为了绕开判据，
  // 而是让「读数存在」这件事与「越没越线」分开验。
  const loaded = fixtureLoaded({
    candidateCode: "function loop() { for (var i = 0; i < 80; i++) move(999999, 1, 0); }\n",
    ruleset: { tickLimit: 4 },
  });
  const plan = reducedPlan(loaded);
  const ran = await runTrialGridSubset(loaded, plan, 1, false);
  expect(ran.trips).toHaveLength(0);
  const usage = ran.peakUsage;
  if (usage === undefined) {
    throw new Error("子集运行没交回占用读数：探针的三档文案就没有原料");
  }
  // API 轨启用着 → 有 apiCalls；事件计数回调只在三条计数轨任一条启用时安装，
  // 而 `eventTickLimit` 在预算里总是启用着，所以 eventCount 也在。
  expect(usage.apiCalls).toBeGreaterThan(0);
  expect(usage.eventCount).toBeGreaterThanOrEqual(0);
});

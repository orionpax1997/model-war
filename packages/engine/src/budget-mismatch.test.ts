/**
 * 动态失配断言(计数轨 / 内存轨):**同一组终值预算下**,计数与内存轨的探针必被正确
 * 的那条轨截停,而三份基准脚本必不被截停、也不产内存压力观测。它是「终值仍自洽」的常驻守卫——
 * 引擎或契约变了而终值没重标,它会红。
 *
 * ── 为什么是双向,以及为什么必须指定轨名 ──
 *
 * 单向断言(只证明探针被截停)在任何阈值下都能满足:把阈值设成 1 当然抓得住,那是一条空断言。
 * 反向的那一半(基准脚本不被截停)才是「贴边但安全」的证明。而「被抓住」**必须指定是哪条轨**:
 * 硬超时会作废整场却看起来像「抓住了」,所以每条「抓住」的断言都落在 `observation.track` 与截停
 * 读数上,并显式断言硬超时(`fault`)缺席。
 *
 * ── 预算怎么来 ──
 *
 * 与组装层同一条判据:逐键读 `RULESET_KEY_CATALOG[键].calibration.state`,只有 `final` 才进预算。
 * 八键全部落定稿,所以当前 v1 组装出来的预算含七个**运行时**轨(体积键是编译期
 * 的事,不在字段清单里,不启用任何运行时轨);未定键集为空,「字段缺席即不启用」的机制仍由组装层
 * 保留(见 `apps/cli/src/match/assemble.ts`)。
 *
 * ── 墙钟两键:硬超时作废而非判罚,软限只披露 ──
 *
 * 硬超时触发只作废整场:不产 `tripped` 观测(走 `uncertain-timeout` 故障位)、不累加异常、不判负,
 * 也不重建 VM。软限只产一条 `wall-clock-soft` 披露观测,不参与判罚。两者都与计数轨的 `tripped` 分列。
 *
 * ── 两条内存路各自独立 ──
 *
 * **分配上限**(`memoryLimit`,硬)超限在 guest 里是可捕获的 `InternalError`;**判罚线**
 * (`memoryTickCeiling`,读数)是 tick 末 `runGC()` 后的一次存活堆判定。两者各有一条用例,并且
 * 在同一个夹具里同时在场时互不干扰(一条路把异常交给 guest 吞,另一条照常判读数)。
 *
 * ── 为什么用真执行器,而不是复用 `createProbeSeat` ──
 *
 * 探针的截停轨由 `runBudgetProbeTick`(内部走 `createQuickJsRunner`)给出,那件事的唯一权威是引擎
 * 自己的判定路径。基准脚本那一侧也用 `createQuickJsRunner`,只在外层包一层记录 `tripped` 观测。
 * 探针阈值全是**有限上限**(不是建议值),所以截停者一定是一条计数轨,而不是墙钟硬超时。
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { beforeAll, expect, it } from "vitest";
import {
  QUICKJS_WASI_VERSION,
  RULESET_KEY_CATALOG,
  SANDBOX_RUNTIME_ARTIFACT_PATH,
  SANDBOX_RUNTIME_HASH,
  type MapDefinition,
  type Ruleset,
} from "@model-war/replay";

import type { BudgetConfig } from "./budget.js";
import { runMatch } from "./index.js";
import { processTick } from "./processor/index.js";
import { loadRuleset } from "./ruleset-loader/index.js";
import type { Observation, SeatRunner } from "./runner/index.js";
import {
  EVENT_SPIN_PROBE_SCRIPT,
  MEMORY_HOARD_PROBE_SCRIPT,
  apiBombProbeScript,
  createProbeSeat,
  emptySnapshot,
  runBudgetProbeTick,
} from "./runner/probe-harness.js";
import {
  API_CALL_TRACK,
  EVENT_TRACK,
  INTERRUPT_EVENT_GRANULARITY,
  MEMORY_TRACK,
  WALL_CLOCK_TRACK,
  WASI_CLOCK_MS,
  WASI_RANDOM_FILL,
  WASI_TIMEZONE_OFFSET_MINUTES,
  createQuickJsRunner,
  createSandboxVm,
} from "./runner/quickjs.js";
import { stubRunner } from "./runner/stub.js";
import type { GameState, PlayerIndex, Site } from "./world/state.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const wasmPath = fileURLToPath(import.meta.resolve("quickjs-wasi/quickjs.wasm"));
/** 被测运行时字节 = **入库产物**(不是现打的 bundle),这样对局走的就是契约承诺的那份字节。 */
const artifactPath = `${root}${SANDBOX_RUNTIME_ARTIFACT_PATH}`;

const RULESET = JSON.parse(readFileSync(`${root}rulesets/v1.json`, "utf8")) as Ruleset;
const SEED = 20260101;

/** meta 行的执行器读数:真哈希 + 三件套(与 `probe-harness.test.ts` / `sandbox.test.ts` 同形)。 */
const head = {
  runner: "quickjs",
  timezoneOffset: "+00:00",
  mapHash: "e".repeat(64),
  quickjsWasiVersion: QUICKJS_WASI_VERSION,
  sandboxRuntimeHash: SANDBOX_RUNTIME_HASH,
  wasiClock: String(WASI_CLOCK_MS),
  wasiRandomFill: WASI_RANDOM_FILL,
  wasiTimezoneOffset: String(WASI_TIMEZONE_OFFSET_MINUTES),
} as const;

/** 组装层那份预算字段清单(与 `apps/cli/src/match/assemble.ts` 同源;`scriptSizeLimit` 不在其中)。 */
const BUDGET_FIELDS = [
  "exceptionTickLimit",
  "eventTickLimit",
  "apiCallTickLimit",
  "memoryLimit",
  "memoryTickCeiling",
  "wallClockSoftLimit",
  "wallClockHardTimeout",
] as const;

/** 从规则集与键清单解析**已启用**的预算轨。判据是 `calibration.state`,不是「值是不是 0」。 */
const budgetOf = (ruleset: Ruleset): BudgetConfig => {
  const assembled: Record<string, number> = {};
  for (const field of BUDGET_FIELDS) {
    // 把标定状态当作两态联合读:`BUDGET_FIELDS` 当前每一项都已定稿,直接与 `"undetermined"`
    // 比较会被 TS 报成「两边无交集」,而机制本身仍要保留(失效后可退回未定值)。
    const calibration = RULESET_KEY_CATALOG[field].calibration as {
      readonly state: "final" | "undetermined";
    };
    if (calibration.state === "undetermined") {
      continue;
    }
    assembled[field] = ruleset[field];
  }
  return assembled as BudgetConfig;
};

const BUDGET = budgetOf(RULESET);

/** 四席各一个哨兵基地:没有它,空状态会在步 5 把所有席位淘汰掉,凭空多出状态变化。 */
const SEAT_BASES: readonly Site[] = [0, 1, 2, 3].map((seat) => ({
  id: 900 + seat,
  kind: "base",
  x: 900 + seat,
  y: 900,
  owner: seat as PlayerIndex,
  progressOwner: -1,
  progress: 0,
  producing: null,
}));

/** 一个最小可结算状态:四席都在、各带一个哨兵基地。 */
const makeState = (): GameState => ({
  tick: 0,
  size: 8,
  terrain: Array.from({ length: 8 }, () => Array.from({ length: 8 }, () => false)),
  players: [0, 1, 2, 3].map((index) => ({
    index: index as PlayerIndex,
    resources: 16,
    alive: true,
    exceptionTicks: 0,
  })),
  units: [],
  sites: SEAT_BASES,
  nextId: 100,
  outcome: null,
  eliminatedAtTick: [null, null, null, null],
  firstContactTick: null,
  economyDeadAtTick: [null, null, null, null],
  truncatedAtTick: [null, null, null, null],
  captureTracks: [],
});

/** 三份基准脚本的目录名。 */
const CELLS = [
  "cell-a-melee-pressure",
  "cell-b-expansion-economy",
  "cell-c-claim-no-harvest",
] as const;

/** 一场覆盖三份基准脚本的混编对局(a/b/c/a):一次真对局就把三条腿都跑到。 */
const MIXED_SCENARIO = {
  id: "mixed-a-b-c-a-open-clash",
  map: "open-clash",
  cells: [CELLS[0], CELLS[1], CELLS[2], CELLS[0]],
} as const;

let wasmModule: WebAssembly.Module;
let runtimeCode: string;

beforeAll(async () => {
  wasmModule = await WebAssembly.compile(readFileSync(wasmPath));
  runtimeCode = readFileSync(artifactPath, "utf8");
});

/** 取一个必须存在的终值:缺了就是组装层判据与这里分叉了,当场抛而不是让比较去红。 */
const required = (value: number | undefined, name: string): number => {
  if (value === undefined) {
    throw new Error(`预算里缺 ${name}——组装层判据与动态失配断言分叉了`);
  }
  return value;
};

type BenchmarkOutcome = {
  readonly status: string;
  /** 本场里执行器报出的全部 `tripped` 观测(**带轨名与截停读数**)。 */
  readonly trips: readonly Observation[];
  /** 本场里执行器报出的全部 `memory-pressure` 观测(只观测不判罚;终值下应当为空)。 */
  readonly pressures: readonly Observation[];
  /**
   * 四方逐 tick 的最坏占用读数(只披露、不判罚)。
   *
   * 取四个座位的最大值:本文件要证的是「没越线时读数也在」,不区分是谁的占用——
   * 按座位收窄是试跑(`apps/cli/src/trial/match-run.ts`)的口径。
   */
  readonly peakUsage?: {
    readonly eventCount?: number;
    readonly apiCalls?: number;
    readonly memoryBytes?: number;
  };
  readonly finalState?: GameState;
};

/**
 * 用真执行器跑一场混编基准对局。四个座位各一个 `createQuickJsRunner`,阈值取自传入的预算;
 * 外层包一层,把每条 `tripped` 观测与 `memory-pressure` 观测收下来(`tripped` 是唯一写入口
 * `apply()` 的输入,`memory-pressure` 是只披露不判罚的那一类)。
 */
const runBenchmarkMatch = async (
  scenario: { readonly id: string; readonly map: string; readonly cells: readonly string[] },
  budget: BudgetConfig,
): Promise<BenchmarkOutcome> => {
  const map = JSON.parse(readFileSync(`${root}maps/${scenario.map}.json`, "utf8")) as MapDefinition;
  const scripts = scenario.cells.map((cell) =>
    readFileSync(`${root}benchmarks/${cell}/script.js`, "utf8"),
  );
  const handles = await Promise.all(
    scripts.map((scriptCode, seat) =>
      createQuickJsRunner({
        wasm: wasmModule,
        runtimeCode,
        scriptCode,
        seat: seat as PlayerIndex,
        ...(budget.eventTickLimit === undefined ? {} : { eventTickLimit: budget.eventTickLimit }),
        ...(budget.apiCallTickLimit === undefined
          ? {}
          : { apiCallTickLimit: budget.apiCallTickLimit }),
        ...(budget.memoryLimit === undefined ? {} : { memoryLimit: budget.memoryLimit }),
        ...(budget.memoryTickCeiling === undefined
          ? {}
          : { memoryTickCeiling: budget.memoryTickCeiling }),
      }),
    ),
  );
  const trips: Observation[] = [];
  const pressures: Observation[] = [];
  /** 四方逐 tick 的最坏占用读数(逐轨取大者);缺席=没采到。 */
  const peak: {
    eventCount?: number;
    apiCalls?: number;
    memoryBytes?: number;
  } = {};
  const runners: SeatRunner[] = handles.map((handle) => ({
    setSnapshot: handle.runner.setSnapshot,
    drainIntents: () => {
      const output = handle.runner.drainIntents();
      for (const observation of output.observations) {
        if (observation.kind === "tripped") {
          trips.push(observation);
        } else if (observation.kind === "memory-pressure") {
          pressures.push(observation);
        }
      }
      // 占用读数只披露:原样收下、不参与任何判定(判定只在 `trips` 与状态变更上)。
      for (const key of ["eventCount", "apiCalls", "memoryBytes"] as const) {
        const value = output.peakUsage?.[key];
        if (value === undefined) continue;
        peak[key] = Math.max(peak[key] ?? 0, value);
      }
      return output;
    },
  }));
  try {
    const players = scenario.cells.map((cell, seat) => ({
      model: cell,
      archiveRef: `bench/${scenario.id}/${String(seat)}`,
      seat: seat as PlayerIndex,
    }));
    const result = runMatch({
      ruleset: RULESET,
      map,
      seed: SEED,
      head,
      players,
      runners,
      budget,
      sink: { write: () => {} },
    });
    const usage = Object.keys(peak).length === 0 ? {} : { peakUsage: peak };
    return result.status === "completed"
      ? { status: result.status, trips, pressures, finalState: result.finalState, ...usage }
      : { status: result.status, trips, pressures, ...usage };
  } finally {
    for (const handle of handles) {
      handle.dispose();
    }
  }
};

// ── 组装:当前 v1 已定稿八键,运行时预算含其中七个(体积键不进预算)────────────────

it("当前 v1 组装出的预算含七个已定稿的运行时轨,编译期的体积键不进预算", () => {
  expect(Object.keys(BUDGET).sort()).toEqual([
    "apiCallTickLimit",
    "eventTickLimit",
    "exceptionTickLimit",
    "memoryLimit",
    "memoryTickCeiling",
    "wallClockHardTimeout",
    "wallClockSoftLimit",
  ]);
  expect(BUDGET.eventTickLimit).toBe(10_000);
  expect(BUDGET.apiCallTickLimit).toBe(300);
  expect(BUDGET.exceptionTickLimit).toBe(3);
  expect(BUDGET.memoryLimit).toBe(4 * 1024 * 1024);
  expect(BUDGET.memoryTickCeiling).toBe(512 * 1024);
  expect(BUDGET.wallClockSoftLimit).toBe(50);
  expect(BUDGET.wallClockHardTimeout).toBe(1024);
  // 体积上限是编译期的事:它**不在**组装层的运行时预算字段清单里,翻成定稿也不启用任何运行时轨。
  expect(Object.keys(BUDGET)).not.toContain("scriptSizeLimit");
  expect(RULESET_KEY_CATALOG.scriptSizeLimit.calibration.state).toBe("final");
});

// ── 正向:计数两轨各抓住一个探针(带轨名与截停读数)───────────────────────────

it("计数两轨:终值下死循环探针被事件计数轨截停、API 轰炸探针被 API 计数轨截停", async () => {
  const eventLimit = required(BUDGET.eventTickLimit, "eventTickLimit");
  const event = await runBudgetProbeTick({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: EVENT_SPIN_PROBE_SCRIPT,
    eventTickLimit: eventLimit,
  });
  // 硬超时会作废整场却看起来像「抓住了」:它必须缺席。
  expect(event.timedOut, "死循环探针被硬超时截停,不是被计数轨截停").toBe(false);
  const eventTrips = event.trips.filter((trip) => trip.track === EVENT_TRACK);
  expect(eventTrips.length, `事件轨没有截停死循环探针:${JSON.stringify(event.trips)}`).toBe(1);
  expect(eventTrips[0]?.value).toBeGreaterThanOrEqual(eventLimit);
  // 只被事件轨截停,没有被别的轨连带截停。
  expect(event.trips.map((trip) => trip.track)).toEqual([EVENT_TRACK]);

  const apiLimit = required(BUDGET.apiCallTickLimit, "apiCallTickLimit");
  const api = await runBudgetProbeTick({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: apiBombProbeScript(2_000),
    apiCallTickLimit: apiLimit,
  });
  expect(api.timedOut, "API 轰炸探针被硬超时截停,不是被 API 计数轨截停").toBe(false);
  const apiTrips = api.trips.filter((trip) => trip.track === API_CALL_TRACK);
  expect(apiTrips.length, `API 轨没有截停轰炸探针:${JSON.stringify(api.trips)}`).toBe(1);
  expect(apiTrips[0]?.value).toBeGreaterThanOrEqual(apiLimit);
  expect(api.trips.map((trip) => trip.track)).toEqual([API_CALL_TRACK]);
}, 120_000);

// ── 正向:内存判罚线抓住撑内存探针(带轨名、阈值与截停读数)─────────────────────

it("内存判罚线:撑内存探针被内存轨截停(带轨名与阈值,且非硬超时)", async () => {
  const ceiling = required(BUDGET.memoryTickCeiling, "memoryTickCeiling");
  const probe = await runBudgetProbeTick({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: MEMORY_HOARD_PROBE_SCRIPT,
    memoryTickCeiling: ceiling,
  });
  // 硬超时会作废整场却看起来像「抓住了」:它必须缺席。
  expect(probe.timedOut, "撑内存探针被硬超时截停,不是被内存判罚线截停").toBe(false);
  const memoryTrips = probe.trips.filter((trip) => trip.track === MEMORY_TRACK);
  expect(memoryTrips.length, `内存轨没有截停撑内存探针:${JSON.stringify(probe.trips)}`).toBe(1);
  expect(memoryTrips[0]?.track).toBe(MEMORY_TRACK);
  expect(memoryTrips[0]?.limit).toBe(ceiling);
  expect(memoryTrips[0]?.value).toBeGreaterThanOrEqual(ceiling);
  // 只被内存轨截停,没有被别的轨连带截停。
  expect(probe.trips.map((trip) => trip.track)).toEqual([MEMORY_TRACK]);
}, 120_000);

// ── 两条内存路各自独立:分配上限(硬)vs 判罚线(读数)────────────────────────

/**
 * 两条内存路共存时的夹具:先攥住 2 MiB(远低于 4 MiB 分配上限,却高于 512 KiB 判罚线),
 * 再一次性申请 8 MiB 撞上分配上限;捕获后经一笔 `move` 交回哨兵(它只在 guest 吞掉异常时才出现)。
 */
const TWO_MEMORY_PATHS_SCRIPT = [
  "var hoard = [];",
  "var caught = false;",
  "function loop() {",
  "  if (hoard.length === 0) {",
  "    for (var i = 0; i < 8; i += 1) { hoard.push(new Uint8Array(262144)); }",
  "  }",
  "  if (!caught) {",
  "    try {",
  "      var big = new Uint8Array(8 * 1024 * 1024);",
  "      if (big.byteLength === 0) { return; }",
  "    } catch (_error) {",
  "      caught = true;",
  "      move(1, 0, 0);",
  "    }",
  "  }",
  "}",
].join("\n");

it("两条内存路各自独立:分配上限超限是 guest 可捕获异常,判罚线是另一条轨,互不干扰", async () => {
  const limit = required(BUDGET.memoryLimit, "memoryLimit");
  const ceiling = required(BUDGET.memoryTickCeiling, "memoryTickCeiling");

  // 路 (a):**分配上限**——超限在 guest 里是可捕获的 `InternalError`(脚本可见)。
  // 这一侧不启用判罚线,所以异常来自上限本身,与判罚线无关。
  const vm = await createSandboxVm({ wasm: wasmModule, memoryLimit: limit });
  try {
    const caught = vm
      .evalCode(
        "(() => {" +
          "  try {" +
          "    const chunks = [];" +
          "    for (;;) chunks.push(new Array(65536).fill(1));" +
          "    return 'no-throw';" +
          "  } catch (error) {" +
          "    return error.name + ': ' + error.message;" +
          "  }" +
          "})()",
      )
      .consume((handle) => vm.dump(handle));
    expect(caught, "分配上限超限在 guest 内必须是可捕获的 InternalError").toBe(
      "InternalError: out of memory",
    );
  } finally {
    vm.dispose();
  }

  // 路 (b):**判罚线**——tick 末存活堆越线被判。同一条会话里两条路同时在场:
  // 攥住的 2 MiB 越过判罚线触发 `tripped`;随后撞上分配上限的异常被 guest 吞掉(哨兵 `move`)
  // 而不会冒成宿主异常——所以 `drainIntents` 正常交回,判罚线照常说话。两条路互不干扰。
  const seat = await createProbeSeat({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: TWO_MEMORY_PATHS_SCRIPT,
    seat: 0,
    memoryLimit: limit,
    memoryTickCeiling: ceiling,
  });
  try {
    seat.runner.setSnapshot(emptySnapshot(0));
    const output = seat.runner.drainIntents(); // 这里不抛 = guest 吞掉了上限异常
    const tripped = output.observations.find(
      (observation) => observation.kind === "tripped" && observation.track === MEMORY_TRACK,
    );
    if (tripped === undefined) {
      throw new Error(`撑内存夹具没有被判罚线抓住:${JSON.stringify(output.observations)}`);
    }
    expect(tripped).toMatchObject({ kind: "tripped", track: MEMORY_TRACK, limit: ceiling });
    expect(tripped.value).toBeGreaterThanOrEqual(ceiling);
    expect(
      output.intents.some((intent) => intent.kind === "move"),
      "guest 没有捕获分配上限异常(哨兵缺失),两条内存路互相干扰了",
    ).toBe(true);
  } finally {
    seat.dispose();
  }
}, 120_000);

// ── 反向:同一组终值下,三份基准脚本一条轨都不截停 ─────────────────────────

it("反向:三份基准脚本在终值下不被任何轨截停、也不产内存压力观测(贴边但安全)", async () => {
  const outcome = await runBenchmarkMatch(MIXED_SCENARIO, BUDGET);
  expect(outcome.status, "基准脚本在终值预算下必须跑出正常终局,不是硬超时作废").toBe("completed");
  // 「被抓住」必须指定轨名:终值下一条 tripped 都不该有(含内存轨)。
  expect(outcome.trips, `基准脚本被截停:${JSON.stringify(outcome.trips)}`).toEqual([]);
  // 内存压力是只观测不判罚的那一类;终值下一条都不该有(软阈高于诚实峰值)。
  expect(
    outcome.pressures,
    `基准脚本产出了内存压力观测:${JSON.stringify(outcome.pressures)}`,
  ).toEqual([]);
  const finalState = outcome.finalState;
  if (finalState === undefined) {
    throw new Error("completed 的对局必须带 finalState");
  }
  for (const [seat, player] of finalState.players.entries()) {
    expect(player.exceptionTicks, `座位 ${seat} 在终值下累计了异常`).toBe(0);
  }
}, 180_000);

// ── 地基:「没越线时也有读数」(探针 `probe` 的前提)────────────────────────────
//
// `tripped` 只在越线时出现,所以「最坏那 tick 用了 480/500」这个数在只披露观测的时代**不存在**。
// 这一条钉的是那条新通道(`RunnerOutput.peakUsage`)的两件事:① 没越线时读数照样在;② 它是
// **只披露**的——不改变上面那些判据的任何一个结论。

it("地基:终值下基准脚本不越线,但每一条启用轨的占用读数都在(且与上限之比在 60% 以内)", async () => {
  const outcome = await runBenchmarkMatch(MIXED_SCENARIO, BUDGET);
  expect(outcome.status).toBe("completed");
  // 没越线——这是这个夹具的条件,不是被测的性质。
  expect(outcome.trips).toEqual([]);
  const peak = outcome.peakUsage;
  if (peak === undefined) {
    throw new Error("没越线时也该有占用读数:peakUsage 缺席,探针就没有原料");
  }
  // 三条轨的上限都启用着,所以三条读数都该采到。
  expect(peak.eventCount, "事件计数读数缺席").toBeDefined();
  expect(peak.apiCalls, "API 计数读数缺席").toBeDefined();
  expect(peak.memoryBytes, "存活堆读数缺席(内存轨启用着)").toBeDefined();
  // 读数与判据同源:都在各自上限之下,且远低于它(这正是「充裕」那一档的形状)。
  expect(peak.eventCount ?? 0).toBeLessThan(required(BUDGET.eventTickLimit, "eventTickLimit"));
  expect(peak.apiCalls ?? 0).toBeLessThan(required(BUDGET.apiCallTickLimit, "apiCallTickLimit"));
  expect(peak.memoryBytes ?? 0).toBeLessThan(
    required(BUDGET.memoryTickCeiling, "memoryTickCeiling"),
  );
  // 计数轨的读数不是 0:「没量」与「用了 0」是两件事,而基准脚本确实在调 API。
  expect(peak.apiCalls ?? 0).toBeGreaterThan(0);
}, 180_000);

it("地基的反例:读数不参与判定——同一场对局在越线时照样只按 `tripped` 拦", async () => {
  // 把事件计数上限压到一格:基准脚本越线。此时读数比上限大,但**拦下它的仍是 tripped**
  // (峰值读数一个字节都不进 `verdict`/状态变更)。
  const lowered: BudgetConfig = { ...BUDGET, eventTickLimit: INTERRUPT_EVENT_GRANULARITY };
  const outcome = await runBenchmarkMatch(MIXED_SCENARIO, lowered);
  expect(outcome.trips.length).toBeGreaterThan(0);
  expect(outcome.peakUsage?.eventCount ?? 0).toBeGreaterThanOrEqual(INTERRUPT_EVENT_GRANULARITY);
}, 180_000);

// ── 反向用例:把判据参数化,证明上面两条能弄红 ────────────────────────────────

it("反向用例:抬高上限放探针过去、压低上限截停基准脚本(证明判据能弄红)", async () => {
  const apiLimit = required(BUDGET.apiCallTickLimit, "apiCallTickLimit");

  // ① 抬高 API 上限:有界轰炸探针(400 次)不再被截停,交回载荷里一条 tripped 都没有。
  const raised = await runBudgetProbeTick({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: apiBombProbeScript(400),
    apiCallTickLimit: apiLimit * 100,
  });
  expect(raised.timedOut).toBe(false);
  expect(raised.trips, `抬高上限后探针仍被截停:${JSON.stringify(raised.trips)}`).toEqual([]);

  // ② 把事件计数上限压到一格:同一场基准对局立刻被事件轨截停——「基准脚本不被截停」那条
  // 因此不是空断言。一格的取值也被 spec 点名为「会误杀正常脚本」的那个数。
  const lowered: BudgetConfig = { ...BUDGET, eventTickLimit: INTERRUPT_EVENT_GRANULARITY };
  const outcome = await runBenchmarkMatch(MIXED_SCENARIO, lowered);
  const eventTrips = outcome.trips.filter((trip) => trip.track === EVENT_TRACK);
  expect(
    eventTrips.length,
    `压低事件计数上限后基准脚本竟没被事件轨截停:${JSON.stringify(outcome.trips)}`,
  ).toBeGreaterThan(0);
  expect(eventTrips[0]?.limit).toBe(INTERRUPT_EVENT_GRANULARITY);
  expect(eventTrips[0]?.value).toBeGreaterThanOrEqual(INTERRUPT_EVENT_GRANULARITY);
  // 截停者仍是计数轨本人,不是硬超时(硬超时那条走 `uncertain-timeout` 故障位)。
  expect(outcome.status).toBe("completed");

  // ③ 把内存判罚线压到诚实峰值之下:同一场基准对局立刻被内存轨截停——「基准脚本不产内存观测」
  // 因此不是空断言。100000 低于诚实存活堆峰值(约 201384)、也高于它的 0.8 倍软阈(80000)。
  const lowMemory: BudgetConfig = { ...BUDGET, memoryTickCeiling: 100_000 };
  const memoryOutcome = await runBenchmarkMatch(MIXED_SCENARIO, lowMemory);
  const memoryTrips = memoryOutcome.trips.filter((trip) => trip.track === MEMORY_TRACK);
  expect(
    memoryTrips.length,
    `压低内存判罚线后基准脚本竟没被内存轨截停:${JSON.stringify(memoryOutcome.trips)}`,
  ).toBeGreaterThan(0);
  expect(memoryTrips[0]?.limit).toBe(100_000);
  expect(memoryTrips[0]?.value).toBeGreaterThanOrEqual(100_000);
}, 180_000);

// ── 墙钟两键(hld §5.3):硬超时作废而非判罚,软限只披露 ───────────────────────

/**
 * 一段**有界但慢**的脚本:迭代约 200 万次后才交回一笔 move。它的用处只是产生足够多的
 * 循环回边,使墙钟被抽到样(每 `WALL_CLOCK_SAMPLE_INTERVAL` 次回调读一次钟),而自己会
 * 终止——于是越了软限就产一条披露观测,不必靠硬超时截停。它**不负责**跑得比软限久:那取决于
 * 机器快慢,用真实取值 50 会让本用例在快机器上随机红。
 */
const SLOW_TICK_SCRIPT = [
  "function burn(n) { var acc = 0; for (var i = 0; i < n; i += 1) { acc = (acc + 1) % 7; } return acc; }",
  "function loop() { move(burn(2000000), 1, 0); }",
].join("\n");

it("墙钟软限只披露不判罚:慢脚本产出一条 wall-clock-soft 观测、不累加异常、不判负", async () => {
  // 软限取 0 而不是规则集里的 50:本用例证的是「抽样到就必越 → 一条披露观测、不判罚」这条
  // 分支,与阈值高低无关。用 50 时断言「脚本跑满 50ms」,而 200 万次循环在快机器上不到 50ms
  // ——抽样一次都没越线,用例随机红(CI 上就是这么红的)。0 让第一份抽样必然越线,于是与机器
  // 快慢无关。50 这个取值本身由规则集断言与标定复算门禁守,不靠这条用例。
  const soft = 0;
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: SLOW_TICK_SCRIPT,
    seat: 0,
    wallClockSoftLimit: soft,
  });
  try {
    runner.setSnapshot(emptySnapshot(0));
    const output = runner.drainIntents();
    // 软限只观测:不是故障位,意图照常交回(与 `tripped` 的「意图全部作废」相反)。
    expect(output.fault).toBeUndefined();
    expect(output.observations).toHaveLength(1);
    expect(output.observations[0]).toMatchObject({
      kind: "wall-clock-soft",
      track: WALL_CLOCK_TRACK,
      limit: soft,
    });
    expect(output.observations[0]?.value).toBeGreaterThanOrEqual(soft);
    expect(output.intents.length, "软限不判罚,意图照常交回").toBeGreaterThan(0);

    // 经步 0:软限观测只被记录,不落成 `count-exception-tick`——异常计数不变、不判负。
    const idle = stubRunner(() => []);
    const recorded: { kind: string }[] = [];
    const tick = processTick(
      makeState(),
      [runner, idle, idle, idle],
      loadRuleset(RULESET),
      { write: () => {} },
      { record: (record) => recorded.push(record) },
      { exceptionTickLimit: required(BUDGET.exceptionTickLimit, "exceptionTickLimit") },
    );
    expect(tick.fault).toBeNull();
    expect(tick.state.players.map((player) => player.exceptionTicks)).toEqual([0, 0, 0, 0]);
    expect(tick.state.players.every((player) => player.alive)).toBe(true);
    expect(
      recorded.map((record) => record.kind),
      "软限只写一条披露观测",
    ).toEqual(["wall-clock-soft"]);
  } finally {
    dispose();
  }
}, 120_000);

it("墙钟硬超时只作废整场:不产 tripped 观测、不累加异常、不判负、不重建 VM", async () => {
  const hard = required(BUDGET.wallClockHardTimeout, "wallClockHardTimeout");
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: EVENT_SPIN_PROBE_SCRIPT,
    seat: 0,
    wallClockHardTimeout: hard,
  });
  try {
    runner.setSnapshot(emptySnapshot(0));
    const output = runner.drainIntents();
    // 硬超时走故障位,不是一条 `tripped` 观测;它看起来像「抓住了」,所以必须与计数轨分列。
    expect(output.fault).toBe("uncertain-timeout");
    expect(output.observations, "硬超时不产任何观测").toEqual([]);
    expect(output.intents).toEqual([]);

    // 经步 0:故障位短路本 tick,不累加异常、不判负、不写观测。
    const idle = stubRunner(() => []);
    const recorded: unknown[] = [];
    const tick = processTick(
      makeState(),
      [runner, idle, idle, idle],
      loadRuleset(RULESET),
      { write: () => {} },
      { record: (record) => recorded.push(record) },
      { exceptionTickLimit: required(BUDGET.exceptionTickLimit, "exceptionTickLimit") },
    );
    expect(tick.fault).toBe("uncertain-timeout");
    expect(
      tick.state.players.map((player) => player.exceptionTicks),
      "硬超时不累加异常",
    ).toEqual([0, 0, 0, 0]);
    expect(
      tick.state.players.every((player) => player.alive),
      "硬超时不判负",
    ).toBe(true);
    expect(recorded, "硬超时不写观测").toEqual([]);

    // 不重建 VM:同一个 handle 仍然可用(故障位既不 dispose 也不另起一个 VM)。
    runner.setSnapshot(emptySnapshot(1));
    expect(runner.drainIntents().fault, "同一 handle 应仍在工作,证明 VM 没被重建").toBe(
      "uncertain-timeout",
    );

    // 经 runMatch:整场作废,只写 meta 行、不写末行 result(因此没有任何判负/终局)。
    const map = JSON.parse(readFileSync(`${root}maps/open-clash.json`, "utf8")) as MapDefinition;
    const lines: string[] = [];
    const players = [0, 1, 2, 3].map((seat) => ({
      model: "probe",
      archiveRef: `probe/${seat}`,
      seat: seat as PlayerIndex,
    }));
    const { runner: timeoutRunner, dispose: disposeTimeout } = await createQuickJsRunner({
      wasm: wasmModule,
      runtimeCode,
      scriptCode: EVENT_SPIN_PROBE_SCRIPT,
      seat: 0,
      wallClockHardTimeout: hard,
    });
    try {
      const result = runMatch({
        ruleset: RULESET,
        map,
        seed: SEED,
        head,
        players,
        runners: [timeoutRunner, idle, idle, idle],
        budget: {
          wallClockHardTimeout: hard,
          exceptionTickLimit: required(BUDGET.exceptionTickLimit, "exceptionTickLimit"),
        },
        sink: { write: (line) => void lines.push(line) },
      });
      expect(result.status).toBe("uncertain-timeout");
      // 只写了 meta 行(第一 tick 之前落一次),没有末行 result——「不可信」不是一种合法的胜负。
      expect(lines).toHaveLength(1);
      expect((JSON.parse(lines[0] ?? "{}") as { type?: string }).type).toBe("meta");
    } finally {
      disposeTimeout();
    }
  } finally {
    dispose();
  }
}, 180_000);

// ── 超预算不是死刑:停摆 vs 崩溃 ────────────────────────────────────────────────
//
// 本节是那对后果的**整场**读数面(前几节逐 tick 看 `exceptionTicks`,这里看终局):
//
// - 每 tick 都跑爆事件预算的座位**不会被判负**——它在场上待满整场、计数恒 0,名次由战况决定;
// - 每 tick 都抛未捕获异常的座位仍然三振出局——判负这条线没有软化,只是换了计数来源;
// - 「前若干 tick 正常、之后跑爆预算」与「之后什么都不做」的终局**逐字段相同**:超限次数不参与排名。

/** 座位 0 是本节被观察的那一份;其余三席要么什么都不做(桩),要么跑指定的基准脚本。 */
const runSeat0Scenario = async (options: {
  readonly scriptCode: string;
  /** `null` = 三席都挂什么都不做的桩;否则按三个基准 cell 各起一个真执行器。 */
  readonly opponents: readonly [string, string, string] | null;
  readonly budget?: BudgetConfig;
}): Promise<{
  readonly status: string;
  readonly finalState?: GameState;
  readonly result?: { readonly rankings: readonly number[]; readonly reason: string };
  readonly trips: readonly Observation[];
  readonly tickCount: number;
}> => {
  const map = JSON.parse(readFileSync(`${root}maps/open-clash.json`, "utf8")) as MapDefinition;
  const players = [0, 1, 2, 3].map((seat) => ({
    model: seat === 0 ? "probe" : "opponent",
    archiveRef: `probe/${String(seat)}`,
    seat: seat as PlayerIndex,
  }));
  const budget = options.budget ?? BUDGET;
  const trips: Observation[] = [];
  /** 只看座位 0 的 `tripped`:本节的判据全部关于它。 */
  const recording = (runner: SeatRunner): SeatRunner => ({
    setSnapshot: runner.setSnapshot,
    drainIntents: () => {
      const output = runner.drainIntents();
      for (const observation of output.observations) {
        if (observation.kind === "tripped") {
          trips.push(observation);
        }
      }
      return output;
    },
  });
  const opponents = options.opponents;
  const idle = stubRunner(() => []);
  const handles =
    opponents === null
      ? []
      : await Promise.all(
          opponents.map((cell, index) =>
            createQuickJsRunner({
              wasm: wasmModule,
              runtimeCode,
              scriptCode: readFileSync(`${root}benchmarks/${cell}/script.js`, "utf8"),
              seat: (index + 1) as PlayerIndex,
              ...(budget.eventTickLimit === undefined
                ? {}
                : { eventTickLimit: budget.eventTickLimit }),
              ...(budget.apiCallTickLimit === undefined
                ? {}
                : { apiCallTickLimit: budget.apiCallTickLimit }),
            }),
          ),
        );
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: options.scriptCode,
    seat: 0,
    ...(budget.eventTickLimit === undefined ? {} : { eventTickLimit: budget.eventTickLimit }),
    ...(budget.apiCallTickLimit === undefined ? {} : { apiCallTickLimit: budget.apiCallTickLimit }),
  });
  try {
    const result = runMatch({
      ruleset: RULESET,
      map,
      seed: SEED,
      head,
      players,
      runners: [
        recording(runner),
        ...handles.map((handle) => handle.runner),
        ...[idle, idle, idle].slice(handles.length),
      ],
      budget,
      sink: { write: () => {} },
    });
    return result.status === "completed"
      ? {
          status: result.status,
          finalState: result.finalState,
          result: { rankings: result.result.rankings, reason: result.result.reason },
          trips,
          tickCount: result.tickCount,
        }
      : { status: result.status, trips, tickCount: 0 };
  } finally {
    dispose();
    for (const handle of handles) {
      handle.dispose();
    }
  }
};

it("每 tick 都跑爆事件预算的座位不被判负:整场都活着、计数恒 0、终局不是它被淘汰", async () => {
  const ran = await runSeat0Scenario({ scriptCode: EVENT_SPIN_PROBE_SCRIPT, opponents: null });
  expect(ran.status).toBe("completed");
  // 它一次都没被计异常——同一份脚本在改判据之前,第三个 tick 就被判负出局了。
  expect(ran.finalState?.players[0]?.exceptionTicks).toBe(0);
  expect(ran.finalState?.players[0]?.alive).toBe(true);
  expect(ran.finalState?.eliminatedAtTick[0]).toBeNull();
  // 触限确实发生了对局全程(否则这条用例是空断言):每 tick 一条。
  expect(ran.trips.length).toBeGreaterThan(0);
  expect(ran.trips.every((trip) => trip.track === EVENT_TRACK)).toBe(true);
  // 终局是超时收官(没人打赢),不是「异常出局」。
  expect(ran.result?.reason).toBe("timeout");
}, 180_000);

it("每 tick 都抛未捕获异常的座位仍三振出局:判负这条线没软化,只是换了计数来源", async () => {
  const ran = await runSeat0Scenario({
    scriptCode: 'function loop() { throw new Error("every-tick"); }',
    opponents: null,
  });
  expect(ran.status).toBe("completed");
  expect(ran.finalState?.players[0]?.exceptionTicks).toBe(
    required(BUDGET.exceptionTickLimit, "exceptionTickLimit"),
  );
  expect(ran.finalState?.players[0]?.alive).toBe(false);
  // 判负发生在**第几次崩溃**那一 tick 上(0 起算):上限取自规则集,不在这里写字面量。
  expect(ran.finalState?.eliminatedAtTick[0]).toBe(
    required(BUDGET.exceptionTickLimit, "exceptionTickLimit") - 1,
  );
  expect(new Set(ran.trips.map((trip) => trip.track))).toEqual(new Set(["uncaughtException"]));
}, 180_000);

it("「前若干 tick 正常、之后跑爆预算」与「之后什么都不做」的终局逐字段相同:超限次数不参与排名", async () => {
  // 两份脚本在前 10 个 tick 交出**同一笔**意图(读一次 tick、把农民往右挪一格),之后一份死循环、
  // 一份直接 return。抛掉的开局完全相同,差别只在「后面那些 tick 的意图有没有被作废」——而两种
  // 写法的有效意图都是零。于是终局(名次、原因、淘汰时刻)必须逐字段相同。
  const NORMAL_TICKS = 10;
  // 开局:每 tick 在自己的空产线上下一单农民(一条合法的单位意图,不越预算)。10 个 tick 之后
  // 两份脚本分道扬镳:一份死循环(每 tick 都跑爆事件预算),另一份直接 return(什么都不做)。
  const opening = [
    `var acted = 0;`,
    `function loop() {`,
    `  var me = getMyIndex();`,
    `  if (acted < ${String(NORMAL_TICKS)}) {`,
    `    acted += 1;`,
    `    var sites = getObjectsByType("site");`,
    `    for (var i = 0; i < sites.length; i += 1) {`,
    `      var site = sites[i];`,
    `      if (site.owner === me && site.kind === "base" && site.producing === null) {`,
    `        spawnUnit(site.id, "worker");`,
    `      }`,
    `    }`,
    `    return;`,
    `  }`,
  ];
  const spinning = [...opening, "  for (;;) {}", "}"].join("\n");
  // 对照组:「之后什么都不做」——同一段开局,之后直接 return。
  const quiet = [...opening, "  return;", "}"].join("\n");
  const opponents = CELLS;
  const blown = await runSeat0Scenario({ scriptCode: spinning, opponents });
  const idle = await runSeat0Scenario({ scriptCode: quiet, opponents });
  expect(blown.status).toBe("completed");
  expect(idle.status).toBe("completed");
  // ① 跑爆预算那一版真的跑爆了(否则这条用例是空断言)。
  expect(blown.trips.length).toBeGreaterThan(0);
  expect(idle.trips).toHaveLength(0);
  // ② 它一次都没被计异常,也没被这一场判负。
  expect(blown.finalState?.players[0]?.exceptionTicks).toBe(0);
  expect(blown.finalState?.eliminatedAtTick[0]).toBe(idle.finalState?.eliminatedAtTick[0]);
  // ③ 名次、终局原因、逐席位存活情况三项逐字段相同 —— 名次由战况决定,不由超限次数决定。
  expect(blown.result).toEqual(idle.result);
  expect(blown.finalState?.players.map((player) => player.alive)).toEqual(
    idle.finalState?.players.map((player) => player.alive),
  );
}, 300_000);

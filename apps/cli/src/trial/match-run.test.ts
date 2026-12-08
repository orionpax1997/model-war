/**
 * 试跑单场的 trip 记录：经真实 `runMatch`、用"会报触限的桩执行器"覆盖。
 *
 * 不起 VM：桩执行器在第 N 次交回时带一条 canned `tripped` 观测，断言记录器记下的
 * 座位/tick/轨名/读数/上限对不对、作废故障透不透得出来。真 VM 那一侧（计数准不准）
 * 由手工冒烟与 `gen-cli` e2e 覆盖——这里只钉"记录"这一层。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { MapDefinition, ReplayPlayerRef, Ruleset } from "@model-war/schema";
import { expect, it } from "vitest";

import { runTrialMatch } from "./match-run.js";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

const ruleset = JSON.parse(readFileSync(join(repoRoot, "rulesets", "v2.json"), "utf8")) as Ruleset;
const map = JSON.parse(
  readFileSync(join(repoRoot, "maps", "corridor-split.json"), "utf8"),
) as MapDefinition;

const players = (["candidate", "bench-a", "bench-b", "bench-c"] as const).map(
  (model, seat): ReplayPlayerRef => ({
    model,
    archiveRef: `trial/${model}`,
    seat: seat as ReplayPlayerRef["seat"],
  }),
);

/**
 * 会报触限的桩：`trips` 按"第几次交回"排期，每条 `{ at, observation }` 在第 at 次
 * `drainIntents` 时带出；`faultAt` 给定时在第 faultAt 次交回作废故障位。
 * 其余每次都交回空意图（原地待命），与真沙箱"超限作废本 tick 意图"同形。
 */
const recordingStub = (options: {
  readonly trips?: readonly {
    readonly at: number;
    readonly track: string;
    readonly value: number;
    readonly limit: number;
  }[];
  readonly faultAt?: number;
}) => {
  let calls = 0;
  return {
    setSnapshot: (_snapshot: unknown): void => {},
    drainIntents: () => {
      calls += 1;
      if (options.faultAt !== undefined && calls === options.faultAt) {
        return { intents: [], observations: [], fault: "uncertain-timeout" as const };
      }
      const observations = (options.trips ?? [])
        .filter((trip) => trip.at === calls)
        .map((trip) => ({
          kind: "tripped" as const,
          track: trip.track,
          value: trip.value,
          limit: trip.limit,
        }));
      return { intents: [], observations };
    },
  };
};

/**
 * 会报占用读数的桩：`usageAt` 按"第几次交回"给读数，其余 tick 什么都不带（缺席）。
 * 真沙箱那边早退路径正是这样（只带事件计数），于是聚合器必须容忍"有的 tick 没这个字段"。
 */
const usageStub = (usageAt: readonly { readonly at: number; readonly peak: unknown }[]) => {
  let calls = 0;
  return {
    setSnapshot: (_snapshot: unknown): void => {},
    drainIntents: () => {
      calls += 1;
      const peak = usageAt.find((entry) => entry.at === calls)?.peak;
      return {
        intents: [],
        observations: [],
        ...(peak === undefined ? {} : { peakUsage: peak as never }),
      };
    },
  };
};

const quiet = [recordingStub({}), recordingStub({}), recordingStub({}), recordingStub({})] as const;

it("候选座的触限被记下：座位/tick/轨名/读数/上限逐字对", { timeout: 30_000 }, () => {
  const runners = [
    recordingStub({
      trips: [{ at: 3, track: "eventTickLimit", value: 55000, limit: 50000 }],
    }),
    recordingStub({}),
    recordingStub({}),
    recordingStub({}),
  ] as const;
  const outcome = runTrialMatch({
    runners: [...runners],
    players: [...players],
    ruleset,
    map,
    seed: 101,
    budget: { exceptionTickLimit: 3, eventTickLimit: 50000, apiCallTickLimit: 800 },
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
    matchIndex: 1,
  });
  expect(outcome.fault).toBeNull();
  expect(outcome.trips).toHaveLength(1);
  expect(outcome.trips[0]).toEqual({
    matchIndex: 1,
    tick: 2,
    seat: 0,
    track: "eventTickLimit",
    value: 55000,
    limit: 50000,
  });
});

it("全场干净 → 无记录、无作废", { timeout: 30_000 }, () => {
  const outcome = runTrialMatch({
    runners: [...quiet],
    players: [...players],
    ruleset,
    map,
    seed: 101,
    budget: { exceptionTickLimit: 3, eventTickLimit: 50000, apiCallTickLimit: 800 },
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
    matchIndex: 0,
  });
  expect(outcome.fault).toBeNull();
  expect(outcome.trips).toEqual([]);
});

it("tick 归因按交回序：两次触限的 tick 差等于交回次数差", { timeout: 30_000 }, () => {
  const runners = [
    recordingStub({
      trips: [
        { at: 3, track: "eventTickLimit", value: 55000, limit: 50000 },
        { at: 8, track: "apiCallTickLimit", value: 812, limit: 800 },
      ],
    }),
    recordingStub({}),
    recordingStub({}),
    recordingStub({}),
  ] as const;
  const outcome = runTrialMatch({
    runners: [...runners],
    players: [...players],
    ruleset,
    map,
    seed: 101,
    budget: { exceptionTickLimit: 3, eventTickLimit: 50000, apiCallTickLimit: 800 },
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
    matchIndex: 0,
  });
  expect(outcome.trips).toHaveLength(2);
  expect(outcome.trips[1]?.tick).toBe((outcome.trips[0]?.tick ?? 0) + 5);
  expect(outcome.trips[1]?.track).toBe("apiCallTickLimit");
});

it("对手座位的触限也记下（记不记与判不判是两件事：判由 verdict 定）", { timeout: 30_000 }, () => {
  const runners = [
    recordingStub({}),
    recordingStub({}),
    recordingStub({
      trips: [{ at: 2, track: "eventTickLimit", value: 60000, limit: 50000 }],
    }),
    recordingStub({}),
  ] as const;
  const outcome = runTrialMatch({
    runners: [...runners],
    players: [...players],
    ruleset,
    map,
    seed: 101,
    budget: { exceptionTickLimit: 3, eventTickLimit: 50000, apiCallTickLimit: 800 },
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
    matchIndex: 0,
  });
  expect(outcome.trips).toHaveLength(1);
  expect(outcome.trips[0]?.seat).toBe(2);
});

it("作废故障透出来（墙钟硬超时那条轨：整场作废而非判罚）", { timeout: 30_000 }, () => {
  const runners = [
    recordingStub({}),
    recordingStub({ faultAt: 2 }),
    recordingStub({}),
    recordingStub({}),
  ] as const;
  const outcome = runTrialMatch({
    runners: [...runners],
    players: [...players],
    ruleset,
    map,
    seed: 101,
    budget: { exceptionTickLimit: 3, eventTickLimit: 50000, apiCallTickLimit: 800 },
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
    matchIndex: 0,
  });
  expect(outcome.fault).not.toBeNull();
});

it("空转的一局：候选座位的无得分来源读数随局返回（只观测，不带判定）", { timeout: 30_000 }, () => {
  const outcome = runTrialMatch({
    runners: [...quiet],
    players: [...players],
    ruleset,
    map,
    seed: 101,
    budget: { exceptionTickLimit: 3, eventTickLimit: 50000, apiCallTickLimit: 800 },
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
    matchIndex: 0,
  });
  expect(outcome.scoreSource.noScoreSource).toBe(true);
  expect(outcome.trips).toHaveLength(0);
});

/* ───────────────────── 无得分来源的**接线**（上面那条空转用例证明不了） ─────────────────────
 *
 * 空转一局里所有座位都没产出，于是「只观测候选座位」与「一个座位都不观测」在读数上完全一样——
 * 那条用例钉不住接线。真正钉得住的是把产出**按座位分开**：候选动 → 读数变；候选不动而别人动
 * → 读数不变。合成地图把两边都摆在一张 16×16 空场上，四方各一工人，产出只可能来自
 * `capturingStub` 让谁站上中立点位。
 */

const openTerrain = Array.from({ length: 16 }, () => ".".repeat(16));

/** 四方各一个主基地；4 号中立点贴着 0 号基地，5 号贴着 1 号基地。 */
const wiringMap: MapDefinition = {
  name: "trial-wiring",
  size: 16,
  rulesetMin: "v1",
  terrain: openTerrain,
  sites: [
    { id: 0, kind: "base", x: 1, y: 1, initialOwner: 0 },
    { id: 1, kind: "base", x: 14, y: 1, initialOwner: 1 },
    { id: 2, kind: "base", x: 14, y: 14, initialOwner: 2 },
    { id: 3, kind: "base", x: 1, y: 14, initialOwner: 3 },
    { id: 4, kind: "resource", x: 3, y: 1, initialOwner: null },
    { id: 5, kind: "resource", x: 12, y: 1, initialOwner: null },
  ],
  spawnUnits: [0, 1, 2, 3].map((owner) => ({ owner, type: "worker", offset: [1, 0] })),
  variantSlots: [],
};

/** 快照里这个桩要读的两栏（引擎的 `Snapshot` 不导出，桩只声明自己用到的那部分）。 */
type WireSnapshot = {
  readonly units: readonly { readonly id: number; readonly owner: number; readonly type: string }[];
  readonly sites: readonly {
    readonly id: number;
    readonly owner: number;
    readonly x: number;
    readonly y: number;
  }[];
};

/**
 * 会占点的桩：把自己的工人开到 `siteId` 那一格并站到易主为止，除此之外什么也不做。
 * 到达之前每 tick 重发 `moveTo`（已经在格上时它落空，工人不动），所以不需要路径规划。
 */
const capturingStub = (seat: number, siteId: number) => {
  let snapshot: WireSnapshot | null = null;
  return {
    setSnapshot: (latest: WireSnapshot): void => {
      snapshot = latest;
    },
    drainIntents: () => {
      const site = snapshot?.sites.find((candidate) => candidate.id === siteId);
      const worker = snapshot?.units.find((unit) => unit.owner === seat && unit.type === "worker");
      if (site === undefined || worker === undefined || site.owner === seat) {
        return { intents: [], observations: [] };
      }
      return {
        intents: [{ kind: "moveTo" as const, unitId: worker.id, x: site.x, y: site.y }],
        observations: [],
      };
    },
  };
};

it("接线：候选座位占下中立点位 → 读数记下这 1 次占点，不命中", { timeout: 30_000 }, () => {
  const outcome = runTrialMatch({
    runners: [capturingStub(0, 4), recordingStub({}), recordingStub({}), recordingStub({})],
    players: [...players],
    ruleset,
    map: wiringMap,
    seed: 101,
    budget: { exceptionTickLimit: 3, eventTickLimit: 50000, apiCallTickLimit: 800 },
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
    matchIndex: 0,
  });
  expect(outcome.scoreSource).toEqual({ delivered: 0, captures: 1, noScoreSource: false });
});

it("接线：他座位占下中立点位不算候选的得分来源 → 候选仍判命中", { timeout: 30_000 }, () => {
  const outcome = runTrialMatch({
    runners: [recordingStub({}), capturingStub(1, 5), recordingStub({}), recordingStub({})],
    players: [...players],
    ruleset,
    map: wiringMap,
    seed: 101,
    budget: { exceptionTickLimit: 3, eventTickLimit: 50000, apiCallTickLimit: 800 },
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
    matchIndex: 0,
  });
  expect(outcome.scoreSource).toEqual({ delivered: 0, captures: 0, noScoreSource: true });
});

it("行动事实只聚合候选：正常/API 超限载荷计 observed，截停/异常无载荷计 missing，effects 独立", () => {
  const errors = () => ({
    ERR_NOT_ENOUGH_RESOURCES: 0,
    ERR_INVALID_UNIT: 0,
    ERR_NOT_OWNER: 0,
    ERR_OUT_OF_RANGE: 0,
    ERR_INVALID_TARGET: 0,
    ERR_INVALID_SITE: 0,
    ERR_BAD_ARGS: 0,
  });
  const facts = {
    calls: { move: 2, moveTo: 0, attack: 0, harvest: 0, transfer: 0, spawnUnit: 0 },
    errors: {
      move: { ...errors(), ERR_BAD_ARGS: 1 },
      moveTo: errors(),
      attack: errors(),
      harvest: errors(),
      transfer: errors(),
      spawnUnit: errors(),
    },
  };
  const scripted = (seat: number) => {
    let tick = 0;
    let unitId = -1;
    return {
      setSnapshot: (snapshot: {
        readonly tick: number;
        readonly units: readonly { readonly id: number; readonly owner: number }[];
      }) => {
        tick = snapshot.tick;
        unitId = snapshot.units.find((unit) => unit.owner === seat)?.id ?? -1;
      },
      drainIntents: () => ({
        intents:
          tick === 0 ? [{ kind: "move" as const, unitId, dx: -1 as const, dy: 0 as const }] : [],
        observations:
          tick === 1 || tick === 2 || tick === 3
            ? [
                {
                  kind: "tripped" as const,
                  track:
                    tick === 1
                      ? "apiCallTickLimit"
                      : tick === 2
                        ? "eventTickLimit"
                        : "uncaughtException",
                  value: 2,
                  limit: 1,
                },
              ]
            : [],
        ...(tick === 2 || tick === 3 ? {} : { actionFacts: facts }),
      }),
    };
  };
  const outcome = runTrialMatch({
    runners: [scripted(0), scripted(1), recordingStub({}), recordingStub({})],
    players,
    ruleset: { ...ruleset, tickLimit: 5 },
    map: wiringMap,
    seed: 101,
    budget: {},
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
    matchIndex: 0,
  });
  expect(outcome).toMatchObject({
    actionFacts: {
      complete: false,
      observedTicks: 3,
      missingTicks: 2,
      calls: { move: 6, moveTo: 0, attack: 0, harvest: 0, transfer: 0, spawnUnit: 0 },
      errors: { ...facts.errors, move: { ...errors(), ERR_BAD_ARGS: 3 } },
      effects: {
        movedSteps: 1,
        harvestedAmount: 0,
        deliveredAmount: 0,
        captureEvents: 0,
        productionOrdersStarted: 0,
      },
    },
  });
  expect(outcome.scoreSource).toEqual({ delivered: 0, captures: 0, noScoreSource: true });
});

it("末 tick 宿主效果独立于旧快照 tracker，交付/采集/订单/易主只归候选，缺 payload 不抹 effects", () => {
  const world: MapDefinition = {
    ...wiringMap,
    sites: [
      ...wiringMap.sites.map((site) => ({
        ...site,
        initialOwner: site.id === 4 ? 0 : site.id === 5 ? 1 : site.initialOwner,
      })),
      { id: 6, kind: "resource", x: 4, y: 1, initialOwner: null },
    ],
    spawnUnits: [
      { owner: 0, type: "worker", offset: [1, 0] },
      { owner: 0, type: "worker", offset: [3, 0] },
      { owner: 1, type: "worker", offset: [-1, 0] },
    ],
  };
  const economicRunner = (seat: number, siteId: number) => {
    let tick = 0;
    let unitId = -1;
    return {
      setSnapshot: (snapshot: {
        readonly tick: number;
        readonly units: readonly { readonly owner: number; readonly id: number }[];
      }) => {
        tick = snapshot.tick;
        unitId = snapshot.units.find((unit) => unit.owner === seat)?.id ?? -1;
      },
      drainIntents: () => ({
        intents:
          tick === 0
            ? [{ kind: "harvest" as const, unitId, siteId }]
            : [
                { kind: "transfer" as const, unitId },
                { kind: "spawnUnit" as const, baseId: seat, unitType: "worker" as const },
              ],
        observations: [],
      }),
    };
  };
  const outcome = runTrialMatch({
    runners: [economicRunner(0, 4), economicRunner(1, 5), recordingStub({}), recordingStub({})],
    players,
    ruleset: { ...ruleset, tickLimit: 2, captureTicks: 2, harvestRate: 3 },
    map: world,
    seed: 101,
    matchIndex: 0,
    budget: {},
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
  });
  expect(outcome.scoreSource).toEqual({ delivered: 0, captures: 0, noScoreSource: true });
  expect(outcome.actionFacts).toMatchObject({
    complete: false,
    observedTicks: 0,
    missingTicks: 2,
    effects: {
      movedSteps: 0,
      harvestedAmount: 3,
      deliveredAmount: 3,
      captureEvents: 1,
      productionOrdersStarted: 1,
    },
  });
});

it("终局采用末 tick 真实控制权和四兵种存活造价，权重与造价来自当局 ruleset", () => {
  const outcome = runTrialMatch({
    runners: [capturingStub(0, 4), recordingStub({}), recordingStub({}), recordingStub({})],
    players,
    ruleset: {
      ...ruleset,
      tickLimit: 1,
      captureTicks: 1,
      baseScore: 10,
      resourceScore: 3,
      unitCostDivisor: 7,
      worker: { ...ruleset.worker, cost: 6 },
      melee: { ...ruleset.melee, cost: 10 },
      ranged: { ...ruleset.ranged, cost: 14 },
      cavalry: { ...ruleset.cavalry, cost: 18 },
    },
    map: {
      ...wiringMap,
      spawnUnits: [
        { owner: 0, type: "worker", offset: [1, 0] },
        { owner: 0, type: "melee", offset: [0, 1] },
        { owner: 0, type: "ranged", offset: [1, 1] },
        { owner: 0, type: "cavalry", offset: [0, 2] },
        { owner: 1, type: "worker", offset: [-1, 0] },
      ],
    },
    seed: 101,
    matchIndex: 0,
    budget: {},
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
  });
  // 旧 tracker 没有下一帧，仍无占点读数；终局已在 tick0 结算易主。
  expect(outcome.scoreSource.captures).toBe(0);
  expect(outcome.terminalSummary).toMatchObject({
    tick: 1,
    reason: "timeout",
    weights: { baseScore: 10, resourceScore: 3, unitCostDivisor: 7 },
    unitCosts: { worker: 6, melee: 10, ranged: 14, cavalry: 18 },
  });
  expect(outcome.terminalSummary?.players[0]).toEqual({
    seat: 0,
    player: "candidate",
    controlledBases: 1,
    controlledResources: 1,
    survivingUnits: { worker: 1, melee: 1, ranged: 1, cavalry: 1 },
    survivingUnitCost: 48,
    score: { bases: 10, resources: 3, units: 6 },
    territoryScore: 19,
    rank: 1,
    rankPoints: 3,
    alive: true,
    eliminatedAtTick: null,
  });
});

it("全部点位控制提前胜利：终局 tick 计已执行数，获胜与自然淘汰如实保存", () => {
  const outcome = runTrialMatch({
    runners: [recordingStub({}), recordingStub({}), recordingStub({}), recordingStub({})],
    players,
    ruleset,
    map: {
      ...wiringMap,
      sites: wiringMap.sites.map((site) => ({ ...site, initialOwner: 0 })),
      spawnUnits: [{ owner: 0, type: "worker", offset: [1, 0] }],
    },
    seed: 202,
    matchIndex: 1,
    budget: {},
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
  });
  expect(outcome.terminalSummary).toMatchObject({ seed: 202, tick: 1, reason: "victory" });
  expect(
    outcome.terminalSummary?.players.map(({ rank, rankPoints, alive, eliminatedAtTick }) => ({
      rank,
      rankPoints,
      alive,
      eliminatedAtTick,
    })),
  ).toEqual([
    { rank: 1, rankPoints: 3, alive: true, eliminatedAtTick: null },
    { rank: 2, rankPoints: 1, alive: false, eliminatedAtTick: 0 },
    { rank: 2, rankPoints: 1, alive: false, eliminatedAtTick: 0 },
    { rank: 2, rankPoints: 1, alive: false, eliminatedAtTick: 0 },
  ]);
  expect(outcome.terminalSummary?.players[0].score).toEqual({ bases: 16, resources: 2, units: 0 });
});

it("异常淘汰后的捷径获胜：存活优先、后出局优先、并列占用名次并均分积分", () => {
  const trip = (at: number) =>
    recordingStub({ trips: [{ at, track: "uncaughtException", value: 1, limit: 0 }] });
  const outcome = runTrialMatch({
    runners: [trip(1), trip(2), trip(2), recordingStub({})],
    players,
    ruleset,
    map: wiringMap,
    seed: 303,
    matchIndex: 2,
    budget: { exceptionTickLimit: 1 },
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
  });
  expect(outcome.terminalSummary).toMatchObject({ tick: 2, reason: "shortcut" });
  expect(
    outcome.terminalSummary?.players.map(
      ({ territoryScore, rank, rankPoints, alive, eliminatedAtTick }) => ({
        territoryScore,
        rank,
        rankPoints,
        alive,
        eliminatedAtTick,
      }),
    ),
  ).toEqual([
    { territoryScore: 0, rank: 4, rankPoints: 0, alive: false, eliminatedAtTick: 0 },
    { territoryScore: 0, rank: 2, rankPoints: 1.5, alive: false, eliminatedAtTick: 1 },
    { territoryScore: 0, rank: 2, rankPoints: 1.5, alive: false, eliminatedAtTick: 1 },
    { territoryScore: 4, rank: 1, rankPoints: 3, alive: true, eliminatedAtTick: null },
  ]);
});

it("四方同 tick 淘汰仍保存真实 all-eliminated 并列结果，墙钟作废没有终局摘要", () => {
  const trip = () =>
    recordingStub({ trips: [{ at: 3, track: "uncaughtException", value: 1, limit: 0 }] });
  const options = {
    players,
    ruleset,
    map: wiringMap,
    seed: 101,
    matchIndex: 0,
    budget: { exceptionTickLimit: 1 },
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
  } satisfies Omit<Parameters<typeof runTrialMatch>[0], "runners">;
  const completed = runTrialMatch({ ...options, runners: [trip(), trip(), trip(), trip()] });
  expect(completed.terminalSummary).toMatchObject({ tick: 3, reason: "all-eliminated" });
  for (const player of completed.terminalSummary?.players ?? []) {
    expect(player).toMatchObject({
      territoryScore: 0,
      rank: 1,
      rankPoints: 1.5,
      alive: false,
      eliminatedAtTick: 2,
      // 异常淘汰清点位但保留场上单位；必须如实计造价，不以 alive=false 补零。
      controlledBases: 0,
      controlledResources: 0,
      survivingUnitCost: 4,
    });
  }
  const uncertain = runTrialMatch({
    ...options,
    runners: [
      recordingStub({ faultAt: 2 }),
      recordingStub({}),
      recordingStub({}),
      recordingStub({}),
    ],
  });
  expect(uncertain.fault).toEqual({ tick: 1 });
  expect(uncertain).not.toHaveProperty("terminalSummary");
});

it("timeout 存活优先于已淘汰高分方，异常留下的真实兵力和正领土分不补零", () => {
  const outcome = runTrialMatch({
    runners: [
      recordingStub({ trips: [{ at: 1, track: "uncaughtException", value: 1, limit: 0 }] }),
      recordingStub({}),
      recordingStub({}),
      recordingStub({}),
    ],
    players,
    ruleset: { ...ruleset, tickLimit: 2 },
    map: {
      ...wiringMap,
      spawnUnits: [
        { owner: 0, type: "cavalry", offset: [1, 0] },
        { owner: 0, type: "cavalry", offset: [0, 1] },
      ],
    },
    seed: 101,
    matchIndex: 0,
    budget: { exceptionTickLimit: 1 },
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
  });
  expect(outcome.terminalSummary).toMatchObject({ tick: 2, reason: "timeout" });
  expect(outcome.terminalSummary?.players[0]).toMatchObject({
    survivingUnits: { worker: 0, melee: 0, ranged: 0, cavalry: 2 },
    survivingUnitCost: 32,
    score: { bases: 0, resources: 0, units: 5 },
    territoryScore: 5,
    rank: 4,
    rankPoints: 0,
    alive: false,
    eliminatedAtTick: 0,
  });
  expect(
    outcome.terminalSummary?.players
      .slice(1)
      .map(({ territoryScore, rank, rankPoints }) => ({ territoryScore, rank, rankPoints })),
  ).toEqual([
    { territoryScore: 4, rank: 1, rankPoints: 2 },
    { territoryScore: 4, rank: 1, rankPoints: 2 },
    { territoryScore: 4, rank: 1, rankPoints: 2 },
  ]);
});

// ── 占用读数：只对候选座位聚合，且逐 tick 取更坏值 ─────────────────────────────
//
// 这两条钉的是"聚合"这一层：读数不是最后一 tick 的瞬时值，也不是四个座位的最大值（对手座位的
// 占用不是候选的账）。真沙箱的计数准不准由 `packages/engine` 的 `quickjs.test.ts` 覆盖。

it("候选座位的占用读数逐 tick 取更坏值，缺席的 tick 不把已有读数抹掉", { timeout: 30_000 }, () => {
  const runners = [
    usageStub([
      { at: 1, peak: { eventCount: 30000, apiCalls: 100 } },
      // 第 2 次什么都不带（早退路径的形状）：不该把上面那两个数清掉。
      { at: 3, peak: { eventCount: 48000 } },
      { at: 4, peak: { eventCount: 12000, apiCalls: 640 } },
    ]),
    recordingStub({}),
    recordingStub({}),
    recordingStub({}),
  ] as const;
  const outcome = runTrialMatch({
    runners: [...runners],
    players: [...players],
    ruleset,
    map,
    seed: 101,
    budget: { exceptionTickLimit: 3, eventTickLimit: 50000, apiCallTickLimit: 800 },
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
    matchIndex: 0,
  });
  // 事件:30000 → 48000 → 48000（12000 更小，不覆盖）；
  // API:100 → 640；
  // 内存:一次都没采到 → 缺席，不是 0。
  expect(outcome.peakUsage).toEqual({ eventCount: 48000, apiCalls: 640 });
});

it("对手座位的占用读数不进候选的账（与触限只看候选座位同一条纪律）", { timeout: 30_000 }, () => {
  const runners = [
    usageStub([{ at: 1, peak: { eventCount: 12000 } }]),
    recordingStub({}),
    usageStub([{ at: 1, peak: { eventCount: 49000 } }]),
    recordingStub({}),
  ] as const;
  const outcome = runTrialMatch({
    runners: [...runners],
    players: [...players],
    ruleset,
    map,
    seed: 101,
    budget: { exceptionTickLimit: 3, eventTickLimit: 50000, apiCallTickLimit: 800 },
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
    matchIndex: 0,
  });
  expect(outcome.peakUsage?.eventCount).toBe(12000);
});

it("一次读数都没采到 → peakUsage 缺席（不补零）", { timeout: 30_000 }, () => {
  const outcome = runTrialMatch({
    runners: [...quiet],
    players: [...players],
    ruleset,
    map,
    seed: 101,
    budget: { exceptionTickLimit: 3, eventTickLimit: 50000, apiCallTickLimit: 800 },
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
    matchIndex: 0,
  });
  expect(outcome.peakUsage).toBeUndefined();
});

// ── 试跑事实的三处扩展：兵种分解 / 资源曲线 / 经济死亡 ─────────────────────────
//
// 三条都只经真实 `runMatch` + 桩执行器（不起 VM）：要钉的是「宿主记下来的与引擎真发生的一致」，
// 不是沙箱计数（那一侧归 `packages/engine` 的 `quickjs.test.ts`）。

/** 每 tick 都往自己的主基地下一单、只造一种兵。 */
const spawningStub = (seat: number, unitType: "worker" | "melee") => ({
  setSnapshot: (_snapshot: unknown): void => {},
  drainIntents: () => ({
    intents: [{ kind: "spawnUnit" as const, baseId: seat, unitType }],
    observations: [],
  }),
});

const sumOrders = (orders: {
  readonly worker: number;
  readonly melee: number;
  readonly ranged: number;
  readonly cavalry: number;
}): number => orders.worker + orders.melee + orders.ranged + orders.cavalry;

it("兵种分解对得上：只造农民的那局只有农民，只造近战的那局只有近战", { timeout: 30_000 }, () => {
  const run = (unitType: "worker" | "melee") =>
    runTrialMatch({
      runners: [spawningStub(0, unitType), recordingStub({}), recordingStub({}), recordingStub({})],
      players: [...players],
      ruleset,
      map: wiringMap,
      seed: 101,
      matchIndex: 0,
      budget: {},
      head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
    });
  const workers = run("worker").actionFacts;
  expect(workers.productionOrders.worker).toBeGreaterThan(0);
  expect({
    melee: workers.productionOrders.melee,
    ranged: workers.productionOrders.ranged,
    cavalry: workers.productionOrders.cavalry,
  }).toEqual({ melee: 0, ranged: 0, cavalry: 0 });
  // 分解只是那一栏总数的另一种写法：两项在写侧同一处累加，和恒等于总数。
  expect(sumOrders(workers.productionOrders)).toBe(workers.effects.productionOrdersStarted);

  const melee = run("melee").actionFacts;
  expect(melee.productionOrders.melee).toBeGreaterThan(0);
  expect({
    worker: melee.productionOrders.worker,
    ranged: melee.productionOrders.ranged,
    cavalry: melee.productionOrders.cavalry,
  }).toEqual({ worker: 0, ranged: 0, cavalry: 0 });
  expect(sumOrders(melee.productionOrders)).toBe(melee.effects.productionOrdersStarted);
});

it(
  "资源曲线：采样窗口等于调度到的 tick 数，安静的一局最长停滞是窗口减一",
  { timeout: 30_000 },
  () => {
    const outcome = runTrialMatch({
      runners: [...quiet],
      players: [...players],
      ruleset: { ...ruleset, tickLimit: 5 },
      map: wiringMap,
      seed: 101,
      matchIndex: 0,
      budget: {},
      head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
    });
    const curve = outcome.resourceCurve;
    if (curve === undefined) throw new Error("资源曲线缺席：一帧快照都没采到");
    // 一回合一帧（步 0 的 setSnapshot），窗口就是这一局跑过的 tick 数。
    expect(curve.observedTicks).toBe(5);
    // 什么都不干 → 资源一条直线；开局值从规则集现读，不复制到测试里。
    expect({ min: curve.min, max: curve.max }).toEqual({
      min: ruleset.initialResources,
      max: ruleset.initialResources,
    });
    expect(curve.longestStagnationTicks).toBe(curve.observedTicks - 1);
  },
);

it("资源曲线分开最低与最高：会花钱的一局下限低于开局，上限仍是开局", { timeout: 30_000 }, () => {
  const outcome = runTrialMatch({
    runners: [spawningStub(0, "worker"), recordingStub({}), recordingStub({}), recordingStub({})],
    players: [...players],
    ruleset: { ...ruleset, tickLimit: 6 },
    map: wiringMap,
    seed: 101,
    matchIndex: 0,
    budget: {},
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
  });
  const curve = outcome.resourceCurve;
  if (curve === undefined) throw new Error("资源曲线缺席：一帧快照都没采到");
  // 只花钱不采集：最高就是开局那一刻，最低是最后一单之后剩下的。
  expect(curve.max).toBe(ruleset.initialResources);
  expect(curve.min).toBeLessThan(ruleset.initialResources);
  expect(curve.min).toBeGreaterThanOrEqual(0);
});

it(
  "经济死亡进观测：没有农民且资源不够 → 记下首发那一 tick；有农民 → null",
  { timeout: 30_000 },
  () => {
    const base = {
      players: [...players],
      map: wiringMap,
      seed: 101,
      matchIndex: 0,
      budget: {},
      head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
    } satisfies Omit<Parameters<typeof runTrialMatch>[0], "runners" | "ruleset">;
    // 资源追不上一个农民工钱、也没有任何农民 → 判据在第一个结算完的 tick 就成立。
    const dead = runTrialMatch({
      ...base,
      runners: [recordingStub({}), recordingStub({}), recordingStub({}), recordingStub({})],
      ruleset: { ...ruleset, tickLimit: 2, initialResources: ruleset.worker.cost - 1 },
      map: { ...wiringMap, spawnUnits: [] },
    });
    expect(dead.economyDeadAtTick).toBe(0);
    // 同一张图上有农民 → 这一栏是「没有」，写成 null 而不是 0（0 是「第 0 tick 死了」）。
    const alive = runTrialMatch({
      ...base,
      runners: [...quiet],
      ruleset: { ...ruleset, tickLimit: 2 },
    });
    expect(alive.economyDeadAtTick).toBeNull();
  },
);

it("作废场没有终局：经济死亡整栏缺席，采到的资源曲线照样交回", { timeout: 30_000 }, () => {
  const outcome = runTrialMatch({
    runners: [
      recordingStub({ faultAt: 2 }),
      recordingStub({}),
      recordingStub({}),
      recordingStub({}),
    ],
    players: [...players],
    ruleset,
    map: wiringMap,
    seed: 101,
    matchIndex: 0,
    budget: {},
    head: { runner: "stub", timezoneOffset: "+00:00", mapHash: "test" },
  });
  expect(outcome.fault).not.toBeNull();
  // 未知不写成「没发生」：那一栏整个不在，而不是 null。
  expect(outcome).not.toHaveProperty("economyDeadAtTick");
  // 作废发生在第 2 个 tick（下标 1）。采到的那两帧是真实观测，照旧交回——作废让「终局」未知，
  // 不让「已经采到的过程」变成未知。
  expect(outcome.resourceCurve?.observedTicks).toBe(2);
});

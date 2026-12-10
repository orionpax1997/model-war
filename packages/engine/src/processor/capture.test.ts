/**
 * 占领进度机(gdd §3.2《占领机制》):单轨累积 / 转轨重计 / 无人站立不衰减 / 同阵营保留不动 /
 * 达阈值易主并清零 / 推进速率取驱动者兵种的速度。
 *
 * 每条用例在注释里写明「改什么会让它红」。四条关键反例(无人站立改成清零、转轨重计改成沿用进度、
 * 把速率写死成 1、阈值判据 `>=` 改成 `>` / 阈值写死)分别落在下表。
 */

import { expect, it } from "vitest";
import type { Ruleset } from "@model-war/replay";

import { apply } from "../driver/apply.js";
import { loadRuleset, type RulesetView } from "../ruleset-loader/index.js";
import { stubRunner } from "../runner/stub.js";
import { processTick } from "./index.js";
import type { Intent } from "./intents.js";
import {
  UNIT_TYPES,
  type GameState,
  type Owner,
  type PlayerIndex,
  type Site,
  type Unit,
} from "../world/state.js";

/** 规则集取值与 `rulesets/v1.json` 同形;`captureTicks` 是 10,但代码里**不许**出现这个数字。 */
const RULESET: Ruleset = {
  tickLimit: 600,
  captureTicks: 10,
  initialResources: 16,
  harvestRate: 1,
  carryLimit: 20,
  resourcePerSite: 200,
  worker: { cost: 4, hp: 2, damage: 0, range: 1, speed: 1, spawnTicks: 2 },
  melee: { cost: 8, hp: 14, damage: 2, range: 1, speed: 1, spawnTicks: 4 },
  ranged: { cost: 8, hp: 4, damage: 3, range: 3, speed: 1, spawnTicks: 4 },
  cavalry: { cost: 12, hp: 10, damage: 4, range: 1, speed: 2, spawnTicks: 6 },
  baseScore: 4,
  resourceScore: 1,
  unitCostDivisor: 6,
  exceptionTickLimit: 0,
  eventTickLimit: 0,
  apiCallTickLimit: 0,
  memoryLimit: 0,
  memoryTickCeiling: 0,
  wallClockSoftLimit: 0,
  wallClockHardTimeout: 0,
  scriptSizeLimit: 0,
};

const unit = (id: number, owner: PlayerIndex, type: Unit["type"], x: number, y: number): Unit => ({
  id,
  owner,
  type,
  x,
  y,
  hp: 4,
  carrying: 0,
});

const base = (id: number, x: number, y: number, owner: Owner): Site => ({
  id,
  kind: "base",
  x,
  y,
  owner,
  progressOwner: -1,
  progress: 0,
  producing: null,
});

/** 给点位一条已有的轨道(基准状态用;推进由引擎做)。 */
const withProgress = (site: Site, progressOwner: Owner, progress: number): Site => ({
  ...site,
  progressOwner,
  progress,
});

/**
 * 四个座位各一个哨兵基地(id 900+seat、坐标远离用例单位)。
 *
 * 本文件测的是步 4,而 `processTick` 会跑完整条管线:没有它,那些「只有一方有单位」的用例会在
 * 步 5 把其余三席当作无兵无基地而淘汰掉,凭空多出 `player-eliminated` 事件。基地不会被摧毁、
 * 也不会被踏上(坐标远离单位),故它让步 5 在这些用例里恒为 no-op。
 */
const SEAT_BASES: readonly Site[] = [0, 1, 2, 3].map((seat) =>
  base(900 + seat, 900 + seat, 900, seat as Owner),
);

const makeState = (units: readonly Unit[], sites: readonly Site[], tick = 0): GameState => ({
  tick,
  size: 8,
  terrain: Array.from({ length: 8 }, () => Array.from({ length: 8 }, () => false)),
  players: [0, 1, 2, 3].map((index) => ({
    index: index as PlayerIndex,
    resources: 16,
    alive: true,
    exceptionTicks: 0,
  })),
  units,
  sites: [...sites, ...SEAT_BASES],
  nextId: 100,
  outcome: null,
  // 本用例四席都在,无人被淘汰。
  eliminatedAtTick: [null, null, null, null],
  firstContactTick: null,
  economyDeadAtTick: [null, null, null, null],
  truncatedAtTick: [null, null, null, null],
  captureTracks: [],
});

const SINK = { write: () => {} };

/** 按座位给四份策略(`undefined` 的座位交回空数组)。 */
const runners = (bySeat: readonly (readonly Intent[])[]) =>
  [0, 1, 2, 3].map((seat) => stubRunner(() => bySeat[seat] ?? []));

const step = (
  state: GameState,
  bySeat: readonly (readonly Intent[])[],
  ruleset: RulesetView = loadRuleset(RULESET),
) => processTick(state, runners(bySeat), ruleset, SINK);

const at = (state: GameState, id: number): Unit => {
  const found = state.units.find((item) => item.id === id);
  if (found === undefined) {
    throw new Error(`状态里没有单位 ${String(id)}`);
  }
  return found;
};

it("点位持有属主、进度属主与进度三样;属主与进度属主可为中立", () => {
  const state = apply(makeState([], []), RULESET, {
    kind: "create-site",
    id: 7,
    siteKind: "base",
    x: 1,
    y: 1,
    owner: -1,
  });
  const site = state.sites[0]!;
  expect(site.owner).toBe(-1);
  expect(site.progressOwner).toBe(-1);
  expect(site.progress).toBe(0);
});

it("单格单单位:两方同 tick 争同一格,占位基准判掉一个,只有站上去的那个驱动占领", () => {
  const site = base(5, 2, 0, -1);
  const a = unit(1, 0, "worker", 1, 0);
  const b = unit(2, 1, "worker", 3, 0);
  const result = step(makeState([a, b], [site]), [
    [{ kind: "move", unitId: 1, dx: 1, dy: 0 }],
    [{ kind: "move", unitId: 2, dx: -1, dy: 0 }],
    [],
    [],
  ]);
  // tick 0 的轮转优先:seat1 = 1 > seat0 = 0 → B 进格,A 被占位基准判掉(原地)。同一格只有一个。
  // 「同 tick 两个都进去」的反例:那样两条移动断言先红,点位上的驱动者也就成了两者之一。
  expect(at(result.state, 1).x).toBe(1);
  expect(at(result.state, 2).x).toBe(2);
  const captured = result.state.sites[0]!;
  // 驱动者是站上去的那个(B,owner 1);转轨重计从 1 起算。
  expect(captured.progressOwner).toBe(1);
  expect(captured.progress).toBe(1);
});

it("退化情形:同格两个单位时取数值 id 最小者的属主为驱动者(开局绕过占位裁决后的确定答案)", () => {
  const site = base(4, 3, 0, -1);
  // 正常路径下这不会被构造出来:同 tick 争同一格由 04 的占位裁决判掉。开局按地图逐个摆单位,
  // 地图数据若声明两个落在同一格的初始单位就绕过了它,那时取低 id 是给退化情形的确定答案。
  const low = unit(1, 1, "worker", 3, 0);
  const high = unit(2, 0, "worker", 3, 0);
  const result = step(makeState([low, high], [site]), [[], [], [], []]);
  expect(result.state.sites[0]!.progressOwner).toBe(1);
  expect(result.state.sites[0]!.progress).toBe(1);
});

it("驱动者与属主同阵营:进度(与进度属主)保留不动", () => {
  const site = withProgress(base(6, 2, 2, 0), 1, 3);
  const ally = unit(1, 0, "worker", 2, 2);
  const result = step(makeState([ally], [site]), [[], [], [], []]);
  // 推进或清零都会让这两条红:同阵营什么都写。
  expect(result.state.sites[0]!.progress).toBe(3);
  expect(result.state.sites[0]!.progressOwner).toBe(1);
  expect(result.state.sites[0]!.owner).toBe(0);
  expect(result.events).toEqual([]);
});

it("无人站立:一整局进度保留不动、不衰减", () => {
  const site = withProgress(base(3, 5, 5, 1), 2, 4);
  // 单位在别处,永远不站上 (5,5)。
  let state = makeState([unit(1, 0, "worker", 0, 0)], [site]);
  for (let tick = 0; tick < RULESET.tickLimit; tick++) {
    state = step(state, [[], [], [], []]).state;
  }
  // 「无人站立改成清零/衰减」的反例:这一条会红(进度不再是 4)。
  expect(state.sites[0]!.progress).toBe(4);
  expect(state.sites[0]!.progressOwner).toBe(2);
  expect(state.sites[0]!.owner).toBe(1);
});

it("驱动者与属主不同、进度属主也不是它:转轨重计(从一个速率起算,无侵蚀)", () => {
  const site = withProgress(base(8, 1, 1, -1), 1, 4);
  const driver = unit(1, 2, "worker", 1, 1);
  const result = step(makeState([driver], [site]), [[], [], [], []]);
  // 「转轨改成沿用进度」的反例:那样会得到 5。
  expect(result.state.sites[0]!.progress).toBe(1);
  expect(result.state.sites[0]!.progressOwner).toBe(2);
});

it("转轨重计的起点是速率本身:骑兵接手一条旧轨道时进度直接落到 2", () => {
  const site = withProgress(base(16, 1, 1, -1), 1, 4);
  const driver = unit(1, 2, "cavalry", 1, 1);
  const result = step(makeState([driver], [site]), [[], [], [], []]);
  // 「转轨重计固定写死 1」的反例:这条会红(得到 1 而不是 2)。
  expect(result.state.sites[0]!.progress).toBe(2);
  expect(result.state.sites[0]!.progressOwner).toBe(2);
});

it("进度属主就是驱动者:进度加一", () => {
  const site = withProgress(base(9, 1, 1, -1), 2, 4);
  const driver = unit(1, 2, "worker", 1, 1);
  const result = step(makeState([driver], [site]), [[], [], [], []]);
  expect(result.state.sites[0]!.progress).toBe(5);
  expect(result.state.sites[0]!.progressOwner).toBe(2);
});

it("达阈值:所有权易主、整条轨道清零,site-captured 在易主那一刻发", () => {
  const site = withProgress(base(11, 1, 1, 0), 1, RULESET.captureTicks - 1);
  const driver = unit(1, 1, "worker", 1, 1);
  const result = step(makeState([driver], [site]), [[], [], [], []]);
  const captured = result.state.sites[0]!;
  expect(captured.owner).toBe(1);
  // 清整条轨道:进度归 0、进度属主清成 -1(不是「进度 0 但属主还在」的半截状态)。
  expect(captured.progress).toBe(0);
  expect(captured.progressOwner).toBe(-1);
  // 归因一次带出:点位种类/坐标、易主前后、完成 tick 的驱动者。耗时 1 是夹具的直接摆位
  // (轨道中段起测、`captureTracks` 无起始记录)——完整未中断轨道的耗时见下面「累积到几时算达」与专门用例。
  expect(result.events).toEqual([
    {
      kind: "site-captured",
      subjectId: 11,
      siteId: 11,
      siteKind: "base",
      x: 1,
      y: 1,
      fromSeat: 0,
      toSeat: 1,
      capturerUnitIds: [1],
      capturerUnitTypes: ["worker"],
      captureDurationTicks: 1,
    },
  ]);
});

it("未达阈值:不发 site-captured,属主不动", () => {
  const site = withProgress(base(11, 1, 1, 0), 1, RULESET.captureTicks - 2);
  const driver = unit(1, 1, "worker", 1, 1);
  const result = step(makeState([driver], [site]), [[], [], [], []]);
  expect(result.state.sites[0]!.owner).toBe(0);
  expect(result.state.sites[0]!.progress).toBe(RULESET.captureTicks - 1);
  expect(result.events).toEqual([]);
});

it("累积到几时算达:驻留第 N tick 进度恰好 N,第 captureTicks tick 易主(阈值自规则集读,非 10)", () => {
  // 阈值换成 3:若判据写死 10 或写成 `progress > captureTicks`,下面这一条就红。
  const ruleset3 = loadRuleset({ ...RULESET, captureTicks: 3 });
  let state = makeState([unit(1, 1, "worker", 2, 2)], [base(12, 2, 2, -1)]);
  for (const expected of [1, 2]) {
    state = step(state, [[], [], [], []], ruleset3).state;
    expect(state.sites[0]!.progress).toBe(expected);
    expect(state.sites[0]!.owner).toBe(-1);
  }
  const captured = step(state, [[], [], [], []], ruleset3);
  expect(captured.state.sites[0]!.owner).toBe(1);
  expect(captured.state.sites[0]!.progress).toBe(0);
  // 连续推进 3 tick 易主:轨道从第一次推进起算,耗时恰好是驻留的 3 个 tick。
  expect(captured.events).toEqual([
    {
      kind: "site-captured",
      subjectId: 12,
      siteId: 12,
      siteKind: "base",
      x: 2,
      y: 2,
      fromSeat: -1,
      toSeat: 1,
      capturerUnitIds: [1],
      capturerUnitTypes: ["worker"],
      captureDurationTicks: 3,
    },
  ]);
});

it("推进速率取驱动者兵种的速度:骑兵是其余兵种的两倍,其余三个兵种同一序列", () => {
  const sequences = UNIT_TYPES.map((type) => {
    let state = makeState([unit(1, 1, type, 2, 2)], [base(13, 2, 2, -1)]);
    const progress: number[] = [];
    for (let n = 1; n <= RULESET.tickLimit; n++) {
      state = step(state, [[], [], [], []]).state;
      const point = state.sites[0]!;
      if (point.owner !== -1) {
        // 易主那一 tick 已经清零,不进进度序列。
        return {
          type,
          rate: RULESET[type].speed,
          progress,
          owner: point.owner,
          progressAtThreshold: point.progress,
        };
      }
      progress.push(point.progress);
    }
    throw new Error(`${type} 到 tickLimit 也没占下点位`);
  });
  for (const sequence of sequences) {
    // 「把速率写死成 1」的反例:骑兵那一条的序列会变成 1,2,3…,这里即红。
    expect(sequence.progress).toEqual(
      Array.from(
        { length: Math.ceil(RULESET.captureTicks / sequence.rate) - 1 },
        (_item, index) => (index + 1) * sequence.rate,
      ),
    );
    expect(sequence.owner).toBe(1);
    expect(sequence.progressAtThreshold).toBe(0);
  }
  // 判据是「速率 = 兵种速度」,不是「各自能跑通」:三个速率 1 的序列逐项相同,骑兵那条与它们岔开。
  const slow = sequences.filter((sequence) => sequence.rate === 1);
  expect(new Set(slow.map((sequence) => sequence.progress.join(","))).size).toBe(1);
  const fast = sequences.filter((sequence) => sequence.rate !== 1);
  expect(fast).toHaveLength(1);
  expect(fast[0]!.progress).not.toEqual(slow[0]!.progress);
});

it("同一点位:骑兵 5 tick 占完,近战 10 tick 占完(速率翻倍 ⇒ 所需 tick 减半)", () => {
  // 速率 2 与 captureTicks 10 相乘恰好整除,所以「更快」与「提前几个 tick」是同一件事。
  const ticksToCapture = (type: Unit["type"]): number => {
    let state = makeState([unit(1, 1, type, 2, 2)], [base(15, 2, 2, -1)]);
    for (let n = 1; n <= RULESET.tickLimit; n++) {
      state = step(state, [[], [], [], []]).state;
      if (state.sites[0]!.owner === 1) {
        return n;
      }
    }
    return Infinity;
  };
  expect(ticksToCapture("cavalry")).toBe(5);
  expect(ticksToCapture("melee")).toBe(10);
  expect(ticksToCapture("ranged")).toBe(10);
  expect(ticksToCapture("worker")).toBe(10);
});

it("堵点:己方单位站自家点位上,敌方同 tick 移上去被占位裁决判掉,进度保留不动", () => {
  const site = withProgress(base(14, 2, 0, 0), 1, 3);
  const ally = unit(1, 0, "worker", 2, 0);
  const enemy = unit(2, 1, "worker", 1, 0);
  const result = step(makeState([ally, enemy], [site]), [
    [],
    [{ kind: "move", unitId: 2, dx: 1, dy: 0 }],
    [],
    [],
  ]);
  // 钉的是「敌方**没能站上**那一格」这条路径:04 的占位裁决把 (2,0) 判给基准占位者(己方单位)。
  // 「站上去但 D 是己方」那条路不可能——单格单单位。
  expect(at(result.state, 2).x).toBe(1);
  // 格上的驱动者仍是己方 → 同阵营 → 保留不动。要抢点必须先消灭这个单位(单位可被攻击,基地不可)。
  expect(result.state.sites[0]!.owner).toBe(0);
  expect(result.state.sites[0]!.progressOwner).toBe(1);
  expect(result.state.sites[0]!.progress).toBe(3);
});

it("同 tick 多个点位易主:事件按点位 id 升序(与状态的升序一致)", () => {
  const low = withProgress(base(4, 1, 1, -1), 1, RULESET.captureTicks - 1);
  const high = withProgress(base(9, 3, 3, -1), 1, RULESET.captureTicks - 1);
  const a = unit(1, 1, "worker", 1, 1);
  const b = unit(2, 1, "worker", 3, 3);
  const result = step(makeState([a, b], [low, high]), [[], [], [], []]);
  // 「遍历序不是 id 升序」的反例:两条事件的 subjectId 会颠倒。
  expect(result.events).toEqual([
    {
      kind: "site-captured",
      subjectId: 4,
      siteId: 4,
      siteKind: "base",
      x: 1,
      y: 1,
      fromSeat: -1,
      toSeat: 1,
      capturerUnitIds: [1],
      capturerUnitTypes: ["worker"],
      captureDurationTicks: 1,
    },
    {
      kind: "site-captured",
      subjectId: 9,
      siteId: 9,
      siteKind: "base",
      x: 3,
      y: 3,
      fromSeat: -1,
      toSeat: 1,
      capturerUnitIds: [2],
      capturerUnitTypes: ["worker"],
      captureDurationTicks: 1,
    },
  ]);
});

it("占领耗时是墙钟:驱动者中途离开一段 tick 再回来,离开的时间计入耗时", () => {
  // captureTicks 换成 3:tick0 推 1、tick1 无人(进度保留)、tick2 推 2、tick3 推 3 易主。
  // 「耗时 = 累计推进 tick 数(3)」的反例会红:口径是墙钟 4(含中断那个 tick)。
  const ruleset3 = loadRuleset({ ...RULESET, captureTicks: 3 });
  const driver = unit(1, 1, "worker", 2, 2);
  let state = makeState([driver], [base(17, 2, 2, -1)]);
  state = step(state, [[], [], [], []], ruleset3).state;
  expect(state.sites[0]!.progress).toBe(1);
  state = { ...state, units: [] };
  state = step(state, [[], [], [], []], ruleset3).state;
  expect(state.sites[0]!.progress).toBe(1);
  expect(state.sites[0]!.progressOwner).toBe(1);
  state = { ...state, units: [driver] };
  state = step(state, [[], [], [], []], ruleset3).state;
  const captured = step(state, [[], [], [], []], ruleset3);
  const event = captured.events.find((item) => item.kind === "site-captured");
  expect(event?.captureDurationTicks).toBe(4);
  expect(event?.capturerUnitIds).toEqual([1]);
});

it("占领耗时随转轨重新起算:另一方接手后当 tick 完成,耗时是新轨道的 1 而不是从旧轨道起算", () => {
  // captureTicks 2:座位 1 的农民推 1 进度后离场;座位 2 的骑兵接手(speed 2)
  // 转轨重计、进度直接到阈值易主。「耗时从第一条轨道起算(2)」的反例会红。
  const ruleset2 = loadRuleset({ ...RULESET, captureTicks: 2 });
  let state = makeState([unit(1, 1, "worker", 2, 2)], [base(18, 2, 2, -1)]);
  state = step(state, [[], [], [], []], ruleset2).state;
  expect(state.sites[0]!.progress).toBe(1);
  state = { ...state, units: [unit(2, 2, "cavalry", 2, 2)] };
  const captured = step(state, [[], [], [], []], ruleset2);
  const event = captured.events.find((item) => item.kind === "site-captured");
  expect(event?.fromSeat).toBe(-1);
  expect(event?.toSeat).toBe(2);
  expect(event?.capturerUnitIds).toEqual([2]);
  expect(event?.capturerUnitTypes).toEqual(["cavalry"]);
  expect(event?.captureDurationTicks).toBe(1);
});

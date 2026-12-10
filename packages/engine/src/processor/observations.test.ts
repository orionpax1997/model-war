/**
 * 观测 → 变更这条路径:执行器的返回载荷带观测,步 0 按轨名**分两条路**走——
 *
 * - `tripped` + `uncaughtException`:落一条 `count-exception-tick` 变更(累加 `exceptionTicks`),
 *   并把安全异常详情旁路转发;
 * - `tripped` + 三条预算键(事件 / API / 内存判罚线):**只转发详情、不写状态**——超限的后果是
 *   那一 tick 的意图作废(执行器侧已置空),不是一次异常;
 * - `wall-clock-soft` / `memory-pressure`:原样转发。
 *
 * 观测出口缺席时只丢弃披露，不影响计数。
 *
 * 本文件用一个**假执行器**(只实现缝的 `setSnapshot` / `drainIntents` 两条方法)证明这条路径通了。
 * 阈值判定与淘汰不在本模块;桩路径的零回归(桩不产出观测 → `exceptionTicks` 恒 0)由
 * `movement.test.ts` / `combat.test.ts` 两条既有断言钉住,这里再补一条。
 *
 * 两条路各有一条正反用例:预算轨那一条**必定** `exceptionTicks` 不变(它曾经累加,改判据之后
 * 再写一遍就是回归),未捕获异常那一条**必定**加一。少任何一半,「哪条轨计异常」就没有机器判据。
 */

import { expect, it } from "vitest";
import type { Ruleset } from "@model-war/replay";

import { processTick } from "./index.js";
import { loadRuleset } from "../ruleset-loader/index.js";
import { stubRunner } from "../runner/stub.js";
import { buildTickLine, serializeTickLine } from "../replay-writer/tick-line.js";
import {
  UNCAUGHT_EXCEPTION_TRACK,
  type ObservationRecord,
  type RunnerOutput,
  type SeatRunner,
} from "../runner/index.js";
import type { GameState, PlayerIndex, Site, Terrain } from "../world/state.js";

const RULESET: Ruleset = {
  tickLimit: 600,
  captureTicks: 10,
  initialResources: 16,
  harvestRate: 1,
  carryLimit: 20,
  resourcePerSite: 200,
  worker: { cost: 4, hp: 2, damage: 0, range: 1, speed: 1, spawnTicks: 2 },
  melee: { cost: 8, hp: 12, damage: 3, range: 1, speed: 1, spawnTicks: 4 },
  ranged: { cost: 12, hp: 4, damage: 2, range: 2, speed: 1, spawnTicks: 6 },
  cavalry: { cost: 16, hp: 6, damage: 2, range: 1, speed: 2, spawnTicks: 8 },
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

const plain = (size: number): Terrain =>
  Array.from({ length: size }, () => Array.from({ length: size }, () => false));

const makeState = (): GameState => ({
  tick: 0,
  size: 8,
  terrain: plain(8),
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

const SINK = { write: () => {} };

/** 一个假执行器:普通对象,只有缝的两条方法,交回给定的载荷。 */
const fakeRunner = (output: RunnerOutput): SeatRunner => ({
  setSnapshot: () => {},
  drainIntents: () => output,
});

const EMPTY: RunnerOutput = { intents: [], observations: [] };

it("未捕获异常的 tripped 累加计数并旁路安全详情，另外两类观测原样转发", () => {
  const recorded: ObservationRecord[] = [];
  const seat0 = fakeRunner({
    intents: [],
    observations: [
      {
        kind: "tripped",
        track: UNCAUGHT_EXCEPTION_TRACK,
        value: 1,
        limit: 1,
        errorName: "TypeError",
      },
      { kind: "wall-clock-soft", track: "wallClockSoftLimit", value: 12, limit: 10 },
      { kind: "memory-pressure", track: "memoryTickCeiling", value: 100, limit: 90 },
    ],
  });
  const result = processTick(
    { ...makeState(), tick: 7 },
    [seat0, fakeRunner(EMPTY), fakeRunner(EMPTY), fakeRunner(EMPTY)],
    loadRuleset(RULESET),
    SINK,
    { record: (record) => void recorded.push(record) },
    { exceptionTickLimit: 3 },
  );
  // 只有未捕获异常那一条累加该座位一次，两个软观测不计异常；未达到累计阈值，不判淘汰。
  expect(result.state.players.map((player) => player.exceptionTicks)).toEqual([1, 0, 0, 0]);
  expect(result.state.players.every((player) => player.alive)).toBe(true);
  // 安全详情带发生 tick/seat、固定错误名及独立累计阈值；两个软观测保持原轨名与数值。
  expect(recorded).toEqual([
    {
      tick: 7,
      seat: 0,
      kind: "exception",
      exceptionTickLimit: 3,
      diagnostic: { category: "uncaught-exception", errorName: "TypeError" },
    },
    {
      tick: 7,
      seat: 0,
      kind: "wall-clock-soft",
      track: "wallClockSoftLimit",
      value: 12,
      limit: 10,
    },
    {
      tick: 7,
      seat: 0,
      kind: "memory-pressure",
      track: "memoryTickCeiling",
      value: 100,
      limit: 90,
    },
  ]);
});

it("预算三轨的 tripped 只留安全详情、不累加计数(超限不是死刑)", () => {
  const recorded: ObservationRecord[] = [];
  const seat2 = fakeRunner({
    intents: [],
    observations: [
      { kind: "tripped", track: "eventTickLimit", value: 9001, limit: 9000 },
      { kind: "tripped", track: "apiCallTickLimit", value: 401, limit: 400 },
      { kind: "tripped", track: "memoryTickCeiling", value: 100, limit: 90 },
    ],
  });
  const result = processTick(
    makeState(),
    [fakeRunner(EMPTY), fakeRunner(EMPTY), seat2, fakeRunner(EMPTY)],
    loadRuleset(RULESET),
    SINK,
    { record: (record) => void recorded.push(record) },
    { exceptionTickLimit: 1 },
  );
  // 三条预算轨全都触限,一次异常都不记——所以即使阈值是 1 也不判负、仍存活。
  expect(result.state.players.map((player) => player.exceptionTicks)).toEqual([0, 0, 0, 0]);
  expect(result.state.players.every((player) => player.alive)).toBe(true);
  // 不留痕也不行:那一 tick 被截断的事实必须进观测文件(取证读它)。
  expect(recorded).toEqual([
    {
      kind: "exception",
      tick: 0,
      seat: 2,
      exceptionTickLimit: 1,
      diagnostic: { category: "event-budget", used: 9001, limit: 9000 },
    },
    {
      kind: "exception",
      tick: 0,
      seat: 2,
      exceptionTickLimit: 1,
      diagnostic: { category: "api-budget", used: 401, limit: 400 },
    },
    {
      kind: "exception",
      tick: 0,
      seat: 2,
      exceptionTickLimit: 1,
      diagnostic: { category: "memory-budget", used: 100, limit: 90 },
    },
  ]);
});

it("同 tick 一条崩溃 + 一条截断:只有崩溃那一条计数，两条都披露，未启用累计阈值时不猜值", () => {
  const recorded: ObservationRecord[] = [];
  const seat2 = fakeRunner({
    intents: [],
    observations: [
      { kind: "tripped", track: UNCAUGHT_EXCEPTION_TRACK, value: 1, limit: 1 },
      { kind: "tripped", track: "apiCallTickLimit", value: 401, limit: 400 },
    ],
  });
  const result = processTick(
    makeState(),
    [fakeRunner(EMPTY), fakeRunner(EMPTY), seat2, fakeRunner(EMPTY)],
    loadRuleset(RULESET),
    SINK,
    { record: (record) => void recorded.push(record) },
  );
  expect(result.state.players.map((player) => player.exceptionTicks)).toEqual([0, 0, 1, 0]);
  // 未启用累计阈值(不传 budget)时不猜值:两条详情都不带 `exceptionTickLimit` 这一栏。
  expect(recorded).toEqual([
    {
      kind: "exception",
      tick: 0,
      seat: 2,
      diagnostic: { category: "uncaught-exception", errorName: "unknown" },
    },
    {
      kind: "exception",
      tick: 0,
      seat: 2,
      diagnostic: { category: "api-budget", used: 401, limit: 400 },
    },
  ]);
});

it("观测出口缺席时另外两类静默丢弃,两条 tripped 各自的后果不变", () => {
  const seat1 = fakeRunner({
    intents: [],
    observations: [
      { kind: "memory-pressure", track: "memoryTickCeiling", value: 100, limit: 90 },
      { kind: "tripped", track: "memoryTickCeiling", value: 100, limit: 90 },
    ],
  });
  const seat2 = fakeRunner({
    intents: [],
    observations: [{ kind: "tripped", track: UNCAUGHT_EXCEPTION_TRACK, value: 1, limit: 1 }],
  });
  // 不传观测出口也不该抛:缺席即静默丢弃(计数是状态,与出口在不在无关)。
  const result = processTick(
    makeState(),
    [fakeRunner(EMPTY), seat1, seat2, fakeRunner(EMPTY)],
    loadRuleset(RULESET),
    SINK,
  );
  expect(result.state.players.map((player) => player.exceptionTicks)).toEqual([0, 0, 1, 0]);
});

it("桩执行器不产出观测:exceptionTicks 恒 0(桩路径零回归)", () => {
  const result = processTick(
    makeState(),
    [0, 1, 2, 3].map(() => stubRunner(() => [])),
    loadRuleset(RULESET),
    SINK,
  );
  expect(result.state.players.map((player) => player.exceptionTicks)).toEqual([0, 0, 0, 0]);
});

it("exceptionTicks 随每 tick 写进回放行(该栏位在真源包已存在)", () => {
  const seat0 = fakeRunner({
    intents: [],
    observations: [{ kind: "tripped", track: UNCAUGHT_EXCEPTION_TRACK, value: 1, limit: 1 }],
  });
  const result = processTick(
    makeState(),
    [seat0, fakeRunner(EMPTY), fakeRunner(EMPTY), fakeRunner(EMPTY)],
    loadRuleset(RULESET),
    SINK,
  );
  // 行组装 → 序列化 → 重新解析:tick 行里的 players 一栏就是异常计数的家。
  const parsed = JSON.parse(serializeTickLine(buildTickLine(result.state, result.events))) as {
    readonly players: readonly { readonly exceptionTicks: number }[];
  };
  expect(parsed.players.map((player) => player.exceptionTicks)).toEqual([1, 0, 0, 0]);
});

it("故障位经步 0 短路:本 tick 不写回放行,返回 uncertain-timeout(作废而非判罚)", () => {
  // 一个直接交回故障位的假执行器:硬超时不在缝上新增方法,它就是返回载荷上的一栏。
  const faulted = fakeRunner({ intents: [], observations: [], fault: "uncertain-timeout" });
  const lines: string[] = [];
  const result = processTick(
    makeState(),
    [faulted, fakeRunner(EMPTY), fakeRunner(EMPTY), fakeRunner(EMPTY)],
    loadRuleset(RULESET),
    { write: (line) => void lines.push(line) },
  );
  // 硬超时不是判罚:exceptionTicks 不动、状态不被推进(tick 仍是 0,不是步 6 自增过的 1)。
  expect(result.state.players.map((player) => player.exceptionTicks)).toEqual([0, 0, 0, 0]);
  expect(result.state.tick).toBe(0);
  // 本 tick 作废:步 6 被短路,没有写回放行。
  expect(lines).toEqual([]);
  expect(result.fault).toBe("uncertain-timeout");
});

/**
 * 真沙箱执行器:生命周期、删桥、三件套、排空到不动点与内存隔离。
 *
 * 它钉的是**缝上的外部行为**:脚本看不见桥、VM 之间互不可见、同一份脚本得到同一序列、
 * 意图在该交回的 tick 交回。`StubRunner` 的对应断言在 `stub.test.ts`,两边的「缝只有两个方法」
 * 是同一条纪律的两个适配器。
 *
 * 下面《内存判据》那一组接着钉内存裁据:读数取在 tick 末强制回收之后的存活堆上、
 * 与 guest 异常可见性无关、软阈只观测、已接受的残余不判。
 *
 * 测试文件可以读盘与引 esbuild(依赖门禁只管运行时代码):wasm 与 runtime bundle 都在这里现造。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { expect, it, beforeAll, vi } from "vitest";
import { MEMORY_SOFT_THRESHOLD_RATIO, type Ruleset } from "@model-war/replay";
import type { QuickJS } from "quickjs-wasi";

import { processTick } from "../processor/index.js";
import { loadRuleset } from "../ruleset-loader/index.js";
import { stubRunner } from "./stub.js";
import type { GameState, PlayerIndex, Site, Snapshot, Terrain } from "../world/state.js";
import {
  HOST_BRIDGE_DRAIN_INTENTS,
  HOST_BRIDGE_SET_SNAPSHOT,
  UNCAUGHT_EXCEPTION_TRACK,
} from "./index.js";
import {
  API_CALL_TRACK,
  EVENT_TRACK,
  INTERRUPT_EVENT_GRANULARITY,
  MEMORY_TRACK,
  WALL_CLOCK_SAMPLE_INTERVAL,
  WALL_CLOCK_TRACK,
  WASI_CLOCK_MS,
  createQuickJsRunner,
  createSandboxVm,
  createTickCounter,
  openSandbox,
  tickCounterHandler,
} from "./quickjs.js";

/** 一份最小快照:预览桥/骨架即可,不含任何对象。 */
const snapshotOf = (tick: number): Snapshot => ({
  tick,
  size: 0,
  terrain: [],
  players: [],
  units: [],
  sites: [],
});

const wasmPath = fileURLToPath(import.meta.resolve("quickjs-wasi/quickjs.wasm"));
const runtimeEntry = fileURLToPath(new URL("../sandbox-runtime/index.ts", import.meta.url));

/** 把 `sandbox-runtime` 源码打成 IIFE;两个桥名经 `define` 注入(源码里不手写字面量)。 */
const buildRuntimeCode = async (): Promise<string> => {
  const built = await build({
    entryPoints: [runtimeEntry],
    bundle: true,
    format: "iife",
    platform: "neutral",
    write: false,
    define: {
      HOST_BRIDGE_SET_SNAPSHOT: JSON.stringify(HOST_BRIDGE_SET_SNAPSHOT),
      HOST_BRIDGE_DRAIN_INTENTS: JSON.stringify(HOST_BRIDGE_DRAIN_INTENTS),
    },
  });
  const [output] = built.outputFiles ?? [];
  if (output === undefined) {
    throw new Error("esbuild 没有产出 runtime bundle");
  }
  return output.text;
};

let wasmModule: WebAssembly.Module;
let runtimeCode: string;

beforeAll(async () => {
  wasmModule = await WebAssembly.compile(readFileSync(wasmPath));
  runtimeCode = await buildRuntimeCode();
});

/**
 * 探针脚本:把三件事编码进一条 `move` 意图交回来。
 * `unitId` = 按 `__` 前缀枚举到的全局数;`dx` = 引用已删桥是否抛 `ReferenceError`;
 * `dy` = `typeof __setSnapshot` 是否是 `"undefined"`。
 *
 * `__stryker__` 被排除:runtime bundle 是测试现用 esbuild 从磁盘上的**被插桩**源码打的,
 * 插桩器把自己那个命名空间写进了 guest 全局。它不属于产品注入面,是 harness 污染物。
 * 排除后判据不变:`__setup`、两个桥、任何其它 `__` 全局仍然一律算泄漏。
 */
const PROBE_SCRIPT = `
function loop() {
  const names = Object.getOwnPropertyNames(globalThis).filter(
    (name) => name.indexOf("__") === 0 && name.indexOf("__stryker__") !== 0,
  );
  let refError = 0;
  try {
    __drainIntents();
  } catch (error) {
    if (error instanceof ReferenceError) {
      refError = 1;
    }
  }
  const typeofGone = typeof __setSnapshot === "undefined" ? 1 : 0;
  move(names.length, refError, typeofGone);
}
`;

it("桥在脚本执行前被删:前缀枚举为空、typeof 未定义、引用已删桥是普通 ReferenceError", async () => {
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: PROBE_SCRIPT,
    seat: 0,
  });
  try {
    runner.setSnapshot(snapshotOf(0));
    // 三个数全为 0/1 的期望:0 个 `__` 全局、引用抛 ReferenceError、typeof 是 "undefined"。
    // 同时这一行本身就是「闭包内引用照常工作」:宿主经函数 handle 调了已被删除的桥。
    expect(runner.drainIntents().intents).toEqual([{ kind: "move", unitId: 0, dx: 1, dy: 1 }]);
  } finally {
    dispose();
  }
});

it("真沙箱执行器在缝上同样只有两个方法:建 VM / 释放归工厂", async () => {
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: "function loop() {}",
    seat: 0,
  });
  try {
    // 「顺手加一个 dispose/load 到执行器上」的反例:这一条红。生命周期归工厂的交回,不归缝。
    expect(Object.keys(runner).sort()).toEqual(["drainIntents", "setSnapshot"]);
  } finally {
    dispose();
  }
});

/** 把一个意图推迟到一个 job 里:只有在 `__drainIntents()` 之前排空,它才属于本 tick。 */
const DEFERRED_INTENT_SCRIPT = `
function loop() {
  if (getTick() === 0) {
    Promise.resolve().then(() => {
      move(1, 1, 0);
    });
  }
}
`;

it("每 tick 排空到不动点:job 里产生的意图在本 tick 就交回", async () => {
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: DEFERRED_INTENT_SCRIPT,
    seat: 0,
  });
  try {
    runner.setSnapshot(snapshotOf(0));
    // 不排空就有这一条红:意图留到下一 tick,本 tick 交回的是空数组。
    expect(runner.drainIntents().intents).toEqual([{ kind: "move", unitId: 1, dx: 1, dy: 0 }]);
  } finally {
    dispose();
  }
});

it("反例:不排空则意图跨 tick 残留(tick 0 的意图在 tick 1 才出现)", async () => {
  const session = await openSandbox({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: DEFERRED_INTENT_SCRIPT,
    seat: 0,
  });
  try {
    session.setSnapshot(snapshotOf(0));
    session.runLoop();
    // 本 tick 不排空:那一笔意图还留在 job 队列里。
    expect(session.drainIntents().intents).toEqual([]);

    session.setSnapshot(snapshotOf(1));
    session.runLoop();
    // 上一 tick 的 job 在这里才跑——它把 tick 0 的意图带进了 tick 1 的交回里。
    expect(session.pumpJobs()).toBeGreaterThan(0);
    expect(session.drainIntents().intents).toEqual([{ kind: "move", unitId: 1, dx: 1, dy: 0 }]);
  } finally {
    session.dispose();
  }
});

it("四个 VM 同进程、线性内存互不可见", async () => {
  // 四个 VM 复用同一个 WebAssembly.Module(hld §5.1 的实际形态),但各是独立的 WASM 实例。
  const vms: QuickJS[] = await Promise.all(
    ([0, 1, 2, 3] as const).map(() => createSandboxVm({ wasm: wasmModule })),
  );
  try {
    vms.forEach((vm, index) => {
      vm.evalCode(`globalThis.probe = ${String(index)};`).dispose();
    });
    // 共享线性内存的反例:那样四个 VM 会读到同一个(最后写入的)值,这一条红。
    const readings = vms.map((vm) => vm.evalCode("probe").consume((handle) => vm.dump(handle)));
    expect(readings).toEqual([0, 1, 2, 3]);
  } finally {
    for (const vm of vms) {
      vm.dispose();
    }
  }
});

/** 在同一个 VM 上连采四个样本:每条 `[Date.now(), Math.random(), 时区偏移]`。 */
const sampleSequence = (vm: QuickJS): unknown[] =>
  Array.from({ length: 4 }, () =>
    vm
      .evalCode("[Date.now(), Math.random(), new Date().getTimezoneOffset()]")
      .consume((handle) => vm.dump(handle)),
  );

it("三件套:对局内、跨 VM、跨重跑三个维度得到同一序列", async () => {
  const first = await createSandboxVm({ wasm: wasmModule });
  const second = await createSandboxVm({ wasm: wasmModule });
  const third = await createSandboxVm({ wasm: wasmModule });
  const sequenceOfFirst = sampleSequence(first);
  const sequenceOfSecond = sampleSequence(second);
  const sequenceOfThird = sampleSequence(third);
  first.dispose();
  second.dispose();
  third.dispose();

  // 对局内:冻钟在每个样本里都是同一个常量,时区恒为 0。
  for (const sample of sequenceOfFirst as [number, number, number][]) {
    expect(sample[0]).toBe(WASI_CLOCK_MS);
    expect(sample[2]).toBe(0);
  }
  // 跨 VM 与跨重跑:整条序列逐项相同(随机源也被冻钟钉住了)。
  expect(sequenceOfSecond).toEqual(sequenceOfFirst);
  expect(sequenceOfThird).toEqual(sequenceOfFirst);

  // 那条序列不是一片常量:随机数确实在变,所以上面的相等有内容。
  const randoms = (sequenceOfFirst as [number, number, number][]).map((sample) => sample[1]);
  expect(new Set(randoms).size).toBeGreaterThan(1);
});

// ── 占用读数(peakUsage) ────────────────────────────────────────────────────
//
// 「没越线时也有读数」是探针(`probe`)的地基:今天各轨只在 `value >= limit` 时产一条 `tripped`,
// 正常返回时 `observations` 是空数组,于是"用了 480/500"这个数**根本不存在**。
// 下面这一组钉住那条新通道,并钉住它与 `Observation` 不相交(`observations` 仍为空数组)。

/** 一份只用一部分预算的脚本:有界重计算 + 几次 API 调用,两条轨都远不到线。 */
const SIXTY_PERCENT_SCRIPT = `
function loop() {
  getTick();
  for (let i = 0; i < 20000; i += 1) {
    Math.abs(i);
  }
  move(7, 1, 0);
}
`;

it("没越线时也有占用读数:只用约 60% 预算的脚本交回非空 peakUsage,且值正确", async () => {
  // 先量一遍不加限制时的读数:它是这条轨的"用了多少"。
  const measured = await drainOneTick(SIXTY_PERCENT_SCRIPT, {
    eventTickLimit: 1000 * INTERRUPT_EVENT_GRANULARITY,
  });
  expect(measured.observations).toEqual([]);
  const events = measured.peakUsage?.eventCount;
  const apis = measured.peakUsage?.apiCalls;
  if (events === undefined || apis === undefined) {
    throw new Error("没越线时也该有读数:peakUsage 缺席");
  }
  // 「观测为空 = 本 tick 无事」这条既有判据没被读数污染。
  expect(events).toBeGreaterThan(0);
  expect(apis).toBeGreaterThan(0);

  // 把上限摆到"用到约 60%"的位置:同一条脚本既不越线,读数照样在。
  const limit = Math.ceil(events / 0.6);
  const atSixty = await drainOneTick(SIXTY_PERCENT_SCRIPT, { eventTickLimit: limit });
  expect(atSixty.observations).toEqual([]);
  expect(atSixty.intents).toHaveLength(1);
  expect(atSixty.peakUsage?.eventCount).toBe(events);
  expect(atSixty.peakUsage?.eventCount).toBeLessThan(limit);
  // 60% 上下(计数按 `INTERRUPT_EVENT_GRANULARITY` 取整,故按粒度容差判)。
  const ratio = events / limit;
  expect(ratio).toBeGreaterThan(0.5);
  expect(ratio).toBeLessThan(0.7);
});

it("越线那一 tick 的读数也在:事件轨早退路径照样带 peakUsage(探针最想看的场景)", async () => {
  const limit = 10 * INTERRUPT_EVENT_GRANULARITY;
  const output = await drainOneTick(EVENT_SPIN_SCRIPT, { eventTickLimit: limit });
  // 早退:意图作废、一条 tripped——但它同时是"这一 tick 用了多少"的唯一读数面。
  expect(output.intents).toEqual([]);
  expect(output.observations[0]).toMatchObject({ kind: "tripped", track: EVENT_TRACK });
  expect(output.peakUsage?.eventCount).toBe(output.observations[0]?.value);
  // 早退不排 drain,所以 API 数无从得知:缺席,不是 0。
  expect(output.peakUsage?.apiCalls).toBeUndefined();
});

it("未吞异常与墙钟硬超时两条早退路径也带读数(它们同样是采样点)", async () => {
  const thrown = await drainOneTick("function loop() { throw new Error('boom'); }", {
    eventTickLimit: 1000 * INTERRUPT_EVENT_GRANULARITY,
  });
  expect(thrown.observations[0]).toMatchObject({
    kind: "tripped",
    track: UNCAUGHT_EXCEPTION_TRACK,
  });
  const thrownEvents = thrown.peakUsage?.eventCount;
  if (thrownEvents === undefined) {
    throw new Error("未吞异常那条早退路径没带占用读数");
  }
  expect(thrownEvents).toBeGreaterThanOrEqual(0);
  expect(thrown.peakUsage?.apiCalls).toBeUndefined();

  const timedOut = await drainOneTick(EVENT_SPIN_SCRIPT, { wallClockHardTimeout: 1 });
  expect(timedOut.fault).toBe("uncertain-timeout");
  // 作废前用了多少仍是这一跑学得到的东西(整场随后作废,但读数不因此变成 0)。
  expect(timedOut.peakUsage?.eventCount).toBeGreaterThan(0);
});

it("内存读数的口径:只有内存轨启用时才有 memoryBytes(没跑 GC 的读数不可比)", async () => {
  // 未启用内存轨:哪怕别的轨在跑,`memoryBytes` 也缺席——读一次未回收的堆会给出一个
  // 与判罚口径不可比的数,那比没有读数更糟。
  const noMemory = await drainOneTick("function loop() { move(7, 1, 0); }", {
    eventTickLimit: 1000 * INTERRUPT_EVENT_GRANULARITY,
  });
  expect(noMemory.peakUsage?.memoryBytes).toBeUndefined();
  expect(noMemory.peakUsage?.eventCount).toBeGreaterThanOrEqual(0);

  // 启用内存轨:读数就是判限那一次(复用,不额外 `runGC`),与观测/基线同一口径。
  const baseline = await baselineAliveHeap();
  const ceiling = baseline + 8 * MIB;
  const withMemory = await drainOneTick("function loop() { move(7, 1, 0); }", {
    memoryTickCeiling: ceiling,
  });
  const memoryBytes = withMemory.peakUsage?.memoryBytes;
  if (memoryBytes === undefined) {
    throw new Error("内存轨启用时也该有 memoryBytes 读数");
  }
  // 空脚本的存活堆与基线同量级(判罚线远在其上,故这一 tick 没有内存观测)。
  expect(memoryBytes).toBeGreaterThan(0);
  expect(memoryBytes).toBeLessThan(ceiling);
  expect(withMemory.observations.filter((item) => item.track === MEMORY_TRACK)).toEqual([]);
});

// ── 内存判据 ────────────────────────────────────────────────────────────────
//
// 判据读数 = 每 tick 末**强制 `runGC()` 之后**的存活堆(`mallocSize`)。夹具在
// `fixtures/guest/memory-*.js`,与 `march.js` 同列一行账:会被反复跑,读数才可比。

const readFixture = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../fixtures/guest/${name}`, import.meta.url)), "utf8");

const HOARD_SCRIPT = readFixture("memory-hoard.js");
const SWALLOW_SCRIPT = readFixture("memory-swallow.js");
const TRANSIENT_SCRIPT = readFixture("memory-transient.js");

const MIB = 1 << 20;

/** 空脚本跑一 tick、强制回收之后的存活堆读数(bytes);用作判罚线的基线。 */
const baselineAliveHeap = (memoryLimit?: number): Promise<number> =>
  aliveHeapAfterTick("function loop() {}", memoryLimit);

/** 开一个会话跑完一 tick 的脚本执行、强制回收之后读存活堆读数(bytes)。 */
const aliveHeapAfterTick = async (scriptCode: string, memoryLimit?: number): Promise<number> => {
  const session = await openSandbox({
    wasm: wasmModule,
    runtimeCode,
    scriptCode,
    seat: 0,
    ...(memoryLimit === undefined ? {} : { memoryLimit }),
  });
  try {
    session.setSnapshot(snapshotOf(0));
    session.runLoop();
    session.pumpJobs();
    session.runGC();
    return session.memoryUsage().mallocSize;
  } finally {
    session.dispose();
  }
};

/** 造一个座位 0 的真执行器、跑一 tick、交回载荷(观测搭同一次返回回来)。 */
const drainOneTick = async (
  scriptCode: string,
  options: {
    readonly memoryLimit?: number;
    readonly memoryTickCeiling?: number;
    readonly softThresholdRatio?: number;
    readonly eventTickLimit?: number;
    readonly apiCallTickLimit?: number;
    readonly wallClockSoftLimit?: number;
    readonly wallClockHardTimeout?: number;
  } = {},
) => {
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode,
    seat: 0,
    ...options,
  });
  try {
    runner.setSnapshot(snapshotOf(0));
    return runner.drainIntents();
  } finally {
    dispose();
  }
};

/** 读数落盘目录。**只有设了才写**——check 链上不该有文件副作用(与 `fixtures.test.ts` 同一约定)。 */
const readingsRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const writeReading = (name: string, value: unknown): void => {
  const dir = process.env["MW_READINGS_DIR"];
  if (dir === undefined) {
    return;
  }
  mkdirSync(`${readingsRoot}${dir}`, { recursive: true });
  writeFileSync(
    `${readingsRoot}${dir}/${name}.json`,
    `${JSON.stringify(value, null, 2)}\n`,
    "utf8",
  );
};

it("内存判据:撑内存夹具在 tick 末强制回收之后按存活堆读数被判定(tripped)", async () => {
  const ceiling = (await baselineAliveHeap()) + MIB;
  const output = await drainOneTick(HOARD_SCRIPT, { memoryTickCeiling: ceiling });
  const tripped = output.observations[0];
  if (tripped === undefined) {
    throw new Error("撑内存夹具没有被判定");
  }
  expect(tripped).toMatchObject({ kind: "tripped", track: MEMORY_TRACK, limit: ceiling });
  // 读数在判罚线之上,不是「恰好相等」的边界巧合。
  expect(tripped.value).toBeGreaterThan(ceiling);
});

it("判据读数用的是存活堆字段 mallocSize(不是 memoryUsedSize、不是 objCount)", async () => {
  const ceiling = (await baselineAliveHeap()) + MIB;
  const output = await drainOneTick(HOARD_SCRIPT, { memoryTickCeiling: ceiling });
  const tripped = output.observations[0];
  if (tripped === undefined) {
    throw new Error("撑内存夹具没有被判定");
  }
  // 另开一个同配置会话,停在同一处(loop → pumpJobs → runGC)读整张 `MemoryUsage`:
  // 观测值必须落在 `mallocSize` 那一格,另两个口径都不是判据读数。
  const session = await openSandbox({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: HOARD_SCRIPT,
    seat: 0,
  });
  try {
    session.setSnapshot(snapshotOf(0));
    session.runLoop();
    session.pumpJobs();
    session.runGC();
    const usage = session.memoryUsage();
    expect(tripped.value).toBe(usage.mallocSize);
    // 「存活堆」与「活对象占用」「活对象数」不是一个量:若读错字段,这两条会分开。
    expect(usage.mallocSize).not.toBe(usage.memoryUsedSize);
    expect(usage.mallocSize).not.toBe(usage.objCount);
  } finally {
    session.dispose();
  }
});

it("判据不依赖 guest 异常可见性:把分配上限的 OOM 吞掉的同款夹具照样被判", async () => {
  const memoryLimit = 16 * MIB;
  const ceiling = (await baselineAliveHeap(memoryLimit)) + MIB;
  // 夹具在 guest 内 `try/catch` 吞掉 OOM:runLoop 不抛,宿主拿到的是一次正常交回。
  // 判据照样从存活堆读数判出——宿主全程没有读、也没有捕获 guest 异常。
  const output = await drainOneTick(SWALLOW_SCRIPT, { memoryLimit, memoryTickCeiling: ceiling });
  const tripped = output.observations[0];
  if (tripped === undefined) {
    throw new Error("吞掉 OOM 的同款夹具没有被判定");
  }
  expect(tripped).toMatchObject({ kind: "tripped", track: MEMORY_TRACK, limit: ceiling });
  expect(tripped.value).toBeGreaterThan(ceiling);
});

it("分配上限超限转成 guest 可见的可捕获异常(与读数判据是两件事)", async () => {
  // 这一条**不**断言判据:它单独钉「分配上限(硬)」那一层——超限在 guest 里是可捕获的
  // `InternalError`,与「判据锚定读数、guest 吞不吞异常都判」互为两件事。
  const vm = await createSandboxVm({ wasm: wasmModule, memoryLimit: 8 * MIB });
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
    expect(caught).toBe("InternalError: out of memory");
  } finally {
    vm.dispose();
  }
});

it("已接受的残余:tick 内瞬时借满后自行释放的分配不被判(不是漏判)", async () => {
  const ceiling = (await baselineAliveHeap()) + MIB;
  // `memory-transient.js` 与 `memory-hoard.js` 的分配量刻意一致:攥住会判(上面那条),
  // 借完即还在读数那一刻已不可达、已被回收,于是不判。两条合起来才说明 residual 不是空断言。
  const output = await drainOneTick(TRANSIENT_SCRIPT, { memoryTickCeiling: ceiling });
  expect(output.observations).toEqual([]);
});

it("未定值规则集(判罚线字段缺席)下本轨不启用:不产观测、不判负", async () => {
  // 组装层读键清单的两态字段,未定值就不传 `memoryTickCeiling`。同一个撑内存夹具此时什么都不报。
  const output = await drainOneTick(HOARD_SCRIPT);
  expect(output.observations).toEqual([]);
});

it("软阈值是判罚线的推导项:只发 memory-pressure、不判罚", async () => {
  const hoard = await aliveHeapAfterTick(HOARD_SCRIPT);
  // 判罚线略高于存活堆:读数落在 [软阈, 判罚线) 里,只披露。
  const ceiling = hoard + MIB;
  const output = await drainOneTick(HOARD_SCRIPT, { memoryTickCeiling: ceiling });
  const pressure = output.observations[0];
  if (pressure === undefined) {
    throw new Error("软阈值没有产生 memory-pressure");
  }
  expect(pressure).toMatchObject({ kind: "memory-pressure", track: MEMORY_TRACK });
  // 软阈 = `floor(MEMORY_SOFT_THRESHOLD_RATIO × 判罚线)`:它是推导量,不是独立参数键。
  expect(pressure.limit).toBe(Math.floor(MEMORY_SOFT_THRESHOLD_RATIO * ceiling));
  expect(pressure.value).toBeGreaterThanOrEqual(pressure.limit);
  expect(pressure.value).toBeLessThan(ceiling);
});

it("软阈系数可显式覆写(显式覆写点,不是第二个必须标定的数)", async () => {
  const hoard = await aliveHeapAfterTick(HOARD_SCRIPT);
  const ceiling = hoard + MIB;
  const output = await drainOneTick(HOARD_SCRIPT, {
    memoryTickCeiling: ceiling,
    softThresholdRatio: 0.5,
  });
  const pressure = output.observations[0];
  if (pressure === undefined) {
    throw new Error("软阈值没有产生 memory-pressure");
  }
  expect(pressure).toMatchObject({ kind: "memory-pressure", track: MEMORY_TRACK });
  expect(pressure.limit).toBe(Math.floor(0.5 * ceiling));
});

it("每 tick 末的强制回收有开销:读数记录在案(不是免费动作)", async () => {
  // 这条用例把「强制回收的每 tick 开销」量出来并落到 runs/ 的读数文件(只在设了
  // `MW_READINGS_DIR` 时写)。它不是性能门禁——门禁归性能标定;这里只保证这条开销在账上。
  const ceiling = (await baselineAliveHeap()) + MIB;
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: "function loop() {}",
    seat: 0,
    memoryTickCeiling: ceiling,
  });
  try {
    const warmup = 50;
    for (let i = 0; i < warmup; i++) {
      runner.setSnapshot(snapshotOf(i));
      runner.drainIntents();
    }
    const samples = 500;
    const started = performance.now();
    for (let i = 0; i < samples; i++) {
      runner.setSnapshot(snapshotOf(i));
      runner.drainIntents();
    }
    const microsPerTick = ((performance.now() - started) / samples) * 1000;
    writeReading("t08-gc-overhead", { samples, microsPerTick });
    // 读数存在即有账:每 tick 一次的强制回收不是零成本动作。
    expect(microsPerTick).toBeGreaterThan(0);
  } finally {
    dispose();
  }
});

it("稳态:空脚本连跑约 600 tick,tick 末存活堆不随 tick 增长(斜率≈0、窗口极差≈0)", async () => {
  // 这是「两 tick 同值」那组先例在存活堆上的缺口对位:现有先例断的是计数逐 tick 重置,
  // 而快照 handle 泄漏(曾实测 +360 B / +5 对象每 tick)只会从**存活堆**读数上显形。
  // 断的是随 tick 的变化率与窗口极差,**不是绝对字节数**——绝对值随快照结构变化。
  const totalTicks = 600;
  // 基线与本用例同口径(每 tick 末强制回收后的 `mallocSize`),给极差一个随运行环境浮动的
  // 参照,而不是写死一个字节数。
  const baseline = await baselineAliveHeap();
  const session = await openSandbox({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: "function loop() {}",
    seat: 0,
  });
  try {
    const ticks: number[] = [];
    const aliveHeaps: number[] = [];
    for (let tick = 0; tick < totalTicks; tick++) {
      session.setSnapshot(snapshotOf(tick));
      session.runLoop();
      session.pumpJobs();
      session.runGC();
      // 只取后半段稳态窗口:前半段是对象图构建期,读数本就会动。
      if (tick >= totalTicks / 2) {
        ticks.push(tick);
        aliveHeaps.push(session.memoryUsage().mallocSize);
      }
      session.drainIntents();
    }
    const count = aliveHeaps.length;
    const meanTick = ticks.reduce((sum, value) => sum + value, 0) / count;
    const meanHeap = aliveHeaps.reduce((sum, value) => sum + value, 0) / count;
    const slope =
      ticks.reduce(
        (sum, value, index) => sum + (value - meanTick) * (aliveHeaps[index]! - meanHeap),
        0,
      ) / ticks.reduce((sum, value) => sum + (value - meanTick) ** 2, 0);
    const range = Math.max(...aliveHeaps) - Math.min(...aliveHeaps);
    // 泄漏时斜率约 +360 B/tick;修好后应为 0。
    expect(Math.abs(slope)).toBeLessThan(1);
    // 窗口极差同样约 0:泄漏 300 tick 会积出约 108 KB,远超基线的 1%。
    expect(range).toBeLessThan(baseline / 100);
  } finally {
    session.dispose();
  }
}, 60_000);

// ── 上游缺陷规避:`Array.prototype.find` 家族的中断二次释放(quickjs-ng #1792) ──────────
//
// `js_array_find` 在每轮顶部的 `js_poll_interrupts` 处被中断时,异常出口会把上一轮已释放的
// 元素再释放一次(而数组仍持有它)。此后任一 `runGC()` 都会在 `gc_decref_child` /
// `js_free_shape0` 命中断言并 WASM trap。规避由宿主在载入脚本前灌一段等价 JS 实现
// (见 `array-search-shim.ts`)。两条用例:①替换实现后仍与规范同语义;②中断落在 find 里之后
// 再强制回收不再崩。

it("find 家族换上等价实现后仍与规范同语义(值 / 索引 / thisArg / 空洞 / TypeError)", async () => {
  const session = await openSandbox({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: "function loop() {}",
    seat: 0,
  });
  try {
    // 值与索引:三个方向都要对。
    expect(
      session.probe("Array.prototype.find.call([1, 2, 3], function (x) { return x > 1; })"),
    ).toBe(2);
    expect(
      session.probe("Array.prototype.findIndex.call([1, 2, 3], function (x) { return x > 1; })"),
    ).toBe(1);
    expect(
      session.probe("Array.prototype.findLast.call([1, 2, 3], function (x) { return x < 3; })"),
    ).toBe(2);
    expect(
      session.probe(
        "Array.prototype.findLastIndex.call([1, 2, 3], function (x) { return x < 3; })",
      ),
    ).toBe(1);
    // 未命中回 `undefined`。
    expect(
      session.probe("Array.prototype.find.call([1, 2, 3], function () { return false; })"),
    ).toBe(undefined);
    // `thisArg` 透传;空洞不参与谓词调用(按 HasProperty 判)。
    expect(
      session.probe(
        "Array.prototype.find.call([1, 2, 3], function (x) { return x === this.k; }, { k: 2 })",
      ),
    ).toBe(2);
    expect(
      session.probe(
        "(function () { var seen = 0; Array.prototype.find.call([, 1], function () { seen += 1; return false; }); return seen; })()",
      ),
    ).toBe(1);
    // 非函数谓词抛 `TypeError`;类数组也可用。
    expect(
      session.probe(
        "(function () { try { Array.prototype.find.call([1], 5); return 'no-throw'; } catch (e) { return e.name; } })()",
      ),
    ).toBe("TypeError");
    expect(
      session.probe(
        "Array.prototype.find.call({ length: 2, 0: 'a', 1: 'b' }, function (x) { return x === 'b'; })",
      ),
    ).toBe("b");
    // 命中元素只读一次(规范是 kValue;若读两次,把 getter 会被多叫一次)。
    expect(
      session.probe(
        "(function () { var reads = 0; var o = { length: 1 }; Object.defineProperty(o, 0, { get: function () { reads += 1; return 'v'; } }); var r = Array.prototype.find.call(o, function (x) { return x === 'v'; }); return reads + ':' + r; })()",
      ),
    ).toBe("1:v");
  } finally {
    session.dispose();
  }
}, 30_000);

it("规避 quickjs-ng #1792:中断落在 find 里之后再强制回收不崩(每次回收都显式断言)", async () => {
  // 载入期建好大数组(此时计数未 arm,不烧事件);每 tick 的 `loop()` 只做一次 find。
  // 事件上限压到 10000,find 扫描途中必被中断——未规避时下一次 `runGC()` 即 trap。
  const script = [
    "var items = [];",
    "for (var i = 0; i < 20000; i += 1) { items.push({ v: i }); }",
    "function loop() { items.find(function (x) { return false; }); }",
  ].join("\n");
  const session = await openSandbox({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: script,
    seat: 0,
    eventTickLimit: 10000,
  });
  try {
    const totalTicks = 8;
    for (let tick = 0; tick < totalTicks; tick++) {
      session.setSnapshot(snapshotOf(tick));
      session.beginTick();
      let thrown = false;
      try {
        session.runLoop();
        session.pumpJobs();
      } catch {
        // 事件计数截停本 tick:与真执行器同路,不当作 engine-crash。
        thrown = true;
      }
      const readings = session.endTick();
      // 前提断言:本 tick 真的**在 find 扫描途中**被事件计数截停。少了这一条,「没崩」可能
      // 只是因为压根没走到缺陷路径(例如 find 提前结束、事件上限没生效),用例会恒绿。
      expect(readings.eventTripped, `tick ${tick} 没有被事件计数截停,没走到 #1792 那条路径`).toBe(
        true,
      );
      expect(thrown, `tick ${tick} 的截停没有从 runLoop 抛出来`).toBe(true);
      // 判据断言:每次回收都是真实的第四步调用,不再崩溃的原判据保持不变
      // (未规避时它撞在 gc_decref_child / js_free_shape0 的断言上,trap 直接让整个用例失败)。
      // 下面三处都有返回值,断言落在返回值上——「跑完了」不再等同于「没崩」。
      session.runGC();
      expect(
        session.memoryUsage().mallocSize,
        `tick ${tick} 强制回收之后的存活堆读数不是正数`,
      ).toBeGreaterThan(0);
      expect(session.drainIntents().intents, `tick ${tick} 交回了脚本没产生的意图`).toEqual([]);
    }
  } finally {
    session.dispose();
  }
}, 30_000);

// ── 双计数(hld §5.3):控制流事件计数 + API 调用计数 ────────────────────────
//
// 两个计数都是**宿主 authored 的纯整数计数**,互为盲区:纯计算死循环由事件计数抓,API 轰炸由
// API 调用计数抓。夹具在 `fixtures/guest/event-spin.js` 与 `api-flood.js`。

const EVENT_SPIN_SCRIPT = readFixture("event-spin.js");
const API_FLOOD_SCRIPT = readFixture("api-flood.js");

it("计数回调内每次只做整数自增与比较;时钟按抽样读(不是每次)", () => {
  // 静态:回调源码里没有分配类构造。它每 5000 次控制流事件就被调到一次,放重活会拖慢每一步。
  // 时钟读取是**允许**的(hld §5.3:「不得放每次都做的重活;时钟按抽样读」),所以不列入禁词。
  const source = tickCounterHandler.toString();
  for (const forbidden of ["Math", "new ", ".push(", "Object.", "Array", "["]) {
    expect(source).not.toContain(forbidden);
  }
  // 行为:每 `WALL_CLOCK_SAMPLE_INTERVAL` 次回调才读一次钟——前 N-1 次一次都不读。
  const spy = vi.spyOn(performance, "now");
  try {
    const counter = createTickCounter({
      eventLimit: undefined,
      softLimit: 0,
      hardLimit: undefined,
    });
    counter.armed = true;
    for (let call = 0; call < WALL_CLOCK_SAMPLE_INTERVAL - 1; call++) {
      expect(tickCounterHandler(counter)).toBe(false);
    }
    // 未到抽样点:一次钟都没读。若回调每次都读钟,这一条红。
    expect(spy).not.toHaveBeenCalled();
    expect(tickCounterHandler(counter)).toBe(false);
    // 恰好到抽样点:读一次钟,并把首越读数记下。
    expect(spy).toHaveBeenCalledTimes(1);
    expect(counter.softValue).toBeGreaterThanOrEqual(0);
  } finally {
    spy.mockRestore();
  }
  // 事件计数:恰好按粒度自增,达阈才置截停标志。
  const counter = createTickCounter({
    eventLimit: 2 * INTERRUPT_EVENT_GRANULARITY,
    softLimit: undefined,
    hardLimit: undefined,
  });
  counter.armed = true;
  expect(tickCounterHandler(counter)).toBe(false);
  expect(counter.eventCount).toBe(INTERRUPT_EVENT_GRANULARITY);
  expect(tickCounterHandler(counter)).toBe(true);
  expect(counter.eventTripped).toBe(true);
  // 未 arm、或本轨未启用(阈值缺席)时,回调恒不截停。
  expect(
    tickCounterHandler(
      createTickCounter({ eventLimit: undefined, softLimit: undefined, hardLimit: undefined }),
    ),
  ).toBe(false);
  const idle = createTickCounter({ eventLimit: 1, softLimit: undefined, hardLimit: undefined });
  expect(tickCounterHandler(idle)).toBe(false);
});

it("纯计算死循环夹具被控制流事件计数截停(意图作废、产 tripped)", async () => {
  const limit = 10 * INTERRUPT_EVENT_GRANULARITY;
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: EVENT_SPIN_SCRIPT,
    seat: 0,
    eventTickLimit: limit,
  });
  try {
    runner.setSnapshot(snapshotOf(0));
    const output = runner.drainIntents();
    // 死循环交不出任何意图(它本来也不产生);本 tick 被截停。
    expect(output.intents).toEqual([]);
    expect(output.observations).toHaveLength(1);
    const tripped = output.observations[0];
    expect(tripped).toMatchObject({ kind: "tripped", track: EVENT_TRACK, limit });
    // 夹具一个 API 都不调,所以截停它的不可能是 API 计数轨(对照下一组)。
    expect(tripped?.value).toBeGreaterThanOrEqual(limit);
  } finally {
    dispose();
  }
});

it("事件计数轨的边界:阈值高低决定截停与否(能弄红的反例)", async () => {
  // 同一条有界重计算脚本:阈值远高于它的事件数 → 不截停,意图照常交回。
  const bounded = "function loop() { for (let i = 0; i < 20000; i++) {} move(0, 1, 0); }";
  const noTrip = await drainOneTick(bounded, {
    eventTickLimit: 1000 * INTERRUPT_EVENT_GRANULARITY,
  });
  expect(noTrip.observations).toEqual([]);
  expect(noTrip.intents).toEqual([{ kind: "move", unitId: 0, dx: 1, dy: 0 }]);
  // 阈值降到一格 → 截停,意图作废。两条一起才说明「截停」是阈值造成的,不是脚本本身交不出。
  const tripped = await drainOneTick(bounded, { eventTickLimit: INTERRUPT_EVENT_GRANULARITY });
  expect(tripped.intents).toEqual([]);
  expect(tripped.observations[0]).toMatchObject({ kind: "tripped", track: EVENT_TRACK });
  // 未定值(字段缺席)下本轨不启用:同一脚本连观测都不产,意图照常交回。
  const disabled = await drainOneTick(bounded);
  expect(disabled.observations).toEqual([]);
  expect(disabled.intents).toEqual([{ kind: "move", unitId: 0, dx: 1, dy: 0 }]);
});

it("本 tick 的事件计数在下一 tick 进入时重置(读数逐 tick 稳定)", async () => {
  const limit = 10 * INTERRUPT_EVENT_GRANULARITY;
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: EVENT_SPIN_SCRIPT,
    seat: 0,
    eventTickLimit: limit,
  });
  try {
    runner.setSnapshot(snapshotOf(0));
    const first = runner.drainIntents().observations[0];
    runner.setSnapshot(snapshotOf(1));
    const second = runner.drainIntents().observations[0];
    // 每 tick 从 0 起算 → 两 tick 读数相同;若累计不重置,第二 tick 会翻倍到 2×limit。
    expect(first?.value).toBe(limit);
    expect(second?.value).toBe(limit);
  } finally {
    dispose();
  }
});

it("API 轰炸夹具被 API 调用计数截停(意图作废、产 tripped)", async () => {
  const output = await drainOneTick(API_FLOOD_SCRIPT, { apiCallTickLimit: 400 });
  // 夹具在打完之后下一笔 move:超限 → 该座位本 tick 的意图全部作废,那笔 move 不该出现。
  expect(output.intents).toEqual([]);
  expect(output.observations).toHaveLength(1);
  const tripped = output.observations[0];
  expect(tripped).toMatchObject({ kind: "tripped", track: API_CALL_TRACK, limit: 400 });
  expect(tripped?.value).toBeGreaterThanOrEqual(400);
});

it("API 计数轨只在启用时生效:同一轰炸脚本未启用时正常交回意图(能弄红的反例)", async () => {
  const output = await drainOneTick(API_FLOOD_SCRIPT);
  expect(output.observations).toEqual([]);
  expect(output.intents).toEqual([{ kind: "move", unitId: 0, dx: 1, dy: 0 }]);
});

it("本 tick 的 API 计数在下一 tick 进入时重置", async () => {
  // 每 tick 3 次调用、上限 4:两 tick 都不该超。若计数不重置,第二 tick 累到 6 就超了。
  const script = "function loop() { getTick(); getTick(); move(7, 1, 0); }";
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: script,
    seat: 0,
    apiCallTickLimit: 4,
  });
  try {
    runner.setSnapshot(snapshotOf(0));
    const first = runner.drainIntents();
    runner.setSnapshot(snapshotOf(1));
    const second = runner.drainIntents();
    expect(first.observations).toEqual([]);
    expect(second.observations).toEqual([]);
    expect(second.intents).toEqual([{ kind: "move", unitId: 7, dx: 1, dy: 0 }]);
  } finally {
    dispose();
  }
});

// ── `loop()` 抛异常:不再冒成整场 engine-crash,而是计一次异常 ──────────────────
//
// 未被脚本吞掉的 guest 异常(脚本自己 `throw` / 引用已删的宿主桥 / 调未定义的 action / 访问未暴露字段)与三条预算
// 计数轨走**同一条写入口**:执行器交回一条 `tripped` 观测(轨名 `UNCAUGHT_EXCEPTION_TRACK`),步 0
// 落成 `count-exception-tick`。它**中止本 tick**——不排 drain、不判内存 / API,故只计一次、不与任何轨
// 叠加;VM 续用、模块级记忆保留。断言只钉子**外部可观察行为**:交回的载荷(观测量 / 故障位)与经
// 步 0 结算出的对局状态。

it("loop() 抛异常:意图作废、产一条异常轨 tripped、无故障位,VM 续用且记忆保留", async () => {
  // 第一 tick 抛、之后正常:同一 handle 两 tick 都跑,证明 VM 不重建、模块级 `n` 保留。
  const script = [
    "let n = 0;",
    "function loop() {",
    "  n += 1;",
    "  if (n === 1) {",
    '    throw new Error("deliberate");',
    "  }",
    "  move(n, 0, 0);",
    "}",
  ].join("\n");
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: script,
    seat: 0,
  });
  try {
    runner.setSnapshot(snapshotOf(0));
    const first = runner.drainIntents();
    expect(first.fault, "抛异常不是硬超时,不该置故障位").toBeUndefined();
    expect(first.intents).toEqual([]);
    expect(first.observations).toEqual([
      { kind: "tripped", track: UNCAUGHT_EXCEPTION_TRACK, value: 1, limit: 1, errorName: "Error" },
    ]);
    // 同一 handle 下一 tick 照常工作:`n` 已从 1 走到 2(记忆保留),意图正常交回。
    runner.setSnapshot(snapshotOf(1));
    const second = runner.drainIntents();
    expect(second.observations).toEqual([]);
    expect(second.intents).toEqual([{ kind: "move", unitId: 2, dx: 0, dy: 0 }]);
  } finally {
    dispose();
  }
});

it("越权异常与 loop() 抛异常同轨:引用已删桥 / 调未定义 action / 访问未暴露字段 各计一次,不冒成崩溃", async () => {
  // 「引用已删宿主桥」在 guest 里是一次普通 ReferenceError,未捕获时归本轨(§5.2 第五行)。
  const deletedBridge = await drainOneTick("function loop() { __setSnapshot({}); }");
  expect(deletedBridge.fault).toBeUndefined();
  expect(deletedBridge.intents).toEqual([]);
  expect(deletedBridge.observations).toEqual([
    {
      kind: "tripped",
      track: UNCAUGHT_EXCEPTION_TRACK,
      value: 1,
      limit: 1,
      errorName: "ReferenceError",
    },
  ]);
  // 「调未定义的 action」同样是普通 ReferenceError,与上一条同轨。
  const undefinedAction = await drainOneTick("function loop() { fly(0, 1, 0); }");
  expect(undefinedAction.fault).toBeUndefined();
  expect(undefinedAction.intents).toEqual([]);
  expect(undefinedAction.observations).toEqual([
    {
      kind: "tripped",
      track: UNCAUGHT_EXCEPTION_TRACK,
      value: 1,
      limit: 1,
      errorName: "ReferenceError",
    },
  ]);
  // 「访问未暴露字段」:引擎的世界快照不挂在脚本全局上(脚本只能经查询函数读),裸引用该字段仍是
  // 一次普通 ReferenceError,同轨计入。
  const unexposedField = await drainOneTick("function loop() { snapshot.units; }");
  expect(unexposedField.fault).toBeUndefined();
  expect(unexposedField.intents).toEqual([]);
  expect(unexposedField.observations).toEqual([
    {
      kind: "tripped",
      track: UNCAUGHT_EXCEPTION_TRACK,
      value: 1,
      limit: 1,
      errorName: "ReferenceError",
    },
  ]);
});

it("loop() 抛异常中止本 tick:不与内存 / API 轨叠加(同 tick 只计一次)", async () => {
  // 同一 tick 里既攥住远越判罚线的存活堆、又打爆 API 调用,最后抛异常:三件事若各判一次就是
  // 三次;中止语义下只该计异常轨这一次(内存 / API 两条轨都没机会说话)。
  const script = [
    "var hoard = [];",
    "function loop() {",
    "  for (var i = 0; i < 12; i += 1) { hoard.push(new Uint8Array(262144)); }",
    "  for (var j = 0; j < 500; j += 1) { getTick(); }",
    '  throw new Error("boom");',
    "}",
  ].join("\n");
  const output = await drainOneTick(script, { memoryTickCeiling: 1, apiCallTickLimit: 1 });
  expect(output.intents).toEqual([]);
  expect(output.observations).toEqual([
    { kind: "tripped", track: UNCAUGHT_EXCEPTION_TRACK, value: 1, limit: 1, errorName: "Error" },
  ]);
});

it("loop() 抛异常经步 0:exceptionTicks 累加、达上限判负出局、点位回归中立(不是整场 engine-crash)", async () => {
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: 'function loop() { throw new Error("deliberate"); }',
    seat: 0,
  });
  try {
    const idle = stubRunner(() => []);
    const budget = { exceptionTickLimit: 2 };
    const readings: number[][] = [];
    let state = makeState();
    for (let i = 0; i < 3; i++) {
      state = processTick(
        state,
        [runner, idle, idle, idle],
        loadRuleset(RULESET),
        { write: () => {} },
        undefined,
        budget,
      ).state;
      readings.push(state.players.map((player) => player.exceptionTicks));
    }
    // 计次数、不清零:1 → 2 → 2(出局后不再累加)。
    expect(readings[0]).toEqual([1, 0, 0, 0]);
    expect(readings[1]).toEqual([2, 0, 0, 0]);
    expect(readings[2]).toEqual([2, 0, 0, 0]);
    // 达上限即出局,名下点位回归中立——整场没有崩,状态照常结算。
    expect(state.players[0]?.alive).toBe(false);
    expect(state.sites.find((site) => site.id === 900)?.owner).toBe(-1);
  } finally {
    dispose();
  }
});

// ── 墙钟(hld §5.3):软限只观测、硬超时作废而非判罚 ────────────────────────

/**
 * 一段**有界但慢**的脚本:迭代 30 万次后才交回一笔 intent。它产生足够多的循环回边,
 * 使墙钟能被抽到样(每 `WALL_CLOCK_SAMPLE_INTERVAL` 次回调读一次钟),而自己会终上。
 */
const SLOW_SCRIPT = `function loop() {
  let acc = 0;
  for (let i = 0; i < 300000; i++) {
    acc = (acc + i) % 7;
  }
  move(acc, 1, 0);
}`;

it("墙钟软限:慢脚本产出一条 wall-clock-soft 观测(只观测、不判罚)", async () => {
  // 软限取 0:抽样到就必越。它与阈值高低无关,只验「越了软限就报一条」。
  const output = await drainOneTick(SLOW_SCRIPT, { wallClockSoftLimit: 0 });
  // 软限不判罚:意图照常交回(与 tripped 的「意图全部作废」相反)。
  expect(output.intents).toHaveLength(1);
  expect(output.observations).toHaveLength(1);
  const soft = output.observations[0];
  expect(soft).toMatchObject({ kind: "wall-clock-soft", track: WALL_CLOCK_TRACK, limit: 0 });
  expect(soft?.value).toBeGreaterThanOrEqual(0);
});

it("能弄红的反例:同一类脚本但回边不够,抽样不到就一条观测都不产", async () => {
  // 短脚本只产生远少于「每 5000 事件一格」的回边,回调一次不调,于是不抽样、不产观测。
  // 若把「读钟」做成每次 API 调用都做、或把软限当阈值无条件报,这一条红。
  const output = await drainOneTick("function loop() { move(0, 1, 0); }", {
    wallClockSoftLimit: 0,
  });
  expect(output.observations).toEqual([]);
  expect(output.intents).toHaveLength(1);
});

it("未定值(墙钟软限字段缺席)下本轨不启用:连回调都不装、不产观测", async () => {
  const output = await drainOneTick(SLOW_SCRIPT);
  expect(output.observations).toEqual([]);
});

it("墙钟硬超时:死循环被截停,交回 uncertain-timeout 故障位(作废而非判罚)", async () => {
  const output = await drainOneTick(EVENT_SPIN_SCRIPT, { wallClockHardTimeout: 1 });
  // 硬超时不产观测、不累加异常——它是一个故障位,不是一条读数。
  expect(output.fault).toBe("uncertain-timeout");
  expect(output.observations).toEqual([]);
  expect(output.intents).toEqual([]);
});

it("硬超时未触发时不置故障位,只有真的过了硬限才作废", async () => {
  const output = await drainOneTick("function loop() { move(0, 1, 0); }", {
    wallClockHardTimeout: 60000,
  });
  expect(output.fault).toBeUndefined();
  expect(output.intents).toHaveLength(1);
});

it("超限只作废该座位本 tick 的意图(不计异常):其余三方照常结算、引擎不受影响", async () => {
  // 座位 0 是 API 轰炸的真执行器;座位 1 是普通桩,替一个存在的单位下一笔 move。
  const seeker = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: API_FLOOD_SCRIPT,
    seat: 0,
    apiCallTickLimit: 400,
  });
  try {
    const state: GameState = {
      ...makeState(),
      units: [{ id: 50, owner: 1, type: "worker", x: 3, y: 3, hp: 2, carrying: 0 }],
    };
    const mover = stubRunner(() => [{ kind: "move", unitId: 50, dx: 1, dy: 0 }]);
    const result = processTick(
      state,
      [seeker.runner, mover, stubRunner(() => []), stubRunner(() => [])],
      loadRuleset(RULESET),
      { write: () => {} },
    );
    // 座位 0 的意图被作废但这个 tick **不计异常**(超预算不是死刑);座位 1 的单位照常移动
    // ——超限不污染其他三方与引擎。
    expect(result.state.players.map((player) => player.exceptionTicks)).toEqual([0, 0, 0, 0]);
    expect(result.state.units.find((unit) => unit.id === 50)?.x).toBe(4);
  } finally {
    seeker.dispose();
  }
});

it("每 tick 跑爆事件预算不会被判负:连超三 tick 仍存活、计数恒 0、点位不回归中立", async () => {
  // 这一条是「超预算不是死刑」的地基用例:同一份死循环脚本、同一组阈值,改判据之前它在第三个
  // tick 就被判负出局(旧用例断言的正是那条),现在它只是每 tick 白跑一次。
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: EVENT_SPIN_SCRIPT,
    seat: 0,
    eventTickLimit: 10 * INTERRUPT_EVENT_GRANULARITY,
  });
  try {
    const idle = stubRunner(() => []);
    const budget = { exceptionTickLimit: 2 };
    const readings: number[][] = [];
    let state = makeState();
    for (let i = 0; i < 3; i++) {
      state = processTick(
        state,
        [runner, idle, idle, idle],
        loadRuleset(RULESET),
        { write: () => {} },
        undefined,
        budget,
      ).state;
      readings.push(state.players.map((player) => player.exceptionTicks));
    }
    // 三条 tick 全都没往计数里添数:超限的后果只是那一 tick 的意图作废。
    expect(readings).toEqual([
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ]);
    // 仍在场上,名下基地仍是自己的(判负会把点位回归中立)。
    expect(state.players[0]?.alive).toBe(true);
    expect(state.sites.find((site) => site.id === 900)?.owner).toBe(0);
  } finally {
    dispose();
  }
});

it("每 tick 抛未捕获异常仍会判负:exceptionTicks 跨 tick 单调不减,达上限即出局、点位回归中立", async () => {
  // 「反复失控不能靠计数重置逃逸」这条不变量还在,只是它现在只对**未捕获异常**那条轨成立。
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: 'function loop() { throw new Error("every-tick"); }',
    seat: 0,
  });
  try {
    const idle = stubRunner(() => []);
    const budget = { exceptionTickLimit: 2 };
    const readings: number[][] = [];
    let state = makeState();
    for (let i = 0; i < 3; i++) {
      state = processTick(
        state,
        [runner, idle, idle, idle],
        loadRuleset(RULESET),
        { write: () => {} },
        undefined,
        budget,
      ).state;
      readings.push(state.players.map((player) => player.exceptionTicks));
    }
    // 单调不减:1 → 2 → 2(出局后不再累加)。
    expect(readings[0]).toEqual([1, 0, 0, 0]);
    expect(readings[1]).toEqual([2, 0, 0, 0]);
    expect(readings[2]).toEqual([2, 0, 0, 0]);
    // 达上限即出局,名下点位回归中立。
    expect(state.players[0]?.alive).toBe(false);
    expect(state.sites.find((site) => site.id === 900)?.owner).toBe(-1);
  } finally {
    dispose();
  }
});

// ── 判定 → 分轨(经步 0 的唯一写入口) ─────────────────────────────────────────
//
// 观测不自己写状态:`tripped` 搭同一次返回载荷回到步 0,由它**按轨名**分两条路——未捕获异常
// 落成一条 `count-exception-tick` 变更(唯一写入口),三条预算键只留观测、不写状态
// (见 `processor/steps/step0-dispatch.ts`)。这里用真执行器把两条路各端到端跑一遍。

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

it("撑内存的座位经步 0 只作废意图、不累加 exceptionTicks(内存判罚线也不是死刑)", async () => {
  const ceiling = (await baselineAliveHeap()) + MIB;
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: HOARD_SCRIPT,
    seat: 0,
    memoryTickCeiling: ceiling,
  });
  try {
    const idle = stubRunner(() => []);
    const recorded: string[] = [];
    const result = processTick(
      makeState(),
      [runner, idle, idle, idle],
      loadRuleset(RULESET),
      { write: () => {} },
      { record: (record) => void recorded.push(record.kind) },
    );
    expect(result.state.players.map((player) => player.exceptionTicks)).toEqual([0, 0, 0, 0]);
    expect(result.state.players.every((player) => player.alive)).toBe(true);
    // 留痕照旧:那一 tick 被截断的事实进观测(取证读它),只是不推向判负。
    expect(recorded).toEqual(["exception"]);
  } finally {
    dispose();
  }
});

it("诊断持久化：真实 TypeError 的 tick/seat/类别与安全类型经 JSONL 写盘读回保留", async () => {
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: 'function loop() { throw new TypeError("SECRET-not-for-replay"); }',
    seat: 2,
  });
  const dir = mkdtempSync(join(tmpdir(), "model-war-diagnostic-"));
  try {
    const idle = stubRunner(() => []);
    const lines: string[] = [];
    const records: string[] = [];
    const result = processTick(
      { ...makeState(), tick: 7 },
      [idle, idle, runner, idle],
      loadRuleset(RULESET),
      { write: (line) => lines.push(line) },
      { record: (record) => records.push(JSON.stringify(record)) },
    );
    const path = join(dir, "observations.jsonl");
    writeFileSync(path, `${records.join("\n")}\n`);
    const restored = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(restored).toEqual([
      {
        kind: "exception",
        tick: 7,
        seat: 2,
        diagnostic: { category: "uncaught-exception", errorName: "TypeError" },
      },
    ]);
    expect(readFileSync(path, "utf8")).not.toContain("SECRET-not-for-replay");
    expect(JSON.parse(lines[0] ?? "null").events).toEqual([]);
    expect(result.state.players.map((player) => player.exceptionTicks)).toEqual([0, 0, 1, 0]);
    expect(result.state.players.every((player) => player.alive)).toBe(true);
  } finally {
    dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("诊断持久化：真实宿主栈溢出保留 RangeError 类型，仍只计一次异常", async () => {
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    seat: 0,
    scriptCode: "function loop() { function recur() { recur(); } recur(); }",
  });
  try {
    const records: string[] = [];
    const idle = stubRunner(() => []);
    const result = processTick(
      makeState(),
      [runner, idle, idle, idle],
      loadRuleset(RULESET),
      { write: () => {} },
      { record: (record) => records.push(JSON.stringify(record)) },
    );
    expect(records.map((line) => JSON.parse(line))).toEqual([
      {
        kind: "exception",
        tick: 0,
        seat: 0,
        diagnostic: { category: "uncaught-exception", errorName: "RangeError" },
      },
    ]);
    expect(result.state.players[0]?.exceptionTicks).toBe(1);
  } finally {
    dispose();
  }
});

it("诊断持久化：真实硬超时作废该 tick，不写诊断也不累加玩家异常", async () => {
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    seat: 0,
    wallClockHardTimeout: 1,
    scriptCode: "function loop() { while (true) {} }",
  });
  try {
    const records: string[] = [];
    const lines: string[] = [];
    const idle = stubRunner(() => []);
    const result = processTick(
      makeState(),
      [runner, idle, idle, idle],
      loadRuleset(RULESET),
      { write: (line) => lines.push(line) },
      { record: (record) => records.push(JSON.stringify(record)) },
    );
    expect(result.fault).toBe("uncertain-timeout");
    expect(result.state.players.map((player) => player.exceptionTicks)).toEqual([0, 0, 0, 0]);
    expect(records).toEqual([]);
    expect(lines).toEqual([]);
  } finally {
    dispose();
  }
});

// 正式行动事实：只经已固定的 openSandbox/createQuickJsRunner 载荷观察。
const NO_ACTION_ERRORS = {
  ERR_NOT_ENOUGH_RESOURCES: 0,
  ERR_INVALID_UNIT: 0,
  ERR_NOT_OWNER: 0,
  ERR_OUT_OF_RANGE: 0,
  ERR_INVALID_TARGET: 0,
  ERR_INVALID_SITE: 0,
  ERR_BAD_ARGS: 0,
};

const NO_ACTION_FACTS = {
  calls: { move: 0, moveTo: 0, attack: 0, harvest: 0, transfer: 0, spawnUnit: 0 },
  errors: {
    move: NO_ACTION_ERRORS,
    moveTo: NO_ACTION_ERRORS,
    attack: NO_ACTION_ERRORS,
    harvest: NO_ACTION_ERRORS,
    transfer: NO_ACTION_ERRORS,
    spawnUnit: NO_ACTION_ERRORS,
  },
};

it("行动事实：忽略公开错误仍按动作计数，非法兵种早退也经原 drain 返回", async () => {
  const session = await openSandbox({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: `function loop() {
      move(999, 1, 0);
      moveTo(999, 0, 0);
      attack(999, 998);
      harvest(999, 998);
      transfer(999);
      spawnUnit(999, "not-a-unit");
      spawnUnit(999, "worker");
    }`,
    seat: 0,
  });
  try {
    session.setSnapshot(snapshotOf(0));
    session.runLoop();
    expect(session.drainIntents()).toMatchObject({
      apiCalls: 7,
      actionFacts: {
        calls: { move: 1, moveTo: 1, attack: 1, harvest: 1, transfer: 1, spawnUnit: 2 },
        errors: {
          move: { ...NO_ACTION_ERRORS, ERR_INVALID_UNIT: 1 },
          moveTo: { ...NO_ACTION_ERRORS, ERR_INVALID_UNIT: 1 },
          attack: { ...NO_ACTION_ERRORS, ERR_INVALID_UNIT: 1 },
          harvest: { ...NO_ACTION_ERRORS, ERR_INVALID_UNIT: 1 },
          transfer: { ...NO_ACTION_ERRORS, ERR_INVALID_UNIT: 1 },
          spawnUnit: { ...NO_ACTION_ERRORS, ERR_BAD_ARGS: 1, ERR_INVALID_SITE: 1 },
        },
      },
    });
  } finally {
    session.dispose();
  }
});

it("行动事实：API 超限仍交回已采计数，但本 tick 意图作废", async () => {
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: "function loop() { move(999, 1, 0); getTick(); }",
    seat: 0,
    apiCallTickLimit: 2,
  });
  try {
    runner.setSnapshot(snapshotOf(0));
    expect(runner.drainIntents()).toEqual({
      intents: [],
      observations: [{ kind: "tripped", track: API_CALL_TRACK, value: 2, limit: 2 }],
      actionFacts: {
        calls: { ...NO_ACTION_FACTS.calls, move: 1 },
        errors: { ...NO_ACTION_FACTS.errors, move: { ...NO_ACTION_ERRORS, ERR_INVALID_UNIT: 1 } },
      },
      // 占用读数只报告**采到的那几条**:本 runner 只启用了 API 轨(没有事件计数回调、
      // 没有内存轨的强制回收),所以这里只有 `apiCalls`——不是"另两条为 0"。
      peakUsage: { apiCalls: 2 },
    });
  } finally {
    dispose();
  }
});

it("行动事实：异步 job 属于本 tick，下一快照清零且旧载荷保持独立", async () => {
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: `function loop() {
      if (getTick() === 0) {
        Promise.resolve().then(() => {
          move(999, 1, 0);
          return Promise.resolve().then(() => spawnUnit(999, "invalid"));
        });
      } else if (getTick() === 2) {
        move(999, 1, 0);
      }
    }`,
    seat: 0,
  });
  try {
    runner.setSnapshot(snapshotOf(0));
    const first = runner.drainIntents();
    runner.setSnapshot(snapshotOf(1));
    expect(runner.drainIntents().actionFacts).toEqual(NO_ACTION_FACTS);
    runner.setSnapshot(snapshotOf(2));
    expect(runner.drainIntents().actionFacts).toEqual({
      calls: { ...NO_ACTION_FACTS.calls, move: 1 },
      errors: { ...NO_ACTION_FACTS.errors, move: { ...NO_ACTION_ERRORS, ERR_INVALID_UNIT: 1 } },
    });
    expect(first.actionFacts).toEqual({
      calls: { ...NO_ACTION_FACTS.calls, move: 1, spawnUnit: 1 },
      errors: {
        ...NO_ACTION_FACTS.errors,
        move: { ...NO_ACTION_ERRORS, ERR_INVALID_UNIT: 1 },
        spawnUnit: { ...NO_ACTION_ERRORS, ERR_BAD_ARGS: 1 },
      },
    });
  } finally {
    dispose();
  }
});

it.each([
  { stop: 'throw new Error("uncaught");', track: UNCAUGHT_EXCEPTION_TRACK, limit: undefined },
  { stop: "while (true) {}", track: EVENT_TRACK, limit: INTERRUPT_EVENT_GRANULARITY },
])("行动事实：$track 截停缺失 facts，下一 tick 不残留部分计数", async ({ stop, track, limit }) => {
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    scriptCode: `function loop() { if (getTick() === 0) { move(999, 1, 0); ${stop} } }`,
    seat: 0,
    ...(limit === undefined ? {} : { eventTickLimit: limit }),
  });
  try {
    runner.setSnapshot(snapshotOf(0));
    const stopped = runner.drainIntents();
    expect(stopped).not.toHaveProperty("actionFacts");
    expect(stopped.intents).toEqual([]);
    expect(stopped.observations).toEqual([
      {
        kind: "tripped",
        track,
        value: limit ?? 1,
        limit: limit ?? 1,
        ...(track === UNCAUGHT_EXCEPTION_TRACK ? { errorName: "Error" } : {}),
      },
    ]);
    runner.setSnapshot(snapshotOf(1));
    expect(runner.drainIntents().actionFacts).toEqual(NO_ACTION_FACTS);
  } finally {
    dispose();
  }
});

const actionSnapshot = (): Snapshot => ({
  tick: 0,
  size: 8,
  terrain: plain(8),
  players: [{ index: 0, resources: 0, alive: true, exceptionTicks: 0 }],
  units: [
    { id: 1, owner: 0, type: "worker", x: 1, y: 1, hp: 2, carrying: 0 },
    { id: 2, owner: 0, type: "melee", x: 2, y: 1, hp: 12, carrying: 0 },
    { id: 3, owner: 1, type: "melee", x: 7, y: 7, hp: 12, carrying: 0 },
  ],
  sites: [
    {
      id: 900,
      kind: "base",
      owner: 0,
      x: 0,
      y: 0,
      progressOwner: -1,
      progress: 0,
      producing: null,
    },
  ],
});

it("行动事实：真实非法参数与规则拒绝记录公开错误，不依赖脚本检查返回值", async () => {
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    ruleset: RULESET,
    scriptCode: `function loop() {
      move(1, 2, 0);
      move(3, 1, 0);
      moveTo(1, -1, 0);
      attack(2, 3);
      attack(2, 900);
      harvest(1, 900);
      transfer(1);
      spawnUnit(900, "worker");
    }`,
    seat: 0,
  });
  try {
    runner.setSnapshot(actionSnapshot());
    expect(runner.drainIntents().actionFacts).toEqual({
      calls: { move: 2, moveTo: 1, attack: 2, harvest: 1, transfer: 1, spawnUnit: 1 },
      errors: {
        move: { ...NO_ACTION_ERRORS, ERR_BAD_ARGS: 1, ERR_NOT_OWNER: 1 },
        moveTo: { ...NO_ACTION_ERRORS, ERR_INVALID_TARGET: 1 },
        attack: { ...NO_ACTION_ERRORS, ERR_OUT_OF_RANGE: 1, ERR_INVALID_TARGET: 1 },
        harvest: { ...NO_ACTION_ERRORS, ERR_INVALID_SITE: 1 },
        transfer: { ...NO_ACTION_ERRORS, ERR_INVALID_TARGET: 1 },
        spawnUnit: { ...NO_ACTION_ERRORS, ERR_NOT_ENOUGH_RESOURCES: 1 },
      },
    });
  } finally {
    dispose();
  }
});

it("行动事实：正常与静默拒绝返回 undefined，只交回 calls/errors，不声称成功", async () => {
  const { runner, dispose } = await createQuickJsRunner({
    wasm: wasmModule,
    runtimeCode,
    ruleset: RULESET,
    scriptCode: `function loop() {
      const results = [move(1, 1, 0), moveTo(1, 2, 1), attack(2, 3),
        harvest(1, 901), transfer(1), spawnUnit(900, "worker")];
      if (results.some(r => r !== undefined)) throw new Error("expected undefined");
    }`,
    seat: 0,
  });
  try {
    const initial = actionSnapshot();
    runner.setSnapshot({
      ...initial,
      players: [{ index: 0, resources: 16, alive: true, exceptionTicks: 0 }],
      units: [
        { id: 1, owner: 0, type: "worker", x: 1, y: 1, hp: 2, carrying: 1 },
        { id: 2, owner: 0, type: "melee", x: 2, y: 1, hp: 12, carrying: 0 },
        { id: 3, owner: 1, type: "melee", x: 3, y: 1, hp: 12, carrying: 0 },
      ],
      sites: [
        {
          id: 900,
          kind: "base",
          owner: 0,
          x: 0,
          y: 0,
          progressOwner: -1,
          progress: 0,
          producing: { type: "worker", remainingTicks: 1 },
        },
        {
          id: 901,
          kind: "resource",
          owner: 0,
          x: 0,
          y: 1,
          progressOwner: -1,
          progress: 0,
          producing: null,
          remaining: 20,
        },
      ],
    });
    const output = runner.drainIntents();
    expect(output.observations).toEqual([]);
    expect(output.actionFacts).toEqual({
      calls: { move: 1, moveTo: 1, attack: 1, harvest: 1, transfer: 1, spawnUnit: 1 },
      errors: NO_ACTION_FACTS.errors,
    });
  } finally {
    dispose();
  }
});

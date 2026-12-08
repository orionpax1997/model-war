/**
 * 上一 tick 的预算读数:脚本读到的必须与引擎那一侧的截断事实一致,且**只答调用者自己**。
 *
 * ── 接缝:跑一局的入口 ──
 *
 * 两个查询(`getLastTickTruncated` / `getLastTickEventBudget`,契约面 `api.md` §2.4)只有脚本
 * 调得动,所以本文件不测「某个函数返回了什么」,而是跑一局:桩脚本每 tick 读一次那两个查询,
 * 把结论**写成一个可观察的意图**(移动方向),再拿两侧对账——
 *
 * - 脚本侧:交回的意图(方向即结论);
 * - 引擎侧:`tripped` 观测(那一 tick 到底有没有被截断)与终态的 `truncatedAtTick`。
 *
 * 判据落在「读数 → 方向」这张对照上,所以它答的是一个能被弄红的问题:读数撒了谎,方向就变了。
 *
 * ── 为什么方向要编码成四种 ──
 *
 * 四件事各有一个方向,任何一件事错都会落进「其他」那一格:
 *
 * | 方向      | 脚本看到的事实                                |
 * | --------- | --------------------------------------------- |
 * | `(1, 0)`  | 还没有上一 tick 的读数(`getTick() === 0`)      |
 * | `(0, -1)` | 上一 tick 没被截断,读数合法且用量**没到**上限  |
 * | `(0, 1)`  | 上一 tick 被截断,且用量**贴着**上限            |
 * | `(-1, 0)` | 其他:上限与规则集对不上,或读数自相矛盾         |
 *
 * 上限不在脚本里手抄:它由规则集现读、拼进脚本文本(`LIMIT`),于是「读数里的上限与规则集一致」
 * 这条是脚本自己判的,判错就落到 `(-1, 0)`。
 *
 * ── 「只答自己」怎么测 ──
 *
 * 四个座位跑**同一份脚本文本**,只有座位 0 在某一 tick 把预算烧爆。其余三席在同一 tick 读到的
 * 必须是「没被截断、用量没到上限」——它们的读数里没有别人的用量可读:宿主按座位各交一份,
 * 「读到别人的」在这条路上不可构造。终态的 `truncatedAtTick` 同时从引擎侧钉一遍:
 * 只有一个座位有那个时刻。
 *
 * ── 为什么本文件要碰 guest 源码两次 ──
 *
 * `sandbox-runtime/index.ts` **不是一个能在 Node 里 import 的模块**:它顶层要读两个由构建期 `define`
 * 注入的桥名,并把 API 面铺到 `globalThis` 上。所以宿主侧只能从两个方向碰到它,本文件两个方向都碰:
 *
 * 1. **读字节**:把那段源码读进来、现打一份 bundle,再跑同一场对拍——读数在源码里也成立,而不只在
 *    入库产物里;
 * 2. **动态 import 一次并断言它当场 `ReferenceError`**:这条边既是「为什么只能读字节」的判据,也让
 *    依赖图看见这个文件——`check` 判断「改了它有谁看着」走的正是那张图,没有这条边,「改了 guest
 *    源码」会被逐文件探针读成「一条用例都没选中」。`readFileSync` 造不出这条边(图只认 import)。
 *
 * ── 烧爆的那一 tick 看不到自己的方向 ──
 *
 * 被截断的 tick 交回空意图(这正是截断的定义),所以「读到被截断」只能从**下一个** tick 的意图
 * 里看。脚本因此只在第 2 tick 烧一次:第 1 tick 的读数(正常)、第 3 tick 的读数(截断后)
 * 都能落在意图里。
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { beforeAll, expect, it } from "vitest";
import {
  QUICKJS_WASI_VERSION,
  SANDBOX_RUNTIME_ARTIFACT_PATH,
  SANDBOX_RUNTIME_HASH,
  type MapDefinition,
  type ReplayLine,
  type Ruleset,
} from "@model-war/replay";

import { runMatch } from "./index.js";
import type { Intent } from "./processor/intents.js";
import {
  HOST_BRIDGE_DRAIN_INTENTS,
  HOST_BRIDGE_SET_SNAPSHOT,
  type ObservationRecord,
  type SeatRunner,
} from "./runner/index.js";
import {
  WASI_CLOCK_MS,
  WASI_RANDOM_FILL,
  WASI_TIMEZONE_OFFSET_MINUTES,
  createQuickJsRunner,
} from "./runner/quickjs.js";
import type { GameState, PlayerIndex } from "./world/state.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const wasmPath = fileURLToPath(import.meta.resolve("quickjs-wasi/quickjs.wasm"));
/** 被测运行时字节 = **入库产物**(不是现打的 bundle),这样对局走的就是契约承诺的那份字节。 */
const artifactPath = `${root}${SANDBOX_RUNTIME_ARTIFACT_PATH}`;
/** guest 侧源码的字节(见下面 `buildFromSource` 与文件头那一段)。 */
const runtimeSourcePath = `${root}packages/engine/src/sandbox-runtime/index.ts`;

const RULESET = JSON.parse(readFileSync(`${root}rulesets/v1.json`, "utf8")) as Ruleset;
const MAP = JSON.parse(readFileSync(`${root}maps/open-clash.json`, "utf8")) as MapDefinition;
const SEED = 20260102;

/** 座位 0 在这一 tick 把控制流事件预算烧爆(其余 tick 与其余座位都不烧)。 */
const BURN_TICK = 2;

/** 桩脚本读两个查询,把结论写成一个可观察的意图。上限由规则集现读、拼进来。 */
const readerScript = (eventTickLimit: number): string =>
  `var LIMIT = ${String(eventTickLimit)};
function loop() {
  const me = getMyIndex();
  const units = getObjectsByType("unit", { owner: me });
  const unit = units[0];
  const budget = getLastTickEventBudget();
  const truncated = getLastTickTruncated();
  if (unit !== undefined) {
    if (budget === null) {
      move(unit.id, 1, 0);
    } else if (budget.limit !== LIMIT) {
      move(unit.id, -1, 0);
    } else if (truncated && budget.used >= budget.limit) {
      move(unit.id, 0, 1);
    } else if (!truncated && budget.used < budget.limit) {
      move(unit.id, 0, -1);
    } else {
      move(unit.id, -1, 0);
    }
  }
  if (me === 0 && getTick() === ${String(BURN_TICK)}) {
    for (;;) {}
  }
}
`;

/** meta 行的执行器读数:真哈希 + 三件套(与 `budget-mismatch.test.ts` 同形)。 */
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

const PLAYERS = [0, 1, 2, 3].map((seat) => ({
  model: `reader-${String(seat)}`,
  archiveRef: `archive/reader/${String(seat)}`,
  seat: seat as PlayerIndex,
}));

/** 一 tick 交回的意图:方向就是脚本读到的结论(见文件头那张对照)。 */
type TickIntents = { readonly tick: number; readonly intents: readonly Intent[] };

/**
 * 包一层执行器,记下每 tick 的 tick 号与**交回的意图**。
 *
 * 两个方法逐字转发(含 `lastTick`):包一层不能悄悄改了读数进来的路径,否则本文件测的就不是
 * 生产那条路了。
 */
const recording = (runner: SeatRunner, log: TickIntents[]): SeatRunner => {
  let tick = -1;
  return {
    setSnapshot: (snapshot, lastTick) => {
      tick = snapshot.tick;
      runner.setSnapshot(snapshot, lastTick);
    },
    drainIntents: () => {
      const output = runner.drainIntents();
      log.push({ tick, intents: output.intents });
      return output;
    },
  };
};

/** 一场真实执行的四个方向:下标即座位号。 */
type MatchFacts = {
  readonly logs: readonly (readonly TickIntents[])[];
  readonly observations: readonly ObservationRecord[];
  readonly lines: readonly ReplayLine[];
  readonly finalState: GameState;
};

/**
 * 从 guest 源码现打一份 runtime bundle,用的正是构建面那两条 `define`(桥名由前缀拼,不写字面量)。
 *
 * 入口走 `stdin`(内容 = `?raw` 读来的源码),相对 import 相对源码目录解析——与从文件入口打进
 * bundle 等价。不用文件入口的理由只有一条:本文件必须先**读到**那份源码(见文件头)。
 */
const buildFromSource = async (): Promise<string> => {
  const built = await build({
    stdin: {
      contents: readFileSync(runtimeSourcePath, "utf8"),
      resolveDir: fileURLToPath(new URL("./sandbox-runtime", import.meta.url)),
      loader: "ts",
      sourcefile: "index.ts",
    },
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

/** 入库产物,与从 guest 源码现打的那一份:同一场脚本、同一套预算,读数必须一样。 */
const runtimeCodes = {
  artifact: readFileSync(artifactPath, "utf8"),
  source: "",
} as { artifact: string; source: string };

let facts: MatchFacts;
let sourceFacts: MatchFacts;

/** 跑一整场桩脚本对局,记下每 tick 交回的意图与引擎侧的观测。`runtimeCode` 决定跑哪一份 bundle。 */
const runScenario = async (wasm: WebAssembly.Module, runtimeCode: string): Promise<MatchFacts> => {
  const scriptCode = readerScript(RULESET.eventTickLimit);
  const handles = await Promise.all(
    ([0, 1, 2, 3] as const).map((seat) =>
      createQuickJsRunner({
        wasm,
        runtimeCode,
        scriptCode,
        seat,
        ruleset: RULESET,
        // 事件计数轨的阈值必须交给**执行器**(它在构造时装上计数回调):`runMatch` 的 `budget`
        // 只喂步 5 的淘汰判定,不装计数器——不传这一栏,`for (;;) {}` 就没人截得住。
        eventTickLimit: RULESET.eventTickLimit,
      }),
    ),
  );
  const logs: TickIntents[][] = [[], [], [], []];
  const observations: ObservationRecord[] = [];
  const lines: string[] = [];
  try {
    const result = runMatch({
      ruleset: RULESET,
      map: MAP,
      seed: SEED,
      head,
      players: PLAYERS,
      runners: handles.map((handle, seat) => recording(handle.runner, logs[seat]!)),
      budget: { eventTickLimit: RULESET.eventTickLimit },
      sink: { write: (line) => void lines.push(line) },
      observations: { record: (record) => void observations.push(record) },
    });
    if (result.status !== "completed") {
      throw new Error(`这一局本应跑完,实际是 ${result.status}`);
    }
    return {
      logs,
      observations,
      lines: lines.map((line) => JSON.parse(line) as ReplayLine),
      finalState: result.finalState,
    };
  } finally {
    for (const handle of handles) {
      handle.dispose();
    }
  }
};

beforeAll(async () => {
  const wasm = await WebAssembly.compile(readFileSync(wasmPath));
  runtimeCodes.source = await buildFromSource();
  facts = await runScenario(wasm, runtimeCodes.artifact);
  sourceFacts = await runScenario(wasm, runtimeCodes.source);
}, 240_000);

/** 某座位在某一 tick 交回的那一条移动意图的方向;没交回移动意图就是 `null`(被截断的那一 tick)。 */
const directionAtOf = (
  from: MatchFacts,
  seat: PlayerIndex,
  tick: number,
): readonly [number, number] | null => {
  const entry = from.logs[seat]?.find((candidate) => candidate.tick === tick);
  const move = entry?.intents.find((intent) => intent.kind === "move");
  return move !== undefined && move.kind === "move" ? [move.dx, move.dy] : null;
};

const directionAt = (seat: PlayerIndex, tick: number): readonly [number, number] | null =>
  directionAtOf(facts, seat, tick);

it("第 0 tick:还没有上一 tick 的读数,截断查询答 false、用量查询答 null", () => {
  for (const seat of [0, 1, 2, 3] as const) {
    expect(directionAt(seat, 0), `座位 ${String(seat)} 第 0 tick 的读数不是「还没有」`).toEqual([
      1, 0,
    ]);
  }
});

it("正常 tick:读到「上一 tick 没被截断」,上限与规则集里的取值一致、用量没到上限", () => {
  for (const seat of [0, 1, 2, 3] as const) {
    expect(directionAt(seat, 1), `座位 ${String(seat)} 第 1 tick 的读数不对`).toEqual([0, -1]);
  }
});

it("烧爆预算之后的下一个 tick:读到「上一 tick 被截断了」,且用量贴着上限", () => {
  // 引擎侧的事实先钉住:全局限座 0 在第 2 tick 被事件轨截停了一次(不是「脚本自己不进那个分支」)。
  const trips = facts.observations.filter(
    (record) => record.kind === "exception" && record.diagnostic.category === "event-budget",
  );
  expect(trips.map((record) => ({ tick: record.tick, seat: record.seat }))).toEqual([
    { tick: BURN_TICK, seat: 0 },
  ]);
  expect(directionAt(0, 3), "座位 0 没读到「上一 tick 被截断」,或读数没贴着上限").toEqual([0, 1]);
  // 再下一 tick 回到正常:截断是「上一 tick」这一个事实,不是一旦发生就永远为真。
  expect(directionAt(0, 4), "截断读数的有效期超过了一 tick").toEqual([0, -1]);
});

it("guest 源码不是一个能在宿主里 import 的模块:它的桥名由构建期注入", async () => {
  // 这一条同时钉两件事:①「宿主侧只能读字节」这条约束是真的(不是注释里的说法);
  // ②依赖图因此看得见本文件——它是**唯一**一个动态 import 了 guest 源码的用例。
  //
  // 它真正的读者是**选测**,不是行为:guest 源码在宿主里被 import 会当场 `ReferenceError`,
  // 而那条 `import` 边让 `packages/tools/src/scope/` 的改动半径能把本文件选进来
  // (改了 `sandbox-runtime` 就该跑这一支)。行为判据在下面几条里——退役这条 import 边,
  // 红的是「改 guest 源码时选不中这些用例」,不是「读数算错了」。
  await expect(import("./sandbox-runtime/index.js")).rejects.toThrow(/HOST_BRIDGE_SET_SNAPSHOT/);
});

it("读数长在 guest 源码里,不只长在入库产物里:源码现打的那份 bundle 答出同一组读数", () => {
  // 逐 tick 逐座位比**交回的意图**(方向即结论)与引擎侧的截停观测。两份 bundle 若只在其中一份
  // 实现了这两个查询,这里就分叉:入库产物那一侧会落进「其他」方向,或截停观测对不上。
  expect(sourceFacts.logs.map((log) => log.map((entry) => entry.intents))).toEqual(
    facts.logs.map((log) => log.map((entry) => entry.intents)),
  );
  expect(sourceFacts.observations).toEqual(facts.observations);
  // 空转的反面:两份都真的跑到了读数的四种分支上(第 0 tick 的「还没有」、正常、截断)。
  expect(directionAtOf(sourceFacts, 0, 0)).toEqual([1, 0]);
  expect(directionAtOf(sourceFacts, 0, 1)).toEqual([0, -1]);
  expect(directionAtOf(sourceFacts, 0, 3)).toEqual([0, 1]);
});

it("读数只答调用者自己:同一局里只有被截断的那个座位读得到,别人读到的仍是自己的用量", () => {
  // 座位 0 在第 2 tick 被截断,第 3 tick 它读到了(正面:这条渠道真的通)。
  expect(directionAt(0, 3), "被截断的那个座位自己反而读不到").toEqual([0, 1]);
  // 另外三席在**同一 tick** 读到的必须是「没被截断、用量没到上限」。
  for (const seat of [1, 2, 3] as const) {
    expect(directionAt(seat, 3), `座位 ${String(seat)} 读到了别人的截断`).toEqual([0, -1]);
  }
  // 引擎侧同一件事:只有座位 0 那一格有截断时刻。
  expect(facts.finalState.truncatedAtTick).toEqual([BURN_TICK, null, null, null]);
});

it("读数不进玩家形状、也不进快照:玩家仍是四栏,回放里的 tick 行也没有多出预算栏", () => {
  const players = facts.finalState.players;
  for (const player of players) {
    expect(Object.keys(player).sort()).toEqual(["alive", "exceptionTicks", "index", "resources"]);
  }
  const tickLines = facts.lines.filter((line) => line.type === "tick");
  expect(tickLines.length).toBeGreaterThan(0);
  for (const line of tickLines) {
    expect(Object.keys(line).sort()).toEqual([
      "events",
      "players",
      "sites",
      "stateHash",
      "tick",
      "type",
      "units",
    ]);
  }
});

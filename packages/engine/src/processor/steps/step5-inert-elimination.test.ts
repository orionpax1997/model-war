/**
 * 死寂支淘汰:无任何单位、无在产订单、资源买不起任何兵种的席位,哪怕还守着基地也出局。
 *
 * 背景:ep03 的 144 局里 72 局打满 tickLimit 收场,终盘全是同一形态——赢家控着绝大多数点位,
 * 败方 0 单位 0 资源,却靠一座空基地卡住「无单位且无基地」淘汰、进而卡住全点位胜利与捷径条款,
 * 对局在无事件状态下空转到上限。本文件把死寂支钉成常驻断言,并钉住它的三条豁免:
 * 资源够买最便宜的兵种(能再造兵)、有在产订单(已扣款在途)、手里还有残兵(§4.2 明确保留的翻盘空间)。
 *
 * 谓词与经济死亡不同:已有的 `isEconomyDead` 只看「无农民」,残兵尚存的席位经济死亡但不出局;
 * 死寂支看的是「无任何单位」,比经济死亡严一层。
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { processTick } from "../index.js";
import { loadRuleset } from "../../ruleset-loader/index.js";
import { stubRunner } from "../../runner/stub.js";
import type { GameState, PlayerIndex, Site, Unit } from "../../world/state.js";

const root = `${fileURLToPath(new URL(".", import.meta.url))}../../../../../`;
const RULESET = JSON.parse(readFileSync(`${root}rulesets/v1.json`, "utf8"));

/** v1 规则集里最便宜的兵种是 worker,造价 4(死寂门槛的取值面)。 */
const CHEAPEST_COST = 4;

/** 四席各一个哨兵基地;`seat0Producing` 给座位 0 的基地挂一条在产订单。 */
const seatBases = (seat0Producing: Site["producing"]): readonly Site[] =>
  [0, 1, 2, 3].map((seat) => ({
    id: 900 + seat,
    kind: "base" as const,
    x: 900 + seat,
    y: 900,
    owner: seat as PlayerIndex,
    progressOwner: -1,
    progress: 0,
    producing: seat === 0 ? seat0Producing : null,
  }));

const makeState = (options: {
  readonly seat0Resources: number;
  readonly seat0Producing?: Site["producing"];
  readonly seat0Units?: readonly Unit[];
}): GameState => ({
  tick: 0,
  size: 8,
  terrain: Array.from({ length: 8 }, () => Array.from({ length: 8 }, () => false)),
  players: [0, 1, 2, 3].map((index) => ({
    index: index as PlayerIndex,
    resources: index === 0 ? options.seat0Resources : 16,
    alive: true,
    exceptionTicks: 0,
  })),
  units: options.seat0Units ?? [],
  sites: seatBases(options.seat0Producing ?? null),
  nextId: 100,
  outcome: null,
  eliminatedAtTick: [null, null, null, null],
  firstContactTick: null,
  economyDeadAtTick: [null, null, null, null],
  truncatedAtTick: [null, null, null, null],
  captureTracks: [],
});

const runTick = (state: GameState) => {
  const lines: string[] = [];
  const idle = stubRunner(() => []);
  const tick = processTick(
    state,
    [idle, idle, idle, idle],
    loadRuleset(RULESET),
    { write: (line) => lines.push(line) },
    { record: () => {} },
    { exceptionTickLimit: 3 },
  );
  const first = lines[0];
  if (first === undefined) {
    throw new Error("processTick 没有写出 tick 行");
  }
  const events = (JSON.parse(first).events ?? []) as readonly {
    readonly kind: string;
    readonly subjectId: number;
  }[];
  return { tick, events };
};

it("死寂淘汰:无单位、无在产订单、资源买不起最便宜兵种的席位带着基地也出局", () => {
  const { tick, events } = runTick(makeState({ seat0Resources: 0 }));
  expect(tick.fault).toBeNull();
  expect(tick.state.players[0]?.alive, "死寂席位必须死亡,不能靠空基地苟到 tickLimit").toBe(false);
  expect(
    events.filter((event) => event.subjectId === 0).map((event) => event.kind),
    "死寂淘汰是常规淘汰:economy-dead 事件同 tick 先发、player-eliminated 随后,不落 exception",
  ).toEqual(["economy-dead", "player-eliminated"]);
  // 其余三席资源充足且守着基地,全程存活。
  expect(tick.state.players.slice(1).every((player) => player.alive)).toBe(true);
  // 出局席位的基地同 tick 回归中立(判定链 b 段)。
  expect(tick.state.sites.find((site) => site.id === 900)?.owner).toBe(-1);
});

it("死寂的资源门槛是「买不起最便宜的兵种」:差 1 点造价出局,刚好够造价存活", () => {
  const broke = runTick(makeState({ seat0Resources: CHEAPEST_COST - 1 }));
  expect(broke.tick.state.players[0]?.alive, "只差 1 点也造不出任何兵,同样死寂").toBe(false);
  const affordable = runTick(makeState({ seat0Resources: CHEAPEST_COST }));
  expect(affordable.tick.state.players[0]?.alive, "够买最便宜的兵种就能再造单位,不死寂").toBe(true);
});

it("在产订单豁免:已在下单时扣过款的在途兵不算买不起,队列没走完不出局", () => {
  const { tick } = runTick(
    makeState({
      seat0Resources: 0,
      seat0Producing: { type: "worker", remainingTicks: 2 },
    }),
  );
  expect(tick.state.players[0]?.alive, "产线上有在途订单,兵会自己出来,不死寂").toBe(true);
});

it("残兵豁免:手里还有任何单位就不死寂——§4.2 保留的抢点翻盘空间不被这一支切掉", () => {
  const { tick } = runTick(
    makeState({
      seat0Resources: 0,
      seat0Units: [
        { id: 1, owner: 0 as PlayerIndex, type: "melee", x: 1, y: 1, hp: 14, carrying: 0 },
      ],
    }),
  );
  expect(tick.state.players[0]?.alive, "有残兵就能抢点阻断,不应按死寂淘汰").toBe(true);
});

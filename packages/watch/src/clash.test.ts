/**
 * 交战聚合派生:受击聚类、跨 tick 并窗、按座位损失、易主判定。
 *
 * 口径见 `./clash.ts` 头注;这里钉的是输出形状与「单座位不成窗 / 远处簇不并窗」。
 */

import { expect, it } from "vitest";

import type { ReplayTickLine, ReplayUnit } from "@model-war/replay";

import { clashesOf } from "./clash.js";

const unit = (
  id: number,
  owner: number,
  type: ReplayUnit["type"],
  x: number,
  y: number,
  hp: number,
): ReplayUnit => ({
  id,
  owner: owner as ReplayUnit["owner"],
  type,
  x,
  y,
  hp,
  carrying: 0,
});

const tick = (
  at: number,
  units: readonly ReplayUnit[],
  events: ReplayTickLine["events"] = [],
): ReplayTickLine => ({
  type: "tick",
  tick: at,
  players: [0, 1, 2, 3].map((index) => ({
    index: index as ReplayTickLine["players"][number]["index"],
    resources: 0,
    alive: true,
    exceptionTicks: 0,
  })),
  units,
  sites: [],
  events,
  stateHash: "c".repeat(64),
});

it("两 tick 相邻受击并成同一窗:按座位给损失与受击,窗内易主给出 siteId", () => {
  // tick1:1 号(座0 近战)掉血、2 号(座1 近战)被打死、4 号(座2 远程)在场未掉血。
  // tick2:1 号再掉血、4 号掉血,且 (6,4) 的点位易主 → 同一交战窗导致易主。
  const ticks = [
    tick(0, [
      unit(1, 0, "melee", 5, 5, 14),
      unit(2, 1, "melee", 6, 5, 14),
      unit(4, 2, "ranged", 6, 6, 4),
    ]),
    tick(1, [unit(1, 0, "melee", 5, 5, 10), unit(4, 2, "ranged", 6, 6, 4)]),
    tick(
      2,
      [unit(1, 0, "melee", 5, 5, 6), unit(4, 2, "ranged", 6, 6, 1)],
      [
        {
          kind: "site-captured",
          subjectId: 9,
          siteId: 9,
          siteKind: "resource",
          x: 6,
          y: 4,
          fromSeat: -1,
          toSeat: 0,
        },
      ],
    ),
  ];
  expect(clashesOf(ticks)).toEqual([
    {
      startTick: 1,
      endTick: 2,
      x: 6,
      y: 5,
      ledToCapture: true,
      siteId: 9,
      seats: [
        { seat: 0, lostByType: {}, damagedByType: { melee: 2 } },
        { seat: 1, lostByType: { melee: 1 }, damagedByType: {} },
        { seat: 2, lostByType: {}, damagedByType: { ranged: 1 } },
      ],
    },
  ]);
});

it("只有单座位受击不成窗;远处另一座位的受击自成一窗", () => {
  const ticks = [
    tick(0, [
      unit(1, 0, "melee", 5, 5, 14),
      unit(2, 0, "melee", 20, 20, 14),
      unit(3, 1, "worker", 21, 20, 2),
    ]),
    // 近处只有座0 的 1 号掉血 → 不成窗;远处座1 的 3 号掉血、座0 的 2 号未掉 → 远处也不成窗。
    tick(1, [
      unit(1, 0, "melee", 5, 5, 10),
      unit(2, 0, "melee", 20, 20, 14),
      unit(3, 1, "worker", 21, 20, 1),
    ]),
    // tick2 远处座0 的 2 号掉血、座1 的 3 号被打死 → 两座位同簇成窗;近处仍只有座0。
    tick(2, [unit(1, 0, "melee", 5, 5, 10), unit(2, 0, "melee", 20, 20, 10)]),
  ];
  const clashes = clashesOf(ticks);
  expect(clashes).toHaveLength(1);
  expect(clashes[0]).toMatchObject({ startTick: 2, endTick: 2, x: 21, y: 20, ledToCapture: false });
  expect(clashes[0]!.seats).toEqual([
    { seat: 0, lostByType: {}, damagedByType: { melee: 1 } },
    { seat: 1, lostByType: { worker: 1 }, damagedByType: {} },
  ]);
});

it("没有受击的 tick 序列不产出任何窗", () => {
  const ticks = [
    tick(0, [unit(1, 0, "melee", 1, 1, 14)]),
    tick(1, [unit(1, 0, "melee", 1, 1, 14)]),
  ];
  expect(clashesOf(ticks)).toEqual([]);
});

/**
 * 战场动效的事实层与播放策略。
 *
 * 这里断言的都是**能从回放推出的东西**:哪些 tick 会发生什么、动效落在哪几帧、音效挑哪些、
 * 什么时候才起鼓。画面长什么样归 `battle-fx-draw` / `draw`,不在这里断。
 *
 * 为什么值得单独钉住:推导错了不会有任何视觉信号(画歪了也是画;少响一声也像「本来就没声」)。
 */

import { describe, expect, it } from "vitest";

import type { ReplayTickLine } from "@model-war/replay";

import { audioPlanOf } from "./battle-audio.js";
import {
  cuesOf,
  DAMAGE_FRAMES,
  FX_FRAMES,
  planFx,
  statesOf,
  type Cue,
  type CueKind,
} from "./battle-fx.js";

const tick = (
  at: number,
  options: {
    units?: ReplayTickLine["units"];
    sites?: ReplayTickLine["sites"];
    events?: ReplayTickLine["events"];
    resources?: readonly number[];
  } = {},
): ReplayTickLine => ({
  type: "tick",
  tick: at,
  players: [0, 1, 2, 3].map((seat) => ({
    index: seat as 0 | 1 | 2 | 3,
    resources: options.resources?.[seat] ?? 0,
    alive: true,
    exceptionTicks: 0,
  })),
  units: options.units ?? [],
  sites: options.sites ?? [],
  events: options.events ?? [],
  stateHash: "0".repeat(64),
});

const site = (
  id: number,
  x: number,
  y: number,
  extra: Partial<ReplayTickLine["sites"][number]> = {},
): ReplayTickLine["sites"][number] => ({
  id,
  kind: "base",
  x,
  y,
  owner: 0,
  progressOwner: -1,
  progress: 0,
  producing: null,
  ...extra,
});

const worker = (
  id: number,
  x: number,
  y: number,
  extra: Partial<ReplayTickLine["units"][number]> = {},
): ReplayTickLine["units"][number] => ({
  id,
  owner: 0,
  type: "worker",
  x,
  y,
  hp: 2,
  carrying: 0,
  ...extra,
});

/** 恒等投影:测试里格子坐标就是像素坐标,算起来看得清。 */
const project = (cell: readonly [number, number]): { readonly x: number; readonly y: number } => ({
  x: cell[0] * 10,
  y: cell[1] * 10,
});

const colors = new Map([
  [0, "#ffc857"],
  [1, "#4d6bfe"],
]);

const kinds = (cues: readonly Cue[]): CueKind[] => cues.map((cue) => cue.kind);

describe("cuesOf:只认回放能证明的事", () => {
  it("受击取血量下降,取不到攻击者也不编一个", () => {
    const cues = cuesOf(
      [
        tick(0, { units: [worker(1, 3, 3, { hp: 2 })] }),
        tick(1, { units: [worker(1, 3, 3, { hp: 1 })] }),
      ],
      project,
      colors,
    );
    expect(kinds(cues)).toEqual(["impact"]);
    expect(cues[0]?.owner).toBe(0);
    // 只有受击者位置,没有来源位置。
    expect(cues[0]?.source).toBeUndefined();
    expect(cues[0]?.at).toEqual({ x: 30, y: 30 });
  });

  it("阵亡的位置取上一 tick 的同 id 单位(这一帧它已经不在了)", () => {
    const cues = cuesOf(
      [
        tick(0, { units: [worker(1, 4, 5)] }),
        tick(1, {
          units: [],
          events: [{ kind: "unit-destroyed", subjectId: 1 }],
        }),
      ],
      project,
      colors,
    );
    expect(kinds(cues)).toEqual(["destroyed"]);
    expect(cues[0]?.at).toEqual({ x: 40, y: 50 });
    expect(cues[0]?.color).toBe("#ffc857");
  });

  it("阵亡的单位查不到上一帧时整条跳过,不在场上乱画", () => {
    const cues = cuesOf(
      [
        tick(1, {
          units: [],
          events: [{ kind: "unit-destroyed", subjectId: 99 }],
        }),
      ],
      project,
      colors,
    );
    expect(cues).toEqual([]);
  });

  it("采集只认「相邻且这一 tick 真的减少了」的矿堆;并列时不给源点", () => {
    const mine = (id: number, x: number, y: number, remaining: number) =>
      site(id, x, y, { kind: "resource", remaining, owner: -1 });
    const cues = cuesOf(
      [
        tick(0, { units: [worker(1, 5, 5)], sites: [mine(7, 5, 4, 9)] }),
        tick(1, {
          units: [worker(1, 5, 5, { carrying: 1 })],
          sites: [mine(7, 5, 4, 8)],
        }),
      ],
      project,
      colors,
    );
    const gather = cues.find((cue) => cue.kind === "gather");
    expect(gather?.source).toEqual({ x: 50, y: 40 });
  });

  it("交付归到唯一相邻己方基地;两处并列时只画农民,不猜收货方", () => {
    const pair = [
      tick(0, {
        units: [worker(1, 5, 5, { carrying: 3 })],
        sites: [site(1, 5, 4), site(2, 6, 5)],
      }),
      tick(1, {
        units: [worker(1, 5, 5, { carrying: 0 })],
        sites: [site(1, 5, 4), site(2, 6, 5)],
      }),
    ];
    const cues = cuesOf(pair, project, colors);
    const deposit = cues.find((cue) => cue.kind === "deposit");
    expect(deposit?.at).toEqual({ x: 50, y: 50 });
    expect(deposit?.source).toBeUndefined();
  });

  it("矿点采尽只在归零那一次响", () => {
    const mine = (remaining: number) => site(4, 2, 2, { kind: "resource", remaining, owner: -1 });
    const cues = cuesOf(
      [
        tick(0, { sites: [mine(2)] }),
        tick(1, { sites: [mine(1)] }),
        tick(2, { sites: [mine(1)] }),
        tick(3, { sites: [mine(0)] }),
        tick(4, { sites: [mine(0)] }),
      ],
      project,
      colors,
    );
    expect(kinds(cues)).toEqual(["depleted"]);
    expect(cues[0]?.tick).toBe(3);
  });

  it("玩家级事件挂在自家兵力重心上;一个兵都没有时跳过,不编坐标", () => {
    const cues = cuesOf(
      [
        tick(1, {
          events: [{ kind: "victory", subjectId: 0 }],
          units: [worker(1, 2, 2), worker(2, 4, 4)],
        }),
      ],
      project,
      colors,
    );
    expect(kinds(cues)).toEqual(["victory"]);
    expect(cues[0]?.at).toEqual({ x: 30, y: 30 });
    expect(
      cuesOf([tick(1, { events: [{ kind: "victory", subjectId: 0 }] })], project, colors),
    ).toEqual([]);
  });

  it("过半只提示一次,不给每格进度配声", () => {
    const holding = (progress: number) => site(3, 1, 1, { progress, progressOwner: 1 });
    const cues = cuesOf(
      [
        tick(0, { sites: [holding(1)] }),
        tick(1, { sites: [holding(6)] }),
        tick(2, { sites: [holding(7)] }),
        tick(3, { sites: [holding(9)] }),
      ],
      project,
      colors,
    );
    expect(kinds(cues)).toEqual(["progress"]);
    expect(cues[0]?.tick).toBe(1);
  });
});

describe("planFx:动效落在帧上,不是落在 tick 上", () => {
  const frames = (
    ticks: readonly ReplayTickLine[],
    hold: number,
  ): readonly { index: number; tick: ReplayTickLine; stage: string }[] => {
    const out: { index: number; tick: ReplayTickLine; stage: string }[] = [];
    for (const row of ticks) {
      for (let rep = 0; rep < hold; rep += 1)
        out.push({ index: out.length, tick: row, stage: "battle" });
    }
    return out;
  };

  it("同一个 tick 停 6 帧时,7 帧的受击横跨两个 tick", () => {
    const ticks = [
      tick(0, { units: [worker(1, 3, 3, { hp: 2 })] }),
      tick(1, { units: [worker(1, 3, 3, { hp: 1 })] }),
      tick(2, { units: [worker(1, 3, 3, { hp: 1 })] }),
    ];
    const planned = frames(ticks, 6);
    const plan = planFx(planned, cuesOf(ticks, project, colors), statesOf(ticks, project, colors));
    const hit = planned.find((frame) => frame.tick.tick === 1)?.index ?? -1;
    // 受击的 7 帧从它那一 tick 的首帧起算,后面 1 帧落在下一 tick 里。
    const ages = [0, 1, 2, 3, 4, 5, 6].map(
      (age) => plan.get(hit + age)?.active.find((cue) => cue.kind === "impact")?.age,
    );
    expect(ages).toEqual([0, 1, 2, 3, 4, 5, 6]);
    // 第 7 帧起不再有它。
    expect(plan.get(hit + (FX_FRAMES["impact"] ?? 7))?.active).toEqual([]);
  });

  it("开场帧与结算停留帧画农民但不重播动效", () => {
    const ticks = [
      tick(0, { units: [worker(1, 3, 3, { hp: 2 })] }),
      tick(1, {
        units: [worker(1, 3, 3, { hp: 1 })],
        events: [{ kind: "unit-destroyed", subjectId: 9 }],
      }),
    ];
    const planned = [
      { index: 0, tick: ticks[0] as ReplayTickLine, stage: "opening" },
      { index: 1, tick: ticks[0] as ReplayTickLine, stage: "opening" },
      { index: 2, tick: ticks[1] as ReplayTickLine, stage: "battle" },
      { index: 3, tick: ticks[1] as ReplayTickLine, stage: "battle" },
    ];
    const plan = planFx(planned, cuesOf(ticks, project, colors), statesOf(ticks, project, colors));
    expect(plan.get(0)?.active).toEqual([]);
    expect(plan.get(0)?.workers.size).toBe(1);
    expect(plan.get(2)?.active.map((cue) => cue.kind)).toEqual(["impact"]);
  });

  it("血条按帧老化,超过上限就不再画", () => {
    // 受击之后要够 DAMAGE_FRAMES 帧才看得出它退场,所以后面得跟几个静止 tick。
    const ticks = [
      tick(0, { units: [worker(1, 3, 3, { hp: 2 })] }),
      tick(1, { units: [worker(1, 3, 3, { hp: 1 })] }),
      ...Array.from({ length: 6 }, (_, at) =>
        tick(2 + at, { units: [worker(1, 3, 3, { hp: 1 })] }),
      ),
    ];
    const planned = frames(ticks, 6);
    const plan = planFx(planned, cuesOf(ticks, project, colors), statesOf(ticks, project, colors));
    const hit = planned.find((frame) => frame.tick.tick === 1)?.index ?? -1;
    expect(plan.get(hit)?.damage[0]?.age).toBe(0);
    expect(plan.get(hit + DAMAGE_FRAMES - 1)?.damage[0]?.age).toBe(DAMAGE_FRAMES - 1);
  });
});

describe("audioPlanOf:里程碑不移时,交手才入拍", () => {
  /** 30fps、一 tick 六帧、无开场。 */
  const tickTime = (ticks: readonly ReplayTickLine[]): ReadonlyMap<number, number> =>
    new Map(ticks.map((row, at) => [row.tick, at * 0.2]));

  const battle = (rows: readonly ReplayTickLine[]): ReturnType<typeof audioPlanOf> =>
    audioPlanOf({
      cues: cuesOf(rows, project, colors),
      tickTime: tickTime(rows),
      openingAt: 0,
      durationSec: rows.length * 0.2 + 1,
    });

  /** 连续挨打的几 tick:每 tick 一个单位掉血。 */
  const clash = (from: number, count: number): readonly ReplayTickLine[] =>
    Array.from({ length: count }, (_, at) =>
      tick(at === 0 ? from : from + at, {
        units: [worker(1, 3, 3, { hp: Math.max(0, 12 - at) })],
        ...(at === 0 ? { units: [worker(1, 3, 3, { hp: 12 })] } : {}),
      }),
    );

  it("开场这一声一定存在,而且不与第一次交手同一刻叠成两下", () => {
    const rows = [tick(0, { units: [worker(1, 3, 3)] }), tick(1, { units: [worker(1, 3, 3)] })];
    const plan = audioPlanOf({
      cues: cuesOf(rows, project, colors),
      tickTime: tickTime(rows),
      openingAt: 0,
      durationSec: 2,
    });
    expect(plan.notes.filter((note) => note.cue === "opening")).toHaveLength(1);
    expect(plan.notes[0]?.cue).toBe("opening");
  });

  it("脚步与占点过半一律静音:画面上有进度弧,声音再加一层只会更吵", () => {
    const rows = [
      tick(0, {
        units: [worker(1, 3, 3)],
        sites: [site(1, 1, 1, { progress: 1, progressOwner: 1 })],
      }),
      tick(1, {
        units: [worker(1, 4, 3)],
        sites: [site(1, 1, 1, { progress: 7, progressOwner: 1 })],
      }),
    ];
    const plan = audioPlanOf({
      cues: cuesOf(rows, project, colors),
      tickTime: tickTime(rows),
      openingAt: 0,
      durationSec: 2,
    });
    expect(plan.notes.map((note) => note.cue)).not.toContain("walk");
    expect(plan.notes.map((note) => note.cue)).not.toContain("progress");
  });

  it("里程碑贴在发生那一刻,不被节拍推走", () => {
    const rows = [
      tick(0, {
        units: [worker(1, 3, 3)],
        sites: [site(4, 2, 2, { kind: "resource", remaining: 1, owner: -1 })],
      }),
      tick(5, {
        units: [worker(1, 3, 3)],
        sites: [site(4, 2, 2, { kind: "resource", remaining: 0, owner: -1 })],
      }),
    ];
    const times = tickTime(rows);
    const plan = audioPlanOf({
      cues: cuesOf(rows, project, colors),
      tickTime: times,
      openingAt: 0,
      durationSec: 3,
    });
    const depleted = plan.notes.find((note) => note.cue === "depleted");
    expect(depleted?.time).toBe(times.get(5));
  });

  it("只往后挪:交手落拍不会早于真实时刻", () => {
    const rows = clash(0, 12);
    const plan = battle(rows);
    const hits = tickTime(rows);
    for (const note of plan.notes) {
      if (note.cue !== "impact" && note.cue !== "destroyed") continue;
      expect(note.time).toBeGreaterThanOrEqual(0);
      // 落拍的那一拍此刻附近必须真的在打:不允许把声音挪到没有交手的拍上。
      const nearby = [...hits.values()].filter((time) => Math.abs(time - note.time) <= 0.5);
      expect(nearby.length, `拍点 ${note.time.toFixed(2)}s 附近没有交手`).toBeGreaterThan(0);
    }
  });

  it("打散了就退回去:节拍层不是铺满全片的鼓点", () => {
    const quiet = [tick(0, { units: [worker(1, 3, 3)] }), tick(1, { units: [worker(1, 4, 3)] })];
    expect(battle(quiet).grooves).toEqual([]);
    // 一段交战后长时间对峙,鼓点必须在收尾前撤掉。
    const rows = [
      ...clash(0, 8),
      ...Array.from({ length: 20 }, (_, at) => tick(8 + at, { units: [worker(1, 3, 3)] })),
    ];
    const plan = battle(rows);
    expect(plan.grooves.length).toBeGreaterThan(0);
    const last = plan.grooves.at(-1);
    expect(last === undefined ? 0 : last.to).toBeLessThan(rows.length * 0.2);
  });

  it("同一份回放两次得到同一份音轨计划:没有随机、没有时间依赖", () => {
    const rows = clash(0, 10);
    expect(battle(rows)).toEqual(battle(rows));
  });
});

/**
 * 领土分量峰值的判据：逐 tick 扫，各项取最大，且不把「没采到」写成 0。
 *
 * 断言的落点是**它解决的那个问题**：终局读数把「一个点没占到」与「占到 5 个点、后来被打光」
 * 压成同一个 0。所以每条用例都在钉「峰值与终局是两个数，且峰值记得住过程」。
 */

import { describe, expect, it } from "vitest";

import {
  createTerritoryPeakTracker,
  type TerritorySnapshot,
  type TerritoryWeights,
} from "./territory-peak.js";

const WEIGHTS: TerritoryWeights = {
  baseScore: 4,
  resourceScore: 1,
  unitCostDivisor: 6,
  unitCosts: { worker: 4, melee: 8, ranged: 12, cavalry: 16 },
};

const SEAT = 0;

/** 一帧快照：`bases`/`resources` 是本座位的点位数，`units` 是本座位的兵种列表。 */
const frame = (
  tick: number,
  options: {
    readonly bases?: number;
    readonly resources?: number;
    readonly units?: readonly string[];
    readonly foeBases?: number;
    readonly foeUnits?: readonly string[];
  },
): TerritorySnapshot => ({
  tick,
  units: [
    ...(options.units ?? []).map((type) => ({ owner: SEAT, type })),
    ...(options.foeUnits ?? []).map((type) => ({ owner: 1 - SEAT, type })),
  ],
  sites: [
    ...Array.from({ length: options.bases ?? 0 }, () => ({ owner: SEAT, kind: "base" })),
    ...Array.from({ length: options.resources ?? 0 }, () => ({ owner: SEAT, kind: "resource" })),
    // 对手的点位必须不进本座位的计数——这是「只记候选」那条纪律的直接落点。
    ...Array.from({ length: options.foeBases ?? 0 }, () => ({ owner: 1 - SEAT, kind: "base" })),
    // 中立点位同理：`owner -1` 不是任何人的。
    { owner: -1, kind: "base" },
  ],
});

const run = (frames: readonly TerritorySnapshot[]) => {
  const tracker = createTerritoryPeakTracker(SEAT, WEIGHTS);
  for (const snapshot of frames) tracker.observe(snapshot);
  return tracker.reading();
};

describe("领土峰值:各项独立取最大", () => {
  it("占过又丢光:峰值记得住,终局是 0", () => {
    // 这正是这条读数存在的理由——中期占了 3 个基地 5 个资源,最后全部归零。
    expect(
      run([
        frame(1, { bases: 1, resources: 2 }),
        frame(40, { bases: 3, resources: 5, units: ["melee", "melee"] }),
        frame(120, {}),
      ]),
    ).toEqual({
      bases: 3,
      resources: 5,
      // 基线与首帧相同(第 1 tick 就有 1 基地 2 资源),所以净增就是峰值减去基线。
      baseGain: 2, // 3 − 1
      resourceGain: 3, // 5 − 2
      units: 2, // 两个近战 8+8=16,floor(16/6)=2
      territoryScore: 4 * 3 + 5 + 2,
      tick: 40,
    });
  });

  it("一个点都没占到:各栏全 0,不是 undefined", () => {
    // 与「一帧都没采到」区分：这里采到了,只是全是 0。
    expect(run([frame(1, {}), frame(2, {})])).toEqual({
      bases: 0,
      resources: 0,
      baseGain: 0,
      resourceGain: 0,
      units: 0,
      territoryScore: 0,
      tick: 0,
    });
  });

  it("一帧都没采到:缺席,不补零", () => {
    expect(run([])).toBeUndefined();
  });

  it("三项各自取最大,不要求同时发生", () => {
    // 基地峰值在第 10 tick(4×5=20)、单位峰值在第 50 tick(0+5=5)——刻意让它们错开。
    // 若三项是「各自独立取最大」,得到基地 5 与单位 5;若只记某一帧的完整局面,就会缺一项。
    // 而总分峰值按**同一 tick** 的加权和算,所以是第 10 tick 那 20 分(不是两处相加的 25)。
    const peak = run([
      frame(10, { bases: 5 }),
      frame(50, { units: ["cavalry", "cavalry"] }), // 32 → floor(32/6)=5
    ]);
    expect(peak).toEqual({
      bases: 5,
      resources: 0,
      // 首帧就是 5 个基地 → 那 5 个都算开局基线,净增 0。这条用例测的是「三项独立取最大」,
      // 净增的口径由下面那组专门测。
      baseGain: 0,
      resourceGain: 0,
      units: 5,
      territoryScore: 20, // 第 10 tick:5 基地 × 4 + 0 + 0
      tick: 10,
    });
  });

  it("总分峰值取首次出现的那一 tick,同分不覆盖", () => {
    // 第 3 与第 9 tick 总分相同 → 记 3,让「它多早就起来了」读得出来。
    const peak = run([frame(3, { bases: 1 }), frame(9, { bases: 1 })]);
    expect(peak?.territoryScore).toBe(4);
    expect(peak?.tick).toBe(3);
  });
});

describe("领土峰值:只算本座位", () => {
  it("对手的基地、兵、中立点位都不进本座位的读数", () => {
    const peak = run([frame(1, { bases: 1, foeBases: 9, foeUnits: ["cavalry", "cavalry"] })]);
    // 对手 9 个基地 + 两个骑兵若被计进来,会得到完全不同的数。
    expect(peak).toEqual({
      bases: 1,
      resources: 0,
      baseGain: 0,
      resourceGain: 0,
      units: 0,
      territoryScore: 4,
      tick: 1,
    });
  });
});

describe("领土峰值:与终局读数同口径", () => {
  it("单位分是 floor(造价 / unitCostDivisor),与 `score.units` 一致", () => {
    // 三个农民 12 → floor(12/6)=2；一个骑兵 16 → floor(16/6)=2。
    expect(run([frame(1, { units: ["worker", "worker", "worker"] })])?.units).toBe(2);
    expect(run([frame(1, { units: ["cavalry"] })])?.units).toBe(2);
    // 一个农民 4 → floor(4/6)=0：不足一格就是 0,不四舍五入上去。
    expect(run([frame(1, { units: ["worker"] })])?.units).toBe(0);
  });
});

describe("领土峰值:净增扣掉开局基线", () => {
  it("开局自带的 1 基地 1 资源不算「挣到的」", () => {
    // 每方出生就有 1 基地 + 1 资源点。一个什么都不做的脚本,净增必须读成 0——
    // 否则「峰值 1/1」会被误读成「占到点了」。
    const peak = run([frame(1, { bases: 1, resources: 1 }), frame(9, { bases: 1, resources: 1 })]);
    expect(peak).toEqual({
      bases: 1,
      resources: 1,
      baseGain: 0,
      resourceGain: 0,
      units: 0,
      territoryScore: 5, // 4 + 1
      tick: 1,
    });
  });

  it("净增按「比开局多几个」算,与毛值分开记", () => {
    // 开局 1/1,中期摸到 4 基地 6 资源 → 净增 3 基地、5 资源。
    const peak = run([
      frame(1, { bases: 1, resources: 1 }),
      frame(30, { bases: 4, resources: 6 }),
      frame(90, { bases: 0, resources: 0 }),
    ]);
    expect(peak?.bases).toBe(4); // 毛值峰值
    expect(peak?.baseGain).toBe(3); // 净增 = 4 − 1
    expect(peak?.resources).toBe(6);
    expect(peak?.resourceGain).toBe(5); // 6 − 1
  });

  it("丢了开局那一个不记负净增,之后的净增仍相对开局计", () => {
    // 第 5 tick 全部丢光(0/0),第 20 tick 抢回 2/3:净增记 1 基地 2 资源,不出现负数。
    const peak = run([
      frame(1, { bases: 1, resources: 1 }),
      frame(5, {}),
      frame(20, { bases: 2, resources: 3 }),
    ]);
    expect(peak?.baseGain).toBe(1); // 2 − 1
    expect(peak?.resourceGain).toBe(2); // 3 − 1
  });
});

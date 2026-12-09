/**
 * 单位行进插值。
 *
 * 断言打的是**能被证伪的几何**:跨 tick 的末帧/首帧是否同一格、只插一格、身份变了不插、
 * 原地挨打的单位前两帧不动、`--speed` 只改中间帧数不改端点、以及抬升序列。
 *
 * 为什么不比对像素:插值错了的表现是「走起来一跳一跳」,而一张定帧图上看不出跳。
 * 能看出来的只有位置序列,所以断言对象就是位置序列本身。
 *
 * 断言的是**画出来的位置**而不是计划里的条目:没有条目的帧照旧按它自己的格子画
 * (`battlefield.ts` 的 `paint.motion?.get(unit.id) ?? cellCenter(...)`)。跨 tick 连续这条
 * 尤其必须按「画出来」比——末 tick 没有下一个 tick 可走,它本来就不该有条目。
 */

import { describe, expect, it } from "vitest";

import type { ReplayTickLine } from "@model-war/replay";

import { motionPlanOf, MOVE_LIFT, type MotionPlan } from "./motion.js";
import { framesOf, type TimelineFrame } from "./timeline.js";

const tick = (at: number, units: ReplayTickLine["units"]): ReplayTickLine => ({
  type: "tick",
  tick: at,
  players: [0, 1, 2, 3].map((seat) => ({
    index: seat as 0 | 1 | 2 | 3,
    resources: 0,
    alive: true,
    exceptionTicks: 0,
  })),
  units,
  sites: [],
  events: [],
  stateHash: "0".repeat(64),
});

const unit = (
  id: number,
  x: number,
  y: number,
  extra: Partial<ReplayTickLine["units"][number]> = {},
): ReplayTickLine["units"][number] => ({
  id,
  owner: 0,
  type: "melee",
  x,
  y,
  hp: 12,
  carrying: 0,
  ...extra,
});

/** 格子坐标 → 逻辑像素。一格 10,一眼看得清。 */
const cellOf = (x: number, y: number): readonly [number, number] => [x * 10, y * 10];

/** 默认兵种速度是 1(一 tick 一格);骑兵的用例显式给 2。 */
const planOf = (
  frames: readonly TimelineFrame[],
  speed: number,
  speedOf: (type: string) => number = () => 1,
): MotionPlan => motionPlanOf({ frames, cellOf, speed, speedOf });

/** 某 tick 的首帧帧号(帧序列里第一次出现它的位置)。 */
const firstIndexOf = (frames: readonly TimelineFrame[], tickAt: number): number =>
  frames.findIndex((frame) => frame.tick.tick === tickAt);

/**
 * 第 N 帧某个单位**画在哪**:有计划取计划,没有就取它自己的格子。
 * 这就是 `drawBattlefield` 的那条表达式,断言抄它是为了让「没条目」也算进画面。
 */
const drawnCell = (
  plan: MotionPlan,
  frames: readonly TimelineFrame[],
  index: number,
  id: number,
): readonly [number, number] | undefined => {
  const planned = plan.frameOf(index)?.get(id)?.cell;
  if (planned !== undefined) return planned;
  const row = frames[index]?.tick.units.find((candidate) => candidate.id === id);
  return row === undefined ? undefined : cellOf(row.x, row.y);
};

describe("motionPlanOf:只把回放证明过的那一步摊开", () => {
  it("跨 tick 连续:tick A 末帧与 tick B 首帧画在同一格,且末帧就到目标格", () => {
    // 一 tick 走一格。末帧到目标格,下一 tick 首帧从同一格起步——这是分母取 speed−1 的判据。
    // 分母取 speed 的实现在这里会差 1/speed 格(六帧时约 2 逻辑像素),肉眼看是每 tick 抖一下。
    const ticks = [
      tick(0, [unit(1, 10, 10)]),
      tick(1, [unit(1, 11, 10)]),
      tick(2, [unit(1, 12, 10)]),
    ];
    const speed = 6;
    const frames = framesOf(ticks, "even", speed);
    const plan = planOf(frames, speed);
    const first = firstIndexOf(frames, 0);
    const middle = firstIndexOf(frames, 1);
    const last = firstIndexOf(frames, 2);

    // 每段末帧 = 下一段首帧(包括**最后一个 tick**:它没有下一个可走,画在自己的格子上)。
    for (const boundary of [middle, last]) {
      expect(drawnCell(plan, frames, boundary - 1, 1)).toEqual(
        drawnCell(plan, frames, boundary, 1),
      );
    }
    // 末 tick 的最后一帧也停在目标格,不往回跳。
    expect(drawnCell(plan, frames, frames.length - 1, 1)).toEqual(cellOf(12, 10));
    // 而且末帧真的到了目标格。
    expect(drawnCell(plan, frames, middle - 1, 1)).toEqual(cellOf(11, 10));
    expect(drawnCell(plan, frames, middle, 1)).toEqual(cellOf(11, 10));
    // 起步那一帧仍在起始格,中间确实经过了格内其它位置(不然「连续」只是两端对齐)。
    expect(drawnCell(plan, frames, first, 1)).toEqual(cellOf(10, 10));
    // 中间确实经过了格内其它位置;末帧与下一 tick 首帧同格,所以相异位置比帧数少一。
    const seen = new Set(
      frames.slice(first, middle).map((frame) => drawnCell(plan, frames, frame.index, 1)?.[0]),
    );
    expect(seen.size).toBe(speed - 1);
  });

  it("只插距离恰好一格:速度 1 的兵种,距离 2 的(跳帧/传送)整段不动", () => {
    const ticks = [
      tick(0, [unit(1, 10, 10)]),
      tick(1, [unit(1, 12, 10)]),
      tick(2, [unit(1, 12, 10)]),
    ];
    const frames = framesOf(ticks, "even", 6);
    const plan = planOf(frames, 6);
    // 整段没有任何条目:绘图层照旧定格,不编造中间位置。
    for (const frame of frames) expect(plan.frameOf(frame.index)).toBeUndefined();
    // 于是每一帧都还画在它自己的格子上。
    expect(drawnCell(plan, frames, 0, 1)).toEqual(cellOf(10, 10));
    expect(drawnCell(plan, frames, 5, 1)).toEqual(cellOf(10, 10));
    expect(drawnCell(plan, frames, 6, 1)).toEqual(cellOf(12, 10));
  });

  it("按兵种速度放行:骑兵一 tick 走两格照常插值,相位逐帧推进(马腿才会动)", () => {
    const still = [unit(1, 10, 10, { type: "cavalry" })];
    const ticks = [
      // 先站一 tick:第一 tick 没有「上一 tick」,会被当成出生(anchored),相位不增。
      tick(0, still),
      tick(1, still),
      tick(2, [unit(1, 12, 10, { type: "cavalry" })]),
      tick(3, [unit(1, 12, 10, { type: "cavalry" })]),
    ];
    const speed = 6;
    const frames = framesOf(ticks, "even", speed);
    const plan = planOf(frames, speed, () => 2);
    // 位移发生在 tick 1 → tick 2 那一段(step 总是「这一 tick 走向下一个被渲染的 tick」)。
    const first = firstIndexOf(frames, 1);
    const at = (offset: number) => plan.frameOf(first + offset)?.get(1);
    // 两格摊到 6 帧上:首帧在起始格、末帧到目标格,中间帧真的落在两格之间。
    expect(at(0)?.cell).toEqual(cellOf(10, 10));
    expect(at(speed - 1)?.cell).toEqual(cellOf(12, 10));
    const middle = at(3)?.cell?.[0] ?? 0;
    expect(middle).toBeGreaterThan(cellOf(10, 10)[0]);
    expect(middle).toBeLessThan(cellOf(12, 10)[0]);
    // 条目存在 = 画「在跑」;相位逐帧加一 = 跑姿逐帧换。两条缺一条马腿都不动。
    expect(at(0)?.phase).toBe(0);
    expect(at(1)?.phase).toBe(1);
    expect(at(speed - 1)?.phase).toBe(speed - 1);
  });

  it("超过兵种速度上限的位移仍拒绝:那不是一步", () => {
    const ticks = [
      tick(0, [unit(1, 10, 10, { type: "cavalry" })]),
      tick(1, [unit(1, 13, 10, { type: "cavalry" })]),
    ];
    const frames = framesOf(ticks, "even", 6);
    const plan = planOf(frames, 6, () => 2);
    for (const frame of frames) expect(plan.frameOf(frame.index)).toBeUndefined();
  });

  it("skip 丢 tick 时按间隔放宽:两个 tick 走两格是正常行军", () => {
    // tick 1 与 tick 0 三表全同,skip 模式把它丢掉,于是渲染顺序上 0 的下一个是 2。
    const ticks = [
      tick(0, [unit(1, 10, 10)]),
      tick(1, [unit(1, 10, 10)]),
      tick(2, [unit(1, 12, 10)]),
    ];
    const frames = framesOf(ticks, "skip", 6);
    const plan = planOf(frames, 6);
    const first = firstIndexOf(frames, 0);
    // 位移 2 但隔了两个 tick:上限 1 × 2 = 2,放行。
    expect(plan.frameOf(first)?.get(1)?.cell).toEqual(cellOf(10, 10));
    expect(plan.frameOf(first + 5)?.get(1)?.cell).toEqual(cellOf(12, 10));
  });

  it("身份或归属变了不插值:那不是同一个单位在走", () => {
    const ticks = [
      tick(0, [unit(1, 10, 10)]),
      tick(1, [unit(1, 11, 10, { owner: 1 })]),
      tick(2, [unit(1, 11, 10, { owner: 1 })]),
      tick(3, [unit(1, 12, 10, { owner: 1, type: "cavalry" })]),
      tick(4, [unit(1, 12, 10, { owner: 1, type: "cavalry" })]),
    ];
    const frames = framesOf(ticks, "even", 6);
    const plan = planOf(frames, 6);
    // 0→1 换主、2→3 换兵种:两段都不插值。
    for (const [tickAt, id] of [
      [0, 1],
      [2, 1],
    ] as const) {
      const first = firstIndexOf(frames, tickAt);
      for (let offset = 0; offset < 6; offset += 1) {
        expect(plan.frameOf(first + offset)?.get(id)).toBeUndefined();
      }
    }
  });

  it("anchored:受击/带货变化/出生的单位前两帧在起始格,之后才走,末帧仍到目标格", () => {
    const ticks = [
      tick(0, [unit(1, 10, 10)]),
      // 第 1 tick 掉了血(受击)同时走一格。
      tick(1, [unit(1, 11, 10, { hp: 11 })]),
      // 第 2 tick 换携带量(采集)同时走一格。
      tick(2, [unit(1, 12, 10, { hp: 11, carrying: 1 })]),
      // 第 3 tick 新单位(出生)在它自己的格子上;第 4 tick 它走一格。
      tick(3, [unit(1, 12, 10, { hp: 11, carrying: 1 }), unit(2, 20, 20)]),
      tick(4, [unit(1, 12, 10, { hp: 11, carrying: 1 }), unit(2, 21, 20)]),
    ];
    const speed = 6;
    const frames = framesOf(ticks, "even", speed);
    const plan = planOf(frames, speed);

    // `from` 是**这一 tick 自己的格子**:走的这一步是从这里到下一个被渲染的 tick。
    for (const [tickAt, id, from, to] of [
      [1, 1, cellOf(11, 10), cellOf(12, 10)],
      [3, 2, cellOf(20, 20), cellOf(21, 20)],
    ] as const) {
      const first = firstIndexOf(frames, tickAt);
      // 前两帧钉在起始格:原地挨打不许画成滑步。
      expect(plan.frameOf(first)?.get(id)?.cell).toEqual(from);
      expect(plan.frameOf(first + 1)?.get(id)?.cell).toEqual(from);
      // 同上:这两帧也不许抬起来(原地挨打不是跳)。
      expect(plan.frameOf(first)?.get(id)?.lift).toBe(0);
      expect(plan.frameOf(first + 1)?.get(id)?.lift).toBe(0);
      // 之后确实走了,而且末帧到目标格(跨 tick 连续对 anchored 单位是同一条性质)。
      const stepped = plan.frameOf(first + 2)?.get(id)?.cell;
      expect(stepped?.[0]).toBeGreaterThan(from[0]);
      expect(stepped?.[0]).toBeLessThanOrEqual(to[0]);
      expect(plan.frameOf(first + speed - 1)?.get(id)?.cell).toEqual(to);
    }
  });

  it("--speed 无关性:首帧与末帧位置相同,只是中间帧数不同", () => {
    const ticks = [
      tick(0, [unit(1, 10, 10)]),
      tick(1, [unit(1, 11, 10)]),
      tick(2, [unit(1, 12, 10)]),
    ];
    const endsOf = (speed: number): readonly (readonly [number, number] | undefined)[] => {
      const frames = framesOf(ticks, "even", speed);
      const plan = planOf(frames, speed);
      const first = firstIndexOf(frames, 0);
      return [
        drawnCell(plan, frames, first, 1),
        drawnCell(plan, frames, first + speed - 1, 1),
        drawnCell(plan, frames, frames.length - 1, 1),
      ];
    };
    // 端点一致:中间帧数不同,首帧与末帧落在同一格。
    expect(endsOf(3)).toEqual(endsOf(6));
    expect(endsOf(3)).toEqual([cellOf(10, 10), cellOf(11, 10), cellOf(12, 10)]);
  });

  it("一 tick 一帧时不插值:帧间没有位置可摊,也不伪造一个", () => {
    const ticks = [tick(0, [unit(1, 10, 10)]), tick(1, [unit(1, 11, 10)])];
    const plan = planOf(framesOf(ticks, "even", 1), 1);
    expect(plan.frameOf(0)).toBeUndefined();
    expect(plan.frameOf(1)).toBeUndefined();
  });

  it("确定性:同一输入两次结果深度相等", () => {
    const ticks = [
      tick(0, [unit(1, 10, 10)]),
      tick(1, [unit(1, 11, 11)]),
      tick(2, [unit(1, 12, 12)]),
    ];
    const of = (): readonly unknown[] => {
      const plan = planOf(framesOf(ticks, "even", 6), 6);
      return Array.from({ length: 18 }, (_, index) => [...(plan.frameOf(index) ?? [])]);
    };
    expect(of()).toEqual(of());
  });

  it("lift 序列是 [0,0,1,0,0,1] 循环,anchored 时恒 0", () => {
    const ticks = [
      tick(0, [unit(1, 10, 10)]),
      tick(1, [unit(1, 11, 10)]),
      tick(2, [unit(1, 12, 10)]),
    ];
    const speed = 6;
    const frames = framesOf(ticks, "even", speed);
    const plan = planOf(frames, speed);
    expect(MOVE_LIFT).toEqual([0, 0, 1, 0, 0, 1]);
    // 第 1 tick 是「有上一 tick、也有下一个」的那一段:抬升按该 tick 的相位循环取。
    const first = firstIndexOf(frames, 1);
    expect(
      Array.from({ length: speed }, (_, phase) => plan.frameOf(first + phase)?.get(1)?.lift),
    ).toEqual([...MOVE_LIFT]);

    // anchored 的单位整段不抬:受击那两帧在原地,后面走起来也不该跳。
    const hurt = [
      tick(0, [unit(1, 10, 10)]),
      tick(1, [unit(1, 11, 10, { hp: 11 })]),
      tick(2, [unit(1, 12, 10, { hp: 11 })]),
    ];
    const hurtFrames = framesOf(hurt, "even", speed);
    const anchored = planOf(hurtFrames, speed);
    const hit = firstIndexOf(hurtFrames, 1);
    expect(
      Array.from({ length: speed }, (_, phase) => anchored.frameOf(hit + phase)?.get(1)?.lift),
    ).toEqual([0, 0, 0, 0, 0, 0]);
  });
});

describe("motionPlanOf:配对按实际渲染顺序", () => {
  it("skip 模式丢了 tick 时,目标是下一个**真被渲染**的 tick", () => {
    // tick 1 与 tick 0 三表全同,`skip` 会丢掉它;渲染顺序是 0 → 2,而单位在这一段里正好走了一格。
    // 判据若按 `tick + 1` 配对,会拿 tick 1(同一格)当目标,于是这一步整个不插值、画面跳过去。
    const still = [unit(1, 10, 10)];
    const walked = [tick(0, still), tick(1, still), tick(2, [unit(1, 11, 10)])];
    const frames = framesOf(walked, "skip", 6);
    expect([...new Set(frames.map((frame) => frame.tick.tick))]).toEqual([0, 2]);
    const plan = planOf(frames, 6);
    // 这一段末帧走到目标格,下一 tick(渲染出来的末 tick)首帧画在同一格。
    expect(plan.frameOf(5)?.get(1)?.cell).toEqual(cellOf(11, 10));
    expect(drawnCell(plan, frames, 6, 1)).toEqual(cellOf(11, 10));

    // 超出「速度 × 间隔 tick」的位移(真丢了中间的位移)不再插值:不编造一步。
    // melee 隔两 tick 走两格是正常行军(上限 1 × 2 = 2),走五格才是数据里没有的运动。
    const teleport = [tick(0, still), tick(1, still), tick(2, [unit(1, 15, 10)])];
    const jumped = planOf(framesOf(teleport, "skip", 6), 6);
    for (let index = 0; index < 12; index += 1) expect(jumped.frameOf(index)).toBeUndefined();
  });

  it("开场帧与结算帧不参与:它们复用别人的画面,不是新的一步", () => {
    // 第 0 tick 与第 1 tick 同格(没有走),第 2 tick 走一格。于是只有第 1→2 那一段有条目。
    const frames: readonly TimelineFrame[] = [
      { index: 0, tick: tick(0, [unit(1, 10, 10)]), timeSec: 0, stage: "opening" },
      { index: 1, tick: tick(0, [unit(1, 10, 10)]), timeSec: 1 / 30, stage: "battle" },
      { index: 2, tick: tick(1, [unit(1, 10, 10)]), timeSec: 2 / 30, stage: "battle" },
      { index: 3, tick: tick(1, [unit(1, 10, 10)]), timeSec: 3 / 30, stage: "battle" },
      { index: 4, tick: tick(2, [unit(1, 11, 10)]), timeSec: 4 / 30, stage: "battle" },
      { index: 5, tick: tick(2, [unit(1, 11, 10)]), timeSec: 5 / 30, stage: "result", hold: true },
    ];
    const plan = motionPlanOf({ frames, cellOf, speed: 2, speedOf: () => 1 });
    // 开场帧与结算帧不在计划里。
    expect(plan.frameOf(0)).toBeUndefined();
    expect(plan.frameOf(5)).toBeUndefined();
    // 两帧 / tick:第 1→2 段的首帧在起点、末帧(第 3 帧)走到目标格。
    expect(plan.frameOf(2)?.get(1)?.cell).toEqual(cellOf(10, 10));
    expect(plan.frameOf(3)?.get(1)?.cell).toEqual(cellOf(11, 10));
    // 末 tick 没有下一个:它自己定格在目标格上。
    expect(plan.frameOf(5)).toBeUndefined();
    expect(drawnCell(plan, frames, 5, 1)).toEqual(cellOf(11, 10));
  });
});

describe("motionPlanOf:迈步相位跨 tick 连续", () => {
  it("相位是「连续走了几帧」,不在 tick 边界归零", () => {
    // 先站一 tick,再连着走三格。若相位按「该 tick 的第几帧」算,每 6 帧会回到 0:
    // 剪影按相位换支撑脚,于是每过一格就凭空换一次脚——那是另一种滑步。
    const ticks = [
      tick(0, [unit(1, 10, 10)]),
      tick(1, [unit(1, 10, 10)]),
      tick(2, [unit(1, 11, 10)]),
      tick(3, [unit(1, 12, 10)]),
      tick(4, [unit(1, 13, 10)]),
    ];
    const speed = 6;
    const frames = framesOf(ticks, "even", speed);
    const plan = planOf(frames, speed);
    const phases = frames
      .map((frame) => plan.frameOf(frame.index)?.get(1)?.phase)
      .filter((value): value is number => value !== undefined);
    // 连续行军:逐帧 +1,跨 tick 边界也不回零。段落长度 = 三个有下一 tick 的 tick。
    expect(phases.length).toBe(speed * 3);
    expect(phases).toEqual(phases.map((_, at) => phases[0]! + at));
  });

  it("anchored 的前两帧不计相位:那两帧原地不动,不该摆动腿", () => {
    // tick 0→1 走一格(相位 0..speed−1),tick 1 挨打(anchored):前两帧钉在起始格,
    // 相位必须停住,两帧后才接着数。相位若跟着「本 tick 第几帧」,钉住的两帧也换一次脚。
    const ticks = [
      tick(0, [unit(1, 10, 10)]),
      tick(1, [unit(1, 11, 10, { hp: 11 })]),
      tick(2, [unit(1, 12, 10, { hp: 11 })]),
    ];
    const speed = 6;
    const frames = framesOf(ticks, "even", speed);
    const plan = planOf(frames, speed);
    const hit = firstIndexOf(frames, 1);
    // 上一步(出生那一步)走到 3;钉住的两帧停在 3,第三帧起接着数。归零会读出 [0,0,0,1,2,3]。
    expect(
      Array.from({ length: speed }, (_, offset) => plan.frameOf(hit + offset)?.get(1)?.phase),
    ).toEqual([3, 3, 4, 5, 6, 7]);
  });

  it("停下之后仍记得朝向:换脸比原地转身更显眼,而回放里没有转身", () => {
    // tick 1 往左走一步,tick 2 站着不动。站着那几帧没有 `motion` 条目,
    // 若没有这份记忆,剪影会被画回默认朝右——一个凭空转身。
    const ticks = [
      tick(0, [unit(1, 10, 10)]),
      tick(1, [unit(1, 9, 10)]),
      tick(2, [unit(1, 9, 10)]),
    ];
    const speed = 4;
    const frames = framesOf(ticks, "even", speed);
    const plan = planOf(frames, speed);
    // 这一步摊在 **tick 1 之前那一段**上:配对是「本 tick → 下一个 tick」。
    const first = firstIndexOf(frames, 0);
    const second = firstIndexOf(frames, 2);
    // 走的那一帧:朝向由这一步给。
    expect(plan.frameOf(first)?.get(1)?.facing).toBe(-1);
    expect(plan.frameOf(first + speed - 1)?.get(1)?.facing).toBe(-1);
    // 站着的那一 tick 末帧:位置没有条目,朝向仍有记忆。
    expect(plan.frameOf(second)?.get(1)).toBeUndefined();
    expect(plan.facingOf(second + speed - 1)?.get(1)).toBe(-1);
  });

  it("没走过的人没有朝向记忆:不替他从石头里猜一个方向", () => {
    const ticks = [tick(0, [unit(1, 10, 10)]), tick(1, [unit(1, 10, 10)])];
    const frames = framesOf(ticks, "even", 4);
    const plan = planOf(frames, 4);
    expect(plan.frameOf(4)).toBeUndefined();
    expect(plan.facingOf(4)).toBeUndefined();
  });
});

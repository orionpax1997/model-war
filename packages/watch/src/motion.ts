/**
 * 单位行进插值:把一个 tick 内「从这一格走到下一格」的那一步摊到该 tick 的帧上。
 *
 * ── 为什么需要它 ──
 *
 * `timeline.ts` 让同一 tick 的 N 帧共用**同一个** tick 对象,于是单位在 N 帧里逐帧定格,
 * 一个 tick 跳一格。观感上那是棋类瞬移,不是行军。这里只改「画在哪」:把这一步按帧摊开,
 * 并在行进中抬一格像素,读起来才是走路。
 *
 * ── 硬边界:只读,不编造 ──
 *
 * 三种情况拒绝插值,因为回放并没有证明这段运动存在:
 *
 * 1. **距离超过「兵种速度 × 间隔 tick 数」**:跳帧(`skip` 模式会丢 tick)、传送、出生都不该
 *    画成走一步。判据是切比雪夫距离 `max(|dx|,|dy|)` 与兵种每 tick 能走的格数(`rulesets/`
 *    的 `speed`):骑兵一 tick 走两格是正常行军,不是传送;超出这个上限的位移才拒绝。
 * 2. **身份或归属变了**:同 id 换了 owner 或兵种,那不是同一个单位在走,是两件事。
 * 3. **配对不是 `tick + 1`**:`skip` 模式丢 tick,`tick + 1` 会指向一个没有被渲染的 tick,
 *    于是在跳段边界上凭空跳一格。配对取「帧序列里出现的下一个 tick」,与实际渲染顺序同源。
 *
 * 另外它**绝不就地写 `frame.tick`**:那一个 tick 对象被 N 帧共享,写它就是改回放事实,
 * 而回放事实是音效、字幕、帧元数据的共同输入。
 *
 * ── 相位分母是 speed − 1,不是 speed ──
 *
 * `q = phase / (speed − 1)` 让一个 tick 的**末帧正好走到目标格**,下一个 tick 的首帧从同一格
 * 起步,跨 tick 连续。分母取 `speed` 的话末帧只走到 `(speed − 1)/speed` 格,每个 tick 边界
 * 都硬跳回 1/speed 格(一格约 11.8 逻辑像素,六帧时约 2 像素,肉眼可见)。
 *
 * 一 tick 只有一帧(`--speed 1`)时没有「帧间」可摊:整份计划为空,退化成定格画面。
 *
 * ── anchored 的步子摊在剩下的帧上 ──
 *
 * 前两帧钉在起始格(理由见下),于是干活的那一帧少了一帧可摊。原型给这一步乘了个
 * `speed / (speed − 1)` 的追速系数,但它只是「少丢一点」:六帧时末帧停在 0.8 格,下一个 tick
 * 的首帧又回到整格,于是受击单位后面拖一条 0.2 格(约 2.4 逻辑像素)的硬跳——与上面那条
 * 分母 bug 同一类。这里改成**按剩下的帧均分**,末帧同样正好到目标格,跨 tick 连续对普通行军
 * 与 anchored 单位是同一条性质。
 *
 * 一 tick 只停两帧时这两条约束撞车:整 tick 都是「前两帧」,于是它就是定格——不滑步优先于
 * 跨 tick 连续(把挨打画成滑步是画错了一件没发生的事,而晚一格才到只是节奏)。
 *
 * ── 曲线是线性 ──
 *
 * 候选里还有一条回弹曲线(先慢后快再慢)。回弹让「一步」读成一次弹跳,而网格行军的节奏应该是
 * 匀速推进;起伏交给 `MOVE_LIFT` 那一格像素,不交给时间曲线。所以 `q` 线性,不做缓动。
 */

import type { ReplayTickLine } from "@model-war/replay";

import { holdFramesOf, OPENING_FRAMES, type TimelineFrame } from "./timeline.js";

/**
 * 行进中的起伏(逻辑像素),按「该 tick 的第几帧」循环取用。
 *
 * 抬 1 逻辑像素 = 成片 2 像素,刚好够读成「迈了一步」而不像跳起来。影子不跟着抬
 * (人跳起来、影子不会飞),所以抬升只作用在剪影与血条上。
 */
export const MOVE_LIFT: readonly number[] = [0, 0, 1, 0, 0, 1];

/**
 * 迈步相位的上限。剪影各自取模(`unit-art.ts` 的 `INFANTRY_CYCLE` / `CAVALRY_CYCLE`),
 * 所以它只增不减也不会越界;封顶是让长时间行军的数字保持可读。
 */
export const PHASE_LIMIT = 4096;

/** 一个单位在这一帧画在哪:格子中心(逻辑像素)、抬升(逻辑像素)、这一步的朝向。 */
export type MotionStep = {
  readonly cell: readonly [number, number];
  readonly lift: number;
  /** 这一步的横向朝向;纵向行走时是 0(沿用 `statesOf` 记住的旧朝向)。 */
  readonly facing: -1 | 0 | 1;
  /**
   * 迈步相位:同一个单位**连续行进**的帧数。站着时不计,遇到出生/受击/带货变化也不计。
   *
   * 为什么不是「这个 tick 的第几帧」:那样每个 tick 都从 0 重新数,相位在每个 tick 边界
   * 跳回起点。剪影按相位换支撑脚,于是每过一格就凭空换一次脚——那是另一种滑步。
   */
  readonly phase: number;
};

/**
 * 一帧的插值结果。缺条目 = 这个单位这一帧不插值,按它自己的格子定格画。
 *
 * 缺条目也意味着「这一帧没有走」:剪影只按有条目的帧摆腿,站着的人不会原地跑步。
 */
export type MotionFrame = ReadonlyMap<number, MotionStep>;

/**
 * 某一帧的静止朝向:没在走、但之前横向走过,于是「停下之后朝哪边」有记忆。
 *
 * 不记忆的话,一个单位停下就会被画回默认朝向——比原地转身更显眼,而回放里并没有发生转身。
 */
export type MotionFacing = ReadonlyMap<number, -1 | 1>;

/**
 * 插值计划。与 `FxPlan` 同形:装配一次,逐帧取用。
 *
 * 取不到条目(开场帧、结算帧、静止帧、`--speed 1`)时返回 `undefined`,绘图层照旧定格。
 */
export type MotionPlan = {
  readonly frameOf: (index: number) => MotionFrame | undefined;
  /** 这一帧静止单位的朝向(只有横向走过、且这一帧没在走的单位)。 */
  readonly facingOf: (index: number) => MotionFacing | undefined;
};

export type MotionPlanInput = {
  /**
   * **已渲染**的帧序列(含开场帧与结算停留帧)。参与判定的只有战斗帧:
   * 开场帧复用 tick 0 的画面,结算帧复用末 tick 的画面,它们都不该动。
   */
  readonly frames: readonly TimelineFrame[];
  /** 格子中心在逻辑画布里的坐标(与 `battlefield.ts` 的摆放同一套几何)。 */
  readonly cellOf: (x: number, y: number) => readonly [number, number];
  /** 每 tick 帧数(`--speed`)。分母就是它,见文件头。 */
  readonly speed: number;
  /**
   * 兵种 → 每 tick 能走几格。判「这一步是不是真的走了一步」要用它。
   *
   * 回放只记每 tick 末位,所以「一 tick 走一格」与「一 tick 走两格」在数据上是同一形状:
   * 两个相邻 tick 之间的一段位移。区别只在规则集里(`cavalry.speed = 2`)。缺了这个数就
   * 只能一律按一格判,而骑兵每一步都会被那条防传送的判据当成瞬移丢掉。
   */
  readonly speedOf: (type: string) => number;
};

/** 一个 tick 占的连续帧。`first` 是相位零点,`count` 是帧数(帧号 = first..first+count−1)。 */
type FrameGroup = {
  readonly tick: ReplayTickLine;
  readonly first: number;
  readonly count: number;
};

/** 只有战斗帧参与:开场与结算停留是复用的画面,不是新事实。 */
const stridesIn = (frame: TimelineFrame): boolean =>
  frame.hold !== true && frame.stage !== "opening" && frame.stage !== "result";

/**
 * 帧序列 → 「tick 的连续帧段」。**按实际渲染顺序**去重相邻同 tick:
 * `skip` 模式丢掉的那些 tick 不在这里,所以「下一个」就是下一个真正被画出来的 tick。
 */
const groupsOf = (frames: readonly TimelineFrame[]): readonly FrameGroup[] => {
  const groups: { tick: ReplayTickLine; first: number; count: number }[] = [];
  for (const frame of frames) {
    if (!stridesIn(frame)) continue;
    const last = groups.at(-1);
    if (last !== undefined && last.tick.tick === frame.tick.tick) {
      last.count += 1;
      continue;
    }
    groups.push({ tick: frame.tick, first: frame.index, count: 1 });
  }
  return groups;
};

/** `anchored` 的前两帧不计入行走:这一组里真正走动的帧数。 */
const walkingFramesOf = (anchored: boolean, count: number): number =>
  anchored ? Math.max(0, count - 2) : count;

/** 八方向的一步 = 切比雪夫距离 1。斜走与直走都是「一格」。 */
const chebyshev = (a: { readonly x: number; readonly y: number }, b: { x: number; y: number }) =>
  Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
type Step = {
  readonly from: readonly [number, number];
  readonly to: readonly [number, number];
  readonly facing: -1 | 0 | 1;
  /** 起点这两帧不动:出生、受击、带货状态变化都在这一格的原地发生。 */
  readonly anchored: boolean;
};

/**
 * 这一 tick 有哪些单位在走一步。
 *
 * 「走了一步」的上限按兵种速度算(见 `stepsOf` 里的 `reach`),不写死一格。
 *
 * `anchored` 的判据是**上一 tick 的同一 id**:没出现过(出生)、掉了血(受击)、携带量变了
 * (采集/交付)。这三件事都发生在脚下这一格,把挨打画成滑步是错的——所以前两帧留在起始格,
 * 之后才走。
 */
const stepsOf = (
  group: FrameGroup,
  previous: ReplayTickLine | undefined,
  next: ReplayTickLine | undefined,
  cellOf: MotionPlanInput["cellOf"],
  speedOf: MotionPlanInput["speedOf"],
): ReadonlyMap<number, Step> => {
  const steps = new Map<number, Step>();
  if (next === undefined) return steps;
  const targets = new Map<number, ReplayTickLine["units"][number]>(
    next.units.map((unit) => [unit.id, unit]),
  );
  const before = new Map<number, ReplayTickLine["units"][number]>(
    (previous?.units ?? []).map((unit) => [unit.id, unit]),
  );
  // 两个渲染 tick 之间隔了几个 tick。`skip` 模式会丢 tick,位移是这几 tick 的累计。
  const gap = Math.max(1, next.tick - group.tick.tick);
  for (const unit of group.tick.units) {
    const to = targets.get(unit.id);
    if (to === undefined || to.owner !== unit.owner || to.type !== unit.type) continue;
    // 这一步最多能走多远 = 兵种速度 × 隔了几个 tick。骑兵(speed 2)一 tick 两格是正常行军,
    // 不是传送;而超出这个上限的位移回放没证明它走过,不摊开。
    const reach = Math.max(1, Math.trunc(speedOf(unit.type))) * gap;
    const distance = chebyshev(unit, to);
    if (distance === 0 || distance > reach) continue;
    const last = before.get(unit.id);
    steps.set(unit.id, {
      from: cellOf(unit.x, unit.y),
      to: cellOf(to.x, to.y),
      facing: Math.sign(to.x - unit.x) === 0 ? 0 : to.x > unit.x ? 1 : -1,
      anchored: last === undefined || last.hp !== unit.hp || last.carrying !== unit.carrying,
    });
  }
  return steps;
};

/**
 * 装配。同一份输入两次给出同一份结果:没有随机数,也不读取任何可变状态。
 */
export const motionPlanOf = (input: MotionPlanInput): MotionPlan => {
  const speed = Math.trunc(input.speed);
  const empty: MotionPlan = { frameOf: () => undefined, facingOf: () => undefined };
  // 一 tick 一帧时帧间没有位置可摊,也不该伪造一个中间位置。
  if (!Number.isFinite(speed) || speed < 2) return empty;
  const span = speed - 1;
  // anchored 少摊一帧:分母是「真正用于行走的帧数」。speed=2 时它退化成一帧,不除以 0。
  const stride = Math.max(1, span - 1);
  const groups = groupsOf(input.frames);
  const plan = new Map<number, MotionFrame>();
  const facings = new Map<number, MotionFacing>();
  // 每个单位「已经连续走了几帧」与「最近一次横向朝向」。两个都跨 tick 累加,不按 tick 归零。
  const walked = new Map<number, number>();
  const heading = new Map<number, -1 | 1>();

  groups.forEach((group, at) => {
    const steps = stepsOf(
      group,
      groups[at - 1]?.tick,
      groups[at + 1]?.tick,
      input.cellOf,
      input.speedOf,
    );
    // 停下之后朝哪边:这一 tick 没走、之前横向走过。记在这一 tick 的**每一帧**上,
    // 因为它是这一 tick 的静态属性,不随 tick 内的相位变;只记末帧会让前几帧闪一下默认朝向。
    const still = new Map<number, -1 | 1>();
    for (const unit of group.tick.units) {
      if (steps.has(unit.id)) continue;
      const facing = heading.get(unit.id);
      if (facing !== undefined) still.set(unit.id, facing);
    }
    if (still.size > 0) {
      for (let index = group.first; index < group.first + group.count; index += 1) {
        facings.set(index, still);
      }
    }
    if (steps.size === 0) return;
    for (let index = group.first; index < group.first + group.count; index += 1) {
      const phase = index - group.first;
      const moved = new Map<number, MotionStep>();
      for (const [unitId, step] of steps) {
        // anchored 的前两帧钉在原地:那两帧不算走过,相位停住(不是归零——归零就是原地换脚)。
        const walks = !step.anchored || phase > 1;
        const sofar = walked.get(unitId) ?? 0;
        const count = walks ? sofar : Math.max(0, sofar - 1);
        if (walks) walked.set(unitId, (count + 1) % PHASE_LIMIT);
        if (walks && step.facing !== 0) heading.set(unitId, step.facing);
        // anchored:前两帧钉在起始格,再在剩下的帧里走完;末帧与普通行军一样到目标格。
        const q = step.anchored
          ? Math.min(1, Math.max(0, (phase - 1) / stride))
          : Math.min(1, Math.max(0, phase / span));
        moved.set(unitId, {
          cell: [
            Math.round(step.from[0] + (step.to[0] - step.from[0]) * q),
            Math.round(step.from[1] + (step.to[1] - step.from[1]) * q),
          ],
          lift: step.anchored ? 0 : (MOVE_LIFT[phase % MOVE_LIFT.length] ?? 0),
          facing: step.facing,
          phase: count,
        });
      }
      plan.set(index, moved);
    }
  });

  return {
    frameOf: (index) => plan.get(index),
    facingOf: (index) => facings.get(index),
  };
};

/** 流式行进计划的输入:选中 tick 序列(与全量版同判据,只是不预展开逐帧 Map)。 */
export type MotionStreamPlanInput = {
  readonly picked: readonly ReplayTickLine[];
  /** 每 tick 帧数(`--speed`,内部经 `holdFramesOf` 收口)。 */
  readonly tickFrames: number;
  readonly cellOf: MotionPlanInput["cellOf"];
  readonly speedOf: MotionPlanInput["speedOf"];
};

/**
 * 流式版行进计划:与 `motionPlanOf` **逐帧等价**,但不把每帧的 `Map` 预展开存全片。
 *
 * 全量版每帧一份 `Map<unitId, MotionStep>`(长局 speed 12 约 190MB);这里只持有当前
 * tick 组的步进、组首的相位快照与跨 tick 的 `walked`/`heading` 两张单位表,
 * 每帧现算、用完即弃。内存 O(单位数 + tick 组数),与总帧数无关。
 *
 * 取用契约:帧号必须**非递减**地问(渲染主循环天然如此)。跨到下一组时,上一组的行走
 * 帧数一次性结算进 `walked`/`heading`——与全量版逐帧累加同一结果,因为组内相位只依赖
 * 组首快照与本组内已走帧数。帧号回退时返回 `undefined`(调用方不得回头问)。
 */
export const motionStreamPlanOf = (input: MotionStreamPlanInput): MotionPlan => {
  const speed = holdFramesOf(input.tickFrames);
  const empty: MotionPlan = { frameOf: () => undefined, facingOf: () => undefined };
  if (speed < 2 || input.picked.length === 0) return empty;
  const span = speed - 1;
  const stride = Math.max(1, span - 1);
  const groups: readonly FrameGroup[] = input.picked.map((tick, at) => ({
    tick,
    first: OPENING_FRAMES + at * speed,
    count: speed,
  }));

  const walked = new Map<number, number>();
  const heading = new Map<number, -1 | 1>();
  let current = -1;
  let steps: ReadonlyMap<number, Step> = new Map();
  let still: Map<number, -1 | 1> = new Map();
  let baseWalked: ReadonlyMap<number, number> = new Map();

  const finishGroup = (): void => {
    if (current < 0) return;
    const group = groups[current]!;
    for (const [unitId, step] of steps) {
      const total = walkingFramesOf(step.anchored, group.count);
      if (total <= 0) continue;
      walked.set(unitId, ((baseWalked.get(unitId) ?? 0) + total) % PHASE_LIMIT);
      if (step.facing !== 0) heading.set(unitId, step.facing);
    }
  };

  const enterGroup = (at: number): void => {
    current = at;
    const group = groups[at]!;
    steps = stepsOf(group, groups[at - 1]?.tick, groups[at + 1]?.tick, input.cellOf, input.speedOf);
    still = new Map<number, -1 | 1>();
    for (const unit of group.tick.units) {
      if (steps.has(unit.id)) continue;
      const facing = heading.get(unit.id);
      if (facing !== undefined) still.set(unit.id, facing);
    }
    baseWalked = new Map([...steps.keys()].map((unitId) => [unitId, walked.get(unitId) ?? 0]));
  };

  /** 把游标推到帧号所属组;帧不在任何战斗组内时返回 false。重复问同一帧是幂等的。 */
  const resolve = (index: number): boolean => {
    while (current + 1 < groups.length && groups[current + 1]!.first <= index) {
      finishGroup();
      enterGroup(current + 1);
    }
    if (current < 0) return false;
    const group = groups[current]!;
    return index >= group.first && index < group.first + group.count;
  };

  return {
    frameOf: (index) => {
      if (!resolve(index) || steps.size === 0) return undefined;
      const group = groups[current]!;
      const phase = index - group.first;
      const moved = new Map<number, MotionStep>();
      for (const [unitId, step] of steps) {
        const walks = !step.anchored || phase > 1;
        const before = step.anchored ? Math.max(0, phase - 2) : phase;
        const sofar = ((baseWalked.get(unitId) ?? 0) + before) % PHASE_LIMIT;
        const q = step.anchored
          ? Math.min(1, Math.max(0, (phase - 1) / stride))
          : Math.min(1, Math.max(0, phase / span));
        moved.set(unitId, {
          cell: [
            Math.round(step.from[0] + (step.to[0] - step.from[0]) * q),
            Math.round(step.from[1] + (step.to[1] - step.from[1]) * q),
          ],
          lift: step.anchored ? 0 : (MOVE_LIFT[phase % MOVE_LIFT.length] ?? 0),
          facing: step.facing,
          phase: walks ? sofar : Math.max(0, sofar - 1),
        });
      }
      return moved;
    },
    facingOf: (index) => (resolve(index) && still.size > 0 ? still : undefined),
  };
};

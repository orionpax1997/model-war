/**
 * 战场动效与音效的**事实层**:从相邻两个 tick 的差推出「这一 tick 该有什么反馈」,
 * 再把每条反馈落到帧号上。
 *
 * ── 只画回放里有的事 ──
 *
 * 事件行只有 `kind` 与 `subjectId`(`packages/schema/src/replay-line.ts`),不记攻击者、伤害来源、
 * 弹道。所以这里**不重建攻击**:受击只标受击者身上一处局部磕碰,阵亡只标阵亡位置,归功不写。
(数据牌的座位级累计战绩是另一层纯统计,见 `watch-screen.ts` 的 `combatPlanOf`,不在本文件。)
 * 能推导的只有两类:事件本身,以及相邻快照的差(血量降、载量升降、矿量归零、某一方推进进度)。
 *
 * ── 为什么输入是帧序列而不是 tick 序列 ──
 *
 * 动效的时长按**成片帧**算(墙钟时间),不按 tick 算:一 tick 占 6 帧时,21 帧的扫亮横跨
 * 3.5 个 tick;提速到一 tick 一帧时它仍是 0.7 秒。所以「第几条反馈在第几帧出现」只能由
 * `TimelineFrame.index` 决定。跳段模式会丢掉部分 tick,被丢掉的 tick 上发生的事一并丢掉——
 * 它们没有画面可挂。
 *
 * ── 画面与音效共用一份推导 ──
 *
 * `cuesOf` 给出**全部**可推导的事实(含移动、出生、进度这类画面不画的);画面与音效各自挑,
 * 挑法各住一层(`battle-fx-draw.ts` / `battle-audio.ts`)。两份消费者各写一遍推导就会各自漂移,
 * 而漂移没有任何信号。
 */

import type { ReplayTickLine } from "@model-war/replay";

/** 推导得出的事实类别。画面只画前六类,音效用全部。 */
export type CueKind =
  | "impact"
  | "destroyed"
  | "captured"
  | "depleted"
  | "gather"
  | "deposit"
  | "spawn"
  | "walk"
  | "progress"
  | "contact"
  | "eliminated"
  | "victory";

/** 成片坐标(输出像素)里的一个点。 */
export type Point = {
  readonly x: number;
  readonly y: number;
};

/** 一条推导出的事实。`tick` 是它发生的回放 tick,`at` 是它该画/该响的位置。 */
export type Cue = {
  readonly kind: CueKind;
  readonly tick: number;
  readonly at: Point;
  /** 归属座位。玩家级事实(淘汰/胜利)没有归属时取它的座位号。 */
  readonly owner: number;
  /** 阵营色,只在需要染色的动效上给。 */
  readonly color?: string;
  /**
   * 对应的另一端(采集的矿堆、交付的基地)在成片坐标里的位置,**只在唯一时**给。
   * 相邻有两处同类点位时不给:猜错源点比不画更糟。
   */
  readonly source?: Point;
  /** 受击磕碰的倾向。这是画面模式,不是攻击方向。 */
  readonly tilt?: 1 | -1;
  /** 采集是否落在这一下「重拍」上(画面只在重拍出矿粒)。 */
  readonly beat?: boolean;
  /** 据点 id。只有 `captured` 给:描边扫亮要贴**这一处**据点的真实剪影。 */
  readonly siteId?: number;
};

/** 一个农民在某一 tick 的显示状态。 */
export type WorkerState = {
  readonly at: Point;
  readonly owner: number;
  readonly carrying: number;
  readonly gathering: boolean;
  readonly moved: boolean;
  /** 朝向:-1 左 / 1 右 / 0 未定。 */
  readonly facing: -1 | 0 | 1;
};

/** 一处占领进度弧。`id` 用来回查它该贴哪张据点贴图。 */
export type CaptureState = {
  readonly id: number;
  readonly at: Point;
  readonly color: string;
  readonly progress: number;
  readonly kind: string;
};

/** 一次受击留下的血条:位置、当前血量、兵种、距离受击多少帧。 */
export type DamageState = {
  readonly at: Point;
  /** 受击者的单位 id:血条跟着人走,而行进插值是按 id 给的。 */
  readonly unitId: number;
  readonly hp: number;
  readonly type: string;
  readonly age: number;
};

/** 一个 tick 的画面状态(与瞬时动效无关的持续反馈)。 */
export type TickState = {
  readonly workers: ReadonlyMap<number, WorkerState>;
  readonly capture: readonly CaptureState[];
  /** 最近一次受击距离现在多少 tick;渲染时换算成帧。 */
  readonly recent: readonly {
    readonly at: Point;
    readonly unitId: number;
    readonly hp: number;
    readonly type: string;
    readonly sinceTick: number;
  }[];
};

/** 格子坐标 → 成片坐标。由 `battlefield.ts` 的 `cellCenter` 投影后给出。 */
export type Project = (cell: readonly [number, number]) => Point;

const taxi = (a: { x: number; y: number }, b: { x: number; y: number }): number =>
  Math.abs(a.x - b.x) + Math.abs(a.y - b.y);

const adjacent = (a: { x: number; y: number }, b: { x: number; y: number }): boolean =>
  Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) <= 1;

/** 一组单位的重心。空集返回 undefined(不编造一个位置)。 */
const centroidOf = (
  units: readonly { readonly x: number; readonly y: number }[],
): { readonly x: number; readonly y: number } | undefined => {
  if (units.length === 0) return undefined;
  const x = units.reduce((sum, unit) => sum + unit.x, 0) / units.length;
  const y = units.reduce((sum, unit) => sum + unit.y, 0) / units.length;
  return { x: Math.round(x), y: Math.round(y) };
};

/** 唯一最近者。并列时不猜。 */
const stableNearest = <T extends { x: number; y: number }>(
  candidates: readonly T[],
  unit: { x: number; y: number },
): T | undefined => {
  if (candidates.length === 0) return undefined;
  const best = Math.min(...candidates.map((candidate) => taxi(candidate, unit)));
  const closest = candidates.filter((candidate) => taxi(candidate, unit) === best);
  return closest.length === 1 ? closest[0] : undefined;
};

type SiteRow = ReplayTickLine["sites"][number];
type UnitRow = ReplayTickLine["units"][number];

/**
 * 推导全部事实。按 tick 升序;同一 tick 内顺序为:事件 → 矿量 → 占领进度 → 单位。
 *
 * 判据都是「相邻两快照的差」,不看事件载荷之外的东西:
 * - 受击 = 同一单位 `hp` 下降;
 * - 阵亡 = `unit-destroyed`,位置取**上一 tick** 的同 id 单位(这一帧它已经不在了);
 * - 出生 = 本 tick 新出现的单位,且站到己方基地旁(排除开局那批初始单位);
 * - 采集 = `carrying` 上升,归到相邻矿堆(唯一时);交付 = 下降且身后唯一相邻己方基地;
 * - 采尽 = 资源点 `remaining` 从正数归零;
 * - 过半 = 同一占领方首次跨过半程(只提示一次,不给每格进度配声)。
 */
export const cuesOf = (
  ticks: readonly ReplayTickLine[],
  project: Project,
  colors: ReadonlyMap<number, string>,
): readonly Cue[] => {
  const cues: Cue[] = [];
  const at = (cell: { x: number; y: number }): Point => project([cell.x, cell.y]);
  const push = (
    kind: CueKind,
    tick: number,
    cell: { x: number; y: number },
    extra: Partial<Cue> = {},
  ): void => {
    cues.push({ kind, tick, at: at(cell), owner: -1, ...extra });
  };
  const announced = new Set<string>();

  let previous: ReplayTickLine | undefined;
  for (const tick of ticks) {
    const oldUnits = new Map<number, UnitRow>(
      (previous?.units ?? []).map((unit) => [unit.id, unit]),
    );
    const oldSites = new Map<number, SiteRow>(
      (previous?.sites ?? []).map((site) => [site.id, site]),
    );
    const sites = new Map<number, SiteRow>(tick.sites.map((site) => [site.id, site]));

    for (const event of tick.events) {
      if (event.kind === "site-captured") {
        const site = sites.get(event.subjectId);
        if (site === undefined || site.owner < 0) continue;
        const color = colors.get(site.owner);
        push("captured", tick.tick, site, {
          owner: site.owner,
          siteId: site.id,
          ...(color ? { color } : {}),
        });
      } else if (event.kind === "unit-destroyed") {
        const dead = oldUnits.get(event.subjectId);
        if (dead === undefined) continue;
        const color = colors.get(dead.owner);
        push("destroyed", tick.tick, dead, {
          owner: dead.owner,
          ...(color ? { color } : {}),
        });
      } else if (event.kind === "first-contact") {
        const unit =
          tick.units.find((row) => row.id === event.subjectId) ?? oldUnits.get(event.subjectId);
        if (unit === undefined) continue;
        const color = colors.get(unit.owner);
        push("contact", tick.tick, unit, {
          owner: unit.owner,
          ...(color ? { color } : {}),
        });
      } else if (event.kind === "player-eliminated" || event.kind === "victory") {
        // 玩家级事实没有坐标:挂在它此刻兵力的重心上。回放里没有「谁的家」这一栏,
        // 所以不假装有;没兵了就退回上一 tick 的重心,两处都没有就跳过。
        const mine = tick.units.filter((unit) => unit.owner === event.subjectId);
        const before = [...oldUnits.values()].filter((unit) => unit.owner === event.subjectId);
        const anchor = centroidOf(mine.length > 0 ? mine : before);
        if (anchor === undefined) continue;
        const color = colors.get(event.subjectId);
        push(event.kind === "victory" ? "victory" : "eliminated", tick.tick, anchor, {
          owner: event.subjectId,
          ...(color ? { color } : {}),
        });
      }
    }

    for (const site of tick.sites) {
      if (site.kind !== "resource") continue;
      if (site.remaining === 0 && (oldSites.get(site.id)?.remaining ?? 0) > 0) {
        push("depleted", tick.tick, site, { owner: site.owner });
      }
    }

    for (const site of tick.sites) {
      if (site.progress <= 0 || site.progressOwner < 0) continue;
      const color = colors.get(site.progressOwner);
      if (color === undefined) continue;
      const key = `${String(site.id)}:${String(site.progressOwner)}`;
      if (announced.has(key) || site.progress <= 5) continue;
      announced.add(key);
      push("progress", tick.tick, site, { owner: site.progressOwner, color });
    }

    for (const unit of tick.units) {
      const old = oldUnits.get(unit.id);
      if (tick.tick > 0 && old === undefined) {
        const beside = tick.sites.some(
          (site) => site.kind === "base" && site.owner === unit.owner && adjacent(site, unit),
        );
        if (beside) push("spawn", tick.tick, unit, { owner: unit.owner });
      }
      if (old !== undefined) {
        if (old.hp > unit.hp) {
          push("impact", tick.tick, unit, {
            owner: unit.owner,
            tilt: (unit.id + tick.tick) % 2 === 0 ? 1 : -1,
          });
        }
        if (unit.type === "worker" && taxi(old, unit) > 0) {
          push("walk", tick.tick, unit, { owner: unit.owner });
        }
      }
      if (unit.type !== "worker" || old === undefined) continue;
      if (unit.carrying > old.carrying) {
        // 只认「相邻且这一 tick 真的减少了」的矿堆;并列时不猜源点。
        const mine = stableNearest(
          tick.sites.filter(
            (site) =>
              site.kind === "resource" &&
              adjacent(site, unit) &&
              (oldSites.get(site.id)?.remaining ?? 0) > (site.remaining ?? 0),
          ),
          unit,
        );
        push("gather", tick.tick, unit, {
          owner: unit.owner,
          beat: (tick.tick + unit.id) % 3 === 0,
          ...(mine === undefined ? {} : { source: at(mine) }),
        });
      } else if (unit.carrying < old.carrying) {
        const base = stableNearest(
          tick.sites.filter(
            (site) => site.kind === "base" && site.owner === unit.owner && adjacent(site, unit),
          ),
          unit,
        );
        // 交付画在收货方脚下,源点画农民;基地唯一才认,否则只画农民。
        push("deposit", tick.tick, base ?? unit, {
          owner: unit.owner,
          ...(base === undefined ? {} : { source: at(unit) }),
        });
      }
    }

    previous = tick;
  }
  return cues;
};

/**
 * 一个 tick 的持续性状态:农民姿态、占领进度弧、受击血条。
 *
 * 流式提供器:`stateAt(tick)` 按 tick 号**非递减**地问,内部顺序扫过全部 tick,
 * 只留最近问到的那一份状态。`recent` 的内容与全量版 `statesOf` 逐 tick 相同
 * (含从未被淘汰的受击记录),但全量版把每 tick 一份都存下来,长局内存随 tick 数涨;
 * 流式版同时只持有一份。
 */
export type TickStateProvider = {
  readonly stateAt: (tick: number) => TickState | undefined;
};

export const tickStateProviderOf = (
  ticks: readonly ReplayTickLine[],
  project: Project,
  colors: ReadonlyMap<number, string>,
): TickStateProvider => {
  const direction = new Map<number, -1 | 1>();
  const lastHit = new Map<number, number>();
  const at = (cell: { x: number; y: number }): Point => project([cell.x, cell.y]);

  let previous: ReplayTickLine | undefined;
  let consumed = 0;
  let heldTick: number | undefined;
  let heldState: TickState | undefined;

  const compute = (tick: ReplayTickLine): TickState => {
    const oldUnits = new Map<number, UnitRow>(
      (previous?.units ?? []).map((unit) => [unit.id, unit]),
    );
    const workers = new Map<number, WorkerState>();
    const recent: {
      at: Point;
      unitId: number;
      hp: number;
      type: string;
      sinceTick: number;
    }[] = [];

    for (const unit of tick.units) {
      const old = oldUnits.get(unit.id);
      if (old !== undefined && old.hp > unit.hp) lastHit.set(unit.id, tick.tick);
      const since = lastHit.get(unit.id);
      if (since !== undefined)
        recent.push({
          at: at(unit),
          unitId: unit.id,
          hp: unit.hp,
          type: unit.type,
          sinceTick: since,
        });
      if (unit.type !== "worker") continue;
      if (old !== undefined && unit.x !== old.x) direction.set(unit.id, unit.x > old.x ? 1 : -1);
      workers.set(unit.id, {
        at: at(unit),
        owner: unit.owner,
        carrying: unit.carrying,
        gathering: old !== undefined && unit.carrying > old.carrying,
        moved: old !== undefined && taxi(old, unit) > 0,
        facing: direction.get(unit.id) ?? 0,
      });
    }

    const capture: CaptureState[] = [];
    for (const site of tick.sites) {
      if (site.progress <= 0 || site.progressOwner < 0) continue;
      const color = colors.get(site.progressOwner);
      if (color === undefined) continue;
      capture.push({
        id: site.id,
        at: at(site),
        color,
        progress: site.progress,
        kind: site.kind,
      });
    }

    return { workers, capture, recent };
  };

  return {
    stateAt: (tick: number) => {
      if (heldTick === tick) return heldState;
      heldTick = undefined;
      heldState = undefined;
      while (consumed < ticks.length) {
        const next = ticks[consumed]!;
        consumed += 1;
        const state = compute(next);
        previous = next;
        if (next.tick === tick) {
          heldTick = tick;
          heldState = state;
          return state;
        }
        if (next.tick > tick) return undefined;
      }
      return undefined;
    },
  };
};

/** 一个 tick 的持续性状态(全量版,与流式提供器逐 tick 同源)。 */
export const statesOf = (
  ticks: readonly ReplayTickLine[],
  project: Project,
  colors: ReadonlyMap<number, string>,
): ReadonlyMap<number, TickState> => {
  const states = new Map<number, TickState>();
  const provider = tickStateProviderOf(ticks, project, colors);
  for (const tick of ticks) {
    const state = provider.stateAt(tick.tick);
    if (state !== undefined) states.set(tick.tick, state);
  }
  return states;
};

/** 瞬时动效存活帧数(30fps 下的墙钟时间)。音效不听这个:它只听触发那一刻。 */
export const FX_FRAMES: Readonly<Record<string, number>> = {
  impact: 7,
  destroyed: 12,
  gather: 6,
  deposit: 12,
  captured: 21,
  depleted: 16,
  spawn: 9,
};

/** 血条在受击后保留多少帧。 */
export const DAMAGE_FRAMES = 19;

/** 一帧要画的一条动效(已算出这一帧的年龄)。 */
export type ActiveCue = Cue & {
  /** 从它发生的 tick 的第一帧起算的帧数,≥0。 */
  readonly age: number;
};

/** 一帧的动效层。 */
export type FxFrame = {
  readonly active: readonly ActiveCue[];
  readonly workers: ReadonlyMap<number, WorkerState>;
  readonly capture: readonly CaptureState[];
  readonly damage: readonly DamageState[];
  /** 这一帧是它所属 tick 的第几帧(0 = 该 tick 的首帧),驱动迈步与抬镐。 */
  readonly since: number;
};

type FrameLike = {
  readonly index: number;
  readonly tick: ReplayTickLine;
  readonly stage?: string;
};

/**
 * 把事实铺到帧序列上。
 *
 * **每一帧都有条目**(包括开场帧与结算停留帧):它们要画农民与据点进度弧,否则开场那五秒
 * 战场上会没有农民。但**只有战斗帧触发动效**:重播一遍开场期的受击会让人以为又打了一次。
 */
export const planFx = (
  frames: readonly FrameLike[],
  cues: readonly Cue[],
  states: ReadonlyMap<number, TickState>,
): ReadonlyMap<number, FxFrame> => {
  const firstFrame = new Map<number, number>();
  for (const frame of frames) {
    if (frame.stage !== "battle") continue;
    if (!firstFrame.has(frame.tick.tick)) firstFrame.set(frame.tick.tick, frame.index);
  }

  // 展开成「某一帧 → 这一帧仍在画的动效」。以触发帧为键,取用是 O(存活数)。
  const live = new Map<number, ActiveCue[]>();
  for (const cue of cues) {
    const base = firstFrame.get(cue.tick);
    const span = FX_FRAMES[cue.kind] ?? 0;
    if (base === undefined || span <= 0) continue;
    for (let age = 0; age < span; age += 1) {
      const list = live.get(base + age);
      if (list === undefined) live.set(base + age, [{ ...cue, age }]);
      else list.push({ ...cue, age });
    }
  }

  const plan = new Map<number, FxFrame>();
  for (const frame of frames) {
    const baseline = firstFrame.get(frame.tick.tick) ?? frame.index;
    const state = states.get(frame.tick.tick);
    const since = Math.max(0, frame.index - baseline);
    const battle = frame.stage === "battle";
    const damage: DamageState[] = [];
    for (const hurt of state?.recent ?? []) {
      // 受击发生在 sinceTick 那一 tick 的首帧;换算成帧才算得出血条还剩多久。
      const hitFrame = firstFrame.get(hurt.sinceTick);
      if (!battle || hitFrame === undefined) continue;
      damage.push({
        at: hurt.at,
        unitId: hurt.unitId,
        hp: hurt.hp,
        type: hurt.type,
        age: frame.index - hitFrame,
      });
    }
    plan.set(frame.index, {
      active: battle ? (live.get(frame.index) ?? []) : [],
      workers: state?.workers ?? new Map(),
      capture: state?.capture ?? [],
      damage,
      since,
    });
  }
  return plan;
};

/**
 * 流式 FX 帧游标的输入:逐帧描述符与 tick 首帧号都按帧号/ tick 号现给,
 * 不再把 `live` 展开表与逐帧 `FxFrame` 预存全片。
 */
export type FxStreamInput = {
  /** `cuesOf` 的产物(tick 升序)。流式版只引用它,不复制。 */
  readonly cues: readonly Cue[];
  readonly states: TickStateProvider;
  /** 全局帧号 → 帧描述符(开场/战斗/结算三段与时间轴的唯一真源在 `timeline.ts`)。 */
  readonly frameAt: (index: number) => FrameLike | undefined;
  /** tick → 它第一个战斗帧的帧号;未被渲染的 tick 返回 `undefined`。 */
  readonly firstFrameOf: (tick: number) => number | undefined;
};

/**
 * 流式版 `planFx`:与全量版**逐帧等价**,但只持有存活窗口内的 cue(≤21 帧跨度)
 * 与当前 tick 的状态。取用契约:帧号非递减地问(渲染主循环天然如此);
 * cue 按 tick 升序扫过一遍,过期的条目即出窗口,不会随片长累积。
 *
 * `damage` 与全量版同口径(含超过 `DAMAGE_FRAMES` 的条目,绘图层自己过滤),
 * 所以游标帧与全量帧可以逐字段对拍。
 */
export const fxStreamOf = (input: FxStreamInput): ((index: number) => FxFrame | undefined) => {
  let cueAt = 0;
  let window: { readonly cue: Cue; readonly base: number; readonly span: number }[] = [];

  return (index: number): FxFrame | undefined => {
    const frame = input.frameAt(index);
    if (frame === undefined) return undefined;
    while (cueAt < input.cues.length) {
      const cue = input.cues[cueAt]!;
      const base = input.firstFrameOf(cue.tick);
      if (base === undefined) {
        cueAt += 1;
        continue;
      }
      if (base > index) break;
      const span = FX_FRAMES[cue.kind] ?? 0;
      if (span > 0) window.push({ cue, base, span });
      cueAt += 1;
    }
    window = window.filter((entry) => index - entry.base < entry.span);

    const battle = frame.stage === "battle";
    const baseline = input.firstFrameOf(frame.tick.tick) ?? frame.index;
    const state = input.states.stateAt(frame.tick.tick);
    const damage: DamageState[] = [];
    for (const hurt of state?.recent ?? []) {
      const hitFrame = input.firstFrameOf(hurt.sinceTick);
      if (!battle || hitFrame === undefined) continue;
      damage.push({
        at: hurt.at,
        unitId: hurt.unitId,
        hp: hurt.hp,
        type: hurt.type,
        age: frame.index - hitFrame,
      });
    }
    return {
      active: battle ? window.map((entry) => ({ ...entry.cue, age: index - entry.base })) : [],
      workers: state?.workers ?? new Map(),
      capture: state?.capture ?? [],
      damage,
      since: Math.max(0, frame.index - baseline),
    };
  };
};

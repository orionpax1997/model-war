/**
 * 交战聚合(clash):从回放 tick 行派生的一次交战窗,随帧元数据落盘。
 *
 * ── 为什么在渲染侧派生,而不是引擎事件 ──
 *
 * 交战窗要等「静默间隔」出现才算关闭(窗口定义是本文件的事),做成引擎事件就要在
 * `GameState` 里常驻一个聚合状态机。本包已有同形态的派生层先例(`battle-fx.ts` 的
 * `cuesOf` 用相邻 tick 的 hp 差推导受击)。派生只读已落盘的 tick 行,不动对局规则。
 *
 * ── 口径(下游按这一份读,不另猜)──
 *
 * - **受击/损失**:与上一 tick 相比 hp 下降的单位算受击,其中在本 tick 消失的算损失
 *   (位置与兵种取上一 tick 行——死亡单位在当 tick 行里不存在)。
 * - **聚类**:同一 tick 的受击单位按位置单链聚类,Chebyshev 距离 ≤ `CLUSTER_RADIUS`
 *   相连为一簇。
 * - **成窗**:一簇里受击单位来自 ≥2 个座位才算交战(四人局里「双方」不成立,
 *   故按座位分组输出)。相邻 tick 的簇若质心 Chebyshev ≤ `CLUSTER_RADIUS` 相接,
 *   并入同一窗——窗的起止 tick 因此可以跨多个 tick。
 * - **位置**:窗内全部受击单位(上一 tick 位置)的质心,四舍五入到整数格。
 * - **是否导致易主**:窗的时间窗内若有 `site-captured` 事件,其点位在质心
 *   Chebyshev ≤ `CLUSTER_RADIUS` 内,则 `ledToCapture = true` 并给出 `siteId`。
 *
 * 输入是渲染时读到的全量 tick(不是跳帧后的帧序列):skip 模式丢掉的 tick
 * 仍要进聚合,否则一场交战会被跳过的一 tick 切成两半。
 */

import type { ReplayTickLine, ReplayUnitType } from "@model-war/replay";

/** 聚类与跨 tick 并窗的 Chebyshev 半径(格)。 */
export const CLASH_RADIUS = 4;

/** 兵种的固定输出序(与规则集四条线的书写序同)。只输出非零计数。 */
const UNIT_TYPE_ORDER: readonly ReplayUnitType[] = ["worker", "melee", "ranged", "cavalry"];

export type ClashSeatLosses = {
  readonly seat: number;
  /** 本窗损失(被击毁)单位按兵种计数。 */
  readonly lostByType: Readonly<Partial<Record<ReplayUnitType, number>>>;
  /** 本窗受击但存活的单位按兵种计数。 */
  readonly damagedByType: Readonly<Partial<Record<ReplayUnitType, number>>>;
};

export type ClashManifest = {
  readonly startTick: number;
  readonly endTick: number;
  /** 受击单位质心(整数格)。 */
  readonly x: number;
  readonly y: number;
  readonly ledToCapture: boolean;
  /** 导致易主的点位 id;`ledToCapture` 为 false 时不存在。 */
  readonly siteId?: number;
  readonly seats: readonly ClashSeatLosses[];
};

type Affected = {
  readonly owner: number;
  readonly type: ReplayUnitType;
  readonly x: number;
  readonly y: number;
  readonly lost: boolean;
};

const chebyshev = (ax: number, ay: number, bx: number, by: number): number =>
  Math.max(Math.abs(ax - bx), Math.abs(ay - by));

const centroidOf = (points: readonly Affected[]): { x: number; y: number } => ({
  x: Math.round(points.reduce((sum, p) => sum + p.x, 0) / points.length),
  y: Math.round(points.reduce((sum, p) => sum + p.y, 0) / points.length),
});

/** 一簇受击单位(单链聚类:并查集等价的两两扫描,簇内单位数以几十计,复杂度无虑)。 */
const clustersOf = (affected: readonly Affected[]): (readonly Affected[])[] => {
  const clusters: Affected[][] = [];
  for (const unit of affected) {
    const near = clusters.filter((cluster) =>
      cluster.some((member) => chebyshev(member.x, member.y, unit.x, unit.y) <= CLASH_RADIUS),
    );
    if (near.length === 0) {
      clusters.push([unit]);
      continue;
    }
    const [first, ...rest] = near;
    first!.push(unit);
    for (const other of rest) {
      first!.push(...other);
      clusters.splice(clusters.indexOf(other), 1);
    }
  }
  return clusters;
};

const countByType = (
  units: readonly Affected[],
): Readonly<Partial<Record<ReplayUnitType, number>>> => {
  const counts = new Map<ReplayUnitType, number>();
  for (const unit of units) {
    counts.set(unit.type, (counts.get(unit.type) ?? 0) + 1);
  }
  const out: Partial<Record<ReplayUnitType, number>> = {};
  for (const type of UNIT_TYPE_ORDER) {
    const count = counts.get(type);
    if (count !== undefined) out[type] = count;
  }
  return out;
};

/** 全量 tick → 交战窗列表(按起始 tick、再质心坐标升序)。 */
export const clashesOf = (ticks: readonly ReplayTickLine[]): readonly ClashManifest[] => {
  const ordered = [...ticks].sort((left, right) => left.tick - right.tick);
  type Open = {
    startTick: number;
    endTick: number;
    affected: Affected[];
    lastX: number;
    lastY: number;
  };
  const done: Open[] = [];
  let open: Open[] = [];

  for (let at = 1; at < ordered.length; at += 1) {
    const prev = ordered[at - 1]!;
    const now = ordered[at]!;
    const nowById = new Map(now.units.map((unit) => [unit.id, unit]));
    const affected: Affected[] = [];
    for (const unit of prev.units) {
      const current = nowById.get(unit.id);
      if (current === undefined) {
        affected.push({ owner: unit.owner, type: unit.type, x: unit.x, y: unit.y, lost: true });
      } else if (current.hp < unit.hp) {
        affected.push({ owner: unit.owner, type: unit.type, x: unit.x, y: unit.y, lost: false });
      }
    }
    if (affected.length === 0) continue;

    const stillOpen: Open[] = [];
    const mergedInto = new Set<Open>();
    for (const cluster of clustersOf(affected)) {
      // 单座位受击不成交战:没有第二方,就没有「交战」可讲。
      if (new Set(cluster.map((unit) => unit.owner)).size < 2) continue;
      const centre = centroidOf(cluster);
      const host = open.find(
        (candidate) =>
          now.tick <= candidate.endTick + 1 &&
          chebyshev(candidate.lastX, candidate.lastY, centre.x, centre.y) <= CLASH_RADIUS,
      );
      if (host === undefined) {
        stillOpen.push({
          startTick: now.tick,
          endTick: now.tick,
          affected: [...cluster],
          lastX: centre.x,
          lastY: centre.y,
        });
      } else {
        host.affected.push(...cluster);
        host.endTick = now.tick;
        host.lastX = centre.x;
        host.lastY = centre.y;
        mergedInto.add(host);
        stillOpen.push(host);
      }
    }
    // 没被本 tick 任何簇接上的开窗:关闭落袋(时间窗到此为止)。
    for (const candidate of open) {
      if (!mergedInto.has(candidate) && !stillOpen.includes(candidate)) {
        done.push(candidate);
      }
    }
    open = stillOpen;
  }
  done.push(...open);

  // 易主判定在窗全部合并完后做:质心要用整窗的受击单位算,不是中途那一簇的。
  const captures = ordered.flatMap((tick) =>
    tick.events
      .filter((event) => event.kind === "site-captured")
      .map((event) => {
        const site =
          event.x !== undefined && event.y !== undefined
            ? { x: event.x, y: event.y }
            : tick.sites.find((candidate) => candidate.id === event.subjectId);
        return { tick: tick.tick, subjectId: event.subjectId, site };
      }),
  );

  return done
    .map((clash): ClashManifest => {
      const centre = centroidOf(clash.affected);
      const led = captures.find(
        (capture) =>
          capture.tick >= clash.startTick &&
          capture.tick <= clash.endTick &&
          capture.site !== undefined &&
          chebyshev(capture.site.x, capture.site.y, centre.x, centre.y) <= CLASH_RADIUS,
      );
      const seats = [...new Set(clash.affected.map((unit) => unit.owner))].sort(
        (left, right) => left - right,
      );
      return {
        startTick: clash.startTick,
        endTick: clash.endTick,
        x: centre.x,
        y: centre.y,
        ledToCapture: led !== undefined,
        ...(led === undefined ? {} : { siteId: led.subjectId }),
        seats: seats.map((seat) => {
          const mine = clash.affected.filter((unit) => unit.owner === seat);
          return {
            seat,
            lostByType: countByType(mine.filter((unit) => unit.lost)),
            damagedByType: countByType(mine.filter((unit) => !unit.lost)),
          };
        }),
      };
    })
    .sort(
      (left, right) => left.startTick - right.startTick || left.x - right.x || left.y - right.y,
    );
};

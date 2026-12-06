// rules-v2 起手骨架。它的定位是**能跑的完整形状**,不是能赢的策略:
// 认出自己、读这一 tick 的快照、给每个单位提交一条意图、够不着就先走近、有点位就去站。
// 采集 / 生产 / 交付三件事各需要一个跨 tick 状态机,刻意不放进这份骨架(见 api.md §6)。

// 跨 tick 只带数值过去:这里带的是「上一 tick 认领的目标 id」,不是那个对象。
// 对象每 tick 都会作废(单位会死、点位会易主),所以下面用之前一定要重新查一次。
var claimedTargetId = -1;

function loop(): void {
  const me = getMyIndex();

  // 快照每 tick 重新查:不缓存查询结果(api.md §1.4)。
  const mine = getObjectsByType("unit", { owner: me });
  const foes = getObjectsByType("unit", { owner: foeOwnerOf(me) });
  const sites = getObjectsByType("site");

  // 上一 tick 认领的目标本 tick 还在不在:重新查一次,不信上一 tick 拿到的对象。
  // 这里是「跨 tick 只存数值」的正例——存的是 id,不是那个 site 对象。
  if (claimedTargetId >= 0 && !isClaimable(siteOf(getObjectById(claimedTargetId)), me)) {
    claimedTargetId = -1;
  }
  if (claimedTargetId < 0) {
    claimedTargetId = nearestClaimableSiteId(mine, sites, me);
  }

  for (let i = 0; i < mine.length; i += 1) {
    const unit = mine[i];
    if (unit === undefined) {
      // 数组下标可能取不到元素,判一下再用。
      continue;
    }

    // 1) 先看有没有够得着的敌人:贴身就打。射程由这里判,不交给动作函数兜底。
    const enemy = nearestFoe(unit, foes);
    if (enemy !== null && getRange(unit.x, unit.y, enemy.x, enemy.y) <= 1) {
      // 每个单位本 tick 只提交这一条意图(api.md §1.3);拿到码只是反馈,不是终裁。
      reportIfBroken(attack(unit.id, enemy.id));
      continue;
    }

    // 2) **占点优先于追远敌**。占领是得分来源,而追一个跑不赢的敌人只是把单位耗在原地——
    //    先把地占下来。这条顺序看起来是策略选择,其实是这份骨架最要紧的一行:
    //    反过来写(先追敌)会导致单位从头追到尾、一个点也没站上。
    const site = claimedTargetOf(claimedTargetId);
    if (site !== null) {
      reportIfBroken(moveTo(unit.id, site.x, site.y));
      continue;
    }

    // 3) 没有点位可抢、但有敌人在视野里:先走近。这一支演示 `moveTo` 的另一种用法。
    if (enemy !== null) {
      reportIfBroken(moveTo(unit.id, enemy.x, enemy.y));
      continue;
    }

    // 4) 既没敌人也没点位:原地待命(不提交意图也是合法的)。
  }
}

/** 敌方的归属值:0..3 里除我以外的那一个。 */
function foeOwnerOf(me: number): number {
  return (me + 1) % 4;
}

/**
 * 把 `getObjectById` 那条联合类型收窄成点位。
 *
 * `Unit` 与 `Site` 没有共同的判别栅(单位是 `type`,点位是 `kind`),所以用 `in` 收窄——
 * 这也是「查回来的 id 不知道是哪种对象」时唯一稳妥的读法。
 */
function siteOf(obj: Unit | Site | null): Site | null {
  return obj !== null && "kind" in obj ? obj : null;
}

/**
 * 这个点位现在值不值得去站。
 *
 * 判据来自快照字段,不是缓存:点位可被占领与易主,所以每一 tick 都要重新读一次。
 */
function isClaimable(site: Site | null, me: number): boolean {
  return site !== null && site.owner !== me;
}

/** 按 id 重新查出点位对象。查不到、或者它已经不是点位,都返回 `null`。 */
function claimedTargetOf(id: number): Site | null {
  if (id < 0) {
    return null;
  }
  return siteOf(getObjectById(id));
}

/**
 * 本 tick 最近的、还值得抢的点位 id;一个都没有时返回 `-1`。
 *
 * 从**自己单位**出发算距离,不是从基地:谁离得近谁去,免得全军跑同一个方向。
 * 资源点优先于基地——资源点换钱,基地换产能,开局前者更急(这只是策略选择,不是规则)。
 */
function nearestClaimableSiteId(mine: readonly Unit[], sites: readonly Site[], me: number): number {
  let anchor = mine[0];
  if (anchor === undefined) {
    return -1;
  }
  let best = -1;
  let bestCost = 0;
  for (let i = 0; i < sites.length; i += 1) {
    const site = sites[i];
    if (site === undefined || !isClaimable(site, me)) {
      continue;
    }
    const cost = getRange(anchor.x, anchor.y, site.x, site.y) + (site.kind === "base" ? 3 : 0);
    if (best === -1 || cost < bestCost) {
      best = site.id;
      bestCost = cost;
    }
  }
  return best;
}

/** 本 tick 离这个单位最近的敌方单位;没有敌人时是 `null`。射程不归这里管。 */
function nearestFoe(unit: Unit, foes: readonly Unit[]): Unit | null {
  let best: Unit | null = null;
  let bestRange = 0;
  for (let i = 0; i < foes.length; i += 1) {
    const foe = foes[i];
    if (foe === undefined) {
      continue;
    }
    const d = getRange(unit.x, unit.y, foe.x, foe.y);
    if (best === null || d < bestRange) {
      best = foe;
      bestRange = d;
    }
  }
  return best;
}

/**
 * 动作返回值怎么读:只有 `isError` / `errCode` 两步,不猜形状(api.md §2.3)。
 *
 * 这份骨架**不处理**这些码:它的目的是演示调用形状,不是演示错误恢复。真实脚本应该在
 * `ERR_NOT_ENOUGH_RESOURCES` 这类码上调整策略(改生产计划),而不是像这里一样忽略。
 */
function reportIfBroken(result: void | ErrResult): void {
  if (!isError(result)) {
    return;
  }
  const code = errCode(result);
  if (code === ERR_INVALID_UNIT) {
    // 单位本 tick 已经没了:下一 tick 它不会出现在快照里,什么都不用补。
    return;
  }
}

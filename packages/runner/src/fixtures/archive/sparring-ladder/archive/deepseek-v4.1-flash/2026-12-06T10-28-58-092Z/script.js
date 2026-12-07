"use strict";
// rules-v2 参赛脚本 v7
//
// 名次口径:存活者整体排在已淘汰者之前(rank积分 3/2/1/0)。实测对手里「活到最后但领土 0」拿
// 2 分,「打到 36 领土却全灭」只拿 1 分。所以第一优先级是**不死**,第二才是领土分:
//   1) runner:一个固定 id 的农民,远离战场躲着。它不采集、不参战,只保证「还有单位」这条淘汰判据。
//   2) 主力:守家 > 打贴身敌人 > 抢占自家附近的点位(中立基地最优先,它既给分又是一条产线)。
//   3) 农民:只站相邻格采集 / 交付(站上基地格会挂起自家产线,站上资源点格不采集)。
//   4) 产线:每个己方基地一单,空着且钱够就下单;先补农民到「按矿数算的目标」,其余全出近战。
//
// 跨 tick 只留数值(id / 计数),快照对象每 tick 重读。地形静态,做有上限的缓存以省 API 预算。
const CARRY_LIMIT = 20;
const COST_WORKER = 4;
const COST_MELEE = 8;
const NBR = [1, 0, -1, 0, 0, 1, 0, -1, 1, 1, 1, -1, -1, 1, -1, -1];
const MEMO_CAP = 2000;
var runnerIds = [];
var terrainMemo = new Map();
function ck(x, y) {
    return (y + 2048) * 8192 + (x + 2048);
}
function isWall(x, y) {
    const k = ck(x, y);
    const v = terrainMemo.get(k);
    if (v !== undefined) {
        return v !== 0;
    }
    const t = getTerrainAt(x, y);
    const flag = t === "plain" ? 0 : 1;
    if (terrainMemo.size >= MEMO_CAP) {
        terrainMemo.clear();
    }
    terrainMemo.set(k, flag);
    return flag !== 0;
}
function cheb(ax, ay, bx, by) {
    const dx = ax > bx ? ax - bx : bx - ax;
    const dy = ay > by ? ay - by : by - ay;
    return dx > dy ? dx : dy;
}
/** 朝 (tx,ty) 走一步。每单位每 tick 只提交这一条意图。 */
function go(u, tx, ty) {
    if (u.x === tx && u.y === ty) {
        return;
    }
    moveTo(u.id, tx, ty);
}
/** 点位四周最合适的空邻格下标(避开墙 / 已占格 / 本 tick 已预订格);没有时 -1。 */
function ringPick(u, s, occ, used) {
    let best = -1;
    let bestD = 0;
    for (let i = 0; i < NBR.length; i += 2) {
        const cx = s.x + NBR[i];
        const cy = s.y + NBR[i + 1];
        const k = ck(cx, cy);
        if (occ.get(k) !== undefined || used.get(k) !== undefined) {
            continue;
        }
        if (isWall(cx, cy)) {
            continue;
        }
        const d = cheb(u.x, u.y, cx, cy);
        if (best < 0 || d < bestD) {
            best = i;
            bestD = d;
        }
    }
    return best;
}
/** 走到点位的一个相邻格(绝不站上点位格本身)。返回是否提交了动作。 */
function goRing(u, s, occ, used) {
    const idx = ringPick(u, s, occ, used);
    if (idx < 0) {
        return false;
    }
    const cx = s.x + NBR[idx];
    const cy = s.y + NBR[idx + 1];
    used.set(ck(cx, cy), 1);
    go(u, cx, cy);
    return true;
}
/** 从点位格上撤到相邻格(单位压在自家出兵格上会挂起产线)。 */
function leaveCell(u, occ, used) {
    for (let i = 0; i < NBR.length; i += 2) {
        const cx = u.x + NBR[i];
        const cy = u.y + NBR[i + 1];
        const k = ck(cx, cy);
        if (occ.get(k) !== undefined || used.get(k) !== undefined) {
            continue;
        }
        if (isWall(cx, cy)) {
            continue;
        }
        used.set(k, 1);
        go(u, cx, cy);
        return true;
    }
    return false;
}
function nearestSite(x, y, list, maxD) {
    let best = null;
    let bestC = 0;
    for (let i = 0; i < list.length; i += 1) {
        const s = list[i];
        if (s === undefined) {
            continue;
        }
        const c = cheb(x, y, s.x, s.y);
        if (c > maxD) {
            continue;
        }
        if (best === null || c < bestC) {
            best = s;
            bestC = c;
        }
    }
    return best;
}
function nearestFoe(x, y, list, maxD) {
    let best = null;
    let bestC = 0;
    for (let i = 0; i < list.length; i += 1) {
        const u = list[i];
        if (u === undefined) {
            continue;
        }
        const c = cheb(x, y, u.x, u.y);
        if (c > maxD) {
            continue;
        }
        if (best === null || c < bestC) {
            best = u;
            bestC = c;
        }
    }
    return best;
}
/** 相邻可打的敌人:先打血最少的(一刀一个农民),同血打最近的。 */
function adjacentFoe(u, foes) {
    let best = null;
    let bestHp = 0;
    let bestD = 0;
    for (let i = 0; i < foes.length; i += 1) {
        const f = foes[i];
        if (f === undefined) {
            continue;
        }
        const d = cheb(u.x, u.y, f.x, f.y);
        if (d > 1) {
            continue;
        }
        if (best === null || f.hp < bestHp || (f.hp === bestHp && d < bestD)) {
            best = f;
            bestHp = f.hp;
            bestD = d;
        }
    }
    return best;
}
/** 让开:挑一个离敌人最远、同时离 `from` 有点距离的邻格(runner 用)。 */
function stepAway(u, from, foes, occ) {
    let bestCx = -1;
    let bestCy = 0;
    let bestScore = -1;
    for (let i = 0; i < NBR.length; i += 2) {
        const cx = u.x + NBR[i];
        const cy = u.y + NBR[i + 1];
        if (occ.get(ck(cx, cy)) !== undefined || isWall(cx, cy)) {
            continue;
        }
        const f = nearestFoe(cx, cy, foes, 4096);
        const dFoe = f === null ? 40 : cheb(cx, cy, f.x, f.y);
        const dFrom = cheb(cx, cy, from.x, from.y);
        const score = dFoe * 4 + (dFrom > 9 ? 9 : dFrom);
        if (score > bestScore) {
            bestScore = score;
            bestCx = cx;
            bestCy = cy;
        }
    }
    if (bestCx < 0) {
        return;
    }
    occ.set(ck(bestCx, bestCy), 1);
    go(u, bestCx, bestCy);
}
/** 逃:挑一个离最近敌人最远的可走邻格;拉不开距离就不动。 */
function fleeStep(u, foes, occ) {
    const near = nearestFoe(u.x, u.y, foes, 4096);
    const curD = near === null ? 999 : cheb(u.x, u.y, near.x, near.y);
    let bestCx = -1;
    let bestCy = 0;
    let bestScore = curD;
    for (let i = 0; i < NBR.length; i += 2) {
        const cx = u.x + NBR[i];
        const cy = u.y + NBR[i + 1];
        if (occ.get(ck(cx, cy)) !== undefined || isWall(cx, cy)) {
            continue;
        }
        const f = nearestFoe(cx, cy, foes, 4096);
        const d = f === null ? 999 : cheb(cx, cy, f.x, f.y);
        if (d > bestScore) {
            bestScore = d;
            bestCx = cx;
            bestCy = cy;
        }
    }
    if (bestCx < 0) {
        return;
    }
    occ.set(ck(bestCx, bestCy), 1);
    go(u, bestCx, bestCy);
}
/**
 * 选一个要去占的点位下标:只取离 `anchor` `reach` 以内、本 tick 还没被认领的。
 * 中立基地减权重(4 分 + 一条产线),已有本方进度的优先续上,已属敌人的更贵。
 */
function pickClaim(u, list, taken, anchor, me, reach) {
    let best = -1;
    let bestScore = 0;
    for (let i = 0; i < list.length; i += 1) {
        const s = list[i];
        if (s === undefined || taken.get(i) !== undefined) {
            continue;
        }
        if (anchor !== null && cheb(anchor.x, anchor.y, s.x, s.y) > reach) {
            continue;
        }
        let sc = cheb(u.x, u.y, s.x, s.y);
        if (s.kind === "base") {
            sc -= 6;
        }
        if (s.progressOwner === me && s.progress > 0) {
            sc -= 5 + s.progress;
        }
        if (s.owner !== -1) {
            sc += 5;
        }
        if (best < 0 || sc < bestScore) {
            best = i;
            bestScore = sc;
        }
    }
    return best;
}
function loop() {
    const me = getMyIndex();
    const players = getObjectsByType("player");
    const self = players[me];
    if (self !== undefined && !self.alive) {
        return;
    }
    let budget = self === undefined ? 0 : self.resources;
    const allUnits = getObjectsByType("unit");
    const sites = getObjectsByType("site");
    const occ = new Map();
    const used = new Map();
    const myUnits = [];
    const foes = [];
    for (let i = 0; i < allUnits.length; i += 1) {
        const u = allUnits[i];
        if (u === undefined) {
            continue;
        }
        occ.set(ck(u.x, u.y), 1);
        if (u.owner === me) {
            myUnits.push(u);
        }
        else {
            foes.push(u);
        }
    }
    const mines = [];
    const bases = [];
    const claims = [];
    for (let i = 0; i < sites.length; i += 1) {
        const s = sites[i];
        if (s === undefined) {
            continue;
        }
        if (s.owner === me) {
            if (s.kind === "resource") {
                const rem = s.remaining;
                if (rem === undefined || rem > 0) {
                    mines.push(s);
                }
            }
            else {
                bases.push(s);
            }
        }
        else {
            claims.push(s);
        }
    }
    // 家 = 离我方单位重心最近的己方基地;没有基地时退化成玩家位置未知,用 null。
    let home = null;
    if (bases.length > 0) {
        let cx = 0;
        let cy = 0;
        for (let i = 0; i < myUnits.length; i += 1) {
            const u = myUnits[i];
            if (u !== undefined) {
                cx += u.x;
                cy += u.y;
            }
        }
        if (myUnits.length > 0) {
            cx = Math.floor(cx / myUnits.length);
            cy = Math.floor(cy / myUnits.length);
        }
        home = nearestSite(cx, cy, bases, 4096);
    }
    // 自家基地被敌方推的进度:最紧急的防守信号。
    let hotHome = null;
    for (let i = 0; i < bases.length; i += 1) {
        const b = bases[i];
        if (b === undefined) {
            continue;
        }
        if (b.progressOwner !== -1 && b.progressOwner !== me && b.progress > 0) {
            hotHome = b;
            break;
        }
    }
    const myWorkers = [];
    const mySoldiers = [];
    for (let i = 0; i < myUnits.length; i += 1) {
        const u = myUnits[i];
        if (u === undefined) {
            continue;
        }
        if (u.type === "worker") {
            myWorkers.push(u);
        }
        else {
            mySoldiers.push(u);
        }
    }
    // ---- 产能:每基地一单,队列空且钱够就下 ----
    let workerTarget = mines.length * 2;
    if (workerTarget < 4) {
        workerTarget = 4;
    }
    if (workerTarget > 10) {
        workerTarget = 10;
    }
    if (mines.length === 0 || bases.length === 0) {
        workerTarget = 0;
    }
    let workerCount = myWorkers.length;
    for (let i = 0; i < bases.length; i += 1) {
        const b = bases[i];
        if (b === undefined || b.producing !== null) {
            continue;
        }
        const wantWorker = workerCount < workerTarget;
        const unitType = wantWorker ? "worker" : "melee";
        const cost = wantWorker ? COST_WORKER : COST_MELEE;
        if (budget < cost) {
            continue;
        }
        const r = spawnUnit(b.id, unitType);
        if (isError(r)) {
            continue;
        }
        budget -= cost;
        if (wantWorker) {
            workerCount += 1;
        }
    }
    const takenW = new Map();
    // ---- runner:逃离战场的那几个农民(只存 id)。死了就本 tick 重认。 ----
    const alive = [];
    for (let i = 0; i < runnerIds.length; i += 1) {
        const rid = runnerIds[i];
        if (rid === undefined) {
            continue;
        }
        for (let j = 0; j < myWorkers.length; j += 1) {
            const w = myWorkers[j];
            if (w !== undefined && w.id === rid) {
                alive.push(rid);
                break;
            }
        }
    }
    runnerIds = alive;
    let desiredRunners = 0;
    if (myWorkers.length >= 6) {
        desiredRunners = 2;
    }
    else if (myWorkers.length >= 3) {
        desiredRunners = 1;
    }
    if (bases.length === 0 && myWorkers.length > 0) {
        desiredRunners = myWorkers.length; // 家丢了:没有经济可言,全体自保。
    }
    if (desiredRunners > 3) {
        desiredRunners = 3;
    }
    while (runnerIds.length < desiredRunners && runnerIds.length < myWorkers.length) {
        let pickId = -1;
        for (let j = 0; j < myWorkers.length; j += 1) {
            const w = myWorkers[j];
            if (w === undefined) {
                continue;
            }
            let isRunner = false;
            for (let k = 0; k < runnerIds.length; k += 1) {
                if (runnerIds[k] === w.id) {
                    isRunner = true;
                    break;
                }
            }
            if (!isRunner && w.id > pickId) {
                pickId = w.id;
            }
        }
        if (pickId < 0) {
            break;
        }
        runnerIds.push(pickId);
    }
    // ---- 农民:runner 躲,其余采集 / 交付 ----
    for (let i = 0; i < myWorkers.length; i += 1) {
        const u = myWorkers[i];
        if (u === undefined) {
            continue;
        }
        let isRunner = false;
        for (let k = 0; k < runnerIds.length; k += 1) {
            if (runnerIds[k] === u.id) {
                isRunner = true;
                break;
            }
        }
        if (isRunner) {
            // runner:不采集、不参战,只负责守住「还有单位」这条淘汰判据。
            const onSite = nearestSite(u.x, u.y, sites, 0);
            if (onSite !== null) {
                leaveCell(u, occ, used);
                continue;
            }
            const threat = nearestFoe(u.x, u.y, foes, 12);
            if (threat !== null) {
                fleeStep(u, foes, occ);
                continue;
            }
            if (home !== null && cheb(u.x, u.y, home.x, home.y) < 9) {
                stepAway(u, home, foes, occ);
            }
            continue;
        }
        const mine = nearestSite(u.x, u.y, mines, 4096);
        const foeNear = nearestFoe(u.x, u.y, foes, 3);
        const wantDrop = u.carrying >= CARRY_LIMIT || (u.carrying > 0 && (mine === null || bases.length === 0));
        if (wantDrop) {
            const depot = nearestSite(u.x, u.y, bases, 4096);
            if (depot !== null) {
                const d = cheb(u.x, u.y, depot.x, depot.y);
                if (d === 1) {
                    transfer(u.id);
                    continue;
                }
                if (d === 0) {
                    if (!leaveCell(u, occ, used) && !goRing(u, depot, occ, used)) {
                        // 无路可走:本 tick 原地。
                    }
                    continue;
                }
                if (foeNear !== null && d > 3) {
                    fleeStep(u, foes, occ);
                    continue;
                }
                if (goRing(u, depot, occ, used)) {
                    continue;
                }
                go(u, depot.x, depot.y);
                continue;
            }
        }
        if (mine !== null) {
            const d = cheb(u.x, u.y, mine.x, mine.y);
            if (d === 1) {
                harvest(u.id, mine.id);
                continue;
            }
            if (d === 0) {
                leaveCell(u, occ, used);
                continue;
            }
            if (foeNear !== null && d > 3) {
                fleeStep(u, foes, occ);
                continue;
            }
            if (goRing(u, mine, occ, used)) {
                continue;
            }
            go(u, mine.x, mine.y);
            continue;
        }
        // 没有己方矿:跟着士兵一起占点,至少保住领土分。
        const idx = pickClaim(u, claims, takenW, home, me, 10);
        if (idx >= 0) {
            const s = claims[idx];
            if (s !== undefined) {
                takenW.set(idx, 1);
                go(u, s.x, s.y);
            }
        }
    }
    // ---- 士兵:守家 > 打贴身 > 抢占点 > 压向敌基地 ----
    const taken = new Map();
    for (let i = 0; i < mySoldiers.length; i += 1) {
        const u = mySoldiers[i];
        if (u === undefined) {
            continue;
        }
        // 压在自家出兵格上会挂起产线,先让开。
        let onOwnBase = false;
        for (let j = 0; j < bases.length; j += 1) {
            const b = bases[j];
            if (b !== undefined && b.x === u.x && b.y === u.y) {
                onOwnBase = true;
                break;
            }
        }
        if (onOwnBase) {
            leaveCell(u, occ, used);
            continue;
        }
        const adj = adjacentFoe(u, foes);
        if (adj !== null) {
            attack(u.id, adj.id);
            continue;
        }
        if (hotHome !== null) {
            if (cheb(u.x, u.y, hotHome.x, hotHome.y) > 0) {
                go(u, hotHome.x, hotHome.y);
            }
            continue;
        }
        if (home !== null) {
            const threat = nearestFoe(home.x, home.y, foes, 6);
            if (threat !== null) {
                if (cheb(u.x, u.y, threat.x, threat.y) > 1) {
                    go(u, threat.x, threat.y);
                }
                continue;
            }
        }
        const idx = pickClaim(u, claims, taken, home, me, 10);
        if (idx >= 0) {
            const s = claims[idx];
            if (s !== undefined) {
                taken.set(idx, 1);
                if (u.x !== s.x || u.y !== s.y) {
                    go(u, s.x, s.y);
                }
                continue;
            }
        }
        // 不外派:附近没有可占的点就守家(远征的兵回不来,家也丢了)。
        if (home !== null && cheb(u.x, u.y, home.x, home.y) > 3) {
            if (!goRing(u, home, occ, used)) {
                go(u, home.x, home.y);
            }
        }
    }
}

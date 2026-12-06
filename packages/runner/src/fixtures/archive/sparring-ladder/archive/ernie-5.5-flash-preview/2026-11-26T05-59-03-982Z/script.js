"use strict";
// rules-v2 参赛脚本 v6(终稿候选)
// 经济:4 农民采矿 + 交付;产能:每条空产线一单,先补农民再全爆近战。
// 军事:全军(留 2 名守家)为一个团,集体 moveTo 最近的非己方点位,站上去被动占领;
//       敌人贴脸就打,敌人靠近基地则全军回防。
// 约束:跨 tick 只存数值;对象每 tick 重查;每单位每 tick 一条意图;绝不堵自家基地格。
var ME = getMyIndex();
function cheb(ax, ay, bx, by) {
    let dx = ax - bx;
    let dy = ay - by;
    if (dx < 0) {
        dx = -dx;
    }
    if (dy < 0) {
        dy = -dy;
    }
    return dx > dy ? dx : dy;
}
function foeOwner(o) {
    return o >= 0 && o !== ME;
}
// 基地旁一个可站立格(绝不用基地格本身,否则堵死产线)。
function adjTile(x, y) {
    for (let i = 0; i < 8; i += 1) {
        let tx = x;
        let ty = y;
        if (i === 0) {
            tx = x + 1;
        }
        else if (i === 1) {
            tx = x - 1;
        }
        else if (i === 2) {
            ty = y + 1;
        }
        else if (i === 3) {
            ty = y - 1;
        }
        else if (i === 4) {
            tx = x + 1;
            ty = y + 1;
        }
        else if (i === 5) {
            tx = x - 1;
            ty = y + 1;
        }
        else if (i === 6) {
            tx = x + 1;
            ty = y - 1;
        }
        else {
            tx = x - 1;
            ty = y - 1;
        }
        if (getTerrainAt(tx, ty) === "plain") {
            return { x: tx, y: ty };
        }
    }
    return { x: x, y: y };
}
function loop() {
    const players = getObjectsByType("player");
    const meP = players[ME];
    if (meP === undefined || !meP.alive) {
        return;
    }
    const units = getObjectsByType("unit", { owner: ME });
    const sites = getObjectsByType("site");
    const allUnits = getObjectsByType("unit");
    let bX = -1;
    let bY = -1;
    let bD = 1000000;
    let rX = -1;
    let rY = -1;
    let rD = 1000000;
    let rId = -1;
    for (let i = 0; i < sites.length; i += 1) {
        const s = sites[i];
        if (s === undefined || s.owner !== ME) {
            continue;
        }
        const dd = cheb(0, 0, s.x, s.y);
        if (s.kind === "base") {
            if (dd < bD) {
                bD = dd;
                bX = s.x;
                bY = s.y;
            }
        }
        else if (dd < rD) {
            rD = dd;
            rX = s.x;
            rY = s.y;
            rId = s.id;
        }
    }
    if (bX < 0) {
        return;
    }
    if (rId < 0) {
        rX = bX;
        rY = bY;
    }
    let nWorkers = 0;
    let nSold = 0;
    for (let i = 0; i < units.length; i += 1) {
        const u = units[i];
        if (u === undefined) {
            continue;
        }
        if (u.type === "worker") {
            nWorkers += 1;
        }
        else {
            nSold += 1;
        }
    }
    // 生产
    const res = meP.resources;
    for (let i = 0; i < sites.length; i += 1) {
        const b = sites[i];
        if (b === undefined || b.kind !== "base" || b.owner !== ME) {
            continue;
        }
        if (b.producing !== null) {
            continue;
        }
        if (nWorkers < 4 && res >= 4) {
            spawnUnit(b.id, "worker");
        }
        else if (res >= 8) {
            spawnUnit(b.id, "melee");
        }
        else if (nWorkers < 6 && res >= 4) {
            spawnUnit(b.id, "worker");
        }
    }
    // 敌方最近单位(相对基地)
    let eX = -1;
    let eY = -1;
    let eD = 1000000;
    for (let i = 0; i < allUnits.length; i += 1) {
        const f = allUnits[i];
        if (f === undefined || !foeOwner(f.owner)) {
            continue;
        }
        const dd = cheb(bX, bY, f.x, f.y);
        if (dd < eD) {
            eD = dd;
            eX = f.x;
            eY = f.y;
        }
    }
    // 抢点目标:最近的非己方点位(资源点优先)
    let tX = -1;
    let tY = -1;
    let tD = 1000000;
    for (let i = 0; i < sites.length; i += 1) {
        const s = sites[i];
        if (s === undefined || s.owner === ME) {
            continue;
        }
        const dd = cheb(bX, bY, s.x, s.y) + (s.kind === "base" ? 3 : 0);
        if (dd < tD) {
            tD = dd;
            tX = s.x;
            tY = s.y;
        }
    }
    const guard = adjTile(bX, bY);
    const alarm = eD <= 7;
    for (let i = 0; i < units.length; i += 1) {
        const u = units[i];
        if (u === undefined) {
            continue;
        }
        if (u.type === "worker") {
            workerAct(u, sites, bX, bY, rX, rY, rId);
            continue;
        }
        // 1) 贴身敌人:打
        let nearId = -1;
        let nearX = 0;
        let nearY = 0;
        let nearD = 1000000;
        for (let j = 0; j < allUnits.length; j += 1) {
            const f = allUnits[j];
            if (f === undefined || !foeOwner(f.owner)) {
                continue;
            }
            const dd = cheb(u.x, u.y, f.x, f.y);
            if (dd < nearD) {
                nearD = dd;
                nearId = f.id;
                nearX = f.x;
                nearY = f.y;
            }
        }
        if (nearId >= 0 && nearD <= 1) {
            attack(u.id, nearId);
            continue;
        }
        // 2) 警报:回防基地
        if (alarm) {
            if (nearId >= 0 && nearD <= 4) {
                moveTo(u.id, nearX, nearY);
            }
            else if (cheb(u.x, u.y, guard.x, guard.y) > 0) {
                moveTo(u.id, guard.x, guard.y);
            }
            continue;
        }
        // 3) 守家 2 名
        if (nSold >= 6 && i >= nSold - 2) {
            if (cheb(u.x, u.y, guard.x, guard.y) > 0) {
                moveTo(u.id, guard.x, guard.y);
            }
            continue;
        }
        // 4) 集体抢点:站上目标格即停(被动占领)
        if (tX >= 0) {
            if (cheb(u.x, u.y, tX, tY) > 0) {
                moveTo(u.id, tX, tY);
            }
            continue;
        }
        if (cheb(u.x, u.y, guard.x, guard.y) > 0) {
            moveTo(u.id, guard.x, guard.y);
        }
    }
}
function workerAct(u, sites, bX, bY, rX, rY, rId) {
    if (u.carrying >= 20) {
        if (cheb(u.x, u.y, bX, bY) <= 1) {
            transfer(u.id);
        }
        else {
            moveTo(u.id, bX, bY);
        }
        return;
    }
    if (rId >= 0) {
        if (cheb(u.x, u.y, rX, rY) <= 1) {
            harvest(u.id, rId);
        }
        else {
            moveTo(u.id, rX, rY);
        }
        return;
    }
    let tx = bX;
    let ty = bY;
    let td = 1000000;
    for (let i = 0; i < sites.length; i += 1) {
        const s = sites[i];
        if (s === undefined || s.kind !== "resource" || s.owner === ME) {
            continue;
        }
        const dd = cheb(u.x, u.y, s.x, s.y);
        if (dd < td) {
            td = dd;
            tx = s.x;
            ty = s.y;
        }
    }
    if (cheb(u.x, u.y, tx, ty) > 0) {
        moveTo(u.id, tx, ty);
    }
}

"use strict";
(() => {
  // packages/engine/src/pathfinding/find-path.ts
  var ee = 2;
  var ne = 2;
  var re = [
    [0, -1],
    [1, -1],
    [1, 0],
    [1, 1],
    [0, 1],
    [-1, 1],
    [-1, 0],
    [-1, -1]
  ];
  var w = (e, n, r) => n * r + e;
  var B = (e, n, r, t) => {
    if (r < 0 || t < 0 || r >= n || t >= n) {
      return false;
    }
    return e[t]?.[r] !== true;
  };
  var C = (e, n) => ne * Math.max(Math.abs(e.x - n.x), Math.abs(e.y - n.y));
  var G = (e, n, r) => r[e] < r[n] || r[e] === r[n] && e < n;
  var H = (e, n, r) => {
    e.push(n);
    let t = e.length - 1;
    while (t > 0) {
      const o = t - 1 >> 1;
      if (!G(e[t], e[o], r)) {
        break;
      }
      [e[t], e[o]] = [e[o], e[t]];
      t = o;
    }
  };
  var te = (e, n) => {
    if (e.length === 0) {
      return void 0;
    }
    const r = e[0];
    const t = e.pop();
    if (e.length > 0) {
      e[0] = t;
      let o = 0;
      for (; ; ) {
        const a = o * 2 + 1;
        const u = a + 1;
        let s = o;
        if (a < e.length && G(e[a], e[s], n)) {
          s = a;
        }
        if (u < e.length && G(e[u], e[s], n)) {
          s = u;
        }
        if (s === o) {
          break;
        }
        [e[o], e[s]] = [e[s], e[o]];
        o = s;
      }
    }
    return r;
  };
  var M = (e, n, r, t) => {
    if (!B(e, n, t.x, t.y)) {
      return null;
    }
    if (r.x === t.x && r.y === t.y) {
      return [{ x: r.x, y: r.y }];
    }
    const o = n * n;
    const a = new Int32Array(o).fill(-1);
    const u = new Int32Array(o).fill(-1);
    const s = new Int32Array(o).fill(-1);
    const S = new Uint8Array(o);
    const x = w(r.x, r.y, n);
    const P = w(t.x, t.y, n);
    a[x] = 0;
    u[x] = C(r, t);
    const V = [];
    H(V, x, u);
    while (true) {
      const y = te(V, u);
      if (y === void 0) {
        return null;
      }
      if (y === P) {
        break;
      }
      if (S[y] === 1) {
        continue;
      }
      S[y] = 1;
      const X = y % n;
      const Z = Math.floor(y / n);
      for (const [$, z] of re) {
        const U = X + $;
        const D = Z + z;
        if (!B(e, n, U, D)) {
          continue;
        }
        const E = w(U, D, n);
        if (S[E] === 1) {
          continue;
        }
        const k = a[y] + ee;
        if (a[E] === -1 || k < a[E]) {
          a[E] = k;
          s[E] = y;
          u[E] = k + C({ x: U, y: D }, t);
          H(V, E, u);
        }
      }
    }
    const h = [];
    let N = P;
    while (N !== -1) {
      h.push({ x: N % n, y: Math.floor(N / n) });
      N = s[N];
    }
    return h.reverse();
  };

  // packages/engine/src/world/state.ts
  var oe = ["worker", "melee", "ranged", "cavalry"];
  var F = (e) => oe.includes(e);

  // packages/engine/src/processor/intent-verdicts.ts
  var W = [
    "ERR_NOT_ENOUGH_RESOURCES",
    "ERR_INVALID_UNIT",
    "ERR_NOT_OWNER",
    "ERR_OUT_OF_RANGE",
    "ERR_INVALID_TARGET",
    "ERR_INVALID_SITE",
    "ERR_BAD_ARGS"
  ];
  var I = { ok: true };
  var ae = { ok: false, code: null };
  var i = (e) => ({ ok: false, code: e });
  var m = (e, n) => e.units.find((r) => r.id === n);
  var j = (e, n) => e.sites.find((r) => r.id === n);
  var ie = (e, n) => e.players.find((r) => r.index === n);
  var Re = (e, n) => e.statsOf(n).cost;
  var L = (e, n) => Math.max(Math.abs(e.x - n.x), Math.abs(e.y - n.y));
  var de = (e) => e.type === "worker";
  var le = (e, n, r) => n >= 0 && r >= 0 && n < e.size && r < e.size;
  var se = (e, n, r) => e.terrain[r]?.[n] === true;
  var ue = (e, n) => {
    if (n.kind === "moveTo") {
      return { x: n.x, y: n.y };
    }
    if (n.dx === 0 && n.dy === 0) {
      return null;
    }
    return { x: e.x + n.dx, y: e.y + n.dy };
  };
  var ye = (e, n, r, t) => {
    const o = t.statsOf(r.type).range;
    for (const a of e.sites) {
      if (a.kind !== "resource" || a.owner !== n) {
        continue;
      }
      if ((a.remaining ?? 0) <= 0) {
        continue;
      }
      if (L(r, a) <= o) {
        return a;
      }
    }
    return void 0;
  };
  var _e = (e, n, r, t) => {
    const o = t.statsOf(r.type).range;
    for (const a of e.sites) {
      if (a.kind !== "base" || a.owner !== n) {
        continue;
      }
      if (L(r, a) <= o) {
        return a;
      }
    }
    return void 0;
  };
  var g = (e, n, r) => {
    const t = m(e, r.unitId);
    if (t === void 0) {
      return i("ERR_INVALID_UNIT");
    }
    if (t.owner !== n) {
      return i("ERR_NOT_OWNER");
    }
    if (r.kind === "move" && (Math.abs(r.dx) > 1 || Math.abs(r.dy) > 1)) {
      return i("ERR_BAD_ARGS");
    }
    const o = ue(t, r);
    if (o === null) {
      return i("ERR_BAD_ARGS");
    }
    if (!le(e, o.x, o.y) || se(e, o.x, o.y)) {
      return i("ERR_INVALID_TARGET");
    }
    return I;
  };
  var K = (e, n, r, t) => {
    const o = m(e, t.unitId);
    if (o === void 0) {
      return i("ERR_INVALID_UNIT");
    }
    if (o.owner !== n) {
      return i("ERR_NOT_OWNER");
    }
    if (r !== null && r.statsOf(o.type).damage <= 0) {
      return i("ERR_INVALID_TARGET");
    }
    if (j(e, t.targetId) !== void 0) {
      return i("ERR_INVALID_TARGET");
    }
    const a = m(e, t.targetId);
    if (a === void 0) {
      return i("ERR_INVALID_UNIT");
    }
    if (a.owner === n) {
      return i("ERR_INVALID_TARGET");
    }
    if (r !== null && L(o, a) > r.statsOf(o.type).range) {
      return i("ERR_OUT_OF_RANGE");
    }
    return I;
  };
  var Y = (e, n, r, t) => {
    const o = m(e, t.unitId);
    if (o === void 0) {
      return i("ERR_INVALID_UNIT");
    }
    if (o.owner !== n) {
      return i("ERR_NOT_OWNER");
    }
    if (!de(o)) {
      return i("ERR_INVALID_UNIT");
    }
    if (r !== null && o.carrying >= r.raw.carryLimit) {
      return i("ERR_INVALID_TARGET");
    }
    if (r === null) {
      return I;
    }
    if (ye(e, n, o, r) === void 0) {
      return i("ERR_INVALID_SITE");
    }
    return I;
  };
  var q = (e, n, r, t) => {
    const o = m(e, t.unitId);
    if (o === void 0) {
      return i("ERR_INVALID_UNIT");
    }
    if (o.owner !== n) {
      return i("ERR_NOT_OWNER");
    }
    if (o.carrying <= 0) {
      return i("ERR_INVALID_TARGET");
    }
    if (r !== null && _e(e, n, o, r) === void 0) {
      return i("ERR_INVALID_SITE");
    }
    return I;
  };
  var J = (e, n, r, t) => {
    const o = j(e, t.baseId);
    if (o === void 0) {
      return i("ERR_INVALID_SITE");
    }
    if (o.kind !== "base") {
      return i("ERR_INVALID_SITE");
    }
    if (o.owner !== n) {
      return i("ERR_NOT_OWNER");
    }
    const a = ie(e, n);
    if (a === void 0) {
      return i("ERR_INVALID_SITE");
    }
    if (r !== null && a.resources < Re(r, t.unitType)) {
      return i("ERR_NOT_ENOUGH_RESOURCES");
    }
    if (o.producing !== null) {
      return ae;
    }
    return I;
  };

  // packages/engine/src/sandbox-runtime/index.ts
  var R = globalThis;
  var Q = R["__setSnapshot"];
  var c = Q?.seat ?? 0;
  var v = Q?.ruleset;
  var f = v === void 0 ? null : { raw: v, statsOf: (e) => v[e] };
  var d = null;
  var A = null;
  var O = [];
  var l = 0;
  var _ = {
    move: 0,
    moveTo: 0,
    attack: 0,
    harvest: 0,
    transfer: 0,
    spawnUnit: 0
  };
  var b = {
    move: {
      ERR_NOT_ENOUGH_RESOURCES: 0,
      ERR_INVALID_UNIT: 0,
      ERR_NOT_OWNER: 0,
      ERR_OUT_OF_RANGE: 0,
      ERR_INVALID_TARGET: 0,
      ERR_INVALID_SITE: 0,
      ERR_BAD_ARGS: 0
    },
    moveTo: {
      ERR_NOT_ENOUGH_RESOURCES: 0,
      ERR_INVALID_UNIT: 0,
      ERR_NOT_OWNER: 0,
      ERR_OUT_OF_RANGE: 0,
      ERR_INVALID_TARGET: 0,
      ERR_INVALID_SITE: 0,
      ERR_BAD_ARGS: 0
    },
    attack: {
      ERR_NOT_ENOUGH_RESOURCES: 0,
      ERR_INVALID_UNIT: 0,
      ERR_NOT_OWNER: 0,
      ERR_OUT_OF_RANGE: 0,
      ERR_INVALID_TARGET: 0,
      ERR_INVALID_SITE: 0,
      ERR_BAD_ARGS: 0
    },
    harvest: {
      ERR_NOT_ENOUGH_RESOURCES: 0,
      ERR_INVALID_UNIT: 0,
      ERR_NOT_OWNER: 0,
      ERR_OUT_OF_RANGE: 0,
      ERR_INVALID_TARGET: 0,
      ERR_INVALID_SITE: 0,
      ERR_BAD_ARGS: 0
    },
    transfer: {
      ERR_NOT_ENOUGH_RESOURCES: 0,
      ERR_INVALID_UNIT: 0,
      ERR_NOT_OWNER: 0,
      ERR_OUT_OF_RANGE: 0,
      ERR_INVALID_TARGET: 0,
      ERR_INVALID_SITE: 0,
      ERR_BAD_ARGS: 0
    },
    spawnUnit: {
      ERR_NOT_ENOUGH_RESOURCES: 0,
      ERR_INVALID_UNIT: 0,
      ERR_NOT_OWNER: 0,
      ERR_OUT_OF_RANGE: 0,
      ERR_INVALID_TARGET: 0,
      ERR_INVALID_SITE: 0,
      ERR_BAD_ARGS: 0
    }
  };
  var Ee = { tick: -1, size: 0, terrain: [], players: [], units: [], sites: [] };
  var T = () => d ?? Ee;
  R["__setSnapshot"] = (e, n) => {
    d = e;
    A = n ?? null;
    O = [];
    l = 0;
    _ = { move: 0, moveTo: 0, attack: 0, harvest: 0, transfer: 0, spawnUnit: 0 };
    b = {
      move: {
        ERR_NOT_ENOUGH_RESOURCES: 0,
        ERR_INVALID_UNIT: 0,
        ERR_NOT_OWNER: 0,
        ERR_OUT_OF_RANGE: 0,
        ERR_INVALID_TARGET: 0,
        ERR_INVALID_SITE: 0,
        ERR_BAD_ARGS: 0
      },
      moveTo: {
        ERR_NOT_ENOUGH_RESOURCES: 0,
        ERR_INVALID_UNIT: 0,
        ERR_NOT_OWNER: 0,
        ERR_OUT_OF_RANGE: 0,
        ERR_INVALID_TARGET: 0,
        ERR_INVALID_SITE: 0,
        ERR_BAD_ARGS: 0
      },
      attack: {
        ERR_NOT_ENOUGH_RESOURCES: 0,
        ERR_INVALID_UNIT: 0,
        ERR_NOT_OWNER: 0,
        ERR_OUT_OF_RANGE: 0,
        ERR_INVALID_TARGET: 0,
        ERR_INVALID_SITE: 0,
        ERR_BAD_ARGS: 0
      },
      harvest: {
        ERR_NOT_ENOUGH_RESOURCES: 0,
        ERR_INVALID_UNIT: 0,
        ERR_NOT_OWNER: 0,
        ERR_OUT_OF_RANGE: 0,
        ERR_INVALID_TARGET: 0,
        ERR_INVALID_SITE: 0,
        ERR_BAD_ARGS: 0
      },
      transfer: {
        ERR_NOT_ENOUGH_RESOURCES: 0,
        ERR_INVALID_UNIT: 0,
        ERR_NOT_OWNER: 0,
        ERR_OUT_OF_RANGE: 0,
        ERR_INVALID_TARGET: 0,
        ERR_INVALID_SITE: 0,
        ERR_BAD_ARGS: 0
      },
      spawnUnit: {
        ERR_NOT_ENOUGH_RESOURCES: 0,
        ERR_INVALID_UNIT: 0,
        ERR_NOT_OWNER: 0,
        ERR_OUT_OF_RANGE: 0,
        ERR_INVALID_TARGET: 0,
        ERR_INVALID_SITE: 0,
        ERR_BAD_ARGS: 0
      }
    };
  };
  R["__drainIntents"] = () => {
    const e = O;
    O = [];
    return { intents: e, apiCalls: l, actionFacts: { calls: _, errors: b } };
  };
  R.getTick = () => {
    l += 1;
    return d === null ? -1 : d.tick;
  };
  R.getObjectById = (e) => {
    l += 1;
    if (d === null) {
      return null;
    }
    const n = d.units.find((r) => r.id === e);
    if (n !== void 0) {
      return n;
    }
    return d.sites.find((r) => r.id === e) ?? null;
  };
  R.getObjectsByType = (e, n) => {
    l += 1;
    if (d === null) {
      return [];
    }
    if (e === "unit") {
      return d.units.filter(
        (r) => (n?.owner === void 0 || r.owner === n.owner) && (n?.type === void 0 || r.type === n.type)
      );
    }
    if (e === "site") {
      return d.sites.filter(
        (r) => (n?.owner === void 0 || r.owner === n.owner) && (n?.kind === void 0 || r.kind === n.kind)
      );
    }
    if (e === "player") {
      const r = d.players.filter(
        (t) => n?.owner === void 0 || t.index === n.owner
      );
      return r;
    }
    return [];
  };
  R.getRange = (e, n, r, t) => {
    l += 1;
    return Math.max(Math.abs(e - r), Math.abs(n - t));
  };
  R.getLastTickTruncated = () => {
    l += 1;
    return A !== null && A.truncated;
  };
  R.getLastTickEventBudget = () => {
    l += 1;
    const e = A?.events;
    return e === void 0 ? null : { used: e.used, limit: e.limit };
  };
  R.getTerrainAt = (e, n) => {
    l += 1;
    if (d === null || e < 0 || n < 0 || e >= d.size || n >= d.size) {
      return "out";
    }
    return d.terrain[n]?.[e] === true ? "wall" : "plain";
  };
  R.findPath = (e, n, r, t) => {
    l += 1;
    if (d === null) {
      return null;
    }
    return M(d.terrain, d.size, { x: e, y: n }, { x: r, y: t });
  };
  var p = (e, n) => {
    O.push(n);
    if (e.ok || e.code === null) {
      return void 0;
    }
    b[n.kind][e.code] += 1;
    return { code: e.code };
  };
  R.move = (e, n, r) => {
    l += 1;
    _.move += 1;
    const t = { kind: "move", unitId: e, dx: n, dy: r };
    return p(g(T(), c, t), t);
  };
  R.moveTo = (e, n, r) => {
    l += 1;
    _.moveTo += 1;
    const t = { kind: "moveTo", unitId: e, x: n, y: r };
    return p(g(T(), c, t), t);
  };
  R.attack = (e, n) => {
    l += 1;
    _.attack += 1;
    const r = { kind: "attack", unitId: e, targetId: n };
    return p(K(T(), c, f, r), r);
  };
  R.harvest = (e, n) => {
    l += 1;
    _.harvest += 1;
    const r = { kind: "harvest", unitId: e, siteId: n };
    return p(Y(T(), c, f, r), r);
  };
  R.transfer = (e) => {
    l += 1;
    _.transfer += 1;
    const n = { kind: "transfer", unitId: e };
    return p(q(T(), c, f, n), n);
  };
  R.spawnUnit = (e, n) => {
    l += 1;
    _.spawnUnit += 1;
    if (!F(n)) {
      b.spawnUnit.ERR_BAD_ARGS += 1;
      return { code: "ERR_BAD_ARGS" };
    }
    const r = { kind: "spawnUnit", baseId: e, unitType: n };
    return p(J(T(), c, f, r), r);
  };
  R.getMyIndex = () => c;
  R.isError = (e) => e !== null && typeof e === "object";
  R.errCode = (e) => e.code;
  for (const e of W) {
    R[e] = e;
  }
})();

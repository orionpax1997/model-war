"use strict";
(() => {
  // packages/engine/src/pathfinding/find-path.ts
  var ee = 2;
  var ne = 2;
  var te = [
    [0, -1],
    [1, -1],
    [1, 0],
    [1, 1],
    [0, 1],
    [-1, 1],
    [-1, 0],
    [-1, -1]
  ];
  var w = (e, n, t) => n * t + e;
  var B = (e, n, t, r) => {
    if (t < 0 || r < 0 || t >= n || r >= n) {
      return false;
    }
    return e[r]?.[t] !== true;
  };
  var C = (e, n) => ne * Math.max(Math.abs(e.x - n.x), Math.abs(e.y - n.y));
  var G = (e, n, t) => t[e] < t[n] || t[e] === t[n] && e < n;
  var H = (e, n, t) => {
    e.push(n);
    let r = e.length - 1;
    while (r > 0) {
      const o = r - 1 >> 1;
      if (!G(e[r], e[o], t)) {
        break;
      }
      [e[r], e[o]] = [e[o], e[r]];
      r = o;
    }
  };
  var re = (e, n) => {
    if (e.length === 0) {
      return void 0;
    }
    const t = e[0];
    const r = e.pop();
    if (e.length > 0) {
      e[0] = r;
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
    return t;
  };
  var M = (e, n, t, r) => {
    if (!B(e, n, r.x, r.y)) {
      return null;
    }
    if (t.x === r.x && t.y === r.y) {
      return [{ x: t.x, y: t.y }];
    }
    const o = n * n;
    const a = new Int32Array(o).fill(-1);
    const u = new Int32Array(o).fill(-1);
    const s = new Int32Array(o).fill(-1);
    const S = new Uint8Array(o);
    const x = w(t.x, t.y, n);
    const P = w(r.x, r.y, n);
    a[x] = 0;
    u[x] = C(t, r);
    const V = [];
    H(V, x, u);
    while (true) {
      const y = re(V, u);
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
      for (const [$, z] of te) {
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
          u[E] = k + C({ x: U, y: D }, r);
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
  var m = (e, n) => e.units.find((t) => t.id === n);
  var j = (e, n) => e.sites.find((t) => t.id === n);
  var ie = (e, n) => e.players.find((t) => t.index === n);
  var Re = (e, n) => e.statsOf(n).cost;
  var L = (e, n) => Math.max(Math.abs(e.x - n.x), Math.abs(e.y - n.y));
  var de = (e) => e.type === "worker";
  var le = (e, n, t) => n >= 0 && t >= 0 && n < e.size && t < e.size;
  var se = (e, n, t) => e.terrain[t]?.[n] === true;
  var ue = (e, n) => {
    if (n.kind === "moveTo") {
      return { x: n.x, y: n.y };
    }
    if (n.dx === 0 && n.dy === 0) {
      return null;
    }
    return { x: e.x + n.dx, y: e.y + n.dy };
  };
  var ye = (e, n, t, r) => {
    const o = r.statsOf(t.type).range;
    for (const a of e.sites) {
      if (a.kind !== "resource" || a.owner !== n) {
        continue;
      }
      if ((a.remaining ?? 0) <= 0) {
        continue;
      }
      if (L(t, a) <= o) {
        return a;
      }
    }
    return void 0;
  };
  var _e = (e, n, t, r) => {
    const o = r.statsOf(t.type).range;
    for (const a of e.sites) {
      if (a.kind !== "base" || a.owner !== n) {
        continue;
      }
      if (L(t, a) <= o) {
        return a;
      }
    }
    return void 0;
  };
  var g = (e, n, t) => {
    const r = m(e, t.unitId);
    if (r === void 0) {
      return i("ERR_INVALID_UNIT");
    }
    if (r.owner !== n) {
      return i("ERR_NOT_OWNER");
    }
    if (t.kind === "move" && (Math.abs(t.dx) > 1 || Math.abs(t.dy) > 1)) {
      return i("ERR_BAD_ARGS");
    }
    const o = ue(r, t);
    if (o === null) {
      return i("ERR_BAD_ARGS");
    }
    if (!le(e, o.x, o.y) || se(e, o.x, o.y)) {
      return i("ERR_INVALID_TARGET");
    }
    return I;
  };
  var K = (e, n, t, r) => {
    const o = m(e, r.unitId);
    if (o === void 0) {
      return i("ERR_INVALID_UNIT");
    }
    if (o.owner !== n) {
      return i("ERR_NOT_OWNER");
    }
    if (t !== null && t.statsOf(o.type).damage <= 0) {
      return i("ERR_INVALID_TARGET");
    }
    if (j(e, r.targetId) !== void 0) {
      return i("ERR_INVALID_TARGET");
    }
    const a = m(e, r.targetId);
    if (a === void 0) {
      return i("ERR_INVALID_UNIT");
    }
    if (a.owner === n) {
      return i("ERR_INVALID_TARGET");
    }
    if (t !== null && L(o, a) > t.statsOf(o.type).range) {
      return i("ERR_OUT_OF_RANGE");
    }
    return I;
  };
  var Y = (e, n, t, r) => {
    const o = m(e, r.unitId);
    if (o === void 0) {
      return i("ERR_INVALID_UNIT");
    }
    if (o.owner !== n) {
      return i("ERR_NOT_OWNER");
    }
    if (!de(o)) {
      return i("ERR_INVALID_UNIT");
    }
    if (t !== null && o.carrying >= t.raw.carryLimit) {
      return i("ERR_INVALID_TARGET");
    }
    if (t === null) {
      return I;
    }
    if (ye(e, n, o, t) === void 0) {
      return i("ERR_INVALID_SITE");
    }
    return I;
  };
  var q = (e, n, t, r) => {
    const o = m(e, r.unitId);
    if (o === void 0) {
      return i("ERR_INVALID_UNIT");
    }
    if (o.owner !== n) {
      return i("ERR_NOT_OWNER");
    }
    if (o.carrying <= 0) {
      return i("ERR_INVALID_TARGET");
    }
    if (t !== null && _e(e, n, o, t) === void 0) {
      return i("ERR_INVALID_SITE");
    }
    return I;
  };
  var J = (e, n, t, r) => {
    const o = j(e, r.baseId);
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
    if (t !== null && a.resources < Re(t, r.unitType)) {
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
    const n = d.units.find((t) => t.id === e);
    if (n !== void 0) {
      return n;
    }
    return d.sites.find((t) => t.id === e) ?? null;
  };
  R.getObjectsByType = (e, n) => {
    l += 1;
    if (d === null) {
      return [];
    }
    if (e === "unit") {
      return d.units.filter(
        (t) => (n?.owner === void 0 || t.owner === n.owner) && (n?.type === void 0 || t.type === n.type)
      );
    }
    if (e === "site") {
      return d.sites.filter(
        (t) => (n?.owner === void 0 || t.owner === n.owner) && (n?.kind === void 0 || t.kind === n.kind)
      );
    }
    if (e === "player") {
      const t = d.players.filter(
        (r) => n?.owner === void 0 || r.index === n.owner
      );
      return t;
    }
    return [];
  };
  R.getRange = (e, n, t, r) => {
    l += 1;
    return Math.max(Math.abs(e - t), Math.abs(n - r));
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
  R.findPath = (e, n, t, r) => {
    l += 1;
    if (d === null) {
      return null;
    }
    return M(d.terrain, d.size, { x: e, y: n }, { x: t, y: r });
  };
  var p = (e, n) => {
    O.push(n);
    if (e.ok || e.code === null) {
      return void 0;
    }
    b[n.kind][e.code] += 1;
    return { code: e.code };
  };
  R.move = (e, n, t) => {
    l += 1;
    _.move += 1;
    const r = { kind: "move", unitId: e, dx: n, dy: t };
    return p(g(T(), c, r), r);
  };
  R.moveTo = (e, n, t) => {
    l += 1;
    _.moveTo += 1;
    const r = { kind: "moveTo", unitId: e, x: n, y: t };
    return p(g(T(), c, r), r);
  };
  R.attack = (e, n) => {
    l += 1;
    _.attack += 1;
    const t = { kind: "attack", unitId: e, targetId: n };
    return p(K(T(), c, f, t), t);
  };
  R.harvest = (e, n) => {
    l += 1;
    _.harvest += 1;
    const t = { kind: "harvest", unitId: e, siteId: n };
    return p(Y(T(), c, f, t), t);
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
    const t = { kind: "spawnUnit", baseId: e, unitType: n };
    return p(J(T(), c, f, t), t);
  };
  R.getMyIndex = () => c;
  R.isError = (e) => e !== null && typeof e === "object";
  R.errCode = (e) => e.code;
  for (const e of W) {
    R[e] = e;
  }
})();

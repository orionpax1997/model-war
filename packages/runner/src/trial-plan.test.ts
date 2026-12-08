/**
 * 试跑计划：网格形状、摘要覆盖、篡改拒绝、单场身份、汇总投影与历史档读取。
 *
 * 断言对象都是**外部可观察的行为**：计划里有哪些场/座位/种子/地图、同一输入两次构造的
 * 摘要、改任一字段后摘要是否变、被改过的计划是否被拒且报出哪一处不符、汇总是否拒绝缺场/多场。
 * 不碰盘、不起 VM。
 */

import { expect, it } from "vitest";
import {
  TRIAL_CANDIDATE_ID,
  TRIAL_GRID_MAP_NAMES,
  TRIAL_GRID_SEED_BASE,
  TRIAL_MATCHES_PER_CANDIDATE,
  TRIAL_PLAN_VERSION,
  TRIAL_SPARRING_LADDER,
  type JsonValue,
  type TrialPlan,
  type TrialPlanScript,
} from "@model-war/schema";

import { hashOf } from "./canonical.js";
import { gridReadingsFixture } from "./trial-grid.fixture.js";
import {
  archiveTrialPlanOf,
  buildTrialGridSummary,
  buildTrialPlan,
  checkTrialPlan,
  readTrialPlan,
  trialMatchInputSha256,
  trialPlanMismatch,
  type BuildTrialPlanInput,
} from "./trial-plan.js";

/** 四份陪练的事实（榜首/次强/次弱/末位）：形状与 `loadSparringPool` 交回的一致。 */
const sparringScripts: readonly TrialPlanScript[] = TRIAL_SPARRING_LADDER.map((identity) => ({
  id: `${identity.role}:${identity.id}`,
  role: identity.role,
  source: `archive:${identity.id}/${identity.runId}`,
  scriptSha256: identity.scriptSha256,
}));

const maps = [
  { name: TRIAL_GRID_MAP_NAMES[0], sha256: "f".repeat(64) },
  { name: TRIAL_GRID_MAP_NAMES[1], sha256: "e".repeat(64) },
  { name: TRIAL_GRID_MAP_NAMES[2], sha256: "a".repeat(64) },
] as const;

const facts: BuildTrialPlanInput = {
  ruleset: "v2",
  rulesetSha256: "9".repeat(64),
  sandboxRuntimeHash: "8".repeat(64),
  scripts: sparringScripts,
  maps,
};

const plan = buildTrialPlan(facts);

const scriptOf = (index: number): TrialPlanScript => sparringScripts[index]!;

/** 四份钉死陪练的 slug（`role:slug` 取后半段）：给「同一 slug 按角色并存」那条用例用。 */
const slugOf = (index: number): string => scriptOf(index).id.split(":")[1]!;

/** 按「正文变了但摘要没重算」的方式改计划（最像被人手改过存档的那一类）。 */
const tampered = (patch: Partial<TrialPlan>): TrialPlan => ({ ...plan, ...patch });

/** 连摘要一起重算的篡改：正文自洽，但仍然不是这份事实能推出来的计划。 */
const rehashed = (patch: Partial<TrialPlan>): TrialPlan => {
  const { planSha256, ...body } = { ...plan, ...patch };
  void planSha256;
  return { ...body, planSha256: hashOf(body as unknown as JsonValue) } as TrialPlan;
};

const matchPatched = (index: number, patch: Partial<TrialPlan["matches"][number]>): TrialPlan =>
  tampered({
    matches: plan.matches.map((match, position) =>
      position === index ? { ...match, ...patch } : match,
    ),
  });

it("网格形状：4 组合 × 3 图 = 12 场，场序连续且种子由场次唯一决定", () => {
  expect(plan.version).toBe(TRIAL_PLAN_VERSION);
  expect(plan.matchesPerCandidate).toBe(TRIAL_MATCHES_PER_CANDIDATE);
  expect(plan.matches).toHaveLength(TRIAL_MATCHES_PER_CANDIDATE);
  expect(plan.matches.map((match) => match.matchIndex)).toEqual(
    Array.from({ length: TRIAL_MATCHES_PER_CANDIDATE }, (_, index) => index),
  );
  expect(plan.matches.map((match) => match.seed)).toEqual(
    Array.from({ length: TRIAL_MATCHES_PER_CANDIDATE }, (_, index) => TRIAL_GRID_SEED_BASE + index),
  );
  // 种子不是维度：没有重复种子，也没有 101/202/303（v1 试跑）或 401/402/403（选拔）。
  const seeds = plan.matches.map((match) => match.seed);
  expect(new Set(seeds).size).toBe(seeds.length);
  for (const forbidden of [101, 202, 303, 401, 402, 403]) expect(seeds).not.toContain(forbidden);
  // 计划只收对手：候选不占 role，也不进 scripts；身份是角色限定的 `<role>:<slug>`。
  expect(plan.scripts).toHaveLength(4);
  expect(plan.scripts.some((script) => script.id === TRIAL_CANDIDATE_ID)).toBe(false);
  expect(plan.scripts.map((script) => script.role)).toEqual(["top", "upper", "lower", "last"]);
  for (const script of plan.scripts) expect(script.id.startsWith(`${script.role}:`)).toBe(true);
  expect(plan.maps).toEqual([...maps]);
});

it("每一场四个座位互不重复：同一份陪练不会坐两个座位，候选也只占一个", () => {
  for (const match of plan.matches) {
    expect(new Set(match.seats).size).toBe(4);
    expect(match.seats.filter((id) => id === TRIAL_CANDIDATE_ID)).toHaveLength(1);
  }
});

it("四种三份陪练的组合各三张图：每场轮空恰好一份，每份出场 9 次", () => {
  const appearances = new Map<string, number>();
  // 组合 = 本场在座的三份陪练（按角色序）；四种组合各出现两次（两张图）。
  const combos = new Map<string, number>();
  for (const match of plan.matches) {
    const playing = match.seats
      .filter((id) => id !== TRIAL_CANDIDATE_ID)
      .sort((left, right) => left.localeCompare(right));
    combos.set(playing.join("+"), (combos.get(playing.join("+")) ?? 0) + 1);
    for (const id of playing) appearances.set(id, (appearances.get(id) ?? 0) + 1);
  }
  expect(combos.size).toBe(4);
  for (const [combo, count] of combos) expect(count, combo).toBe(3);
  // 每份陪练出场 9 次（12 场里轮空三场=一个组合的三张图），不是 12 次：这正是「组合轮换」。
  for (const script of sparringScripts) {
    expect(appearances.get(script.id), script.id).toBe(9);
  }
  expect(appearances.size).toBe(4);
});

it("席位是按角色序订的：第 k 号角色恒坐第 k 号座位，组合 k 让它轮空、候选补位", () => {
  for (const [combo, script] of sparringScripts.entries()) {
    const benched = script.id;
    // 这一组合的两场（两张图）里，轮空的恒是第 combo 号角色。
    const matches = plan.matches.filter((match) => match.candidateSeat === combo);
    expect(matches).toHaveLength(3);
    for (const match of matches) {
      expect(match.seats).not.toContain(benched);
      for (const [seat, script] of sparringScripts.entries()) {
        if (seat === combo) continue;
        expect(match.seats[seat]).toBe(script.id);
      }
    }
  }
});

it("候选在四个座位各 3 场，三张图各 4 场且每图覆盖四个座位各一次", () => {
  const seats = new Map<number, number>();
  const mapCounts = new Map<string, number>();
  const seatsPerMap = new Map<string, Set<number>>();
  for (const match of plan.matches) {
    seats.set(match.candidateSeat, (seats.get(match.candidateSeat) ?? 0) + 1);
    mapCounts.set(match.map, (mapCounts.get(match.map) ?? 0) + 1);
    const seen = seatsPerMap.get(match.map) ?? new Set<number>();
    seen.add(match.candidateSeat);
    seatsPerMap.set(match.map, seen);
    // 座位表与 candidateSeat 必须互相说明：候选那个位置就叫 candidate。
    expect(match.seats[match.candidateSeat]).toBe(TRIAL_CANDIDATE_ID);
    expect(match.mapSha256).toBe(maps.find((map) => map.name === match.map)?.sha256);
  }
  expect([...seats.keys()].sort((left, right) => left - right)).toEqual([0, 1, 2, 3]);
  expect([...seats.values()]).toEqual([3, 3, 3, 3]);
  for (const name of TRIAL_GRID_MAP_NAMES) expect(mapCounts.get(name)).toBe(4);
  // 每张图的四场各坐一个座位：图间差异因此不被座位偏置污染。
  for (const seen of seatsPerMap.values())
    expect([...seen].sort((left, right) => left - right)).toEqual([0, 1, 2, 3]);
});

it("同一份事实两次构造：整份计划（含 planSha256）逐字相同", () => {
  expect(buildTrialPlan(structuredClone(facts))).toStrictEqual(plan);
  expect(trialPlanMismatch(plan, buildTrialPlan(facts))).toBeNull();
});

it("重建校验接受新的组合生成方式：存档里的计划读回后逐场与原始计划一致", () => {
  // 落盘 → 读回 → 由自身事实重建：场序、座位、候选座位、地图、种子都必须逐场相同。
  const stored = readTrialPlan(JSON.parse(JSON.stringify(plan)) as JsonValue);
  expect(stored.matches).toStrictEqual(plan.matches);
  expect(buildTrialPlan(stored).matches).toStrictEqual(plan.matches);
  expect(() => checkTrialPlan(stored)).not.toThrow();
  expect(trialPlanMismatch(stored, plan)).toBeNull();
});

it("planSha256 覆盖陪练身份、座位、地图摘要与种子：改任一处摘要必变", () => {
  const scripts = (index: number, patch: Partial<TrialPlanScript>): BuildTrialPlanInput => ({
    ...facts,
    scripts: sparringScripts.map((script, position) =>
      position === index ? { ...script, ...patch } : script,
    ),
  });
  const variants: readonly { readonly what: string; readonly input: BuildTrialPlanInput }[] = [
    { what: "ruleset", input: { ...facts, ruleset: "v1" } },
    { what: "rulesetSha256", input: { ...facts, rulesetSha256: "a".repeat(64) } },
    { what: "sandboxRuntimeHash", input: { ...facts, sandboxRuntimeHash: "b".repeat(64) } },
    { what: "scripts[0].id", input: scripts(0, { id: "top:another-model" }) },
    {
      what: "scripts[1].source",
      input: scripts(1, { source: "archive:minimax-m3.1-flash/2026-10-14T00-00-00-000Z" }),
    },
    { what: "scripts[2].scriptSha256", input: scripts(2, { scriptSha256: "c".repeat(64) }) },
    {
      what: "maps[1].sha256",
      input: {
        ...facts,
        maps: [maps[0], { ...maps[1], sha256: "d".repeat(64) }, maps[2]],
      },
    },
  ];
  const digests = new Set([plan.planSha256]);
  for (const variant of variants) {
    const digest = buildTrialPlan(variant.input).planSha256;
    expect(digest, variant.what).not.toBe(plan.planSha256);
    digests.add(digest);
  }
  // 七个字段各自落到不同的摘要，不是「一变全变、彼此不可分」。
  expect(digests.size).toBe(variants.length + 1);
});

it("由事实重建的计划自校验通过；摘要与正文一致", () => {
  expect(() => checkTrialPlan(plan)).not.toThrow();
  const { planSha256, ...body } = plan;
  expect(planSha256).toBe(hashOf(JSON.parse(JSON.stringify(body)) as JsonValue));
});

it("改座位 / 改种子 / 改地图：校验拒绝并指明是哪一处", () => {
  // 座位表换一处（三份时座位表只有 4 格）；改完与派生结果不符，重建即指出路径。
  const seatSwap = [TRIAL_CANDIDATE_ID, scriptOf(2)!.id, scriptOf(1)!.id, scriptOf(0)!.id] as const;
  expect(() => checkTrialPlan(matchPatched(1, { seats: seatSwap }))).toThrow(/matches\[1\]\.seats/);
  expect(() => checkTrialPlan(matchPatched(1, { seed: 999 }))).toThrow(/matches\[1\]\.seed/);
  expect(() => checkTrialPlan(matchPatched(0, { candidateSeat: 1 }))).toThrow(
    /matches\[0\]\.candidateSeat/,
  );
  expect(() => checkTrialPlan(matchPatched(2, { map: TRIAL_GRID_MAP_NAMES[1] }))).toThrow(
    /matches\[2\]\.map/,
  );
  expect(() => checkTrialPlan(tampered({ matches: plan.matches.slice(0, 2) }))).toThrow(
    /matches 长度不符/,
  );
});

it("座位/种子连摘要一起重算也拒：场次由事实派生，不是随手写的", () => {
  expect(() => checkTrialPlan(rehashed({ matches: plan.matches }))).not.toThrow();
  expect(() =>
    checkTrialPlan(
      rehashed({
        matches: plan.matches.map((match, index) =>
          index === 0
            ? {
                ...match,
                seats: [
                  ...match.seats,
                ].reverse() as unknown as TrialPlan["matches"][number]["seats"],
              }
            : match,
        ),
      }),
    ),
  ).toThrow(/matches\[0\]\.seats/);
});

it("换一份陪练摘要：改了正文却没重算摘要即拒，指名 planSha256", () => {
  const swapped = tampered({
    scripts: plan.scripts.map((script, index) =>
      index === 1 ? { ...script, scriptSha256: "e".repeat(64) } : script,
    ),
  });
  expect(() => checkTrialPlan(swapped)).toThrow(/planSha256/);
  expect(
    trialPlanMismatch(
      plan,
      buildTrialPlan({
        ...facts,
        scripts: sparringScripts.map((script, index) =>
          index === 1 ? { ...script, scriptSha256: "e".repeat(64) } : script,
        ),
      }),
    ),
  ).toMatch(/scripts\[1\]\.scriptSha256/);
});

it("同一 slug 可按角色并存（候选就是次强那一份的模型时）：角色限定 id 让计划不撞名", () => {
  // 候选模型自己可能就是四份之一（给 `deepseek-v4.1-flash` 生成时就是）。角色限定把「哪一份」
  // 与「谁」分开：同一 slug 允许按角色重复出现，而计划里两份 id 不会撞名。
  const sameSlug = sparringScripts.map((script, index) =>
    index === 2 ? { ...script, id: `lower:${slugOf(0)}` } : script,
  );
  const built = buildTrialPlan({ ...facts, scripts: sameSlug });
  const slugs = built.scripts.map((script) => script.id.split(":")[1]);
  expect(new Set(slugs).size).toBe(3);
  expect(slugs.filter((slug) => slug === slugOf(0))).toHaveLength(2);
  expect(new Set(built.scripts.map((script) => script.id)).size).toBe(4);
  expect(() => checkTrialPlan(built)).not.toThrow();
  // 候选自己的字节身份不进计划：同族的陪练只是「另一份字节」的对手，座位表照旧四份互异。
  for (const match of built.matches) expect(new Set(match.seats).size).toBe(4);
});

it("构造输入本身不合法：陪练数、候选占位、重复 id、未知角色、id 与角色不配、地图数都指名拒绝", () => {
  expect(() => buildTrialPlan({ ...facts, scripts: sparringScripts.slice(0, 2) })).toThrow(
    /scripts 必须是 4/,
  );
  expect(() =>
    buildTrialPlan({
      ...facts,
      scripts: sparringScripts.map((script, index) =>
        index === 0 ? { ...script, id: TRIAL_CANDIDATE_ID } : script,
      ),
    }),
  ).toThrow(/scripts\[0\]\.id/);
  // 同一份 id 抄到别的角色上：先被「id 与角色不配」拦（角色限定 id 让撞名不再可能）。
  expect(() =>
    buildTrialPlan({
      ...facts,
      scripts: sparringScripts.map((script, index) =>
        index === 1 ? { ...script, id: scriptOf(0)!.id } : script,
      ),
    }),
  ).toThrow(/scripts\[1\]\.id/);
  expect(() =>
    buildTrialPlan({
      ...facts,
      scripts: sparringScripts.map((script, index) =>
        index === 0 ? { ...script, role: "rival" as never } : script,
      ),
    }),
  ).toThrow(/scripts\[0\]\.role/);
  // 基准脚本角色属于 v1 历史取值：网格计划不用它。
  expect(() =>
    buildTrialPlan({
      ...facts,
      scripts: sparringScripts.map((script, index) =>
        index === 0
          ? { ...script, role: "benchmark" as const, source: "benchmark:cell-a-melee-pressure" }
          : script,
      ),
    }),
  ).toThrow(/scripts\[0\]\.role/);
  // id 的角色前缀与 role 必须一致（否则座位表无法说明「哪一份」）。
  expect(() =>
    buildTrialPlan({
      ...facts,
      scripts: sparringScripts.map((script, index) =>
        index === 1 ? { ...script, id: `top:${script.id.split(":")[1]}` } : script,
      ),
    }),
  ).toThrow(/scripts\[1\]\.id/);
  expect(() => buildTrialPlan({ ...facts, maps: [maps[0]] })).toThrow(/maps 必须是/);
  expect(() => buildTrialPlan({ ...facts, maps: [maps[1], maps[0], maps[2]] })).toThrow(
    /maps\[0\]\.name/,
  );
  expect(() => buildTrialPlan({ ...facts, rulesetSha256: "not-a-digest" })).toThrow(
    /rulesetSha256/,
  );
});

it("汇总 = 计划的投影：整张网格齐才写，缺一场/多一场/重复一场即拒", () => {
  // 每场都有终局事实（候选全胜）：汇总现在还要落分数，缺终局就没法算。
  const readings = gridReadingsFixture(plan);
  const summary = buildTrialGridSummary({
    plan,
    scriptSha256: "a".repeat(64),
    readings,
  });
  expect(summary.version).toBe(TRIAL_PLAN_VERSION);
  expect(summary.plan).toBe(plan);
  expect(summary.scriptSha256).toBe("a".repeat(64));
  expect(summary.matches).toEqual(
    plan.matches.map((match) => ({
      matchIndex: match.matchIndex,
      seed: match.seed,
      candidateSeat: match.candidateSeat,
      map: match.map,
      mapSha256: match.mapSha256,
    })),
  );
  // 候选每场都是第一名 → 12 × 3 = 36，分母恒等于计划声明的场数。
  expect(summary.score).toEqual({
    totalPoints: 36,
    averagePoints: 3,
    countedMatches: TRIAL_MATCHES_PER_CANDIDATE,
  });
  expect(() =>
    buildTrialGridSummary({ plan, scriptSha256: "a".repeat(64), readings: readings.slice(1) }),
  ).toThrow(/缺少计划里的第 0 场/);
  expect(() =>
    buildTrialGridSummary({
      plan,
      scriptSha256: "a".repeat(64),
      readings: [...readings, { matchIndex: TRIAL_MATCHES_PER_CANDIDATE }],
    }),
  ).toThrow(new RegExp(`多出计划之外的第 ${String(TRIAL_MATCHES_PER_CANDIDATE)} 场`));
  expect(() =>
    buildTrialGridSummary({
      plan,
      scriptSha256: "a".repeat(64),
      readings: [...readings, { matchIndex: 0 }],
    }),
  ).toThrow(/同一场出现了多条读数/);
  expect(() => buildTrialGridSummary({ plan, scriptSha256: "not-a-digest", readings })).toThrow(
    /scriptSha256/,
  );
});

it("单场身份：同计划同候选脚本同场次相同；换一场或换候选脚本即变", () => {
  const scriptSha256 = "a".repeat(64);
  const first = plan.matches[0]!;
  expect(trialMatchInputSha256(plan, scriptSha256, first)).toBe(
    trialMatchInputSha256(plan, scriptSha256, plan.matches[0]!),
  );
  expect(trialMatchInputSha256(plan, scriptSha256, first)).not.toBe(
    trialMatchInputSha256(plan, scriptSha256, plan.matches[1]!),
  );
  expect(trialMatchInputSha256(plan, scriptSha256, first)).not.toBe(
    trialMatchInputSha256(plan, "b".repeat(64), first),
  );
  expect(trialMatchInputSha256(plan, scriptSha256, first)).not.toBe(
    trialMatchInputSha256(
      buildTrialPlan({ ...facts, rulesetSha256: "c".repeat(64) }),
      scriptSha256,
      first,
    ),
  );
});

it("历史存档（版本 1、无 plan 字段）明确报「无计划字段」，不迁移也不回填", () => {
  const archive = archiveTrialPlanOf({
    version: 1,
    feedbackRounds: 2,
    trialSeeds: [101, 202, 303],
  });
  expect(archive.kind).toBe("absent");
  if (archive.kind !== "absent") return;
  expect(archive.version).toBe(1);
  expect(archive.note).toContain("版本 1");
  expect(archive.note).toContain("无计划字段");
});

it("新存档带计划：读回完全一致；被改过的计划在读入处即被拒", () => {
  const stored = JSON.parse(JSON.stringify(plan)) as JsonValue;
  expect(archiveTrialPlanOf({ version: 3, plan: stored })).toEqual({ kind: "plan", plan });
  expect(() =>
    archiveTrialPlanOf({
      version: 3,
      plan: {
        ...(stored as unknown as Record<string, JsonValue>),
        matches: plan.matches.map((match, index) =>
          index === 1 ? { ...match, seed: 404 } : match,
        ),
      },
    }),
  ).toThrow(/matches\[1\]\.seed/);
  expect(() => archiveTrialPlanOf({ version: 1 })).not.toThrow();
  expect(() => archiveTrialPlanOf(null)).toThrow(/optimization 必须是对象/);
});

it("计划读入认 JSON Schema：正例读回逐字相同，缺字段/额外字段/未知版本都拒", () => {
  const stored = JSON.parse(JSON.stringify(plan)) as Record<string, JsonValue>;
  expect(readTrialPlan(stored)).toEqual(plan);
  expect(() => readTrialPlan({ ...stored, extra: 1 })).toThrow(/plan 形状不合法/);
  const { planSha256, ...withoutDigest } = stored;
  void planSha256;
  expect(() => readTrialPlan(withoutDigest)).toThrow(/plan 形状不合法/);
  expect(() => readTrialPlan({ ...stored, version: 1 })).toThrow(/plan 形状不合法/);
  expect(() => readTrialPlan({ ...stored, matchesPerCandidate: 3 })).toThrow(/plan 形状不合法/);
});

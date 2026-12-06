/**
 * 冻结期试跑（trial）的**计划**：一个可序列化、可校验、可 hash 的纯数据对象。
 *
 * ── 计划是什么 ──
 *
 * 一次试跑 = 「哪个候选、坐哪几个座位、对谁、在哪张图、用哪个种子」的全部取值。
 * 这里只放**形状**与 v1 的构造默认值；构造（把输入凑成计划并算摘要）、校验（能否由输入
 * 重建）与单场身份摘要都在 `@model-war/runner` 的 `trial-plan.ts`——本包不得依赖任何包
 * （没有 `node:crypto`），所以 hash 计算不在这儿。
 *
 * ── hash 覆盖什么 ──
 *
 * `planSha256` = 计划**正文**（除 `planSha256` 外的全部字段）按 canonical JSON（对象键排序、
 * 数组保序）序列化后的 sha256。于是：换种子、换座位、换地图、换一份对手摘要、换规则集或
 * 运行时摘要，摘要必变；反过来，正文任何一个字段被改而没有重算摘要，读入端一重建就能指出
 * 是哪一处不符。单场身份另算（`planSha256` + 候选脚本摘要 + 该场），见 runner 侧
 * `trialMatchInputSha256`。
 *
 * ── 为什么现在就把形状定死 ──
 *
 * v1 填得少（3 场、单图、候选恒 0 号位、三份基准脚本），v3 填满网格（8 场、两张图、
 * 候选在四个座位各坐一次、三份钉死的存档陪练每一场都在座）。两版**形状相同**：`version`
 * 升号，`matchesPerCandidate` 与 `matches` 的长度随之变大，`scripts` 换成三份陪练、`maps` 变两张。
 *
 * v2 是**已作废的中间版**（四份陪练里有一份是「在位」，即该模型自己的最近一次冻结存档，
 * 四份轮空一份凑 32 场）。那一档把对手与候选自己的历史绑在一起，量到的不是「对固定陪练
 * 能打多少」；v3 把它删掉，对手恒为三份钉死的存档。旧 v2 计划不迁移、不回填，读入端按
 * `version` 拒读（`TRIAL_PLAN_JSON_SHAPE` 的 `version` 是 `const`，重建也由 `checkTrialPlan` 判）。
 *
 * ── 计划里的对手 id 是**角色限定**的 ──
 *
 * 候选模型自己可能就是榜首/中位/末位之一（给 `claude-opus-5-5` 生成时，候选与榜首是同一个
 * 模型的两份字节），所以 id 不是裸 slug，而是 `<role>:<slug>`（`top:claude-opus-5-5`）。
 * `role` 仍单列；`seats` 引用角色限定 id。同一 slug 允许按角色重复出现。
 *
 * ── 版本怎么读 ──
 *
 * `version` 是计划的**形状契约**版本，不是观测行的版本（观测行另有 `version`）。
 * 历史存档（`optimization.version: 1`）没有 `plan` 字段是正常的：读取端明确报
 * 「版本 1、无计划字段」，不迁移、不回填（见 runner 侧 `archiveTrialPlanOf`）。
 */

/** 计划形状版本。v1 = 三场单图试跑；v3 = 三陪练 × 四座位 × 两图的网格（8 场）。 */
export const TRIAL_PLAN_VERSION = 3 as const;

/** 陪练角色：`benchmark` 属 v1 的历史取值（三份基准脚本），网格只用后三种。 */
export const TRIAL_SPARRING_ROLES = ["benchmark", "top", "mid", "last"] as const;
export type TrialSparringRole = (typeof TRIAL_SPARRING_ROLES)[number];

/** 候选的座位占位身份；候选自己的身份是它编译产物的 sha256，不进计划。 */
export const TRIAL_CANDIDATE_ID = "candidate" as const;

/** 计划里的一份对手（不含候选）。 */
export type TrialPlanScript = {
  /** 角色限定的对手身份 `role:slug`（见文件头注）；`role` 仍单列。 */
  readonly id: string;
  readonly role: TrialSparringRole;
  /** 来源指针：`benchmark:<name>` / `archive:<slug>/<runId>`（网格起）。 */
  readonly source: string;
  /** 脚本内容摘要（`script.js` 字节 sha256）；装载时现算并与此处比对。 */
  readonly scriptSha256: string;
};

/** 计划里的一张地图：名字与内容摘要。 */
export type TrialPlanMap = { readonly name: string; readonly sha256: string };

/** 座位号；四个座位恒满。 */
export type TrialPlanSeat = 0 | 1 | 2 | 3;

/** 计划里的一场：座位、种子、地图都由计划给定，执行器不再自己查表。 */
export type TrialPlanMatch = {
  /** 全局唯一且连续；观测行与结果都按它对齐。 */
  readonly matchIndex: number;
  readonly seed: number;
  /** 每座位坐谁：脚本 id（候选固定叫 `candidate`）。 */
  readonly seats: readonly [string, string, string, string];
  /** 候选在本场坐哪；不是身份，是每场的参数。 */
  readonly candidateSeat: TrialPlanSeat;
  readonly map: string;
  readonly mapSha256: string;
};

/** 一次试跑的完整计划。正文全部字段进 `planSha256`；`planSha256` 自己不进。 */
export type TrialPlan = {
  readonly version: number;
  readonly ruleset: string;
  readonly rulesetSha256: string;
  readonly sandboxRuntimeHash: string;
  /** 对手们（不含候选）；网格 v3 恒为三份陪练，顺序即角色序（榜首 → 中位 → 末位）。 */
  readonly scripts: readonly TrialPlanScript[];
  readonly maps: readonly TrialPlanMap[];
  readonly matchesPerCandidate: number;
  readonly matches: readonly TrialPlanMatch[];
  readonly planSha256: string;
};

/**
 * ── 历史（v1）取值：读旧观测与旧档时用，不参与 v2 网格的构造 ──
 *
 * 网格（v2）的种子、地图、座位都由 `buildTrialPlan` 从事实派生（每格一个固定种子），
 * 这三个常量仍被报告侧（读 v1 观测行）与选拔（单图）使用。
 */

/** v1 固定种子：一场一个，三场对所有候选相同（可复现且公平）。报告侧读旧行时用它。 */
export const TRIAL_SEEDS = [101, 202, 303] as const;

/** v1 候选固定座位。 */
export const TRIAL_CANDIDATE_SEAT = 0 as const;

/** v1 单图：赛季当前地图（选拔仍在用；三张地图同尺寸）。 */
export const TRIAL_MAP_NAME = "corridor-split" as const;

/** v1 三份基准脚本的目录名；登记册真源在 `packages/tools/src/benchmarks/compile.ts`。 */
export const TRIAL_BENCHMARK_IDS = [
  "cell-a-melee-pressure",
  "cell-b-expansion-economy",
  "cell-c-claim-no-harvest",
] as const;

/**
 * ── 评测网格（v3）的维度与固定取值 ──
 *
 * 网格 = 座位 × 地图，每个格子恰好一场；种子**不是维度**，每格一个固定值。
 * 对手集合不轮换：三份陪练每一场都在座，所以没有「轮空一份」形成的组合维度。
 */

/** 网格的两张地图（2026-11-02 拍定）：走廊窄口 + 开阔平原；`fortress-core` 暂不用。 */
export const TRIAL_GRID_MAP_NAMES = ["corridor-split", "open-clash"] as const;

/**
 * 对手分组数：恒 1 —— 三份陪练每一场都在座，没有「轮空一份」形成的组合。
 *
 * 保号的理由：场序（`matchIndex`）与种子都由它乘出来，写死 1 会让「为什么是 1」失去
 * 出处；而它一旦不是 1，就说明对手集合又开始轮换了，那是另一个设计决策。
 */
export const TRIAL_GRID_COMBO_COUNT = 1 as const;

/** 座位数（四人对称）。 */
export const TRIAL_GRID_SEAT_COUNT = 4 as const;

/**
 * 网格种子的起点：第 `matchIndex` 格的种子 = `TRIAL_GRID_SEED_BASE + matchIndex`。
 *
 * 避开 101/202/303（v1 试跑）与 401/402/403（选拔），以免新旧档在同一台机器上撞赛季隔离门。
 * 种子与 `matchIndex` 一起进计划与 `planSha256`；执行器不得自己数第几场。
 */
export const TRIAL_GRID_SEED_BASE = 5000 as const;

/**
 * 网格场数：1 组合 × 4 座位 × 2 图 = 8。
 *
 * ── 8 场比 32 场噪声大：这一条是取舍，不是遗漏 ──
 *
 * 每次 `evaluate` 的名次积分平均是 8 场的均值，单场 0..3 分的抖动因此比 32 场时大：方差按
 * 场数反比缩放，标准差约 2 倍。所以**两次评测之间的小幅涨落不足以说明策略变好**——判断要
 * 看对差表里逐格的方向是否一致，别把一次 0.1 的均分变化当成结论。座位偏差不靠场数摊平，
 * 靠 4 个座位各坐一次（`rotateSeats` 轮转）；两张图各 4 场，图间差异同样只由轮转消减。
 */
export const TRIAL_MATCHES_PER_CANDIDATE =
  TRIAL_GRID_COMBO_COUNT * TRIAL_GRID_SEAT_COUNT * TRIAL_GRID_MAP_NAMES.length;

/** 对手 id 的角色限定分隔符（`top:claude-opus-5-5`）；见文件头注。 */
export const TRIAL_SCRIPT_ID_SEPARATOR = ":" as const;

/** v1 四方身份：下标即座位（候选 0 号位 + 三个基准）。报告侧读旧观测时用它。 */
export const TRIAL_PLAYER_IDS = [TRIAL_CANDIDATE_ID, ...TRIAL_BENCHMARK_IDS] as const;

/**
 * ── 陪练池：三份**钉死**的身份（2026-11-02 拍定，不随榜单滚动重算） ──
 *
 * 名次来源：`runs/2026-11-02T04-53-46-815Z`（规则 v2、season-s2、840 局）。
 *
 * | 席位 | 模型 | 名次 / 赛季总分 |
 * |---|---|---|
 * | 榜首 `top` | claude-opus-5-5 | #1 / 915 |
 * | 中位 `mid` | minimax-m3.1-flash | #6（10 席的中位）/ 456 |
 * | 末位 `last` | ernie-5.5-flash-preview | 未上榜（2026-11-26 新档） |
 *
 * 末位那一格换过两次。原先的 `glm-5.3-flash` 在本仓 8 场网格上只拿到 1/24——
 * 与另一份 4% 档并列倒数第二，只比 0 分的强；拿它当末位等于把「弱档」做成了一道送分题。
 * 换成 `ernie-5.5-flash-preview` 后同一网格上是 3/24（峰值领土均 16.9、占点 22 次、
 * 淘汰 tick 均 122），弱得看得出来但**确实在玩**：会采集、会造兵、占得到点、只是守不住。
 * 这比「弱到不构成对手」有用——网格量的是「对固定陪练能打多少」，末位得先是个对手。
 *
 * 换末位不是「按实测分数挑最弱的」：分数只是排除「根本不是对手」那一种，
 * 真正的判据是「它演示了完整的一局，只是打不过」。
 *
 * 三份就是全部对手：对手集合只在名次轴上铺开（强 / 中 / 弱），不掺「候选自己的历史版本」——
 * 那一档量到的是「跟自己比」，与「对固定陪练能打多少」不是同一件事，且它会随本机 `archive/`
 * 里有什么而变，同一份脚本换台机器就能换出一张不同的网格。
 *
 * 身份是**数据**，不是「按赛季名次自动挑」：榜单滚动不改这里。要换池子就改这份表并重算摘要——
 * 计划摘要覆盖 `scriptSha256`，所以换一份脚本必然换计划身份（见 `packages/runner/src/trial-plan.ts`）。
 * `scriptSha256` 是 `script.js` **字节**的 sha256（复算认编译产物，与存档 meta 的 `scriptSha256`
 * 同一口径），由装载方现算并与这里比对，不符即拒绝。
 */

/** 榜单侧的三份钉死身份（`benchmark` 是 v1 的历史取值，不在网格里）。 */
export type TrialSparringLadderRole = Exclude<TrialSparringRole, "benchmark">;

/** 一份钉死的陪练身份：模型 slug + 冻结存档 + 期望内容摘要。 */
export type TrialSparringIdentity = {
  readonly role: TrialSparringLadderRole;
  /** 模型 slug，= `archive/` 下的一级目录名；计划里的对手 `id` 是它的角色限定写法。 */
  readonly id: string;
  /** 冻结存档的运行标识，= `archive/<id>/` 下的二级目录名。 */
  readonly runId: string;
  readonly scriptSha256: string;
};

/** 榜首 / 中位 / 末位三份钉死的身份（顺序即计划里 `scripts` 的顺序）。 */
export const TRIAL_SPARRING_LADDER = [
  {
    role: "top",
    id: "claude-opus-5-5",
    runId: "2026-10-16T08-40-12-578Z",
    scriptSha256: "899b957f894bf706c710e90fa84bfeaafccbdd82c3c3f75f8c296ad84deface7",
  },
  {
    role: "mid",
    id: "minimax-m3.1-flash",
    runId: "2026-10-13T13-48-45-729Z",
    scriptSha256: "c80854d390033017e0cb7ae6200726fdcb3caa7e5b7111b73830a2df53e907a7",
  },
  {
    role: "last",
    id: "ernie-5.5-flash-preview",
    runId: "2026-11-26T05-59-03-982Z",
    scriptSha256: "e41744c9347781a67e224758b0a6296529b593f36c725cf278ce4c75fea66b51",
  },
] as const satisfies readonly TrialSparringIdentity[];

/** 计划里三份陪练的顺序：榜首 → 中位 → 末位（座位轮转按整组轮转，顺序即身份序）。 */
export const TRIAL_SPARRING_ROLE_ORDER = ["top", "mid", "last"] as const;

/** sha256 摘要在计划与汇总里的统一形状。 */
const SHA256_JSON_SCHEMA = { type: "string", pattern: "^[0-9a-f]{64}$" } as const;

/** 座位号在 JSON 里的形状（四座恒满）。 */
const SEAT_JSON_SCHEMA = { type: "integer", minimum: 0, maximum: 3 } as const;

/** 计划里一份对手身份的形状；存档的 `sparring[]` 与它同形（同一格事实，只有一处写法）。 */
export const TRIAL_PLAN_SCRIPT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["id", "role", "source", "scriptSha256"],
  properties: {
    id: { type: "string", minLength: 1 },
    role: { enum: TRIAL_SPARRING_ROLES },
    source: { type: "string", minLength: 1 },
    scriptSha256: SHA256_JSON_SCHEMA,
  },
} as const;

const PLAN_MAP_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "sha256"],
  properties: {
    name: { type: "string", minLength: 1 },
    sha256: SHA256_JSON_SCHEMA,
  },
} as const;

const PLAN_MATCH_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["matchIndex", "seed", "seats", "candidateSeat", "map", "mapSha256"],
  properties: {
    matchIndex: { type: "integer", minimum: 0, maximum: TRIAL_MATCHES_PER_CANDIDATE - 1 },
    seed: { type: "integer", minimum: 0 },
    seats: {
      type: "array",
      minItems: TRIAL_GRID_SEAT_COUNT,
      maxItems: TRIAL_GRID_SEAT_COUNT,
      items: { type: "string", minLength: 1 },
    },
    candidateSeat: SEAT_JSON_SCHEMA,
    map: { type: "string", minLength: 1 },
    mapSha256: SHA256_JSON_SCHEMA,
  },
} as const;

/**
 * 计划的**单份 JSON 形状正文**（不含 `$schema` 方言声明）。
 *
 * 单独导出正文是为了嵌进别的 schema（存档 meta 的 `optimization.plan`）：子 schema 不该
 * 再声明一次方言，但形状本身只能有一处写法。`TRIAL_PLAN_JSON_SCHEMA` 就是它加上方言声明。
 */
export const TRIAL_PLAN_JSON_SHAPE = {
  title: "model-war 试跑计划",
  type: "object",
  additionalProperties: false,
  required: [
    "version",
    "ruleset",
    "rulesetSha256",
    "sandboxRuntimeHash",
    "scripts",
    "maps",
    "matchesPerCandidate",
    "matches",
    "planSha256",
  ],
  properties: {
    version: { const: TRIAL_PLAN_VERSION },
    ruleset: { type: "string", minLength: 1 },
    rulesetSha256: SHA256_JSON_SCHEMA,
    sandboxRuntimeHash: SHA256_JSON_SCHEMA,
    scripts: {
      type: "array",
      minItems: TRIAL_SPARRING_ROLE_ORDER.length,
      maxItems: TRIAL_SPARRING_ROLE_ORDER.length,
      items: TRIAL_PLAN_SCRIPT_JSON_SCHEMA,
    },
    maps: {
      type: "array",
      minItems: TRIAL_GRID_MAP_NAMES.length,
      maxItems: TRIAL_GRID_MAP_NAMES.length,
      items: PLAN_MAP_JSON_SCHEMA,
    },
    matchesPerCandidate: { const: TRIAL_MATCHES_PER_CANDIDATE },
    matches: {
      type: "array",
      minItems: TRIAL_MATCHES_PER_CANDIDATE,
      maxItems: TRIAL_MATCHES_PER_CANDIDATE,
      items: PLAN_MATCH_JSON_SCHEMA,
    },
    planSha256: SHA256_JSON_SCHEMA,
  },
} as const;

/**
 * 计划的**单份 JSON 形状**（TypeScript 是形状真源，此处手工对齐）。
 *
 * 只管形状：座位/种子/地图/场序是否与事实自洽归 runner 的 `checkTrialPlan`（跨字段关系
 * 不住在 JSON Schema 里，见 `archive-meta.ts` 头注）。
 */
export const TRIAL_PLAN_JSON_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  ...TRIAL_PLAN_JSON_SHAPE,
} as const;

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
 * v1 填得少（3 场、单图、候选恒 0 号位、三份基准脚本），v4 填满网格（8 场、两张图、
 * 四份钉死的存档陪练里每场三份在座、候选在四个座位各坐两次）。两版**形状相同**：`version`
 * 升号，`matchesPerCandidate` 与 `matches` 的长度随之变大，`scripts` 换成四份陪练、`maps` 变两张。
 *
 * v2 是**已作废的中间版**（四份陪练里有一份是「在位」，即该模型自己的最近一次冻结存档，
 * 四份轮空一份凑 32 场）。那一档把对手与候选自己的历史绑在一起，量到的不是「对固定陪练
 * 能打多少」；v3 把它删掉，对手恒为三份钉死的存档。
 *
 * v3 也是历史版：三份陪练每场都在座，四座位轮转 × 两图。它的问题是「对手只有三份」——
 * 三份固定陪练可以被针对着调优，调出来的东西在真实赛季里不成立。v4 把陪练池扩到四份，
 * 每场仍只有四个座位（候选 + 三份陪练），四种三份在座的组合各跑两张图，场数仍是 8。
 * 旧 v2 / v3 计划不迁移、不回填，读入端按 `version` 拒读（`TRIAL_PLAN_JSON_SHAPE` 的
 * `version` 是 `const`，重建也由 `checkTrialPlan` 判）。
 *
 * ── 计划里的对手 id 是**角色限定**的 ──
 *
 * 候选模型自己可能就是四份陪练之一（给 `deepseek-v4.1-flash` 生成时，候选与次强那一份是
 * 同一个模型的两份字节），所以 id 不是裸 slug，而是 `<role>:<slug>`（`upper:deepseek-v4.1-flash`）。
 * `role` 仍单列；`seats` 引用角色限定 id。同一 slug 允许按角色重复出现。
 *
 * ── 版本怎么读 ──
 *
 * `version` 是计划的**形状契约**版本，不是观测行的版本（观测行另有 `version`）。
 * 历史存档（`optimization.version: 1`）没有 `plan` 字段是正常的：读取端明确报
 * 「版本 1、无计划字段」，不迁移、不回填（见 runner 侧 `archiveTrialPlanOf`）。
 */

/** 计划形状版本。v1 = 三场单图试跑；v4 = 四陪练三选一 × 两图的网格（8 场）。 */
export const TRIAL_PLAN_VERSION = 4 as const;

/**
 * 陪练角色：`benchmark` 属 v1 的历史取值（三份基准脚本），网格只用后四种。
 *
 * 后四个按**强弱序**排：`top` 最强 / `upper` 次强 / `lower` 次弱 / `last` 最弱。
 * 序是身份的一部分（座位号 = 角色序，见 `TRIAL_SPARRING_ROLE_ORDER`），不是显示顺序。
 * v3 的 `mid` 在四档里说不清是「偏强」还是「偏弱」，所以并进序数名。
 */
export const TRIAL_SPARRING_ROLES = ["benchmark", "top", "upper", "lower", "last"] as const;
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
  /** 对手们（不含候选）；网格 v4 恒为四份陪练，顺序即角色序（榜首 → 次强 → 次弱 → 末位）。 */
  readonly scripts: readonly TrialPlanScript[];
  readonly maps: readonly TrialPlanMap[];
  readonly matchesPerCandidate: number;
  readonly matches: readonly TrialPlanMatch[];
  readonly planSha256: string;
};

/**
 * ── 历史（v1）取值：读旧观测与旧档时用，不参与评测网格的构造 ──
 *
 * 网格的种子、地图、座位都由 `buildTrialPlan` 从事实派生（每格一个固定种子），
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
 * ── 评测网格（v4）的维度与固定取值 ──
 *
 * 网格 = 组合 × 地图，每个格子恰好一场；种子**不是维度**，每格一个固定值。
 *
 * 「组合」= 四份陪练里**哪三份在座**（四人局 = 候选 + 三份陪练）。四份里轮空一份，
 * 于是恰好四种组合；组合 `i` 附加「候选坐第 `i` 号座位」，候选因此在四个座位上各坐两次。
 * 座位偏置因此不是靠多跑几场摊平的，是靠组合顺序与候选座位一一对应消掉的。
 */

/**
 * 网格的三张地图（2026-11-02 拍定两张，2026-12 加第三张）：走廊窄口 + 开阔平原 + 环形通路；
 * `fortress-core` 暂不用。
 *
 * 加第三张是为了压噪声：8 场的均分标准差约是 32 场的 2 倍（见 `TRIAL_MATCHES_PER_CANDIDATE`），
 * 12 场把它降到 8 场的 √(2/3) ≈ 0.82 倍。
 *
 * 选 `ring-road` 而不是剩下三张，是因为拓扑要是**第三种**：现有两张一张是「线」（长墙把场切开）、
 * 一张是「面」（几乎无墙），`ring-road` 是「环」——抢点必须绕行，与「穿墙直扑」和「开阔对撞」
 * 都不是一回事。它与现有两张的墙体 Jaccard 是 0.023，四张候选里最低的两张之一。
 */
export const TRIAL_GRID_MAP_NAMES = ["corridor-split", "open-clash", "ring-road"] as const;

/**
 * 组合数：四份陪练里三份在座的组合数（C(4,3) = 4）。
 *
 * 它与座位数**数值相同**不是巧合而是本网格的前提：组合 `i` 让候选坐座位 `i`，所以
 * 「组合数 = 座位数」成立时候选座位才被一一定住。两者一旦不等（比如陪练池扩到五份），
 * 这条对应关系就断了，得重新设计座位分配——`buildTrialPlan` 有一条断言拦这件事。
 *
 * 场序（`matchIndex`）与种子都由它乘出来，所以它是常量而不是从陪练表推出来的变量。
 */
export const TRIAL_GRID_COMBO_COUNT = 4 as const;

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
 * 网格场数：4 组合 × 3 图 = 12。
 *
 * 座位**不是**乘数：候选坐哪由组合号定（见 `TRIAL_GRID_COMBO_COUNT`），每个组合里候选只坐
 * 一个座位，所以 4 个组合已经把四个座位各占三次（每个组合三张图）。
 *
 * ── 12 场仍比 32 场噪声大：这一条是取舍，不是遗漏 ──
 *
 * 每次 `evaluate` 的名次积分平均是 12 场的均值，单场 0..3 分的抖动因此比 32 场时大：方差按
 * 场数反比缩放，标准差约 1.6 倍（12 场对 32 场）。所以**两次评测之间的小幅涨落不足以说明
 * 策略变好**——判断要看对差表里逐格的方向是否一致，别把一次 0.1 的均分变化当成结论。座位
 * 偏差靠 4 个组合各坐一个座位摊平；三张图各 4 场，图间差异同样只由组合轮换消减。
 */
export const TRIAL_MATCHES_PER_CANDIDATE = TRIAL_GRID_COMBO_COUNT * TRIAL_GRID_MAP_NAMES.length;

/** 对手 id 的角色限定分隔符（`top:claude-opus-5-5`）；见文件头注。 */
export const TRIAL_SCRIPT_ID_SEPARATOR = ":" as const;

/** v1 四方身份：下标即座位（候选 0 号位 + 三个基准）。报告侧读旧观测时用它。 */
export const TRIAL_PLAYER_IDS = [TRIAL_CANDIDATE_ID, ...TRIAL_BENCHMARK_IDS] as const;

/**
 * ── 陪练池：四份**钉死**的身份（不随榜单滚动重算） ──
 *
 * 强强序是这份表的全部意义：阵容有梯度才量得出「对强弱各有几分」，而四份恰好卡在四个
 * 能分开的档次上。
 *
 * | 席位 | 模型 | 依据 |
 * |---|---|---|
 * | 榜首 `top` | claude-opus-5-5 | s2 第 1（均分 2.72 / 915 分） |
 * | 次强 `upper` | deepseek-v4.1-flash | s2 第 3（均分 1.85 / 622 分） |
 * | 次弱 `lower` | minimax-m3.1-flash | s2 第 6（均分 1.36 / 456 分） |
 * | 末位 `last` | ernie-5.5-flash-preview | 未上榜（2026-11-26 新档） |
 *
 * 名次来源：`runs/2026-11-02T04-53-46-815Z`（规则 v2、season-s2、840 局，四人同桌逐场记账，
 * 四人的出场次数与座位分布相同，所以它们的均分是**同一把尺子**上的读数）。三档线性分开：
 * 2.72 / 1.85 / 1.36，相邻差 0.87 与 0.49，比 s2 报告里相邻名次的噪声区间大一个量级。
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
 * ── 次强为什么是 `deepseek-v4.1-flash`，为什么钉那一档 ──
 *
 * 它是 s2 名册里的第 3，正卡在榜首与次弱之间：四份因此是「#1 / #3 / #6 / 弱」四个可分的
 * 档，而不是往三份里硬塞一份同档的。
 *
 * 钉的存档是 `archive/deepseek-v4.1-flash/2026-12-06T10-28-58-092Z`——它在 disk 上剩下的
 * 那些档里是**最新的一份**，也正是 season-s7 名册点的那一份（`season.yaml` 的
 * `participants`）：拿它当陪练，同族候选面对的「旧我」就是赛季里真实在打的那一版，而不是
 * 某个早已不在名册上的中间轮。它自己的最后一次 `evaluate` 是 8 场 19 分（均分 2.375），
 * 落在榜首那档之下、次弱那档之上——与 s2 的定位一致（各自网格的口径不同，只用来排除
 * 「这一档已经不在那个档次上」，不用来给四份排序）。
 *
 * **候选恰好就是这份模型时会发生什么**：计划把对手写成角色限定 id
 * （`upper:deepseek-v4.1-flash`），候选的身份是它自己编译产物的摘要，两者不撞名；同族的
 * 那个陪练是**冻结旧档**，不是正在被生成的这一份。报告把两者分开写（见
 * `packages/runner/src/archive-report.ts` 的同族注）。
 *
 * 四份就是全部对手：对手集合只在强弱轴上铺开，不掺「候选自己的历史版本」——
 * 那一档量到的是「跟自己比」，与「对固定陪练能打多少」不是同一件事，且它会随本机 `archive/`
 * 里有什么而变，同一份脚本换台机器就能换出一张不同的网格。
 *
 * 身份是**数据**，不是「按赛季名次自动挑」：榜单滚动不改这里。要换池子就改这份表并重算摘要——
 * 计划摘要覆盖 `scriptSha256`，所以换一份脚本必然换计划身份（见 `packages/runner/src/trial-plan.ts`）。
 * `scriptSha256` 是 `script.js` **字节**的 sha256（复算认编译产物，与存档 meta 的 `scriptSha256`
 * 同一口径），由装载方现算并与这里比对，不符即拒绝。
 */

/** 榜单侧的四份钉死身份（`benchmark` 是 v1 的历史取值，不在网格里）。 */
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

/** 榜首 / 次强 / 次弱 / 末位四份钉死的身份（顺序即计划里 `scripts` 的顺序）。 */
export const TRIAL_SPARRING_LADDER = [
  {
    role: "top",
    id: "claude-opus-5-5",
    runId: "2026-10-16T08-40-12-578Z",
    scriptSha256: "899b957f894bf706c710e90fa84bfeaafccbdd82c3c3f75f8c296ad84deface7",
  },
  {
    role: "upper",
    id: "deepseek-v4.1-flash",
    runId: "2026-12-06T10-28-58-092Z",
    scriptSha256: "dc273b70683f3d1c980103bcafcc8a7b20e7553d097a22bfe0c8b750b4cb9384",
  },
  {
    role: "lower",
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

/**
 * 计划里四份陪练的顺序：榜首 → 次强 → 次弱 → 末位。
 *
 * 这个顺序**就是座位号**：网格里第 k 号角色恒坐第 k 号座位，组合 k 让它轮空、候选补进第 k 号
 * 座位（见 runner 的 `buildTrialPlan`）。所以顺序换了就是另一张网格，`planSha256` 跟着换。
 */
export const TRIAL_SPARRING_ROLE_ORDER = ["top", "upper", "lower", "last"] as const;

/**
 * 角色 → 中文讲法：**全仓只有这一份**。
 *
 * 两个消费方（runner 的 `sparring-pool.ts` 拼拒收理由、gen 的 `observations.ts` 渲染反馈）从这里取，
 * 不再各自抄一份：多抄的那份在改四档时不会跟着动，而它长在**给人看的文本**里，漂了也没有断言会红。
 * 取值与 `docs/gdd.md` 的排行榜口径一致（`benchmark` 是 v1 的历史取值，只出现在旧计划里）。
 *
 * `satisfies Record<TrialSparringRole, string>` 把「五档缺一档」按在编译期：加角色时这里不补就编不过。
 */
export const TRIAL_SPARRING_ROLE_LABELS = {
  benchmark: "基准",
  top: "榜首",
  upper: "次强",
  lower: "次弱",
  last: "末位",
} as const satisfies Readonly<Record<TrialSparringRole, string>>;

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

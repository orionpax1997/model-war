/**
 * 候选及格线:生成管线**收下一个候选之前**的四道判据。
 *
 * ── 为什么它在候选筛选层,不在 agent 工具层 ──
 *
 * 这四条问的是「这版脚本能不能打」,不是「这次工具调用合不合法」。`evaluate` 服务管的是后者
 * (编译、静态校验、观测齐不齐、预算触不触限),拦下来的那些**不产出候选**、把原因回给模型;
 * 而及格线判的是一个**已经有成绩**的候选值不值得进档案。两件事的读者、处方、时机都不同,
 * 混在工具层会让「跑完了但打不了」看起来像「这次调用写错了」。
 *
 * 所以本模块只有纯函数:输入是逐场事实,输出是收/拒与拒收理由。读盘(观测行、网格汇总)在
 * `pipeline.ts` 的评分接缝里,判决在这里。
 *
 * ── 阈值是数据定的,不是拍脑袋定的 ──
 *
 * 判据里的 tick 下限(`CANDIDATE_SURVIVAL_FLOOR_TICKS`)由盘上已有观测样本统计出来。统计口径与结论:
 *
 * - **样本**:`archive/<slug>/observed-*.jsonl` 共 83 份 = 83 轮候选评测、1240 局、15 个模型
 *   (2026-11-26 ～ 2026-12-07)。这一批全部是 v1 观测行(按兵种分解的 `productionOrders` 尚未落盘)。
 * - **量的是哪一格**:候选座位的**存活窗口** `actionFacts.observedTicks`,不是该局的
 *   `terminalSummary.tick`。后者是整局长度(由胜者或超时决定),候选可能在第 137 tick 就死了、
 *   而那一局跑到 286;「秒崩」问的是候选自己活了多久。1240 局里 934 局满足
 *   `observedTicks = eliminatedAtTick + 1`、302 局「活到最后」满足 `observedTicks = tick`
 *   (另有 4 局差 2 tick,是异常淘汰的边界,量级上不影响分布)。
 * - **秒崩档**:按轮(每轮 8 局)聚合,8 局存活窗口**全部** < 171 的有 26 轮,窗口上界最大 169
 *   (step-5 一轮、deepseek 一轮);这 26 轮的均分落在 0.00 ～ 0.50,其中 15 轮 0.00 且八局全垫底。
 * - **健康档**:qwen4-max 三轮的每轮**下限**是 181 / 249 / 257;全盘只有 8 轮做到「每局都活过
 *   176」,这 8 轮的均分最低 1.125。这两条正是票里给的两个参考点,按存活窗口这一格逐条对上了。
 * - **分界**:169 ～ 181 之间只有一轮落进去(deepseek 的 171:八局 137..171、零攻击、均分 1.00),
 *   它既不是健康候选也不是秒崩样本。取 `176`:离最长的「全短」样本(171)与最短的健康样本
 *   (181)各 5 tick,两边样本都还在原位。
 * - **两个反例**(说明这个数不是随手挑的):分界抬到 201 会连带拒掉 deepseek 那轮(窗口上界 171、
 *   均分 1.00),那是「弱」不是「秒崩」;压到 169 以下就放过了 step-5 的 169 那一轮,而那正是
 *   八局全垫底、0.00 分的一轮。
 * - **样本够用,所以没有补跑生成**:秒崩档的上界与健康档的下界之间只隔一轮,分界不必外推。
 *
 * ── 「零军队」为什么必须并上产线分解 ──
 *
 * 只看终局存活单位会把「打到最后一个不剩」误判成「只剩农民」:盘上 47 轮的 8 局终局战斗单位
 * 全为 0,其中 **9 轮均分 ≥ 1.0**(最高 2.06,那一轮的候选八局都活到最后、终局只剩农民;另有
 * 一轮均分 1.375、打了 816 次攻击)。所以这一条要求两个事实同时成立:整局**没有造过**战斗单位
 * (产线订单的 melee/ranged/cavalry 全为 0)**且**终局没有战斗单位。前者只有 v2 观测行有;v1 行
 * (以及缺席的 `actionFacts`)读不出来,这一条就不触发——缺证据不构成本条拒收理由,新的生成
 * 恒写 v2,所以生产路径上它是有效的。
 *
 * ── 经济判据为什么是「八局平均」而不是「每局都」 ──
 *
 * 前四条都是「每一局都满足」;这一条不是,它看的是**网格平均**。逐局这一格分不开:
 * 健康档也有单局采 0～40 的崩局(deepseek 一轮的下限只有 20、qwen4-max 一轮的下限 307,
 * 而另一轮的下限是 280),低档的逐局上界同样是 40——两条分布在逐局上完全重叠,
 * 任何「每局都低于 X」的线都会误伤健康档的个别崩局。按轮聚合成平均,间隙才出来。
 *
 * 量的是 `actionFacts.effects.harvestedAmount`(真正采到手的资源),**不是** `economyDeadAtTick`:
 * 后者的判据是「一个农民都不剩 且 资源 < worker.cost」(`engine/src/processor/economy.ts`),
 * 它答的是「钱花光了吗」,不是「赚到钱了吗」。产线 91.7% 是农民的候选永远不会经济死亡——
 * 它只是不去采矿,而这一条正是为那种形状设的。
 *
 * 统计口径与结论(86 份 `observed-*.jsonl`、按轮聚合、每轮 8 局):
 *
 * - **低档**:八局平均 0 ～ 20.0 共 11 轮(gpt-6-luna 两轮 0 / 6.7、step-5 三轮 1.1 / 2.1 / 20.0、
 *   minimax 0.9、hy4-flash 5.0、deepseek 7.5 / 11.1、mimo 15.4),这些轮的攻击次数落在 0 ～ 8.4。
 * - **30.0 那一批**(step-5 两轮、claude-haiku、mimo 两轮)攻击**全为 0**,已被 `no-attack` 拦下,
 *   所以这一条不重复承担它们。
 * - **有攻击的弱档从 35.0 起**(mimo-v2.6-pro 6.9 次、step-5 15.8 次、ernie 13.7 次),它们是「弱」
 *   不是「经济没转」,不该被这一条拒掉。
 * - **健康下界 85.1**(ernie 一轮,攻击 20.5、交付 38.1)。
 * - **分界取 25**:离低档上界(20.0)与下一档(30.0)各 5,两端样本都还在原位。
 *
 * ── 未知不等于零 ──
 *
 * 任何一格事实缺席(观测行没有 `actionFacts`、v1 行没有产线分解、终局摘要缺失)都让**依赖它的
 * 那一条**不触发,而不是当成「零」把候选拒掉。缺场的候选在上游(`missingTrialGridMatches`)
 * 就已经不产出候选了,这里不替它做决定。
 *
 * ── 拒收之后 ──
 *
 * 拒收的候选不进候选序(也就不会成为冻结的那一版),理由由 `pipeline.ts` 拼进既有失败档的
 * `message` / `diagnostics`,不新增文件形状。整个会话一个候选都没过线时,走的仍是「零候选」
 * 那条失败档路径。
 */

import type { TrialObservationLine, TrialPlan, TrialUnitTable } from "@model-war/schema";

/**
 * 候选存活窗口的下限(tick):低于它就是「秒崩」,高于等于它就是「活得够久」。
 *
 * 取值与依据见文件头注(83 轮 / 1240 局:最长的「全短」样本 171、最短的健康样本 181,分界取 176)。
 * 改这个数之前先重跑一遍那份统计——它替代的正是「魔法数」。
 */
export const CANDIDATE_SURVIVAL_FLOOR_TICKS = 176;

/**
 * 候选的**八局平均**采集量下限(资源/局):低于它就是「经济从未真正运转」。
 *
 * 取值与依据见文件头注(低档上界 20.0、下一档 30.0 攻击全零、健康下界 85.1,分界取 25)。
 * 它与 `CANDIDATE_SURVIVAL_FLOOR_TICKS` 一样是数据定的,改之前先重跑那份统计。
 */
export const CANDIDATE_HARVEST_FLOOR_PER_MATCH = 25;

/** 战斗单位三兵种;worker 不算(`spawnUnit` 造农民是经济,不是军队)。 */
const combatUnitsOf = (units: TrialUnitTable): number => units.melee + units.ranged + units.cavalry;

/**
 * 一局的判决只读后五格事实。`matchIndex` 是这一格的键(对应观测行的那一场):判决不看它,
 * 但它让理由与调试能对回具体哪一场。
 *
 * 每个字段的 `undefined` 都是**未知**,不是零(理由见文件头注)。
 */
export type CandidateMatchFacts = {
  readonly matchIndex: number;
  /** 候选座位这一局的名次(1..4);终局摘要缺席 = 未知。 */
  readonly rank: number | undefined;
  /** 候选座位的存活窗口 `actionFacts.observedTicks`;行动事实缺席 = 未知。 */
  readonly survivalTicks: number | undefined;
  /** 整局 `attack` 的调用次数;行动事实缺席 = 未知。 */
  readonly attackCalls: number | undefined;
  /** 终局仍在场的战斗单位(melee+ranged+cavalry);终局摘要缺席 = 未知。 */
  readonly survivingCombatUnits: number | undefined;
  /** 整局开始的战斗单位产线订单(melee+ranged+cavalry);v1 观测行没有这一栏 = 未知。 */
  readonly producedCombatUnits: number | undefined;
  /** 整局真正采到手的资源量;行动事实缺席 = 未知。 */
  readonly harvestedAmount: number | undefined;
};

/** 五条拒收理由;顺序即声明顺序,也就是一条候选同时踩几条时列出来的顺序。 */
export const CANDIDATE_REJECTIONS = [
  "no-combat-units",
  "all-short-matches",
  "no-attack",
  "no-economy",
  "all-last-place",
] as const;

export type CandidateRejection = (typeof CANDIDATE_REJECTIONS)[number];

export type CandidateVerdict =
  | { readonly passed: true; readonly reasons: readonly [] }
  | { readonly passed: false; readonly reasons: readonly CandidateRejection[] };

/**
 * 逐场事实:把观测行与计划投影成判决要读的那五格。
 *
 * 座位从**计划**取(`match.candidateSeat`),不认「候选恒 0 号位」:网格里候选在四个座位轮转,
 * 而观测行的座位身份已由读入端按计划校验过,所以这里只做投影,不重新裁决。
 */
export const candidateMatchFactsOf = (
  readings: readonly TrialObservationLine[],
  plan: TrialPlan,
): readonly CandidateMatchFacts[] =>
  plan.matches.map((match) => {
    const reading = readings.find((line) => line.matchIndex === match.matchIndex);
    const terminal = reading?.terminalSummary;
    const player = terminal?.players[match.candidateSeat];
    const facts = reading?.actionFacts;
    return {
      matchIndex: match.matchIndex,
      rank: player?.rank,
      survivalTicks: facts?.observedTicks,
      attackCalls: facts?.calls.attack,
      survivingCombatUnits: player === undefined ? undefined : combatUnitsOf(player.survivingUnits),
      // v1 行只有 `productionOrdersStarted` 总数,分不出兵种,所以按「未知」记。
      producedCombatUnits: facts?.version === 2 ? combatUnitsOf(facts.productionOrders) : undefined,
      harvestedAmount: facts?.effects?.harvestedAmount,
    };
  });

/** 「每一局都满足」。空集不算:一格事实都没有时不构成任何拒收理由(缺场在上游已拦)。 */
const everyMatch = (
  facts: readonly CandidateMatchFacts[],
  test: (fact: CandidateMatchFacts) => boolean,
): boolean => facts.length > 0 && facts.every(test);

/**
 * 八局平均采集量;任何一局缺席就是未知(不拿「已知的那几局」冒充平均)。
 *
 * 这是唯一一条不按 `everyMatch` 走的判据,理由见文件头注:逐局分布重叠,只有按轮聚合才有间隙。
 */
const averageHarvestOf = (facts: readonly CandidateMatchFacts[]): number | undefined => {
  const known = facts
    .map((fact) => fact.harvestedAmount)
    .filter((value): value is number => value !== undefined);
  if (known.length === 0 || known.length !== facts.length) return undefined;
  return known.reduce((sum, value) => sum + value, 0) / known.length;
};

/** 存活窗口已知且低于下限。 */
const shortOf = (fact: CandidateMatchFacts): boolean =>
  fact.survivalTicks !== undefined && fact.survivalTicks < CANDIDATE_SURVIVAL_FLOOR_TICKS;

/** 存活窗口已知且不低于下限。 */
const longEnough = (fact: CandidateMatchFacts): boolean =>
  fact.survivalTicks !== undefined && fact.survivalTicks >= CANDIDATE_SURVIVAL_FLOOR_TICKS;

const rules: Readonly<
  Record<CandidateRejection, (facts: readonly CandidateMatchFacts[]) => boolean>
> = {
  // 只造农民:整局没造过战斗单位,终局也没有。两个事实都必须**已知为零**(理由见文件头注)。
  "no-combat-units": (facts) =>
    everyMatch(facts, (fact) => fact.producedCombatUnits === 0 && fact.survivingCombatUnits === 0),
  // 秒崩:每一局都撑不到下限。
  "all-short-matches": (facts) => everyMatch(facts, shortOf),
  // 不打仗:一次攻击都没有,而每一局都撑过了下限(它不是在秒崩局里没来得及打)。
  "no-attack": (facts) =>
    everyMatch(facts, (fact) => fact.attackCalls === 0) && everyMatch(facts, longEnough),
  // 经济没转:八局平均采集量低于下限(口径与理由见文件头注,这是唯一一条按轮聚合的)。
  "no-economy": (facts) => {
    const average = averageHarvestOf(facts);
    return average !== undefined && average < CANDIDATE_HARVEST_FLOOR_PER_MATCH;
  },
  // 垫底:每一局都排第 4。
  "all-last-place": (facts) => everyMatch(facts, (fact) => fact.rank === 4),
};

/**
 * 判决:四条各自成立就记一条理由(不短路),一条都不成立即通过。
 *
 * 不短路是给失败档用的:一条候选常常同时踩两三条(秒崩的往往也全垫底),只报第一条会让
 * 「下一版该改什么」缺一半信息。
 */
export const judgeCandidate = (facts: readonly CandidateMatchFacts[]): CandidateVerdict => {
  const reasons = CANDIDATE_REJECTIONS.filter((rejection) => rules[rejection](facts));
  return reasons.length === 0 ? { passed: true, reasons: [] } : { passed: false, reasons };
};

/** 一组存活窗口的跨度(全部已知时才有意义:调用点都是规则已成立的那几条)。 */
const survivalSpan = (facts: readonly CandidateMatchFacts[]): string => {
  const ticks = facts
    .map((fact) => fact.survivalTicks)
    .filter((value): value is number => value !== undefined);
  if (ticks.length === 0) return "存活窗口未知";
  return `${String(Math.min(...ticks))}..${String(Math.max(...ticks))} tick`;
};

/**
 * 一条拒收理由的人话:带上支撑它的那几个数,读档案的人不必回去翻观测文件。
 *
 * 只在**规则已成立**时调用(判据先跑过),所以这里可以放心用「每一局都…」这种断言口气。
 */
export const describeCandidateRejection = (
  rejection: CandidateRejection,
  facts: readonly CandidateMatchFacts[],
): string => {
  const matches = String(facts.length);
  switch (rejection) {
    case "no-combat-units":
      return `${matches} 局都没有造过战斗单位(产线订单 melee/ranged/cavalry 全为 0),终局也没有战斗单位`;
    case "all-short-matches":
      return `每局都撑不到 ${String(CANDIDATE_SURVIVAL_FLOOR_TICKS)} tick(${matches} 局存活窗口 ${survivalSpan(facts)})`;
    case "no-attack":
      return `一次攻击都没有(${matches} 局 attack 调用合计为 0),而每局都撑过了 ${String(CANDIDATE_SURVIVAL_FLOOR_TICKS)} tick`;
    case "no-economy": {
      const average = averageHarvestOf(facts) ?? 0;
      return `${matches} 局平均只采到 ${average.toFixed(1)} 资源(不到 ${String(CANDIDATE_HARVEST_FLOOR_PER_MATCH)}),经济从未真正运转`;
    }
    case "all-last-place":
      return `${matches} 局全部垫底(名次 4/4)`;
  }
};

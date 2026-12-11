/**
 * strength:相对强度的拟合与区间(hld §8.2 的强度主榜)。
 *
 * ── 两个口径,同层并列 ───────────────────────────────────────────────────────
 *
 * `ranker.ts` 回答「每局期望得几分」:名次积分记账,纯整数,仍是报告里的参考列。
 * 本模块回答「谁更强、强多少分得出来」:把整季的四人局拟合成每名参赛者一个**相对强度**,
 * 并按局重抽样给出区间。两者**互不校准**:名次积分不是本模块的输入,本模块的输出也不回写
 * 名次积分。报告里并列展示,哪个更说明问题由读者判断。
 *
 * ── 模型:四人同场逐层 softmax 的 Plackett-Luce ──────────────────────────────
 *
 * 一局的似然不看「六对两两比较」,而是按名次分层,每层在**剩余者**上做一次 softmax:
 * 名次 1 的一层先从四人里挑出第一,名次 2 的一层在剩下三人里再挑,依此类推。四人的名次是
 * 同一局里高度相关的六对比较,展开成两两比较会把同一份证据数六遍,区间因此被算窄——
 * 所以这里不展开,似然直接建立在「层」上。
 *
 * 并列名次按**同层共享分母**处理:并列于同一名次的 t 人占同层,该层的贡献是
 * `∏_{i∈层} s_i / S^t`(`S` = 该层开始时剩余者的强度和),层内不做先后区分、也不引入额外的
 * 并列参数。全员并列的一局因此是一条「谁都一样」的证据:它把所有人的强度往中间拉,不产生
 * 无穷大,也不出现除零(见下方 MM 更新式的分母)。
 *
 * 强度用 `θ = log s` 表示,拟合用 MM(见 `fitStrengths` 的推导注释),收敛到极大似然。
 * `θ` 有整体平移的不确定性,输出一律**按参赛者的均值中心化**(`Σθ = 0`),故强度是相对的:
 * 只有差不看绝对值。
 *
 * ── 区间:按局重抽样 ─────────────────────────────────────────────────────────
 *
 * 重抽样的单位是**局**,不是「局内的对」:每次有放回地抽 `n` 局重拟一次,一局四人的结果始终
 * 一起进退,同局相关性因此天然留在重抽样里(展开成两两比较再按对重抽样会把区间算窄,正是
 * 上一节拒绝的那件事的第二个入口)。区间取 2.5% / 97.5% 百分位,并保证包住点估计。
 *
 * 抽样用**定种子**的伪随机源(下方 `makeRandom`),不用 `Math.random`:`report.json` 要求
 * 同一季跑两遍逐字节相同,随机源本身不能是那处不确定。
 *
 * ── 显示的尺度:归一化到均分尺度 ─────────────────────────────────────────────
 *
 * 主榜显示的不是 `θ` 本身,而是**对阵三名场平均对手(θ = 0)的期望名次积分**:它落在
 * `rankPoints` 的量程内(默认 `[3,2,1,0]` 即 0..3,场平均 = 1.5),与参考列的「对局均分」
 * 是同一把尺子,所以第一名还是旧表那个 2.x 的量级,读法不断裂。原始 `θ` 也进结构化输出,
 * 想自己换算的人不必反解。
 *
 * 纯度契约:无 I/O、无时钟、不读环境;同输入恒同输出(对局入参先按 `matchId` 归一序)。
 */

import {
  competitiveRankingIssue,
  DEFAULT_RANK_POINTS,
  rankPointsIssue,
  type RankedMatch,
  type RankPoints,
} from "./ranker.js";

/** 拟合口径的标识:结构化输出里用它回答「这一列是什么算出来的」。 */
export const STRENGTH_METHOD = "plackett-luce-tiered-softmax";

/** 缺省重抽样次数。200 已足够稳,再往上只是把同一份区间算得更细。 */
export const DEFAULT_BOOTSTRAP_SAMPLES = 200;

/**
 * `θ` 的取值上界(对称下界同值)。
 *
 * 极大似然在「一人全胜」这类边上不存在:`θ → +∞` 时似然仍在升。夹在 ±12 让这类退化季赛有
 * **确定且有限**的输出(`e^±12` 也离浮点溢出很远),代价是这类季赛的第一名强度被压在上界
 * ——区间同样被压住,「它到底强到哪」在表上仍然说得出口,只是不会假装有个精确值。
 */
const THETA_LIMIT = 12;

/** 点估计的迭代上限与收敛阈值(`max |Δθ|`)。正常季赛在几十步内收敛,上限只是兜底。 */
const FIT_ITERATIONS = 512;
const FIT_TOLERANCE = 1e-9;

/** 重抽样的每次拟合都从点估计热启动,少数几步即收敛;上限给足但不指望用满。 */
const BOOTSTRAP_ITERATIONS = 128;

/** 重抽样的定种子(mulberry32 的初态)。换它等于换一份区间,故写死在模块里而非配置。 */
const BOOTSTRAP_SEED = 0x5eed_51a7;

/** 百分位区间的两端。 */
const INTERVAL_QUANTILES = [0.025, 0.975] as const;

/** 一名参赛者的强度区间(显示尺度)。`null` = 没有足够证据算区间(零局者)。 */
export type StrengthInterval = {
  readonly lower: number | null;
  readonly upper: number | null;
};

/** 强度主榜的一行。 */
export type StrengthEntry = {
  readonly player: string;
  /** 参与了被统计的对局数(按局重抽样里它是重抽样的分母,报告里与「有效局数」同源不同义)。 */
  readonly matchesPlayed: number;
  /**
   * 原始强度值 = 中心化后的 `θ`(`θ = log s`,`Σθ = 0` 只对参赛者成立)。
   * 零局者恒为 0 = 场平均,它不是「算出来正好是平均」,是「没有证据」。
   */
  readonly rawStrength: number;
  /** 归一化到均分尺度的强度分(对阵场平均对手的期望名次积分),主榜显示的就是它。 */
  readonly strength: number;
  /** `strength` 的区间。零局者没有证据可说,两端都是 `null`(不是 0、不是塌成一点)。 */
  readonly interval: StrengthInterval;
  /** 名次(1 起)。按强度降序的竞争排名:强度完全相等者同名次,其后跳号。 */
  readonly rank: number;
  /**
   * 与下一名**分不出来**:本行与下一行的区间有重叠。
   *
   * 这是主榜要回答的那件事——「第 1 和第 2 差在噪声里」在表上就该看得见。末行或任一侧没有
   * 区间时为 `false`(没有区间不等于「分得出来」,渲染侧另有占位)。
   */
  readonly nextIndistinguishable: boolean;
};

export type StrengthOptions = {
  /** 赛季名册。未参赛者也会出现在输出里(参与局数 0、强度 0、区间 `null`)。 */
  readonly players: readonly string[];
  /** 名次积分表;缺省 `[3,2,1,0]`。它只决定**显示尺度**(期望名次积分的量程),不参与拟合。 */
  readonly rankPoints?: RankPoints;
  /** 重抽样次数;缺省 200。 */
  readonly bootstrapSamples?: number;
};

/**
 * `report.json` 的强度段:算法标识 + 逐参赛者的强度与区间。
 *
 * `method` 与 `bootstrapSamples` 是**取证**:同一张表可以换算法或换重抽样次数算出来,读数
 * 不带着这两个参数就没法判断它是怎么来的。区间由定种子重抽样产出,故同季重跑逐字节相同。
 */
export type StrengthBoard = {
  readonly method: string;
  readonly bootstrapSamples: number;
  readonly entries: readonly StrengthEntry[];
};

/** 一局被预处理成的东西:按名次升序的层,每层带它在**当时**的剩余者集合(risk set)。 */
type PreparedTier = {
  /** 同层的人(并列名次共享它)。 */
  readonly members: readonly number[];
  /** 该层开始时的剩余者 = 本层 + 之后各层的全体。 */
  readonly risk: readonly number[];
};

type PreparedMatch = {
  readonly tiers: readonly PreparedTier[];
};

/** 一局按名次升序切成的层;每层就是并列于同一名次的那几个人(按入参座位序)。 */
type RawMatch = readonly (readonly string[])[];

/**
 * 由整季对局事实拟出每名参赛者的相对强度与区间(纯函数)。
 *
 * 输入与 `rankSeason` 同一形状(`RankedMatch`:一局 + 每座位名次),因此调用方不必为两个口径
 * 各造一份输入。失败局由调用方剔除(与 `rankSeason` 同一条纪律):**缺场不该被当成零分**
 * ——没进 `matches` 的局不进任何人的分母,那名参赛者的 `matchesPlayed` 自然更低。
 *
 * 输出行序按强度降序(同强度按参赛者名升序稳定排序),覆盖 `options.players` 全体。
 */
export const rankByStrength = (
  matches: readonly RankedMatch[],
  options: StrengthOptions,
): readonly StrengthEntry[] => {
  const rankPoints = normalizedRankPoints(options.rankPoints);
  const samples = options.bootstrapSamples ?? DEFAULT_BOOTSTRAP_SAMPLES;
  if (!Number.isInteger(samples) || samples < 1) {
    throw new Error(
      `bootstrapSamples 必须是不小于 1 的整数,实际 ${String(options.bootstrapSamples)}`,
    );
  }

  // ── 归一序:先排序再拟,浮点累加顺序才与入参顺序无关(纯函数契约的可验证形态)──
  const prepared = [...matches]
    .sort((left, right) => left.matchId.localeCompare(right.matchId))
    .map((match) => ({ matchId: match.matchId, tiers: prepareMatch(match) }));

  // 名册在前(按名升序),对局里出现但不在名册里的参赛者补在后面:两种身份都不丢。
  const roster = [...new Set(options.players)].sort((left, right) => left.localeCompare(right));
  const extras = new Set<string>();
  for (const { tiers } of prepared) {
    for (const tier of tiers) {
      for (const player of tier) {
        extras.add(player);
      }
    }
  }
  const players = [...roster, ...[...extras].filter((player) => !roster.includes(player)).sort()];
  const indexOfPlayer = new Map(players.map((player, index) => [player, index]));
  const indexed = prepared.map(({ matchId, tiers }) => indexMatch(tiers, indexOfPlayer, matchId));
  const plays = playsOf(indexed, players.length);

  const pointTheta = fitStrengths(
    indexed,
    players.length,
    plays,
    new Float64Array(players.length),
    FIT_ITERATIONS,
  );

  const scores = bootstrapScores(indexed, players.length, pointTheta, rankPoints, samples);

  const entries = players.map((player, index): StrengthEntry => {
    const point = expectedPointsOf(pointTheta[index] ?? 0, rankPoints);
    const drawn = scores[index] ?? [];
    return {
      player,
      matchesPlayed: plays[index] ?? 0,
      rawStrength: pointTheta[index] ?? 0,
      strength: point,
      interval: intervalOf(drawn, point),
      rank: 0,
      nextIndistinguishable: false,
    };
  });

  return orderedByStrength(entries);
};

/**
 * `report.json` 的强度段:拟合一遍,连算法标识与重抽样次数一起包成可序列化的那一块。
 *
 * 报告侧只调它一次(名次积分的参考列另走 `rankSeason`):两个口径各自独立算,谁也不拿谁当输入。
 * 格式化与取舍不在这里——这里只保证「读数 + 它是怎么算出来的」一起落地。
 */
export const strengthBoardOf = (
  matches: readonly RankedMatch[],
  options: StrengthOptions,
): StrengthBoard => ({
  method: STRENGTH_METHOD,
  bootstrapSamples: options.bootstrapSamples ?? DEFAULT_BOOTSTRAP_SAMPLES,
  entries: rankByStrength(matches, options),
});

/** 锚定强度口径的标识:结构化输出里用它回答「这一列锚在哪个冻结阵容上算的」。 */
export const ANCHORED_STRENGTH_METHOD = "plackett-luce-anchored";

/**
 * `report.json` 的锚定强度段:算法标识 + 冻结锚阵容 + 逐参赛者的锚定读数。
 *
 * 与 `strength` 段的关系:同一套 Plackett-Luce,只是对局子集与中心化范围被钉死——
 * 锚内成员只用四人全在锚内的对局拟合、并按锚均值中心化;非锚成员只用对阵锚的对局
 * 单独估参、锚参数不动。加新模型不进入锚成员的似然也不改中心,故锚内读数恒定;
 * 代价是新模型打锚成员的局不回流改进锚成员的精度(见 `anchoredStrengthBoardOf`)。
 */
export type AnchoredStrengthBoard = {
  readonly method: string;
  readonly bootstrapSamples: number;
  /** 冻结锚阵容(按名升序)。换这份名单等于换一版指数,配置里改它须连同理由一起改。 */
  readonly anchors: readonly string[];
  readonly entries: readonly StrengthEntry[];
};

export type AnchoredStrengthOptions = StrengthOptions & {
  /** 冻结锚阵容:必须是 `players` 的子集、至少 4 名(四人全锚内至少要有一局的可能)。 */
  readonly anchors: readonly string[];
};

/**
 * 一名非锚成员对固定锚参数的一参数 MM 拟合:轮换更新时只动这一人的 θ。
 *
 * 更新式同 `fitStrengths` 的逐人步(`θ ← θ + log(w/c)`,`c_i = Σ t·s_i/S⁰`),只是分母
 * `S⁰` 里锚成员的强度是钉死的常数、只有本人的 `s` 在变。零局(没有对阵锚的局)恒为 0 =
 * 没有证据,同主榜的零局纪律。
 */
const fitOneAgainstFixed = (
  matches: readonly PreparedMatch[],
  fixedTheta: Readonly<Float64Array>,
  player: number,
  initial: number,
): number => {
  let plays = 0;
  for (const match of matches) {
    for (const tier of match.tiers) {
      if (tier.members.includes(player)) {
        plays += 1;
      }
    }
  }
  if (plays === 0) {
    return 0;
  }
  let theta = Math.min(THETA_LIMIT, Math.max(-THETA_LIMIT, initial));
  for (let step = 0; step < FIT_ITERATIONS; step += 1) {
    const strength = Math.exp(theta);
    let exposure = 0;
    for (const match of matches) {
      for (const tier of match.tiers) {
        if (!tier.risk.includes(player)) {
          continue;
        }
        let denominator = strength;
        for (const member of tier.risk) {
          if (member !== player) {
            denominator += Math.exp(fixedTheta[member] ?? 0);
          }
        }
        exposure += (tier.members.length * strength) / denominator;
      }
    }
    const next = Math.min(
      THETA_LIMIT,
      Math.max(-THETA_LIMIT, theta + Math.log(plays / (exposure || Number.MIN_VALUE))),
    );
    const delta = Math.abs(next - theta);
    theta = next;
    if (delta < FIT_TOLERANCE) {
      break;
    }
  }
  return theta;
};

/**
 * 锚定强度:在各名成员外加了「身份冻结」的一条口径上拟合(纯函数,契约同 `rankByStrength`)。
 *
 * 不变性来自构造而非承诺:锚内成员的点估计只读四人全在锚内的对局、中心化只对锚做,
 * 非锚成员的对局根本不进这份似然;非锚成员的估计只读自己对阵锚的对局且锚参数钉死。
 * 任何新成员、以及新成员彼此之间的对局都不在输入里,加进来只多一行、不改旧行。
 * 反过来不变性不覆盖换版:锚成员换存档(锚内对局变)或改锚名单,都等于一版新指数。
 *
 * 每行 `matchesPlayed` 是该行拟合实际吃进去的局数(锚成员为锚内局数、非锚为对阵锚局数),
 * 与 `standings` 的有效局数不同义,同主榜 `matchesPlayed` 的旧纪律。
 */
export const anchoredStrengthBoardOf = (
  matches: readonly RankedMatch[],
  options: AnchoredStrengthOptions,
): AnchoredStrengthBoard => {
  const rankPoints = normalizedRankPoints(options.rankPoints);
  const samples = options.bootstrapSamples ?? DEFAULT_BOOTSTRAP_SAMPLES;
  if (!Number.isInteger(samples) || samples < 1) {
    throw new Error(
      `bootstrapSamples 必须是不小于 1 的整数,实际 ${String(options.bootstrapSamples)}`,
    );
  }
  const anchors = [...new Set(options.anchors)].sort((left, right) => left.localeCompare(right));
  if (anchors.length < 4) {
    throw new Error(`锚阵容至少要有 4 名成员(四人全锚内),实际 ${anchors.length} 名`);
  }

  // ── 名册同 `rankByStrength`:名册在前、对局里多出来的补在后面(两种身份都不丢)──
  const roster = [...new Set(options.players)].sort((left, right) => left.localeCompare(right));
  const prepared = [...matches]
    .sort((left, right) => left.matchId.localeCompare(right.matchId))
    .map((match) => ({
      matchId: match.matchId,
      standings: match.standings,
      tiers: prepareMatch(match),
    }));
  const extras = new Set<string>();
  for (const { tiers } of prepared) {
    for (const tier of tiers) {
      for (const player of tier) {
        extras.add(player);
      }
    }
  }
  const players = [...roster, ...[...extras].filter((player) => !roster.includes(player)).sort()];
  const anchorSet = new Set(anchors);
  for (const anchor of anchors) {
    if (!players.includes(anchor)) {
      throw new Error(`锚阵容成员 ${anchor} 不在本季参赛者名单里`);
    }
  }

  // ── 锚内拟合:子集 = 四个座位全在锚内的局;下标只在锚内重编,中心化自然只对锚成立 ──
  const anchorIndexOf = new Map(anchors.map((player, index) => [player, index]));
  const anchorMatches = prepared
    .filter(({ standings }) => standings.every((standing) => anchorSet.has(standing.player)))
    .map(({ matchId, tiers }) => indexMatch(tiers, anchorIndexOf, matchId));
  const anchorPlays = playsOf(anchorMatches, anchors.length);
  const anchorTheta = fitStrengths(
    anchorMatches,
    anchors.length,
    anchorPlays,
    new Float64Array(anchors.length),
    FIT_ITERATIONS,
  );

  // ── 非锚成员:只对「本人 + 三个锚」的局一参数拟合,锚 θ 钉死在全名册下标下 ──
  const fullIndexOf = new Map(players.map((player, index) => [player, index]));
  const fixedTheta = new Float64Array(players.length);
  anchors.forEach((player, anchorIndex) => {
    const fullIndex = fullIndexOf.get(player) ?? 0;
    fixedTheta[fullIndex] = anchorTheta[anchorIndex] ?? 0;
  });
  type NewcomerFit = {
    readonly player: string;
    readonly index: number;
    readonly matches: readonly PreparedMatch[];
    readonly plays: number;
    readonly theta: number;
  };
  const newcomers: NewcomerFit[] = [];
  for (const player of players) {
    if (anchorSet.has(player)) {
      continue;
    }
    const index = fullIndexOf.get(player) ?? 0;
    const own = prepared
      .filter(
        ({ standings }) =>
          standings.some((standing) => standing.player === player) &&
          standings.every(
            (standing) => standing.player === player || anchorSet.has(standing.player),
          ),
      )
      .map(({ matchId, tiers }) => indexMatch(tiers, fullIndexOf, matchId));
    const plays = playsOf(own, players.length)[index] ?? 0;
    newcomers.push({
      player,
      index,
      matches: own,
      plays,
      theta: fitOneAgainstFixed(own, fixedTheta, index, 0),
    });
  }

  // ── 区间:锚与非锚各在自己的对局子集上按局重抽(定种子,同一份输入逐字节可复现)──
  const drawnAnchors: number[][] = Array.from({ length: anchors.length }, () => []);
  const drawnNewcomers = newcomers.map(() => [] as number[]);
  const random = makeRandom(BOOTSTRAP_SEED);
  if (anchorMatches.length > 0) {
    for (let sample = 0; sample < samples; sample += 1) {
      const picked: PreparedMatch[] = [];
      for (let draw = 0; draw < anchorMatches.length; draw += 1) {
        picked.push(anchorMatches[Math.floor(random() * anchorMatches.length)] as PreparedMatch);
      }
      const plays = playsOf(picked, anchors.length);
      const theta = fitStrengths(picked, anchors.length, plays, anchorTheta, BOOTSTRAP_ITERATIONS);
      for (let anchorIndex = 0; anchorIndex < anchors.length; anchorIndex += 1) {
        if ((plays[anchorIndex] ?? 0) === 0) {
          continue;
        }
        drawnAnchors[anchorIndex]?.push(expectedPointsOf(theta[anchorIndex] ?? 0, rankPoints));
      }
    }
  }
  newcomers.forEach((newcomer, newcomerIndex) => {
    if (newcomer.matches.length === 0) {
      return;
    }
    for (let sample = 0; sample < samples; sample += 1) {
      const picked: PreparedMatch[] = [];
      for (let draw = 0; draw < newcomer.matches.length; draw += 1) {
        picked.push(
          newcomer.matches[Math.floor(random() * newcomer.matches.length)] as PreparedMatch,
        );
      }
      let plays = 0;
      for (const match of picked) {
        for (const tier of match.tiers) {
          if (tier.members.includes(newcomer.index)) {
            plays += 1;
          }
        }
      }
      if (plays === 0) {
        continue;
      }
      const theta = fitOneAgainstFixed(picked, fixedTheta, newcomer.index, newcomer.theta);
      drawnNewcomers[newcomerIndex]?.push(expectedPointsOf(theta, rankPoints));
    }
  });

  const entries: StrengthEntry[] = [
    ...anchors.map((player, anchorIndex): StrengthEntry => {
      const theta = anchorTheta[anchorIndex] ?? 0;
      const point = expectedPointsOf(theta, rankPoints);
      return {
        player,
        matchesPlayed: anchorPlays[anchorIndex] ?? 0,
        rawStrength: theta,
        strength: point,
        interval: intervalOf(drawnAnchors[anchorIndex] ?? [], point),
        rank: 0,
        nextIndistinguishable: false,
      };
    }),
    ...newcomers.map((newcomer, newcomerIndex): StrengthEntry => {
      const point = expectedPointsOf(newcomer.theta, rankPoints);
      return {
        player: newcomer.player,
        matchesPlayed: newcomer.plays,
        rawStrength: newcomer.theta,
        strength: point,
        interval: intervalOf(drawnNewcomers[newcomerIndex] ?? [], point),
        rank: 0,
        nextIndistinguishable: false,
      };
    }),
  ];

  return {
    method: ANCHORED_STRENGTH_METHOD,
    bootstrapSamples: samples,
    anchors,
    entries: orderedByStrength(entries),
  };
};

/** 强度 → 均分尺度:对阵 `rankPoints.length - 1` 名场平均对手(θ = 0)的期望名次积分。 */
export const expectedPointsOf = (theta: number, rankPoints?: RankPoints): number => {
  const points = normalizedRankPoints(rankPoints);
  const strength = Math.exp(theta);
  let unplaced = 1;
  let opponents = points.length - 1;
  let expected = 0;
  for (let position = 1; position <= points.length; position += 1) {
    const denominator = strength + opponents;
    expected += (points[position - 1] ?? 0) * (unplaced * (strength / denominator));
    unplaced *= opponents / denominator;
    opponents -= 1;
  }
  return expected;
};

/** 两个区间是否重叠(任一侧没有区间 = 说不上「重叠」)。 */
const intervalsOverlap = (left: StrengthInterval, right: StrengthInterval): boolean => {
  if (left.lower === null || left.upper === null) return false;
  if (right.lower === null || right.upper === null) return false;
  return left.lower <= right.upper && right.lower <= left.upper;
};

/** 强度降序排好、补上竞争名次与「与下一名分不出来」的标记。 */
const orderedByStrength = (entries: readonly StrengthEntry[]): readonly StrengthEntry[] => {
  const sorted = [...entries].sort((left, right) =>
    right.rawStrength === left.rawStrength
      ? left.player.localeCompare(right.player)
      : right.rawStrength - left.rawStrength,
  );
  let currentRank = 0;
  return sorted.map((entry, index) => {
    const previous = sorted[index - 1];
    if (previous === undefined || previous.rawStrength !== entry.rawStrength) {
      currentRank = index + 1;
    }
    const next = sorted[index + 1];
    return {
      ...entry,
      rank: currentRank,
      nextIndistinguishable:
        next === undefined ? false : intervalsOverlap(entry.interval, next.interval),
    };
  });
};

/** 校验 `rankPoints`(与 `rankSeason` 同一处判据;本模块只把它当显示尺度)。 */
const normalizedRankPoints = (input: RankPoints | undefined): RankPoints => {
  const values = input ?? DEFAULT_RANK_POINTS;
  const issue = rankPointsIssue(values);
  if (issue !== undefined) {
    throw new Error(issue);
  }
  return input ?? DEFAULT_RANK_POINTS;
};

/**
 * 一局 → 按名次升序的层(RawMatch = 每层一组并列者)。
 *
 * 名次合法性复用 `ranker.ts` 的 `competitiveRankingIssue`(一条判据、三处消费端,这里不多写
 * 第二份):名次必须是四座竞争排名(`1/1/3/4` 这种并列形态合法,`1/3/4/4` 不合法)。
 */
const prepareMatch = (match: RankedMatch): RawMatch => {
  const issue = competitiveRankingIssue(match.standings.map((standing) => standing.rank));
  if (issue !== undefined) {
    throw new Error(`对局 ${match.matchId}:${issue}`);
  }
  const byRank = new Map<number, string[]>();
  for (const standing of match.standings) {
    const group = byRank.get(standing.rank);
    if (group === undefined) {
      byRank.set(standing.rank, [standing.player]);
    } else {
      group.push(standing.player);
    }
  }
  return [...byRank.keys()]
    .sort((left, right) => left - right)
    .map((rank) => byRank.get(rank) ?? []);
};

/**
 * 把名字换成下标,并把每层的剩余者算出来(层的顺序即「先被排掉」的顺序)。
 *
 * 查不到下标一律**抛**,不兜成 0。名单是名册与**同一批层里出现的全体**拼出来的(见
 * `rankByStrength`),所以落空在结构上不成立;真落空时兜成 0 会把这一局的证据记到 0 号参赛者
 * 头上——拟合照样收敛、只是算歪,而歪的是谁在哪个位置,读表的人看不出来。抛的说法要指名是哪一局、
 * 哪个名字(与 `prepareMatch` 拒非法名次的口径相同:拒绝理由得能立刻定位到那一局)。
 */
const indexMatch = (
  tiers: RawMatch,
  indexOfPlayer: ReadonlyMap<string, number>,
  matchId: string,
): PreparedMatch => {
  const indexOf = (player: string): number => {
    const index = indexOfPlayer.get(player);
    if (index === undefined) {
      throw new Error(`对局 ${matchId}:参赛者 ${player} 不在本季的参赛者名单里`);
    }
    return index;
  };
  const prepared: PreparedTier[] = [];
  for (let index = 0; index < tiers.length; index += 1) {
    const members = (tiers[index] ?? []).map(indexOf);
    const risk: number[] = [];
    for (const later of tiers.slice(index)) {
      for (const player of later) {
        risk.push(indexOf(player));
      }
    }
    prepared.push({ members, risk });
  }
  return { tiers: prepared };
};

/** 一次拟合里每人参与的局数(= 每人所在层的个数之和;每局正好进一层)。 */
const playsOf = (matches: readonly PreparedMatch[], playerCount: number): Float64Array => {
  const plays = new Float64Array(playerCount);
  for (const match of matches) {
    for (const tier of match.tiers) {
      for (const member of tier.members) {
        plays[member] = (plays[member] ?? 0) + 1;
      }
    }
  }
  return plays;
};

/**
 * MM 迭代求极大似然。
 *
 * 目标(去掉与 θ 无关的常数):
 * `L(θ) = Σ_i w_i θ_i − Σ_层 t_层 · log Σ_{j∈剩余者} e^{θ_j}`,`w_i` = 参与的层数。
 *
 * 取 `s_j = e^{θ_j}`,把每个 `−log Σ_{j∈剩余者} s_j` 用「对 s 的切平面」下界住
 * (对 s 是凸的,切平面在下方):`−log S ≥ −log S⁰ − (Σ_j s_j − S⁰)/S⁰ = 常数 − Σ_j s_j/S⁰`。
 * 于是替代函数对每人可分离:`Q(θ) = Σ_i [ w_i θ_i − c_i e^{θ_i} ]`,`c_i = Σ_{含 i 的层} t_层/S⁰`。
 * 逐人求极值 `w_i = c_i s_i` 即更新式
 *
 *   `θ_i ← θ_i + log(w_i / c_i)`,`c_i = Σ_{含 i 的层} t_层 · p_i`(`p_i = s_i/S⁰`)。
 *
 * 这是标准的 MM:替代函数在 `θ⁰` 处与目标同值且处处在下,故每步不降、收敛到极大似然。
 * 并列层里 `t_层 = 层内人数`,同层四人共享同一个分母 `S⁰`,不引入并列参数。
 */
const fitStrengths = (
  matches: readonly PreparedMatch[],
  playerCount: number,
  plays: Float64Array,
  initial: Float64Array,
  iterations: number,
): Float64Array => {
  const theta = Float64Array.from(initial);
  recenter(theta, plays);
  for (let step = 0; step < iterations; step += 1) {
    const weights = new Float64Array(playerCount);
    for (let player = 0; player < playerCount; player += 1) {
      weights[player] = Math.exp(theta[player] ?? 0);
    }
    // c_i:每层的「层内人数 / 剩余者强度和」按层内每个人累加(表外的人只进分母的摊派)。
    const exposure = new Float64Array(playerCount);
    for (const match of matches) {
      for (const tier of match.tiers) {
        let denominator = 0;
        for (const member of tier.risk) {
          denominator += weights[member] ?? 0;
        }
        const scale = tier.members.length / denominator;
        for (const member of tier.risk) {
          exposure[member] = (exposure[member] ?? 0) + scale * (weights[member] ?? 0);
        }
      }
    }

    const next = new Float64Array(playerCount);
    for (let player = 0; player < playerCount; player += 1) {
      const played = plays[player] ?? 0;
      const updated =
        played === 0
          ? (theta[player] ?? 0)
          : (theta[player] ?? 0) + Math.log(played / (exposure[player] ?? Number.MIN_VALUE));
      next[player] = Math.min(THETA_LIMIT, Math.max(-THETA_LIMIT, updated));
    }
    recenter(next, plays);

    let delta = 0;
    for (let player = 0; player < playerCount; player += 1) {
      delta = Math.max(delta, Math.abs((next[player] ?? 0) - (theta[player] ?? 0)));
    }
    theta.set(next);
    if (delta < FIT_TOLERANCE) break;
  }
  return theta;
};

/**
 * 中心化:参赛者的 `θ` 均值归零(平移不改变似然),零局者置 0 = 场平均。
 *
 * 平移不确定性是模型的固有性质(只有强度差有意义),所以在**每次**更新后都归一一次,
 * 而不是只在最后减一次均值——否则迭代会沿这条脊线漂,收敛判据(逐人 Δθ)也就不再有意义。
 */
const recenter = (theta: Float64Array, plays: Float64Array): void => {
  let sum = 0;
  let count = 0;
  for (let player = 0; player < theta.length; player += 1) {
    if ((plays[player] ?? 0) > 0) {
      sum += theta[player] ?? 0;
      count += 1;
    }
  }
  if (count === 0) {
    theta.fill(0);
    return;
  }
  const shift = sum / count;
  for (let player = 0; player < theta.length; player += 1) {
    theta[player] = (plays[player] ?? 0) > 0 ? (theta[player] ?? 0) - shift : 0;
  }
};

/**
 * 按局重抽样:每次有放回抽 `n` 局重拟,收每个参赛者的显示尺度强度。
 *
 * 重抽样的单位是**局**:一局四人的结果整体进出,同局相关性因此留在样本里。
 * 某次重抽样里一局都没抽到某人的,那一次不给这个人贡献样本(没有证据 ≠ evidence of average),
 * 一个样本都没有时区间是 `null`。
 */
const bootstrapScores = (
  matches: readonly PreparedMatch[],
  playerCount: number,
  pointTheta: Float64Array,
  rankPoints: RankPoints,
  samples: number,
): readonly (readonly number[])[] => {
  const drawn: number[][] = Array.from({ length: playerCount }, () => []);
  if (matches.length === 0 || samples < 1) return drawn;

  const random = makeRandom(BOOTSTRAP_SEED);
  for (let sample = 0; sample < samples; sample += 1) {
    const picked: PreparedMatch[] = [];
    for (let draw = 0; draw < matches.length; draw += 1) {
      picked.push(matches[Math.floor(random() * matches.length)] as PreparedMatch);
    }
    const plays = playsOf(picked, playerCount);
    const theta = fitStrengths(picked, playerCount, plays, pointTheta, BOOTSTRAP_ITERATIONS);
    for (let player = 0; player < playerCount; player += 1) {
      if ((plays[player] ?? 0) === 0) continue;
      drawn[player]?.push(expectedPointsOf(theta[player] ?? 0, rankPoints));
    }
  }
  return drawn;
};

/** 百分位区间;并保证包住点估计(百分位法的边界情形不把点估计甩在外面)。空样本 = `null`。 */
const intervalOf = (drawn: readonly number[], point: number): StrengthInterval => {
  if (drawn.length === 0) return { lower: null, upper: null };
  const sorted = [...drawn].sort((left, right) => left - right);
  const [low, high] = INTERVAL_QUANTILES;
  return {
    lower: Math.min(point, quantileOf(sorted, low)),
    upper: Math.max(point, quantileOf(sorted, high)),
  };
};

/** 线性插值分位数(样本已排序)。 */
const quantileOf = (sorted: readonly number[], quantile: number): number => {
  const position = (sorted.length - 1) * quantile;
  const below = Math.floor(position);
  const above = Math.ceil(position);
  const fraction = position - below;
  return (sorted[below] ?? 0) * (1 - fraction) + (sorted[above] ?? 0) * fraction;
};

/** 定种子的伪随机源(mulberry32):同一季跑两遍要逐字节相同,随机源本身不能是那处不确定。 */
const makeRandom = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d_2b_79_f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x1_00_00_00_00;
  };
};

import { expect, it } from "vitest";
import type { RankedMatch } from "./ranker.js";
import { rankByStrength as rankByStrengthFromIndex } from "./index.js";
import {
  DEFAULT_BOOTSTRAP_SAMPLES,
  expectedPointsOf,
  rankByStrength,
  STRENGTH_METHOD,
  strengthBoardOf,
  type StrengthEntry,
} from "./strength.js";

/**
 * 强度模块(`strength.ts`)的用例:只断言**外部可见的输出**——给一季的对局事实,断言拟合出来的
 * 强弱顺序、区间与退化情形的形状,不断言内部迭代的调用形状。
 *
 * 合成季赛是这一层的核心工具:先定一组真强度,再按 Plackett-Luce 逐层抽出名次,于是「还原出来的
 * 顺序对不对」与「区间有没有包住真值」都能对着构造时的真值验。抽签用**定种子**的伪随机源
 * (与模块内部同款 mulberry32),同一份 fixture 每次跑出同一份对局事实。
 */

const PLAYERS = ["a", "b", "c", "d"] as const;

/** 定种子的伪随机源(与 `strength.ts` 内部同款,测试自带一份以免用例依赖模块私有件)。 */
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

/** 按固定名册造一局;`ranks[i]` 是 `PLAYERS[i]` 的名次(手写退化情形用)。 */
const quad = (matchId: string, ranks: readonly number[]): RankedMatch => ({
  matchId,
  standings: PLAYERS.map((player, index) => ({ player, rank: ranks[index] ?? 1 })),
});

/**
 * 按给定真强度抽一局:名次逐层 softmax 抽出(与拟合用的似然同构),故这是「数据来自该模型」
 * 的那份合成真值。
 */
const simulateMatch = (
  random: () => number,
  truth: Readonly<Record<string, number>>,
  seats: readonly string[],
  matchId: string,
): RankedMatch => {
  const remaining = [...seats];
  const standings: { player: string; rank: number }[] = [];
  let rank = 1;
  while (remaining.length > 0) {
    const weights = remaining.map((player) => Math.exp(truth[player] ?? 0));
    let draw = random() * weights.reduce((left, right) => left + right, 0);
    let picked = remaining.length - 1;
    for (const [index, weight] of weights.entries()) {
      draw -= weight;
      if (draw <= 0) {
        picked = index;
        break;
      }
    }
    standings.push({ player: remaining[picked] as string, rank });
    remaining.splice(picked, 1);
    rank += 1;
  }
  return { matchId, standings };
};

/** 同一组座位重复 `matchCount` 局的合成季赛(定种子,`matchId` 零填充以便归一序稳定)。 */
const simulateSeason = (
  truth: Readonly<Record<string, number>>,
  seats: readonly string[],
  matchCount: number,
  seed: number,
): readonly RankedMatch[] => {
  const random = makeRandom(seed);
  return Array.from({ length: matchCount }, (_unused, index) =>
    simulateMatch(random, truth, seats, `m${String(index).padStart(4, "0")}`),
  );
};

const byPlayer = (entries: readonly StrengthEntry[]): Map<string, StrengthEntry> =>
  new Map(entries.map((entry) => [entry.player, entry]));

/** 「分不出来」的相邻对数:主榜上的标记总数。 */
const indistinguishablePairs = (entries: readonly StrengthEntry[]): number =>
  entries.filter((entry) => entry.nextIndistinguishable).length;

it("零局:每个参赛者都在输出里,参与局数 0、区间为 null,且没有 NaN / 无穷", () => {
  const entries = rankByStrength([], { players: PLAYERS });
  expect(entries.map((entry) => entry.player)).toEqual([...PLAYERS]);
  for (const entry of entries) {
    expect(entry.matchesPlayed).toBe(0);
    // 「没有证据」不是「算出来正好是场平均」:强度值取中心化的 0,区间两端是 null。
    expect(entry.rawStrength).toBe(0);
    expect(entry.strength).toBe(1.5);
    expect(entry.interval).toEqual({ lower: null, upper: null });
    expect(entry.nextIndistinguishable).toBe(false);
  }
  // 零局不是 NaN 也不是无穷:序列化出来没有这两种字样。
  expect(JSON.stringify(entries)).not.toContain("NaN");
  expect(JSON.stringify(entries)).not.toContain("Infinity");
  // 纯函数:同样的空季赛两次调用逐字段相同。
  expect(rankByStrength([], { players: PLAYERS })).toEqual(entries);
});

it("全员并列的一季:没有无穷大、没有除零,四人都落在场平均,且彼此标成分不出来", () => {
  const matches = Array.from({ length: 12 }, (_unused, index) =>
    quad(`m${String(index).padStart(2, "0")}`, [1, 1, 1, 1]),
  );
  const entries = rankByStrength(matches, { players: PLAYERS });
  for (const entry of entries) {
    expect(entry.matchesPlayed).toBe(12);
    expect(Number.isFinite(entry.rawStrength)).toBe(true);
    // 四人并列第 1 占名次 1..4:(3+2+1+0)/4 = 1.5,正是场平均。
    expect(entry.strength).toBeCloseTo(1.5, 10);
    expect(entry.interval.lower).toBeCloseTo(1.5, 10);
    expect(entry.interval.upper).toBeCloseTo(1.5, 10);
  }
  // 末行没有「下一名」,其余三行都标成与下一名分不出来。
  expect(indistinguishablePairs(entries)).toBe(3);
});

it("单模型全胜:强度有限且有界,顺序与名次一致,相邻名次分得出来", () => {
  const matches = Array.from({ length: 20 }, (_unused, index) =>
    quad(`m${String(index).padStart(2, "0")}`, [1, 2, 3, 4]),
  );
  const entries = rankByStrength(matches, { players: PLAYERS, bootstrapSamples: 20 });
  for (const entry of entries) {
    expect(Number.isFinite(entry.rawStrength)).toBe(true);
    expect(Number.isFinite(entry.interval.lower ?? Number.NaN)).toBe(true);
    // 期望名次积分的值域就是名次积分表的量程:全胜者顶到 3,不会冲出量程。
    expect(entry.strength).toBeGreaterThanOrEqual(0);
    expect(entry.strength).toBeLessThanOrEqual(3);
  }
  expect(entries.map((entry) => entry.player)).toEqual([...PLAYERS]);
  expect(entries.map((entry) => entry.rank)).toEqual([1, 2, 3, 4]);
  expect(indistinguishablePairs(entries)).toBe(0);
});

it("缺席若干局不等于零分:缺席者的分母是他的有效局数,强度只由他打过的局决定", () => {
  // a/b/c/d 打 9 局,e 只在另外 3 局里出场且是最强者。
  const truth = { a: 0.8, b: 0.2, c: -0.3, d: -0.9, e: 1.4 } as const;
  const matches = [
    ...simulateSeason(truth, ["a", "b", "c", "d"], 9, 31),
    ...simulateSeason(truth, ["b", "c", "d", "e"], 3, 32),
  ];
  const entries = rankByStrength(matches, { players: [...PLAYERS, "e"], bootstrapSamples: 100 });
  const index = byPlayer(entries);
  expect(index.get("e")?.matchesPlayed).toBe(3);
  expect(index.get("a")?.matchesPlayed).toBe(9);
  expect(index.get("b")?.matchesPlayed).toBe(12);
  // 没打的局不进他的分母:他既没有被当成 0 分拖到底,区间也不是 null。
  expect(index.get("e")?.interval.lower).not.toBeNull();
  expect(index.get("e")?.rawStrength).toBeGreaterThan(index.get("d")?.rawStrength ?? 0);
  expect(index.get("e")?.rawStrength).toBeGreaterThan(index.get("c")?.rawStrength ?? 0);
});

it("名册与对局事实各算各的:一局没打的名册成员不被别人的证据顶替", () => {
  // 参赛者名单 = 名册 + 对局里出现的全体,所以「层里的名字查不到下标」在结构上不成立:`indexMatch`
  // 里那处落空是抛而不是兜成 0(兜成 0 会把整局的证据记到 0 号参赛者头上,拟合算歪而不报错)。
  // 那条抛的分支打公共入口打不到(名单就是同一批层拼出来的),所以这里钉它守的不变式:
  // 名册里的零局者拿不到任何人的证据,名单外的四个人各自带着自己的局数、各自的强度。
  const others = ["w", "x", "y", "z"] as const;
  const truth = { w: 1, x: 0.4, y: -0.3, z: -1.1 } as const;
  const random = makeRandom(7);
  const matches = Array.from({ length: 16 }, (_unused, index) =>
    simulateMatch(random, truth, others, `m${String(index).padStart(2, "0")}`),
  );
  const entries = rankByStrength(matches, { players: ["a"], bootstrapSamples: 20 });
  const index = byPlayer(entries);

  // 名册里唯一的那个人一局没打:0 局、强度 0、没有区间(不是「算出来正好是平均」)。
  expect(index.get("a")?.matchesPlayed).toBe(0);
  expect(index.get("a")?.rawStrength).toBe(0);
  expect(index.get("a")?.interval).toEqual({ lower: null, upper: null });
  // 名单外的四个人各自成行(不是并到 0 号位名下):局数各 16,四档强度互不相同。
  expect(entries).toHaveLength(5);
  for (const player of others) {
    expect(index.get(player)?.matchesPlayed).toBe(16);
  }
  expect(new Set(others.map((player) => index.get(player)?.rawStrength)).size).toBe(4);
});

it("并列名次按同层共享分母:并列者强度相等,不引入额外的并列参数", () => {
  const tied = Array.from({ length: 16 }, (_unused, index) =>
    quad(`m${String(index).padStart(2, "0")}`, [1, 1, 3, 4]),
  );
  const entries = rankByStrength(tied, { players: PLAYERS, bootstrapSamples: 50 });
  const [first, second] = entries;
  // a 与 b 共享名次 1 的那一层:同一份证据,所以两人强度完全相等(不是「a 略强一点」)。
  expect(first?.rawStrength).toBe(second?.rawStrength);
  expect(first?.rank).toBe(1);
  expect(second?.rank).toBe(1);
  expect(first?.player).toBe("a");
  expect(second?.player).toBe("b");
  // 名次跳号:并列第 1 之后是第 3。
  expect(entries[2]?.rank).toBe(3);
  expect(entries[3]?.rank).toBe(4);
  expect(first?.strength).toBeGreaterThan(entries[2]?.strength ?? 0);
  expect(entries[2]?.strength).toBeGreaterThan(entries[3]?.strength ?? 0);
});

it("站位无关:换套名字(只改参赛者标号)后强度也跟着换,拟合里没有位置偏置", () => {
  const matches = simulateSeason({ a: 0.9, b: 0.4, c: -0.1, d: -1.2 }, PLAYERS, 24, 41);
  const rename: Readonly<Record<string, string>> = { a: "d", b: "b", c: "c", d: "a" };
  const relabeled = matches.map((match) => ({
    matchId: match.matchId,
    standings: match.standings.map((standing) => ({
      player: rename[standing.player] ?? standing.player,
      rank: standing.rank,
    })),
  }));
  const forward = rankByStrength(matches, { players: PLAYERS, bootstrapSamples: 50 });
  const reverse = rankByStrength(relabeled, { players: PLAYERS, bootstrapSamples: 50 });
  for (const entry of forward) {
    const other = reverse.find((candidate) => candidate.player === rename[entry.player]);
    expect(other?.rawStrength).toBeCloseTo(entry.rawStrength, 6);
    expect(other?.strength).toBeCloseTo(entry.strength, 6);
  }
});

it("已知强度的合成季赛:强弱顺序被还原,且每个模型的区间覆盖真值", () => {
  // 五人、每局四人(全体组合各 16 局,共 80 局),真强度逐档差 0.5。
  const truth = { a: 1, b: 0.5, c: 0, d: -0.5, e: -1 } as const;
  const seats = ["a", "b", "c", "d", "e"] as const;
  const combos: string[][] = [];
  for (let i = 0; i < seats.length; i += 1) {
    for (let j = i + 1; j < seats.length; j += 1) {
      for (let k = j + 1; k < seats.length; k += 1) {
        for (let l = k + 1; l < seats.length; l += 1) {
          combos.push([seats[i]!, seats[j]!, seats[k]!, seats[l]!]);
        }
      }
    }
  }
  const random = makeRandom(20261207);
  const matches = combos.flatMap((combo, comboIndex) =>
    Array.from({ length: 16 }, (_unused, repeat) =>
      simulateMatch(
        random,
        truth,
        combo,
        `c${String(comboIndex)}-${String(repeat).padStart(2, "0")}`,
      ),
    ),
  );
  const entries = rankByStrength(matches, { players: seats });
  expect(entries.map((entry) => entry.player)).toEqual([...seats]);

  // 真值换到显示尺度(θ 已中心化,真值均值本来就是 0):把真强度当 θ 算一遍期望名次积分。
  for (const entry of entries) {
    const truthOnScale = expectedPointsOfTruth(truth[entry.player as keyof typeof truth]);
    expect(entry.interval.lower).not.toBeNull();
    expect(entry.interval.lower ?? 0).toBeLessThanOrEqual(truthOnScale);
    expect(entry.interval.upper ?? 0).toBeGreaterThanOrEqual(truthOnScale);
  }
  // 第一名落在旧表那个量级(2.x),不是 0..3 的中间,也不是 3 的顶格。
  expect(entries[0]?.strength).toBeGreaterThan(2);
  expect(entries[0]?.strength).toBeLessThan(2.6);
});

/**
 * 真强度 → 显示尺度:与模块内部同一把尺子(对阵三名场平均对手的期望名次积分)。
 *
 * 手写一遍是为了不让「区间覆盖真值」这条断言借用被测模块的私有件——尺子本身有自己的用例
 * (见下面 `expectedPointsOf` 那条),两者一致才算数。
 */
const expectedPointsOfTruth = (theta: number): number => {
  const strength = Math.exp(theta);
  const points = [3, 2, 1, 0];
  let unplaced = 1;
  let opponents = 3;
  let expected = 0;
  for (const point of points) {
    const denominator = strength + opponents;
    expected += point * (unplaced * (strength / denominator));
    unplaced *= opponents / denominator;
    opponents -= 1;
  }
  return expected;
};

it("`expectedPointsOf`:量程、场平均与单调性,手写的那把尺子与它逐点一致", () => {
  // 尺子是对阵三名场平均对手(θ = 0)的期望名次积分,所以 θ = 0 时正好落在名次积分表的均值上。
  expect(expectedPointsOf(0)).toBeCloseTo(1.5, 10);
  expect(expectedPointsOf(0, [10, 6, 3, 0])).toBeCloseTo((10 + 6 + 3 + 0) / 4, 10);
  // 两端:强到稳拿第一名、弱到拿不到分——值域就是名次积分表的量程,不会冲出去。
  expect(expectedPointsOf(20)).toBeGreaterThan(2.999);
  expect(expectedPointsOf(-20)).toBeLessThan(1e-6);
  // 单调:θ 越大,期望名次积分越高。
  const ladder = [-2, -1, 0, 1, 2].map((theta) => expectedPointsOf(theta));
  for (let index = 1; index < ladder.length; index += 1) {
    expect(ladder[index] ?? 0).toBeGreaterThan(ladder[index - 1] ?? 0);
  }
  // 上面手写的 `expectedPointsOfTruth` 与这把逐点相同:那条「区间覆盖真值」的断言用的不是另一把尺子。
  for (const theta of [-3, -1, 0, 0.5, 2, 4]) {
    expect(expectedPointsOfTruth(theta)).toBeCloseTo(expectedPointsOf(theta), 12);
  }
});

/**
 * 一季的**成对胜负**计数(六对口径):键是 `胜者>败者`,值是这一季里出现几次。
 * 并列按座位序算左侧赢——本用例的两季没有并列,这条辅助函数只服务这一处。
 */
const pairwiseWinsOf = (matches: readonly RankedMatch[]): Readonly<Record<string, number>> => {
  const wins: Record<string, number> = {};
  for (const match of matches) {
    for (const [index, left] of match.standings.entries()) {
      for (const right of match.standings.slice(index + 1)) {
        const winner = left.rank < right.rank ? left.player : right.player;
        const loser = left.rank < right.rank ? right.player : left.player;
        const key = `${winner}>${loser}`;
        wins[key] = (wins[key] ?? 0) + 1;
      }
    }
  }
  return wins;
};

it("同一局内部的次序不是六对比较:成对胜负完全相同、只换了层结构的两季,拟合出两张榜", () => {
  // 这一条为「展开成六对」那种实现在此红:六对 Bradley-Terry 的输出只是**成对胜负**的函数,
  // 而逐层 softmax 还看「同一局里谁排在谁前面」。所以下面两季在六对口径下逐位相同,在逐层口径
  // 下分得开。两季的成对胜负由用例自己数一遍(不靠注释),于是「榜不同」只能来自层结构。
  //   layered:d>a>b>c、b>c>a>d      other:a>b>c>d、d>b>c>a
  const layered = [quad("m0", [2, 3, 4, 1]), quad("m1", [3, 1, 2, 4])];
  const other = [quad("m0", [1, 2, 3, 4]), quad("m1", [4, 2, 3, 1])];
  expect(pairwiseWinsOf(layered)).toEqual(pairwiseWinsOf(other));

  const boardOf = (matches: readonly RankedMatch[]): ReadonlyMap<string, StrengthEntry> =>
    byPlayer(rankByStrength(matches, { players: PLAYERS, bootstrapSamples: 20 }));
  const left = boardOf(layered);
  const right = boardOf(other);
  const gap = Math.max(
    ...PLAYERS.map((player) =>
      Math.abs((left.get(player)?.strength ?? 0) - (right.get(player)?.strength ?? 0)),
    ),
  );
  // 六对展开的实现这里是 **0**(两季的成对胜负一样),逐层拟合这里是 0.37(a 的 θ 差 0.49)。
  // 0.25 落在 0 与 0.37 之间,不贴着实测值钉:钉的是「层结构确实进了似然」,不是某一个数值。
  expect(gap, "两季的成对胜负相同,拟合出的榜却分不开:似然里没有同一局内部的层级").toBeGreaterThan(
    0.25,
  );
});

it("局少时相邻名次分不出来,局多时就分得出来", () => {
  const truth = { a: 1, b: 0.5, c: 0, d: -1 } as const;
  const few = rankByStrength(simulateSeason(truth, PLAYERS, 4, 11), {
    players: PLAYERS,
    bootstrapSamples: 100,
  });
  expect(indistinguishablePairs(few)).toBeGreaterThan(0);

  const many = rankByStrength(simulateSeason(truth, PLAYERS, 60, 11), {
    players: PLAYERS,
    bootstrapSamples: 100,
  });
  expect(indistinguishablePairs(many)).toBe(0);
});

it("显示尺度与名次积分表同量级:实力相当时落在场平均,强者靠近名次积分表的上限", () => {
  const board = strengthBoardOf([], { players: PLAYERS, rankPoints: [10, 6, 3, 0] });
  expect(board.method).toBe(STRENGTH_METHOD);
  expect(board.bootstrapSamples).toBe(DEFAULT_BOOTSTRAP_SAMPLES);
  // 改 `rankPoints` 只换尺子:场的平均值 = 名次积分的均值。
  expect(board.entries[0]?.strength).toBeCloseTo((10 + 6 + 3 + 0) / 4, 10);
});

it("rankPoints 不影响强弱顺序,只影响显示尺度", () => {
  const matches = simulateSeason({ a: 1, b: 0.4, c: -0.2, d: -1 }, PLAYERS, 20, 13);
  const plain = rankByStrength(matches, { players: PLAYERS, bootstrapSamples: 30 });
  const wide = rankByStrength(matches, {
    players: PLAYERS,
    bootstrapSamples: 30,
    rankPoints: [10, 6, 3, 0],
  });
  expect(wide.map((entry) => entry.player)).toEqual(plain.map((entry) => entry.player));
  expect(wide.map((entry) => entry.rawStrength)).toEqual(plain.map((entry) => entry.rawStrength));
  expect(wide[0]?.strength).toBeGreaterThan(plain[0]?.strength ?? 0);
});

it("名次不合法时复用四座竞争排名判据并指出是哪一局", () => {
  expect(() => rankByStrength([quad("c0-arena-s0", [1, 1, 4, 4])], { players: PLAYERS })).toThrow(
    /c0-arena-s0.*四座竞争排名/,
  );
});

it("bootstrapSamples 非法时报清晰错误", () => {
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    expect(() => rankByStrength([], { players: PLAYERS, bootstrapSamples: bad })).toThrow(
      /bootstrapSamples/,
    );
  }
});

it("纯函数:同输入恒同输出,且与对局入参顺序无关", () => {
  const matches = simulateSeason({ a: 1, b: 0.2, c: -0.4, d: -0.8 }, PLAYERS, 12, 17);
  const forward = rankByStrength(matches, { players: PLAYERS, bootstrapSamples: 30 });
  expect(rankByStrength(matches, { players: PLAYERS, bootstrapSamples: 30 })).toEqual(forward);
  expect(
    rankByStrength([...matches].reverse(), { players: PLAYERS, bootstrapSamples: 30 }),
  ).toEqual(forward);
});

it("rankByStrength 从包入口 re-export", () => {
  expect(rankByStrengthFromIndex).toBe(rankByStrength);
});

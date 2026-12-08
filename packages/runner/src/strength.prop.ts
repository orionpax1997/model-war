import fc from "fast-check";
import { expect, it } from "vitest";
import type { RankedMatch } from "./ranker.js";
import { rankByStrength, type StrengthOptions } from "./strength.js";

/**
 * 强度表的**不变量**属性:任意合法名次的季赛都该产出一张有限、自洽、与入参顺序无关的表。
 *
 * 这里不验「估值准不准」(那是 `strength.test.ts` 里已知真值的合成季赛在验),验的是这一类
 * 输入下**不该出现**的东西:NaN / 无穷、区间把点估计甩在外面、名次与强度打架、入参顺序影响
 * 结果。退化情形(全员并列、全胜、零局)都在属性的取值范围内,故它们也是这条属性的一部分。
 *
 * 重抽样次数压到 20:这条属性要跑上百次拟合,区间宽窄不是它要验的东西。
 */

const players = ["a", "b", "c", "d"] as const;

const OPTIONS: StrengthOptions = { players, bootstrapSamples: 20 };

/**
 * 四方对局的全部合法名次多重集(4 的 8 种分拆,顺序无关)。
 * 每个多重集对应一种「并列结构」,覆盖 1 / 2 / 3 / 4 人并列。
 */
const VALID_RANK_SETS = [
  [1, 1, 1, 1],
  [1, 1, 1, 4],
  [1, 1, 3, 3],
  [1, 1, 3, 4],
  [1, 2, 2, 2],
  [1, 2, 2, 4],
  [1, 2, 3, 3],
  [1, 2, 3, 4],
] as const;

const rankSet: fc.Arbitrary<readonly number[]> = fc.constantFrom(...VALID_RANK_SETS);

const matchArb: fc.Arbitrary<RankedMatch> = fc
  .tuple(fc.integer({ min: 0, max: 999 }), rankSet)
  .map(([id, ranks]) => ({
    matchId: `m${String(id)}`,
    standings: players.map((player, index) => ({ player, rank: ranks[index] ?? 1 })),
  }));

/**
 * 一季的对局:`matchId` 唯一。
 *
 * 唯一性是「顺序无关」那条属性的前提——归一序按 `matchId` 排,同 id 的两局在排序里不分先后,
 * 反向入参时它们的相对次序就变了,浮点累加顺序随之变(末位数字会差)。真实季赛里 `matchId`
 * 是目录名,天然唯一,故这里把同 id 的重局排除在取值之外,而不是把断言放宽到近似相等。
 */
const matchesArb = fc.uniqueArray(matchArb, {
  maxLength: 8,
  selector: (match) => match.matchId,
});

it("任意合法名次的季赛都产出有限、自洽的强度表", () => {
  fc.assert(
    fc.property(matchesArb, (matches) => {
      const entries = rankByStrength(matches, OPTIONS);
      expect(entries.map((entry) => entry.player)).toEqual([...players]);

      for (const entry of entries) {
        expect(Number.isFinite(entry.rawStrength)).toBe(true);
        expect(Number.isFinite(entry.strength)).toBe(true);
        // 每人每局正好进一层:参与局数就是局数。
        expect(entry.matchesPlayed).toBe(matches.length);
        // 显示尺度落在名次积分表的量程内(浮点留一线余量)。
        expect(entry.strength).toBeGreaterThanOrEqual(-1e-9);
        expect(entry.strength).toBeLessThanOrEqual(3 + 1e-9);
        const { lower, upper } = entry.interval;
        expect(lower === null).toBe(upper === null);
        if (lower !== null && upper !== null) {
          expect(Number.isFinite(lower)).toBe(true);
          expect(Number.isFinite(upper)).toBe(true);
          // 区间一定包住点估计(百分位法的边界情形不许把点甩在外面)。
          expect(lower).toBeLessThanOrEqual(entry.strength);
          expect(upper).toBeGreaterThanOrEqual(entry.strength);
        }
      }

      // 名次沿输出顺序单调不减、强度单调不增:两栏说同一件事。
      for (let index = 1; index < entries.length; index += 1) {
        const previous = entries[index - 1];
        const current = entries[index];
        expect(current?.rank).toBeGreaterThanOrEqual(previous?.rank ?? 0);
        expect(current?.strength).toBeLessThanOrEqual(previous?.strength ?? 0);
      }
      // 强度相同的人同名次:名次跳号只由「强度不等」造成。
      for (let index = 1; index < entries.length; index += 1) {
        const previous = entries[index - 1];
        const current = entries[index];
        if (current?.rawStrength === previous?.rawStrength) {
          expect(current?.rank).toBe(previous?.rank);
        } else {
          expect(current?.rank).toBeGreaterThan(previous?.rank ?? 0);
        }
      }
    }),
  );
});

it("对局入参顺序不影响强度表(归一序后拟合)", () => {
  fc.assert(
    fc.property(matchesArb, (matches) => {
      expect(rankByStrength([...matches].reverse(), OPTIONS)).toEqual(
        rankByStrength(matches, OPTIONS),
      );
    }),
  );
});

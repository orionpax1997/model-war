/**
 * 夹具 #10「骑兵的生态位」(`docs/gdd.md` §8 #10)的可跑宿主。
 *
 * ── v3 重开这条记录:命题换了 ──
 *
 * v2 那一版量的是「骑兵是不是被彻底闲置」,裁决是「接受为设计意图」。那一版读数(840 局里 cavalry
 * 出现 0 次、ranged 0.4%)就是推翻它的证据本身,所以 v3 改的是数值与占领速率,而本夹具的命题跟着变成
 * 两条:
 *
 * 1. **C4(机动能换成得分)**:同一份策略只换生产序列(造 `cavalry` 还是造 `melee`),骑兵臂是不是
 *    在领土分与名次上拿得回它那点造价——推进速率加倍、移动两格,这两条都得能落到点位上。
 * 2. **C5(质 vs 量)**:同造价(含数量)下骑兵打不过近战,所以骑兵臂**不该**靠对拼取胜;它若赢,
 *    赢的必须是时间与点位,不是换血。
 *
 * ── 本夹具量得到哪一半 ──
 *
 * 量得到的是**战场那一半**:两臂的席位(对局)、平均终局名次、第 1 名占比、领土分中位、结局 tick 中位、
 * 超时率,以及「这一席到底造没造骑兵」。
 *
 * 量不到的是**站桩那一半**:C5 说的是「1v1 骑兵胜、同造价骑兵负」,那是等成本对拼,要一份能逐单位
 * 记伤害的决斗宿主;而回放里没有伤害通道(八种事件里没有一条带伤害量,tick 行的 `units` 只有 HP),
 * 本夹具只能从「整季名次的臂差」间接看这件事。这是一处真实缺口,记在 `## Answer`,不在这一层修。
 *
 * 复验时拿这批读数去对 C4 / C5 与 §8 记录 #10 的「推翻」;**这里不下结论**,结论归记录。
 */

import type { FixtureMatch } from "./harness.js";
import { tickLinesOf } from "./harness.js";
import type { PlayerIndex } from "../world/state.js";

/** 一条对局里某一席的骑兵存在感。 */
export type CavalryPresence = {
  readonly seat: PlayerIndex;
  /** 全场任意一 tick 里出现过该席的骑兵 = 真的出产过。 */
  readonly everProduced: boolean;
  /** 全场任意一 tick 里该席骑兵数量的峰值。 */
  readonly peakCavalry: number;
  /** 终局该席骑兵数量。 */
  readonly cavalryEnd: number;
  /** 终局该席单位总数。 */
  readonly unitsEnd: number;
};

export const cavalryPresenceOf = (match: FixtureMatch): readonly CavalryPresence[] => {
  const lines = tickLinesOf(match.parsed);
  return ([0, 1, 2, 3] as const).map((seat) => {
    let peak = 0;
    for (const line of lines) {
      const count = line.units.filter(
        (unit) => unit.owner === seat && unit.type === "cavalry",
      ).length;
      if (count > peak) {
        peak = count;
      }
    }
    const end = lines.at(-1);
    const cavalryEnd =
      end?.units.filter((unit) => unit.owner === seat && unit.type === "cavalry").length ?? 0;
    const unitsEnd = end?.units.filter((unit) => unit.owner === seat).length ?? 0;
    return { seat, everProduced: peak > 0, peakCavalry: peak, cavalryEnd, unitsEnd };
  });
};

/** M7 的两臂。 */
export type CavalryArm = "cavalry" | "melee";

/**
 * 某一席在某个轮转下属于哪一臂:前两席造骑兵、后两席不造(其余策略逐字相同)。
 * 轮转 0..3 把「哪两席造骑兵」转一圈,摊平座位先后手(与 §10.2 的 4 轮转同形)。
 */
export const armOfSeat = (seat: PlayerIndex, rotation: number): CavalryArm =>
  (seat - rotation + 4) % 4 < 2 ? "cavalry" : "melee";

/** 某一席在一条对局里的终局读数(臂对比的每一行)。 */
export type CavalrySeatRow = {
  readonly arm: CavalryArm;
  readonly seat: PlayerIndex;
  readonly finalRank: number;
  readonly territoryScore: number;
  readonly outcomeTick: number;
  readonly timeout: boolean;
  readonly cavalryProduced: boolean;
};

/** 把一条对局的四席摊成四行,标上它属于哪一臂。 */
export const cavalrySeatRowsOf = (
  match: FixtureMatch,
  rotation: number,
): readonly CavalrySeatRow[] => {
  const presence = cavalryPresenceOf(match);
  return presence.map((entry) => ({
    arm: armOfSeat(entry.seat, rotation),
    seat: entry.seat,
    finalRank: match.result.rankings[entry.seat] ?? 0,
    territoryScore: match.result.territoryScores[entry.seat] ?? 0,
    outcomeTick: match.tickCount,
    timeout: match.result.reason === "timeout",
    cavalryProduced: entry.everProduced,
  }));
};

/** 每个臂的造兵选择:造骑兵臂造 `cavalry`,对照臂造 `melee`(造价更低)。 */
export const spawnTypeOfArm = (arm: CavalryArm): "cavalry" | "melee" =>
  arm === "cavalry" ? "cavalry" : "melee";

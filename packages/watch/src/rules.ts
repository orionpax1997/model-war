/**
 * 渲染要用的**规则参数**(血条基准、占领进度满格)。
 *
 * ── 为什么渲染器要读规则集,而它不是「回放 + 地图」之外的新事实 ──
 *
 * 回放里记的是**状态**(单位 hp 当前值、点位 progress 当前值),不记**上界**。而血条要的是比例、
 * 进度弧要的是比例——上界只活在 `rulesets/<版本>.json` 里(参数取值的唯一真源)。
 * 手抄一份 12/4/6/2 进渲染器就等于给同一批参数建第二个家,改规则的人不会想到来这里改。
 *
 * 版本号从 `meta.ruleset` 读,不写死:回放在哪个规则集下跑出来的,就用哪份参数画。
 *
 * ── 读不到就拒跑 ──
 *
 * 缺规则集时血条比例只能猜,而画面上看不出「这是猜的」。所以与地图同一条纪律:
 * 读不到 / 不是合法 JSON / 缺兵种线 → 抛错,由处理器转成退出码 1。
 *
 * ── 这里做的是**装载**,不是校验 ──
 *
 * 规则集的形状判据归 `schema`(类型)+ 一份 ajv 实例,而那个实例只在 `apps/cli` 一处
 * (hld §2.2.5),`watch` 依赖不到它。所以本文件只做两件事:把要用的四个数**取出来**,
 * 并在取不到时拒跑。它不声明「规则集长什么样」——没有第二份形状定义,只有一列要读的键名。
 * 与 `packages/engine/src/ruleset-loader` 同一个分工(那边也不做校验,只做装载)。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { ReplayUnitType } from "@model-war/schema";

/** 渲染需要的量。字段名即规则集里对应的键,不自造名字。 */
export type RenderRules = {
  /** 兵种 → 满血值。血条比例的基准。未登记的兵种按 1 画(不静默返回 undefined)。 */
  readonly maxHpOf: (type: string) => number;
  /**
   * 兵种 → 每 tick 能走几格(`speed`)。行进插值的判据要它。
   *
   * 为什么渲染器必须读它:回放只记每 tick 末位,「走了一格」与「一 tick 走两格」在数据上
   * 长得一样(都是两个相邻 tick 之间的一段位移),区别只写在规则集里。缺了它就只能一律按
   * 一格判,骑兵(speed 2)的每一步都会被当成传送丢掉。取不到时按 1,即退回「一 tick 一格」。
   */
  readonly speedOf: (type: string) => number;
  /**
   * 兵种 → 攻击射程(`range`,切比雪夫格数)。数据牌战绩的击杀归因要用它:
   * 没有射程就划不出「谁可能打中了谁」的候选范围,归因只能靠猜。
   */
  readonly rangeOf: (type: string) => number;
  /**
   * 兵种 → 每击伤害(`damage`)。击杀归因的候选必须能伤人——worker 的 damage 是 0,
   * 它站在旁边不构成可能凶手。未登记的兵种按 0(不可能是凶手)。
   */
  readonly damageOf: (type: string) => number;
  /** 占领进度的满格 tick 数(`captureTicks`)。进度弧的比例基准。 */
  readonly captureTicks: number;
};

/** 规则集读不出来。调用方据此拒跑(退出码 1)。 */
export class RulesetLookupError extends Error {}

/**
 * 要读满血值的兵种线。**不手抄名单**:类型取自真源包的 `ReplayUnitType`,
 * 下面按 `Record<ReplayUnitType, …>` 建表,于是规则集加了兵种而这里没跟上时是**编译错误**,
 * 而不是某个兵种的血条悄悄按 1 画满。
 */
const UNIT_LINES = [
  "worker",
  "melee",
  "ranged",
  "cavalry",
] as const satisfies readonly ReplayUnitType[];

const isUnitLine = (type: string): type is ReplayUnitType =>
  UNIT_LINES.some((line) => line === type);

/**
 * 从 `<root>/rulesets/<version>.json` 读渲染参数。
 *
 * `root` 是仓库根(与 `modelwar` 其余子命令的 `--root` 同一含义);`version` 是 `meta.ruleset`
 * 的值(`v2` 之类),两者拼出唯一路径。
 */
export const loadRenderRules = (root: string, version: string): RenderRules => {
  const path = join(root, "rulesets", `${version}.json`);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (cause) {
    throw new RulesetLookupError(
      `读不到规则集 ${path}:${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new RulesetLookupError(
      `${path} 不是合法 JSON:${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new RulesetLookupError(`${path} 不是一个对象`);
  }
  const table = new Map<ReplayUnitType, number>();
  const speeds = new Map<ReplayUnitType, number>();
  const ranges = new Map<ReplayUnitType, number>();
  const damages = new Map<ReplayUnitType, number>();
  for (const line of UNIT_LINES) {
    const stats = Reflect.get(parsed, line);
    const hp = typeof stats === "object" && stats !== null ? Reflect.get(stats, "hp") : undefined;
    if (typeof hp !== "number" || hp <= 0) {
      throw new RulesetLookupError(`${path} 的 ${line}.hp 不是正数,血条比例画不出来`);
    }
    table.set(line, hp);
    // speed 缺省按 1(一 tick 一格),与「没登记就按一格走」的旧行为一致。
    const speed =
      typeof stats === "object" && stats !== null ? Reflect.get(stats, "speed") : undefined;
    speeds.set(line, typeof speed === "number" && speed > 0 ? Math.trunc(speed) : 1);
    // range/damage 不给缺省:射程读错会把真凶手排除出候选集,归因就变成错杀,
    // 比「读不到拒跑」坏得多。所以与 hp 同级,缺数即拒跑(0 是合法值,如 worker 的 damage)。
    const range =
      typeof stats === "object" && stats !== null ? Reflect.get(stats, "range") : undefined;
    if (typeof range !== "number" || range < 0) {
      throw new RulesetLookupError(`${path} 的 ${line}.range 不是非负数,击杀归因画不出来`);
    }
    ranges.set(line, range);
    const damage =
      typeof stats === "object" && stats !== null ? Reflect.get(stats, "damage") : undefined;
    if (typeof damage !== "number" || damage < 0) {
      throw new RulesetLookupError(`${path} 的 ${line}.damage 不是非负数,击杀归因画不出来`);
    }
    damages.set(line, damage);
  }
  const captureTicks = Reflect.get(parsed, "captureTicks");
  if (typeof captureTicks !== "number" || captureTicks <= 0) {
    throw new RulesetLookupError(`${path} 的 captureTicks 不是正数,占领进度弧画不出来`);
  }
  return {
    maxHpOf: (type) => (isUnitLine(type) ? (table.get(type) ?? 1) : 1),
    speedOf: (type) => (isUnitLine(type) ? (speeds.get(type) ?? 1) : 1),
    rangeOf: (type) => (isUnitLine(type) ? (ranges.get(type) ?? 0) : 0),
    damageOf: (type) => (isUnitLine(type) ? (damages.get(type) ?? 0) : 0),
    captureTicks,
  };
};

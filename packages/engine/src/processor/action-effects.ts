/** 只读的实际结算增量；不含对象 ID、坐标、快照或策略参数，不进入状态与回放。 */
import type { PlayerIndex, UnitType } from "../world/state.js";

/**
 * 一次成功施加的结算效果。
 *
 * ── 为什么产线订单那一支多一栏 `unitType` ──
 *
 * 「开始了一个订单」与「开始了一个**什么兵**的订单」是两件事：试跑拿到前一个数只知道它下了
 * 几单，读不出「造了二十七个农民」还是「造了三个近战」。兵种是这一条意图本来就带着的事实
 * （`spawnUnit` 的 `unitType`），而效果出口是它唯一的去处——`spawnUnit` 的**调用**计数在
 * 执行器侧（脚本调用了几次，含被拒的），不等于实际开始的订单数。
 *
 * 只给这一支加，不给另外四支加可选空栏：那四支的增量本身就是完整的事实（多少格 / 多少资源 /
 * 多少次易主），多一栏永远是 `undefined`，读者还得判它有没有意义。
 */
export type ActionEffect =
  | {
      readonly seat: PlayerIndex;
      readonly kind: "movedSteps" | "harvestedAmount" | "deliveredAmount" | "captureEvents";
      readonly amount: number;
    }
  | {
      readonly seat: PlayerIndex;
      readonly kind: "productionOrdersStarted";
      readonly amount: number;
      /** 这一单要造的兵种（与 `spawnUnit` 意图上的那个字段同源）。 */
      readonly unitType: UnitType;
    };

export type ActionEffectSink = {
  readonly record: (effect: ActionEffect) => void;
};

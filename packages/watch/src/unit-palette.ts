/**
 * 剪影共用的一套颜色与色阶。
 *
 * ── 为什么单独一个模块 ──
 *
 * 农民(`battle-fx-draw.ts`)与三类战斗兵种(`unit-art.ts`)必须是**同一款**画风:同一张脸、
 * 同一套墨线、同一个阵营色暗部。两边各写一份时,一次调色只会改到其中一半,而画面上立刻
 * 分成两种画风——那种偏差不会报错,只会看起来「农民和士兵不像同一款游戏」。
 *
 * 它没有住在任何一方的文件里,是因为两个绘制模块之间**不能互相 import**:
 * `battle-fx-draw.ts` 要用 `battlefield.ts` 的战场几何,`battlefield.ts` 又要用
 * `unit-art.ts` 的剪影——把配色挂在其中一方就会连成环,而环的代价是模块初始化顺序里
 * 某个常量读到 `undefined`(表现成 `NaN` 坐标,不报错)。所以共用的东西下沉到这一层。
 */

/** 墨线。剪影的每一处轮廓都用它,不随阵营色变。 */
export const INK = "#2a242a";
/** 皮革与木柄:斗篷、剑柄、镐把、弓臂。 */
export const BRASS = "#bd8852";
/** 麦秆黄:草帽、篮里的货、草垛高光。 */
export const WHEAT = "#f0c679";
/** 皮肤。 */
export const SKIN = "#ce976c";

/** 阵营色的暗部:同一色相压到 61% 亮度,用来画衣裳的褶皱与靴子。 */
export const shadeOf = (hex: string): string =>
  `#${[1, 3, 5]
    .map((at) =>
      Math.round(Number.parseInt(hex.slice(at, at + 2), 16) * 0.61)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;

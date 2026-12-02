/**
 * 时间映射:`tick 序列` → `帧序列`。
 *
 * ── 为什么这一段单独住一个模块 ──
 *
 * 「第 N 帧画哪个 tick」是观战渲染里唯一一处**只由回放数据决定**的判断,其余一切(画什么颜色、
 * 怎么摆 HUD)都是纯表现。原型实测把它压成两件事:等速(1 tick = 1 帧)在空转局会闷到不可看
 * (c0 后 2/3 画面完全静止),跳段把 409/600 帧压掉之后连贯。所以判据必须可单测、可复算,
 * 不能埋在绘图循环里。
 *
 * ── 判据是「三表逐字节全同」,不是 `stateHash` ──
 *
 * `stateHash` 的载荷含 `tick` 栏,逐 tick 必变——拿它当「状态变没变」的判据等于从不跳段
 * (原型实测)。能让画面变的东西只有三张表:`units`(兵怎么动)、`players`(资源/存活)、
 * `sites`(点位归属/进度/产线)。三张表逐字节全同 ⇒ 这一帧与上一帧画出来逐像素相同。
 *
 * 只比 `units` 会多砍 33 帧(c0:442 vs 409):资源涨落与点位易主发生在单位不动的那几 tick,
 * 砍掉就丢了「易主」这一个最有戏的画面。
 *
 * ── 末尾帧必须保留 ──
 *
 * 终局帧(`result` 行对应的最后那个 tick)是「一眼定胜负」的那一帧。若最后一个 tick 与上一帧
 * 三表全同,它会被跳过——于是画面停在终局的前一帧,名次表也不显示。故末尾强制补一帧。
 */

import type { ReplayTickLine } from "@model-war/replay";

/**
 * 时间映射的两套判据。
 *
 * `even`:每个 tick 一帧。长度等于 tick 数,是最忠实的映射,代价是长时间对峙段变成
 * 一段静止画面(30fps 下 1 秒 = 30 个 tick,而 30 个 tick 常常什么都没变)。
 * `skip`:只保留状态变化的首帧 + 末帧。观感上把对峙压掉,代价是时长不再与 tick 数成正比。
 */
export type TimelineMode = "even" | "skip";

/** 帧率:固定 30,与 ticket 的「按 tick 固定帧率」一致,不随回放变化。 */
export const FPS = 30;

/** 三表逐字节全同的判据键:只由这三栏决定画面,`stateHash`/`tick` 不参与(理由见文件头)。 */
const frameKeyOf = (tick: ReplayTickLine): string =>
  JSON.stringify([tick.units, tick.players, tick.sites]);

/**
 * 一帧 = 回放里的一个 tick。`index` 是帧号(0 起),`timeSec` 是它在成片里的起点。
 *
 * `timeSec` 由帧号算出而不是由 tick 算出:跳段之后 tick 与时间不再线性对应,字幕/音效要挂的是
 * **成片时间轴**。因此这里给的是权威时间轴,后一段(解说对齐)直接消费它。
 */
export type TimelineFrame = {
  readonly index: number;
  readonly tick: ReplayTickLine;
  readonly timeSec: number;
};

/**
 * 把 tick 序列映射成帧序列。
 *
 * - `even`:一 tick 一帧,时长 = tick 数 / 30 秒;
 * - `skip`:三表全同的连续段只留首帧,末尾帧强制保留(理由见文件头「末尾帧必须保留」)。
 *
 * 空输入返回空数组:一场没有 tick 的回放在读入端就该被拒,这里不替它造帧。
 */
export const framesOf = (
  ticks: readonly ReplayTickLine[],
  mode: TimelineMode,
): readonly TimelineFrame[] => {
  const picked = mode === "even" ? [...ticks] : skipTicks(ticks);
  return picked.map((tick, index) => ({ index, tick, timeSec: index / FPS }));
};

const skipTicks = (ticks: readonly ReplayTickLine[]): readonly ReplayTickLine[] => {
  const kept: ReplayTickLine[] = [];
  let previousKey: string | undefined;
  for (const tick of ticks) {
    const key = frameKeyOf(tick);
    if (key !== previousKey) {
      kept.push(tick);
    }
    previousKey = key;
  }
  const last = ticks.at(-1);
  if (last !== undefined && kept.at(-1) !== last) {
    kept.push(last);
  }
  return kept;
};

/** 成片时长(秒)。空帧序列是 0,不是 NaN。 */
export const durationSecOf = (frames: readonly TimelineFrame[]): number => frames.length / FPS;

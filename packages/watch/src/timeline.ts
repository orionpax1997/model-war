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
 * (原型实测)。跳段以战场状态为准:`units`(兵怎么动)、`players`(资源/存活)、
 * `sites`(点位归属/进度/产线)。观战日志另行读取原始 tick,显示期间发生的事件。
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

/** 帧率:固定 30。成片是 30fps 恒定码流,只有「每 tick 占几帧」由速度决定。 */
export const FPS = 30;

/**
 * 战斗段的播放速度:一个 tick 占几帧。
 *
 * ── 为什么要有这个数,而且它大于 1 ──
 *
 * 判定与移动都是「一 tick 一格」的离散动作,30fps 下一 tick 只占 1 帧时,画面上单位**瞬移**:
 * 前一帧在 A 格、下一帧已在 B 格,没有中间态。观众看到的是一串位置而不是一次移动——这正是
 * 「进入对战后太快了」的来源,不是「时长太短」而是「每个动作没有停留」。
 *
 * 一 tick 占多帧并不改变回放事实:中间帧画的是**同一个 tick 的状态**,只是让它多停几帧。
 * 于是单位在一格上停住、再跳到下一格,读起来像棋类定格,而不是快进。
 *
 * 取值 6 → 每 tick 200ms,一场 180 tick 的对局播 36 秒。取 3 更像回合制快棋,取 10 已接近
 * 逐个兵看意图。默认 6 是这场 c0 实测「跟得上手」的那一档。
 */
export const TICK_FRAMES = 6;

/** 三表逐字节全同的判据键:只由这三栏决定画面,`stateHash`/`tick` 不参与(理由见文件头)。 */
const frameKeyOf = (tick: ReplayTickLine): string =>
  JSON.stringify([tick.units, tick.players, tick.sites]);

/**
 * 一帧 = 回放里的一个 tick。`index` 是帧号(0 起),`timeSec` 是它在成片里的起点。
 *
 * `timeSec` 由帧号算出而不是由 tick 算出:跳段之后 tick 与时间不再线性对应,字幕/音效要挂的是
 * **成片时间轴**。因此这里给的是权威时间轴,后一段(解说对齐)直接消费它。
 */
export type FrameStage = "opening" | "battle" | "result";

export type TimelineFrame = {
  readonly index: number;
  readonly tick: ReplayTickLine;
  readonly timeSec: number;
  /**
   * 这一帧属于成片的哪一段。开场帧复用 tick 0 的画面事实(它没有自己的 tick),
   * 但**不是**战斗帧:字幕/解说按 `stage` 分流,不把开场当第 0 回合的战况。
   */
  readonly stage?: FrameStage;
  /** 结算停留帧复用最后一个 tick，但该 tick 的事件不再发生。此时 `stage` 是 `result`。 */
  readonly hold?: true;
  /** 开场帧的暗罩强度(0..1),由开场进度算出;战斗帧不填。 */
  readonly veil?: number;
  /** 开场帧的归位进度(0 = 四角亮相,1 = 就位);战斗帧不填。 */
  readonly showcase?: number;
};

/**
 * 把 tick 序列映射成帧序列。
 *
 * - `even`:一 tick 一帧,时长 = tick 数 / 30 秒;
 * - `skip`:三表全同的连续段只留首帧,末尾帧强制保留(理由见文件头「末尾帧必须保留」)。
 *
 * 空输入返回空数组:一场没有 tick 的回放在读入端就该被拒,这里不替它造帧。
 */
/**
 * 一个 tick 实际占几帧(把 `--speed` 的入参收成帧数)。
 *
 * `NaN` 会让循环一次都不跑(出零帧成片),`Infinity` 会让它不终止,这两个都不是「慢放」,
 * 退回一 tick 一帧;真正的用法校验在 `render` 的 parseOptions。流式渲染与 `framesOf`
 * 共用这一处收口,不各写一份倍速判据。
 */
export const holdFramesOf = (tickFrames: number): number =>
  Number.isFinite(tickFrames) && tickFrames >= 1 ? Math.min(240, Math.trunc(tickFrames)) : 1;

/**
 * 模式选中的 tick 序列(`even` 全留,`skip` 只留三表变化的首帧 + 末帧)。
 *
 * 这是流式渲染的输入:它只引用 tick 对象(不复制),规模 O(选中 tick 数),与帧数无关。
 */
export const pickedTicksOf = (
  ticks: readonly ReplayTickLine[],
  mode: TimelineMode,
): readonly ReplayTickLine[] => (mode === "even" ? [...ticks] : skipTicks(ticks));

export const framesOf = (
  ticks: readonly ReplayTickLine[],
  mode: TimelineMode,
  tickFrames: number = TICK_FRAMES,
): readonly TimelineFrame[] => {
  const picked = pickedTicksOf(ticks, mode);
  const hold = holdFramesOf(tickFrames);
  // 每个保留的 tick 重复 `hold` 帧:同一 tick 的画面多停几帧,回放事实不变。
  const frames: TimelineFrame[] = [];
  for (const tick of picked) {
    for (let rep = 0; rep < hold; rep += 1) {
      frames.push({ index: frames.length, tick, timeSec: frames.length / FPS });
    }
  }
  return frames;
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

/**
 * 开场帧的构成参数:5 秒。
 *
 * 为什么开场要**插帧**而不是把 tick 0 拉长:tick 0 是「第 0 回合」的画面事实,而开场是
 * 亮相段,两者时间语义不同。插帧同时给了 manifest 一个明确的 `stage` 分界,第二段
 * (字幕/解说)因此不会把亮相当成开局战况。
 */
export const OPENING_FRAMES = FPS * 5;

/**
 * 结算停留的帧数:3 秒。
 *
 * 它同时是两个数的来源:成片尾部要复制几帧,以及结算段第一帧落在全局帧号的哪个位置
 * (结算帧的画内进度 = 全局帧号 −(总帧数 − 本数))。两处各写一份会在改时长时静默错位,
 * 而画面上看起来只是「过渡早了一点」。
 */
export const RESULT_FRAMES = FPS * 3;

/**
 * 开场暗罩的不透明度:从 0.66 起(战场已隐约可见,不是黑场),到 4.7s 降到 0。
 *
 * 等价地写成:底色权重从 34% 升到 100%。前 1.9s 维持在 0.66——观众先看清四个人
 * 与名字牌(停留加长,见 `showcaseAt`);随后随归位一起化开。
 */
export const openingVeilAt = (at: number): number => {
  const time = at / FPS;
  if (time <= 1.9) return 0.66;
  const u = Math.min(1, (time - 1.9) / (4.7 - 1.9));
  return Math.max(0, 0.66 * (1 - u * u * (3 - 2 * u)));
};

/**
 * 归位进度:前 1.9 秒静止亮相——四个人与名字牌先定住让人看一眼,随后走到位,
 * 4.4s 到位。与开场暗罩、名字牌淡出同一套节奏(名字牌 2.6s 起淡出,见 `drawOpening`)。
 */
export const showcaseAt = (at: number): number => {
  const time = at / FPS;
  const u = Math.max(0, Math.min(1, (time - 1.9) / (4.4 - 1.9)));
  return u * u * (3 - 2 * u);
};

/**
 * 在战斗帧前面插一段开场帧。
 *
 * 开场帧复用第一个战斗帧的 tick(那是**唯一的**「开局」事实),标记 `stage: "opening"`,
 * 并带上本帧的暗罩强度。后面的帧整体后移,`index`/`timeSec` 由帧号重算——
 * 成片时间轴只有一份,不出现「开场时间 + 战斗时间」两套坐标。
 */
export const withOpening = (frames: readonly TimelineFrame[]): readonly TimelineFrame[] => {
  const first = frames[0];
  if (first === undefined) return frames;
  const opening: TimelineFrame[] = Array.from({ length: OPENING_FRAMES }, (_, at) => ({
    index: at,
    tick: first.tick,
    timeSec: at / FPS,
    stage: "opening" as const,
    veil: openingVeilAt(at),
    showcase: showcaseAt(at),
  }));
  const battle = frames.map((frame, at) => ({
    ...frame,
    index: OPENING_FRAMES + at,
    timeSec: (OPENING_FRAMES + at) / FPS,
    stage: "battle" as const,
  }));
  return [...opening, ...battle];
};

/**
 * 成片总帧数:开场 + 选中 tick 数 × 每 tick 帧数 + 结算停留(有 result 行时)。
 * 与 `outputFrameAt` 是同一个公式的两个面:前者给上界,后者逐帧取值。
 */
export const totalFramesOf = (input: {
  readonly pickedCount: number;
  readonly tickFrames: number;
  readonly hasResult: boolean;
}): number =>
  OPENING_FRAMES +
  input.pickedCount * holdFramesOf(input.tickFrames) +
  (input.hasResult ? RESULT_FRAMES : 0);

/**
 * 全局帧号 → 帧描述符(流式渲染逐帧取用,不物化整条帧序列)。
 *
 * 与 `[...withOpening(framesOf(ticks, mode, speed)), ...result 帧]` 逐帧等价:
 * 开场帧复用首个选中 tick,战斗帧按 `(index − 开场帧数) / 每 tick 帧数` 落位,
 * 结算帧复用末个选中 tick 且 `hold: true`。索引越界返回 `undefined`。
 *
 * 时间轴仍只由帧号决定(`timeSec = index / FPS`),chunk 边界不重置任何计数。
 */
export const outputFrameAt = (
  index: number,
  picked: readonly ReplayTickLine[],
  tickFrames: number,
  hasResult: boolean,
): TimelineFrame | undefined => {
  const first = picked[0];
  if (first === undefined || !Number.isInteger(index) || index < 0) return undefined;
  if (index < OPENING_FRAMES) {
    return {
      index,
      tick: first,
      timeSec: index / FPS,
      stage: "opening",
      veil: openingVeilAt(index),
      showcase: showcaseAt(index),
    };
  }
  const hold = holdFramesOf(tickFrames);
  const battleIndex = index - OPENING_FRAMES;
  const at = Math.floor(battleIndex / hold);
  const tick = picked[at];
  if (tick !== undefined) {
    return { index, tick, timeSec: index / FPS, stage: "battle" };
  }
  if (!hasResult || battleIndex - picked.length * hold >= RESULT_FRAMES) return undefined;
  const last = picked.at(-1)!;
  return { index, tick: last, timeSec: index / FPS, stage: "result", hold: true };
};

/** 按全局帧号顺序产出全部帧描述符(供流式写帧元数据;与逐帧 `outputFrameAt` 同源)。 */
export function* outputFramesOf(
  picked: readonly ReplayTickLine[],
  tickFrames: number,
  hasResult: boolean,
): Generator<TimelineFrame> {
  const total = totalFramesOf({ pickedCount: picked.length, tickFrames, hasResult });
  for (let index = 0; index < total; index += 1) {
    const frame = outputFrameAt(index, picked, tickFrames, hasResult);
    if (frame !== undefined) yield frame;
  }
}

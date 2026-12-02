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
export const framesOf = (
  ticks: readonly ReplayTickLine[],
  mode: TimelineMode,
  tickFrames: number = TICK_FRAMES,
): readonly TimelineFrame[] => {
  const picked = mode === "even" ? [...ticks] : skipTicks(ticks);
  // `NaN` 会让下面的循环一次都不跑(出零帧成片),`Infinity` 会让它不终止。
  // 这两个都不是「慢放」,退回一 tick 一帧;真正的用法校验在 `render` 的 parseOptions。
  const hold =
    Number.isFinite(tickFrames) && tickFrames >= 1 ? Math.min(240, Math.trunc(tickFrames)) : 1;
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
 * 开场暗罩的不透明度:从 0.66 起(战场已隐约可见,不是黑场),到 3.87s 降到 0。
 *
 * 与原型 A 同一条曲线:原型用 `Image.blend(tint, base, 0.34 + 0.66*ease(0.95,3.87))`,
 * 即底色权重从 34% 升到 100%。等价地写成「暗罩不透明度从 0.66 降到 0」。
 * 前 0.95s 维持在 0.66——观众先看清四个人。
 */
export const openingVeilAt = (at: number): number => {
  const time = at / FPS;
  if (time <= 0.95) return 0.66;
  const u = Math.min(1, (time - 0.95) / (3.87 - 0.95));
  return Math.max(0, 0.66 * (1 - u * u * (3 - 2 * u)));
};

/**
 * 归位进度:0.8 秒静止亮相(看清四个人),随后走到位。
 *
 * 与原型 A 的位移主段同一条区间:1.07s 起走,3.65s 到位。
 */
export const showcaseAt = (at: number): number => {
  const time = at / FPS;
  const u = Math.max(0, Math.min(1, (time - 1.07) / (3.65 - 1.07)));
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

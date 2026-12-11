/**
 * `modelwar render <回放> -o <视频>` 的处理器:读盘 → 逐帧绘图 → ffmpeg 编码 → 落帧元数据。
 *
 * ── 退出码 ──
 *
 * 渲染跑在**已落盘的回放**上,不跑引擎。所以这里只落三种码:
 * `0` 出了 mp4 / `1` 用法错或装载期拒跑(缺参、回放读不出、地图对不上、规则集读不出)/
 * `4` 内部错(写盘或 `ffmpeg` 失败——码位归 hld §9 那张表)。
 *
 * ── 为什么编码走 ffmpeg 而不是在 Node 里编 ──
 *
 * Node 没有 WebCodecs(`'VideoEncoder' in globalThis === false`,原型实测),
 * 而 `ffmpeg` 本机已带 libx264。于是逐帧 → PNG 序列 → `ffmpeg -framerate 30 -i f_%05d.png`
 * 是**唯一**一条不需要额外编码器依赖的确定性路线(同一份回放两次跑出逐字节相同的 PNG)。
 *
 * ── 中间帧落在临时目录,不落输出目录 ──
 *
 * 编码要读一整段 PNG 序列。落输出目录的话,一次 `ffmpeg` 失败就会在那里留下几千张半成品,
 * 而它们既不是产物也不好清理。落在 `mkdtemp` 的临时目录里,`finally` 一次删干净。
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { parseReplay, ReplayReadError } from "@model-war/replay";

import { audioPlanOf, renderAudio, wavOf } from "./battle-audio.js";
import { filmMotionOf, fxPlanOf } from "./battle-fx-layer.js";
import { cellCenter } from "./battlefield.js";
import { createSurface, encodePng, paintFrame, registerFont, type Paint } from "./draw.js";
import { motionPlanOf } from "./motion.js";
import { clashesOf } from "./clash.js";
import { matchContextOf } from "./match-context.js";
import { renderManifestOf } from "./manifest.js";
import { attachRecordsOf, RecordFormatError, recordLinesOf, seasonNoteOf } from "./record.js";
import {
  familyOf,
  findMapByHash,
  MapLookupError,
  resultOf,
  seatsOf,
  type SeatView,
} from "./replay-frame.js";
import { loadRenderRules, RulesetLookupError } from "./rules.js";
import { loadPack, PackLookupError } from "./pixel-assets.js";
import {
  durationSecOf,
  FPS,
  framesOf,
  RESULT_FRAMES,
  TICK_FRAMES,
  withOpening,
  type TimelineFrame,
  type TimelineMode,
} from "./timeline.js";
import { combatPlanOf, eliminationPlanOf, loadStage, type Portrait } from "./watch-screen.js";

/** 退出码。与 hld §9 那张表同源,这里只列本命令会用到的三个。 */
const EXIT_OK = 0;
const EXIT_USAGE_OR_VALIDATION = 1;
const EXIT_INTERNAL = 4;

/** 中文字体。`MW_FONT_FILE` 可覆盖(别的机器上字体路径不同)。 */
const DEFAULT_FONT = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc";

/** 命令行用法。缺参时原样打出去,让人照抄。 */
export const USAGE =
  "用法:modelwar render <replay.jsonl> -o <output.mp4> [--mode even|skip] [--speed <倍速>] [--record <report.json>] [--season-label <赛季名>] [--season-note <副标题>] [--match-id <对局id>] [--no-audio] [--root <仓库根>]";

/**
 * 比赛上下文包的落点:**与视频同名**,只把扩展名换掉(`c11.mp4` → `c11.match-context.json`)。
 * 与帧元数据同一条纪律(见 `manifestPathOf`):固定名会在一目录多局渲染时相互覆盖。
 */
const matchContextPathOf = (outputPath: string): string => {
  if (!/\.mp4$/i.test(outputPath)) {
    return `${outputPath}.match-context.json`;
  }
  return outputPath.replace(/\.mp4$/i, ".match-context.json");
};

type Options = {
  readonly replayPath: string;
  readonly outputPath: string;
  readonly mode: TimelineMode;
  /** 倍速:1 = 一 tick 一帧(原始速度),6 = 一 tick 六帧(默认,慢放)。 */
  readonly speed: number;
  /** 是否带音效轨。默认带;`--no-audio` 关掉,只出画面。 */
  readonly audio: boolean;
  /** 赛季战绩(`report.json`)的路径。缺省时不画开屏小字。 */
  readonly record?: string;
  /** 开场顶部横幅的赛季名(如「S1 赛季」)。缺省不画横幅。 */
  readonly seasonLabel?: string;
  /** 横幅副标题(如「15 模型 · 5460 局」);缺省只有标题一行。 */
  readonly seasonNote?: string;
  /** 对局 id(report 的 `matches[].matchId`)。给了就另写一份比赛上下文包;须与 `--record` 同给。 */
  readonly matchId?: string;
  readonly root: string;
};

/**
 * 参数解析。`-o/--output`、`--mode`、`--speed`、`--record`、`--root` 是带值 flag,其余位置参数是回放路径。
 *
 * 不放进 `apps/cli/src/args.ts` 那张公共表:那张表是**跨子命令**的(摘到不生效的 flag 由各
 * 子命令自决),而 `-o` 只有本命令用,登记进去会让其余子命令的解析器多认一个它不处理的 flag。
 */
const parseOptions = (args: readonly string[]): Options | undefined => {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  // 无值 flag 单独记:写错的 `--no-audoi` 不会像未知带值 flag 那样被静默丢掉,
  // 否则「以为关掉了音效、其实整条带音轨的片子」没有任何提示。
  const toggles = new Set<string>();
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at];
    if (arg === "--audio" || arg === "--no-audio") {
      toggles.add(arg);
      continue;
    }
    if (
      arg === "-o" ||
      arg === "--output" ||
      arg === "--mode" ||
      arg === "--speed" ||
      arg === "--record" ||
      arg === "--season-label" ||
      arg === "--season-note" ||
      arg === "--match-id" ||
      arg === "--root"
    ) {
      // 带值 flag 只吞**下一个位置**:不按 `-` 前缀过滤。
      // 早期版本 `--speed -2` 会把 `-2` 当成下一个 flag 丢掉,于是 speed 静默退回默认值、
      // 出一段和预期完全不同的片子——拒收非法值的代码因此永远走不到。
      const value = args[at + 1];
      if (value !== undefined) {
        flags.set(arg === "--output" ? "-o" : arg, value);
        at += 1;
      }
      continue;
    }
    if (arg !== undefined && !arg.startsWith("-")) {
      positional.push(arg);
    }
  }
  const replayPath = positional[0];
  const outputPath = flags.get("-o");
  if (replayPath === undefined || outputPath === undefined) {
    return undefined;
  }
  const mode = flags.get("--mode") ?? "skip";
  if (mode !== "even" && mode !== "skip") {
    return undefined;
  }
  // 倍速是「一个 tick 占几帧」。非有限值、≤0 一律当用法错,不静默退回默认值——
  // 静默退回会让 `--speed 0` 出一段和预期完全不同的片子而没有任何提示。
  const speed = Number(flags.get("--speed") ?? TICK_FRAMES);
  if (!Number.isFinite(speed) || speed <= 0) {
    process.stderr.write(
      `modelwar render: --speed 要是正数,收到 ${String(flags.get("--speed"))}\n`,
    );
    return undefined;
  }
  if (toggles.has("--audio") && toggles.has("--no-audio")) {
    process.stderr.write("modelwar render: --audio 与 --no-audio 不能同时给\n");
    return undefined;
  }
  if (flags.get("--match-id") !== undefined && flags.get("--record") === undefined) {
    process.stderr.write(
      "modelwar render: --match-id 必须与 --record 同给(上下文包的战绩取自报告)\n",
    );
    return undefined;
  }
  return {
    replayPath,
    outputPath,
    mode,
    speed: Math.min(240, Math.round(speed)),
    audio: !toggles.has("--no-audio"),
    ...(flags.get("--record") === undefined ? {} : { record: resolve(flags.get("--record")!) }),
    ...(flags.get("--season-label") === undefined
      ? {}
      : { seasonLabel: flags.get("--season-label")! }),
    ...(flags.get("--season-note") === undefined
      ? {}
      : { seasonNote: flags.get("--season-note")! }),
    ...(flags.get("--match-id") === undefined ? {} : { matchId: flags.get("--match-id")! }),
    root: resolve(flags.get("--root") ?? process.cwd()),
  };
};

const refuse = (message: string): number => {
  process.stderr.write(`modelwar render: ${message}\n`);
  return EXIT_USAGE_OR_VALIDATION;
};

/**
 * `modelwar render <回放> -o <视频>`。返回退出码(理由见 `apps/cli/src/commands.ts` 的
 * `CommandHandler`:顶层会无条件覆盖 `process.exitCode`)。
 */
export const renderWatchVideo = async (args: readonly string[]): Promise<number> => {
  const options = parseOptions(args);
  if (options === undefined) {
    return refuse(USAGE);
  }
  try {
    return renderNow(options);
  } catch (cause) {
    if (cause instanceof ReplayReadError) {
      return refuse(cause.message);
    }
    if (
      cause instanceof MapLookupError ||
      cause instanceof RulesetLookupError ||
      cause instanceof PackLookupError ||
      cause instanceof RecordFormatError
    ) {
      return refuse(cause.message);
    }
    process.stderr.write(
      `modelwar render: 内部错:${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}\n`,
    );
    return EXIT_INTERNAL;
  }
};

/**
 * 帧元数据的落点:**与视频同名**,只把扩展名换掉(`c11.mp4` → `c11.frames.manifest.json`)。
 *
 * 不能用固定名 `frames.manifest.json`:一个目录里渲染两局(哪怕只是 even/skip 对照),
 * 后一次就静默盖掉前一次,而覆盖没有任何信号——第二张票(字幕/解说)拿到的会是另一局的帧表,
 * 表现成「字幕对不上画面」,而那看起来像是对齐算法错了。
 */
const manifestPathOf = (outputPath: string): string => {
  // 非 `.mp4` 结尾时**追加**而不是替换:替换不中就会返回原路径,而那条路径是视频本身——
  // 拿它写元数据等于把刚编好的片子覆盖成一段 JSON。
  if (!/\.mp4$/i.test(outputPath)) {
    return `${outputPath}.frames.manifest.json`;
  }
  return outputPath.replace(/\.mp4$/i, ".frames.manifest.json");
};

/**
 * 每个 tick 在成片时间轴上的**首帧起点**(秒)。音效挂在这个表上,不自己算一遍
 * `(开场帧数 + tick 号 × 倍速) / FPS`——那会给时间轴建第二个家。
 *
 * 跳段模式丢掉的 tick 不在表里:那些 tick 没有画面,声音也就没有地方可挂。
 */
const tickTimesOf = (frames: readonly TimelineFrame[]): ReadonlyMap<number, number> => {
  const times = new Map<number, number>();
  for (const frame of frames) {
    if (frame.stage !== "battle" || frame.hold === true) continue;
    if (!times.has(frame.tick.tick)) times.set(frame.tick.tick, frame.timeSec);
  }
  return times;
};

/**
 * 读 `--record` 指的那份 `report.json`,收成 slug → 两行小字。
 *
 * 读盘与解析失败都归 `RecordFormatError`(→ 退出码 1):`--record` 是用户显式给的输入,
 * 给错了要停下来,而不是出一支「看起来正常、只是没小字」的片子。
 */
/** 读 `--record` 指的报告原文(已 `JSON.parse`)。读盘/解析失败归 `RecordFormatError`(→ 退出码 1)。 */
const loadRecordSource = (path: string): unknown => {
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch (cause) {
    throw new RecordFormatError(
      `读不到战绩文件 ${path}:${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  try {
    return JSON.parse(source) as unknown;
  } catch (cause) {
    throw new RecordFormatError(
      `战绩文件 ${path} 不是合法 JSON:${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
};

const renderNow = (options: Options): number => {
  const lines = parseReplay(options.replayPath);
  const meta = lines.find((line) => line.type === "meta");
  const ticks = lines.filter((line) => line.type === "tick");
  if (meta === undefined || meta.type !== "meta") {
    return refuse(`${options.replayPath} 没有 meta 行`);
  }
  if (ticks.length === 0) {
    return refuse(`${options.replayPath} 没有 tick 行`);
  }

  const mapsDir = process.env["MW_MAPS_DIR"] ?? join(options.root, "maps");
  const map = findMapByHash(mapsDir, meta.mapHash);
  const rules = loadRenderRules(options.root, meta.ruleset);
  registerFont(process.env["MW_FONT_FILE"] ?? DEFAULT_FONT);

  const recordSource = options.record === undefined ? undefined : loadRecordSource(options.record);
  const seats = ((): readonly SeatView[] => {
    const plain = seatsOf(meta);
    if (recordSource === undefined) {
      return plain;
    }
    return attachRecordsOf(plain, meta.players, recordLinesOf(recordSource));
  })();
  // 交战聚合在渲染开头算好(全量 tick,含 skip 丢掉的):算错了在编码前就停,不出一支缺聚合的片子。
  const clashes = clashesOf(ticks);
  // 比赛上下文包同理:身份对账不过(指错场)时在编码前停,不先渲几千帧再拒。
  const matchContext =
    options.matchId === undefined || recordSource === undefined
      ? undefined
      : matchContextOf({ matchId: options.matchId, source: recordSource, meta, map, seats });
  const battle = framesOf(ticks, options.mode, options.speed);
  const result = resultOf(lines);

  // 开场帧在前,战斗帧在后;结算停留接在最后。三段共用一条时间轴与一个帧号序列。
  const staged = withOpening(battle);
  const last = staged.at(-1);
  const hold = result === undefined || last === undefined ? 0 : RESULT_FRAMES;
  const outputFrames: readonly TimelineFrame[] =
    last === undefined || hold === 0
      ? staged
      : [
          ...staged,
          // 结算帧是**另一块画面**(左栏颁奖 + 终局战场),不是战斗帧加叠层:
          // `stage` 换掉,帧数不变,时长与音轨长度因此逐字节不变。
          ...Array.from({ length: hold }, (_, offset): TimelineFrame => ({
            index: staged.length + offset,
            timeSec: (staged.length + offset) / FPS,
            tick: last.tick,
            stage: "result",
            hold: true,
          })),
        ];

  const pack = loadPack();
  // 开场素材按模型族索引。缺 `stage.json` 时开场退化为无立绘版,不阻塞出片。
  const stage = (() => {
    try {
      return loadStage(pack.dir);
    } catch {
      return undefined;
    }
  })();
  const portraits = new Map<number, Portrait>();
  if (stage !== undefined) {
    for (const seat of seats) {
      const portrait = stage.portraitOf(familyOf(seat.model));
      if (portrait !== undefined) portraits.set(seat.seat, portrait);
    }
  }
  const surface = createSurface(
    map,
    seats,
    pack,
    portraits,
    stage,
    eliminationPlanOf({ frames: outputFrames }),
    combatPlanOf({
      ticks,
      rangeOf: rules.rangeOf,
      speedOf: rules.speedOf,
      damageOf: rules.damageOf,
    }),
    options.seasonLabel,
    options.seasonNote ?? (recordSource === undefined ? undefined : seasonNoteOf(recordSource)),
  );

  // 动效与音效读同一份事实:推导一次,两个消费者各挑自己那份。
  const colors = new Map(seats.map((seat) => [seat.seat, seat.color]));
  const fx = fxPlanOf({
    frames: outputFrames,
    ticks,
    map,
    pack,
    colors,
    cellOf: (x, y) => cellCenter(surface, x, y),
  });
  const openingAt = 0;
  // 行进插值只改「画在哪」:它读帧序列与格子几何,不碰时间轴、不碰 tick 对象。
  // 结算帧(`hold === true`)不进计划——那份画面是终局快照,本来就不应该动。
  const motion = motionPlanOf({
    frames: outputFrames,
    cellOf: (x, y) => cellCenter(surface, x, y),
    speed: options.speed,
    // 兵种速度来自规则集:骑兵一 tick 走两格,插值判据不能按一格写死。
    speedOf: rules.speedOf,
  });
  const audio = options.audio
    ? audioPlanOf({
        cues: fx.cues,
        tickTime: tickTimesOf(outputFrames),
        openingAt,
        durationSec: durationSecOf(outputFrames),
      })
    : undefined;
  const stagingDir = mkdtempSync(join(tmpdir(), "modelwar-watch-"));

  /**
   * 这一帧的行进插值:逻辑像素给战场层,成片像素给动效层。
   * 两个消费者拿的是**同一份计划**的同一次换算,所以剪影与战场层的人不会差一像素。
   * 结算帧也走这条路:那画面里的农民与战斗帧是同一套剪影,位置也来自同一份计划。
   */
  const motionOf = (index: number): Pick<Paint, "motion" | "fxMotion" | "facing"> => {
    const planned = motion.frameOf(index);
    // 静止朝向与位置是两份不同的答案,所以分开取:这一帧可能一个人都没在走,但都记得脸朝哪边。
    const still = motion.facingOf(index);
    const face = still === undefined ? {} : { facing: still };
    if (planned === undefined) return face;
    const film = filmMotionOf(planned);
    return film === undefined
      ? { motion: planned, ...face }
      : { motion: planned, fxMotion: film, ...face };
  };

  try {
    outputFrames.forEach((frame, at) => {
      paintFrame(
        surface,
        {
          view: {
            index: frame.index,
            timeSec: frame.timeSec,
            tick: frame.tick,
            seats,
          },
          frameCount: outputFrames.length,
          result,
          maxHpOf: rules.maxHpOf,
          captureTicks: rules.captureTicks,
          stage: frame.stage ?? "battle",
          ...(frame.veil === undefined ? {} : { veil: frame.veil }),
          ...(frame.showcase === undefined ? {} : { showcase: frame.showcase }),
          fx,
          ...(fx === undefined ? {} : { skipWorkers: true }),
          ...motionOf(frame.index),
        },
        options.mode,
        options.replayPath,
      );
      writeFileSync(join(stagingDir, `f_${String(at).padStart(5, "0")}.png`), encodePng(surface));
    });

    const outputPath = resolve(options.outputPath);
    mkdirSync(dirname(outputPath), { recursive: true });
    const encoded = encodeWithFfmpeg(
      stagingDir,
      outputPath,
      audio === undefined ? undefined : renderAudio(audio, durationSecOf(outputFrames)),
    );
    if (encoded !== EXIT_OK) {
      return encoded;
    }
    writeFileSync(
      manifestPathOf(outputPath),
      `${JSON.stringify(
        renderManifestOf({
          replay: options.replayPath,
          map: map.name,
          mapHash: meta.mapHash,
          mode: options.mode,
          frames: outputFrames,
          seats,
          result,
          clashes,
        }),
        null,
        2,
      )}\n`,
    );
    if (matchContext !== undefined) {
      writeFileSync(matchContextPathOf(outputPath), `${JSON.stringify(matchContext, null, 2)}\n`);
    }
    process.stdout.write(
      `modelwar render: ${options.mode} ${String(outputFrames.length)} 帧 ` +
        `${durationSecOf(outputFrames).toFixed(1)}s → ${outputPath}\n` +
        `  帧元数据 → ${manifestPathOf(outputPath)}\n` +
        (matchContext === undefined ? "" : `  比赛上下文 → ${matchContextPathOf(outputPath)}\n`),
    );
    return EXIT_OK;
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
};

/**
 * `ffmpeg` 编码 PNG 序列(可并一条音轨)。失败时把它的最后几行 stderr 带出去,否则只剩一个退出码。
 *
 * ── 为什么这里不再补一截 `tpad` ──
 *
 * 结算停留帧**已经**在 `outputFrames` 里(它是真实画出来的帧,manifest 也记着它)。早期版本
 * 还额外用 `tpad=stop_mode=clone` 再克隆一截,于是成片比 manifest 长 3 秒、打印时长也短 3 秒,
 * 而音轨若按 manifest 对齐就会在尾部被截。现在只有一个真源:帧序列。
 */
const encodeWithFfmpeg = (
  stagingDir: string,
  outputPath: string,
  samples: Float32Array | undefined,
): number => {
  const args = ["-y", "-framerate", String(FPS), "-i", join(stagingDir, "f_%05d.png")];
  if (samples !== undefined) {
    const wav = join(stagingDir, "battle.wav");
    writeFileSync(wav, wavOf(samples));
    args.push("-i", wav, "-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-b:a", "160k");
  } else {
    args.push("-an");
  }
  args.push(
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "20",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    outputPath,
  );
  const outcome = spawnSync("ffmpeg", args, { encoding: "utf8" });
  if (outcome.error !== undefined) {
    process.stderr.write(`modelwar render: 起不了 ffmpeg:${outcome.error.message}\n`);
    return EXIT_INTERNAL;
  }
  if (outcome.status !== 0) {
    process.stderr.write(`modelwar render: ffmpeg 退出码 ${String(outcome.status)}\n`);
    process.stderr.write(`${outcome.stderr.split("\n").slice(-8).join("\n")}\n`);
    return EXIT_INTERNAL;
  }
  return EXIT_OK;
};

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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { parseReplay, ReplayReadError } from "@model-war/replay";

import { createSurface, encodePng, paintFrame, registerFont } from "./draw.js";
import { renderManifestOf } from "./manifest.js";
import { findMapByHash, MapLookupError, resultOf, seatsOf } from "./replay-frame.js";
import { loadRenderRules, RulesetLookupError } from "./rules.js";
import { durationSecOf, FPS, framesOf, type TimelineMode } from "./timeline.js";

/** 退出码。与 hld §9 那张表同源,这里只列本命令会用到的三个。 */
const EXIT_OK = 0;
const EXIT_USAGE_OR_VALIDATION = 1;
const EXIT_INTERNAL = 4;

/** 中文字体。`MW_FONT_FILE` 可覆盖(别的机器上字体路径不同)。 */
const DEFAULT_FONT = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc";

/** 命令行用法。缺参时原样打出去,让人照抄。 */
export const USAGE =
  "用法:modelwar render <replay.jsonl> -o <output.mp4> [--mode even|skip] [--root <仓库根>]";

type Options = {
  readonly replayPath: string;
  readonly outputPath: string;
  readonly mode: TimelineMode;
  readonly root: string;
};

/**
 * 参数解析。`-o/--output`、`--mode`、`--root` 是带值 flag,其余位置参数是回放路径。
 *
 * 不放进 `apps/cli/src/args.ts` 那张公共表:那张表是**跨子命令**的(摘到不生效的 flag 由各
 * 子命令自决),而 `-o` 只有本命令用,登记进去会让其余子命令的解析器多认一个它不处理的 flag。
 */
const parseOptions = (args: readonly string[]): Options | undefined => {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at];
    if (arg === "-o" || arg === "--output" || arg === "--mode" || arg === "--root") {
      const value = args[at + 1];
      if (value !== undefined && !value.startsWith("-")) {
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
  return { replayPath, outputPath, mode, root: resolve(flags.get("--root") ?? process.cwd()) };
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
    if (cause instanceof MapLookupError || cause instanceof RulesetLookupError) {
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

  const seats = seatsOf(meta);
  const frames = framesOf(ticks, options.mode);
  const result = resultOf(lines);
  const surface = createSurface(map);
  const stagingDir = mkdtempSync(join(tmpdir(), "modelwar-watch-"));

  try {
    frames.forEach((frame, at) => {
      paintFrame(
        surface,
        {
          view: { index: frame.index, timeSec: frame.timeSec, tick: frame.tick, seats },
          frameCount: frames.length,
          result,
          maxHpOf: rules.maxHpOf,
          captureTicks: rules.captureTicks,
        },
        options.mode,
        options.replayPath,
      );
      writeFileSync(join(stagingDir, `f_${String(at).padStart(5, "0")}.png`), encodePng(surface));
    });

    const outputPath = resolve(options.outputPath);
    mkdirSync(dirname(outputPath), { recursive: true });
    const encoded = encodeWithFfmpeg(stagingDir, outputPath, frames.length);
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
          frames,
          seats,
        }),
        null,
        2,
      )}\n`,
    );
    process.stdout.write(
      `modelwar render: ${options.mode} ${String(frames.length)} 帧 ` +
        `${durationSecOf(frames).toFixed(1)}s → ${outputPath}\n` +
        `  帧元数据 → ${manifestPathOf(outputPath)}\n`,
    );
    return EXIT_OK;
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
};

/** `ffmpeg` 编码 PNG 序列。失败时把它的最后几行 stderr 带出去,否则只剩一个退出码。 */
const encodeWithFfmpeg = (stagingDir: string, outputPath: string, frameCount: number): number => {
  if (frameCount === 0) {
    return refuse("没有可编码的帧");
  }
  const outcome = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-framerate",
      String(FPS),
      "-i",
      join(stagingDir, "f_%05d.png"),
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
    ],
    { encoding: "utf8" },
  );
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

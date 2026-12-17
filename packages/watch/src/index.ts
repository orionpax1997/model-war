/**
 * watch 包:观战渲染(单场回放 + 地图 → mp4)。
 *
 * ── 它为什么是独立包而不是 `replay` 的一部分 ──
 *
 * `replay` 包的身份是「回放格式 + 解析 + stateHash 原语」,对外承诺的是一条**纯读入**的边
 * (hld §3.1)。观战渲染要读地图文件、要 spawn `ffmpeg`、要引 `@napi-rs/canvas`——这三样任何一样
 * 放进 `replay` 都会把那条边掰弯,而 `replay` 的依赖门禁正是这么写的
 * (`.dependency-cruiser.js` 的 `replay-may-only-depend-on-schema`)。所以渲染住在新包,
 * 依赖方向是 `schema ← replay ← watch`,单向。
 *
 * ── 它不依赖引擎 ──
 *
 * 观战视频读的是**回放**,不是重新跑一遍对局(hld §3.1 的「回放可复算」那一侧)。
 * 因此本包不 import `engine`,也不 import `runner`。
 *
 * ── 这个文件导出的东西分三层 ──
 *
 * 1. **事实层**(纯函数,可单测):时间映射、逐帧切片、帧元数据;
 * 2. **绘制层**(吃 canvas,输出 PNG):把一帧画成一张图;
 * 3. **处理器**(`renderWatchVideo`):参数解析、读盘、串起前两层、spawn `ffmpeg`。
 */

export {
  durationSecOf,
  FPS,
  framesOf,
  holdFramesOf,
  OPENING_FRAMES,
  openingVeilAt,
  outputFrameAt,
  outputFramesOf,
  pickedTicksOf,
  RESULT_FRAMES,
  showcaseAt,
  totalFramesOf,
  withOpening,
  type FrameStage,
  type TimelineFrame,
  type TimelineMode,
} from "./timeline.js";

export {
  assignSeatColors,
  colorOfSeat,
  FALLBACK_COLORS,
  familyOf,
  findMapByHash,
  KNOWN_COLORS,
  MapLookupError,
  NEUTRAL_COLOR,
  resultOf,
  SEAT_COLORS,
  seatsOf,
  subjectOwnerOf,
  type FrameView,
  type SeatView,
} from "./replay-frame.js";

export {
  audioPlanOf,
  AUDIO_RATE,
  renderAudio,
  wavOf,
  writeWavFile,
  type AudioNote,
  type AudioPlan,
  type AudioPlanInput,
} from "./battle-audio.js";

export {
  cuesOf,
  DAMAGE_FRAMES,
  FX_FRAMES,
  fxStreamOf,
  planFx,
  statesOf,
  tickStateProviderOf,
  type FxStreamInput,
  type TickStateProvider,
  type ActiveCue,
  type CaptureState,
  type Cue,
  type CueKind,
  type DamageState,
  type FxFrame,
  type Point,
  type TickState,
  type WorkerState,
} from "./battle-fx.js";

export {
  drawFarmer,
  paintBattleFx,
  paintCapture,
  paintDamage,
  paintResultWorkers,
  resultBoxPointOf,
  type CaptureArt,
  type ResultMapBox,
} from "./battle-fx-draw.js";

export {
  fxPlanOf,
  fxStreamPlanOf,
  filmMotionOf,
  type FilmMotion,
  type FxPlan,
  type FxStreamPlanInput,
} from "./battle-fx-layer.js";

export {
  motionPlanOf,
  motionStreamPlanOf,
  MOVE_LIFT,
  PHASE_LIMIT,
  type MotionStreamPlanInput,
  type MotionFacing,
  type MotionFrame,
  type MotionPlan,
  type MotionPlanInput,
  type MotionStep,
} from "./motion.js";

export {
  CAVALRY_CYCLE,
  CAVALRY_GLYPH,
  INFANTRY_CYCLE,
  isSilhouetteRole,
  paintUnit,
  UNIT_ART,
  type UnitRole,
  type UnitSilhouette,
} from "./unit-art.js";

export {
  frameManifestOf,
  renderManifestOf,
  writeRenderManifestFile,
  type FrameManifest,
  type RenderManifest,
  type ResultManifest,
} from "./manifest.js";

export {
  FRAME_HEIGHT,
  FRAME_WIDTH,
  createSurface,
  encodePng,
  paintFrame,
  registerFont,
  shortModelName,
  type Pace,
  type Paint,
  type Surface,
} from "./draw.js";

export {
  contactAnchor,
  loadPack,
  paintArt,
  type PaintOptions,
  PackLookupError,
  readPackManifest,
  type Pack,
  type PackImage,
  type PackManifest,
} from "./pixel-assets.js";

export {
  boardCallOf,
  boardStatsOf,
  boothsOf,
  combatPlanOf,
  drawOpening,
  drawSettled,
  ELIMINATION_FADE,
  eliminatedArtOf,
  eliminatedOf,
  eliminationPlanOf,
  eliminationPlanOfPicked,
  loadStage,
  openingVeil,
  settledStateOf,
  STANDING,
  type Booth,
  type CombatPlan,
  type EliminationPlan,
  type Portrait,
  type SettledState,
  type StageAssets,
  type StagePose,
} from "./watch-screen.js";

export {
  championArtOf,
  championPoseOf,
  drawResult,
  rankingRowsOf,
  RESULT_SLIDE_FRAMES,
  resultMapBoxOf,
  resultViewOf,
  type RankingRow,
  type ResultPaint,
  type ResultView,
} from "./result-screen.js";

export { loadRenderRules, RulesetLookupError, type RenderRules } from "./rules.js";

export { attachRecordsOf, RecordFormatError, recordKeyOf, recordLinesOf } from "./record.js";

export { renderWatchVideo, USAGE } from "./render.js";

export { clashesOf, CLASH_RADIUS, type ClashManifest, type ClashSeatLosses } from "./clash.js";

export {
  matchContextOf,
  RECENT_N,
  type MatchContext,
  type MatchContextBefore,
  type MatchContextPlayer,
} from "./match-context.js";

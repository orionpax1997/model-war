/**
 * 陪练池装载：把「四份钉死的身份」解析成**盘上真实字节**，并逐份钉住内容摘要。
 *
 * ── 池子是哪四份 ──
 *
 * 榜单侧的 `TRIAL_SPARRING_LADDER`（钉死的模型 slug + 冻结存档运行标识 + 期望摘要，来源
 * `runs/2026-11-02T04-53-46-815Z` 的强弱序）。四份就是全部对手：榜首 / 次强 / 次弱 / 末位。
 * 名字固定，与「正在给谁生成」无关。
 *
 * 每场只坐其中三份（候选 + 三份 = 四个座位），四种三选一组合各跑一遭。选哪三份是计划的事
 * （见 `@model-war/schema` 的 `TRIAL_SPARRING_ROLE_ORDER` 与 runner 的 `buildTrialPlan`），
 * 装载这边只管把四份都解析出来；任何一份缺失/摘要不符即拒绝整池。
 *
 * ── 为什么不再有「在位」那一份 ──
 *
 * 一度有过第四份：正在被优化的那个模型自己最近一次冻结存档。它有两个毛病，都直接落在测量上。
 * 一是它量的是「跟自己比」，与「对固定陪练能打多少」不是同一件事，而候选自己的历史版本每轮
 * 都在变，同一份脚本因此会在不同轮次面对不同的对手集合。二是它随本机 `archive/` 里有什么而
 * 变：同一份脚本、同一套规则，换台机器就能换出一张不同的网格，`planSha256` 也跟着变，
 * 「这 32 场是它跑出来的」这句话在本机之外无法复核。所以对手集合改成只有钉死的那三份。
 *
 * 「模型首次生成、尚无冻结存档」这个分支也一并消失：没有存档不再是任何一格的前提条件，
 * 于是没有代位档、没有 `#substitute` 来源后缀——四份钉死身份对谁都一样。
 *
 * ── 摘要为什么现算，为什么不信记录 ──
 *
 * `meta.json` 里的 `scriptSha256` 是落档那一刻的自述；这里回答的是「盘上这份 `script.js` 是不是
 * 当初那一份」，所以只认字节：读 `script.js` → sha256 → 与钉死值逐字比。不符即拒绝，并把角色、
 * 模型、运行标识、期望值与实际值一起报出来（拒绝理由要能让人立刻知道换的是哪一份）。
 * 交回的 `code` 与用来算摘要的是**同一份字节**，不给「算完摘要再读一次」留缝。
 *
 * ── 为什么交回结果而不是抛 ──
 *
 * 装载失败（缺档 / 摘要不符 / 目录读不了）在调用方那里有两种归宿：生成侧是 infra 错（不回喂
 * 候选），报告侧可能只想跳过。所以这里只交回 `{ok:false, reason}`，让调用方决定是打 infra 还是
 * 留痕；`reason` 一律是人话且指名哪一份。本包不得 import engine（runner 的硬约束），
 * 交回的 `code` 由 `apps/cli` 交给真沙箱。
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  TRIAL_SPARRING_LADDER,
  TRIAL_SCRIPT_ID_SEPARATOR,
  type TrialPlanScript,
  type TrialSparringIdentity,
  type TrialSparringLadderRole,
} from "@model-war/schema";

/** sha256(小写十六进制)。与 `scheduler.ts` / `gen` 侧的同名 helper 逐字同义（各留一份，不跨包）。 */
const sha256Hex = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

const ROLE_LABELS: Record<TrialSparringLadderRole, string> = {
  top: "榜首",
  upper: "次强",
  lower: "次弱",
  last: "末位",
};

/** 计划里的来源指针写法：`archive:<slug>/<runId>`。 */
export const sparringSourceOf = (slug: string, runId: string): string => `archive:${slug}/${runId}`;

/**
 * 计划里的对手 id：**角色限定**的 `<role>:<slug>`。
 *
 * 候选模型自己可能就是四份之一（给 `deepseek-v4.1-flash` 生成时，候选与次强那一份是同一
 * 个模型的两份字节），裸 slug 会让计划里两份脚本撞名。角色限定把「哪一份」与「谁」分开：
 * 同一 slug 允许按角色重复出现，而 `role` 仍单列。座位表（`seats`）引用这个 id。
 */
export const sparringScriptIdOf = (role: TrialSparringLadderRole, slug: string): string =>
  `${role}${TRIAL_SCRIPT_ID_SEPARATOR}${slug}`;

/** 盘上存档脚本的相对位置（相对安装根；拒绝理由里逐字引用这一串）。 */
export const sparringScriptPathOf = (id: string, runId: string): string =>
  `archive/${id}/${runId}/script.js`;

/** 装载输入。`ladder` 缺省取 schema 的钉死身份；只有夹具会覆盖它。 */
export type LoadSparringPoolOptions = {
  readonly root: string;
  readonly ladder?: readonly TrialSparringIdentity[];
};

/** 一份装载好的陪练：计划条目 + 执行用的脚本源码（两者出自同一份字节）。 */
export type LoadedSparringScript = {
  readonly script: TrialPlanScript;
  /** `script.js` 的源码（算摘要的就是它）。执行器直接拿它建 VM。 */
  readonly code: string;
  /** 盘上位置（相对安装根）。 */
  readonly path: string;
};

/** 装载好的陪练池：顺序恒为 榜首 → 次强 → 次弱 → 末位。 */
export type SparringPool = {
  readonly scripts: readonly LoadedSparringScript[];
};

export type LoadSparringPoolResult =
  | { readonly ok: true; readonly pool: SparringPool }
  | { readonly ok: false; readonly reason: string };

/** 计划要的那一格：四份陪练的身份（不含源码），可直接喂 `buildTrialPlan` 的 `scripts`。 */
export const sparringPoolScriptsOf = (pool: SparringPool): readonly TrialPlanScript[] =>
  pool.scripts.map((entry) => entry.script);

type ScriptRead = { readonly ok: true; readonly bytes: Buffer } | { readonly ok: false };

const readScriptBytes = (path: string): ScriptRead => {
  try {
    return { ok: true, bytes: readFileSync(path) };
  } catch {
    return { ok: false };
  }
};

/** 一份字节 → 装载结果（计划条目 + 源码）；摘要取自这同一份字节。 */
const entryOf = (options: {
  readonly role: TrialSparringLadderRole;
  readonly slug: string;
  readonly runId: string;
  readonly bytes: Buffer;
}): LoadedSparringScript => ({
  script: {
    id: sparringScriptIdOf(options.role, options.slug),
    role: options.role,
    source: sparringSourceOf(options.slug, options.runId),
    scriptSha256: sha256Hex(options.bytes),
  },
  code: options.bytes.toString("utf8"),
  path: sparringScriptPathOf(options.slug, options.runId),
});

/** 读一份钉死的存档脚本并比对摘要；不符即交回指名道姓的拒绝理由。 */
const readPinnedScript = (options: {
  readonly root: string;
  readonly role: TrialSparringLadderRole;
  readonly slug: string;
  readonly runId: string;
  readonly expectedSha256: string;
}):
  | { readonly ok: true; readonly script: LoadedSparringScript }
  | { readonly ok: false; readonly reason: string } => {
  const path = sparringScriptPathOf(options.slug, options.runId);
  const where = `${ROLE_LABELS[options.role]}（${options.role}，${options.slug}）`;
  const read = readScriptBytes(join(options.root, path));
  if (!read.ok) {
    return {
      ok: false,
      // 缺档有两种成因，而它们的**做法完全不同**：盘上真没有这份存档（例如新 worktree / 干净克隆
      // 没拷 `archive/`，见 README）vs 存档目录在但那一跑没落 `script.js`。只写「读不到」会
      // 让人先去翻摘要，所以区分开；两种都说清能做的事。
      reason: existsSync(join(options.root, "archive", options.slug))
        ? `${where}的存档脚本读不到：${path}（该运行标识下没有 script.js）`
        : `${where}的存档脚本读不到：${path}（archive/${options.slug}/ 整个不存在：新 worktree 或干净克隆要先拷 archive/，见 README）`,
    };
  }
  const actual = sha256Hex(read.bytes);
  if (actual !== options.expectedSha256) {
    return {
      ok: false,
      reason:
        `${where}的存档脚本内容摘要不符：${path}` +
        `（钉死 ${options.expectedSha256}，盘上 ${actual}）`,
    };
  }
  return {
    ok: true,
    script: entryOf({
      role: options.role,
      slug: options.slug,
      runId: options.runId,
      bytes: read.bytes,
    }),
  };
};

/**
 * 装载陪练池：按 role 解析到 `archive/<slug>/<runId>/script.js`，现算内容摘要并校验。
 *
 * 交回的 `scripts` 顺序恒为 榜首 → 次强 → 次弱 → 末位；任何一份失败即整池拒绝
 * （`{ok:false, reason}`，理由指名是哪一份、期望与实际的摘要各是什么）。
 */
export const loadSparringPool = (options: LoadSparringPoolOptions): LoadSparringPoolResult => {
  const ladder = options.ladder ?? TRIAL_SPARRING_LADDER;
  const loaded: LoadedSparringScript[] = [];
  for (const identity of ladder) {
    const read = readPinnedScript({
      root: options.root,
      role: identity.role,
      slug: identity.id,
      runId: identity.runId,
      expectedSha256: identity.scriptSha256,
    });
    if (!read.ok) return { ok: false, reason: `陪练池装载失败：${read.reason}` };
    loaded.push(read.script);
  }
  return { ok: true, pool: { scripts: loaded } };
};

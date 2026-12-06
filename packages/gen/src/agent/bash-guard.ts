/**
 * `bash` 的前置闸:用 `sed -i` 改**交付片段**的那一步,直接拒绝执行。
 *
 * ── 为什么提示词不够 ──
 *
 * 「改源码用 `edit`,不要用 `sed -i`」在两处都写着(`edit` 的声明与首条消息的沙箱清单),而实测
 * 轨迹里它照样出现:一轮 64 步的会话里 `bash sed -i` 用了 8 次,其中一次还把文件改坏。原因是
 * `sed -i` 的失败**没有信号**——`s///` 不命中时它安静地退出 0,命中多处时它只改第一处,两种
 * 情况模型都看不见;而 `edit` 对不上时会点名第几块、为什么。所以被劝退的那条路在模型眼里
 * 「更省事」,劝阻赢不了肌肉记忆。把闸放在执行前:那一步不跑,回一句处方。
 *
 * ── 判据只认两件事同时成立 ──
 *
 * 1. 这个片段里有一次**就地编辑**的 `sed`(`-i` / `--in-place`,含 `-ni` 这类合并短参);
 * 2. 它点名的是**交付物**(`script.ts`,含 `/workspace/` 前缀与 `*.ts` 通配)。
 *
 * 两条都成立才拒。只认其中任一条会把别的东西一起打掉:`sed -n 'a,bp'` 是读(本仓到处劝它用),
 * 而 `sed -i` 改模型自己建的中间结果(`/workspace/out.txt`)是**允许**的——分几步算时把中间
 * 结果落到文件里再同法处理,正是首条消息教它的做法。
 *
 * ── 为什么是文本判据而不是真解析 shell ──
 *
 * 这里判的不是「这条命令会不会改到片段」,而是「模型是不是在拿 `sed -i` 当编辑器改片段」。
 * 前者做不到(变量展开、命令替换、`xargs`、脚本文件都逃得掉一次静态扫描),后者只要认出那
 * 个写法就够了。所以闸的口径是**保守**:认不出来就放行,让它去改、去失败、去从 `sed` 的静默
 * 里学到东西;认出来了才拦,而拦的理由只有一条——这条路在别处有更好的替身。
 *
 * 跳过判定的三种写法是有意的:`sed -i` 出现在引号里的字符串、注释里、或作为 `grep` 的搜索模式
 * 时,它没有被执行。第一条靠 caller 自己看不住(引号配对要真解析),所以判据不试图区分引号 —
 * 代价是 `grep 'sed -i' x` 这种也会被拒,而它极少出现在会话里,且被拒的消息会直说改用什么。
 */

/** 就地编辑的 `sed`:`-i`、`-i.bak`、`-ni` / `-Ei` 这类合并短参,以及 `--in-place[=SUF]`。 */
const IN_PLACE_FLAG = /^(?:-[A-Za-z]*i[A-Za-z]*(?:\.[^\s]*)?|--in-place(?:=[^\s]*)?)$/u;

/** 命令的分段边界:`&&`、`||`、`;`、`|`、换行。闸按分段看,一条命令串里可以有别的段。 */
const SEGMENT_SEPARATOR = /(?:&&|\|\||[;|\n])/u;

/** 交付物的名字。工作区里只有这一个文件是参赛脚本,其余 `.ts` 都是模型自己的中间结果。 */
const PROTECTED_BASENAME = /^script\.ts$/u;

/** 通配到全部片段的那两种写法。 */
const PROTECTED_GLOB = /^(?:\*\.ts|\/workspace\/\*\.ts)$/u;

/**
 * 这一格 token 指的是不是交付片段。
 *
 * 认三种写法:裸文件名(`main.ts`)、带工作区前缀(`/workspace/main.ts`)、通配(`*.ts`)。
 * 其余 `.ts`(`/workspace/draft.ts`、`src/x.ts`)不是交付面,闸不管——模型在自己的中间文件上
 * 怎么改是它的事。
 */
const isProtectedTarget = (token: string): boolean => {
  if (PROTECTED_GLOB.test(token)) return true;
  const base = token.slice(token.lastIndexOf("/") + 1);
  return PROTECTED_BASENAME.test(base);
};

/** 一段命令里有没有「`sed` + 就地编辑 + 交付片段」这三件事同时成立。 */
const segmentRefuses = (segment: string): boolean => {
  const tokens = segment.split(/\s+/u).filter((token) => token !== "");
  const edits = tokens.some((token) => token === "sed" || token.endsWith("/sed"));
  if (!edits) return false;
  if (!tokens.some((token) => IN_PLACE_FLAG.test(token))) return false;
  return tokens.some(isProtectedTarget);
};

/** 闸的结论:放行,或者附一句给模型读的处方。 */
export type BashGuardVerdict =
  | { readonly kind: "ok" }
  | { readonly kind: "refused"; readonly message: string };

/**
 * 拒绝时回给模型的话。
 *
 * 三句,顺序就是它该读的顺序:哪一步没跑(不是「错了」)、为什么(静默的两种失败)、改用什么
 * (逐字给一次调用形状)。不给逐字正例的话,模型下一步最常见的替代是回 `bash` 换一种改法
 * (`perl -i`、`truncate`)——那是把同一件事搬了个家。
 */
const REFUSAL =
  "bash:这一步没有执行——命令串里有 `sed -i` 在改交付物 `script.ts`。\n" +
  "那条路在这里不可用:`sed -i` 的替换不命中时静默退出 0、命中多处时只改第一处,两种你都看不见, " +
  "而文件已经被改成别的样子。\n" +
  "改脚本请改用 edit,逐字形状:" +
  'edit {"edits": [{"oldText": "<原文>", "newText": "<新文>"}]}' +
  "\n它对不上时会点名第几块、为什么,而且全命中才落盘。`sed -i` 仍可以用在你自己建的中间结果上" +
  "(`/workspace/out.txt` 之类),`sed -n 'a,bp'` 读脚本也照旧。";

/**
 * 判一条 `bash` 命令串要不要在执行前拦下。
 *
 * 纯函数:同一份命令串产出同一个结论,没有读盘、没有时钟。接线在 `pipeline.ts` 的执行器里
 * (`bash` 那一支,`sandbox.run` 之前)。
 */
export const guardBash = (command: string): BashGuardVerdict =>
  command.split(SEGMENT_SEPARATOR).some(segmentRefuses)
    ? { kind: "refused", message: REFUSAL }
    : { kind: "ok" };

/** 被闸拒的那一步的退出码:借用 `EX_USAGE`,与沙箱自己的非零退出分得开。 */
export const BASH_GUARD_EXIT_CODE = 64;

/**
 * 这道闸在身份清单里的那一格取值。
 *
 * 它是一个**描述**而不是判据本体:清单记录「模型面对的世界有什么墙」,而这道墙的细则(哪几
 * 种写法、哪些放行)住在 `segmentRefuses` 与 `isProtectedTarget` 里。写成一句话是为了让读档的人
 * 一眼看到「当时有没有这道墙」,不为了让它可计算——可计算的那一份已经有了。
 */
export const BASH_GUARD_SCOPE = "in-place-edit-of-deliverable-script";

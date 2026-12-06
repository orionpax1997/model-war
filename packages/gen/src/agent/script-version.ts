/**
 * 「这一版脚本是什么、相对上一版变了多少」的**唯一口径**:读数、指纹、行级差异量与差异大类。
 *
 * ── 为什么它单独一个文件 ──
 *
 * 这两件事(指纹、差异量)有两个读者,而它们必须说同一个数:
 *
 * 1. `write` 的**回显**(`host/file-service.ts`):写完之后当场告诉模型「这一版是什么、比上一版
 *    变了多少」;
 * 2. 回显就是唯一的读者:历史已改回逐字，不再单设第二读者。
 *
 * 两个读者对同一个版本的读数必须是同一个(pin 相同的 sha 短码、相同的行数),否则模型在回显里
 * 看到一个 sha、下一轮在历史里看到另一个,而它没有任何办法分辨哪一个是它写的那一版。所以口径
 * 落在这一处,两边都 import,谁都不许自己拼第二份——**这里没有第二份字面量,只有这一处**。
 *
 * ── 为什么是「量化指纹 + 差异量」,而不是 diff ──
 *
 * 这组数的大小与文件长度无关(行数是十进制数、sha 取 8 个十六进制字符),一份 700 行的脚本落进来
 * 仍然是一行读数。真正的 diff 不是 O(1) 的:它与「改了多少」成正比,而 `history.ts` 把这些字节带
 * 进后续每一轮(每一步重发),于是那笔成本是**永久**的——一次 300 行的 diff 会在之后每一次请求里
 * 重付一遍。模型刚亲手写下新内容,它缺的从来不是「哪几行变了」的原文(原文就在它上一条 assistant
 * 消息里),而是「变了多少、值不值得再 check 一次」这个判决依据;那恰好是一个数。pi 的 diff 则是
 * 给**人**看的那一层(高亮、折叠、跳转),两个读者的带宽不同,不该共用一种形状。
 *
 * ── 三条明确的「不做」 ──
 *
 * 1. 不模糊匹配、不用相似度、不归一缩进:差异量是行级最长公共子序列的严格计数,不是「大概像」。
 * 2. 不归一 CRLF:本仓的两条写路都写 LF,换行符的差异在这里不存在。
 * 3. 不读盘、不碰时钟:纯函数,同一份输入产出同一份字节。
 */

import { sha256Hex } from "../archive.js";

/**
 * 回显里的 `(N chars, M lines)` 那一对数,两个口径都在这里定死。
 *
 * 这两个数从**模型给的那一串**算,不从落盘后的文件重读一遍算:同一次调用里没有别人能改这份
 * 文件,重读只会多一次可以失败的系统调用,而它失败时该报什么并没有说法。(`write` 确实会读一次
 * 文件,但那一次读的是**写之前**的旧版,用来算差异量,与这两个数无关。)
 *
 * - `chars` = `content.length`,即 UTF-16 码元数,也就是 JS 字符串长度,**不是字节数**。模型
 *   数的是自己写下的字符;换成字节会让一份中文注释很多的脚本报出「比看见的多两倍」的数。
 * - `lines` = `content.split("\n").length`,所以**末尾换行多算一行**:`"a\nb\n"` 是 3 行。
 *   它与 `wc -l` 不同(`wc -l` 数行终止符,给 2),选它的理由是它与 `split` 逐字同源:模型
 *   回读文件时用同一条式子就能对上号,不用记第二种口径。
 */
export const measureContent = (
  content: string,
): { readonly chars: number; readonly lines: number } => ({
  chars: content.length,
  lines: content.split("\n").length,
});

/** 指纹里 sha 的短码长度(十六进制字符数)。8 字符已经远大于一次会话里可能出现的版本数,而它
 * 与行数一起只占十几个字节:这是「O(1)」这个说法的具体形状。 */
const SHA_SHORT_LENGTH = 8;

/**
 * 一版的指纹:`4 chars, 3 lines, sha 1a2b3c4d`。读数与 sha 同一个口径(`measureContent` 的
 * `chars` / `lines`),sha 是对**落盘的那串 UTF-8 字节**取一次 sha256 后取前 8 位——与档案里
 * `sourceSha256`(`archive.ts` 的 `sha256Hex`)同一函数,所以模型看到的短码是长码的前缀,不是
 * 另一种哈希。
 */
export const fingerprintOf = (content: string): string => {
  const { chars, lines } = measureContent(content);
  return `${String(chars)} chars, ${String(lines)} lines, sha ${sha256Hex(content).slice(0, SHA_SHORT_LENGTH)}`;
};

/**
 * 两份内容之间「变了多少行」:`+A/-R` 里那两个数。
 *
 * 口径是**行级最长公共子序列**:`新增 = 新版行数 − 公共行数`、`删除 = 旧版行数 − 公共行数`。
 * 选它是因为它只给数、不给内容。行序不变而一行改一个字,它报 `+1/-1`(而不是「整份都变了」),
 * 于是那个分档(`局部改动 / 部分重写 / 整份重写`)对得上模型的直觉。
 *
 * 滚动一维表而不是二维:同一条式子,内存从 `O(n·m)` 降成 `O(m)`。行数是脚本尺度(典型几十到
 * 千余行),这一步没有进入 pipe 输入量级——它省下的是**历史**的字节,不是 CPU 的字节。
 *
 * 「改一行」报 `+1/-1` 而不是 `+0/-0`:`added` 是「新版里有、旧版里没」的行数,不是行数差。
 */
export const lineDiffOf = (
  previous: string,
  next: string,
): { readonly added: number; readonly removed: number } => {
  const before = previous.split("\n");
  const after = next.split("\n");
  const row = new Int32Array(after.length + 1);
  for (let i = 1; i <= before.length; i += 1) {
    let diagonal = 0;
    for (let j = 1; j <= after.length; j += 1) {
      const carried = row[j] ?? 0;
      const up = row[j - 1] ?? 0;
      row[j] = before[i - 1] === after[j - 1] ? diagonal + 1 : Math.max(carried, up);
      diagonal = carried;
    }
  }
  const common = row[after.length] ?? 0;
  return { added: after.length - common, removed: before.length - common };
};

/**
 * 差异量的大类。三档的词是给模型看的判决依据,阈值在这里定死(改它就是换 harness 的回显口径)。
 *
 * 判据是「**受影响的那一侧被换掉了多少**」——取两个比例的最大值:
 * `removed / 旧版行数` 与 `added / 新版行数`。为什么要两侧都算而不只看一个:只看旧侧时
 * 「42 行整份重写成 2 行」会被算成小幅(新侧只 2 行);只看新侧时「删得只剩一行」同理。取最大
 * 值就是取「哪一侧被换得更彻底」,于是那一对真的报**整份重写**。
 *
 * 不看绝对行数而看比例:在 60 行的脚本里改 40 行是重写,在 600 行的脚本里改 40 行只是改了一
 * 小块。`<= 1/4` 算局部改动,`<= 3/4` 算部分重写,再往上就是整份重写。
 */
const FULL_REWRITE_RATIO = 3 / 4;
const LOCAL_EDIT_RATIO = 1 / 4;

export const differenceBandOf = (
  previous: string,
  next: string,
  added: number,
  removed: number,
): string => {
  const ratio = Math.max(
    removed / Math.max(1, previous.split("\n").length),
    added / Math.max(1, next.split("\n").length),
  );
  if (ratio <= LOCAL_EDIT_RATIO) return "局部改动";
  if (ratio <= FULL_REWRITE_RATIO) return "部分重写";
  return "整份重写";
};

/**
 * 一版的「版本报告」:**新版本的指纹 + 相对上一版的差异量**,或(首版)「无上一版」。
 *
 * 三条输出对应三种状态,不重叠也不遗漏:
 * 1. `无上一版可 diff(这是首版)` —— 读不到旧文件(首轮冷启动),这是最正常的一态;
 * 2. `与上一版逐字相同` —— 旧内容与新内容完全相等,于是这句话直说这次一个字节都没改;
 * 3. `上一版 (… sha …) → 这次 +A/-R 行(…),<分档>` —— 两个指纹 + 一个数 + 一个大类。
 *
 * 为什么第 2 条不回 `+0/-0 行`:它技术上正确但读起来像「改了一点点」;模型需要知道的是**白写了**。
 *
 * ── 为什么这里只报数、不判决 ──
 *
 * 曾有一版让它判「这次该不该拦」(`blocked`),由 `host/file-service.ts` 在落盘前拒收。撤回的理由
 * 是实测:拦截把模型从 `write` 赶走,却没有赶到 `edit` 上——那一轮 `edit` 用了 0 次,而 `bash` 的
 * `cat > x.ts <<'EOF'` 用了 22 次、82,039 字符。它选的是一条**没被判据覆盖**的路,于是总成本反而
 * 涨了。判据只管得住它点名的那条通路;管不住的那几条会变成新的默认写法。
 *
 * 所以这里退回纯读数:回显让模型知道「变了多少」,改法由它自己选。
 */
export const versionReportOf = (previous: string | undefined, content: string): string => {
  const current = fingerprintOf(content);
  if (previous === undefined) return `version: ${current}(无上一版可 diff,这是首版)。`;
  if (previous === content)
    return `version: ${current}(与上一版逐字相同:这次 write 没改任何字节)。`;
  const { added, removed } = lineDiffOf(previous, content);
  return (
    `version: ${current};上一版 (${fingerprintOf(previous)}) → ` +
    `这次 +${String(added)}/-${String(removed)} 行(${differenceBandOf(previous, content, added, removed)})。`
  );
};

/**
 * `write` / `edit` 服务:模型改 `/workspace/script.ts` 的两条宿主侧通路。
 *
 * ── 它们解决的是哪一类成本 ──
 *
 * 只有 `bash` 的时代,「改一行」只能等于「整份重写」:`heredoc` 把整份脚本塞进一条命令,回显
 * 再把整份脚本带进下一轮历史。实测(`deepseek-v4.1-flash` 的一次 48 步会话)一次生成会话
 * 93.5% 的 completion token 花在这上面,而其中好多次是同一误诊下的重写。这两条通路把「整份
 * 写」与「改几处」分开:`write` 是首轮冷启动与整份重写的那一次,`edit` 是一次调用改若干处,
 * 回显只回一句读数。
 *
 * ── 防护的第一层:没有 `path` ──
 *
 * 两条都只认工作区里那一个固定文件(`SCRIPT_SOURCE_NAME`),路径由宿主用 `workspaceDir` 拼,
 * **入参里没有路径这一格**。于是「这个路径会不会逃出工作区」在这个层不存在,而不是「被校验
 * 掉了」:没有的东西不靠判据守。
 *
 * ── `edit` 的判据:同一份快照、全命中或零写入 ──
 *
 * 文件读**一次**,所有块都在这同一份快照上定位——后一块看到的不是前一块改过的字节。任一块
 * 对不上就整次调用零写入。两条合起来给出一个外部事实:模型可以**原地重试**。第 N 块打错字时
 * 文件还是它以为的那一份,下一轮按同一份快照再试就行,不必先去看文件被改成了什么样,也不会
 * 在「不确定的中间版本」上继续盲改。
 *
 * 四条失败都在**块**上点名,一条调用里报全部对不上的块(第一条就是最靠前的那块):
 * - `block 2: not found` —— 那一段文本不在文件里;
 * - `block 3: matched 2x, ambiguous` —— 那段文本出现多次,改哪一处有歧义;
 * - `block 2: overlaps block 3` —— 两块在原文件里的区间相交或嵌套;
 * - `block 2: oldText 是空串…` —— 空串在文件里匹配每一处,无从定位。
 *
 * 四条各自还带一段**定位提示**(见《两条判据:先逐字,再按行尾空白归一》与
 * 《歧义点名行号,不取第一处》)。理由是实测:只回 `not found` 时模型手里的事实只有「我没对上」,
 * 它下一步最省事的写法是回 `bash` 拿 `sed -i` 试一遍(`s///` 不命中只是安静地什么都不做,然后
 * 它得再读一次文件确认)——一次改两遍、两遍都不确定。提示给的是行号,下一步一条 `grep -n` 就收口。
 *
 * 第四条与那三种不在同一层(前三条都是「定位/重叠」的结果,它是「这一块根本不能拿去定位」),
 * 但读侧看到的是同一种形状:哪个块、为什么。所以它走同一个归口(`blocksFailure`),而不是
 * 单独一句散文——否则「块上的失败都点名」这条在四种里有一种不成立。
 *
 * ── `newText` 可以是空串:那是纯删段 ──
 *
 * 块的两格里只有 `oldText` 要求非空(就是上面第四条);`newText` 是**替换上去的内容**,空串是一个
 * 完整的意思:把这一段整个删掉。声明那一格写的是 `type: "string"`、没有 `minLength`,所以判据
 * 不在这儿加一层(`action.ts` 的 `isEditBlock` 同一口径)。落盘的效果就是那块区间被换成空字节,
 * **文件里其余字节一个不动**——这也是它比 `sed -i '473,484d'` 好的地方:后者连行尾那一口都靠
 * 行号猜,而这一块是按原文定位的。
 *
 * ── 两条判据:先逐字,再按行尾空白归一 ──
 *
 * 第二轮实测:工具面接上了,`edit` 只用 2 次,行级改走了 `bash sed -i` **11 次**(两次把文件改坏)。
 * 根因不是模型不知道 `edit`,是它**第一下容易对不上**——旧判据要求 `oldText` 与文件逐字相同,
 * 而模型抄一段多行块时常带上它看不见的行尾空白、或前后多带一个空行。对不上一次,它就退回肌肉
 * 记忆(`sed -i` 不命中也是「成功」,不需要对上)。
 *
 * 所以定位分两级,**每一级都要求恰好一处**:
 *
 * 1. **逐字命中**——旧的判据,零容差,先跑;
 * 2. **行尾空白归一后命中**——只把每行**末尾**的空格/制表,以及块**两端**的空行去掉,再找一次。
 *    缩进(行首空白)一个不归一:一份 TS 脚本里 `    continue;` 与 `  continue;` 是两个块,归一
 *    缩进会让「模型写错缩进」变成「改到了相邻那一层」,把一种错换成另一种。
 *
 * 容错只发生在「找到哪里」这一步,不发生在「写什么」这一步:落盘贴的是模型给的 `newText` 逐字,
 * 归一视图只用来比较,命中区间剪回**原文**坐标(见 `canonicalView`)。走第二级命中时回显第二行
 * 点名它(`note: 块 N 的行尾空白或两端空行与你给的 oldText 不完全一致…`)——模型据此知道文件里落下的不是
 * 它写的那几个字节;逐字命中时不出现这一行,平常的成功回显一个字不变。
 *
 * ── 歧义点名行号,不取第一处 ──
 *
 * 放宽之后「多处命中」这一档仍在,而且**更重要**:它是唯一挡住「静默改第一处」的判据,而
 * `sed -i 's/x/y/'` 正是静默改第一处的那条路。所以这一档不是把第一处用掉,是报**每一处在第几行**
 * (`第 2 行、第 5 行各有一处;把上下文扩到能区分这几处,或一次只改一处`)——模型下一步只补最少的
 * 那点上下文,同一次调用里两块也可以各改一处(它们的上下文不同,于是各自唯一)。
 *
 * ── 相邻允许,交叉/嵌套拒绝 ──
 *
 * 「相邻」= 前一块的区间终点**等于**后一块的起点:区间相接但不相交,它常是「把一处改动拆成
 * 两半写」的自然结果,拒掉只会逼模型去拼一条更长的 `oldText`。「交叉/嵌套」= 真重叠:同一份
 * 快照上它们谁先应用都说得通,模型的意思因此不唯一,拒绝并要求它合并成一块。判据只有一条:
 * `左.end > 右.start` 即重叠。
 *
 * ── 异形参数在这里归一,不在调用方 ──
 *
 * 渠道给的参数常与声明不同形:改法可能规规矩矩写在 `edits` 数组里,也可能摊在顶层
 * (`{oldText, newText}`),`edits` 还可能是一段 JSON 字符串、或一个单独的对象。这些输入都先
 * 归一成 `{oldText,newText}[]` 再走匹配——**不在归一之前就拒**,因为形状怪不等于改法不成立。
 * 归一失败回一句可读的话(哪一项、缺哪一格):那是模型照着就能改的东西,不是宿主崩溃。
 *
 * ── 回显为什么是「量化指纹 + 差异量」,而不是 diff ──
 *
 * 回显的全部作用是让模型**不必再查一次**就敢发下一轮。`write` 回两句:第一句是读数
 * (`Successfully wrote … (N chars, M lines).`),第二句是**版本指纹**与**相对上一版的差异量**
 * ——这一版的行数与 sha 短码、上一版的行数与 sha 短码、两次之间变了多少行(`+A/-R`),以及它
 * 落在「局部改动 / 部分重写 / 整份重写」哪一档。`edit` 只多一个块数(它的入参本身就是改动
 * 清单),外加——**只在容错真的发生时**——一行说哪几块是靠行尾归一命中的。
 *
 * 为什么 `write` 需要这一句而 `edit` 不需要:`edit` 的入参本身就是「改了哪几处」的清单,它
 * 落完盘之后模型缺的只是「块数与新读数」;而 `write` 的入参是整份新内容,模型**唯一读不到**的
 * 事实正是「这一版与上一版差在哪」——它手里没有上一版(上一版可能已经隔了好几轮、或者根本不在
 * 上下文里)。实测里这笔缺失的代价很具体(48 步会话):同一个误诊下背靠背 `write` 两次、两次都
 * 不知道自己究竟改了什么,随后十次回头用 `bash` 去把自己刚写下的东西找出来。
 *
 * 为什么是**量化**而不是 diff:这两句的大小与文件长度无关(行数是十进制数、sha 取 8 个十六进
 * 制字符),一份 700 行的脚本落进来仍然是一行读数。真正的 diff 不是 O(1) 的:它与「改了多少」
 * 成正比,而 `history.ts` 把每一步的观测**逐字**带进后续每一轮,于是那笔成本是**永久**的——一次
 * 300 行的 diff 会在之后每一次请求里重付一遍。模型刚亲手写下新内容,它缺的从来不是「哪几行变
 * 了」的原文(原文就在它上一条 assistant 消息里),而是「变了多少、值不值得再 check 一次」这个
 * 判决依据;那恰好是一个数。pi 的 diff 则是给**人**看的那一层(高亮、折叠、跳转),两个读者的
 * 带宽不同,不该共用一种形状。
 *
 * 「sha 相同」单独说一句,不回「变了 0 行」:两者在字节层面是同一件事,但前者让模型知道**这次
 * `write` 一个字节都没改**(历史上这种白写不少),而不是「改了一点点但没数出来」。
 *
 * 首版(此前没有 `script.ts`)回「无上一版可 diff」:那是首轮冷启动的最正常一态,既不是错误也
 * 不该谎报「0 差异」——谎报会让模型以为文件里已经有内容。
 *
 * ── 三条明确的「不做」 ──
 *
 * 1. **不模糊匹配、不用相似度、不归一缩进**:判据里没有编辑距离、没有正则、没有「最像的那一
 *    行」,行首空白一个不改。模糊匹配会让「回显说改成了」与「文件里实际是什么」出现第三种可能,
 *    而模型只能看见回显。唯一被容忍的是《两条判据》里那第二级——行尾空白与块两端的空行:它们
 *    是模型**写不出来也看不见**的字符,删掉它们不改变任何可见字符的判据。CRLF 仍然不归一:
 *    本服务的两条写路都写 LF,换行符的差异在这里不存在。
 * 2. **不做 `tmp` + `rename`**:宿主是工作区里唯一的写者(模型的另一条写路 `bash` 与本服务
 *    在同一步的先后之外不并发),所以「读到写了一半的字节」没有读者;而 `tmp` + `rename` 会在
 *    工作区里多出一个模型 `ls` 得着的中间名,那是拿一个不存在的并发问题去换一个真实的可写面
 *    泄漏。原子在这里的口径是**调用级**:要么这一版完整落盘并回成功(N/M 是它的读数),要么
 *    整次调用报失败。
 * 3. **不写观测文件、不落候选**:这两个服务只动 `script.ts` 那一个文件,别的一切归
 *    `check` / `probe` / `evaluate`。
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ToolOutcome } from "@model-war/schema";

import { SCRIPT_SOURCE_NAME } from "../../archive.js";
import { measureContent, versionReportOf } from "../script-version.js";
import { isRecord } from "../../record.js";
import { WORKSPACE_SCRIPT_PATH } from "./check-service.js";

/** 一次 `write` / `edit` 的入参:**工作区由宿主持有**,模型看不见这个形参。 */
export type FileServiceRequest = { readonly workspaceDir: string };

/** 服务形态:给 dispatcher 调的写通路。整份覆盖,`content` 就是落盘的字节来源。 */
export type WriteService = (
  request: FileServiceRequest & { readonly content: string },
) => Promise<ToolOutcome>;

/**
 * 服务形态:多块改。
 *
 * 入参把**归一前**的三个格子摆在明处:`edits`(声明里的数组)与顶层摊开的
 * `oldText` / `newText`。接线方直接把解析后的 `arguments` 摊进来(`{workspaceDir, ...parsed}`)
 * 就同时覆盖了两种写法,调用方不需要先判形状——异形归一是本服务的事。
 */
export type EditService = (
  request: FileServiceRequest & {
    readonly edits?: unknown;
    readonly oldText?: unknown;
    readonly newText?: unknown;
  },
) => Promise<ToolOutcome>;

/** 目标文件的宿主侧路径。只由 `workspaceDir` 拼,入参里没有第二处地址。 */
const targetOf = (request: FileServiceRequest): string =>
  join(request.workspaceDir, SCRIPT_SOURCE_NAME);

/**
 * 回显里的读数与指纹口径归 `../script-version.ts`,不在这里再写一份。
 *
 * ── 为什么这组数必须离开本文件 ──
 *
 * 「这一版是什么、比上一版变了多少」有两个读者:`write` 的**回显**(本文件,写完之后当场回)与
 * 历史的**占位**(`../history.ts`,被后续版本取代的那几版不再逐字回传,留在历史里的只剩这组数)。
 * 两处对同一个版本必须说同一个 sha 短码与同一个行数——否则模型在回显里读到一个,下一轮在历史里
 * 读到另一个,而它没有任何办法分辨哪一个是它写的那一版。所以口径只有一个家,本文件只负责把
 * 它接在读数那一行后面。
 *
 * 为什么是**量化指纹**而不是 diff:这组数的大小与文件长度无关(行数是十进制数、sha 取 8 个
 * 十六进制字符),一份 700 行的脚本落进来仍然是一行读数;而 diff 与「改了多少」成正比,它会随
 * 观测逐字进历史、在之后每一次请求里重付一遍。模型缺的从来不是「哪几行变了」的原文(原文就在
 * 它上一条 assistant 消息里),而是「变了多少、值不值得再 check 一次」这个判决依据。
 *
 * 本文件因此**只调 `versionReportOf`**,不在这里包一层同名的转发:多一层不起任何作用,却让
 * 「这个口径住哪里」在阅读时多绕一跳。
 */

/** 一条失败结果:`isError: true` + 退出码 1,文案进 `stderr`(与 dispatcher 的拒绝同形)。 */
const failure = (stderr: string): ToolOutcome => ({
  exitCode: 1,
  stdout: "",
  stderr: `${stderr}\n`,
  isError: true,
});

/** 把收到的值压成一句可读的「实际是什么」,让归一失败的那句话能指出落在哪个形状上。 */
const excerpt = (value: unknown, limit = 60): string => {
  const text = JSON.stringify(value) ?? String(value);
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
};

/** 一块替换:`oldText` 是要找的原文,`newText` 是替换上去的。 */
type EditBlock = { readonly oldText: string; readonly newText: string };

/**
 * 一块替换的**形状**判据:恰好 `oldText` / `newText` 两个键,两个都是字符串。
 *
 * ── 为什么先在这里判,而且与声明面同一口径 ──
 *
 * 工具声明的块写的是 `additionalProperties: false`,即**恰好**两键;`agent/action.ts` 的
 * `isEditBlock` 在动作层判的就是它。曾经这里宽松一条(「多余键不影响落盘」),于是同一个事实
 * 有了两个家:动作层报「形状不符」的形状,执行层却默默按两个键落盘——两个家各说各的,
 * 模型照回显以为改了它没说要改的东西。以**声明面**为准:多余键在这里就被点名。
 */
type BlockVerdict =
  | { readonly kind: "ok"; readonly block: EditBlock }
  | { readonly kind: "bad"; readonly problem: string };

const blockVerdictOf = (value: unknown): BlockVerdict => {
  if (!isRecord(value)) return { kind: "bad", problem: "不是 {oldText, newText} 的形状" };
  const extra = Object.keys(value).filter((key) => key !== "oldText" && key !== "newText");
  if (extra.length > 0) return { kind: "bad", problem: `有多余的键(${extra.join(" / ")})` };
  const oldText = value["oldText"];
  const newText = value["newText"];
  if (typeof oldText !== "string" || typeof newText !== "string")
    return { kind: "bad", problem: "oldText 与 newText 都必须是字符串" };
  return { kind: "ok", block: { oldText, newText } };
};

/** 一块的归一失败:点名第几块 + 错在哪个形状上 + 收到的实际内容。 */
const blockFailure = (number: number, problem: string, received: unknown): string =>
  `edit:第 ${String(number)} 块:${problem}(收到:${excerpt(received)})。`;

/** 归一失败时那句提示里给模型看的写法。它只出现在 `edit:` 开头的句子里。 */
const SHAPE_HINT = "{edits: [{oldText, newText}]}";

/**
 * 异形参数 → `{oldText,newText}[]`。返 `string` 即归一失败(那句可读的话)。
 *
 * 认四种形状,按「离声明多近」的顺序:
 * 1. 字面数组(声明的那一种);
 * 2. JSON 字符串——有的渠道把整个数组序列化一次再塞进这一格;
 * 3. 单个对象 `{oldText,newText}`——一块也懒得包成数组;
 * 4. 顶层摊开的 `{oldText,newText}`,以及整份 `arguments` 对象(带 `edits` 键时递归进去)。
 *
 * 递归是有意的:第 2、4 种都只是「再往里一层」,分开写会让同一套判据有两个家。顶层摊开的那
 * 一块与 `edits` 同时出现时**两块都在**(而不是只认其中一个):那是零成本就能保住的输入,
 * 而默默丢掉一半会让回显说「改成了」的文件不是模型想的那份。
 *
 * ── 第 4 种的顶层摊开只取两格,不整体当块 ──
 *
 * `{edits: […], oldText, newText}` 是**接线方的对象形状**(`EditService` 的入参),不是一块:
 * 那个 `edits` 键是结构而不是噪声。所以顶层那一块按「只取 `oldText` / `newText` 两格」重判,
 * 不把 `edits` 算成多余键。反过来,第 3 种(没有 `edits` 键的单个对象)**整体**按块判——
 * 那时任何一个多余的键都是真的多余,与 `action.ts` 的 `isEditBlock` 同一口径。
 */
const normalizeEdits = (value: unknown): readonly EditBlock[] | string => {
  if (typeof value === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return `edit:edits 是一段 JSON 字符串,但解析不了(收到:${excerpt(value)})。`;
    }
    return normalizeEdits(parsed);
  }
  if (Array.isArray(value)) {
    const blocks: EditBlock[] = [];
    for (const [index, item] of value.entries()) {
      const verdict = blockVerdictOf(item);
      if (verdict.kind === "bad") return blockFailure(index + 1, verdict.problem, item);
      blocks.push(verdict.block);
    }
    if (blocks.length === 0) {
      return "edit:edits 是空的:至少给一块整份改请用 write,只改几行才用 edit。";
    }
    return blocks;
  }
  if (isRecord(value)) {
    const nested = value["edits"];
    // 摊在顶层的那一块（`{edits, oldText, newText}` 的接线形状）：只取那两格重判一次，
    // 不把 `edits` 这个**结构的**键算成块的多余键。
    const flat =
      value["oldText"] === undefined && value["newText"] === undefined
        ? undefined
        : blockVerdictOf({ oldText: value["oldText"], newText: value["newText"] });
    if (nested === undefined) {
      // 没有 `edits` 键：整个对象就是一块（单个对象那一种），于是**整体**按块判，多余键在这里被点名。
      return flat === undefined
        ? `edit:参数不是 ${SHAPE_HINT} 的形状(收到:${excerpt(value)})。`
        : flat.kind === "bad"
          ? `edit:参数${flat.problem}(收到:${excerpt(value)})。`
          : [flat.block];
    }
    const base = normalizeEdits(nested);
    if (typeof base === "string") return base;
    if (flat === undefined) return base;
    if (flat.kind === "bad") return `edit:顶层摊开的 oldText / newText ${flat.problem}。`;
    return [...base, flat.block];
  }
  return `edit:参数不是 ${SHAPE_HINT} 的形状(收到:${excerpt(value)})。`;
};

/** `text` 在 `haystack` 里的所有起点(升序)。空串不给数(它匹配每一处,没有意义)。 */
const startsOf = (haystack: string, text: string): readonly number[] => {
  if (text === "") return [];
  const starts: number[] = [];
  let index = haystack.indexOf(text);
  while (index !== -1) {
    starts.push(index);
    index = haystack.indexOf(text, index + 1);
  }
  return starts;
};

/** 行尾空白:**空格与制表**。它是本判据唯一容忍的那一类字符,理由见头注第 1 条。 */
const TRAILING_BLANK = /[ \t]+$/u;

/** 一行去掉行尾空白。行首与行内的空白一个不动(缩进是结构)。 */
const stripTrailingBlank = (line: string): string => line.replace(TRAILING_BLANK, "");

/** 纯空白的行(空行,或只有空格/制表的行)。块**两端**的这种行按「抄写时多带少带」处理。 */
const isBlankLine = (line: string): boolean => line.trim() === "";

/**
 * 去掉块的**两端**空行:只剥两端,内部空行一个不剥(内部空行是结构,它决定命中落在哪一段)。
 *
 * 为什么两端要剥:模型抄一段多行块时,开头/结尾常各自多带或少带一个空行——它是按行选择嵌入的,
 * 而那一个空行不携带任何「改哪一处」的信息。不剥的代价很具体:块命中时会连带吃掉原文的那一个
 * 换行,替换之后相邻两行被拼成一行,那是**把文件改坏**,比 `not found` 糟得多。
 */
const withoutEdgeBlankLines = (text: string): string => {
  const lines = text.split("\n");
  let head = 0;
  let tail = lines.length;
  while (head < tail && isBlankLine(lines[head] ?? "")) head += 1;
  while (tail > head && isBlankLine(lines[tail - 1] ?? "")) tail -= 1;
  return lines.slice(head, tail).join("\n");
};

/** 规范化视图里的一段文本:每行去掉行尾空白,换行与行首/行内空白原样保留。 */
const canonicalOf = (text: string): string => text.split("\n").map(stripTrailingBlank).join("\n");

/**
 * 一份「行尾空白已归一」的视图,以及**视图里每个字符在原文里的下标**。
 *
 * 为什么要这张映射而不是「直接对归一后的串下手」:替换区间必须落在**原文**上(文件是真源)。
 * 视图只用来做比较,`origin[i]` 把「视图第 i 个字符」翻回原文下标,于是命中区间仍然剪在原字节
 * 上,文件里没被块覆盖的字节一个不动。
 *
 * 被删掉的行尾空白不占视图里的一格(它在两边都被删掉,永远不需要被匹配到);它们在原文里占的
 * 位子只影响 `origin` 的取值。
 */
const canonicalView = (
  source: string,
): { readonly view: string; readonly origin: readonly number[] } => {
  const chars: string[] = [];
  const origin: number[] = [];
  const lines = source.split("\n");
  let offset = 0;
  lines.forEach((line, index) => {
    const kept = stripTrailingBlank(line);
    for (let position = 0; position < kept.length; position += 1) {
      chars.push(kept[position] ?? "");
      origin.push(offset + position);
    }
    offset += line.length;
    if (index < lines.length - 1) {
      chars.push("\n");
      origin.push(offset);
      offset += 1;
    }
  });
  return { view: chars.join(""), origin };
};

/** `offset`(原文下标)在第几行(1 起)。歧义与缺口提示都要说行号:模型下一步要用 `grep -n` 对。 */
const lineAt = (source: string, offset: number): number => {
  let line = 1;
  for (let index = 0; index < offset && index < source.length; index += 1) {
    if (source[index] === "\n") line += 1;
  }
  return line;
};

/** 提示里引用模型给的那一行时的截断长度:它只是让人认出是哪一行,不是把整行贴回去。 */
const QUOTE_LIMIT = 40;

/** 一行的行首空白宽度(制表按 1 计)。缩进提示要给的是数,不是肉眼数的空格。 */
const indentOf = (line: string): number => /^[ \t]*/u.exec(line)?.[0].length ?? 0;

/** 把一行文本压进提示里:`「…」`,过长时截断并加省略号。 */
const quoted = (line: string): string => {
  const text = line.trim();
  const shown = text.length <= QUOTE_LIMIT ? text : `${text.slice(0, QUOTE_LIMIT)}…`;
  return `「${shown}」`;
};

/**
 * `not found` 之后那句**定位提示**:先报「你写的哪一行在文件里找不到」,报不出来时退到
 * 「每一行都在,但连不成整段」。
 *
 * 为什么值得多说这半句:只回 `not found` 时,模型手里的事实只有「我没对上」,而它下一步最省事
 * 的写法是回到 `bash` 拿 `sed -i` 试一遍(`s///` 不命中只是安静地什么都不做),于是同一处改两遍、
 * 两遍都不确定。报出「第几行、那一行长什么样」之后,下一步是一条 `grep -n` 就能收口的动作。
 *
 * 两句都不做相似度比较:第一句查的是**逐字包含**,第二句查的是**每一行逐字包含**——都是「在不在」,
 * 不是「像不像」。
 */
const missingHint = (source: string, core: string): string => {
  const lines = core.split("\n").map(stripTrailingBlank);
  const fileLines = source.split("\n").map(stripTrailingBlank);
  const available = new Set(fileLines);
  // 「去掉行首空白之后在文件里有」的那一份:缩进不对是本判据**故意不容**的那一档,而它在真会话里
  // 恰好是最常见的对不上(模型把一段少缩进/多缩进一层照抄)。只说「找不到」会让它去怀疑内容。
  const indented = new Map(fileLines.map((line) => [line.trim(), line]));
  for (const [index, line] of lines.entries()) {
    if (isBlankLine(line) || available.has(line)) continue;
    const same = indented.get(line.trim());
    if (same !== undefined) {
      return (
        `你给的第 ${String(index + 1)} 行 ${quoted(line.trim())} 缩进是 ${String(indentOf(line))} 个空格,` +
        `文件里是 ${String(indentOf(same))} 个(缩进不归一:照文件里的缩进重抄这一块)`
      );
    }
    return `你给的第 ${String(index + 1)} 行 ${quoted(line)} 在这一版文件里找不到`;
  }
  return "块里每一行单独都在,但连不成整段(某行内容或行序与文件不同)";
};

/**
 * 一处命中:原文上的区间 + 它靠哪一层判据对上的。
 *
 * `via` 是命中靠哪一层判据:`exact` = 逐字命中(零容差),`adjusted` = 落在「行尾空白已归一」的
 * 视图上——那一档要在回显里点名(见 `editScript`),否则模型会以为文件里就是它写的那几个字节。
 */
type Hit = {
  readonly start: number;
  readonly end: number;
  readonly via: "exact" | "adjusted";
};

/**
 * 一次定位的结论。
 *
 * 「没命中」与「有歧义」都带两段:`finding` 是**判决**(`block N: not found` 那一句的正文,与既有
 * 判据逐字同形),`hint` 是**下一步的材料**(第几行、怎么改)。两段分开是因为它们的读者不同:
 * 判决要被一眼认出来,提示要被照着做;揉成一句时判决会被埋在中间。
 */
type Resolution =
  | { readonly kind: "hit"; readonly hit: Hit }
  | { readonly kind: "missing"; readonly finding: string; readonly hint: string }
  | { readonly kind: "ambiguous"; readonly finding: string; readonly hint: string };

/**
 * 一处文本在文件里定位到哪里:**先逐字、再归一**,每一级都要求「恰好一处」。
 *
 * ── 为什么是这两级,而不是相似度 ──
 *
 * 第一级就是旧判据(`indexOf` 整段子串),零容差。第二级在**行尾空白已归一**的视图上重做一次
 * 同一件事:容忍的只有「行尾空格/制表」与「块两端多带/少带空行」两样——两样都是模型看不见、
 * 也写不准的字符。缩进(行首空白)一个字都不归一:一份 TS 脚本里 `    continue;` 与 `  continue;`
 * 是两个块,归一缩进会让「模型写错缩进」变成「改到了相邻那一层」,那是把错改成了另一种错。
 *
 * ── 为什么「多处命中」在这一级之后不再往下放宽 ──
 *
 * 逐字命中多处就是真歧义:那段文本在文件里确实有两个地方,改哪一处模型没有说。这一档的处方是
 * **把上下文扩到能区分两处**(或拆成两次调用),而回显给出每一处的行号,让它可以只补最少的那
 * 一点。归一那一级同理——归一之后仍有多个落点,仍然是真歧义。没有「取第一处」这一档:`bash` 的
 * `s///` 是这样做的(`sed -i 's/x/y/'` 改第一处、安静地成功),而它正是本服务要替掉的那条路。
 */
const resolveBlock = (source: string, oldText: string): Resolution => {
  const exact = startsOf(source, oldText);
  if (exact.length === 1) {
    const start = exact[0] ?? 0;
    return { kind: "hit", hit: { start, end: start + oldText.length, via: "exact" } };
  }
  if (exact.length > 1) {
    return {
      kind: "ambiguous",
      finding: `matched ${String(exact.length)}x, ambiguous`,
      hint: ambiguityHint(source, exact, false),
    };
  }

  const core = withoutEdgeBlankLines(oldText);
  const needle = canonicalOf(core);
  if (needle === "") {
    return {
      kind: "missing",
      finding: "oldText 只由空白与换行组成,没有可以定位的内容",
      hint: "给一段带可见字符的原文;空块在文件里匹配每一处。",
    };
  }
  const { view, origin } = canonicalView(source);
  // 剥过两端空行时,命中必须**落在整行边界上**:那时模型写的是一个或多个整行,而「行内某一段
  // 恰好等于剥完之后的那串」是另一件事(比如给出 `b\n` 而文件里只有 `ab = 1;` 里的那个 `b`)。
  // 不这样收,归一就从「容忍看不见的字符」越界成了「按子串就近改」——那是第三种可能,而模型
  // 只看得见回显。行尾空白那一档不受这条约束:它在行内也好、跨行也好,容忍的都只是行尾。
  const stripped = core !== oldText;
  const aligned = (at: number): boolean =>
    !stripped ||
    ((at === 0 || view[at - 1] === "\n") &&
      (at + needle.length === view.length || view[at + needle.length] === "\n"));
  const adjusted = startsOf(view, needle).filter(aligned);
  if (adjusted.length === 1) {
    const at = adjusted[0] ?? 0;
    const start = origin[at] ?? 0;
    const end = (origin[at + needle.length - 1] ?? start) + 1;
    return { kind: "hit", hit: { start, end, via: "adjusted" } };
  }
  if (adjusted.length > 1) {
    return {
      kind: "ambiguous",
      finding: `matched ${String(adjusted.length)}x, ambiguous(按行尾空白归一之后)`,
      hint: ambiguityHint(
        source,
        adjusted.map((at) => origin[at] ?? 0),
        true,
      ),
    };
  }
  return { kind: "missing", finding: "not found", hint: missingHint(source, core) };
};

/** 上下文窗口:命中行前后各显示几行。三行足够认出「是不是这一处」,又不至于把回执撑大。 */
const CONTEXT_RADIUS = 3;

/** 一次失败回执里最多显示几个上下文窗口。多块同时失败时不能让它变成文件转储。 */
const CONTEXT_WINDOWS = 2;

/** 窗口里最多显示多少行(两道闸都要有:窗口数 × 半径仍然可能偏大)。 */
const CONTEXT_LINE_LIMIT = 14;

/**
 * 回执里的一行带行号:`  33 | if (path !== null) {`。
 *
 * 行号前补空格到统一宽度,让「第几行」那一列竖着对齐——模型下一步要照着这些数字给 `oldText`
 * 补上下文,对齐的行号列读起来比一句话里夹数字快。
 */
const numberedLine = (line: number, text: string, width: number): string =>
  `  ${String(line).padStart(width, " ")} | ${text}`;

/** 从 `head` 行起取 `count` 行,带行号。行号只到文件末尾为止。 */
const contextWindow = (
  fileLines: readonly string[],
  head: number,
  count: number,
  width: number,
): string[] => {
  const lines: string[] = [];
  for (let offset = 0; offset < count; offset += 1) {
    const index = head + offset;
    const text = fileLines[index];
    if (text === undefined) break;
    lines.push(numberedLine(index + 1, text, width));
  }
  return lines;
};

/** 标识符:`[A-Za-z_$][A-Za-z0-9_$]*`,长度至少 3。单字符与两字符的命中面太宽,定位不了。 */
const IDENTIFIER = /[A-Za-z_$][A-Za-z0-9_$]{2,}/gu;

/**
 * 这一块里**最能定位**的那个标识符:在文件里出现过、且出现次数最少。
 *
 * 为什么是「出现次数最少」而不是「最长」或「第一个」:定位要的是「这块属于文件的哪一处」,而
 * `const` / `return` / `unit` 这类在每个函数里都有的词指不了路。区别度最高的那个词出现得最少,
 * 于是它的行号最接近「用户想改的那一处」。同频时取更长的那个,再同就取先出现的:三条都是全序,
 * 同一个输入永远得到同一个词。
 *
 * 这不是相似度匹配——每一级问的都是「文件里有没有这几行字节」,判据与 `resolveBlock` 同一套。
 */
const anchorTokenOf = (core: string, fileLines: readonly string[]): string | undefined => {
  const counts = new Map<string, number>();
  for (const token of new Set(core.match(IDENTIFIER) ?? [])) {
    const hits = fileLines.filter((line) => line.includes(token)).length;
    if (hits > 0) counts.set(token, hits);
  }
  if (counts.size === 0) return undefined;
  return [...counts.entries()].sort((left, right) => {
    const byCount = left[1] - right[1];
    if (byCount !== 0) return byCount;
    const byLength = right[0].length - left[0].length;
    return byLength !== 0 ? byLength : core.indexOf(left[0]) < core.indexOf(right[0]) ? -1 : 1;
  })[0]?.[0];
};

/**
 * `not found` 时**文件那边**的上下文:这块里的标识符出现在哪几行,并把第一处连同前后几行摊开。
 *
 * ── 为什么这一节值得占回执的字节 ──
 *
 * 实测轨迹里,`not found` 之后模型的下一步是 `grep -n '<标识符>' script.ts`、再 `sed -n 'a,bp'`
 * ——两步,只为把「我要改的那一段长什么样」拿回手里。而那两步的输入其实全在宿主这边:文件就在
 * 内存里,`missingHint` 已经算过每一行在不在。所以这里把 `grep -n` 的结果直接给出,模型省掉两步。
 *
 * 只给「含标识符的行号」+ 一处窗口,不是整份回传:回执的每一行都会进历史、之后每轮重付一遍,
 * 而它要的从来不是全文,是「那一处在第几行」。
 */
const fileContextOf = (source: string, core: string): string | undefined => {
  const fileLines = source.split("\n");
  const token = anchorTokenOf(core, fileLines);
  if (token === undefined) return undefined;
  const hits: number[] = [];
  for (const [index, line] of fileLines.entries()) {
    if (line.includes(token)) hits.push(index);
  }
  const width = String(fileLines.length).length;
  const shown = hits.slice(0, CONTEXT_WINDOWS);
  const where = hits
    .slice(0, 6)
    .map((index) => String(index + 1))
    .join("、");
  const head =
    `  文件里 \`${token}\` 在第 ${where} 行` +
    `${hits.length > 6 ? ` 等 ${String(hits.length)} 处` : ""}` +
    `${shown.length === 0 ? "。" : ",那一段是:"}`;
  const windows = shown.flatMap((index) => {
    const first = Math.max(0, index - CONTEXT_RADIUS);
    const count = Math.min(fileLines.length - first, CONTEXT_RADIUS * 2 + 1);
    return contextWindow(fileLines, first, count, width);
  });
  return [head, ...windows.slice(0, CONTEXT_LINE_LIMIT)].join("\n");
};

/**
 * 歧义那一行:命中次数 + **每一处在第几行** + 下一步怎么改。
 *
 * 行号是这一档唯一新增的信息,也是模型唯一用得上的:`grep -n` 一跑,它就知道该给哪一处补上下文。
 * `adjusted` 那一路额外说明「逐字没命中、是按行尾空白归一之后才对上多处」——两份事实读起来是
 * 两件事,不合并成一句。
 */
const ambiguityHint = (source: string, starts: readonly number[], adjusted: boolean): string => {
  const where = starts.map((start) => `第 ${String(lineAt(source, start))} 行`).join("、");
  const how = adjusted ? "(逐字没命中,是按行尾空白归一之后才对上这几处)" : "";
  return `${where}各有一处${how};把上下文扩到能区分这几处,或一次只改一处。`;
};

/**
 * 一块在原文件里的落点。块号从 1 起,是**请求里的顺序**,不是文件里的顺序。
 *
 * `start` / `end` 是**原文**上的区间(不是归一视图上的);`via` 是命中靠的那一层,落盘之后用
 * 它决定回显里要不要点名「这不是逐字命中」。
 */
type Located = {
  readonly block: number;
  readonly start: number;
  readonly end: number;
  readonly via: Hit["via"];
  readonly newText: string;
};

/**
 * 重叠判据:按文件顺序排好,两两比 `左.end > 右.start`。
 *
 * 相接(`左.end === 右.start`)不算重叠,见头注《相邻允许,交叉/嵌套拒绝》。两两比而不是只比
 * 相邻两块:三块里「第 1 块套住第 3 块、第 2 块在中间不相交」也是重叠,只比相邻会漏掉它。
 *
 * 「相邻允许」这一条在放宽之后仍然成立,而它现在**更常被撞到**:行尾归一让一些块贴得更紧。
 * 判据不跟着松——真重叠(同一份快照上谁先应用都说得通)仍然是模型没把话说清,拒绝并要求它
 * 合并成一块,比替它挑一个顺序可靠。
 */
const overlapFindings = (source: string, located: readonly Located[]): readonly string[] => {
  const ordered = [...located].sort((left, right) => left.start - right.start);
  return ordered.flatMap((left, index) =>
    ordered
      .slice(index + 1)
      .filter((right) => left.end > right.start)
      .map(
        (right) =>
          `block ${String(left.block)}: overlaps block ${String(right.block)}` +
          `(第 ${String(lineAt(source, right.start))} 行那块落在第 ${String(
            lineAt(source, left.start),
          )} 行那块里面或与它交叉)`,
      ),
  );
};

/**
 * 从文件尾往前替换:先动后面的块,前面那些块的偏移就仍然有效。
 *
 * 剪的是**原文**区间(`Located.start` / `end` 一直在原文坐标上,见 `canonicalView`),贴上去的
 * 是模型给的 `newText` 逐字——容错只发生在「找到哪里」这一步,不发生在「写什么」这一步。
 */
const applyAll = (source: string, located: readonly Located[]): string => {
  const descending = [...located].sort((left, right) => right.start - left.start);
  return descending.reduce(
    (text, each) => `${text.slice(0, each.start)}${each.newText}${text.slice(each.end)}`,
    source,
  );
};

/**
 * 一条块级失败文案:`block N: <为什么>` 起头,**定位提示**另起一行并缩进。
 *
 * 为什么提示另起一行而不是接在第一个冒号后面:第一行是**块级的判决**(`not found` / 歧义),
 * 它得能被一眼认出、也已经在既有断言里逐字钉住;提示是给下一步用的补充材料,长了会淹没判决。
 * 缩进两格让「哪几行属于同一个块」仍然读得出来——一条调用里可能有多个块各带几行。
 */
const findingOf = (
  number: number,
  resolution: Extract<Resolution, { kind: "missing" | "ambiguous" }>,
  source: string,
  core: string,
): string => {
  const context = fileContextOf(source, core);
  return [
    `block ${String(number)}: ${resolution.finding}`,
    `  ${resolution.hint}`,
    ...(context === undefined ? [] : [context]),
  ].join("\n");
};

/**
 * 块级失败的统一形状:每个出问题的块**一段**(判决行,加一行缩进的定位提示),**最后**一行说这
 * 一次零写入。
 *
 * 行序按块号——`block 2` 永远在 `block 3` 之前。两段判据(定位、重叠)各自产出的结论先合起来
 * 再排,于是「报全部」与「第一条是最靠前的那块」可以同时成立。多行提示能这样并入,是因为每一段
 * 的首行都以 `block N:` 起头:排序读出块号,读的人也一眼看得出哪几行属于哪一块。
 */
const blocksFailure = (findings: readonly string[]): ToolOutcome => {
  const numberOf = (finding: string): number => {
    const matched = /^block (\d+):/u.exec(finding);
    return matched?.[1] === undefined ? Number.MAX_SAFE_INTEGER : Number(matched[1]);
  };
  const ordered = [...findings].sort((left, right) => numberOf(left) - numberOf(right));
  return failure(
    [
      ...ordered,
      `edit:整份文件没有改动(${String(ordered.length)} 处问题,所有块都命中才落盘)。`,
    ].join("\n"),
  );
};

/**
 * 整份覆盖写。
 *
 * 自动建父目录(与 pi 的 `write` 同形):工作区在首轮可能还不存在子目录,而「先把目录造出来
 * 再写」是两句命令的事故面,不该由模型承担。
 *
 * 写之前读一次旧文件(这是本服务唯一一次回头读):它是「上一版」的全部来源,读不到就是首版。
 * 读失败一律归为「还没有上一版」而不细分成错误码:工作区里这个文件的两种初始态(文件不存在、
 * 父目录不存在)对模型的含义完全相同——都是「我是第一个写的」,而把 ENOENT / ENOTDIR 当两种
 * 事报会把一个平常的首轮变成一句让人发慌的错误。
 */
export const writeScript: WriteService = async (request) => {
  const target = targetOf(request);
  let previous: string | undefined;
  try {
    previous = readFileSync(target, "utf8");
  } catch {
    previous = undefined;
  }

  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, request.content, "utf8");

  const { chars, lines } = measureContent(request.content);
  return {
    exitCode: 0,
    stdout:
      [
        `Successfully wrote ${WORKSPACE_SCRIPT_PATH} (${String(chars)} chars, ${String(lines)} lines).`,
        versionReportOf(previous, request.content),
      ].join("\n") + "\n",
    stderr: "",
  };
};

/**
 * 多块替换。
 *
 * 顺序是判据的顺序,也是模型读失败文案的顺序:归一 → 读文件(不存在就说清是「还没写」)→
 * 逐块定位(not found / ambiguous)→ 重叠 → 全命中才落盘。任一处失败都**没有写过盘**,
 * 所以「文件字节不变」这条断言在这里不是巧合,是流程的形状。
 *
 * `via === "adjusted"` 的块(靠行尾空白归一才命中)在回显第二行点名:模型据此知道「你给的原文
 * 不是逐字对上的」,而文件里落下的仍是它给的 `newText` 逐字。那一行只在真的发生过时出现,所以
 * 平常的成功回显仍是原来那一句。
 */
export const editScript: EditService = async (request) => {
  const normalized = normalizeEdits({
    edits: request.edits,
    oldText: request.oldText,
    newText: request.newText,
  });
  if (typeof normalized === "string") return failure(normalized);

  const target = targetOf(request);
  let source: string;
  try {
    source = readFileSync(target, "utf8");
  } catch {
    return failure(
      `edit: ${WORKSPACE_SCRIPT_PATH} 不存在（edit 只能改已存在的文件；首轮请先用 write 整份写入）`,
    );
  }

  const located: Located[] = [];
  const findings: string[] = [];
  for (const [index, block] of normalized.entries()) {
    const number = index + 1;
    if (block.oldText === "") {
      findings.push(`block ${String(number)}: oldText 是空串(它在文件里匹配每一处,无从定位)`);
      continue;
    }
    const resolution = resolveBlock(source, block.oldText);
    if (resolution.kind !== "hit") {
      findings.push(findingOf(number, resolution, source, withoutEdgeBlankLines(block.oldText)));
      continue;
    }
    located.push({
      block: number,
      start: resolution.hit.start,
      end: resolution.hit.end,
      via: resolution.hit.via,
      newText: block.newText,
    });
  }
  const problems = [...findings, ...overlapFindings(source, located)];
  if (problems.length > 0) return blocksFailure(problems);

  const edited = applyAll(source, located);

  writeFileSync(target, edited, "utf8");

  const { chars, lines } = measureContent(edited);
  const adjusted = located.filter((each) => each.via === "adjusted").map((each) => each.block);
  return {
    exitCode: 0,
    stdout:
      [
        `Successfully edited ${WORKSPACE_SCRIPT_PATH} ` +
          `(${String(located.length)} blocks, ${String(chars)} chars, ${String(lines)} lines).`,
        ...(adjusted.length === 0
          ? []
          : [
              `note: 块 ${adjusted.map(String).join(" / ")} 的行尾空白或两端空行与你给的 oldText 不完全一致,` +
                "是按「行尾空白归一」匹配上的(文件里落的是你的 newText)。",
            ]),
      ].join("\n") + "\n",
    stderr: "",
  };
};

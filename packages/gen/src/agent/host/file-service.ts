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
 * 第四条与那三种不在同一层(前三条都是「定位/重叠」的结果,它是「这一块根本不能拿去定位」),
 * 但读侧看到的是同一种形状:哪个块、为什么。所以它走同一个归口(`blocksFailure`),而不是
 * 单独一句散文——否则「块上的失败都点名」这条在四种里有一种不成立。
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
 * ── 回显为什么这么短,以及为什么不回 diff ──
 *
 * 回显的全部作用是让模型**不必再查一次**就敢发下一轮:`write` 回
 * `Successfully wrote … (N chars, M lines).`,`edit` 再多一个块数。就这么长。
 * 不回 diff 是有意的:pi 的 diff 是给**人**看的那一层(高亮、折叠、跳转),而这里唯一的读者
 * 是模型,它刚亲手写下 `oldText`/`newText`,diff 只是把同一份信息再讲一遍——而这份信息会
 * **永久留在后续每一轮历史里**(`history.ts` 逐字回传),正是本服务要压掉的那笔成本。
 *
 * ── 三条明确的「不做」 ──
 *
 * 1. **不模糊匹配、不归一 CRLF**:本工作区的脚本由 `write`/`edit` 自己写(LF),匹配就是逐字
 *    找子串。模糊匹配会让「回显说改成了」与「文件里实际是什么」出现第三种可能,而模型只能
 *    看见回显。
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
 * 回显里的 `(N chars, M lines)` 那一对数,两个口径都在这里定死。
 *
 * 落盘之后**不回头再读一次**去算这两个数:同一次调用里没有别人能改这份文件,重读只会多一次
 * 可以失败的系统调用,而它失败时该报什么并没有说法。
 *
 * - `chars` = `content.length`,即 UTF-16 码元数,也就是 JS 字符串长度,**不是字节数**。模型
 *   数的是自己写下的字符;换成字节会让一份中文注释很多的脚本报出「比看见的多两倍」的数。
 * - `lines` = `content.split("\n").length`,所以**末尾换行多算一行**:`"a\nb\n"` 是 3 行。
 *   它与 `wc -l` 不同(`wc -l` 数行终止符,给 2),选它的理由是它与 `split` 逐字同源:模型
 *   回读文件时用同一条式子就能对上号,不用记第二种口径。
 */
const measure = (content: string): { readonly chars: number; readonly lines: number } => ({
  chars: content.length,
  lines: content.split("\n").length,
});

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

/** `text` 在 `source` 里出现几次。空串不给数(它匹配每一处,没有意义)。 */
const occurrencesOf = (source: string, text: string): number => {
  let count = 0;
  let index = source.indexOf(text);
  while (index !== -1) {
    count += 1;
    index = source.indexOf(text, index + 1);
  }
  return count;
};

/** 一块在原文件里的落点。块号从 1 起,是**请求里的顺序**,不是文件里的顺序。 */
type Located = {
  readonly block: number;
  readonly start: number;
  readonly end: number;
  readonly newText: string;
};

/**
 * 重叠判据:按文件顺序排好,两两比 `左.end > 右.start`。
 *
 * 相接(`左.end === 右.start`)不算重叠,见头注《相邻允许,交叉/嵌套拒绝》。两两比而不是只比
 * 相邻两块:三块里「第 1 块套住第 3 块、第 2 块在中间不相交」也是重叠,只比相邻会漏掉它。
 */
const overlapFindings = (located: readonly Located[]): readonly string[] => {
  const ordered = [...located].sort((left, right) => left.start - right.start);
  return ordered.flatMap((left, index) =>
    ordered
      .slice(index + 1)
      .filter((right) => left.end > right.start)
      .map((right) => `block ${String(left.block)}: overlaps block ${String(right.block)}`),
  );
};

/** 从文件尾往前替换:先动后面的块,前面那些块的偏移就仍然有效。 */
const applyAll = (source: string, located: readonly Located[]): string => {
  const descending = [...located].sort((left, right) => right.start - left.start);
  return descending.reduce(
    (text, each) => `${text.slice(0, each.start)}${each.newText}${text.slice(each.end)}`,
    source,
  );
};

/**
 * 块级失败的统一形状:每个出问题的块一行,**最后**一行说这一次零写入。
 *
 * 行序按块号——`block 2` 永远在 `block 3` 之前。两段判据(定位、重叠)各自产出的行先合起来
 * 再排,于是「报全部」与「第一条是最靠前的那块」可以同时成立。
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
 */
export const writeScript: WriteService = async (request) => {
  const target = targetOf(request);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, request.content, "utf8");

  const { chars, lines } = measure(request.content);
  return {
    exitCode: 0,
    stdout: `Successfully wrote ${WORKSPACE_SCRIPT_PATH} (${String(chars)} chars, ${String(lines)} lines).\n`,
    stderr: "",
  };
};

/**
 * 多块精确替换。
 *
 * 顺序是判据的顺序,也是模型读失败文案的顺序:归一 → 读文件(不存在就说清是「还没写」)→
 * 逐块定位(not found / ambiguous)→ 重叠 → 全命中才落盘。前三步任一处失败都**没有写过盘**,
 * 所以「文件字节不变」这条断言在这里不是巧合,是流程的形状。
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
    const occurrences = occurrencesOf(source, block.oldText);
    if (occurrences === 0) {
      findings.push(`block ${String(number)}: not found`);
      continue;
    }
    if (occurrences > 1) {
      findings.push(`block ${String(number)}: matched ${String(occurrences)}x, ambiguous`);
      continue;
    }
    const start = source.indexOf(block.oldText);
    located.push({
      block: number,
      start,
      end: start + block.oldText.length,
      newText: block.newText,
    });
  }
  const problems = [...findings, ...overlapFindings(located)];
  if (problems.length > 0) return blocksFailure(problems);

  const edited = applyAll(source, located);
  writeFileSync(target, edited, "utf8");

  const { chars, lines } = measure(edited);
  return {
    exitCode: 0,
    stdout:
      `Successfully edited ${WORKSPACE_SCRIPT_PATH} ` +
      `(${String(located.length)} blocks, ${String(chars)} chars, ${String(lines)} lines).\n`,
    stderr: "",
  };
};

/**
 * `write` / `edit` 服务:原子性、块级点名与回显口径。
 *
 * 四条判据,每条都配一个反面:
 * 1. **只认一个文件**——路径由工作区拼,入参里没有第二处地址(派生事实:两次调用之间模型读到
 *    的就是上一次写下的字节);
 * 2. **同一份快照、全命中或零写入**——多块互不影响,任一块对不上则文件字节一个不变;
 * 3. **失败点名第几块 + 为何**(`not found` / `matched Kx, ambiguous` / `overlaps`),并且一条
 *    调用里报全部出问题的块;
 * 4. **回显是读数不是转储**——`N chars, M lines` 与落盘字节用同一条式子算,块数照实报;`write`
 *    再多一行「版本指纹 + 相对上一版的差异量」(行变动数与大类),它的大小与文件长度无关;
 * 5. **回显只报数,不拦**——差异量是读数、不是判决。曾有一版按它拦过「只改几行却整份重发」,
 *    实测里模型被拦之后没有转向 `edit`,而是转向 `bash` 的 `cat > x.ts <<'EOF'`(那条路不在判据
 *    辖区里),于是 `edit` 用了 0 次、heredoc 82,039 字符,总成本反而涨了。
 *
 * 断言的只有外部可观察:文件字节、回显文本、`isError` / `exitCode`。不碰内部函数名与实现路径。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { editScript, writeScript } from "./file-service.js";
import { sha256Hex } from "../../archive.js";

const workspaces: string[] = [];

/** 一个临时工作区。给 `source` 就先落一份 `script.ts`(模拟「上一轮写过了」)。 */
const workspace = (source?: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "model-war-file-test-"));
  workspaces.push(dir);
  if (source !== undefined) writeFileSync(join(dir, "script.ts"), source, "utf8");
  return dir;
};

afterEach(() => {
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const scriptPath = (dir: string): string => join(dir, "script.ts");
const readScript = (dir: string): string => readFileSync(scriptPath(dir), "utf8");

/** 回显里那对读数的口径:与 `file-service.ts` 的头注逐字同源(`split` 式,末尾换行多算一行)。 */
const measureOf = (content: string): { readonly chars: number; readonly lines: number } => ({
  chars: content.length,
  lines: content.split("\n").length,
});

/** 一版的指纹:与 `file-service.ts` 头注同一个形状(读数 + sha 前 8 位)。 */
const fingerprintOf = (content: string): string => {
  const { chars, lines } = measureOf(content);
  return `${String(chars)} chars, ${String(lines)} lines, sha ${sha256Hex(content).slice(0, 8)}`;
};

/**
 * `write` 的回显形状:第一行读数(与 `edit` 同源),第二行 `version:` 三态之一。
 *
 * 测试自己拼一份同形期望值不构成自证:两处的原材料(字数、行数、sha)都来自公开工具
 * `sha256Hex`,差值由测试自己数出来。
 */
const wroteEcho = (content: string, versionLine: string, extra?: string): string => {
  const { chars, lines } = measureOf(content);
  return (
    `Successfully wrote /workspace/script.ts (${String(chars)} chars, ${String(lines)} lines).\n` +
    `${versionLine}\n` +
    (extra === undefined ? "" : `${extra}\n`)
  );
};

/** 首版(此前没有 `script.ts`)。 */
const firstWriteEcho = (content: string): string =>
  wroteEcho(content, `version: ${fingerprintOf(content)}(无上一版可 diff,这是首版)。`);

/** 与上一版逐字相同。 */
const unchangedWriteEcho = (content: string, extra?: string): string =>
  wroteEcho(
    content,
    `version: ${fingerprintOf(content)}(与上一版逐字相同:这次 write 没改任何字节)。`,
    extra,
  );

/** 带差异量的那一态:`+A/-R 行(<大类>)`。 */
const diffedWriteEcho = (
  content: string,
  previous: string,
  added: number,
  removed: number,
  band: string,
  extra?: string,
): string =>
  wroteEcho(
    content,
    `version: ${fingerprintOf(content)};上一版 (${fingerprintOf(previous)}) → ` +
      `这次 +${String(added)}/-${String(removed)} 行(${band})。`,
    extra,
  );

const editedEcho = (blocks: number, content: string): string => {
  const { chars, lines } = measureOf(content);
  return `Successfully edited /workspace/script.ts (${String(blocks)} blocks, ${String(chars)} chars, ${String(lines)} lines).\n`;
};

describe("write:整份覆盖", () => {
  it("新建文件成功,回显的 N/M 与落盘字节同一条口径", async () => {
    const dir = workspace();
    // 带一个中文字符:回显里的 chars 是**字符数**(UTF-16 码元),不是字节数——两者在这里不相等,
    // 所以这条同时钉住了「报的是哪一个数」。
    const content = "// 注释\nconst a = 1;\n";
    const outcome = await writeScript({ workspaceDir: dir, content });

    expect(outcome.isError).toBeUndefined();
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stderr).toBe("");
    expect(outcome.stdout.split("\n")[0]).toBe(
      `Successfully wrote /workspace/script.ts (${String(content.length)} chars, ${String(
        measureOf(content).lines,
      )} lines).`,
    );
    expect(outcome.stdout).toBe(firstWriteEcho(content));
    expect(outcome.stdout).toContain("无上一版可 diff");
    expect(readScript(dir)).toBe(content);

    const bytes = readFileSync(scriptPath(dir));
    expect(bytes.length).toBe(Buffer.byteLength(content, "utf8"));
    expect(bytes.length).not.toBe(content.length);
    // 末尾换行按 `split("\n")` 的口径多算一行:两行正文 + 末尾换行 = 3。
    expect(measureOf(content).lines).toBe(3);
  });

  it("覆盖已有文件:旧内容更长时不留旧尾巴", async () => {
    const dir = workspace("const 旧的一行;".repeat(20));
    const content = "const a = 1;\n";
    const outcome = await writeScript({ workspaceDir: dir, content });

    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toBe(content);
    expect(readScript(dir)).not.toContain("旧的一行");
  });

  it("自动建父目录:工作区根不存在时也写得下去(`mkdir -p` 语义)", async () => {
    const root = workspace();
    const dir = join(root, "还没建过的", "子目录");
    const content = "const a = 1;\n";

    const outcome = await writeScript({ workspaceDir: dir, content });

    expect(outcome.exitCode).toBe(0);
    expect(existsSync(scriptPath(dir))).toBe(true);
    expect(readScript(dir)).toBe(content);
  });
});

/**
 * 一份 40 行的夹具脚本。用带编号的独立行而不是一段散文:差异量要能被测试自己数出来
 * (`const v20 = 20;` 改成别的 → 恰好 +1/-1 行),而不是依赖于对某段真实的估摸。
 */
const FIXTURE_SCRIPT =
  [
    "// 夹具脚本",
    ...Array.from({ length: 40 }, (_, index) => `const v${String(index)} = ${String(index)};`),
  ].join("\n") + "\n";

describe("write:差异量是读数,不是判决(拦过又被撤回)", () => {
  /**
   * 这一组盯的是「回显只报数」这件事的两侧。
   *
   * 曾有一版按差异量拦下「只改几行却整份重发」的那一次(`exitCode 64`、`force` 逃生口)。撤回的
   * 理由是真档:拦截把模型赶走了,却没赶到 `edit` 上——`edit` 用了 0 次,而 `bash` 的
   * `cat > x.ts <<'EOF'` 用了 22 次共 82,039 字符。它选的是一条没被判据覆盖的路,于是总成本反涨。
   *
   * 所以两侧都要钉住:局部改动**放行**(回显照实报「局部改动」),逐字相同也放行(回显说「没改
   * 任何字节」)。只钉一侧时,「又把它拦起来」或「连读数都不报了」都能绿。
   */
  it("局部改动放行:文件真的变了,回显报「局部改动」", async () => {
    const dir = workspace(FIXTURE_SCRIPT);
    const local = FIXTURE_SCRIPT.replace("const v20 = 20;", "const v20 = 999;");

    const outcome = await writeScript({ workspaceDir: dir, content: local });

    expect(outcome.isError).toBeUndefined();
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stderr).toBe("");
    expect(readScript(dir)).toBe(local);
    expect(outcome.stdout).toBe(diffedWriteEcho(local, FIXTURE_SCRIPT, 1, 1, "局部改动"));
    // 反证:不再有拒绝档的两种话术。
    expect(outcome.stdout).not.toContain("这一步没有执行");
    expect(outcome.stdout).not.toContain("force");
  });

  it("首版(无上一版):回执说「无上一版可 diff」", async () => {
    const content = FIXTURE_SCRIPT.replace("const v20 = 20;", "const v20 = 999;");
    const outcome = await writeScript({ workspaceDir: workspace(), content });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.isError).toBeUndefined();
    expect(outcome.stdout).toBe(firstWriteEcho(content));
    expect(outcome.stdout).toContain("无上一版可 diff");
  });

  it("与上一版逐字相同:照常落盘,回显说「没改任何字节」", async () => {
    const dir = workspace(FIXTURE_SCRIPT);
    const outcome = await writeScript({ workspaceDir: dir, content: FIXTURE_SCRIPT });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.isError).toBeUndefined();
    expect(outcome.stdout).toBe(unchangedWriteEcho(FIXTURE_SCRIPT));
    expect(outcome.stdout).toContain("没改任何字节");
    // 反证:它不当成「局部改动 +0/-0」——那句话读起来像「改了一点点」,而事实是一个字节没动。
    expect(outcome.stdout).not.toContain("+0/-0");
    expect(readScript(dir)).toBe(FIXTURE_SCRIPT);
  });

  it("整份重写照实报:42 行缩成 1 行是「整份重写」,不是局部改动", async () => {
    // 反面:整份变短(42 行 → 1 行)若按「新行数小所以差异量小」算,会报成局部改动——而它其实是
    // 一次正当的整段重写。差异量取两侧比例的最大值,所以这一对真的报整份重写。
    const tiny = "export const tick = () => 1;\n";
    const whole = await writeScript({ workspaceDir: workspace(FIXTURE_SCRIPT), content: tiny });
    expect(whole.exitCode).toBe(0);
    expect(whole.stdout).toBe(diffedWriteEcho(tiny, FIXTURE_SCRIPT, 1, 41, "整份重写"));

    // 中间那一档:42 行里换掉 15 行 → 部分重写。
    const partial = FIXTURE_SCRIPT.replaceAll(
      new RegExp(`const v(1[0-9]|2[0-4]) = \\1;`, "gu"),
      "// 换掉了一行",
    );
    const partialOutcome = await writeScript({
      workspaceDir: workspace(FIXTURE_SCRIPT),
      content: partial,
    });
    expect(partialOutcome.exitCode).toBe(0);
    expect(partialOutcome.stdout).toBe(
      diffedWriteEcho(partial, FIXTURE_SCRIPT, 15, 15, "部分重写"),
    );
  });

  it("放行的回显里带两版指纹与 +A/-R 行(模型据此知道自己改了什么)", async () => {
    // 回归的是历史上那几对白烧的背靠背 `write`(s23/24、s41/42、s47/48):第二次写完,
    // 模型**不知道自己这次改了什么**,于是回头用 bash 去把自己刚写下的东西找回来。
    const dir = workspace();
    const first = await writeScript({ workspaceDir: dir, content: FIXTURE_SCRIPT });
    expect(first.stdout).toBe(firstWriteEcho(FIXTURE_SCRIPT));
    expect(first.stdout).toContain("无上一版可 diff");

    const changed = FIXTURE_SCRIPT.replaceAll(
      new RegExp(`const v(1[0-9]|2[0-4]) = \\1;`, "gu"),
      "// 换掉了一行",
    );
    const second = await writeScript({ workspaceDir: dir, content: changed });

    expect(second.stdout).toBe(diffedWriteEcho(changed, FIXTURE_SCRIPT, 15, 15, "部分重写"));
    expect(readScript(dir)).toBe(changed);

    // 版本行与第一次不一样(否则「这次改了什么」还是不可读)。
    const versionLineOf = (stdout: string): string => stdout.split("\n")[1] ?? "";
    expect(versionLineOf(second.stdout)).not.toBe(versionLineOf(first.stdout));
    // 两个 sha 短码互不相同:上一版与这一版是两个指纹,不是一个指纹重复两遍。
    const shas = [...versionLineOf(second.stdout).matchAll(/sha ([0-9a-f]{8})/gu)].map((m) => m[1]);
    expect(shas).toHaveLength(2);
    expect(shas[0]).not.toBe(shas[1]);
    // 第一行仍然只报读数:sha 在第二行,不混进「读成文件大小」那一句。
    expect(second.stdout.split("\n")[0]).not.toContain("sha");
  });

  it("回显的大小与文件长度无关:700 行的脚本也只回两行", async () => {
    // 「为什么回量化而不回 diff」的可测一面:无论文件多长,回显就是那两行。
    const big =
      [
        "// 大脚本",
        ...Array.from({ length: 700 }, (_, i) => `const w${String(i)} = ${String(i)};`),
      ].join("\n") + "\n";
    const outcome = await writeScript({
      workspaceDir: workspace(big),
      content: big.replace("w699 = 699", "w699 = 1"),
    });

    expect(outcome.stdout.split("\n").filter((line) => line !== "")).toHaveLength(2);
    expect(outcome.stdout.length).toBeLessThan(400);
    expect(big.length).toBeGreaterThan(10_000);
  });
});

describe("edit:同一份快照,全命中才落盘", () => {
  it("单块成功:文件是替换后的字节,回显带块数与读数", async () => {
    const dir = workspace("const a = 1;\nconst b = 2;\n");
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "const a = 1;", newText: "const a = 42;" }],
    });

    const edited = "const a = 42;\nconst b = 2;\n";
    expect(outcome.isError).toBeUndefined();
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe(editedEcho(1, edited));
    expect(readScript(dir)).toBe(edited);
  });

  it("多块互不影响:后一块匹配的是原文,不是前一块改过之后的内容", async () => {
    const dir = workspace("alpha\nbeta\n");
    // 若按顺序串行应用,第 1 块会把 `alpha` 变成 `beta`,`beta beta` 于是有歧义;
    // 同一份快照上它只有一处,两块各改各的。
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [
        { oldText: "alpha", newText: "beta" },
        { oldText: "beta", newText: "gamma" },
      ],
    });

    const edited = "beta\ngamma\n";
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe(editedEcho(2, edited));
    expect(readScript(dir)).toBe(edited);
  });

  it("文件不存在:回一条明确的失败,并且不创建文件", async () => {
    const dir = workspace();
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "a", newText: "b" }],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stdout).toBe("");
    expect(outcome.stderr).toContain("/workspace/script.ts 不存在");
    expect(outcome.stderr).toContain("请先用 write 整份写入");
    expect(existsSync(scriptPath(dir))).toBe(false);
  });

  it("not found:点名 block N,文件字节一个不变", async () => {
    const dir = workspace("const a = 1;\n");
    const before = readFileSync(scriptPath(dir));
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [
        { oldText: "const a = 1;", newText: "const a = 2;" },
        { oldText: "const 不存在 = 3;", newText: "const b = 3;" },
      ],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toContain("block 2: not found");
    expect(outcome.stderr.split("\n")[0]).toBe("block 2: not found");
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
  });

  /**
   * `not found` 之后要给出**文件那边**的上下文,而不是只给「你写的第几行找不到」。
   *
   * 实测轨迹:模型收到 `not found` 后的下一步固定是 `grep -n '<标识符>' script.ts` 接
   * `sed -n 'a,bp'`,两步只为把「我要改的那一段长什么样」拿回手里。那两步的输入宿主本来就有,
   * 所以回执直接把含标识符的行号与一处窗口摊开。
   *
   * 断言的是「模型靠回执能不能直接重写那一块」:行号在、那一行的原文在、行号与原文对得上。
   */
  it("not found 时附上文件上下文:标识符所在行号 + 那一处前后几行", async () => {
    const source = [
      "const A = 1;",
      "function findPath(unit, target) {",
      "  const path = compute(unit, target);",
      "  if (path !== null) {",
      "    return path;",
      "  }",
      "  return null;",
      "}",
      "",
    ].join("\n");
    const dir = workspace(source);
    const outcome = await editScript({
      workspaceDir: dir,
      // 只错在一处(`===` 对 `!==`),那一块里 `compute` 是区别度最高的词。
      edits: [
        {
          oldText: "  const path = compute(unit, target);\n  if (path === null) {",
          newText: "  x",
        },
      ],
    });

    expect(outcome.exitCode).toBe(1);
    // ① 文件里那个标识符在第几行
    expect(outcome.stderr).toContain("`compute` 在第 3 行");
    // ② 那一处的原文带行号摊开,于是模型不用再 sed -n 取一次
    expect(outcome.stderr).toContain("3 |   const path = compute(unit, target);");
    expect(outcome.stderr).toContain("4 |   if (path !== null) {");
    // ③ 行号从 1 起、与文件坐标一致(上面那条断言已经钉住第 3 行就是 `compute` 那行)
    expect(source.split("\n")[2]).toBe("  const path = compute(unit, target);");
  });

  it("上下文只说含标识符的行号,不整份回传(回执大小与文件长度无关)", async () => {
    // 反面:把整份文件贴进回执会让每一次失败都变成一次全文转储,而回执要逐轮重付。
    const big =
      [
        "// 大脚本",
        ...Array.from({ length: 300 }, (_, i) => `const unrelated${String(i)} = ${String(i)};`),
        "const needAttention = 1;",
      ].join("\n") + "\n";
    const outcome = await editScript({
      workspaceDir: workspace(big),
      edits: [{ oldText: "const needAttention === 2;", newText: "x" }],
    });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toContain("`needAttention` 在第 302 行");
    // 300 行的文件:上下文只有窗口那几行,回执远小于文件本身。
    expect(outcome.stderr.length).toBeLessThan(big.length / 4);
    // 无关的那些行不进回执。
    expect(outcome.stderr).not.toContain("unrelated150");
  });

  it("歧义:`oldText` 出现两次就报 matched 2x,文件字节一个不变", async () => {
    const dir = workspace("x\nx\n");
    const before = readFileSync(scriptPath(dir));
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "x", newText: "y" }],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("block 1: matched 2x, ambiguous");
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
  });

  it("交叉或嵌套:两块都点名,文件字节一个不变", async () => {
    const dir = workspace("abcdef\n");
    const before = readFileSync(scriptPath(dir));

    const crossed = await editScript({
      workspaceDir: dir,
      edits: [
        { oldText: "abcd", newText: "X" },
        { oldText: "cdef", newText: "Y" },
      ],
    });
    expect(crossed.isError).toBe(true);
    expect(crossed.stderr).toContain("block 1: overlaps block 2");

    const nested = await editScript({
      workspaceDir: dir,
      edits: [
        { oldText: "abcd", newText: "X" },
        { oldText: "cd", newText: "Y" },
      ],
    });
    expect(nested.isError).toBe(true);
    expect(nested.stderr).toContain("block 1: overlaps block 2");
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
  });

  it("相邻不重叠:前一块的 `newText` 紧接着后一块的 `oldText` 也算合法", async () => {
    const dir = workspace("ABC\n");
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [
        { oldText: "A", newText: "X" },
        { oldText: "B", newText: "Y" },
      ],
    });

    expect(outcome.isError).toBeUndefined();
    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toBe("XYC\n");
  });

  it("多条失败一次报全:第一条是最靠前的那块", async () => {
    const dir = workspace("x\nx\n");
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [
        { oldText: "根本没有", newText: "a" },
        { oldText: "x", newText: "b" },
      ],
    });

    // 每块先一行**判决**(块号 + 为什么),它的定位提示紧跟其后缩进两格;
    // 末行仍是「整份没有改动」。于是「报全部」与「第一条是最靠前的那块」同时成立。
    const lines = outcome.stderr.trimEnd().split("\n");
    const heads = lines.filter((line) => line.startsWith("block "));
    expect(heads[0]).toBe("block 1: not found");
    expect(heads[1]).toBe("block 2: matched 2x, ambiguous");
    // 判决行与提示行一一对应:第 1 块那段提示紧接着第 1 块的判决。
    expect(lines[1]?.startsWith("  ")).toBe(true);
    expect(lines.at(-1)).toContain("整份文件没有改动");
  });
});

/**
 * 这一组钉的是「`edit` 凭什么值得当行级改的自然入口」:真会话里那条路最后走成了
 * `bash sed -i`(第二次第二轮 11 次,两次把文件改坏),而 `edit` 只用 2 次。根因不是模型不知道
 * `edit`,是**它第一下容易对不上**:唯一命中硬判、零容错,错一次就退回肌肉记忆。
 *
 * 于是这里钉两件事,缺一不可:
 * 1. **一次调用改多处相邻/分散的行,在放宽后的判据下成功**——那正是 sed 那 11 次在做的事
 *    (s27/s28 是「一个函数签名 + 五处调用点」,s29/s32 是「删一段、插一段」);
 * 2. **真歧义仍被拒**——歧义被点名(第几行各有一处),不是静默取第一处。`sed -i 's/x/y/'`
 *    静默改第一处正是这条判据要替掉的行为。
 */
describe("edit:行级改是自然选择(放宽后的判据)", () => {
  it("一次调用改同一函数的签名与全部调用点(真会话里的 s27/s28 形状)", async () => {
    // s27/s28 那两步各自拿 sed 改了一个签名 + 五处调用点;这两处改法在 `edit` 里就是两块。
    const dir = workspace(
      [
        "function cellNear(site: Site, seed: number): number[] {",
        "  return [site.x, site.y];",
        "}",
        "",
        "export const tick = () => {",
        "  const a = cellNear(hb, u.id);",
        "  const b = cellNear(flee, u.id);",
        "  return a[0] + b[1];",
        "};",
        "",
      ].join("\n"),
    );

    const outcome = await editScript({
      workspaceDir: dir,
      edits: [
        {
          oldText: "function cellNear(site: Site, seed: number): number[] {",
          newText: "function cellNear(site: Site, seed: number): void {",
        },
        {
          oldText: "  const a = cellNear(hb, u.id);\n  const b = cellNear(flee, u.id);",
          newText: "  cellNear(hb, u.id);\n  cellNear(flee, u.id);",
        },
      ],
    });

    expect(outcome.isError).toBeUndefined();
    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toContain("function cellNear(site: Site, seed: number): void {");
    expect(readScript(dir)).toContain("  cellNear(hb, u.id);\n  cellNear(flee, u.id);");
  });

  it("删一段再插一段(s29/s32 形状):一块把旧实现整段换掉,一块把新实现补上", async () => {
    // s32 是 `sed -i '473,484d' script.ts` 紧接一个 heredoc `cat >>`——两步、两次落盘机会,
    // 第一次失败之后文件已经被删了一段。这里同一件事一次调用做完,**失败也只是零写入**。
    const dir = workspace(
      [
        "function foePos(id: number, foes: readonly Unit[]): number[] {",
        "  let best = -1;",
        "  let bd = 99999;",
        "  return [best, bd];",
        "}",
        "",
        "export const tick = () => 1;",
        "",
      ].join("\n"),
    );

    const outcome = await editScript({
      workspaceDir: dir,
      edits: [
        {
          oldText: "  let best = -1;\n  let bd = 99999;\n  return [best, bd];",
          newText: "  fX = foes[0]?.x ?? -1;\n  fY = foes[0]?.y ?? -1;\n  return undefined;",
        },
        { oldText: "export const tick = () => 1;", newText: "export const tick = () => 2;" },
      ],
    });

    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toContain("  fX = foes[0]?.x ?? -1;");
    expect(readScript(dir)).not.toContain("let bd = 99999;");
    expect(readScript(dir)).toContain("() => 2;");
  });

  it("插入几行(s61/s65/s69 形状):拿一行唯一的锚点当 oldText 就够,不必用 `sed a`", async () => {
    // 真会话里「加一个变量声明 / 补一个右花括号」是拿 `sed -i '485a }'` 与 `sed -i 's/^var eY = 0;$/…\nvar wId = -1;/'`
    // 做的:两处都是「在某个唯一锚点后面插几行」。换成 `edit`,这就是一块——oldText 是那一行,
    // newText 是那一行加上新几行,一次调用里可以和别处的改动一起提交。
    const dir = workspace(
      ["var eX = 0;", "var eY = 0;", "", "export const tick = () => 1;", ""].join("\n"),
    );
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [
        { oldText: "var eY = 0;", newText: "var eY = 0;\nvar wId = -1;\nvar wDist = 9999;" },
        { oldText: "export const tick = () => 1;", newText: "export const tick = () => 2;" },
      ],
    });

    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toBe(
      [
        "var eX = 0;",
        "var eY = 0;",
        "var wId = -1;",
        "var wDist = 9999;",
        "",
        "export const tick = () => 2;",
        "",
      ].join("\n"),
    );
  });

  it("oldText 的行尾多一个空格、块两端多一个空行:仍命中,并点名这不是逐字命中", async () => {
    // 模型抄一段多行块时常见两件事:抄进了行尾空白(编辑器/渠道加的),以及前后多带一个空行。
    // 两者都是它**看不见**的字符,而旧判据因此报 `not found`,它下一步就退回 sed。
    const dir = workspace("const a = 1;\nconst b = 2;\nconst c = 3;\n");
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [
        {
          oldText: "\nconst a = 1; \nconst b = 2;\n",
          newText: "const a = 41;\nconst b = 42;",
        },
      ],
    });

    expect(outcome.isError).toBeUndefined();
    expect(outcome.exitCode).toBe(0);
    // 文件里落的是模型给的 newText 逐字;两端空行不在替换区间里,所以 c 那行仍在自己那一行。
    expect(readScript(dir)).toBe("const a = 41;\nconst b = 42;\nconst c = 3;\n");
    // 第二行点名容错发生过:否则模型会以为文件里就是它写的那几个字节。
    expect(outcome.stdout.split("\n")[1]).toContain("行尾空白");
  });

  it("逐字命中时不多那一行:回显仍是原来那一句", async () => {
    const dir = workspace("const a = 1;\n");
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }],
    });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe(editedEcho(1, "const a = 2;\n"));
  });

  it("真歧义仍被拒,而且点名每一处在第几行(不取第一处)", async () => {
    // 反面:如果放宽变成「静默取第一处」,这里会 `exitCode 0`。`sed -i 's/continue;/break;/'`
    // 就是这样静默改第一处的——那正是本服务要替掉的那条路。
    const dir = workspace(
      ["if (a) {", "  continue;", "}", "if (b) {", "  continue;", "}", ""].join("\n"),
    );
    const before = readFileSync(scriptPath(dir));
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "  continue;", newText: "  break;" }],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toContain("block 1: matched 2x, ambiguous");
    // 第 2 行与第 5 行各有一处:模型照着这一句补最少的那点上下文即可。
    expect(outcome.stderr).toContain("第 2 行");
    expect(outcome.stderr).toContain("第 5 行");
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
  });

  it("归一之后才对上多处:仍按歧义拒,并说明是归一之后", async () => {
    const dir = workspace(["x; ", "y;", "x;", ""].join("\n"));
    const before = readFileSync(scriptPath(dir));
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "x;", newText: "z;" }],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("block 1: matched 2x, ambiguous");
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
  });

  it("缩进不归一:缩进不同的块不会改到相邻那一层", async () => {
    // 头注第 1 条的边界:容忍的是行尾与块两端,不是缩进。`  continue;` 与 `    continue;` 是两块。
    const dir = workspace("if (a) {\n    continue;\n}\nif (b) {\n  continue;\n}\n");
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "    continue;", newText: "    break;" }],
    });

    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toBe("if (a) {\n    break;\n}\nif (b) {\n  continue;\n}\n");
  });

  it("剥过两端空行之后必须对齐整行边界:不会按子串改到行中间", async () => {
    // 这条是放宽的越界红线。给了 `\nb\n`(模型的意思是「整行 b」)而文件里只有 `ab = 1;` 时,
    // 行内那个 `b` 恰好等于剥完之后的那串——照子串改会改出一个模型没要求的文件。边界对齐之后
    // 它是一条 `not found`,而不是一次「成功」。
    const dir = workspace("ab = 1;\n");
    const before = readFileSync(scriptPath(dir));
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "\nb\n", newText: "X" }],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("block 1: not found");
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
  });

  it("缩进不对时说的是「缩进不一致」而不是「内容找不到」", async () => {
    // 放宽只到行尾与块两端;缩进仍不归一。但这一档的**失败文案**必须把话说到位:真会话里最常见
    // 的对不上正是「少缩进/多缩进一层照抄」,而只说 not found 会让模型去怀疑内容(然后回去试 sed)。
    const dir = workspace("if (a) {\n  continue;\n}\n");
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "    continue;", newText: "    break;" }],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("block 1: not found");
    expect(outcome.stderr).toContain("缩进是 4 个空格");
    expect(outcome.stderr).toContain("文件里是 2 个");
  });

  it("not found 时点名第几行对不上(下一步一条 grep 就能收口)", async () => {
    const dir = workspace("const a = 1;\nconst b = 2;\n");
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "const a = 1;\nconst b = 99;", newText: "const b = 3;" }],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("block 1: not found");
    expect(outcome.stderr).toContain("第 2 行");
    expect(outcome.stderr).toContain("const b = 99;");
  });

  it("原子性在放宽之后不破:三块里只第 2 块对不上,文件字节一个不变", async () => {
    // 放宽唯一的代价风险就是这一条:归一那一级多买了几种「命中」,那么「一块没对上」时更容易
    // 变成「已经改了一半」。这里三块里前两块都对得上,只有第 2 块是坏的那一个,照旧零写入。
    const dir = workspace("alpha\nbeta\ngamma\n");
    const before = readFileSync(scriptPath(dir));
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [
        { oldText: "alpha", newText: "A" },
        { oldText: "beta\n\n\nnothere", newText: "B" },
        { oldText: "gamma", newText: "C" },
      ],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.stderr.split("\n")[0]).toContain("block 2");
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
    expect(readScript(dir)).toBe("alpha\nbeta\ngamma\n");
  });
});

describe("edit:异形参数归一", () => {
  const source = "const a = 1;\nconst b = 2;\n";
  const edited = "const a = 42;\nconst b = 2;\n";

  it("声明里的规范数组", async () => {
    const dir = workspace(source);
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "const a = 1;", newText: "const a = 42;" }],
    });
    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toBe(edited);
  });

  it("`edits` 是一段 JSON 字符串", async () => {
    const dir = workspace(source);
    const outcome = await editScript({
      workspaceDir: dir,
      edits: JSON.stringify([{ oldText: "const a = 1;", newText: "const a = 42;" }]),
    });
    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toBe(edited);
  });

  it("`edits` 是单个对象(没有包成数组)", async () => {
    const dir = workspace(source);
    const outcome = await editScript({
      workspaceDir: dir,
      edits: { oldText: "const a = 1;", newText: "const a = 42;" },
    });
    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toBe(edited);
  });

  it("顶层摊开的 `{oldText, newText}`", async () => {
    const dir = workspace(source);
    // 接线方把解析后的 arguments 摊进来:`edits` 缺席,两块文本在顶层。
    const outcome = await editScript({
      workspaceDir: dir,
      oldText: "const a = 1;",
      newText: "const a = 42;",
    });
    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toBe(edited);
  });

  it("`edits` 数组与顶层摊开同时出现时两块都在(不静默丢一半)", async () => {
    const dir = workspace(source);
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "const a = 1;", newText: "const a = 42;" }],
      oldText: "const b = 2;",
      newText: "const b = 3;",
    });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe(editedEcho(2, "const a = 42;\nconst b = 3;\n"));
    expect(readScript(dir)).toBe("const a = 42;\nconst b = 3;\n");
  });
});

describe("edit:纯删段(`newText` 是空串)", () => {
  /** 497 行的样子:一段完整的多行块夹在别的内容之间,删掉它只该少那几行。 */
  const source = [
    "function loop(): void {",
    "  const keepBefore = 1;",
    "  // 这一段整块不要了",
    "  const dead1 = 2;",
    "  const dead2 = 3;",
    "  // 上面那一段整块不要了",
    "  const keepAfter = 4;",
    "}",
    "",
  ].join("\n");

  it("一块空 newText 删掉那一段,文件其余字节一个不动", async () => {
    const dir = workspace(source);
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [
        {
          oldText:
            "  // 这一段整块不要了\n  const dead1 = 2;\n  const dead2 = 3;\n  // 上面那一段整块不要了\n",
          newText: "",
        },
      ],
    });

    const expected = [
      "function loop(): void {",
      "  const keepBefore = 1;",
      "  const keepAfter = 4;",
      "}",
      "",
    ].join("\n");
    expect(outcome.isError).toBeUndefined();
    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toBe(expected);
    // 「其余字节一个不动」不是巧合:替换区间落在原文上,没被覆盖的字节原样留着。
    expect(readScript(dir)).toContain("  const keepBefore = 1;\n");
    expect(readScript(dir)).toContain("  const keepAfter = 4;\n");
    expect(outcome.stdout).toBe(editedEcho(1, expected));
  });

  it("删段与改行可以同一次调用:两块里一块空 newText、一块非空", async () => {
    const dir = workspace(source);
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [
        { oldText: "  const dead1 = 2;\n  const dead2 = 3;\n", newText: "" },
        { oldText: "  const keepAfter = 4;", newText: "  const keepAfter = 5;" },
      ],
    });

    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toBe(
      [
        "function loop(): void {",
        "  const keepBefore = 1;",
        "  // 这一段整块不要了",
        "  // 上面那一段整块不要了",
        "  const keepAfter = 5;",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("`oldText` 仍是空串时照旧拒:空 oldText 无从定位(与 newText 可以为空不是同一件事)", async () => {
    const dir = workspace(source);
    const before = readFileSync(scriptPath(dir));
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "", newText: "x" }],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("oldText 是空串");
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
  });
});

describe("edit:归一失败是可读的失败,不是抛", () => {
  it("`edits` 是数字", async () => {
    const dir = workspace("const a = 1;\n");
    const before = readFileSync(scriptPath(dir));
    const outcome = await editScript({ workspaceDir: dir, edits: 42 });

    expect(outcome.isError).toBe(true);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toContain("edit:");
    expect(outcome.stderr).toContain("42");
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
  });

  it("数组项缺 `newText`(点名第几块)", async () => {
    const dir = workspace("const a = 1;\n");
    const before = readFileSync(scriptPath(dir));
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "const a = 1;" }, { oldText: "a", newText: "b" }],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("第 1 块");
    expect(outcome.stderr).toContain("newText");
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
  });

  it("解析不了的 JSON 字符串", async () => {
    const dir = workspace("const a = 1;\n");
    const outcome = await editScript({ workspaceDir: dir, edits: "[{oldText: nope" });

    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("JSON 字符串");
  });

  it("块上多余键被点名:与声明面的 `additionalProperties: false` 同一口径", async () => {
    // 曾经这里写的是「多余键不影响落盘」,而工具声明里那块写的是 `additionalProperties: false`——
    // 同一个事实两个家,而模型只能看见回显。以声明面为准:多余键回一句可读的失败。
    const dir = workspace("ab\n");
    const before = readFileSync(scriptPath(dir));
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "a", newText: "X", extra: 1 }],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("第 1 块");
    expect(outcome.stderr).toContain("多余");
    expect(outcome.stderr).toContain("extra");
    // 零改写:全命中才落盘。
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
  });
});

describe("两次连续调用看到的是同一份文件", () => {
  it("第 2 次 `edit` 匹配到的就是第 1 次写下的字节", async () => {
    const dir = workspace();
    const written = "const a = 1;\nconst b = 2;\n";
    const first = await writeScript({ workspaceDir: dir, content: written });
    expect(first.exitCode).toBe(0);

    const changed = "const a = 1;\nconst b = 3;\n";
    const second = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "const b = 2;", newText: "const b = 3;" }],
    });
    expect(second.exitCode).toBe(0);
    expect(readScript(dir)).toBe(changed);

    // 加一步反向校验:`oldText` 用第 1 次写下、第 2 次已改掉的那一段,必须 `not found`。
    const third = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "const b = 2;", newText: "const b = 4;" }],
    });
    expect(third.isError).toBe(true);
    expect(third.stderr).toContain("block 1: not found");
    expect(readScript(dir)).toBe(changed);
  });
});

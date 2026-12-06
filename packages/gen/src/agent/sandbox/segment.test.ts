/**
 * 分段回显的判据:**一条命令串里哪一处失败,模型读得到**。
 *
 * 被测对象是 `argv.ts` 的 `stepPrelude` + `segmentWrapper`——它们与 `bwrapArgv` 交付的
 * `bash -c <prelude> /bin/bash <wrapper> <command>` 逐字同一条形状(见 `argv.test.ts` 的
 * 「命令原文走位置参数」那条)。这里按同一条形状起一次真 `bash`,读它的两路输出:不 import
 * 内部函数、不猜实现,只认模型会看到的字节。
 *
 * ── 为什么这里不要 bwrap ──
 *
 * 隔离(命名空间、挂载、网络)不是本文件的问题,它由 `verify:kernel` 那一侧验。这里要的是
 * **shell 语义**:heredoc 不被拆、`for` 整块跑完、`a; b` 里 `a` 的失败不被 `b` 洗白。
 * 这三件事只在真 bash 下成立,而真 bash 常跑链上就有——所以它进 `unit`,与 `verify:kernel`
 * 的真进程隔离分开(两种处方不该混成一条红)。
 *
 * ── 额度用宽松值 ──
 *
 * 生产取值是 `STEP_LIMITS`(进程数 256)。一条单元测试跑在已经有一百多个进程的宿主上,
 * `ulimit -u 256` 会把**宿主**的进程数算进去,于是「限额生效」与「这台机器恰好忙」同形。
 * 这里换一个宽松值,让被测的是回显而不是宿主负载;真正的 256 由 `argv.test.ts` 逐字断言。
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  SEGMENT_COMMAND_CHARS,
  SEGMENT_REPORT_LIMIT,
  SEGMENT_REPORT_PREFIX,
  STEP_LIMITS,
  segmentWrapper,
  stepPrelude,
} from "./argv.js";

/** 测试用的宽松额度(理由见文件头注)。 */
const TEST_LIMITS = { ...STEP_LIMITS, processes: 4_096 } as const;

/** 一个临时工作目录:`sed -i` / 重定向 / `grep` 都需要真文件。 */
const scratch = mkdtempSync(join(tmpdir(), "modelwar-segment-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Ran = { readonly stdout: string; readonly stderr: string; readonly status: number };

/**
 * 按 `bwrapArgv` 交付的那条形状真跑一次:`bash -c <prelude> /bin/bash <wrapper> <command>`。
 *
 * 不改任何一段文本——测的就是交付出去的那份。`cwd` 落在临时目录,于是命令里的相对路径
 * 不往仓库里写东西。
 */
const runStepShell = (command: string): Ran => {
  const executed = spawnSync(
    "/bin/bash",
    ["-c", stepPrelude(TEST_LIMITS), "/bin/bash", segmentWrapper(), command],
    { encoding: "utf8", cwd: scratch },
  );
  return { stdout: executed.stdout, stderr: executed.stderr, status: executed.status ?? -1 };
};

/** 分段行的那些行(前缀是唯一判据,不按位置猜)。 */
const segmentLines = (ran: Ran): readonly string[] =>
  ran.stderr
    .split("\n")
    .filter((line) => line.startsWith(SEGMENT_REPORT_PREFIX))
    .map((line) => line.trim());

describe("复合命令的分段回显", () => {
  it("`a; b` 里 a 失败、b 成功:整串退出码被洗白成 0,但回显照样点名 a", () => {
    // 这是主诉之一:整串 0 看着像全成,而前一段其实失败了。
    const ran = runStepShell("false; echo 后段照跑");
    expect(ran.status).toBe(0);
    expect(ran.stdout).toContain("后段照跑");
    const lines = segmentLines(ran);
    expect(lines[0]).toContain("第 1 处失败");
    expect(lines[0]).toContain("(false)");
    expect(lines[0]).toContain("退 1");
    // 退出码与分段对不上这件事,要有一句话说清(不然模型又要靠猜)。
    expect(lines.join("\n")).toContain("整串退出码 0");
  });

  it("`a; b` 里两段都失败:两处都点名(不是只报最后一处)", () => {
    // 「只取最后一条」的旧口径在这里丢掉前一处。分段的全部意义就是它丢不掉。
    const ran = runStepShell("grep -q 针 a.txt; grep -q 针 b.txt");
    expect(ran.status).toBe(2);
    const lines = segmentLines(ran);
    expect(lines.slice(0, 2)).toEqual([
      expect.stringContaining("(grep -q 针 a.txt)"),
      expect.stringContaining("(grep -q 针 b.txt)"),
    ]);
  });

  it("`sed … && grep 没命中`:整串 1,回显点名的是尾链 grep,不是前面那次重写", () => {
    // 这是另一个主诉:R13/R14 那类「重写明明成了,却看起来整串挂了」。
    writeFileSync(join(scratch, "note.txt"), "x\n");
    const ran = runStepShell("sed -i 's/x/y/' note.txt && grep -n zzz note.txt");
    expect(ran.status).toBe(1);
    const lines = segmentLines(ran);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("(grep -n zzz note.txt)");
    // 前一段(`sed`)没有出现在失败名单里:它成了。
    expect(lines[0]).not.toContain("sed");
  });

  it("heredoc 与 for 整块跑完:不进分段名单,退出码单独一个", () => {
    // 「不拆进程、不重跑」的判据落在这里:heredoc 的正文里就算写着 `false`,它也只是**文本**。
    const heredoc = runStepShell(
      'cat > out.txt <<"EOF"\nfalse\ngrep -q needle\nEOF\nwc -l < out.txt',
    );
    expect(heredoc.status).toBe(0);
    expect(heredoc.stdout.trim()).toBe("2");
    expect(segmentLines(heredoc)).toEqual([]);

    // `for` 的每一轮都跑完(两行都在),循环体里没有失败就不该有分段行。
    const loop = runStepShell('for i in 1 2 3; do\n  echo "round $i"\ndone');
    expect(loop.status).toBe(0);
    expect(loop.stdout.trim().split("\n")).toEqual(["round 1", "round 2", "round 3"]);
    expect(segmentLines(loop)).toEqual([]);
  });

  it("全绿一个字节都不加:stderr 与没有埋点时逐字相同", () => {
    // 分段回显只在有非零时出现。它一旦无条件打一行,每一步的 stderr 都会多一笔,
    // 而 stderr 是 4 KiB 上限的键(诊断在头部,那行会把它挤下去)。
    const ran = runStepShell("echo hi; echo bye");
    expect(ran.status).toBe(0);
    expect(ran.stderr).toBe("");
  });

  it("模型自己的 `2>/dev/null` 静音不掉分段行(fd 3 的副本)", () => {
    writeFileSync(join(scratch, "readme.md"), "一份没有那根针的文件\n");
    const ran = runStepShell("grep -q 不存在的针 readme.md 2>/dev/null");
    expect(ran.status).toBe(1);
    // grep 自己的诊断被重定向丢了,而「哪一处失败」还在。
    expect(ran.stderr).not.toContain("grep: ");
    expect(segmentLines(ran)[0]).toContain("(grep -q 不存在的针 readme.md");
  });

  it("节流:超过 SEGMENT_REPORT_LIMIT 处失败时单列前几处,其余折成一行计数", () => {
    const rounds = SEGMENT_REPORT_LIMIT + 3;
    const ran = runStepShell(`for i in $(seq 1 ${String(rounds)}); do false; done; echo done`);
    expect(ran.status).toBe(0);
    const lines = segmentLines(ran);
    const listed = lines.filter((line) => line.includes("处失败 ("));
    expect(listed).toHaveLength(SEGMENT_REPORT_LIMIT);
    expect(lines.join("\n")).toContain(`另有 3 处退非零未列出`);
  });

  it("一处失败的原文超过 SEGMENT_COMMAND_CHARS 时截断,回显不随命令长度膨胀", () => {
    const long = "x".repeat(SEGMENT_COMMAND_CHARS * 2);
    const ran = runStepShell(`nosuch-command ${long}`);
    // command-not-found 是 127,那一处照样被点名。
    const line = segmentLines(ran)[0] ?? "";
    expect(line).toContain("退 127");
    expect(line).toContain("…");
    expect(line.length).toBeLessThan(SEGMENT_COMMAND_CHARS * 2);
  });

  it("`&&` 短路失败:整串非零,汇总说清「没有哪一处自己失败」——这是结论,不是缺陷", () => {
    // bash 的 ERR 在 `&&` 的非末位命令上不触发(这是 shell 的定义,不是我们漏报)。
    // 要让前段也被点名,唯一的路是 DEBUG trap 逐条命令观测,那等于在这里重建一份「哪一段算独立
    // 命令」的判据——第二个切分口径,票 16 已明确否掉。所以留在这里的是**结论**:
    // 沿用 bash 语义,少报这一种,由末尾那句汇总说清,模型侧的处方写在 `prompts/agent.md`。
    const ran = runStepShell("false && echo 不会跑到");
    expect(ran.status).toBe(1);
    expect(segmentLines(ran).join("\n")).toContain("没有哪一处自己失败");
    // 反面对照:同一件事写成 `a; b` 就会被如实点名——所以这不是「前段失败永远看不见」。
    const sequenced = runStepShell("false; echo 会跑到");
    expect(segmentLines(sequenced).join("\n")).toContain("第 1 处失败");
  });
});

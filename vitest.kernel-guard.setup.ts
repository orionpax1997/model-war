/**
 * 常跑链(unit / property)的**内核探针**:把 `bwrap` 换成一个会拒绝的执行体。
 *
 * ── 这条判据要钉的是什么 ──
 *
 * 「常跑链上没有任何用例会执行真 preflight / 真 bwrap」——它不是一句纪律,而是一条**环境事实**:
 * `fast.yml` 不装 bubblewrap,本机装了。所以「本机能跑绿的线上会红」这件事只有在没装 bwrap 的
 * 机器上才显形,而那种红与「提交内容有问题」是同一条红(两种处方混成一种,`verify:kernel` 拆
 * 出去的理由正是这个)。反过来,本机装了 bwrap 时,一条忘了注入替身的用例会**安静地**跑真沙箱
 * ——它绿得刚好把问题盖住。
 *
 * 这里把那个「本机装没装」的自由度去掉:快链上 `PATH` 里的 `bwrap` 永远是这个探针,于是
 *
 * - 忘了注入替身的用例在**任何机器上**都红,而且红得指名(探针的 stderr 会经由
 *   `preflightFailureMessage` / `runStep` 的报错原样带出来);
 * - 装上替身(`packages/gen/src/agent/sandbox.fixture.ts` 换掉 `sandbox.run` / `preflight`)的
 *   用例不受影响——它们根本不到 `PATH` 这一层。
 *
 * ── 为什么用 PATH 而不是打补丁 `sandbox` 对象 ──
 *
 * 同一个包有两个模块实例:`packages/gen` 自己的测试 import `src/`,而 `apps/cli` 的测试 import
 * `@model-war/gen`(`dist/`)。给其中任何一个打补丁都盖不住另一个,而且那种补丁得先能拿到那个
 * 对象——生产 barrel 不导出它(那是对的)。`spawn("bwrap")` 走 PATH,两个实例都绕不过去。
 *
 * ── 判据自己有人看着 ──
 *
 * `packages/tools/src/vitest/kernel-guard.test.ts` 断言:快链上 `bwrap` 解析到的确实是这个探针
 * (`MW_KERNEL_GUARD_DIR` 就是它所在的目录)。接线被删掉时那条用例当场红——不靠这里的注释。
 *
 * ── 为什么目录里带 pid,而不是一个固定名字 ──
 *
 * 早先是一个固定路径(`<tmpdir>/model-war-kernel-guard`),理由是"重写是幂等的、不必留一地"。
 * 那个理由只对**串行**成立。`check` 的逐文件探针同时开 4 路,每路自己还有 worker,于是同一份
 * 文件被多个进程同时 `writeFileSync` + `spawn`:命中的是 `ETXTBSY: text file is busy`,一条
 * 看起来像"沙箱坏了"的红,而重跑就绿。
 *
 * 按 pid 分开之后,每个进程写自己的那份,互不相干。留下的问题是 `/tmp` 会攒目录:一个也不收
 * 就成了垃圾,而"用 mkdtemp 也一样"并不成立——mkdtemp 的目录同样是没人收的。
 *
 * 所以收两手:进程退出时删自己的那份;启动时扫掉 pid 已经不在的那些(被 kill -9 的那次进程
 * 来不及删)。两条都在这里,因为"这个目录归谁、什么时候消失"只有本文件知道。
 */

import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 探针目录的环境变量:判据从这里取「快链上的 bwrap 应该解析到哪儿」。 */
export const KERNEL_GUARD_ENV = "MW_KERNEL_GUARD_DIR";

/**
 * 探针拒绝时的那句话。它会经由 preflight / 执行器原样带进测试失败信息里。
 *
 * 刻意写成**一行字面量**:判据(`kernel-guard.test.ts`)拿它跟自己被 spawn 出来的 stderr 逐字比对,
 * 拆成几段拼接就会让那条比对失效。
 */
export const KERNEL_GUARD_MESSAGE =
  "kernel-guard:常跑链(unit / property)上不许起真 bwrap——要跑沙箱的用例必须换上替身(packages/gen/src/agent/sandbox.fixture.ts 的 withHostBash / withRealBash),真隔离由 `pnpm run verify:kernel` 验。";

/**
 * 进程私有的探针目录。`process.pid` 而不是随机后缀:同一进程内的多个测试文件**必须**看到同一个
 * 路径(断言按 `MW_KERNEL_GUARD_DIR` 比对),不同进程之间**必须**不同。
 */
const DIR_PREFIX = "model-war-kernel-guard-";
const guardDir = join(tmpdir(), `${DIR_PREFIX}${String(process.pid)}`);
const guardBinary = join(guardDir, "bwrap");

/**
 * 扫掉上次没来得及收的目录。判据是 `kill(pid, 0)`:它只探活、不发信号。
 *
 * 不认识的名字一律不动——`/tmp` 是共用的,按前缀猜着删别人东西是比留垃圾更坏的一件事。
 */
const sweepStale = (): void => {
  let entries: readonly string[];
  try {
    entries = readdirSync(tmpdir());
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(DIR_PREFIX)) continue;
    const pid = Number(name.slice(DIR_PREFIX.length));
    if (!Number.isInteger(pid) || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
      continue; // 那个进程还活着:它是它的,不是垃圾。
    } catch {
      // 探活失败 = 进程不在了(ESRCH)或没权限(EPERM)。没权限时它是别人用户的,删不掉也不用删。
      try {
        rmSync(join(tmpdir(), name), { recursive: true, force: true });
      } catch {
        // 尽力而为:收不掉就留着,它不影响任何判据。
      }
    }
  }
};

sweepStale();
// 退出时收自己的那份。`exit` 里只能同步做事,`rmSync` 正是同步的。
process.once("exit", () => rmSync(guardDir, { recursive: true, force: true }));

mkdirSync(guardDir, { recursive: true });
// `sh` 而不是 node:`spawn("bwrap")` 就走 PATH 解析,脚本越薄越好,出错信息也越直。
writeFileSync(guardBinary, `#!/bin/sh\necho '${KERNEL_GUARD_MESSAGE}' >&2\nexit 1\n`, "utf8");
chmodSync(guardBinary, 0o755);

process.env[KERNEL_GUARD_ENV] = guardDir;
// 前置而不是追加:即使宿主装了真 bwrap,PATH 解析先命中这里。
process.env.PATH = `${guardDir}:${process.env.PATH ?? ""}`;

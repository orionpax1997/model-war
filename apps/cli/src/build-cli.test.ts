/**
 * `build-cli.ts`:构建的最后一步——把 `dist/index.js` 打成单文件 `modelwar.mjs` 并加可执行位。
 *
 * 这条用例**真跑那个脚本**。理由很直接:它是 `pnpm run build` 的最后一步,`tsc` 只能证明它
 * 编得过,而「编得过」与「打出来的产物跑得起来」是两件事——曾经的情况正是构建绿、产物一跑
 * `ERR_MODULE_NOT_FOUND`(external 依赖按产物的 `node_modules` 链解析,落点或清单错了
 * 要到运行期才炸)。
 *
 * 不做的事:不比对产物字节(esbuild 版本差一版就全变)。只验证三件会真出事的事:
 * 脚本退出 0、产物带可执行位、真能跑起 `--version`。
 */

import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const appsCliDir = fileURLToPath(new URL("..", import.meta.url));

/**
 * 脚本写死的落点是 `dist/modelwar.mjs`(它就是 `pnpm run build` 的最后一步,落点由
 * `package.json` 的 `bin` 决定)。所以在仓库自己的 `dist/` 上真跑一次,跑完把产物删掉——
 * 留着也行(它本来就是构建产物),但删掉更干净:这条用例不该改变工作区的构建状态。
 */
const outfile = join(appsCliDir, "dist/modelwar.mjs");

it("构建脚本真跑一次:退出 0,且产物能**直接**执行(--version 不经 node 前缀)", () => {
  // 先删掉上一次构建留下的产物:留着它,下面那条「直接执行」会读到旧文件的权限而假绿。
  rmSync(outfile, { force: true });
  const built = spawnSync(process.execPath, [join(appsCliDir, "dist/build-cli.js")], {
    cwd: appsCliDir,
    encoding: "utf8",
  });
  expect(built.status, built.stderr).toBe(0);

  // 判据是**直接执行**,不是权限字节:esbuild 写出的文件本来就带执行位(实测 umask 0002 下是
  // 775),所以「有执行位」永远成立、证明不了脚本做了什么。真正让 `bin` 能用的是入口的
  // shebang 被保留下来 + 文件可执行——前者坏了,直接执行会报 Exec format error。
  const version = spawnSync(outfile, ["--version"], { cwd: appsCliDir, encoding: "utf8" });
  expect(version.status, version.stderr).toBe(0);
  expect(version.stdout).toContain("modelwar");
});

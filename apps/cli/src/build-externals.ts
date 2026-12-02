/**
 * 打 CLI 单文件产物时要**留成运行时 require** 的依赖,以及测试夹具的临时根。
 *
 * ── 为什么需要这张清单 ──
 *
 * CLI 产物是一个 esbuild bundle(`pnpm run build` 与四个测试夹具各打一份)。凡带原生绑定
 * (`.node`)或按平台分包(可选依赖)的包都不能被内联:esbuild 没有 `.node` 的 loader,
 * 直接内联会在**构建期**报 `No loader is configured for ".node" files`。
 *
 * 于是同一份 externals 出现在五处,而它们一旦分叉,症状是「`pnpm run build` 绿、
 * 某条用例红」——看不出是清单不同步。这里给它一个家,五处都读它。
 */

import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `@napi-rs/canvas`:`@model-war/watch` 的绘图后端。绑在 `@napi-rs/canvas-<平台>` 上,
 * pnpm 按平台只装一份,内联不进去。它的调用只发生在 `modelwar render` 里(`load` 是动态 import),
 * 所以其余子命令的进程根本不会碰到它。
 */
export const CLI_BUILD_EXTERNALS: readonly string[] = ["@napi-rs/canvas"];

/** `apps/cli` 目录。本文件在 `apps/cli/src/` 下,上一层即是。 */
const APPS_CLI_DIR = fileURLToPath(new URL("..", import.meta.url));

/**
 * 测试夹具的临时根。**必须在** `apps/cli/node_modules/.cache` 之下:
 *
 * 打出来的 bundle 把 `CLI_BUILD_EXTERNALS` 留成运行时 `require`,解析从产物所在目录往上走
 * `node_modules` 链。放在 `tmpdir()` 下时那条链上什么都没有,症状是「构建成功、跑起来找不到包」
 * ——而报错只说找不到包,看不出是夹具放错了地方。
 */
export const CLI_TEST_CACHE_ROOT = join(APPS_CLI_DIR, "node_modules/.cache");

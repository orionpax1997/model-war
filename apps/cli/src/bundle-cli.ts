/**
 * 打 CLI 单文件产物(`pnpm run build` 与四处测试夹具共用)。
 *
 * ── 为什么 externals 与落点都在这里 ──
 *
 * CLI 产物是把 `apps/cli/dist/index.js` 连同各工作区包一起内联成一份 `modelwar.mjs`。
 * 有两处**必须**保持一致,而它们各有一次踩坑记录:
 *
 * 1. **哪些包不能内联**(`CLI_BUILD_EXTERNALS`)。带原生绑定(`.node`)或按平台分包的包,
 *    esbuild 没有对应的 loader,内联会在**构建期**报 `No loader is configured for ".node"`。
 * 2. **产物落在哪里**。留成 external 的包要按**相对产物的 `node_modules` 链**解析。
 *    落在 `tmpdir()` 下的产物往上走什么都没有,症状是「构建成功、跑起来找不到包」——
 *    而报错只说找不到包,看不出是落点错了。
 *
 * 这两条都不该让每个夹具各写一遍:清单分叉的症状是「`pnpm run build` 绿、某条用例红」。
 */

import { build } from "esbuild";

import { CLI_BUILD_EXTERNALS } from "./build-externals.js";

/**
 * 把 `entry` 打成一份单文件 ESM 产物到 `outfile`。
 *
 * 调用方只负责给入口与落点;打包姿势(平台 / 格式 / 目标 / externals)在这里统一,
 * 免得六份 `build({...})` 各调各的。
 */
export const bundleCli = async (entry: string, outfile: string): Promise<void> => {
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    outfile,
    external: [...CLI_BUILD_EXTERNALS],
  });
};

/**
 * `pnpm run build` 的最后一步:`tsc -b` 之后把 `dist/index.js` 打成单文件 `modelwar.mjs`。
 *
 * 打包姿势与 externals 清单归 `bundle-cli.ts`(测试夹具读的是同一份,理由见那个文件头)。
 * 这里只做两件本步骤私有的事:指出入口与落点、给产物加可执行位。
 */

import { chmodSync } from "node:fs";

import { bundleCli } from "./bundle-cli.js";

const OUTFILE = "dist/modelwar.mjs";

await bundleCli("dist/index.js", OUTFILE);
chmodSync(OUTFILE, 0o755);

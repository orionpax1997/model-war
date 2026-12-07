/**
 * 转发层：决胜顺序的真源搬到了 `@model-war/schema`（`selection-order.ts`）。
 *
 * 搬家的理由：**生成侧也要用同一条顺序**。`packages/gen` 不得依赖 `packages/runner`
 * （分包方向门禁），而 agent 形态冻结哪一份候选（`pipeline.ts` 的末位选择）必须与选拔复算
 * 同一条判据，否则写出来的档和读它的复算会各按一套算法选胜者。两个包都依赖 schema，
 * 所以家落在 schema。
 *
 * 这个文件只为保住 `@model-war/runner` 的公共导出面（`index.ts` 的 `export *`）而存在，
 * 不含任何逻辑。
 */

export {
  compareSelectionCandidates,
  selectionReasonOf,
  type SelectionOrdering,
  type SelectionStageReason,
} from "@model-war/schema";

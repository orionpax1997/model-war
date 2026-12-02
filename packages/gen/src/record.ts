/**
 * 一个内部小工具:`unknown` → 「键值对映射」的收窄判据。
 *
 * `config.ts`(解析 `models.yaml` 的 YAML)与 `http/endpoints.ts`(解析端点返回的 JSON)
 * 都在拿外部输入时用同一个判据收窄成 `Record`——两处各写一份逐字相同的实现,改了其中一处
 * 就与另一处漂移。抽到这里,是「每个事实只有一个家」在包内的最小落地。
 *
 * 同一条判据的读者还有三处,它们判的是**模型的参数面**(JSON 解析出来之后的那一层):
 * `agent/action.ts`(动作层的形状判据)、`agent/host/dispatcher.ts`(执行侧解析
 * `argumentsJson`)、`agent/host/file-service.ts`(块形状)。三处各自写过一份逐字相同的
 * `isObject`,于是「什么算对象」这个事实有四个家——一并收到这里。
 *
 * 收 `unknown`(不拒 `undefined` / `null` / 数组),由调用方按需再判具体形状:这一层只回答
 * 「它是不是一个键值对映射」,不回答「它是不是一份合法的工具参数」。
 *
 * 它只是内部工具,不进包的公开面(`index.ts`),也不属于任何域模块。
 */

/** `typeof value === "object" && value !== null && !Array.isArray(value)` 的命名判据。 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

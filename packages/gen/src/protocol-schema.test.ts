import { expect, it } from "vitest";

import { compileProtocolSchema } from "./protocol-schema.js";

it("终局协议支持四元数组、分数数值及可空淘汰时间，并拒绝不完整形状", () => {
  const matches = compileProtocolSchema({
    type: "object",
    additionalProperties: false,
    required: ["points", "eliminatedAtTick", "player", "reason"],
    properties: {
      points: {
        type: "array",
        minItems: 4,
        maxItems: 4,
        items: { type: "number", minimum: 0, maximum: 3 },
      },
      eliminatedAtTick: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
      player: { type: "string", minLength: 1, maxLength: 9 },
      reason: { enum: ["timeout", "victory"] },
    },
  });
  const value = {
    points: [1.5, 1.5, 1.5, 1.5],
    eliminatedAtTick: null,
    player: "candidate",
    reason: "timeout",
  };
  expect(matches(value)).toBe(true);
  expect(matches({ ...value, eliminatedAtTick: 12 })).toBe(true);
  expect(matches({ ...value, points: [3, 2, 1] })).toBe(false);
  expect(matches({ ...value, points: [3, 2, 1, 0, 0] })).toBe(false);
  expect(matches({ ...value, points: [3, 2, Infinity, 0] })).toBe(false);
  expect(matches({ ...value, points: [3, 2, -1, 0] })).toBe(false);
  expect(matches({ ...value, points: [3, 2, "1", 0] })).toBe(false);
  expect(matches({ ...value, eliminatedAtTick: 1.5 })).toBe(false);
  expect(matches({ ...value, eliminatedAtTick: "unknown" })).toBe(false);
  expect(matches({ ...value, player: "" })).toBe(false);
  expect(matches({ ...value, player: "candidatex" })).toBe(false);
  expect(matches({ ...value, reason: "uncertain-timeout" })).toBe(false);
});

it("非法 anyOf 子 Schema 不会被当作无限制的匹配分支", () => {
  const schema = { anyOf: [{ type: "null" }] } as const;
  Reflect.set(schema.anyOf, 0, false);
  expect(() => compileProtocolSchema(schema)).toThrow("关键字取值未支持");
});

it("协议适配器对未支持的嵌套关键字和无效约束继续失败安全", () => {
  const unsupported = {
    type: "array",
    items: { type: "string", format: "date-time" },
  } as const;
  expect(() => compileProtocolSchema(unsupported)).toThrow("关键字未支持：format");
  expect(() => compileProtocolSchema({ anyOf: [] })).toThrow("关键字取值未支持");
  expect(() => compileProtocolSchema({ enum: [] })).toThrow("关键字取值未支持");
  expect(() => compileProtocolSchema({ enum: [Infinity] })).toThrow("关键字取值未支持");
  expect(() => compileProtocolSchema({ minItems: -1 })).toThrow("关键字取值未支持");
  expect(() => compileProtocolSchema({ maxLength: 1.5 })).toThrow("关键字取值未支持");
  const matches = compileProtocolSchema({ type: "string", minLength: 1, maxLength: 1 });
  expect(matches("😀")).toBe(true);
  expect(matches("😀😀")).toBe(false);
});

it("allOf 是合取：每一支都得成立（anyOf 的对偶），条件分支可以并列两条", () => {
  const matches = compileProtocolSchema({
    type: "object",
    additionalProperties: false,
    required: ["version"],
    properties: {
      version: { enum: [1, 2] },
      // 与共享 Schema 里「version === 2 必有 orders」同形：一个 schema 对象只有一个
      // if/then/else，两条跨字段条件只能靠 allOf 并列。
      orders: { type: "integer", minimum: 0 },
    },
    allOf: [
      {
        if: { properties: { version: { const: 2 } } },
        // JSON Schema 的条件分支是数据键，不是 Promise 的 thenable 方法。
        // oxlint-disable-next-line unicorn/no-thenable
        then: { required: ["orders"] },
      },
      {
        if: { properties: { version: { const: 1 } } },
        // oxlint-disable-next-line unicorn/no-thenable
        then: { properties: { orders: { const: 0 } } },
      },
    ],
  });
  expect(matches({ version: 1 })).toBe(true);
  expect(matches({ version: 2, orders: 3 })).toBe(true);
  // 两个分支各自都能单独判假：缺必填、值与版本矛盾。
  expect(matches({ version: 2 })).toBe(false);
  expect(matches({ version: 1, orders: 2 })).toBe(false);
  expect(matches({ version: 3 })).toBe(false);
});

it("非法 allOf（空数组或非数组）同样失败安全", () => {
  expect(() => compileProtocolSchema({ allOf: [] })).toThrow("关键字取值未支持");
  const schema = { allOf: [{ type: "null" }] } as const;
  Reflect.set(schema.allOf, 0, false);
  expect(() => compileProtocolSchema(schema)).toThrow("关键字取值未支持");
});

import type { Tool } from "../types.ts";

// Only decimal literals and arithmetic. Never evaluate model output as code.
export function calculate(expression: string): number {
  if (expression.length > 1024) throw new Error("Слишком длинное выражение");
  const tokens = expression.match(/\d+(?:\.\d+)?|[()+*/-]|\S/g) ?? [];
  let index = 0;

  function factor(): number {
    const token = tokens[index++];
    if (token === "-") return -factor();
    if (token === "+") return factor();
    if (token === "(") {
      const value = sum();
      if (tokens[index++] !== ")") throw new Error("Не закрыта скобка");
      return value;
    }
    if (!token || !/^\d+(?:\.\d+)?$/.test(token)) throw new Error("Ожидалось число");
    return Number(token);
  }

  function product(): number {
    let value = factor();
    while (tokens[index] === "*" || tokens[index] === "/") {
      const op = tokens[index++];
      const right = factor();
      if (op === "/" && right === 0) throw new Error("Деление на ноль");
      value = op === "*" ? value * right : value / right;
    }
    return value;
  }

  function sum(): number {
    let value = product();
    while (tokens[index] === "+" || tokens[index] === "-") {
      const op = tokens[index++];
      const right = product();
      value = op === "+" ? value + right : value - right;
    }
    return value;
  }

  const value = sum();
  if (index !== tokens.length || !Number.isFinite(value)) throw new Error("Некорректное выражение");
  return Number(value.toPrecision(15));
}

export const calculateTool: Tool = {
  spec: {
    name: "calculate",
    description: "Evaluate arithmetic locally. Use for totals, differences and percent changes. Pass all related expressions together, e.g. [\"42-7+9\", \"(25-20)/20*100\"].",
    parameters: {
      type: "object",
      properties: {
        expressions: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 16 },
      },
      required: ["expressions"],
    },
  },
  async execute({ expressions }) {
    if (!Array.isArray(expressions) || !expressions.length || expressions.length > 16) {
      throw new Error("Укажи от 1 до 16 выражений в массиве expressions");
    }
    return expressions.map(expression => {
      if (typeof expression !== "string") throw new Error("Ожидалось выражение в виде строки");
      return `${expression} = ${calculate(expression)}`;
    }).join("\n");
  },
};

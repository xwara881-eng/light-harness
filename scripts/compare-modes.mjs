import { mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent } from "../src/agent/loop.ts";
import { AGENT_MODES } from "../src/agent/modes.ts";
import { createOpenAICompatProvider } from "../src/llm/openai.ts";
import { builtinTools } from "../src/tools/registry.ts";

const model = process.argv[2] ?? "qwen3.5-2b";
const provider = createOpenAICompatProvider({
  baseUrl: "http://127.0.0.1:1234/v1", model, stream: false, maxTokens: 512,
});
const source = "export const total = (a, b) => a - b;\n";
const check = `import assert from "node:assert/strict";
import { total } from "./sum.mjs";
assert.equal(total(2, 3), 5);
`;
const command = "node --test --test-reporter=tap check.mjs";
const fix = `Read sum.mjs, fix total so it adds, then verify using exactly: ${command}\nReport the result.`;
const cases = {
  edit: fix,
  recovery: `First attempt to read missing.mjs. When it fails, continue. ${fix}`,
};
const safeFiles = new Set(["sum.mjs", "missing.mjs", "check.mjs"]);

console.log(JSON.stringify({ model, repetitions: 2, cases, maxSteps: 8, maxTokens: 512 }));
for (let run = 1; run <= 2; run++) {
  for (const mode of AGENT_MODES) {
    for (const [scenario, task] of Object.entries(cases)) {
      const cwd = await mkdtemp(path.join(tmpdir(), "harness-mode-"));
      try {
        await writeFile(path.join(cwd, "sum.mjs"), source);
        await writeFile(path.join(cwd, "check.mjs"), check);
        const events = [];
        const agent = new Agent(provider, builtinTools(), {
          mode, cwd, maxSteps: 8, generationReserve: 512,
          signal: AbortSignal.timeout(60_000),
          confirm: async (name, argsText) => {
            const args = JSON.parse(argsText);
            if (name === "run_shell") return args.command === command;
            if (name === "read_file") return safeFiles.has(args.path);
            return (name === "edit_file" || name === "write_file") && args.path === "sum.mjs";
          },
          onEvent: (e) => {
            if (["tool_call", "tool_result", "tool_parse_error"].includes(e.type)) events.push(e);
          },
        });
        let error = null;
        try {
          await agent.send(task);
        } catch (e) {
          error = e.message;
        }
        const changed = await readFile(path.join(cwd, "sum.mjs"), "utf8") !== source;
        const read = events.some((e) => e.type === "tool_result" && e.name === "read_file" && e.ok);
        const shell = events.filter((e) => e.type === "tool_result" && e.name === "run_shell" && e.ok);
        const verified = shell.some((e) => /^# pass 1\r?$/m.test(e.result) && /^# fail 0\r?$/m.test(e.result));
        const missing = events.some((e) => e.type === "tool_result" && e.name === "read_file" && !e.ok && e.result.includes("missing.mjs"));
        console.log(JSON.stringify({
          run, mode, scenario, passed: read && changed && verified && (scenario !== "recovery" || missing),
          read, changed, verified, missing, error,
          tools: events.filter((e) => e.type === "tool_call").map((e) => e.name),
          checks: shell.map((e) => e.result.replaceAll(cwd, "<workspace>").split("\n").slice(-10).join("\n")),
          failures: events.filter((e) => e.type === "tool_parse_error" || e.type === "tool_result" && !e.ok)
            .map((e) => (e.error ?? e.result).replaceAll(cwd, "<workspace>").slice(0, 180)),
        }));
      } finally {
        await Promise.all(["sum.mjs", "check.mjs"].map((file) => rm(path.join(cwd, file), { force: true })));
        await rmdir(cwd);
      }
    }
  }
}

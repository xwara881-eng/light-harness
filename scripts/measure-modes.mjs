import { AGENT_MODES, systemPromptForMode } from "../src/agent/modes.ts";
import { ROLE_OVERHEAD_TOKENS, TEMPLATE_BASE_TOKENS } from "../src/agent/context.ts";
import { estimateTokens } from "../src/agent/tokens.ts";
import { createOpenAICompatProvider } from "../src/llm/openai.ts";
import { builtinTools, toolSpecs } from "../src/tools/registry.ts";

const user = "Reply only OK.";
const specs = toolSpecs(builtinTools());
const baseUrl = "http://127.0.0.1:1234/v1";
const model = process.argv[3] ?? "qwen3.5-2b";
const live = process.argv[2] === "--live";
const provider = createOpenAICompatProvider({ baseUrl, model, stream: false, maxTokens: 16 });
const rows = [];

for (const mode of AGENT_MODES) {
  const system = systemPromptForMode(mode);
  const messages = [{ role: "system", content: system }, { role: "user", content: user }];
  const tools = specs.map((spec) => ({ type: "function", function: spec }));
  const estimate = estimateTokens(system) + estimateTokens(user) + estimateTokens(JSON.stringify(tools))
    + messages.length * ROLE_OVERHEAD_TOKENS + TEMPLATE_BASE_TOKENS;
  const row = { mode, estimate, promptTokens: null };
  if (live) {
    try {
      const response = await provider.chat(messages, specs, { signal: AbortSignal.timeout(90_000) });
      row.promptTokens = response.usage?.promptTokens ?? null;
    } catch (error) {
      row.error = error.message;
    }
  }
  rows.push(row);
  console.log(JSON.stringify(row));
}
console.log(JSON.stringify({ live, model: live ? model : null, user, includesUser: true, toolCount: specs.length }));
if (live && rows.some((row) => row.promptTokens === null)) process.exitCode = 1;

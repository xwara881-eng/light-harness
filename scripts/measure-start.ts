// Измерение стартового ввода: системный промпт + определения инструментов.
// "До" reconstructed: промпт без инструкции TOOL:-маркера (задача 2) и 4 инструмента (без web_search).
import { DEFAULT_SYSTEM_PROMPT } from "../src/agent/loop.ts";
import { builtinTools, toolSpecs } from "../src/tools/registry.ts";
import { estimateTokens } from "../src/agent/tokens.ts";
import { TEMPLATE_BASE_TOKENS } from "../src/agent/context.ts";

const tools = builtinTools();
const specsAfter = toolSpecs(tools);
const specsBefore = toolSpecs(
  tools.filter((t) => t.spec.name !== "web_search"),
);

// Промпт «до»: без предложения про TOOL:-маркер (добавлено в задаче 2).
const promptBefore = DEFAULT_SYSTEM_PROMPT.replace(
  "Call tools via the native tool_calls API; only if it is unavailable, put each call on its own line starting with TOOL: " +
    'like TOOL:{"name":"read_file","arguments":{"path":"a.txt"}}. ',
  "",
)
  .replace("Call tools via the native tool_calls API. ", "")
  .replace("Call tools via the native tool_calls API.", "");

const after =
  estimateTokens(DEFAULT_SYSTEM_PROMPT) +
  estimateTokens(JSON.stringify(specsAfter)) +
  TEMPLATE_BASE_TOKENS;
const before =
  estimateTokens(promptBefore) +
  estimateTokens(JSON.stringify(specsBefore)) +
  TEMPLATE_BASE_TOKENS;

console.log(
  `после:  промпт ${estimateTokens(DEFAULT_SYSTEM_PROMPT)} ток + ${specsAfter.length} инструментов → ${after} ток (оценка)`,
);
console.log(
  `до:     промпт ${estimateTokens(promptBefore)} ток + ${specsBefore.length} инструментов → ${before} ток (оценка)`,
);
console.log(`лимит:  1000 токенов — ${after <= 1000 ? "OK" : "ПРЕВЫШЕН"}`);
console.log(
  `размер spec JSON: после ${JSON.stringify(specsAfter).length} симв, до ${JSON.stringify(specsBefore).length} симв`,
);

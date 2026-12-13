// Живой замер стартового input: реальный prompt_tokens первого запроса
// (L25). Отправляет минимальное сообщение через lmstudio-провайдер и печатает
// usage.promptTokens из ответа сервера. Запуск: node scripts/measure-live-start.mjs
import { resolveProviderFromEnv } from "../src/llm/resolve.ts";
import { DEFAULT_SYSTEM_PROMPT } from "../src/agent/loop.ts";
import { builtinTools, toolSpecs } from "../src/tools/registry.ts";

const env = {
  HARNESS_PROVIDER: "lmstudio",
  HARNESS_BASE_URL: "http://127.0.0.1:1234/v1",
  HARNESS_MODEL: "qwen3.5-2b",
};
const resolved = await resolveProviderFromEnv(env);
const t0 = Date.now();
const { content: answer, usage } = await resolved.provider.chat(
  [
    { role: "system", content: DEFAULT_SYSTEM_PROMPT },
    { role: "user", content: "ok" },
  ],
  toolSpecs(builtinTools()),
);
const elapsed = Date.now() - t0;
console.log("ответ:", JSON.stringify(answer));
console.log("usage:", JSON.stringify(usage));
if (usage && usage.promptTokens !== undefined) {
  console.log(`реальный prompt_tokens первого запроса: ${usage.promptTokens}`);
} else {
  console.log("сервер не вернул prompt_tokens — замер недоступен");
}
process.exit(0);

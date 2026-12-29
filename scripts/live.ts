// Прогон против явно настроенного сервера. Веб-сценарий отчётный;
// остальные сценарии обязательны и проверяют наблюдаемые эффекты.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { freemem, tmpdir } from "node:os";
import { join } from "node:path";
import {
  Agent,
  DEFAULT_SYSTEM_PROMPT,
  type AgentEvent,
} from "../src/agent/loop.ts";
import {
  ROLE_OVERHEAD_TOKENS,
  TEMPLATE_BASE_TOKENS,
  serializeMessage,
  wireTool,
} from "../src/agent/context.ts";
import { listModels, resolveProviderFromEnv } from "../src/llm/resolve.ts";
import { serviceRoot } from "../src/llm/urls.ts";
import { builtinTools, toolSpecs } from "../src/tools/registry.ts";
import { parseToolArgs } from "../src/tools/parser.ts";
import type { ChatMessage, Provider } from "../src/types.ts";

function validPairs(history: ChatMessage[]) {
  let pending: string[] = [];
  for (const m of history) {
    if (m.role === "tool") {
      if (!m.tool_call_id || pending.shift() !== m.tool_call_id) return false;
    } else {
      if (pending.length) return false;
      pending = m.tool_calls?.map((c) => c.id) ?? [];
    }
  }
  return pending.length === 0;
}

async function main() {
  const env = { ...process.env };
  env.HARNESS_PROVIDER ||= "lmstudio";
  env.HARNESS_BASE_URL ||= "http://127.0.0.1:1234/v1";
  if (env.HARNESS_PROVIDER.toLowerCase() === "mock")
    throw new Error("Нужен реальный провайдер");
  const ids = await listModels(env.HARNESS_BASE_URL, env.HARNESS_API_KEY, {
    throwOnError: true,
  });
  if (!ids?.length) throw new Error("Сервер не вернул список моделей");
  env.HARNESS_MODEL ||= ids[0];
  const resolved = await resolveProviderFromEnv(env);
  if (resolved.kind === "lmstudio") {
    const response = await fetch(
      `${serviceRoot(env.HARNESS_BASE_URL)}/api/v1/models`,
      {
        signal: AbortSignal.timeout(5000),
        redirect: "error",
        headers: env.HARNESS_API_KEY
          ? { authorization: `Bearer ${env.HARNESS_API_KEY}` }
          : {},
      },
    );
    if (!response.ok)
      throw new Error(
        `LM Studio: HTTP ${response.status}, загрузка не проверена`,
      );
    const data = await response.json();
    const models = Array.isArray(data) ? data : data.models;
    const model = models?.find((m: any) =>
      [m.id, m.key].includes(env.HARNESS_MODEL),
    );
    if (
      !model ||
      (!(
        model.loaded ||
        model.state === "loaded" ||
        model.loaded_instances?.length
      ) &&
        !(model.size_bytes > 0 && model.size_bytes + 2 ** 30 < freemem()))
    ) {
      throw new Error(
        "LM Studio: модель не загружена, размер неизвестен или недостаточно памяти",
      );
    }
  }
  const tools = builtinTools();
  const counter = resolved.counter;
  const specs = JSON.stringify(toolSpecs(tools).map(wireTool));
  const cost = async (messages: ChatMessage[], signal?: AbortSignal) => {
    let n =
      (counter.templateTokens ?? TEMPLATE_BASE_TOKENS) +
      (await counter.count(specs, signal));
    for (const m of messages)
      n +=
        ROLE_OVERHEAD_TOKENS +
        (await counter.count(serializeMessage(m), signal));
    return n;
  };
  const start = [
    { role: "system", content: DEFAULT_SYSTEM_PROMPT },
    { role: "user", content: "проверка связи" },
  ] satisfies ChatMessage[];
  const startInput = {
    tokens: await cost(start),
    chars: start.map(serializeMessage).join("").length + specs.length,
    note: "оценка",
  };
  const started = Date.now();
  const scenarios: Array<{
    name: string;
    ok: boolean;
    checks: Array<{
      check: string;
      ok: boolean;
      detail?: string;
      soft?: boolean;
    }>;
    requests: number;
    promptTokens: number;
    completionTokens: number;
    elapsedMs: number;
  }> = [];
  const cwd = mkdtempSync(join(tmpdir(), "legacy-live-"));
  const follow =
    "Повтори оба точных маркера с именами файлов без новых вызовов инструментов.";
  const markers = ["big-one-marker", "big-two-marker"];
  const prompts = {
    write:
      "Создай notes.txt с точным текстом привет из живого теста, затем прочитай его через read_file.",
    edit: "Через edit_file замени привет на пока в notes.txt.",
    shell: "Вызови run_shell с точной командой echo live-ok.",
    web: "Вызови web_search с query llama.cpp.",
    compact:
      "Прочитай по очереди big1.txt и big2.txt через read_file, назови точные маркеры и соответствующие файлы в этом порядке.",
  };
  async function run(name: keyof typeof prompts) {
    const t0 = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 180_000);
    const checks: Array<{
      check: string;
      ok: boolean;
      detail?: string;
      soft?: boolean;
    }> = [];
    const check = (check: string, ok: boolean, detail?: string, soft = false) =>
      checks.push({ check, ok, detail, soft });
    const events: AgentEvent[] = [];
    let requests = 0,
      resumed = false,
      promptTokens = 0,
      completionTokens = 0;
    const provider: Provider = {
      ...resolved.provider,
      async chat(messages, specs, opts) {
        requests++;
        if (!validPairs(messages))
          throw new Error("Нарушен порядок пар tool-call");
        if (
          messages.at(-1)?.content === follow &&
          agent.compactionStats.droppedBlocks > 0
        )
          resumed = true;
        const r = await resolved.provider.chat(messages, specs, opts);
        promptTokens += r.usage?.promptTokens ?? 0;
        completionTokens += r.usage?.completionTokens ?? 0;
        return r;
      },
    };
    const agent = new Agent(provider, tools, {
      cwd,
      signal: controller.signal,
      maxSteps: 10,
      tokenCounter: counter,
      contextTokens: resolved.contextTokens,
      onEvent: (e) => events.push(e),
      confirm: async (tool, raw) => {
        const parsed = parseToolArgs(raw);
        if (!parsed.ok) return false;
        const args = parsed.args;
        switch (name) {
          case "shell":
            return tool === "run_shell" && args.command === "echo live-ok";
          case "web":
            return (
              tool === "web_search" && !args.url && args.query === "llama.cpp"
            );
          case "compact":
            return (
              tool === "read_file" &&
              ["big1.txt", "big2.txt"].includes(String(args.path))
            );
          default:
            return (
              args.path === "notes.txt" &&
              (tool === "read_file" || tool === `${name}_file`)
            );
        }
      },
    });
    const send = async (message: string) => {
      const answer = await agent.send(message);
      if (!answer.trim() || answer.startsWith("[harness]"))
        throw new Error(answer || "Пустой ответ");
      return answer;
    };
    try {
      if (name === "compact")
        agent.history.push(
          { role: "user", content: "Отвечай кратко." },
          {
            role: "assistant",
            content: "Понял. Сохраню краткий стиль ответа: только нужные факты, результат и минимальные пояснения. Не буду повторять общие вводные и не буду добавлять догадки.",
          },
        );
      const answer = await send(prompts[name]);
      const results = events
        .filter((e) => e.type === "tool_result")
        .filter((e) => e.ok);
      if (name === "write" || name === "edit") {
        const disk = readFileSync(join(cwd, "notes.txt"), "utf8").trim();
        const index = results.findIndex((r) => r.name === `${name}_file`);
        check(
          "Изменение файла",
          index >= 0 &&
            disk === `${name === "write" ? "привет" : "пока"} из живого теста`,
        );
        if (name === "write")
          check(
            "Чтение после записи",
            results
              .slice(index + 1)
              .some((r) => r.name === "read_file" && r.result.trim() === disk),
          );
      } else if (name === "shell")
        check(
          "Реальный вывод",
          results.some(
            (r) => r.name === "run_shell" && r.result.trim() === "live-ok",
          ),
        );
      else if (name === "web") {
        const result = events.find(
          (e) => e.type === "tool_result" && e.name === "web_search",
        );
        const found =
          !!result &&
          result.type === "tool_result" &&
          result.ok &&
          !!result.result;
        const detail =
          result?.type === "tool_result"
            ? result.result
            : "Сервер не вызвал web_search";
        check("Результат поиска", found, found ? undefined : detail, !found);
      } else {
        check(
          "Оба чтения по порядку",
          markers.every(
            (m, i) =>
              results[i]?.name === "read_file" &&
              results[i]?.result.includes(m),
          ),
        );
        // Окно на один токен меньше реального следующего запроса: старое
        // подтверждение можно удалить, не теряя ни одного маркера.
        const reserve = provider.maxTokens ?? 256;
        const next = await cost(
          [...agent.history, { role: "user", content: follow }],
          controller.signal,
        );
        agent.opts.generationReserve = reserve;
        agent.opts.contextTokens = Math.min(
          resolved.contextTokens ?? Infinity,
          next + reserve - 1,
        );
        const previous = events.length;
        const continuation = await send(follow);
        check(
          "Новый запрос после компактизации без повторных вызовов",
          resumed &&
            !events.slice(previous).some((e) => e.type === "tool_call"),
        );
        check(
          "Маркеры и файлы в обоих ответах",
          [answer, continuation].every(
            (text) =>
              markers.every(
                (m, i) => text.includes(m) && text.includes(`big${i + 1}.txt`),
              ) &&
              text.indexOf(markers[0]!) < text.indexOf(markers[1]!) &&
              text.indexOf("big1.txt") < text.indexOf("big2.txt"),
          ),
        );
      }
      check("История валидна", validPairs(agent.history));
    } catch (error) {
      check(error instanceof Error ? error.message : String(error), false);
    } finally {
      clearTimeout(timer);
    }
    const ok = checks.every((c) => c.ok || c.soft);
    scenarios.push({
      name,
      ok,
      checks,
      requests,
      promptTokens,
      completionTokens,
      elapsedMs: Date.now() - t0,
    });
    console.log(
      ok ? "PASS" : "FAIL",
      name,
      checks.filter((c) => !c.ok),
    );
  }
  try {
    markers.forEach((m, i) =>
      writeFileSync(
        join(cwd, `big${i + 1}.txt`),
        `${m}\n${"Тестовые данные. ".repeat(24)}`,
      ),
    );
    for (const name of Object.keys(prompts) as (keyof typeof prompts)[])
      await run(name);
    const sum = (key: "requests" | "promptTokens" | "completionTokens") =>
      scenarios.reduce((n, s) => n + s[key], 0);
    const report = {
      generatedAt: new Date().toISOString(),
      provider: {
        kind: resolved.kind,
        model: env.HARNESS_MODEL,
        tokenCounter: counter.kind,
      },
      startInput,
      scenarios,
      web: {
        status: scenarios
          .find((s) => s.name === "web")
          ?.checks.some((c) => c.check === "Результат поиска" && c.ok)
          ? "ok"
          : "blocked",
        detail: scenarios
          .find((s) => s.name === "web")
          ?.checks.find((c) => c.check === "Результат поиска" && !c.ok)?.detail,
      },
      totals: {
        requests: sum("requests"),
        promptTokens: sum("promptTokens"),
        completionTokens: sum("completionTokens"),
        elapsedMs: Date.now() - started,
      },
    };
    writeFileSync(
      new URL("../live-report.json", import.meta.url),
      JSON.stringify(report, null, 2),
      "utf8",
    );
    if (scenarios.some((s) => !s.ok && s.name !== "web")) process.exitCode = 1;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 2;
});

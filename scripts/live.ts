// Живые тесты харнесса против РЕАЛЬНОГО сервера (LM Studio / llama.cpp / Strata).
// Запускаются: npm run test:live (или через scripts/run-live.mjs, который сам
// поднимает llama-server). Модели не загружаются и не выгружаются: если сервер
// не отвечает или моделей нет — честный выход с кодом 2.
//
// Проверяются реальные результаты на диске/в выводе инструментов, а не утверждения
// модели. Метрики (стартовый вход, токены, время, запросы) — в live-report.json.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { freemem, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Agent, DEFAULT_SYSTEM_PROMPT } from "../src/agent/loop.ts";
import type { AgentEvent } from "../src/agent/loop.ts";
import { builtinTools } from "../src/tools/registry.ts";
import { resolveProviderFromEnv, listModels } from "../src/llm/resolve.ts";
import { serializeMessage } from "../src/agent/context.ts";
import type { ToolSpec } from "../src/types.ts";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCENARIO_TIMEOUT_MS = 60_000;

interface ScenarioResult {
  name: string;
  ok: boolean;
  checks: Array<{ check: string; ok: boolean; detail?: string; soft?: boolean }>;
  elapsedMs: number;
  requests: number;
  promptTokens?: number;
  completionTokens?: number;
}

/** Аргументы tool-call как объект: строка JSON (возможно с разметкой) или объект. */
function parseArgsOf(e: unknown): Record<string, unknown> | null {
  const args = (e as { arguments?: unknown }).arguments;
  if (typeof args === "string") {
    try {
      return JSON.parse(args) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  if (args && typeof args === "object") return args as Record<string, unknown>;
  return null;
}

interface Report {
  generatedAt: string;
  provider: { kind: string; baseUrl?: string; model?: string; tokenCounter: string };
  startInput: { tokens: number; chars: number; note: string };
  scenarios: ScenarioResult[];
  web: { status: "ok" | "error" | "not-attempted"; message?: string };
  totals: { requests: number; promptTokens: number; completionTokens: number; elapsedMs: number };
}

/** Обёртка fetch для подсчёта реальных запросов к серверу. */
function countFetch(): { count: () => number; restore: () => void } {
  const orig = globalThis.fetch;
  let n = 0;
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    n++;
    return orig(...args);
  }) as typeof fetch;
  return {
    count: () => n,
    restore: () => {
      globalThis.fetch = orig;
    },
  };
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`таймаут сценария: ${label}`)), ms)),
  ]);
}

/** Валидность истории: каждому tool_call соответствует tool-результат и обратно. */
function historyPairingOk(history: Array<{ role: string; tool_calls?: unknown[]; tool_call_id?: string }>): boolean {
  const ids: string[] = [];
  const results: string[] = [];
  for (const m of history) {
    if (m.role === "assistant") for (const tc of (m.tool_calls ?? []) as Array<{ id: string }>) ids.push(tc.id);
    if (m.role === "tool" && m.tool_call_id) results.push(m.tool_call_id);
  }
  if (ids.length !== results.length) return false;
  const sortedIds = [...ids].sort();
  const sortedResults = [...results].sort();
  return sortedIds.every((id, i) => id === sortedResults[i]);
}

async function main(): Promise<void> {
  const fetchCount = countFetch();
  const report: Report = {
    generatedAt: new Date().toISOString(),
    provider: { kind: "mock", tokenCounter: "unknown" },
    startInput: { tokens: 0, chars: 0, note: "" },
    scenarios: [],
    web: { status: "not-attempted" },
    totals: { requests: 0, promptTokens: 0, completionTokens: 0, elapsedMs: 0 },
  };

  // Провайдер из окружения; дефолты — локальный сервер :1234 (LM Studio/llama.cpp).
  // Дефолты ставятся независимо: иначе HARNESS_PROVIDER без HARNESS_BASE_URL
  // приводил к undefined в listModels.
  if (!process.env["HARNESS_PROVIDER"]) process.env["HARNESS_PROVIDER"] = "openai";
  if (!process.env["HARNESS_BASE_URL"]) process.env["HARNESS_BASE_URL"] = "http://127.0.0.1:1234/v1";
  const resolved = await resolveProviderFromEnv();
  report.provider = {
    kind: resolved.kind,
    baseUrl: process.env["HARNESS_BASE_URL"],
    model: process.env["HARNESS_MODEL"],
    tokenCounter: resolved.counter.kind,
  };
  if (resolved.kind === "mock") {
    console.error("Живые тесты требуют реальный сервер: задайте HARNESS_PROVIDER/HARNESS_BASE_URL/HARNESS_MODEL.");
    process.exit(2);
  }
  // Сервер жив и модель видна?
  const ids = await listModels(process.env["HARNESS_BASE_URL"]!, process.env["HARNESS_API_KEY"]);
  if (ids === null) {
    console.error(`Сервер ${process.env["HARNESS_BASE_URL"]} не ответил на GET /v1/models.`);
    process.exit(2);
  }
  if (ids.length === 0) {
    console.error("На сервере нет загруженных моделей. Загрузите модель (LM Studio / llama-server) и повторите.");
    process.exit(2);
  }
  if (!process.env["HARNESS_MODEL"]) report.provider.model = ids[0];
  console.log(`Сервер: ${process.env["HARNESS_BASE_URL"]}, модель: ${report.provider.model}`);

  // Защита памяти: живые тесты НЕ должны провоцировать загрузку модели,
  // которая не помещается в свободную RAM (LM Studio грузит модель
  // автоматически по первому же chat-запросу). Если целевая модель уже
  // загружена — новых загрузок не будет, можно работать. Эндпоинт есть
  // только у LM Studio; у standalone llama.cpp память контролирует launcher.
  {
    const base = (process.env["HARNESS_BASE_URL"] ?? "").replace(/\/+$/, "");
    const root = base.endsWith("/v1") ? base.slice(0, -"/v1".length) : base;
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 3000);
      const resp = await fetch(`${root}/api/v1/models`, { signal: ac.signal });
      clearTimeout(timer);
      if (resp.ok) {
        const json = (await resp.json()) as { models?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
        const entries = Array.isArray(json) ? json : (json.models ?? []);
        const target = entries.find((e) => {
          const id = e["id"] ?? e["key"];
          return typeof id === "string" && id === report.provider.model;
        });
        const size = target && typeof target["size_bytes"] === "number" ? (target["size_bytes"] as number) : 0;
        const loaded = target
          ? (target["state"] === "loaded" ||
              target["loaded"] === true ||
              (Array.isArray(target["loaded_instances"]) && (target["loaded_instances"] as unknown[]).length > 0))
          : false;
        if (target && !loaded && size > freemem()) {
          console.error(
            `Целевая модель ${report.provider.model} (~${(size / 2 ** 30).toFixed(1)} GB) не загружена и не помещается ` +
              `в свободную RAM (${(freemem() / 2 ** 30).toFixed(1)} GB) — автозагрузка отклонена, живые тесты остановлены.`,
          );
          process.exit(2);
        }
      }
    } catch {
      // Эндпоинт недоступен: у standalone llama.cpp / стаба память контролирует
      // launcher, но у настоящего LM Studio /api/v1/models есть всегда — если
      // он не ответил, состояние загрузок неизвестно, и проверять безопасно
      // нельзя (LM Studio грузит модель по первому же chat-запросу).
      if (resolved.kind === "lmstudio") {
        console.error("LM Studio: /api/v1/models не ответил — состояние загрузок неизвестно, живые тесты остановлены.");
        process.exit(2);
      }
    }
  }

  const tools: ToolSpec[] = builtinTools().map((t) => t.spec);
  const firstUser = "проверка связи";
  // Фактический стартовый вход: system + первый user + схемы инструментов.
  const startChars =
    serializeMessage({ role: "system", content: DEFAULT_SYSTEM_PROMPT }).length +
    serializeMessage({ role: "user", content: firstUser }).length +
    JSON.stringify(tools).length;
  const startTokens =
    (await resolved.counter.count(serializeMessage({ role: "system", content: DEFAULT_SYSTEM_PROMPT }))) +
    (await resolved.counter.count(serializeMessage({ role: "user", content: firstUser }))) +
    (await resolved.counter.count(JSON.stringify(tools)));
  report.startInput = {
    tokens: startTokens,
    chars: startChars,
    note: "system + первый user + JSON-схемы 5 инструментов",
  };
  console.log(`Стартовый вход: ${startTokens} токенов (${startChars} симв.).`);

  const tmp = mkdtempSync(path.join(tmpdir(), "harness-live-"));
  const started = Date.now();

  /** Прогон одного сценария: сбор событий, метрик и проверок. */
  async function runScenario(
    name: string,
    prompt: string,
    opts: { contextTokens?: number; cwd?: string },
    checks: (ctx: {
      events: AgentEvent[];
      answer: string;
      agent: InstanceType<typeof Agent>;
      cwd: string;
    }) => Array<{ check: string; ok: boolean; detail?: string; soft?: boolean }>,
    retryPrompt?: string,
    followUp?: string,
  ): Promise<ScenarioResult> {
    const cwd = opts.cwd ?? tmp;
    const events: AgentEvent[] = [];
    const reqBefore = fetchCount.count();
    const t0 = Date.now();
    const agent = new Agent(resolved.provider, builtinTools(), {
      cwd,
      maxSteps: 6,
      signal: AbortSignal.timeout(SCENARIO_TIMEOUT_MS),
      confirm: async (name, argsText) => {
        const args = parseArgsOf({ arguments: argsText });
        if (name === "run_shell") return args?.command === "echo live-ok";
        if (name === "web_search") return typeof args?.query === "string" && /^llama\.cpp[\w\s.-]{0,80}$/i.test(args.query);
        if (name === "read_file") return ["notes.txt", "big1.txt", "big2.txt"].includes(String(args?.path));
        return (name === "write_file" || name === "edit_file") && args?.path === "notes.txt";
      },
      tokenCounter: resolved.counter,
      contextTokens: opts.contextTokens,
      onEvent: (e) => events.push(e),
    });
    let answer = "";
    let error: string | undefined;
    try {
      answer = await withTimeout(agent.send(prompt), SCENARIO_TIMEOUT_MS, name);
      // Слабая модель может проигнорировать инструкцию про инструменты:
      // если ни один tool_result не появился — переспрос с прямой командой.
      // История сохраняется, компактизация меряется по второму send().
      if (retryPrompt && !events.some((e) => e.type === "tool_result")) {
        answer = await withTimeout(agent.send(retryPrompt), SCENARIO_TIMEOUT_MS, `${name} (retry)`);
      }
      // Follow-up с большим user-сообщением: гарантированный «хвост» для
      // компактизации, не зависящий от tool-поведения модели.
      if (followUp) {
        answer = await withTimeout(agent.send(followUp), SCENARIO_TIMEOUT_MS, `${name} (follow-up)`);
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const elapsedMs = Date.now() - t0;
    const promptTokens = events
      .filter((e) => e.type === "usage")
      .reduce((s, e) => s + ((e as { promptTokens?: number }).promptTokens ?? 0), 0);
    const completionTokens = events
      .filter((e) => e.type === "usage")
      .reduce((s, e) => s + ((e as { completionTokens?: number }).completionTokens ?? 0), 0);
    const list: Array<{ check: string; ok: boolean; detail?: string }> = [];
    if (error) {
      list.push({ check: "ответ без ошибки", ok: false, detail: error });
    } else {
      list.push({ check: "ответ без ошибки", ok: true });
      try {
        list.push(...checks({ events, answer, agent, cwd }));
      } catch (err) {
        list.push({ check: "проверки выполнимы", ok: false, detail: String(err) });
      }
    }
    const ok = list.filter((c) => !c.soft).every((c) => c.ok);
    report.scenarios.push({
      name,
      ok,
      checks: list,
      elapsedMs,
      requests: fetchCount.count() - reqBefore,
      promptTokens: promptTokens || undefined,
      completionTokens: completionTokens || undefined,
    });
    console.log(`${ok ? "✔" : "✖"} ${name} (${elapsedMs} мс, ${fetchCount.count() - reqBefore} запросов)`);
    for (const c of list) if (!c.ok) console.log(`   ${c.soft ? "· (мягко)" : "✖"} ${c.check}: ${c.detail ?? ""}`);
    return { name, ok, checks: list, elapsedMs, requests: fetchCount.count() - reqBefore, promptTokens, completionTokens };
  }

  // Сценарий 1: последовательные tool-calls write_file → read_file.
  // Проверка реальна: файл на диске сравнивается с аргументами вызова,
  // а не с утверждениями модели.
  await runScenario(
    "write_file → read_file (последовательные вызовы)",
    "Создай файл notes.txt с текстом ровно: привет из живого теста. Затем прочитай notes.txt и подтверди содержимое.",
    {},
    ({ events, agent }) => {
      const callEvents = events.filter((e) => e.type === "tool_call");
      const names = callEvents.map((e) => (e as { name: string }).name);
      const w = names.indexOf("write_file");
      const r = names.indexOf("read_file");
      const wOk = events.some(
        (e) => e.type === "tool_result" && (e as { name?: string }).name === "write_file" && (e as { ok: boolean }).ok,
      );
      const checks: Array<{ check: string; ok: boolean; detail?: string; soft?: boolean }> = [
        { check: "write_file вызван", ok: w >= 0 },
        { check: "write_file выполнен без ошибки", ok: wOk },
        { check: "read_file вызван", ok: r >= 0 },
        { check: "порядок: write до read", ok: w >= 0 && r >= 0 && w < r, detail: names.join(" → ") },
      ];
      const wArgs = w >= 0 ? parseArgsOf(callEvents[w]) : null;
      const p = typeof wArgs?.["path"] === "string" ? (wArgs["path"] as string) : "";
      if (wArgs && p) {
        const onDisk = existsSync(path.join(tmp, p)) ? readFileSync(path.join(tmp, p), "utf8") : null;
        const equal = onDisk !== null && onDisk === (wArgs["content"] ?? "");
        checks.push({
          check: "результат write_file реален: файл на диске равен аргументам вызова",
          ok: equal,
          detail: equal ? undefined : onDisk === null ? `файла ${p} нет на диске` : "содержимое на диске ≠ аргументам",
        });
      } else {
        checks.push({
          check: "результат write_file реален: файл на диске равен аргументам вызова",
          ok: false,
          detail: "аргументы write_file не распарсились",
        });
      }
      checks.push({ check: "история валидна (пары tool_call ↔ tool)", ok: historyPairingOk(agent.history) });
      return checks;
    },
    "Создай файл инструментом write_file с аргументами path=notes.txt (строго относительный путь, без /workspace и без диска) и content=привет из живого теста. Затем прочитай его read_file с path=notes.txt.",
  );

  // Сценарий 2: мутация файла. Реальность проверяется по диску и аргументам
  // вызова; следование заданию (именно edit_file) — мягкая проверка.
  await runScenario(
    "edit_file (корректность изменения файла)",
    "Открой notes.txt и замени слово привет на пока. Сохрани файл.",
    {},
    ({ events, cwd }) => {
      const callEvents = events.filter((e) => e.type === "tool_call");
      const names = callEvents.map((e) => (e as { name: string }).name);
      const mutIdx = names.lastIndexOf("edit_file") >= 0 ? names.lastIndexOf("edit_file") : names.lastIndexOf("write_file");
      const checks: Array<{ check: string; ok: boolean; detail?: string; soft?: boolean }> = [
        { check: "мутация вызвана (edit_file или write_file)", ok: mutIdx >= 0, detail: names.join(" → ") },
        {
          check: "мутация выполнена без ошибки",
          ok: events.some(
            (e) =>
              e.type === "tool_result" &&
              ((e as { name?: string }).name === "edit_file" || (e as { name?: string }).name === "write_file") &&
              (e as { ok: boolean }).ok,
          ),
        },
      ];
      if (mutIdx >= 0) {
        const args = parseArgsOf(callEvents[mutIdx]);
        const p = typeof args?.["path"] === "string" ? (args["path"] as string) : "";
        const onDisk = p && existsSync(path.join(cwd, p)) ? readFileSync(path.join(cwd, p), "utf8") : null;
        if (names[mutIdx] === "edit_file") {
          checks.push({
            check: "результат edit_file реален: new_text на диске",
            ok: onDisk !== null && typeof args?.["new_text"] === "string" && onDisk.includes(args["new_text"] as string),
          });
        } else {
          checks.push({
            check: "результат мутации реален: файл на диске равен аргументам вызова",
            ok: onDisk !== null && onDisk === (args?.["content"] ?? ""),
          });
        }
      }
      const diskNow = existsSync(path.join(cwd, "notes.txt")) ? readFileSync(path.join(cwd, "notes.txt"), "utf8") : "";
      checks.push({ check: "модель следовала заданию: использован edit_file", ok: names.includes("edit_file"), soft: true, detail: names.join(" → ") });
      checks.push({ check: "на диске появилось 'пока'", ok: diskNow.includes("пока"), soft: true });
      return checks;
    },
    "Не ищи в интернете. Открой notes.txt и вызови edit_file: path=notes.txt, old_text=привет, new_text=пока.",
  );

  // Сценарий 3: run_shell — реальный вывод команды, а не утверждение модели.
  await runScenario(
    "run_shell (реальный вывод)",
    "Выполни через run_shell команду: echo live-ok",
    {},
    ({ events }) => {
      const results = events.filter((e) => e.type === "tool_result" && (e as { name?: string }).name === "run_shell");
      const okResult = results.some((e) => (e as { ok: boolean; result: string }).ok && (e as { result: string }).result.includes("live-ok"));
      const calls = events.filter((e) => e.type === "tool_call").map((e) => (e as { name: string }).name);
      return [
        { check: "run_shell вызван", ok: calls.includes("run_shell") },
        { check: "в реальном выводе есть live-ok", ok: okResult },
      ];
    },
    "Вызови инструмент run_shell с командой: echo live-ok. Не отвечай текстом без вызова инструмента.",
  );

  // Сценарий 4: реальный веб-поиск (статус фиксируется честно; сеть может быть закрыта).
  const webScenario = await runScenario(
    "web_search (реальный поиск)",
    "Вызови web_search с аргументом query=llama.cpp. Если получишь результаты, коротко подведи итог.",
    {},
    ({ events }) => {
      const res = events.filter((e) => e.type === "tool_result" && (e as { name?: string }).name === "web_search");
      const ok = res.some((e) => (e as { ok: boolean }).ok);
      return [{ check: "web_search вернул результат без ошибки", ok }];
    },
  );
  const webRes = webScenario.checks.find((c) => !c.ok);
  report.web = webRes
    ? { status: "error", message: webRes.detail ?? "ошибка веб-поиска" }
    : { status: "ok" };

  // Сценарий 5: компактизация под маленьким окном контекста.
  // Два больших файла на диске → два больших tool-результата в истории.
  // Содержимое — «естественный» текст: при любом токенайзере (эвристика
  // chars/4 или серверный /tokenize) ~1 токен на 3-4 символа, поэтому окно
  // 2500 токенов гарантированно переполняется и компактизация срабатывает.
  const compactDir = mkdtempSync(path.join(tmpdir(), "harness-live-compact-"));
  const filler =
    "Следи за качеством данных и не допускай пропусков в отчётах. " +
    "Каждая операция должна быть проверена на реальном диске, а не на словах. " +
    "Если инструмент вернул ошибку, честно сообщи о ней пользователю. ";
  const bigText = (marker: string): string => {
    let out = marker + " ";
    while (out.length < 12000) out += filler;
    return out;
  };
  writeFileSync(path.join(compactDir, "big1.txt"), bigText("big-one-marker"), "utf8");
  writeFileSync(path.join(compactDir, "big2.txt"), bigText("big-two-marker"), "utf8");
  await runScenario(
    "компактизация под маленьким окном (contextTokens=2500)",
    "Вызови read_file для big1.txt, затем ещё раз read_file для big2.txt. Потом одним предложением ответь, какой маркер в каком файле.",
    { contextTokens: 2500, cwd: compactDir },
    ({ agent }) => {
      const st = agent.compactionStats;
      const compacted = st.shrunkResults + st.shrunkArgs + st.droppedBlocks > 0;
      return [
        { check: "история валидна после компактизации", ok: historyPairingOk(agent.history) },
        {
          check: "компактизация сработала (сокращения/удаления в истории)",
          ok: compacted,
          detail: `stats=${JSON.stringify(st)}, history=${agent.history.length} msgs`,
        },
      ];
    },
    "Продолжай работу с инструментами: сначала вызови read_file с path=big1.txt, " +
      "затем read_file с path=big2.txt, и только потом ответь одним предложением.",
    "Вот фрагмент отчёта:\n\n" +
      filler.repeat(48) +
      "\n\nРеширую: сократи фрагмент до одного предложения и ответь им.",
  );

  fetchCount.restore();
  report.totals = {
    requests: fetchCount.count(),
    promptTokens: report.scenarios.reduce((s, x) => s + (x.promptTokens ?? 0), 0),
    completionTokens: report.scenarios.reduce((s, x) => s + (x.completionTokens ?? 0), 0),
    elapsedMs: Date.now() - started,
  };
  const outPath = process.env.HARNESS_LIVE_REPORT || path.join(PROJECT_ROOT, "live-report.json");
  writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  console.log(`\nОтчёт: ${outPath}`);

  rmSync(tmp, { recursive: true, force: true });
  rmSync(compactDir, { recursive: true, force: true });

  const hardOk = report.scenarios
    .filter((s) => s.name !== "web_search (реальный поиск)")
    .every((s) => s.ok);
  if (!hardOk) {
    console.error("Живые тесты: есть провалы (см. live-report.json).");
    process.exit(1);
  }
  console.log("Живые тесты: основные сценарии пройдены.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

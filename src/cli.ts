#!/usr/bin/env node
// CLI харнесса. Два режима:
//   TUI (по умолчанию в TTY): src/ui/tui.ts — панель, стриминг, история,
//     команды /help /clear /reset /model /status /reasoning /tools /set,
//     конфиг ~/.harness/config.json, мастер первого запуска.
//   plain (--plain, HARNESS_PLAIN=1, не-TTY stdin/stdout): readline-оболчка
//     со стримингом по токенам — для пайпов, скриптов и тестов.
// Переменные окружения:
//   HARNESS_PROVIDER  mock (по умолчанию) | openai | strata | ollama | lmstudio
//   HARNESS_BASE_URL  URL сервера (для openai/strata/lmstudio; для ollama дефолт :11434/v1)
//   HARNESS_API_KEY   ключ (для Strata — из state.json; можно не задавать)
//   HARNESS_MODEL     имя модели (иначе — первая из GET /v1/models)
//   HARNESS_STREAM    0 — выключить стриминг
//   HARNESS_MAX_STEPS лимит шагов цикла
//   HARNESS_CTX       окно контекста в токенах; иначе для lmstudio/openai берётся
//                     из GET /api/v1/models; без него история не ограничивается
//   HARNESS_MAX_TOKENS max_tokens — отправляется серверу только если задан явно

import readline from "node:readline";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Agent, isToolEvent, type ToolEvent } from "./agent/loop.ts";
import { clipboardImages, ImageQueue } from "./images.ts";
import type { AgentEvent } from "./agent/loop.ts";
import { AGENT_MODES, MODE_MAX_STEPS, agentModeLabel, parseAgentMode } from "./agent/modes.ts";
import { modeTools } from "./tools/registry.ts";
import { createWebSearchTool, parseSearchProvider, resolveWebSearchSettings, SEARCH_PROVIDERS, webSearchStatus, type SearchProvider } from "./tools/web.ts";
import { resolveProviderFromEnv } from "./llm/resolve.ts";
import { changeConfirmPolicy, CONFIRM_HELP, confirmationGate, confirmStatus, describeCall, parseConfirmAnswer, resolveConfirmPolicy } from "./confirm.ts";
import { redactSessionText } from "./ui/sessions.ts";
import { loadConfig, resolveSettings, applySettingsToEnv } from "./ui/config.ts";
import { sanitizeExternal } from "./ui/style.ts";
import { Jobs } from "./ui/jobs.ts";
import { VERSION } from "./version.ts";

function truncate(s: string, n: number): string {
  const flat = sanitizeExternal(s).replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n)}…` : flat;
}

/**
 * Печать событий. Стриминг буферизуется по строкам: служебные строки вызовов
 * «TOOL:{…}» — транспорт, они не печатаются (вызов и так виден по событию
 * tool_call), чтобы не дублировать стриминг. L09: текст печатается дельтами
 * сразу, не waiting за перевод строки; хвост, который ещё МОЖЕТ быть
 * префиксом «TOOL:», удерживается, а не выдаётся в стрим. Перед любым
 * служебным сообщением остаток закрывается, порядок вывода сохраняется.
 */
export function createPrinter(): {
  printEvent: (e: AgentEvent) => void;
  flush: () => void;
  resetSend: () => void;
  streamedText: () => string;
} {
  let streamBuf = "";
  // Текст ПОСЛЕДНЕГО сегмента стриминга (между tool-событиями). Финальный
  // ответ — это последний сегмент; промежуточный текст до tool-вызовов в нём
  // не копится, иначе onLine печатал бы ответ повторно (дублирование).
  let streamedSegment = "";
  /** Непрочитанный буфер начинается с границ строки (для маркера TOOL:). */
  let lineStart = true;
  /** Внутри служебной TOOL:-строки: содержимое подавляется до \n. */
  let suppressLine = false;
  let fence: { marker: string; count: number } | undefined;
  /** Последний write — фрагмент без перевода строки. */
  let tailOpen = false;

  const flush = (): void => {
    if (suppressLine) {
      // Оборванная TOOL:-строка — транспорт, не печатаем.
      streamBuf = "";
      suppressLine = false;
      lineStart = true;
      tailOpen = false;
      return;
    }
    if (streamBuf) {
      process.stdout.write(streamBuf.endsWith("\n") ? streamBuf : streamBuf + "\n");
      tailOpen = false;
    } else if (tailOpen) {
      // Дельта-хвост без перевода строки: закрываем, чтобы служебное
      // сообщение не слилось с ним в одну строку.
      process.stdout.write("\n");
      tailOpen = false;
    }
    streamBuf = "";
    lineStart = true;
  };

  /** Выгрузка streamBuf: полные строки как есть, TOOL:-строки подавляются. */
  const drainStream = (): void => {
    let out = "";
    for (;;) {
      if (suppressLine) {
        const nl = streamBuf.indexOf("\n");
        if (nl < 0) break; // строка не закончилась — держим
        streamBuf = streamBuf.slice(nl + 1);
        suppressLine = false;
        lineStart = true;
        continue;
      }
      if (!lineStart) {
        // Текущая строка уже не кандидат TOOL: — печатаем целиком.
        const nl = streamBuf.indexOf("\n");
        if (nl < 0) {
          out += streamBuf;
          streamBuf = "";
          break;
        }
        out += streamBuf.slice(0, nl + 1);
        streamBuf = streamBuf.slice(nl + 1);
        lineStart = true;
        continue;
      }
      // Fences are displayed verbatim. Keep only a potential opening/closing
      // fence line buffered; ordinary token deltas still stream immediately.
      if (/^ {0,3}(?:`{0,2}|~{0,2})$/.test(streamBuf)) break;
      if (/^ {0,3}(?:`{3,}|~{3,})/.test(streamBuf)) {
        const nl = streamBuf.indexOf("\n");
        if (nl < 0) break;
        const raw = streamBuf.slice(0, nl);
        const boundary = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw)!;
        const marker = boundary[1]![0]!, count = boundary[1]!.length;
        if (!fence) fence = { marker, count };
        else if (fence.marker === marker && count >= fence.count && !boundary[2]!.trim()) fence = undefined;
        out += streamBuf.slice(0, nl + 1);
        streamBuf = streamBuf.slice(nl + 1);
        continue;
      }
      // Начало строки: возможен маркер TOOL:, but not inside examples.
      if (!fence && streamBuf.startsWith("TOOL:")) {
        suppressLine = true;
        continue; // строка удержана в streamBuf до \n
      }
      if (!fence && streamBuf.length < 5 && "TOOL:".startsWith(streamBuf)) break; // «T»…«TOOL» — держим
      const nl = streamBuf.indexOf("\n");
      if (nl < 0) {
        out += streamBuf; // настоящая дельта-печать (L09)
        streamBuf = "";
        lineStart = false;
        break;
      }
      out += streamBuf.slice(0, nl + 1);
      streamBuf = streamBuf.slice(nl + 1);
      continue;
    }
    if (out) {
      process.stdout.write(out);
      tailOpen = !out.endsWith("\n");
    }
  };

  const printEvent = (e: AgentEvent): void => {
    if (e.type === "text_delta") {
      streamedSegment += e.text;
      streamBuf += sanitizeExternal(e.text);
      drainStream();
      return;
    }
    flush();
    if (e.type === "tool_call" || e.type === "tool_result") {
      // Промежуточный текст отработал: следующий сегмент — новый ответ.
      streamedSegment = "";
      fence = undefined;
    }
    if (e.type === "tool_call") process.stdout.write(`\n⚙ ${sanitizeExternal(e.name)}(${truncate(e.arguments, 160)})\n`);
    else if (e.type === "tool_result") {
      const mark = e.ok ? "↳" : "✗";
      process.stdout.write(`${mark} ${truncate(e.result, 300)}\n\n`);
    } else if (e.type === "tool_parse_error") {
      process.stdout.write(`⚠ разбор не удался: ${sanitizeExternal(e.name)} — ${sanitizeExternal(e.error)}; прошу модель исправиться\n`);
    } else if (e.type === "reasoning") {
      process.stdout.write(`💭 ${truncate(e.text, 400)}\n`);
    } else if (e.type === "usage") {
      const parts: string[] = [];
      if (e.promptTokens !== undefined) parts.push(`вход: ${e.promptTokens} ток`);
      if (e.completionTokens !== undefined) parts.push(`выход: ${e.completionTokens} ток`);
      if (e.contextFill !== undefined) parts.push(`контекст: ${(e.contextFill * 100).toFixed(1)}%`);
      if (e.completionTokens !== undefined && e.completionTokens > 0 && e.elapsedMs > 0) {
        // L14: elapsed — wall-clock всего запроса (prefill + сеть + генерация),
        // поэтому помечаем как среднюю по запросу, а не «чистый decode».
        parts.push(`скорость: ${(e.completionTokens / (e.elapsedMs / 1000)).toFixed(1)} ток/с (средняя по запросу)`);
      }
      if (parts.length) process.stdout.write(`\n📊 ${parts.join(" | ")}\n`);
    }
  };
  return {
    printEvent,
    flush,
    resetSend: () => {
      streamBuf = "";
      streamedSegment = "";
      lineStart = true;
      suppressLine = false;
      fence = undefined;
      tailOpen = false;
    },
    streamedText: () => streamedSegment,
  };
}

/**
 * Обработчик SIGINT (Ctrl+C): во время запроса — отмена через
 * AbortController (дерево процессов run_shell убивается по-прежнему),
 * в простое — закрытие readline и выход. Выделено в функцию ради
 * тестов: в headless-окружении console CTRL+C недостижим, поведение
 * проверяется напрямую.
 */
export function createSigintHandler(state: {
  isBusy: () => boolean;
  getController: () => AbortController | null;
  close: () => void;
  exit: (code: number) => void;
}): () => void {
  return () => {
    if (state.isBusy() && state.getController()) {
      state.getController()!.abort();
      return;
    }
    state.close();
    state.exit(0);
  };
}

async function main(): Promise<void> {
  if (process.argv.includes("--version")) {
    console.log(`light-harness ${VERSION}`);
    return;
  }
  // TUI по умолчанию в интерактивном терминале; plain-режим — для пайпов,
  // тестов и prefers-флага --plain (или HARNESS_PLAIN=1).
  const plain =
    process.argv.includes("--plain") ||
    process.argv.includes("--cli") ||
    process.env["HARNESS_PLAIN"] === "1" ||
    !process.stdin.isTTY ||
    !process.stdout.isTTY;
  if (!plain) {
    const { startTui } = await import("./ui/tui.ts");
    await startTui({
      stdin: process.stdin as NodeJS.ReadStream & { setRawMode?: (on: boolean) => void },
      stdout: process.stdout as NodeJS.WriteStream,
      env: process.env,
    });
    return;
  }

  // Plain и TUI используют один конфиг версии 1.0 (env приоритетнее),
  // иначе пользователь, настроивший /model в TUI, получал дефолты в CLI.
  const config = loadConfig();
  const settings = resolveSettings(config);
  let searchOverride: SearchProvider | undefined;
  const searchSettings = () => resolveWebSearchSettings(process.env, config.searchProvider, searchOverride);
  const webTool = createWebSearchTool({}, searchSettings);
  let confirmations = resolveConfirmPolicy(config, process.env);
  applySettingsToEnv(settings, process.env);
  const { provider, counter, note, contextTokens, generationReserve } = await resolveProviderFromEnv();
  const maxSteps = settings.maxSteps;

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const printer = createPrinter();
  const images = new ImageQueue();
  const jobs = new Jobs();
  let controller: AbortController | null = null;
  let busy = false;
  const queuedLines: string[] = [];
  let handlingLine = false;
  let waitingConfirmation = false;
  let explicitClose = false;
  const closeInput = () => { explicitClose = true; queuedLines.length = 0; rl.close(); void jobs.close(); };
  const terminate = (code: number) => {
    process.exitCode = code;
    controller?.abort();
    closeInput();
  };

  const interrupt = createSigintHandler({
    isBusy: () => busy,
    getController: () => controller,
    close: closeInput,
    exit: (code) => { process.exitCode = code; },
  });
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", () => terminate(143));
  process.on("SIGHUP", () => terminate(129));
  rl.on("SIGINT", interrupt);
  rl.once("close", () => {
    // readline.close() alone leaves an open piped stdin referenced on Node.
    // Release only our input handle; let current output and job cleanup drain.
    process.stdin.pause();
    if (!process.stdin.isTTY) process.stdin.destroy();
    else process.stdin.unref?.();
    if (explicitClose || !handlingLine) void jobs.close();
  });
  // readline.question receives the first line; a pipe can deliver subsequent
  // lines while an asynchronous answer is in progress. Retain them in order.
  rl.on("line", line => {
    if (!process.stdin.isTTY && !waitingConfirmation && !explicitClose) queuedLines.push(line);
  });
  const dispatchLine = (line: string) => {
    handlingLine = true;
    void onLine(line).catch(error => { console.error(sanitizeExternal(String(error))); prompt(); });
  };
  const prompt = () => {
    handlingLine = false;
    if (explicitClose) return;
    if (queuedLines.length) {
      handlingLine = true;
      const line = queuedLines.shift()!;
      process.stdout.write("ты > ");
      queueMicrotask(() => { if (!explicitClose) dispatchLine(line); });
      return;
    }
    if (rl.closed) { void jobs.close(); return; }
    rl.question("ты > ", dispatchLine);
  };

  let interrupted: { text: string; events: ToolEvent[]; imagesUnavailable: boolean } | undefined;
  async function onLine(line: string): Promise<void> {
    let text = line.trim();
    if (!text) return prompt();
    if (text === "/exit" || text === "/quit") {
      closeInput();
      return;
    }
    if (text === "/reset") {
      interrupted = undefined;
      console.log("(история обнуляется на следующем запросе)");
      images.take();
      sessionAgent.reset();
      return prompt();
    }
    if (text === "/tools") {
      for (const t of sessionAgent.availableTools) console.log(`- ${t.spec.name}: ${t.spec.description}`);
      return prompt();
    }
    if (/^\/mode(?:\s|$)/.test(text)) {
      const mode = parseAgentMode(text.slice("/mode".length));
      if (mode) {
        sessionAgent.setMode(mode);
        sessionAgent.tools = modeTools(mode, webTool);
      }
      const current = sessionAgent.opts.mode ?? settings.mode;
      console.log(`${agentModeLabel(current)} · шагов за запрос: ${maxSteps ?? MODE_MAX_STEPS[current]}`);
      if (!mode) console.log(AGENT_MODES.join(" | "));
      return prompt();
    }
    if (/^\/confirm(?:\s|$)/.test(text)) {
      const args = text.split(/\s+/).slice(1);
      if (!args.length || args[0] === "status") {
        console.log(confirmStatus(confirmations));
        if (!args.length) console.log(CONFIRM_HELP);
      } else {
        const next = changeConfirmPolicy(confirmations, args);
        if (next) confirmations = next;
        console.log(next ? confirmStatus(next) : CONFIRM_HELP);
      }
      return prompt();
    }
    if (/^\/search(?:\s|$)/.test(text)) {
      const value = text.slice("/search".length).trim();
      const provider = parseSearchProvider(value);
      if (provider) searchOverride = provider;
      console.log(value && !provider ? `Использование · /search ${SEARCH_PROVIDERS.join(" | ")}` : webSearchStatus(searchSettings()));
      return prompt();
    }
    if (/^\/jobs(?:\s|$)/.test(text)) {
      console.log(jobs.command(text.slice("/jobs".length).trimStart(), process.cwd()));
      return prompt();
    }

    if (/^\/image(?:\s|$)/.test(text)) {
      const args = text.slice("/image".length).trim();
      try {
        if (args === "paste") {
          images.add(...await clipboardImages(process.cwd()));
          console.log(sanitizeExternal(images.label));
          return prompt();
        }
        const result = images.command(args, process.cwd());
        if (result.notice) console.log(sanitizeExternal(result.notice));
        if (!result.question) return prompt();
        text = result.question;
      } catch (error) {
        console.log(`[ошибка] ${sanitizeExternal(error instanceof Error ? error.message : String(error))}`);
        return prompt();
      }
    }
    const resume = text === "/resume";
    if (resume && !interrupted) {
      console.log("Нет прерванной текстовой задачи для продолжения");
      return prompt();
    }
    const checkpoint = resume ? interrupted!.events.slice() : [];
    if (resume) sessionAgent.prepareResume();
    if (resume) text = interrupted!.text;
    const attachments = resume ? [] : images.take();
    const imagesUnavailable = resume && interrupted!.imagesUnavailable;
    interrupted = { text, events: checkpoint.slice(), imagesUnavailable: imagesUnavailable || attachments.length > 0 };
    busy = true;
    controller = new AbortController();
    const agent = sessionAgent;
    const before = agent.history.slice();
    agent.opts.signal = controller.signal;
    printer.resetSend();
    try {
      const answer = await agent.send(text, attachments, checkpoint, imagesUnavailable);
      if (!answer.startsWith("[harness]")) interrupted = undefined;
      else if (!process.stdin.isTTY && !explicitClose) process.exitCode = 1;
      printer.flush();
      // Ответ, который уже прозвучал стримингом, повторно не печатаем.
      // Служебные сообщения агента (не стримились) — печатаем обязательно.
      if (answer && answer !== printer.streamedText()) {
        const streamed = printer.streamedText();
        if (streamed && !streamed.endsWith("\n")) process.stdout.write("\n");
        const safeAnswer = sanitizeExternal(answer.startsWith(streamed) ? answer.slice(streamed.length) : answer);
        process.stdout.write(safeAnswer.endsWith("\n") ? safeAnswer : safeAnswer + "\n");
      } else if (answer && !answer.endsWith("\n")) {
        process.stdout.write("\n");
      }
    } catch (err) {
      agent.history = before;
      printer.flush();
      if (!process.stdin.isTTY && !explicitClose) process.exitCode = 1;
      const msg = err instanceof Error ? err.message : String(err);
      process.stdout.write(err instanceof Error && err.name === "AbortError"
        ? "\n[прервано]\n" : `\n[ошибка] ${sanitizeExternal(msg)}\n`);
    } finally {
      agent.opts.signal = undefined;
      busy = false;
      controller = null;
      prompt();
    }
  }

  // Один агент на сессию: общая история, события печатаются в терминал.
  const secrets = [settings.apiKey, process.env.BRAVE_SEARCH_API_KEY].filter((key): key is string => !!key);
  const sessionAgent = new Agent(provider, modeTools(settings.mode, webTool), {
    mode: settings.mode,
    maxSteps,
    contextTokens,
    generationReserve,
    tokenCounter: counter,
    cwd: process.cwd(),
    confirm: confirmationGate(() => confirmations, (name, args) => {
      if (rl.closed) {
        console.log(`Подтверждение ${name} недоступно — ввод закрыт. Вызов отклонён.`);
        return Promise.resolve(false);
      }
      waitingConfirmation = true;
      return askPlain(rl, controller, name, redactSessionText(describeCall(name, args), secrets)).finally(() => { waitingConfirmation = false; });
    }),
    onEvent: (event) => {
      if (isToolEvent(event)) interrupted?.events.push(event);
      if (event.type === "reasoning" && !settings.reasoningExpanded) return;
      printer.printEvent(event.type === "tool_call" ? { ...event, arguments: redactSessionText(event.arguments, secrets) } : event);
    },
  });

  console.log(`light-harness v${VERSION} — ${sanitizeExternal(note)}`);
  console.log(`инструменты: ${sessionAgent.availableTools.map((t) => t.spec.name).join(", ")}`);
  console.log(`режим: ${settings.mode} · шагов за запрос: ${maxSteps ?? MODE_MAX_STEPS[settings.mode]}`);
  console.log(`подтверждения: ${confirmations.mode} · /confirm`);
  console.log("команды: /mode /image /search /jobs /reset /resume /tools /exit  (Ctrl+C — прервать ответ)\n");
  prompt();
}

/**
 * Гейт подтверждения shell-команд: «выполнить? [y/N]».
 * Ctrl+C (abort контроллера) во время вопроса отменяет вызов и не оставляет
 * повисший слушатель: и на вопрос, и на abort сняты подписчики, промт
 * восстанавливается без дублирования.
 */
export function createConfirmGate(
  rl: readline.Interface,
  getController: () => AbortController | null,
): (name: string, argsText: string) => Promise<boolean> {
  return (name, argsText) => name === "run_shell"
    ? askPlain(rl, getController(), name, describeCall(name, argsText)) : Promise.resolve(true);
}

function askPlain(rl: readline.Interface, controller: AbortController | null, name: string, description: string): Promise<boolean> {
  if (rl.closed || controller?.signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const finish = (allowed: boolean): void => {
      rl.off("line", onAnswer);
      rl.off("close", onAbort);
      controller?.signal.removeEventListener("abort", onAbort);
      resolve(allowed);
    };
    const onAbort = () => finish(false);
    const onAnswer = (answer: string): void => {
      const decision = parseConfirmAnswer(answer);
      if (decision === "unknown") {
        process.stdout.write("неизвестный ответ — y/yes, n/no или пустая строка: ");
        return;
      }
      finish(decision === "allow");
    };
    rl.on("line", onAnswer);
    rl.once("close", onAbort);
    controller?.signal.addEventListener("abort", onAbort, { once: true });
    process.stdout.write(`\n${sanitizeExternal(name)} · ${sanitizeExternal(process.cwd())}\n${sanitizeExternal(description)}\nвыполнить? [y/N/да/нет] `);
  });
}

/**
 * Распознавание главной точки входа. При запуске через symlink (npm link)
 * argv[1] — путь симлинка, а import.meta.url — реальный путь модуля;
 * поэтому сравниваем realpath, иначе CLI молча не запускался бы.
 */
export function isMainEntry(argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) return false;
  try {
    return pathToFileURL(realpathSync(argv1)).href === import.meta.url;
  } catch {
    return false;
  }
}

// Запуск только как главная точка входа (иначе тесты не могут импортировать модуль).
const isMain = isMainEntry();
if (isMain) {
  main().catch((err) => {
      console.error(sanitizeExternal(err instanceof Error ? err.stack ?? err.message : String(err)));
    process.exit(1);
  });
}

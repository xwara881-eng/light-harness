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
import { Agent } from "./agent/loop.ts";
import type { AgentEvent } from "./agent/loop.ts";
import { builtinTools } from "./tools/registry.ts";
import { resolveProviderFromEnv } from "./llm/resolve.ts";
import { parseConfirmAnswer } from "./confirm.ts";
import { external } from "./ui/style.ts";
import {
  loadConfig,
  resolveSettings,
  applySettingsToEnv,
} from "./ui/config.ts";

function isClosed(rl: readline.Interface): boolean {
  return (rl as readline.Interface & { closed?: boolean }).closed === true;
}

function truncate(s: string, n: number): string {
  const flat = external(s).replace(/\s+/g, " ").trim();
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
  let fence = "";
  const advanceFence = (line: string): void => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
    } else if (marker) {
      fence = marker;
    }
  };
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
      if (lineStart) advanceFence(streamBuf);
      process.stdout.write(
        streamBuf.endsWith("\n") ? streamBuf : streamBuf + "\n",
      );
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
      // Fence markers can span network chunks. Buffer only their possible
      // prefixes (and marker lines); ordinary text is still printed immediately.
      const nl = streamBuf.indexOf("\n");
      const firstLine = nl < 0 ? streamBuf : streamBuf.slice(0, nl);
      const possibleFence = /^[ \t]*(?:`*|~*)$/.test(firstLine) ||
        /^[ \t]*(?:`{3,}|~{3,})/.test(firstLine);
      if (possibleFence) {
        if (nl < 0) break;
        advanceFence(firstLine);
        out += streamBuf.slice(0, nl + 1);
        streamBuf = streamBuf.slice(nl + 1);
        continue;
      }
      // Начало строки: возможен маркер TOOL:, только вне Markdown.
      if (!fence && streamBuf.startsWith("TOOL:")) {
        suppressLine = true;
        continue; // строка удержана в streamBuf до \n
      }
      if (!fence && streamBuf.length < 5 && "TOOL:".startsWith(streamBuf)) break; // «T»…«TOOL» — держим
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
      streamBuf += external(e.text);
      drainStream();
      return;
    }
    flush();
    if (e.type === "tool_call" || e.type === "tool_result") {
      // Промежуточный текст отработал: следующий сегмент — новый ответ.
      streamedSegment = "";
      fence = "";
    }
    if (e.type === "tool_call")
      process.stdout.write(
        `\n⚙ ${external(e.name)}(${truncate(e.arguments, 160)})\n`,
      );
    else if (e.type === "tool_result") {
      const mark = e.ok ? "↳" : "✗";
      process.stdout.write(`${mark} ${truncate(e.result, 300)}\n\n`);
    } else if (e.type === "tool_parse_error") {
      process.stdout.write(
        external(
          `⚠ разбор не удался: ${e.name} — ${e.error}; прошу модель исправиться\n`,
        ),
      );
    } else if (e.type === "reasoning") {
      process.stdout.write(`💭 ${truncate(e.text, 400)}\n`);
    } else if (e.type === "usage") {
      const parts: string[] = [];
      if (e.promptTokens !== undefined)
        parts.push(`вход: ${e.promptTokens} ток`);
      if (e.completionTokens !== undefined)
        parts.push(`выход: ${e.completionTokens} ток`);
      if (e.contextFill !== undefined)
        parts.push(`контекст: ${(e.contextFill * 100).toFixed(1)}%`);
      if (
        e.completionTokens !== undefined &&
        e.completionTokens > 0 &&
        e.elapsedMs > 0
      ) {
        // L14: elapsed — wall-clock всего запроса (prefill + сеть + генерация),
        // поэтому помечаем как среднюю по запросу, а не «чистый decode».
        parts.push(
          `скорость: ${(e.completionTokens / (e.elapsedMs / 1000)).toFixed(1)} ток/с (средняя по запросу)`,
        );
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
      fence = "";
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
  // TUI по умолчанию в интерактивном терминале; plain-режим — для пайпов,
  // тестов и prefers-флага --plain (или HARNESS_PLAIN=1).
  const question = process.argv
    .slice(2)
    .filter((arg) => arg !== "--plain" && arg !== "--cli")
    .join(" ")
    .trim();
  const plain =
    !!question ||
    process.argv.includes("--plain") ||
    process.argv.includes("--cli") ||
    process.env["HARNESS_PLAIN"] === "1" ||
    !process.stdin.isTTY ||
    !process.stdout.isTTY;
  if (!plain) {
    const { startTui } = await import("./ui/tui.ts");
    await startTui({
      stdin: process.stdin as NodeJS.ReadStream & {
        setRawMode?: (on: boolean) => void;
      },
      stdout: process.stdout as NodeJS.WriteStream,
      env: process.env,
    });
    return;
  }

  const tools = builtinTools();
  // L11: plain-режим тоже читает конфиг ~/.harness/config.json (env приоритетнее),
  // иначе пользователь, настроивший /model в TUI, получал дефолты в CLI.
  const settings = resolveSettings(loadConfig());
  const runtime = { ...process.env };
  applySettingsToEnv(settings, runtime);
  const { provider, counter, note, contextTokens } =
    await resolveProviderFromEnv(runtime);
  const maxSteps = settings.maxSteps;

  console.log(`Light Harness Legacy v1.0.5 - ${external(note)}`);
  console.log(`инструменты: ${tools.map((t) => t.spec.name).join(", ")}`);
  console.log("команды: /reset /tools /exit  (Ctrl+C — прервать ответ)\n");

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const printer = createPrinter();
  let controller: AbortController | null = null;
  let busy = false;
  let terminating = false;

  const interrupt = createSigintHandler({
    isBusy: () => busy,
    getController: () => controller,
    close: () => rl.close(),
    exit: (code) => process.exit(code),
  });
  process.on("SIGINT", interrupt);
  rl.on("SIGINT", interrupt);
  const terminate = (): void => {
    terminating = true;
    process.exitCode = 143;
    controller?.abort();
    rl.close();
    process.stdin.pause();
  };
  process.on("SIGTERM", terminate);
  const prompt = () => {
    if (!terminating && !isClosed(rl) && process.stdin.isTTY && !question)
      process.stdout.write("ты > ");
  };

  async function onLine(line: string): Promise<void> {
    if (terminating) return;
    const text = line.trim();
    if (!text) return prompt();
    if (text === "/exit" || text === "/quit") {
      rl.close();
      return;
    }
    if (text === "/reset") {
      console.log("(история сброшена)");
      sessionAgent.reset();
      return prompt();
    }
    if (text === "/tools") {
      for (const t of tools)
        console.log(`- ${t.spec.name}: ${t.spec.description}`);
      return prompt();
    }

    busy = true;
    controller = new AbortController();
    const agent = sessionAgent;
    agent.opts.signal = controller.signal;
    printer.resetSend();
    try {
      const answer = await agent.send(text);
      if (!terminating && !process.stdin.isTTY && answer.startsWith("[harness]"))
        process.exitCode = 1;
      printer.flush();
      // Ответ, который уже прозвучал стримингом, повторно не печатаем.
      // Служебные сообщения агента (не стримились) — печатаем обязательно.
      if (answer && answer !== printer.streamedText()) {
        const streamed = printer.streamedText();
        if (streamed && !streamed.endsWith("\n")) process.stdout.write("\n");
        process.stdout.write(
          external(answer.endsWith("\n") ? answer : answer + "\n"),
        );
      } else if (answer && !answer.endsWith("\n")) {
        process.stdout.write("\n");
      }
    } catch (err) {
      printer.flush();
      const msg = err instanceof Error ? err.message : String(err);
      if (!terminating && !(err instanceof Error && err.name === "AbortError" && process.stdin.isTTY))
        process.exitCode = 1;
      process.stdout.write(
        err instanceof Error && err.name === "AbortError"
          ? "\n[прервано]\n"
          : `\n[ошибка] ${external(msg)}\n`,
      );
    } finally {
      agent.opts.signal = undefined;
      busy = false;
      controller = null;
      prompt();
    }
  }

  // Один агент на сессию: общая история, события печатаются в терминал.
  let confirming = false;
  const gate = createConfirmGate(rl, () => controller);
  const sessionAgent = new Agent(provider, tools, {
    maxSteps,
    contextTokens,
    tokenCounter: counter,
    cwd: process.cwd(),
    onEvent: printer.printEvent,
    // Гейт подтверждения: run_shell выполняется только после явного «y»;
    // Ctrl+C на вопросе подтверждения отменяет вызов (см. createConfirmGate).
    confirm: async (name, args) => {
      if (name !== "run_shell") return true;
      if (!process.stdin.isTTY || isClosed(rl)) {
        process.exitCode = 1;
        process.stderr.write("run_shell отклонён: нужен интерактивный ввод.\n");
        return false;
      }
      confirming = true;
      try {
        return await gate(name, args);
      } finally {
        confirming = false;
      }
    },
  });

  try {
    if (question) {
      await onLine(question);
      return;
    }
    let queue = Promise.resolve();
    let stopped = false;
    const eof = new Promise<void>((resolve) => rl.once("close", resolve));
    rl.on("line", (line) => {
      if (confirming || stopped) return;
      if (["/exit", "/quit"].includes(line.trim())) stopped = true;
      queue = queue.then(() => onLine(line));
    });
    prompt();
    await eof;
    await queue;
  } finally {
    rl.close();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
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
  return (name, argsText) =>
    new Promise((resolve) => {
      if (name !== "run_shell") {
        resolve(true);
        return;
      }
      const controller = getController();
      if (controller?.signal.aborted || isClosed(rl)) {
        resolve(false);
        return;
      }
      let settled = false;
      const onAnswer = (answer: string): void => {
        const decision = parseConfirmAnswer(answer);
        if (decision === "unknown") {
          // Неизвестный ввод — повтор вопроса; команда не выполняется.
          process.stdout.write(
            "неизвестный ответ — y/yes, n/no или пустая строка: ",
          );
          rl.once("line", onAnswer);
          return;
        }
        if (settled) return;
        settled = true;
        cleanup();
        resolve(decision === "allow");
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(false);
      };
      const cleanup = (): void => {
        rl.off("line", onAnswer);
        rl.off("close", onAbort);
        controller?.signal.removeEventListener("abort", onAbort);
      };
      process.stdout.write(`выполнить? ${external(argsText)} [y/N/да/нет] `);
      rl.once("close", onAbort);
      rl.once("line", onAnswer);
      controller?.signal.addEventListener("abort", onAbort, { once: true });
    });
}

/**
 * Распознавание главной точки входа. При запуске через symlink (npm link)
 * argv[1] — путь симлинка, а import.meta.url — реальный путь модуля;
 * поэтому сравниваем realpath, иначе CLI молча не запускался бы.
 */
export function isMainEntry(
  argv1: string | undefined = process.argv[1],
): boolean {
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
    console.error(err);
    process.exitCode = 1;
  });
}

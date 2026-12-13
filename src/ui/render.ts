// Скролл-рендерер терминального интерфейса: только дозапись строк вниз,
// никаких полных перерисовок и альтернативного буфера — мерцание невозможно
// by construction. Исключение — одна строка ожидания модели: она короткая и
// обновляется на месте (\r + \x1b[K), не переносится, поэтому безопасна.
//
// Рендерер ничего не знает про агентное ядро: на вход — уже решённые
// события/фрагменты (см. tui.ts), на выход — байты в поток.

import {
  highlightLine,
  external,
  paint,
  truncateVisual,
  visibleLen,
  visWidth,
  SYNCH_BEGIN,
  SYNCH_END,
  type ColorName,
} from "./style.ts";

export interface RenderSink {
  write(chunk: string): boolean;
}

export interface StatsSnapshot {
  model: string;
  /** Занятый контекст в токенах (последний usage.prompt_tokens); undefined — нет данных. */
  contextUsed?: number;
  /** Окно контекста; undefined — сервер не сообщил. */
  contextTotal?: number;
  /** Скорость генерации, токенов/с — средняя по запросу (включает prefill). */
  speed?: number;
  /** Вызовы инструментов за текущую задачу. */
  toolCalls: number;
  /** Длительность текущей задачи, мс. */
  elapsedMs: number;
}

export class Renderer {
  private sink: RenderSink;
  private colsFn: () => number;
  private fence: string | null = null;
  private waitingOpen = false;
  private reasoningBuf = "";
  private reasoningExpanded = false;
  private reasoningOpen = false;
  /** Незавершённая строка стриминга (без \n); уже на экране, если bufRows > 0. */
  private buf = "";
  /** Сколько физических строк buf занимает на экране (0 — не отображена). */
  private bufRows = 0;
  /** Текущий незавершённый сегмент рисуется приглушённо (reasoning). */
  private pendingDim = false;

  constructor(sink: RenderSink, cols: () => number = () => 80) {
    this.sink = sink;
    this.colsFn = cols;
  }

  private raw(s: string): void {
    this.sink.write(s);
  }

  private line(text: string, ...colors: ColorName[]): void {
    this.raw(`${paint(text, ...colors)}\n`);
  }

  /** Ширина для усечений: обновляется вызывающей стороной на resize. */
  get cols(): number {
    return this.colsFn();
  }

  setReasoningExpanded(on: boolean): void {
    this.reasoningExpanded = on;
  }

  /** Стартовая панель: название, модель, cwd, статус подключения. */
  banner(info: {
    name: string;
    version: string;
    model: string;
    cwd: string;
    connection: string;
  }): void {
    info = {
      ...info,
      model: external(info.model),
      cwd: external(info.cwd),
      connection: external(info.connection),
    };
    this.raw("\n");
    this.line(
      `${paint(info.name, "bold", "cyan")} v${info.version}  ${paint(info.model, "bold")}`,
    );
    this.line(`${paint("cwd", "gray")}: ${info.cwd}`);
    this.line(`${paint("сервер", "gray")}: ${info.connection}`);
    this.line(paint("  /help — команды, Ctrl+C — прервать генерацию", "gray"));
    this.raw("\n");
  }

  user(text: string): void {
    text = external(text);
    // Defensive: незавершённый сегмент предыдущего вывода закрываем строкой.
    this.flushBuffer();
    // Многострочный ввод пользователя: префикс только у первой строки.
    const lines = text.split("\n");
    lines.forEach((l, i) => {
      const prefix =
        i === 0 ? paint("❯ ", "green", "bold") : paint("… ", "green");
      this.raw(`${prefix}${l}\n`);
    });
    this.raw("\n");
  }

  /** Дельта потокового ответа модели: печатается сразу (L09), без ожидания \n. */
  streamDelta(text: string): void {
    this.closeWaiting();
    this.writeChunks(external(text));
  }

  /** Конец сегмента ответа модели (после стриминга или служебного текста). */
  endStream(): void {
    this.flushBuffer();
    this.closeWaiting();
    this.raw("\n");
  }

  /** Строка ожидания: одна физическая строка, обновляется на месте. */
  waiting(open: boolean): void {
    if (open && !this.waitingOpen) {
      this.waitingOpen = true;
      this.raw(paint("⏳ ожидание ответа модели…", "gray"));
      this.raw("\x1b[K");
    } else if (!open) {
      this.closeWaiting();
    }
  }

  private closeWaiting(): void {
    if (this.waitingOpen) {
      // Строка ожидания не завершалась переводом строки: курсор стоит на
      // ней — затираем именно её, без подъёма наверх (подъём стирал бы
      // предыдущую строку вывода и оставлял мусор в потоке).
      this.raw("\r\x1b[K");
      this.waitingOpen = false;
    }
  }

  /** Вызов инструмента: имя + компактные аргументы. */
  toolCall(name: string, argsText: string): void {
    name = external(name);
    argsText = external(argsText);
    this.closeWaiting();
    this.flushBuffer();
    const args = truncateVisual(
      argsText.replace(/\s+/g, " "),
      Math.max(20, this.cols - 12),
    );
    this.raw(
      `${paint("⚙ ", "cyan")}${paint(name, "cyan")}${paint(`(${args})`, "gray")}\n`,
    );
  }

  /**
   * Результат инструмента: компактно — первые две строки + счётчик скрытых.
   * Полный текст — по команде /tools (см. lastFullResult).
   */
  toolResult(name: string, ok: boolean, result: string): void {
    name = external(name);
    result = external(result);
    this.closeWaiting();
    this.flushBuffer();
    this.lastFullResult = { name, ok, result };
    const mark = ok ? paint("↳ ", "green") : paint("✗ ", "red");
    const lines = result.split("\n");
    const width = Math.max(20, this.cols - 4);
    if (lines.length <= 2 && visibleLen(result) <= width) {
      this.raw(
        `${mark}${paint(truncateVisual(result.replace(/\n$/, ""), width), "gray")}\n`,
      );
      return;
    }
    for (const l of lines.slice(0, 2)) {
      this.raw(`${mark}${paint(truncateVisual(l, width), "gray")}\n`);
    }
    // L13: подсказка только когда строки действительно скрыты; при двух
    // длинных строках «+0 строк» было бы мусором.
    const hidden = lines.length - 2;
    if (hidden > 0) {
      this.raw(
        paint(`  … +${hidden} строк (/tools — полностью)`, "gray") + "\n",
      );
    }
  }

  private lastFullResult: { name: string; ok: boolean; result: string } | null =
    null;

  reset(): void {
    this.lastFullResult = null;
    this.fence = null;
    this.reasoningBuf = "";
  }

  /** Полный текст последнего результата инструмента (для /tools). */
  printLastFullResult(): void {
    const r = this.lastFullResult;
    if (!r) {
      this.line("(результатов инструментов ещё не было)", "gray");
      return;
    }
    this.line(
      paint(
        `— последний результат: ${r.name}${r.ok ? "" : " (ошибка)"} —`,
        "gray",
      ),
    );
    this.raw(r.result.endsWith("\n") ? r.result : r.result + "\n");
    this.raw("\n");
  }

  reasoningDelta(text: string): void {
    text = external(text);
    this.closeWaiting();
    if (!this.reasoningExpanded) {
      this.reasoningBuf += text;
      return;
    }
    this.reasoningOpen = true;
    this.flushBuffer();
    // Dельты печатаются сразу (L09); приглушение — через флаг writeChunks,
    // buf остаётся «сырым» (фенс/подсветка не ломаются ANSI-обёртками).
    this.writeChunks(text, true);
  }

  /**
   * Конец блока reasoning. No-op, когда закрывать нечего: иначе каждая
   * дельта текста (которая сначала зовёт reasoningClose) получала бы свой
   * собственный flush + перевод строки — вывод распадался бы на фрагменты.
   */
  reasoningEnd(): void {
    if (this.reasoningBuf) {
      this.flushBuffer();
      const n = this.reasoningBuf.length;
      this.line(
        paint(`💭 reasoning: ${n} симв. (/reasoning — раскрывать)`, "gray"),
      );
      this.reasoningBuf = "";
      return;
    }
    if (this.reasoningOpen) {
      this.reasoningOpen = false;
      this.flushBuffer();
      this.raw("\n");
    }
  }

  /** Алиас конца reasoning для событий ядра (текст/инструмент после блока). */
  reasoningClose(): void {
    this.reasoningEnd();
  }

  /** Пустая строка-разделитель. */
  blank(): void {
    this.raw("\n");
  }

  toolParseError(name: string, error: string): void {
    this.closeWaiting();
    this.flushBuffer();
    this.line(external(`⚠ разбор не удался: ${name} — ${error}`), "yellow");
  }

  /** Служебное сообщение (ошибка, прерывание, ответ без стриминга). */
  system(text: string, ...colors: ColorName[]): void {
    this.closeWaiting();
    this.flushBuffer();
    this.line(external(text), ...colors);
  }

  error(text: string): void {
    this.system(text, "red");
  }

  /** Компакая строка статистики: только реальные данные, прочь — «—». */
  stats(s: StatsSnapshot): void {
    const ctx =
      s.contextUsed === undefined
        ? "—"
        : s.contextTotal === undefined
          ? `${s.contextUsed} ток. (окно неизвестно)`
          : `${s.contextUsed}/${s.contextTotal} ток.`;
    // L14: elapsed — wall-clock всего запроса (prefill + сеть + генерация),
    // поэтому помечаем скорость как среднюю по запросу, а не «чистый decode».
    const speed =
      s.speed === undefined
        ? "скорость: —"
        : `скорость: ${s.speed.toFixed(1)} ток/с (средняя по запросу)`;
    const secs = (s.elapsedMs / 1000).toFixed(1);
    this.raw(
      paint(
        `📊 ${external(s.model)} | контекст: ${ctx} | ${speed} | инструментов: ${s.toolCalls} | время: ${secs}с`,
        "gray",
      ) + "\n",
    );
  }

  clear(): void {
    this.closeWaiting();
    this.flushBuffer();
    this.raw("\x1b[2J\x1b[3J\x1b[H");
  }

  // ---- внутреннее: дельта-стриминг с in-place обновлением незавершённой строки ----

  /**
   * Дельта потокового ответа модели (L09): печатается сразу, не waiting за
   * перевод строки. Незавершённая строка обновляется на месте (одно write на
   * дельту: подъём + стирание + текст, DECSET 2026 где поддерживается);
   * завершённые строки — дозапись. Финальный текст ответом не дублируется
   * (см. tui.ts streamedSegment).
   */
  private writeChunks(text: string, dim = false): void {
    this.pendingDim = dim;
    const previous = this.buf;
    this.buf += text;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const complete = this.buf.slice(0, nl);
      if (this.bufRows && previous !== complete) {
        const pending = this.buf;
        this.buf = complete;
        this.renderPending();
        this.buf = pending;
      }
      this.buf = this.buf.slice(nl + 1);
      this.commitLine(complete);
    }
    this.renderPending();
  }

  /** Завершённая строка: если она уже на экране как незавершённая — только закрыть. */
  private commitLine(line: string): void {
    if (this.bufRows > 0) {
      // renderPending рисовал buf тем же highlightLine/paint, что и финальная
      // версия, — на экране уже верный вид; добавляем перевод строки.
      this.syncFence(line);
      this.raw("\n");
      this.bufRows = 0;
      return;
    }
    this.emitLine(line);
  }

  /** Состояние фенса кода обновляется по ```-строке (даже когда она уже на экране). */
  private syncFence(line: string): void {
    const m = /^```(\w*)$/.exec(line);
    if (!m) return;
    this.fence = this.fence === null ? m[1] || "" : null;
  }

  /** Отображение незавершённой строки: первый раз — дозапись, иначе on-place. */
  private renderPending(): void {
    if (!this.buf) {
      this.bufRows = 0;
      return;
    }
    const rows = this.physicalRows(this.buf);
    if (this.bufRows > 0) {
      // Перерисовка только незавершённой строки: от курсора к её началу,
      // стирание занятых физических строк, новый вид — одним write (L20) и
      // внутри синхронизированного кадра (L21).
      const up = this.bufRows - 1;
      let seq = up > 0 ? `\x1b[${up}A` : "";
      seq += "\r";
      for (let i = 0; i < this.bufRows; i++) {
        seq += "\x1b[K";
        if (i < this.bufRows - 1) seq += "\x1b[B";
      }
      if (up > 0) seq += `\x1b[${up}A\r`;
      this.raw(SYNCH_BEGIN + seq + this.paintPending() + SYNCH_END);
    } else {
      this.raw(this.paintPending());
    }
    this.bufRows = rows;
  }

  private paintPending(): string {
    if (this.pendingDim || this.fence !== null) return paint(this.buf, "dim");
    // Возможное открытие фенса кода: приглужаем сразу, чтобы строка не
    // «мигала» подсветкой в момент завершения.
    if (this.buf.startsWith("```")) return paint(this.buf, "dim");
    return highlightLine(this.buf);
  }

  /** Сколько физических строк займёт текст при текущей ширине терминала. */
  private physicalRows(text: string): number {
    return Math.max(1, Math.ceil(visWidth(text) / this.cols));
  }

  /**
   * Resize (L10): переносы незавершённой строки больше не верны — фиксируем
   * её как завершённую; последующие дельты продолжат со новой строки.
   */
  onResize(): void {
    if (this.buf) {
      this.raw("\n");
      this.buf = "";
      this.bufRows = 0;
    }
  }

  private flushBuffer(): void {
    if (this.buf) {
      if (this.bufRows > 0) {
        // Незавершённая строка уже на экране в финальном виде — просто закрыть.
        this.syncFence(this.buf);
        this.raw("\n");
      } else {
        this.emitLine(this.buf);
      }
      this.buf = "";
      this.bufRows = 0;
    }
  }

  private emitLine(line: string): void {
    // Фенс кода: строки внутри ``` печатаются приглушённо целиком.
    const fenceMatch = /^```(\w*)$/.exec(line);
    if (fenceMatch) {
      if (this.fence === null) {
        this.fence = fenceMatch[1] || "";
        this.raw(paint(line, "dim"));
        this.raw("\n");
      } else {
        this.fence = null;
        this.raw(paint(line, "dim"));
        this.raw("\n");
      }
      return;
    }
    if (this.fence !== null) {
      this.raw(paint(line, "dim"));
      this.raw("\n");
      return;
    }
    this.raw(highlightLine(line));
    this.raw("\n");
  }
}

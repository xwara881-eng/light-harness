// Минималистичный построчный редактор ввода: многострочные запросы,
// история, стандартное редактирование (стрелки, Home/End, Ctrl+A/E/U/K/W,
// Backspace/Delete). Нулевые зависимости: поверх readline.emitKeypressEvents.
//
// Ядро — чистая функция applyKey(state, key): её покрывают юнит-тесты без
// TTY; LineEditor — тонкая TTY-обёртка (raw mode, перерисовка блока ввода).
//
// Многострочность: Alt+Enter (или Ctrl+J) вставляет перевод строки;
// строка, заканчивающаяся на "\", продолжается следующей (shell-стиль);
// буферная вставка (bracketed paste, DECSET 2004) приходит целиком —
// многострочный текст становится несколькими строками запроса (L10).
//
// L10/L19–L23: col — индекс кодовых единиц; курсор, стирание и перерисовка
// считаются по ФИЗИЧЕСКИМ строкам (переносы, широкие CJK/эмодзи = 2 столбца);
// кадр пишется одним write внутри DECSET 2026 (синхронизированный вывод,
// терминалы без поддержки игнорируют — fallback остаётся корректным).

import readline from "node:readline";
import { visWidth, SYNCH_BEGIN, SYNCH_END, external } from "./style.ts";

/**
 * Печатный символ для вставки: node keypress отдаёт BMP-символ как name
 * длины 1, суррогатную пару (эмодзи и прочие supplementary) — как name из
 * двух кодовых единиц. Имена управляющих клавиш ("enter", "left", …) сюда
 * не попадают: они либо длиннее, либо начинаются с ASCII-буквы вне-printable.
 */
export function isPrintableKey(key: KeyLike): boolean {
  const nm = key.name;
  if (!nm || key.ctrl || key.meta) return false;
  if (nm.length === 1) return nm >= " ";
  if (nm.length === 2) {
    const c = nm.charCodeAt(0);
    return c >= 0xd800 && c <= 0xdbff; // high surrogate — начало пары
  }
  return false;
}

/** Индекс кодовой единицы, с которой начинается код-поинт, завершающийся на col. */
function prevCodePointStart(s: string, col: number): number {
  if (col < 2) return col - 1;
  const c1 = s.charCodeAt(col - 1);
  const c2 = s.charCodeAt(col - 2);
  if (c1 >= 0xdc00 && c1 <= 0xdfff && c2 >= 0xd800 && c2 <= 0xdbff)
    return col - 2;
  return col - 1;
}

/** Конец кодового пункта, начинающегося на col (пары удаляются целиком). */
function codePointEnd(s: string, col: number): number {
  const c1 = s.charCodeAt(col);
  const c2 = s.charCodeAt(col + 1);
  if (c1 >= 0xd800 && c1 <= 0xdbff && c2 >= 0xdc00 && c2 <= 0xdfff)
    return col + 2;
  return col + 1;
}

/**
 * Вставка текста в позицию курсора (используется applyKey и bracketed paste).
 * Многострочный текст становится несколькими логическими строками блока;
 * курсор — сразу после вставленного текста (перед хвостом текущей строки).
 */
export function insertTextAtCursor(state: EditorState, text: string): void {
  const normalized = text.replace(/\r\n?/g, "\n");
  const parts = normalized.split("\n");
  const line = state.lines[state.row] ?? "";
  const col = state.col;
  if (parts.length === 1) {
    state.lines[state.row] = line.slice(0, col) + normalized + line.slice(col);
    state.col = col + normalized.length;
    return;
  }
  const before = line.slice(0, col);
  const after = line.slice(col);
  // Первая часть вставки дописывается к текущей строке (до курсора + сама),
  // остальные вставляются новыми строками после неё.
  state.lines[state.row] = before + (parts[0] ?? "");
  parts[parts.length - 1] = (parts[parts.length - 1] ?? "") + after;
  state.lines.splice(state.row + 1, 0, ...parts.slice(1));
  state.row += parts.length - 1;
  state.col = (parts[parts.length - 1] ?? "").length - after.length;
}

export interface EditorState {
  lines: string[];
  row: number;
  col: number;
  /** История: старые → новые. */
  history: string[];
  /** -1 — вводится новый запрос; иначе индекс в history. */
  histIdx: number;
  draft: string;
}

export interface KeyLike {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  sequence?: string;
}

export type EditorAction =
  | { type: "none" }
  | { type: "submit"; text: string }
  | { type: "cancel" }
  | { type: "eof" }
  | { type: "clear" };

export function initialState(history: string[] = []): EditorState {
  return { lines: [""], row: 0, col: 0, history, histIdx: -1, draft: "" };
}

function prevWordBoundary(s: string, col: number): number {
  let i = col;
  while (i > 0 && /\s/.test(s[i - 1])) i -= 1;
  while (i > 0 && !/\s/.test(s[i - 1])) i -= 1;
  return i;
}

/** Восстановление записи истории: многострочные запросы — по строкам. */
function restoreEntry(state: EditorState, entry: string): void {
  state.lines = entry.split("\n");
  state.row = state.lines.length - 1;
  state.col = state.lines[state.row].length;
}

/**
 * Чистое применение клавиши к состоянию. Мутирует state и возвращает
 * действие для вызывающей стороны (отправка/отмена/выход/очистка).
 */
export function applyKey(state: EditorState, key: KeyLike): EditorAction {
  const line = state.lines[state.row];
  // Печатный символ: BMP-символ или суррогатная пара (эмодзи).
  if (isPrintableKey(key)) {
    // key.name нормализован парсером keypress (буквы в нижнем регистре);
    // исходный регистр сохраняет key.sequence — иначе «apiKey» стало бы «apikey».
    const ch = (key.sequence ?? key.name) as string;
    state.lines[state.row] =
      line.slice(0, state.col) + ch + line.slice(state.col);
    state.col += ch.length; // кодовые единицы вставленного символа
    return { type: "none" };
  }
  switch (key.name) {
    case undefined:
    case null: {
      // Событие только с sequence (редкие терминалы) — вставка.
      // Кодовый пункт целиком: BMP-символ или суррогатная пара (эмодзи).
      const ch = key.sequence;
      if (ch && ch.length >= 1 && ch.length <= 2) {
        const first = ch.charCodeAt(0);
        const printable =
          (ch.length === 1 && ch >= " ") ||
          (ch.length === 2 && first >= 0xd800 && first <= 0xdbff);
        if (printable) {
          state.lines[state.row] =
            line.slice(0, state.col) + ch + line.slice(state.col);
          state.col += ch.length;
          return { type: "none" };
        }
      }
      return { type: "none" };
    }
    case "space":
      // Пробел приходит как имя "space", а не как печатный символ.
      state.lines[state.row] =
        line.slice(0, state.col) + " " + line.slice(state.col);
      state.col += 1;
      return { type: "none" };
    case "enter":
    case "return": {
      // "\n" даёт name "enter", "\r" — "return"; Alt+Enter — meta на любом.
      if (key.meta || key.ctrl) {
        // Alt+Enter / Ctrl+J — перевод строки внутри запроса.
        state.lines.splice(state.row + 1, 0, line.slice(state.col));
        state.lines[state.row] = line.slice(0, state.col);
        state.row += 1;
        state.col = 0;
        return { type: "none" };
      }
      const text = state.lines.join("\n");
      if (text.endsWith("\\")) {
        // Shell-стиль: конец на "\" — продолжаем ввод многострочного запроса.
        state.lines[state.row] = line.slice(0, -1);
        state.lines.splice(state.row + 1, 0, "");
        state.row += 1;
        state.col = 0;
        return { type: "none" };
      }
      if (!text.trim()) return { type: "none" };
      return { type: "submit", text };
    }
    case "backspace": {
      if (state.col > 0) {
        // Удаляем ЦЕЛЫЙ кодовый пункт: суррогатная пара не разрывается.
        const start = prevCodePointStart(line, state.col);
        state.lines[state.row] = line.slice(0, start) + line.slice(state.col);
        state.col = start;
      } else if (state.row > 0) {
        const prev = state.lines[state.row - 1];
        state.col = prev.length;
        state.lines[state.row - 1] = prev + line;
        state.lines.splice(state.row, 1);
        state.row -= 1;
      }
      return { type: "none" };
    }
    case "delete": {
      if (state.col < line.length) {
        // Удаляем ЦЕЛЫЙ кодовый пункт справа (пара — обе единицы).
        const end = codePointEnd(line, state.col);
        state.lines[state.row] = line.slice(0, state.col) + line.slice(end);
      } else if (state.row < state.lines.length - 1) {
        const next = state.lines[state.row + 1];
        state.lines[state.row] = line + next;
        state.lines.splice(state.row + 1, 1);
      }
      return { type: "none" };
    }
    case "left": {
      if (state.col > 0) {
        state.col -= 1;
        // Если курсор встал внутрь суррогатной пары — шаг на её начало.
        const s = state.lines[state.row];
        const c = s.charCodeAt(state.col);
        if (c >= 0xdc00 && c <= 0xdfff && state.col > 0) {
          const p = s.charCodeAt(state.col - 1);
          if (p >= 0xd800 && p <= 0xdbff) state.col -= 1;
        }
      } else if (state.row > 0) {
        state.row -= 1;
        state.col = state.lines[state.row].length;
      }
      return { type: "none" };
    }
    case "right": {
      if (state.col < line.length) {
        state.col += 1;
        // Прошли high surrogate — перешагиваем low surrogate.
        if (
          line.charCodeAt(state.col - 1) >= 0xd800 &&
          line.charCodeAt(state.col - 1) <= 0xdbff
        ) {
          state.col += 1;
        }
      } else if (state.row < state.lines.length - 1) {
        state.row += 1;
        state.col = 0;
      }
      return { type: "none" };
    }
    case "home":
      state.col = 0;
      return { type: "none" };
    case "end":
      state.col = line.length;
      return { type: "none" };
    case "up": {
      // История: вверх — к более старым запросам.
      if (state.histIdx === -1) {
        if (state.history.length === 0) return { type: "none" };
        state.draft = state.lines.join("\n");
        state.histIdx = state.history.length - 1;
      } else if (state.histIdx > 0) {
        state.histIdx -= 1;
      } else return { type: "none" };
      restoreEntry(state, state.history[state.histIdx]);
      return { type: "none" };
    }
    case "down": {
      if (state.histIdx === -1) return { type: "none" };
      state.histIdx += 1;
      if (state.histIdx >= state.history.length) {
        state.histIdx = -1;
        restoreEntry(state, state.draft);
      } else {
        restoreEntry(state, state.history[state.histIdx]);
      }
      return { type: "none" };
    }
    case "d": {
      if (key.ctrl) {
        // Ctrl+D: на пустой строке — конец ввода, иначе удалить символ.
        if (state.lines.length === 1 && line.length === 0)
          return { type: "eof" };
        return applyKey(state, { name: "delete" });
      }
      return { type: "none" };
    }
    case "a":
      if (key.ctrl) {
        state.col = 0;
        return { type: "none" };
      }
      return { type: "none" };
    case "e":
      if (key.ctrl) {
        state.col = line.length;
        return { type: "none" };
      }
      return { type: "none" };
    case "u":
      if (key.ctrl) {
        state.lines[state.row] = line.slice(state.col);
        state.col = 0;
        return { type: "none" };
      }
      return { type: "none" };
    case "k":
      if (key.ctrl) {
        state.lines[state.row] = line.slice(0, state.col);
        return { type: "none" };
      }
      return { type: "none" };
    case "w":
      if (key.ctrl) {
        const cut = prevWordBoundary(line, state.col);
        state.lines[state.row] = line.slice(0, cut) + line.slice(state.col);
        state.col = cut;
        return { type: "none" };
      }
      return { type: "none" };
    case "l":
      if (key.ctrl) return { type: "clear" };
      return { type: "none" };
    case "c":
      if (key.ctrl) return { type: "cancel" };
      return { type: "none" };
    default:
      return { type: "none" };
  }
}

/** Отрисовка блока ввода: промт "❯ " у первой строки, "… " у продолжений.
 *  mask=true — ввод секрета (API-ключ): символы показываются как «*» (баг 1). */
export const PROMPT_WIDTH = 2;

function display(state: EditorState, i: number, mask: boolean): string {
  const line = state.lines[i] ?? "";
  if (mask) return "*".repeat(line.length);
  const key = /^\s*\/set\s+apiKey(?:\s+|$)/i.exec(state.lines[0] ?? "");
  const visible = key
    ? i === 0
      ? Math.min(key[0].split("\n")[0]!.length, line.length)
      : 0
    : line.length;
  return (
    external(line.slice(0, visible)).replaceAll("\t", "    ") +
    "*".repeat(line.length - visible)
  );
}

export function renderEditor(state: EditorState, mask = false): string {
  return state.lines
    .map((_, i) => (i === 0 ? "❯ " : "… ") + display(state, i, mask))
    .join("\n");
}

export type TtyInput = NodeJS.ReadableStream & {
  setRawMode?: (on: boolean) => void;
};
export type TtyOutput = NodeJS.WritableStream & {
  columns?: number;
  isTTY?: boolean;
};

export interface EditorOptions {
  onSubmit: (text: string) => void;
  onCancel?: () => void;
  onEof?: () => void;
  onClear?: () => void;
  history?: string[];
}

/** TTY-обёртка: raw mode + перерисовка блока ввода на месте (без мерцания). */
export class LineEditor {
  private stdin: TtyInput;
  private stdout: TtyOutput;
  private opts: EditorOptions;
  private state: EditorState;
  private drawn = false;
  private drawnUp = 0;
  private started = false;
  private frozen = false;
  private savedHistory: string[] | null = null;
  private emptyEnter = false;
  /**
   * Мастер первого запуска активен (L05): пустой Enter должен отправляться
   * (принимая значение по умолчанию), а не игнорироваться, как в обычном чате.
   */
  private wizardMode = false;
  /**
   * Режим маскирования (баг 1): ввод секрета (API-ключ) показывается
   * звёздочками; в onSubmit уходит фактический текст как есть.
   */
  private masked = false;
  /** Буфер текущей bracketed-вставки (null — вставка не идёт). */
  private pasteBuf: string[] | null = null;

  constructor(stdin: TtyInput, stdout: TtyOutput, opts: EditorOptions) {
    this.stdin = stdin;
    this.stdout = stdout;
    this.opts = opts;
    this.state = initialState(opts.history ?? []);
  }

  get currentState(): EditorState {
    return this.state;
  }

  // readline.emitKeypressEvents вызывает слушателя как (str, key):
  // ключ — второй аргумент, первый — исходная строка (для пайпов/тестов).
  private onKey = (_str: string, key: KeyLike | undefined): void => {
    if (!key) return;
    // Bracketed paste (L10): терминал с поддержкой 2004 маркирует границы
    // вставки; собираем содержимое и вставляем целиком (многострочное —
    // переносами строк блока), не превращая каждый \r в отправку запроса.
    if (key.name === "paste-start") {
      this.pasteBuf = [];
      return;
    }
    if (key.name === "paste-end") {
      const text = this.pasteBuf?.join("") ?? "";
      this.pasteBuf = null;
      if (text) {
        insertTextAtCursor(this.state, text);
        this.redraw();
      }
      return;
    }
    if (this.pasteBuf !== null) {
      // Символы внутри вставки приходят то как name, то только как sequence
      // (зависит от того, в одном ли чанке они с escape-последовательностью).
      const value = key.sequence ?? _str ?? "";
      if (/^[\r\n\t]$/.test(value) || (value && external(value) === value))
        this.pasteBuf.push(value);
      // прочие управляющие клавиши внутри вставки игнорируются
      return;
    }
    let action = applyKey(this.state, key);
    // Режим подтверждения: Esc — отмена вызова (L29), пустой Enter — отказ.
    if (
      action.type === "none" &&
      (this.emptyEnter || this.wizardMode) &&
      (key.name === "escape" || key.name === "esc")
    ) {
      this.opts.onCancel?.();
      return;
    }
    if (
      action.type === "none" &&
      (this.emptyEnter || this.wizardMode) &&
      (key.name === "enter" || key.name === "return") &&
      this.state.lines.join("\n") === ""
    ) {
      action = { type: "submit", text: "" };
    }
    switch (action.type) {
      case "submit": {
        this.eraseBlock();
        // Состояние чистится сразу: иначе следующий ввод во время генерации
        // дописывался бы к уже отправленному тексту (баг «команды во время
        // стриминга не работают»). Перерисовку пустого промпта ПРОПУСКАЕМ:
        // эхо запроса (renderer.user) или вывод команды печатаются на месте
        // стёртого блока, а промпт вернётся перерисовкой после вывода
        // (unfreeze / setValue в handleLine). Иначе промпт сливался бы с
        // первым выводом («❯ ❯ привет», «❯ команды:»).
        this.state = initialState(this.state.history);
        this.opts.onSubmit(action.text);
        break;
      }
      case "cancel":
        this.opts.onCancel?.();
        break;
      case "eof": {
        this.eraseBlock();
        this.setValue("");
        this.opts.onEof?.();
        break;
      }
      case "clear":
        this.opts.onClear?.();
        this.redraw();
        break;
      default:
        this.redraw();
    }
  };

  start(): void {
    if (this.started) return;
    this.started = true;
    readline.emitKeypressEvents(this.stdin);
    this.stdin.setRawMode?.(true);
    this.stdin.on("keypress", this.onKey);
    // Bracketed paste: включаем только для настоящего TTY (в тестах с
    // фейковыми потоками служебные последовательности не нужны).
    if (this.stdout.isTTY) this.stdout.write("\x1b[?2004h");
    // Resize (L10): переносы блока меняются — перерисовываем с новой геометрией.
    this.stdout.on?.("resize", this.onResize);
    this.redraw();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.stdin.off("keypress", this.onKey);
    this.stdin.setRawMode?.(false);
    if (this.stdout.isTTY) this.stdout.write("\x1b[?2004l");
    this.stdout.off?.("resize", this.onResize);
    this.pasteBuf = null;
    this.eraseBlock();
  }

  /** Перерисовка блока после изменения размера терминала. */
  private onResize = (): void => {
    this.redraw();
  };

  /** Заменить содержимое строки ввода (например, после ошибки). */
  setValue(text: string): void {
    this.state = initialState(this.state.history);
    this.state.lines = text ? text.split("\n") : [""];
    this.state.row = this.state.lines.length - 1;
    this.state.col = this.state.lines[this.state.row].length;
    this.redraw();
  }

  addHistory(text: string): void {
    this.state.history.push(text);
    this.state.histIdx = -1;
    this.state.draft = "";
  }

  /**
   * Заморозка отрисовки на время записи рендерера (стриминг ответа): состояние
   * ввода сохраняется, но байты на экран не пишутся — иначе рендерер и редактор
   * делят один курсор и промпт сливается с потоком (баг: ввод во время генерации).
   */
  freeze(): void {
    if (this.frozen) return;
    this.frozen = true;
    this.eraseBlock();
  }

  /** Разморозка: блок промпта перерисовывается на новом месте курсора. */
  unfreeze(): void {
    if (!this.frozen) return;
    this.frozen = false;
    this.redraw();
  }

  /**
   * Режим подтверждения (L28): чистый видимый ввод вне истории чата.
   * История подменяется пустой, чтобы ↑ не подставлял запросы диалога;
   * отрисовка возобновляется — ввод на подтверждение обязан быть виден.
   */
  enterConfirmMode(): void {
    this.savedHistory = this.state.history;
    this.state = initialState([]);
    // Пустой Enter на подтверждении — безопасный отказ (L29): редактор
    // должен отправлять пустую строку, а не игнорировать клавишу.
    this.emptyEnter = true;
    this.frozen = false;
    this.redraw();
  }

  /** Выход из режима подтверждения: история возвращается на место. */
  exitConfirmMode(freezeAgain: boolean): void {
    this.emptyEnter = false;
    if (this.savedHistory !== null) {
      this.state.history = this.savedHistory;
      this.savedHistory = null;
      this.state.histIdx = -1;
    }
    if (freezeAgain) this.freeze();
    else this.redraw();
  }

  /**
   * Мастер первого запуска (L05): пустой Enter принимает значение по
   * умолчанию, поэтому редактор отправляет пустую строку, а не игнорирует её.
   */
  enterWizardMode(): void {
    this.wizardMode = true;
    this.frozen = false;
    this.redraw();
  }

  /** Выход из мастера: пустой Enter снова игнорируется (как в обычном чате). */
  exitWizardMode(): void {
    this.pasteBuf = null;
    this.state = initialState(this.state.history);
    this.wizardMode = false;
    this.redraw();
  }

  /**
   * Режим маскирования ввода (баг 1): для секретного ввода (API-ключ в мастере).
   * Символы отображаются «*», но в onSubmit уходит реальный текст.
   */
  enterMaskMode(): void {
    this.masked = true;
    this.frozen = false;
    this.redraw();
  }

  /** Выход из режима маскирования: обычный видимый ввод. */
  exitMaskMode(): void {
    if (this.masked) {
      this.state = initialState(this.state.history);
      this.pasteBuf = null;
    }
    this.masked = false;
    this.redraw();
  }

  /** Строка так, как она рисуется на экране (с учётом маскирования). */
  private dispLine(i: number): string {
    return display(this.state, i, this.masked);
  }

  /** Видимая ширина префикса текущей строки до курсора (с учётом маски). */
  private dispPrefixCells(): number {
    if (this.masked) return this.state.col; // одна кодовая единица = один «*»
    const prefix = this.state.lines[this.state.row]!.slice(0, this.state.col);
    return visWidth(
      this.dispLine(this.state.row).slice(
        0,
        prefix.replaceAll("\t", "    ").length,
      ),
    );
  }

  get isFrozen(): boolean {
    return this.frozen;
  }

  /** Текущая ширина терминала (переносы считаются по ней). */
  private cols(): number {
    return this.stdout.columns || 80;
  }

  /** Сколько физических строк займёт логическая строка блока (с префиксом). */
  private lineRows(text: string): number {
    return Math.max(
      1,
      Math.ceil((PROMPT_WIDTH + visWidth(text)) / this.cols()),
    );
  }

  /**
   * Физическая строка блока, на которой стоит курсор (1-based), и сумма
   * физических строк блока до неё включительно — для корректного стирания
   * при переносах длинных строк (L10).
   */
  private cursorGeometry(): { rowsAbove: number; curPhys: number } {
    let rowsAbove = 0;
    for (let i = 0; i < this.state.row; i++)
      rowsAbove += this.lineRows(this.dispLine(i));
    const cells = PROMPT_WIDTH + this.dispPrefixCells();
    const curPhys = Math.max(1, Math.ceil(cells / this.cols()));
    return { rowsAbove, curPhys };
  }

  private eraseBlock(): void {
    // Курсор после отрисовки находится ВНУТРИ блока (row, col): поднимаемся к
    // его ФИЗИЧЕСКОЙ строке (учитывая переносы длинных строк) и затираем всё
    // вниз вместе с блоком. Подъём на всю высоту блока (старый баг) сдвигал
    // стирание выше начала блока и съело бы экран/меню сверху вниз.
    if (!this.drawn) return;
    this.stdout.write(this.eraseSeq());
  }

  private redraw(): void {
    if (this.frozen || !this.started) return;
    const erase = this.eraseSeq();
    const text = renderEditor(this.state, this.masked);
    // Позиция курсора: физическая строка (row, col) с учётом переносов и
    // видимой ширины (широкие символы = 2 столбца; при маскировании каждый
    // символ — один «*» = 1 столбец). Весь кадр — одним write внутри
    // синхронизированного вывода (L19/L20/L21).
    const cols = this.cols();
    const { rowsAbove, curPhys } = this.cursorGeometry();
    let total = 0;
    for (let i = 0; i < this.state.lines.length; i++)
      total += this.lineRows(this.dispLine(i));
    const up = total - (rowsAbove + curPhys);
    const cells = PROMPT_WIDTH + this.dispPrefixCells();
    const colInRow = cells % cols === 0 ? cols : (cells % cols) + 1;
    const cursor = (up > 0 ? `\x1b[${up}A` : "") + "\r" + `\x1b[${colInRow}G`;
    this.stdout.write(SYNCH_BEGIN + erase + text + cursor + SYNCH_END);
    this.drawn = true;
    this.drawnUp = rowsAbove + curPhys - 1;
  }

  /** Sequence стирания предыдущего кадра (для Composition в одном write). */
  private eraseSeq(): string {
    if (!this.drawn) return "";
    this.drawn = false;
    const up = this.drawnUp;
    return (up > 0 ? `\x1b[${up}A` : "") + "\r\x1b[J";
  }
}

// U06: многострочный редактор, встроенный в экран: вставка (bracketed paste),
// история ↑/↓, Undo (Ctrl+Z), корректный курсор (кодовые пункты, переносы,
// широкие глифы), клавиатурное управление. Системные комбинации терминала не
// перехватываются: копирование текста остаётся возможным (мышь/маркеры — на
// стороне терминала), редактор забирает только свои клавиши.
//
// Ядро ввода — чистая applyKey(state, key) из editor.ts (покрыта юнит-тестами);
// здесь — TTY-обёртка поверх Screen: строки ввода и курсор рисует screen.
//
// Пункты ревью этапа 4:
// - п.1: bracketed paste берёт символы из key.sequence (key.name у Node
//   теряет регистр, пробел и табуляцию) и нормализует CRLF в один \n;
// - п.3: SGR/X10-мышь перехватывается MouseFilter ДО readline (Node не
//   парсит `\x1b[<...M` и отдаёт цифры редактору как текст — «мусор»);
// - п.4: позиция курсора считается экраном через единый layout ввода.

import readline from "node:readline";
import { Transform } from "node:stream";
import {
  applyKey,
  initialState,
  insertTextAtCursor,
  isPrintableKey,
  type EditorState,
  type KeyLike,
} from "./editor.ts";
import type { Screen } from "./screen.ts";
import type { MenuResult } from "./menus.ts";
import type { ImageAttachment } from "../types.ts";
import { checkImages, IMAGE_BYTE_BUDGET } from "../images.ts";

export interface ImagePrompt {
  images: readonly ImageAttachment[];
  display: string;
}

export interface ScreenInputOptions {
  onSubmit: (text: string, prompt?: ImagePrompt) => void;
  canSubmit?: (text: string) => boolean;
  onCancel: () => void;
  onEof: () => void;
  onClear: () => void;
  history?: string[];
  /** Этап 5 (N08): подтверждение пункта меню (Enter). */
  onMenuConfirm?: (value: string) => void;
  /** Этап 5 (N08): отмена меню (Esc / Ctrl+C в меню). */
  onMenuCancel?: () => void;
  /** Этап 5 (N08): палитра команд (Ctrl+P; в редакторе не используется). */
  onPalette?: () => void;
  onAgentMode?: () => void;
  onWorkspace?: () => void;
  onModels?: () => void;
  onConfirmModes?: () => void;
  onSearchProviders?: () => void;
  onPasteImage?: (allowText: boolean) => void;
  onPasteFiles?: (text: string) => boolean;
  onImageMenu?: () => void;
  onResize?: () => void;
}

const UNDO_LIMIT = 200;

/**
 * Slash-команды автодополнения (этап 5 final п.6): единый список для
 * Tab-дополнения и подсказки под вводом. Порядок — как в /help.
 */
export const SLASH_COMMANDS: readonly string[] = [
  "help",
  "clear",
  "reset",
  "resume",
  "session",
  "sessions",
  "exit",
  "q",
  "reasoning",
  "tools",
  "history",
  "status",
  "model",
  "mode",
  "confirm",
  "image",
  "jobs",
  "search",
  "workspace",
  "settings",
  "set",
  "effort",
  "providers",
  "provider",
  "import-opencode",
];

interface Snapshot {
  lines: string[];
  row: number;
  col: number;
  images: readonly ImageAttachment[];
  histIdx: number;
  draft: string;
  draftImages: readonly ImageAttachment[];
}

// A NUL cannot be typed or pasted. Each one occupies a single editing position,
// so arrows and deletion treat the entire badge as one character. Literal labels
// such as "[Image 1]" in pasted text or history never become attachments.
const IMAGE = "\0";

function countImages(text: string): number {
  return text.split(IMAGE).length - 1;
}

function imagesBeforeCursor(state: EditorState): number {
  let count = 0;
  for (let i = 0; i < state.row; i++) count += countImages(state.lines[i]!);
  return count + countImages(state.lines[state.row]!.slice(0, state.col));
}

function displayDraft(state: EditorState) {
  const spans: Map<number, number>[] = [];
  let col = state.col, number = 0;
  const lines = state.lines.map((line, row) => {
    let extra = 0;
    const widths = new Map<number, number>();
    spans.push(widths);
    return line.replaceAll(IMAGE, (_, at: number) => {
      const label = `[Image ${++number}]`;
      const prefix = at > 0 && !/[\s\0]/.test(line[at - 1]!) ? " " : "";
      const suffix = /\s/.test(line[at + 1] ?? "") ? "" : " ";
      widths.set(at + extra + prefix.length, label.length);
      const replacement = prefix + label + suffix;
      extra += replacement.length - 1;
      if (row === state.row && at < state.col) col += replacement.length - 1;
      return replacement;
    });
  });
  return { lines, spans, col };
}

/**
 * Фильтр мыши (п.3 ревью): вырезает SGR (1006) и X10-последовательности мыши
 * из потока ДО readline — Node их не парсит и отдаёт по частям как клавиши
 * (`\x1b[<`, «6», «4», …, «M»), что печаталось в редактор. Колесо (кнопки
 * 64/65 SGR) преобразуется в прокрутку; клики/drag игнорируются (управление
 * остаётся клавиатурным). Байтовый уровень — UTF-8 не рвётся.
 *
  * Границы чанков (ревью-2, п.1): хвосты `\x1b` и `\x1b[` удерживаются до
  * прихода следующего чанка — иначе SGR-последовательность, разрезанная сразу
  * после ESC, протекала в редактор как «64;10;10M». Одиночный Esc не теряется:
  * удержанный `\x1b` сбрасывается в поток через ESC_FLUSH_MS, если продолжения
  * не было (реальный Esc шлётся одним байтом). Неполная мышиная последовательность
  * держится до continuations (этап 5 final п.11: без тайма — fragment с
  * задержкой больше окна раньше утекал как текст).
 */
// Этап 5 final п.11 (разрыв при задержке >12 мс): НЕПОЛНЫЕ CSI/мышиные хвосты
// держатся до continuations без таймера (иначе fragment с задержкой утекал в
// редактор); ОДИНОЧНЫЙ Esc (ровно `\x1b`) сбрасывается через ESC_FLUSH_MS —
// задержка отмены остаётся предсказуемой (окно поднято 12→120 мс: разрыв
// последовательностей с задержкой между чанками до 120 мс больше не ломает
// SGR/CSI; полный бюджет Esc = 120 мс + readline escapeCodeTimeout 500 мс).
const ESC_FLUSH_MS = 120; // окно удержания ОДИНОЧНОГО ESC (мс)

class MouseFilter extends Transform {
  private buf: Buffer = Buffer.alloc(0);
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly onWheel: (dir: -1 | 1) => void;
  private readonly onClick: (col: number, row: number) => void;

  constructor(onWheel: (dir: -1 | 1) => void, onClick: (col: number, row: number) => void) {
    super();
    this.onWheel = onWheel;
    this.onClick = onClick;
  }

  override _transform(
    chunk: Buffer,
    _enc: BufferEncoding,
    cb: (err?: Error | null, data?: Buffer) => void,
  ): void {
    this.cancelFlush();
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const parts: Buffer[] = [];
    let i = 0;
    let consumed = 0;
    for (;;) {
      const sgr = this.buf.indexOf("\x1b[<", i);
      const x10 = this.buf.indexOf("\x1b[M", i);
      let start = -1;
      let isSgr = false;
      if (sgr >= 0 && (x10 < 0 || sgr < x10)) {
        start = sgr;
        isSgr = true;
      } else if (x10 >= 0) {
        start = x10;
        isSgr = false;
      }
      if (start < 0) {
        parts.push(this.buf.subarray(i));
        consumed = this.buf.length;
        break;
      }
      parts.push(this.buf.subarray(i, start));
      if (isSgr) {
        let j = start + 3;
        let valid = true;
        while (j < this.buf.length) {
          const c = this.buf[j]!;
          if (c === 0x4d || c === 0x6d) break; // терминатор M/m
          if ((c >= 0x30 && c <= 0x39) || c === 0x3b) {
            j++; // цифры и ';' — параметры SGR
            continue;
          }
          valid = false;
          break;
        }
        if (valid && j >= this.buf.length) {
          consumed = start; // неполная последовательность — держим до chunks
          break;
        }
        if (!valid) {
          // После `\x1b[<` мусор — это не мышиная последовательность:
          // снимаем удержание и пропускаем байты как есть (ввод не глохнет).
          parts.push(this.buf.subarray(i, start + 2));
          i = start + 2;
          continue;
        }
        const end = j + 1;
        const seq = this.buf.toString("latin1", start, end);
        const m = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(seq);
        if (m) {
          const btn = Number(m[1]);
          if (btn === 64) this.onWheel(-1);
          else if (btn === 65) this.onWheel(1);
          else if (btn === 0 && m[4] === "M") this.onClick(Number(m[2]) - 1, Number(m[3]) - 1);
        }
        i = end;
        consumed = end;
      } else {
        if (this.buf.length < start + 6) {
          consumed = start; // X10: не все 3 байта payload пришли
          break;
        }
        i = start + 6;
        consumed = i;
      }
    }
    let out = Buffer.concat(parts);
    let rest = this.buf.subarray(consumed);
    // Хвост `\x1b` или `\x1b[` — возможное начало CSI-последовательности,
    // разрезанного между чанками: держим до следующего чанка или таймера.
    if (out.length >= 2 && out[out.length - 2] === 0x1b && out[out.length - 1] === 0x5b) {
      rest = Buffer.concat([out.subarray(out.length - 2), rest]);
      out = out.subarray(0, out.length - 2);
    } else if (out.length >= 1 && out[out.length - 1] === 0x1b) {
      rest = Buffer.concat([out.subarray(out.length - 1), rest]);
      out = out.subarray(0, out.length - 1);
    }
    this.buf = rest;
    if (this.buf.length > 0) this.armFlush();
    cb(null, out.length ? out : undefined);
  }

  override _flush(cb: (err?: Error | null) => void): void {
    this.cancelFlush();
    // Поток закрыт: недостижимый хвост — отбрасываем (данные мыши/обрывок).
    this.buf = Buffer.alloc(0);
    cb();
  }

  private armFlush(): void {
    if (this.flushTimer !== null) return;
    // Этап 5 final п.11: таймер ставится ТОЛЬКО на одиночный `\x1b`. Неполные
    // CSI/мышиные хвосты держатся до следующего чанка (или dispose) — им
    // нельзя «сдаться» по таймеру: разрезанный fragment при задержке > окна
    // иначе утекал бы в редактор как текст.
    if (this.buf.length !== 1 || this.buf[0] !== 0x1b) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (this.buf.length !== 1 || this.buf[0] !== 0x1b) return;
      this.buf = Buffer.alloc(0);
      this.push(Buffer.from([0x1b]));
    }, ESC_FLUSH_MS);
  }

  private cancelFlush(): void {
    if (this.flushTimer === null) return;
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }

  /** Снять удержанные байты и таймер (при остановке ввода). */
  dispose(): void {
    this.cancelFlush();
    this.buf = Buffer.alloc(0);
  }
}

/** Клавиши, мутирующие содержимое (для Undo-снапшота). */
function isMutating(key: KeyLike): boolean {
  if (isPrintableKey(key)) return true;
  if (key.name === undefined && key.sequence && key.sequence >= " ") return true;
  switch (key.name) {
    case "space":
    case "backspace":
    case "delete":
      return true;
    case "enter":
    case "return":
      return Boolean(key.meta || key.ctrl); // Alt/Ctrl+Enter — новая строка
    case "u":
    case "k":
    case "d":
    case "w":
      return Boolean(key.ctrl);
    default:
      return false;
  }
}

export class ScreenInput {
  private stdin: NodeJS.ReadStream & { setRawMode?: (on: boolean) => void };
  private stdout: NodeJS.WriteStream;
  private screen: Screen;
  private opts: ScreenInputOptions;
  private state: EditorState;
  private undoStack: Snapshot[] = [];
  private images: readonly ImageAttachment[] = [];
  private draftImages: readonly ImageAttachment[] = [];
  private imageBytes = 0;
  private started = false;
  private frozen = false;
  private emptyEnter = false;
  private wizardMode = false;
  private masked = false;
  /** Этап 5 (N02/N05/N08/N09): открыто меню — клавиши уходят меню, не редактору. */
  private menuMode = false;
  private menuKeyHandler: ((key: KeyLike) => MenuResult) | null = null;
  private pasteBuf: string[] | null = null;
  /** Внутри paste: предыдущий символ был \r (CRLF → один \n). */
  private pasteCR = false;
  private savedHistory: string[] | null = null;
  private filter: MouseFilter | null = null;

  constructor(
    screen: Screen,
    stdin: NodeJS.ReadStream & { setRawMode?: (on: boolean) => void },
    stdout: NodeJS.WriteStream,
    opts: ScreenInputOptions,
  ) {
    this.screen = screen;
    this.stdin = stdin;
    this.stdout = stdout;
    this.opts = opts;
    this.state = initialState(opts.history ?? []);
    this.sync();
  }

  get currentState(): EditorState {
    return this.state;
  }

  get isFrozen(): boolean {
    return this.frozen;
  }

  get attachments(): readonly ImageAttachment[] {
    return this.images;
  }

  insertImages(added: readonly ImageAttachment[]): void {
    if (!added.length) return;
    const index = imagesBeforeCursor(this.state);
    const images = [...this.images.slice(0, index), ...added, ...this.images.slice(index)];
    checkImages(images);
    // Undo snapshots share the pixel data. Bound retention when large images are
    // repeatedly deleted and replaced without submitting the draft.
    this.imageBytes += added.reduce((sum, image) => sum + image.bytes, 0);
    if (this.imageBytes > IMAGE_BYTE_BUDGET) {
      this.undoStack = [];
      this.imageBytes = images.reduce((sum, image) => sum + image.bytes, 0);
    }
    this.pushUndo();
    this.images = images;
    insertTextAtCursor(this.state, IMAGE.repeat(added.length));
    this.sync();
  }

  /** A Windows clipboard read can finish after the user has typed the next few characters. */
  pasteTarget(): (add: () => void) => void {
    const state = this.state;
    const { row, col, histIdx } = state;
    const line = state.lines[row]!;
    return (add) => {
      if (this.state !== state || state.histIdx !== histIdx) return;
      const current = state.lines[row]!;
      const typed = state.col - col;
      // Reinsert before newly typed text only when the original surroundings still match.
      if (state.row !== row || typed <= 0 || current.slice(0, col) + current.slice(state.col) !== line) {
        add();
        return;
      }
      state.col = col;
      try {
        add();
      } finally {
        state.col += typed;
        this.sync();
      }
    };
  }

  clearImages(): void {
    if (this.images.length) {
      this.state.col -= countImages(this.state.lines[this.state.row]!.slice(0, this.state.col));
      this.state.lines = this.state.lines.map((line) => line.replaceAll(IMAGE, ""));
    }
    this.state.draft = this.state.draft.replaceAll(IMAGE, "");
    this.images = this.draftImages = [];
    this.imageBytes = 0;
    this.undoStack = [];
    this.sync();
  }

  /** Keep normal editing state separate from a modal path/setting prompt. */
  suspendDraft(): () => void {
    const state = this.state, undo = this.undoStack, images = this.images, draft = this.draftImages, bytes = this.imageBytes;
    this.setValue("");
    return () => {
      this.state = state;
      this.undoStack = undo;
      this.images = images;
      this.draftImages = draft;
      this.imageBytes = bytes;
      this.sync();
    };
  }

  insertPaste(text: string): void {
    if (!text) return;
    if (!this.wizardMode && !this.masked && !this.emptyEnter && !this.screen.commandPrompt
      && !this.state.lines[0]?.replaceAll(IMAGE, "").trimStart().startsWith("/") && this.opts.onPasteFiles?.(text)) return;
    this.insertDraftText(text);
  }

  insertDraftText(text: string): void {
    this.pushUndo();
    insertTextAtCursor(this.state, text.replaceAll(IMAGE, ""));
    this.sync();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    // Мышь фильтруется ДО readline (п.3): keypress больше не видит `\x1b[<...`.
    this.filter = new MouseFilter(this.onWheel, (col, row) => this.screen.activateAt(col, row));
    this.stdin.pipe(this.filter);
    readline.emitKeypressEvents(this.filter);
    this.filter.on("keypress", this.onKey);
    this.stdin.once("end", this.opts.onEof);
    this.stdin.once("close", this.opts.onEof);
    this.stdin.setRawMode?.(true);
    if (this.stdout.isTTY) this.stdout.write("\x1b[?2004h");
    this.stdout.on?.("resize", this.onResize);
    this.sync();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    if (this.filter) {
      this.stdin.unpipe(this.filter);
      this.filter.removeAllListeners();
      this.filter.dispose();
    }
    this.filter = null;
    this.stdin.off("end", this.opts.onEof);
    this.stdin.off("close", this.opts.onEof);
    this.stdin.setRawMode?.(false);
    if (this.stdout.isTTY) this.stdout.write("\x1b[?2004l");
    this.stdout.off?.("resize", this.onResize);
    this.pasteBuf = null;
  }

  /** Колесо мыши (SGR 64/65): прокрутка истории (U05/U07). */
  private onWheel = (dir: -1 | 1): void => {
    if (this.menuMode) {
      this.menuKeyHandler?.({ name: dir < 0 ? "up" : "down" });
      return;
    }
    this.screen.scrollBy(dir * 3);
    this.screen.render();
  };

  private onResize = (): void => {
    if (this.opts.onResize) this.opts.onResize();
    else this.sync();
  };

  /** Перенести состояние ввода в screen и перерисовать кадр. */
  private sync(): void {
    if (this.frozen) return;
    const draft = this.images.length && !this.masked ? displayDraft(this.state) : undefined;
    this.screen.inputImages = draft?.spans;
    this.screen.inputLines = draft?.lines ?? this.state.lines.map((l) =>
      this.masked ? "*".repeat(l.length) : l,
    );
    // Плейсхолдер пустого ввода (PDF стр. 02): только в «чатовом» режиме.
    const empty = this.state.lines.length === 1 && this.state.lines[0] === "";
    this.screen.inputPlaceholder =
      !this.masked && empty && !this.emptyEnter && !this.wizardMode
        ? "спросите что угодно…"
        : "";
    // Slash-подсказка (этап 5 final п.6): совпадения команд под вводом.
    this.screen.inputHint = this.slashHint();
    this.updateCursor(draft?.col ?? this.state.col);
    this.screen.render();
  }

  /**
   * Slash-автодополнение (этап 5 final п.6): Tab циклически дополняет слово
   * «/ком...» до общего префикса, затем — следующий вариант. Работает только
   * на одиночной строке, начинающейся с "/" без аргументов.
   */
  private slashCycle = "";
  private completeSlash(): void {
    if (this.state.lines.length !== 1) return;
    const line = this.state.lines[0] ?? "";
    const m = /^\/([a-z-]*)$/.exec(line);
    if (!m) return;
    const prefix = m[1]!.toLowerCase();
    const matches = SLASH_COMMANDS.filter((c) => c.startsWith(prefix));
    if (!matches.length) return;
    let next: string;
    if (matches.length === 1) {
      next = matches[0]!;
    } else {
      let common = matches[0]!;
      for (const c of matches) {
        while (!c.startsWith(common)) common = common.slice(0, -1);
      }
      if (common.length > prefix.length) {
        next = common;
      } else {
        const idx = matches.indexOf(this.slashCycle.slice(1));
        next = matches[(idx + 1) % matches.length]!;
      }
    }
    this.pushUndo();
    this.slashCycle = "/" + next;
    this.state.lines[0] = "/" + next;
    this.state.col = this.state.lines[0]!.length;
    this.sync();
  }

  /** Строка подсказки slash-совпадений (пустая — подсказки нет). */
  private slashHint(): string {
    if (this.masked) return "";
    if (this.state.lines.length !== 1) return "";
    const line = this.state.lines[0] ?? "";
    const m = /^\/([a-z-]*)$/i.exec(line);
    if (!m) return "";
    const matches = SLASH_COMMANDS.filter((c) => c.startsWith(m[1]!.toLowerCase()));
    if (!matches.length) return "";
    return "  " + matches.map((c) => "/" + c).join("   ") + "   · Tab — автодополнение";
  }

  /** Позиция аппаратного курсора: единый layout экрана (п.4 ревью). */
  private updateCursor(col: number): void {
    this.screen.inputCursor = {
      line: this.state.row,
      col,
      masked: this.masked,
    };
  }

  private pushUndo(): void {
    this.undoStack.push({
      lines: [...this.state.lines],
      row: this.state.row,
      col: this.state.col,
      images: this.images,
      histIdx: this.state.histIdx,
      draft: this.state.draft,
      draftImages: this.draftImages,
    });
    if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
  }

  private undo(): void {
    const snap = this.undoStack.pop();
    if (!snap) return;
    this.state.lines = snap.lines;
    this.state.row = snap.row;
    this.state.col = snap.col;
    this.images = snap.images;
    this.state.histIdx = snap.histIdx;
    this.state.draft = snap.draft;
    this.draftImages = snap.draftImages;
    this.sync();
  }

  private onKey = (_str: string, key: KeyLike | undefined): void => {
    if (!key) return;

    // Колесо мыши (SGR 1006) через MouseFilter; ветка оставлена как защита
    // для синтезированных событий (реальный поток фильтруется до keypress).
    const seq = key.sequence ?? "";
    if (this.emptyEnter && key.ctrl && (key.name === "p" || key.name === "l")) return;
    if (seq.startsWith("\x1b[<")) {
      const m = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(seq);
      if (m) {
        const btn = Number(m[1]);
        if (btn === 64) this.onWheel(-1);
        else if (btn === 65) this.onWheel(1);
        this.screen.render();
      }
      return;
    }

    // Ctrl+P открывает палитру и закрывает её повторным нажатием.
    if (key.ctrl && key.name === "p") {
      this.opts.onPalette?.();
      return;
    }

    // Пока открыт отдельный экран меню, клавиши и колесо управляют списком.
    if (this.menuMode && this.menuKeyHandler) {
      // Ctrl+C в меню — отмена меню (смысл Esc), а не выход из приложения.
      if (key.ctrl && key.name === "c") {
        this.opts.onMenuCancel?.();
        return;
      }
      // Bracketed paste внутри меню: содержимое идёт в фильтр (переносы —
      // пробелы, управляющие отбрасываются; тот же контракт, что у редактора).
      if (key.name === "paste-start" || seq === "\x1b[200~") {
        this.pasteBuf = [];
        return;
      }
      if (key.name === "paste-end" || seq === "\x1b[201~") {
        const text = this.pasteBuf?.join("") ?? "";
        this.pasteBuf = null;
        if (text) this.menuKeyHandler({ name: undefined, sequence: text });
        return;
      }
      if (this.pasteBuf !== null) {
        const raw = key.sequence ?? "";
        if (raw === "\r") this.pasteBuf.push(" ");
        else {
          // eslint-disable-next-line no-control-regex
          const cleaned = raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]/g, "");
          if (cleaned) this.pasteBuf.push(cleaned);
        }
        return;
      }
      const res = this.menuKeyHandler(key);
      if (res.type === "confirm") this.opts.onMenuConfirm?.(res.value);
      else if (res.type === "cancel") this.opts.onMenuCancel?.();
      return;
    }

    if (key.ctrl && key.name === "o" && !this.wizardMode && !this.masked && !this.emptyEnter) {
      this.screen.activateVisible();
      return;
    }

    // Прокрутка истории (U05): ручная прокрутка уважается screen'ом.
    if (key.name === "pageup") {
      this.screen.scrollBy(-Math.max(1, this.screen.viewportRows() - 1));
      this.screen.render();
      return;
    }
    if (key.name === "pagedown") {
      this.screen.scrollBy(Math.max(1, this.screen.viewportRows() - 1));
      this.screen.render();
      return;
    }
    if (key.ctrl && (key.name === "home" || key.name === "end")) {
      if (key.name === "home") this.screen.scrollToBottom();
      this.screen.render();
      return;
    }

    // Bracketed paste (L10/U06; п.1 ревью): содержимое берём из key.sequence —
    // key.name у Node теряет регистр («H»→«h»), пробел («space») и табуляцию
    // («tab»); CRLF нормализуем в один \n.
    if (key.name === "paste-start" || seq === "\x1b[200~") {
      this.pasteBuf = [];
      this.pasteCR = false;
      return;
    }
    if (key.name === "paste-end" || seq === "\x1b[201~") {
      const text = this.pasteBuf?.join("") ?? "";
      this.pasteBuf = null;
      this.pasteCR = false;
      this.insertPaste(text);
      return;
    }
    if (this.pasteBuf !== null) {
      const raw = key.sequence ?? "";
      if (raw === "\r") {
        this.pasteBuf.push("\n");
        this.pasteCR = true;
      } else if (raw === "\n") {
        if (!this.pasteCR) this.pasteBuf.push("\n");
        this.pasteCR = false;
      } else {
        this.pasteCR = false;
        // Вставка — текст: управляющие C0/C1-символы отбрасываем, \t сохраняем.
        // eslint-disable-next-line no-control-regex
        const cleaned = raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]/g, "");
        if (cleaned) this.pasteBuf.push(cleaned);
      }
      return;
    }

    // Undo (U06): Ctrl+Z.
    if (key.ctrl && key.name === "z") {
      this.undo();
      return;
    }

    const empty = this.state.lines.length === 1 && this.state.lines[0] === "";
    const dialogInput = this.wizardMode || this.emptyEnter || this.screen.commandPrompt !== null;
    const shortcuts = !this.masked && !dialogInput;
    if (shortcuts && (key.ctrl || key.meta) && key.name === "v" && this.opts.onPasteImage) {
      this.opts.onPasteImage(Boolean(key.ctrl));
      return;
    }
    if (shortcuts && key.meta && key.name === "i" && this.opts.onImageMenu) {
      this.opts.onImageMenu();
      return;
    }
    if (shortcuts && empty && key.ctrl && key.name === "w" && this.opts.onWorkspace) {
      this.opts.onWorkspace();
      return;
    }
    if (shortcuts && key.meta && key.name === "m" && this.opts.onModels) {
      this.opts.onModels();
      return;
    }
    if (shortcuts && key.meta && key.name === "c" && this.opts.onConfirmModes) {
      this.opts.onConfirmModes();
      return;
    }
    if (shortcuts && key.meta && key.name === "s" && this.opts.onSearchProviders) {
      this.opts.onSearchProviders();
      return;
    }
    if (key.name === "tab") {
      if (shortcuts) {
        if (!key.shift && this.state.lines[0]?.startsWith("/")) this.completeSlash();
        else this.opts.onAgentMode?.();
      }
      return;
    }

    // Заморозка (стриминг): состояние может меняться (как в LineEditor), но
    // на экран не пишем — иначе ввод слился бы с потоком ответа.
    const editing = isMutating(key);
    if (editing) this.pushUndo();
    const histIdx = this.state.histIdx;
    let action = applyKey(this.state, key);
    if (histIdx !== this.state.histIdx) {
      if (histIdx === -1) this.draftImages = this.images;
      this.images = this.state.histIdx === -1 ? this.draftImages : [];
    } else if (editing && this.images.length && (key.ctrl || key.name === "delete" || key.name === "backspace")) {
      const removed = this.images.length - countImages(this.state.lines.join(""));
      if (removed > 0) {
        const at = imagesBeforeCursor(this.state);
        this.images = [...this.images.slice(0, at), ...this.images.slice(at + removed)];
      }
    }

    if (action.type === "none" && dialogInput && (key.name === "escape" || key.name === "esc")) {
      this.opts.onCancel?.();
      return;
    }
    // В диалоге смысл пустого Enter определяет обработчик текущего шага.
    if (
      action.type === "none" &&
      dialogInput &&
      (key.name === "enter" || key.name === "return") &&
      this.state.lines.join("\n") === ""
    ) {
      action = { type: "submit", text: "" };
    }

    switch (action.type) {
      case "submit": {
        let text = action.text.replace(/\0+/g, " ");
        if (!dialogInput && this.opts.canSubmit?.(text) === false) return;
        const prompt = this.images.length ? { images: this.images, display: displayDraft(this.state).lines.join("\n").trim() } : undefined;
        if (prompt && !text.trimStart().startsWith("/")) {
          // Preserve the association of interleaved captions with their pictures.
          const sections = action.text.split(IMAGE).map((part) => part.trim());
          if (sections.slice(1, -1).some(Boolean) || (sections[0] && sections.at(-1))) text = prompt.display;
        }
        this.state = initialState(this.state.history);
        this.images = this.draftImages = [];
        this.imageBytes = 0;
        this.undoStack = [];
        // Сразу показать очищенное поле до того, как обработчик начнёт
        // добавлять блок запроса и стримить ответ.
        this.sync();
        this.opts.onSubmit(text, prompt);
        break;
      }
      case "cancel":
        this.opts.onCancel();
        break;
      case "eof": {
        this.state = initialState(this.state.history);
        this.undoStack = [];
        this.opts.onEof();
        break;
      }
      case "clear":
        this.opts.onClear();
        this.sync();
        break;
      default:
        this.sync();
    }
  };

  setValue(text: string): void {
    this.state = initialState(this.state.history);
    this.images = this.draftImages = [];
    this.imageBytes = 0;
    this.state.lines = text ? text.split("\n") : [""];
    this.state.row = this.state.lines.length - 1;
    this.state.col = this.state.lines[this.state.row].length;
    this.undoStack = [];
    this.sync();
  }

  addHistory(text: string): void {
    this.state.history.push(text);
    this.state.histIdx = -1;
    this.state.draft = "";
  }

  freeze(): void {
    if (this.frozen) return;
    this.frozen = true;
  }

  unfreeze(): void {
    if (!this.frozen) return;
    this.frozen = false;
    this.sync();
  }

  enterConfirmMode(): void {
    this.savedHistory = this.state.history;
    this.state = initialState([]);
    this.undoStack = [];
    this.emptyEnter = true;
    this.frozen = false;
    this.sync();
  }

  exitConfirmMode(freezeAgain: boolean): void {
    this.emptyEnter = false;
    if (this.savedHistory !== null) {
      this.state.history = this.savedHistory;
      this.savedHistory = null;
      this.state.histIdx = -1;
    }
    if (freezeAgain) this.freeze();
    else this.sync();
  }

  enterWizardMode(): void {
    this.wizardMode = true;
    this.frozen = false;
    this.sync();
  }

  exitWizardMode(): void {
    this.wizardMode = false;
    this.sync();
  }

  enterMaskMode(): void {
    this.masked = true;
    this.frozen = false;
    this.sync();
  }

  exitMaskMode(): void {
    this.masked = false;
    this.sync();
  }

  /**
   * Этап 5 (N02/N05/N08/N09): режим меню — все клавиши уходят onKey-обработчику
   * меню; черновик ввода сохраняется и возвращается после закрытия меню.
   */
  enterMenuMode(onKey: (key: KeyLike) => MenuResult): void {
    this.menuMode = true;
    this.menuKeyHandler = onKey;
    this.frozen = false;
  }

  exitMenuMode(): void {
    this.menuMode = false;
    this.menuKeyHandler = null;
    this.sync();
  }

  get inMenuMode(): boolean {
    return this.menuMode;
  }
}

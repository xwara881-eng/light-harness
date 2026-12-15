// Экран хранит физические строки блоков и индекс их смещений. Кадр читает
// только видимое окно. Изменение хвоста не требует обхода всей сессии.
import { colorsEnabled, expandTabs, sanitizeExternal, SYNCH_BEGIN, SYNCH_END, truncateVisual, visibleLen } from "./style.ts";
import { paint, bgPrefix, fgPrefix, RESET, BOLD, type ThemeRole } from "./theme.ts";
import { BAR_WIDTH, fitSides, grid, layoutInputLines, surfaceRow, wrapStyled, type InputSeg } from "./layout.ts";
import type { Menu } from "./menus.ts";

export { BAR_WIDTH, CONTENT_MAX, fitSides, layoutInputLines, surfaceRow, wrapStyled, type InputSeg } from "./layout.ts";
export interface ScreenSink { write(chunk: string): void }
export interface ScreenOptions { cols: () => number; rows: () => number }
export type BlockKind = "user" | "assistant" | "progress" | "thinking" | "reasoning" | "tool" | "system" | "stats" | "error";
export interface BlockDecor { bar: ThemeRole | null; surface: ThemeRole | null; pad: boolean }
export interface Block {
  kind: BlockKind;
  lines: string[];
  decor?: BlockDecor;
  activate?: () => void;
  trailing?: string;
  preview?: string[];
  children?: Block[];
  reflow?: (width: number) => string[];
  phys?: string[];
  physLayout?: ReturnType<typeof grid>;
  index?: number;
}

const PLAIN: BlockDecor = { bar: null, surface: null, pad: false };
const MESSAGE: BlockDecor = { bar: "accent", surface: "surface", pad: true };
const ERROR: BlockDecor = { bar: "error", surface: null, pad: false };
export const THINKING_DECOR: BlockDecor = { bar: "thinking", surface: "surface", pad: true };
export function decorOf(b: Block): BlockDecor {
  return b.decor ?? (b.kind === "user" ? MESSAGE : b.kind === "error" ? ERROR : PLAIN);
}
export function isFramed(b: Block): boolean { return decorOf(b).pad; }

function barPrefix(role: ThemeRole = "accent"): string {
  return colorsEnabled() ? paint(role, "▎") + " " : "> ";
}

interface EditorLayout {
  left: number; w: number; top: number; rows: number; footer: number;
  segs: InputSeg[]; first: number; cursor: number; hint: boolean;
}

export class Screen {
  private sink: ScreenSink;
  private opts: ScreenOptions;
  private prev: string[] | null = null;
  private prevCols = 0;
  private lastCursor = "";
  private started = false;
  private offsets = [0];
  private layout = grid(0, 0);
  private history: Block[] = [];
  private targets = new Map<number, { left: number; end: number; offset: number; activate: () => void }>();

  headerLeft = "";
  headerRight = "";
  statusLeft = "";
  statusRight = "";
  statusLayout?: (width: number) => string;
  homeNotice: string[] = [];
  inputLines: string[] = [""];
  inputImages?: Map<number, number>[];
  inputFooterLeft = "";
  inputFooterRight = "";
  inputPlaceholder = "";
  inputHint = "";
  attachmentHint = "";
  menu: Menu | null = null;
  commandPrompt: string | null = null;
  confirmState: { text: string } | null = null;
  scroll = 0;
  follow = true;
  inputCursor: { line: number; col: number; masked: boolean } | null = null;

  constructor(sink: ScreenSink, opts: ScreenOptions) {
    this.sink = sink;
    this.opts = opts;
  }

  get cols(): number { return Math.max(1, this.opts.cols()); }
  get rows(): number { return Math.max(1, this.opts.rows()); }
  get margin(): number { return grid(this.cols, this.rows).left; }
  get homeActive(): boolean { return !this.blocks.length && !this.confirmState; }
  get blocks(): Block[] { return this.history; }
  set blocks(value: Block[]) {
    this.history = value;
    this.offsets.length = 1;
  }

  pushBlock(kind: BlockKind, lines: string[]): Block {
    const b = { kind, lines };
    this.blocks.push(b);
    return b;
  }

  private invalidate(index: number): void {
    this.offsets.length = Math.min(index + 1, this.offsets.length);
  }

  insertAfter(anchor: Block, kind: BlockKind, lines: string[]): Block {
    const b = { kind, lines };
    const index = this.blocks.indexOf(anchor) + 1;
    this.blocks.splice(index, 0, b);
    this.invalidate(index);
    return b;
  }

  updateBlock(b: Block, lines: string[]): void {
    if (b.index !== undefined && this.blocks[b.index] === b) this.invalidate(b.index);
    // Сохраняем готовый префикс при дописывании потока, в том числе если
    // последняя, ещё незавершённая логическая строка изменилась.
    const old = b.lines;
    if (b.phys && b.physLayout === this.layout && b.kind === "assistant" && !b.reflow && !b.decor && old.length <= lines.length) {
      let same = 0;
      while (same < old.length && old[same] === lines[same]) same++;
      if (same === old.length || (same === old.length - 1 && same > 0)) {
        if (same < old.length) b.phys.length -= this.segments(b, old[same]!, same).length;
        for (let i = same; i < lines.length; i++) this.appendRow(b, b.phys, lines[i]!, i);
      } else b.phys = undefined;
    } else b.phys = undefined;
    b.lines = lines;
  }

  removeBlock(b: Block): void {
    const i = this.blocks.indexOf(b);
    if (i < 0) return;
    this.blocks.splice(i, 1);
    this.invalidate(i);
  }

  replaceAfter(anchor: Block, remove: number, children: Block[]): void {
    const i = this.blocks.indexOf(anchor) + 1;
    if (!i) return;
    for (const child of children) child.phys = undefined;
    this.blocks.splice(i, remove, ...children);
    this.invalidate(i);
  }

  resetContent(): void {
    this.blocks = [];
    this.homeNotice = [];
    this.scroll = 0;
    this.follow = true;
    this.targets.clear();
  }

  private locate(pos: number): number {
    let lo = 0, hi = this.offsets.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.offsets[mid + 1]! <= pos) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private totalPhys(): number {
    const next = grid(this.cols, this.rows);
    let anchor = -1, within = 0;
    if (this.layout.w !== next.w || this.layout.left !== next.left) {
      if (!this.follow && this.scroll < this.offsets.at(-1)!) {
        anchor = this.locate(this.scroll);
        within = this.scroll - this.offsets[anchor]!;
      }
      this.layout = next;
      this.offsets.length = 1;
    }
    let total = this.offsets.at(-1)!;
    for (let i = this.offsets.length - 1; i < this.blocks.length; i++) {
      const b = this.blocks[i]!;
      b.index = i;
      if (!b.phys || b.physLayout !== this.layout) {
        b.phys = this.blockPhys(b);
        b.physLayout = this.layout;
      }
      if (i === anchor) this.scroll = total + Math.max(0, Math.min(within, b.phys.length - 1));
      total += b.phys.length;
      this.offsets.push(total);
    }
    return total;
  }

  private segments(b: Block, line: string, i: number): string[] {
    const { w, text } = this.layout;
    if (i === 0 && b.activate) return [b.trailing ? fitSides(line, b.trailing, w) : truncateVisual(line, w)];
    const prose = b.kind === "assistant" || b.kind === "progress" || b.kind === "reasoning";
    const avail = (prose ? text : w) - (decorOf(b).bar ? BAR_WIDTH + 1 : 0) - (b.kind === "reasoning" ? 2 : 0);
    if (!prose || !line) return wrapStyled(line, avail);
    const plain = line.replace(/\x1b\[[0-9;]*m/g, "");
    const mark = /^(\s*(?:[•–-]|\d+[.)]|│) )/.exec(plain)?.[0];
    if (!mark || mark.length >= avail - 4 || visibleLen(line) <= avail) return wrapStyled(line, avail);
    const parts = wrapStyled(line, avail - mark.length, plain.startsWith("  │ "));
    return parts.map((part, j) => j ? " ".repeat(mark.length) + part : part);
  }

  private appendRow(b: Block, rows: string[], line: string, index: number): void {
    for (const part of this.segments(b, line, index)) rows.push(this.decorRow(b, part));
  }

  private blockPhys(b: Block): string[] {
    const rows: string[] = [];
    if (b.reflow) b.lines = b.reflow(this.layout.text);
    if (!b.lines.length) return rows;
    if (isFramed(b)) rows.push(this.decorRow(b, ""));
    for (let i = 0; i < b.lines.length; i++) this.appendRow(b, rows, b.lines[i]!, i);
    if (b.preview) for (const s of b.preview) rows.push(this.decorRow(b, truncateVisual(s, this.layout.w)));
    if (isFramed(b)) rows.push(this.decorRow(b, ""));
    return rows;
  }

  private decorRow(b: Block, seg: string): string {
    const d = decorOf(b);
    if (b.kind === "reasoning") seg = "  " + seg;
    if (d.bar) seg = barPrefix(d.bar) + seg;
    if (d.surface) seg = surfaceRow(seg, this.layout.w, d.surface);
    return seg && this.layout.left ? " ".repeat(this.layout.left) + seg : seg;
  }

  maxScroll(): number { return Math.max(0, this.totalPhys() - this.viewportRows()); }
  scrollBy(n: number): void {
    const max = this.maxScroll();
    this.scroll = Math.min(max, Math.max(0, this.scroll + n));
    this.follow = this.scroll >= max;
  }
  scrollToBottom(): void { this.scroll = this.maxScroll(); this.follow = true; }
  scrollToBlock(block: Block): void {
    const max = this.maxScroll();
    this.scroll = Math.min(max, this.offsets[block.index ?? 0]!);
    this.follow = this.scroll === max;
  }

  private get bodyTop(): number { return this.rows >= 14 ? 2 : 1; }
  private get gap(): number { return this.rows >= 14 ? 1 : 0; }
  viewportRows(): number { return Math.max(1, this.inputStartRow() - this.bodyTop - this.gap); }
  inputStartRow(): number { return this.editorLayout().top; }
  inputRows(): number {
    const e = this.editorLayout();
    return e.footer - e.top + 1 + Number(e.hint);
  }

  private cachedLines?: string[];
  private cachedWidth = 0;
  private cachedSegs: InputSeg[] = [];

  private editorLayout(): EditorLayout {
    const C = this.cols, R = this.rows;
    const command = this.commandPrompt !== null;
    const home = !command && this.homeActive;
    const w = command ? Math.min(100, C - 2) : home ? Math.min(72, C) : grid(C, R).w;
    const left = Math.floor((C - w) / 2);
    const avail = w - BAR_WIDTH - (w >= 48 ? 1 : 0);
    if (this.cachedLines !== this.inputLines || this.cachedWidth !== avail) {
      this.cachedLines = this.inputLines;
      this.cachedWidth = avail;
      this.cachedSegs = layoutInputLines(this.inputLines, avail, this.inputImages);
    }
    let segs = this.cachedSegs;
    // На точной правой границе узкого поля курсор идёт на следующую
    // строку, иначе он закрывает последний символ или половину CJK-глифа.
    const last = segs.at(-1);
    if (last && last.line === this.inputCursor?.line && this.inputCursor.col === last.colStart + last.text.length
      && visibleLen(last.text) + BAR_WIDTH === w) {
      segs = [...segs, { text: "", colStart: this.inputCursor.col, line: last.line, row: segs.length }];
    }
    let cursor = segs.length - 1;
    const cur = this.inputCursor;
    if (cur) while (cursor > 0) {
      const s = segs[cursor]!;
      if (s.line < cur.line || (s.line === cur.line && s.colStart <= cur.col)) break;
      cursor--;
    }
    const hint = !command && !this.confirmState && !!(this.inputHint || this.attachmentHint) && R >= 10;
    const max = command ? R - 6 : home ? R - 7 - Number(hint) : Math.floor(R * 0.36);
    const rows = Math.max(1, Math.min(max, Math.max(segs.length, home && R >= 14 ? 3 : 1)));
    const first = Math.max(0, Math.min(segs.length - rows, cursor - Math.floor(rows / 2)));
    const gap = !command && !home && R >= 18 ? 1 : 0;
    const height = rows + 2 + (this.confirmState ? 0 : gap);
    let top = home || command ? Math.max(1, Math.floor((R - height - Number(hint)) / 2))
      : R - height - 1 - Number(hint);
    if (home && this.homeNotice.length) {
      const count = this.homeNotice.reduce((n, s) => n + wrapStyled(s, w).length, 0);
      top = Math.max(1, Math.min(top, R - height - Number(hint) - count - (R >= 16 ? 3 : 2)));
    }
    return { left, w, top, rows, footer: top + height - 1, first, cursor, segs, hint };
  }

  inputCursorPos(): { row: number; col: number } | null {
    if (!this.inputCursor || this.menu || this.rows < 8 || this.cols < 20) return null;
    const e = this.editorLayout();
    const seg = e.segs[e.cursor];
    if (!seg) return null;
    const prefix = visibleLen(seg.text.slice(0, this.inputCursor.col - seg.colStart));
    return { row: e.top + 1 + e.cursor - e.first, col: e.left + Math.min(e.w - 1, BAR_WIDTH + prefix) };
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.prev = null;
    this.lastCursor = "";
    this.sink.write("\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[2 q");
    this.render();
  }
  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.sink.write("\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[0 q\x1b[?1049l\x1b[0m");
  }

  activateAt(col: number, row: number): void {
    if (this.menu || !this.started) return;
    const target = this.targets.get(row);
    if (!target || col < target.left || col >= target.end) return;
    const before = this.maxScroll();
    target.activate();
    const after = this.maxScroll();
    if (after > before) this.scroll = Math.min(after, Math.max(this.scroll, target.offset - 1));
    this.follow = this.scroll >= after;
    this.render();
  }

  activateVisible(): void {
    const options = [...this.targets.entries()];
    const entry = options.find(([row]) => this.frameBlockAt(row)?.children) ?? options.at(-1);
    if (entry) this.activateAt(entry[1].left, entry[0]);
  }

  private frameBlockAt(row: number): Block | undefined {
    return this.blocks[this.locate(this.scroll + row - this.bodyTop)];
  }

  private drawBody(frame: string[]): void {
    const max = this.maxScroll();
    this.scroll = this.follow ? max : Math.min(max, this.scroll);
    let row = this.bodyTop;
    const end = row + this.viewportRows();
    for (let i = this.locate(this.scroll); row < end && i < this.blocks.length; i++) {
      const b = this.blocks[i]!;
      const offset = this.offsets[i]!;
      const phys = b.phys!;
      for (let j = Math.max(0, this.scroll - offset); row < end && j < phys.length; j++, row++) {
        frame[row] = phys[j]!;
        if (j === 0 && b.activate) {
          this.targets.set(row, { left: this.layout.left, end: visibleLen(frame[row]!), offset, activate: b.activate });
        }
      }
    }
  }

  private drawEditor(frame: string[], e: EditorLayout): void {
    const left = " ".repeat(e.left);
    const bar = barPrefix(this.confirmState ? "mode" : "accent");
    const field = (content: string) => left + surfaceRow(bar + content, e.w);
    if (this.confirmState) {
      frame[e.top] = field(paint("mode", sanitizeExternal(this.confirmState.text), BOLD));
      for (let n = 0; n < e.rows; n++) frame[e.top + 1 + n] = field(expandTabs(e.segs[e.first + n]?.text ?? ""));
      const hint = e.w >= 62 ? "y/да — разрешить · n/нет/Enter — отказать · Esc — прервать"
        : e.w >= 35 ? "y — да · Enter — нет · Esc отмена" : "y/N · Enter нет";
      frame[e.footer] = field(paint("secondary", hint));
      return;
    } else {
      for (let i = e.top; i < e.footer; i++) {
        const n = i - e.top - 1;
        const seg = n >= 0 && n < e.rows ? e.segs[e.first + n] : undefined;
        const input = seg?.text ?? "";
        const placeholder = n === 0 && this.homeActive && this.commandPrompt === null && e.segs.length === 1 && !input;
        const badges = seg && this.inputImages?.[seg.line];
        let line = expandTabs(input);
        if (badges?.size && seg) {
          // Apply ANSI only after measuring the text and expanding tabs.
          let offset = 0;
          line = line.replace(/\[Image \d+\]/g, (label) => {
            const index = input.indexOf(label, offset);
            offset = index + label.length;
            return badges.has(seg.colStart + index) ? paint("bg", label, bgPrefix("accent"), BOLD) : label;
          });
        }
        frame[i] = field(placeholder ? paint("secondary", this.inputPlaceholder) : line);
      }
    }
    if (this.commandPrompt !== null) {
      frame[e.top - 1] = left + paint("text", truncateVisual(sanitizeExternal(this.commandPrompt), e.w), BOLD);
      frame[e.footer] = field("");
      frame[e.footer + 1] = left + paint("secondary", truncateVisual("Enter — подтвердить · Esc — отмена", e.w));
      return;
    }
    let right = e.w >= 38 ? this.inputFooterRight : "";
    if (right && e.w >= 68) {
      const paste = process.platform === "win32" && e.w >= 94 ? "Alt+V вставка   " : "";
      right = paint("secondary", paste + "Alt+I файлы   Alt+S поиск   ") + right;
    }
    frame[e.footer] = field(fitSides(this.inputFooterLeft, right, e.w - BAR_WIDTH - 1));
    if (e.hint) frame[e.footer + 1] = left + paint("secondary", truncateVisual(this.inputHint || sanitizeExternal(this.attachmentHint), e.w));
  }

  frame(): string[] {
    const C = this.cols, R = this.rows;
    const frame: string[] = new Array(R).fill("");
    this.targets.clear();
    if (C < 20 || R < 8) {
      frame[0] = truncateVisual("Light Harness · 20×8", C - 1);
      return frame;
    }
    const { left, right } = grid(C, R);
    const indent = " ".repeat(left);
    if (this.menu) {
      const { notice, search } = this.menu.opts;
      const inset = R >= 12 ? 1 : 0;
      const bottom = R - (R >= 12 ? 2 : 1);
      const budget = bottom - inset - Number(!!notice) - (search === false ? 3 : 4);
      const lines = this.menu.lines(Math.max(1, budget), right, true);
      frame[bottom] = indent + truncateVisual(lines.pop() ?? "", right);
      for (let i = 0; i < Math.min(lines.length, bottom - inset); i++) frame[inset + i] = indent + truncateVisual(lines[i]!, right);
      if (notice) frame[bottom - 1] = indent + paint("secondary", truncateVisual(sanitizeExternal(notice), right));
      return frame;
    }
    const e = this.editorLayout();
    const command = this.commandPrompt !== null;
    if (!command && !this.homeActive) {
      frame[0] = indent + fitSides(this.headerLeft, this.headerRight, right);
      this.drawBody(frame);
    }
    this.drawEditor(frame, e);
    if (this.homeActive || command) {
      const pad = " ".repeat(e.left);
      let y = e.footer + 1 + Number(e.hint);
      if (!command) {
        const title = paint("text", "Light Harness 1.0", BOLD);
        frame[Math.max(0, e.top - 2)] = " ".repeat(Math.floor((C - visibleLen(title)) / 2)) + title;
        const keys = e.w >= 62
          ? fitSides("Ctrl+P команды  Ctrl+W папка", "Alt+M модели  Alt+C подтверждения", e.w)
          : fitSides("Ctrl+P · Ctrl+W", "Alt+M · Alt+C", e.w);
        if (R >= 16 && !e.hint) y++;
        if (y < R - 1) frame[y++] = pad + paint("secondary", keys);
      } else y++;
      if (R >= 18 && this.homeNotice.length < R - y - 1) y++;
      for (const line of this.homeNotice) {
        for (const part of wrapStyled(line, e.w)) if (y < R - 1) frame[y++] = pad + part;
      }
    }
    if (!command) frame[R - 1] = indent + (this.statusLayout?.(right) ?? fitSides(this.statusLeft, this.statusRight, right));
    return frame;
  }

  render(): void {
    if (!this.started) return;
    const frame = this.frame();
    const base = fgPrefix("text") + bgPrefix("bg");
    let out = this.prev === null ? base + "\x1b[2J" : "";
    // После resize терминал может сам переразбить даже неизменившиеся строки.
    const resized = this.prevCols !== this.cols || this.prev?.length !== frame.length;
    for (let r = 0; r < frame.length; r++) {
      const line = frame[r]!;
      if (!resized && line === this.prev?.[r]) continue;
      // EL на последней ячейке стирает символ в эмуляторах с delayed wrap.
      const content = colorsEnabled() ? line : line.trimEnd();
      const full = content.length >= this.cols && visibleLen(content) >= this.cols;
      out += `\x1b[${r + 1}H` + base + content.replaceAll(RESET, RESET + base) + (full ? "" : "\x1b[K");
    }
    const cursor = this.inputCursorPos();
    const pos = cursor ? `\x1b[${cursor.row + 1}H\x1b[${cursor.col + 1}G` : "";
    if (out || pos !== this.lastCursor) {
      if (!cursor) out += "\x1b[?25l";
      else out += pos + (!this.lastCursor ? "\x1b[?25h" : "");
      this.sink.write(SYNCH_BEGIN + out + SYNCH_END);
    }
    this.lastCursor = pos;
    this.prev = frame;
    this.prevCols = this.cols;
  }
}

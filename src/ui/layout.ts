// Все размеры в ячейках терминала. Рабочая область может быть шире текста.
import { charWidth, colorsEnabled, glyphs, truncateVisual, visibleLen } from "./style.ts";
import { bgPrefix, RESET, type ThemeRole } from "./theme.ts";

export const BAR_WIDTH = 2;
export const CONTENT_MAX = 120;

export function grid(cols: number, rows: number) {
  const edge = Math.min(4, Math.max(0, Math.floor((cols - 80) / 6)));
  // Высокие окна позволяют увеличить поверхность редактора и ширину аргументов.
  const limit = CONTENT_MAX + Math.min(40, Math.max(0, rows - 30) * 3);
  const left = Math.max(edge, Math.floor((cols - limit) / 2));
  const w = cols - 2 * left;
  return { left, w, text: Math.min(w, 110), right: w - (left ? 0 : 1) };
}

export interface InputSeg {
  text: string;
  line: number;
  row: number;
  colStart: number; // UTF-16, как в EditorState
}

export function layoutInputLines(lines: string[], avail: number, images?: Map<number, number>[]): InputSeg[] {
  const segs: InputSeg[] = [];
  const width = Math.max(4, avail);
  for (let line = 0; line < lines.length; line++) {
    const text = lines[line]!;
    let colStart = 0;
    if (visibleLen(text) > width) {
      let i = 0, w = 0;
      for (const ch of glyphs(text)) {
        const cw = ch === "\t" ? 4 - w % 4 : charWidth(ch);
        // Keep an inline image label together even if the draft wraps after a resize.
        const required = images?.[line]?.get(i) ?? cw;
        if (w && w + required > width) {
          segs.push({ text: text.slice(colStart, i), line, row: segs.length, colStart });
          w = 0;
          colStart = i;
        }
        w += ch === "\t" ? 4 - w % 4 : cw;
        i += ch.length;
      }
    }
    segs.push({ text: text.slice(colStart), line, row: segs.length, colStart });
  }
  return segs;
}

/** Перенос без массива токенов на весь ответ. При переносе слова сохраняем
 * стиль в точке разрыва, включая RESET внутри перенесённого слова. */
export function wrapStyled(line: string, cols: number, literal = false): string[] {
  if (cols < 1 || (!line.includes("\t") && visibleLen(line) <= cols)) return [line];
  const out: string[] = [];
  const ansi = line.includes("\x1b");
  let row = "", active = "", w = 0;
  let space = -1, afterSpace = 0, spaceStyle = "";
  const emit = (s: string) => out.push((literal ? s : s.trimEnd()) + (ansi ? RESET : ""));
  for (const part of ansi ? line.split(/(\x1b\[[0-9;]*m)/g) : [line]) {
    if (part.startsWith("\x1b")) {
      active = part === RESET ? "" : active + part;
      row += part;
      continue;
    }
    for (const ch of glyphs(part)) {
      let cw = ch === "\t" ? 4 - w % 4 : charWidth(ch);
      if (!literal && ch === " " && w === cols) {
        space = row.length;
        spaceStyle = active;
        afterSpace = w;
        continue;
      }
      if (w + cw > cols && space > 0) {
        emit(row.slice(0, space));
        row = spaceStyle + row.slice(space + (row[space] === " " ? 1 : 0));
        w -= afterSpace;
        space = -1;
        if (ch === "\t") cw = 4 - w % 4;
      }
      if (w && w + cw > cols) {
        emit(row);
        row = active;
        w = 0;
        space = -1;
        if (ch === "\t") cw = 4;
      }
      if (!literal && ch === " " && w) {
        space = row.length;
        spaceStyle = active;
        afterSpace = w + 1;
      }
      row += ch === "\t" ? " ".repeat(cw) : ch;
      w += cw;
    }
  }
  emit(row);
  return out;
}

export function surfaceRow(content: string, cols: number, role: ThemeRole = "surface"): string {
  const w = visibleLen(content);
  const row = w > cols ? truncateVisual(content, cols) : content + " ".repeat(cols - w);
  if (!colorsEnabled()) return row;
  const bg = bgPrefix(role);
  return bg + row.replaceAll(RESET, RESET + bg) + RESET;
}

export function fitSides(left: string, right: string, width: number): string {
  if (width < 3) return truncateVisual(left || right, width);
  const end = truncateVisual(right, width - 2);
  const avail = width - visibleLen(end);
  const start = truncateVisual(left, avail - (end ? 1 : 0));
  return start + " ".repeat(avail - visibleLen(start)) + end;
}

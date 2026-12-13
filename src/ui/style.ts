// ANSI-стили и базовая подсветка markdown для терминального интерфейса.
// Нулевые зависимости: только escape-последовательности. Цвета отключаются
// при NO_COLOR, не-TTY выводе или TERM=dumb — пайпы и тесты остаются чистыми.

export const NO_COLOR =
  process.env["NO_COLOR"] !== undefined && process.env["NO_COLOR"] !== "" ||
  process.env["TERM"] === "dumb";

let colorEnabled = !NO_COLOR && Boolean(process.stdout.isTTY);

/**
 * Явное переключение цвета. NO_COLOR/TERM=dumb учитываются только при
 * первичной детекции (colorEnabled); этот сеттер — переопределение для
 * тестов и для явных «force-color» сценариев.
 */
export function setColorEnabled(on: boolean): void {
  colorEnabled = on;
}

export function colorsEnabled(): boolean {
  return colorEnabled;
}

const CODES = {
  reset: 0,
  bold: 1,
  dim: 2,
  red: 31,
  green: 32,
  yellow: 33,
  blue: 34,
  magenta: 35,
  cyan: 36,
  gray: 90,
} as const;

export type ColorName = keyof typeof CODES;

/** Оборачивает текст в ANSI-код; без цвета возвращает текст как есть. */
export function paint(text: string, ...colors: ColorName[]): string {
  if (!colorEnabled || colors.length === 0) return text;
  const open = colors.map((c) => `\x1b[${CODES[c]}m`).join("");
  return `${open}${text}\x1b[${CODES.reset}m`;
}

/**
 * DECSET 2026 — синхронизированный вывод: терминал показывает весь пакет
 * между BEGIN/END одним кадром, без промежуточных «полустёртых» состояний.
 * Терминалы без поддержки игнорируют обе последовательности (fallback =
 * обычная поочерёдная запись). Режим завершается сразу в том же write.
 */
export const SYNCH_BEGIN = "\x1b[?2026h";
export const SYNCH_END = "\x1b[?2026l";

/**
 * Видимая ширина одного кодового пункта (L10): 0 — комбинирующие и
 * zero-width, 2 — широкий CJK/эмодзи, 1 — остальное (латиница, кириллица).
 * Это приближение для позиционирования курсора и переносов; терминальная
 * сетка может незначительно отличаться для редких глифов.
 */
const ZERO_WIDTH: ReadonlyArray<readonly [number, number]> = [
  [0x0300, 0x036f], // Combining Diacritical Marks
  [0x0483, 0x0489],
  [0x0591, 0x05bd], // Hebrew points
  [0x0610, 0x061a],
  [0x064b, 0x065f], // Arabic signs
  [0x06d6, 0x06dc],
  [0x0e31, 0x0e31],
  [0x0eb1, 0x0eb1],
  [0x1ab0, 0x1aff],
  [0x1dc0, 0x1dff],
  [0x200b, 0x200f], // zero-width space/joiner/marks
  [0x202a, 0x202e], // bidi embedding
  [0x2060, 0x2064], // invisible operators
  [0x20d0, 0x20f0], // combining marks for symbols
  [0xfe00, 0xfe0f], // variation selectors
  [0xfe20, 0xfe2f], // combining half marks
  [0x101fd, 0x101fd],
  [0x1d167, 0x1d169],
  [0xe0100, 0xe01ef], // variation selectors supplement
];

const WIDE: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f], // Hangul Jamo
  [0x2e80, 0x303e], // CJK radicals, Kangxi, CJK symbols
  [0x3041, 0x33ff], // Hiragana, Katakana, Bopomofo, CJK compat
  [0x3400, 0x4dbf], // CJK Ext A
  [0x4e00, 0x9fff], // CJK Unified Ideographs
  [0xa000, 0xa4cf], // Yi
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3], // Hangul Syllables
  [0xf900, 0xfaff], // CJK Compat Ideographs
  [0xfe10, 0xfe19], // vertical forms
  [0xfe30, 0xfe6f], // CJK compat forms
  [0xff00, 0xff60], // fullwidth forms
  [0xffe0, 0xffe6],
  [0x1f000, 0x1faff], // emoji (приближение: подавляющее большинство широкие)
  [0x20000, 0x2fffd], // CJK Ext B+
  [0x30000, 0x3fffd],
];

/** Видимая ширина одного кодового пункта в терминальной сетке. */
export function charWidth(ch: string): number {
  const c = ch.codePointAt(0);
  if (c === undefined || c === 0) return 0;
  if (ch.length > 1 && (ch.includes("\ufe0f") || ch.includes("\u20e3"))) return 2;
  if (c < 0x300 || (c >= 0x400 && c < 0x483) || (c >= 0x490 && c <= 0x52f)) return 1;
  for (const [lo, hi] of ZERO_WIDTH) if (c >= lo && c <= hi) return 0;
  for (const [lo, hi] of WIDE) if (c >= lo && c <= hi) return 2;
  if (/^\p{Emoji_Presentation}/u.test(ch)) return 2;
  return 1;
}

// Сегментация нужна только для составных символов. Обычный код и кириллица
// проходят без запуска ICU и без выделения массива на каждую строку.
const COMPLEX = /[\p{Mark}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d]/u;
let segmenter: Intl.Segmenter | undefined;
function clusters(s: string) {
  return (segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" })).segment(s);
}

export function glyphs(s: string): Iterable<string> {
  if (!COMPLEX.test(s)) return s;
  return (function* () { for (const item of clusters(s)) yield item.segment; })();
}

export function adjacentGlyph(s: string, pos: number, direction: -1 | 1): number {
  const at = direction < 0 ? pos - 1 : pos;
  if (at < 0 || at >= s.length) return pos;
  if (COMPLEX.test(s)) {
    const part = clusters(s).containing(at)!;
    return direction < 0 ? part.index : part.index + part.segment.length;
  }
  const pair = direction < 0 ? /[\udc00-\udfff]/.test(s[at]!) : /[\ud800-\udbff]/.test(s[at]!);
  return Math.max(0, Math.min(s.length, pos + direction * (pair ? 2 : 1)));
}

/** Видимая ширина строки в столбцах терминала (для курсора и переносов). */
export function visWidth(s: string): number {
  if (/^[ -~\u0400-\u0482\u0490-\u052f]*$/.test(s)) return s.length;
  let w = 0;
  for (const ch of glyphs(s)) {
    if (ch === "\t") {
      // Табуляция — до следующего табу-стопа (шаг 4), как в терминале;
      // иначе width табуляции (1) ломал бы переносы и позиции курсора.
      w += 4 - (w % 4);
      continue;
    }
    w += charWidth(ch);
  }
  return w;
}

/**
 * Табуляция → пробелы до следующего табу-стопа (шаг 4) ПРИ РЕНДЕРЕ: исходный
 * текст (данные истории/редактора) не мутируется (этап 5 final п.12).
 */
export function expandTabs(s: string): string {
  if (!s.includes("\t")) return s;
  let out = "";
  let w = 0;
  for (const ch of glyphs(s)) {
    if (ch === "\t") {
      const n = 4 - (w % 4);
      out += " ".repeat(n);
      w += n;
      continue;
    }
    out += ch;
    w += charWidth(ch);
  }
  return out;
}

/** Длина текста без ANSI-последовательностей, в столбцах терминала. */
export function visibleLen(s: string): number {
  // eslint-disable-next-line no-control-regex
  return visWidth(s.includes("\x1b") ? s.replace(/\x1b\[[0-9;]*m/g, "") : s);
}

/**
 * Санитизация внешнего текста (вывод модели, результаты инструментов, ошибки)
 * — п.7 ревью этапа 4: удаляет ANSI/OSC/DCS-последовательности и C0-управляющие
 * символы (кроме \t и \n), чтобы недоверенные данные не управляли терминалом
 * (перемещение курсора, OSC-буфер обмена и т.п.). Собственные стили UI
 * накладываются уже ПОСЛЕ санитизации.
 */
export function sanitizeExternal(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "") // OSC (в т.ч. clipboard)
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "") // CSI (курсор, очистка, ...)
    .replace(/\x1b[@-Z\\-_]/g, "") // прочие двухбайтовые ESC-последовательности
    .replace(/\x1b/g, "") // одиночный ESC
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0d-\x1f\x7f]/g, "") // C0 (кроме \t и \n) + DEL
    .replace(/\x9b[0-9;?]*[ -/]*[@-~]/g, "") // C1 CSI однобайтовый (0x9B + параметры + финал)
    // eslint-disable-next-line no-control-regex
    .replace(/[\x80-\x9f]/g, ""); // прочие C1-контролы
}

/** Усечение по видимой ширине с многоточием; ANSI-коды не ломают счёт. */
export function truncateVisual(s: string, n: number): string {
  if (n < 1) return "";
  if (visibleLen(s) <= n) return s;
  let out = "";
  let w = 0;
  for (const chunk of s.split(/(\x1b\[[0-9;]*m)/g)) {
    if (chunk.startsWith("\x1b")) {
      out += chunk;
      continue;
    }
    for (const ch of glyphs(chunk)) {
      const cw = ch === "\t" ? 4 - (w % 4) : charWidth(ch);
      if (w + cw >= n) return out + (out.includes("\x1b") ? "\x1b[0m" : "") + "…";
      out += ch;
      w += cw;
    }
  }
  return out;
}

/** Сохраняет конец пути, ID модели или поискового фильтра. Только plain text. */
export function tailVisual(text: string, width: number): string {
  if (width < 1) return "";
  if (visWidth(text) <= width) return text;
  let cells = 1;
  let start = text.length;
  const segments = COMPLEX.test(text) ? clusters(text) : undefined;
  while (start > 0) {
    const i = segments?.containing(start - 1)?.index ?? (start - (/[\udc00-\udfff]/.test(text[start - 1]!) ? 2 : 1));
    cells += charWidth(text.slice(i, start));
    if (cells > width) break;
    start = i;
  }
  return "…" + text.slice(start);
}

/**
 * Базовая подсветка одной строки markdown: заголовки — полужирным,
 * инлайн-код — приглушённым. Блоки кода (```-фенсы) обрабатывает
 * рендерер, здесь только одиночные строки.
 */
export function highlightLine(line: string): string {
  if (/^#{1,6}\s/.test(line)) return paint(line, "bold");
  return line.replace(/`([^`]+)`/g, (_all, code: string) => paint(code, "dim"));
}

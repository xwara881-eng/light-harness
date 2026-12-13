// ANSI-стили и базовая подсветка markdown для терминального интерфейса.
// Нулевые зависимости: только escape-последовательности. Цвета отключаются
// при NO_COLOR, не-TTY выводе или TERM=dumb — пайпы и тесты остаются чистыми.

// Управляющие коды генерирует только сам интерфейс. Удаляем инициаторы
// escape-последовательностей даже на границе двух дельт.
export function external(text: string): string {
  return text.replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    "",
  );
}

export const NO_COLOR =
  (process.env["NO_COLOR"] !== undefined && process.env["NO_COLOR"] !== "") ||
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
  for (const [lo, hi] of ZERO_WIDTH) if (c >= lo && c <= hi) return 0;
  for (const [lo, hi] of WIDE) if (c >= lo && c <= hi) return 2;
  return 1;
}

/** Видимая ширина строки в столбцах терминала (для курсора и переносов). */
export function visWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += charWidth(ch);
  return w;
}

/** Длина текста без ANSI-последовательностей, в столбцах терминала. */
export function visibleLen(s: string): number {
  // eslint-disable-next-line no-control-regex
  return visWidth(s.replace(/\x1b\[[0-9;]*m/g, ""));
}

/** Усечение по видимой ширине с многоточием; ANSI-коды не ломают счёт. */
export function truncateVisual(s: string, n: number): string {
  if (visibleLen(s) <= n) return s;
  let out = "";
  let w = 0;
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    const m = /^\x1b\[[0-9;]*m/.exec(rest);
    if (m) {
      out += m[0];
      i += m[0].length;
      continue;
    }
    // Целый кодовый пункт: суррогатная пара (эмодзи) — один символ шириной 2.
    const cp = s.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    const cw = charWidth(ch);
    if (w + cw > n - 1) break;
    out += ch;
    w += cw;
    i += ch.length;
  }
  return out + "…";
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

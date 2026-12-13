// U01: семантические токены темы. Палитра — из утверждённого визуального
// референса (Light_Harness_1.0_Visual_Reference.pdf, страница 06 «Visual
// system»); цвета НЕ хардкодятся по UI-модулям: все вызовы идут через роли.
//
// Роли смысловые, а не декоративные: интерфейс не превращается в радугу.
// Основной текст ответа нейтрален; цвет получают только выделенные группы
// (навигация/инфо — синий, thinking — фиолетовый, режим/Edit — оранжевый,
// успех/плюс-дифф — зелёный, ошибка/минус-дифф — красный).
//
// Truecolor-последовательности; при NO_COLOR / не-TTY / TERM=dumb (см.
// style.ts colorsEnabled) paint() возвращает текст без кодов — пайпы и тесты
// остаются чистыми.

import { colorsEnabled, visWidth } from "./style.ts";

/** Палитра 1.0: семантические роли → hex из утверждённого референса. */
export const THEME = {
  /** Фон терминала: чёрный (едва заметный серый не вводим — чистый #000). */
  bg: "#000000",
  /** Нейтральная подложка блока ввода и пользовательского сообщения. */
  surface: "#111111",
  /** Основной текст (ответ модели, ввод). */
  text: "#E0E0E0",
  /** Вторичный текст, подсказки, служебные строки. */
  secondary: "#909090",
  /** Навигация/инфо: полосы блоков, Read, метрики статистики. */
  accent: "#409CFF",
  /** Thinking/reasoning. */
  thinking: "#BF8AFF",
  /** Режим, Edit, активные переключатели. */
  mode: "#FFAD42",
  /** Успешные действия, положительный дифф. */
  success: "#46D97B",
  /** Ошибки, отрицательный дифф. */
  error: "#FF6262",
} as const;

export type ThemeRole = keyof typeof THEME;

function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// ConPTY/WT и эмуляторы TrueColor понимают RGB. Удалённая консоль
// может объявить только индексированные цвета или базовые ANSI-роли.
const palette256 = { bg: 16, surface: 233, text: 254, secondary: 246, accent: 75, thinking: 141, mode: 215, success: 78, error: 203 };
const palette16 = { bg: 30, surface: 30, text: 37, secondary: 90, accent: 94, thinking: 95, mode: 93, success: 92, error: 91 };
const depth = process.env.WT_SESSION || /truecolor|24bit/i.test(process.env.COLORTERM ?? "")
  ? 24 : process.stdout.getColorDepth?.() ?? 24;
const FG: Record<string, string> = {};
const BG: Record<string, string> = {};
for (const role of Object.keys(THEME) as ThemeRole[]) {
  const [r, g, b] = rgb(THEME[role]);
  const index = depth >= 24 ? `2;${r};${g};${b}` : `5;${palette256[role]}`;
  FG[role] = depth >= 8 ? `\x1b[38;${index}m` : `\x1b[${palette16[role]}m`;
  BG[role] = depth >= 8 ? `\x1b[48;${index}m` : `\x1b[${palette16[role] + 10}m`;
}

export const RESET = "\x1b[0m";
export const BOLD = "\x1b[1m";
export const DIM = "\x1b[2m";
export const ITALIC = "\x1b[3m";
export const STRIKE = "\x1b[9m";

/** Оборачивает текст в цвет роли; без цвета — как есть. */
export function paint(role: ThemeRole, text: string, ...extra: string[]): string {
  if (!colorsEnabled()) return text;
  const open = FG[role] + extra.join("");
  return `${open}${text}${RESET}`;
}

/** Текст цветом роли + дополнительная графика (bold/dim/italic). */
export function style(role: ThemeRole, text: string, effect?: "bold" | "dim" | "italic"): string {
  if (!colorsEnabled()) return text;
  if (!effect) return paint(role, text);
  const eff = effect === "bold" ? BOLD : effect === "italic" ? ITALIC : DIM;
  return `${FG[role]}${eff}${text}${RESET}`;
}

/** Подложка роли на всю строку (для surface-блоков); возвращает префикс. */
export function bgPrefix(role: ThemeRole): string {
  if (!colorsEnabled()) return "";
  return BG[role];
}

export function fgPrefix(role: ThemeRole): string {
  return colorsEnabled() ? FG[role] : "";
}

/** Выравнивание по видимой ширине: строка ровно width столбцов (для панелей). */
export function padVisual(s: string, width: number, fill = " "): string {
  const w = visWidth(s);
  if (w >= width) return s;
  return s + fill.repeat(width - w);
}

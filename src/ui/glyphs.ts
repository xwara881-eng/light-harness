// По умолчанию используются обычные Unicode-символы из шрифтов терминала.
export const ICON_MODES = ["nerd", "ascii", "auto"] as const;
export type IconMode = typeof ICON_MODES[number];

export function isIconMode(mode: string): mode is IconMode {
  return ICON_MODES.some((option) => mode === option);
}

export interface Glyph {
  /** Nerd Font codepoint (одинарная ширина, текстовая presentation). */
  nerd: string;
  /** ASCII/безопасный fallback: короткая метка или пустая строка. */
  ascii: string;
  auto?: string;
}

/** Реестр U10: workspace/folder, file, model, session, terminal/shell, web,
 *  settings, success/error + thinking-маркер + provider-знаки U11. */
export const GLYPHS: Readonly<Record<string, Glyph>> = {
  folder: { nerd: "\uf114", auto: "📁", ascii: "[]" },
  file: { nerd: "\uf016", auto: "▤", ascii: "" },
  shell: { nerd: "\uf120", ascii: "$" },
  web: { nerd: "\uf0ac", auto: "◎", ascii: "" },
  model: { nerd: "\uf1b2", auto: "▣", ascii: "m" },
  session: { nerd: "\uf017", auto: "◷", ascii: "s" },
  settings: { nerd: "\uf013", auto: "⚙", ascii: "*" },
  success: { nerd: "\uf00c", ascii: "+" },
  error: { nerd: "\uf00d", ascii: "x" },
  lmstudio: { nerd: "◈", auto: "Ⓜ", ascii: "" },
  strata: { nerd: "═", auto: "≋", ascii: "" },
  ollama: { nerd: "●", auto: "♧", ascii: "" },
  llamacpp: { nerd: "▲", auto: "∿", ascii: "" },
  thinking: { nerd: "\uf05b", ascii: ">" }, // fa-info -> маркер Thinking
  arrow: { nerd: "\uf054", ascii: ">" }, // fa-chevron-right (меню, этап 5)
};

export type GlyphName = keyof typeof GLYPHS;

/** Переменные окружения переопределяют сохранённый режим. */
export function resolveIconMode(
  env: Record<string, string | undefined>,
  config?: string,
): IconMode {
  const raw = (env["LIGHT_HARNESS_ICONS"] ?? env["HARNESS_ICONS"] ?? config ?? "").trim().toLowerCase();
  return isIconMode(raw) ? raw : "auto";
}

/** Глиф имени в выбранном режиме; неизвестное имя — пустая строка. */
export function glyph(name: string, mode: IconMode): string {
  if (!Object.hasOwn(GLYPHS, name)) return "";
  const g = GLYPHS[name]!;
  return g[mode] ?? g.auto ?? g.ascii;
}

/** Имя провайдера → ключ реестра (для status-бара и списков этапа 5). */
export function providerGlyphName(backend: string): GlyphName | null {
  const b = backend.toLowerCase();
  if (b.includes("lmstudio") || b.includes("lm studio")) return "lmstudio";
  if (b.includes("ollama")) return "ollama";
  if (b.includes("strata")) return "strata";
  if (b.includes("llama")) return "llamacpp";
  return null;
}

const PROVIDER_LABEL: Record<string, string> = {
  lmstudio: "LM Studio",
  ollama: "Ollama",
  strata: "Strata",
  llamacpp: "llama.cpp",
};

export function providerUi(backend: string, mode: IconMode): { label: string; icon: string } {
  const key = providerGlyphName(backend);
  return key ? { label: PROVIDER_LABEL[key]!, icon: glyph(key, mode) } : { label: backend, icon: "" };
}

export function folderGlyph(mode: IconMode): string {
  return glyph("folder", mode);
}

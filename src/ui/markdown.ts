// Небольшой рендерер для терминала. Неполный блок кода остаётся кодом
// до следующей дельты. Один разбор для цветного и монохромного режимов.
import { paint, RESET, BOLD, ITALIC, STRIKE, type ThemeRole } from "./theme.ts";
import { colorsEnabled, visibleLen } from "./style.ts";
import { wrapStyled } from "./layout.ts";

export interface MarkdownOptions { codeRole?: ThemeRole; width?: number }

function effect(style: string, value: string): string {
  return colorsEnabled() ? style + value.replaceAll(RESET, RESET + style) + RESET : value;
}

const INLINE = /(`+)([^`]+?)\1|\[([^\]]+)\]\(((?:[^()\s]|\([^()]*\))+)\)|\*\*(.+?)\*\*|(?<![\p{L}\d_])__(.+?)__(?![\p{L}\d_])|~~([^~]+)~~|(?<!\*)\*([^*\s][^*]*?)\*(?!\*)|(?<![\p{L}\d_])_([^_\s][^_]*?)_(?![\p{L}\d_])|<(https?:\/\/[^>]+)>/gu;

export function inlineMarkdown(s: string, codeRole: ThemeRole = "accent", depth = 0): string {
  if (depth > 4 || !/[`[*_~<]/.test(s)) return s;
  return s.replace(INLINE, (_, ticks, code, label, url, bold, strong, strike, italic, em, link) => {
    if (ticks) return paint(codeRole, code);
    if (link) return paint("accent", link);
    if (url) return paint("accent", inlineMarkdown(label, codeRole, depth + 1)) + paint("secondary", ` (${url})`);
    const value = inlineMarkdown(bold ?? strong ?? strike ?? italic ?? em, codeRole, depth + 1);
    return effect(bold || strong ? BOLD : strike ? STRIKE : ITALIC, value);
  });
}

function cells(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(s => s.trim().replaceAll("\\|", "|"));
}

function table(rows: string[][], rules: string[], width: number): string[] {
  const n = rules.length;
  if (width < n * 5 + (n - 1) * 3) {
    // Очень узкое окно — заголовок рядом с каждой ячейкой.
    return rows.slice(1).flatMap((row, i) => [
      ...(i ? [""] : []), ...row.map((value, j) => effect(BOLD, rows[0]![j] ?? "") + "  " + value),
    ]);
  }
  const sizes = rules.map(() => 1);
  for (const row of rows) for (let i = 0; i < n; i++) sizes[i] = Math.max(sizes[i]!, visibleLen(row[i] ?? ""));
  let budget = width - (n - 1) * 3;
  const order = sizes.map((_, i) => i).sort((i, j) => sizes[i]! - sizes[j]!);
  for (const [rank, i] of order.entries()) {
    sizes[i] = Math.min(sizes[i]!, Math.floor(budget / (n - rank)));
    budget -= sizes[i]!;
  }
  const result: string[] = [];
  for (const [r, row] of rows.entries()) {
    const split = sizes.map((size, i) => wrapStyled(row[i] ?? "", size));
    const height = Math.max(...split.map(parts => parts.length));
    for (let j = 0; j < height; j++) {
      result.push(split.map((parts, i) => {
        const cell = parts[j] ?? "";
        const space = Math.max(0, sizes[i]! - visibleLen(cell));
        const left = rules[i]!.endsWith(":") ? rules[i]!.startsWith(":") ? Math.floor(space / 2) : space : 0;
        return " ".repeat(left) + (r ? cell : effect(BOLD, cell)) + " ".repeat(space - left);
      }).join("   ").trimEnd());
    }
    if (!r) result.push(paint("secondary", sizes.map(size => "─".repeat(size)).join("   ")));
  }
  return result;
}

export function renderMarkdown(text: string, opts: MarkdownOptions = {}): string[] {
  const inline = (s: string) => inlineMarkdown(s, opts.codeRole);
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let fence = "";
  const plain = !colorsEnabled() && opts.width === undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fm = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fm && (!fence || (fm[1]!.startsWith(fence) && !fm[2]!.trim()))) {
      fence = fence ? "" : fm[1]!;
      if (plain) out.push("```");
      continue;
    }
    if (fence) {
      const role = line.startsWith("@@") ? "thinking" : line.startsWith("+") ? "success" : line.startsWith("-") ? "error" : "text";
      out.push((plain ? "" : paint("secondary", "  │ ")) + paint(role, line));
      continue;
    }
    if (!plain && line.includes("|") && lines[i + 1]?.includes("|")) {
      const rule = cells(lines[i + 1]!);
      const head = cells(line);
      if (head.length === rule.length && rule.every(s => /^:?-+:?$/.test(s))) {
        const rows = [head.map(inline)];
        i++;
        while (lines[i + 1]?.includes("|")) {
          const row = cells(lines[i + 1]!);
          if (row.length > head.length) break;
          rows.push(row.map(inline));
          i++;
        }
        for (const row of table(rows, rule, opts.width ?? 110)) out.push(row);
        continue;
      }
    }
    const title = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    const quote = /^ {0,3}>\s?(.*)$/.exec(line);
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (title) {
      const label = effect(BOLD, inline(title[2]!));
      out.push(title[1]!.length > 2 ? paint("secondary", label) : label);
    } else if (quote) out.push(paint("secondary", "│ ") + inline(quote[1]!));
    else if (/^(?:@@.*@@|[+-]{3}\s.*)$/.test(line)) out.push(paint("thinking", line));
    else if (item) {
      const marker = !plain && item[2]!.length === 1 ? "–" : item[2]!;
      out.push(paint("secondary", item[1]! + marker) + " " + inline(item[3]!));
    } else out.push(inline(line));
  }
  return out;
}

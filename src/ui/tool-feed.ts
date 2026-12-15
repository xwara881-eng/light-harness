// Один заголовок серии, под ним — раскрываемые исходные вызовы в порядке
// поступления. Для журнала /tools остаются индивидуальные результаты.
import type { Block, Screen } from "./screen.ts";
import { paint, type ThemeRole } from "./theme.ts";
import { colorsEnabled, sanitizeExternal, visibleLen } from "./style.ts";
import { glyph, type IconMode } from "./glyphs.ts";

const roles: Record<string, [string, ThemeRole, string?]> = {
  read_file: ["Read", "accent", "file"], write_file: ["Write", "mode", "file"], edit_file: ["Edit", "mode", "file"],
  run_shell: ["Shell", "thinking", "shell"], web_search: ["Web", "accent", "web"], search_files: ["Search", "accent"],
  list_dir: ["List", "accent"], glob_files: ["Glob", "accent"],
};
const INDENT = " ".repeat(11);

interface Call {
  id?: string; name: string; args: string; target: string; counts?: [number, number];
  ok?: boolean; result?: string; preview?: string; expanded: boolean; block: Block;
}
interface Series {
  name: string; header: Block; children: Block[]; expanded: boolean;
  count: number; failed: number; running: number;
  added: number; removed: number; edits: number;
}

function editCounts(before: string, after: string): [number, number] {
  const lines = (text: string) => text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
  const a = lines(before), b = lines(after);
  let start = 0, end = 0;
  while (start < a.length && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a.at(-end - 1) === b.at(-end - 1)) end++;
  return [b.length - start - end, a.length - start - end];
}

function describe(name: string, raw: string): Pick<Call, "target" | "args" | "counts"> {
  const args = sanitizeExternal(raw);
  try {
    const data = JSON.parse(raw);
    const catalog = name === "web_search" && data.source === "models"
      ? `Hugging Face${typeof data.max_parameters_b === "number" ? ` ≤${data.max_parameters_b}B` : ""}` : undefined;
    const value = data.command ?? data.url ?? (catalog && data.query ? `${catalog} · ${data.query}` : data.query ?? catalog) ?? data.pattern ?? data.path;
    const target = typeof value === "string" ? sanitizeExternal(value).replace(/[\n\t]+/g, " ") : "";
    const counts = name === "edit_file" && typeof data.old_text === "string" && typeof data.new_text === "string"
      ? editCounts(data.old_text, data.new_text) : undefined;
    return { target, args, counts };
  } catch { return { target: args.replace(/\s+/g, " "), args }; }
}

function shellSummary(text: string): string {
  const passed = /(?:^|\n)[ℹ# ]*pass\s+(\d+)\b/i.exec(text);
  const failed = /(?:^|\n)[ℹ# ]*fail\s+(\d+)\b/i.exec(text);
  if (passed && failed) return `${passed[1]} passed · ${failed[1]} failed`;
  const lines = text.trim().split("\n");
  return (lines.find(s => /\d+ (?:passed|failed)\b/.test(s)) ?? lines.at(-1) ?? "").trim().replace(/\t/g, " ");
}

function heading(name: string, marker: string, target: string, mode: IconMode): string {
  const [title, role, icon] = Object.hasOwn(roles, name) ? roles[name]! : [sanitizeExternal(name).replace(/\s+/g, " "), "secondary" as const];
  const mark = colorsEnabled() && mode !== "ascii" && icon ? glyph(icon, mode) : "";
  const label = mark ? mark + " " + title : title;
  return marker + " " + paint(role, label) + (target ? " ".repeat(Math.max(1, 9 - visibleLen(label))) + paint("secondary", target) : "");
}
function counts(added: number, removed: number): string {
  return paint("success", `+${added}`) + "  " + paint("error", `−${removed}`);
}

function renderCall(screen: Screen, call: Call, mode: IconMode): void {
  const { block, expanded, name, ok, result } = call;
  const marker = ok === false ? paint("error", "×")
    : ok === undefined ? paint("secondary", "…")
    : paint("success", expanded ? "▾" : colorsEnabled() ? "✓" : ">");
  const lines = [heading(name, marker, call.target, mode)];
  block.trailing = ok && call.counts ? counts(...call.counts) : undefined;
  block.preview = !expanded && call.preview ? [INDENT + paint(ok ? "success" : "error", call.preview)] : undefined;
  if (expanded) {
    let args = call.args;
    try { args = sanitizeExternal(JSON.stringify(JSON.parse(args), null, 2)); } catch { /* исходная строка */ }
    if (args) for (const line of args.split("\n")) lines.push(paint("secondary", "  " + line));
    if (result) for (const line of result.replace(/\n$/, "").split("\n")) lines.push(paint(ok ? "text" : "error", "  " + line));
  }
  screen.updateBlock(block, lines);
}

function renderGroup(screen: Screen, group: Series, mode: IconMode): void {
  const { header, name, expanded, failed, running, count } = group;
  const marker = paint(failed ? "error" : running ? "secondary" : "success", expanded ? "▾" : "▸");
  const suffix = count % 100 >= 11 && count % 100 <= 14 ? "ов" : count % 10 === 1 ? "" : [2, 3, 4].includes(count % 10) ? "а" : "ов";
  const title = heading(name, marker, `${count} ${name === "web_search" ? "запрос" : "вызов"}${suffix}`, mode);
  const succeeded = count - failed - running;
  const states = [paint("success", `✓ ${succeeded}`), paint("error", `× ${failed}`)];
  if (running) states.push(paint("secondary", `… ${running}`));
  header.trailing = group.edits ? counts(group.added, group.removed) : undefined;
  screen.updateBlock(header, [title + "  " + states.join(" · ")]);
}

export class ToolFeed {
  private screen: Screen;
  private readonly iconMode: () => IconMode;
  private series?: Series;
  private pending = new Map<string, { call: Call; group: Series }>();
  private last?: string;
  constructor(screen: Screen, iconMode: () => IconMode) {
    this.screen = screen;
    this.iconMode = iconMode;
  }
  clear(): void { this.series = undefined; this.pending.clear(); this.last = undefined; }
  get lastId(): string | undefined { return this.last; }

  // После первого вызова серию можно продолжить и через короткие сообщения
  // агента. Разделитель и сообщение перемещаются только в представлении.
  continues(name: string, progress?: Block): boolean {
    const group = this.series;
    if (!group || group.name !== name) return false;
    const tail = group.expanded ? group.children.at(-1) : group.header;
    const blocks = this.screen.blocks;
    return tail === blocks.at(-1) || (!!progress && progress === blocks.at(-1) && blocks.at(-3) === tail && blocks.at(-2)?.lines[0] === "");
  }

  start(name: string, raw: string, id?: string, progress?: Block): void {
    const screen = this.screen;
    const next = this.continues(name, progress);
    const block: Block = { kind: "tool", lines: [] };
    const call: Call = { name, id, block, expanded: false, ...describe(name, raw) };
    block.activate = () => { call.expanded = !call.expanded; renderCall(screen, call, this.iconMode()); };
    if (!next) {
      screen.blocks.push(block);
      this.series = { name, header: block, children: [block], expanded: false, count: 0, failed: 0, running: 0, added: 0, removed: 0, edits: 0 };
    }
    const group = this.series!;
    if (next) {
      if (progress) {
        screen.removeBlock(progress);
        screen.removeBlock(screen.blocks.at(-1)!);
        group.children.push(progress);
      }
      if (group.count === 1) {
        screen.removeBlock(group.header);
        group.header = screen.pushBlock("tool", []);
        group.header.children = group.children;
        group.header.activate = () => {
          group.expanded = !group.expanded;
          screen.replaceAfter(group.header, group.expanded ? 0 : group.children.length, group.expanded ? group.children : []);
          renderGroup(screen, group, this.iconMode());
        };
      }
      group.children.push(block);
      if (group.expanded) {
        if (progress) screen.blocks.push(progress);
        screen.blocks.push(block);
      }
    }
    group.count++;
    group.running++;
    this.last = id;
    this.pending.set(id ?? name, { call, group });
    const mode = this.iconMode();
    renderCall(screen, call, mode);
    if (group.count > 1) renderGroup(screen, group, mode);
  }

  finish(name: string, ok: boolean, result: string, id?: string): boolean {
    const pending = this.pending.get(id ?? name);
    if (!pending || pending.call.name !== name) return false;
    this.pending.delete(id ?? name);
    const { call, group } = pending;
    call.result = result;
    // run_shell может успешно вернуть строку с ненулевым кодом процесса.
    const exit = name === "run_shell" && /(?:\[код выхода: (?!0\])[^\]]+\]|\(пустой вывод, код выхода: [^)]*\)|^команда убита по таймауту .*)\s*$/.exec(result);
    call.ok = ok && !exit;
    group.running--;
    if (!call.ok) {
      group.failed++;
      const reason = result.trim().split("\n", 1)[0]!.replace(/\t/g, " ");
      call.preview = exit && !reason.includes(exit[0].trim()) ? `${exit[0].trim()} ${reason}` : reason;
    } else if (call.counts) {
      group.edits++;
      group.added += call.counts[0];
      group.removed += call.counts[1];
    } else if (name === "run_shell" && result !== "(пустой вывод)") call.preview = shellSummary(result);
    const mode = this.iconMode();
    renderCall(this.screen, call, mode);
    if (group.count > 1) renderGroup(this.screen, group, mode);
    return true;
  }
}

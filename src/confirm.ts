// Единая семантика ответов подтверждения (L29): TUI и plain обязаны
// трактовать ввод одинаково. Отмена (Esc/Ctrl+C) сюда не входит — она
// приходит событием клавиатуры/abort и обрабатывается гейтом отдельно.

export type ConfirmDecision = "allow" | "deny" | "unknown";

/**
 * Разбор ответа на «выполнить?».
 * allow:  y / yes / да (любой регистр, допустимы пробелы по краям);
 * deny:   пустая строка / n / no / нет (безопасный вариант по умолчанию — No);
 * unknown: всё остальное — вопрос повторяется, команда не выполняется.
 */
export function parseConfirmAnswer(raw: string): ConfirmDecision {
  const t = raw.trim().toLowerCase();
  if (t === "y" || t === "yes" || t === "да") return "allow";
  if (t === "" || t === "n" || t === "no" || t === "нет") return "deny";
  return "unknown";
}

export const CONFIRM_MODES = ["shell", "edits", "manual", "read-only", "auto", "custom"] as const;
export type ConfirmMode = typeof CONFIRM_MODES[number];
export const CONFIRM_LABELS: Record<ConfirmMode, string> = {
  shell: "Спрашивать перед запуском Shell",
  edits: "Спрашивать перед правками и Shell",
  manual: "Спрашивать перед каждым вызовом",
  "read-only": "Только чтение локальных файлов",
  auto: "Все доступные инструменты автоматически",
  custom: "Настроить каждый инструмент",
};
export const CONFIRM_TOOLS = ["run_shell", "write_file", "edit_file", "web_search", "read_file", "list_dir", "glob_files", "search_files", "calculate"] as const;
export type ConfirmTool = typeof CONFIRM_TOOLS[number];
export const CONFIRM_RULES = ["ask", "allow", "deny"] as const;
export type ConfirmRule = typeof CONFIRM_RULES[number];
export const RULE_LABELS: Record<ConfirmRule, string> = { ask: "Спрашивать", allow: "Автоматически", deny: "Запретить" };
export type ToolRules = Record<ConfirmTool, ConfirmRule>;
export interface ConfirmPolicy {
  mode: ConfirmMode;
  custom?: ToolRules;
}

export const CONFIRM_HELP = `/confirm ${CONFIRM_MODES.join(" | ")}\n/confirm <инструмент> ask | allow | deny\n/confirm status · /confirm reset`;

function parseMode(raw: unknown): ConfirmMode | undefined {
  if (typeof raw !== "string") return;
  const value = raw.trim().toLowerCase();
  if (value === "ask") return "manual";
  return CONFIRM_MODES.find((mode) => mode === value);
}

function makeRules(rule: (name: ConfirmTool) => ConfirmRule): ToolRules {
  return Object.fromEntries(CONFIRM_TOOLS.map((name) => [name, rule(name)])) as ToolRules;
}

export function confirmRule(policy: ConfirmPolicy, name: string): ConfirmRule {
  const tool = CONFIRM_TOOLS.find((value) => value === name);
  if (!tool) return "ask";
  const change = tool === "write_file" || tool === "edit_file" || tool === "run_shell";
  switch (policy.mode) {
    case "auto": return "allow";
    case "manual": return "ask";
    case "shell": return tool === "run_shell" ? "ask" : "allow";
    case "edits": return change ? "ask" : "allow";
    case "read-only": return change || tool === "web_search" ? "deny" : "allow";
    case "custom": return policy.custom?.[tool] ?? "ask";
  }
}

export function resolveConfirmPolicy(
  cfg: { confirmMode?: ConfirmMode; confirmRules?: Partial<ToolRules> },
  env: Record<string, string | undefined>,
): ConfirmPolicy {
  const raw = env.HARNESS_CONFIRM ?? cfg.confirmMode;
  const mode = raw === undefined ? "shell" : parseMode(raw) ?? "manual";
  if (!cfg.confirmRules && mode !== "custom") return { mode };
  const custom = makeRules((name) => {
    const rule = cfg.confirmRules?.[name];
    if (rule === undefined) return confirmRule({ mode: "shell" }, name);
    return CONFIRM_RULES.includes(rule) ? rule : "ask";
  });
  return { mode, custom };
}

export function activeRules(policy: ConfirmPolicy): ToolRules {
  return makeRules((name) => confirmRule(policy, name));
}

/** A single rule edit starts from the currently effective preset. Switching
 * back to custom explicitly restores the last user-defined set of rules. */
export function changeConfirmPolicy(current: ConfirmPolicy, args: string[]): ConfirmPolicy | undefined {
  const [key, value] = args.map((arg) => arg.toLowerCase());
  if (args.length === 1) {
    if (key === "reset") return { mode: "shell" };
    const mode = parseMode(key);
    if (!mode) return;
    if (mode === "custom") return { mode, custom: current.custom ?? activeRules(current) };
    return { ...current, mode };
  }
  if (args.length !== 2) return;
  const tool = CONFIRM_TOOLS.find((name) => name === key);
  const rule = CONFIRM_RULES.find((name) => name === value);
  if (!tool || !rule) return;
  return { mode: "custom", custom: { ...activeRules(current), [tool]: rule } };
}

export function confirmStatus(policy: ConfirmPolicy): string {
  return [`Подтверждения · ${policy.mode} · ${CONFIRM_LABELS[policy.mode]}`,
    ...CONFIRM_TOOLS.map((tool) => `${tool} · ${confirmRule(policy, tool)}`)].join("\n");
}

export function confirmationGate(getPolicy: () => ConfirmPolicy, ask: (name: string, argsText: string) => Promise<boolean>) {
  return async (name: string, argsText: string): Promise<boolean | "deny"> => {
    switch (confirmRule(getPolicy(), name)) {
      case "allow": return true;
      case "deny": return "deny";
      case "ask": return ask(name, argsText);
    }
  };
}

export function describeCall(name: string, argsText: string): string {
  try {
    const args = JSON.parse(argsText);
    if (name === "run_shell" && typeof args?.command === "string") return args.command;
    return JSON.stringify(args, null, 2);
  } catch {
    return argsText;
  }
}

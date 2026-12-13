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

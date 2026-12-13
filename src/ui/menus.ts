// Этап 5 (N02, N05, N08, N09): единое меню — выбор одного пункта с поиском.
//
// Стиль по roadmap: заголовок обычным моношрифтом, строка поиска, короткий
// список, маркер ❯, минимум подсказок. Никаких описаний под пунктами и
// лишних панелей. Меню занимает отдельный кадр терминала.
//
// Чистая модель: класс держит фильтр/выбор; key() применяет клавишу так же,
// как editor.applyKey (без I/O); lines() возвращает styled-строки.
// Нулевые зависимости.

import { BOLD, paint, type ThemeRole } from "./theme.ts";
import { adjacentGlyph, sanitizeExternal, tailVisual, truncateVisual, visibleLen } from "./style.ts";
import { fitSides, surfaceRow } from "./layout.ts";
import type { KeyLike } from "./editor.ts";

/** Пункт меню: выбираемый или заголовок секции (не выбирается). */
export interface MenuItem {
  label: string;
  /** Значение действия: что вернёт confirm (Enter на пункте). */
  value: string;
  /** Приглушённая пометка справа (модель, контекст, статус). */
  hint?: string;
  /** Заголовок секции: не выбирается, рисуется приглушённым. */
  section?: boolean;
  /** Действие («+ Browse»): префикс «+» вместо отступа. */
  action?: boolean;
  icon?: string;
  searchText?: string;
}

/** Результат обработки клавиши в меню. */
export type MenuResult =
  | { type: "noop" }
  | { type: "confirm"; value: string }
  | { type: "cancel" };

export interface MenuOptions {
  /** Скрыть фильтр в коротком фиксированном списке. */
  search?: boolean;
  /** Плейсхолдер пустого поиска (например, «Search path…»). */
  searchPlaceholder?: string;
  emptyMessage?: string;
  /** Подсказка внизу меню. */
  hints?: string;
  accent?: ThemeRole;
  hintColumn?: number;
  notice?: string;
}

/** Строка рендера: пункт или секция (sel — у выбираемых). */
interface MenuRow {
  it: MenuItem;
  /** Индекс выбора среди выбираемых пунктов; undefined — секция. */
  sel?: number;
}

export class Menu {
  /** Заголовок меню (обычный моношрифт, без жирного — стиль roadmap). */
  readonly title: string;
  /** Пункты мутабельны: меню моделей добирает список с сервера (N06). */
  items: MenuItem[];
  readonly opts: MenuOptions;
  /** Фильтр поиска (подстрока label без учёта регистра). */
  filter = "";
  /** Индекс выбора в списке выбираемых пунктов. */
  sel = 0;

  constructor(title: string, items: MenuItem[], opts: MenuOptions = {}) {
    this.title = title;
    this.items = items;
    this.opts = opts;
  }

  /**
   * Строки рендера: секции (с хотя бы одним подходящим ребёнком) и пункты.
   * При фильтре секции без совпадений скрываются.
   */
  rows(): MenuRow[] {
    const f = this.filter.trim().toLowerCase();
    const match = (it: MenuItem): boolean =>
      !f || [it.label, it.searchText].some((text) => text?.toLowerCase().includes(f));
    const out: MenuRow[] = [];
    let pending: MenuItem | null = null;
    let sel = 0;
    for (const it of this.items) {
      if (it.section) {
        pending = it;
        continue;
      }
      if (!match(it)) continue;
      if (pending) {
        out.push({ it: pending });
        pending = null;
      }
      out.push({ it, sel: sel++ });
    }
    return out;
  }

  /** Число выбираемых пунктов (после фильтра). */
  get selectCount(): number {
    let n = 0;
    for (const r of this.rows()) if (r.sel !== undefined) n++;
    return n;
  }

  /** Перемещение выбора с клампом (без цикла: предсказуемо на границах). */
  move(delta: number): void {
    const n = this.selectCount;
    if (n === 0) {
      this.sel = 0;
      return;
    }
    this.sel = Math.min(n - 1, Math.max(0, this.sel + delta));
  }

  /**
   * Применить клавишу. Навигация/Enter/Esc — действия меню; печатные символы —
   * фильтр (Backspace убирает один кодовый пункт). Ctrl+* и неизвестные — игнор.
   */
  key(key: KeyLike, pageSize = 8): MenuResult {
    switch (key.name) {
      case "up":
        this.move(-1);
        return { type: "noop" };
      case "down":
        this.move(1);
        return { type: "noop" };
      case "pageup":
        this.move(-pageSize);
        return { type: "noop" };
      case "pagedown":
        this.move(pageSize);
        return { type: "noop" };
      case "home":
        this.sel = 0;
        return { type: "noop" };
      case "end":
        this.sel = Math.max(0, this.selectCount - 1);
        return { type: "noop" };
      case "enter":
      case "return": {
        const row = this.rows().find((r) => r.sel === this.sel);
        if (!row) return { type: "noop" };
        return { type: "confirm", value: row.it.value };
      }
      case "escape":
      case "esc":
        return { type: "cancel" };
      case "backspace": {
        if (this.filter) {
          const f = this.filter;
          this.filter = f.slice(0, adjacentGlyph(f, f.length, -1));
          this.sel = 0;
        }
        return { type: "noop" };
      }
      case "space":
        this.appendText(" ");
        return { type: "noop" };
      case undefined:
      case null: {
        // Событие только с sequence (paste, редкие терминалы).
        if (key.sequence) this.appendText(key.sequence);
        return { type: "noop" };
      }
      default: {
        // Печатный символ: имя длины >= 1 и >= " " (BMP или high-surrogate).
        const nm = key.name;
        if (!key.ctrl && !key.meta && nm && nm.length >= 1 && nm >= " ") {
          this.appendText(key.sequence ?? nm);
        }
        return { type: "noop" };
      }
    }
  }

  /** Добавить текст в фильтр: управляющие символы (включая \n\r\t) отбрасываются. */
  private appendText(text: string): void {
    if (this.opts.search === false) return;
    // eslint-disable-next-line no-control-regex
    const cleaned = text.replace(/[\x00-\x1f\x7f]/g, "");
    if (!cleaned) return;
    this.filter += cleaned;
    this.sel = 0;
  }

  /**
   * Строки меню: заголовок, строка поиска, список (окно вокруг выбора),
   * подсказки. maxRows — максимум строк списка; cols — ширина экрана.
   */
  lines(maxRows: number, cols: number, fullScreen = false): string[] {
    const out: string[] = [];
    out.push(paint("text", sanitizeExternal(this.title), BOLD));
    if (fullScreen) out.push("");
    // Строка поиска: плейсхолдер или текст фильтра + блочный курсор.
    if (this.opts.search !== false) {
      const ph = this.opts.searchPlaceholder ?? "Search...";
      const field = paint(this.filter ? "text" : "secondary", tailVisual(sanitizeExternal(this.filter || ph), cols - 4))
        + paint("secondary", "▏");
      out.push(fullScreen ? surfaceRow("  " + field, cols) : field);
    }
    out.push("");
    const rows = this.rows();
    if (!rows.length) {
      out.push(paint("secondary", sanitizeExternal(this.opts.emptyMessage ?? "(нет совпадений)")));
    } else {
      // Окно вокруг выбора: выбранная строка всегда видима.
      let selRow = 0;
      for (let i = 0; i < rows.length; i++) {
        if (rows[i]!.sel === this.sel) {
          selRow = i;
          break;
        }
      }
      const shown = Math.min(rows.length > maxRows ? Math.max(1, maxRows - 1) : maxRows, rows.length);
      let start = 0;
      if (rows.length > shown) {
        start = Math.min(Math.max(0, selRow - Math.floor(shown / 2)), rows.length - shown);
      }
      let gaps = maxRows - shown;
      const roomy = rows.length * 2 - 1 <= maxRows;
      for (let i = start; i < start + shown; i++) {
        const it = rows[i]!.it;
        if (fullScreen && i > start && gaps && shown === rows.length && !rows[i - 1]!.it.section
          && (roomy || it.section || (it.action && !rows[i - 1]!.it.action))) {
          out.push("");
          gaps--;
        }
        out.push(this.rowLine(rows[i]!, cols));
      }
      // Честный индикатор продолжения списка (минимум подсказок).
      const below = rows.length - (start + shown);
      if (below > 0) out.push(paint("secondary", `  ↓ ещё ${below}`));
    }
    out.push("");
    out.push(paint("secondary", this.opts.hints ?? (cols >= 40 ? "↑↓ выбор · Enter открыть · Esc назад" : "↑↓ · Enter · Esc")));
    return out;
  }

  /** Одна строка: маркер ❯/отступ, префикс «+»/отступ, label, пометка справа. */
  private rowLine(row: MenuRow, cols: number): string {
    const it = row.it;
    const labelText = sanitizeExternal(it.label);
    const icon = it.icon ? it.icon + " " : "";
    if (it.section) return paint("secondary", icon + labelText);
    const selected = row.sel === this.sel;
    const accent = this.opts.accent ?? "accent";
    const marker = selected ? paint(accent, "›") : " ";
    const prefix = it.action ? "+ " : "";
    const width = Math.min(cols, this.opts.hintColumn ?? cols);
    const hint = truncateVisual(sanitizeExternal(it.hint ?? ""), Math.floor(width * 0.46));
    const hintW = hint ? visibleLen(hint) + 2 : 0;
    const avail = Math.max(4, width - 3 - hintW);
    const label = prefix + icon + (/[\\/]/.test(labelText) ? tailVisual : truncateVisual)(labelText, avail - visibleLen(prefix + icon));
    const left = `${marker}  ${paint(selected ? accent : it.action ? "success" : "text", label)}`;
    if (hint) return fitSides(left, paint(selected ? accent : "secondary", hint), width);
    return left;
  }
}

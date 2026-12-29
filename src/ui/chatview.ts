// U02/U04/U08: визуальный слой нового TUI поверх экранного движка.
//
// ChatView реализует тот же интерфейс рендеринга, который использует tui.ts
// (banner/user/streamDelta/toolCall/…/stats), но рисует wireframe этапа 4:
// заголовок, блоки диалога, компактные Thinking/инструменты, закреплённый
// ввод и единую группу статистики. Смысловые строки (вопросы, подсказки,
// ошибки) сохранены дословно — контракт поведения L28–L34 не меняется.
//
// U04: Thinking и результаты инструментов компактны по умолчанию, раскрываются
// (/reasoning, /tools); ошибки остаются видимыми (красным).
// U08: скорость и окно контекста берутся из usage текущего хода.

import type { Block, Screen, ScreenSink, ScreenOptions } from "./screen.ts";
import { Screen as ScreenImpl } from "./screen.ts";
import type { Menu } from "./menus.ts";
import { renderMarkdown } from "./markdown.ts";
import { folderGlyph, providerUi, type IconMode } from "./glyphs.ts";
import { BOLD, paint, style, type ThemeRole } from "./theme.ts";
import { sanitizeExternal, tailVisual, visibleLen } from "./style.ts";
import { homedir } from "node:os";
import { fitSides, grid } from "./layout.ts";
import { ToolFeed } from "./tool-feed.ts";
import type { StatsSnapshot } from "./render.ts";
import type { ColorName } from "./style.ts";

interface ThinkingTurn {
  title: Block;
  detail?: Block;
  started: number;
  stopped?: number;
  text: string;
  expanded: boolean;
  truncated?: boolean;
  timed: boolean;
}

export interface TranscriptView {
  blocks: Block[];
  reasoning: ThinkingTurn[];
  tools: { name: string; ok: boolean; result: string }[];
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(1))}M`;
  if (n >= 1000) return `${Number((n / 1000).toFixed(1))}K`;
  return String(n);
}

const COLOR_TO_ROLE: Record<ColorName, ThemeRole> = {
  reset: "text",
  bold: "text",
  dim: "secondary",
  red: "error",
  green: "success",
  yellow: "mode",
  blue: "accent",
  magenta: "thinking",
  cyan: "accent",
  gray: "secondary",
};

export class ChatView {
  readonly screen: Screen;
  private iconMode: IconMode;
  /** Текущий ассистент-блок и его сырой буфер (стриминг по дельтам). */
  private streamBlock: Block | null = null;
  private streamRaw = "";
  /** Следующий кадр с накопленными дельтами Markdown. */
  private streamRenderTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly STREAM_RENDER_MS = 40;
  private feed: ToolFeed;
  private reasoningExpanded = false;
  private reasoningHistory: ThinkingTurn[] = [];
  private thinkingTurn?: ThinkingTurn;
  private thinkingTimer: ReturnType<typeof setInterval> | null = null;
  private static readonly REASONING_BUDGET = 256_000;
  private renderScheduled = false;

  constructor(sink: ScreenSink, opts: ScreenOptions & { iconMode?: IconMode }) {
    this.screen = new ScreenImpl(sink, opts);
    this.iconMode = opts.iconMode ?? "auto";
    this.feed = new ToolFeed(this.screen, () => this.iconMode);
  }

  start(model: string, cwd: string, providerLabel: string): void {
    this.screen.headerLeft = paint("text", "Light Harness", BOLD);
    this.updateStatusBar(model, cwd, providerLabel, undefined);
    this.screen.start();
  }

  stop(): void {
    this.clearThinkingTimer();
    this.closeStream();
    this.screen.stop();
  }

  setReasoningExpanded(on: boolean): void {
    this.reasoningExpanded = on;
    for (const turn of [...this.reasoningHistory, this.thinkingTurn]) {
      if (!turn || !turn.text) continue;
      turn.expanded = on;
      this.renderThinking(turn);
    }
    this.scheduleRender();
  }

  toggleSegment(n: number): "ok" | "empty" | "range" {
    if (!this.reasoningHistory.length) return "empty";
    const turn = this.reasoningHistory[n - 1];
    if (!turn) return "range";
    turn.expanded = !turn.expanded;
    this.renderThinking(turn);
    this.scheduleRender();
    return "ok";
  }

  reasoningSegments(): boolean[] {
    return this.reasoningHistory.map((turn) => turn.expanded);
  }

  setIconMode(mode: IconMode): void {
    this.iconMode = mode;
    this.updateStatusBar(this.lastModel ?? "", this.cwdHint, this.providerHint, this.lastMetrics);
  }

  showMenu(menu: Menu): void {
    this.screen.menu = menu;
    this.scheduleRender();
  }

  updateMenu(menu: Menu): void {
    this.showMenu(menu);
  }

  hideMenu(): void {
    this.screen.menu = null;
    this.scheduleRender();
  }

  showCommandInput(prompt: string | null): void {
    this.screen.commandPrompt = prompt;
    this.scheduleRender();
  }

  // ---- блоки диалога ----

  banner(info: { name: string; version: string; model: string; cwd: string; connection: string }): void {
    // В новом интерфейсе баннер — компактная служебная строка в истории.
    this.screen.pushBlock("system", [
      style("secondary", `${info.name} v${info.version} · ${info.model}`),
      style("secondary", `cwd: ${info.cwd} · ${info.connection}`),
    ]);
    this.scheduleRender();
  }

  /** Вертикальный отступ между смысловыми блоками (этап 5 final п.5):
   *  пустая строка на стыке user/assistant/tool, чтобы диалог не был
   *  сплошным логом. Внутри одного типа блока отступ не добавляется. */
  private maybeSpacer(kind: "user" | "assistant" | "tool"): void {
    const blocks = this.screen.blocks;
    if (blocks.length === 0) return;
    const last = blocks[blocks.length - 1]!;
    if (!["user", "assistant", "tool", "thinking", "reasoning", "progress", "stats", "error"].includes(last.kind)) return;
    if (last.kind === kind) return;
    const lastLine = last.lines[last.lines.length - 1] ?? "";
    if (lastLine === "") return;
    this.screen.pushBlock("system", [""]);
  }

  user(text: string): void {
    this.closeStream();
    this.screen.homeNotice = [];
    // Внешний/вставленный текст санитизируется на отображении (п.7 ревью);
    // содержимое редактора остаётся исходным.
    this.maybeSpacer("user");
    this.screen.pushBlock("user", sanitizeExternal(text).split("\n"));
    this.scheduleRender();
  }

  streamDelta(text: string): void {
    this.closeThinking();
    this.streamRaw += sanitizeExternal(text);
    if (!this.streamBlock) {
      this.maybeSpacer("assistant");
      this.streamBlock = this.screen.pushBlock("assistant", []);
      this.updateMarkdown();
      this.scheduleRender();
    } else if (this.streamRenderTimer === null) {
      // Сохраняем оформленный кадр, пока копятся новые дельты.
      this.streamRenderTimer = setTimeout(() => {
        this.flushStreamFrame();
        this.scheduleRender();
      }, ChatView.STREAM_RENDER_MS);
    }
  }

  endStream(): void {
    this.closeStream();
    this.scheduleRender();
  }

  private flushStreamFrame(): void {
    if (this.streamRenderTimer === null) return;
    clearTimeout(this.streamRenderTimer);
    this.streamRenderTimer = null;
    if (this.streamBlock) this.updateMarkdown();
  }

  private updateMarkdown(): void {
    const block = this.streamBlock!;
    const raw = this.streamRaw;
    const width = grid(this.screen.cols, this.screen.rows).text;
    // Сохраняем исходник для reflow только у таблиц, зависящих от ширины.
    block.reflow = raw.includes("|") && /\n[ |:]*-{2,}/.test(raw)
      ? (cols) => renderMarkdown(raw, { width: cols }) : undefined;
    this.screen.updateBlock(block, renderMarkdown(raw, { width }));
  }

  private closeStream(): void {
    this.flushStreamFrame();
    this.streamBlock = null;
    this.streamRaw = "";
  }

  waiting(open: boolean): void {
    if (open) {
      this.reasoningEnd();
      this.maybeSpacer("assistant");
      const turn = this.beginThinking(true);
      this.thinkingTimer = setInterval(() => {
        this.renderThinking(turn);
        this.scheduleRender();
      }, 250);
    } else {
      this.reasoningEnd();
    }
  }

  private beginThinking(timed = false): ThinkingTurn {
    const title = this.screen.pushBlock("thinking", []);
    const turn: ThinkingTurn = {
      title, started: Date.now(), text: "", expanded: this.reasoningExpanded, timed,
    };
    this.thinkingTurn = turn;
    this.renderThinking(turn);
    this.scheduleRender();
    return turn;
  }

  private renderThinking(turn: ThinkingTurn): void {
    const seconds = ((turn.stopped ?? Date.now()) - turn.started) / 1000;
    this.screen.updateBlock(turn.title, [
      paint("thinking", (turn.text ? (turn.expanded ? "▾ " : "▸ ") : "") + "Thinking" + (turn.timed ? ` · ${seconds.toFixed(1)}s` : "")),
    ]);
    if (!turn.expanded || !turn.text) {
      if (turn.detail) this.screen.removeBlock(turn.detail);
      turn.detail = undefined;
      return;
    }
    const lines = turn.text.split("\n").map((line) => paint("secondary", line));
    if (turn.truncated) lines.unshift(paint("secondary", "Начало рассуждения усечено по бюджету памяти"));
    if (turn.detail) this.screen.updateBlock(turn.detail, lines);
    else turn.detail = this.screen.insertAfter(turn.title, "reasoning", lines);
  }

  private closeThinking(): void {
    this.clearThinkingTimer();
    const turn = this.thinkingTurn;
    if (turn && turn.stopped === undefined) {
      turn.stopped = Date.now();
      if (!turn.text && turn.stopped - turn.started < 250) {
        this.screen.updateBlock(turn.title, []);
      } else this.renderThinking(turn);
    }
  }

  private clearThinkingTimer(): void {
    if (this.thinkingTimer) clearInterval(this.thinkingTimer);
    this.thinkingTimer = null;
  }

  reasoningDelta(text: string): void {
    const clean = sanitizeExternal(text);
    if (!clean) return;
    const turn = this.thinkingTurn ?? this.beginThinking();
    turn.text += turn.text ? "\n\n" + clean : clean;
    if (turn.text.length > ChatView.REASONING_BUDGET) {
      turn.text = turn.text.slice(-ChatView.REASONING_BUDGET);
      turn.truncated = true;
    }
    if (!turn.title.activate) {
      turn.title.activate = () => {
        turn.expanded = !turn.expanded;
        this.renderThinking(turn);
      };
      turn.title.phys = undefined;
    }
    this.renderThinking(turn);
    this.scheduleRender();
  }

  reasoningEnd(): void {
    const turn = this.thinkingTurn;
    if (!turn) return;
    this.closeThinking();
    this.thinkingTurn = undefined;
    if (turn.text) this.reasoningHistory.push(turn);
    else if (!turn.title.lines.length) this.screen.removeBlock(turn.title);
    let total = this.reasoningHistory.reduce((sum, item) => sum + item.text.length, 0);
    while (total > ChatView.REASONING_BUDGET) {
      const oldest = this.reasoningHistory.shift()!;
      total -= oldest.text.length;
      oldest.text = "";
      oldest.title.activate = undefined;
      this.renderThinking(oldest);
    }
    this.scheduleRender();
  }

  /** История вызовов инструментов (этап 5 final п.7: раскрытие предыдущих). */
  private toolHistory: { name: string; ok: boolean; result: string }[] = [];

  toolCall(name: string, argsText: string, id?: string): void {
    const progress = this.streamBlock ?? undefined;
    this.closeStream();
    this.closeThinking();
    if (progress) {
      progress.kind = "progress";
      progress.reflow = undefined;
      this.screen.updateBlock(progress, progress.lines.map(line => paint("secondary", sanitizeExternal(line))));
    }
    if (!this.feed.continues(name, progress)) this.maybeSpacer("tool");
    this.feed.start(name, argsText, id, progress);
    this.scheduleRender();
  }

  toolResult(name: string, ok: boolean, result: string, id?: string, fullResult?: string): void {
    this.closeStream();
    const clean = sanitizeExternal(result);
    if (!this.feed.finish(name, ok, clean, id)) {
      this.toolCall(name, "", id);
      this.feed.finish(name, ok, clean, id);
    }
    this.toolHistory.push({ name: sanitizeExternal(name), ok, result: fullResult === undefined ? clean : sanitizeExternal(fullResult) });
    this.scheduleRender();
  }

  /** Список вызовов инструмента за сессию (этап 5 final п.7). */
  listToolCalls(): string[] {
    if (this.toolHistory.length === 0) return [];
    return this.toolHistory.map(
      (h, i) =>
        `#${i + 1} ${h.name} — ${h.ok ? "ок" : "ошибка"}, ${h.result.split("\n").length} строк (/tools ${i + 1})`,
    );
  }

  /** Раскрыть полный результат вызова #n (включая предыдущие). */
  printToolResult(n: number): "ok" | "empty" | "range" {
    if (this.toolHistory.length === 0) return "empty";
    if (n < 1 || n > this.toolHistory.length) return "range";
    const h = this.toolHistory[n - 1]!;
    const lines = (h.result.endsWith("\n") ? h.result : h.result + "\n").split("\n");
    this.screen.pushBlock("system", [
      style("secondary", `— результат #${n}: ${h.name}${h.ok ? "" : " (ошибка)"} —`),
      ...lines,
    ]);
    this.scheduleRender();
    return "ok";
  }

  printLastFullResult(): void {
    const r = this.toolHistory.at(-1);
    if (!r) {
      this.system("(результатов инструментов ещё не было)", "gray");
      return;
    } else {
      this.screen.pushBlock("system", [
        style("secondary", `— последний результат: ${r.name}${r.ok ? "" : " (ошибка)"} —`),
        ...(r.result.endsWith("\n") ? r.result : r.result + "\n").split("\n"),
      ]);
    }
    this.scheduleRender();
  }

  toolParseError(name: string, error: string): void {
    this.toolResult(name, false, `Разбор аргументов не удался: ${error}`, this.feed.lastId);
  }

  system(text: string, ...colors: ColorName[]): void {
    this.closeStream();
    const role = colors.length > 0 ? COLOR_TO_ROLE[colors[0]!] ?? "secondary" : null;
    // Системные сообщения несут данные инструментов/ошибки — санитизация
    // (п.7 ревью); внутренние подсказки Control-символов не содержат.
    const lines = sanitizeExternal(text).split("\n").map((l) => (role ? paint(role, l) : l));
    if (this.screen.homeActive || this.screen.commandPrompt !== null) this.screen.homeNotice = lines;
    else this.screen.pushBlock(role === "error" ? "error" : "system", lines);
    this.scheduleRender();
  }

  clearHomeNotice(): void {
    if (!this.screen.homeNotice.length) return;
    this.screen.homeNotice = [];
    this.scheduleRender();
  }

  error(text: string): void {
    this.system(text, "red");
  }

  showHelp(text: string): void {
    this.showSystemBlock(text.split("\n").map(line =>
      line.replace(/(\/[a-z-]+)/g, cmd => paint("accent", cmd))));
  }

  showReport(text: string): void {
    this.showSystemBlock(sanitizeExternal(text).split("\n"));
  }

  private showSystemBlock(lines: string[]): void {
    this.closeStream();
    const block = this.screen.pushBlock("system", lines);
    this.screen.scrollToBlock(block);
    this.scheduleRender();
  }

  blank(): void {
    if (this.screen.blocks.at(-1)?.kind === "stats") return;
    this.screen.pushBlock("system", [""]);
    this.scheduleRender();
  }

  /** Строка статистики после хода + единая группа метрик внизу (U08). */
  stats(s: StatsSnapshot): void {
    const elapsed = s.elapsedMs < 100 ? `${s.elapsedMs} ms` : `${(s.elapsedMs / 1000).toFixed(1)}s`;
    this.screen.pushBlock("stats", [paint("secondary", `${sanitizeExternal(s.model)} · ${elapsed}`)]);
    this.updateMetrics(s);
    this.scheduleRender();
  }

  updateMetrics({ speed, contextUsed, contextTotal }: Pick<StatsSnapshot, "speed" | "contextUsed" | "contextTotal">): void {
    const last = this.lastMetrics;
    if (last && last.speed === speed && last.contextUsed === contextUsed && last.contextTotal === contextTotal) return;
    this.updateStatusBar(this.lastModel ?? "", this.cwdHint, this.providerHint, { speed, contextUsed, contextTotal });
  }

  private cwdHint = "";
  private providerHint = "";

  setContextHints(cwd: string, providerLabel: string): void {
    this.cwdHint = cwd;
    this.providerHint = providerLabel;
    this.updateStatusBar(this.lastModel ?? "", cwd, providerLabel, this.lastMetrics);
  }

  private lastModel?: string;
  private lastMetrics?: { speed?: number; contextUsed?: number; contextTotal?: number };

  private updateStatusBar(
    model: string,
    cwd: string,
    providerLabel: string,
    metrics: { speed?: number; contextUsed?: number; contextTotal?: number } | undefined,
  ): void {
    this.lastModel = model;
    if (metrics) this.lastMetrics = metrics;
    this.cwdHint = cwd;
    this.providerHint = providerLabel;
    this.screen.headerRight = paint("secondary", "1.0");
    const folder = folderGlyph(this.iconMode);
    const home = homedir();
    const path = sanitizeExternal(cwd.startsWith(home + "\\") || cwd.startsWith(home + "/")
      ? "~" + cwd.slice(home.length).replaceAll("\\", "/") : cwd);
    const prefix = path ? folder + " " : "";
    this.screen.statusLeft = paint("secondary", prefix + path);
    // Единая сине-серая группа метрик (U01: не три разноцветные метрики).
    const m = this.lastMetrics;
    const speed = m?.speed !== undefined && Number.isFinite(m.speed) && m.speed >= 0 ? `${m.speed.toFixed(0)} t/s` : "";
    const used = m?.contextUsed !== undefined && Number.isFinite(m.contextUsed) && m.contextUsed >= 0 ? m.contextUsed : undefined;
    const total = m?.contextTotal !== undefined && Number.isFinite(m.contextTotal) && m.contextTotal > 0 ? m.contextTotal : undefined;
    const percent = used !== undefined && total !== undefined ? String(Math.min(100, Math.round(100 * (used / total)))) : "—";
    const context = speed || used !== undefined || total !== undefined
      ? `${used === undefined ? "—" : fmtTokens(used)}/${total === undefined ? "—" : fmtTokens(total)} · ${percent}%` : "";
    const metricText = [speed, context].filter(Boolean).join(" · ");
    const provider = providerUi(providerLabel, this.iconMode);
    const label = (provider.icon ? provider.icon + "  " : "") + provider.label;
    const providerStatus = paint("secondary", sanitizeExternal(label));
    this.screen.statusRight = metricText ? paint("accent", metricText) : providerStatus;
    this.screen.statusLayout = width => {
      const homeScreen = this.screen.homeActive;
      let right = homeScreen ? providerStatus : this.screen.statusRight;
      if (!homeScreen && visibleLen(right) > width - 10) {
        right = context ? paint("accent", context) : "";
        if (visibleLen(right) > width) right = paint("accent", `${percent}%`);
      }
      const room = width - Math.max(visibleLen(right), !homeScreen && metricText && width >= 54 ? 32 : 0) - 1;
      return fitSides(paint("secondary", prefix + tailVisual(path, room - visibleLen(prefix))), right, width);
    };
    this.screen.inputFooterLeft = paint("mode", sanitizeExternal(this.agentMode)) + "   "
      + paint("text", sanitizeExternal(model || "(модель не выбрана)"));
    this.screen.inputFooterRight = paint("secondary", "Tab режим");
    this.scheduleRender();
  }

  private agentMode = "Normal";

  setAgentMode(label: string): void {
    if (label === this.agentMode) return;
    this.agentMode = label;
    this.updateStatusBar(this.lastModel ?? "", this.cwdHint, this.providerHint, this.lastMetrics);
  }

  clear(): void {
    this.closeStream();
    this.closeThinking();
    this.reasoningEnd();
    this.screen.menu = null;
    this.reasoningHistory = [];
    this.feed.clear();
    this.toolHistory = [];
    this.screen.resetContent();
    this.scheduleRender();
  }

  /** Сброс устаревших метрик при смене модели/сессии (этап 5 final п.12). */
  resetMetrics(): void {
    this.lastMetrics = undefined;
    this.updateStatusBar(this.lastModel ?? "", this.cwdHint, this.providerHint, undefined);
  }

  snapshotTranscript(): TranscriptView {
    return {
      blocks: [...this.screen.blocks],
      reasoning: [...this.reasoningHistory],
      tools: [...this.toolHistory],
    };
  }

  restoreTranscript(view: TranscriptView): void {
    this.screen.blocks = [...view.blocks];
    this.reasoningHistory = [...view.reasoning];
    this.toolHistory = [...view.tools];
    this.scheduleRender();
  }

  setDisplayModel(model: string, providerLabel: string): void {
    this.updateStatusBar(model, this.cwdHint, providerLabel, this.lastMetrics);
  }

  onResize(): void {
    this.flushStreamFrame();
    this.scheduleRender();
  }

  // ---- батчинг отрисовки: дельты пачкой, без задержки ввода ----

  private scheduleRender(): void {
    if (this.renderScheduled) return;
    this.renderScheduled = true;
    queueMicrotask(() => {
      this.renderScheduled = false;
      this.screen.render();
    });
  }
}

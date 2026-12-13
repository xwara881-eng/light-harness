// Этап 5 (N02–N04): помощники workspace — недавние папки, проверка путей,
// списки каталогов для просмотра дерева. Нулевые зависимости.
//
// Никакого автоматического сканирования диска (N04): списки строятся только
// по действию пользователя (открытие browse, проверка недавних).

import { existsSync, statSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { HarnessConfig } from "./config.ts";

/** Лимит недавних папок (MRU: новые сверху, старые выпадают). */
export const RECENT_LIMIT = 12;

/**
 * Лимит списка каталогов в просмотре дерева (N02). Этап 5 final п.10:
 * поднят до 5000 — поиск меню фильтрует по всему списку, а не по первым
 * 200; рендер окна меню от длины списка не зависит (stage5 bench).
 */
export const BROWSE_LIMIT = 5000;

export function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Добавить папку в недавние (MRU: новая наверх, дубликаты убираются). */
export function addRecentWorkspace(cfg: HarnessConfig, p: string): void {
  const list = (cfg.recentWorkspaces ?? []).filter((x) => x !== p);
  list.unshift(p);
  cfg.recentWorkspaces = list.slice(0, RECENT_LIMIT);
}

/** Удалить запись из недавних. Саму папку НЕ трогаем (N04). */
export function removeRecentWorkspace(cfg: HarnessConfig, p: string): void {
  cfg.recentWorkspaces = (cfg.recentWorkspaces ?? []).filter((x) => x !== p);
}

/** Недавние папки, которые ещё существуют на диске (пропавшие пропускаем). */
export function listRecentWorkspaces(cfg: HarnessConfig): string[] {
  return (cfg.recentWorkspaces ?? []).filter((p) => isDir(p));
}

export type PathResolution = { ok: true; path: string } | { ok: false; error: string };

/**
 * Ручной путь (N02: пробелы, Unicode, диски Windows; относительный — от
 * текущего workspace; «~» — домашняя папка; кавычки вокруг пути — допускаются,
 * например при перетаскивании). Должен быть существующим каталогом.
 */
export function resolveWorkspaceInput(input: string, from: string): PathResolution {
  const raw = input.trim().replace(/^"(.*)"$/, "$1");
  if (!raw) return { ok: false, error: "пустая строка не принимается — введите путь" };
  let p = raw;
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
    p = path.join(homedir(), p.slice(2));
  }
  if (!path.isAbsolute(p)) p = path.resolve(from, p);
  if (!existsSync(p)) return { ok: false, error: `путь не найден: ${p}` };
  if (!isDir(p)) return { ok: false, error: `это не папка: ${p}` };
  return { ok: true, path: p };
}

export interface DirListing {
  /** Имена подкаталогов (сортировка, без symlink, с лимитом). */
  entries: string[];
  /** Родительский каталог; null — корень. */
  parent: string | null;
  /** Список урезан лимитом (BROWSE_LIMIT). */
  truncated: boolean;
  /** Каталог нечитаем (права, исчез) — текст ошибки. */
  error?: string;
}

/**
 * Список подкаталогов каталога (N02: просмотр локального дерева).
 * Symlink пропускаются (Dirent из lstat: ссылка — не каталог): без петель
 * и surprises с правами. Лимит — BROWSE_LIMIT.
 */
export function listDirs(dir: string, limit = BROWSE_LIMIT): DirListing {
  const parent = path.dirname(dir);
  // Windows: dirname("C:\\") === "C:\\" — корень (другие диски добавляет
  // вызывающий через listWindowsDrives).
  const atRoot = parent === dir;
  let entries: string[] = [];
  let error: string | undefined;
  try {
    const ents = readdirSync(dir, { withFileTypes: true });
    entries = ents
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return {
    entries: entries.slice(0, limit),
    parent: atRoot ? null : parent,
    truncated: entries.length > limit,
    error,
  };
}

/** Windows: корни существующих дисков (для просмотра от корня, N02). */
export function listWindowsDrives(): string[] {
  if (process.platform !== "win32") return [];
  const out: string[] = [];
  for (let c = 65; c <= 90; c++) {
    const root = `${String.fromCharCode(c)}:\\`;
    if (existsSync(root)) out.push(root);
  }
  return out;
}
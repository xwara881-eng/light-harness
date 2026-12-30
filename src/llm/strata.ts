// Конфиг Strata: ключ inference-сервера из ~/.strata/data/state.json.
// Десктоп Strata кладёт ключ в serving.apiKey; HARNESS_API_KEY перекрывает его.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const STRATA_URL = "http://127.0.0.1:8080/v1";

/** Путь к state.json десктопа Strata (можно переопределить в тестах). */
export function strataStatePath(): string {
  return path.join(homedir(), ".strata", "data", "state.json");
}

/** Достаёт serving.apiKey из state.json; null, если файла нет или ключа нет. */
export function loadStrataApiKey(statePath: string = strataStatePath()): string | null {
  try {
    const raw = readFileSync(statePath, "utf8");
    const state = JSON.parse(raw) as { serving?: { apiKey?: unknown } };
    const key = state.serving?.apiKey;
    return typeof key === "string" && key.length > 0 ? key : null;
  } catch {
    return null;
  }
}

/** Подсказка, когда сервер не отвечает или ключ не найден. */
export const STRATA_HINT =
  "Strata-сервер не найден: запусти `strata launch` или включи Serving в десктопе. " +
  "Ключ лежит в ~/.strata/data/state.json → serving.apiKey (или задай HARNESS_API_KEY).";

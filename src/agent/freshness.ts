import type { SearchFreshness } from "../types.ts";

const RECENT = /\b(?:latest|newest|newer|most recent|up[- ]to[- ]date|current (?:version|release|price))\b|(?:актуальн\p{L}*|свеж\p{L}*|новейш\p{L}*|поновее|более нов\p{L}*|не новые|новые модели|самые новые|последн\p{L}*\s+(?:верси|релиз|новост)|текущ\p{L}*\s+(?:верси|цен|курс))/iu;
const CORRECTION_WORDS = new Set("а они это эти же совсем вообще уже есть ещё еще давай хочу найди поищи что-то можно мне нужны варианты модели не более самые поновее посвежее новые свежие актуальные новейшие newer newest latest any something ones models llms please".split(" "));
const TEXT_TASK = /^(?:\s*)(?:\b(?:translate|rewrite|rephrase|summarize)\b|переведи(?:те)?\s|перепиши(?:те)?\s|перефразируй(?:те)?\s|сочини(?:те)?\s)/iu;
const MODEL_SELECTION = /\b(?:dense|llms?|language models?)\b|модел|плотн/iu;
const MODEL_CEILING = /(?:\b(?:under|below|up to|at most|less than|max(?:imum)?)\s+|(?:^|\s)до\s+|≤\s*)(\d+(?:[.,]\d+)?)\s*(?:b\b|billion\b|млрд(?!\p{L}))/iu;
const USER_PERIOD = /(?:^|[^\p{L}\d])(?:19|20)\d{2}(?:г(?:од\p{L}*)?)?(?![\p{L}\d])|\b(?:last year|previous year|as of|before|after)\b|(?:в прошлом году|на момент|по состоянию на|за последние\s+\d+)/iu;

export function localDate(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function isCorrection(text: string): boolean {
  if (text.length > 100 || !RECENT.test(text)) return false;
  const words = text.toLowerCase().match(/[\p{L}\d-]+/gu) ?? [];
  return words.every((word) => CORRECTION_WORDS.has(word));
}

/** Resolve an elliptical 'newer' follow-up to the previous substantive request. */
export function freshnessTopic(question: string, priorQuestion?: string | string[]): string {
  const previous = typeof priorQuestion === "string" ? [priorQuestion] : priorQuestion;
  return isCorrection(question) ? previous?.findLast(text => !isCorrection(text)) ?? question : question;
}

export function historicalFreshnessQuestion(question: string, priorQuestion?: string | string[]): string | undefined {
  const topic = freshnessTopic(question, priorQuestion);
  return topic !== question && USER_PERIOD.test(topic) ? topic : undefined;
}

export function searchFreshness(question: string, priorQuestion?: string | string[], today = localDate()): SearchFreshness | undefined {
  if (TEXT_TASK.test(question) || USER_PERIOD.test(question) || /https?:\/\//i.test(question)) return undefined;
  const recent = RECENT.test(question);
  // Short corrections such as “вообще не новые” inherit the preceding model constraint.
  const topic = freshnessTopic(question, priorQuestion);
  if (USER_PERIOD.test(topic)) return undefined;
  const match = MODEL_SELECTION.test(topic) ? MODEL_CEILING.exec(topic) : null;
  const ceiling = Number(match?.[1]?.replace(",", "."));
  const catalog = ceiling > 0 && Number.isSafeInteger(Math.floor(ceiling * 1e9))
    ? { ceiling, denseOnly: /\bdense\b|плотн/iu.test(topic) } : undefined;
  if (!recent && !catalog) return undefined;
  const since = new Date(`${today}T00:00:00Z`);
  since.setUTCDate(since.getUTCDate() - (catalog ? (recent ? 180 : 365) : 90));
  return { today, since: since.toISOString().slice(0, 10), catalog, newestFirst: recent,
    ...(topic !== question ? { inheritedQuestion: topic } : {}) };
}

export function currentSearchArgs(args: Record<string, unknown>, scope: SearchFreshness, firstSearch: boolean): Record<string, unknown> {
  if (firstSearch && scope.catalog) {
    return { source: "models", max_parameters_b: scope.catalog.ceiling, dense_only: scope.catalog.denseOnly };
  }
  if (args.url) return args;
  const phrase = typeof args.query === "string" ? args.query : "";
  const benchmark = /\b(?:benchmarks?|leaderboard|evaluation|mmlu|gpqa|elo)\b|бенчмарк|рейтин[гк]/iu.test(phrase);
  if (args.source === "models" && !benchmark) {
    if (!scope.catalog) return args;
    return { ...args, max_parameters_b: scope.catalog.ceiling, dense_only: scope.catalog.denseOnly };
  }
  if (!phrase) return args;
  const year = scope.today.slice(0, 4);
  const query = phrase.replace(/(^|[\s(])((?:19|20)\d{2})(?=$|[\s.,)])/g,
    (match, boundary: string, requestedYear: string) => requestedYear === year ? match : boundary)
    .replace(/\s{2,}/g, " ").trim();
  if (!query) return args;
  if (args.source === "models") return { source: "web", query };
  return query !== args.query ? { ...args, query } : args;
}

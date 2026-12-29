import { quantities } from "./quantities.ts";

// The final synthesis has no tool messages. Keep complete results while they fit.
// When a smaller window requires excerpts, keep the source and rank whole lines.
export function researchExcerpts(results: string[], question: string, limit: number): string {
  const terms = new Set(question.toLowerCase().match(/[\p{L}\d]{3,}/gu));
  const sources = [...new Set(results)].sort((a, b) => Number(b.startsWith("Источник: ")) - Number(a.startsWith("Источник: ")));
  if (sources.reduce((size, source) => size + source.length + 2, -2) <= limit) return sources.join("\n\n");
  const blocks: string[] = [];
  let remaining = limit;
  for (const [i, source] of sources.entries()) {
    const budget = Math.floor(remaining / (sources.length - i));
    const lines = source.split("\n");
    const header = lines.shift()!;
    if (header.length > budget && /^Источник: /.test(header)) continue;
    if (header.length > budget) lines.unshift(header);
    const selected = [header.length <= budget ? header : ""];
    let size = selected[0]!.length;
    const candidates = lines.flatMap(line => line.match(/.{1,320}(?:\s|$)|.{1,320}/gu) ?? []).map((text, index) => {
      const words = text.toLowerCase().match(/[\p{L}\d]{3,}/gu) ?? [];
      const score = words.filter(word => terms.has(word)).length + (/\d\s*%/.test(text) ? 10 : 0)
        + (/\d[.,]\d/.test(text) ? 5 : 0) + (/https?:\/\//.test(text) ? 2 : 0);
      return { text, index, score };
    });
    for (const { text, index } of candidates.sort((a, b) => b.score - a.score)) {
      if (size + text.length + 1 > budget) continue;
      selected[index + 1] = text;
      size += text.length + 1;
    }
    const block = selected.filter(Boolean).join("\n");
    if (block) {
      blocks.push(block);
      remaining -= block.length + 2;
    }
  }
  return blocks.join("\n\n");
}

const link = /https?:\/\/[^\s<>\]"')]+/gi;
export function linksInText(text: string): Set<string> {
  return new Set([...text.matchAll(link)].map(match => {
    const index = match.index ?? 0;
    const format = /(?:\*{1,3}|_{1,3}|`+)$/.exec(text.slice(Math.max(0, index - 8), index))?.[0];
    const url = match[0].replace(/[.,;:]+$/, "");
    return webUrlKey(format && url.endsWith(format) ? url.slice(0, -format.length) : url);
  }));
}

export function webUrlKey(raw: string): string {
  try {
    const url = new URL(raw.replace(/[.,;:]+$/, ""));
    url.hash = "";
    return url.href.replace(/%5f/gi, "_");
  } catch { return raw; }
}

function sourceAddress(result: string): RegExpExecArray | null {
  return /^Источник: (https?:\/\/\S+)(?:\r?\nЗапрошенный URL: (https?:\/\/\S+))?(?=\r?\n|$)/.exec(result);
}

export function openedPages(results: string[]): Set<string> {
  return new Set(results.flatMap(text => {
    const source = sourceAddress(text);
    return source ? [webUrlKey(source[1]!)] : [];
  }));
}

function sourceAddresses(results: string[]): Set<string> {
  return new Set(results.flatMap(text => sourceAddress(text)?.slice(1).filter(Boolean).map(webUrlKey) ?? []));
}

export function searchLinks(result: string): string[] {
  // The search tool prints each ranked URL on its own line after a single-line title.
  // Page bodies and arbitrary links in snippets do not supply candidates.
  if (result.startsWith("Источник: ") || !/^.+ · \d+ результатов\. Сниппеты помогают выбрать страницу для проверки\.$/m.test(result)) return [];
  return [...result.matchAll(/^\d+\. [^\r\n]+\r?\n {3}(https?:\/\/[^\s]+)\r?$/gm)].map(match => match[1]!);
}

export function nextResearchPage(results: string[], attempted: ReadonlySet<string>, question: string): string | undefined {
  const opened = sourceAddresses(results);
  const topic = question.toLowerCase();
  const words = new Set(topic.match(/[a-z0-9]{3,}/g));
  let next: { url: string; score: number } | undefined;
  for (const url of results.flatMap(searchLinks)) {
    const key = webUrlKey(url);
    if (attempted.has(key) || opened.has(key)) continue;
    let hostname: string;
    try {
      const parsed = new URL(url);
      if (parsed.username || parsed.password) continue;
      hostname = parsed.hostname;
    } catch { continue; }
    // Prefer a domain named by the task or an organization that matches its host.
    const labels = hostname.split(".");
    const organization = labels.at(-2);
    const score = (topic.includes(hostname) ? 4 : organization && words.has(organization) ? 2 : 0)
      + (labels.some(label => label === "gov" || label === "edu" || label === "int") ? 1 : 0);
    if (!next || score > next.score) next = { url, score };
  }
  return next?.url;
}

export function requestedPages(question: string): number {
  const match = /(?:открой(?:те)?|прочитай(?:те)?|open|read)\s+(?:(?:минимум|не менее|at least)\s+)?(\d+|два|две|two|три|three)\s+(?:первоисточ|источник|страниц|(?:primary )?sources?|pages?)/iu.exec(question);
  return match ? Number(match[1]) || (/три|three/i.test(match[1]!) ? 3 : 2) : 0;
}

// Compare normalized quantities against the collected source text.
export function researchCheck(text: string, results: string[], minimum: number, attemptedPage = false): string {
  const pages = openedPages(results);
  const citations = linksInText(text);
  const notes: string[] = [];
  if (minimum > pages.size) notes.push(`Открыто страниц ${pages.size} из запрошенных ${minimum}.`);
  else if (!pages.size) {
    if (attemptedPage) notes.push("Ни одну страницу не удалось прочитать. Проверьте сведения по первоисточникам.");
    else if (results.some(result => searchLinks(result).length)) notes.push("Страницы не открывались. Сведения в поисковой выдаче не сверены с первоисточниками.");
    else if (!results.length) notes.push("Источники не проверены. Веб-поиск не вернул данных.");
  }
  const addresses = sourceAddresses(results);
  const missing = [...citations].filter(url => !addresses.has(url));
  if (missing.length) notes.push(`Ссылок без прямого открытия — ${missing.length} из ${citations.size}.`);
  if (pages.size && !citations.size) notes.push("В ответе нет полных ссылок на открытые страницы.");
  const found = quantities(results.join("\n"));
  const unmatched = [...quantities(text)].flatMap(([key, label]) => found.has(key) ? [] : [label]);
  if (unmatched.length) notes.push(`В полученных фрагментах нет точных значений ${unmatched.slice(0, 6).join(", ")}. Проверьте расчёты.`);
  return notes.length ? `\n\n[Проверка источников] ${notes.join(" ")}` : "";
}

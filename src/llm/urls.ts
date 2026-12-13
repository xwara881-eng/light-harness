export const DEFAULT_URLS: Record<string, string> = {
  lmstudio: "http://127.0.0.1:1234/v1",
  "llama.cpp": "http://127.0.0.1:8080/v1",
  openai: "http://127.0.0.1:8080/v1",
  ollama: "http://localhost:11434/v1",
};

export function normalizeBaseUrl(value: string): string {
  const u = new URL(value.trim());
  if (
    !/^https?:$/.test(u.protocol) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  ) {
    throw new Error(
      "Нужен HTTP(S) URL без логина, пароля, параметров и фрагмента",
    );
  }
  return u.href.replace(/\/+$/, "");
}

function apiRoot(value: string): string {
  const base = normalizeBaseUrl(value);
  const prefix = base.replace(/\/(chat\/completions|models)$/, "");
  return prefix !== base || prefix.endsWith("/v1") ? prefix : `${prefix}/v1`;
}

export const serviceRoot = (base: string) => apiRoot(base).replace(/\/v1$/, "");
export const chatCompletionsUrl = (base: string) =>
  `${apiRoot(base)}/chat/completions`;
export const modelsUrl = (base: string) => `${apiRoot(base)}/models`;

export function sameServerOrigin(a: string, b: string): boolean {
  try {
    return (
      new URL(normalizeBaseUrl(a)).origin ===
      new URL(normalizeBaseUrl(b)).origin
    );
  } catch {
    return false;
  }
}

export function positiveInteger(
  value: unknown,
  field: string,
): number | undefined {
  if (value === undefined || value === "") return undefined;
  const n = Number(value);
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(n) || n < 1)
    throw new Error(`${field}: нужно целое число >0`);
  return n;
}

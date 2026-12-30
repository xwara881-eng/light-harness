import { spawn } from "node:child_process";
import { tmpdir } from "node:os";

export const MAX_PDF_BYTES = 64 * 1024 * 1024;

// No files, user-supplied Python expressions or URL access in the reader.
const reader = `
import sys
try:
    import pymupdf
except ImportError:
    sys.exit(3)
doc = pymupdf.open(stream=sys.stdin.buffer.read(), filetype='pdf')
if doc.needs_pass:
    sys.exit(4)
remaining = 2000000
for index in range(min(len(doc), 500)):
    page = doc[index].get_text('text', sort=True).strip()
    if page:
        sys.stdout.buffer.write((str(index+1)+'\\t'+page[:remaining].replace('\\x00',' ')+'\\x00').encode('utf-8'))
        remaining -= len(page)
        if remaining <= 0:
            break
`;

export async function readPdfPages(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  const raw = await new Promise<string>((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(process.platform === "win32" ? "python" : "python3", ["-I", "-c", reader], {
      cwd: tmpdir(), signal, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("PDF не удалось прочитать за 15 секунд"));
    }, 15_000);
    const chunks: Buffer[] = [];
    const missing = new Error("Для чтения PDF нужны Python 3 и PyMuPDF (python -m pip install pymupdf)");
    child.stdout.on("data", data => chunks.push(data));
    child.stdin.on("error", () => {}); // early exit, e.g. missing dependency
    child.once("error", error => { clearTimeout(timer); reject(signal?.aborted ? error : missing); });
    child.once("close", code => {
      clearTimeout(timer);
      if (code === 3) return reject(missing);
      if (code === 4) return reject(new Error("PDF защищён паролем"));
      if (code !== 0) return reject(new Error("Не удалось разобрать PDF"));
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    child.stdin.end(bytes);
  });
  if (!raw) throw new Error("В PDF нет доступного текста. Для сканов требуется OCR.");
  return raw;
}

export function pdfExcerpt(raw: string, focus: string): string {
  const terms = [...new Set(focus.toLowerCase().match(/[\p{L}\d]+(?:[.,]\d+)?%?/gu))].filter(t => t.length > 1).slice(0, 32);
  const excerpts: { score: number; text: string }[] = [];
  for (const entry of raw.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const page = entry.slice(0, tab);
    const text = entry.slice(tab + 1).replace(/\s+/g, " ");
    for (let i = 0; i < text.length; i += 750) {
      const part = text.slice(i, i + 900);
      const lower = part.toLowerCase();
      const score = terms.reduce((n, term) => n + Number(lower.includes(term)), 0);
      excerpts.push({ score, text: `[PDF · с. ${page}] ${part}` });
    }
  }
  if (!excerpts.length) throw new Error("В PDF нет доступного текста. Для сканов требуется OCR.");
  return excerpts.sort((a, b) => b.score - a.score).slice(0, 8).map(x => x.text).join("\n");
}

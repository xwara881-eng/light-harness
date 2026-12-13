// Запуск shell-команд с таймаутом, лимитом вывода и отменой по AbortSignal.
// Используют spawn (не exec), чтобы при отмене/таймауте убивать процесс,
// а не оставлять фоновых детей: на Windows снимается всё дерево taskkill /T.

import { spawn } from "node:child_process";
import type { Tool, ToolContext } from "../types.ts";

const TIMEOUT_MS = 20_000;
const MAX_OUTPUT = 20_000; // символов

/**
 * Декодирование вывода дочернего процесса. На Windows stdout консольных
 * приложений идёт в OEM-кодировке (cp866) или ANSI (cp1251), а не в UTF-8:
 * наивный `buf.toString("utf8")` даёт mojibake (). Порядок: строгий UTF-8;
 * затем две кодовые страницы Windows, выбор — по статистике символов:
 * верная декодировка даёт кириллицу, ложная — рамки псевдографики и
 * латиницу-символы. ASCII-содержимое декодируется одинаково всегда.
 */
function pageScore(s: string): number {
  let cyr = 0;
  let junk = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if (c >= 0x0410 && c <= 0x044f) cyr += 1;
    else if ((c >= 0x2500 && c <= 0x257f) || (c >= 0x0080 && c <= 0x00ff))
      junk += 1;
  }
  return cyr - junk * 2;
}

export function decodeOutput(buf: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    // не UTF-8 — ниже кодовые страницы Windows
  }
  if (process.platform === "win32") {
    let best: string | undefined;
    let bestScore = -Infinity;
    for (const label of ["windows-1251", "ibm866"]) {
      try {
        const s = new TextDecoder(label).decode(buf);
        const score = pageScore(s);
        if (score > bestScore) {
          bestScore = score;
          best = s;
        }
      } catch {
        // метка не поддерживается средой — пропускаем
      }
    }
    if (best !== undefined) return best;
  }
  return new TextDecoder("utf-8").decode(buf);
}

export const runShellTool: Tool = {
  spec: {
    name: "run_shell",
    description: "Run a shell command in the workspace (20s timeout).",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Command to run" },
      },
      required: ["command"],
    },
  },
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    const command = args["command"];
    if (typeof command !== "string" || !command.trim())
      throw new Error("нужна команда");
    // L32: сигнал отмены проверяется непосредственно перед spawn — между
    // подтверждением и запуском могла прийти отмена.
    if (ctx.signal?.aborted) {
      const err = new Error("операция отменена");
      err.name = "AbortError";
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const env = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => !/^HARNESS_(API_KEY|MOCK_SCRIPT)$/i.test(key),
        ),
      );
      const child = spawn(command, {
        env,
        cwd: ctx.cwd,
        shell: true,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        // На POSIX ребёнок становится лидером собственной группы процессов:
        // тогда process.kill(-pid) снимает всю группу (оболочку и её детей),
        // а не только /bin/sh. На Windows группы не используются — там
        // дерево снимается taskkill /T.
        detached: process.platform !== "win32",
      });
      let chunks: Buffer[] = [];
      let bytes = 0;
      let killed = false;

      const killTree = (): void => {
        if (killed) return;
        killed = true;
        if (child.pid === undefined) return;
        if (process.platform === "win32") {
          // убиваем всё дерево (cmd.exe и его детей), а не только оболочку
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
            env,
          }).on("error", () => child.kill());
        } else {
          // отрицательный pid = вся группа процессов ребёнка
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // процесс уже мёртв — не ошибка
            try {
              child.kill("SIGKILL");
            } catch {
              /* уже мёртв */
            }
          }
        }
      };

      const onAbort = (): void => killTree();
      if (ctx.signal) {
        if (ctx.signal.aborted) onAbort();
        else ctx.signal.addEventListener("abort", onAbort, { once: true });
      }
      const timer = setTimeout(killTree, TIMEOUT_MS);

      child.stdout?.on("data", (d: Buffer) => {
        if (bytes < MAX_OUTPUT * 2) {
          chunks.push(d);
          bytes += d.length;
        }
      });
      child.stderr?.on("data", (d: Buffer) => {
        if (bytes < MAX_OUTPUT * 2) {
          chunks.push(d);
          bytes += d.length;
        }
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
        reject(new Error(`ошибка выполнения: ${err.message}`));
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
        if (killed) {
          if (ctx.signal?.aborted) {
            const err = new Error("операция отменена");
            err.name = "AbortError";
            reject(err);
          } else {
            reject(new Error(`команда прервана по таймауту ${TIMEOUT_MS} мс`));
          }
          return;
        }
        let out = decodeOutput(Buffer.concat(chunks));
        if (out.length > MAX_OUTPUT)
          out = out.slice(0, MAX_OUTPUT) + "\n…[обрезано]";
        if (code !== 0)
          reject(new Error(`[код выхода: ${code ?? "?"}]\n${out}`));
        else resolve(out || "(пустой вывод)");
      });
    });
  },
};

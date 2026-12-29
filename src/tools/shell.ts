// Запуск shell-команд с таймаутом, лимитом вывода и отменой по AbortSignal.
// Используют spawn (не exec), чтобы при отмене/таймауте убивать процесс,
// а не оставлять фоновых детей: на Windows дерево принадлежит Job Object.

import { spawn } from "node:child_process";
import path from "node:path";
import type { Tool, ToolContext } from "../types.ts";
import { windowsJobArgs } from "./windows-job.ts";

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
    else if ((c >= 0x2500 && c <= 0x257f) || (c >= 0x0080 && c <= 0x00ff)) junk += 1;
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

export function spawnWorkspaceShell(command: string, cwd?: string) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !["HARNESS_API_KEY", "BRAVE_SEARCH_API_KEY", "LIGHT_HARNESS_JOB_COMMAND"].includes(name.toUpperCase())));
  if (process.platform === "win32") {
    const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = spawn(powershell, windowsJobArgs, {
      cwd, env: { ...env, LIGHT_HARNESS_JOB_COMMAND: command }, windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.on("error", () => {}); // The supervisor can exit before a pipe is closed.
    return child;
  }
  const child = spawn(command, {
    cwd,
    env,
    shell: true,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.once("exit", () => stopWorkspaceShell(child));
  return child;
}

export function stopWorkspaceShell(child: ReturnType<typeof spawnWorkspaceShell>): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    // Killing the wrapper closes the job handle in the kernel.
    child.kill("SIGKILL");
    return;
  }
  try { process.kill(-pid, "SIGKILL"); }
  catch { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
}

export const runShellTool: Tool = {
  spec: {
    name: "run_shell",
    description: "Run a workspace shell command (20s timeout).",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    const command = args["command"];
    if (typeof command !== "string" || !command.trim()) throw new Error("нужна команда");
    // L32: сигнал отмены проверяется непосредственно перед spawn — между
    // подтверждением и запуском могла прийти отмена.
    if (ctx.signal?.aborted) {
      const err = new Error("операция отменена");
      err.name = "AbortError";
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const child = spawnWorkspaceShell(command, ctx.cwd);
      let chunks: Buffer[] = [];
      let bytes = 0;
      let killed = false;

      const killTree = (): void => {
        if (killed) return;
        killed = true;
        stopWorkspaceShell(child);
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
        ctx.onShellExit?.(killed ? null : code);
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
        if (killed) {
          if (ctx.signal?.aborted) {
            const err = new Error("операция отменена");
            err.name = "AbortError";
            reject(err);
          } else {
            resolve(`команда убита по таймауту ${TIMEOUT_MS} мс (процесс остановлен)`);
          }
          return;
        }
        let out = decodeOutput(Buffer.concat(chunks));
        if (out.length > MAX_OUTPUT) out = out.slice(0, MAX_OUTPUT) + "\n…[обрезано]";
        if (!out) {
          out = code === 0 ? "(пустой вывод)" : `(пустой вывод, код выхода: ${code ?? "?"})`;
        } else if (code !== 0) {
          out += `\n[код выхода: ${code ?? "?"}]`;
        }
        resolve(out);
      });
    });
  },
};

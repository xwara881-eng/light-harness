import { decodeOutput, spawnWorkspaceShell, stopWorkspaceShell } from "../tools/shell.ts";
import { sanitizeExternal } from "./style.ts";

const MAX_JOBS = 20;
const MAX_LOG_BYTES = 16 * 1024;
const USAGE = "/jobs · /jobs start <команда> · /jobs log <номер> · /jobs stop <номер>";

interface Job {
  id: number;
  command: string;
  cwd: string;
  child: ReturnType<typeof spawnWorkspaceShell>;
  status: string;
  output: Buffer;
  truncated: boolean;
  stopping: boolean;
  closed: Promise<void>;
  finished: boolean;
}

// Jobs belong to the running CLI, independently of the model and saved chats.
export class Jobs {
  private nextId = 1;
  private jobs = new Map<number, Job>();
  private closing?: Promise<void>;

  list() {
    return [...this.jobs.values()].map(({ id, command, cwd, status, finished, stopping }) => ({
      id, command: sanitizeExternal(command.replace(/\s+/g, " ")), cwd: sanitizeExternal(cwd),
      status, canStop: !finished && !stopping,
    }));
  }

  command(args: string, cwd: string): string {
    const [action, rest = ""] = args.match(/^(\S+)(?:\s+([\s\S]+))?$/)?.slice(1) ?? [];
    if (!action || action === "list") {
      const jobs = this.list().map(({ id, status, command, cwd }) => `#${id} · ${status} · ${command} · ${cwd}`);
      return [...(jobs.length ? jobs : ["Фоновых задач пока нет."]), USAGE].join("\n");
    }
    if (action === "start" && rest.trim()) return this.start(rest, cwd);
    if ((action === "log" || action === "stop") && /^#?\d+$/.test(rest)) {
      const job = this.jobs.get(Number(rest.replace(/^#/, "")));
      if (!job) return "Задача не найдена.";
      if (action === "stop") {
        this.stop(job);
        return `#${job.id} · ${job.status}`;
      }
      const output = sanitizeExternal(decodeOutput(job.output)).trimEnd();
      const lines = output.split("\n");
      const tail = lines.slice(-30).join("\n").slice(-6_000);
      const omitted = job.truncated || tail.length < output.length;
      return `#${job.id} · ${job.status}\n${omitted ? "… начало вывода скрыто\n" : ""}${tail || "(пустой вывод)"}`;
    }
    return USAGE;
  }

  private start(command: string, cwd: string): string {
    if (this.closing) return "Фоновые задачи завершаются.";
    if (this.jobs.size >= MAX_JOBS) {
      const oldest = [...this.jobs.values()].find((job) => job.finished);
      if (!oldest) return `Уже запущено ${MAX_JOBS} задач. Остановите одну перед запуском следующей.`;
      this.jobs.delete(oldest.id);
    }
    let child: ReturnType<typeof spawnWorkspaceShell>;
    try {
      child = spawnWorkspaceShell(command, cwd);
    } catch (error) {
      return sanitizeExternal(`Не удалось запустить задачу: ${error instanceof Error ? error.message : String(error)}`);
    }
    const { promise: closed, resolve } = Promise.withResolvers<void>();
    const job: Job = {
      id: this.nextId++, command, cwd, child, status: "выполняется", output: Buffer.alloc(0),
      truncated: false, stopping: false, closed, finished: false,
    };
    const append = (chunk: Buffer) => {
      const output = Buffer.concat([job.output, chunk]);
      job.truncated ||= output.length > MAX_LOG_BYTES;
      job.output = output.subarray(Math.max(0, output.length - MAX_LOG_BYTES));
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.once("error", (error) => append(Buffer.from(`${error.message}\n`)));
    child.once("close", (code, signal) => {
      job.finished = true;
      job.status = job.stopping ? "остановлена"
        : code === 0 ? "завершилась · код 0"
        : `ошибка · ${code !== null ? `код ${code}` : signal ?? "запуск"}`;
      resolve();
    });
    this.jobs.set(job.id, job);
    return `#${job.id} · ${job.status} · /jobs log ${job.id}`;
  }

  private stop(job: Job): void {
    if (job.finished || job.stopping) return;
    job.stopping = true;
    job.status = "останавливается";
    stopWorkspaceShell(job.child);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const active = [...this.jobs.values()].filter((job) => !job.finished);
    for (const job of active) this.stop(job);
    this.closing = Promise.all(active.map((job) => job.closed)).then(() => {});
    return this.closing;
  }
}

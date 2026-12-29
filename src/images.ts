import { openSync, closeSync, fstatSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ChatMessage, ImageAttachment } from "./types.ts";

const MiB = 1024 * 1024;
const FILE_LIMIT = 10 * MiB;
export const IMAGE_BYTE_BUDGET = 64 * MiB;
export const IMAGE_HELP = '/image "путь к файлу" [вопрос] · /image paste · /image list · /image clear';

function makeImage(name: string, data: Buffer, encoded?: string, bytes = data.length): ImageAttachment {
  if (bytes > FILE_LIMIT) throw new Error("Изображение превышает 10 МБ");
  let format: string;
  if (data.length >= 33 && data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" && data.toString("latin1", 12, 16) === "IHDR") format = "png";
  else if (data.length >= 12 && data[0] === 255 && data[1] === 216 && data[2] === 255) format = "jpeg";
  else if (data.length >= 20 && data.toString("latin1", 0, 4) === "RIFF" && /^WEBPVP8[ LX]$/.test(data.toString("latin1", 8, 16))) format = "webp";
  else if (data.length >= 13 && /^GIF8[79]a$/.test(data.toString("latin1", 0, 6))) format = "gif";
  else throw new Error("Файл не распознан. Используйте PNG, JPEG, WebP или GIF");
  const image: ImageAttachment = { name, bytes, dataUrl: `data:image/${format};base64,${encoded ?? data.toString("base64")}` };
  // Approximate a patch grid for screenshots. The server reports actual usage after generation.
  if (format === "png") {
    const width = data.readUInt32BE(16), height = data.readUInt32BE(20);
    if (width && height) image.estimatedTokens = Math.min(2048, Math.max(128, Math.ceil(width / 32) * Math.ceil(height / 32)));
  }
  return image;
}

/** Only explicit user attachments may read outside the project. Never exposed as a model tool. */
export function readImage(file: string, cwd: string): ImageAttachment {
  const target = path.resolve(cwd, file);
  if (!statSync(target, { throwIfNoEntry: false })?.isFile()) throw new Error(`Файл изображения не найден: ${file}`);
  const fd = openSync(target, "r");
  try {
    const { size } = fstatSync(fd);
    if (size > FILE_LIMIT) throw new Error("Изображение превышает 10 МБ");
    const data = Buffer.alloc(size);
    for (let pos = 0; pos < size;) {
      const n = readSync(fd, data, pos, size - pos);
      if (!n) throw new Error("Файл изменился при чтении");
      pos += n;
    }
    return makeImage(path.basename(target), data);
  } finally {
    closeSync(fd);
  }
}

export async function readClipboard(allowText: boolean): Promise<ImageAttachment | string | string[]> {
  if (process.platform !== "win32") throw new Error("Вставка изображения из буфера доступна в Windows. Используйте /image с путём к файлу");
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Windows.Forms
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    if ([Windows.Forms.Clipboard]::ContainsFileDropList()) {
      $files = [string[]][Windows.Forms.Clipboard]::GetFileDropList()
      [Console]::Write((ConvertTo-Json -Compress -InputObject $files))
    } elseif ([Windows.Forms.Clipboard]::ContainsImage()) {
      $img = [Windows.Forms.Clipboard]::GetImage()
      $stream = New-Object IO.MemoryStream
      $img.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
      if ($stream.Length -gt ${FILE_LIMIT}) { [Console]::Write('oversize') }
      else { [Console]::Write([Convert]::ToBase64String($stream.ToArray())) }
    } elseif ($${allowText} -and [Windows.Forms.Clipboard]::ContainsText()) {
      [Console]::Write('text:' + [Windows.Forms.Clipboard]::GetText())
    }`;
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
    { windowsHide: true, timeout: 10000, maxBuffer: 14 * MiB }).catch(() => { throw new Error("Не удалось прочитать изображение из буфера Windows"); });
  if (!stdout) throw new Error("В буфере нет изображения. Скопируйте скриншот или укажите путь через /image");
  if (stdout === "oversize") throw new Error("Изображение превышает 10 МБ");
  if (stdout.startsWith("[")) return JSON.parse(stdout);
  if (stdout.startsWith("text:")) return stdout.slice(5);
  // PowerShell generated the PNG and the base64. Only decode the header to
  // validate it and read the dimensions, then reuse the existing encoded data.
  const bytes = 3 * (stdout.length / 4) - (stdout.endsWith("==") ? 2 : stdout.endsWith("=") ? 1 : 0);
  return makeImage("скриншот.png", Buffer.from(stdout.slice(0, 44), "base64"), stdout, bytes);
}

export async function clipboardImages(cwd: string): Promise<ImageAttachment[]> {
  const item = await readClipboard(false);
  if (typeof item === "string") throw new Error("В буфере нет изображения");
  return Array.isArray(item) ? readImages(item, cwd) : [item];
}

export function imageLabel(images: readonly ImageAttachment[]): string {
  return images.map((image, i) => `[Image ${i + 1}] ${image.name}`).join("\n");
}

export function withoutImages(message: ChatMessage): ChatMessage {
  if (!message.images?.length) return message;
  const { images, ...text } = message;
  return { ...text, content: `[Вложений в прошлом сообщении: ${images.length}. Изображения больше недоступны.]\n${text.content ?? ""}` };
}

export function checkImages(images: readonly ImageAttachment[]): void {
  if (images.reduce((sum, image) => sum + image.bytes, 0) > IMAGE_BYTE_BUDGET) {
    throw new Error(`Общий размер изображений в сообщении превышает ${IMAGE_BYTE_BUDGET / MiB} МБ`);
  }
}

/** Keep recent images for follow-ups even when no token budget is configured. */
export function trimImages(history: ChatMessage[]): void {
  let bytes = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]!;
    if (!message.images?.length) continue;
    bytes += message.images.reduce((sum, image) => sum + image.bytes, 0);
    if (bytes > IMAGE_BYTE_BUDGET) history[i] = withoutImages(message);
  }
}

/** Explorer drops quoted paths separated by spaces, other terminals use one file URI per line. */
export function droppedImagePaths(input: string): string[] | undefined {
  const text = input.trim();
  if (!/\.(?:png|jpe?g|webp|gif)["']?$/i.test(text)) return;
  const pathPattern = /^(?:[a-z]:[\\/]|\.\.?[\\/]|\/|file:\/\/)/i;
  const paths: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const tokens = [...line.matchAll(/(?:^|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
    const names = tokens.every((token) => pathPattern.test(token)) ? tokens : [line.trim()];
    for (const name of names) {
      if (!pathPattern.test(name) || !/\.(?:png|jpe?g|webp|gif)$/i.test(name) || /^\/[a-z-]+\s/i.test(name)) return;
      paths.push(/^file:\/\//i.test(name) ? fileURLToPath(name) : name);
    }
  }
  return paths.length ? paths : undefined;
}

export function readImages(files: readonly string[], cwd: string): ImageAttachment[] {
  const images: ImageAttachment[] = [];
  let bytes = 0;
  for (const file of files) {
    const image = readImage(file, cwd);
    bytes += image.bytes;
    if (bytes > IMAGE_BYTE_BUDGET) throw new Error(`Общий размер изображений превышает ${IMAGE_BYTE_BUDGET / MiB} МБ`);
    images.push(image);
  }
  return images;
}

export async function pickImageFiles(cwd: string): Promise<string[]> {
  if (process.platform !== "win32") throw new Error("Укажите путь к файлу через /image или перетащите его в терминал");
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Windows.Forms
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $dialog = New-Object Windows.Forms.OpenFileDialog
    $dialog.InitialDirectory = [Environment]::CurrentDirectory
    $dialog.Filter = 'Images|*.png;*.jpg;*.jpeg;*.webp;*.gif'
    $dialog.Multiselect = $true
    if ($dialog.ShowDialog() -eq 'OK') { [Console]::WriteLine((ConvertTo-Json -Compress -InputObject $dialog.FileNames)) }`;
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
    { windowsHide: true, cwd }).catch(() => { throw new Error("Не удалось открыть окно выбора файлов. Укажите путь через /image"); });
  return stdout.trim() ? JSON.parse(stdout) : [];
}

export function imageFileArgs(args: string): { files: string[]; question?: string } {
  const files: string[] = [];
  const token = /\s*(?:"([^"]+)"|'([^']+)'|(\S+))(?=\s|$)/y;
  let end = 0;
  for (let match = token.exec(args); match; match = token.exec(args)) {
    const file = match[1] ?? match[2] ?? match[3]!;
    if (!/\.(?:png|jpe?g|webp|gif)$/i.test(file) && (files.length || match[3])) break;
    files.push(/^file:\/\//i.test(file) ? fileURLToPath(file) : file);
    end = token.lastIndex;
  }
  return files.length ? { files, question: args.slice(end).trim() || undefined } : { files: [args] };
}

export class ImageQueue {
  private pending: ImageAttachment[] = [];
  get label(): string { return this.pending.length ? imageLabel(this.pending) : ""; }
  take(): ImageAttachment[] {
    const images = this.pending;
    this.pending = [];
    return images;
  }
  add(...images: ImageAttachment[]): void {
    checkImages([...this.pending, ...images]);
    this.pending.push(...images);
  }

  command(args: string, cwd: string): { notice?: string; question?: string } {
    if (!args) return { notice: IMAGE_HELP };
    if (args === "list") return { notice: this.label || "Нет ожидающих изображений" };
    if (args === "clear") {
      this.take();
      return { notice: "Ожидающие изображения удалены" };
    }
    const { files, question } = imageFileArgs(args);
    this.add(...readImages(files, cwd));
    return question ? { question } : { notice: this.label };
  }
}

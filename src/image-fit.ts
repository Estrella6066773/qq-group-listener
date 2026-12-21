/**
 * 回复阶段阅读图片：只降低分辨率，把每张图压到 1MB 以内。
 * 决策阶段不走这里。画质固定，体积靠缩小长边，不靠压质量。
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 交给模型阅读的单张图片上限。 */
export const IMAGE_READ_MAX_BYTES = 1024 * 1024;
/** 分辨率缩放时保持的 JPEG 质量。不靠降低这个数来凑体积。 */
export const IMAGE_READ_QUALITY = 85;
const DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;
const MAX_IMAGES_PER_TEXT = 8;

const IMAGE_EXT = /\.(?:jpe?g|png|gif|webp|bmp|heic)(?:$|[?#])/i;
const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;
const WIN_PATH_RE =
  /[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+\\)*[^\\/:*?"<>|\r\n]+\.(?:jpe?g|png|gif|webp|bmp)/gi;
/** dsh-im 把群文件存成无扩展名的 UUID 路径；图片行上仍要按本地路径读取。 */
const WIN_PATH_ANY_RE =
  /[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+\\)*[^\\/:*?"<>|\r\n]+/gi;

export type ImageSize = { width: number; height: number };

export type ImageFitDeps = {
  metadata: (buffer: Buffer) => Promise<ImageSize | null>;
  /** 按长边缩小并编码为 JPEG。不得放大。 */
  resize: (buffer: Buffer, maxSide: number) => Promise<Buffer>;
  fetchUrl?: (url: string) => Promise<Buffer>;
  readFile?: (filePath: string) => Promise<Buffer>;
  writeFile?: (filePath: string, buffer: Buffer) => Promise<void>;
  fileSize?: (filePath: string) => number | null;
};

/** 从当前长边往下取一串更小的边长。已经不大于起点的档位会被丢掉。 */
export function resolutionLadder(longSide: number): number[] {
  const presets = [2048, 1600, 1280, 1024, 800, 640, 480, 360, 256];
  const sides = presets.filter((side) => side < longSide);
  if (sides.length > 0) return sides;
  const half = Math.max(1, Math.floor(longSide / 2));
  return half < longSide ? [half] : [];
}

/**
 * 超过 1MB 时只缩小长边，直到 JPEG 不超过上限。
 * 不超过上限的原图原样返回，避免无谓重编码。
 */
export async function fitImageToMaxBytes(
  buffer: Buffer,
  deps: Pick<ImageFitDeps, "metadata" | "resize">,
  maxBytes = IMAGE_READ_MAX_BYTES,
): Promise<Buffer> {
  if (buffer.length <= maxBytes) return buffer;
  const meta = await deps.metadata(buffer).catch(() => null);
  const longSide = meta ? Math.max(meta.width, meta.height) : 4096;
  const sides = resolutionLadder(longSide);
  let smallest: Buffer | null = null;
  for (const side of sides) {
    const out = await deps.resize(buffer, side);
    smallest = out;
    if (out.length <= maxBytes) return out;
  }
  return smallest ?? buffer;
}

function lineLooksLikeImage(line: string): boolean {
  return /图片|image\/(?:jpeg|png|webp|gif)|\bImages:/i.test(line);
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "0.0.0.0" || host.startsWith("127.")) return true;
  if (host.startsWith("10.") || host.startsWith("192.168.") || host.startsWith("169.254.")) return true;
  const match = /^172\.(\d+)\./.exec(host);
  if (match) {
    const n = Number(match[1]);
    if (n >= 16 && n <= 31) return true;
  }
  return false;
}

/** 从一段聊天文本里找出要阅读的图片地址或本地路径。普通网页链接不算。 */
export function findImageRefs(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const ref = raw.trim();
    if (!ref || seen.has(ref)) return;
    seen.add(ref);
    found.push(ref);
  };
  for (const line of text.split(/\r?\n/)) {
    const imageLine = lineLooksLikeImage(line);
    for (const match of line.match(URL_RE) ?? []) {
      let url: URL;
      try {
        url = new URL(match);
      } catch {
        continue;
      }
      if (url.protocol !== "https:" || isPrivateHost(url.hostname)) continue;
      if (imageLine || IMAGE_EXT.test(match)) push(match);
    }
    for (const match of line.match(WIN_PATH_RE) ?? []) push(match);
    // 图片行上的 dsh-im 本地文件没有扩展名，扩展名规则对不上，仍按整段路径读取。
    if (imageLine) {
      for (const match of line.match(WIN_PATH_ANY_RE) ?? []) push(match);
    }
  }
  return found;
}

async function defaultFetchUrl(url: string): Promise<Buffer> {
  const resp = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!resp.ok) throw new Error(`image download HTTP ${resp.status}`);
  const length = Number(resp.headers.get("content-length") ?? "0");
  if (length > DOWNLOAD_MAX_BYTES) throw new Error("image download too large");
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length > DOWNLOAD_MAX_BYTES) throw new Error("image download too large");
  return buf;
}

/** 只读 JPEG / PNG 尺寸；其它格式返回 null，调用方保留原图。 */
export function readImageSize(buffer: Buffer): ImageSize | null {
  if (buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer.length > 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) break;
      const marker = buffer[offset + 1];
      const size = buffer.readUInt16BE(offset + 2);
      if (marker >= 0xc0 && marker <= 0xc3) {
        return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
      }
      offset += 2 + size;
    }
  }
  return null;
}

async function builtinImageOps(): Promise<Pick<ImageFitDeps, "metadata" | "resize">> {
  return {
    metadata: async (buffer) => readImageSize(buffer),
    // 当前宿主没有内置缩放器时保留原图，避免阻断回复。
    resize: async (buffer) => buffer,
  };
}

async function resolveDeps(deps?: ImageFitDeps): Promise<ImageFitDeps> {
  const ops = deps ?? (await builtinImageOps());
  return {
    metadata: deps?.metadata ?? ops.metadata,
    resize: deps?.resize ?? ops.resize,
    fetchUrl: deps?.fetchUrl ?? defaultFetchUrl,
    readFile: deps?.readFile ?? ((filePath) => fs.promises.readFile(filePath)),
    writeFile: deps?.writeFile ?? ((filePath, buffer) => fs.promises.writeFile(filePath, buffer)),
    fileSize:
      deps?.fileSize ??
      ((filePath) => {
        try {
          const stat = fs.statSync(filePath);
          return stat.isFile() ? stat.size : null;
        } catch {
          return null;
        }
      }),
  };
}

function replaceRefs(text: string, refs: string[], replacement: string): string {
  let next = text;
  for (const ref of refs) next = next.split(ref).join(replacement);
  return next;
}

async function materializeRef(
  ref: string,
  destDir: string,
  deps: ImageFitDeps,
): Promise<string | null> {
  const localSize = deps.fileSize?.(ref) ?? null;
  const source = localSize != null ? await deps.readFile!(ref) : await deps.fetchUrl!(ref);
  const fitted = await fitImageToMaxBytes(source, deps);
  if (fitted === source && localSize != null) return ref;
  await fs.promises.mkdir(destDir, { recursive: true });
  const name = createHash("sha256").update(ref).digest("hex").slice(0, 24);
  const ext = fitted === source ? path.extname(ref).toLowerCase() || ".img" : ".jpg";
  const filePath = path.join(destDir, `${name}${ext === ".jpeg" ? ".jpg" : ext}`);
  await deps.writeFile!(filePath, fitted);
  return filePath;
}

/**
 * 把文本里的图片换成已缩小分辨率的本地文件。
 * 读不下来的图片改成 [图片]，避免把原图地址交给模型。
 */
export async function presentImagesForRead(
  text: string,
  destDir: string,
  deps?: ImageFitDeps,
): Promise<string> {
  const refs = findImageRefs(text).slice(0, MAX_IMAGES_PER_TEXT);
  if (refs.length === 0) return text;
  let resolved: ImageFitDeps;
  try {
    resolved = await resolveDeps(deps);
  } catch {
    return replaceRefs(text, refs, "[图片]");
  }
  let next = text;
  for (const ref of refs) {
    let replacement = "[图片]";
    try {
      const filePath = await materializeRef(ref, destDir, resolved);
      if (filePath) replacement = filePath;
    } catch {
      replacement = "[图片]";
    }
    next = next.split(ref).join(replacement);
  }
  return next;
}

/**
 * 当前这条要回复的消息里，模型会按原路径读本地图片。
 * 超过 1MB 的文件就地换成更小分辨率的 JPEG，路径不变。
 */
export async function shrinkOversizedLocalImages(text: string, deps?: ImageFitDeps): Promise<number> {
  const refs = findImageRefs(text);
  if (refs.length === 0) return 0;
  let resolved: ImageFitDeps;
  try {
    resolved = await resolveDeps(deps);
  } catch {
    return 0;
  }
  let changed = 0;
  for (const ref of refs) {
    const size = resolved.fileSize?.(ref);
    if (size == null || size <= IMAGE_READ_MAX_BYTES) continue;
    try {
      const source = await resolved.readFile!(ref);
      const fitted = await fitImageToMaxBytes(source, resolved);
      if (fitted.length >= source.length) continue;
      await resolved.writeFile!(ref, fitted);
      changed += 1;
    } catch {
      /* 缩小失败就保持原文件，调用方仍可能读到大图 */
    }
  }
  return changed;
}

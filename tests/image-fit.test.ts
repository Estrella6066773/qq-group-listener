import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  IMAGE_READ_MAX_BYTES,
  findImageRefs,
  fitImageToMaxBytes,
  presentImagesForRead,
  resolutionLadder,
  shrinkOversizedLocalImages,
  type ImageFitDeps,
} from "../src/image-fit.js";

function deps(resize: ImageFitDeps["resize"]): ImageFitDeps {
  return {
    metadata: async () => ({ width: 4000, height: 3000 }),
    resize,
    fetchUrl: async () => Buffer.alloc(IMAGE_READ_MAX_BYTES + 100, 7),
    readFile: async () => Buffer.alloc(0),
    writeFile: async () => {},
    fileSize: () => null,
  };
}

describe("image resolution fit", () => {
  it("steps the long side downward", () => {
    expect(resolutionLadder(3000)).toEqual([2048, 1600, 1280, 1024, 800, 640, 480, 360, 256]);
    expect(resolutionLadder(900)[0]).toBe(800);
  });

  it("leaves an image alone when it is already within 1MB", async () => {
    let resized = 0;
    const small = Buffer.alloc(100, 1);
    const out = await fitImageToMaxBytes(small, deps(async () => {
      resized += 1;
      return Buffer.alloc(10);
    }));
    expect(out).toBe(small);
    expect(resized).toBe(0);
  });

  it("shrinks the long side until the file is within 1MB", async () => {
    const sides: number[] = [];
    const out = await fitImageToMaxBytes(
      Buffer.alloc(IMAGE_READ_MAX_BYTES + 50, 3),
      deps(async (_buffer, maxSide) => {
        sides.push(maxSide);
        return Buffer.alloc(maxSide > 1600 ? IMAGE_READ_MAX_BYTES + 10 : 400, 2);
      }),
    );
    expect(sides).toEqual([2048, 1600]);
    expect(out.length).toBe(400);
  });

  it("finds qq image urls and ignores ordinary links", () => {
    const text = [
      "[附件1] 类型:图片 文件名:a.jpg URL:https://multimedia.nt.qq.com.cn/download?fileid=abc",
      "看看 https://example.com/story",
      "C:\\cache\\shot.png",
    ].join("\n");
    expect(findImageRefs(text)).toEqual([
      "https://multimedia.nt.qq.com.cn/download?fileid=abc",
      "C:\\cache\\shot.png",
    ]);
  });

  it("finds dsh-im local image paths that have no file extension", () => {
    const text =
      "[附件1] 类型:图片 文件名:shot.jpg 本地:C:\\Users\\Estre\\.dsh\\integrations\\dsh-im\\group-files\\g\\m\\fileid";
    expect(findImageRefs(text)).toEqual([
      "C:\\Users\\Estre\\.dsh\\integrations\\dsh-im\\group-files\\g\\m\\fileid",
    ]);
  });

  it("replaces an image url with a smaller local file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qq-image-fit-"));
    const written: Buffer[] = [];
    const text = "[附件1] 类型:图片 URL:https://multimedia.nt.qq.com.cn/download?fileid=abc";
    const next = await presentImagesForRead(text, dir, {
      ...deps(async () => Buffer.alloc(32, 9)),
      writeFile: async (filePath, buffer) => {
        written.push(buffer);
        await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
        await fs.promises.writeFile(filePath, buffer);
      },
    });
    expect(next).not.toContain("https://");
    expect(next).toContain(dir);
    expect(written[0]?.length).toBe(32);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("overwrites an oversized local image with the smaller resolution", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qq-image-local-"));
    const file = path.join(dir, "shot.jpg");
    const original = Buffer.alloc(IMAGE_READ_MAX_BYTES + 20, 4);
    await fs.promises.writeFile(file, original);
    const changed = await shrinkOversizedLocalImages(`- Images: ${file}`, {
      metadata: async () => ({ width: 4000, height: 2000 }),
      resize: async () => Buffer.alloc(100, 5),
      fileSize: (filePath) => (filePath === file ? original.length : null),
      readFile: async () => original,
      writeFile: async (filePath, buffer) => {
        await fs.promises.writeFile(filePath, buffer);
      },
    });
    expect(changed).toBe(1);
    expect((await fs.promises.readFile(file)).length).toBe(100);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

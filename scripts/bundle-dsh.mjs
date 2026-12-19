import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 宿主入口打成单文件，运行时只留 Node 内置模块。
await esbuild.build({
  entryPoints: [path.join(root, "src/dsh/index.ts")],
  outfile: path.join(root, "dist/dsh/index.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  legalComments: "none",
  external: ["node:*"],
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
});

const client = await esbuild.build({
  entryPoints: [path.join(root, "src/dsh/client/index.js")],
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: ["chrome100"],
  external: ["react", "react-dom"],
  write: false,
  legalComments: "none",
});
const bundled = client.outputFiles?.[0]?.text;
if (!bundled) throw new Error("设置页客户端打包失败");

const wrapped = `window.__ModuleLoader__.load({
  id: "qq-group-listener",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
${bundled}
    return module.exports;
  }
});
`;
fs.mkdirSync(path.join(root, "dist/dsh"), { recursive: true });
fs.writeFileSync(path.join(root, "dist/dsh/client.js"), wrapped, "utf8");

#!/usr/bin/env node
// Bundle the MV3 extension into packages/extension/dist with local assets only.
// Content scripts are IIFEs (Chrome content scripts are classic scripts); the service worker
// is ESM ("type": "module" in manifest); React entry points are production IIFE bundles.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const src = join(root, "src");
const dist = join(root, "dist");
const publicDir = join(root, "public");

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const common = {
  bundle: true,
  target: ["chrome116"],
  platform: "browser",
  logLevel: "info",
  legalComments: "none",
  charset: "utf8",
};

const reactDefine = { "process.env.NODE_ENV": '"production"' };

await Promise.all([
  build({
    ...common,
    entryPoints: [join(src, "background.ts")],
    outfile: join(dist, "background.js"),
    format: "esm",
  }),
  build({
    ...common,
    entryPoints: [join(src, "page-hook.ts")],
    outfile: join(dist, "page-hook.js"),
    format: "iife",
  }),
  build({
    ...common,
    entryPoints: [join(src, "relay.ts")],
    outfile: join(dist, "relay.js"),
    format: "iife",
  }),
  build({
    ...common,
    entryPoints: [join(src, "panel.tsx")],
    outfile: join(dist, "panel.js"),
    format: "iife",
    jsx: "automatic",
    define: reactDefine,
  }),
  build({
    ...common,
    entryPoints: [join(src, "options.tsx")],
    outfile: join(dist, "options.js"),
    format: "iife",
    jsx: "automatic",
    define: reactDefine,
  }),
]);

cpSync(publicDir, dist, { recursive: true });

// Tailwind is build-time only: one static stylesheet, no runtime and no CSP change.
const require = createRequire(import.meta.url);
const packageDir = (name) => dirname(require.resolve(`${name}/package.json`));
const tailwindBin = join(packageDir("@tailwindcss/cli"), "dist/index.mjs");
execFileSync(process.execPath, [tailwindBin, "-i", join(src, "styles/ui.css"), "-o", join(dist, "ui.css"), "--minify"], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });

// Fonts (SIL OFL 1.1) ship with their licence texts.
mkdirSync(join(dist, "fonts"));
for (const name of ["inter", "jetbrains-mono"]) {
  const dir = packageDir(`@fontsource-variable/${name}`);
  cpSync(join(dir, `files/${name}-latin-wght-normal.woff2`), join(dist, `fonts/${name}.woff2`));
  cpSync(join(dir, "LICENSE"), join(dist, `fonts/${name}-LICENSE.txt`));
}

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const files = walk(dist).map((f) => f.slice(dist.length + 1));
for (const required of ["manifest.json", "background.js", "page-hook.js", "relay.js", "panel.js", "options.js", "panel.html", "popup.html", "options.html", "ui.css", "fonts/inter.woff2", "fonts/inter-LICENSE.txt", "fonts/jetbrains-mono.woff2", "fonts/jetbrains-mono-LICENSE.txt"]) {
  if (!files.includes(required)) throw new Error(`build output missing ${required}`);
}
const remote = readFileSync(join(dist, "ui.css"), "utf8").match(/url\(["']?(?!["']?\.\/fonts\/)[^)]*\)|@import/g);
if (remote) throw new Error(`ui.css references something other than bundled fonts: ${remote.join(", ")}`);
console.log(`built ${files.length} files into ${dist}`);

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The release publishes POSIX and CommonJS/ESM copies of its storage code.
// Adapt the pinned package at installation, before any files or identities
// are opened. Keep POSIX behavior on the other supported platforms.
if (process.platform === "win32") {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const modules = path.resolve(here, "../../node_modules");
  const core = path.join(modules, "thesidedoor-core");
  const flock = path.join(modules, "thesidedoor-flock");
  for (const directory of [core, flock]) {
    const { version } = JSON.parse(
      fs.readFileSync(path.join(directory, "package.json"), "utf8"),
    );
    if (version !== "0.5.8")
      throw new Error(
        "Review the Windows storage adapter for Sidedoor " + version,
      );
  }
  const destination = path.join(flock, "build/Release/fs_ext.node");
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const binary = fs.readFileSync(
    path.join(here, "bin", process.arch, "paperdesk.node"),
  );
  if (
    !fs.existsSync(destination) ||
    !fs.readFileSync(destination).equals(binary)
  )
    fs.writeFileSync(destination, binary);

  const dist = path.join(core, "dist");
  const entries = fs.readdirSync(dist, { recursive: true });
  for (const name of entries) {
    if (!/\.(?:cjs|js)$/.test(name)) continue;
    const filename = path.join(dist, name);
    const original = fs.readFileSync(filename, "utf8");
    let contents = original.replace(
      /function syncDirectory\(path\) \{\n  const descriptor = (?:fs\.)?openSync\(path, "r"\);\n  try \{\n    (?:fs\.)?fsyncSync\(descriptor\);\n  \} finally \{\n    (?:fs\.)?closeSync\(descriptor\);\n  \}\n\}/g,
      "function syncDirectory(path) {\n  paperdeskWinFs.syncDirectory(path);\n}",
    );
    contents = contents.replace(
      /const directory = await (?:promises\.)?open\(((?:path\.)?dirname\(this\.path\)), "r"\);\n      try \{\n        await directory\.sync\(\);\n      \} finally \{\n        await directory\.close\(\);\n      \}/g,
      "paperdeskWinFs.syncDirectory($1);",
    );
    contents = contents
      .replaceAll('(anchor, "a", 384)', '(anchor, "a+", 384)')
      .replaceAll(
        "(file.mode & 4095) !== 384",
        "!paperdeskWinFs.isPrivate(descriptor)",
      )
      .replace(
        /(const info = await (?:promises\.)?lstat\(([\w$]+)\);\s*if \(!info\.isDirectory\(\) \|\| info\.isSymbolicLink\(\) \|\| )\(info\.mode & 4095\) !== 448/g,
        (_, prefix, directory) =>
          prefix + "!paperdeskWinFs.isPrivate(" + directory + ")",
      )
      .replaceAll(
        "(stat.mode & 4095) !== 384",
        "!paperdeskWinFs.isPrivate(file.fd)",
      );
    if (contents === original) continue;
    const loader = name.endsWith(".cjs")
      ? 'const paperdeskWinFs = require("thesidedoor-flock");'
      : 'import paperdeskWinFs from "thesidedoor-flock";';
    const marker = "/* PaperDesk Windows filesystem */\n" + loader + "\n";
    if (!contents.includes("/* PaperDesk Windows filesystem */"))
      contents = contents.startsWith("'use strict';")
        ? contents.replace("'use strict';", "'use strict';\n" + marker)
        : marker + contents;
    fs.writeFileSync(filename, contents);
  }
}

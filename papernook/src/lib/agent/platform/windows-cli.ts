import fs from "node:fs";
import path from "node:path";

/** Windows cannot directly spawn npm's .cmd shim. Resolve its executable or
 * declared Node entry point, keeping every argument separate from the shell. */
export function localCli(
  command: string,
  args: string[],
): { command: string; args: string[] } {
  if (
    process.platform !== "win32" ||
    !["codex", "claude", "ssh", "scp"].includes(command)
  )
    return { command, args };
  const wrap = (file: string) =>
    /\.(?:mjs|cjs|js)$/i.test(file)
      ? { command: process.execPath, args: [file, ...args] }
      : { command: file, args };
  const isAgent = command === "codex" || command === "claude";
  const override =
    isAgent &&
    process.env[
      command === "codex" ? "PAPERDESK_CODEX_BIN" : "PAPERDESK_CLAUDE_BIN"
    ];
  if (override) {
    if (
      !path.isAbsolute(override) ||
      !/\.(?:exe|mjs|cjs|js)$/i.test(override) ||
      !fs.statSync(override).isFile()
    )
      throw new Error(
        "Choose an absolute Windows .exe or Node CLI entry point.",
      );
    return wrap(override);
  }
  const packageName =
    command === "codex" ? "@openai/codex" : "@anthropic-ai/claude-code";
  for (const entry of (process.env.PATH || "").split(path.delimiter)) {
    const dir = entry.replace(/^"|"$/g, "");
    if (!path.isAbsolute(dir)) continue;
    const exe = path.join(dir, command + ".exe");
    if (fs.existsSync(exe)) return isAgent ? wrap(exe) : { command, args };
    const packageRoot = path.resolve(dir, "node_modules", packageName);
    const manifest = path.join(packageRoot, "package.json");
    if (isAgent && fs.existsSync(manifest)) {
      const { bin } = JSON.parse(fs.readFileSync(manifest, "utf8"));
      const target = typeof bin === "string" ? bin : bin?.[command];
      if (typeof target === "string") {
        const file = path.resolve(packageRoot, target);
        if (
          file.startsWith(packageRoot + path.sep) &&
          /\.(?:exe|mjs|cjs|js)$/i.test(file) &&
          fs.existsSync(file)
        )
          return wrap(file);
      }
    }
    // A standalone Node launcher with an explicit shebang is also unambiguous.
    const script = path.join(dir, command);
    if (fs.existsSync(script) && fs.statSync(script).isFile()) {
      const fd = fs.openSync(script, "r");
      try {
        const prefix = Buffer.alloc(280);
        const first = prefix
          .subarray(0, fs.readSync(fd, prefix, 0, prefix.length, 0))
          .toString("utf8")
          .split(/\r?\n/, 1)[0];
        if (
          first === "#!/usr/bin/env node" ||
          first === "#!" + process.execPath
        )
          return { command: process.execPath, args: [script, ...args] };
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  return { command, args };
}

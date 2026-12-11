"use strict";

const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");

const version = "v1.74.4";
const archiveHash =
  "ef097ef9de37a57feb7d9f9c7afb34148ad3c65be8025f1d8f7f521554a701ea";
const exeHash =
  "492648a3867dbc620188a305e05ff3216aecbf4622bf1a6b5b978ed9c939e18c";
const toolDir = path.resolve(__dirname, "../../build/tools/rclone-" + version);
const binary = path.join(toolDir, "rclone.exe");
const digest = (data) => crypto.createHash("sha256").update(data).digest("hex");

function install() {
  if (fs.existsSync(binary) && digest(fs.readFileSync(binary)) === exeHash)
    return;
  fs.mkdirSync(toolDir, { recursive: true });
  const archive = path.join(toolDir, crypto.randomUUID() + ".zip");
  const temp = path.join(toolDir, crypto.randomUUID() + ".exe");
  try {
    const stem = "rclone-" + version + "-windows-amd64";
    const url = "https://downloads.rclone.org/" + version + "/" + stem + ".zip";
    console.log("正在下载并校验 Windows WebDAV 组件…");
    execFileSync(
      path.join(process.env.SystemRoot, "System32", "curl.exe"),
      [
        "--proto",
        "=https",
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--max-time",
        "180",
        "--output",
        archive,
        url,
      ],
      { windowsHide: true, stdio: "inherit" },
    );
    const bytes = fs.readFileSync(archive);
    if (digest(bytes) !== archiveHash) throw Error("WebDAV 压缩包校验失败。");
    const name = stem + "/rclone.exe";
    const payload = require("fflate").unzipSync(bytes, {
      filter: (entry) => entry.name === name,
    })[name];
    if (!payload || digest(payload) !== exeHash)
      throw Error("WebDAV 可执行文件校验失败。");
    fs.writeFileSync(temp, payload, { flag: "wx" });
    fs.renameSync(temp, binary);
  } finally {
    fs.rmSync(archive, { force: true });
    fs.rmSync(temp, { force: true });
  }
}

function config(root) {
  const { acquireFileLockSync } = require("thesidedoor-core/storage");
  const release = acquireFileLockSync(
    path.join(root, "locks", "webdav-config.guard"),
  );
  try {
    const file = path.join(root, "webdav-access.json");
    if (!fs.existsSync(file)) {
      const temp = file + "." + crypto.randomUUID();
      fs.writeFileSync(
        temp,
        JSON.stringify({
          user: "paperdesk",
          password: crypto.randomBytes(32).toString("base64url"),
        }),
        { flag: "wx" },
      );
      fs.renameSync(temp, file);
    }
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    if (cfg.user !== "paperdesk" || !/^[\w-]{43}$/.test(cfg.password))
      throw Error("WebDAV 的本地账户配置无效。");
    const htpasswd = path.join(root, "webdav.htpasswd");
    const hash = crypto
      .createHash("sha1")
      .update(cfg.password)
      .digest("base64");
    const expected = cfg.user + ":{SHA}" + hash + "\n";
    if (
      !fs.existsSync(htpasswd) ||
      fs.readFileSync(htpasswd, "utf8") !== expected
    ) {
      const tmp = htpasswd + "." + crypto.randomUUID();
      fs.writeFileSync(tmp, expected, { flag: "wx" });
      fs.renameSync(tmp, htpasswd);
    }
    return { ...cfg, htpasswd };
  } finally {
    release();
  }
}

async function start(root, requestedPort) {
  const configured = Number(
    process.env.PAPERDESK_WEBDAV_PORT ??
      (requestedPort > 0 && requestedPort < 65535 ? requestedPort + 1 : 0),
  );
  if (!Number.isInteger(configured) || configured < 0 || configured > 65535)
    throw Error("WebDAV 端口无效。");
  const cfg = config(root),
    dir = path.join(root, "papers");
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn(
    process.execPath,
    [__filename, "--serve", root, String(configured)],
    {
      cwd: toolDir,
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: {
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
      },
    },
  );
  const localUrl = await new Promise((resolve, reject) => {
    const finish = (error, url) => {
      clearTimeout(timer);
      child.off("exit", exited);
      child.off("message", reply);
      if (error) {
        child.kill();
        reject(error);
      } else resolve(url);
    };
    const exited = () =>
      finish(Error("WebDAV 未能启动，请核对端口及已安装的组件。"));
    const reply = (m) => {
      if (typeof m?.port === "number" && m.port > 0 && m.port <= 65535)
        finish(null, "http://127.0.0.1:" + m.port);
      else exited();
    };
    const timer = setTimeout(exited, 15000);
    child.once("error", exited);
    child.once("exit", exited);
    child.once("message", reply);
  });
  return {
    localUrl,
    user: cfg.user,
    password: cfg.password,
    async close() {
      if (child.exitCode !== null || child.signalCode) return;
      const exit = once(child, "exit");
      if (child.connected) child.disconnect();
      await exit;
    },
  };
}

// A parent's IPC disconnect also fires after an unexpected desktop-server exit.
// The supervisor owns the rclone process it stops. Separate libraries never share it.
if (require.main === module && process.argv[2] === "--serve") {
  if (!process.connected)
    throw Error("WebDAV requires the PaperDesk supervisor.");
  const root = path.resolve(process.argv[3]),
    port = Number(process.argv[4]);
  const child = spawn(
    binary,
    [
      "serve",
      "webdav",
      path.join(root, "papers"),
      "--addr",
      "127.0.0.1:" + port,
      "--htpasswd",
      path.join(root, "webdav.htpasswd"),
      "--config",
      "NUL",
      "--include",
      "*.pdf",
      "--vfs-cache-mode",
      "writes",
      "--cache-dir",
      path.join(root, "webdav-cache"),
      "--log-level",
      "NOTICE",
    ],
    { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] },
  );
  let buffer = "",
    ready = false;
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    buffer = (buffer + chunk).slice(-3000);
    const match = /http:\/\/127\.0\.0\.1:(\d+)\/?/.exec(buffer);
    if (!ready && match && process.connected) {
      ready = true;
      process.send({ port: Number(match[1]) });
    }
  });
  process.once("disconnect", () => child.kill());
  child.once("error", () => process.exit(1));
  child.once("exit", (code) => process.exit(code ?? 1));
}
module.exports = { install, start };

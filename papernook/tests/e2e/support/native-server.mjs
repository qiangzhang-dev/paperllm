import { spawn } from "node:child_process";
import { once } from "node:events";
// Playwright's Windows webServer path kills a whole shell process tree. Own
// the fixture directly and let it stop its HTTP and TLS listeners over IPC.
export default async function start(config) {
  const child = spawn(process.execPath, ["tests/e2e/support/server.mjs"], {
    env: {
      ...process.env,
      ...config.metadata.nativeFixture,
      PAPERNOOK_URL: config.projects[0].use.baseURL,
    },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    windowsHide: true,
  });
  const exited = once(child, "exit");
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode) return;
    if (child.connected) child.send("stop");
    const timer = setTimeout(() => child.kill(), 15000);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  };
  let timer;
  try {
    await Promise.race([
      once(child, "message").then(([message]) => {
        if (message !== "ready") throw Error("Unexpected fixture reply");
      }),
      exited.then(() => {
        throw Error("Browser fixture stopped before startup");
      }),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Error("Timed out starting the browser fixture")),
          120000,
        );
      }),
    ]);
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  return stop;
}

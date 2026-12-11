const [command, argument] = process.argv.slice(2);
if (command === "--version") console.log("codex-cli 0.0.0-playwright");
else if (command === "login" && argument === "status")
  console.log("Logged in for Playwright");
else process.exitCode = 1;

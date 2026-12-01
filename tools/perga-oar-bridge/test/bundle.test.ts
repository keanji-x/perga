import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";

test("the bundled bridge opens an OpenCode session", {
  skip: process.platform === "win32",
  timeout: 15_000,
}, async (t) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "perga-oar-bundle-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const executable = path.join(cwd, "opencode");
  await writeFile(executable, `#!/usr/bin/env node
const readline = require("node:readline");
if (process.argv[2] === "--version") {
  console.log("1.18.35");
} else if (process.argv[2] === "--help") {
  console.log("OpenCode command line interface");
} else if (process.argv[2] === "acp") {
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method } = JSON.parse(line);
    if (id === undefined) return;
    const result = method === "initialize" ? { protocolVersion: 1, agentCapabilities: {} }
      : method === "session/new" ? { sessionId: "bundled-opencode-session" } : undefined;
    const response = result ? { result } : { error: { code: -32601, message: method } };
    console.log(JSON.stringify({ jsonrpc: "2.0", id, ...response }));
  });
} else {
  process.exitCode = 1;
}
`, { mode: 0o700 });

  const bundle = path.join(cwd, "perga-oar-bridge.mjs");
  await copyFile(new URL("../dist/perga-oar-bridge.mjs", import.meta.url), bundle);
  const bridge = spawn(process.execPath, [bundle], {
    cwd,
    env: { HOME: cwd, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = once(bridge, "close");
  t.signal.addEventListener("abort", () => bridge.kill("SIGKILL"), { once: true });
  const responses = readline.createInterface({ input: bridge.stdout });
  try {
    bridge.stdin.write(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "session/open",
      params: { runtime: "opencode", cwd, executable },
    }) + "\n");
    for await (const line of responses) {
      const response = JSON.parse(line);
      if (response.id !== 1) continue;
      assert.equal(response.error, undefined, JSON.stringify(response.error));
      assert.equal(response.result.sessionId, "bundled-opencode-session");
      return;
    }
    assert.fail("The bundled bridge exited before responding to session/open");
  } finally {
    responses.close();
    bridge.stdin.end();
    await closed;
  }
});

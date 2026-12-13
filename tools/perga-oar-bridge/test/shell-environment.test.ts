import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Runtime, SessionOptions } from "@botiverse/oar/browser";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { OarBridgeServer } from "../src/bridge.ts";

const unixOnly = { skip: process.platform === "win32" };
const baseRuntime = () => scriptedRuntime({ turn: async () => {} });
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";

function fixture(t: { after: (fn: () => void) => void }) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "perga-shell-env-"));
  const bridgePath = path.join(cwd, "terminal bridge");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return { cwd, bridgePath, shell: (script: string) =>
    fs.writeFileSync(bridgePath, "#!/bin/sh\n" + script + "\n", { mode: 0o700 }) };
}

test("probe captures in the account home and session captures in the workspace", unixOnly, async (t) => {
  const { cwd, bridgePath, shell } = fixture(t);
  const originalNodeOptions = process.env.NODE_OPTIONS;
  const originalSandbox = process.env.OAR_CODEX_SANDBOX;
  process.env.OAR_CODEX_SANDBOX = "danger-full-access";
  process.env.PERGA_TEST_PINNED = "configured";
  process.env.PERGA_TEST_OVERRIDDEN = "configured";
  process.env.PERGA_TEST_REMOVED = "ambient";
  t.after(() => {
    if (originalSandbox === undefined) delete process.env.OAR_CODEX_SANDBOX;
    else process.env.OAR_CODEX_SANDBOX = originalSandbox;
    delete process.env.PERGA_TEST_PINNED;
    delete process.env.PERGA_TEST_OVERRIDDEN;
    delete process.env.PERGA_TEST_REMOVED;
  });
  const snapshot = {
    NODE_OPTIONS: "--require=/perga-fixture/does-not-exist.cjs",
    PATH: "/project/bin:/usr/bin",
    HTTP_PROXY: "http://proxy.invalid",
    NO_PROXY: "internal.test",
    PERGA_TEST_PINNED: "from-shell",
    PERGA_TEST_OVERRIDDEN: "from-shell",
    OAR_CODEX_BIN: "from-shell",
    OAR_CODEX_SANDBOX: "danger-full-access",
  };
  const captureLog = path.join(cwd, "capture.log");
  shell(`[ "$1" = shell-env ] &&
    [ -z "\${PERGA_TEST_PINNED+x}\${PERGA_TEST_OVERRIDDEN+x}" ] &&
    [ "$PERGA_TEST_REMOVED" = ambient ] || exit 91
pwd -P >> ${quote(captureLog)}
printf '%s\\n' ${quote(JSON.stringify({ env: snapshot }))}`);
  const installations: SessionOptions["env"][] = [];
  const modelLists: SessionOptions["env"][] = [];
  let sessionEnv: SessionOptions["env"];
  const base = baseRuntime();
  const runtime: Runtime = {
    ...base,
    installation: async (options) => {
      installations.push(options?.env);
      return { kind: "available", via: "bundled" };
    },
    listModels: async (_installation, options) => {
      assert.equal(options?.cwd, cwd);
      modelLists.push(options?.env);
      return { kind: "ok", models: [] };
    },
    session: async (installation, options) => {
      assert.equal(process.env.NODE_OPTIONS, originalNodeOptions);
      assert.equal(process.env.PERGA_TEST_REMOVED, "ambient");
      assert.equal(process.env.OAR_CODEX_SANDBOX, "danger-full-access");
      sessionEnv = options.env;
      return base.session(installation, options);
    },
  };
  const responses: Record<string, unknown>[] = [];
  const server = new OarBridgeServer({ send: (message) => responses.push(message) }, async () => runtime);
  t.after(() => server.dispose());
  const params = {
    runtime: "codex", cwd, executable: "/explicit/codex",
    shellEnv: { bridgePath, preserveKeys: ["PERGA_TEST_PINNED", "PERGA_TEST_OVERRIDDEN"] },
  };
  await server.handleMessage({ id: 1, method: "probe", params });
  await server.handleMessage({
    id: 2, method: "session/open",
    params: {
      ...params,
      env: { PERGA_TEST_OVERRIDDEN: "request", OAR_CODEX_SANDBOX: "workspace-write" },
      mcpServers: [{ name: "perga", type: "http", url: "http://127.0.0.1/mcp" }],
    },
  });
  assert.deepEqual(fs.readFileSync(captureLog, "utf8").trimEnd().split("\n"),
    [fs.realpathSync(os.homedir()), fs.realpathSync(cwd)]);
  for (const response of responses.filter((response) => "id" in response)) {
    assert.ok(response.result, JSON.stringify(response));
  }
  assert.equal(installations.length, 2);
  assert.equal(modelLists.length, 2);
  assert.ok(sessionEnv);
  for (const env of [...installations, ...modelLists, sessionEnv]) {
    assert.equal(env?.NODE_OPTIONS, snapshot.NODE_OPTIONS);
    assert.equal(env?.PATH, snapshot.PATH);
    assert.equal(env?.PERGA_TEST_REMOVED, null);
    assert.equal(env?.PERGA_TEST_PINNED, "configured");
    assert.equal(env?.OAR_CODEX_BIN, "/explicit/codex");
  }
  assert.equal(installations[0]?.PERGA_TEST_OVERRIDDEN, "configured");
  assert.equal(modelLists[0]?.PERGA_TEST_OVERRIDDEN, "configured");
  assert.equal(sessionEnv.PERGA_TEST_OVERRIDDEN, "request");
  assert.equal(sessionEnv.OAR_CODEX_SANDBOX, "workspace-write");
  assert.equal(sessionEnv.HTTP_PROXY, "http://proxy.invalid");
  assert.equal(sessionEnv.NO_PROXY, "internal.test,localhost,127.0.0.1,::1");
});

test("missing, old, malformed, or stalled terminal bridges fall back and open the provider exactly once", unixOnly, async (t) => {
  for (const [name, script] of [
    ["missing", null],
    ["old", "printf 'private fixture secret\\n' >&2; exit 2"],
    ["malformed", "printf '{\"env\":{\"PATH\":null}}'"],
    ["stalled", "exec /bin/sleep 60"],
  ] as const) {
    await t.test(name, async (t) => {
      const { cwd, bridgePath, shell } = fixture(t);
      if (script) shell(script);
      const stderr = t.mock.method(process.stderr, "write", () => true);
      let launches = 0;
      const base = baseRuntime();
      const runtime: Runtime = {
        ...base,
        session: async (installation, options) => {
          launches++;
          assert.equal(options.env?.TEST_OVERRIDE, "configured");
          assert.equal(options.env?.PATH, undefined);
          return base.session(installation, options);
        },
      };
      const responses: Record<string, unknown>[] = [];
      const server = new OarBridgeServer({ send: (message) => responses.push(message) }, async () => runtime);
      t.after(() => server.dispose());
      await server.handleMessage({
        id: 1, method: "session/open",
        params: { runtime: "codex", cwd, shellEnv: { bridgePath }, env: { TEST_OVERRIDE: "configured" } },
      });
      const response = responses.find((response) => response.id === 1);
      assert.ok(response?.result, JSON.stringify(response));
      assert.equal(launches, 1);
      assert.equal(stderr.mock.calls.length, 1);
      assert.match(String(stderr.mock.calls[0].arguments[0]), /shell environment unavailable/);
      assert.doesNotMatch(String(stderr.mock.calls[0].arguments[0]), /private fixture secret/);
    });
  }
});

test("closing a session cancels the running terminal helper without opening the provider", unixOnly, async (t) => {
  const { cwd, bridgePath, shell } = fixture(t);
  shell("echo $$ > helper.pid; exec /bin/sleep 60");
  let launches = 0;
  const base = baseRuntime();
  const runtime: Runtime = {
    ...base,
    session: async (...args) => {
      launches++;
      return base.session(...args);
    },
  };
  const responses: Record<string, unknown>[] = [];
  const server = new OarBridgeServer({ send: (message) => responses.push(message) }, async () => runtime);
  t.after(() => server.dispose());
  const opening = server.handleMessage({
    id: 1, method: "session/open", params: { runtime: "codex", cwd, shellEnv: { bridgePath } },
  });
  const pidFile = path.join(cwd, "helper.pid");
  for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await delay(10);
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  await server.handleMessage({
    id: 2, method: "session/open", params: { runtime: "codex", cwd, shellEnv: { bridgePath } },
  });
  assert.ok(responses.find((response) => response.id === 2)?.error);
  await server.handleMessage({ id: 3, method: "session/close" });
  await opening;
  assert.equal(launches, 0);
  assert.ok(responses.find((response) => response.id === 1)?.error);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

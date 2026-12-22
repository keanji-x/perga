import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { opencodeRuntime } from "@botiverse/oar/runtimes/opencode";
import { OarBridgeServer } from "../src/bridge.ts";
import { OpenCodeFork } from "../src/opencode-fork.ts";

const posix = { skip: process.platform === "win32" && "Uses an executable Node shebang" };
const target = { id: "msg_a", type: "assistant", time: { created: 123 } };
const anchor = {
  v: 1, count: 1, id: target.id, type: target.type, created: 123,
  prefixHash: createHash("sha256").update('["assistant",123,""]').digest("hex"),
};
const through = JSON.stringify(anchor);
const next = { ...target, id: "msg_b" };

function fixture(t: TestContext, url = "http://127.0.0.1:12345") {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fork test-"));
  const command = path.join(cwd, "opencode.cjs");
  const env = { OPENCODE_SERVER_USERNAME: "ignored", OPENCODE_PASSWORD: "old", XDG_DATA_HOME: cwd, UNRELATED: "private" };
  const file = (name: string) => path.join(cwd, name);
  fs.writeFileSync(command, `#!${process.execPath}
const fs = require("node:fs");
const e = process.env, pw = e.OPENCODE_PASSWORD;
if (process.argv.slice(2).join(" ") !== "serve --stdio --hostname 127.0.0.1 --port 0" ||
    !pw || Buffer.from(pw, "base64url").length !== 24 || e.OPENCODE_SERVER_PASSWORD !== pw ||
    e.OPENCODE_SERVER_USERNAME || e.OPENCODE_DISABLE_MODELS_FETCH !== "1" ||
    e.OPENCODE_DISABLE_AUTOUPDATE !== "1" || e.BROWSER !== "true" || e.UNRELATED ||
    e.XDG_DATA_HOME !== process.cwd()) process.exit(1);
const auth = "Basic " + Buffer.from("opencode:" + pw).toString("base64");
fs.writeFileSync("digest", require("node:crypto").createHash("sha256").update(auth).digest("hex"));
fs.createReadStream(null, { fd: 0 }).resume().once("end", () => fs.appendFileSync("closed", "x"));
fs.writeSync(1, JSON.stringify({ url: ${JSON.stringify(url)} }) + "\\n");
`, { mode: 0o755 });
  const replies: unknown[] = [];
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const auth = headers.get("authorization") ?? "";
    assert.equal(createHash("sha256").update(auth).digest("hex"), fs.readFileSync(file("digest"), "utf8"));
    assert.equal(headers.get("x-opencode-directory"), encodeURIComponent(cwd));
    assert.equal(init.redirect, "error");
    assert.ok(input.startsWith(url + "/api/session/"));
    calls.push([init.method, input.slice(url.length), init.body].filter(Boolean).join(" "));
    const reply = replies.shift();
    if (reply === "error") throw new Error(Buffer.from(auth.slice(6), "base64").toString());
    return Response.json(typeof reply === "function" ? await reply(init.signal) : reply);
  });
  const helper = new OpenCodeFork({ command, cwd, env, idleMs: 60 });
  t.after(async () => {
    await helper.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, command, env, helper, replies, calls, file };
}

test("OpenCode paginates through the exclusive cut and stops, including on a fork of a fork", posix, async t => {
  const { helper, replies, calls } = fixture(t);
  for (const id of ["msg_a", "msg_reissued"]) {
    replies.push({ data: [{ ...target, id }], cursor: { next: "a/b?" } },
      { data: [next], cursor: { next: "unused" } }, { data: { id: "new" } });
    assert.equal(await helper.fork("old/id", through), "new");
    assert.deepEqual(calls.splice(0), [
      "GET /api/session/old%2Fid/message?limit=100&order=asc",
      "GET /api/session/old%2Fid/message?limit=100&cursor=a%2Fb%3F",
      'POST /api/session/old%2Fid/fork {"before":"msg_b"}',
    ]);
  }
});

test("OpenCode rejects malformed anchors, wrong positions, changed timestamps/types and source reuse", posix, async t => {
  const { helper, replies, calls, file } = fixture(t);
  for (const patch of [{ v: 2 }, { count: 0 }, { count: 1.5 }, { id: "bad" }, { type: "" }, { created: "123" },
    { prefixHash: undefined }, { prefixHash: "bad" }])
    await assert.rejects(helper.fork("old", JSON.stringify({ ...anchor, ...patch })), /Invalid OpenCode fork anchor/);
  await assert.rejects(helper.fork("old", "private"), /Invalid OpenCode fork anchor/);
  assert.equal(fs.existsSync(file("digest")), false);
  for (const data of [[], [{ ...next, type: "user" }], [{ ...next, time: { created: 124 } }]]) {
    replies.push({ data });
    await assert.rejects(helper.fork("old", through), /boundary/);
  }
  assert.ok(calls.every(call => call.startsWith("GET ")));
  replies.push({ data: [target] }, { data: { id: "old" } });
  await assert.rejects(helper.fork("old", through), /new session/);
  assert.equal(calls.at(-1), "POST /api/session/old/fork {}");
});

test("OpenCode closes idle stdin, rotates passwords and sanitizes errors", posix, async t => {
  const { helper, replies, file } = fixture(t);
  replies.push({ data: [target] }, "error");
  assert.equal(await helper.beginTurn("old"), 1);
  const first = fs.readFileSync(file("digest"), "utf8");
  for (let i = 0; i < 100 && !fs.existsSync(file("closed")); i++) await delay(20);
  assert.equal(fs.readFileSync(file("closed"), "utf8"), "x");
  await assert.rejects(helper.fork("old", through), { message: "OpenCode fork request failed." });
  assert.notEqual(fs.readFileSync(file("digest"), "utf8"), first);
});

test("OpenCode refuses non-loopback startup URLs before sending credentials", posix, async t => {
  const { helper, calls } = fixture(t, "http://example.org:12345");
  await assert.rejects(helper.fork("old", through), /request failed/);
  assert.deepEqual(calls, []);
});

function bridgeFixture(t: TestContext, { version = "2.1.4", onOpen }: {
  version?: string; onOpen?: () => Promise<void>;
} = {}) {
  const inputs: unknown[] = [];
  const opens: unknown[] = [];
  const fake = fixture(t);
  const started = Promise.withResolvers<void>();
  const base = scriptedRuntime({ turn: ({ input }) => {
    inputs.push(input);
    if (input === "fail") throw new Error("failed");
    if (input === "abort") { started.resolve(); return new Promise<void>(() => {}); }
  } });
  const responses = new Map<unknown, Record<string, unknown>>();
  const bridge = new OarBridgeServer({ send: msg => responses.set(msg.id, msg) }, async () => ({
    ...base,
    refusedSessionOptions: opencodeRuntime.refusedSessionOptions,
    sessionCapabilities: opencodeRuntime.sessionCapabilities,
    installation: async () => ({ kind: "available", via: "executable", command: fake.command, version }),
    session: async (installation, options) => {
      opens.push(options.resume);
      assert.equal(options.fork, undefined);
      assert.equal(options.model, "chosen");
      assert.equal(options.effort, "high");
      assert.equal(options.appendSystemPrompt, version === "2.0.29" ? undefined : "system");
      assert.equal(options.systemPrompt, undefined);
      await onOpen?.();
      return base.session(installation, { cwd: options.cwd, resume: options.resume });
    },
  }));
  t.after(() => bridge.dispose());
  let seq = 0;
  async function call(method: string, params = {}) {
    const id = ++seq;
    await bridge.handleMessage({ method: "session/" + method, id, params });
    const response = responses.get(id)!;
    if (response.error) throw new Error((response.error as Error).message);
    return response.result as Record<string, unknown>;
  }
  const open = (fork?: { through: string }) => call("open", {
    runtime: "opencode", cwd: fake.cwd, env: fake.env, resume: "old", fork,
    model: "chosen", effort: "high", systemPrompt: "system",
  });
  return { ...fake, open, call, bridge, inputs, opens, started: started.promise };
}

test("OpenCode resumes the HTTP fork via ACP and session/close shuts down the helper", posix, async t => {
  const { open, call, replies, file } = bridgeFixture(t);
  replies.push({ data: [target, next] }, { data: { id: "new" } });
  assert.equal((await open({ through })).sessionId, "new");
  await call("close");
  assert.equal(fs.readFileSync(file("closed"), "utf8"), "x");
});

test("OpenCode attempts DELETE after ACP failure and preserves the original error", posix, async t => {
  const { open, replies, calls } = bridgeFixture(t, { onOpen: async () => { throw new Error("ACP failed"); } });
  replies.push({ data: [target] }, { data: { id: "new/id" } }, "error");
  await assert.rejects(open({ through }), /ACP failed/);
  assert.equal(calls.at(-1), "DELETE /api/session/new%2Fid");
});

test("OpenCode anchors only successful turns that added messages, and tolerates read failures", posix, async t => {
  const { open, call, replies, calls, started } = bridgeFixture(t);
  await open();
  const prompt = (prompt: string) => call("prompt", { prompt });
  replies.push({ data: [target] }, { data: [target] }, { data: [target, next] }, "error");
  assert.equal((await prompt("no change")).forkAnchor, undefined);
  assert.equal((await prompt("new")).forkAnchor, JSON.stringify({
    ...anchor, id: next.id, count: 2,
    prefixHash: createHash("sha256").update('["assistant",123,""]'.repeat(2)).digest("hex"),
  }));
  assert.equal(calls.length, 3);
  const completed = await prompt("lookup fails");
  assert.equal(completed.status, "completed");
  assert.equal(completed.forkAnchor, undefined);
  replies.push({ data: [] }, { data: [] });
  const failed = await prompt("fail");
  assert.equal(failed.status, "failed");
  assert.equal(failed.forkAnchor, undefined);
  const aborting = prompt("abort");
  await started;
  await call("abort");
  const aborted = await aborting;
  assert.equal(aborted.status, "aborted");
  assert.equal(aborted.forkAnchor, undefined);
  assert.equal(calls.length, 6);
  await call("close");
});

function blockRequest(data: unknown) {
  const started = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  return {
    started: started.promise, release: release.resolve,
    reply: async (signal: AbortSignal) => {
      started.resolve(signal);
      await release.promise;
      return { data };
    },
  };
}

test("OpenCode 2.0.29 preserves the pending system prompt across a baseline abort", posix, async t => {
  const { open, call, replies, inputs } = bridgeFixture(t, { version: "2.0.29" });
  await open();
  const baseline = blockRequest([]);
  replies.push(baseline.reply, { data: [] }, { data: [target] }, { data: [target, next] });
  const prompt = call("prompt", { prompt: "cancel before dispatch" });
  await baseline.started;
  assert.equal((await call("abort")).accepted, true);
  baseline.release();
  assert.equal((await prompt).status, "aborted");
  await call("prompt", { prompt: "first" });
  await call("prompt", { prompt: "second" });
  await call("close");
  assert.deepEqual(inputs, ["system\n\nfirst", "second"]);
});

const user = { id: "msg_user", type: "user", time: { created: 122 }, text: "original" };
for (const [name, original, changed] of [
  ["missing timestamps on reissued IDs", [{ ...target, time: undefined }], [{ ...next, time: undefined }]],
  ["matching timestamps with a different prefix", [user, target], [{ ...user, text: "different" }, next]],
  ["a different prefix on the same ID", [user, target], [{ ...user, text: "different" }, target]],
  ["a changed timestamp on the same ID", [target], [{ ...target, time: { created: 124 } }]],
] as const) {
  test("OpenCode rejects " + name + " before POST or ACP open", posix, async t => {
    const { helper, open, replies, calls, opens } = bridgeFixture(t);
    replies.push({ data: original }, { data: changed }, { data: { id: "wrong" } });
    const through = await helper.capture("old", 0);
    assert.ok(through);
    await helper.close();
    await assert.rejects(open({ through }), /boundary/);
    assert.ok(calls.every(call => call.startsWith("GET ")));
    assert.deepEqual(opens, []);
  });
}

test("OpenCode accepts a copied prefix on a second fork with all IDs reissued", posix, async t => {
  const { helper, replies, calls } = fixture(t);
  replies.push({ data: [user, target] }, { data: [user, target, next] }, { data: { id: "copy" } },
    { data: [{ ...user, id: "msg_u2" }, { ...target, id: "msg_a2" }, next] }, { data: { id: "copy2" } });
  const through = await helper.capture("old", 0);
  assert.ok(through);
  const copy = await helper.fork("old", through);
  assert.equal(await helper.fork(copy, through), "copy2");
  assert.equal(calls.at(-1), 'POST /api/session/copy/fork {"before":"msg_b"}');
});

test("OpenCode close waits for a dispatched fork response and deletes the copy without ACP", posix, async t => {
  const { open, call, replies, calls, opens, file } = bridgeFixture(t);
  const post = blockRequest({ id: "copy" });
  replies.push({ data: [target] }, post.reply, {});
  const opening = assert.rejects(open({ through }));
  const signal = await post.started;
  const closing = call("close");
  post.release();
  await closing;
  assert.equal(signal.aborted, false);
  assert.equal(calls.at(-1), "DELETE /api/session/copy");
  assert.deepEqual(opens, []);
  assert.equal(fs.readFileSync(file("closed"), "utf8"), "x");
  await opening;
});

for (const method of ["close", "dispose"]) {
  test("OpenCode " + method + " cancels a paginated fork read and awaits shutdown", posix, async t => {
    const { open, call, bridge, replies, calls, opens, file } = bridgeFixture(t);
    const page = blockRequest([next]);
    replies.push({ data: [target], cursor: { next: "page2" } }, page.reply, { data: { id: "new" } }, {});
    const opening = assert.rejects(open({ through }));
    const signal = await page.started;
    const closing = method === "close" ? call("close") : bridge.dispose();
    page.release();
    await closing;
    const closed = fs.existsSync(file("closed"));
    await opening;
    assert.equal(signal.aborted, true);
    assert.equal(closed, true);
    assert.ok(calls.every(call => call.startsWith("GET ")));
    assert.deepEqual(opens, []);
  });

  test("OpenCode " + method + " waits for ACP open and fork deletion before returning", posix, async t => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { open, call, bridge, replies, calls, file } = bridgeFixture(t, {
      onOpen: () => { started.resolve(); return release.promise; },
    });
    replies.push({ data: [target] }, { data: { id: "new" } }, {});
    const opening = assert.rejects(open({ through }));
    await started.promise;
    const closing = method === "close" ? call("close") : bridge.dispose();
    release.resolve();
    await closing;
    const closed = fs.existsSync(file("closed"));
    await opening;
    assert.equal(calls.at(-1), "DELETE /api/session/new");
    assert.equal(closed, true);
  });
}

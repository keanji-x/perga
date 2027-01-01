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
const user = { id: "msg_1", type: "user", text: "first" };
const target = {
  id: "msg_2", type: "assistant",
  content: [{ type: "reasoning", text: "thinking" }, { type: "text", text: "answer" }],
};
const next = { ...user, id: "msg_3", text: "second" };
const latest = { ...target, id: "msg_4" };
const history = [latest, next, target, user];
const anchor = { v: 1, sessionId: "s1", messageId: target.id };
const through = JSON.stringify(anchor);
const info = (sessionID: string, type = "before", messageID = next.id) =>
  ({ data: { fork: { sessionID, boundary: { type, messageID } } } });

function fixture(t: TestContext, url = "http://127.0.0.1:12345") {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fork test-")));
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
    assert.equal(headers.get("content-type"), init.method === "POST" ? "application/json" : null);
    if (init.method !== "POST") assert.equal(init.body, undefined);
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

test("OpenCode captures the latest ID and forks before the next user message across pages", posix, async t => {
  const { helper, replies, calls } = fixture(t);
  replies.push({ data: [] }, { data: [target] }, { data: [latest] },
    { data: [latest, next], cursor: { next: "a/b?" } },
    { data: [target, user], cursor: { next: "unused" } }, { data: { id: "f1" } });
  const first = await helper.beginTurn("s1");
  assert.equal(first, null);
  assert.equal(await helper.capture("s1", first), through);
  assert.equal(await helper.capture("s1", await helper.beginTurn("s1")),
    JSON.stringify({ ...anchor, messageId: latest.id }));
  assert.equal(await helper.fork("s1", through), "f1");
  assert.deepEqual(calls, [
    ...Array(3).fill("GET /api/session/s1/message?limit=1&order=desc"),
    "GET /api/session/s1/message?limit=100&order=desc",
    "GET /api/session/s1/message?limit=100&cursor=a%2Fb%3F",
    'POST /api/session/s1/fork {"before":"msg_3"}',
  ]);
});

test("OpenCode copies the full session at its latest message and invalidates the cached ID", posix, async t => {
  const { helper, replies, calls } = fixture(t);
  replies.push({ data: [target] }, { data: [target, user] }, { data: { id: "f1" } },
    { data: [{ ...target, id: "msg_copy" }] });
  assert.equal(await helper.capture("s1", null), through);
  assert.equal(await helper.fork("s1", through), "f1");
  assert.equal(calls.at(-1), "POST /api/session/s1/fork {}");
  assert.equal(await helper.beginTurn("f1"), "msg_copy");
});

test("OpenCode skips an unknown baseline but caches a valid latest ID and distinguishes an empty session", posix, async t => {
  const { helper, replies, calls } = fixture(t);
  replies.push({ data: [{ id: "bad" }] }, { data: [target] }, { data: [] }, { data: [latest] });
  const unknown = await helper.beginTurn("s1");
  assert.equal(unknown, undefined);
  assert.equal(await helper.capture("s1", unknown), undefined);
  assert.equal(await helper.beginTurn("s1"), target.id);
  assert.equal(await helper.capture("s1", target.id), undefined);
  assert.equal(await helper.beginTurn("s1"), null);
  assert.equal(await helper.capture("s1", null), JSON.stringify({ ...anchor, messageId: latest.id }));
  assert.equal(calls.length, 4);
});

test("OpenCode rejects malformed anchors before starting a helper", posix, async t => {
  const { helper, file } = fixture(t);
  for (const patch of [{ v: 2 }, { messageId: "bad" }, { messageId: "msg_" }, { messageId: "msg_a b" },
    ...[undefined, "", " ", "s1 ", "a b", "a/b", ".", "..", 42].map(sessionId => ({ sessionId }))])
    await assert.rejects(helper.fork("s1", JSON.stringify({ ...anchor, ...patch })), /Invalid OpenCode fork anchor/);
  await assert.rejects(helper.fork("s1", "private"), /Invalid OpenCode fork anchor/);
  assert.equal(fs.existsSync(file("digest")), false);
});

test("OpenCode rejects invalid fork IDs and reuse of either session", posix, async t => {
  const { helper, replies } = fixture(t);
  for (const id of ["s1", "f1", "", "..", "a/b", "new id", " new"]) {
    replies.push(info("s1"), { data: history }, { data: { id } });
    await assert.rejects(helper.fork("f1", through), /new session/);
  }
});

test("OpenCode closes idle stdin, rotates passwords and sanitizes errors", posix, async t => {
  const { helper, replies, file } = fixture(t);
  replies.push({ data: [target] }, "error");
  assert.equal(await helper.beginTurn("s1"), target.id);
  const first = fs.readFileSync(file("digest"), "utf8");
  for (let i = 0; i < 100 && !fs.existsSync(file("closed")); i++) await delay(20);
  assert.equal(fs.readFileSync(file("closed"), "utf8"), "x");
  await assert.rejects(helper.fork("s1", through), { message: "OpenCode fork request failed." });
  assert.notEqual(fs.readFileSync(file("digest"), "utf8"), first);
});

test("OpenCode refuses non-loopback startup URLs before sending credentials", posix, async t => {
  const { helper, calls } = fixture(t, "http://example.org:12345");
  await assert.rejects(helper.fork("s1", through), /request failed/);
  assert.deepEqual(calls, []);
});

function bridgeFixture(t: TestContext, { version = "2.1.4", onOpen, onInstall, resumedId }: {
  version?: string; onOpen?: () => Promise<void>; onInstall?: () => Promise<void>; resumedId?: string;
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
    installation: async () => {
      await onInstall?.();
      return { kind: "available", via: "executable", command: fake.command, version };
    },
    session: async (installation, options) => {
      opens.push(options.resume);
      assert.equal(options.fork, undefined);
      assert.equal(options.model, "chosen");
      assert.equal(options.effort, "high");
      assert.equal(options.appendSystemPrompt, version === "2.0.29" ? undefined : "system");
      assert.equal(options.systemPrompt, undefined);
      await onOpen?.();
      return base.session(installation, { cwd: options.cwd, resume: resumedId ?? options.resume });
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
  const open = (fork?: { through: string }, resume: string | null = "s1") => call("open", {
    runtime: "opencode", cwd: fake.cwd, env: fake.env, ...(resume !== null ? { resume } : {}), fork,
    model: "chosen", effort: "high", systemPrompt: "system",
  });
  return { ...fake, open, call, bridge, inputs, opens, started: started.promise };
}

test("OpenCode resumes the HTTP fork via ACP and session/close shuts down the helper", posix, async t => {
  const { open, call, replies, file } = bridgeFixture(t);
  replies.push({ data: history }, { data: { id: "new" } });
  const opened = await open({ through });
  assert.equal(opened.sessionId, "new");
  assert.equal((opened.agentStatus as { kind: string }).kind, "idle");
  assert.equal(opened.supportsFork, true);
  await call("close");
  assert.equal(fs.readFileSync(file("closed"), "utf8"), "x");
});

test("OpenCode deletes only the provisional copy if ACP resumes a different session", posix, async t => {
  const { open, replies, calls } = bridgeFixture(t, { resumedId: "s1" });
  replies.push({ data: history }, { data: { id: "new" } }, {});
  await assert.rejects(open({ through }), /did not resume/);
  assert.deepEqual(calls.filter(call => call.startsWith("DELETE")), ["DELETE /api/session/new"]);
});

test("OpenCode attempts DELETE after ACP failure and preserves the original error", posix, async t => {
  const { open, replies, calls } = bridgeFixture(t, { onOpen: async () => { throw new Error("ACP failed"); } });
  replies.push({ data: [target] }, { data: { id: "new" } }, "error");
  await assert.rejects(open({ through }), /ACP failed/);
  assert.equal(calls.at(-1), "DELETE /api/session/new");
});

test("OpenCode anchors only successful turns that added messages, and tolerates read failures", posix, async t => {
  const { open, call, replies, calls, started } = bridgeFixture(t);
  await open();
  const prompt = (prompt: string) => call("prompt", { prompt });
  replies.push({ data: [target] }, { data: [target] }, { data: [latest] }, "error");
  assert.equal((await prompt("no change")).forkAnchor, undefined);
  assert.equal((await prompt("new")).forkAnchor, JSON.stringify({ ...anchor, messageId: latest.id }));
  assert.deepEqual(calls, Array(3).fill("GET /api/session/s1/message?limit=1&order=desc"));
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
  // An aborted prompt may have appended a message. A subsequent empty turn must not claim it.
  replies.push({ data: [latest] }, { data: [latest] });
  assert.equal((await prompt("unchanged")).forkAnchor, undefined);
  assert.equal(calls.length, 8);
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

function awaitStarted<T>(started: Promise<T>, work: Promise<unknown>): Promise<T> {
  return Promise.race([
    started,
    work.then(
      () => { throw new Error("Operation settled before blocked request started."); },
      err => { throw err; },
    ),
  ]);
}

test("OpenCode close cancels pending capture and prevents a late anchor", posix, async t => {
  const { open, call, replies, file } = bridgeFixture(t);
  await open();
  const capture = blockRequest([target]);
  replies.push({ data: [] }, capture.reply);
  const turn = call("prompt", { prompt: "last" });
  const signal = await awaitStarted(capture.started, turn);
  const closing = call("close");
  capture.release();
  await closing;
  assert.equal(signal.aborted, true);
  assert.equal((await turn).forkAnchor, undefined);
  assert.equal(fs.readFileSync(file("closed"), "utf8"), "x");
});

test("OpenCode 2.0.29 preserves the pending system prompt across a baseline abort", posix, async t => {
  const { open, call, replies, inputs } = bridgeFixture(t, { version: "2.0.29" });
  await open(undefined, null);
  const baseline = blockRequest([]);
  replies.push(baseline.reply, { data: [] }, { data: [target] }, { data: [latest] });
  const prompt = call("prompt", { prompt: "cancel before dispatch" });
  await awaitStarted(baseline.started, prompt);
  assert.equal((await call("prompt", { prompt: "overlap" })).code, "busy");
  assert.equal((await call("abort")).accepted, true);
  baseline.release();
  assert.equal((await prompt).status, "aborted");
  await call("prompt", { prompt: "first" });
  await call("prompt", { prompt: "second" });
  await call("close");
  assert.deepEqual(inputs, ["system\n\nfirst", "second"]);
});

test("OpenCode forks the immutable original again after another turn on the copy", posix, async t => {
  const { helper, replies, calls } = fixture(t);
  replies.push({ data: history }, { data: { id: "f1" } },
    { data: [{ ...target, id: "msg_copy" }] }, { data: [{ ...target, id: "msg_6" }] },
    info("s1"), { data: history }, { data: { id: "f2" } });
  const copy = await helper.fork("s1", through);
  assert.equal(await helper.capture(copy, await helper.beginTurn(copy)),
    JSON.stringify({ v: 1, sessionId: "f1", messageId: "msg_6" }));
  assert.equal(await helper.fork(copy, through), "f2");
  assert.deepEqual(calls.slice(-3), [
    "GET /api/session/f1",
    "GET /api/session/s1/message?limit=100&order=desc",
    'POST /api/session/s1/fork {"before":"msg_3"}',
  ]);
});

test("OpenCode verifies multiple hops and includes the through boundary on the original", posix, async t => {
  const { helper, replies, calls } = fixture(t);
  replies.push(info("f1", "before", "msg_copy"), info("s1", "through", target.id),
    { data: history }, { data: { id: "f3" } });
  assert.equal(await helper.fork("f2", through), "f3");
  assert.deepEqual(calls, [
    "GET /api/session/f2", "GET /api/session/f1",
    "GET /api/session/s1/message?limit=100&order=desc",
    'POST /api/session/s1/fork {"before":"msg_3"}',
  ]);
});

test("OpenCode accepts a lineage exactly 64 hops deep", posix, async t => {
  const { helper, replies } = fixture(t);
  replies.push(...Array.from({ length: 63 }, (_, i) => info("f" + (i + 2))),
    info("s1"), { data: history }, { data: { id: "copy" } });
  assert.equal(await helper.fork("f1", through), "copy");
});

test("OpenCode rejects an unrelated, cyclic, invalid or too-deep lineage before listing messages", posix, async t => {
  const { helper, replies, calls } = fixture(t);
  for (const chain of [
    [{ data: {} }], [info("f2"), info("f1")], [info("..")], [info("s1", "after")],
    [info("s1", "before", "bad")], [{ data: { fork: { sessionID: "s1" } } }],
    Array.from({ length: 64 }, (_, i) => info("f" + (i + 2))),
  ]) {
    replies.push(...chain);
    await assert.rejects(helper.fork("f1", through), /boundary/);
    assert.equal(calls.splice(0).length, chain.length);
  }
});

test("OpenCode rejects anchors outside the inherited prefix or with a missing cutoff", posix, async t => {
  const { helper, replies, calls } = fixture(t);
  for (const lineage of [info("s1", "through", user.id), info("s1", "before", target.id),
    info("s1", "before", user.id), info("s1", "through", "msg_missing")]) {
    replies.push(lineage, { data: history });
    await assert.rejects(helper.fork("f1", through), /boundary/);
  }
  assert.ok(calls.every(call => call.startsWith("GET ")));
});

test("OpenCode stops on an empty page after a short page and never opens ACP for a missing anchor", posix, async t => {
  const { open, replies, calls, opens } = bridgeFixture(t);
  replies.push({ data: [next], cursor: { next: "end" } }, { data: [], cursor: { next: "end" } });
  await assert.rejects(open({ through }), /boundary/);
  assert.deepEqual(calls, [
    "GET /api/session/s1/message?limit=100&order=desc",
    "GET /api/session/s1/message?limit=100&cursor=end",
  ]);
  assert.deepEqual(opens, []);
});

test("OpenCode rejects invalid pages, message IDs and invalid or repeated cursors", posix, async t => {
  const { helper, replies, calls } = fixture(t);
  for (const cursor of ["bad", { next: 1 }, { next: "" }, { next: " " }]) {
    replies.push({ data: [next], cursor });
    await assert.rejects(helper.fork("s1", through), /cursor/);
  }
  replies.push({ data: [latest], cursor: { next: "repeat" } }, { data: [next], cursor: { next: "repeat" } },
    { data: {} }, { data: [{ id: "bad" }, target] }, { data: [next], cursor: { next: null } });
  await assert.rejects(helper.fork("s1", through), /cursor/);
  await assert.rejects(helper.fork("s1", through), /message page/);
  await assert.rejects(helper.fork("s1", through), /message/);
  await assert.rejects(helper.fork("s1", through), /boundary/);
  assert.ok(calls.every(call => call.startsWith("GET ")));
});

test("OpenCode close waits for a dispatched fork response and deletes the copy without ACP", posix, async t => {
  const { open, call, replies, calls, opens, file } = bridgeFixture(t);
  const post = blockRequest({ id: "copy" });
  replies.push({ data: [target] }, post.reply, {});
  const opening = assert.rejects(open({ through }));
  const signal = await awaitStarted(post.started, opening);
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
  test("OpenCode " + method + " waits for installation and prevents a late fork", posix, async t => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { open, call, bridge, calls, opens } = bridgeFixture(t, {
      onInstall: () => { started.resolve(); return release.promise; },
    });
    const opening = assert.rejects(open({ through }));
    await started.promise;
    let closed = false;
    const closing = (method === "close" ? call("close") : bridge.dispose()).then(() => { closed = true; });
    await delay(0);
    assert.equal(closed, false);
    release.resolve();
    await Promise.all([opening, closing]);
    if (method === "dispose") await assert.rejects(open({ through }), /disposed/);
    else await open();
    assert.deepEqual(calls, []);
    assert.deepEqual(opens, method === "dispose" ? [] : ["s1"]);
  });

  test("OpenCode " + method + " cancels a paginated fork read and awaits shutdown", posix, async t => {
    const { open, call, bridge, replies, calls, opens, file } = bridgeFixture(t);
    const page = blockRequest([target]);
    replies.push({ data: [next], cursor: { next: "page2" } }, page.reply, { data: { id: "new" } }, {});
    const opening = assert.rejects(open({ through }));
    const signal = await awaitStarted(page.started, opening);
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

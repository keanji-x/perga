import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { asRecord } from "./bridge-helpers.ts";

interface Options {
  command: string;
  cwd: string;
  env?: Readonly<Record<string, string | null>>;
  idleMs?: number;
}

function startServer({ command, cwd, env }: Options, signal: AbortSignal) {
  const password = randomBytes(24).toString("base64url");
  // Use the ACP session's storage locations without forwarding unrelated credentials.
  const childEnv: NodeJS.ProcessEnv = {
    OPENCODE_PASSWORD: password, OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
    ...(process.platform === "win32" ? {} : { BROWSER: "true" }),
  };
  for (const key of [
    "PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
    "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_DB", "OPENCODE_HOME",
  ]) {
    const value = env?.[key] === undefined ? process.env[key] : env[key];
    if (value != null) childEnv[key] = value;
  }
  const child = spawn(command, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd, env: childEnv, stdio: ["pipe", "pipe", "ignore"],
  });
  const ready = Promise.withResolvers<string>();
  const fail = () => ready.reject(new Error("OpenCode fork server unavailable."));
  const timer = setTimeout(fail, 5_000);
  signal.addEventListener("abort", fail, { once: true });
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  const lines = createInterface({ input: child.stdout });
  lines.on("error", fail);
  lines.on("line", line => {
    let url: unknown;
    try { url = asRecord(JSON.parse(line))?.url; } catch { return; }
    if (typeof url !== "string") return;
    const port = Number(/^http:\/\/127\.0\.0\.1:(\d+)\/?$/.exec(url)?.[1]);
    if (port > 0 && port <= 65535) ready.resolve(`http://127.0.0.1:${port}`);
    else fail();
  });
  const exited = new Promise<void>(resolve => child.once("close", () => { fail(); resolve(); }));
  return {
    origin: ready.promise.finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", fail);
    }),
    authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64"),
    exited,
    async stop() {
      child.stdin.end();
      const kill = setTimeout(() => {
        child.kill("SIGKILL");
        child.stdout.destroy();
      }, 500).unref();
      await exited;
      clearTimeout(kill);
    },
  };
}

function messageId(id: unknown): id is string {
  return typeof id === "string" && /^msg_\S+$/.test(id);
}

function sessionId(id: unknown): id is string {
  return typeof id === "string" && id !== "." && id !== ".." && /^[^\s/]+$/.test(id);
}

interface OpenCodeForkAnchor {
  v: 1;
  sessionId: string;
  messageId: string;
}

interface ForkBoundary {
  type: "before" | "through";
  messageID: string;
}

function parseAnchor(text: string): OpenCodeForkAnchor {
  const invalid = new Error("Invalid OpenCode fork anchor.");
  let anchor: Record<string, unknown> | null;
  try { anchor = asRecord(JSON.parse(text)); } catch { throw invalid; }
  if (anchor?.v !== 1 || !sessionId(anchor.sessionId) || !messageId(anchor.messageId)) throw invalid;
  return { v: 1, sessionId: anchor.sessionId, messageId: anchor.messageId };
}

function boundaryMismatch() {
  return new Error("OpenCode fork boundary does not match the saved turn.");
}

function readMessageId(row: unknown) {
  const id = asRecord(row)?.id;
  if (!messageId(id)) throw new Error("Invalid OpenCode message.");
  return id;
}

/** A session owns one lazy, stdin-bound server. Only message metadata survives each page. */
export class OpenCodeFork {
  private readonly options: Options;
  private server?: ReturnType<typeof startServer>;
  private idle?: NodeJS.Timeout;
  private stopped = Promise.resolve();
  private readonly lifetime = new AbortController();
  private lastMessageId?: string | null;

  constructor(options: Options) { this.options = options; }

  private stop() {
    clearTimeout(this.idle);
    if (this.server) this.stopped = this.server.stop();
    this.server = undefined;
    return this.stopped;
  }

  close() {
    this.lifetime.abort();
    return this.stop();
  }

  private async request(id: string, path: string, method = "GET", body?: object, signal?: AbortSignal) {
    if (!sessionId(id)) throw new Error("Invalid OpenCode session.");
    const lifetime = this.lifetime.signal;
    const active = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    clearTimeout(this.idle);
    try {
      if (!this.server) await this.stopped;
      active.throwIfAborted();
      if (!this.server) {
        const server = startServer(this.options, active);
        this.server = server;
        void server.exited.then(() => { if (this.server === server) this.server = undefined; });
      }
      const server = this.server;
      const origin = await server.origin;
      const timeout = AbortSignal.timeout(5_000);
      // Once dispatched, finish reading a POST so a cancelled open can delete its copy.
      const requestSignal = method === "GET" ? AbortSignal.any([active, timeout]) : timeout;
      active.throwIfAborted();
      const response = await fetch(`${origin}/api/session/${encodeURIComponent(id)}${path}`, {
        method, redirect: "error", signal: requestSignal,
        headers: {
          authorization: server.authorization,
          "x-opencode-directory": encodeURIComponent(this.options.cwd),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("OpenCode HTTP request failed.");
      }
      if (method === "DELETE") {
        await response.body?.cancel();
        return;
      }
      const result = asRecord(await response.json());
      if (method === "GET") active.throwIfAborted();
      return result;
    } catch {
      await this.stop();
      // Native diagnostics and malformed responses may contain the private password.
      throw new Error("OpenCode fork request failed.");
    } finally {
      if (this.server) this.idle = setTimeout(() => void this.stop(), this.options.idleMs ?? 30_000).unref();
    }
  }

  private async readLatestMessageId(id: string) {
    const page = await this.request(id, "/message?limit=1&order=desc");
    if (!Array.isArray(page?.data)) throw new Error("Invalid OpenCode message page.");
    return page.data.length === 0 ? null : readMessageId(page.data[0]);
  }

  invalidate() { this.lastMessageId = undefined; }

  async beginTurn(id: string) {
    const prior = this.lastMessageId;
    this.invalidate(); // A failed or aborted turn can still append messages.
    if (prior !== undefined) return prior;
    return await this.readLatestMessageId(id).catch(() => undefined);
  }

  async capture(id: string, prior: string | null | undefined) {
    const latest = await this.readLatestMessageId(id).catch(() => undefined);
    this.lastMessageId = latest;
    if (prior !== undefined && typeof latest === "string" && latest !== prior)
      return JSON.stringify({ v: 1, sessionId: id, messageId: latest });
  }

  private async inheritedBoundary(source: string, original: string, signal?: AbortSignal): Promise<ForkBoundary | undefined> {
    if (source === original) return undefined;
    const visited = new Set([source]);
    let current = source;
    for (let hop = 0; hop < 64; hop++) {
      const info = await this.request(current, "", "GET", undefined, signal);
      const fork = asRecord(asRecord(info?.data)?.fork);
      const parentId = fork?.sessionID;
      const boundary = asRecord(fork?.boundary);
      if (!sessionId(parentId) || visited.has(parentId) ||
          (boundary?.type !== "before" && boundary?.type !== "through") || !messageId(boundary.messageID))
        throw boundaryMismatch();
      // Copies can reissue IDs. Only the edge from the original uses its message IDs.
      if (parentId === original) return { type: boundary.type, messageID: boundary.messageID };
      visited.add(parentId);
      current = parentId;
    }
    throw boundaryMismatch();
  }

  private async findSuccessor(anchor: OpenCodeForkAnchor, boundary?: ForkBoundary, signal?: AbortSignal) {
    let nextId: string | undefined;
    let insideBoundary = boundary === undefined;
    const seen = new Set<string>();
    let query = "order=desc";
    while (true) {
      const page = await this.request(anchor.sessionId, "/message?limit=100&" + query, "GET", undefined, signal);
      if (!Array.isArray(page?.data)) throw new Error("Invalid OpenCode message page.");
      if (page.data.length === 0) break;
      for (const row of page.data) {
        const id = readMessageId(row);
        const atCut = id === boundary?.messageID;
        if (id === anchor.messageId) {
          if (insideBoundary || (atCut && boundary?.type === "through")) return nextId;
          throw boundaryMismatch();
        }
        if (atCut) insideBoundary = true;
        nextId = id;
      }
      if (page.cursor != null && !asRecord(page.cursor)) throw new Error("Invalid OpenCode cursor.");
      const next = asRecord(page.cursor)?.next;
      if (next == null) break;
      if (typeof next !== "string" || !next.trim() || seen.has(next)) throw new Error("Invalid OpenCode cursor.");
      seen.add(next);
      query = "cursor=" + encodeURIComponent(next);
    }
    throw boundaryMismatch();
  }

  async fork(source: string, through: string, signal?: AbortSignal) {
    const anchor = parseAnchor(through);
    const boundary = await this.inheritedBoundary(source, anchor.sessionId, signal);
    const nextId = await this.findSuccessor(anchor, boundary, signal);
    const response = await this.request(anchor.sessionId, "/fork", "POST", nextId ? { before: nextId } : {}, signal);
    const id = asRecord(response?.data)?.id;
    if (!sessionId(id) || id === source || id === anchor.sessionId)
      throw new Error("OpenCode fork did not return a new session.");
    this.invalidate();
    return id;
  }

  async discard(id: string) {
    await this.request(id, "", "DELETE").catch(() => {});
  }
}

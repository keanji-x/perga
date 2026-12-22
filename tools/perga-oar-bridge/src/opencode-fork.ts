import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { asRecord, asString } from "./bridge-helpers.ts";

interface Options {
  command: string;
  cwd: string;
  env?: Readonly<Record<string, string | null>>;
  idleMs?: number;
}

function startServer({ command, cwd, env }: Options, signal?: AbortSignal) {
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
  signal?.addEventListener("abort", fail, { once: true });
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
      signal?.removeEventListener("abort", fail);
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

interface MessageBoundary {
  id: string;
  type: string;
  created: number | null;
}

interface OpenCodeForkAnchor extends MessageBoundary {
  count: number;
  prefixHash: string;
}

function parseAnchor(text: string): OpenCodeForkAnchor {
  const invalid = new Error("Invalid OpenCode fork anchor.");
  let anchor: Record<string, unknown> | null;
  try { anchor = asRecord(JSON.parse(text)); } catch { throw invalid; }
  if (anchor?.v !== 1 || typeof anchor.count !== "number" || !Number.isSafeInteger(anchor.count) ||
      anchor.count < 1 || !messageId(anchor.id) || typeof anchor.type !== "string" || !anchor.type.trim() ||
      typeof anchor.prefixHash !== "string" || !/^[a-f0-9]{64}$/.test(anchor.prefixHash) ||
      !(anchor.created === null || (typeof anchor.created === "number" && Number.isFinite(anchor.created)))) throw invalid;
  return { count: anchor.count, id: anchor.id, type: anchor.type, created: anchor.created, prefixHash: anchor.prefixHash };
}

/** A session owns one lazy, stdin-bound server. Only message metadata survives each page. */
export class OpenCodeFork {
  private readonly options: Options;
  private server?: ReturnType<typeof startServer>;
  private idle?: NodeJS.Timeout;
  private stopped = Promise.resolve();
  private closed = false;
  private count?: number;

  constructor(options: Options) { this.options = options; }

  private stop() {
    clearTimeout(this.idle);
    if (this.server) this.stopped = this.server.stop();
    this.server = undefined;
    return this.stopped;
  }

  close() {
    this.closed = true;
    return this.stop();
  }

  private async request(id: string, path: string, method = "GET", body?: object, signal?: AbortSignal) {
    if (this.closed || !id || id === "." || id === "..") throw new Error("Invalid OpenCode session.");
    clearTimeout(this.idle);
    try {
      signal?.throwIfAborted();
      if (!this.server) {
        const server = startServer(this.options, signal);
        this.server = server;
        void server.exited.then(() => { if (this.server === server) this.server = undefined; });
      }
      const server = this.server;
      const origin = await server.origin;
      const timeout = AbortSignal.timeout(5_000);
      // Once dispatched, finish reading a POST so a cancelled open can delete its copy.
      const requestSignal = signal && method === "GET" ? AbortSignal.any([signal, timeout]) : timeout;
      signal?.throwIfAborted();
      const response = await fetch(`${origin}/api/session/${encodeURIComponent(id)}${path}`, {
        method, redirect: "error", signal: requestSignal,
        headers: {
          authorization: server.authorization,
          "x-opencode-directory": encodeURIComponent(this.options.cwd),
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("OpenCode HTTP request failed.");
      }
      if (method === "DELETE") await response.body?.cancel();
      else return asRecord(await response.json());
    } catch {
      await this.stop();
      // Native diagnostics and malformed responses may contain the private password.
      throw new Error("OpenCode fork request failed.");
    } finally {
      if (this.server) this.idle = setTimeout(() => void this.stop(), this.options.idleMs ?? 30_000).unref();
    }
  }

  private async readPrefix(sessionId: string, limit = Infinity, signal?: AbortSignal) {
    const hash = createHash("sha256");
    let count = 0;
    let target: MessageBoundary | undefined;
    let nextId: string | undefined;
    const seen = new Set<string>();
    let query = "order=asc";
    pages: while (true) {
      const page = await this.request(sessionId, "/message?limit=100&" + query, "GET", undefined, signal);
      if (!Array.isArray(page?.data)) throw new Error("Invalid OpenCode message page.");
      for (const row of page.data) {
        const message = asRecord(row);
        const created = asRecord(message?.time)?.created ?? null;
        if (!messageId(message?.id) || typeof message.type !== "string" || !message.type.trim() ||
            !(created === null || (typeof created === "number" && Number.isFinite(created))))
          throw new Error("Invalid OpenCode message.");
        if (count === limit) {
          nextId = message.id;
          break pages;
        }
        target = { id: message.id, type: message.type, created };
        // Fork copies preserve these fields but reissue IDs. Hash each tuple before dropping the page.
        hash.update(JSON.stringify([message.type, created, typeof message.text === "string" ? message.text : ""]));
        count++;
      }
      if (page.cursor != null && !asRecord(page.cursor)) throw new Error("Invalid OpenCode cursor.");
      const next = asRecord(page.cursor)?.next;
      if (next == null) break;
      if (typeof next !== "string" || !next || seen.has(next)) throw new Error("Invalid OpenCode cursor.");
      seen.add(next);
      query = "cursor=" + encodeURIComponent(next);
    }
    return { count, target, prefixHash: hash.digest("hex"), nextId };
  }

  invalidate() { this.count = undefined; }

  async beginTurn(id: string) {
    const count = this.count;
    this.invalidate(); // A failed or aborted turn can still append messages.
    if (count !== undefined) return count;
    return (await this.readPrefix(id).catch(() => undefined))?.count;
  }

  async capture(id: string, prior: number | undefined) {
    const prefix = await this.readPrefix(id).catch(() => undefined);
    this.count = prefix?.count;
    if (prefix && prior !== undefined && prefix.count > prior)
      return JSON.stringify({ v: 1, count: prefix.count, ...prefix.target, prefixHash: prefix.prefixHash });
  }

  async fork(source: string, through: string, signal?: AbortSignal) {
    const anchor = parseAnchor(through);
    const { count, target, prefixHash, nextId } = await this.readPrefix(source, anchor.count, signal);
    if (count !== anchor.count || !target || target.type !== anchor.type || target.created !== anchor.created ||
        (target.id !== anchor.id && anchor.created === null) || prefixHash !== anchor.prefixHash)
      throw new Error("OpenCode fork boundary does not match the saved turn.");
    const response = await this.request(source, "/fork", "POST", nextId ? { before: nextId } : {}, signal);
    const id = asString(asRecord(response?.data)?.id);
    if (!id || id === source) throw new Error("OpenCode fork did not return a new session.");
    this.count = anchor.count;
    return id;
  }

  async discard(id: string) {
    await this.request(id, "", "DELETE").catch(() => {});
  }
}

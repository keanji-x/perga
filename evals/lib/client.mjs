import crypto from "node:crypto";

/**
 * Thin HTTP client over Perga's official /api/v1/* endpoints.
 * Zero private SQLite coupling; supports optional cookie auth for protected instances.
 */
export class PergaClient {
  constructor(baseUrl, { authCookie } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.authCookie = authCookie ?? process.env.PERGA_EVAL_AUTH_COOKIE ?? null;
  }

  async request(method, pathname, { body, headers = {} } = {}) {
    const reqHeaders = { Accept: "application/json", ...headers };
    if (this.authCookie) reqHeaders.Cookie = this.authCookie;
    let payload;
    if (body !== undefined) {
      reqHeaders["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${this.baseUrl}${pathname}`, {
      method,
      headers: reqHeaders,
      body: payload,
    });
    const text = await res.text();
    let json = null;
    if (text) {
      try { json = JSON.parse(text); } catch { json = { raw: text }; }
    }
    if (!res.ok) {
      const msg = json?.error || json?.message || text.slice(0, 300) || res.statusText;
      const err = new Error(`${method} ${pathname} failed (${res.status}): ${msg}`);
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }

  healthz() { return this.request("GET", "/healthz"); }
  listProviders(refresh = false) {
    return this.request("GET", `/api/v1/targets/local/providers${refresh ? "?refresh=true" : ""}`);
  }
  createArea(req) { return this.request("POST", "/api/v1/areas", { body: req }); }
  createTrack(req) { return this.request("POST", "/api/v1/tracks", { body: req }); }
  getTrack(trackId) { return this.request("GET", `/api/v1/tracks/${encodeURIComponent(trackId)}`); }
  patchTrack(trackId, patch) { return this.request("PATCH", `/api/v1/tracks/${encodeURIComponent(trackId)}`, { body: patch }); }
  patchTrackData(trackId, patch) { return this.request("PATCH", `/api/v1/tracks/${encodeURIComponent(trackId)}/data`, { body: patch }); }
  getReport(trackId) { return this.request("GET", `/api/v1/tracks/${encodeURIComponent(trackId)}/report`); }
  getFlow(trackId) { return this.request("GET", `/api/v1/tracks/${encodeURIComponent(trackId)}/flow`); }
  commitFlow(trackId, body) { return this.request("POST", `/api/v1/tracks/${encodeURIComponent(trackId)}/flow/commit`, { body }); }
  listSessions(trackId) { return this.request("GET", `/api/v1/tracks/${encodeURIComponent(trackId)}/sessions?includeArchived=true`); }

  sendMessage(sessionId, { content, mode = "default", expectedEpoch }, idempotencyKey = crypto.randomUUID()) {
    const body = { content, mode };
    if (expectedEpoch !== undefined) body.expectedEpoch = expectedEpoch;
    return this.request("POST", `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`, {
      body,
      headers: { "Idempotency-Key": idempotencyKey },
    });
  }

  controlSession(sessionId, { action, turnId, expectedEpoch }) {
    const body = { action };
    if (turnId !== undefined) body.turnId = turnId;
    if (expectedEpoch !== undefined) body.expectedEpoch = expectedEpoch;
    return this.request("POST", `/api/v1/sessions/${encodeURIComponent(sessionId)}/control`, { body });
  }

  getSessionItems(sessionId, { afterId, beforeId, limit = 100, waitMs = 0 } = {}) {
    const qs = new URLSearchParams();
    if (afterId !== undefined) qs.set("afterId", String(afterId));
    if (beforeId !== undefined) qs.set("beforeId", String(beforeId));
    qs.set("limit", String(limit));
    if (waitMs > 0) qs.set("waitMs", String(Math.min(waitMs, 10_000)));
    return this.request("GET", `/api/v1/sessions/${encodeURIComponent(sessionId)}/items?${qs}`);
  }

  /**
   * Long-poll a session until it reaches idle (or errors/blocks on pending interactions).
   */
  async waitForSessionIdle(sessionId, { timeoutMs = 300_000, minEpoch } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.max(0, deadline - Date.now());
      const page = await this.getSessionItems(sessionId, { limit: 20, waitMs: Math.min(10_000, remaining) });
      const pending = page.pendingInteractions ?? [];
      if (pending.length > 0) {
        return { settled: false, reason: "pending_interaction", pendingInteractions: pending, page };
      }
      const epochOk = minEpoch === undefined || (page.session?.epoch ?? 0) >= minEpoch;
      if (epochOk && page.state === "idle") {
        return { settled: true, reason: "idle", page };
      }
      if (page.state === "unknown") {
        return { settled: false, reason: "session_unknown", page };
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return { settled: false, reason: "timeout", page: null };
  }

  /**
   * Page forward through all items & turns of a session so long histories are never truncated.
   */
  async fetchAllSessionHistory(sessionId) {
    const items = [];
    const turnsById = new Map();
    let afterId = 0;
    let lastPage = null;
    while (true) {
      const page = await this.getSessionItems(sessionId, { afterId, limit: 100, waitMs: 0 });
      lastPage = page;
      for (const t of page.turns ?? []) turnsById.set(t.id, t);
      if (page.lastTurn) turnsById.set(page.lastTurn.id, page.lastTurn);
      const batch = page.items ?? [];
      if (batch.length === 0) break;
      items.push(...batch);
      const maxId = batch[batch.length - 1].id;
      if (batch.length < 100 || maxId <= afterId) break;
      afterId = maxId;
    }
    const turns = [...turnsById.values()].sort((a, b) => (a.turnIndex ?? 0) - (b.turnIndex ?? 0));
    return {
      session: lastPage?.session ?? null,
      state: lastPage?.state ?? null,
      mcpHealth: lastPage?.mcpHealth ?? null,
      pendingInteractions: lastPage?.pendingInteractions ?? [],
      turns,
      items,
    };
  }

  async waitForFlowSettled(trackId, leadSessionId, { timeoutMs = 300_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    const terminalStatuses = new Set(["completed", "done", "ok", "failed", "canceled", "cancelled", "attention", "blocked"]);
    while (Date.now() < deadline) {
      const [flow, lead] = await Promise.all([
        this.getFlow(trackId),
        this.getSessionItems(leadSessionId, { limit: 10, waitMs: 0 }),
      ]);
      const nodes = flow?.projection?.nodes ?? flow?.tasks ?? [];
      const allTasksDone = nodes.every((t) => terminalStatuses.has(String(t.status ?? "").toLowerCase()));
      if (allTasksDone && lead.state === "idle") {
        return { settled: true, flow };
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return { settled: false, reason: "flow_timeout" };
  }
}

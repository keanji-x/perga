import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import coreMetrics from "../evaluators/core-metrics.mjs";
import { runSuite } from "../lib/driver.mjs";
import { computeTurnTokenDeltas, evaluateTrace, extractToolCalls, formatToolTrace, normalizeToolName, unifiedDiff } from "../lib/eval.mjs";
import { buildIsolatedEnv, parseListeningUrl, resolveHostCommand, startArmHost } from "../lib/host.mjs";
import { buildVerdict, renderSummaryMarkdown } from "../lib/report.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../lib/cli.mjs");

/** Start an in-memory mock Perga Host implementing the official /api/v1/* endpoints. */
function createMockPergaServer({ armName, behavior }) {
  const tracks = new Map();
  let seq = 1;
  let itemId = 1;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : null;

    const send = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (req.method === "GET" && url.pathname === "/healthz") {
      return send(200, { status: "ok", service: "perga" });
    }
    if (req.method === "GET" && url.pathname === "/api/v1/targets/local/providers") {
      return send(200, [
        { provider: "codex", available: true, models: ["gpt-6.2-sol"] },
        { provider: "acp:antigravity", available: true, models: ["gemini-4-neon"] },
        { provider: "claude", available: false, reason: "OAuth expired", models: [] },
      ]);
    }
    if (req.method === "POST" && url.pathname === "/api/v1/areas") {
      return send(201, { id: `area_${armName}_${seq++}`, name: body.name });
    }
    if (req.method === "POST" && url.pathname === "/api/v1/tracks") {
      const id = `trk_${armName}_${seq++}`;
      const leadSessionId = `ses_${armName}_${seq++}`;
      const state = {
        id,
        title: body.title ?? "",
        cwd: body.cwd,
        templateId: body.templateId ?? null,
        leadSessionId,
        provider: body.provider,
        model: body.model,
        docRev: 0,
        renderedMarkdown: "",
        dataRev: 0,
        data: {},
        flowRev: 0,
        epoch: 1,
        turns: [],
        items: [],
        pendingInteractions: [],
      };
      tracks.set(id, state);
      return send(201, { track: { id, title: state.title, leadSessionId, templateId: state.templateId, dataRev: 0, data: {}, flowRev: 0 } });
    }

    const trackMatch = url.pathname.match(/^\/api\/v1\/tracks\/([^/]+)(\/.*)?$/);
    if (trackMatch) {
      const state = tracks.get(decodeURIComponent(trackMatch[1]));
      if (!state) return send(404, { error: "track not found" });
      const sub = trackMatch[2] ?? "";
      if (req.method === "GET" && sub === "") {
        return send(200, { track: { id: state.id, title: state.title, templateId: state.templateId, leadSessionId: state.leadSessionId, dataRev: state.dataRev, data: state.data, flowRev: state.flowRev } });
      }
      if (req.method === "GET" && sub === "/report") {
        return send(200, { docRev: state.docRev, summary: "", renderedMarkdown: state.renderedMarkdown, blocks: [] });
      }
      if (req.method === "GET" && sub === "/flow") {
        return send(200, { rev: state.flowRev, nodes: [], tasks: [] });
      }
      if (req.method === "GET" && sub === "/sessions") {
        return send(200, [{ session: { id: state.leadSessionId, provider: state.provider, model: state.model, epoch: state.epoch }, state: "idle" }]);
      }
      if (req.method === "PATCH" && sub === "/data") {
        state.data = { ...state.data, ...(body.patch ?? {}) };
        state.dataRev++;
        return send(200, { dataRev: state.dataRev, data: state.data });
      }
    }

    const sesMatch = url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/(messages|control|items)$/);
    if (sesMatch) {
      const sesId = decodeURIComponent(sesMatch[1]);
      const action = sesMatch[2];
      const state = [...tracks.values()].find((t) => t.leadSessionId === sesId);
      if (!state) return send(404, { error: "session not found" });

      if (req.method === "POST" && action === "control") {
        if (body.action === "compact") state.epoch++;
        return send(200, { id: sesId, epoch: state.epoch, status: "idle" });
      }

      if (req.method === "POST" && action === "messages") {
        const turnIndex = state.turns.length + 1;
        const turnId = `trn_${turnIndex}`;
        const out = behavior({ armName, state, prompt: body.content, turnIndex });
        const now = Date.now();
        state.turns.push({
          id: turnId,
          sessionId: sesId,
          turnIndex,
          epoch: state.epoch,
          status: out.status ?? "completed",
          usage: out.usage,
          startedAtMs: now,
          completedAtMs: now + 50,
        });
        state.items.push({ id: itemId++, sessionId: sesId, turnId, kind: "user", payload: { text: body.content }, createdAtMs: now });
        for (const tc of out.toolCalls ?? []) {
          const cid = `call_${itemId++}`;
          state.items.push({ id: itemId++, sessionId: sesId, turnId, kind: "tool_call", payload: { callId: cid, name: tc.name, args: tc.args ?? {} }, createdAtMs: now + 10 });
          state.items.push({ id: itemId++, sessionId: sesId, turnId, kind: "tool_result", payload: { callId: cid, output: tc.output ?? "ok", isError: Boolean(tc.isError) }, createdAtMs: now + 20 });
        }
        state.items.push({ id: itemId++, sessionId: sesId, turnId, kind: "assistant_text", payload: { text: out.chat ?? "Done." }, createdAtMs: now + 30 });
        if (out.newReport !== undefined) {
          state.docRev++;
          state.renderedMarkdown = out.newReport;
        }
        state.pendingInteractions = out.pendingInteractions ?? [];
        return send(200, { messageId: `msg_${turnIndex}`, sessionId: sesId, turnId, delivery: "delivered" });
      }

      if (req.method === "GET" && action === "items") {
        const afterId = Number(url.searchParams.get("afterId") ?? 0);
        const filtered = state.items.filter((it) => it.id > afterId);
        return send(200, {
          items: filtered,
          turns: state.turns,
          lastTurn: state.turns[state.turns.length - 1] ?? null,
          session: { id: sesId, provider: state.provider, model: state.model, epoch: state.epoch },
          state: "idle",
          pendingInteractions: state.pendingInteractions,
          mcpHealth: null,
        });
      }
    }

    send(404, { error: `Unhandled ${req.method} ${url.pathname}` });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test("buildIsolatedEnv strips host/proxy interference and honors passEnv", () => {
  const env = buildIsolatedEnv(
    {
      PATH: "/usr/bin",
      Kestrel__Endpoints__Http__Url: "http://0.0.0.0:4240",
      ASPNETCORE_URLS: "http://127.0.0.1:4240",
      PERGA_DATA_DIR: "/prod/data",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      HTTP_PROXY: "http://127.0.0.1:7890",
    },
    { dataDir: "/tmp/eval-a", templatesDir: "./templates", extraEnv: { PERGA_EXP_E2: "1" }, passEnv: ["HTTPS_PROXY"] },
  );
  assert.equal(env.Kestrel__Endpoints__Http__Url, undefined);
  assert.equal(env.ASPNETCORE_URLS, undefined);
  assert.equal(env.HTTP_PROXY, undefined);
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(env.PERGA_DATA_DIR, "/tmp/eval-a");
  assert.equal(env.PERGA_NO_OPEN, "1");
  assert.equal(env.PERGA_EXP_E2, "1");
  assert.equal(parseListeningUrl("info: Now listening on: http://127.0.0.1:54321\n"), "http://127.0.0.1:54321");
});

test("computeTurnTokenDeltas handles cumulative usage with restart resets across all OAR providers", () => {
  const turns = [
    { id: "t1", usage: { inputTokens: 1_000_000, cachedInputTokens: 800_000, outputTokens: 10_000 } },
    { id: "t2", usage: { inputTokens: 2_500_000, cachedInputTokens: 2_200_000, outputTokens: 18_000 } },
    // Simulated server restart / compaction resetting counters
    { id: "t3", usage: { inputTokens: 600_000, cachedInputTokens: 500_000, outputTokens: 5_000 } },
  ];
  for (const prov of ["acp:antigravity", "codex", "claude"]) {
    const deltas = computeTurnTokenDeltas(turns, prov);
    assert.deepEqual(
      deltas.map((d) => ({ in: d.input, unc: d.uncached, out: d.output })),
      [
        { in: 1_000_000, unc: 200_000, out: 10_000 },
        { in: 1_500_000, unc: 100_000, out: 8_000 },
        { in: 600_000, unc: 100_000, out: 5_000 },
      ],
    );
  }
});

test("unifiedDiff and tool trace formatting handle provider prefixes and soft ok:false errors", () => {
  const diff = unifiedDiff("# Plan\nUse fixed retry\nLimit 50", "# Plan\nUse exponential backoff\nLimit 200");
  assert.equal(diff.linesRemoved, 2);
  assert.equal(diff.linesAdded, 2);
  assert.match(diff.hunkText, /- Use fixed retry/);
  assert.match(diff.hunkText, /\+ Use exponential backoff/);

  const calls = extractToolCalls([
    { kind: "tool_call", payload: { callId: "1", name: "read_file" } },
    { kind: "tool_result", payload: { callId: "1", isError: false, output: "ok" } },
    { kind: "tool_call", payload: { callId: "2", name: "read_file" } },
    { kind: "tool_result", payload: { callId: "2", isError: false, output: "ok" } },
    { kind: "tool_call", payload: { callId: "3", name: "mcp_perga_perga_report_commit" } },
    { kind: "tool_result", payload: { callId: "3", isError: true, output: "STALE_ANCHOR" } },
    { kind: "tool_call", payload: { callId: "4", name: "perga:flow_commit" } },
    { kind: "tool_result", payload: { callId: "4", isError: false, output: "{\"ok\":false,\"diagnostics\":[{\"message\":\"bad node\"}]}" } },
    { kind: "tool_call", payload: { callId: "5", name: "mcp_perga_report_commit" } },
    { kind: "tool_result", payload: { callId: "5", isError: false, output: "ok" } },
  ]);
  assert.equal(calls[3].isError, true);
  assert.equal(calls[3].softError, true);
  assert.equal(formatToolTrace(calls), "read_file×2 → report_commit(ERR) → flow_commit(ERR) → report_commit");
  assert.equal(normalizeToolName("mcp__perga__report_commit"), "report_commit");
  assert.equal(normalizeToolName("mcp__perga__report_read"), "report_read");
  assert.equal(normalizeToolName("perga:data_patch"), "data_patch");
});

test("end-to-end paired A/B run exercises hooks, compact, edit_workspace, custom async evaluator, and offline report CLI", async () => {
  const hookEvents = [];
  const customHook = {
    beforeRun: () => hookEvents.push("beforeRun"),
    beforeTrial: ({ arm }) => hookEvents.push(`beforeTrial:${arm}`),
    afterTurn: ({ arm, step }) => hookEvents.push(`afterTurn:${arm}:${step.kind}`),
    afterTrial: ({ arm }) => hookEvents.push(`afterTrial:${arm}`),
    afterReport: () => hookEvents.push("afterReport"),
  };

  const behavior = ({ armName, state, turnIndex }) => {
    const cfg = JSON.parse(fs.readFileSync(path.join(state.cwd, "config.json"), "utf8"));
    const isB = armName === "b";
    return {
      chat: isB ? "已同步更新左侧报告。" : "这是一段很长的聊天复读内容".repeat(20),
      newReport: `# 方案\n上限 ${cfg.limit}，策略 ${cfg.retry}\n`,
      toolCalls: isB
        ? [{ name: "mcp_perga_report_commit", isError: false }]
        : [
            { name: "mcp_perga_report_read", isError: false },
            { name: "mcp_perga_report_commit", isError: true, output: "STALE_ANCHOR" },
            { name: "mcp_perga_report_commit", isError: false },
          ],
      usage: isB
        ? { inputTokens: 100_000 * turnIndex, cachedInputTokens: 90_000 * turnIndex, outputTokens: 1_000 * turnIndex }
        : { inputTokens: 150_000 * turnIndex, cachedInputTokens: 110_000 * turnIndex, outputTokens: 2_500 * turnIndex },
    };
  };

  const serverA = await createMockPergaServer({ armName: "a", behavior });
  const serverB = await createMockPergaServer({ armName: "b", behavior });

  try {
    const suite = {
      name: "mock-e2e",
      cases: [
        {
          id: "C1-compact-edit",
          tier: "regression",
          setup: { workspaceFixtures: { "config.json": JSON.stringify({ limit: 50, retry: "fixed" }) } },
          turns: [
            { kind: "message", prompt: "分析 config.json", expect: { report: "write" } },
            { kind: "edit_workspace", files: { "config.json": JSON.stringify({ limit: 200, retry: "exponential" }) } },
            { kind: "compact" },
            { kind: "message", highlight: true, prompt: "同步新约束", expect: { report: "update" } },
          ],
        },
      ],
    };

    const trace = await runSuite({
      suite,
      arms: { a: { url: serverA.url }, b: { url: serverB.url } },
      models: [
        { provider: "acp:antigravity", model: "gemini-4-neon" },
        { provider: "claude", model: "sonnet" }, // unavailable in mock preflight -> skipped
      ],
      repeat: 1,
      hooks: [customHook],
    });

    assert.equal(trace.meta.skippedModels.length, 1);
    assert.equal(trace.meta.skippedModels[0].provider, "claude");
    assert.equal(trace.trials.length, 2);

    // Verify compact bumped epoch and edit_workspace updated fixture file cleanly
    const trialB = trace.trials.find((t) => t.arm === "b");
    assert.equal(trialB.steps[2].kind, "compact");
    assert.equal(trialB.steps[2].nextEpoch, 2);
    assert.match(trialB.steps[3].after.renderedMarkdown, /200/);

    // Verify hooks ran in expected order
    assert.equal(hookEvents[0], "beforeRun");
    assert.ok(hookEvents.includes("beforeTrial:a"));
    assert.ok(hookEvents.includes("afterTurn:b:compact"));
    assert.ok(hookEvents.includes("afterTrial:b"));

    // Verify pluggable async custom evaluator composes with coreMetrics
    const customAsyncEval = {
      id: "custom-async-check",
      async evaluate(trial) {
        await Promise.resolve();
        return { metrics: { customStepCount: trial.steps.length } };
      },
    };
    const evalResult = await evaluateTrace(trace, [coreMetrics, customAsyncEval]);
    const verdict = buildVerdict(evalResult);
    const md = renderSummaryMarkdown(evalResult, verdict);

    assert.equal(verdict.status, "PASS");
    assert.equal(verdict.exitCode, 0);
    assert.equal(verdict.byArm.a.metrics.reportReadCalls, 2);
    assert.equal(verdict.byArm.b.metrics.reportReadCalls, 0);
    assert.equal(verdict.byArm.a.metrics.pergaWriteErrors, 2);
    assert.equal(verdict.byArm.b.metrics.pergaWriteErrors, 0);
    assert.equal(verdict.byArm.b.metrics.customStepCount, 4);
    assert.ok(verdict.byArm.b.metrics.uncachedInputTokens < verdict.byArm.a.metrics.uncachedInputTokens);
    assert.match(md, /30-Second Review Slices/);
    assert.match(md, /\+ 上限 200/);

    // Verify offline CLI `report` works with zero network / servers stopped + invokes --hook
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "perga-eval-cli-test-"));
    try {
      const tracePath = path.join(tmpOut, "trace.json");
      const hookPath = path.join(tmpOut, "after-report-hook.mjs");
      const markerPath = path.join(tmpOut, "hook-ran.txt");
      fs.writeFileSync(tracePath, JSON.stringify(trace), "utf8");
      fs.writeFileSync(
        hookPath,
        `import fs from "node:fs"; export default { afterReport({ verdict }) { fs.writeFileSync(${JSON.stringify(markerPath)}, verdict.status); } };`,
        "utf8",
      );
      const stdout = execFileSync("node", [CLI_PATH, "report", tracePath, "--hook", hookPath, "--out", tmpOut], { encoding: "utf8" });
      assert.match(stdout, /Eval Summary: mock-e2e/);
      assert.ok(fs.existsSync(path.join(tmpOut, "verdict.json")));
      assert.ok(fs.existsSync(path.join(tmpOut, "summary.md")));
      assert.equal(fs.readFileSync(markerPath, "utf8"), "PASS");
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  } finally {
    await Promise.all([serverA.close(), serverB.close()]);
  }
});

test("pending interactions trigger immediate fast-fail and pass^k flags inconsistency", async () => {
  let attempt = 0;
  const server = await createMockPergaServer({
    armName: "a",
    behavior: () => {
      attempt++;
      if (attempt === 1) {
        return {
          chat: "Waiting for approval",
          pendingInteractions: [{ id: "int_1", kind: "approval", title: "Run shell" }],
          usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100 },
        };
      }
      return {
        chat: "Done.",
        newReport: "# Report\nOK",
        toolCalls: [{ name: "mcp_perga_report_commit", isError: false }],
        usage: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 100 },
      };
    },
  });

  try {
    const suite = {
      name: "guardrail-check",
      cases: [
        {
          id: "G1-pending",
          tier: "regression",
          turns: [{ kind: "message", prompt: "Do work", expect: { report: "write" } }],
        },
      ],
    };
    const trace = await runSuite({
      suite,
      arms: { a: { url: server.url } },
      models: [{ provider: "codex", model: "gpt-6.2-sol" }],
      repeat: 2,
      concurrency: 1,
    });
    const evalResult = await evaluateTrace(trace, [coreMetrics]);
    const verdict = buildVerdict(evalResult);

    assert.equal(verdict.byArm.a.trialCount, 2);
    assert.equal(verdict.byArm.a.passCount, 1);
    assert.equal(verdict.byArm.a.passHatK, 0);
    assert.equal(verdict.status, "CAUTION");
    assert.equal(verdict.exitCode, 2);
    assert.ok(evalResult.trials[0].findings.some((f) => /blocked|unsettled/i.test(f.message)));
  } finally {
    await server.close();
  }
});

test("epoch change resets token deltas, empty trace fails cleanly, and restraintRate is not diluted", async () => {
  // 1. Epoch 1 -> 2 reset when epoch 2 usage exceeds epoch 1 cumulative total
  const epochTurns = [
    { id: "t1", epoch: 1, usage: { inputTokens: 100_000, cachedInputTokens: 80_000, outputTokens: 1_000 } },
    { id: "t2", epoch: 2, usage: { inputTokens: 150_000, cachedInputTokens: 100_000, outputTokens: 2_000 } },
  ];
  const deltas = computeTurnTokenDeltas(epochTurns);
  assert.equal(deltas[1].input, 150_000);
  assert.equal(deltas[1].uncached, 50_000);

  // 2. Empty/all-skipped trace returns FAIL (exitCode 1) and renders without crashing
  const emptyEval = await evaluateTrace({ suiteName: "empty", createdAt: "2026-01-01T00:00:00Z", meta: { skippedModels: [{ provider: "claude", model: "sonnet", reason: "offline" }] }, trials: [] }, [coreMetrics]);
  const emptyVerdict = buildVerdict(emptyEval);
  assert.equal(emptyVerdict.status, "FAIL");
  assert.equal(emptyVerdict.exitCode, 1);
  const emptyMd = renderSummaryMarkdown(emptyEval, emptyVerdict);
  assert.match(emptyMd, /No trials executed/);

  // 3. Multi-case restraintRate is NOT diluted by cases with 0 skip turns (null excluded from avg)
  const fakeTrace = {
    suiteName: "restraint-check",
    createdAt: "2026-01-01T00:00:00Z",
    meta: { repeat: 1 },
    trials: [
      {
        arm: "a", caseId: "C1-skip-fail", tier: "regression", modelKey: "claude/sonnet", repeatIndex: 0,
        startedAtMs: 0, completedAtMs: 1000, aborted: false, initialSnapshot: { renderedMarkdown: "" }, allSessions: [],
        steps: [{
          index: 0, kind: "message", expect: { report: "skip" }, settled: true,
          before: { docRev: 0, renderedMarkdown: "" }, after: { docRev: 1, renderedMarkdown: "# Bad" },
          items: [
            { kind: "tool_call", payload: { callId: "c1", name: "mcp__perga__report_commit" } },
            { kind: "tool_result", payload: { callId: "c1", isError: false, output: "{}" } },
          ],
        }],
      },
      {
        arm: "a", caseId: "C2-write-only", tier: "regression", modelKey: "claude/sonnet", repeatIndex: 0,
        startedAtMs: 0, completedAtMs: 1000, aborted: false, initialSnapshot: { renderedMarkdown: "" }, allSessions: [],
        steps: [{
          index: 0, kind: "message", expect: { report: "write" }, settled: true,
          before: { docRev: 0, renderedMarkdown: "" }, after: { docRev: 1, renderedMarkdown: "# Good" },
          items: [
            { kind: "tool_call", payload: { callId: "c2", name: "mcp__perga__report_read" } },
            { kind: "tool_result", payload: { callId: "c2", isError: false, output: "{}" } },
            { kind: "tool_call", payload: { callId: "c3", name: "mcp__perga__report_commit" } },
            { kind: "tool_result", payload: { callId: "c3", isError: false, output: "{}" } },
          ],
        }],
      },
    ],
  };
  const evalRes = await evaluateTrace(fakeTrace, [coreMetrics]);
  const verdict = buildVerdict(evalRes);
  assert.equal(evalRes.trials[1].metrics.restraintRate, null);
  assert.equal(evalRes.trials[1].metrics.cacheHitPct, null);
  assert.equal(evalRes.trials[1].metrics.reportReadCalls, 1);
  assert.equal(evalRes.trials[1].metrics.pergaWriteCalls, 1);
  assert.equal(verdict.byArm.a.metrics.restraintRate, 0);
  assert.equal(verdict.byArm.a.metrics.reportWriteRate, 100);
  assert.equal(verdict.byArm.a.metrics.cacheHitPct, null);

  // 4. Bad hostBin rejects cleanly on spawn ENOENT and removes temp dataDir
  const badDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "perga-eval-enoent-"));
  await assert.rejects(
    () => startArmHost("bad", { hostBin: "/nonexistent/perga-host-binary-xyz", dataDir: badDataDir }),
    /failed to spawn/i,
  );
  assert.equal(fs.existsSync(badDataDir), false);

  // 5. Missing built Perga.Host throws an actionable build error instead of dotnet run fallback
  const emptyRepo = fs.mkdtempSync(path.join(os.tmpdir(), "perga-eval-empty-repo-"));
  try {
    assert.throws(() => resolveHostCommand(emptyRepo), /dotnet build/i);
  } finally {
    fs.rmSync(emptyRepo, { recursive: true, force: true });
  }

  // 6. Malformed --env-a without '=' fails fast in CLI
  assert.throws(
    () => execFileSync(process.execPath, [CLI_PATH, "run", "dummy.json", "--env-a", "MISSING_EQUALS"], { stdio: "pipe" }),
    /KEY=VALUE/,
  );

  // 7. Pre-turn setup exception is isolated per trial and surfaces in findings
  const server = await createMockPergaServer({
    armName: "setup-iso",
    behavior: () => ({
      chatText: "OK",
      newReport: "# Report\nOK",
      toolCalls: [{ name: "mcp_perga_report_commit", isError: false }],
      usage: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 100 },
    }),
  });
  try {
    const trace = await runSuite({
      suite: {
        name: "setup-isolation",
        cases: [
          { id: "C-setup-fail", turns: [{ kind: "message", prompt: "hi", expect: { report: "write" } }] },
          { id: "C-setup-ok", turns: [{ kind: "message", prompt: "hi", expect: { report: "write" } }] },
        ],
      },
      arms: { a: { url: server.url } },
      models: [{ provider: "codex", model: "gpt-6.2-sol" }],
      repeat: 1,
      concurrency: 1,
      hooks: [{
        beforeTrial({ evalCase }) {
          if (evalCase.id === "C-setup-fail") throw new Error("boom in setup");
        },
      }],
    });
    const isoEval = await evaluateTrace(trace, [coreMetrics]);
    const failedTrial = isoEval.trials.find((t) => t.caseId === "C-setup-fail");
    const okTrial = isoEval.trials.find((t) => t.caseId === "C-setup-ok");
    assert.equal(failedTrial.pass, false);
    assert.equal(failedTrial.metrics.cacheHitPct, null);
    assert.ok(failedTrial.findings.some((f) => /Trial setup failed: boom in setup/.test(f.message)));
    assert.equal(okTrial.pass, true);
    assert.equal(okTrial.metrics.cacheHitPct, 50);
  } finally {
    await server.close();
  }
});

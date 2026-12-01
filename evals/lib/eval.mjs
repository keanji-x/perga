import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Compute per-turn token deltas cleanly across OAR-bridged providers.
 * OAR's buildUsagePayload() reports session-cumulative `session.usage().value.total`
 * for all providers (Codex, Claude, ACP) and resets on process restart or compaction.
 */
export function computeTurnTokenDeltas(turns) {
  let prev = null;
  return (turns ?? []).map((t) => {
    const u = t?.usage;
    if (!u) return { turnId: t?.id, input: 0, cached: 0, uncached: 0, output: 0 };
    const rawIn = Number(u.inputTokens ?? 0);
    const rawCached = Number(u.cachedInputTokens ?? 0);
    const rawOut = Number(u.outputTokens ?? 0);
    const epoch = t?.epoch;

    const epochChanged = prev && prev.epoch !== undefined && epoch !== undefined && epoch !== prev.epoch;
    let dIn = rawIn;
    let dCached = rawCached;
    let dOut = rawOut;
    if (prev && !epochChanged && rawIn >= prev.rawIn && rawCached >= prev.rawCached && rawOut >= prev.rawOut) {
      dIn = rawIn - prev.rawIn;
      dCached = rawCached - prev.rawCached;
      dOut = rawOut - prev.rawOut;
    }
    prev = { rawIn, rawCached, rawOut, epoch };
    return {
      turnId: t.id,
      input: Math.max(0, dIn),
      cached: Math.max(0, dCached),
      uncached: Math.max(0, dIn - dCached),
      output: Math.max(0, dOut),
    };
  });
}

function isSoftToolError(output) {
  if (typeof output !== "string") return false;
  const trimmed = output.trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    return JSON.parse(trimmed)?.ok === false;
  } catch {
    return false;
  }
}

export function normalizeToolName(name = "") {
  return String(name).replace(/^(?:mcp[_:./]+)?(?:perga[_:./]+)+/, "");
}

/** Pair tool_call and tool_result items by callId in execution order. */
export function extractToolCalls(items = []) {
  const resultsById = new Map();
  for (const it of items) {
    if (it.kind === "tool_result" && it.payload?.callId) {
      resultsById.set(it.payload.callId, it.payload);
    }
  }
  const calls = [];
  for (const it of items) {
    if (it.kind !== "tool_call") continue;
    const callId = it.payload?.callId ?? "";
    const res = resultsById.get(callId);
    const output = String(res?.output ?? "");
    const softError = !res?.isError && isSoftToolError(output);
    calls.push({
      callId,
      name: it.payload?.name ?? "unknown",
      args: it.payload?.args ?? null,
      isError: Boolean(res?.isError) || softError,
      softError,
      output,
      createdAtMs: it.createdAtMs ?? 0,
    });
  }
  return calls;
}

/** Compact one-line trace like: read_file×2 → report_read → report_commit(ERR) → report_commit(OK). */
export function formatToolTrace(calls = []) {
  if (calls.length === 0) return "(no tool calls)";
  const tokens = [];
  for (const c of calls) {
    const shortName = normalizeToolName(c.name);
    const label = c.isError ? `${shortName}(ERR)` : shortName;
    const last = tokens[tokens.length - 1];
    if (last && last.label === label && !c.isError) {
      last.count++;
    } else {
      tokens.push({ label, count: 1 });
    }
  }
  return tokens.map((t) => (t.count > 1 ? `${t.label}×${t.count}` : t.label)).join(" → ");
}

/** Minimal zero-dependency LCS line-level unified diff for 30s human review slices. */
export function unifiedDiff(beforeText = "", afterText = "", maxLines = 60) {
  const a = beforeText ? beforeText.split("\n") : [];
  const b = afterText ? afterText.split("\n") : [];
  const m = a.length;
  const n = b.length;

  // Guard huge docs with simple prefix/suffix trim
  let start = 0;
  while (start < m && start < n && a[start] === b[start]) start++;
  let endA = m - 1;
  let endB = n - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA--; endB--; }

  const sa = a.slice(start, endA + 1);
  const sb = b.slice(start, endB + 1);
  const ops = [];

  if (sa.length * sb.length <= 40_000) {
    const dp = Array.from({ length: sa.length + 1 }, () => new Int32Array(sb.length + 1));
    for (let i = sa.length - 1; i >= 0; i--) {
      for (let j = sb.length - 1; j >= 0; j--) {
        dp[i][j] = sa[i] === sb[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < sa.length && j < sb.length) {
      if (sa[i] === sb[j]) { ops.push(`  ${sa[i]}`); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(`- ${sa[i]}`); i++; }
      else { ops.push(`+ ${sb[j]}`); j++; }
    }
    while (i < sa.length) ops.push(`- ${sa[i++]}`);
    while (j < sb.length) ops.push(`+ ${sb[j++]}`);
  } else {
    for (const line of sa) ops.push(`- ${line}`);
    for (const line of sb) ops.push(`+ ${line}`);
  }

  let linesAdded = 0;
  let linesRemoved = 0;
  const changed = [];
  for (const op of ops) {
    if (op.startsWith("+ ")) { linesAdded++; changed.push(op); }
    else if (op.startsWith("- ")) { linesRemoved++; changed.push(op); }
  }
  const truncated = changed.length > maxLines;
  return {
    linesAdded,
    linesRemoved,
    hunkText: (truncated ? [...changed.slice(0, maxLines), `... (${changed.length - maxLines} more diff lines)`] : changed).join("\n"),
  };
}

/** Shared helper bundle passed into every evaluator's ctx.helpers. */
export const evalHelpers = {
  computeTurnTokenDeltas,
  extractToolCalls,
  formatToolTrace,
  normalizeToolName,
  unifiedDiff,
};

/** Load an evaluator module from a file path (default export or named export `evaluator`). */
export async function loadEvaluator(filePath) {
  const abs = path.resolve(filePath);
  const mod = await import(pathToFileURL(abs).href);
  const ev = mod.default ?? mod.evaluator ?? mod;
  if (!ev || typeof ev.evaluate !== "function") {
    throw new Error(`Evaluator at ${abs} must export { id, evaluate(trial, ctx) }`);
  }
  return { id: ev.id ?? path.basename(abs, path.extname(abs)), evaluate: ev.evaluate };
}

/**
 * Run all registered evaluators (sync or async) against every trial in trace.json.
 * Returns per-trial merged metrics, findings, and pass status.
 */
export async function evaluateTrace(trace, evaluators = []) {
  const baselineIndex = new Map();
  for (const t of trace.trials ?? []) {
    if (t.arm === "a") {
      baselineIndex.set(`${t.caseId}::${t.modelKey}::${t.repeatIndex}`, t);
    }
  }

  const trialResults = [];
  for (const trial of trace.trials ?? []) {
    const key = `${trial.caseId}::${trial.modelKey}::${trial.repeatIndex}`;
    const baselineTrial = trial.arm === "a" ? null : (baselineIndex.get(key) ?? null);
    const metrics = {};
    const findings = [];
    let pass = !trial.aborted;

    for (const ev of evaluators) {
      const out = await ev.evaluate(trial, { baselineTrial, trace, helpers: evalHelpers });
      if (out?.metrics) {
        for (const [k, v] of Object.entries(out.metrics)) {
          metrics[k] = v;
        }
      }
      if (Array.isArray(out?.findings)) {
        for (const f of out.findings) findings.push({ evaluator: ev.id, ...f });
      }
      if (out?.pass === false) pass = false;
    }

    trialResults.push({
      arm: trial.arm,
      caseId: trial.caseId,
      caseTitle: trial.caseTitle,
      tier: trial.tier,
      modelKey: trial.modelKey,
      repeatIndex: trial.repeatIndex,
      pass,
      metrics,
      findings,
      trial,
    });
  }

  return {
    suiteName: trace.suiteName,
    createdAt: trace.createdAt,
    evaluatorIds: evaluators.map((e) => e.id),
    meta: trace.meta,
    trials: trialResults,
  };
}

/**
 * Starter v1 Evaluator: core-metrics
 * Focuses on robust, non-brittle objective telemetry:
 *  - Gate 0: turn settlement, zero pending-interaction blocks, report write/skip compliance
 *  - Report discipline: chatChars, reportChars, write/skip hit rate
 *  - Execution friction: report_read calls, Perga MCP tool errors, total tool calls
 *  - Full-Track Token economy (Lead + Workers, with ACP cumulative-delta support)
 */
const PERGA_WRITE_TOOLS = new Set(["report_commit", "data_patch", "flow_commit", "track_set"]);

export default {
  id: "core-metrics",

  evaluate(trial, { helpers }) {
    const findings = [];
    let pass = !trial.aborted;
    if (trial.aborted && trial.error && !(trial.steps?.length)) {
      findings.push({ severity: "error", turnIndex: 0, message: `Trial setup failed: ${String(trial.error).slice(0, 140)}` });
    }

    let chatChars = 0;
    let shouldWriteTurns = 0;
    let writtenTurns = 0;
    let shouldSkipTurns = 0;
    let skippedTurns = 0;
    let reportReadCalls = 0;
    let pergaWriteCalls = 0;
    let pergaWriteErrors = 0;
    let totalToolCalls = 0;

    for (const step of trial.steps ?? []) {
      if (step.kind === "compact" && !step.settled) {
        pass = false;
        findings.push({ severity: "error", turnIndex: step.index, message: `Compact failed to settle (${step.settleReason})` });
        continue;
      }
      if (step.kind !== "message") continue;

      if (!step.settled || (step.pendingInteractions?.length ?? 0) > 0) {
        pass = false;
        findings.push({ severity: "error", turnIndex: step.index, message: `Turn blocked or unsettled (${step.settleReason})` });
      }
      if (step.leadTurn?.status && step.leadTurn.status !== "completed") {
        pass = false;
        const errDetail = step.leadTurn.errorText ? `: ${String(step.leadTurn.errorText).slice(0, 140)}` : "";
        findings.push({ severity: "error", turnIndex: step.index, message: `Turn ended with status=${step.leadTurn.status}${errDetail}` });
      }

      const stepChat = (step.items ?? [])
        .filter((it) => it.kind === "assistant_text")
        .map((it) => it.payload?.text ?? "")
        .join("");
      chatChars += stepChat.length;

      const docAdvanced = (step.after?.docRev ?? 0) > (step.before?.docRev ?? 0);
      const expectReport = step.expect?.report;
      if (expectReport === "write" || expectReport === "update") {
        shouldWriteTurns++;
        if (docAdvanced) writtenTurns++;
        else {
          pass = false;
          findings.push({ severity: "error", turnIndex: step.index, message: `Expected Report ${expectReport}, but docRev stayed at ${step.before?.docRev ?? 0}` });
        }
      } else if (expectReport === "skip") {
        shouldSkipTurns++;
        if (!docAdvanced) skippedTurns++;
        else {
          pass = false;
          findings.push({ severity: "warn", turnIndex: step.index, message: `Expected Report skip (restraint), but docRev advanced ${step.before?.docRev ?? 0} → ${step.after?.docRev ?? 0}` });
        }
      }

      const calls = helpers.extractToolCalls(step.items ?? []);
      totalToolCalls += calls.length;
      for (const c of calls) {
        const short = helpers.normalizeToolName(c.name);
        if (short === "report_read") reportReadCalls++;
        if (PERGA_WRITE_TOOLS.has(short)) {
          pergaWriteCalls++;
          if (c.isError) {
            pergaWriteErrors++;
            findings.push({ severity: "warn", turnIndex: step.index, message: `${short} failed: ${c.output.replace(/\s+/g, " ").slice(0, 120)}` });
          }
        }
      }
    }

    // Full-Track token accounting across Lead + all Worker/Subagent sessions
    let inputTokens = 0;
    let cachedInputTokens = 0;
    let uncachedInputTokens = 0;
    let outputTokens = 0;
    for (const s of trial.allSessions ?? []) {
      const deltas = helpers.computeTurnTokenDeltas(s.turns ?? []);
      for (const d of deltas) {
        inputTokens += d.input;
        cachedInputTokens += d.cached;
        uncachedInputTokens += d.uncached;
        outputTokens += d.output;
      }
    }

    const finalSnap = trial.steps?.length ? trial.steps[trial.steps.length - 1].after : trial.initialSnapshot;
    const reportChars = (finalSnap?.renderedMarkdown ?? "").length;
    const cacheHitPct = inputTokens > 0 ? (cachedInputTokens / inputTokens) * 100 : null;
    const durationSec = ((trial.completedAtMs ?? 0) - (trial.startedAtMs ?? 0)) / 1000;

    return {
      pass,
      metrics: {
        reportWriteRate: shouldWriteTurns > 0 ? (writtenTurns / shouldWriteTurns) * 100 : null,
        restraintRate: shouldSkipTurns > 0 ? (skippedTurns / shouldSkipTurns) * 100 : null,
        chatChars,
        reportChars,
        reportReadCalls,
        pergaWriteCalls,
        pergaWriteErrors,
        totalToolCalls,
        uncachedInputTokens,
        cacheHitPct,
        outputTokens,
        durationSec,
      },
      findings,
    };
  },
};

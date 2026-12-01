import fs from "node:fs";
import path from "node:path";
import { extractToolCalls, formatToolTrace, unifiedDiff } from "./eval.mjs";

function avg(nums) {
  const valid = nums.filter((n) => typeof n === "number" && Number.isFinite(n));
  if (valid.length === 0) return null;
  return valid.reduce((a, b) => a + b, 0) / valid.length;
}

function fmtNum(v) {
  if (v === null || v === undefined) return "—";
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (!Number.isFinite(v)) return "—";
  if (Math.abs(v) >= 1000) return Math.round(v).toLocaleString("en-US");
  if (Number.isInteger(v)) return String(v);
  return v.toFixed(2);
}

function fmtDelta(a, b) {
  if (typeof a !== "number" || typeof b !== "number" || !Number.isFinite(a) || !Number.isFinite(b)) return "—";
  const d = b - a;
  const sign = d > 0 ? "+" : "";
  if (Math.abs(a) > 0.0001) {
    const pct = ((d / Math.abs(a)) * 100).toFixed(1);
    return `${sign}${fmtNum(d)} (${sign}${pct}%)`;
  }
  return `${sign}${fmtNum(d)}`;
}

function computePassHatK(trials) {
  const byGroup = new Map();
  for (const t of trials) {
    const k = `${t.caseId}::${t.modelKey}`;
    if (!byGroup.has(k)) byGroup.set(k, []);
    byGroup.get(k).push(t.pass);
  }
  if (byGroup.size === 0) return null;
  let allPassed = 0;
  for (const list of byGroup.values()) {
    if (list.every(Boolean)) allPassed++;
  }
  return allPassed / byGroup.size;
}

function aggregateArm(trials) {
  const metricKeys = new Set();
  for (const t of trials) {
    for (const k of Object.keys(t.metrics ?? {})) metricKeys.add(k);
  }
  const metrics = {};
  for (const k of metricKeys) {
    const vals = trials.map((t) => t.metrics?.[k]).filter((v) => v !== undefined && v !== null);
    if (vals.every((v) => typeof v === "number")) metrics[k] = avg(vals);
    else if (vals.every((v) => typeof v === "boolean")) metrics[k] = avg(vals.map((v) => (v ? 1 : 0)));
  }
  const passCount = trials.filter((t) => t.pass).length;
  return {
    trialCount: trials.length,
    passCount,
    passRate: trials.length > 0 ? passCount / trials.length : 0,
    passHatK: computePassHatK(trials),
    metrics,
  };
}

/** Build structured verdict object (machine-readable verdict.json). */
export function buildVerdict(evalResult) {
  const arms = [...new Set(evalResult.trials.map((t) => t.arm))];
  const models = [...new Set(evalResult.trials.map((t) => t.modelKey))];
  const byArm = {};
  for (const arm of arms) {
    byArm[arm] = aggregateArm(evalResult.trials.filter((t) => t.arm === arm));
  }

  const byModel = {};
  for (const m of models) {
    byModel[m] = {};
    for (const arm of arms) {
      byModel[m][arm] = aggregateArm(evalResult.trials.filter((t) => t.arm === arm && t.modelKey === m));
    }
  }

  // Decide overall verdict
  let status = "PASS";
  const reasons = [];
  if (evalResult.trials.length === 0) {
    status = "FAIL";
    reasons.push("No trials executed (all models skipped or empty trace)");
  } else if (arms.includes("a") && arms.includes("b")) {
    const aReg = evalResult.trials.filter((t) => t.arm === "a" && t.tier === "regression");
    const bReg = evalResult.trials.filter((t) => t.arm === "b" && t.tier === "regression");
    const aRegRate = aReg.length ? aReg.filter((t) => t.pass).length / aReg.length : 1;
    const bRegRate = bReg.length ? bReg.filter((t) => t.pass).length / bReg.length : 1;
    if (bRegRate < aRegRate) {
      status = "FAIL";
      reasons.push(`Regression pass rate dropped (${(aRegRate * 100).toFixed(0)}% → ${(bRegRate * 100).toFixed(0)}%)`);
    } else if (byArm.b.trialCount > 0 && byArm.b.passCount === 0) {
      status = "FAIL";
      reasons.push(`All treatment trials failed (0/${byArm.b.trialCount})`);
    } else if (byArm.b.passRate < byArm.a.passRate) {
      status = "FAIL";
      reasons.push(`Overall pass rate dropped (${(byArm.a.passRate * 100).toFixed(0)}% → ${(byArm.b.passRate * 100).toFixed(0)}%)`);
    } else {
      for (const m of models) {
        if ((byModel[m].b?.passRate ?? 0) < (byModel[m].a?.passRate ?? 0)) {
          status = "CAUTION";
          reasons.push(`Model ${m} regressed (${((byModel[m].a?.passRate ?? 0) * 100).toFixed(0)}% → ${((byModel[m].b?.passRate ?? 0) * 100).toFixed(0)}%)`);
        }
      }
      if (status === "PASS" && (byArm.b.passHatK ?? 1) < (byArm.a.passHatK ?? 1)) {
        status = "CAUTION";
        reasons.push(`pass^k consistency decreased (${((byArm.a.passHatK ?? 0) * 100).toFixed(0)}% → ${((byArm.b.passHatK ?? 0) * 100).toFixed(0)}%)`);
      }
      if (status === "PASS" && byArm.b.passRate < 1) {
        status = "CAUTION";
        reasons.push(`Some trials still failing on both arms (${byArm.b.passCount}/${byArm.b.trialCount})`);
      }
    }
  } else if (arms.length === 1) {
    const sole = byArm[arms[0]];
    if (sole.passRate < 1) {
      status = sole.passRate === 0 ? "FAIL" : "CAUTION";
      reasons.push(`Single-arm pass rate ${(sole.passRate * 100).toFixed(0)}% (${sole.passCount}/${sole.trialCount})`);
    }
  }

  const exitCode = status === "PASS" ? 0 : status === "CAUTION" ? 2 : 1;
  return {
    schemaVersion: 1,
    suiteName: evalResult.suiteName,
    createdAt: evalResult.createdAt,
    evaluators: evalResult.evaluatorIds,
    status,
    exitCode,
    reasons,
    arms,
    models,
    skippedModels: evalResult.meta?.skippedModels ?? [],
    byArm,
    byModel,
  };
}

/** Render human-readable summary.md with 30-second exception slices. */
export function renderSummaryMarkdown(evalResult, verdict) {
  const lines = [];
  const isPaired = verdict.arms.includes("a") && verdict.arms.includes("b");
  lines.push(`# Eval Summary: ${verdict.suiteName}`);
  lines.push("");
  lines.push(`> **Verdict**: \`${verdict.status}\` · **Evaluators**: \`${verdict.evaluators.join(", ")}\` · **Models**: ${verdict.models.join(", ") || "none"}`);
  if (verdict.reasons.length > 0) {
    lines.push(`> **Notes**: ${verdict.reasons.join("; ")}`);
  }
  if (verdict.skippedModels.length > 0) {
    lines.push(`> **Skipped**: ${verdict.skippedModels.map((s) => `${s.provider}/${s.model} (${s.reason})`).join(", ")}`);
  }
  lines.push("");

  // Metric overview table
  lines.push("## Overall Metrics");
  lines.push("");
  const metricKeys = [...new Set(verdict.arms.flatMap((a) => Object.keys(verdict.byArm[a]?.metrics ?? {})))];
  if (isPaired) {
    lines.push("| Metric | Arm A (Baseline) | Arm B (Treatment) | Delta |");
    lines.push("|---|---:|---:|---:|");
    lines.push(`| **Pass Rate** | ${(verdict.byArm.a.passRate * 100).toFixed(1)}% (${verdict.byArm.a.passCount}/${verdict.byArm.a.trialCount}) | ${(verdict.byArm.b.passRate * 100).toFixed(1)}% (${verdict.byArm.b.passCount}/${verdict.byArm.b.trialCount}) | ${fmtDelta(verdict.byArm.a.passRate * 100, verdict.byArm.b.passRate * 100)} pp |`);
    if ((evalResult.meta?.repeat ?? 1) > 1) {
      lines.push(`| **pass^${evalResult.meta.repeat}** | ${((verdict.byArm.a.passHatK ?? 0) * 100).toFixed(1)}% | ${((verdict.byArm.b.passHatK ?? 0) * 100).toFixed(1)}% | ${fmtDelta((verdict.byArm.a.passHatK ?? 0) * 100, (verdict.byArm.b.passHatK ?? 0) * 100)} pp |`);
    }
    for (const k of metricKeys) {
      const va = verdict.byArm.a.metrics[k];
      const vb = verdict.byArm.b.metrics[k];
      lines.push(`| \`${k}\` | ${fmtNum(va)} | ${fmtNum(vb)} | ${fmtDelta(va, vb)} |`);
    }
  } else if (verdict.arms.length > 0) {
    const soleArm = verdict.arms[0];
    lines.push(`| Metric | Arm ${soleArm.toUpperCase()} |`);
    lines.push("|---|---:|");
    lines.push(`| **Pass Rate** | ${(verdict.byArm[soleArm].passRate * 100).toFixed(1)}% (${verdict.byArm[soleArm].passCount}/${verdict.byArm[soleArm].trialCount}) |`);
    for (const k of metricKeys) {
      lines.push(`| \`${k}\` | ${fmtNum(verdict.byArm[soleArm].metrics[k])} |`);
    }
  } else {
    lines.push("_No trials executed._");
  }
  lines.push("");

  // Per-model breakdown
  if (verdict.models.length > 0) {
    lines.push("## Per-Model Breakdown");
    lines.push("");
    if (isPaired) {
      lines.push("| Model | Arm A Pass | Arm B Pass | Uncached In (A → B) | Chat Chars (A → B) |");
      lines.push("|---|---:|---:|---:|---:|");
      for (const m of verdict.models) {
        const ma = verdict.byModel[m].a;
        const mb = verdict.byModel[m].b;
        lines.push(`| \`${m}\` | ${(ma.passRate * 100).toFixed(0)}% | ${(mb.passRate * 100).toFixed(0)}% | ${fmtNum(ma.metrics.uncachedInputTokens)} → ${fmtNum(mb.metrics.uncachedInputTokens)} | ${fmtNum(ma.metrics.chatChars)} → ${fmtNum(mb.metrics.chatChars)} |`);
      }
    } else {
      const soleArm = verdict.arms[0];
      lines.push("| Model | Pass | Uncached In | Chat Chars |");
      lines.push("|---|---:|---:|---:|");
      for (const m of verdict.models) {
        const ms = verdict.byModel[m][soleArm];
        lines.push(`| \`${m}\` | ${(ms.passRate * 100).toFixed(0)}% | ${fmtNum(ms.metrics.uncachedInputTokens)} | ${fmtNum(ms.metrics.chatChars)} |`);
      }
    }
    lines.push("");
  }

  // 30-second review slices (only exceptions, warnings, or highlighted turns)
  const interesting = evalResult.trials.filter(
    (t) => !t.pass || t.findings.length > 0 || (t.trial.steps ?? []).some((s) => s.highlight),
  );
  if (interesting.length > 0) {
    lines.push("## 30-Second Review Slices (Exceptions & Highlights)");
    lines.push("");
    for (const t of interesting) {
      lines.push(`### [${t.arm.toUpperCase()}] ${t.caseId} · \`${t.modelKey}\` (repeat #${t.repeatIndex + 1}) — ${t.pass ? "PASS" : "FAIL"}`);
      for (const f of t.findings) {
        lines.push(`- **[${String(f.severity ?? "info").toUpperCase()}]** (${f.evaluator}) ${f.message}`);
      }
      for (const step of t.trial.steps ?? []) {
        if (step.kind !== "message") continue;
        const calls = extractToolCalls(step.items ?? []);
        const diff = unifiedDiff(step.before?.renderedMarkdown ?? "", step.after?.renderedMarkdown ?? "", 30);
        const chatText = (step.items ?? []).filter((it) => it.kind === "assistant_text").map((it) => it.payload?.text ?? "").join("");
        lines.push(`- **Turn ${step.index + 1}** (\`docRev ${step.before?.docRev ?? 0} → ${step.after?.docRev ?? 0}\`, chat=${chatText.length} chars, diff=+${diff.linesAdded}/-${diff.linesRemoved})`);
        lines.push(`  - Trace: \`${formatToolTrace(calls)}\``);
        if (diff.hunkText) {
          lines.push("  ```diff");
          lines.push(...diff.hunkText.split("\n").map((l) => `  ${l}`));
          lines.push("  ```");
        }
      }
      lines.push("");
    }
  }

  return lines.join("\n");
}

export function writeReportArtifacts(outDir, { trace, verdict, summaryMd }) {
  fs.mkdirSync(outDir, { recursive: true });
  if (trace) fs.writeFileSync(path.join(outDir, "trace.json"), JSON.stringify(trace, null, 2), "utf8");
  fs.writeFileSync(path.join(outDir, "verdict.json"), JSON.stringify(verdict, null, 2), "utf8");
  fs.writeFileSync(path.join(outDir, "summary.md"), summaryMd, "utf8");
}

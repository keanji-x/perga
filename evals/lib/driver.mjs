import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PergaClient } from "./client.mjs";

const HOOK_NAMES = ["beforeRun", "beforeTrial", "afterTurn", "afterTrial", "afterReport"];

export async function runHooks(hooksList, name, ctx) {
  if (!HOOK_NAMES.includes(name)) throw new Error(`Unknown hook: ${name}`);
  for (const h of hooksList ?? []) {
    if (typeof h?.[name] === "function") {
      await h[name](ctx);
    }
  }
}

function writeFixtures(rootDir, files = {}) {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content, null, 2), "utf8");
  }
}

async function captureTrackSnapshot(client, trackId) {
  const [trackSnap, report, flow, sessionsList] = await Promise.all([
    client.getTrack(trackId),
    client.getReport(trackId),
    client.getFlow(trackId).catch(() => null),
    client.listSessions(trackId).catch(() => []),
  ]);
  const track = trackSnap?.track ?? trackSnap;
  return {
    capturedAtMs: Date.now(),
    title: track?.title ?? "",
    templateId: track?.templateId ?? null,
    docRev: report?.docRev ?? 0,
    summary: report?.summary ?? "",
    renderedMarkdown: report?.renderedMarkdown ?? "",
    blocks: report?.blocks ?? report?.outlineBlocks ?? [],
    dataRev: track?.dataRev ?? 0,
    data: track?.data ?? {},
    flowRev: flow?.flowRev ?? flow?.projection?.rev ?? flow?.rev ?? track?.flowRev ?? 0,
    flow,
    sessionIds: (sessionsList ?? []).map((s) => s?.session?.id ?? s?.id).filter(Boolean),
  };
}

function normalizePrompt(prompt) {
  return Array.isArray(prompt) ? prompt.join("\n") : String(prompt ?? "");
}

/**
 * Execute a single (arm, case, model, repeat) trial against a live Perga Host
 * and return an immutable trial trace record.
 */
async function executeTrial({ arm, client, areaId, evalCase, modelSpec, repeatIndex, defaults, hooks, tempRoot }) {
  const startedAtMs = Date.now();
  const fixtureDir = path.join(tempRoot, `ws-${arm}-${evalCase.id}-${repeatIndex}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(fixtureDir, { recursive: true });
  writeFixtures(fixtureDir, evalCase.setup?.workspaceFixtures ?? evalCase.workspaceFixtures ?? {});

  const trialCtx = { arm, client, areaId, evalCase, modelSpec, repeatIndex, fixtureDir, metadata: {} };
  const steps = [];
  const timeoutMs = (evalCase.turnTimeoutSec ?? defaults.turnTimeoutSec ?? 300) * 1000;
  let trackId = null;
  let leadSessionId = null;
  let initialSnapshot = null;
  let aborted = false;
  let trialError = null;

  try {
    await runHooks(hooks, "beforeTrial", trialCtx);

    const createReq = {
      areaId,
      title: evalCase.setup?.initialTitle ?? evalCase.title ?? evalCase.id,
      cwd: fixtureDir,
      workspaceDriver: "direct",
      provider: modelSpec.provider,
      model: modelSpec.model,
    };
    if (evalCase.setup?.template?.id) {
      createReq.templateId = evalCase.setup.template.id;
      if (evalCase.setup.template.inputs) createReq.templateInputs = evalCase.setup.template.inputs;
    } else if (typeof evalCase.template === "string") {
      createReq.templateId = evalCase.template;
    }
    const permissionMode = evalCase.permissionMode ?? defaults.permissionMode;
    if (permissionMode) createReq.permissionMode = permissionMode;
    if (modelSpec.reasoningEffort) createReq.reasoningEffort = modelSpec.reasoningEffort;

    const created = await client.createTrack(createReq);
    const track = created?.track ?? created;
    trackId = track.id;
    leadSessionId = track.leadSessionId;

    if (evalCase.setup?.initialData) {
      await client.patchTrackData(trackId, { patch: evalCase.setup.initialData });
    }
    if (evalCase.setup?.initialFlow) {
      await client.commitFlow(trackId, { content: JSON.stringify(evalCase.setup.initialFlow) });
    }

    initialSnapshot = await captureTrackSnapshot(client, trackId);
  } catch (err) {
    aborted = true;
    trialError = err?.message || String(err);
  }

  for (let i = 0; !aborted && i < (evalCase.turns ?? []).length; i++) {
    const turnDef = evalCase.turns[i];
    const stepStartMs = Date.now();
    const before = i === 0 ? initialSnapshot : steps[i - 1].after;

    try {
      if (turnDef.kind === "edit_workspace") {
        writeFixtures(fixtureDir, turnDef.files ?? {});
        const after = await captureTrackSnapshot(client, trackId);
        const stepRecord = { index: i, kind: "edit_workspace", files: Object.keys(turnDef.files ?? {}), startedAtMs: stepStartMs, completedAtMs: Date.now(), before, after, settled: true };
        steps.push(stepRecord);
        await runHooks(hooks, "afterTurn", { ...trialCtx, trackId, leadSessionId, step: stepRecord });
        continue;
      }

      if (turnDef.kind === "compact") {
        const preHist = await client.getSessionItems(leadSessionId, { limit: 1, waitMs: 0 });
        const prevEpoch = preHist.session?.epoch ?? 1;
        const compacted = await client.controlSession(leadSessionId, { action: "compact", expectedEpoch: prevEpoch });
        const expectedMinEpoch = compacted?.epoch ?? prevEpoch;
        const waitRes = await client.waitForSessionIdle(leadSessionId, { timeoutMs, minEpoch: expectedMinEpoch });
        const after = await captureTrackSnapshot(client, trackId);
        const stepRecord = {
          index: i,
          kind: "compact",
          prevEpoch,
          nextEpoch: waitRes.page?.session?.epoch ?? prevEpoch,
          settled: waitRes.settled,
          settleReason: waitRes.reason,
          startedAtMs: stepStartMs,
          completedAtMs: Date.now(),
          before,
          after,
        };
        steps.push(stepRecord);
        await runHooks(hooks, "afterTurn", { ...trialCtx, trackId, leadSessionId, step: stepRecord });
        if (!waitRes.settled) { aborted = true; break; }
        continue;
      }

      // Default: kind === "message"
      const prompt = normalizePrompt(turnDef.prompt);
      const receipt = await client.sendMessage(leadSessionId, { content: prompt });
      const waitRes = await client.waitForSessionIdle(leadSessionId, { timeoutMs });
      let flowSettle = null;
      if (waitRes.settled && (turnDef.waitForFlow || evalCase.waitForFlow)) {
        flowSettle = await client.waitForFlowSettled(trackId, leadSessionId, { timeoutMs });
      }
      const hist = await client.fetchAllSessionHistory(leadSessionId);
      const turnId = receipt?.turnId ?? hist.turns[hist.turns.length - 1]?.id ?? null;
      const leadTurn = hist.turns.find((t) => t.id === turnId) ?? hist.turns[hist.turns.length - 1] ?? null;
      const turnItems = turnId ? hist.items.filter((it) => it.turnId === turnId) : [];
      const after = await captureTrackSnapshot(client, trackId);

      const stepRecord = {
        index: i,
        kind: "message",
        intent: turnDef.intent ?? null,
        highlight: Boolean(turnDef.highlight),
        prompt,
        expect: turnDef.expect ?? null,
        turnId: leadTurn?.id ?? turnId,
        settled: waitRes.settled && (flowSettle ? flowSettle.settled : true),
        settleReason: !waitRes.settled ? waitRes.reason : flowSettle && !flowSettle.settled ? flowSettle.reason : "idle",
        pendingInteractions: waitRes.pendingInteractions ?? hist.pendingInteractions ?? [],
        mcpHealth: hist.mcpHealth,
        leadTurn,
        items: turnItems,
        startedAtMs: stepStartMs,
        completedAtMs: Date.now(),
        before,
        after,
      };
      steps.push(stepRecord);
      await runHooks(hooks, "afterTurn", { ...trialCtx, trackId, leadSessionId, step: stepRecord });
      if (!stepRecord.settled) { aborted = true; break; }
    } catch (err) {
      const after = await captureTrackSnapshot(client, trackId).catch(() => before);
      trialError = err?.message || String(err);
      const stepRecord = {
        index: i,
        kind: turnDef.kind ?? "message",
        intent: turnDef.intent ?? null,
        highlight: true,
        prompt: turnDef.prompt ? normalizePrompt(turnDef.prompt) : undefined,
        expect: turnDef.expect ?? null,
        settled: false,
        settleReason: "error",
        error: trialError,
        startedAtMs: stepStartMs,
        completedAtMs: Date.now(),
        before,
        after,
      };
      steps.push(stepRecord);
      aborted = true;
      break;
    }
  }

  // Collect full Track session history (Lead + all Workers/Subagents)
  const finalSnap = steps.length > 0 ? steps[steps.length - 1].after : initialSnapshot;
  const sessionIds = new Set([...(leadSessionId ? [leadSessionId] : []), ...(finalSnap?.sessionIds ?? [])]);
  const allSessions = [];
  for (const sid of sessionIds) {
    try {
      const full = await client.fetchAllSessionHistory(sid);
      allSessions.push({ sessionId: sid, isLead: sid === leadSessionId, ...full });
    } catch {
      // keep partial record resilient
    }
  }

  const trial = {
    arm,
    caseId: evalCase.id,
    caseTitle: evalCase.title ?? evalCase.id,
    tier: evalCase.tier ?? "capability",
    origin: evalCase.origin ?? null,
    modelKey: `${modelSpec.provider}/${modelSpec.model}`,
    provider: modelSpec.provider,
    model: modelSpec.model,
    repeatIndex,
    trackId,
    leadSessionId,
    startedAtMs,
    completedAtMs: Date.now(),
    aborted,
    error: trialError,
    initialSnapshot,
    steps,
    allSessions,
    metadata: trialCtx.metadata,
  };

  if (process.env.PERGA_EVAL_VERBOSE !== "0") {
    const sec = ((trial.completedAtMs - startedAtMs) / 1000).toFixed(1);
    console.error(`[eval] arm=${arm} case=${evalCase.id} model=${trial.modelKey} r=${repeatIndex} steps=${steps.length} aborted=${aborted}${trialError ? ` err=${trialError.slice(0, 80)}` : ""} (${sec}s)`);
  }
  await runHooks(hooks, "afterTrial", { ...trialCtx, trial });
  return trial;
}

/**
 * Run a suite (or single case) across 1 or 2 arms and return an immutable trace object.
 */
export async function runSuite({ suite, arms, models, repeat = 1, concurrency = 2, hooks = [], authCookie, runMeta = {} }) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "perga-eval-ws-"));
  const clients = {};
  const providerPreflight = {};
  const areaIds = {};

  try {
    for (const [armName, armInfo] of Object.entries(arms)) {
      const client = new PergaClient(armInfo.url, { authCookie: armInfo.authCookie ?? authCookie });
      clients[armName] = client;
      const providers = await client.listProviders(true).catch(() => []);
      providerPreflight[armName] = providers;
      const area = await client.createArea({ name: `eval-${suite.name}-${armName}-${Date.now()}` });
      areaIds[armName] = area.id;
    }

    await runHooks(hooks, "beforeRun", { suite, arms, clients, models, repeat, providerPreflight });

    // Filter models by preflight availability when providers list is non-empty
    const skippedModels = [];
    const activeModels = [];
    for (const m of models) {
      let unavailableReason = null;
      for (const [armName, list] of Object.entries(providerPreflight)) {
        if (!Array.isArray(list) || list.length === 0) continue;
        const found = list.find((p) => String(p.provider).toLowerCase() === String(m.provider).toLowerCase());
        if (found && found.available === false) {
          unavailableReason = `${armName}: ${found.reason || "provider unavailable"}`;
          break;
        }
      }
      if (unavailableReason) {
        skippedModels.push({ ...m, reason: unavailableReason });
      } else {
        activeModels.push(m);
      }
    }

    // Build paired jobs: each job runs Arm A & Arm B in parallel for the same (case, model, repeat)
    const jobs = [];
    for (const evalCase of suite.cases) {
      for (const modelSpec of activeModels) {
        for (let r = 0; r < repeat; r++) {
          jobs.push({ evalCase, modelSpec, repeatIndex: r });
        }
      }
    }

    const trials = [];
    let cursor = 0;
    const workerCount = Math.max(1, Math.min(concurrency, jobs.length || 1));

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < jobs.length) {
          const job = jobs[cursor++];
          const armResults = await Promise.all(
            Object.keys(arms).map((armName) =>
              executeTrial({
                arm: armName,
                client: clients[armName],
                areaId: areaIds[armName],
                evalCase: job.evalCase,
                modelSpec: job.modelSpec,
                repeatIndex: job.repeatIndex,
                defaults: suite.defaults ?? {},
                hooks,
                tempRoot,
              }),
            ),
          );
          trials.push(...armResults);
        }
      }),
    );

    return {
      schemaVersion: 1,
      suiteName: suite.name,
      createdAt: new Date().toISOString(),
      meta: { ...runMeta, arms: Object.keys(arms), repeat, models: activeModels, skippedModels },
      trials,
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

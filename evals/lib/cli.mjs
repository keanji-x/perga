#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runHooks, runSuite } from "./driver.mjs";
import { evaluateTrace, loadEvaluator } from "./eval.mjs";
import { startArmHost } from "./host.mjs";
import { buildVerdict, renderSummaryMarkdown, writeReportArtifacts } from "./report.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EVALS_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(EVALS_ROOT, "..");
const DEFAULT_EVALUATOR = path.join(EVALS_ROOT, "evaluators/core-metrics.mjs");

function parseArgs(argv) {
  const pos = [];
  const opts = { envA: {}, envB: {}, evaluators: [], hooks: [], passEnv: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for flag: ${a}`);
      return argv[++i];
    };
    const nextPositiveInt = () => {
      const v = Number(next());
      if (!Number.isInteger(v) || v < 1) throw new Error(`Flag ${a} requires a positive integer`);
      return v;
    };
    const nextEnvPair = () => {
      const raw = next();
      const idx = raw.indexOf("=");
      if (idx <= 0) throw new Error(`Flag ${a} requires KEY=VALUE (got "${raw}")`);
      return [raw.slice(0, idx), raw.slice(idx + 1)];
    };
    if (!a.startsWith("--")) { pos.push(a); continue; }
    switch (a) {
      case "--env-a": { const [k, v] = nextEnvPair(); opts.envA[k] = v; break; }
      case "--env-b": { const [k, v] = nextEnvPair(); opts.envB[k] = v; break; }
      case "--templates-a": opts.templatesA = next(); break;
      case "--templates-b": opts.templatesB = next(); break;
      case "--url-a": opts.urlA = next(); break;
      case "--url-b": opts.urlB = next(); break;
      case "--host-bin": opts.hostBin = next(); break;
      case "--host-bin-a": opts.hostBinA = next(); break;
      case "--host-bin-b": opts.hostBinB = next(); break;
      case "--models": opts.models = next(); break;
      case "--case": opts.caseId = next(); break;
      case "--tag": opts.tag = next(); break;
      case "--repeat": opts.repeat = nextPositiveInt(); break;
      case "--concurrency": opts.concurrency = nextPositiveInt(); break;
      case "--evaluator": opts.evaluators.push(next()); break;
      case "--hook": opts.hooks.push(next()); break;
      case "--pass-env": opts.passEnv.push(next()); break;
      case "--keep-data": opts.keepData = true; break;
      case "--out": opts.out = next(); break;
      case "--help": opts.help = true; break;
      default: throw new Error(`Unknown flag: ${a}`);
    }
  }
  return { command: pos[0], target: pos[1], opts };
}

function loadSuiteOrCase(targetPath) {
  const abs = path.resolve(targetPath);
  const raw = JSON.parse(fs.readFileSync(abs, "utf8"));
  // Support both single-case JSON and multi-case suite JSON
  if (!Array.isArray(raw.cases) && Array.isArray(raw.turns)) {
    return { name: raw.id ?? path.basename(abs, ".json"), models: raw.models ?? [], defaults: raw.defaults ?? {}, cases: [raw] };
  }
  const cases = [...(raw.cases ?? [])];
  for (const rel of raw.caseFiles ?? []) {
    const fileAbs = path.resolve(path.dirname(abs), rel);
    cases.push(JSON.parse(fs.readFileSync(fileAbs, "utf8")));
  }
  return { name: raw.name ?? path.basename(abs, ".json"), models: raw.models ?? [], defaults: raw.defaults ?? {}, cases };
}

function parseModelsFlag(str) {
  return str.split(",").map((entry) => {
    const idx = entry.indexOf("/");
    if (idx <= 0) throw new Error(`Invalid model spec "${entry}"; expected provider/model`);
    return { provider: entry.slice(0, idx), model: entry.slice(idx + 1) };
  });
}

async function loadHooks(paths) {
  const list = [];
  for (const p of paths) {
    const mod = await import(pathToFileURL(path.resolve(p)).href);
    list.push(mod.default ?? mod.hooks ?? mod);
  }
  return list;
}

function printHelp() {
  console.log(`Usage:
  node evals/lib/cli.mjs run <suite-or-case.json> [options]
  node evals/lib/cli.mjs report <trace.json> [options]

Run options:
  --env-a KEY=VAL / --env-b KEY=VAL         Compare two env flags on the same Perga.Host build
  --templates-a DIR / --templates-b DIR     Compare two template directories (no .NET rebuild)
  --url-a URL / --url-b URL                 Connect to already-running Perga instances
  --host-bin PATH                           Explicit Perga.Host executable path (or --host-bin-a / --host-bin-b)
  --models p1/m1,p2/m2                      Override suite model matrix
  --case ID / --tag TAG                     Filter cases
  --repeat N                                Repeat each case N times (computes pass^N)
  --concurrency N                           Max parallel paired jobs (default: 2)
  --evaluator PATH                          Load additional/custom evaluator module (repeatable)
  --hook PATH                               Load lifecycle hook module (repeatable)
  --pass-env KEY                            Allowlist an env var through host sanitization
  --keep-data                               Preserve isolated temp data dirs after exit
  --out DIR                                 Output directory (default: evals/runs/<timestamp>-<suite>)`);
}

async function cmdReport(tracePath, opts) {
  const abs = path.resolve(tracePath);
  const trace = JSON.parse(fs.readFileSync(abs, "utf8"));
  const evalPaths = opts.evaluators.length > 0 ? opts.evaluators : [DEFAULT_EVALUATOR];
  const evaluators = await Promise.all(evalPaths.map(loadEvaluator));
  const hooks = await loadHooks(opts.hooks);

  const evalResult = await evaluateTrace(trace, evaluators);
  const verdict = buildVerdict(evalResult);
  const summaryMd = renderSummaryMarkdown(evalResult, verdict);
  const outDir = opts.out ? path.resolve(opts.out) : path.dirname(abs);

  writeReportArtifacts(outDir, { verdict, summaryMd });
  await runHooks(hooks, "afterReport", { trace, evalResult, verdict, summaryMd, outDir });

  console.log(summaryMd);
  console.log(`\nArtifacts written to: ${outDir}`);
  process.exitCode = verdict.exitCode;
}

async function cmdRun(targetPath, opts) {
  const suite = loadSuiteOrCase(targetPath);
  if (opts.caseId) suite.cases = suite.cases.filter((c) => c.id === opts.caseId);
  if (opts.tag) suite.cases = suite.cases.filter((c) => (c.tags ?? []).includes(opts.tag));
  if (suite.cases.length === 0) throw new Error("No matching cases to run.");

  const models = opts.models ? parseModelsFlag(opts.models) : suite.models;
  if (!models || models.length === 0) throw new Error("No models specified (set suite.models or --models).");

  const hasArmB = Boolean(opts.urlB || opts.templatesB || opts.hostBinB || Object.keys(opts.envB).length > 0);
  const startedHosts = [];
  const cleanupAll = async () => {
    await Promise.all(startedHosts.map((h) => h.stop().catch(() => {})));
  };
  const onSignal = () => { cleanupAll().finally(() => process.exit(130)); };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const hostA = await startArmHost("a", {
      repoRoot: REPO_ROOT,
      url: opts.urlA,
      hostBin: opts.hostBinA ?? opts.hostBin,
      templatesDir: opts.templatesA,
      extraEnv: opts.envA,
      passEnv: opts.passEnv,
      keepData: opts.keepData,
    });
    startedHosts.push(hostA);

    const arms = { a: hostA };
    if (hasArmB) {
      const hostB = await startArmHost("b", {
        repoRoot: REPO_ROOT,
        url: opts.urlB,
        hostBin: opts.hostBinB ?? opts.hostBin,
        templatesDir: opts.templatesB,
        extraEnv: opts.envB,
        passEnv: opts.passEnv,
        keepData: opts.keepData,
      });
      startedHosts.push(hostB);
      arms.b = hostB;
    }

    const evalPaths = opts.evaluators.length > 0 ? opts.evaluators : [DEFAULT_EVALUATOR];
    const evaluators = await Promise.all(evalPaths.map(loadEvaluator));
    const hooks = await loadHooks(opts.hooks);

    const trace = await runSuite({
      suite,
      arms,
      models,
      repeat: opts.repeat ?? 1,
      concurrency: opts.concurrency ?? 2,
      hooks,
      runMeta: { envA: opts.envA, envB: opts.envB, templatesA: opts.templatesA ?? null, templatesB: opts.templatesB ?? null },
    });

    const evalResult = await evaluateTrace(trace, evaluators);
    const verdict = buildVerdict(evalResult);
    const summaryMd = renderSummaryMarkdown(evalResult, verdict);

    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const safeSuiteName = String(suite.name ?? "eval").replace(/[^a-zA-Z0-9._-]+/g, "_");
    const outDir = opts.out ? path.resolve(opts.out) : path.join(EVALS_ROOT, "runs", `${stamp}-${safeSuiteName}`);
    writeReportArtifacts(outDir, { trace, verdict, summaryMd });
    await runHooks(hooks, "afterReport", { trace, evalResult, verdict, summaryMd, outDir });

    console.log(summaryMd);
    console.log(`\nArtifacts written to: ${outDir}`);
    process.exitCode = verdict.exitCode;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await cleanupAll();
  }
}

async function main() {
  const { command, target, opts } = parseArgs(process.argv.slice(2));
  if (opts.help || !command) { printHelp(); return; }
  if (command === "run" && target) { await cmdRun(target, opts); return; }
  if (command === "report" && target) { await cmdReport(target, opts); return; }
  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`[perga-eval] ${err?.stack || err}`);
  process.exitCode = 1;
});

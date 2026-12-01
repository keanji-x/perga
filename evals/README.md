# Perga Evals

`evals/` is a standalone, zero-dependency Node ESM evaluation harness for measuring how **prompt rules, MCP tool contracts, template packages, and model choices** affect Perga's real-model collaboration quality and token economics.

It does not run as part of `dotnet test`; run it on demand, and verify the harness itself offline with `node --test evals/test/*.test.mjs`.

## Three Core Contracts

Adding new metrics, evaluation methods, or lifecycle integrations does not require modifying the core driver:

1. **Immutable Fact Spine (`trace.json`)** — `run` records full per-turn Report/Track/Flow/Session snapshots (including Lead and Worker sessions) over Perga's official `/api/v1/*` endpoints. Re-evaluating a saved trace with `report <trace.json>` costs 0 tokens.
2. **Pluggable Evaluators (sync or async)** — drop a `.mjs` module in `evals/evaluators/` exporting `{ id, evaluate(trial, ctx) }` and attach it with `--evaluator`:
   ```js
   export default {
     id: "my-metric",
     async evaluate(trial, { baselineTrial, helpers }) {
       return {
         pass: true, // optional gate
         metrics: { myScore: 1 },
         findings: [{ severity: "info", turnIndex: 0, message: "..." }],
       };
     },
   };
   ```
3. **Five Lightweight Lifecycle Hooks** — attach `--hook path/to/hook.mjs` implementing any of `beforeRun`, `beforeTrial`, `afterTurn`, `afterTrial`, or `afterReport` (e.g., custom workspace setup, optional screenshots, or writing `verdict.json` back to a Perga Track).

## Prerequisites (Live Model A/B)

- A built `Perga.Host` binary (auto-discovered under `src/Perga.Host/bin/{Debug,Release}/net11.0/Perga.Host`, passed explicitly via `--host-bin` / `--host-bin-a` / `--host-bin-b`, or bypassed by connecting to running instances via `--url-a` / `--url-b`).
- A built `tools/perga-oar-bridge/dist/perga-oar-bridge.mjs` (or `PERGA_OAR_BRIDGE_SCRIPT` set in the environment); otherwise provider preflight marks unavailable providers as skipped.
- Locally spawned isolated `Perga.Host` arms automatically exchange their temporary `dataDir/runtime/local-launch-token` for a session cookie. For external authenticated hosts, pass `PERGA_EVAL_AUTH_COOKIE`.
- Outbound proxy variables are stripped by default for isolation; pass `--pass-env HTTP_PROXY --pass-env HTTPS_PROXY` when provider CLIs need a proxy to reach upstream APIs.

## Common Commands

```bash
# 1. Run offline harness unit tests (no live model calls)
node --test evals/test/*.test.mjs

# 2. Paired env-flag A/B on the same Perga.Host build
node evals/lib/cli.mjs run evals/suites/starter.json \
  --env-a PERGA_EXP_E2=0 --env-b PERGA_EXP_E2=1

# 3. Compare two Perga.Host builds (e.g., baseline vs feature branch)
node evals/lib/cli.mjs run evals/suites/starter.json \
  --host-bin-a /path/to/baseline/Perga.Host \
  --host-bin-b /path/to/candidate/Perga.Host \
  --models codex/gpt-5.6-sol

# 4. Compare two template directories without rebuilding .NET
node evals/lib/cli.mjs run evals/suites/starter.json \
  --templates-a ./templates --templates-b ../templates-exp

# 5. Attach custom evaluators and lifecycle hooks
node evals/lib/cli.mjs run evals/suites/starter.json \
  --url-a http://127.0.0.1:4101 --url-b http://127.0.0.1:4102 \
  --evaluator evals/evaluators/core-metrics.mjs \
  --evaluator ./my-custom-evaluator.mjs \
  --hook ./my-hook.mjs

# 6. Re-evaluate a saved trace.json offline (0 tokens)
node evals/lib/cli.mjs report evals/runs/<run-id>/trace.json
```

Exit codes: `0 = PASS`, `2 = CAUTION`, `1 = FAIL / ERROR`.

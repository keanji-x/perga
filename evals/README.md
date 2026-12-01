# Perga Evals（可插拔真实模型 A/B 评测骨架）

`evals/` 是独立的零第三方依赖 Node ESM 评测框架，用于量化对比 **Prompt 规矩、MCP Tool-Call 契约、Template 模板与多模型适配** 对 Perga 协作体验与成本的影响。不进入 `dotnet test`，按需运行；离线框架单测通过 `node --test evals/test/*.test.mjs` 执行。

## 三个核心契约（加 Metric / 评估法 / Hook 均不改核心）

1. **不可变事实脊椎：`trace.json`** — `run` 忠实录制双臂完整原始快照与遥测；后续新增任意指标，只需 `report <trace.json>` 离线 0-Token 重算。
2. **Evaluator 插槽（同步 / 异步纯函数）**：在 `evals/evaluators/` 新增一个 `.mjs` 文件，导出 `{ id, evaluate(trial, ctx) }` 即可，经 `--evaluator` 挂载：
   ```js
   export default {
     id: "my-metric",
     async evaluate(trial, { baselineTrial, helpers }) {
       return {
         pass: true, // 可选门禁
         metrics: { myScore: 1 },
         findings: [{ severity: "info", turnIndex: 0, message: "..." }],
       };
     },
   };
   ```
3. **5 个轻量 Lifecycle Hooks**：通过 `--hook path/to/hook.mjs` 挂载 `beforeRun` / `beforeTrial` / `afterTurn` / `afterTrial` / `afterReport`（例如自定义起跑线、可选截图、或将 `verdict.json` 回写 Perga `Track.Data`）。

## 运行前提（真模型 A/B）

- 已构建 `Perga.Host`（或通过 `--host-bin` / `--host-bin-a` / `--host-bin-b` 指定可执行文件，或 `--url-a` / `--url-b` 直连已有实例）。
- 已构建 `tools/perga-oar-bridge/dist/perga-oar-bridge.mjs`（或在环境中设置 `PERGA_OAR_BRIDGE_SCRIPT`），否则前置检查会跳过不可用 Provider。
- 本地启动的隔离 `Perga.Host` 会自动交换临时 `dataDir/runtime/local-launch-token` 获取会话 Cookie；连接外部认证实例可通过 `PERGA_EVAL_AUTH_COOKIE` 传入。

## 常用命令

```bash
# 1. 运行框架自身离线单测（毫秒级，不调真模型）
node --test evals/test/*.test.mjs

# 2. 同构建双 Env A/B 对照（如测单变量开关）
node evals/lib/cli.mjs run evals/suites/starter.json \
  --env-a PERGA_EXP_E2=0 --env-b PERGA_EXP_E2=1

# 3. 模板目录秒级对照（复用当前 Host 构建，免重编译 .NET）
node evals/lib/cli.mjs run evals/suites/starter.json \
  --templates-a ./templates --templates-b ../templates-exp

# 4. 挂载自定义 Evaluator 与 Hook
node evals/lib/cli.mjs run evals/suites/starter.json \
  --url-a http://127.0.0.1:4101 --url-b http://127.0.0.1:4102 \
  --evaluator evals/evaluators/core-metrics.mjs \
  --evaluator ./my-custom-evaluator.mjs \
  --hook ./my-hook.mjs

# 5. 离线重算已有 trace.json（0 Token 成本）
node evals/lib/cli.mjs report evals/runs/<run-id>/trace.json
```

退出码契约：`0 = PASS`、`2 = CAUTION`、`1 = FAIL / ERROR`。

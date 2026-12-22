# Perga OAR Agent Bridge Design

## Goal

Replace all hand-maintained CLI/ACP provider adapters and process-level `bwrap` / `OverlayMounts` wrappers in `Perga.AgentKit` with a thin, clean `IAgentRuntime` / `IAgentSession` isolation boundary backed solely by [`@botiverse/oar`](https://github.com/botiverse/oar) (version pinned in [package.json](../../tools/perga-oar-bridge/package.json), Node.js 24+).

### Native conversation rollback

The bridge advertises fork-through for Codex CLI 0.143.0+ and OpenCode v2
executables when OAR allows fork. A completed root turn can supply an opaque
anchor. Migration 0040 stores it alongside the turn and records which epoch
superseded each discarded turn. Clients see only
anchor availability and the superseding epoch. Reset, worker rerun, handover
and provider changes retire the old thread’s turns in the same transaction.
Only a native fork retains its prefix. The Kernel rechecks caller authority
before committing and keeps provider errors containing anchors private.

OpenCode v2 ACP only copies whole sessions. The bridge starts a password-protected
loopback `opencode serve --stdio` on demand and closes it on session close or
after 30 seconds idle. A completed turn that added messages gets a prefix count
and final message ID, type and creation time. Its SHA-256 digest covers each
message’s type, creation time and available text in order, excluding IDs.
A lookup failure omits the anchor. Undo requires the same prefix digest and
final type and creation time. Reissued IDs also require a non-null timestamp.
The HTTP fork excludes the next message via `before` (omitted at the end).
ACP resumes the copy with the current configuration. Closing cancels startup
and reads, then waits for helper shutdown. If open fails or is cancelled after
fork dispatch, the bridge attempts to delete the returned copy first.

Under the recovery lock, the Kernel closes the previous handle and opens a
fork with the source thread, anchor and current configuration. SQLite remains
authoritative until a single epoch-checked transaction commits the new thread,
queue archival, lineage, boundary and event. A failed transaction closes the
fork and leaves the original thread available for resume. Undo before the first
turn uses context reset. Both operations leave files and external effects intact.

### Core Requirements

1. **Single authoritative runtime**: Every provider (`codex`, `claude`, `acp:antigravity`, `acp:opencode`, and generic `oar:<runtimeId>`) runs through `OarAgentSession` + `tools/perga-oar-bridge`.
2. **Node.js 24+ only**: Require Node `>= 24.0.0` (no Node 22 compatibility).
3. **Compaction across Codex, OpenCode, Antigravity (AGY), and Claude**:
   - **Codex / OpenCode v2 / Claude**: OAR native `session.compact()`.
   - **Antigravity (AGY)**: Observe ACP `available_commands_update` via `session.rawEvents()` and send `session.prompt("/compact")` when `"compact"` is advertised; otherwise `TrackActor` falls back to Epoch Handover.
4. **Zero credential leakage on Antigravity MCP**:
   - `tools/perga-oar-bridge/src/mcp-proxy.ts` starts an ephemeral `127.0.0.1:0` HTTP reverse proxy per session for runtimes refusing `mcpServerCredentials`, injecting `Authorization` headers in flight so bearer tokens never reach AGY's conversation SQLite DB.
5. **Workspace-level isolation**:
   - Isolation is owned by Perga's workspace drivers (`direct` / `vcs` / `kernel-overlayfs`). Legacy `OsSandboxWrapper` and `HarnessLaunchSpec.OverlayMounts` are removed.

## Architecture

```text
Perga.Kernel (IAgentRuntime / IAgentSession)
        │
        ▼
Perga.AgentKit (clean interface boundary + OAR stdio client)
  ├── Contracts.cs / SessionConfiguration.cs / WorkerProviderConfiguration.cs
  ├── AgentRuntime.cs + OarAgentSession.cs + Internal/OarNodeResolver.cs
  └── Internal/StdioSubprocess.cs + Internal/JsonRpcStdioConnection.cs
        │  NDJSON JSON-RPC 2.0 over stdin/stdout
        ▼
tools/perga-oar-bridge (Node 24+, single-file ESM bundle dist/perga-oar-bridge.mjs)
  ├── runtime-loader.ts (lazy @botiverse/oar/runtimes/<id> imports)
  ├── mcp-proxy.ts      (per-session 127.0.0.1:0 header-injecting HTTP/SSE proxy)
  └── bridge.ts         (RPC dispatch + OAR Event/RawEvent projection + AGY /compact)
```

## 压缩超时配置

Perga Host 在启动时读取 `Perga__SessionCompactionTimeout`，时长使用 `hh:mm:ss` 格式，默认 `00:01:00`。
这个总时限涵盖会话恢复、执行压缩和保存结果。发起原生压缩时，Perga 将当时剩余的时间通过
`session/compact` 传给本地或 SSH 上的 OAR 桥接程序。桥接计时器可接受 1 到 2,147,483,647 毫秒。

## JSON-RPC 2.0 Wire Protocol

- `probe`: `{ runtime, cwd, executable?, timeoutMs? }` -> `{ runtime, available, version, reason, supportsNativeSteer, supportsManualCompaction, models[] }`
- `session/open`: `{ runtime, cwd, model?, effort?, resume?, systemPrompt?, executable?, mcpServers[], env?, launchArgs? }` -> `{ sessionId, model, effort, supportsNativeSteer, supportsNativeCompact, supportsSessionResume, contextUsage? }`
  - For Codex, AgentKit maps `never` to `workspace-write` and `full` to `danger-full-access`. The bridge passes the requested `OAR_CODEX_SANDBOX` in `SessionOptions.env`, overriding the captured shell value without changing the bridge process environment. OAR uses that value for the launch argument and the `sandbox` field on `thread/resume`.
  - Claude permission policy (`dontAsk` / `acceptEdits` / `plan` / `bypassPermissions`) is enforced via `launchArgs: ["--permission-mode", ...]` (or omitted for OAR's default `--dangerously-skip-permissions`).
- `session/prompt`: `{ prompt, correlationId }` -> `{ status: "completed"|"aborted"|"failed", usage?, error? }`
- `session/steer`: `{ message, correlationId? }` -> `{ delivery: "accepted"|"declined" }`
- `session/abort`: `{}` -> `{ accepted }`
- `session/compact_support`: `{ graceTimeoutMs? }` -> `{ supported, mode: "native"|"slash_command"|"unsupported" }`
- `session/compact`: `{ timeoutMs? }` -> `{ completed, summary, usage? }`. 错误码 `-32012` 表示桥接层先到达时限，压缩结果尚未确认。
- `session/close`: `{}` -> `{ closed: true }`
- Notification `oar/event`: `{ kind: "text_delta"|"thinking_delta"|"tool_call_started"|"tool_call_completed"|"context_usage"|"model_changed"|"exited", ... }`

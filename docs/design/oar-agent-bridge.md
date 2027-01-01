# Perga OAR Agent Bridge Design

## Goal

Replace all hand-maintained CLI/ACP provider adapters and process-level `bwrap` / `OverlayMounts` wrappers in `Perga.AgentKit` with a thin, clean `IAgentRuntime` / `IAgentSession` isolation boundary backed solely by [`@botiverse/oar`](https://github.com/botiverse/oar) (version pinned in [package.json](../../tools/perga-oar-bridge/package.json), Node.js 24+).

### Native conversation rollback

The bridge advertises fork-through for Codex CLI 0.143.0+ and OpenCode v2
executables when OAR allows fork. A completed root turn can supply an opaque
anchor. Migration 0040 stores it alongside the turn and records which epoch
superseded each discarded turn. Clients see only
anchor availability and the superseding epoch. The actor records a thread binding
before processing later usage updates. Within one epoch and provider, a missing
thread ID on a session update preserves the stored binding.

Migration 0041 restores visibility of legacy turns, clears unverified anchors
and sets a per-session floor at the last existing turn. Reset, worker rerun,
compaction and provider or thread changes advance this floor and clear stale
anchors atomically. Only active turns above the floor qualify for Undo.
A first user turn can reset an initially empty context if it has a completed
anchor or failed or was interrupted in the current epoch. Upgraded bound
threads and compacted summaries do not start empty. Later settled user turns
require a bound thread and a completed anchor on the preceding active turn. The Kernel
rechecks caller authority before committing and keeps provider errors containing
anchors private.

Under the recovery lock, the Kernel closes the previous handle and opens a
fork with the source thread, anchor and current configuration. SQLite remains
authoritative until a single epoch-checked transaction commits the new thread,
queue archival, lineage and event. Undo advances the epoch by one and marks
discarded turns with `superseded_by_epoch` without a visible `epoch_boundary`
item. Plain `reset_context` still writes that item. A failed transaction closes the
fork and leaves the original thread available for resume. Undo before the first
turn uses context reset. Both operations leave files and external effects intact.

#### OpenCode v2 HTTP fork

OpenCode v2 ACP only copies whole sessions. For partial copies the bridge uses
the non-experimental OpenAPI 3.1 endpoints on a private, password-protected
loopback `opencode serve --stdio`. The helper exits on session close or after
30 seconds idle. The next request starts a fresh helper with a new password.

- **Capture.** `session.message.list` (`GET /api/session/{id}/message` with
  `limit=1&order=desc`) reads the latest ID. The bridge caches the previous
  result and reads a baseline before dispatch when the cache is unknown.
  Capture costs O(1) messages per turn. Only a completed turn with a known
  baseline and a new latest ID gets an immutable `{ v: 1, sessionId, messageId }`
  anchor. A failed lookup omits the anchor.
- **Verify.** Copies can reissue message IDs. For a descendant, the bridge
  follows `Session.Info.fork.sessionID` via `session.get` (`GET /api/session/{id}`)
  for at most 64 hops. It rejects cycles, missing ancestry and invalid boundaries.
  On the anchor's original session the saved message must precede a `before`
  boundary or be at or before a `through` boundary. The bridge scans newest
  first in pages of 100, replacing `order=desc` with `cursor` on subsequent
  requests. It stops at the anchor, an empty page or the end of the cursor
  chain. The worst case scans the entire original history. Invalid or repeated
  cursors and missing anchors fail the rollback.
- **Copy.** `session.fork` (`POST /api/session/{id}/fork`) copies the original
  session up to the saved message by excluding its immediate successor with
  `before`, omitted for the latest message. ACP resumes the copy with the
  current configuration. Closing cancels startup and reads, then waits for
  helper shutdown. If open fails or is cancelled after fork dispatch, the
  bridge attempts `session.remove` (`DELETE /api/session/{id}`) on the returned
  copy before shutdown.

#### OpenCode v2 smoke check

Use a dedicated OpenCode v2 installation with isolated session storage.

1. Open a bridge session and complete two prompts with distinct markers. Have
   the first prompt invoke a read-only tool. Verify the first turn contains
   reasoning and tool records via `session.message.list`. Save its bridge anchor.
2. Close and reopen with the original ID and that anchor. Check the copy
   retains the first turn's reasoning and tool records, excludes the second
   marker and resumes with the selected model and effort. Verify the original
   still has both turns.
3. Send a third marker on the copy. Reopen from the copy with the first
   anchor. Check both later markers are absent and `session.get` identifies
   the original as the parent of the new copy.
4. Cancel another open during ACP resume after the HTTP fork succeeds. Check
   that the provisional copy is deleted and the source still resumes.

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

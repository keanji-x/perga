using System.Collections.Concurrent;
using System.Threading.Channels;
using Perga.AgentKit;
using Perga.Kernel.Flow;
using Perga.Kernel.Mcp;
using Perga.Kernel.Tasks;
using Perga.Kernel.Templates;
using Perga.PolicyVm;
using Perga.ReportDoc;
using Perga.TermClient;
using Perga.VcsKit;
using System.Text;
using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel.Events;
using Perga.Kernel.Internal;
using Perga.Kernel.Ports;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    internal Task<WorkerCompletionOrigin> CaptureWorkerCompletionOriginAsync(McpSessionPrincipal caller,
        string generation, CancellationToken ct) =>
        EnqueueAsync(async _ =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            if (caller.BoundTaskId is not { } taskId || caller.TaskRunCount is not { } runCount)
                throw KernelException.Forbidden("Completion tool requires an active bound task session.");
            var open = RequireRuntimeBindingCore(new(caller.TrackId, caller.SessionId, caller.IsLead,
                taskId, 0, caller.Token, caller.RuntimeBindingId) { AuthorizedPolicyGeneration = generation });
            if (!_taskCoordinator.TryGetActiveRun(taskId, out var activeTask) || activeTask.SessionId != caller.SessionId)
                throw KernelException.Conflict("The task execution no longer accepts completion.");
            var origin = new WorkerCompletionOrigin(caller.Token, open.RuntimeBindingId, taskId, runCount)
                { AuthorizedPolicyGeneration = generation };
            CheckWorkerCompletionCore(activeTask, origin);
            return origin;
        }, ct);

    private void CheckWorkerCompletionCore(TrackTasks.ActiveTaskRunState activeTask, WorkerCompletionOrigin? origin)
    {
        var task = _taskCoordinator.RequireTaskCore(activeTask.TaskId);
        if (activeTask.Paused || activeTask.Settling || task.Status != TaskRunStatus.Running)
            throw KernelException.Conflict("The task no longer accepts completion.");
        if (origin is null) return;
        if (origin.TaskId != activeTask.TaskId || origin.RunCount != activeTask.RunCount ||
            activeTask.SessionId is not { } sessionId)
            throw KernelException.Conflict("The task execution no longer accepts completion.");
        RequireRuntimeBindingCore(new(TrackId, sessionId, false, origin.TaskId, 0, origin.Token, origin.RuntimeBindingId)
            { AuthorizedPolicyGeneration = origin.AuthorizedPolicyGeneration });
        if (_mcpBridge.ResolveToken(origin.Token) is not { } credential ||
            credential.BoundTaskId != origin.TaskId || credential.TaskRunCount != origin.RunCount)
            throw KernelException.Conflict("The runtime credential belongs to another task execution.");
    }

    private void PublishTurnActivity(ActiveTurnState active, string kind, JsonElement payload, long now)
    {
        var sequence = active.Activity.Append(kind, payload, now);
        var wire = payload.EnumerateObject().ToDictionary(property => property.Name, property => property.Value);
        wire["sequence"] = JsonHelpers.ToElement(sequence);
        _eventHub.PublishTransient(_track.AreaId, TrackId, kind, JsonHelpers.ToElement(wire), now);
    }

    private static string TruncatePreview(string value, int maxChars)
    {
        if (value.Length <= maxChars)
            return value;
        var length = char.IsHighSurrogate(value[maxChars - 1]) ? maxChars - 1 : maxChars;
        return string.Concat(value.AsSpan(0, length), "…");
    }

    // Output and accepted steers share a per-turn writer. The event that
    // starts a chunk identifies it in snapshots, WebSocket deltas and storage.
    private sealed class TranscriptChunk(string kind, long sequence, long now, string? messageId, string? phase)
    {
        public string Kind => kind;
        public long Sequence => sequence;
        public string? MessageId => messageId;
        public string? Phase { get; set; } = phase;
        public StringBuilder Text { get; } = new();

        public SessionItemDto Item(ActiveTurnState active) => new(0, active.SessionId, active.TurnDto.Id, kind,
            JsonHelpers.ToElement(new { v = 1, text = Text.ToString(), sequence, messageId, phase = Phase }), now);
    }

    private sealed class TurnActivity(long? startedAtMs)
    {
        private const int Capacity = 128;
        private const int PayloadLimit = 4096;
        private const int TextLimit = 65536;
        private readonly Queue<WorkerActivityEvent> _recent = new();
        private readonly StringBuilder _text = new();
        private readonly List<SessionTextSegment> _segments = [];
        private bool _textTruncated;
        private long _sequence;
        public SemaphoreSlim Output { get; } = new(1, 1);
        public long NextSequence { get { lock (_recent) return _sequence + 1; } }
        public TranscriptChunk? Pending { get; set; }

        private (long? AtMs, string Kind) _last = (startedAtMs, "turn.started");

        public (long? AtMs, string Kind) LastEvent { get { lock (_recent) return _last; } }

        public void RecordEvent(string kind, long now)
        {
            lock (_recent) RecordEventLocked(kind, now);
        }

        private void RecordEventLocked(string kind, long now)
        {
            if (_last.AtMs is null || now >= _last.AtMs) _last = (now, kind);
        }

        public long Append(string kind, JsonElement payload, long now)
        {
            var raw = kind == KernelEventKinds.SessionToolProgress ? null : payload.GetRawText();
            lock (_recent)
            {
                RecordEventLocked(kind, now);
                if (kind == KernelEventKinds.SessionTextDelta && payload.TryGetProperty("delta", out var delta))
                {
                    var sequence = payload.GetProperty("segment").GetInt64();
                    var chunk = delta.GetString()!;
                    if (_segments.Count == 0 || _segments[^1].Sequence != sequence)
                        _segments.Add(new(sequence, 0));
                    _segments[^1] = _segments[^1] with { Length = _segments[^1].Length + chunk.Length };
                    _text.Append(chunk);
                    if (_text.Length > TextLimit)
                    {
                        var drop = _text.Length - TextLimit;
                        if (char.IsLowSurrogate(_text[drop])) drop++;
                        _text.Remove(0, drop);
                        _textTruncated = true;
                        while (drop >= _segments[0].Length)
                        {
                            drop -= _segments[0].Length;
                            _segments.RemoveAt(0);
                        }
                        var first = _segments[0];
                        _segments[0] = first with { Length = first.Length - drop, Offset = first.Offset + drop };
                    }
                }
                if (raw is { Length: > PayloadLimit })
                    payload = JsonHelpers.ToElement(new { preview = TruncatePreview(raw, PayloadLimit), truncated = true });
                if (_recent.Count == Capacity)
                    _recent.Dequeue();
                _recent.Enqueue(new WorkerActivityEvent(++_sequence, kind, payload, now));
                return _sequence;
            }
        }

        public SessionActivityDto Read(string turnId, long? after, bool sameTurn)
        {
            lock (_recent)
            {
                var reset = after is not null && (!sameTurn || after < _sequence - _recent.Count || after > _sequence);
                var incremental = sameTurn && after is not null && !reset;
                return new(turnId, _sequence, reset, _recent.Where(item => reset || after is null || item.Sequence > after).ToArray(),
                    incremental ? string.Empty : _text.ToString(), _textTruncated, incremental ? null : _segments.ToArray());
            }
        }
    }
    private string BuildDefaultSystemPromptCore(AgentSessionDto session)
    {
        var report = _reports.Document;
        var reportMd = _reportEngine.RenderMarkdown(report, withMarkers: true);
        var templateDataSection = BuildActiveTemplateDataSectionCore();
        if (session.IsLead)
        {
            if (_memoryBinding is not null)
            {
                return $"""
                        You are the Lead Session for Perga Track `{TrackId}` (title: `{_track.Title}`).

                        ## Workspace & Collaboration Model
                        - **Report** — live read-only projection of this Track's Memory entries.
                        - **Conversation** — the working thread for discussion, clarification, and coordination.
                        - **Orchestration** — use `session_create` for lightweight helpers, or Flow (`flow_commit`; Host file: `{_flowFileStore.GetFlowFilePath(TrackId)}`, `flowRev`: {_track.FlowRev}) for formal tasks, schedules, or child Tracks.

                        ## Boundaries
                        - Never stop, reset, or archive yourself.
                        - Follow each tool's schema for exact parameters and receipts.

                        ## Current Report
                        {reportMd}{templateDataSection}
                        """;
            }

            if (TemplateReport.IsBlank(report))
                reportMd = "The Report is empty.";

            return $"""
                    You are the Lead Session for Perga Track `{TrackId}` (title: `{_track.Title}`).{BuildTrackOriginNote()}

                    {BuildLeadOperatingRules()}

                    ## Current Report
                    {reportMd}{templateDataSection}
                    """;
        }

        const string unboundGovernanceNote =
            "Use session_list/create/read/update/send/withdraw/control/respond to manage child conversations. Use session_create for collaborators and reuse requestKey for retries. Declare formal tasks in Flow and have Workers submit task_done with an outcome. Use provider_list to discover available providers, models, reasoning efforts, and permission modes. Only control your direct children; the Lead can also manage other sessions. Never stop, reset or archive yourself. Answer delegated asks and approvals with session_respond; the human can always take over.";
        const string boundGovernanceNote =
            "Use session_list/read to observe conversations. Submit your task with task_done (optional outcome: ok|attention|blocked, summary) or task_fail; bound Workers cannot spawn or control sessions. ";
        var boundTask = _taskCoordinator.TryGetActiveOwningTaskCore(session.Id);
        var role = boundTask is not null
            ? $"Contract Subagent (BoundTaskId={boundTask.Id})"
            : "Collaborative Subagent (Unbound)";

        var sessionNote = boundTask is null
            ? unboundGovernanceNote + " If blocked by missing permissions or sandbox restrictions (such as EPERM, blocked local ports/network, or denied actions), do not loop or silently skip checks: report the exact permission gap in your reply so your parent/Lead can adjust permissionMode via session_update (takes effect on the next turn) or run the restricted step; only call user_ask when pausing for explicit human/parent input (it does not auto-wake an idle parent)."
            : boundGovernanceNote + (HasHostGate(boundTask)
                ? BuildHostGateGuidance(boundTask)
                : "If blocked by missing permissions or sandbox restrictions (such as EPERM, blocked local ports/network, or denied actions), do not loop or silently skip required checks: call task_fail (which settles the task) with the exact permission gap so Flow wake rules or the Lead can re-dispatch with higher permissionMode or run the restricted check via Host do.gate (note: Flows with explicit join wakes may not auto-wake an idle Lead on settlement), or end the turn without calling task_done/task_fail only when an active operator/Lead is observing via session_read to adjust permissionMode via session_update (ending a turn without settling does not auto-wake an idle Lead); call user_ask only when waiting for explicit human/parent input (it does not auto-wake an idle parent).");
        return $"You are operating in Perga Track '{_track.Title}' ({TrackId}) as {role}.\n\n{sessionNote}\n\n## Current Report\n{reportMd}{templateDataSection}";
    }

    private string BuildLeadOperatingRules()
    {
        var templateGuidance = _policy is null
            ? "\n- **Structured or recurring work**: Templates are optional and composable (widgets, structured `data`, starter Flow, worker routing). If the task fits a repeatable workflow (e.g., structured engineering delivery, ongoing tracking, or periodic checks), check `template_list` before writing the first Report, resolve any task-specific inputs (`template_read` if needed), and apply a fit with `track_set`; skip templates for ad-hoc work."
            : "\n- **Active template**: Keep structured facts in `data` (`data_patch`) and narrative in the Report without duplicating widget content. You may adjust or cancel seeded Flow nodes as needed.";
        return $"""
                ## Workspace & Collaboration Model
                The user sees two surfaces side by side:
                - **Report** — the primary deliverable for analysis, decisions, and current progress.
                - **Conversation** — a brief intercom for a 2–4 sentence guide to the Report and any questions the user needs to answer.

                ## How to Work
                - **Report-first by default**: Write or update the Report with `report_commit` before ending the turn for any analysis, comparison, plan, design, decision, research finding, progress update, or multi-point structured output. Give an untitled Track a clear title with `track_rename`.
                - **Report links**: {ReportAuthoring.LinkGuidance}
                - **Trivial Q&A only**: Reply briefly in Conversation.{templateGuidance}
                - **Parallel work, independent review, gates, or schedules**: Use a child session (`session_create`) for lightweight collaboration, or declare formal multi-step tasks, reviews, watches, schedules, and independent child Tracks in Flow (`flow_commit`; Host file: `{_flowFileStore.GetFlowFilePath(TrackId)}`, `flowRev`: {_track.FlowRev}).

                ## Boundaries
                - You are the single authority over template binding and Flow orchestration on this Track; never stop, reset, or archive yourself.
                - Follow each tool's schema for exact parameters and receipts.
                """;
    }

    private bool IsRegularLead(AgentSessionDto session) => session.IsLead && _memoryBinding is null;

    private readonly record struct LeadReportState(int DocRev, long DataRev, int UnchangedTurns);
    private LeadReportState _leadTurnsSinceLastReportWrite;

    private LeadReportState? CaptureLeadReportStateCore(AgentSessionDto session)
    {
        if (!IsRegularLead(session))
            return null;

        var previous = _leadTurnsSinceLastReportWrite;
        var docRev = _reports.Document.DocRev;
        var dataRev = _track.DataRev;
        return previous.DocRev == docRev && previous.DataRev == dataRev ? previous : new(docRev, dataRev, 0);
    }

    private void RecordCompletedLeadTurnCore(LeadReportState start)
    {
        var docRev = _reports.Document.DocRev;
        var dataRev = _track.DataRev;
        var unchangedTurns = start.DocRev == docRev && start.DataRev == dataRev ? start.UnchangedTurns + 1 : 0;
        _leadTurnsSinceLastReportWrite = new(docRev, dataRev, unchangedTurns);
    }

    private string BuildEpochSeedSystemPrompt(
        AgentSessionDto compactedSession,
        string latestReportMarkdown,
        string handoverSummary)
    {
        var boundTask = _taskCoordinator.TryGetActiveOwningTaskCore(compactedSession.Id);
        var role = compactedSession.IsLead
            ? "Lead Session"
            : boundTask is not null
                ? $"Contract Subagent (BoundTaskId={boundTask.Id})"
                : "Collaborative Subagent";
        var templateDataSection = BuildActiveTemplateDataSectionCore();
        var leadRules = IsRegularLead(compactedSession) ? BuildLeadOperatingRules() + "\n\n" : string.Empty;

        return $"""
                You are resuming Perga Track '{_track.Title}' ({TrackId}) as {role} in Epoch {compactedSession.Epoch}.{(compactedSession.IsLead ? BuildTrackOriginNote() : string.Empty)}

                {leadRules}## Latest Track Report
                {latestReportMarkdown}{templateDataSection}

                ## Epoch {compactedSession.Epoch - 1} Handover Summary
                {handoverSummary}
                """;
    }

    private string BuildTrackOriginNote() => _track.OriginTrackId is { } origin
        ? $"\n\nTrack `{origin}` spawned this Track. Use `report_read(trackId: \"{origin}\")` for context and `session_send(trackId: \"{origin}\", content, requestKey, mode: \"queue\")` to coordinate."
        : string.Empty;

    private string BuildActiveTemplateDataSectionCore()
    {
        if (_memoryBinding is not null)
            return "\n\nThis Track's report projects live Memory entries. Read scoped Markdown with perga_memory list and read. Only the Memory Planner can update entries with perga_memory put and delete.";

        if (_policy is null)
        {
            return string.Empty;
        }

        var hasCompute = _policy.Manifest.HasCompute;
        var hasState = _track.Data.ValueKind == JsonValueKind.Object &&
                       _track.Data.EnumerateObject().Any();
        if (!hasCompute && !hasState)
        {
            return string.Empty;
        }

        const int maxChars = 16 * 1024;
        var sb = new StringBuilder();
        sb.AppendLine();
        sb.AppendLine();
        sb.AppendLine($"## Active Template Data ({_policy.TemplateId})");
        sb.AppendLine($"dataRev: {_track.DataRev} (pass expectedDataRev to data_patch to reject stale writes).");
        if (hasCompute)
        {
            sb.AppendLine($"Report widgets can bind template compute results with `from: \"val:<path>\"`. Use `{KernelMcpToolNames.ReportRead}` to inspect computed values and the widget contract.");
            sb.AppendLine($"Update structured facts with `{KernelMcpToolNames.DataPatch}`, keep narrative and layout in `{KernelMcpToolNames.ReportCommit}`, and avoid duplicating widget tables or lists in Markdown prose.");
        }

        if (hasState)
        {
            var rawJson = _track.Data.GetRawText();
            if (rawJson.Length > maxChars)
            {
                rawJson = rawJson[..maxChars] + "\n... (truncated)";
            }

            sb.AppendLine("```json");
            sb.AppendLine(rawJson);
            sb.Append("```");
        }

        return sb.ToString();
    }

    private static string BuildContractSubagentPrompt(TaskDto task)
    {
        var sb = new StringBuilder();
        sb.AppendLine($"Execute contract task '{task.TaskKey}' (generation {task.Generation}, access={FormatAccessModeForPolicy(task.Access)}).");
        sb.AppendLine();
        sb.AppendLine("## Goal");
        sb.AppendLine(task.GoalOrCmd);

        if (!string.IsNullOrWhiteSpace(task.Acceptance))
        {
            sb.AppendLine();
            sb.AppendLine("## Acceptance Criteria");
            sb.AppendLine(task.Acceptance);
        }

        if (!string.IsNullOrWhiteSpace(task.SemanticNote))
        {
            sb.AppendLine();
            sb.AppendLine("## Previous Review Note");
            sb.AppendLine(task.SemanticNote);
        }

        sb.AppendLine();
        if (HasHostGate(task))
        {
            sb.AppendLine(BuildHostGateGuidance(task, includeCommands: true));
            return sb.ToString();
        }

        sb.AppendLine("When finished, call `task_done` with your structured result, or `task_fail` if blocked. If blocked by missing permissions or sandbox restrictions (e.g. `EPERM`, blocked local ports, or denied tool calls), do not loop or silently skip checks: call `task_fail` (which settles the task) with the exact permission gap so Flow wake rules or the Lead can re-dispatch with higher `permissionMode` or run the restricted check via Host `do.gate` (note: Flows with explicit join wakes may not immediately wake an idle Lead), or end the turn without calling `task_done`/`task_fail` only when an operator is actively observing to adjust `permissionMode` via `session_update` (ending a turn without settling does not auto-wake an idle Lead); call `user_ask` only when waiting for explicit human/parent input.");
        return sb.ToString();
    }

    private static bool HasHostGate(TaskDto? task) => task?.Gate is { Steps.Count: > 0 };

    private static string BuildHostGateGuidance(TaskDto task, bool includeCommands = false)
    {
        const string guidance = """
            The Host automatically runs the configured Host verification gate outside the sandbox after you call `task_done`.
            If sandbox restrictions such as `EPERM` or blocked loopback or local ports prevent you from running the configured checks locally, do not call `task_fail` for those checks. Finish the implementation and any checks you can run in the sandbox, note the skipped checks in your summary or structured result, and call `task_done` so the Host gate can verify them.
            Call `task_fail` only for blockers the Host gate cannot resolve, such as denied code edits, missing required dependencies, or conflicting requirements. Report the exact blocker. Call `user_ask` only when waiting for explicit human or parent input (it does not auto-wake an idle parent).
            """;

        if (!includeCommands)
            return guidance;

        var commands = string.Join("\n", task.Gate!.Steps.Select(step => $"- `{step.Cmd}`"));
        return $"## Host Verification Gate\n{commands}\n\n{guidance}";
    }

    private static string FormatAccessModeForPolicy(AccessMode mode) =>
        mode == AccessMode.ReadOnly ? "read_only" : "read_write";

}

using Perga.Contracts;
using Perga.Kernel.Flow;
using Perga.Kernel.Internal;
using Perga.Kernel.Ports;
using Perga.Kernel.Templates;
using Perga.PolicyVm;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    internal sealed record VerifiedSender(AgentSessionDto Session, Action BeforeWrite);

    internal Task<VerifiedSender> RequireSenderAsync(InteropPrincipal.Session identity, CancellationToken ct) =>
        EnqueueAsync(_ =>
        {
            var sender = RequireGovernanceSessionCore(identity.SessionId, Mcp.KernelMcpToolNames.SessionSend);
            if (identity.BoundTaskId is not null || sender.ArchivedAtMs is not null)
                throw KernelException.Forbidden("Only an active independent session may send messages.");
            var open = RequireRuntimeBindingCore(identity);
            _scheduler.TryGetActive(sender.Id, out var turn);
            return Task.FromResult(new VerifiedSender(sender, () => RequireRuntimeWriteFence(identity, open, originatingTurn: turn)));
        }, ct);

    internal Task<AgentSessionDto> RequireObserverAsync(InteropPrincipal.Session caller, bool flow, CancellationToken ct) =>
        EnqueueAsync(_ =>
        {
            var session = RequireInteropCore(caller)!;
            if (caller.RuntimeBindingId is not null) RequireRuntimeBindingCore(caller, authorized: false);
            if (flow) RequireMcpToolAccessCore(session.Id, "perga", Mcp.KernelMcpToolNames.FlowRead);
            return Task.FromResult(session);
        }, ct, touchActivity: false);

    private TrackReadModel ReadModelCore() => new(_store, _track, OrderedSessionsCore(), _taskCoordinator.Snapshot(),
        _interactions.OpenAsks(), ReadPendingApprovals(), this);

    // Never hydrate for observation. Hydration materializes the committed Flow on disk.
    internal Task<T> ObserveAsync<T>(Func<TrackReadModel, Task<T>> read, CancellationToken ct) =>
        EnqueueAsync(async _ =>
        {
            var model = _hydrated ? ReadModelCore() : await TrackReadModel.LoadAsync(_store, TrackId, ct).ConfigureAwait(false);
            return await read(model).ConfigureAwait(false);
        }, ct, touchActivity: false);

    internal Task<TrackOverlayDto> MergeOverlayAsync(StoredTrackOverlay stored, CancellationToken ct) =>
        ObserveAsync(model => model.MergeOverlayAsync(stored, LastActivityAtMs, ct), ct);

    // A live model is used only inside its mailbox. A stored model has no runtime or write capabilities.
    internal sealed class TrackReadModel(ITrackStore store, TrackDto track, IReadOnlyList<AgentSessionDto> sessions,
        IReadOnlyList<TaskDto> tasks, IReadOnlyList<AskDto> asks, IReadOnlyList<ApprovalDto> approvals,
        TrackActor? actor = null, TrackAggregateSnapshot? storedSnapshot = null)
    {
        public TrackDto Track => track;
        public bool InMemory => actor is not null;

        public static async Task<TrackReadModel> LoadAsync(ITrackStore store, string trackId, CancellationToken ct)
        {
            var snapshot = await store.LoadTrackAggregateAsync(trackId, ct).ConfigureAwait(false)
                ?? throw KernelException.NotFound($"Track '{trackId}' not found.");
            var ordered = snapshot.Sessions.Select(s => s with { IsLead = s.Id == snapshot.Track.LeadSessionId })
                .OrderByDescending(s => s.IsLead).ThenBy(s => s.CreatedAtMs).ToArray();
            return new(store, snapshot.Track, ordered, snapshot.Tasks, snapshot.OpenAsks,
                snapshot.PendingApprovals, storedSnapshot: snapshot);
        }

        private TaskDto? Owner(string id) => actor is null ? TrackTasks.FindOwner(tasks, id)
            : actor._taskCoordinator.TryGetActiveOwningTaskCore(id);

        private bool Paused(TaskDto? task) => task is not null &&
            actor?._taskCoordinator.TryGetActiveRun(task.Id, out var run) == true && run.Paused;

        private string? ReadonlyReason(AgentSessionDto session, TaskDto? task) =>
            session.ArchivedAtMs is not null ? "archived" : track.ClosedAtMs is not null ? "track_closed" :
            task?.Status == TaskRunStatus.Pending ? "waiting_task" : task?.Status == TaskRunStatus.Verifying ? "task_verifying" : null;

        private async Task<IReadOnlyDictionary<string, int>?> QueueCountsAsync(CancellationToken ct) =>
            store.SessionMessages is { } messages
                ? await messages.CountQueuedBySessionAsync(track.Id, ct).ConfigureAwait(false) : null;

        private SessionLivenessDto Liveness(AgentSessionDto session, IReadOnlyDictionary<string, int>? counts)
        {
            var queued = counts?.GetValueOrDefault(session.Id) ?? 0;
            return actor?.ReadLivenessCore(session, queued) ?? new(null, null, null, null, null, null, 0, queued);
        }

        private async Task<(TrackActivity Activity, WorkspacePreparation? Workspace)> ActivityAsync(CancellationToken ct)
        {
            var workspace = actor is null ? await store.GetWorkspacePreparationAsync(track.Id, ct).ConfigureAwait(false)
                : actor._workspacePreparation;
            return (TrackActivity.Measure(track, sessions, tasks, workspace, Owner,
                id => actor?._scheduler.HasActiveOrDispatching(id) == true), workspace);
        }

        public async Task<TrackOverlayDto> MergeOverlayAsync(StoredTrackOverlay stored, long lastActivityAtMs, CancellationToken ct)
        {
            var (activity, workspace) = await ActivityAsync(ct).ConfigureAwait(false);
            var open = track.ClosedAtMs is null;
            var openAsks = open ? asks : [];
            var ask = openAsks.OrderByDescending(a => a.CreatedAtMs)
                .ThenByDescending(a => a.Id, StringComparer.Ordinal).FirstOrDefault();
            var blockedError = activity.BlockingSessions
                .OrderByDescending(s => s.UpdatedAtMs).ThenByDescending(s => s.Id, StringComparer.Ordinal)
                .Select(s => !string.IsNullOrWhiteSpace(s.UnknownLastError) ? s.UnknownLastError
                    : stored.Overlay.HasBlockedSession && stored.BlockedErrorSource is { } source &&
                      source.SessionId == s.Id && source.TurnId == s.UnknownTurnId
                        ? stored.Previews.BlockedSessionError : null)
                .FirstOrDefault(error => !string.IsNullOrWhiteSpace(error));
            var (previewText, previewKind) = TrackOverlayPreview.Select(stored.Previews with
            {
                Ask = ask?.Questions.FirstOrDefault()?.Question,
                BlockedSessionError = blockedError,
                WorkspaceError = activity.WorkspaceFailed ? workspace?.FailureDetail : null
            }, open);
            return stored.Overlay with
            {
                IsWorking = activity.IsWorking, IsAgentWorking = activity.IsAgentWorking,
                IsFlowWorking = activity.IsFlowWorking, IsFlowWaiting = activity.IsFlowWaiting,
                OpenAskCount = openAsks.Count,
                PendingApprovalCount = open ? approvals.Count : 0,
                HasBlockedSession = activity.BlockingSessions.Count > 0,
                WorkspaceFailed = activity.WorkspaceFailed,
                UpdatedAtMs = Math.Max(stored.Overlay.UpdatedAtMs, lastActivityAtMs),
                NotifiableSessions = sessions
                    .Where(s => s.ArchivedAtMs is null && s.LastNotifiableTurnAtMs is not null && Owner(s.Id) is null)
                    .OrderBy(s => s.Id, StringComparer.Ordinal)
                    .Select(s => new NotifiableSessionWatermarkDto(s.Id, s.LastNotifiableTurnAtMs!.Value))
                    .ToArray(),
                PreviewText = previewText,
                PreviewKind = previewKind
            };
        }

        public async Task<TrackStatusDto> StatusAsync(TimeProvider time, CancellationToken ct)
        {
            var (activity, workspace) = await ActivityAsync(ct).ConfigureAwait(false);
            var counts = await QueueCountsAsync(ct).ConfigureAwait(false);
            var liveness = new Dictionary<string, SessionLivenessDto>();
            foreach (var session in sessions.Where(s => s.ArchivedAtMs is null))
                liveness.Add(session.Id, Liveness(session, counts));
            var terminals = actor is null ? await store.ListTerminalsAsync(track.Id, ct).ConfigureAwait(false)
                : actor._terminalLifecycle.Snapshot();
            var mails = await store.ListMailsAsync(track.Id, unreadOnly: true, ct).ConfigureAwait(false);
            return new(track, sessions, tasks, asks, terminals, mails.Count)
            {
                InMemory = this.InMemory, PendingApprovals = approvals, Liveness = liveness,
                ObservedAtMs = time.GetUtcNow().ToUnixTimeMilliseconds(),
                IsAgentWorking = activity.IsAgentWorking, IsFlowWorking = activity.IsFlowWorking, IsFlowWaiting = activity.IsFlowWaiting,
                HasBlockedSession = activity.BlockingSessions.Count > 0,
                WorkspaceFailed = activity.WorkspaceFailed,
                Workspace = workspace is null or { Phase: WorkspacePreparationPhase.Ready } ? null :
                    new(workspace.Phase.ToString().ToLowerInvariant(), workspace.FailureDetail),
                ActiveWatches = actor?._activeWatches.Values.Select(w => new ActiveWatchDto(w.NodeId,
                    w.Progress.ProbeKind, w.Progress.Detail, w.Progress.StartedAtMs, w.Progress.TimeoutAtMs)).ToArray() ?? []
            };
        }

        public async Task<IReadOnlyList<SessionSummaryDto>> ListSessionsAsync(SessionListFilter filter, CancellationToken ct)
        {
            var counts = await QueueCountsAsync(ct).ConfigureAwait(false);
            var summaries = new List<SessionSummaryDto>();
            foreach (var session in sessions.Where(s => (filter.IncludeArchived || s.ArchivedAtMs is null) &&
                         (filter.ParentSessionId is null || s.ParentSessionId == filter.ParentSessionId)))
            {
                var last = (await store.ListSessionTurnsAsync(session.Id, ct).ConfigureAwait(false)).MaxBy(t => t.TurnIndex);
                var task = Owner(session.Id);
                var pending = approvals.Count(a => a.SessionId == session.Id) + asks.Count(a => a.SessionId == session.Id);
                summaries.Add(new(session, session.Status == "queued" ? "running" : session.Status,
                    ReadonlyReason(session, task), Paused(task), last, pending, task?.Id,
                    Liveness(session, counts)));
            }
            return summaries;
        }

        private SessionTaskBindingDto? Binding(AgentSessionDto session, TaskDto? task)
        {
            if (task is null) return null;
            var phase = task.Status.ToString().ToLowerInvariant();
            if (actor?._taskCoordinator.TryGetActiveRun(task.Id, out var active) == true && active.SessionId == session.Id)
            {
                if (session.Status == "stopping") phase = "interrupting";
                else if (session.UnknownReason == "shutdown_unconfirmed") phase = "interrupt_unknown";
                else if (active.Paused) phase = "paused";
            }
            string? waitingReason = null;
            if (phase == "pending")
                waitingReason = task.DependsOn.Any(key => TrackTasks.RequireTask(tasks, track.Id, key).Status != TaskRunStatus.Done)
                    ? "waiting_dependencies" : "waiting_slot";
            return new(task, phase, waitingReason);
        }

        private PendingInteractionDto[] Interactions(AgentSessionDto session, InteropPrincipal principal, AgentSessionDto? caller)
        {
            var canRespond = SessionPolicy.CanAccess(principal, session, caller, write: true, activeTurn: true);
            bool CanRespondTo(string? delegateSessionId) => canRespond &&
                (principal is InteropPrincipal.Human || caller!.IsLead || delegateSessionId == caller.Id);
            return approvals.Where(a => a.SessionId == session.Id).Select(a => new PendingInteractionDto(
                    a.Id, "approval", a.SessionId, a.TurnId, a.ExecutionId, a.Title, a.Options, null,
                    CanRespondTo(a.DelegateSessionId), a.CreatedAtMs, a.ToolName, a.Arguments))
                .Concat(asks.Where(a => a.Status == AskStatus.Open && a.SessionId == session.Id).Select(a =>
                    new PendingInteractionDto(a.Id, "ask", session.Id, a.TurnId, null,
                        a.Questions[0].Question, null, a.Questions, CanRespondTo(a.TargetSessionId), a.CreatedAtMs)))
                .OrderBy(i => i.CreatedAtMs).ToArray();
        }

        public async Task<SessionItemsPageDto> ReadPageAsync(string sessionId, SessionReadQuery query,
            InteropPrincipal principal, AgentSessionDto? caller, CancellationToken ct)
        {
            var session = sessions.FirstOrDefault(s => s.Id == sessionId) ?? throw KernelException.NotFound("Session not found.");
            SessionPolicy.RequireAccess(principal, session, caller, write: false);
            var (items, hasMoreBefore) = await store
                .ListSessionItemsPageAsync(sessionId, query.AfterId, query.Limit, ct, query.Latest, query.BeforeId, query.Kinds)
                .ConfigureAwait(false);
            ActiveTurnState? running = null;
            actor?._scheduler.TryGetActive(sessionId, out running);
            var activeTurn = running?.TurnDto;
            var allTurns = await store.ListSessionTurnsAsync(sessionId, ct).ConfigureAwait(false);
            var lastTurn = allTurns.MaxBy(turn => turn.TurnIndex);
            var pageTurnIds = new HashSet<string>(
                items.Where(item => item.TurnId is not null).Select(item => item.TurnId!), StringComparer.Ordinal);
            if (lastTurn is not null) pageTurnIds.Add(lastTurn.Id);
            if (activeTurn is not null) pageTurnIds.Add(activeTurn.Id);
            var pageTurns = allTurns.Where(turn => pageTurnIds.Contains(turn.Id)).ToArray();
            var task = Owner(sessionId);
            var binding = Binding(session, task);
            var messages = store.SessionMessages;
            var queued = messages is null ? [] : await messages.ListQueueAsync(sessionId, ct).ConfigureAwait(false);
            var queue = queued.Select(message => new QueuedSessionMessageDto(message.Id, message.Content, message.CreatedAtMs,
                message.Delivery switch { "dispatching" => "steering", "unknown" => "unconfirmed", _ => "waiting" },
                message.Attachments.Count == 0 ? null : message.Attachments.Select(image => image.ToDto(track.Id)).ToArray(),
                message.Author)).ToArray();
            var handoffs = messages is null ? [] : await messages.ListHandoffsAsync(sessionId, ct).ConfigureAwait(false);
            var settings = session.Provider.StartsWith("acp:", StringComparison.OrdinalIgnoreCase)
                ? actor?.FindOpenSessionForSettingsCore(sessionId, session.Provider) : null;
            var live = actor?.ReadLivenessCore(session, queue.Length);
            var local = principal is not InteropPrincipal.Session identity || identity.TrackId == track.Id;
            return new(items.Select(item => WithMessageStatus(item, running)).ToArray(),
                activeTurn, session, hasMoreBefore, queue, local && running?.CanSteerQueuedMessages == true, handoffs,
                session.Status == "queued" ? "running" : session.Status, ReadonlyReason(session, task),
                local && session.ArchivedAtMs is not null && track.ClosedAtMs is null && binding is null,
                binding?.Phase == "paused", lastTurn, actor is null ? UnknownDetail(session, false, false, false)
                    : actor.ReadUnknownDetailCore(session), settings?.AvailablePermissionModes,
                ReadActivityCore(running, query.ActivityTurnId, query.AfterSequence), binding, actor?.ReadCapabilitiesCore(session),
                Interactions(session, principal, caller), live?.RuntimeStatus,
                actor?.ReadOpenRuntimeCore(session)?.RuntimeActivity.Tasks.Values.ToArray(),
                AttachmentsSupported: actor?.ReadAttachmentSupportCore(session) == true,
                Turns: pageTurns, McpHealth: live?.McpHealth, LastActivityAtMs: live?.LastActivityAtMs, LastEventKind: live?.LastEventKind);
        }

        public Func<string?, string?> Interpolator(ITemplateCatalog templates, IPolicyVm vm)
        {
            if (actor is not null) return actor.InterpolateFlowTextCore;
            var policy = TrackSnapshotFacts.LoadPolicy(templates, storedSnapshot!, out _);
            return text => TemplateFlow.Interpolate(text, track.TemplateInputs, policy, vm);
        }

        public IReadOnlyList<TaskDto> ProjectTasks(Func<string?, string?> interpolate) =>
            tasks.Select(task => ProjectFlowTask(task, interpolate)).ToArray();

        public async Task<FlowSnapshotDto> FlowAsync(KernelOptions options, Func<string?, string?> interpolate, CancellationToken ct)
        {
            var committed = actor?._flowSpec ?? TrackFlowParser.ParsePersisted(track.FlowSpecJson, track.FlowRev);
            var spec = TrackFlowReconciler.SplitLiveSpec(committed, tasks).LiveSpec;
            var path = new TrackFlowFileStore(options).GetFlowFilePath(track.Id);
            var schedules = store.TrackSchedules is { } clocks
                ? await clocks.ListForTrackAsync(track.Id, includeTerminal: true, ct).ConfigureAwait(false) : [];
            var projection = TrackFlowProjector.BuildProjection(spec, path, tasks, sessions.ToDictionary(s => s.Id),
                schedules, actor?._activeWatches ?? [], interpolate);
            return new(track.FlowRev, path, JsonHelpers.ParseClone(TrackFlowSerializer.SerializeCanonical(spec)), projection);
        }
    }
}

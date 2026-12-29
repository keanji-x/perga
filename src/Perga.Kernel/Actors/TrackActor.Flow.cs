using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel.Events;
using Perga.Kernel.Flow;
using Perga.Kernel.Internal;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.Kernel.Tasks;
using Perga.Kernel.Templates;
using Perga.PolicyVm;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    private readonly TrackFlowFileStore _flowFileStore;
    private bool _flowFileHydrated;
    private readonly Dictionary<string, ActiveWatchState> _activeWatches = new(StringComparer.Ordinal);
    // Keep the committed graph for file projection. Runtime views derive the live graph from task history.
    private FlowSpecDto _flowSpec = new(0, [], FlowConstants.SchemaPointer);

    private FlowSpecDto GetLiveFlowSpecCore() =>
        TrackFlowReconciler.SplitLiveSpec(_flowSpec, _taskCoordinator.Snapshot()).LiveSpec;

    private Task HydrateFlowCoreAsync()
    {
        _flowSpec = TrackFlowParser.ParsePersisted(_track.FlowSpecJson, _track.FlowRev);
        return RecoverClaimedJoinWakesCoreAsync();
    }

    private async Task EnsureFlowFileHydratedCoreAsync(CancellationToken ct)
    {
        if (_flowFileHydrated)
            return;

        _flowFileStore.EnsureSchemaMaterialized();
        await ProjectCommittedFlowFileCoreAsync(ct).ConfigureAwait(false);
        _flowFileHydrated = true;
    }

    private async Task ProjectCommittedFlowFileCoreAsync(CancellationToken ct)
    {
        var canonical = TrackFlowSerializer.SerializeCanonical(_flowSpec);
        var canonicalSha = TrackFlowFileStore.ComputeSha256Hex(canonical);
        try
        {
            var (_, created, _) = _flowFileStore.EnsureFlowFileMaterialized(TrackId, _flowSpec);
            var onDisk = created ? canonicalSha : _flowFileStore.ReadFlowFile(TrackId).Sha256;
            if (onDisk != canonicalSha &&
                !_flowFileStore.TryWriteFlowFileIfUnmodified(TrackId, canonical, _track.FlowFileSha256).Written)
            {
                return;
            }

            if (_track.FlowFileSha256 != canonicalSha)
            {
                await _store.RecordFlowFileHashAsync(TrackId, _track.FlowRev, canonicalSha, ct).ConfigureAwait(false);
                _track = _track with { FlowFileSha256 = canonicalSha };
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            System.Diagnostics.Trace.TraceWarning("Could not project committed flow for Track {0}: {1}", TrackId, ex.Message);
        }
    }

    public Task<FlowSnapshotDto> GetFlowSnapshotAsync(CancellationToken ct = default, InteropPrincipal.Session? authorization = null) =>
        EnqueueAsync(async _ =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            if (authorization is not null)
            {
                RequireMcpToolAccessCore(authorization.SessionId, "perga", KernelMcpToolNames.FlowRead);
                RequireRuntimeBindingCore(authorization);
            }
            await ProjectCommittedFlowFileCoreAsync(ct).ConfigureAwait(false);
            var tasks = _taskCoordinator.Snapshot();
            var liveSpec = TrackFlowReconciler.SplitLiveSpec(_flowSpec, tasks).LiveSpec;
            var projection = await BuildFlowProjectionCoreAsync(liveSpec, tasks, ct).ConfigureAwait(false);
            var spec = JsonHelpers.ParseClone(TrackFlowSerializer.SerializeCanonical(liveSpec));
            return new FlowSnapshotDto(_track.FlowRev, _flowFileStore.GetFlowFilePath(TrackId), spec, projection);
        }, ct);

    public Task<FlowNodeControlResultDto> ControlFlowNodeAsync(
        string nodeId, FlowNodeControlRequest request, InteropPrincipal caller, CancellationToken ct) =>
        EnqueueAsync(async _ =>
        {
            await EnsureHydratedCoreAsync(ct, projectFlowFile: false).ConfigureAwait(false);
            RequireFlowGovernanceCore(caller, KernelMcpToolNames.FlowControl);
            if (_closingTrack || _deletingTrack || _track.ClosedAtMs is not null)
                throw KernelException.Conflict("Cannot control Flow on a closing, closed, or deleting Track.");
            if (request.Action != "probe")
                throw KernelException.InvalidArgument("Flow control action must be 'probe'.");

            var tasks = _taskCoordinator.Snapshot();
            var liveSpec = TrackFlowReconciler.SplitLiveSpec(_flowSpec, tasks).LiveSpec;
            var node = liveSpec.Nodes.FirstOrDefault(node => node.Id == nodeId)
                ?? throw KernelException.NotFound($"Flow node '{nodeId}' not found.");
            var tasksByKey = TrackFlowReconciler.BuildTasksByKey(tasks, includeArchived: false);
            var task = tasksByKey.GetValueOrDefault(nodeId);
            if (node.Do.Kind != "watch")
                throw KernelException.InvalidArgument($"Flow node '{nodeId}' is not a watch.");
            if (node.Canceled || task?.Status == TaskRunStatus.Canceled)
                throw KernelException.Conflict($"Watch '{nodeId}' is canceled. Upsert it to start a new watch.");

            RequirePolicyAvailableCore();
            string effect;
            if (task?.Status == TaskRunStatus.Running && _activeWatches.TryGetValue(task.Id, out var watch) &&
                !watch.Cts.IsCancellationRequested)
            {
                effect = watch.RequestProbe() ? "queued_reprobe" : "probing_now";
            }
            else if (FlowConstants.IsRepeatingWatch(node) && task is { Status: TaskRunStatus.Done } &&
                (task.Outcome == FlowOutcome.Ok || FlowConstants.IsWatchPaused(task)))
            {
                // Once accepted, finish scheduling even if the caller disconnects or event publication fails.
                var lifecycle = _actorShutdownCts.Token;
                var paused = FlowConstants.IsWatchPaused(task);
                try
                {
                    await RearmConvergedWatchesCoreAsync(liveSpec, tasksByKey, NowMs(), lifecycle, task).ConfigureAwait(false);
                }
                finally
                {
                    if (_taskCoordinator.Snapshot().Any(current => current.Id == task.Id && current.Status == TaskRunStatus.Pending && current.Ready))
                        await _taskCoordinator.ScheduleEligibleTasksCoreAsync(lifecycle).ConfigureAwait(false);
                }
                effect = paused ? "resumed" : "probing_now";
            }
            else
            {
                throw KernelException.Conflict(task?.Status is TaskRunStatus.Done or TaskRunStatus.Failed
                    ? $"Watch '{nodeId}' has finished. Upsert it to start a new watch."
                    : $"Watch '{nodeId}' has not started probing. Wait for its trigger or dispatch and retry.");
            }

            var projection = await BuildFlowProjectionCoreAsync(_actorShutdownCts.Token).ConfigureAwait(false);
            return new FlowNodeControlResultDto(nodeId, request.Action, effect, projection.Nodes.Single(node => node.Id == nodeId));
        }, ct);

    public async Task<FlowCommitResultDto> CommitFlowAsync(
        bool dryRun,
        long? expectedFlowRev,
        InteropPrincipal caller,
        CancellationToken ct = default,
        string? content = null,
        JsonElement? opsJson = null)
    {
        var authorization = caller as InteropPrincipal.Session;
        var (result, cleanup) = await EnqueueAsync<(FlowCommitResultDto, Task)>(async _ =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            RequireFlowGovernanceCore(caller, KernelMcpToolNames.FlowCommit);
            if (_track.ClosedAtMs is not null)
                throw KernelException.Conflict("Cannot commit flow on a closed Track.");

            RequirePolicyAvailableCore();
            var tasks = _taskCoordinator.Snapshot();
            var (liveSpec, gcArchivedById) = TrackFlowReconciler.SplitLiveSpec(_flowSpec, tasks);
            string? draftSha;
            var expectedRev = expectedFlowRev;
            FlowSpecDto? parsedSpec;
            IReadOnlyList<FlowValidationErrorDto> errors;
            if (opsJson is { } patch)
            {
                if (content is not null)
                    throw KernelException.InvalidArgument("'content' and 'ops' are mutually exclusive.");
                draftSha = _track.FlowFileSha256;
                if (expectedRev is null)
                    throw KernelException.InvalidArgument("'expectedFlowRev' is required when using 'ops'.");
                if (expectedRev != _track.FlowRev)
                    throw FlowRevisionConflict(expectedRev.Value);
                var (ops, patchErrors) = TrackFlowPatcher.ParseOps(patch);
                var archivedFlowIds = tasks.Where(task => task.ArchivedAtMs is not null && FlowConstants.IsFlowTask(task))
                    .Select(FlowConstants.NodeIdForTask).ToHashSet(StringComparer.Ordinal);
                (parsedSpec, errors) = ops is null
                    ? (null, patchErrors)
                    : TrackFlowPatcher.Apply(liveSpec, ops, archivedFlowIds);
            }
            else
            {
                var (rawText, fileSha) = content is null
                    ? _flowFileStore.ReadFlowFile(TrackId)
                    : (content.TrimStart('\uFEFF'), (string?)null);
                draftSha = fileSha;
                (parsedSpec, errors) = TrackFlowParser.Parse(rawText);
                expectedRev ??= parsedSpec?.Rev;
                if (expectedRev is { } revision && revision != _track.FlowRev)
                    throw FlowRevisionConflict(revision);
                if (parsedSpec is not null && gcArchivedById.Count > 0)
                {
                    parsedSpec = parsedSpec with
                    {
                        Nodes = parsedSpec.Nodes.Where(node =>
                            !gcArchivedById.TryGetValue(node.Id, out var archived) ||
                            !string.Equals(
                                TrackFlowSerializer.SerializeCanonical(new FlowSpecDto(0, [archived])),
                                TrackFlowSerializer.SerializeCanonical(new FlowSpecDto(0, [node])),
                                StringComparison.Ordinal)).ToArray()
                    };
                }
            }

            if (parsedSpec is not null)
            {
                errors = TrackFlowValidator.Validate(
                    parsedSpec, liveSpec, tasks, CollectActiveFlowTaskIdsCore(), _sessions,
                    _track.LeadSessionId, _policy, _policyVm, _track.TemplateInputs, _scheduleCronEvaluator, _timeProvider,
                    workerCatalog: await GetFlowWorkerCatalogCoreAsync(parsedSpec, _policy, _track.TemplateInputs, ct).ConfigureAwait(false),
                    defaultProvider: GetDefaultProviderCore(),
                    allowArchivedReuse: opsJson is not null || parsedSpec.Rev == _track.FlowRev);
                RequireMcpAuthorizationCore(authorization);
                if (errors.Count == 0)
                {
                    // An explicit full-content submission replaces the current Host draft. Keep its hash
                    // so projection and restart recovery still preserve any newer file edit.
                    if (content is not null && !dryRun)
                        draftSha = _flowFileStore.TryReadFlowFile(TrackId)?.Sha256;
                    return await ApplyFlowSpecCoreAsync(liveSpec, parsedSpec, dryRun, draftSha, ct,
                        authorization: authorization).ConfigureAwait(false);
                }
            }

            var projection = await BuildFlowProjectionCoreAsync(ct).ConfigureAwait(false);
            return (new FlowCommitResultDto(false, dryRun, _track.FlowRev, new([], [], [], [], []), errors, projection), Task.CompletedTask);
        }, ct).ConfigureAwait(false);

        await cleanup.ConfigureAwait(false);
        return result;
    }

    private KernelException FlowRevisionConflict(long expectedRev) => KernelException.Conflict(
        $"Flow revision conflict: expected {expectedRev}, current {_track.FlowRev}. Read the current flow using flow_read with format 'spec' or flow.json and retry.");

    private async Task<Task> CancelFlowTaskCoreAsync(TaskDto task, string? reason, CancellationToken ct,
        InteropPrincipal.Session? authorization)
    {
        if (task.ArchivedAtMs is not null)
            return _taskCoordinator.TryGetActiveRun(task.Id, out var stopping)
                ? BeginFlowCancellationCore([stopping], [])
                : Task.CompletedTask;
        var liveSpec = GetLiveFlowSpecCore();
        var node = liveSpec.Nodes.FirstOrDefault(node => node.Id == task.TaskKey);
        if (node is null)
            throw KernelException.Conflict("The flow task has no live node.");
        if (node.Canceled)
        {
            var runs = _taskCoordinator.TryGetActiveRun(task.Id, out var active) ? new[] { active } : [];
            return BeginFlowCancellationCore(runs, [task.TaskKey]);
        }
        if (_track.ClosedAtMs is not null)
            throw KernelException.Conflict("Cannot cancel a Flow node on a closed Track.");

        var proposal = liveSpec with
        {
            Nodes = liveSpec.Nodes.Select(existing => existing.Id == node.Id ? existing with { Canceled = true } : existing).ToArray()
        };
        var (_, cleanup) = await ApplyFlowSpecCoreAsync(liveSpec, proposal, false, _track.FlowFileSha256, ct,
            task.Id, string.IsNullOrWhiteSpace(reason) ? null : reason.Trim(), authorization).ConfigureAwait(false);
        return cleanup;
    }

    private async Task<(FlowCommitResultDto Result, Task Cleanup)> ApplyFlowSpecCoreAsync(
        FlowSpecDto previousSpec, FlowSpecDto proposed, bool dryRun, string? sourceSha, CancellationToken ct,
        string? canceledTaskId = null, string? cancellationReason = null, InteropPrincipal.Session? authorization = null)
    {
        var allTasks = _taskCoordinator.Snapshot();
        // A targeted cancellation commits the node's canceled flag. Normal GC can archive it later.
        var prunedIds = canceledTaskId is null
            ? TrackFlowReconciler.ComputeGcEligibleNodeIds(proposed, allTasks, CollectActiveFlowTaskIdsCore())
            : [];
        var plan = TrackFlowReconciler.ComputePlanDiff(previousSpec, proposed, prunedIds);
        var nextSpec = new FlowSpecDto(
            dryRun ? _track.FlowRev : checked(_track.FlowRev + 1),
            proposed.Nodes.Where(n => !prunedIds.Contains(n.Id)).ToArray(),
            FlowConstants.SchemaPointer);
        var canceledNodes = proposed.Nodes.Where(n => n.Canceled).Select(n => n.Id).ToHashSet(StringComparer.Ordinal);
        var canceledRuns = allTasks.Where(t => canceledNodes.Contains(t.TaskKey) && _taskCoordinator.HasActiveRun(t.Id))
            .Select(t => _taskCoordinator.GetActiveRun(t.Id)).ToArray();
        _taskCoordinator.RequireTasksOutsideVerification(canceledRuns, allowFailedSettlement: true);

        if (dryRun)
        {
            var preview = TrackFlowProjector.BuildProjection(
                nextSpec, _flowFileStore.GetFlowFilePath(TrackId), allTasks, _sessions,
                await ListTrackSchedulesSafeCoreAsync(ct).ConfigureAwait(false), _activeWatches, InterpolateFlowTextCore);
            return (new FlowCommitResultDto(true, true, _track.FlowRev, plan, [], preview), Task.CompletedTask);
        }

        var now = NowMs();
        var tasksByKey = TrackFlowReconciler.BuildTasksByKey(allTasks);
        var proposedById = proposed.Nodes.ToDictionary(n => n.Id, StringComparer.Ordinal);
        var activeIds = nextSpec.Nodes.Select(n => n.Id).ToHashSet(StringComparer.Ordinal);
        var archivedIds = previousSpec.Nodes.Select(n => n.Id).Where(id => !activeIds.Contains(id)).Concat(prunedIds)
            .ToHashSet(StringComparer.Ordinal);
        var upsertedTasks = new List<TaskDto>();
        foreach (var id in archivedIds)
        {
            if (tasksByKey.TryGetValue(id, out var existing) && existing.ArchivedAtMs is null)
            {
                var archived = proposedById.TryGetValue(id, out var canceled) && canceled.Canceled
                    ? TrackFlowReconciler.BuildOrUpdateTaskForNode(TrackId, canceled, existing, now)
                    : existing;
                upsertedTasks.Add(TrackFlowReconciler.ArchiveTaskForGc(archived, now));
            }
            else if (proposedById.TryGetValue(id, out var prunedNewNode))
            {
                var created = CreateTaskForNode(prunedNewNode, existing);
                upsertedTasks.Add(TrackFlowReconciler.ArchiveTaskForGc(created, now));
            }
        }
        var schedules = new List<TrackScheduleDto>();
        var resetClockIds = new HashSet<string>(StringComparer.Ordinal);
        var canceledClocks = archivedIds.Select(FlowConstants.MakeScheduleId).ToList();
        var previousNodes = previousSpec.Nodes.ToDictionary(node => node.Id, StringComparer.Ordinal);
        foreach (var node in nextSpec.Nodes)
        {
            tasksByKey.TryGetValue(node.Id, out var existing);
            if (canceledTaskId is not null && existing?.Id != canceledTaskId)
                continue;
            previousNodes.TryGetValue(node.Id, out var previous);
            if (existing is not null && previous is not null &&
                !TrackFlowValidator.WhenEquals(previous.When, node.When))
                existing = existing with { Ready = false, TriggerRunKey = null };
            var updated = existing is not { ArchivedAtMs: null }
                ? CreateTaskForNode(node, existing)
                : TrackFlowReconciler.BuildOrUpdateTaskForNode(TrackId, node, existing, now, ResolveFlowTaskAccessCore(node), previous);
            if (existing is { ArchivedAtMs: null } && TaskSessionOwnership.OwnsSessionLifecycle(existing) &&
                TaskSessionOwnership.UsesBorrowedSession(updated))
            {
                // Keep the old worker's durable ownership evidence when this node switches to borrowing.
                var archivedId = $"tsk_{Guid.NewGuid():N}";
                upsertedTasks.Add(TrackFlowReconciler.ArchiveTaskForGc(existing with
                    { Id = archivedId, TaskKey = FlowConstants.MakeArchivedTaskKey(archivedId) }, now));
            }
            upsertedTasks.Add(updated);
            var schedule = TrackFlowReconciler.BuildScheduleForNode(TrackId, node, now, _scheduleCronEvaluator, _timeProvider);
            if (schedule is not null)
            {
                if (existing?.ArchivedAtMs is not null)
                    resetClockIds.Add(schedule.Id);
                schedules.Add(node.Source == "template" && _policy is not null
                    ? TemplateFlow.ResolveClockText(schedule, _track with { UpdatedAtMs = now }, _policy, _policyVm)
                    : schedule);
            }
            else
                canceledClocks.Add(FlowConstants.MakeScheduleId(node.Id));
        }

        if (canceledTaskId is not null && cancellationReason is not null)
        {
            var index = upsertedTasks.FindIndex(task => task.Id == canceledTaskId);
            if (index >= 0) upsertedTasks[index] = upsertedTasks[index] with { StatusDetail = cancellationReason };
        }
        var events = await PersistFlowCoreAsync(nextSpec, sourceSha, upsertedTasks, schedules, canceledClocks, now, ct, authorization, resetClockIds)
            .ConfigureAwait(false);
        var cleanup = BeginFlowCancellationCore(canceledRuns, canceledNodes);
        if (canceledTaskId is null && canceledNodes.Count > 0 && cleanup == Task.CompletedTask)
            _ = TrackBackgroundJob(() => TriggerSchedulerAsync(_actorShutdownCts.Token));

        await PublishFlowCommitCoreAsync(events).ConfigureAwait(false);
        await EvaluateFlowAfterTriggersCoreAsync(CancellationToken.None).ConfigureAwait(false);
        await _taskCoordinator.ScheduleEligibleTasksCoreAsync(CancellationToken.None).ConfigureAwait(false);
        await TryPokeLeadForPendingWakesCoreAsync().ConfigureAwait(false);
        var projection = await BuildFlowProjectionCoreAsync(CancellationToken.None).ConfigureAwait(false);
        return (new FlowCommitResultDto(true, false, _track.FlowRev, plan, [], projection), cleanup);

        TaskDto CreateTaskForNode(FlowNodeSpecDto node, TaskDto? archived)
        {
            var created = TrackFlowReconciler.BuildOrUpdateTaskForNode(TrackId, node, null, now, ResolveFlowTaskAccessCore(node));
            if (archived is null)
                return created;

            var blockId = FlowConstants.MakeBlockId(node.Id);
            var nextGeneration = allTasks.Where(t => t.BlockId == blockId || t.TaskKey == node.Id)
                .Select(t => t.Generation).DefaultIfEmpty(0).Max() + 1;
            // Free the unique task key before the replacement upsert can delete the archived row.
            upsertedTasks.Add(archived with { TaskKey = FlowConstants.MakeArchivedTaskKey(archived.Id) });
            return created with { Generation = nextGeneration };
        }
    }

    private Task BeginFlowCancellationCore(TrackTasks.ActiveTaskRunState[] runs, IEnumerable<string> nodeIds)
    {
        foreach (var run in runs) _taskCoordinator.BeginTaskCancellationCore(run);
        var watches = nodeIds.SelectMany(BeginWatchCancellationForNodeCore).ToArray();
        return runs.Length == 0 && watches.Length == 0 ? Task.CompletedTask :
            TrackBackgroundJob(() => FinishFlowCancellationAsync(runs, watches));
    }

    private Task FinishFlowCancellationAsync(TrackTasks.ActiveTaskRunState[] runs, ActiveWatchState[] watches) =>
        Task.WhenAll(runs.Select(FinishCanceledFlowRunAsync).Concat(watches.Select(FinishCanceledFlowWatchAsync)));

    private async Task FinishCanceledFlowRunAsync(TrackTasks.ActiveTaskRunState run)
    {
        try
        {
            await _taskCoordinator.CloseCanceledWorkerAsync(run).ConfigureAwait(false);
            await EnqueueAsync(async _ =>
            {
                if (_taskCoordinator.TryGetActiveRun(run.TaskId, out var current) && ReferenceEquals(current, run))
                {
                    _taskCoordinator.FinalizeCanceledTaskCore(run);
                    var task = _taskCoordinator.RequireTaskCore(run.TaskId);
                    if (TaskSessionOwnership.UsesBorrowedSession(task) && task.SessionId is { } sessionId)
                        await PokeSessionCoreAsync(sessionId).ConfigureAwait(false);
                }
                await EvaluateFlowAfterTriggersCoreAsync(CancellationToken.None).ConfigureAwait(false);
                await _taskCoordinator.ScheduleEligibleTasksCoreAsync(CancellationToken.None).ConfigureAwait(false);
                await TryRunFlowGcCoreAsync(CancellationToken.None).ConfigureAwait(false);
                await TryPokeLeadForPendingWakesCoreAsync().ConfigureAwait(false);
            }, CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            System.Diagnostics.Trace.TraceWarning("Could not finish canceling Flow task {0}: {1}", run.TaskId, ex);
            throw;
        }
    }

    private async Task FinishCanceledFlowWatchAsync(ActiveWatchState watch)
    {
        if (watch.Execution is { } exec)
        {
            try { await exec.ConfigureAwait(false); } catch { }
        }

        await EnqueueAsync(async _ =>
        {
            if (_activeWatches.TryGetValue(watch.TaskId, out var current) && ReferenceEquals(current, watch))
                _activeWatches.Remove(watch.TaskId);
            watch.Cts.Dispose();
            await EvaluateFlowAfterTriggersCoreAsync(CancellationToken.None).ConfigureAwait(false);
            await _taskCoordinator.ScheduleEligibleTasksCoreAsync(CancellationToken.None).ConfigureAwait(false);
            await TryRunFlowGcCoreAsync(CancellationToken.None).ConfigureAwait(false);
            await TryPokeLeadForPendingWakesCoreAsync().ConfigureAwait(false);
        }, CancellationToken.None).ConfigureAwait(false);
    }

    private async Task<EventEnvelopeDto[]> PersistFlowCoreAsync(
        FlowSpecDto nextSpec,
        string? sourceSha,
        IReadOnlyList<TaskDto> tasks,
        IReadOnlyList<TrackScheduleDto> schedules,
        IReadOnlyList<string> canceledClocks,
        long now,
        CancellationToken ct,
        InteropPrincipal.Session? authorization = null,
        IReadOnlySet<string>? resetClockIds = null)
    {
        // Persist the accepted source hash before projecting the canonical file. Hydration can
        // finish an interrupted write only while the file still contains those accepted bytes.
        var canonicalJson = TrackFlowSerializer.SerializeCanonical(nextSpec);
        var nextTrack = _track with
        {
            FlowSpecJson = canonicalJson,
            FlowRev = nextSpec.Rev,
            FlowFileSha256 = sourceSha,
            UpdatedAtMs = now
        };
        EventEnvelopeDto[] events =
        [
            new(null, nextTrack.AreaId, TrackId, KernelEventKinds.TrackUpdated,
                JsonHelpers.ToElement(TemplatePresentation.Project(nextTrack, _policy, _policyVm)), now),
            _taskCoordinator.CreateTaskUpdatedEventCore(now)
        ];
        await _eventHub.EnsureInitializedFromStoreAsync(_store, ct).ConfigureAwait(false);
        var settled = await _store.CommitTrackFlowAsync(nextTrack, _track.FlowRev, tasks, schedules, canceledClocks, events, ct,
            beforeWrite: CaptureMcpWriteFenceCore(authorization),
            settlingTasks: _taskCoordinator.FlowSettlementsCore(tasks), resetClockIds: resetClockIds).ConfigureAwait(false);
        _track = nextTrack;
        _flowSpec = TrackFlowParser.ParsePersisted(canonicalJson, nextSpec.Rev);
        foreach (var task in tasks)
            _taskCoordinator.ReplaceTaskInMemoryCore(task);
        foreach (var (sessionId, result) in settled)
            _taskCoordinator.ApplyTaskSessionSettlementCore(sessionId, result);
        return events;
    }

    private async Task PublishFlowCommitCoreAsync(EventEnvelopeDto[] events)
    {
        await ProjectCommittedFlowFileCoreAsync(CancellationToken.None).ConfigureAwait(false);
        foreach (var evt in events)
            await _eventHub.PublishSyncedAfterStoreWriteAsync(_store, evt, CancellationToken.None).ConfigureAwait(false);
    }

    internal Task<bool> FireFlowScheduleAsync(FiredTrackSchedule due, long now, CancellationToken ct) =>
        EnqueueAsync(async _ =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            if (_track.ClosedAtMs is not null || _store.TrackSchedules is not { } store)
                return false;

            var dueAt = due.DueAtMs;
            var clock = await store.GetAsync(TrackId, due.ScheduleId, ct).ConfigureAwait(false);
            var node = GetLiveFlowSpecCore().Nodes.FirstOrDefault(n => n.Id == due.NodeKey);
            if (node is null || node.Canceled || clock is null || clock.NodeKey != node.Id ||
                clock.State != TrackScheduleStates.Active || clock.NextFireAtMs != dueAt)
                return false;

            var existing = _taskCoordinator.Snapshot().FirstOrDefault(t => t.TaskKey == node.Id && t.ArchivedAtMs is null);
            // A one-shot can arm behind a replaced watch. Dispatch still waits for that watch to exit.
            var canArmBehindOldWatch = clock.CronExpr is null && existing is { Status: TaskRunStatus.Pending, Ready: false };
            var busy = _activeWatches.Values.Any(watch => watch.NodeId == node.Id &&
                    (!canArmBehindOldWatch || watch.TaskId == existing?.Id)) ||
                (existing is not null && (_taskCoordinator.HasActiveRun(existing.Id) ||
                    existing.Status is TaskRunStatus.Running or TaskRunStatus.Verifying ||
                    (existing.Status == TaskRunStatus.Pending && existing.Ready) ||
                    (FlowConstants.IsRepeatingWatch(node) && existing.RunCount > 0)));

            // Busy ticks skip arming without consuming an occurrence toward maxOccurrences.
            var count = busy ? clock.FiredCount : checked(clock.FiredCount + 1);
            var nextFire = clock.CronExpr is { } cron && (clock.MaxOccurrences is null || count < clock.MaxOccurrences)
                ? _scheduleCronEvaluator?.GetNextOccurrenceMs(cron, clock.Timezone, now)
                : null;
            var nextClock = clock with
            {
                FiredCount = count,
                LastFiredAtMs = busy ? clock.LastFiredAtMs : now,
                NextFireAtMs = nextFire,
                State = nextFire is null ? TrackScheduleStates.Done : TrackScheduleStates.Active,
                UpdatedAtMs = now
            };
            var access = busy ? null : ResolveFlowTaskAccessCore(node);
            var scheduledTask = busy ? null : existing ??
                TrackFlowReconciler.BuildOrUpdateTaskForNode(TrackId, node, null, now, access);
            var armed = scheduledTask is null ? null : scheduledTask with
            {
                Access = access ?? scheduledTask.Access,
                Ready = true,
                Status = TaskRunStatus.Pending,
                StatusDetail = null,
                Outcome = FlowOutcome.None,
                OutcomeSummary = null,
                SemanticVerdict = SemanticVerdict.None,
                SemanticNote = null,
                FinishedAtMs = null,
                UpdatedAtMs = now
            };
            var evt = _taskCoordinator.CreateTaskUpdatedEventCore(now);
            if (!await store.CommitFlowFireAsync(nextClock, dueAt, armed, evt, ct).ConfigureAwait(false))
                return false;
            if (armed is not null)
            {
                _taskCoordinator.ReplaceTaskInMemoryCore(armed);
                await _eventHub.PublishSyncedAfterStoreWriteAsync(_store, evt, CancellationToken.None).ConfigureAwait(false);
                await EvaluateFlowAfterTriggersCoreAsync(CancellationToken.None).ConfigureAwait(false);
                await _taskCoordinator.ScheduleEligibleTasksCoreAsync(CancellationToken.None).ConfigureAwait(false);
            }
            await TryPokeLeadForPendingWakesCoreAsync().ConfigureAwait(false);
            return true;
        }, ct);

    private Task<FlowProjectionDto> BuildFlowProjectionCoreAsync(CancellationToken ct)
    {
        var tasks = _taskCoordinator.Snapshot();
        return BuildFlowProjectionCoreAsync(TrackFlowReconciler.SplitLiveSpec(_flowSpec, tasks).LiveSpec, tasks, ct);
    }

    private async Task<FlowProjectionDto> BuildFlowProjectionCoreAsync(
        FlowSpecDto liveSpec, IReadOnlyList<TaskDto> tasks, CancellationToken ct)
    {
        var schedules = await ListTrackSchedulesSafeCoreAsync(ct).ConfigureAwait(false);
        return TrackFlowProjector.BuildProjection(
            liveSpec,
            _flowFileStore.GetFlowFilePath(TrackId),
            tasks,
            _sessions,
            schedules,
            _activeWatches,
            InterpolateFlowTextCore);
    }

    private async Task<IReadOnlyList<TrackScheduleDto>> ListTrackSchedulesSafeCoreAsync(CancellationToken ct)
    {
        if (_store.TrackSchedules is not { } scheduleStore)
        {
            return [];
        }

        return await scheduleStore.ListForTrackAsync(TrackId, includeTerminal: true, ct).ConfigureAwait(false);
    }

    private async Task OnTaskSettledFlowHookCoreAsync(TaskDto settledTask, CancellationToken ct)
    {
        if (GetLiveFlowSpecCore().Nodes.Count == 0)
        {
            return;
        }

        var armedAny = await EvaluateFlowAfterTriggersCoreAsync(ct).ConfigureAwait(false);
        if (armedAny)
        {
            await _taskCoordinator.ScheduleEligibleTasksCoreAsync(ct).ConfigureAwait(false);
        }

        await TryRunFlowGcCoreAsync(ct).ConfigureAwait(false);
        await TryPokeLeadForPendingWakesCoreAsync().ConfigureAwait(false);
    }

    private async Task TryPokeLeadForPendingWakesCoreAsync()
    {
        try
        {
            await _scheduler.PokeLeadAsync().ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            System.Diagnostics.Trace.TraceWarning("Could not check pending Lead wakes for Track {0}: {1}", TrackId, ex);
        }
    }

    private async Task<bool> EvaluateFlowAfterTriggersCoreAsync(CancellationToken ct)
    {
        var tasks = _taskCoordinator.Snapshot();
        var liveSpec = TrackFlowReconciler.SplitLiveSpec(_flowSpec, tasks).LiveSpec;
        if (liveSpec.Nodes.Count == 0 || _closingTrack || _deletingTrack || _track.ClosedAtMs is not null)
        {
            ScheduleWatchRearmCore(null);
            return false;
        }

        var tasksByKey = TrackFlowReconciler.BuildTasksByKey(tasks, includeArchived: false);
        var now = NowMs();
        var armedAny = false;

        foreach (var node in liveSpec.Nodes)
        {
            if (node.Canceled || node.When?.After is not { Count: > 0 } afterList)
            {
                continue;
            }

            if (!tasksByKey.TryGetValue(node.Id, out var task))
            {
                continue;
            }

            if (_taskCoordinator.HasActiveRun(task.Id) || _activeWatches.ContainsKey(task.Id) ||
                (FlowConstants.IsRepeatingWatch(node) && (task.Status == TaskRunStatus.Done || FlowConstants.IsWatchPaused(task))) ||
                task.Status is TaskRunStatus.Running or TaskRunStatus.Verifying)
            {
                continue;
            }

            var waveKey = FlowConstants.SatisfiedWaveKey(afterList, tasksByKey);
            if (waveKey is null)
            {
                if (task.Status == TaskRunStatus.Pending && (task.Ready || task.TriggerRunKey is not null))
                {
                    var disarmed = task with { Ready = false, TriggerRunKey = null, UpdatedAtMs = now };
                    await _taskCoordinator.PersistAndEmitTaskUpdatedCoreAsync(disarmed, now, ct).ConfigureAwait(false);
                    _taskCoordinator.ReplaceTaskInMemoryCore(disarmed);
                    tasksByKey[node.Id] = disarmed;
                }
                continue;
            }

            if (string.Equals(task.TriggerRunKey, waveKey, StringComparison.Ordinal))
            {
                // Already triggered for this exact upstream wave.
                continue;
            }

            var armed = task with
            {
                Access = ResolveFlowTaskAccessCore(node) ?? task.Access,
                Ready = true,
                Status = TaskRunStatus.Pending,
                StatusDetail = null,
                Outcome = FlowOutcome.None,
                OutcomeSummary = null,
                SemanticVerdict = SemanticVerdict.None,
                SemanticNote = null,
                TriggerRunKey = waveKey,
                StartedAtMs = null,
                FinishedAtMs = null,
                UpdatedAtMs = now
            };
            await _taskCoordinator.PersistAndEmitTaskUpdatedCoreAsync(armed, now, ct).ConfigureAwait(false);
            _taskCoordinator.ReplaceTaskInMemoryCore(armed);
            tasksByKey[node.Id] = armed;
            armedAny = true;
        }

        return await RearmConvergedWatchesCoreAsync(liveSpec, tasksByKey, now, ct).ConfigureAwait(false) || armedAny;
    }

    private async Task TryRunFlowGcCoreAsync(CancellationToken ct)
    {
        var tasks = _taskCoordinator.Snapshot();
        var liveSpec = TrackFlowReconciler.SplitLiveSpec(_flowSpec, tasks).LiveSpec;
        var eligible = TrackFlowReconciler.ComputeGcEligibleNodeIds(liveSpec, tasks, CollectActiveFlowTaskIdsCore());
        if (eligible.Count == 0)
            return;

        var now = NowMs();
        var archivedTasks = tasks.Where(task => task.ArchivedAtMs is null && eligible.Contains(task.TaskKey))
            .Select(task => TrackFlowReconciler.ArchiveTaskForGc(task, now))
            .ToArray();
        var canceledClocks = eligible.Select(FlowConstants.MakeScheduleId).ToArray();
        var evt = _taskCoordinator.CreateTaskUpdatedEventCore(now);
        await _eventHub.EnsureInitializedFromStoreAsync(_store, ct).ConfigureAwait(false);
        var settled = await _store.ArchiveFlowTasksAsync(TrackId, archivedTasks, canceledClocks, evt, ct,
            _taskCoordinator.FlowSettlementsCore(archivedTasks)).ConfigureAwait(false);
        foreach (var task in archivedTasks)
            _taskCoordinator.ReplaceTaskInMemoryCore(task);
        foreach (var (sessionId, result) in settled)
            _taskCoordinator.ApplyTaskSessionSettlementCore(sessionId, result);
        await _eventHub.PublishSyncedAfterStoreWriteAsync(_store, evt, CancellationToken.None).ConfigureAwait(false);
    }

    private AccessMode? ResolveFlowTaskAccessCore(FlowNodeSpecDto node) =>
        FlowTaskRouting.ResolveAccess(node, _policy, _policyVm, _track.TemplateInputs, _sessions);

    private string? InterpolateFlowTextCore(string? text) =>
        TemplateFlow.Interpolate(text, _track.TemplateInputs, _policy, _policyVm);

    private TaskDto ProjectFlowTaskCore(TaskDto task) => ProjectFlowTask(task, InterpolateFlowTextCore);

    private static TaskDto ProjectFlowTask(TaskDto task, Func<string?, string?> interpolate) =>
        !FlowConstants.IsFlowTask(task) ? task : task with
        {
            GoalOrCmd = interpolate(task.GoalOrCmd) ?? task.GoalOrCmd,
            Acceptance = interpolate(task.Acceptance)
        };

    private TaskDto InterpolateFlowTaskForExecutionCore(TaskDto task)
    {
        if (!FlowConstants.IsFlowTask(task))
        {
            return task;
        }

        GateSpecDto? gate = task.Gate;
        if (gate is { Steps.Count: > 0 })
        {
            gate = gate with
            {
                Steps = gate.Steps
                    .Select(s => s with { Cmd = InterpolateFlowTextCore(s.Cmd) ?? s.Cmd })
                    .ToArray()
            };
        }

        return ProjectFlowTaskCore(task) with { Gate = gate };
    }

    private bool HasPendingFlowTaskForSessionCore(string sessionId) =>
        _taskCoordinator.Snapshot().Any(task => task.Status == TaskRunStatus.Pending && task.Ready &&
            ((task.Kind == "flow_wake" && FlowConstants.IsFlowTask(task)) || (FlowConstants.IsFlowSessionReuse(task) && ReadTaskDispatchSessionCore(task)?.Id == sessionId)));

    private AgentSessionDto? ReadTaskDispatchSessionCore(TaskDto task)
    {
        var id = FlowConstants.IsFlowSessionReuse(task) ? task.Context!.Value.GetProperty("targetSession").GetString() : task.SessionId;
        return id is not null && _sessions.TryGetValue(id, out var session) ? session : null;
    }

    private HashSet<string> CollectActiveFlowTaskIdsCore()
    {
        var set = new HashSet<string>(_taskCoordinator.ActiveRuns.Select(run => run.TaskId), StringComparer.Ordinal);
        foreach (var id in _activeWatches.Keys)
        {
            set.Add(id);
        }

        return set;
    }

    private void RequireFlowGovernanceCore(InteropPrincipal caller, string toolName)
    {
        if (caller is InteropPrincipal.Human)
        {
            return;
        }

        var session = (InteropPrincipal.Session)caller;
        if (session.TrackId != TrackId)
        {
            throw KernelException.Forbidden("The caller belongs to another Track.");
        }

        var current = RequireInteropCore(session, write: true)!;
        if (current.Id != _track.LeadSessionId || current.ArchivedAtMs is not null)
            throw KernelException.Forbidden("Only the current Track Lead can manage Flow.");
        RequireGovernanceSessionCore(session.SessionId, toolName);
    }

}

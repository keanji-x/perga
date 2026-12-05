using System.Globalization;
using System.Text.Json;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Events;
using Perga.Kernel.Flow;
using Perga.Kernel.Internal;
using Perga.Kernel.Ports;
using Perga.Kernel.Tasks;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    // ------------------- Parent Flow `compact` & `mail` Runners -------------------

    private async Task StartFlowCompactRunCoreAsync(TaskDto task, CancellationToken ct)
    {
        var resuming = task.Status == TaskRunStatus.Running;
        FlowCompactRunState state;
        if (resuming && task.Meta is { ValueKind: JsonValueKind.Object } meta)
        {
            state = JsonHelpers.Deserialize<FlowCompactRunState>(meta)
                ?? throw new InvalidOperationException($"Persisted flow_compact state for task '{task.Id}' is invalid.");
        }
        else
        {
            var node = _flowSpec.Nodes.First(n => n.Id == task.TaskKey);
            var action = FlowCompactAction.Interpolate(node, InterpolateFlowTextCore);
            state = new FlowCompactRunState(FlowCompactPhases.PendingStart, action, TargetTrackId: action.TrackId);
        }

        IDisposable? admission = null;
        if (!string.Equals(state.Phase, FlowCompactPhases.AwaitingRecovery, StringComparison.Ordinal))
        {
            admission = _options.DispatchAdmission.TryEnter();
            if (admission is null) return;
        }

        var parent = _track;
        var running = task;
        EventEnvelopeDto? evt = null;
        try
        {
            if (!resuming)
            {
                var now = NowMs();
                running = task with
                {
                    RunCount = checked(task.RunCount + 1),
                    Status = TaskRunStatus.Running,
                    StatusDetail = null,
                    Outcome = FlowOutcome.None,
                    OutcomeSummary = null,
                    Meta = JsonHelpers.ToElement(state),
                    StartedAtMs = now,
                    FinishedAtMs = null,
                    UpdatedAtMs = now
                };
                evt = _taskCoordinator.CreateTaskUpdatedEventCore(now);
                await _eventHub.EnsureInitializedFromStoreAsync(_store, ct).ConfigureAwait(false);
                await _store.UpsertTaskAsync(running, evt, ct).ConfigureAwait(false);
                _taskCoordinator.ReplaceTaskInMemoryCore(running);
            }

            var runCts = CancellationTokenSource.CreateLinkedTokenSource(_actorShutdownCts.Token);
            var active = new TrackTasks.ActiveTaskRunState(task.Id, running.RunCount, null, runCts);
            _taskCoordinator.RegisterActiveRun(active);
            var runToken = runCts.Token;
            active.Execution = TrackBackgroundJob(async () =>
            {
                await RunFlowCompactInBackgroundAsync(parent, running, state, admission, runToken).ConfigureAwait(false);
            });
        }
        catch
        {
            admission?.Dispose();
            throw;
        }

        if (evt is not null)
        {
            try
            {
                await _eventHub.PublishSyncedAfterStoreWriteAsync(_store, evt, _actorShutdownCts.Token).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                System.Diagnostics.Trace.TraceWarning("Could not publish compact startup for task {0}: {1}", task.Id, ex);
            }
        }
    }

    private async Task RunFlowCompactInBackgroundAsync(
        TrackDto parent,
        TaskDto running,
        FlowCompactRunState state,
        IDisposable? admission,
        CancellationToken ct)
    {
        try
        {
            if (string.Equals(state.Phase, FlowCompactPhases.AwaitingRecovery, StringComparison.Ordinal) &&
                state.TargetTrackId is not null && state.TargetSessionId is not null && state.TargetEpoch is not null)
            {
                admission?.Dispose();
                admission = null;
                await AwaitChildRecoveryAndSettleAsync(parent, running, state, ct).ConfigureAwait(false);
                return;
            }

            if (string.Equals(state.Phase, FlowCompactPhases.Compacting, StringComparison.Ordinal) &&
                state.TargetTrackId is { } prevTrackId &&
                state.TargetSessionId is { } prevSessionId &&
                state.TargetEpoch is { } prevEpoch)
            {
                var inspection = await _flowCrossTrackActions.InspectChildCompactionAsync(
                    parent.Id, prevTrackId, prevSessionId, prevEpoch, running.StartedAtMs, checkCompletedTurn: true, ct)
                    .ConfigureAwait(false);
                switch (inspection.Status)
                {
                    case FlowCompactRecoveryStatus.RecoveredResetContext:
                    case FlowCompactRecoveryStatus.RecoveredCompacted:
                        await SettleFlowCompactAsync(running, TaskRunStatus.Done, FlowOutcome.Ok, inspection.Detail, prevTrackId, prevSessionId)
                            .ConfigureAwait(false);
                        return;
                    case FlowCompactRecoveryStatus.RecoveredReconnected:
                        await SettleFlowCompactAsync(running, TaskRunStatus.Failed, FlowOutcome.Attention, inspection.Detail, prevTrackId, prevSessionId)
                            .ConfigureAwait(false);
                        return;
                    case FlowCompactRecoveryStatus.Unavailable:
                        await SettleFlowCompactAsync(running, TaskRunStatus.Failed, FlowOutcome.Blocked, inspection.Detail, prevTrackId, prevSessionId)
                            .ConfigureAwait(false);
                        return;
                    case FlowCompactRecoveryStatus.StillUnknown:
                    {
                        var waitingState = state with { Phase = FlowCompactPhases.AwaitingRecovery, Detail = inspection.Detail };
                        await UpdateFlowCompactProgressAsync(running, waitingState, inspection.Detail).ConfigureAwait(false);
                        admission?.Dispose();
                        admission = null;
                        await AwaitChildRecoveryAndSettleAsync(parent, running, waitingState, ct).ConfigureAwait(false);
                        return;
                    }
                    case FlowCompactRecoveryStatus.NotStartedIdle:
                        break;
                }
            }

            FlowCompactResult result;
            try
            {
                result = await _flowCrossTrackActions.CompactChildLeadAsync(
                    parent,
                    state.Action,
                    (targetTrackId, targetSessionId, targetEpoch, token) =>
                        UpdateFlowCompactProgressAsync(running,
                            state with
                            {
                                Phase = FlowCompactPhases.Compacting,
                                TargetTrackId = targetTrackId,
                                TargetSessionId = targetSessionId,
                                TargetEpoch = targetEpoch
                            },
                            statusDetail: null,
                            token),
                    ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex)
            {
                result = FlowCompactResult.Failed(state.TargetTrackId, state.TargetSessionId, ex.Message);
            }

            if (_actorShutdownCts.IsCancellationRequested || ct.IsCancellationRequested)
                return;

            switch (result.Kind)
            {
                case FlowCompactOutcomeKind.Compacted:
                case FlowCompactOutcomeKind.Skipped:
                    await SettleFlowCompactAsync(running, TaskRunStatus.Done, FlowOutcome.Ok, result.Summary,
                        result.TargetTrackId ?? state.TargetTrackId, result.TargetSessionId).ConfigureAwait(false);
                    return;

                case FlowCompactOutcomeKind.Failed:
                    await SettleFlowCompactAsync(running, TaskRunStatus.Failed, FlowOutcome.Attention, result.Summary,
                        result.TargetTrackId ?? state.TargetTrackId, result.TargetSessionId).ConfigureAwait(false);
                    return;

                case FlowCompactOutcomeKind.Blocked:
                    await SettleFlowCompactAsync(running, TaskRunStatus.Failed, FlowOutcome.Blocked, result.Summary,
                        result.TargetTrackId ?? state.TargetTrackId, result.TargetSessionId).ConfigureAwait(false);
                    return;

                case FlowCompactOutcomeKind.AwaitingRecovery:
                {
                    var waitingState = state with
                    {
                        Phase = FlowCompactPhases.AwaitingRecovery,
                        TargetTrackId = result.TargetTrackId ?? state.TargetTrackId,
                        TargetSessionId = result.TargetSessionId ?? state.TargetSessionId,
                        TargetEpoch = result.TargetEpoch ?? state.TargetEpoch,
                        Detail = result.Summary
                    };
                    await UpdateFlowCompactProgressAsync(running, waitingState, result.Summary).ConfigureAwait(false);
                    admission?.Dispose();
                    admission = null;
                    await AwaitChildRecoveryAndSettleAsync(parent, running, waitingState, ct).ConfigureAwait(false);
                    return;
                }
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested || _actorShutdownCts.IsCancellationRequested)
        {
        }
        catch (Exception ex) when (!_actorShutdownCts.IsCancellationRequested)
        {
            await SettleFlowCompactAsync(running, TaskRunStatus.Failed, FlowOutcome.Attention, ex.Message,
                state.TargetTrackId, state.TargetSessionId).ConfigureAwait(false);
        }
        finally
        {
            admission?.Dispose();
        }
    }

    private async Task AwaitChildRecoveryAndSettleAsync(
        TrackDto parent,
        TaskDto running,
        FlowCompactRunState state,
        CancellationToken ct)
    {
        if (state.TargetTrackId is not { } targetTrackId ||
            state.TargetSessionId is not { } targetSessionId ||
            state.TargetEpoch is not { } recordedEpoch)
        {
            await SettleFlowCompactAsync(running, TaskRunStatus.Failed, FlowOutcome.Blocked,
                "Cannot await target session recovery because target metadata is missing.", state.TargetTrackId, state.TargetSessionId)
                .ConfigureAwait(false);
            return;
        }

        // Subscribe before inspecting state so no recovery transition can be missed.
        using var subscription = _eventHub.Subscribe(targetTrackId);
        while (!ct.IsCancellationRequested && !_actorShutdownCts.IsCancellationRequested)
        {
            var inspection = await _flowCrossTrackActions.InspectChildCompactionAsync(
                parent.Id, targetTrackId, targetSessionId, recordedEpoch, running.StartedAtMs, checkCompletedTurn: false, ct)
                .ConfigureAwait(false);

            switch (inspection.Status)
            {
                case FlowCompactRecoveryStatus.RecoveredResetContext:
                case FlowCompactRecoveryStatus.RecoveredCompacted:
                    await SettleFlowCompactAsync(running, TaskRunStatus.Done, FlowOutcome.Ok, inspection.Detail,
                        targetTrackId, targetSessionId).ConfigureAwait(false);
                    return;

                case FlowCompactRecoveryStatus.RecoveredReconnected:
                    await SettleFlowCompactAsync(running, TaskRunStatus.Failed, FlowOutcome.Attention, inspection.Detail,
                        targetTrackId, targetSessionId).ConfigureAwait(false);
                    return;

                case FlowCompactRecoveryStatus.Unavailable:
                    await SettleFlowCompactAsync(running, TaskRunStatus.Failed, FlowOutcome.Blocked, inspection.Detail,
                        targetTrackId, targetSessionId).ConfigureAwait(false);
                    return;
            }

            while (!ct.IsCancellationRequested && !_actorShutdownCts.IsCancellationRequested)
            {
                var evt = await subscription.Reader.ReadAsync(ct).ConfigureAwait(false);
                if (evt.Kind is KernelEventKinds.SessionUpdated or KernelEventKinds.TrackUpdated or KernelEventKinds.TrackDeleted)
                {
                    break;
                }
            }
        }
    }

    private async Task<bool> UpdateFlowCompactProgressAsync(
        TaskDto running,
        FlowCompactRunState state,
        string? statusDetail,
        CancellationToken ct = default)
    {
        if (_actorShutdownCts.IsCancellationRequested) return false;
        return await EnqueueAsync(async _ =>
        {
            if (!_taskCoordinator.TryGetActiveRun(running.Id, out var active) ||
                active.Settling || active.RunCount != running.RunCount)
                return false;

            var now = NowMs();
            var updated = _taskCoordinator.RequireTaskCore(running.Id) with
            {
                StatusDetail = statusDetail,
                Meta = JsonHelpers.ToElement(state),
                UpdatedAtMs = now
            };
            await _taskCoordinator.PersistAndEmitTaskUpdatedCoreAsync(updated, now, ct).ConfigureAwait(false);
            _taskCoordinator.ReplaceTaskInMemoryCore(updated);
            return true;
        }, ct).ConfigureAwait(false);
    }

    private async Task SettleFlowCompactAsync(
        TaskDto running,
        TaskRunStatus status,
        FlowOutcome outcome,
        string summary,
        string? targetTrackId,
        string? targetSessionId)
    {
        if (_actorShutdownCts.IsCancellationRequested) return;
        await EnqueueAsync(async _ =>
        {
            if (!_taskCoordinator.TryGetActiveRun(running.Id, out var active) ||
                active.Settling || active.RunCount != running.RunCount)
                return;

            var now = NowMs();
            var settled = _taskCoordinator.RequireTaskCore(running.Id) with
            {
                Status = status,
                Outcome = outcome,
                OutcomeSummary = summary,
                StatusDetail = outcome == FlowOutcome.Ok ? null : summary,
                Meta = JsonHelpers.ToElement(new { targetTrackId, targetSessionId }),
                FinishedAtMs = now,
                UpdatedAtMs = now
            };
            await _taskCoordinator.PersistAndEmitTaskSettlementCoreAsync(settled, now, CancellationToken.None,
                suppressDefaultWake: outcome == FlowOutcome.Ok, activeRun: active).ConfigureAwait(false);
            await OnTaskSettledFlowHookCoreAsync(settled, CancellationToken.None).ConfigureAwait(false);
        }, CancellationToken.None).ConfigureAwait(false);
    }

    private async Task StartFlowMailRunCoreAsync(TaskDto task, CancellationToken ct)
    {
        var admission = _options.DispatchAdmission.TryEnter();
        if (admission is null) return;

        var parent = _track;
        var running = task;
        EventEnvelopeDto? evt = null;
        try
        {
            // The interpolated mail payload must replay unchanged if the host stops before settlement.
            if (task.Status != TaskRunStatus.Running)
            {
                var node = _flowSpec.Nodes.First(n => n.Id == task.TaskKey);
                var action = FlowMailAction.Interpolate(node, InterpolateFlowTextCore);
                var now = NowMs();
                running = task with
                {
                    RunCount = checked(task.RunCount + 1),
                    Status = TaskRunStatus.Running,
                    StatusDetail = null,
                    Outcome = FlowOutcome.None,
                    OutcomeSummary = null,
                    Meta = JsonHelpers.ToElement(action),
                    StartedAtMs = now,
                    FinishedAtMs = null,
                    UpdatedAtMs = now
                };
                evt = _taskCoordinator.CreateTaskUpdatedEventCore(now);
                await _eventHub.EnsureInitializedFromStoreAsync(_store, ct).ConfigureAwait(false);
                await _store.UpsertTaskAsync(running, evt, ct).ConfigureAwait(false);
                _taskCoordinator.ReplaceTaskInMemoryCore(running);
            }

            var runCts = CancellationTokenSource.CreateLinkedTokenSource(_actorShutdownCts.Token);
            var active = new TrackTasks.ActiveTaskRunState(task.Id, running.RunCount, null, runCts);
            _taskCoordinator.RegisterActiveRun(active);
            var runToken = runCts.Token;
            active.Execution = TrackBackgroundJob(async () =>
            {
                using (admission)
                    await RunFlowMailInBackgroundAsync(parent, running, runToken).ConfigureAwait(false);
            });
        }
        catch
        {
            admission.Dispose();
            throw;
        }

        if (evt is not null)
        {
            try
            {
                await _eventHub.PublishSyncedAfterStoreWriteAsync(_store, evt, _actorShutdownCts.Token).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                System.Diagnostics.Trace.TraceWarning("Could not publish mail startup for task {0}: {1}", task.Id, ex);
            }
        }
    }

    private async Task RunFlowMailInBackgroundAsync(TrackDto parent, TaskDto running, CancellationToken ct)
    {
        MailDto? mail = null;
        string? targetTrackId = null;
        string? error = null;
        try
        {
            var action = JsonHelpers.Deserialize<FlowDoSpecDto>(running.Meta!.Value)!;
            targetTrackId = action.ToTrackId;
            mail = await _flowCrossTrackActions.SendMailAsync(parent, running.TaskKey, running.Id, running.RunCount, action, ct)
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return;
        }
        catch (Exception ex)
        {
            error = ex.Message;
        }

        if (_actorShutdownCts.IsCancellationRequested) return;

        await EnqueueAsync(async _ =>
        {
            if (!_taskCoordinator.TryGetActiveRun(running.Id, out var active) ||
                active.Settling || active.RunCount != running.RunCount)
                return;

            var now = NowMs();
            var settled = _taskCoordinator.RequireTaskCore(running.Id) with
            {
                Status = mail is not null ? TaskRunStatus.Done : TaskRunStatus.Failed,
                Outcome = mail is not null ? FlowOutcome.Ok : FlowOutcome.Attention,
                OutcomeSummary = mail is not null ? $"Sent mail '{mail.Id}' to Track '{mail.ToTrackId}'." : error,
                StatusDetail = error,
                Meta = mail is not null
                    ? JsonHelpers.ToElement(new { targetTrackId = mail.ToTrackId, mailId = mail.Id })
                    : JsonHelpers.ToElement(new { targetTrackId }),
                FinishedAtMs = now,
                UpdatedAtMs = now
            };
            await _taskCoordinator.PersistAndEmitTaskSettlementCoreAsync(settled, now, CancellationToken.None,
                suppressDefaultWake: mail is not null, activeRun: active).ConfigureAwait(false);
            await OnTaskSettledFlowHookCoreAsync(settled, CancellationToken.None).ConfigureAwait(false);
        }, CancellationToken.None).ConfigureAwait(false);
    }

    // ------------------- Child-Side Flow Compaction Execution & Inspection -------------------

    internal Task<FlowCompactResult> CompactLeadForParentFlowAsync(
        string parentTrackId,
        FlowDoSpecDto action,
        Func<string, string, int, CancellationToken, Task<bool>> onCompactionReserved,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var tcs = new TaskCompletionSource<FlowCompactResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        _ = TrackBackgroundJob(async () =>
        {
            try
            {
                var result = await ExecuteCompactLeadForParentFlowAsync(parentTrackId, action, onCompactionReserved, ct)
                    .ConfigureAwait(false);
                tcs.TrySetResult(result);
            }
            catch (OperationCanceledException ex)
            {
                tcs.TrySetCanceled(ex.CancellationToken);
            }
            catch (Exception ex)
            {
                tcs.TrySetException(ex);
            }
        });

        // Do not detach with WaitAsync(ct): once provider compaction starts, parent must keep its
        // DispatchAdmission lease and cancellation barrier until the child compaction actually ends.
        return tcs.Task;
    }

    private async Task<FlowCompactResult> ExecuteCompactLeadForParentFlowAsync(
        string parentTrackId,
        FlowDoSpecDto action,
        Func<string, string, int, CancellationToken, Task<bool>> onCompactionReserved,
        CancellationToken parentCt)
    {
        var startedAtTimestamp = _timeProvider.GetTimestamp();
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(_actorShutdownCts.Token);
        deadline.CancelAfter(_options.SessionCompactionTimeout);
        var compactCt = deadline.Token;
        using var preProviderCts = CancellationTokenSource.CreateLinkedTokenSource(parentCt, compactCt);
        var preProviderCt = preProviderCts.Token;
        Interlocked.Increment(ref _inFlightExternalOps);
        try
        {
            return await RunWithMailboxReservationAsync(ReserveAsync, RunAsync, ReleaseAsync).ConfigureAwait(false);
        }
        finally
        {
            Interlocked.Decrement(ref _inFlightExternalOps);
        }

        async Task<(AgentSessionDto? Session, int HandoverTurnIndex, FlowCompactResult? Immediate)> ReserveAsync()
        {
            preProviderCt.ThrowIfCancellationRequested();
            await EnsureHydratedCoreAsync(preProviderCt).ConfigureAwait(false);
            if (!string.Equals(_track.OriginTrackId, parentTrackId, StringComparison.Ordinal))
            {
                return (null, 0, FlowCompactResult.Blocked(TrackId, _track.LeadSessionId,
                    $"Track '{TrackId}' is not a direct child of Track '{parentTrackId}'."));
            }

            if (_track.ClosedAtMs is not null || _closingTrack || _deletingTrack)
            {
                return (null, 0, FlowCompactResult.Blocked(TrackId, _track.LeadSessionId,
                    $"Target Track '{TrackId}' is closed."));
            }

            if (_track.LeadSessionId is not { } leadId || !_sessions.TryGetValue(leadId, out var lead))
            {
                return (null, 0, FlowCompactResult.Blocked(TrackId, _track.LeadSessionId,
                    $"Target Track '{TrackId}' has no active Lead session."));
            }

            if (lead.ArchivedAtMs is not null)
            {
                return (null, 0, FlowCompactResult.Blocked(TrackId, leadId,
                    $"Target Lead session '{leadId}' is archived.", lead.Epoch));
            }

            var normalizedProvider = SessionLaunchValidator.NormalizeProvider(lead.Provider);
            if (!string.Equals(normalizedProvider, "codex", StringComparison.Ordinal))
            {
                return (null, 0, FlowCompactResult.Blocked(TrackId, leadId,
                    $"Flow compaction supports only Codex Lead sessions (target provider is '{lead.Provider}').", lead.Epoch));
            }

            if (_runtimes.IsShutdownUnconfirmed(leadId) || _scheduler.IsRecovering(leadId) || lead.Status == "unknown")
            {
                return (null, 0, FlowCompactResult.Blocked(TrackId, leadId,
                    $"Target Lead session '{leadId}' requires recovery before compaction.", lead.Epoch));
            }

            if (_scheduler.IsOccupied(lead) || await _scheduler.HasQueuedMessageAsync(lead, preProviderCt).ConfigureAwait(false))
            {
                return (null, 0, FlowCompactResult.Failed(TrackId, leadId,
                    $"Target Lead session '{leadId}' is busy (status: {lead.Status}); compaction did not preempt it.", lead.Epoch));
            }

            if (action.MinIdle is not null)
            {
                if (!FlowSyntax.TryParseDuration(action.MinIdle, out var minIdleSpan, allowDays: true))
                {
                    return (null, 0, FlowCompactResult.Blocked(TrackId, leadId,
                        $"Invalid compact minIdle duration '{action.MinIdle}'.", lead.Epoch));
                }

                var turns = await _store.ListSessionTurnsAsync(leadId, preProviderCt).ConfigureAwait(false);
                var epochTurns = turns.Where(t => t.Epoch == lead.Epoch).ToArray();
                if (epochTurns.Any(t => string.Equals(t.Status, "running", StringComparison.OrdinalIgnoreCase) ||
                                        string.Equals(t.Status, "queued", StringComparison.OrdinalIgnoreCase) ||
                                        string.Equals(t.Status, "verifying", StringComparison.OrdinalIgnoreCase)))
                {
                    return (null, 0, FlowCompactResult.Failed(TrackId, leadId,
                        $"Target Lead session '{leadId}' has an in-flight turn; compaction did not preempt it.", lead.Epoch));
                }

                long? lastCompletedAtMs = null;
                foreach (var turn in epochTurns)
                {
                    if (turn.CompletedAtMs is { } completed && (lastCompletedAtMs is null || completed > lastCompletedAtMs.Value))
                    {
                        lastCompletedAtMs = completed;
                    }
                }

                if (lastCompletedAtMs is null)
                {
                    return (null, 0, FlowCompactResult.Skipped(TrackId, leadId, lead.Epoch,
                        "Skipped: target session has no completed turn in the current epoch."));
                }

                var elapsedMs = NowMs() - lastCompletedAtMs.Value;
                if (elapsedMs < (long)minIdleSpan.TotalMilliseconds)
                {
                    return (null, 0, FlowCompactResult.Skipped(TrackId, leadId, lead.Epoch,
                        $"Skipped: target session idle duration ({FlowCompactAction.FormatElapsed(elapsedMs)}) is below minIdle ({action.MinIdle})."));
                }
            }

            if (action.MinContextUsageRatio is { } minRatio)
            {
                var verifiedRatio = ResolveVerifiedCompactionContextUsageRatioCore(lead);
                if (verifiedRatio is null)
                {
                    return (null, 0, FlowCompactResult.Skipped(TrackId, leadId, lead.Epoch,
                        "Skipped: target session context usage is unavailable or invalidated for the current resumable session, model, and epoch."));
                }

                if (verifiedRatio.Value < minRatio)
                {
                    return (null, 0, FlowCompactResult.Skipped(TrackId, leadId, lead.Epoch,
                        $"Skipped: target session context usage ({(verifiedRatio.Value * 100d).ToString("0.#", CultureInfo.InvariantCulture)}%) is below minContextUsageRatio ({(minRatio * 100d).ToString("0.#", CultureInfo.InvariantCulture)}%)."));
                }
            }

            if (string.IsNullOrWhiteSpace(lead.NativeThreadId) && !_runtimes.TryGetOpen(leadId, out _))
            {
                return (null, 0, FlowCompactResult.Skipped(TrackId, leadId, lead.Epoch,
                    "Skipped: target session has no resumable conversation context to compact."));
            }

            if (lead.ReconnectInvalidated && !_runtimes.TryGetOpen(leadId, out _))
            {
                return (null, 0, FlowCompactResult.Blocked(TrackId, leadId,
                    $"Target Lead session '{leadId}' cannot be resumed for compaction.", lead.Epoch));
            }

            try
            {
                RequireResumeWorkspaceCore(lead);
            }
            catch (KernelException ex)
            {
                return (null, 0, FlowCompactResult.Blocked(TrackId, leadId, ex.Message, lead.Epoch));
            }

            preProviderCt.ThrowIfCancellationRequested();
            var turnIdx = NextTurnIndexCore(leadId);
            _scheduler.BeginCompacting(leadId);
            return (lead, turnIdx, null);
        }

        async Task<FlowCompactResult> RunAsync((AgentSessionDto? Session, int HandoverTurnIndex, FlowCompactResult? Immediate) preparation)
        {
            if (preparation.Immediate is { } immediate)
                return immediate;

            var session = preparation.Session!;
            var sessionId = session.Id;
            var providerCompactionAttempted = false;
            try
            {
                if (!await onCompactionReserved(TrackId, sessionId, session.Epoch, preProviderCt).ConfigureAwait(false))
                {
                    if (parentCt.IsCancellationRequested)
                        throw new OperationCanceledException(parentCt);
                    return FlowCompactResult.Blocked(TrackId, sessionId,
                        "Parent flow_compact run is no longer active.", session.Epoch);
                }

                var startCheck = await EnqueueAsync<FlowCompactResult?>(async _ =>
                {
                    preProviderCt.ThrowIfCancellationRequested();
                    if (!string.Equals(_track.OriginTrackId, parentTrackId, StringComparison.Ordinal))
                        return FlowCompactResult.Blocked(TrackId, sessionId,
                            $"Track '{TrackId}' is no longer a direct child of Track '{parentTrackId}'.", session.Epoch);
                    if (_track.ClosedAtMs is not null || _closingTrack || _deletingTrack)
                        return FlowCompactResult.Blocked(TrackId, sessionId,
                            $"Target Track '{TrackId}' was closed before compaction started.", session.Epoch);
                    var current = RequireSessionCore(sessionId);
                    if (current.ArchivedAtMs is not null || current.Epoch != session.Epoch)
                        return FlowCompactResult.Blocked(TrackId, sessionId,
                            $"Target Lead session '{sessionId}' changed before compaction started.", current.Epoch);

                    var now = NowMs();
                    await PersistAndEmitSessionUpdatedCoreAsync(current with { Status = "compacting", UpdatedAtMs = now }, now, preProviderCt)
                        .ConfigureAwait(false);
                    return null;
                }, preProviderCt).ConfigureAwait(false);
                if (startCheck is not null)
                    return startCheck;

                var oldAgent = await GetOrOpenAgentSessionCoreAsync(session, null, preProviderCt).ConfigureAwait(false);
                var contextBinding = _runtimes.Get(sessionId).ContextUsage;
                var native = await oldAgent.ResolveNativeCompactSupportAsync(preProviderCt).AsTask().WaitAsync(preProviderCt).ConfigureAwait(false);
                if (!native)
                {
                    return FlowCompactResult.Failed(TrackId, sessionId,
                        "Target Codex session does not support native compaction.", session.Epoch);
                }

                var preCheck = await EnqueueAsync(_ =>
                {
                    preProviderCt.ThrowIfCancellationRequested();
                    if (!string.Equals(_track.OriginTrackId, parentTrackId, StringComparison.Ordinal))
                        return Task.FromResult<FlowCompactResult?>(FlowCompactResult.Blocked(TrackId, sessionId,
                            $"Track '{TrackId}' is no longer a direct child of Track '{parentTrackId}'.", session.Epoch));
                    if (_track.ClosedAtMs is not null || _closingTrack || _deletingTrack)
                        return Task.FromResult<FlowCompactResult?>(FlowCompactResult.Blocked(TrackId, sessionId,
                            $"Target Track '{TrackId}' was closed before compaction started.", session.Epoch));
                    var current = RequireSessionCore(sessionId);
                    if (current.ArchivedAtMs is not null || current.Epoch != session.Epoch)
                        return Task.FromResult<FlowCompactResult?>(FlowCompactResult.Blocked(TrackId, sessionId,
                            $"Target Lead session '{sessionId}' changed before compaction started.", current.Epoch));
                    return Task.FromResult<FlowCompactResult?>(null);
                }, preProviderCt).ConfigureAwait(false);
                if (preCheck is not null)
                    return preCheck;

                providerCompactionAttempted = true;
                var (compactedSession, summary) = await ExecuteNativeCompactTurnAsync(
                    sessionId,
                    oldAgent,
                    contextBinding,
                    preparation.HandoverTurnIndex,
                    startedAtTimestamp,
                    deadline,
                    validateBeforePersist: null,
                    compactCt).ConfigureAwait(false);

                var postCheck = await EnqueueAsync(_ =>
                {
                    if (!string.Equals(_track.OriginTrackId, parentTrackId, StringComparison.Ordinal) ||
                        _track.ClosedAtMs is not null || _closingTrack || _deletingTrack ||
                        (_sessions.TryGetValue(sessionId, out var latest) && latest.ArchivedAtMs is not null))
                    {
                        return Task.FromResult<FlowCompactResult?>(FlowCompactResult.Blocked(TrackId, sessionId,
                            $"Target Track '{TrackId}' or Lead session '{sessionId}' was closed or archived during compaction.",
                            compactedSession.Epoch));
                    }
                    return Task.FromResult<FlowCompactResult?>(null);
                }, CancellationToken.None).ConfigureAwait(false);
                return postCheck ?? FlowCompactResult.Compacted(TrackId, sessionId, compactedSession.Epoch, summary);
            }
            catch (OperationCanceledException) when (parentCt.IsCancellationRequested && !providerCompactionAttempted)
            {
                throw new OperationCanceledException(parentCt);
            }
            catch (OperationCanceledException ex) when (!_actorShutdownCts.IsCancellationRequested &&
                (deadline.IsCancellationRequested || ex is NativeCompactionTimeoutException))
            {
                if (!providerCompactionAttempted)
                {
                    return FlowCompactResult.Failed(TrackId, sessionId,
                        "Compaction timed out before starting provider compaction.", session.Epoch);
                }

                await EnqueueAsync(async _ =>
                {
                    await MarkSessionUnknownCoreAsync(RequireSessionCore(sessionId), "stream_lost",
                        lastError: "Provider compaction timed out.").ConfigureAwait(false);
                }, CancellationToken.None).ConfigureAwait(false);
                return FlowCompactResult.AwaitingRecovery(TrackId, sessionId, session.Epoch,
                    "Provider compaction timed out. Waiting for target session recovery.");
            }
            catch (OperationCanceledException) when (_actorShutdownCts.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                var sessionUnknown = await EnqueueAsync(_ =>
                {
                    var current = _sessions.GetValueOrDefault(sessionId);
                    return Task.FromResult(current?.Status == "unknown" || _runtimes.IsShutdownUnconfirmed(sessionId));
                }, CancellationToken.None).ConfigureAwait(false);
                if (sessionUnknown)
                {
                    return FlowCompactResult.AwaitingRecovery(TrackId, sessionId, session.Epoch,
                        $"Compaction left target session in unknown state: {ex.Message}");
                }
                return FlowCompactResult.Failed(TrackId, sessionId, ex.Message, session.Epoch);
            }
        }

        async Task ReleaseAsync((AgentSessionDto? Session, int HandoverTurnIndex, FlowCompactResult? Immediate) preparation)
        {
            if (preparation.Session is not { } session || _actorShutdownCts.IsCancellationRequested)
                return;

            var sessionId = session.Id;
            _scheduler.EndCompacting(sessionId);
            var current = RequireSessionCore(sessionId);
            if (!await MarkShutdownUnconfirmedIfNeededAsync(sessionId).ConfigureAwait(false) && current.Status == "compacting")
            {
                current = current with { Status = "idle", UpdatedAtMs = NowMs() };
                await PersistAndEmitSessionUpdatedCoreAsync(current, current.UpdatedAtMs, CancellationToken.None)
                    .ConfigureAwait(false);
            }
            if (_track.ClosedAtMs is not null || _closingTrack || _deletingTrack || current.ArchivedAtMs is not null)
            {
                ScheduleSessionRuntimeCloseCore(sessionId, revokeToken: true);
            }
            else
            {
                await PokeSessionCoreAsync(sessionId).ConfigureAwait(false);
            }
        }
    }

    internal Task<FlowCompactRecoveryInspection> InspectChildCompactionForParentFlowAsync(
        string parentTrackId,
        string targetSessionId,
        int recordedEpoch,
        long? taskStartedAtMs,
        bool checkCompletedTurn,
        CancellationToken ct) =>
        EnqueueAsync(async _ =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            if (!string.Equals(_track.OriginTrackId, parentTrackId, StringComparison.Ordinal) ||
                _track.ClosedAtMs is not null || _closingTrack || _deletingTrack)
            {
                return new FlowCompactRecoveryInspection(FlowCompactRecoveryStatus.Unavailable,
                    $"Target Track '{TrackId}' is closed or no longer a direct child of Track '{parentTrackId}'.");
            }

            if (!string.Equals(_track.LeadSessionId, targetSessionId, StringComparison.Ordinal) ||
                !_sessions.TryGetValue(targetSessionId, out var session) ||
                session.ArchivedAtMs is not null)
            {
                return new FlowCompactRecoveryInspection(FlowCompactRecoveryStatus.Unavailable,
                    $"Target Lead session '{targetSessionId}' is unavailable or archived.");
            }

            if (session.Status == "unknown" || _runtimes.IsShutdownUnconfirmed(targetSessionId) || _scheduler.IsRecovering(targetSessionId))
            {
                return new FlowCompactRecoveryInspection(FlowCompactRecoveryStatus.StillUnknown,
                    session.UnknownLastError ?? "Target session is awaiting recovery.");
            }

            if (session.Epoch > recordedEpoch)
            {
                return new FlowCompactRecoveryInspection(FlowCompactRecoveryStatus.RecoveredResetContext,
                    "Target session recovered with reset_context; context cleared.");
            }

            var turns = await _store.ListSessionTurnsAsync(targetSessionId, ct).ConfigureAwait(false);
            var compactedAfterStart = turns.Any(t =>
                t.Epoch == recordedEpoch &&
                string.Equals(t.Status, "completed", StringComparison.OrdinalIgnoreCase) &&
                (taskStartedAtMs is null || (t.StartedAtMs ?? t.CompletedAtMs ?? 0) >= taskStartedAtMs.Value) &&
                string.Equals(JsonHelpers.GetStringProperty(t.Input, "kind"), "native_compact", StringComparison.Ordinal));
            if (compactedAfterStart)
            {
                return new FlowCompactRecoveryInspection(FlowCompactRecoveryStatus.RecoveredCompacted,
                    "Target session native compaction completed.");
            }

            if (checkCompletedTurn)
            {
                return new FlowCompactRecoveryInspection(FlowCompactRecoveryStatus.NotStartedIdle,
                    "Target session compaction had not started before restart.");
            }

            return new FlowCompactRecoveryInspection(FlowCompactRecoveryStatus.RecoveredReconnected,
                "Compaction timed out; target session reconnected without confirmed compaction.");
        }, ct);
}

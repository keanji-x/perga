using System.Text.Json;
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
            // Once provider compaction begins, child execution is bounded by SessionCompactionTimeout
            // plus mailbox release overhead, so cancellation waiting must not time out earlier.
            var cancelWaitTimeout = _options.SessionCompactionTimeout + _options.SessionStartupTimeout;
            var active = new TrackTasks.ActiveTaskRunState(task.Id, running.RunCount, null, runCts, cancelWaitTimeout);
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
                    parent.Id, prevTrackId, prevSessionId, prevEpoch, state.TargetTurnIndex, running.StartedAtMs, ct)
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
                        if (!await UpdateFlowCompactProgressAsync(running, waitingState, inspection.Detail, ct).ConfigureAwait(false))
                            return;
                        admission?.Dispose();
                        admission = null;
                        await AwaitChildRecoveryAndSettleAsync(parent, running, waitingState, ct).ConfigureAwait(false);
                        return;
                    }
                }
            }

            FlowCompactResult result;
            var reservedTurnIndex = state.TargetTurnIndex;
            try
            {
                result = await _flowCrossTrackActions.CompactChildLeadAsync(
                    parent,
                    state.Action,
                    (targetTrackId, targetSessionId, targetEpoch, targetTurnIndex, token) =>
                    {
                        reservedTurnIndex = targetTurnIndex;
                        return UpdateFlowCompactProgressAsync(running,
                            state with
                            {
                                Phase = FlowCompactPhases.Compacting,
                                TargetTrackId = targetTrackId,
                                TargetSessionId = targetSessionId,
                                TargetEpoch = targetEpoch,
                                TargetTurnIndex = targetTurnIndex
                            },
                            statusDetail: null,
                            token);
                    },
                    ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested || _actorShutdownCts.IsCancellationRequested)
            {
                return;
            }
            catch (ObjectDisposedException) when (_actorShutdownCts.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex) when (!_actorShutdownCts.IsCancellationRequested)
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
                        TargetTurnIndex = reservedTurnIndex,
                        Detail = result.Summary
                    };
                    if (!await UpdateFlowCompactProgressAsync(running, waitingState, result.Summary, ct).ConfigureAwait(false))
                        return;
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
        catch (ObjectDisposedException) when (_actorShutdownCts.IsCancellationRequested)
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
                parent.Id, targetTrackId, targetSessionId, recordedEpoch, state.TargetTurnIndex, running.StartedAtMs, ct)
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
            if (_actorShutdownCts.IsCancellationRequested ||
                !_taskCoordinator.TryGetActiveRun(running.Id, out var active) ||
                active.Settling || active.RunCount != running.RunCount)
                return false;

            var now = NowMs();
            var updated = _taskCoordinator.RequireTaskCore(running.Id) with
            {
                StatusDetail = statusDetail,
                Meta = JsonHelpers.ToElement(state),
                UpdatedAtMs = now
            };
            var evt = _taskCoordinator.CreateTaskUpdatedEventCore(now);
            await _eventHub.EnsureInitializedFromStoreAsync(_store, ct).ConfigureAwait(false);
            await _store.UpsertTaskAsync(updated, evt, ct).ConfigureAwait(false);
            _taskCoordinator.ReplaceTaskInMemoryCore(updated);
            try
            {
                await _eventHub.PublishSyncedAfterStoreWriteAsync(_store, evt, _actorShutdownCts.Token).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                System.Diagnostics.Trace.TraceWarning("Could not publish compact progress for task {0}: {1}", running.Id, ex);
            }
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
            if (_actorShutdownCts.IsCancellationRequested ||
                !_taskCoordinator.TryGetActiveRun(running.Id, out var active) ||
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
        catch (OperationCanceledException) when (ct.IsCancellationRequested || _actorShutdownCts.IsCancellationRequested)
        {
            return;
        }
        catch (ObjectDisposedException) when (_actorShutdownCts.IsCancellationRequested)
        {
            return;
        }
        catch (Exception ex) when (!_actorShutdownCts.IsCancellationRequested)
        {
            error = ex.Message;
        }

        if (_actorShutdownCts.IsCancellationRequested || ct.IsCancellationRequested) return;

        await EnqueueAsync(async _ =>
        {
            if (_actorShutdownCts.IsCancellationRequested ||
                !_taskCoordinator.TryGetActiveRun(running.Id, out var active) ||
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
}

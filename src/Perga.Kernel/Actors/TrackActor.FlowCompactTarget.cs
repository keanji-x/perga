using System.Globalization;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Flow;
using Perga.Kernel.Internal;
using Perga.Kernel.Ports;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    // ------------------- Child-Side Flow Compaction Execution & Inspection -------------------

    internal Task<FlowCompactResult> CompactLeadForParentFlowAsync(
        string parentTrackId,
        FlowDoSpecDto action,
        Func<string, string, int, int, CancellationToken, Task<bool>> onCompactionReserved,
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

    private FlowCompactResult? ValidateCompactionTargetInMailboxCore(
        string parentTrackId,
        string sessionId,
        int expectedEpoch,
        bool checkEpoch,
        string stage)
    {
        if (!string.Equals(_track.OriginTrackId, parentTrackId, StringComparison.Ordinal))
            return FlowCompactResult.Blocked(TrackId, sessionId,
                $"Track '{TrackId}' is no longer a direct child of Track '{parentTrackId}'.", expectedEpoch);
        if (_track.ClosedAtMs is not null || _closingTrack || _deletingTrack)
            return FlowCompactResult.Blocked(TrackId, sessionId,
                $"Target Track '{TrackId}' was closed {stage}.", expectedEpoch);
        if (!string.Equals(_track.LeadSessionId, sessionId, StringComparison.Ordinal))
            return FlowCompactResult.Blocked(TrackId, sessionId,
                $"Target Track '{TrackId}' Lead session changed {stage}.", expectedEpoch);
        if (!_sessions.TryGetValue(sessionId, out var current) || current.ArchivedAtMs is not null ||
            (checkEpoch && current.Epoch != expectedEpoch))
            return FlowCompactResult.Blocked(TrackId, sessionId,
                $"Target Lead session '{sessionId}' changed {stage}.", current?.Epoch ?? expectedEpoch);
        return null;
    }

    private async Task<FlowCompactResult> ExecuteCompactLeadForParentFlowAsync(
        string parentTrackId,
        FlowDoSpecDto action,
        Func<string, string, int, int, CancellationToken, Task<bool>> onCompactionReserved,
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
                // Persist child "compacting" status BEFORE recording Parent Phase="compacting" so a
                // crash can never leave Parent in Phase="compacting" while Child is still "idle".
                var startCheck = await EnqueueAsync<FlowCompactResult?>(async _ =>
                {
                    preProviderCt.ThrowIfCancellationRequested();
                    if (ValidateCompactionTargetInMailboxCore(parentTrackId, sessionId, session.Epoch, checkEpoch: true,
                            "before compaction started") is { } blocked)
                        return blocked;

                    var current = RequireSessionCore(sessionId);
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
                    return Task.FromResult(ValidateCompactionTargetInMailboxCore(parentTrackId, sessionId, session.Epoch,
                        checkEpoch: true, "before compaction started"));
                }, preProviderCt).ConfigureAwait(false);
                if (preCheck is not null)
                    return preCheck;

                if (!await onCompactionReserved(TrackId, sessionId, session.Epoch, preparation.HandoverTurnIndex, preProviderCt).ConfigureAwait(false))
                {
                    if (parentCt.IsCancellationRequested)
                        throw new OperationCanceledException(parentCt);
                    return FlowCompactResult.Blocked(TrackId, sessionId,
                        "Parent flow_compact run is no longer active.", session.Epoch);
                }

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
                    Task.FromResult(ValidateCompactionTargetInMailboxCore(parentTrackId, sessionId, compactedSession.Epoch,
                        checkEpoch: false, "during compaction")),
                    CancellationToken.None).ConfigureAwait(false);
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
                    var sessionUnknown = await EnqueueAsync(_ =>
                    {
                        var current = _sessions.GetValueOrDefault(sessionId);
                        return Task.FromResult(current?.Status == "unknown" || _runtimes.IsShutdownUnconfirmed(sessionId));
                    }, CancellationToken.None).ConfigureAwait(false);
                    if (sessionUnknown)
                    {
                        return FlowCompactResult.AwaitingRecovery(TrackId, sessionId, session.Epoch,
                            "Compaction timed out while preparing target session; waiting for target session recovery.");
                    }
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
        int? recordedTurnIndex,
        long? taskStartedAtMs,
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
                (recordedTurnIndex is { } turnIdx
                    ? t.TurnIndex >= turnIdx
                    : taskStartedAtMs is null || (t.StartedAtMs ?? t.CompletedAtMs ?? 0) >= taskStartedAtMs.Value) &&
                string.Equals(JsonHelpers.GetStringProperty(t.Input, "kind"), "native_compact", StringComparison.Ordinal));
            if (compactedAfterStart)
            {
                return new FlowCompactRecoveryInspection(FlowCompactRecoveryStatus.RecoveredCompacted,
                    "Target session native compaction completed.");
            }

            return new FlowCompactRecoveryInspection(FlowCompactRecoveryStatus.RecoveredReconnected,
                "Target session reconnected or returned to idle without confirmed compaction.");
        }, ct);
}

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
        string compactKey,
        Func<string, string, int, int, CancellationToken, Task<bool>> onCompactionReserved,
        Func<string, string, int, string, CancellationToken, Task<bool>>? onAwaitingRecovery,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var tcs = new TaskCompletionSource<FlowCompactResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        _ = TrackBackgroundJob(async () =>
        {
            try
            {
                var result = await ExecuteCompactLeadForParentFlowAsync(
                    parentTrackId, action, compactKey, onCompactionReserved, onAwaitingRecovery, ct)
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

    private FlowCompactResult? ValidateCompactionReadyWithOpenRuntimeCore(
        string parentTrackId,
        AgentSessionDto reservedSession,
        IAgentSession expectedAgent,
        FlowDoSpecDto action,
        string stage)
    {
        if (ValidateCompactionTargetInMailboxCore(parentTrackId, reservedSession.Id, reservedSession.Epoch,
                checkEpoch: true, stage) is { } blocked)
            return blocked;

        var current = RequireSessionCore(reservedSession.Id);
        if (current.ConfigVersion != reservedSession.ConfigVersion ||
            !_runtimes.TryGetOpen(reservedSession.Id, out var open) ||
            !ReferenceEquals(open.Agent, expectedAgent) ||
            !HasCurrentContextConfigurationCore(current, open))
        {
            return FlowCompactResult.Skipped(TrackId, reservedSession.Id, current.Epoch,
                $"Skipped: target session configuration or runtime changed {stage}.");
        }

        if (!string.IsNullOrWhiteSpace(current.NativeThreadId) &&
            !string.IsNullOrWhiteSpace(open.Agent.NativeThreadId) &&
            !string.Equals(open.Agent.NativeThreadId, current.NativeThreadId, StringComparison.Ordinal))
        {
            return action.MinContextUsageRatio is not null
                ? FlowCompactResult.Skipped(TrackId, reservedSession.Id, current.Epoch,
                    "Skipped: target session context usage is unavailable or invalidated for the current resumable session, model, and epoch.")
                : FlowCompactResult.Blocked(TrackId, reservedSession.Id,
                    $"Target Lead session '{reservedSession.Id}' resumed a different native thread {stage}.", current.Epoch);
        }

        if (action.MinContextUsageRatio is { } minRatio)
        {
            var verifiedRatio = ResolveVerifiedCompactionContextUsageRatioCore(current);
            if (verifiedRatio is null)
            {
                return FlowCompactResult.Skipped(TrackId, reservedSession.Id, current.Epoch,
                    "Skipped: target session context usage is unavailable or invalidated for the current resumable session, model, and epoch.");
            }

            if (verifiedRatio.Value < minRatio)
            {
                return FlowCompactResult.Skipped(TrackId, reservedSession.Id, current.Epoch,
                    $"Skipped: target session context usage ({(verifiedRatio.Value * 100d).ToString("0.#", CultureInfo.InvariantCulture)}%) is below minContextUsageRatio ({(minRatio * 100d).ToString("0.#", CultureInfo.InvariantCulture)}%).");
            }
        }

        return null;
    }

    private async Task<FlowCompactResult> ExecuteCompactLeadForParentFlowAsync(
        string parentTrackId,
        FlowDoSpecDto action,
        string compactKey,
        Func<string, string, int, int, CancellationToken, Task<bool>> onCompactionReserved,
        Func<string, string, int, string, CancellationToken, Task<bool>>? onAwaitingRecovery,
        CancellationToken parentCt)
    {
        var startedAtTimestamp = _timeProvider.GetTimestamp();
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(_actorShutdownCts.Token);
        deadline.CancelAfter(_options.SessionCompactionTimeout);
        var compactCt = deadline.Token;
        using var preProviderCts = CancellationTokenSource.CreateLinkedTokenSource(parentCt, compactCt);
        var preProviderCt = preProviderCts.Token;
        var outcomeUnknown = false;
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
                // Open the runtime and confirm native compaction support before persisting child "compacting"
                // status so a crash during startup/probing does not leave a spurious "unknown" session.
                var oldAgent = await GetOrOpenAgentSessionCoreAsync(session, null, preProviderCt).ConfigureAwait(false);
                var contextBinding = _runtimes.Get(sessionId).ContextUsage;
                var native = await oldAgent.ResolveNativeCompactSupportAsync(preProviderCt).AsTask().WaitAsync(preProviderCt).ConfigureAwait(false);
                if (!native)
                {
                    return FlowCompactResult.Failed(TrackId, sessionId,
                        "Target Codex session does not support native compaction.", session.Epoch);
                }

                // Re-validate eligibility and confirmed runtime configuration (including effective default model/effort)
                // while keeping the child idle until the parent persists its reservation.
                var preReserveCheck = await EnqueueAsync<FlowCompactResult?>(_ =>
                {
                    preProviderCt.ThrowIfCancellationRequested();
                    return Task.FromResult(ValidateCompactionReadyWithOpenRuntimeCore(parentTrackId, session, oldAgent, action,
                        "before compaction started"));
                }, preProviderCt).ConfigureAwait(false);
                if (preReserveCheck is not null)
                    return preReserveCheck;

                if (!await onCompactionReserved(TrackId, sessionId, session.Epoch, preparation.HandoverTurnIndex, preProviderCt).ConfigureAwait(false))
                {
                    if (parentCt.IsCancellationRequested)
                        throw new OperationCanceledException(parentCt);
                    return FlowCompactResult.Blocked(TrackId, sessionId,
                        "Parent flow_compact run is no longer active.", session.Epoch);
                }

                // Re-check inside the child mailbox immediately after awaiting the parent mailbox, persist
                // child Status="compacting", and initiate provider CompactAsync synchronously inside the same
                // single-writer mailbox turn so no Lead switch, archive, close, or config update can commit
                // between check and dispatch. BootRecoveryRepository atomically reconciles a crash before
                // Status="compacting" (child still idle -> parent resets to pending_start) vs after
                // Status="compacting" (parent promoted to awaiting_recovery while child becomes unknown).
                // Wait with CancellationToken.None so parentCt cannot detach the waiter after CompactAsync starts.
                var (preDispatchCheck, startedCompactTask) = await EnqueueAsync<(FlowCompactResult? Stop, Task<NativeCompactResult>? CompactTask)>(async _ =>
                {
                    preProviderCt.ThrowIfCancellationRequested();
                    if (ValidateCompactionReadyWithOpenRuntimeCore(parentTrackId, session, oldAgent, action,
                            "before compaction started") is { } stop)
                        return (stop, null);

                    var remaining = _options.SessionCompactionTimeout - _timeProvider.GetElapsedTime(startedAtTimestamp);
                    if (remaining <= TimeSpan.Zero) deadline.Cancel();
                    compactCt.ThrowIfCancellationRequested();

                    var current = RequireSessionCore(sessionId);
                    var now = NowMs();
                    await PersistAndEmitSessionUpdatedCoreAsync(current with { Status = "compacting", UpdatedAtMs = now }, now, CancellationToken.None)
                        .ConfigureAwait(false);

                    // Re-check cancellation, live runtime configuration, and deadline after the awaited status
                    // write so a canceled, drifted, or expired run never dispatches provider compaction.
                    preProviderCt.ThrowIfCancellationRequested();
                    if (ValidateCompactionReadyWithOpenRuntimeCore(parentTrackId, session, oldAgent, action,
                            "before compaction started") is { } postWriteStop)
                        return (postWriteStop, null);
                    remaining = _options.SessionCompactionTimeout - _timeProvider.GetElapsedTime(startedAtTimestamp);
                    if (remaining <= TimeSpan.Zero) deadline.Cancel();
                    compactCt.ThrowIfCancellationRequested();

                    providerCompactionAttempted = true;
                    return (null, oldAgent.CompactAsync(remaining, compactCt));
                }, CancellationToken.None).ConfigureAwait(false);
                if (preDispatchCheck is not null)
                    return preDispatchCheck;

                var (compactedSession, summary) = await ExecuteNativeCompactTurnAsync(
                    sessionId,
                    oldAgent,
                    contextBinding,
                    preparation.HandoverTurnIndex,
                    startedAtTimestamp,
                    deadline,
                    validateBeforePersist: null,
                    compactCt,
                    flowCompactKey: compactKey,
                    startedCompactTask: startedCompactTask).ConfigureAwait(false);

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
                        return FlowCompactResult.Blocked(TrackId, sessionId,
                            $"Target Lead session '{sessionId}' requires recovery before compaction.", session.Epoch);
                    }
                    return FlowCompactResult.Failed(TrackId, sessionId,
                        "Compaction timed out before starting provider compaction.", session.Epoch);
                }

                outcomeUnknown = true;
                const string timeoutDetail = "Provider compaction timed out. Waiting for target session recovery.";
                await PersistParentAwaitingRecoveryAsync(timeoutDetail).ConfigureAwait(false);
                await EnqueueAsync(async _ =>
                {
                    await MarkSessionUnknownCoreAsync(RequireSessionCore(sessionId), "stream_lost",
                        lastError: "Provider compaction timed out.").ConfigureAwait(false);
                }, CancellationToken.None).ConfigureAwait(false);
                return FlowCompactResult.AwaitingRecovery(TrackId, sessionId, session.Epoch, timeoutDetail);
            }
            catch (NativeCompactionOutcomeUnknownException ex) when (!_actorShutdownCts.IsCancellationRequested)
            {
                outcomeUnknown = true;
                var unknownDetail = $"Compaction outcome is unknown; waiting for target session recovery: {ex.Message}";
                await PersistParentAwaitingRecoveryAsync(unknownDetail).ConfigureAwait(false);
                await EnqueueAsync(async _ =>
                {
                    await MarkSessionUnknownCoreAsync(RequireSessionCore(sessionId), "stream_lost",
                        lastError: ex.Message).ConfigureAwait(false);
                }, CancellationToken.None).ConfigureAwait(false);
                return FlowCompactResult.AwaitingRecovery(TrackId, sessionId, session.Epoch, unknownDetail);
            }
            catch (OperationCanceledException) when (_actorShutdownCts.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                var sessionUnknown = await EnqueueAsync(async _ =>
                {
                    if (await MarkShutdownUnconfirmedIfNeededAsync(sessionId).ConfigureAwait(false))
                        return true;
                    var current = _sessions.GetValueOrDefault(sessionId);
                    return current?.Status == "unknown" || _runtimes.IsShutdownUnconfirmed(sessionId);
                }, CancellationToken.None).ConfigureAwait(false);
                if (sessionUnknown)
                {
                    if (!providerCompactionAttempted)
                    {
                        return FlowCompactResult.Blocked(TrackId, sessionId,
                            $"Target Lead session '{sessionId}' requires recovery before compaction: {ex.Message}", session.Epoch);
                    }
                    outcomeUnknown = true;
                    var unknownDetail = $"Compaction left target session in unknown state: {ex.Message}";
                    await PersistParentAwaitingRecoveryAsync(unknownDetail).ConfigureAwait(false);
                    return FlowCompactResult.AwaitingRecovery(TrackId, sessionId, session.Epoch, unknownDetail);
                }
                return FlowCompactResult.Failed(TrackId, sessionId, ex.Message, session.Epoch);
            }

            async Task PersistParentAwaitingRecoveryAsync(string detail)
            {
                if (onAwaitingRecovery is null)
                    return;
                try
                {
                    // Persist parent awaiting_recovery while child still holds _scheduler.IsCompacting
                    // so operator reconnect cannot race ahead of parent state persistence.
                    await onAwaitingRecovery(TrackId, sessionId, session.Epoch, detail, CancellationToken.None)
                        .ConfigureAwait(false);
                }
                catch (Exception ex) when (!_actorShutdownCts.IsCancellationRequested)
                {
                    System.Diagnostics.Trace.TraceWarning(
                        "Could not persist awaiting_recovery before releasing child compaction fence for {0}/{1}: {2}",
                        TrackId, sessionId, ex);
                }
            }
        }

        async Task ReleaseAsync((AgentSessionDto? Session, int HandoverTurnIndex, FlowCompactResult? Immediate) preparation)
        {
            if (preparation.Session is not { } session || _actorShutdownCts.IsCancellationRequested)
                return;

            var sessionId = session.Id;
            AgentSessionDto current;
            try
            {
                current = RequireSessionCore(sessionId);
                if (!await MarkShutdownUnconfirmedIfNeededAsync(sessionId).ConfigureAwait(false) && current.Status == "compacting")
                {
                    if (outcomeUnknown)
                    {
                        await MarkSessionUnknownCoreAsync(current, "stream_lost",
                            lastError: "Provider compaction outcome is unknown.").ConfigureAwait(false);
                        current = RequireSessionCore(sessionId);
                    }
                    else
                    {
                        current = current with { Status = "idle", UpdatedAtMs = NowMs() };
                        await PersistAndEmitSessionUpdatedCoreAsync(current, current.UpdatedAtMs, CancellationToken.None)
                            .ConfigureAwait(false);
                    }
                }
            }
            finally
            {
                _scheduler.EndCompacting(sessionId);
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
        string? compactKey,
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

            if (!string.IsNullOrWhiteSpace(compactKey))
            {
                var turns = await _store.ListSessionTurnsAsync(targetSessionId, ct).ConfigureAwait(false);
                var compactedForThisRun = turns.Any(t =>
                    t.Epoch == recordedEpoch &&
                    string.Equals(t.Status, "completed", StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(JsonHelpers.GetStringProperty(t.Input, "kind"), "native_compact", StringComparison.Ordinal) &&
                    string.Equals(JsonHelpers.GetStringProperty(t.Input, "flowCompactKey"), compactKey, StringComparison.Ordinal));
                if (compactedForThisRun)
                {
                    return new FlowCompactRecoveryInspection(FlowCompactRecoveryStatus.RecoveredCompacted,
                        "Target session native compaction completed.");
                }
            }

            if (session.Status == "compacting" && !_scheduler.IsCompacting(targetSessionId))
            {
                try
                {
                    await MarkSessionUnknownCoreAsync(session, "stream_lost",
                        lastError: "Provider compaction outcome is unknown.").ConfigureAwait(false);
                }
                catch
                {
                    // Transient storage error; remain fenced as StillUnknown and retry on next inspection.
                }
                return new FlowCompactRecoveryInspection(FlowCompactRecoveryStatus.StillUnknown,
                    "Target session is awaiting recovery.");
            }

            if (session.Status is "unknown" or "compacting" ||
                _runtimes.IsShutdownUnconfirmed(targetSessionId) ||
                _scheduler.IsRecovering(targetSessionId))
            {
                return new FlowCompactRecoveryInspection(FlowCompactRecoveryStatus.StillUnknown,
                    session.UnknownLastError ?? "Target session is awaiting recovery.");
            }

            if (session.Epoch > recordedEpoch)
            {
                return new FlowCompactRecoveryInspection(FlowCompactRecoveryStatus.RecoveredResetContext,
                    "Target session recovered with reset_context; context cleared.");
            }

            return new FlowCompactRecoveryInspection(FlowCompactRecoveryStatus.RecoveredReconnected,
                "Target session reconnected or returned to idle without confirmed compaction.");
        }, ct);
}

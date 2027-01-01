using System.Collections.Concurrent;
using System.Text;
using System.Threading.Channels;
using Perga.Kernel.Events;
using Perga.Kernel.Flow;
using Perga.Kernel.Mcp;
using Perga.Kernel.Tasks;
using Perga.Kernel.Templates;
using Perga.PolicyVm;
using Perga.ReportDoc;
using Perga.TermClient;
using Perga.VcsKit;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Internal;
using Perga.Kernel.Ports;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    private Task MarkSessionUnknownCoreAsync(AgentSessionDto session, string reason,
        bool? reconnectInvalidated = null, string? lastError = null)
    {
        var now = NowMs();
        var unknown = session with
        {
            Status = "unknown",
            UnknownReason = reason,
            ReconnectInvalidated = reconnectInvalidated ?? session.ReconnectInvalidated,
            UnknownLastError = lastError ?? session.UnknownLastError,
            UpdatedAtMs = now
        };
        RevokeSessionRuntime(session.Id);
        return PersistAndEmitSessionUpdatedCoreAsync(unknown, now, CancellationToken.None);
    }

    private async Task<bool> MarkShutdownUnconfirmedIfNeededAsync(string sessionId, bool? reconnectInvalidated = null)
    {
        if (!_runtimes.IsShutdownUnconfirmed(sessionId)) return false;
        await MarkSessionUnknownCoreAsync(RequireSessionCore(sessionId), "shutdown_unconfirmed", reconnectInvalidated).ConfigureAwait(false);
        return true;
    }

    private SessionUnknownDetailDto? ReadUnknownDetailCore(AgentSessionDto session)
    {
        if (session.Status != "unknown") return null;
        var supports = _runtimes.TryGetOpen(session.Id, out var handle)
            ? handle.Agent.SupportsSessionResume : EffectiveAgentRuntime.CanResumeSession(session.Provider);
        return UnknownDetail(session, supports, !_taskCoordinator.IsSessionFrozenForDispatchCore(session), _scheduler.IsRecovering(session.Id));
    }

    private static SessionUnknownDetailDto? UnknownDetail(AgentSessionDto session, bool supports, bool recoverable, bool recovering)
    {
        if (session.Status != "unknown") return null;
        var reason = session.UnknownReason ?? "stream_lost";
        var detail = reason switch
        {
            "shutdown_unconfirmed" => "The previous provider subprocess did not confirm shutdown.",
            "session_lost" => "The original provider session no longer exists. Reset context to continue.",
            "stop_timeout" => "The provider did not confirm that the turn stopped.",
            "host_restarted" => "The host restarted before the provider outcome was confirmed.",
            _ => "The provider stream ended without a confirmed outcome."
        };
        if (string.IsNullOrWhiteSpace(session.NativeThreadId)) detail += " No original provider session ID is available.";
        return new(reason, detail, recoverable && supports && !session.ReconnectInvalidated &&
            !string.IsNullOrWhiteSpace(session.NativeThreadId), recoverable, recovering, session.UnknownLastError);
    }

    private void RequireSessionDispatchAvailableCore(string sessionId)
    {
        if (_runtimes.IsShutdownUnconfirmed(sessionId) || _scheduler.IsRecovering(sessionId) ||
            RequireSessionCore(sessionId).Status == "unknown")
            throw new KernelException(KernelErrorCode.SessionRecoveryRequired, "Recover the provider session before sending more input.");
    }

    private async Task<AgentSessionDto> StartEmptyLineageAsync(AgentSessionDto session, CancellationToken ct) =>
        session with
        {
            RollbackFloorTurnIndex = Math.Max(session.RollbackFloorTurnIndex,
                await _store.GetLastTurnIndexAsync(session.Id, ct).ConfigureAwait(false)),
            RollbackStartsEmpty = true
        };

    private async Task<SessionTurnDto?> ValidateUndoCoreAsync(AgentSessionDto session, SessionControlRequest request, bool reset, CancellationToken ct)
    {
        if (!reset && request.Action != "rollback") return null;
        if (string.IsNullOrWhiteSpace(request.TurnId) || request.ExpectedEpoch is null)
            throw KernelException.InvalidArgument("Rollback requires turnId and expectedEpoch.");
        if (session.Status != "idle" || (!reset && string.IsNullOrWhiteSpace(session.NativeThreadId))
            || !ReadCapabilitiesCore(session).SupportsRollback)
            throw KernelException.PreconditionFailed("Native rollback is unavailable for this session.");
        var turns = await _store.ListSessionTurnsAsync(session.Id, ct).ConfigureAwait(false);
        var lineage = turns.Where(turn => turn.SupersededByEpoch is null && turn.TurnIndex > session.RollbackFloorTurnIndex)
            .OrderBy(turn => turn.TurnIndex).ToArray();
        static bool HasCompletedAnchor(SessionTurnDto turn) =>
            turn.Status == "completed" && turn.HasForkAnchor && !string.IsNullOrWhiteSpace(turn.ForkAnchor);

        if (reset)
        {
            bool IsCurrentUnsuccessfulTurn(SessionTurnDto turn) =>
                turn.Epoch == session.Epoch && turn.Status is "failed" or "interrupted";

            var first = lineage.FirstOrDefault();
            if (!session.RollbackStartsEmpty || first is null || first.Id != request.TurnId || first.TriggerKind != "user"
                || !(HasCompletedAnchor(first) || IsCurrentUnsuccessfulTurn(first)))
                throw KernelException.PreconditionFailed("Choose the first undoable user turn in the current conversation.");
            return first;
        }

        var target = lineage.SingleOrDefault(turn => turn.Id == request.TurnId);
        if (target is null || !HasCompletedAnchor(target))
            throw KernelException.PreconditionFailed("Choose a completed turn with an anchor in the current conversation.");
        var undone = lineage.FirstOrDefault(turn => turn.TurnIndex > target.TurnIndex);
        if (undone is not { TriggerKind: "user", Status: "completed" or "failed" or "interrupted" })
            throw KernelException.PreconditionFailed("Rollback must undo a settled user turn.");
        return target;
    }

    private async Task<AgentSessionDto> RecoverSessionAsync(string sessionId, SessionControlRequest request, InteropPrincipal principal, CancellationToken ct)
    {
        var action = request.Action;
        var targetedReset = action == "reset_context" && request.TurnId is not null;
        var operation = await EnqueueAsync(async actor =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            var session = RequireSessionCore(sessionId);
            RequireSessionMutationCore(session, principal, request.ExpectedEpoch, destructive: true);
            RequireResumeWorkspaceCore(session);
            if (_scheduler.HasActive(sessionId) || _scheduler.IsCompacting(sessionId) ||
                _scheduler.HasReservation(sessionId) || _scheduler.IsSteering(sessionId))
                throw KernelException.Conflict("Wait for the current session operation before recovering.");
            if ((session.Status, action) is not (("idle", "rollback" or "reset_context") or ("unknown", "reconnect" or "reset_context")))
                throw KernelException.Conflict("Recovery is unavailable in this session state.");
            if (_scheduler.IsRecovering(session.Id)) throw KernelException.Conflict("Session recovery is already in progress.");
            if (action == "reconnect" && ReadUnknownDetailCore(session)?.CanReconnect != true)
            {
                if (string.IsNullOrWhiteSpace(session.NativeThreadId))
                    await PersistAndEmitSessionUpdatedCoreAsync(session with { ReconnectInvalidated = true,
                        UnknownLastError = "No original provider session ID is available.", UpdatedAtMs = NowMs() }, NowMs(), CancellationToken.None).ConfigureAwait(false);
                throw KernelException.PreconditionFailed("The original provider session cannot be reconnected.");
            }
            var undoTarget = await ValidateUndoCoreAsync(session, request, targetedReset, ct).ConfigureAwait(false);
            if (!_scheduler.TryBeginRecovery(sessionId))
                throw KernelException.Conflict("Session recovery is already in progress.");
            RevokeSessionRuntime(sessionId);
            NotifyQueueChangedCore(sessionId);
            var completion = new TaskCompletionSource<AgentSessionDto>(TaskCreationOptions.RunContinuationsAsynchronously);
            _ = actor.TrackBackgroundJob(async () =>
            {
                try { completion.TrySetResult(await RunSessionRecoveryAsync(sessionId, action, session.NativeThreadId, session.Epoch, undoTarget, principal).ConfigureAwait(false)); }
                catch (Exception error) { completion.TrySetException(error); }
            });
            return completion.Task;
        }, ct).ConfigureAwait(false);
        return await operation.WaitAsync(ct).ConfigureAwait(false);
    }

    private void RequireResumeWorkspaceCore(AgentSessionDto session)
    {
        RequireWorkspaceReadyCore();
        RequireSessionWritableCore(session);
        _taskCoordinator.RequireDispatchWorkspace(session);
    }

    private async Task<AgentSessionDto> RunSessionRecoveryAsync(string sessionId, string mode, string? nativeId, int opEpoch, SessionTurnDto? undoTarget, InteropPrincipal principal)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(_actorShutdownCts.Token);
        deadline.CancelAfter(KernelOptions.SessionResumeTimeout);
        var through = mode == "rollback" ? undoTarget : null;
        var ct = deadline.Token;
        IAgentSession? replacement = null;
        var success = false;
        try
        {
            return await _runtimes.Get(sessionId).RunAsync(async owner =>
            {
                var priorHandle = mode == "rollback" ? owner.Snapshot : null;
                await owner.CloseLockedAsync(_options.SessionStartupTimeout, ct, scoped: mode == "reconnect").ConfigureAwait(false);
                HarnessLaunchSpec? spec = null;
                try
                {
                    if (mode != "reset_context")
                    {
                        using var launch = await _options.DispatchAdmission.EnterAsync(ct).ConfigureAwait(false);
                        var opened = await owner.OpenLockedAsync(EffectiveAgentRuntime, bindingId => EnqueueAsync(async _ =>
                        {
                            var session = RequireSessionCore(sessionId);
                            RequireResumeWorkspaceCore(session);
                            if (session.Epoch != opEpoch) throw KernelException.Conflict("Session epoch changed during recovery.");
                            var launchSpec = await BuildAgentLaunchSpecCoreAsync(session, null, bindingId, ct).ConfigureAwait(false);
                            return launchSpec with
                            {
                                ForkThroughAnchor = through?.ForkAnchor,
                                SkipModelCatalog = priorHandle?.CanSupplyModelCatalog(launchSpec) == true
                            };
                        }, ct), agent =>
                        {
                            if (mode == "reconnect" && (!agent.SupportsSessionResume || agent.NativeThreadId != nativeId))
                                throw new ProviderSessionNotFoundException("The provider did not restore the original session.");
                        }, _options.SessionStartupTimeout, ct, priorHandle?.WorkerConfiguration).ConfigureAwait(false);
                        replacement = opened.Agent;
                        spec = opened.LaunchSpec;
                        var launched = await EnqueueAsync(_ => Task.FromResult(RequireSessionCore(sessionId) with
                            { Model = spec.Model, ReasoningEffort = spec.ReasoningEffort, PermissionMode = spec.PermissionMode }), ct).ConfigureAwait(false);
                        RequireConfirmedConfiguration(launched, replacement, replacement.ConfigurationState);
                    }
                    var restored = await EnqueueAsync(async _ =>
                    {
                        var session = RequireSessionCore(sessionId);
                        RequireResumeWorkspaceCore(session);
                        if (session.Epoch != opEpoch) throw KernelException.Conflict("Session epoch changed during recovery.");
                        var now = NowMs();
                        var advanceEpoch = mode != "reconnect";
                        var epoch = advanceEpoch ? checked(session.Epoch + 1) : session.Epoch;
                        SessionItemDto? boundary = mode == "reset_context" && undoTarget is null
                            ? new(0, sessionId, null, "epoch_boundary",
                                JsonHelpers.ToElement(new { epoch, reason = "reset_context" }), now)
                            : null;
                        var updated = session with { Status = "idle", UnknownReason = null, UnknownTurnId = null,
                            UnknownLastError = null, ReconnectInvalidated = false, UpdatedAtMs = now,
                            Epoch = epoch,
                            NativeThreadId = replacement?.NativeThreadId,
                            ContextUsage = advanceEpoch ? null : session.ContextUsage,
                            HasItems = session.HasItems || boundary is not null };
                        if (mode == "reset_context")
                            updated = await StartEmptyLineageAsync(updated, CancellationToken.None).ConfigureAwait(false);
                        var unknown = session.Status == "unknown"
                            ? await _store.SessionInputs.FindUnresolvedAsync(sessionId, CancellationToken.None).ConfigureAwait(false) : null;
                        await _eventHub.EnsureInitializedFromStoreAsync(_store, CancellationToken.None).ConfigureAwait(false);
                        var evt = SessionUpdatedEvent(updated);
                        if (undoTarget is not null)
                        {
                            RequireSessionMutationCore(session, principal, opEpoch, destructive: true);
                            var beforeWrite = CaptureMcpWriteFenceCore(principal as InteropPrincipal.Session);
                            var throughIndex = through?.TurnIndex ?? undoTarget.TurnIndex - 1;
                            await _store.CompleteSessionRollbackAsync(updated, throughIndex, evt, opEpoch, CancellationToken.None, beforeWrite).ConfigureAwait(false);
                        }
                        else
                        {
                            await _store.CompleteSessionResumeAsync(updated, unknown, evt, opEpoch, CancellationToken.None, advanceEpoch, boundary).ConfigureAwait(false);
                        }
                        _sessions[sessionId] = updated;
                        success = true;
                        if (advanceEpoch)
                        {
                            ResetMemoryInjection(sessionId);
                            if (mode == "reset_context" && _taskCoordinator.TryGetActiveTaskForSessionCore(sessionId) is { Active: var activeTask })
                                _taskCoordinator.SetPaused(activeTask, true);
                            _scheduler.Clear(sessionId);
                        }
                        if (replacement is not null && spec is not null)
                            await RegisterConfirmedOpenAgentSessionCoreAsync(updated with { Model = spec.Model,
                                ReasoningEffort = spec.ReasoningEffort, PermissionMode = spec.PermissionMode }, replacement,
                                spec, replacement.ConfigurationState, CancellationToken.None).ConfigureAwait(false);
                        await _eventHub.PublishSyncedAfterStoreWriteAsync(_store, evt, CancellationToken.None).ConfigureAwait(false);
                        return updated;
                    }, CancellationToken.None).ConfigureAwait(false);
                    if (replacement is not null) owner.TouchUsed();
                    return restored;
                }
                catch
                {
                    try { await owner.CloseLockedAsync(_options.SessionStartupTimeout, CancellationToken.None).ConfigureAwait(false); }
                    catch { /* Keep replacement owned until shutdown can be confirmed. */ }
                    throw;
                }
            }, ct).ConfigureAwait(false);
        }
        catch (Exception error) when (!success)
        {
            // A failed fork does not imply that the original provider session was lost.
            var failure = error as KernelException;
            var message = mode == "rollback"
                ? failure?.Message ?? "Native rollback failed. The original conversation is unchanged."
                : error.Message;
            if (undoTarget is not null && !_runtimes.IsShutdownUnconfirmed(sessionId))
                throw new KernelException(failure?.Code ?? KernelErrorCode.PreconditionFailed, message);
            if (!_actorShutdownCts.IsCancellationRequested)
                await EnqueueAsync(async _ =>
                {
                    var session = RequireSessionCore(sessionId);
                    if (session.Epoch != opEpoch) return;
                    var updated = session with { UnknownLastError = message,
                        Status = _runtimes.IsShutdownUnconfirmed(sessionId) || error is ProviderSessionNotFoundException ? "unknown" : session.Status,
                        UnknownReason = _runtimes.IsShutdownUnconfirmed(sessionId) ? "shutdown_unconfirmed" :
                            error is ProviderSessionNotFoundException ? "session_lost" : session.UnknownReason,
                        ReconnectInvalidated = session.ReconnectInvalidated || error is ProviderSessionNotFoundException,
                        UpdatedAtMs = NowMs() };
                    await PersistAndEmitSessionUpdatedCoreAsync(updated, updated.UpdatedAtMs, CancellationToken.None).ConfigureAwait(false);
                }, CancellationToken.None).ConfigureAwait(false);
            throw KernelException.PreconditionFailed(error is OperationCanceledException ? "Provider recovery timed out." : message);
        }
        finally
        {
            _scheduler.EndRecovery(sessionId);
            if (!_actorShutdownCts.IsCancellationRequested)
                await EnqueueAsync(async _ =>
                {
                    NotifyQueueChangedCore(sessionId);
                    if (success && mode != "reset_context") await PokeSessionCoreAsync(sessionId).ConfigureAwait(false);
                }, CancellationToken.None).ConfigureAwait(false);
        }
    }

    private static bool HasStopEvidence(ActiveTurnState active) => active.Control.HasStopEvidence;
    private async Task<AgentSessionDto> CompactSessionInternalAsync(string sessionId, CancellationToken ct, bool automatic = false, InteropPrincipal? principal = null, int? expectedEpoch = null)
    {
        var startedAtTimestamp = _timeProvider.GetTimestamp();
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct, _actorShutdownCts.Token);
        deadline.CancelAfter(_options.SessionCompactionTimeout);
        ct = deadline.Token;
        using var dispatch = automatic ? null : await _options.DispatchAdmission.EnterAsync(ct).ConfigureAwait(false);
        Interlocked.Increment(ref _inFlightExternalOps);
        try
        {
            return await RunWithMailboxReservationAsync(ReserveAsync, RunAsync, ReleaseAsync).ConfigureAwait(false);
        }
        finally
        {
            Interlocked.Decrement(ref _inFlightExternalOps);
        }

        async Task<(AgentSessionDto Session, int HandoverTurnIndex)?> ReserveAsync()
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            var session = RequireSessionCore(sessionId);
            RequireSessionMutationCore(session, principal ?? new InteropPrincipal.Human(), expectedEpoch, destructive: true);
            RequireSessionDispatchAvailableCore(sessionId);
            if (automatic && (!(CurrentContextUsageRatioCore(session) >= AutoCompactionThreshold) ||
                HasRecentBackgroundActivityCore(sessionId)))
                return null;
            if (_scheduler.IsOccupied(session, allowFinishingDispatch: true))
            {
                throw KernelException.Conflict($"Cannot compact session '{sessionId}' while a turn is actively running.");
            }

            ct.ThrowIfCancellationRequested();
            var turnIdx = NextTurnIndexCore(sessionId);
            _scheduler.BeginCompacting(sessionId);
            return (session, turnIdx);
        }

        async Task<AgentSessionDto> RunAsync((AgentSessionDto Session, int HandoverTurnIndex)? preparation)
        {
            try
            {
                if (preparation is not { } prepared)
                    return await EnqueueAsync(_ => Task.FromResult(RequireSessionCore(sessionId)), ct).ConfigureAwait(false);

                await EnqueueAsync(async _ =>
                {
                    var session = RequireSessionCore(sessionId);
                    await PersistAndEmitSessionUpdatedCoreAsync(session with { Status = "compacting", UpdatedAtMs = NowMs() }, NowMs(), ct).ConfigureAwait(false);
                }, ct).ConfigureAwait(false);

                var oldAgent = await GetOrOpenAgentSessionCoreAsync(prepared.Session, null, ct).ConfigureAwait(false);
                var prep = (OldAgentSession: oldAgent, ContextBinding: _runtimes.Get(sessionId).ContextUsage,
                    HandoverTurnIndex: prepared.HandoverTurnIndex);
                var native = await prep.OldAgentSession.ResolveNativeCompactSupportAsync(ct).AsTask().WaitAsync(ct).ConfigureAwait(false);
                var currentSession = await EnqueueAsync(async _ =>
                {
                    var session = RequireSessionCore(sessionId);
                    RequireSessionMutationCore(session, principal ?? new InteropPrincipal.Human(), expectedEpoch, destructive: true);
                    var skip = automatic && HasRecentBackgroundActivityCore(sessionId);
                    if (native && !skip)
                    {
                        // The provider may compact even if we never get to persist the result.
                        var now = NowMs();
                        await PersistAndEmitSessionUpdatedCoreAsync(session with { UpdatedAtMs = now }, now, ct,
                            invalidateForkAnchors: true, rollbackStartsEmpty: false).ConfigureAwait(false);
                    }
                    return (Session: session, Skip: skip);
                }, ct).ConfigureAwait(false);
                if (currentSession.Skip) return currentSession.Session;
                if (native)
                {
                    var compactTurnId = $"trn_{prep.HandoverTurnIndex:D6}_{Guid.NewGuid():N}";
                    var nativeStartedAt = NowMs();
                    var remaining = _options.SessionCompactionTimeout - _timeProvider.GetElapsedTime(startedAtTimestamp);
                    if (remaining <= TimeSpan.Zero) deadline.Cancel();
                    ct.ThrowIfCancellationRequested();
                    var nativeResult = await prep.OldAgentSession.CompactAsync(remaining, ct).WaitAsync(ct).ConfigureAwait(false);
                    _runtimes.Get(sessionId).TouchUsed();
                    var compactSummary = string.IsNullOrWhiteSpace(nativeResult.Summary)
                        ? "Context compacted."
                        : nativeResult.Summary.Trim();

                    return await EnqueueAsync(async _ =>
                    {
                        var current = RequireSessionCore(sessionId);
                        if (principal is InteropPrincipal.Session)
                            RequireSessionMutationCore(current, principal, expectedEpoch, destructive: true);
                        var now = NowMs();

                        var compactTurn = new SessionTurnDto(
                            Id: compactTurnId,
                            SessionId: sessionId,
                            TurnIndex: prep.HandoverTurnIndex,
                            Epoch: current.Epoch,
                            TriggerKind: "system",
                            Input: JsonHelpers.ToElement(new { prompt = "/compact", kind = "native_compact" }),
                            Status: "completed",
                            Usage: nativeResult.Usage is null ? null : JsonHelpers.ToElement(nativeResult.Usage),
                            ErrorText: null,
                            StartedAtMs: nativeStartedAt,
                            CompletedAtMs: now);

                        var compactItems = new List<SessionItemDto>
                        {
                            new(0, sessionId, compactTurnId, "user", JsonHelpers.ToElement(new { v = 1, content = "/compact" }), nativeStartedAt),
                            new(0, sessionId, compactTurnId, "assistant_text", JsonHelpers.ToElement(new { v = 1, text = compactSummary }), now)
                        };

                        var compacted = current;
                        if (IsCurrentContextBindingCore(current, prep.OldAgentSession, prep.ContextBinding))
                        {
                            compacted = nativeResult.Usage is { } usage
                                ? ApplyContextUsageCore(current, prep.OldAgentSession, prep.ContextBinding, nativeResult.ContextUsageRevision, usage, now)
                                : current with { ContextUsage = null };
                            compacted = ApplyTrailingContextUsageCore(compacted, prep.OldAgentSession, prep.ContextBinding, nativeResult.CompletedPromptId, now);
                        }
                        compacted = compacted with
                        {
                            RollbackFloorTurnIndex = Math.Max(current.RollbackFloorTurnIndex, compactTurn.TurnIndex),
                            RollbackStartsEmpty = false,
                            NativeThreadId = current.NativeThreadId ?? prep.OldAgentSession.NativeThreadId,
                            HasItems = true,
                            Status = "idle",
                            LastNotifiableTurnAtMs = Math.Max(current.LastNotifiableTurnAtMs ?? 0, now),
                            UpdatedAtMs = now
                        };
                        await _eventHub.EnsureInitializedFromStoreAsync(_store, ct).ConfigureAwait(false);
                        await _store.RecordTurnAndItemsAsync(compactTurn, compactItems, compacted, ct, invalidateForkAnchors: true, rollbackStartsEmpty: false).ConfigureAwait(false);
                        _sessions[sessionId] = compacted;
                        ResetMemoryInjection(sessionId);
                        await PersistAndEmitSessionUpdatedCoreAsync(compacted, now, ct).ConfigureAwait(false);

                        return compacted;
                    }, ct).ConfigureAwait(false);
                }

                // Fallback: Request structured handover summary turn on current IAgentSession and bump Epoch.
                const string handoverPrompt =
                    "Epoch handover requested. Summarize concisely in structured sections: " +
                    "(1) Current Progress, (2) Key Paths & Artifacts, (3) Verified Conclusions, and (4) Immediate Next Steps.";

                var handoverTurnId = $"trn_{prep.HandoverTurnIndex:D6}_{Guid.NewGuid():N}";
                var startedAt = NowMs();
                var summaryBuilder = new StringBuilder();
                TokenUsage? handoverUsage = null;

                await foreach (var evt in ReadCompactionEventsAsync(prep.OldAgentSession,
                                   new TurnInput(handoverPrompt, handoverTurnId), ct).ConfigureAwait(false))
                {
                    switch (evt)
                    {
                        case UnifiedAgentEvent.TextDelta td:
                            summaryBuilder.Append(td.Delta);
                            break;
                        case UnifiedAgentEvent.TurnCompleted tc:
                            handoverUsage = tc.Usage;
                            break;
                    }
                }

                var handoverSummary = summaryBuilder.ToString().Trim();

                if (principal is InteropPrincipal.Session)
                    await EnqueueAsync(_ =>
                    {
                        RequireSessionMutationCore(RequireSessionCore(sessionId), principal, expectedEpoch, destructive: true);
                        return Task.CompletedTask;
                    }, ct).ConfigureAwait(false);

                // 2. Dispose old IAgentSession instance.
                await _runtimes.Get(sessionId).CloseAsync(_options.SessionStartupTimeout, ct).ConfigureAwait(false);

                // 3 & 4. Update Epoch = Epoch + 1, NativeThreadId = null, clear context usage -> seed fresh IAgentSession with latest Report + handover summary!
                var handover = await EnqueueAsync(async _ =>
                {

                    var current = RequireSessionCore(sessionId);
                    if (principal is InteropPrincipal.Session)
                        RequireSessionMutationCore(current, principal, expectedEpoch, destructive: true);
                    var now = NowMs();

                    var handoverTurn = new SessionTurnDto(
                        Id: handoverTurnId,
                        SessionId: sessionId,
                        TurnIndex: prep.HandoverTurnIndex,
                        Epoch: current.Epoch,
                        TriggerKind: "system",
                        Input: JsonHelpers.ToElement(new { prompt = handoverPrompt, kind = "epoch_handover" }),
                        Status: "completed",
                        Usage: handoverUsage is null ? null : JsonHelpers.ToElement(handoverUsage),
                        ErrorText: null,
                        StartedAtMs: startedAt,
                        CompletedAtMs: now);

                    var handoverItems = new List<SessionItemDto>
                    {
            new(0, sessionId, handoverTurnId, "user", JsonHelpers.ToElement(new { v = 1, content = handoverPrompt }), startedAt),
            new(0, sessionId, handoverTurnId, "assistant_text", JsonHelpers.ToElement(new { v = 1, text = handoverSummary }), now)
                    };

                    var compacted = current with
                    {
                        RollbackFloorTurnIndex = Math.Max(current.RollbackFloorTurnIndex, handoverTurn.TurnIndex),
                        RollbackStartsEmpty = false,
                        Epoch = current.Epoch + 1,
                        NativeThreadId = null,
                        ContextUsage = null,
                        HasItems = true,
                        Status = "idle",
                        LastNotifiableTurnAtMs = Math.Max(current.LastNotifiableTurnAtMs ?? 0, now),
                        UpdatedAtMs = now
                    };
                    await _eventHub.EnsureInitializedFromStoreAsync(_store, ct).ConfigureAwait(false);
                    await _store.RecordTurnAndItemsAsync(handoverTurn, handoverItems, compacted, ct, invalidateForkAnchors: true, rollbackStartsEmpty: false).ConfigureAwait(false);
                    _sessions[sessionId] = compacted;
                    await PersistAndEmitSessionUpdatedCoreAsync(compacted, now, ct).ConfigureAwait(false);

                    var latestReportMarkdown = _reportEngine.RenderMarkdown(_reports.Document, withMarkers: true);
                    var seedPrompt = BuildEpochSeedSystemPrompt(compacted, latestReportMarkdown, handoverSummary);
                    _reports.ObserveRead(sessionId, _reports.CreateReadAnchor());

                    return (Session: compacted, SeedPrompt: seedPrompt);
                }, ct).ConfigureAwait(false);
                await GetOrOpenAgentSessionCoreAsync(handover.Session, handover.SeedPrompt, ct).ConfigureAwait(false);
                return await EnqueueAsync(_ => Task.FromResult(RequireSessionCore(sessionId)), ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException ex) when (!_actorShutdownCts.IsCancellationRequested &&
                (deadline.IsCancellationRequested || ex is NativeCompactionTimeoutException))
            {
                // A timed-out compaction may still be mutating the provider. Fence dispatch
                // until explicit recovery confirms shutdown or reconnects the original session.
                await EnqueueAsync(async _ =>
                {
                    await MarkSessionUnknownCoreAsync(RequireSessionCore(sessionId), "stream_lost",
                        lastError: "Provider compaction timed out.").ConfigureAwait(false);
                }, CancellationToken.None).ConfigureAwait(false);
                throw;
            }
        }

        async Task ReleaseAsync((AgentSessionDto Session, int HandoverTurnIndex)? preparation)
        {
            if (preparation is null || _actorShutdownCts.IsCancellationRequested) return;
            _scheduler.EndCompacting(sessionId);
            var current = RequireSessionCore(sessionId);
            if (!await MarkShutdownUnconfirmedIfNeededAsync(sessionId).ConfigureAwait(false) && current.Status == "compacting")
                await PersistAndEmitSessionUpdatedCoreAsync(current with { Status = "idle", UpdatedAtMs = NowMs() }, NowMs(), CancellationToken.None).ConfigureAwait(false);
            await PokeSessionCoreAsync(sessionId).ConfigureAwait(false);
        }
    }

    private static async IAsyncEnumerable<UnifiedAgentEvent> ReadCompactionEventsAsync(
        IAgentSession agent, TurnInput input, [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct)
    {
        var events = agent.StreamTurnAsync(input, ct).GetAsyncEnumerator(ct);
        try
        {
            while (await events.MoveNextAsync().AsTask().WaitAsync(ct).ConfigureAwait(false))
                yield return events.Current;
        }
        finally
        {
            // Dispose may itself wait for the outstanding read; do not block fallback cleanup.
            try { await events.DisposeAsync().AsTask().WaitAsync(ct).ConfigureAwait(false); }
            catch (Exception) when (ct.IsCancellationRequested) { }
        }
    }

    // Called only outside the mailbox. The runtime gate serializes provider I/O;
    // launch-spec construction and durable publication use short mailbox operations.

    public async Task PokePendingWakesAsync(CancellationToken ct = default, bool allowInline = true)
    {
        var runs = await EnqueueAsync(async _ =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            var pending = new List<Func<CancellationToken, Task>>();
            foreach (var sessionId in _sessions.Keys)
                if (await _scheduler.PokeAsync(sessionId, allowInline: allowInline).ConfigureAwait(false) is { } run)
                    pending.Add(run);
            return pending;
        }, ct).ConfigureAwait(false);
        foreach (var run in runs) await run(ct).ConfigureAwait(false);
    }

    public Task<bool> CancelPendingWakeAsync(string wakeId, CancellationToken ct = default) =>
        _store.TrackWakes.CancelPendingWakeAsync(TrackId, wakeId, ct);

    private async Task RunReservedWakeAsync(string sessionId, IReadOnlyList<TrackWake> batch, Guid reservation, CancellationToken ct)
    {
        var wakes = new WakeBatch(this, batch);
        var work = new TrackWakeBatchWorkItem(this, sessionId, wakes, reservation);
        try
        {
            await _turnRunner.RunAsync(work, ct).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            await wakes.FailBeforeSettlementAsync().ConfigureAwait(false);
            await wakes.NotifyUpgradeOutcomeAsync(null, ex.Message).ConfigureAwait(false);
            throw;
        }
        finally
        {
            if (!_actorShutdownCts.IsCancellationRequested)
                await EnqueueAsync(async _ =>
                {
                    if (_scheduler.TryGetReservation(sessionId, out var current) && current == reservation)
                    {
                        _scheduler.ReleaseReservation(sessionId);
                        await PokeSessionCoreAsync(sessionId).ConfigureAwait(false);
                    }
                }, CancellationToken.None).ConfigureAwait(false);
        }
    }

}

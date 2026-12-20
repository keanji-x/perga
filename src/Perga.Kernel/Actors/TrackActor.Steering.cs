using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Internal;
using Perga.Kernel.Ports;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    private static readonly TimeSpan SteeringTimeout = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan SteeringRequestTimeout = TimeSpan.FromSeconds(15);

    private void PokeActiveTurn(ActiveTurnState active)
    {
        if (IsShuttingDown) return;
        ObserveTaskFault(EnqueueAsync(_ =>
            _scheduler.TryGetActive(active.SessionId, out var current) && ReferenceEquals(current, active)
                ? PokeSessionCoreAsync(active.SessionId) : Task.CompletedTask));
    }

    private enum WakeSteerOutcome { Accepted, ProviderDeclined, AdmissionDeclined, Unconfirmed }

    private async Task RunWakeSteeringAsync(ActiveTurnState active, WakeBatch batch, string slot, bool acceptedAtClaim)
    {
        var id = active.SessionId;
        var turnId = active.TurnDto.Id;
        WakeSteerOutcome? decline = null;
        try
        {
            var prompt = await batch.PreparePromptAsync().ConfigureAwait(false);
            if (prompt is null) return;
            var delivery = await AttemptWakeSteeringAsync(active, prompt).ConfigureAwait(false);
            if (delivery is WakeSteerOutcome.ProviderDeclined or WakeSteerOutcome.AdmissionDeclined)
            {
                decline = delivery;
                return;
            }

            batch.TurnId = turnId;
            if (delivery == WakeSteerOutcome.Unconfirmed)
            {
                await batch.FailBeforeSettlementAsync(TrackWakeReasons.SteerUnconfirmed).ConfigureAwait(false);
                await batch.NotifyUpgradeOutcomeAsync(null, "Wake steering unconfirmed.").ConfigureAwait(false);
                return;
            }

            // Only retry the idempotent ledger write. The provider has already accepted the prompt.
            await RetryTransientStoreWriteAsync(() => batch.MarkDoneAsync(TrackWakeReasons.Delivered, turnId)).ConfigureAwait(false);

            try
            {
                await EnqueueAsync(async _ =>
                {
                    var item = new SessionItemDto(0, id, turnId, "user", JsonHelpers.ToElement(new
                    {
                        v = 1, content = prompt, triggerKind = batch.TriggerKind, presentation = batch.Presentation, steered = true
                    }), NowMs());
                    var evt = SessionUpdatedEvent(RequireSessionCore(id)) with { CreatedAtMs = item.CreatedAtMs };
                    await _eventHub.EnsureInitializedFromStoreAsync(_store, CancellationToken.None).ConfigureAwait(false);
                    await _store.AppendSessionItemsAsync(id, [item], CancellationToken.None, evt).ConfigureAwait(false);
                    await _eventHub.PublishSyncedAfterStoreWriteAsync(_store, evt, CancellationToken.None).ConfigureAwait(false);
                }).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                System.Diagnostics.Trace.TraceError("Could not record delivered wake for turn {0}: {1}", turnId, ex);
            }
            await batch.NotifyUpgradeOutcomeAsync(null, null).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            await batch.FailBeforeSettlementAsync(TrackWakeReasons.SteerUnconfirmed).ConfigureAwait(false);
            await batch.NotifyUpgradeOutcomeAsync(null, ex.Message).ConfigureAwait(false);
            throw;
        }
        finally
        {
            await FinishWakeSteeringAsync(active, slot, batch.Rows, decline, acceptedAtClaim).ConfigureAwait(false);
        }
    }

    private async Task RetryTransientStoreWriteAsync(Func<Task> write)
    {
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                await write().ConfigureAwait(false);
                return;
            }
            catch (Exception ex) when (attempt < 3 && ex is IOException or TimeoutException or System.Data.Common.DbException)
            {
                await Task.Delay(TimeSpan.FromMilliseconds(50), _timeProvider, CancellationToken.None).ConfigureAwait(false);
            }
        }
    }

    private async Task RefundWakeClaimAsync(IReadOnlyList<TrackWake> rows)
    {
        try
        {
            await RetryTransientStoreWriteAsync(() => _store.TrackWakes.ReleaseClaimAsync(rows, CancellationToken.None)).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            System.Diagnostics.Trace.TraceError("Could not refund wake claims {0}: {1}", string.Join(", ", rows.Select(w => w.Id)), ex);
            throw;
        }
    }

    private async Task FinishWakeSteeringAsync(ActiveTurnState active, string slot, IReadOnlyList<TrackWake> rows,
        WakeSteerOutcome? decline, bool acceptedAtClaim)
    {
        var id = active.SessionId;
        if (!IsShuttingDown)
        {
            try
            {
                await EnqueueAsync(async _ =>
                {
                    try
                    {
                        if (decline is null) return;
                        await RefundWakeClaimAsync(rows).ConfigureAwait(false);
                        // Acceptance may have raced the refusal. Preserve its opportunity to retry.
                        if (decline == WakeSteerOutcome.ProviderDeclined && active.ProviderAccepted == acceptedAtClaim &&
                            _scheduler.TryGetActive(id, out var current) && ReferenceEquals(current, active))
                            (active.WakeSteerDeclinedIds ??= []).UnionWith(rows.Select(w => w.Id));

                        if (_track.LeadSessionId is { } lead && !string.Equals(lead, id, StringComparison.Ordinal) &&
                            rows.Any(w => w.TargetSessionId is null))
                            await PokeSessionCoreAsync(lead).ConfigureAwait(false);
                    }
                    finally
                    {
                        await EndSteeringCoreAsync(id, slot, decline == WakeSteerOutcome.AdmissionDeclined).ConfigureAwait(false);
                    }
                }).ConfigureAwait(false);
                return;
            }
            catch (ObjectDisposedException) when (_disposed) { }
        }

        // Shutdown closes the mailbox before the store. Unwritten claims still need a durable refund.
        if (decline is null) return;
        try { await RefundWakeClaimAsync(rows).ConfigureAwait(false); }
        catch (ObjectDisposedException) { }
    }

    private async Task<WakeSteerOutcome> AttemptWakeSteeringAsync(ActiveTurnState active, string prompt)
    {
        var mayHaveWritten = 0;
        Task AuthorizeWriteAsync(CancellationToken token) => EnqueueAsync(_ =>
        {
            token.ThrowIfCancellationRequested();
            if (!_scheduler.CanWriteWake(active))
                throw KernelException.Conflict("The target turn is no longer available for wake steering.");
            Volatile.Write(ref mayHaveWritten, 1);
            return Task.CompletedTask;
        }, token);

        try
        {
            if (!await EnqueueAsync(_ => Task.FromResult(_scheduler.CanWriteWake(active))).ConfigureAwait(false))
                return WakeSteerOutcome.AdmissionDeclined;

            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(_actorShutdownCts.Token);
            deadline.CancelAfter(SteeringTimeout);
            // A provider can explicitly decline after transport authorization. Only a lost reply is ambiguous.
            var result = await active.AgentSession.SteerAsync(new TurnInput(prompt, active.TurnDto.Id),
                deadline.Token, AuthorizeWriteAsync).WaitAsync(deadline.Token).ConfigureAwait(false);
            return result switch
            {
                SteerDelivery.Accepted => WakeSteerOutcome.Accepted,
                SteerDelivery.Declined => Volatile.Read(ref mayHaveWritten) != 0
                    ? WakeSteerOutcome.ProviderDeclined : WakeSteerOutcome.AdmissionDeclined,
                _ => WakeSteerOutcome.Unconfirmed
            };
        }
        catch (Exception)
        {
            return Volatile.Read(ref mayHaveWritten) == 0 ? WakeSteerOutcome.AdmissionDeclined : WakeSteerOutcome.Unconfirmed;
        }
    }

    private async Task EndSteeringCoreAsync(string sessionId, string slot, bool admissionDeclined = false)
    {
        if (!_scheduler.TryGetSteering(sessionId, out var latest) || latest.InputId != slot) return;
        var poked = _scheduler.EndSteering(sessionId);
        if (IsShuttingDown) return;
        // Follow-up scheduling must not change the settled delivery receipt.
        try
        {
            if (HasPendingFlowTaskForSessionCore(sessionId))
                await _taskCoordinator.ScheduleEligibleTasksCoreAsync(CancellationToken.None).ConfigureAwait(false);
            // A local failure must not recursively retry itself. Honor intervening pokes and turn settlement.
            if (!admissionDeclined || poked || !_scheduler.HasActive(sessionId))
                await PokeSessionCoreAsync(sessionId).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            System.Diagnostics.Trace.TraceError("Could not schedule work after steering session {0}: {1}", sessionId, ex);
        }
    }

    private async Task<SteeringResult> RunSteeringAsync(Task? previous, SessionMessage message,
        ActiveTurnState target, bool queued, long startedAt, InteropPrincipal caller, ActiveTurnState? originatingTurn)
    {
        var ct = _actorShutdownCts.Token;
        var turnId = target.TurnDto.Id;
        if (previous is not null)
            await previous.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);

        string outcome;
        KernelException? deterministicFailure = null;
        try
        {
            var delivery = await AttemptSteeringAsync(message, turnId, startedAt, caller, originatingTurn, ct).ConfigureAwait(false);
            outcome = delivery switch
            {
                SteerDelivery.Accepted => "delivered",
                SteerDelivery.Declined when !queued => "rejected",
                SteerDelivery.Declined => "queued",
                null => "rejected",
                _ => "unknown",
            };
        }
        catch (AttachmentDispatchException ex)
        {
            deterministicFailure = new KernelException(ex.Code == "attachments_unsupported"
                ? KernelErrorCode.AttachmentsUnsupported : KernelErrorCode.AttachmentUnavailable,
                ex.Message, innerException: ex);
            outcome = queued ? "queued" : "rejected";
        }
        catch (KernelException ex)
        {
            deterministicFailure = ex;
            outcome = "rejected";
        }
        catch (Exception) when (!ct.IsCancellationRequested)
        {
            outcome = "unknown";
        }

        Task<SteeringResult> CommitAsync() => EnqueueAsync(async _ =>
        {
            (string Delivery, bool Appended) result;
            try
            {
                // Commit the visible prefix and the supplement with the same delivery
                // receipt. On rollback the prefix stays open for normal settlement.
                _scheduler.TryGetActive(message.SessionId, out var active);
                var items = new List<SessionItemDto>(2);
                if (outcome == "delivered")
                {
                    if (active?.TurnDto.Id == turnId && active.Activity.Pending is { } pending)
                        items.Add(pending.Item(active));
                    items.Add(CreateSteeredItem(message, turnId, target.Activity.NextSequence - 1));
                }
                if (!queued)
                    result = await SettleSteerCoreAsync(message, outcome, items, ct).ConfigureAwait(false);
                else
                {
                    // Only an open (non-frozen) session can take back a declined message for a later turn.
                    if (outcome is "queued" or "rejected" && _taskCoordinator.IsSessionFrozenForDispatchCore(RequireSessionCore(message.SessionId)))
                        outcome = "interrupted";
                    try
                    {
                        result = await Messages.SettleQueuedSteerAsync(message, turnId, outcome, items, ct).ConfigureAwait(false);
                    }
                    catch (Exception) when (items.Count != 0 && !ct.IsCancellationRequested)
                    {
                        result = await Messages.SettleQueuedSteerAsync(message, turnId, "unknown", [], ct).ConfigureAwait(false);
                    }
                    NotifyQueueChangedCore(message.SessionId);
                }
                // A delivery receipt alone says nothing about the current pending chunk.
                // After an ambiguous commit, check the recorded input and boundary before retiring it.
                if (items.Count == 2 && result.Delivery == "delivered" && (result.Appended ||
                    await HasSteerBoundaryAsync(message, turnId, target.Activity.NextSequence - 1, ct).ConfigureAwait(false)))
                    target.Activity.Pending = null;
            }
            finally
            {
                await EndSteeringCoreAsync(message.SessionId, message.Id).ConfigureAwait(false);
            }
            return ToSteeringResult(message.Id, result.Delivery);
        }, ct);

        // Wait for a preceding output write outside the mailbox so Stop can still run.
        await target.Activity.Output.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var settled = await CommitAsync().ConfigureAwait(false);
            if (deterministicFailure is not null) throw deterministicFailure;
            return settled;
        }
        finally { target.Activity.Output.Release(); }
    }

    private async Task<bool> HasSteerBoundaryAsync(SessionMessage message, string turnId, long sequence, CancellationToken ct)
    {
        var rows = await _store.ListSessionItemsAsync(message.SessionId, limit: 1, ct: ct, latest: true, kinds: ["user"])
            .ConfigureAwait(false);
        return rows.LastOrDefault() is { } row && row.TurnId == turnId &&
            row.Payload.TryGetProperty("inputId", out var input) && input.GetString() == message.Id &&
            row.Payload.TryGetProperty("sequence", out var saved) && saved.GetInt64() == sequence;
    }

    private SessionItemDto CreateSteeredItem(SessionMessage message, string turnId, long sequence) =>
        new(0, message.SessionId, turnId, "user",
            JsonHelpers.ToElement(new { v = 1, content = message.Content, triggerKind = "user", inputId = message.Id, steered = true, sequence }), NowMs());

    private async Task<(string Delivery, bool Appended)> SettleSteerCoreAsync(SessionMessage message, string outcome,
        IReadOnlyList<SessionItemDto> items, CancellationToken ct)
    {
        var settled = message with { Delivery = outcome, DeliveredTurnId = outcome == "delivered" ? message.TargetTurnId : null };
        if (_store.SessionMessages is null) return (settled.Delivery, false);
        bool saved;
        if (outcome == "delivered")
        {
            try
            {
                saved = await Messages.DeliverSteerAsync(settled, items, ct).ConfigureAwait(false);
            }
            catch (Exception) when (!ct.IsCancellationRequested)
            {
                // A lost write acknowledgment must never make the prompt eligible for another send.
                settled = message with { Delivery = "unknown" };
                saved = await Messages.TransitionAsync(settled, "dispatching", ct).ConfigureAwait(false);
            }
        }
        else
            saved = await Messages.TransitionAsync(settled, "dispatching", ct).ConfigureAwait(false);

        NotifyQueueChangedCore(message.SessionId);
        if (saved) return (settled.Delivery, settled.Delivery == "delivered");
        var existing = await Messages.GetAsync(message.SessionId, message.Id, ct).ConfigureAwait(false);
        return (existing?.Delivery ?? settled.Delivery, false);
    }

    private static SteeringResult ToSteeringResult(string messageId, string delivery) => new(messageId, delivery switch
    {
        "delivered" => "accepted",
        "queued" => "queued",
        "rejected" or "withdrawn" or "interrupted" => "rejected",
        _ => "unconfirmed",
    });

    private async Task<SteerDelivery?> AttemptSteeringAsync(SessionMessage message, string turnId, long startedAt,
        InteropPrincipal caller, ActiveTurnState? originatingTurn, CancellationToken ct)
    {
        var target = await EnqueueAsync(_ =>
        {
            var session = RequireSessionCore(message.SessionId);
            RequireInteropCore(caller, session, write: true);
            _taskCoordinator.RequireDispatchWorkspace(session);
            if (_taskCoordinator.IsSessionFrozenForDispatchCore(session))
                return Task.FromResult<ActiveTurnState?>(null);
            _scheduler.TryGetActive(message.SessionId, out var current);
            return Task.FromResult(current is not null && current.TurnDto.Id == turnId && !current.Interrupted ? current : null);
        }, ct).ConfigureAwait(false);
        var remaining = SteeringRequestTimeout - _timeProvider.GetElapsedTime(startedAt);
        if (remaining <= TimeSpan.Zero) return SteerDelivery.Declined;
        if (target is null) return null;
        if (!target.AgentSession.SupportsNativeSteer) return SteerDelivery.Declined;

        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(remaining < SteeringTimeout ? remaining : SteeringTimeout);
        var mayHaveWritten = 0;
        Task AuthorizeWriteAsync(CancellationToken token) => EnqueueAsync(_ =>
        {
            token.ThrowIfCancellationRequested();
            if (originatingTurn?.Interrupted == true)
                throw KernelException.Conflict("The originating turn stopped before steering was written.");
            var session = RequireSessionCore(message.SessionId);
            RequireInteropCore(caller, session, write: true);
            _taskCoordinator.RequireDispatchWorkspace(session);
            if (!_scheduler.TryGetActive(session.Id, out var active) || !ReferenceEquals(active, target) || target.Interrupted)
                throw KernelException.Conflict("The target turn changed before steering was written.");
            Volatile.Write(ref mayHaveWritten, 1);
            return Task.CompletedTask;
        }, token);

        try
        {
            var prompt = message.Content;
            if (message.AuthorId == SessionMessageAuthors.Owner)
            {
                var memory = await _memoryContext.HydrateMentionsAsync(_memoryAreaId, prompt, deadline.Token).ConfigureAwait(false);
                if (memory.Length > 0)
                    prompt = memory + "\n" + prompt;
            }
            return await target.AgentSession.SteerAsync(
                new TurnInput(prompt, turnId, Attachments: ResolveTurnImages(message.Attachments)),
                deadline.Token, AuthorizeWriteAsync)
                .WaitAsync(deadline.Token).ConfigureAwait(false);
        }
        catch (KernelException) when (Volatile.Read(ref mayHaveWritten) != 0)
        {
            return SteerDelivery.Unconfirmed;
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return Volatile.Read(ref mayHaveWritten) == 0 ? SteerDelivery.Declined : SteerDelivery.Unconfirmed;
        }
    }
}

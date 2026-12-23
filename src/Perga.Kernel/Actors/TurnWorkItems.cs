using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Internal;
using Perga.Kernel.Ports;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    private sealed record TurnSettlement(string TurnId, string Status, bool Interrupted, bool Delivered,
        bool RejectedBeforePrompt, Func<Task<SessionTurnDto>> SettleAsync);

    // One unit of work the SessionTurnRunner dispatches as a provider turn. Members ending in Core run on
    // the actor while the runner starts or settles the turn.
    private interface ITurnWorkItem
    {
        string SessionId { get; }
        string TriggerKind { get; }
        string? DispatchInputId => null;
        IReadOnlyList<StoredImageAttachment> Attachments => [];
        string? OwnerContent => null;

        // A durable input was accepted and stored before dispatch. Its provider outcome must be confirmed,
        // so an inconclusive stream settles as unknown, and caller cancellation never abandons it.
        bool IsDurable { get; }

        // A queued session message needs the dispatch workspace, and the provider accepting it changes the
        // visible queue.
        bool IsQueuedMessage { get; }

        // True when RunAsync must wait for workspace preparation before entering DispatchAdmission. Reserved work
        // waits here; durable inputs already waited in TrackActor.SessionInputs before TryDispatch, so they say false.
        bool WaitForWorkspacePreparation { get; }

        // A queued follow-up whose outcome is inconclusive holds the session until its resume is resolved.
        bool HoldsResumeWhenInconclusive { get; }

        // Returns null when nothing remains to dispatch.
        Task<string?> PreparePromptAsync(CancellationToken ct);

        // Recheck transient work in the final admission mailbox, before any turn is recorded.
        string? FinalizePromptCore(string prompt) => prompt;

        bool IsOccupiedCore(AgentSessionDto session);
        SessionTurnDto CreateTurnCore(AgentSessionDto session, string prompt, long now);

        // Returns the session that executes the turn, or null when the turn must not start.
        Task<AgentSessionDto?> ClaimCoreAsync(AgentSessionDto session, AgentSessionDto runningSession,
            EventEnvelopeDto runningEvent, CancellationToken ct);

        // Returns true when the failure was settled and the turn stays unstarted. Otherwise the runner rethrows.
        Task<bool> TrySettleSetupFailureCoreAsync(Exception ex, SessionTurnDto turn, AgentSessionDto runningSession);

        Task<SessionTurnDto> RecordTurnStartCoreAsync(SessionTurnDto turn, string prompt, AgentSessionDto runningSession,
            CancellationToken ct);
        Task OnTurnCreatedAsync(SessionTurnDto turn);
        Task OnTurnActivatedCoreAsync(AgentSessionDto runningSession, EventEnvelopeDto runningEvent, long now, CancellationToken ct);
        SessionTurnDto? CreateUnstartedTurn();
        Task OnProviderDeliveredAsync(SessionTurnDto turn, UnifiedAgentEvent evt, string? nativeThreadId);
        Task PersistSettlementCoreAsync(bool delivered, bool rejectedBeforePrompt, SessionTurnDto turn, IReadOnlyList<SessionItemDto> items,
            AgentSessionDto session);
        Task OnTurnSettledAsync(TurnSettlement settlement);

        // The turn left the runner while still active, without settling.
        Task OnTurnAbandonedCoreAsync();
    }

    // The durable input carries one turn containing one or more user messages.
    private sealed class SessionInputBatchWorkItem(TrackActor actor, PersistedSessionInput input) : ITurnWorkItem
    {
        private bool _delivered;
        public string SessionId => input.Receipt.SessionId;
        public string TriggerKind => "user";
        public string? DispatchInputId => input.Receipt.InputId;
        public IReadOnlyList<StoredImageAttachment> Attachments => input.Attachments;
        public string? OwnerContent => input.OwnerContent;
        public bool IsDurable => true;
        public bool IsQueuedMessage => true;
        public bool WaitForWorkspacePreparation => false;
        public bool HoldsResumeWhenInconclusive => input.IsQueuedFollowUp;
        public Task<string?> PreparePromptAsync(CancellationToken ct) => Task.FromResult<string?>(input.SourceExcerpt is { Length: > 0 } excerpt
            ? $"Conversation excerpt:\n{excerpt}\n\nQuestion:\n{input.Content}"
            : input.Content);
        public bool IsOccupiedCore(AgentSessionDto session) => actor._scheduler.IsOccupied(session, input);

        public SessionTurnDto CreateTurnCore(AgentSessionDto session, string prompt, long now) =>
            new(Id: input.Receipt.TurnId, SessionId: session.Id, TurnIndex: input.TurnIndex, Epoch: input.Epoch,
                TriggerKind: TriggerKind, Input: JsonHelpers.ToElement(new { }), Status: "running", Usage: null,
                ErrorText: null, StartedAtMs: now, CompletedAtMs: null, UserItemId: input.UserItemId);

        public async Task<AgentSessionDto?> ClaimCoreAsync(AgentSessionDto session, AgentSessionDto runningSession,
            EventEnvelopeDto runningEvent, CancellationToken ct)
        {
            if (actor._taskCoordinator.IsSessionFrozenForDispatchCore(session) || session.Epoch != input.Epoch)
                return null;
            await actor._eventHub.EnsureInitializedFromStoreAsync(actor._store, ct).ConfigureAwait(false);
            if (!await actor._store.SessionInputs.ClaimAsync(input, runningSession, runningEvent, ct).ConfigureAwait(false))
                return null;
            actor._sessions[session.Id] = runningSession;
            // The turn executes the selection frozen when the input was accepted.
            return session with { Provider = input.Provider, Model = input.Model, ReasoningEffort = input.ReasoningEffort };
        }

        public async Task<bool> TrySettleSetupFailureCoreAsync(Exception ex, SessionTurnDto turn, AgentSessionDto runningSession)
        {
            var lost = ex is ProviderSessionNotFoundException;
            var status = lost ? "unknown" : ex is OperationCanceledException ? "interrupted" : "failed";
            var failed = turn with { Status = status, ErrorText = ex.Message, CompletedAtMs = lost ? null : actor.NowMs() };
            var unconfirmed = actor._runtimes.IsShutdownUnconfirmed(SessionId);
            var idle = actor.RequireSessionCore(SessionId) with { Status = lost || unconfirmed ? "unknown" : "idle",
                UnknownReason = unconfirmed ? "shutdown_unconfirmed" : lost ? "session_lost" : null, UnknownTurnId = lost || unconfirmed ? turn.Id : null,
                ReconnectInvalidated = lost, UpdatedAtMs = actor.NowMs() };
            if (failed.Status == "failed" && failed.CompletedAtMs is { } completedAt)
                idle = idle with { LastNotifiableTurnAtMs = Math.Max(idle.LastNotifiableTurnAtMs ?? 0, completedAt) };
            var outcome = new SessionItemDto(0, SessionId, turn.Id, "turn_outcome",
                JsonHelpers.ToElement(new { v = 1, status, error = failed.ErrorText }), idle.UpdatedAtMs);
            await actor.SettleDurableTurnCoreAsync(input, lost ? "unknown" : "rejected", failed, [outcome], idle).ConfigureAwait(false);
            await actor.PokeSessionCoreAsync(SessionId).ConfigureAwait(false);
            return true;
        }

        // Claiming already moved the stored turn to running.
        public Task<SessionTurnDto> RecordTurnStartCoreAsync(SessionTurnDto turn, string prompt, AgentSessionDto runningSession,
            CancellationToken ct) => Task.FromResult(turn);

        public Task OnTurnCreatedAsync(SessionTurnDto turn) => Task.CompletedTask;

        public async Task OnTurnActivatedCoreAsync(AgentSessionDto runningSession, EventEnvelopeDto runningEvent, long now,
            CancellationToken ct)
        {
            // The claim precedes provider preparation. Persist and announce the refreshed
            // session together, including any identity preparation established.
            await actor._store.UpsertSessionAsync(runningSession, runningEvent, ct).ConfigureAwait(false);
            await actor.PublishInputEventAsync(runningEvent).ConfigureAwait(false);
        }

        public SessionTurnDto CreateUnstartedTurn() =>
            new(input.Receipt.TurnId, SessionId, input.TurnIndex, input.Epoch, TriggerKind,
                JsonHelpers.ToElement(new { }), "queued", null, null, null, null);

        public async Task OnProviderDeliveredAsync(SessionTurnDto turn, UnifiedAgentEvent evt, string? nativeThreadId)
        {
            if (_delivered && evt is not UnifiedAgentEvent.TurnAccepted) return;
            // Serialize the receipt and cached binding with whole-session writes. A usage or stop
            // update with the old ID would otherwise retire the turn that just started.
            async Task PersistAsync(bool updateCache)
            {
                var session = actor.RequireSessionCore(SessionId);
                if (session.Epoch != turn.Epoch || !actor._scheduler.TryGetActive(SessionId, out var active) ||
                    active.TurnDto.Id != turn.Id)
                    throw KernelException.Conflict("The observed turn is no longer current.");

                await actor._store.SessionInputs.MarkDeliveredAsync(input, nativeThreadId,
                    (evt as UnifiedAgentEvent.TurnAccepted)?.NativeTurnId, CancellationToken.None).ConfigureAwait(false);
                if (updateCache && nativeThreadId is not null && nativeThreadId != session.NativeThreadId)
                    actor._sessions[SessionId] = session with { NativeThreadId = nativeThreadId };
            }

            var admitted = false;
            try
            {
                await actor.EnqueueAsync(_ =>
                {
                    admitted = true;
                    return PersistAsync(updateCache: true);
                }, CancellationToken.None).ConfigureAwait(false);
            }
            catch (ObjectDisposedException) when (actor._disposed && !admitted)
            {
                // An in-flight read can still confirm delivery during shutdown. Drain older writes
                // first and never retry a callback that already reached the store.
                await actor._mailboxLoopTask.ConfigureAwait(false);
                await PersistAsync(updateCache: false).ConfigureAwait(false);
            }
            _delivered = true;
        }

        public Task PersistSettlementCoreAsync(bool delivered, bool rejectedBeforePrompt, SessionTurnDto turn, IReadOnlyList<SessionItemDto> items,
            AgentSessionDto session) =>
            actor.SettleDurableTurnCoreAsync(input, delivered ? "delivered" : rejectedBeforePrompt ? "rejected" : "unknown",
                turn, items, session);

        public async Task OnTurnSettledAsync(TurnSettlement settlement) => await settlement.SettleAsync().ConfigureAwait(false);

        // Recovery resolves a stored running turn that never settled.
        public Task OnTurnAbandonedCoreAsync() => Task.CompletedTask;
    }

    // A reserved turn runs under the session reservation its caller holds and records its own turn once it starts.
    private abstract class ReservedTurnWorkItem(TrackActor actor, string sessionId, Guid reservation) : ITurnWorkItem
    {
        protected TrackActor Actor { get; } = actor;
        public string SessionId { get; } = sessionId;
        public abstract string TriggerKind { get; }
        public virtual bool IsDurable => false;
        public virtual bool IsQueuedMessage => false;
        public bool WaitForWorkspacePreparation => true;
        public bool HoldsResumeWhenInconclusive => false;
        protected virtual SessionMessage? DispatchMessage => null;
        protected virtual string? Presentation => null;

        // A Conflict during setup normally leaves no turn behind.
        protected virtual bool RecordsSetupConflicts => false;

        public abstract Task<string?> PreparePromptAsync(CancellationToken ct);
        public virtual string? FinalizePromptCore(string prompt) => prompt;
        public bool IsOccupiedCore(AgentSessionDto session) => Actor._scheduler.IsOccupied(session, reservation: reservation);

        public SessionTurnDto CreateTurnCore(AgentSessionDto session, string prompt, long now)
        {
            var turnIndex = Actor.NextTurnIndexCore(session.Id);
            return new SessionTurnDto(Id: DispatchMessage?.TargetTurnId ?? $"trn_{turnIndex:D6}_{Guid.NewGuid():N}", SessionId: session.Id, TurnIndex: turnIndex,
                Epoch: session.Epoch, TriggerKind: TriggerKind, Input: JsonHelpers.ToElement(new { prompt }),
                Status: "running", Usage: null, ErrorText: null, StartedAtMs: now, CompletedAtMs: null);
        }

        public Task<AgentSessionDto?> ClaimCoreAsync(AgentSessionDto session, AgentSessionDto runningSession,
            EventEnvelopeDto runningEvent, CancellationToken ct) => Task.FromResult<AgentSessionDto?>(session);

        public async Task<bool> TrySettleSetupFailureCoreAsync(Exception ex, SessionTurnDto turn, AgentSessionDto runningSession)
        {
            if (ex is KernelException { Code: KernelErrorCode.Conflict } && !RecordsSetupConflicts)
                return false;
            var lost = ex is ProviderSessionNotFoundException;
            var failed = turn with { Status = lost ? "unknown" : ex is OperationCanceledException ? "interrupted" : "failed",
                ErrorText = ex.Message, CompletedAtMs = lost ? null : Actor.NowMs() };
            var unconfirmed = Actor._runtimes.IsShutdownUnconfirmed(SessionId);
            var idle = Actor.RequireSessionCore(SessionId) with { Status = lost || unconfirmed ? "unknown" : "idle",
                UnknownReason = unconfirmed ? "shutdown_unconfirmed" : lost ? "session_lost" : null, UnknownTurnId = lost || unconfirmed ? turn.Id : null,
                ReconnectInvalidated = lost, UpdatedAtMs = Actor.NowMs() };
            if (failed.Status == "failed" && failed.CompletedAtMs is { } completedAt)
                idle = idle with { LastNotifiableTurnAtMs = Math.Max(idle.LastNotifiableTurnAtMs ?? 0, completedAt) };
            await Actor._store.RecordTurnAndItemsAsync(failed, [], idle, CancellationToken.None).ConfigureAwait(false);
            Actor._sessions[SessionId] = idle;
            await OnTurnCreatedAsync(failed).ConfigureAwait(false);
            return false;
        }

        public async Task<SessionTurnDto> RecordTurnStartCoreAsync(SessionTurnDto turn, string prompt,
            AgentSessionDto runningSession, CancellationToken ct)
        {
            turn = turn with { Input = JsonHelpers.ToElement(new { prompt }) };
            var userItem = CreateWakeUserItem(turn, prompt, DispatchMessage?.Id, presentation: Presentation);
            var recorded = await Actor._store.RecordTurnAndItemsWithIdsAsync(turn, [userItem], runningSession, ct, DispatchMessage)
                .ConfigureAwait(false);
            return recorded.Turn;
        }

        public virtual Task OnTurnCreatedAsync(SessionTurnDto turn) => Task.CompletedTask;

        // The active turn now owns the session, so the reservation is handed over.
        public async Task OnTurnActivatedCoreAsync(AgentSessionDto runningSession, EventEnvelopeDto runningEvent, long now,
            CancellationToken ct)
        {
            Actor._scheduler.ReleaseReservation(SessionId);
            await Actor.PersistAndEmitSessionUpdatedCoreAsync(runningSession, now, ct).ConfigureAwait(false);
        }

        public virtual SessionTurnDto? CreateUnstartedTurn() =>
            throw new InvalidOperationException("A reserved turn either starts or fails its setup.");

        public abstract Task OnProviderDeliveredAsync(SessionTurnDto turn, UnifiedAgentEvent evt, string? nativeThreadId);

        public Task PersistSettlementCoreAsync(bool delivered, bool rejectedBeforePrompt, SessionTurnDto turn, IReadOnlyList<SessionItemDto> items,
            AgentSessionDto session) => Actor.CompleteWakeTurnCoreAsync(turn, items, session);

        public abstract Task OnTurnSettledAsync(TurnSettlement settlement);

        // Return the abandoned session to idle so queued work can run.
        public async Task OnTurnAbandonedCoreAsync()
        {
            var idle = Actor.RequireSessionCore(SessionId) with { Status = "idle", UpdatedAtMs = Actor.NowMs() };
            await Actor.PersistAndEmitSessionUpdatedCoreAsync(idle, idle.UpdatedAtMs, CancellationToken.None).ConfigureAwait(false);
            Actor._sessions[SessionId] = idle;
            await Actor.PokeSessionCoreAsync(SessionId).ConfigureAwait(false);
        }
    }

    private sealed class WakeBatch(TrackActor actor, IReadOnlyList<TrackWake> batch)
    {
        public IReadOnlyList<TrackWake> Rows { get; private set; } = batch;
        private bool Acked { get; set; }
        public string? TurnId { get; set; }
        public string TriggerKind => Rows.Count != 1 || TrackWakeRequests.IsSystemUpgradeMail(Rows[0])
            ? "system" : Rows[0].Kind switch
            {
                TrackWakeKinds.Schedule => "scheduler",
                TrackWakeKinds.Boot => "system",
                _ => "wake"
            };
        public string Presentation { get; private set; } = TrackWakePresentations.System;

        public async Task<string?> PreparePromptAsync()
        {
            var prompts = new List<string>();
            var dispatch = new List<TrackWake>();
            foreach (var wake in Rows)
            {
                var payload = TrackWakePayload.Parse(wake.PayloadJson);
                var prompt = payload.Prompt ?? throw new InvalidOperationException($"Track wake '{wake.Id}' has no prompt.");
                if (string.IsNullOrWhiteSpace(prompt))
                    await actor._store.TrackWakes.MarkDroppedAsync([wake], TrackWakeReasons.Canceled, null, CancellationToken.None).ConfigureAwait(false);
                else
                {
                    prompts.Add(prompt);
                    dispatch.Add(wake);
                    Presentation = dispatch.Count == 1
                        ? payload.Presentation ?? TrackWakePresentations.System
                        : TrackWakePresentations.System;
                }
            }
            Rows = dispatch;
            Acked = dispatch.Count == 0;
            return Acked ? null : string.Join("\n\n", prompts);
        }

        public async Task MarkDoneAsync(string reason, string turnId)
        {
            if (Acked) return;
            await actor._store.TrackWakes.MarkDoneAsync(Rows, reason, turnId, CancellationToken.None).ConfigureAwait(false);
            Acked = true;
        }

        public async Task NotifyUpgradeOutcomeAsync(string? status, string? error)
        {
            if (actor._store is not ISystemUpgradeStore upgrades) return;
            foreach (var wake in Rows)
            {
                if (!TrackWakeRequests.TryGetSystemUpgradeMailId(wake, out var mailId)) continue;
                // Once acked, the wake is already 'done' and will never be retried, so a later turn
                // failure must not leave the receipt stuck in delivery_failed.
                if (Acked)
                    await upgrades.AcknowledgeUpgradeNotificationAsync(mailId, CancellationToken.None).ConfigureAwait(false);
                else
                    await upgrades.MarkUpgradeNotificationFailedAsync(mailId, error ?? status ?? "Wake setup failed.", CancellationToken.None).ConfigureAwait(false);
            }
        }

        public async Task FailBeforeSettlementAsync(string? linkReason = null)
        {
            if (Acked) return;
            if (TurnId is not null)
                await actor._store.TrackWakes.LinkTurnAsync(Rows, TurnId, CancellationToken.None, linkReason).ConfigureAwait(false);
            await actor._store.TrackWakes.MarkDroppedAsync(Rows.Where(w => w.Attempts >= 3).ToArray(),
                "max_attempts_exceeded", TurnId, CancellationToken.None).ConfigureAwait(false);
            await actor._store.TrackWakes.MarkDroppedAsync(Rows.Where(w => !w.IsCritical && w.Attempts < 3).ToArray(),
                TrackWakeReasons.RuntimeFailed, TurnId, CancellationToken.None).ConfigureAwait(false);
        }
    }

    private sealed class TrackWakeBatchWorkItem(TrackActor actor, string sessionId, WakeBatch batch, Guid reservation)
        : ReservedTurnWorkItem(actor, sessionId, reservation)
    {
        public override string TriggerKind => batch.TriggerKind;
        protected override string Presentation => batch.Presentation;
        protected override bool RecordsSetupConflicts => true;
        public override Task<string?> PreparePromptAsync(CancellationToken ct) => batch.PreparePromptAsync();

        public override Task OnTurnCreatedAsync(SessionTurnDto turn)
        {
            batch.TurnId = turn.Id;
            return Actor._store.TrackWakes.LinkTurnAsync(batch.Rows, turn.Id, CancellationToken.None);
        }

        public override Task OnProviderDeliveredAsync(SessionTurnDto turn, UnifiedAgentEvent evt, string? nativeThreadId) =>
            batch.MarkDoneAsync(evt switch
            {
                UnifiedAgentEvent.TurnError => TrackWakeReasons.ConclusiveError,
                UnifiedAgentEvent.TurnInterrupted => TrackWakeReasons.Interrupted,
                _ => TrackWakeReasons.Delivered
            }, turn.Id);

        public override async Task OnTurnSettledAsync(TurnSettlement settlement)
        {
            batch.TurnId = settlement.TurnId;
            if (settlement.Interrupted || settlement.Status == "interrupted")
                await batch.MarkDoneAsync(TrackWakeReasons.Interrupted, settlement.TurnId).ConfigureAwait(false);
            await batch.FailBeforeSettlementAsync().ConfigureAwait(false);
            var turn = await settlement.SettleAsync().ConfigureAwait(false);
            await batch.NotifyUpgradeOutcomeAsync(turn.Status, turn.ErrorText).ConfigureAwait(false);
        }
    }

    // Task initial prompt executes as a reserved session turn; the Task driver observes the settled turn outcome.
    private sealed class TaskLaunchWorkItem(TrackActor actor, SessionMessage initial, Guid reservation)
        : ReservedTurnWorkItem(actor, initial.SessionId, reservation)
    {
        protected override SessionMessage DispatchMessage => initial;
        public override async Task OnTurnCreatedAsync(SessionTurnDto turn)
        {
            if (turn.Status == "running") return;
            await Actor.Messages.TransitionAsync(initial with { TurnId = turn.Id,
                Delivery = turn.Status == "interrupted" ? "interrupted" : turn.Status == "unknown" ? "unknown" : "rejected" },
                "dispatching", CancellationToken.None).ConfigureAwait(false);
        }
        public override bool IsDurable => true;
        public override string TriggerKind => "wake";
        public override Task<string?> PreparePromptAsync(CancellationToken ct) => Task.FromResult<string?>(initial.Content);
        public override async Task OnProviderDeliveredAsync(SessionTurnDto turn, UnifiedAgentEvent evt, string? nativeThreadId) =>
            await Actor.Messages.TransitionAsync(initial with { TurnId = turn.Id, DeliveredTurnId = turn.Id, Delivery = "delivered" },
                "dispatching", CancellationToken.None).ConfigureAwait(false);
        public override async Task OnTurnSettledAsync(TurnSettlement settlement)
        {
            await Actor.Messages.TransitionAsync(initial with { TurnId = settlement.TurnId,
                Delivery = settlement.Status == "interrupted" ? "interrupted" : settlement.RejectedBeforePrompt ? "rejected" : "unknown" },
                "dispatching", CancellationToken.None).ConfigureAwait(false);
            await settlement.SettleAsync().ConfigureAwait(false);
        }
    }
}

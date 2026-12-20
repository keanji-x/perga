using System.Collections.Concurrent;
using Perga.Contracts;
using Perga.Kernel.Ports;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    // Turn admission and scheduling run on the Track mailbox. Durable dispatch identity
    // is atomic because dispatch begins outside that mailbox.
    private sealed class SessionTurnScheduler(TrackActor actor)
    {
        private sealed class SessionState
        {
            public volatile ActiveTurnState? Active;
            public volatile bool Compacting;
            public volatile bool Recovering;
            public Guid? Reservation;
            public (string InputId, Task Attempt)? Steering;
            public bool PokedWhileSteering;
            public string? DispatchInputId;
        }

        private readonly ConcurrentDictionary<string, SessionState> _sessions = new(StringComparer.Ordinal);
        private SessionState State(string id) => _sessions.GetOrAdd(id, _ => new());

        public IEnumerable<ActiveTurnState> ActiveTurns => _sessions.Values.Select(s => s.Active).OfType<ActiveTurnState>();
        public bool HasActiveTurns => ActiveTurns.Any();
        public bool HasDispatchingInputs => _sessions.Values.Any(s => Volatile.Read(ref s.DispatchInputId) is not null);

        public bool HasRecoveringSessions => _sessions.Values.Any(s => s.Recovering);
        public bool HasActiveWork => actor._runtimes.HasActiveWork || _sessions.Values.Any(s => !IsIdle(s));

        public bool IsIdleForRuntimeClose(string id, string? allowDispatchInputId = null) =>
            !_sessions.TryGetValue(id, out var state) || IsIdle(state, allowDispatchInputId);

        private static bool IsIdle(SessionState state, string? allowDispatchInputId = null)
        {
            lock (state)
                return state.Active is null && !state.Compacting && !state.Recovering &&
                    state.Reservation is null && state.Steering is null &&
                    (Volatile.Read(ref state.DispatchInputId) is not { } dispatch || dispatch == allowDispatchInputId);
        }

        public bool IsBusy(string id) => HasActive(id) || IsCompacting(id) || IsRecovering(id);
        public bool IsCompacting(string id) => _sessions.TryGetValue(id, out var state) && state.Compacting;
        public void BeginCompacting(string id) => State(id).Compacting = true;
        public void EndCompacting(string id) => State(id).Compacting = false;
        public bool IsRecovering(string id) => _sessions.TryGetValue(id, out var state) && state.Recovering;
        public bool TryBeginRecovery(string id)
        {
            var runtime = actor._runtimes.Get(id);
            if (IsBusy(id) || HasReservation(id) || IsSteering(id) ||
                runtime.IsDisposing || runtime.HasInFlightOperation) return false;
            State(id).Recovering = true;
            return true;
        }
        public void EndRecovery(string id) => State(id).Recovering = false;

        public void Clear(string id)
        {
            actor._runtimes.Get(id).CancelLaunch();
            actor._runtimes.Get(id).EndLaunch();
            if (_sessions.TryGetValue(id, out var state))
            {
                lock (state)
                {
                    state.Active?.DisarmWakeSteerTimer();
                    state.Active = null;
                    state.Reservation = null;
                    state.Steering = null;
                    Interlocked.Exchange(ref state.DispatchInputId, null);
                }
            }
        }

        // Active turn
        public bool HasActive(string id) => _sessions.TryGetValue(id, out var state) && state.Active is not null;
        public bool HasActiveOrDispatching(string id) => _sessions.TryGetValue(id, out var state) &&
            (state.Active is not null || Volatile.Read(ref state.DispatchInputId) is not null);
        public void SetActive(string id, ActiveTurnState active)
        {
            actor._runtimes.Get(id).ThrowIfStartupCanceled();
            var state = State(id);
            state.Active = active;
        }

        public void RemoveActive(string id)
        {
            var state = State(id);
            state.Active?.DisarmWakeSteerTimer();
            state.Active = null;
        }
        public bool TryGetActive(string id, out ActiveTurnState active)
        {
            active = _sessions.TryGetValue(id, out var state) ? state.Active! : null!;
            return active is not null;
        }

        // Reservation
        public bool HasReservation(string id) => _sessions.TryGetValue(id, out var state) && state.Reservation is not null;
        public void ReleaseReservation(string id)
        {
            var state = State(id);
            lock (state) state.Reservation = null;
        }
        public bool TryGetReservation(string id, out Guid value)
        {
            var reservation = _sessions.TryGetValue(id, out var state) ? state.Reservation : null;
            value = reservation.GetValueOrDefault();
            return reservation.HasValue;
        }

        public void Reserve(string id, Guid value)
        {
            var state = State(id);
            lock (state)
            {
                if (state.Reservation is not null) throw KernelException.Conflict("The session is already reserved.");
                state.Reservation = value;
            }
        }

        // Steering
        public Task DrainSteeringAsync() =>
            Task.WhenAll(_sessions.Values.Select(state => state.Steering?.Attempt).OfType<Task>());

        public bool IsSteering(string id) => _sessions.TryGetValue(id, out var state) && state.Steering is not null;
        public void SetSteering(string id, (string InputId, Task Attempt) value)
        {
            var state = State(id);
            lock (state) state.Steering = value;
        }
        public bool EndSteering(string id)
        {
            var state = State(id);
            lock (state) state.Steering = null;
            return state.PokedWhileSteering;
        }
        public bool TryGetSteering(string id, out (string InputId, Task Attempt) value)
        {
            var steer = _sessions.TryGetValue(id, out var state) ? state.Steering : null;
            value = steer.GetValueOrDefault();
            return steer.HasValue;
        }

        // Durable input dispatch identity (atomic: a durable input starts outside the mailbox)
        public bool TryDispatch(string id, string inputId) =>
            Interlocked.CompareExchange(ref State(id).DispatchInputId, inputId, null) is null;
        public bool IsDispatching(string id, string inputId) =>
            _sessions.TryGetValue(id, out var state) && Volatile.Read(ref state.DispatchInputId) == inputId;
        public void EndDispatch(string id, string inputId) =>
            Interlocked.CompareExchange(ref State(id).DispatchInputId, null, inputId);

        public bool IsOccupied(AgentSessionDto session, PersistedSessionInput? input = null, Guid? reservation = null, bool allowFinishingDispatch = false)
        {
            if (actor._runtimes.IsShutdownUnconfirmed(session.Id) || IsRecovering(session.Id)) return true;
            if (!_sessions.TryGetValue(session.Id, out var state))
                return input is null && session.Status is "queued" or "running" or "unknown";
            return state.Active is not null || state.Compacting || state.Steering is not null ||
                (state.Reservation is not null && state.Reservation != reservation) ||
                (!allowFinishingDispatch && Volatile.Read(ref state.DispatchInputId) is { } dispatch && dispatch != input?.Receipt.InputId) ||
                (input is null && session.Status is "queued" or "running" or "unknown");
        }

        public async Task<bool> HasQueuedMessageAsync(AgentSessionDto session, CancellationToken ct) =>
            actor._store.SessionMessages is not null &&
            await actor.Messages.NextAsync(session.Id, ct).ConfigureAwait(false) is not null;

        public Task<Func<CancellationToken, Task>?> PokeLeadAsync(bool allowInline = false) =>
            actor._track.LeadSessionId is { } lead ? PokeAsync(lead, allowInline: allowInline) : Task.FromResult<Func<CancellationToken, Task>?>(null);

        private bool CanDispatch(AgentSessionDto session) =>
            !actor.IsShuttingDown &&
            !actor._options.DispatchAdmission.Draining && actor.WorkspaceReady && actor._track.ClosedAtMs is null &&
            session.ArchivedAtMs is null && !actor._taskCoordinator.IsSessionFrozenForDispatchCore(session) &&
            !actor._taskCoordinator.IsSessionAutoDrainPausedCore(session.Id);

        public bool CanWriteWake(ActiveTurnState active) =>
            TryGetActive(active.SessionId, out var current) && ReferenceEquals(current, active) &&
            actor._sessions.TryGetValue(active.SessionId, out var session) && CanDispatch(session) && active.CanSteerWake;

        private async Task TrySteerWakesAsync(AgentSessionDto session)
        {
            var delay = actor._options.ActiveTurnWakeSteerDelay;
            var id = session.Id;
            if (delay < TimeSpan.Zero || !_sessions.TryGetValue(id, out var state) ||
                state.Active is not { } active || !active.CanSteerWake || state.Compacting || state.Recovering ||
                state.Reservation is not null || actor._runtimes.IsShutdownUnconfirmed(id))
                return;
            if (state.Steering is not null)
            {
                state.PokedWhileSteering = true;
                return;
            }
            if (actor.PendingApprovalNotificationsCore(id).Any() ||
                await HasQueuedMessageAsync(session, CancellationToken.None).ConfigureAwait(false))
                return;

            var deferred = await actor.GetDeferredLeadWakeIdsCoreAsync(id).ConfigureAwait(false);
            var excluded = deferred?.ToHashSet(StringComparer.Ordinal);
            var wakes = actor._store.TrackWakes;
            var pending = await wakes.ListAsync(actor.TrackId, CancellationToken.None).ConfigureAwait(false);
            var now = actor.NowMs();
            TimeSpan? next = null;
            var due = new List<TrackWake>();
            foreach (var wake in pending)
            {
                if (wake.State != TrackWakeStates.Pending || (wake.TargetSessionId ?? actor._track.LeadSessionId) != id ||
                    excluded?.Contains(wake.Id) == true) continue;

                var start = Math.Max(wake.CreatedAtMs, active.TurnDto.StartedAtMs ?? wake.CreatedAtMs);
                var remaining = delay - TimeSpan.FromMilliseconds(Math.Max(0, now - start));
                if (remaining <= TimeSpan.Zero)
                    due.Add(wake);
                else
                {
                    (excluded ??= []).Add(wake.Id);
                    if (next is null || remaining < next) next = remaining;
                }
            }

            if (next is not { } dueTime)
                active.DisarmWakeSteerTimer();
            else if (active.WakeSteerTimer is { } timer)
                timer.Change(dueTime, Timeout.InfiniteTimeSpan);
            else
                active.WakeSteerTimer = actor._timeProvider.CreateTimer(_ => actor.PokeActiveTurn(active),
                    null, dueTime, Timeout.InfiniteTimeSpan);

            if (due.Count == 0) return;
            const int limit = 32;
            var dueMaxOrdinal = due.Max(w => w.Ordinal);
            if (active.WakeSteerDeclinedIds is { Count: > 0 } declined)
            {
                if (!due.Any(w => !declined.Contains(w.Id))) return;
                // A full refunded batch must not crowd out newly eligible wakes.
                if (due.Count > limit) (excluded ??= []).UnionWith(declined);
            }
            // A receipt can be inserted outside the mailbox after the maturity check.
            var batch = await wakes.ClaimBatchAsync(actor.TrackId, id, limit, CancellationToken.None, excluded,
                throughOrdinal: dueMaxOrdinal).ConfigureAwait(false);
            if (batch.Count == 0) return;
            var slot = "wake:" + batch[0].Id;
            var accepted = active.ProviderAccepted;
            var task = actor.TrackBackgroundJob(() => actor.RunWakeSteeringAsync(active, new WakeBatch(actor, batch), slot, accepted));
            state.PokedWhileSteering = false;
            SetSteering(id, (slot, task));
        }

        public async Task<Func<CancellationToken, Task>?> PokeAsync(string sessionId, bool allowWorker = true, bool allowInline = false)
        {
            if (!actor._sessions.TryGetValue(sessionId, out var session) || !CanDispatch(session) ||
                !allowWorker && actor._taskCoordinator.IsTaskOwnedSessionCore(sessionId))
                return null;
            var hasAcceptedInput = session.Status == "queued";
            if (IsOccupied(hasAcceptedInput ? session with { Status = "idle" } : session))
            {
                if (!hasAcceptedInput) await TrySteerWakesAsync(session).ConfigureAwait(false);
                return null;
            }

            if (hasAcceptedInput)
            {
                // A task can freeze dispatch between promotion and claim. Once it releases the
                // session, re-dispatch the durable input with its original turn and input IDs.
                var inputs = await actor._store.ListAcceptedTrackInputsAsync(actor.TrackId, CancellationToken.None).ConfigureAwait(false);
                if (inputs.FirstOrDefault(input => input.Receipt.SessionId == sessionId) is { } pending)
                    actor.DispatchAcceptedInput(pending);
                return null;
            }

            if (actor._store.SessionMessages is not null &&
                await actor.Messages.NextAsync(sessionId, CancellationToken.None).ConfigureAwait(false) is { } next)
            {
                var queued = session with { Status = "queued", UpdatedAtMs = actor.NowMs(), HasItems = true };
                var evt = actor.SessionUpdatedEvent(queued);
                await actor._eventHub.EnsureInitializedFromStoreAsync(actor._store, CancellationToken.None).ConfigureAwait(false);
                var input = await actor._store.SessionInputs.PromoteQueuedBatchAsync(queued, next, evt, CancellationToken.None).ConfigureAwait(false);
                if (input is not null)
                {
                    actor.RegisterAcceptedInput(queued, input);
                    await actor.PublishInputEventAsync(evt).ConfigureAwait(false);
                }
                return null;
            }

            if (actor.TryScheduleApprovalNotificationCore(sessionId)) return null;

            // Pending system work belongs to the Track. Resolve its Lead only when claiming.
            var excluded = await actor.GetDeferredLeadWakeIdsCoreAsync(sessionId).ConfigureAwait(false);
            var batch = await actor._store.TrackWakes.ClaimBatchAsync(actor.TrackId, sessionId, 32, CancellationToken.None,
                excludeWakeIds: excluded).ConfigureAwait(false);
            if (batch.Count == 0) return null;
            var reservation = Guid.NewGuid();
            Reserve(sessionId, reservation);
            Task Run(CancellationToken ct) => actor.RunReservedWakeAsync(sessionId, batch, reservation, ct);
            // Only a caller outside the mailbox can await a synchronous wake safely.
            if (allowInline && !actor._options.DispatchWakesInBackground) return Run;
            _ = actor.TrackBackgroundJob(() => Run(actor._actorShutdownCts.Token));
            return null;
        }
    }
}

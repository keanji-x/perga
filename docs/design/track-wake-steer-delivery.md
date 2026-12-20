# TrackWake Steer Delivery Design

## Problem

`SessionTurnScheduler.PokeAsync` currently treats any active turn (`state.Active is not null`) as an exclusive lock for `TrackWakes` (`mail`, `task_settled`, `ask_answered`, `schedule`, `report_edited`, `boot`). Modern runtimes that support background tasks within an open turn (notably `acp:antigravity` holding `session/prompt` open during a `schedule` timer or background `run_command`, as well as `codex` and `claude` during long background work) starve all system wakes, cross-track mail, system upgrade notices, and child `turn_end` notifications until the active turn terminates.

Live verification against `agy acp 1.6.1` confirmed that native steering (`session/prompt` supersede via `IAgentSession.SteerAsync`):
1. Does **not** interrupt or corrupt an active foreground `run_command` (it completes normally and merges the steered message at the next step boundary).
2. Wakes a session parked on a 60s `schedule` timer within ~5 seconds.

## Goals & Non-Goals

- **Goal**: Deliver pending `TrackWakes` into an active, steerable turn via `IAgentSession.SteerAsync` after a short grace window (`ActiveTurnWakeSteerDelay`, default `10s`), while preserving priority ordering, `#379` parent-observation dismissal, and `system_upgrade` receipt settlement intact.
- **Non-Goals**:
  - No SQLite schema migration (`track_wakes` already carries `state`, `reason`, `turn_id`, `attempts`).
  - No HTTP/OpenAPI changes. The existing transcript payload carries `steered`, `triggerKind` and `presentation`.
  - No provider-specific hacks or tool-name regexes.

## Delivery guarantee

An unconfirmed steer has **at-most-once dispatch within the running process**, including repeated upgrade receipt polls. The provider may already have consumed the prompt. Perga keeps recoverable critical wakes dormant until boot and never resends a prompt just to retry a local write.

Across a hard crash and restart, critical wakes use **at-least-once recovery within the three-attempt budget**. A crash after provider acceptance but before the durable `done` write can cause a replay. ACP/OAR supplies no provider-side prompt deduplication key. Non-critical wakes follow the existing drop policy. A definitive refusal consumes no attempt.

## Configuration

Add `ActiveTurnWakeSteerDelay` (`TimeSpan`, default `TimeSpan.FromSeconds(10)`) to `KernelOptions` and `PergaHostOptions` (bound in `PergaHostServiceCollectionExtensions`):
- `> TimeSpan.Zero`: wait until an eligible pending wake has overlapped with the active turn for at least `ActiveTurnWakeSteerDelay` before steering. Short normal turns settle cleanly as separate turns, and parents calling `session_read` within the grace window still dismiss stale `turn_end` wakes (`observed_by_parent`).
- `== TimeSpan.Zero`: steer immediately with no timer allocation.
- `Timeout.InfiniteTimeSpan` disables active-turn steering. Other invalid durations fall back to `10s`.

## Storage Contract (`ITrackWakeStore`)

Add one lossless rollback method to `ITrackWakeStore` (implemented in `TrackWakesRepository` and `InMemoryTrackStore`):

```csharp
Task ReleaseClaimAsync(IReadOnlyList<TrackWake> batch, CancellationToken ct);
```

- Operates only on rows in `batch` where `state = 'delivering'` and `turn_id IS NULL`.
- If a newer wake (`pending`, or `delivering` with higher `ordinal`) with the same non-null `coalesce_key` already exists on the same track, transitions the released row to `state = 'dropped'`, `reason = 'coalesced'`.
- Otherwise transitions the row back to `state = 'pending'`, `attempts = MAX(0, attempts - 1)`, `updated_at_ms = @Now`.
- Purpose: when `SteerAsync` returns `Declined` (e.g., active turn settled or stopped before the write reached the provider), the wake returns to `pending` without consuming its 3-attempt retry budget.

## Scheduling & Eligibility (`SessionTurnScheduler.PokeAsync`)

When a session is **idle**, existing `PokeAsync` behavior is unchanged (`acceptedInput` > queued `SessionMessages` > `ApprovalNotification` > `TrackWakes` new turn).

When a session is **occupied**, `PokeAsync` checks active-turn wake steering only when all of the following hold:
1. Admission requires a live actor with shutdown cancellation clear, `!Draining`, `WorkspaceReady`, `_track.ClosedAtMs is null`, session exists and is not archived, not frozen (`IsSessionFrozenForDispatchCore`), not auto-drain paused (`IsSessionAutoDrainPausedCore`), and `allowWorker || !IsTaskOwnedSessionCore`.
2. `ActiveTurnWakeSteerDelay >= TimeSpan.Zero`.
3. `state.Active is { } active`, `!active.Interrupted`, `active.AgentSession.SupportsNativeSteer`, `active.PromptDispatchStarted`, and under `lock (active.Control.Sync)` `active.Control.Phase == ExecutionPhase.Running`.
4. No competing lifecycle operation on this session: `!state.Compacting`, `!state.Recovering`, `state.Reservation is null`, `state.Steering is null`, `!IsShutdownUnconfirmed(sessionId)`. (If a human steer or prior wake steer is in flight, its `finally` block already calls `PokeSessionCoreAsync`, naturally serializing the next check.)
5. Higher-priority work does not exist: `!hasAcceptedInput`, `!await HasQueuedMessageAsync(session)`, and `!PendingApprovalNotificationsCore(sessionId).Any()`.
6. Compute deferred Flow wake IDs via `GetDeferredLeadWakeIdsCoreAsync(sessionId)`.
7. For each pending wake targeting this session, including dynamic wakes for the current Lead, exclude deferred Flow IDs and compute its own overlap from `max(wake.CreatedAtMs, turn.StartedAtMs)`. Use the wake creation time if the turn lacks a start time.
   - Compute remaining delay as `max(delay - (now - start), retryAfter - now)` where `retryAfter` is the turn's decline backoff deadline (when set). Exclude every non-due wake ID from the claim. An older mail becoming due cannot shorten the observation window for a fresh child `turn_end`.
   - Arm or update the one-shot `active.WakeSteerTimer` with the earliest remaining delay using the actor's injected time provider. Disarm it when no non-due wakes remain. A callback only pokes the same active turn. Recompute eligibility after every poke, including after an older wake is dismissed.
   - Skip steering when no wakes are due. Bound the claim by the highest due ordinal (`throughOrdinal`) so concurrent inserts keep their grace period. Claim up to 32 eligible rows in ordinal order, then register the background job in the shared steering slot under `"wake:" + batch[0].Id`.

`ObserveTurnAsync` queues a non-blocking poke on the transition from `Starting` to `Running`. Detaching an approval also pokes its active delegate. On first delivery evidence, `RecordDeliveryEvidenceAsync` sets `ProviderAccepted`, clears any decline backoff (`WakeSteerRetryAfterMs = null`, `WakeSteerDeclines = 0`), and queues a non-blocking `PokeActiveTurn`. A failed lookup or claim cannot abort foreground event processing. This retries a startup refusal as soon as the initial prompt is accepted.

Turn release, abandoned-turn cleanup and actor disposal all dispose the turn's timer.

## Delivery, Write Order & Partial Failure (`RunWakeSteeringAsync`)

1. **Prompt preparation**: Reuse one shared helper with `TrackWakeBatchWorkItem` to suppress blank wakes (`MarkDroppedAsync(..., Canceled, null)`), join non-blank prompts with `"\n\n"`, and derive `(triggerKind, presentation)`.
2. **Pre-write authorization**: Re-verify on the actor mailbox right before `SteerAsync` (and again inside `beforeWrite` before setting `mayHaveWritten = 1`): `!Draining`, `_track.ClosedAtMs is null`, session not archived/frozen/paused, and `active` is still current, not `Interrupted`, and `Phase == ExecutionPhase.Running`.
3. **Provider call**: Call `target.AgentSession.SteerAsync(new TurnInput(prompt, target.TurnDto.Id), deadline.Token, AuthorizeWriteAsync)` with `SteeringTimeout` (5s).
4. **Settlement**:
   - **`Accepted`**
     1. Mark the batch `done` with reason `delivered` and the active turn ID.
     2. Acquire `active.Activity.Output` outside the mailbox (matching human steering), flush any `active.Activity.Pending` assistant text prefix alongside the steered wake `user` item (`steered: true`, `sequence: active.Activity.NextSequence - 1`), and publish `SessionUpdatedEvent(session)` to refresh the live transcript in exact `prefix -> wake -> continuation` order. A failed append or publication cannot undo `done`. In `fe/core`, steered system observations retain `supplemental: true` and `sequence` through transcript projection so Copy and Regenerate skip them while ordinary system observations still start a new response.
     3. Acknowledge any `system_upgrade` receipts.
   - **`Declined`** covers both explicit provider refusal and local rejection/failure before write authorization.
     1. Refund the batch via `ReleaseClaimAsync` before releasing the slot and leave upgrade receipts eligible.
     2. If the same turn is still active, apply bounded exponential backoff (`max(delay, 10s)` doubling up to 5 minutes via `WakeSteerRetryAfterMs` / `WakeSteerDeclines`) so neither self-retries nor 1s upgrade polling can spin, while transient refusals or resumed drains recover automatically via the existing `WakeSteerTimer`.
     3. Poke the current Lead for refunded dynamic wakes after a Lead transfer.
   - **`Unconfirmed`** includes a lost acknowledgment after write authorization.
     1. Link the rows to the active turn with reason `steer_unconfirmed`. Use the shared `WakeBatch.FailBeforeSettlementAsync` disposition. Drop exhausted rows as `max_attempts_exceeded` and non-critical rows below the limit as `runtime_failed`. Keep other critical rows in `delivering`.
     2. Mark upgrade receipts failed. Receipt polling skips `steer_unconfirmed`. Boot recovery resets pending receipts in the same transaction as wake recovery so polling cannot release an in-flight retry.
     3. On open tracks, the 14-day maintenance cutoff exempts `steer_unconfirmed`. Closed tracks still expire those rows and apply normal terminal history pruning.
5. **Cleanup** releases the slot only if its ID still matches. Follow-up Flow scheduling and queue poking are isolated from settled steering receipts so a scheduling failure cannot fail an already-delivered human steer. Shutdown blocks new session and Flow dispatch, including queued resume callbacks, while draining accepted mailbox work and steering refunds. If the mailbox is closed, refund directly against the store.

## Concurrency with Human Steer

- Human `session_send(mode: "steer")` checks `pending.InputId == existing.Id && pending.Attempt is Task<SteeringResult>`. Wake steers use `"wake:" + batch[0].Id` and `Task`, so replay lookup never collides.
- If a human sends a steer while a wake steer is in flight, `RunSteeringAsync` already awaits `previous.Attempt` before calling `AttemptSteeringAsync`, naturally serializing the two provider `SteerAsync` calls.
- Because `state.Steering` is non-null while a wake steer runs, `HasActiveWork` and `IsIdleForRuntimeClose` keep the actor/runtime alive until settlement finishes.

## Verification Plan (L2)

1. **Storage tests** (`TrackWakeStoreTests`): `ReleaseClaimAsync` restores `pending` and decrements `attempts`; ignores rows with `turn_id` set or non-`delivering` state; marks row `dropped`/`coalesced` when superseded by a newer pending wake with the same `coalesce_key`.
2. **Kernel tests** (`TrackWakeSteerSchedulingTests`):
   - Active steerable turn steers pending wake after `ActiveTurnWakeSteerDelay` (using `ControllableTimeProvider`) and records `user` item with `steered: true`, `triggerKind`, `presentation`, and `sequence`.
   - Short turn finishing before `ActiveTurnWakeSteerDelay` runs wake as a normal separate turn without steering.
   - `Declined` rollback preserves `attempts == 0`, backs off exponentially (`10s -> 20s -> 40s`, reset on acceptance), and delivers normally once turn settles.
   - `Unconfirmed` links `turn_id`, drops non-critical wakes, leaves critical wakes dormant in `delivering` (no duplicate steer), and recovers cleanly on boot.
   - Priority & gates: queued human message, pending approval, frozen/paused worker, draining, deferred Flow wake, and `SupportsNativeSteer == false` all prevent wake steering.
   - Concurrency with human `steer` serializes `SteerAsync` calls cleanly without replay collision, and isolates follow-up scheduling errors from committed human receipts.
   - Blank wakes in a steered batch are suppressed without calling `SteerAsync`.
3. **Host integration tests** (`SessionSchedulingTests` / `SystemUpgradeTests` / `SteerTranscriptTests`):
   - Cross-track `mail` and `system_upgrade` mail steer into a long-running steerable turn, acknowledge upgrade receipt (`wake_pending = 0`), preserve streamed `prefix -> wake -> continuation` transcript order, and survive reopen/restart without duplicate delivery.
   - Hold steering before the write, dispose the actor, then reopen SQLite before boot and verify both critical and non-critical claims are pending with zero attempts. Verify a declining provider receives only one attempt under repeated receipt polling within the backoff window.
4. **Additional regressions** cover mixed-age claims, dismissal and timer rearming, startup acceptance, ready Flow work after steering, Lead transfer during refusal, live transcript invalidation, and maintenance on open and closed tracks.
5. **Full suite + mutation check**: `dotnet test Perga.sln` + targeted mutation verification on `ReleaseClaimAsync` rollback / `Unconfirmed` duplicate prevention.

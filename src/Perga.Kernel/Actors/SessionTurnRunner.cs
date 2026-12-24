using System.Text.Json;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Events;
using Perga.Kernel.Internal;
using Perga.Kernel.Ports;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    private sealed class SessionTurnRunner(TrackActor actor)
    {
        private const int ToolPreviewLimit = 2048;

        private sealed record TurnStart(ActiveTurnState Active, string EffectivePrompt, AgentSessionDto Session,
            LeadReportState? ReportState);

        // What the provider stream established about the turn. Settlement can still mark it interrupted.
        private sealed class TurnOutcome
        {
            public string Status { get; set; } = "completed";
            public string? ErrorText { get; set; }
            public string? ForkAnchor { get; set; }
            public TokenUsage? FinalUsage { get; set; }
            public long? FinalUsageRevision { get; set; }
            public long? CompletedPromptId { get; set; }
            public string? BoundThreadId { get; set; }
            public bool ConflictingThread { get; set; }
            public bool Delivered { get; set; }
            public bool RejectedBeforePrompt { get; set; }
            public MemoryInjection? Memory { get; set; }
            public bool MemoryNoticePersisted { get; set; }
            public bool Conclusive { get; set; }
            public Dictionary<string, (string Name, long Sequence)> Tools { get; } = new(StringComparer.Ordinal);
        }

        public async Task<SessionTurnDto?> RunAsync(ITurnWorkItem work, CancellationToken ct, bool alreadyAdmitted = false, CancellationToken? startupCancellation = null, Action<int>? compactedEpoch = null)
        {
            var preparationCt = startupCancellation ?? ct;
            if (work.WaitForWorkspacePreparation)
                await actor.WaitForWorkspacePreparationAsync(preparationCt).ConfigureAwait(false);
            using var dispatch = alreadyAdmitted ? null : await actor._options.DispatchAdmission.EnterAsync(preparationCt).ConfigureAwait(false);
            if (await work.PreparePromptAsync(preparationCt).ConfigureAwait(false) is not { } prompt)
                return null;

            Interlocked.Increment(ref actor._inFlightExternalOps);
            ActiveTurnState? activated = null;
            try
            {
                var policyAdmission = await actor.PreparePolicyTurnAdmissionAsync(work.SessionId, preparationCt).ConfigureAwait(false);
                if (await StartTurnAsync(work, prompt, policyAdmission, active => activated = active, ct).ConfigureAwait(false) is not { } start)
                    return work.CreateUnstartedTurn();

                var outcome = await StreamTurnAsync(work, start.Active, start.EffectivePrompt, start.Session, ct).ConfigureAwait(false);
                var settled = await SettleTurnAsync(work, start, prompt, outcome).ConfigureAwait(false);
                if (settled.ShouldAutoCompact)
                {
                    var epoch = await TryAutoCompactAsync(work.SessionId).ConfigureAwait(false);
                    if (epoch is { } value) compactedEpoch?.Invoke(value);
                }
                if (start.Active.CloseRuntimeOnSettle)
                    await actor.CloseSessionRuntimeAsync(work.SessionId, start.Active.OpenGeneration,
                        allowDispatchInputId: work.DispatchInputId).ConfigureAwait(false);
                await actor.EnqueueAsync(async _ =>
                {
                    if (actor.RequireSessionCore(work.SessionId).Epoch == start.Active.TurnDto.Epoch)
                        await actor.PokeSessionCoreAsync(work.SessionId, allowWorker: outcome.Status == "completed").ConfigureAwait(false);
                }, CancellationToken.None).ConfigureAwait(false);

                return settled.Turn ?? throw new InvalidOperationException("The turn work item did not settle its turn.");
            }
            finally
            {
                try
                {
                    if (activated is { } active)
                        await CleanUpAbandonedTurnAsync(work, active).ConfigureAwait(false);
                }
                finally
                {
                    Interlocked.Decrement(ref actor._inFlightExternalOps);
                }
            }
        }

        // Claim and activate in the mailbox; provider startup runs between those steps
        // so an authorized stop can cancel it without waiting behind provider I/O.
        private async Task<TurnStart?> StartTurnAsync(ITurnWorkItem work, string prompt, TurnPolicyAdmission policyAdmission,
            Action<ActiveTurnState> onActivated, CancellationToken ct)
        {
            var claim = await actor.EnqueueAsync(async _ =>
            {
                await actor.EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
                ct.ThrowIfCancellationRequested();
                var session = actor.RequireSessionCore(work.SessionId);
                actor.RequireSessionDispatchAvailableCore(session.Id);
                if (work.IsOccupiedCore(session))
                    throw KernelException.Conflict($"Session '{session.Id}' already has an active or unresolved turn.");
                await actor.FlushRuntimeOutputCoreAsync(session).ConfigureAwait(false);
                var turn = work.CreateTurnCore(session, prompt, actor.NowMs());
                var running = session with { Status = "running", UpdatedAtMs = actor.NowMs() };
                var execution = await work.ClaimCoreAsync(session, running, actor.SessionUpdatedEvent(running), ct).ConfigureAwait(false);
                if (execution is null) return ((SessionTurnDto Turn, AgentSessionDto Session, CancellationTokenSource Startup)?)null;
                var startup = actor._runtimes.Get(session.Id).BeginLaunch(actor._actorShutdownCts.Token, turn.Id);
                startup.CancelAfter(actor._options.SessionStartupTimeout);
                return (turn, execution, startup);
            }, actor._actorShutdownCts.Token).ConfigureAwait(false);
            if (claim is not { } claimed) return null;
            using var startupDeadline = CancellationTokenSource.CreateLinkedTokenSource(ct, claimed.Startup.Token);
            IAgentSession? startupAgent = null;
            long? priorGeneration = actor._runtimes.Get(work.SessionId).Snapshot?.Generation;
            try
            {
                await actor.EnqueueAsync(_ =>
                {
                    if (actor._taskCoordinator.IsSessionFrozenForDispatchCore(claimed.Session))
                        throw KernelException.Conflict("The session is no longer accepting execution.");
                    if (actor._taskCoordinator.IsSessionAutoDrainPausedCore(claimed.Session.Id))
                        throw KernelException.Conflict("The task worker is paused.");
                    if (work.IsQueuedMessage) actor._taskCoordinator.RequireDispatchWorkspace(claimed.Session);
                    if (policyAdmission.Failure is { } failure) throw failure;
                    if (actor._policyGeneration != policyAdmission.Generation)
                        throw KernelException.PolicyDenied("Active policy changed during turn authorization.");
                    return Task.CompletedTask;
                }, actor._actorShutdownCts.Token).ConfigureAwait(false);
                startupDeadline.Token.ThrowIfCancellationRequested();
                var agent = await actor.GetOrOpenAgentSessionCoreAsync(claimed.Session, null, startupDeadline.Token).ConfigureAwait(false);
                startupAgent = agent;
                return await actor.EnqueueAsync(async _ =>
                {
                    claimed.Startup.Token.ThrowIfCancellationRequested();
                    startupDeadline.Token.ThrowIfCancellationRequested();
                    var current = actor.RequireSessionCore(work.SessionId);
                    actor.RequireSessionDispatchAvailableCore(work.SessionId);
                    if (actor._taskCoordinator.IsSessionFrozenForDispatchCore(current) || actor._taskCoordinator.IsSessionAutoDrainPausedCore(current.Id) ||
                        !actor._runtimes.TryGetOpen(current.Id, out var handle) || !actor.HasRuntimeCredential(current.Id, handle))
                        throw KernelException.Conflict("The session changed during provider startup.");
                    if (current.Epoch != claimed.Session.Epoch ||
                        actor._policyGeneration != policyAdmission.Generation)
                        throw KernelException.Conflict("The session changed during provider startup.");
                    if (work.FinalizePromptCore(prompt) is not { } finalPrompt) return null;
                    prompt = finalPrompt;
                    var running = current with { Status = "running", UpdatedAtMs = actor.NowMs(), HasItems = true };
                    var evt = actor.SessionUpdatedEvent(running);
                    await actor.FlushRuntimeOutputCoreAsync(current).ConfigureAwait(false);
                    var turn = await work.RecordTurnStartCoreAsync(claimed.Turn, prompt, running, ct).ConfigureAwait(false);
                    await work.OnTurnCreatedAsync(turn).ConfigureAwait(false);
                    actor._sessions[running.Id] = running;
                    var turnCts = CancellationTokenSource.CreateLinkedTokenSource(ct, actor._actorShutdownCts.Token);
                    var active = new ActiveTurnState(claimed.Session, running.NativeThreadId, handle.ContextUsage,
                        handle.RuntimeActivity, turn, agent, turnCts, true, handle.Generation);
                    try
                    {
                        actor._scheduler.SetActive(running.Id, active);
                    }
                    catch
                    {
                        turnCts.Dispose();
                        throw;
                    }
                    onActivated(active);
                    await work.OnTurnActivatedCoreAsync(running, evt, running.UpdatedAtMs, ct).ConfigureAwait(false);
                    var effective = string.IsNullOrWhiteSpace(policyAdmission.Context) ? prompt :
                        $"<policy_context>\n{policyAdmission.Context}\n</policy_context>\n\n{prompt}";
                    var reportState = actor.CaptureLeadReportStateCore(running);
                    if (reportState is { } state)
                        effective = $"<report_state>{actor._reports.DescribeTurnState(state.UnchangedTurns)}</report_state>\n\n{effective}";
                    return new TurnStart(active, effective, running, reportState);
                }, actor._actorShutdownCts.Token).ConfigureAwait(false);
            }
            catch (Exception error)
            {
                // Registration can fail before returning the newly opened agent to this caller.
                // A retained unconfirmed handle already went through startup cleanup.
                if (startupAgent is not null ||
                    actor._runtimes.TryGetOpen(work.SessionId, out var opened) && opened.Generation != priorGeneration &&
                    !actor._runtimes.IsShutdownUnconfirmed(work.SessionId))
                {
                    try { await actor._runtimes.Get(work.SessionId).CloseAsync(actor._options.SessionStartupTimeout, CancellationToken.None).ConfigureAwait(false); }
                    catch { /* Setup settlement records unconfirmed shutdown. */ }
                }
                var settled = await actor.EnqueueAsync(_ => work.TrySettleSetupFailureCoreAsync(error, claimed.Turn,
                    actor.RequireSessionCore(work.SessionId)), CancellationToken.None).ConfigureAwait(false);
                if (settled) return null;
                throw;
            }
            finally
            {
                await actor.EnqueueAsync(_ =>
                {
                    actor._runtimes.Get(work.SessionId).EndLaunch(claimed.Startup);
                    return Task.CompletedTask;
                }, CancellationToken.None).ConfigureAwait(false);
            }
        }

        private async Task<TurnOutcome> StreamTurnAsync(ITurnWorkItem work, ActiveTurnState active, string effectivePrompt,
            AgentSessionDto session, CancellationToken ct)
        {
            var outcome = new TurnOutcome();
            try
            {
                var (prompt, injection) = await actor.PrepareMemoryPromptAsync(effectivePrompt, work.OwnerContent,
                    session, active.TurnDto, active.TurnCts.Token).ConfigureAwait(false);
                outcome.Memory = injection;
                var input = new TurnInput(prompt, active.TurnDto.Id, active.AgentSession.ConfigurationState?.NativeModel ?? active.Configuration.Model.ValueOrNull, active.AgentSession.ConfigurationState?.NativeEffort ?? active.Configuration.Effort.ValueOrNull,
                    actor.ResolveTurnImages(work.Attachments));
                await foreach (var evt in actor.ObserveTurnAsync(active, input, active.TurnCts.Token).ConfigureAwait(false))
                    await HandleEventAsync(work, active, outcome, evt).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (active.Interrupted || actor._actorShutdownCts.IsCancellationRequested)
            {
                outcome.Status = "interrupted";
                outcome.ErrorText = "Turn interrupted.";
            }
            catch (OperationCanceledException) when (!work.IsDurable && ct.IsCancellationRequested)
            {
                // The caller stopped waiting. Abandoned-turn cleanup returns the session to idle.
                throw;
            }
            catch (Exception ex)
            {
                outcome.Status = "failed";
                outcome.ErrorText = ex.Message;
            }

            try
            {
                await actor.SealTurn(active).ConfigureAwait(false);
            }
            catch (KernelException) when (active.Interrupted)
            {
                // The Stop caller sees the failure. Settlement records available evidence.
            }

            if (active.Control.HasUnfinishedCancel)
                outcome.Conclusive = false;
            bool stoppedBeforeDispatch;
            lock (active.Control.Sync)
                stoppedBeforeDispatch = active.Control.StoppedBeforeDispatch;
            if (stoppedBeforeDispatch)
            {
                outcome.Conclusive = true;
                outcome.RejectedBeforePrompt = true;
            }

            if (active.Interrupted && (outcome.Status == "completed" || outcome.RejectedBeforePrompt))
            {
                outcome.Status = "interrupted";
                outcome.ErrorText = "Turn interrupted.";
            }

            if ((work.IsDurable || active.Interrupted) && !outcome.Conclusive)
            {
                outcome.Status = "unknown";
                outcome.ErrorText ??= "Provider outcome could not be confirmed.";
            }

            return outcome;
        }

        private async Task HandleEventAsync(ITurnWorkItem work, ActiveTurnState active, TurnOutcome outcome, UnifiedAgentEvent evt)
        {
            var now = actor.NowMs();
            await RecordDeliveryEvidenceAsync(work, active, outcome, evt).ConfigureAwait(false);
            switch (evt)
            {
                case UnifiedAgentEvent.ThreadBound tb when !string.IsNullOrWhiteSpace(tb.NativeThreadId):
                    if (outcome.BoundThreadId is { } bound)
                        outcome.ConflictingThread |= bound != tb.NativeThreadId;
                    else
                    {
                        outcome.BoundThreadId = tb.NativeThreadId;
                        if (active.InitialThreadId is { } original)
                            outcome.ConflictingThread = original != tb.NativeThreadId;
                        else if (outcome.Delivered)
                        {
                            await actor._store.BindTurnThreadAsync(active.TurnDto, active.Provider, tb.NativeThreadId,
                                CancellationToken.None).ConfigureAwait(false);
                            await actor.EnqueueAsync(_ => BindThreadCoreAsync(active, tb.NativeThreadId)).ConfigureAwait(false);
                        }
                    }
                    break;

                case UnifiedAgentEvent.TextDelta or UnifiedAgentEvent.ThinkingDelta or
                     UnifiedAgentEvent.ToolCallStarted or UnifiedAgentEvent.ToolCallCompleted:
                    await active.Activity.Output.WaitAsync().ConfigureAwait(false);
                    try { await RecordOutputAsync(active, outcome, evt, now).ConfigureAwait(false); }
                    finally { active.Activity.Output.Release(); }
                    break;

                case UnifiedAgentEvent.ApprovalRequested approval:
                    await actor.EnqueueAsync(_ =>
                    {
                        actor.AdmitProviderApproval(active, approval);
                        return Task.CompletedTask;
                    }, CancellationToken.None).ConfigureAwait(false);
                    break;

                case UnifiedAgentEvent.ContextUsageUpdated contextUsage:
                    await actor.EnqueueAsync(async _ =>
                    {
                        var current = actor.RequireSessionCore(active.SessionId);
                        if (outcome.ConflictingThread || !active.MatchesSessionConfiguration(current))
                            return;
                        var updated = actor.ApplyContextUsageCore(current, active.AgentSession, active.ContextBinding,
                            contextUsage.ContextUsageRevision, contextUsage.Usage, now);
                        if (!ReferenceEquals(updated, current))
                            await actor.PersistAndEmitSessionUpdatedCoreAsync(updated, now, CancellationToken.None).ConfigureAwait(false);
                    }, CancellationToken.None).ConfigureAwait(false);
                    break;

                case UnifiedAgentEvent.TurnCompleted tc:
                    if (active.AgentSession.ExpectsKernelMcpHandshake)
                        await actor.ObserveTurnMcpExecutionAsync(active).ConfigureAwait(false);
                    outcome.Conclusive = true;
                    outcome.ForkAnchor = tc.ForkAnchor;
                    outcome.FinalUsage = tc.Usage;
                    outcome.FinalUsageRevision = tc.ContextUsageRevision;
                    outcome.CompletedPromptId = tc.CompletedPromptId;
                    break;

                case UnifiedAgentEvent.TurnInterrupted:
                    outcome.Conclusive = true;
                    outcome.Status = "interrupted";
                    outcome.ErrorText = "Provider confirmed the interruption.";
                    break;

                case UnifiedAgentEvent.TurnError te:
                    outcome.RejectedBeforePrompt = te.BeforePrompt;
                    outcome.Conclusive = te.IsConclusive;
                    outcome.Status = "failed";
                    outcome.ErrorText = $"{te.Code}: {te.Message}";
                    break;
            }
        }

        // Thread identity and proof of delivery can arrive in either order. Only the first binding
        // of the active context needs to publish a session update, including wake and task turns.
        private Task BindThreadCoreAsync(ActiveTurnState active, string? threadId)
        {
            if (threadId is null) return Task.CompletedTask;
            var session = actor.RequireSessionCore(active.SessionId);
            if (session.NativeThreadId is not null || !active.MatchesContext(session) ||
                !actor._scheduler.TryGetActive(session.Id, out var current) || current != active)
                return Task.CompletedTask;

            var bound = session with { NativeThreadId = threadId, UpdatedAtMs = actor.NowMs() };
            return actor.PersistAndEmitSessionUpdatedCoreAsync(bound, bound.UpdatedAtMs, CancellationToken.None);
        }

        // Any event that proves the provider received the prompt confirms delivery to the work item.
        private async Task RecordDeliveryEvidenceAsync(ITurnWorkItem work, ActiveTurnState active, TurnOutcome outcome,
            UnifiedAgentEvent evt)
        {
            var confirmsDelivery = evt is UnifiedAgentEvent.TurnAccepted or UnifiedAgentEvent.TextDelta { Delta.Length: > 0 } or
                UnifiedAgentEvent.ThinkingDelta or UnifiedAgentEvent.ToolCallStarted or
                UnifiedAgentEvent.ToolCallCompleted or UnifiedAgentEvent.ApprovalRequested or
                UnifiedAgentEvent.TurnCompleted or UnifiedAgentEvent.TurnInterrupted or
                UnifiedAgentEvent.TurnError { IsConclusive: true, BeforePrompt: false };
            if (!confirmsDelivery)
                return;

            // Persist the notice before publishing the durable input as delivered.
            if (outcome.Memory is { } memory && !outcome.MemoryNoticePersisted)
            {
                await RecordActivityAsync(actor.MemoryInjectionNotice(active.TurnDto, memory, actor.NowMs())).ConfigureAwait(false);
                outcome.MemoryNoticePersisted = true;
                if (actor._track.LeadSessionId == active.SessionId)
                    actor._lastInjectedMemoryVersion = memory;
            }

            try
            {
                await work.OnProviderDeliveredAsync(active.TurnDto, evt, outcome.BoundThreadId).ConfigureAwait(false);
                outcome.Delivered = true;
            }
            finally
            {
                // Session inputs bind in the receipt transaction. For reserved turns acknowledge
                // first to avoid redelivery, but still bind if Flow cleanup hits a closed mailbox.
                if (!active.ProviderAccepted && work.DispatchInputId is null && active.InitialThreadId is null &&
                    outcome.BoundThreadId is { } thread)
                    await actor._store.BindTurnThreadAsync(active.TurnDto, active.Provider, thread, CancellationToken.None).ConfigureAwait(false);
            }
            if (active.ProviderAccepted)
                return;
            await actor.EnqueueAsync(async _ =>
            {
                await BindThreadCoreAsync(active, outcome.BoundThreadId).ConfigureAwait(false);
                active.ProviderAccepted = true;
                active.WakeSteerRetryAfterMs = null;
                active.WakeSteerDeclines = 0;
                if (work.IsQueuedMessage)
                    actor.NotifyQueueChangedCore(active.SessionId);
                actor.PokeActiveTurn(active);
            }, actor._actorShutdownCts.Token).ConfigureAwait(false);
        }

        // Serialized with steer settlement for this turn. A late result keeps its original tool position.
        private async Task RecordOutputAsync(ActiveTurnState active, TurnOutcome outcome, UnifiedAgentEvent evt, long now)
        {
            switch (evt)
            {
                case UnifiedAgentEvent.TextDelta text:
                    await AppendChunkAsync(active, "assistant_text", text.Delta, now, text.MessageId, text.Phase)
                        .ConfigureAwait(false);
                    break;
                case UnifiedAgentEvent.ThinkingDelta thinking:
                    await AppendChunkAsync(active, "thinking", thinking.Delta, now).ConfigureAwait(false);
                    break;
                case UnifiedAgentEvent.ToolCallStarted tcs:
                    var sequence = active.Activity.NextSequence;
                    outcome.Tools[tcs.CallId] = (tcs.Name, sequence);
                    object args = tcs.Args;
                    bool? argsTruncated = null;
                    if (tcs.Args.GetRawText() is { Length: > ToolPreviewLimit } rawArgs)
                    {
                        args = TruncatePreview(rawArgs, ToolPreviewLimit);
                        argsTruncated = true;
                    }
                    actor.PublishTurnActivity(active,
                        KernelEventKinds.SessionToolProgress,
                        JsonHelpers.ToElement(new
                        {
                            sessionId = active.SessionId, turnId = active.TurnDto.Id, phase = "started", segment = sequence,
                            callId = tcs.CallId, name = tcs.Name, args, truncated = argsTruncated
                        }),
                        now);
                    await FlushChunkAsync(active, TurnItem(active, "tool_call",
                        JsonHelpers.ToElement(new { v = 1, sequence, callId = tcs.CallId, name = tcs.Name, args = tcs.Args }), now)).ConfigureAwait(false);
                    break;

                case UnifiedAgentEvent.ToolCallCompleted tcc:
                    outcome.Tools.TryGetValue(tcc.CallId, out var tool);
                    var name = tool.Name;
                    var truncateOutput = tcc.Output is { Length: > ToolPreviewLimit };
                    actor.PublishTurnActivity(active,
                        KernelEventKinds.SessionToolProgress,
                        JsonHelpers.ToElement(new
                        {
                            sessionId = active.SessionId, turnId = active.TurnDto.Id, phase = "completed",
                            segment = tool.Sequence == 0 ? (long?)null : tool.Sequence,
                            callId = tcc.CallId, name, isError = tcc.IsError,
                            output = truncateOutput ? TruncatePreview(tcc.Output, ToolPreviewLimit) : tcc.Output,
                            truncated = truncateOutput ? (bool?)true : null
                        }),
                        now);
                    await RecordActivityAsync(TurnItem(active, "tool_result",
                        JsonHelpers.ToElement(new { v = 1, callId = tcc.CallId, output = tcc.Output, isError = tcc.IsError,
                            through = (active.Activity.Pending?.Sequence ?? active.Activity.NextSequence) - 1 }), now)).ConfigureAwait(false);
                    break;
            }
        }

        private async Task AppendChunkAsync(ActiveTurnState active, string kind, string delta, long now,
            string? messageId = null, string? phase = null)
        {
            var activity = active.Activity;
            // Phase-only updates neither flush a different message nor advance the activity sequence.
            if (phase is { Length: > 0 } && messageId is not null && activity.Pending is { } pending &&
                pending.Kind == kind && pending.MessageId == messageId)
                pending.Phase = phase;
            if (delta.Length == 0) return;
            if (activity.Pending is { } previous && (previous.Kind != kind || previous.MessageId != messageId))
                await FlushChunkAsync(active).ConfigureAwait(false);
            var chunk = activity.Pending ??= new TranscriptChunk(kind, activity.NextSequence, now, messageId, phase);
            // C# and the web client both index the message in UTF-16 code units.
            var offset = chunk.Text.Length;
            chunk.Text.Append(delta);
            actor.PublishTurnActivity(active,
                kind == "thinking" ? KernelEventKinds.SessionThinkingDelta : KernelEventKinds.SessionTextDelta,
                JsonHelpers.ToElement(new { sessionId = active.SessionId, turnId = active.TurnDto.Id, delta, segment = chunk.Sequence, offset }), now);
        }

        private async Task FlushChunkAsync(ActiveTurnState active, SessionItemDto? next = null)
        {
            var items = new List<SessionItemDto>(2);
            if (active.Activity.Pending is { } chunk) items.Add(chunk.Item(active));
            if (next is not null) items.Add(next);
            await actor._store.AppendSessionItemsAsync(active.SessionId, items, CancellationToken.None).ConfigureAwait(false);
            active.Activity.Pending = null;
        }

        private Task RecordActivityAsync(SessionItemDto item) =>
            actor._store.AppendSessionItemsAsync(item.SessionId, [item], CancellationToken.None);

        private static SessionItemDto TurnItem(ActiveTurnState active, string kind, JsonElement payload, long now) =>
            new(Id: 0, SessionId: active.SessionId, TurnId: active.TurnDto.Id, Kind: kind, Payload: payload, CreatedAtMs: now);

        // Only the open chunk remains to be stored with the outcome.
        private static List<SessionItemDto> BuildFinalItems(ActiveTurnState active, TurnOutcome outcome, long now)
        {
            var items = new List<SessionItemDto>();
            if (active.Activity.Pending is { } chunk) items.Add(chunk.Item(active));
            if (outcome.Status is "failed" or "interrupted")
                items.Add(TurnItem(active, "turn_outcome", JsonHelpers.ToElement(new
                {
                    v = 1,
                    status = outcome.Status,
                    error = outcome.ErrorText ?? (outcome.Status == "interrupted" ? "Turn interrupted." : "Turn failed.")
                }), now));
            return items;
        }

        // The work item decides when its turn is persisted by calling the settlement's SettleAsync.
        // Turn is null when the work item never settled.
        private async Task<(SessionTurnDto? Turn, bool ShouldAutoCompact)> SettleTurnAsync(ITurnWorkItem work, TurnStart start,
            string prompt, TurnOutcome outcome)
        {
            var active = start.Active;
            var endNow = actor.NowMs();
            (SessionTurnDto? Turn, bool ShouldAutoCompact) settled = default;

            if (active.Interrupted && active.CloseRuntimeOnStop)
            {
                try
                {
                    await actor._runtimes.Get(active.SessionId).CloseAsync(actor._options.SessionStartupTimeout, CancellationToken.None,
                        expectedGeneration: active.OpenGeneration).ConfigureAwait(false);
                }
                catch { /* SessionRuntime retains ownership and records unconfirmed shutdown. */ }
                var unconfirmed = actor._runtimes.IsShutdownUnconfirmed(active.SessionId);
                outcome.Status = unconfirmed ? "unknown" : "interrupted";
                outcome.ErrorText = "Turn interrupted.";
                outcome.Conclusive = !unconfirmed;
            }

            async Task<SessionTurnDto> SettleAsync()
            {
                var result = await actor.EnqueueAsync(_ => SettleCoreAsync(work, start, prompt, outcome, endNow),
                    CancellationToken.None).ConfigureAwait(false);
                settled = result;
                return result.Turn;
            }

            await work.OnTurnSettledAsync(new TurnSettlement(active.TurnDto.Id, outcome.Status,
                active.Interrupted, outcome.Delivered, outcome.RejectedBeforePrompt, SettleAsync)).ConfigureAwait(false);
            return settled;
        }

        private async Task<(SessionTurnDto Turn, bool ShouldAutoCompact)> SettleCoreAsync(ITurnWorkItem work, TurnStart start,
            string prompt, TurnOutcome outcome, long endNow)
        {
            var active = start.Active;
            var sessionId = active.SessionId;
            var currentSession = actor.RequireSessionCore(sessionId);
            var reportedThread = outcome.BoundThreadId ?? active.AgentSession.NativeThreadId;
            if (string.IsNullOrWhiteSpace(reportedThread)) reportedThread = null;
            var sameContext = active.MatchesContext(currentSession);
            // A provider cannot silently rebind a live conversation or attach a foreign fork anchor.
            var conflictingThread = outcome.ConflictingThread ||
                currentSession.NativeThreadId is { } original && reportedThread is not null && original != reportedThread;
            if (conflictingThread) active.CloseRuntimeOnSettle = true;
            if (!conflictingThread && active.MatchesSessionConfiguration(currentSession))
            {
                if (outcome.FinalUsage is { } usage)
                    currentSession = actor.ApplyContextUsageCore(currentSession, active.AgentSession, active.ContextBinding,
                        outcome.FinalUsageRevision, usage, endNow);
                currentSession = actor.ApplyTrailingContextUsageCore(currentSession, active.AgentSession, active.ContextBinding,
                    outcome.CompletedPromptId, endNow);
            }

            var updatedSession = currentSession with
            {
                NativeThreadId = currentSession.NativeThreadId ?? (sameContext ? reportedThread : null),
                Status = outcome.Status == "unknown" ? "unknown" : "idle",
                UnknownReason = outcome.Status == "unknown" ? (actor._runtimes.IsShutdownUnconfirmed(sessionId) ? "shutdown_unconfirmed" : active.Control.StopTimedOut ? "stop_timeout" : "stream_lost") : null,
                UnknownTurnId = outcome.Status == "unknown" ? active.TurnDto.Id : null,
                UnknownLastError = null, ReconnectInvalidated = false,
                UpdatedAtMs = endNow,
                LastNotifiableTurnAtMs = outcome.Status is "completed" or "failed"
                    ? Math.Max(currentSession.LastNotifiableTurnAtMs ?? 0, endNow)
                    : currentSession.LastNotifiableTurnAtMs
            };
            var anchor = sameContext && !conflictingThread && outcome.Status == "completed" &&
                !string.IsNullOrWhiteSpace(outcome.ForkAnchor) ? outcome.ForkAnchor : null;
            var completedTurn = active.TurnDto with
            {
                Status = outcome.Status,
                HasForkAnchor = anchor is not null,
                ForkAnchor = anchor,
                Usage = outcome.FinalUsage is null ? null : JsonHelpers.ToElement(outcome.FinalUsage),
                ErrorText = outcome.ErrorText,
                CompletedAtMs = outcome.Status == "unknown" ? null : endNow
            };

            var items = BuildFinalItems(active, outcome, endNow);
            await work.PersistSettlementCoreAsync(outcome.Delivered, outcome.RejectedBeforePrompt, completedTurn, items, updatedSession)
                .ConfigureAwait(false);
            active.Activity.Pending = null;
            if (completedTurn.Status == "completed" && start.ReportState is { } reportState)
                actor.RecordCompletedLeadTurnCore(reportState);

            actor._runtimes.Get(sessionId).TouchUsed();
            if (updatedSession.Status == "unknown") actor.RevokeSessionRuntime(sessionId);
            if (actor._track.ClosedAtMs is not null || updatedSession.ArchivedAtMs is not null)
            {
                active.CloseRuntimeOnSettle = true;
                actor.RevokeSessionRuntime(sessionId);
            }
            if (actor._taskCoordinator.TryGetActiveOwningTaskCore(sessionId) is { Status: TaskRunStatus.Pending } ||
                actor.HasPendingFlowTaskForSessionCore(sessionId))
                await actor._taskCoordinator.ScheduleEligibleTasksCoreAsync(CancellationToken.None).ConfigureAwait(false);
            await actor.NotifyParentCoreAsync(updatedSession, "turn_end", "turn:" + completedTurn.Id,
                $"Child session '{sessionId}' turn '{completedTurn.Id}' ended as {completedTurn.Status}.").ConfigureAwait(false);
            active.Settled.TrySetResult(outcome.Conclusive);
            var settledSession = actor._sessions[sessionId];
            var autoCompact = !active.CloseRuntimeOnSettle &&
                              !actor._taskCoordinator.IsSessionFrozenForDispatchCore(settledSession) &&
                              !actor._taskCoordinator.IsSessionAutoDrainPausedCore(sessionId) &&
                              settledSession.Status == "idle" && outcome.Status == "completed" &&
                              actor.CurrentContextUsageRatioCore(settledSession) >= actor.AutoCompactionThreshold;
            return (completedTurn, autoCompact);
        }

        private async Task<int?> TryAutoCompactAsync(string sessionId)
        {
            try
            {
                return (await actor.CompactSessionInternalAsync(sessionId, CancellationToken.None, automatic: true).ConfigureAwait(false)).Epoch;
            }
            catch (KernelException ex) when (ex.Code == KernelErrorCode.Conflict)
            {
                // A new turn reserved the session before optional compaction.
                return null;
            }
        }

        // Runs on every exit once the turn was activated. It only acts on a turn that is still the session's
        // active turn, which means the turn never settled.
        private async Task CleanUpAbandonedTurnAsync(ITurnWorkItem work, ActiveTurnState active)
        {
            ObserveTaskFault(actor.SealTurn(active));
            try
            {
                if (!actor._actorShutdownCts.IsCancellationRequested)
                    await actor.EnqueueAsync(async _ =>
                    {
                        if (!actor._scheduler.TryGetActive(active.SessionId, out var current) || !ReferenceEquals(current, active))
                            return;
                        if (active.Interrupted && !active.CloseRuntimeOnStop && !HasStopEvidence(active))
                        {
                            active.RuntimeActivity.OutputAwaitingSettlement.Clear();
                            var session = actor.RequireSessionCore(active.SessionId);
                            if (!work.IsDurable)
                            {
                                var unknown = session with { Status = "unknown", UnknownReason = "stream_lost", UnknownTurnId = active.TurnDto.Id, UpdatedAtMs = actor.NowMs() };
                                actor.RevokeSessionRuntime(session.Id);
                                await actor.PersistAndEmitSessionUpdatedCoreAsync(unknown, unknown.UpdatedAtMs, CancellationToken.None)
                                    .ConfigureAwait(false);
                            }
                            actor._scheduler.RemoveActive(active.SessionId);
                            return;
                        }
                        await actor.ReleaseTurnAndDrainRuntimeOutputCoreAsync(actor.RequireSessionCore(active.SessionId), active.TurnDto.Id)
                            .ConfigureAwait(false);
                        await work.OnTurnAbandonedCoreAsync().ConfigureAwait(false);
                    }, CancellationToken.None).ConfigureAwait(false);
            }
            finally
            {
                active.Settled.TrySetResult(false);
                active.TurnCts.Dispose();
            }
        }
    }
}

using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Internal;
using Perga.Kernel.Ports;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    private AgentSessionDto? RequireInteropCore(InteropPrincipal principal, AgentSessionDto? target = null,
        bool write = false, bool destructive = false)
    {
        if (principal is InteropPrincipal.Human) return null;
        var identity = (InteropPrincipal.Session)principal;
        if (identity.TrackId != TrackId) throw KernelException.Forbidden("The caller belongs to another Track.");
        var caller = RequireSessionCore(identity.SessionId);
        if (write) RequireRuntimeBindingCore(identity);
        else if (caller.ArchivedAtMs is not null) throw KernelException.Forbidden("The caller is archived.");
        if (target is not null)
            SessionPolicy.RequireAccess(principal, target, caller, write, _scheduler.HasActive(target.Id), destructive);
        return caller;
    }

    private OpenSessionHandle RequireRuntimeBindingCore(InteropPrincipal.Session identity, bool authorized = true)
    {
        if (identity.TrackId != TrackId) throw KernelException.Forbidden("The caller belongs to another Track.");
        var session = RequireSessionCore(identity.SessionId);
        if (_disposed || _track.ClosedAtMs is not null || _deletingTrack || _closingTrack ||
            session.ArchivedAtMs is not null || session.Status is "unknown" or "stopping" ||
            identity.RuntimeBindingId is not { } bindingId ||
            !_runtimes.TryGetOpen(session.Id, out var open) || open.RuntimeBindingId != bindingId)
            throw KernelException.Conflict("The originating session runtime is no longer authorized.");
        RequireRuntimeWriteFence(identity, open, authorized);
        return open;
    }

    // Also used at the recipient's message commit point. Read only lifecycle state
    // that is safe to observe without entering the sender's mailbox.
    private void RequireRuntimeWriteFence(InteropPrincipal.Session identity, OpenSessionHandle open, bool authorized = true,
        ActiveTurnState? originatingTurn = null)
    {
        var runtime = _runtimes.Get(identity.SessionId);
        if (_disposed || _track.ClosedAtMs is not null || _closingTrack || _deletingTrack ||
            runtime.IsDisposing || runtime.IsShutdownUnconfirmed || originatingTurn?.Interrupted == true ||
            _scheduler.TryGetActive(identity.SessionId, out var active) && active.Interrupted ||
            _mcpBridge.ResolveToken(identity.Token) is not { } credential ||
            credential.TrackId != TrackId || credential.SessionId != identity.SessionId ||
            credential.RuntimeBindingId != open.RuntimeBindingId)
            throw KernelException.Conflict("The originating session runtime is no longer authorized.");
        lock (open.RuntimeControl.Sync)
            if (open.RuntimeControl.Phase != ExecutionPhase.Running)
                throw KernelException.Conflict("The originating session runtime is no longer authorized.");
        if (authorized && identity.AuthorizedPolicyGeneration != _policyGeneration)
            throw KernelException.PolicyDenied("Active policy changed after authorization.");
        runtime.TouchUsed();
    }

    private bool HasRuntimeCredential(string sessionId, OpenSessionHandle open) =>
        _mcpBridge.GetTokenForSession(sessionId) is { } token &&
        _mcpBridge.ResolveToken(token) is { } credential && credential.RuntimeBindingId == open.RuntimeBindingId;

    private void RequireMcpAuthorizationCore(InteropPrincipal.Session? authorization)
    {
        if (authorization is not null) RequireRuntimeBindingCore(authorization);
    }

    // The store runs this after its writer wait, before the transaction changes any state.
    private Action? CaptureMcpWriteFenceCore(InteropPrincipal.Session? authorization)
    {
        if (authorization is null) return null;
        var open = RequireRuntimeBindingCore(authorization);
        return () => RequireRuntimeWriteFence(authorization, open);
    }

    private void RequireSessionMutationCore(AgentSessionDto session, InteropPrincipal principal, int? expectedEpoch = null,
        bool destructive = false)
    {
        RequireInteropCore(principal, session, write: true, destructive: destructive);
        if (expectedEpoch is { } epoch && session.Epoch != epoch)
            throw KernelException.Conflict("The session epoch changed.");
        RequireSessionWritableCore(session);
    }

    private void RequireSessionWritableCore(AgentSessionDto session)
    {
        if (_track.ClosedAtMs is not null || session.ArchivedAtMs is not null)
            throw KernelException.PreconditionFailed("Reopen the conversation before modifying it.");
        if (_taskCoordinator.TryGetActiveOwningTaskCore(session.Id) is { } task)
        {
            if (!_taskCoordinator.TryGetActiveRun(task.Id, out var active) || active.Settling || task.Status != TaskRunStatus.Running)
                throw KernelException.Conflict("The task is no longer running. Refresh the task before sending a command.");
            _taskCoordinator.RequireDispatchWorkspace(session);
        }
    }

    public Task<IReadOnlyList<SessionSummaryDto>> ListSessionsAsync(SessionListFilter filter, InteropPrincipal caller, CancellationToken ct) =>
        EnqueueAsync(async _ =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            RequireInteropCore(caller);
            return await ReadModelCore().ListSessionsAsync(filter, ct).ConfigureAwait(false);
        }, ct);

    public async Task<AgentSessionDto> UpdateSessionAsync(string sessionId, UpdateSessionRequest request,
        InteropPrincipal caller, CancellationToken ct)
    {
        var configChanged = request.Provider is not null || request.Model.IsSet || request.ReasoningEffort.IsSet || request.PermissionMode.IsSet;
        // Human permission-only edits can use the provider's static catalog or the target's live modes.
        var needsProbe = request.Provider is not null || request.Model.IsSet || request.ReasoningEffort.IsSet ||
            request.PermissionMode.IsSet && caller is InteropPrincipal.Session;
        if (!needsProbe)
            return await ApplySessionUpdateAsync(sessionId, request, caller, configChanged, [], ct).ConfigureAwait(false);

        Interlocked.Increment(ref _inFlightExternalOps);
        try
        {
            await EnqueueAsync(async _ =>
            {
                await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
                RequireSessionUpdateCore(sessionId, request, caller, configChanged);
            }, ct).ConfigureAwait(false);
            var providers = await ProbeSessionProvidersAsync(ct).ConfigureAwait(false);
            return await ApplySessionUpdateAsync(sessionId, request, caller, configChanged, providers, ct).ConfigureAwait(false);
        }
        finally
        {
            Interlocked.Decrement(ref _inFlightExternalOps);
        }
    }

    private AgentSessionDto RequireSessionUpdateCore(string sessionId, UpdateSessionRequest request,
        InteropPrincipal caller, bool configChanged)
    {
        var session = RequireSessionCore(sessionId);
        RequireInteropCore(caller, session, write: true, destructive: request.Archived == true || request.Provider is not null);
        if (_track.ClosedAtMs is not null) throw KernelException.PreconditionFailed("The Track is closed.");
        if (_taskCoordinator.TryGetActiveOwningTaskCore(sessionId) is { Status: not TaskRunStatus.Pending } task)
        {
            if (!_taskCoordinator.TryGetActiveRun(task.Id, out var active) || active.Settling || task.Status != TaskRunStatus.Running)
                throw KernelException.Conflict("The task is no longer running. Refresh the task before updating it.");
            _taskCoordinator.RequireDispatchWorkspace(session);
        }
        if (configChanged && request.ExpectedConfigVersion is { } version && version != session.ConfigVersion)
            throw KernelException.Conflict("Session configuration changed. Refresh before updating it.");
        if (configChanged && caller is InteropPrincipal.Session && request.ExpectedConfigVersion is null)
            throw KernelException.InvalidArgument("expectedConfigVersion is required for configuration updates.");
        if (request.Provider is { } provider && SessionLaunchValidator.NormalizeProvider(provider) !=
            SessionLaunchValidator.NormalizeProvider(session.Provider) && _scheduler.IsOccupied(session))
            throw KernelException.PreconditionFailed("Provider changes require an idle session.");
        return session;
    }

    private async Task<AgentSessionDto> ApplySessionUpdateAsync(string sessionId, UpdateSessionRequest request,
        InteropPrincipal caller, bool configChanged, IReadOnlyList<ProviderStatus> providers, CancellationToken ct)
    {
        var operation = await EnqueueAsync(async actor =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            var session = RequireSessionUpdateCore(sessionId, request, caller, configChanged);
            var provider = request.Provider is { } requestedProvider
                ? SessionLaunchValidator.NormalizeProvider(requestedProvider)
                : session.Provider;
            var providerChanged = SessionLaunchValidator.NormalizeProvider(provider) != SessionLaunchValidator.NormalizeProvider(session.Provider);
            var requestedModel = string.IsNullOrWhiteSpace(request.Model.Value) ? null : request.Model.Value.Trim();
            var requestedEffort = string.IsNullOrWhiteSpace(request.ReasoningEffort.Value) ? null : request.ReasoningEffort.Value.Trim();
            var model = request.Model.IsSet || providerChanged ? requestedModel : session.Model;
            var effort = request.ReasoningEffort.IsSet || providerChanged ? requestedEffort : session.ReasoningEffort;
            var permissionMode = session.PermissionMode;
            if (configChanged)
            {
                var status = SessionLaunchValidator.ValidateProvider(providers, SessionLaunchValidator.NormalizeProvider(provider),
                    explicitlySelected: request.Provider is not null, requireAvailable: caller is InteropPrincipal.Session);
                SessionLaunchValidator.ValidateModelAndEffort(provider, status, requestedModel, model, requestedEffort);
                if (request.PermissionMode.IsSet || providerChanged)
                {
                    var nativeMode = request.PermissionMode.Value;
                    permissionMode = RuntimePermissionModes.Resolve(provider, nativeMode, nativeMode is null ? null :
                        ResolvePermissionCatalogCore(SessionLaunchValidator.NormalizeProvider(provider), status, sessionId,
                            useTrackCatalog: caller is InteropPrincipal.Session));
                }
            }
            var modelChanged = providerChanged || model != session.Model || effort != session.ReasoningEffort;
            var archivedAtMs = session.ArchivedAtMs;
            if (request.Archived == true) archivedAtMs ??= NowMs();
            else if (request.Archived == false) archivedAtMs = null;
            var updated = session with
            {
                Title = request.Title?.Trim() ?? session.Title,
                ArchivedAtMs = archivedAtMs,
                Provider = provider,
                Model = model,
                ReasoningEffort = effort,
                PermissionMode = permissionMode,
                ConfigVersion = configChanged ? checked(session.ConfigVersion + 1) : session.ConfigVersion,
                NativeThreadId = providerChanged ? null : session.NativeThreadId,
                ContextUsage = modelChanged ? null : session.ContextUsage,
                UpdatedAtMs = NowMs()
            };
            if (providerChanged) updated = await StartEmptyLineageAsync(updated, ct).ConfigureAwait(false);
            ct.ThrowIfCancellationRequested();
            if (providerChanged) OnSessionLineageResetCore(sessionId);
            await PersistAndEmitSessionUpdatedCoreAsync(updated, updated.UpdatedAtMs,
                request.Archived == true ? _actorShutdownCts.Token : ct).ConfigureAwait(false);
            if (modelChanged) InvalidateContextBindingCore(sessionId);
            if (providerChanged || request.Archived == true)
            {
                RevokeSessionRuntime(sessionId);
                if (_scheduler.TryGetActive(sessionId, out var active))
                    active.CloseRuntimeOnSettle = true;
                else if (_scheduler.IsIdleForRuntimeClose(sessionId) && _runtimes.TryGetOpen(sessionId, out var open))
                    return actor.TrackSessionUpdateCloseAsync(updated, open.Generation);
            }
            return Task.FromResult(updated);
        }, ct).ConfigureAwait(false);
        return await operation.WaitAsync(ct).ConfigureAwait(false);
    }

    private Task<AgentSessionDto> TrackSessionUpdateCloseAsync(AgentSessionDto updated, long generation)
    {
        var completion = new TaskCompletionSource<AgentSessionDto>(TaskCreationOptions.RunContinuationsAsynchronously);
        _ = TrackBackgroundJob(async () =>
        {
            try
            {
                await CloseSessionRuntimeAsync(updated.Id, generation, propagateFailure: true).ConfigureAwait(false);
                completion.TrySetResult(updated);
            }
            catch (Exception error)
            {
                completion.TrySetException(error);
            }
        });
        return completion.Task;
    }

    private void ScheduleSessionRuntimeCloseCore(string sessionId, bool revokeToken = false)
    {
        if (revokeToken) RevokeSessionRuntime(sessionId);
        if (_scheduler.TryGetActive(sessionId, out var active))
            active.CloseRuntimeOnSettle = true;
        else if (_runtimes.TryGetOpen(sessionId, out var open))
            _ = TrackBackgroundJob(() => CloseSessionRuntimeAsync(sessionId, open.Generation));
    }

    private async Task<bool> CloseSessionRuntimeAsync(string sessionId, long expectedGeneration,
        bool propagateFailure = false, bool dueToIdle = false, string? allowDispatchInputId = null)
    {
        var runtime = _runtimes.Get(sessionId);
        try
        {
            return await runtime.CloseAsync(_options.SessionStartupTimeout, _actorShutdownCts.Token,
                shouldClose: () => _scheduler.IsIdleForRuntimeClose(sessionId, allowDispatchInputId) &&
                    (!dueToIdle || !runtime.IsShutdownUnconfirmed &&
                        runtime.Snapshot is { } handle && RuntimeIsIdleCore(handle)),
                expectedGeneration: expectedGeneration).ConfigureAwait(false);
        }
        catch (Exception)
        {
            if (!_actorShutdownCts.IsCancellationRequested && runtime.IsShutdownUnconfirmed)
                await EnqueueAsync(_ => MarkShutdownUnconfirmedIfNeededAsync(sessionId),
                    touchActivity: false).ConfigureAwait(false);
            if (propagateFailure) throw;
            return false;
        }
    }

    internal async Task<int> EvictIdleSessionRuntimesAsync(CancellationToken ct = default)
    {
        if (_disposed || _runtimes.SnapshotOpen().Count == 0)
            return 0;

        List<(string SessionId, long Generation, bool DueToIdle)> candidates;
        try
        {
            candidates = await EnqueueAsync(_ =>
            {
                var idle = new List<(string, long, bool)>();
                if (!_hydrated) return Task.FromResult(idle);
                foreach (var (sessionId, handle) in _runtimes.SnapshotOpen())
                {
                    if (_runtimes.Get(sessionId).HasActiveWork ||
                        !_sessions.TryGetValue(sessionId, out var session) ||
                        !_scheduler.IsIdleForRuntimeClose(sessionId)) continue;
                    var retired = session.ArchivedAtMs is not null || _track.ClosedAtMs is not null ||
                        !HasRuntimeCredential(sessionId, handle);
                    if (retired)
                    {
                        idle.Add((sessionId, handle.Generation, false));
                        continue;
                    }
                    if (!RuntimeIsIdleCore(handle) || _scheduler.IsOccupied(session)) continue;
                    if (handle.Agent.SupportsSessionResume && !string.IsNullOrWhiteSpace(session.NativeThreadId))
                        idle.Add((sessionId, handle.Generation, true));
                }
                return Task.FromResult(idle);
            }, ct, touchActivity: false).ConfigureAwait(false);
        }
        catch (ObjectDisposedException) when (_disposed)
        {
            return 0;
        }

        if (candidates.Count == 0) return 0;
        var results = await Task.WhenAll(candidates.Select(candidate =>
            CloseSessionRuntimeAsync(candidate.SessionId, candidate.Generation, dueToIdle: candidate.DueToIdle)))
            .ConfigureAwait(false);
        return results.Count(closed => closed);
    }

    private bool RuntimeIsIdleCore(OpenSessionHandle handle)
    {
        var timeout = SessionIdleTimeout;
        return timeout > TimeSpan.Zero && handle.LastUsedAtMs <= NowMs() - (long)timeout.TotalMilliseconds &&
            !handle.RuntimeActivity.Tasks.Values.Any(task => task.Status is "running" or "pending") &&
            !_approvals.Values.Any(approval => ReferenceEquals(approval.Control, handle.RuntimeControl)) &&
            !_interactions.HasRuntimeWaiter(handle.RuntimeControl);
    }

    private async Task NotifyParentCoreAsync(AgentSessionDto child, string policy, string key, string prompt)
    {
        if (child.NotifyParent != policy || child.ParentSessionId is not { } parentId ||
            !_sessions.TryGetValue(parentId, out var parent) || parent.ArchivedAtMs is not null) return;
        await _store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(TrackId, TrackWakeKinds.TaskSettled,
            key, prompt) with { TargetSessionId = parentId }, CancellationToken.None).ConfigureAwait(false);
        await PokeSessionCoreAsync(parentId).ConfigureAwait(false);
    }

    private SessionCapabilitiesDto ReadCapabilitiesCore(AgentSessionDto session)
    {
        _runtimes.TryGetOpen(session.Id, out var handle);
        if (!string.Equals(handle?.LaunchSpec.Provider, session.Provider, StringComparison.OrdinalIgnoreCase)) handle = null;
        var configuration = handle?.WorkerConfiguration;
        var supportsResume = handle?.Agent.SupportsSessionResume ?? EffectiveAgentRuntime.CanResumeSession(session.Provider);
        // Live handles report their own native compact support; evicted resumable sessions can reopen on compact.
        var canResumeForCompact = supportsResume && !session.ReconnectInvalidated &&
            !string.IsNullOrWhiteSpace(session.NativeThreadId);
        return new(configuration?.Models ?? [], configuration?.DefaultModel, configuration?.DefaultReasoningEffort,
            handle?.Agent.AvailablePermissionModes ?? [], handle?.Agent.SupportsNativeSteer == true,
            supportsResume, handle?.Agent.SupportsNativeCompact ?? canResumeForCompact,
            handle?.Agent.SupportsFork ?? EffectiveAgentRuntime.CanForkSession(session.Provider),
            session.RollbackFloorTurnIndex, session.RollbackStartsEmpty);
    }
}

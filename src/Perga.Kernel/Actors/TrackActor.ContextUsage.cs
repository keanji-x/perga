using Perga.AgentKit;
using Perga.Contracts;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    private static bool HasCurrentContextConfigurationCore(AgentSessionDto session, OpenSessionHandle open) =>
        string.Equals(open.LaunchSpec.Provider, session.Provider, StringComparison.OrdinalIgnoreCase) &&
        open.Selection == SessionConfiguration.FromNullable(session.Model, session.ReasoningEffort, session.PermissionMode) &&
        open.Confirmation is not null && open.Confirmation == open.Agent.ConfigurationState;

    private bool IsCurrentContextBindingCore(
        AgentSessionDto session, IAgentSession provider, LiveContextUsage state) =>
        _runtimes.TryGetOpen(session.Id, out var open) && ReferenceEquals(provider, open.Agent) &&
        HasCurrentContextConfigurationCore(session, open) &&
        ReferenceEquals(state, open.ContextUsage);

    private AgentSessionDto ApplyContextUsageCore(
        AgentSessionDto session, IAgentSession provider, LiveContextUsage state, long? revision, TokenUsage usage, long atMs, string? nativeThreadId = null)
    {
        if (!IsCurrentContextBindingCore(session, provider, state) ||
            revision is null || provider.ContextUsageRevision != revision ||
            usage.EffectiveUsedTokens < 0 || usage.ContextWindowTokens is <= 0)
        {
            return session;
        }

        _runtimes.TryGetOpen(session.Id, out var open);
        state.WindowTokens = usage.ContextWindowTokens ?? (provider.CanReuseContextWindow && state.Revision == revision ? state.WindowTokens : null);
        state.Revision = revision;
        state.Latest = new SessionContextUsage(usage.EffectiveUsedTokens, state.WindowTokens, atMs);
        SessionContextUsageBinding? binding = null;
        if (open is not null)
        {
            var (effectiveModel, effectiveEffort) = EffectiveConfigurationCore(session, open);
            binding = new SessionContextUsageBinding(
                SessionLaunchValidator.NormalizeProvider(open.LaunchSpec.Provider),
                nativeThreadId ?? provider.NativeThreadId ?? session.NativeThreadId,
                effectiveModel,
                effectiveEffort,
                session.Epoch);
        }
        return session with { ContextUsage = state.Latest, ContextUsageBinding = binding, UpdatedAtMs = atMs };
    }

    private AgentSessionDto ApplyTrailingContextUsageCore(
        AgentSessionDto session, IAgentSession provider, LiveContextUsage state, long? completedPromptId, long atMs, string? nativeThreadId = null)
    {
        var trailing = state.Trailing;
        var window = state.TrailingWithWindow;
        state.Trailing = null;
        state.TrailingWithWindow = null;
        if (completedPromptId is null || trailing is null || trailing.CompletedPromptId != completedPromptId)
            return session;
        if (window is not null && window.CompletedPromptId == completedPromptId && !ReferenceEquals(window, trailing))
            session = ApplyContextUsageCore(session, provider, state, window.ContextUsageRevision, window.Usage, atMs, nativeThreadId ?? window.NativeThreadId);
        return ApplyContextUsageCore(session, provider, state, trailing.ContextUsageRevision, trailing.Usage, atMs, nativeThreadId ?? trailing.NativeThreadId);
    }

    private void InvalidateContextBindingCore(string sessionId) => _runtimes.Get(sessionId).InvalidateContextUsage();

    private double? CurrentContextUsageRatioCore(AgentSessionDto session) =>
        _runtimes.TryGetOpen(session.Id, out var provider) &&
        HasCurrentContextConfigurationCore(session, provider) &&
        provider.ContextUsage is { } state &&
        state.Revision == provider.Agent.ContextUsageRevision && ReferenceEquals(session.ContextUsage, state.Latest)
            ? state.Latest?.Ratio
            : null;

    private static (string? Model, string? ReasoningEffort) EffectiveConfigurationCore(AgentSessionDto session, OpenSessionHandle? open) =>
        open is not null
            ? (open.Confirmation?.NativeModel ?? open.LaunchSpec.Model ?? session.Model,
               open.Confirmation?.NativeEffort ?? open.LaunchSpec.ReasoningEffort ?? session.ReasoningEffort)
            : (session.Model, session.ReasoningEffort);

    private double? ResolveVerifiedCompactionContextUsageRatioCore(AgentSessionDto session)
    {
        if (session.ContextUsage is not { Ratio: { } ratio } ||
            session.ContextUsageBinding is not { } binding ||
            string.IsNullOrWhiteSpace(session.NativeThreadId) ||
            session.ReconnectInvalidated ||
            !EffectiveAgentRuntime.CanResumeSession(session.Provider))
        {
            return null;
        }

        var normalizedProvider = SessionLaunchValidator.NormalizeProvider(session.Provider);
        if (!string.Equals(binding.Provider, normalizedProvider, StringComparison.Ordinal) ||
            !string.Equals(binding.NativeThreadId, session.NativeThreadId, StringComparison.Ordinal) ||
            binding.Epoch != session.Epoch)
        {
            return null;
        }

        if (_runtimes.TryGetOpen(session.Id, out var open))
        {
            if (!HasCurrentContextConfigurationCore(session, open))
                return null;
            if (!string.IsNullOrWhiteSpace(open.Agent.NativeThreadId) &&
                !string.Equals(open.Agent.NativeThreadId, session.NativeThreadId, StringComparison.Ordinal))
            {
                return null;
            }
            var (effectiveModel, effectiveEffort) = EffectiveConfigurationCore(session, open);
            if (!string.Equals(binding.Model, effectiveModel, StringComparison.Ordinal) ||
                !string.Equals(binding.ReasoningEffort, effectiveEffort, StringComparison.Ordinal))
            {
                return null;
            }

            if (open.ContextUsage.Latest is not null &&
                (open.ContextUsage.Revision != open.Agent.ContextUsageRevision ||
                 !ReferenceEquals(session.ContextUsage, open.ContextUsage.Latest)))
                return null;
        }
        else
        {
            // When the runtime is reclaimed, reject explicit model/effort mismatches immediately;
            // provider-default (null) selections are verified against the confirmed runtime config after reopen.
            if (session.Model is not null && !string.Equals(binding.Model, session.Model, StringComparison.Ordinal))
                return null;
            if (session.ReasoningEffort is not null && !string.Equals(binding.ReasoningEffort, session.ReasoningEffort, StringComparison.Ordinal))
                return null;
        }

        return ratio;
    }

    private async Task RegisterOpenAgentSessionCoreAsync(
        AgentSessionDto session,
        IAgentSession agentSession,
        HarnessLaunchSpec launchSpec,
        CancellationToken ct)
    {
        var confirmation = agentSession.ConfigurationState;
        RequireConfirmedConfiguration(session, agentSession, confirmation);
        await RegisterConfirmedOpenAgentSessionCoreAsync(session, agentSession, launchSpec, confirmation, ct).ConfigureAwait(false);
    }

    // Call only after validating the complete launch tuple in this mailbox operation.
    private async Task RegisterConfirmedOpenAgentSessionCoreAsync(
        AgentSessionDto session, IAgentSession agentSession, HarnessLaunchSpec launchSpec, ConfirmedConfiguration? confirmation, CancellationToken ct)
    {
        var sessionId = session.Id;
        var expectedEpoch = session.Epoch;
        await RegisterRuntimeActivityCoreAsync(session, agentSession).ConfigureAwait(false);
        var pending = agentSession.AttachIdleContextUsageHandler(idleUsage =>
            EnqueueIdleContextUsage(sessionId, agentSession, expectedEpoch, idleUsage));

        AgentSessionDto? updated = null;
        foreach (var observation in pending)
        {
            if (TryBuildIdleContextUsageUpdateCore(sessionId, agentSession, expectedEpoch, observation, out var next, bindPending: true))
                updated = next;
        }

        if (updated is not null)
        {
            try
            {
                await PersistAndEmitSessionUpdatedCoreAsync(updated, updated.UpdatedAtMs, ct).ConfigureAwait(false);
            }
            catch
            {
                // Best-effort pending idle usage persistence; never fail or dispose an already-bound session.
            }
        }
    }

    private void EnqueueIdleContextUsage(
        string sessionId,
        IAgentSession expectedSession,
        int expectedEpoch,
        IdleContextUsage idleUsage)
    {
        if (_disposed || _actorShutdownCts.IsCancellationRequested)
        {
            return;
        }

        TouchActivity();
        Interlocked.Increment(ref _queuedMailboxOps);
        var written = _mailbox.Writer.TryWrite(new MailboxItem(
            Execute: async actor =>
            {
                try
                {
                    if (actor._disposed || actor._actorShutdownCts.IsCancellationRequested || actor._track.ClosedAtMs is not null)
                    {
                        return;
                    }

                    await actor.EnsureHydratedCoreAsync(CancellationToken.None).ConfigureAwait(false);
                    if (actor.TryBuildIdleContextUsageUpdateCore(
                            sessionId, expectedSession, expectedEpoch, idleUsage, out var updated))
                    {
                        await actor.PersistAndEmitSessionUpdatedCoreAsync(
                            updated, updated.UpdatedAtMs, CancellationToken.None).ConfigureAwait(false);
                    }
                }
                catch
                {
                    // Best-effort idle usage persistence; ignore shutdown/eviction races.
                }
                finally
                {
                    actor.TouchActivity();
                    Interlocked.Decrement(ref actor._queuedMailboxOps);
                }
            },
            Abort: _ => Interlocked.Decrement(ref _queuedMailboxOps)));

        if (!written)
        {
            Interlocked.Decrement(ref _queuedMailboxOps);
        }
    }

    private bool TryBuildIdleContextUsageUpdateCore(
        string sessionId,
        IAgentSession expectedSession,
        int expectedEpoch,
        IdleContextUsage idleUsage,
        out AgentSessionDto updated,
        bool bindPending = false)
    {
        updated = null!;
        if (_track.ClosedAtMs is not null ||
            !_sessions.TryGetValue(sessionId, out var current) ||
            current.ArchivedAtMs is not null ||
            current.Epoch != expectedEpoch ||
            (current.Status == "unknown" || !bindPending && _scheduler.IsRecovering(sessionId)) ||
            !_runtimes.TryGetOpen(sessionId, out var openSession) ||
            !ReferenceEquals(openSession.Agent, expectedSession))
        {
            return false;
        }

        if (!HasCurrentContextConfigurationCore(current, openSession))
        {
            return false;
        }

        if (!string.IsNullOrWhiteSpace(current.NativeThreadId) &&
            !string.IsNullOrWhiteSpace(idleUsage.NativeThreadId) &&
            !string.Equals(current.NativeThreadId, idleUsage.NativeThreadId, StringComparison.Ordinal))
        {
            return false;
        }

        if (_scheduler.HasActive(sessionId) || _scheduler.IsCompacting(sessionId))
        {
            // The notification can arrive on the RPC reader before the actor settles the terminal event.
            if (idleUsage.CompletedPromptId is not null && idleUsage.ContextUsageRevision == expectedSession.ContextUsageRevision &&
                openSession.ContextUsage is { } state)
            {
                state.Trailing = idleUsage;
                if (idleUsage.Usage.ContextWindowTokens is > 0)
                    state.TrailingWithWindow = idleUsage;
            }
            return false;
        }
        if (current.Status != "idle" && !(bindPending && current.Status == "running"))
            return false;

        updated = ApplyContextUsageCore(current, expectedSession, openSession.ContextUsage,
            idleUsage.ContextUsageRevision, idleUsage.Usage, NowMs(), idleUsage.NativeThreadId);
        return !ReferenceEquals(updated, current);
    }
}

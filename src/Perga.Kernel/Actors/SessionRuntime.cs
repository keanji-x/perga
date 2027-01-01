using System.Text;
using System.Collections.Concurrent;
using Perga.AgentKit;
using Perga.Contracts;

namespace Perga.Kernel.Actors;

internal sealed class LiveContextUsage
{
    public long? Revision { get; set; }
    public long? WindowTokens { get; set; }
    public SessionContextUsage? Latest { get; set; }
    public IdleContextUsage? Trailing { get; set; }
    public IdleContextUsage? TrailingWithWindow { get; set; }
}

internal sealed class LiveRuntimeActivity
{
    public int Epoch { get; set; }
    public Queue<UnifiedAgentEvent> OutputAwaitingSettlement { get; } = new();
    public string? OutputKind { get; set; }
    public StringBuilder Output { get; } = new();
    public ITimer? OutputTimer { get; set; }
    public long FirstOutputTimestamp { get; set; }
    public long LastOutputTimestamp { get; set; }
    public (long? AtMs, string? Kind) LastEvent { get; set; }
    public long? LastIdleActivityTimestamp { get; set; }
    public bool Exited { get; set; }
    public AgentRuntimeStatusDto? Status { get; set; }
    public SessionMcpHealthDto? McpHealth { get; set; }
    public Dictionary<string, AgentRuntimeTaskDto> Tasks { get; } = new(StringComparer.Ordinal);
    public Dictionary<string, long> EndedOrder { get; } = new(StringComparer.Ordinal);
    public long NextTaskSequence { get; set; }
}

internal sealed record OpenSessionHandle(IAgentSession Agent, HarnessLaunchSpec LaunchSpec,
    SessionConfiguration Selection, ConfirmedConfiguration? Confirmation, LiveContextUsage ContextUsage, long Generation,
    LiveRuntimeActivity RuntimeActivity, long LastUsedAtMs, string RuntimeBindingId, TrackActor.ExecutionControl RuntimeControl,
    WorkerProviderConfiguration? WorkerConfiguration)
{
    public bool CanSupplyModelCatalog(HarnessLaunchSpec next) =>
        Confirmation is not null && WorkerConfiguration is not null &&
        string.Equals(LaunchSpec.Provider, next.Provider, StringComparison.OrdinalIgnoreCase) &&
        string.Equals(LaunchSpec.Cwd, next.Cwd, StringComparison.Ordinal);
}

// Provider methods are called only while holding the gate, never the snapshot lock.
internal sealed class SessionRuntime(TimeProvider? timeProvider = null,
    Func<OpenSessionHandle, Func<bool>?, Task<bool>>? prepareClose = null, Action<string>? revokeBinding = null)
{
    private readonly TimeProvider _timeProvider = timeProvider ?? TimeProvider.System;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly object _sync = new();
    private IAgentSession? _agent;
    private HarnessLaunchSpec? _spec;
    private SessionConfiguration? _selection;
    private ConfirmedConfiguration? _confirmation;
    private WorkerProviderConfiguration? _workerConfiguration;
    private LiveContextUsage _contextUsage = new();
    private long _generation;
    private string? _runtimeBindingId;
    private TrackActor.ExecutionControl? _runtimeControl;
    private long _lastUsedAtMs;
    private LiveRuntimeActivity _runtimeActivity = new();
    private CancellationTokenSource? _launchCts;
    private string? _launchTurnId;
    private bool _shutdownUnconfirmed;
    private bool _disposing;
    private int _activeOps;
    private Task? _closeTask;

    public OpenSessionHandle? Snapshot
    {
        get
        {
            lock (_sync) return SnapshotCore();
        }
    }
    public OpenSessionHandle? SettingsSnapshot
    {
        get
        {
            lock (_sync)
                return _disposing || _shutdownUnconfirmed || _activeOps > 0 || _launchCts is not null
                    ? null : SnapshotCore();
        }
    }

    private OpenSessionHandle? SnapshotCore() =>
        _agent is null ? null : new(_agent, _spec!, _selection!, _confirmation, _contextUsage, _generation,
            _runtimeActivity, _lastUsedAtMs, _runtimeBindingId!, _runtimeControl!, _workerConfiguration);

    private long NowMs() => _timeProvider.GetUtcNow().ToUnixTimeMilliseconds();

    public void TouchUsed()
    {
        lock (_sync)
            if (_agent is not null) _lastUsedAtMs = NowMs();
    }

    public LiveContextUsage ContextUsage
    {
        get
        {
            lock (_sync) return _contextUsage;
        }
    }
    public bool HasInFlightOperation
    {
        get
        {
            lock (_sync) return _activeOps > 0 || _launchCts is not null;
        }
    }
    public bool HasActiveWork
    {
        get
        {
            lock (_sync) return _activeOps > 0 || _launchCts is not null || _shutdownUnconfirmed;
        }
    }
    public bool IsDisposing
    {
        get
        {
            lock (_sync) return _disposing;
        }
    }
    public bool IsShutdownUnconfirmed
    {
        get
        {
            lock (_sync) return _shutdownUnconfirmed;
        }
    }
    public void InvalidateContextUsage()
    {
        lock (_sync) _contextUsage = new();
    }

    public CancellationTokenSource BeginLaunch(CancellationToken shutdown, string? turnId = null)
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposing, this);
            _launchTurnId ??= turnId;
            return _launchCts ??= CancellationTokenSource.CreateLinkedTokenSource(shutdown);
        }
    }
    public bool CancelLaunch(string? turnId = null)
    {
        CancellationTokenSource? source;
        lock (_sync)
        {
            if (_launchCts is null || turnId is not null && _launchTurnId != turnId) return false;
            source = _launchCts;
        }
        // Cancellation callbacks are external code and must not run under the snapshot lock.
        try
        {
            source.Cancel();
        }
        catch (ObjectDisposedException) { }
        return true;
    }
    public void ThrowIfStartupCanceled()
    {
        lock (_sync) _launchCts?.Token.ThrowIfCancellationRequested();
    }

    public void EndLaunch(CancellationTokenSource? expected = null)
    {
        lock (_sync)
        {
            if (expected is not null && !ReferenceEquals(_launchCts, expected)) return;
            _launchCts?.Dispose();
            _launchCts = null;
            _launchTurnId = null;
        }
    }

    public async Task<T> RunAsync<T>(Func<SessionRuntime, Task<T>> operation, CancellationToken ct)
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposing, this);
            _activeOps++;
        }
        try
        {
            await _gate.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                lock (_sync) ObjectDisposedException.ThrowIf(_disposing, this);
                return await operation(this).ConfigureAwait(false);
            }
            finally
            {
                _gate.Release();
            }
        }
        finally
        {
            lock (_sync) _activeOps--;
        }
    }

    public Task<bool> CloseAsync(TimeSpan timeout, CancellationToken ct, bool scoped = false,
        Func<bool>? shouldClose = null, long? expectedGeneration = null) =>
        RunAsync(runtime => runtime.CloseLockedAsync(timeout, ct, scoped, () =>
        {
            lock (_sync)
                if (expectedGeneration is { } gen && _generation != gen ||
                    shouldClose is not null && _launchCts is not null) return false;
            return shouldClose?.Invoke() ?? true;
        }), ct);

    // Used by a gate operation, including the full recovery transaction.
    public async Task<bool> CloseLockedAsync(TimeSpan timeout, CancellationToken ct, bool scoped = false,
        Func<bool>? shouldClose = null)
    {
        if (Snapshot is not { } handle) return false;
        if (prepareClose is not null)
        {
            if (!await prepareClose(handle, shouldClose).ConfigureAwait(false)) return false;
        }
        else if (shouldClose is not null && !shouldClose()) return false;
        var agent = handle.Agent;
        agent.AttachIdleContextUsageHandler(null);
        agent.AttachRuntimeActivityHandler(null);
        lock (_sync) _runtimeActivity = new();
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(timeout);
        try
        {
            if (scoped && agent.SupportsScopedClose)
                await agent.TryCloseSessionAsync(deadline.Token).WaitAsync(deadline.Token).ConfigureAwait(false);
        }
        finally
        {
            try
            {
                var startedClose = false;
                // Dispose every fresh handle; join in-flight cleanup and retry failed or unconfirmed cleanup.
                if (_closeTask is null || (_closeTask.IsCompleted && (!agent.ShutdownConfirmed || !_closeTask.IsCompletedSuccessfully)))
                {
                    _closeTask = agent.DisposeAsync().AsTask();
                    startedClose = true;
                }
                if (startedClose || !_closeTask.IsCompleted)
                    await _closeTask.WaitAsync(deadline.Token).ConfigureAwait(false);
            }
            finally
            {
                lock (_sync)
                {
                    _shutdownUnconfirmed = !agent.ShutdownConfirmed;
                    if (agent.ShutdownConfirmed)
                    {
                        _agent = null;
                        _workerConfiguration = null;
                        _runtimeBindingId = null;
                        _runtimeControl = null;
                        _spec = null;
                        _selection = null;
                        _confirmation = null;
                        _contextUsage = new();
                        _closeTask = null;
                    }
                }
            }
        }
        if (!agent.ShutdownConfirmed)
            throw new KernelException(KernelErrorCode.SessionRecoveryRequired, "The previous provider subprocess did not confirm shutdown.");
        return true;
    }

    public async Task<OpenSessionHandle> OpenLockedAsync(IAgentRuntime runtime, Func<string, Task<HarnessLaunchSpec>> buildSpec,
        Action<IAgentSession> validate, TimeSpan timeout, CancellationToken ct,
        WorkerProviderConfiguration? inheritedWorkerConfiguration = null)
    {
        if (Snapshot is not null) throw new InvalidOperationException("Close the owned provider before opening another.");
        var bindingId = $"rtb_{Guid.NewGuid():N}";
        try
        {
            var spec = await buildSpec(bindingId).ConfigureAwait(false);
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(timeout);
            deadline.Token.ThrowIfCancellationRequested();
            var agent = runtime.CreateSession(spec);
            lock (_sync)
            {
                _agent = agent;
                _workerConfiguration = null;
                _lastUsedAtMs = NowMs();
                _spec = spec;
                _selection = SessionConfiguration.FromLaunch(spec);
                _confirmation = null;
                _contextUsage = new();
                _generation++;
                _runtimeBindingId = bindingId;
                _runtimeControl = new(starting: true);
                _runtimeActivity = new();
            }
            await agent.InitializeAsync(deadline.Token).WaitAsync(deadline.Token).ConfigureAwait(false);
            if (spec.ForkThroughAnchor is not null)
            {
                if (!agent.SupportsFork || string.IsNullOrWhiteSpace(agent.NativeThreadId) || agent.NativeThreadId == spec.ResumeNativeThreadId)
                    throw new InvalidOperationException("The provider did not create an independent fork.");
            }
            else if (spec.ResumeNativeThreadId is not null && agent.NativeThreadId != spec.ResumeNativeThreadId)
                throw new ProviderSessionNotFoundException("The provider did not restore the original session.");
            validate(agent);
            var configuration = agent.WorkerConfiguration;
            lock (_sync)
            {
                _lastUsedAtMs = NowMs();
                _confirmation = agent.ConfigurationState;
                _workerConfiguration = configuration ?? (spec.SkipModelCatalog ? inheritedWorkerConfiguration : null);
            }
            return Snapshot!;
        }
        catch
        {
            revokeBinding?.Invoke(bindingId);
            try
            {
                await CloseLockedAsync(timeout, CancellationToken.None).ConfigureAwait(false);
            }
            catch { /* Preserve startup failure; the retained handle fences dispatch. */ }
            throw;
        }
    }

    public async Task<OpenSessionHandle> EnsureOpenAsync(IAgentRuntime runtime, SessionConfiguration desired,
        string provider, Func<string, Task<HarnessLaunchSpec>> buildSpec, Action<IAgentSession> validate,
        TimeSpan timeout, CancellationToken ct, bool forceReopen = false) => await RunAsync(async owner =>
    {
        if (IsShutdownUnconfirmed)
            throw new KernelException(KernelErrorCode.SessionRecoveryRequired, "Recover the provider session before sending more input.");
        if (Snapshot is { } handle)
        {
            try
            {
                var outcome = !forceReopen && string.Equals(handle.LaunchSpec.Provider, provider, StringComparison.OrdinalIgnoreCase)
                    ? await handle.Agent.ConfigureAsync(desired, ct).WaitAsync(ct).ConfigureAwait(false)
                    : new SessionConfigurationOutcome.RequiresReopen(forceReopen ? "Session credentials changed." : "The provider changed.");
                if (outcome is SessionConfigurationOutcome.Applied applied)
                {
                    validate(handle.Agent);
                    lock (_sync)
                    {
                        if (_confirmation != applied.Configuration) _contextUsage = new();
                        _selection = applied.Configuration.Selection;
                        _confirmation = applied.Configuration;
                        _lastUsedAtMs = NowMs();
                    }
                    return Snapshot!;
                }
                await CloseLockedAsync(timeout, CancellationToken.None).ConfigureAwait(false);
                if (outcome is SessionConfigurationOutcome.Unsupported unsupported) throw KernelException.InvalidArgument(unsupported.Reason);
                if (outcome is SessionConfigurationOutcome.Rejected rejected) throw KernelException.PreconditionFailed(rejected.Reason);
            }
            catch
            {
                try
                {
                    await CloseLockedAsync(timeout, CancellationToken.None).ConfigureAwait(false);
                }
                catch { /* Preserve configuration failure; retain ownership until shutdown is confirmed. */ }
                throw;
            }
        }
        return await OpenLockedAsync(runtime, buildSpec, validate, timeout, ct).ConfigureAwait(false);
    }, ct).ConfigureAwait(false);

    public async Task DisposeAsync(TimeSpan timeout)
    {
        lock (_sync) _disposing = true;
        CancelLaunch();
        await _gate.WaitAsync().ConfigureAwait(false);
        try
        {
            await CloseLockedAsync(timeout, CancellationToken.None).ConfigureAwait(false);
        }
        finally
        {
            EndLaunch();
            _gate.Release();
        }
    }
}

internal sealed class SessionRuntimeRegistry(TimeProvider? timeProvider = null,
    Func<string, OpenSessionHandle, Func<bool>?, Task<bool>>? prepareClose = null, Action<string, string>? revokeBinding = null)
{
    private readonly ConcurrentDictionary<string, SessionRuntime> _sessions = new(StringComparer.Ordinal);
    private readonly object _sync = new();
    private bool _disposing;
    public SessionRuntime Get(string id)
    {
        lock (_sync)
        {
            if (_sessions.TryGetValue(id, out var existing)) return existing;
            ObjectDisposedException.ThrowIf(_disposing, this);
            return _sessions.GetOrAdd(id, _ => new(timeProvider, prepareClose is null ? null : (handle, shouldClose) => prepareClose(id, handle, shouldClose),
                binding => revokeBinding?.Invoke(id, binding)));
        }
    }
    public bool TryGetOpen(string id, out OpenSessionHandle handle)
    {
        handle = _sessions.TryGetValue(id, out var runtime) ? runtime.Snapshot! : null!;
        return handle is not null;
    }
    public bool TryGetOpenForSettings(string id, out OpenSessionHandle handle)
    {
        handle = _sessions.TryGetValue(id, out var runtime) ? runtime.SettingsSnapshot! : null!;
        return handle is not null;
    }
    public IReadOnlyList<(string SessionId, OpenSessionHandle Handle)> SnapshotOpen()
    {
        var handles = new List<(string, OpenSessionHandle)>();
        foreach (var (id, runtime) in _sessions)
            if (runtime.Snapshot is { } handle) handles.Add((id, handle));
        return handles;
    }

    public bool HasOpenHandles => _sessions.Values.Any(runtime => runtime.Snapshot is not null);
    public bool HasActiveWork => _sessions.Values.Any(runtime => runtime.HasActiveWork);
    public bool IsShutdownUnconfirmed(string id) => _sessions.TryGetValue(id, out var runtime) && runtime.IsShutdownUnconfirmed;
    public async Task CloseAllAsync(TimeSpan timeout)
    {
        SessionRuntime[] runtimes;
        lock (_sync) runtimes = _sessions.Values.ToArray();
        foreach (var runtime in runtimes) runtime.CancelLaunch();
        await Task.WhenAll(runtimes.Select(runtime => runtime.CloseAsync(timeout, CancellationToken.None))).ConfigureAwait(false);
    }

    public async Task DisposeAllAsync(TimeSpan timeout)
    {
        SessionRuntime[] runtimes;
        lock (_sync)
        {
            _disposing = true;
            runtimes = _sessions.Values.ToArray();
        }
        foreach (var runtime in runtimes) runtime.CancelLaunch();
        await Task.WhenAll(runtimes.Select(async runtime =>
        {
            try
            {
                await runtime.DisposeAsync(timeout).ConfigureAwait(false);
            }
            catch { /* Retained unconfirmed handles remain available to a subsequent teardown retry. */ }
        })).ConfigureAwait(false);
    }
}

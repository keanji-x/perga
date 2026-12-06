using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Threading.Channels;
using Perga.AgentKit.Internal;

namespace Perga.AgentKit;

public sealed class OarAgentSession : IAgentSession
{
    private const int CompactUnsupportedRpcCode = -32010;
    private const int CompactAbortedRpcCode = -32011;
    private const int CompactTimeoutRpcCode = -32012;
    private const int CompactUnconfirmedRpcCode = -32013;

    private sealed class TurnStreamState
    {
        public Channel<UnifiedAgentEvent> Events { get; } = Channel.CreateUnbounded<UnifiedAgentEvent>(
            new UnboundedChannelOptions { SingleReader = true, SingleWriter = false });
        private int _finished;

        public bool TryFinish(UnifiedAgentEvent terminalEvent)
        {
            if (Interlocked.Exchange(ref _finished, 1) != 0) return false;
            Events.Writer.TryWrite(terminalEvent);
            Events.Writer.TryComplete();
            return true;
        }

        public void CompleteQuietly()
        {
            if (Interlocked.Exchange(ref _finished, 1) == 0) Events.Writer.TryComplete();
        }
    }

    private readonly JsonRpcStdioConnection _rpc;
    private readonly Action<IAgentSession>? _onDispose;
    private readonly SemaphoreSlim _turnLock = new(1, 1);
    private readonly object _idleUsageLock = new();
    private Action<IdleContextUsage>? _idleUsageHandler;
    private IdleContextUsage? _pendingIdleUsage;
    private readonly object _runtimeActivityLock = new();
    private readonly List<UnifiedAgentEvent> _pendingRuntimeActivity = [];
    private Action<UnifiedAgentEvent>? _runtimeActivityHandler;
    private bool _runtimeExited;
    private static readonly JsonSerializerOptions RuntimeJsonOptions = new(JsonSerializerDefaults.Web);
    private TurnStreamState? _currentTurn;
    private string? _nativeThreadId;
    private string? _lastEmittedThreadId;
    private ConfirmedConfiguration? _configurationState;
    private WorkerProviderConfiguration? _workerConfiguration;
    private bool _supportsNativeSteer;
    private bool _supportsImages;
    private bool _supportsNativeCompact;
    private bool _supportsSessionResume = true;
    private long _contextUsageRevision = 1;
    private long _nextContextPromptId;
    private int _poisoned;
    private int _disposed;
    private readonly object _disposeSync = new();
    private Task? _prepareDisposeTask;
    private int _unregistered;
    private readonly HarnessLaunchSpec _launchSpec;
    private readonly string _runtimeId;
    private readonly string? _executableOverride;
    private readonly TimeSpan _handshakeTimeout;
    private readonly Action<OarAgentSession>? _onInitialized;
    private readonly ISubprocessTransport _transport;
    private readonly IReadOnlyCollection<string> _preservedEnvironmentKeys;

    private OarAgentSession(ISubprocessHandle process, HarnessLaunchSpec spec, string runtimeId,
        string? executableOverride, TimeSpan handshakeTimeout, Action<IAgentSession>? onDispose,
        Action<OarAgentSession>? onInitialized, ISubprocessTransport transport, IReadOnlyCollection<string> preservedEnvironmentKeys)
    {
        _transport = transport;
        _preservedEnvironmentKeys = preservedEnvironmentKeys;
        _launchSpec = spec;
        _runtimeId = runtimeId;
        _executableOverride = executableOverride;
        _handshakeTimeout = handshakeTimeout;
        _onInitialized = onInitialized;
        _nativeThreadId = spec.ResumeNativeThreadId;
        _onDispose = onDispose;
        _rpc = new JsonRpcStdioConnection(process, OnNotification, OnServerRequest, OnDisconnected);
    }

    public string? NativeThreadId => Volatile.Read(ref _nativeThreadId);
    public bool SupportsImages => Volatile.Read(ref _supportsImages);
    public bool SupportsNativeSteer => Volatile.Read(ref _supportsNativeSteer);
    public bool ExpectsKernelMcpHandshake => _launchSpec.McpServers.ContainsKey("perga") &&
        _runtimeId is "codex" or "claude" or "opencode" or "antigravity";
    public bool SupportsNativeCompact => Volatile.Read(ref _supportsNativeCompact);
    public bool CanReuseContextWindow => true;
    public long? ContextUsageRevision => Interlocked.Read(ref _contextUsageRevision);
    public WorkerProviderConfiguration? WorkerConfiguration => Volatile.Read(ref _workerConfiguration);
    public bool ShutdownConfirmed => _rpc.ShutdownConfirmed;
    internal StdioSubprocess Subprocess => (StdioSubprocess)_rpc.Process;
    public bool SupportsSessionResume => Volatile.Read(ref _supportsSessionResume);
    public bool RequiresTerminalStop => true;
    public bool SupportsScopedClose => true;
    public SessionConfigurationCapabilities ConfigurationCapabilities => SessionConfigurationCapabilities.LaunchOnly;
    public ConfirmedConfiguration? ConfigurationState => Volatile.Read(ref _configurationState);

    internal static OarAgentSession Create(
        CommandInvocation invocation,
        HarnessLaunchSpec spec,
        string oarRuntimeId,
        string? executableOverride,
        TimeSpan handshakeTimeout,
        Action<IAgentSession>? onDispose,
        Action<OarAgentSession>? onInitialized,
        ISubprocessTransport transport,
        IReadOnlyCollection<string> preservedEnvironmentKeys)
    {
        var handle = transport.StartInteractive(invocation);
        return new OarAgentSession(handle, spec, oarRuntimeId,
            executableOverride, handshakeTimeout, onDispose, onInitialized, transport, preservedEnvironmentKeys);
    }

    public async Task InitializeAsync(CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(_handshakeTimeout > TimeSpan.Zero ? _handshakeTimeout : TimeSpan.FromSeconds(30));
        await InitializeSessionAsync(_launchSpec, _runtimeId, _executableOverride, cts.Token).ConfigureAwait(false);
        _onInitialized?.Invoke(this);
    }

    public async ValueTask<bool> ResolveNativeCompactSupportAsync(CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        if (Volatile.Read(ref _supportsNativeCompact)) return true;

        try
        {
            var result = await _rpc.SendRequestAsync("session/compact_support", new { graceTimeoutMs = 2000 }, ct)
                .ConfigureAwait(false);
            var supported = TryGetBool(result, "supported") == true;
            Volatile.Write(ref _supportsNativeCompact, supported);
            return supported;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch { return Volatile.Read(ref _supportsNativeCompact); }
    }

    public IReadOnlyList<IdleContextUsage> AttachIdleContextUsageHandler(Action<IdleContextUsage>? handler)
    {
        lock (_idleUsageLock)
        {
            _idleUsageHandler = _disposed == 0 ? handler : null;
            var pending = _pendingIdleUsage;
            _pendingIdleUsage = null;
            return _idleUsageHandler is not null && pending is not null ? [pending] : [];
        }
    }

    public IReadOnlyList<UnifiedAgentEvent> AttachRuntimeActivityHandler(Action<UnifiedAgentEvent>? handler)
    {
        lock (_runtimeActivityLock)
        {
            _runtimeActivityHandler = _disposed == 0 ? handler : null;
            var pending = _runtimeActivityHandler is null ? [] : _pendingRuntimeActivity.ToArray();
            _pendingRuntimeActivity.Clear();
            return pending;
        }
    }

    private void PublishRuntimeActivity(UnifiedAgentEvent observation, bool includeTurn = true)
    {
        lock (_runtimeActivityLock)
        {
            if (_disposed != 0 || _runtimeExited) return;
            if (observation is UnifiedAgentEvent.RuntimeExited) _runtimeExited = true;
            if (includeTurn) Volatile.Read(ref _currentTurn)?.Events.Writer.TryWrite(observation);
            if (_runtimeActivityHandler is { } handler) handler(observation);
            else _pendingRuntimeActivity.Add(observation);
        }
    }

    private static AgentRuntimeStatus? ParseRuntimeStatus(JsonElement value)
    {
        var fields = value.Deserialize<Dictionary<string, JsonElement>>(RuntimeJsonOptions)!;
        if (fields.TryGetValue("phase", out var phase) && phase.ValueKind == JsonValueKind.Object)
        {
            fields["phase"] = JsonSerializer.SerializeToElement("tool");
            if (phase.TryGetProperty("tool", out var tool)) fields["toolName"] = tool;
            if (phase.TryGetProperty("callId", out var call)) fields["toolCallId"] = call;
            if (phase.TryGetProperty("writing", out var writing)) fields["writing"] = writing;
        }
        var status = JsonSerializer.SerializeToElement(fields).Deserialize<AgentRuntimeStatus>(RuntimeJsonOptions);
        if (status is null) return null;
        return value.TryGetProperty("activity", out var activity) && activity.ValueKind == JsonValueKind.Object
            ? status with { IdleActivity = activity.Deserialize<AgentIdleActivity>(RuntimeJsonOptions) } : status;
    }

    public async Task<bool> TryCloseSessionAsync(CancellationToken ct)
    {
        if (Volatile.Read(ref _disposed) != 0) return true;
        try
        {
            var result = await _rpc.SendRequestAsync("session/close", new { }, ct).ConfigureAwait(false);
            return TryGetBool(result, "closed") == true;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch { return false; }
    }

    public Task<NativeCompactResult> CompactAsync(CancellationToken ct) =>
        CompactAsync(TimeSpan.FromMinutes(2), ct);

    public async Task<NativeCompactResult> CompactAsync(TimeSpan timeout, CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0 || Volatile.Read(ref _poisoned) != 0, this);
        await _turnLock.WaitAsync(ct).ConfigureAwait(false);
        var poisonAndDispose = false;
        try
        {
            // Node timers treat delays greater than Int32.MaxValue as 1 ms.
            var timeoutMs = (int)Math.Clamp(timeout.TotalMilliseconds, 1, int.MaxValue);
            var response = await _rpc.SendRequestAsync("session/compact", new { timeoutMs }, ct)
                .ConfigureAwait(false);
            var summary = TryGetString(response, "summary");
            var mode = TryGetString(response, "mode");
            // Older explicit bridge scripts return OAR's retained pre-compaction contextUsage snapshot
            // without marking usageFresh; fail closed for native compaction unless usageFresh is true.
            var usage = string.Equals(mode, "native", StringComparison.OrdinalIgnoreCase) &&
                TryGetBool(response, "usageFresh") != true
                ? null
                : TryParseUsage(response);
            return new NativeCompactResult(
                Usage: usage,
                Summary: string.IsNullOrWhiteSpace(summary) ? "Context compacted." : summary,
                ContextUsageRevision: ContextUsageRevision,
                CompletedPromptId: Interlocked.Increment(ref _nextContextPromptId));
        }
        catch (JsonRpcRemoteException ex) when (ex.Code == CompactUnsupportedRpcCode)
        {
            throw new NotSupportedException(ex.Message, ex);
        }
        catch (JsonRpcRemoteException ex) when (IsCompactionTimeout(ex))
        {
            poisonAndDispose = true;
            throw new NativeCompactionTimeoutException(ex.Message, ex, ct);
        }
        catch (JsonRpcRemoteException ex) when (IsCompactionUnconfirmed(ex))
        {
            poisonAndDispose = true;
            throw new NativeCompactionOutcomeUnknownException(ex.Message, ex);
        }
        catch (JsonRpcRemoteException ex) when (ex.Code == CompactAbortedRpcCode)
        {
            poisonAndDispose = true;
            throw new OperationCanceledException(ex.Message, ex, ct);
        }
        catch (JsonRpcRemoteException)
        {
            // Provider explicitly replied with a JSON-RPC error rejecting compaction.
            poisonAndDispose = true;
            throw;
        }
        catch (OperationCanceledException)
        {
            // Caller stopped waiting while Node/OAR compaction may still be running; never reuse this handle.
            poisonAndDispose = true;
            throw;
        }
        catch (Exception ex)
        {
            // Stream disconnect or transport failure before any provider reply arrived: compaction outcome is unknown.
            poisonAndDispose = true;
            throw new NativeCompactionOutcomeUnknownException(
                $"Provider compaction ended without a confirmed reply: {ex.Message}", ex);
        }
        finally
        {
            if (poisonAndDispose)
            {
                Interlocked.Exchange(ref _poisoned, 1);
            }
            _turnLock.Release();
            if (poisonAndDispose)
            {
                await DisposeAsync().ConfigureAwait(false);
            }
        }
    }

    // Explicit bridge paths can still point to a release that used these timeout/unconfirmed replies.
    private static bool IsCompactionTimeout(JsonRpcRemoteException error) => error.Code switch
    {
        CompactTimeoutRpcCode => true,
        CompactAbortedRpcCode => error.Message.StartsWith("Slash compaction timed out after ", StringComparison.Ordinal),
        -32000 => error.Message == "Stopped waiting; native compaction may still be running and its later records remain observable",
        _ => false
    };

    private static bool IsCompactionUnconfirmed(JsonRpcRemoteException error) => error.Code switch
    {
        CompactUnconfirmedRpcCode => true,
        -32000 => error.Message == "Native compaction completion was not observed before the session became unavailable" ||
                  error.Message.Contains("app-server exited:", StringComparison.OrdinalIgnoreCase),
        _ => false
    };

    public async IAsyncEnumerable<UnifiedAgentEvent> StreamTurnAsync(
        TurnInput input, [EnumeratorCancellation] CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(input);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0 || Volatile.Read(ref _poisoned) != 0, this);

        var activeConfig = Volatile.Read(ref _configurationState);
        if (!string.IsNullOrWhiteSpace(input.Model) &&
            !string.Equals(input.Model.Trim(), activeConfig?.NativeModel ?? activeConfig?.Selection.Model.ValueOrNull, StringComparison.Ordinal))
        {
            yield return new UnifiedAgentEvent.TurnError(
                "OAR_TURN_MODEL_MISMATCH",
                $"OAR session is bound to model '{activeConfig?.NativeModel ?? activeConfig?.Selection.Model.ValueOrNull ?? "default"}' and cannot switch to '{input.Model}' mid-session.",
                IsRetryable: false,
                IsConclusive: true,
                BeforePrompt: true);
            yield break;
        }

        if (!string.IsNullOrWhiteSpace(input.ReasoningEffort) &&
            !string.Equals(input.ReasoningEffort.Trim(), activeConfig?.NativeEffort ?? activeConfig?.Selection.Effort.ValueOrNull, StringComparison.Ordinal))
        {
            yield return new UnifiedAgentEvent.TurnError(
                "OAR_TURN_EFFORT_MISMATCH",
                $"OAR session is bound to reasoning effort '{activeConfig?.NativeEffort ?? activeConfig?.Selection.Effort.ValueOrNull ?? "default"}' and cannot switch to '{input.ReasoningEffort}' mid-session.",
                IsRetryable: false,
                IsConclusive: true,
                BeforePrompt: true);
            yield break;
        }

        EncodedTurnImage[]? images = null;
        AttachmentDispatchException? refusal = null;
        try { images = await PrepareImagesAsync(input, ct).ConfigureAwait(false); }
        catch (AttachmentDispatchException ex) { refusal = ex; }
        if (refusal is not null)
        {
            yield return new UnifiedAgentEvent.TurnError(refusal.Code, refusal.Message,
                IsRetryable: false, IsConclusive: true, BeforePrompt: true);
            yield break;
        }

        await _turnLock.WaitAsync(ct).ConfigureAwait(false);
        var turn = new TurnStreamState();
        Volatile.Write(ref _currentTurn, turn);

        try
        {
            if (NativeThreadId is { Length: > 0 } sessionId &&
                !string.Equals(_lastEmittedThreadId, sessionId, StringComparison.Ordinal))
            {
                _lastEmittedThreadId = sessionId;
                turn.Events.Writer.TryWrite(new UnifiedAgentEvent.ThreadBound(sessionId));
            }

            _ = RunPromptRpcAsync(input, images, turn, ct);
            await foreach (var evt in turn.Events.Reader.ReadAllAsync(ct).ConfigureAwait(false))
                yield return evt;
        }
        finally
        {
            Interlocked.CompareExchange(ref _currentTurn, null, turn);
            turn.CompleteQuietly();
            _turnLock.Release();
        }
    }

    public async Task CancelTurnAsync(CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        if (Volatile.Read(ref _currentTurn) is null) return;
        try { await _rpc.SendRequestAsync("session/abort", new { }, ct).ConfigureAwait(false); }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch { }
    }

    public Func<Task>? TryClaimApprovalResponse(
        string requestId, bool approved, string? selectedOptionId, string? reason, CancellationToken ct) => null;

    public Task<SessionConfigurationOutcome> ConfigureAsync(
        SessionConfiguration configuration, CancellationToken ct = default)
    {
        if (Volatile.Read(ref _poisoned) != 0)
        {
            return Task.FromResult<SessionConfigurationOutcome>(
                new SessionConfigurationOutcome.RequiresReopen("Reopen OAR session after unconfirmed compaction."));
        }
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        var current = Volatile.Read(ref _configurationState);
        if (current is not null)
        {
            if (current.Selection == configuration &&
                (configuration.Model is not SessionSelection.Explicit explicitModel ||
                 string.Equals(current.NativeModel, explicitModel.Value, StringComparison.Ordinal)))
            {
                return Task.FromResult<SessionConfigurationOutcome>(new SessionConfigurationOutcome.Applied(current));
            }

            if (current.Selection.Permission == configuration.Permission &&
                MatchesWorkerSelection(configuration.Model, current.Selection.Model, current.NativeModel) &&
                MatchesWorkerSelection(configuration.Effort, current.Selection.Effort, current.NativeEffort))
            {
                return Task.FromResult<SessionConfigurationOutcome>(new SessionConfigurationOutcome.Applied(current));
            }
        }
        return Task.FromResult<SessionConfigurationOutcome>(
            new SessionConfigurationOutcome.RequiresReopen("Reopen OAR session to apply updated configuration."));
    }

    private static bool MatchesWorkerSelection(SessionSelection requested, SessionSelection activeSelection, string? nativeValue) =>
        requested switch
        {
            SessionSelection.ProviderDefault => activeSelection is SessionSelection.ProviderDefault,
            SessionSelection.Explicit explicitVal => string.Equals(nativeValue, explicitVal.Value, StringComparison.Ordinal),
            _ => false
        };

    public Task<SteerDelivery> SteerAsync(string turnCorrelationId, string message, CancellationToken ct,
        Func<CancellationToken, Task>? beforeWrite = null) => SteerAsync(new TurnInput(message, turnCorrelationId), ct, beforeWrite);

    public async Task<SteerDelivery> SteerAsync(TurnInput input, CancellationToken ct, Func<CancellationToken, Task>? beforeWrite = null)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        if (!SupportsNativeSteer || (string.IsNullOrWhiteSpace(input.Prompt) && input.Attachments is not { Count: > 0 }))
            return SteerDelivery.Declined;
        var images = await PrepareImagesAsync(input, ct).ConfigureAwait(false);
        var rejectedBeforeWrite = false;
        var mayHaveWritten = false;
        async Task AuthorizeWriteAsync(CancellationToken token)
        {
            if (beforeWrite is not null)
            {
                try { await beforeWrite(token).ConfigureAwait(false); }
                catch
                {
                    rejectedBeforeWrite = true;
                    throw;
                }
            }
            mayHaveWritten = true;
        }

        try
        {
            var result = await _rpc.SendRequestAsync("session/steer",
                new { message = input.Prompt, correlationId = input.CorrelationId, images }, ct,
                beforeWrite: AuthorizeWriteAsync).ConfigureAwait(false);
            if (TryGetBool(result, "beforePrompt") == true && TryGetString(result, "code") is { } code)
                throw new AttachmentDispatchException(code, TryGetString(result, "message") ?? "Image steering was refused.");
            return string.Equals(TryGetString(result, "delivery"), "accepted", StringComparison.OrdinalIgnoreCase)
                ? SteerDelivery.Accepted
                : SteerDelivery.Declined;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (AttachmentDispatchException) { throw; }
        catch when (!rejectedBeforeWrite)
        {
            return mayHaveWritten ? SteerDelivery.Unconfirmed : SteerDelivery.Declined;
        }
    }

    public async ValueTask DisposeAsync()
    {
        Task preparation;
        lock (_disposeSync) preparation = _prepareDisposeTask ??= PrepareDisposeAsync();
        await preparation.ConfigureAwait(false);
        await _rpc.DisposeAsync().ConfigureAwait(false);
        if (ShutdownConfirmed && Interlocked.Exchange(ref _unregistered, 1) == 0)
            _onDispose?.Invoke(this);
    }

    private async Task PrepareDisposeAsync()
    {
        Interlocked.Exchange(ref _disposed, 1);
        lock (_idleUsageLock) { _idleUsageHandler = null; _pendingIdleUsage = null; }
        lock (_runtimeActivityLock) { _runtimeActivityHandler = null; _pendingRuntimeActivity.Clear(); }
        Interlocked.Exchange(ref _currentTurn, null)?.CompleteQuietly();
        try
        {
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(1));
            await _rpc.SendRequestAsync("session/close", new { }, cts.Token).ConfigureAwait(false);
        }
        catch { }
    }

    private async Task InitializeSessionAsync(
        HarnessLaunchSpec spec, string oarRuntimeId, string? executableOverride, CancellationToken ct)
    {
        var (permissionEnv, permissionLaunchArgs) = ResolvePermissionPolicy(oarRuntimeId, spec.PermissionMode);
        var shellEnv = await _transport.GetShellEnvironmentAsync(_preservedEnvironmentKeys, ct).ConfigureAwait(false);

        JsonElement result;
        try
        {
            result = await _rpc.SendRequestAsync("session/open", new Dictionary<string, object?>
            {
                ["runtime"] = oarRuntimeId,
                ["cwd"] = spec.Cwd,
                ["model"] = spec.Model,
                ["effort"] = spec.ReasoningEffort,
                ["resume"] = spec.ResumeNativeThreadId,
                ["systemPrompt"] = spec.SystemPrompt,
                ["executable"] = executableOverride,
                ["mcpServers"] = SerializeMcpServers(spec.McpServers),
                ["env"] = permissionEnv,
                ["shellEnv"] = shellEnv,
                ["launchArgs"] = permissionLaunchArgs,

            }, ct, observeResult: response =>
            {
                if (response.TryGetProperty("agentStatus", out var initialStatus) && initialStatus.ValueKind == JsonValueKind.Object &&
                    ParseRuntimeStatus(initialStatus) is { } status)
                    PublishRuntimeActivity(new UnifiedAgentEvent.AgentStatusChanged(status));
            }).ConfigureAwait(false);
        }
        catch (JsonRpcRemoteException ex) when (spec.ResumeNativeThreadId is not null && IsSessionNotFoundError(ex))
        {
            throw new ProviderSessionNotFoundException(ex.Message, ex);
        }
        catch (JsonRpcRemoteException ex) when (IsConfigurationError(ex))
        {
            throw new SessionConfigurationException(new SessionConfigurationOutcome.Rejected(
                ConfigurationFailureCode.OperationFailed, ex.Message, new ObservedConfiguration(null, null, false)));
        }
        catch (JsonRpcRemoteException ex)
        {
            throw new InvalidOperationException($"OAR failed to open '{oarRuntimeId}' session: {ex.Message}", ex);
        }

        if (TryGetString(result, "sessionId") is { Length: > 0 } sessionId)
            Volatile.Write(ref _nativeThreadId, sessionId);
        Volatile.Write(ref _supportsImages, TryGetBool(result, "supportsImages") == true);
        Volatile.Write(ref _supportsNativeSteer, TryGetBool(result, "supportsNativeSteer") == true);
        Volatile.Write(ref _supportsNativeCompact, TryGetBool(result, "supportsNativeCompact") == true);
        Volatile.Write(ref _supportsSessionResume, TryGetBool(result, "supportsSessionResume") != false);

        var revision = Interlocked.Read(ref _contextUsageRevision);
        Volatile.Write(ref _configurationState, new ConfirmedConfiguration(
            Selection: SessionConfiguration.FromLaunch(spec),
            NativeModel: TryGetString(result, "model") ?? spec.Model,
            NativeEffort: TryGetString(result, "effort") ?? spec.ReasoningEffort,
            ContextUsageRevision: revision,
            Evidence: ConfigurationEvidence.ProviderAcknowledged));

        if (TryParseWorkerConfiguration(result) is { } workerConfig)
            Volatile.Write(ref _workerConfiguration, workerConfig);

        if (TryParseUsage(result, "contextUsage") is { } initialUsage)
            PublishIdleContextUsage(initialUsage, revision);
    }

    private async Task<EncodedTurnImage[]?> PrepareImagesAsync(TurnInput input, CancellationToken ct)
    {
        if (input.Attachments is not { Count: > 0 } images) return null;
        if (!SupportsImages) throw AttachmentDispatchException.Unsupported();
        return await TurnAttachmentEncoder.EncodeAsync(images, ct).ConfigureAwait(false);
    }

    private async Task RunPromptRpcAsync(TurnInput input, EncodedTurnImage[]? images, TurnStreamState turn, CancellationToken ct)
    {
        try
        {
            await _rpc.SendRequestAsync("session/prompt",
                new { prompt = input.Prompt, correlationId = input.CorrelationId, images }, ct, observeResult: response =>
                {
                    // The next notification can already belong to the still-open session.
                    Interlocked.CompareExchange(ref _currentTurn, null, turn);
                    var status = TryGetString(response, "status") ?? "completed";
                    var usage = TryParseUsage(response);
                    if (status.Equals("completed", StringComparison.OrdinalIgnoreCase))
                    {
                        turn.TryFinish(new UnifiedAgentEvent.TurnCompleted(
                            usage, Interlocked.Read(ref _contextUsageRevision), Interlocked.Increment(ref _nextContextPromptId)));
                    }
                    else if (status.Equals("aborted", StringComparison.OrdinalIgnoreCase))
                    {
                        turn.TryFinish(new UnifiedAgentEvent.TurnInterrupted());
                    }
                    else
                    {
                        turn.TryFinish(new UnifiedAgentEvent.TurnError(
                            TryGetString(response, "code") ?? "OAR_TURN_FAILED",
                            TryGetString(response, "message") ?? "OAR turn failed.",
                            TryGetBool(response, "isRetryable") == true,
                            IsConclusive: true,
                            BeforePrompt: TryGetBool(response, "beforePrompt") == true));
                    }
                }).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            turn.TryFinish(new UnifiedAgentEvent.TurnInterrupted());
        }
        catch (Exception ex)
        {
            turn.TryFinish(new UnifiedAgentEvent.TurnError("OAR_RPC_ERROR", ex.Message, false, IsConclusive: true));
        }
    }

    private void OnNotification(string method, JsonElement p)
    {
        if (!method.Equals("oar/event", StringComparison.Ordinal) || p.ValueKind != JsonValueKind.Object) return;
        var turn = Volatile.Read(ref _currentTurn);
        void PublishOutput(UnifiedAgentEvent observation)
        {
            if (turn is null) PublishRuntimeActivity(observation, includeTurn: false);
            else turn.Events.Writer.TryWrite(observation);
        }

        switch (TryGetString(p, "kind"))
        {
            case "task_started":
            case "task_updated":
            case "task_ended":
                if (p.Deserialize<AgentRuntimeTask>(RuntimeJsonOptions) is { TaskId.Length: > 0 } task)
                    PublishRuntimeActivity(TryGetString(p, "kind") switch
                    {
                        "task_started" => new UnifiedAgentEvent.TaskStarted(task),
                        "task_updated" => new UnifiedAgentEvent.TaskUpdated(task),
                        _ => new UnifiedAgentEvent.TaskEnded(task)
                    });
                break;
            case "agent_status":
                if (p.TryGetProperty("status", out var runtimeStatus) && ParseRuntimeStatus(runtimeStatus) is { } status)
                    PublishRuntimeActivity(new UnifiedAgentEvent.AgentStatusChanged(status));
                break;
            case "mcp_status" when TryGetString(p, "server") == "perga" && TryGetString(p, "status") == "failed":
                PublishRuntimeActivity(new UnifiedAgentEvent.McpServerStatusChanged("perga", "failed",
                    TryGetString(p, "error")), includeTurn: false);
                break;
            case "text_delta" when TryGetRawString(p, "delta") is { Length: > 0 } d:
                PublishOutput(new UnifiedAgentEvent.TextDelta(d));
                break;
            case "thinking_delta" when TryGetRawString(p, "delta") is { Length: > 0 } d:
                PublishOutput(new UnifiedAgentEvent.ThinkingDelta(d));
                break;
            case "tool_call_started":
                PublishOutput(new UnifiedAgentEvent.ToolCallStarted(
                    TryGetString(p, "callId") ?? Guid.NewGuid().ToString("N"),
                    TryGetString(p, "name") ?? "tool",
                    p.TryGetProperty("args", out var a) ? a.Clone() : JsonRpcStdioConnection.CreateEmptyJsonObject()));
                break;
            case "tool_call_completed":
                PublishOutput(new UnifiedAgentEvent.ToolCallCompleted(
                    TryGetString(p, "callId") ?? string.Empty,
                    TryGetRawString(p, "output") ?? string.Empty,
                    TryGetBool(p, "isError") == true));
                break;
            case "context_usage" when TryParseUsage(p) is { } usage:
            {
                var rev = Interlocked.Read(ref _contextUsageRevision);
                if (turn is not null) turn.Events.Writer.TryWrite(new UnifiedAgentEvent.ContextUsageUpdated(usage, rev));
                else PublishIdleContextUsage(usage, rev);
                break;
            }
            case "model_changed" when TryGetString(p, "model") is { Length: > 0 } newModel:
            {
                var current = Volatile.Read(ref _configurationState);
                if (current is not null && !string.Equals(current.NativeModel, newModel, StringComparison.Ordinal))
                {
                    var nextRev = Interlocked.Increment(ref _contextUsageRevision);
                    Volatile.Write(ref _configurationState, current with { NativeModel = newModel, ContextUsageRevision = nextRev });
                }
                break;
            }
            case "exited":
                PublishRuntimeActivity(new UnifiedAgentEvent.RuntimeExited());
                turn?.TryFinish(new UnifiedAgentEvent.TurnError(
                    "OAR_EXITED", TryGetString(p, "reason") ?? "OAR runtime process exited.", false, IsConclusive: true));
                break;
        }
    }

    private void OnServerRequest(JsonElement id, string method, JsonElement parameters)
    {
        _ = _rpc.SendErrorResponseAsync(id, -32601, $"Unsupported bridge callback '{method}'.", CancellationToken.None);
    }

    private void OnDisconnected(Exception? error)
    {
        PublishRuntimeActivity(new UnifiedAgentEvent.RuntimeExited());
        Volatile.Read(ref _currentTurn)?.TryFinish(new UnifiedAgentEvent.TurnError(
            "OAR_DISCONNECTED", error?.Message ?? "OAR bridge disconnected.", false, IsConclusive: true));
    }

    private void PublishIdleContextUsage(TokenUsage usage, long revision)
    {
        var idle = new IdleContextUsage(usage, revision, NativeThreadId);
        Action<IdleContextUsage>? handler;
        lock (_idleUsageLock)
        {
            handler = _idleUsageHandler;
            if (handler is null) { _pendingIdleUsage = idle; return; }
        }
        handler(idle);
    }

    private static List<Dictionary<string, object?>> SerializeMcpServers(IReadOnlyDictionary<string, McpServerConfig>? servers)
    {
        var list = new List<Dictionary<string, object?>>();
        if (servers is null) return list;
        foreach (var (name, config) in servers)
        {
            if (string.IsNullOrWhiteSpace(name)) continue;
            switch (config)
            {
                case McpServerConfig.HttpMcpServer http:
                    list.Add(new() { ["name"] = name, ["type"] = "http", ["url"] = http.Url, ["headers"] = http.Headers });
                    break;
                case McpServerConfig.StdioMcpServer stdio:
                    list.Add(new() { ["name"] = name, ["type"] = "stdio", ["command"] = stdio.Command, ["args"] = stdio.Args, ["env"] = stdio.Env });
                    break;
            }
        }
        return list;
    }

    private static (Dictionary<string, string>? Env, string[]? LaunchArgs) ResolvePermissionPolicy(
        string oarRuntimeId, string? permissionMode)
    {
        var mode = string.IsNullOrWhiteSpace(permissionMode) ? null : permissionMode.Trim();
        if (string.Equals(oarRuntimeId, "codex", StringComparison.OrdinalIgnoreCase))
        {
            return mode switch
            {
                null or "never" => (new Dictionary<string, string> { ["OAR_CODEX_SANDBOX"] = "workspace-write" }, null),
                "full" or "bypassPermissions" => (new Dictionary<string, string> { ["OAR_CODEX_SANDBOX"] = "danger-full-access" }, null),
                _ => throw new SessionConfigurationException(new SessionConfigurationOutcome.Unsupported(
                    ConfigurationDimension.Permission,
                    $"OAR Codex runtime does not support permission mode '{mode}'."))
            };
        }

        if (string.Equals(oarRuntimeId, "claude", StringComparison.OrdinalIgnoreCase))
        {
            return mode switch
            {
                null or "dontAsk" => (null, ["--permission-mode", "dontAsk"]),
                "acceptEdits" => (null, ["--permission-mode", "acceptEdits"]),
                "plan" => (null, ["--permission-mode", "plan"]),
                "bypassPermissions" or "full" => (null, null),
                _ => throw new SessionConfigurationException(new SessionConfigurationOutcome.Unsupported(
                    ConfigurationDimension.Permission,
                    $"OAR Claude runtime does not support permission mode '{mode}'."))
            };
        }

        if (mode is null or "bypassPermissions" or "full")
        {
            return (null, null);
        }

        throw new SessionConfigurationException(new SessionConfigurationOutcome.Unsupported(
            ConfigurationDimension.Permission,
            $"OAR runtime '{oarRuntimeId}' runs non-interactively and does not support permission mode '{mode}'."));
    }

    private static bool IsSessionNotFoundError(JsonRpcRemoteException ex) =>
        (ex.ErrorData is { ValueKind: JsonValueKind.Object } d &&
         TryGetString(d, "errorName") is "SessionNotFoundError") ||
        ProviderSessionNotFoundException.IsMissingSession(ex.Message);

    private static bool IsConfigurationError(JsonRpcRemoteException ex) =>
        ex.ErrorData is { ValueKind: JsonValueKind.Object } d &&
        TryGetString(d, "errorName") is "UnsupportedOptionError" or "ModelConfirmationError";

    private static WorkerProviderConfiguration? TryParseWorkerConfiguration(JsonElement container)
    {
        if (container.ValueKind != JsonValueKind.Object ||
            !container.TryGetProperty("sessionConfiguration", out var cfg) ||
            cfg.ValueKind != JsonValueKind.Object)
            return null;

        var models = new List<WorkerModelOption>();
        if (cfg.TryGetProperty("models", out var modelsArr) && modelsArr.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in modelsArr.EnumerateArray())
            {
                var id = TryGetString(item, "id");
                if (string.IsNullOrWhiteSpace(id)) continue;
                var name = TryGetString(item, "name") ?? id;
                var efforts = new List<string>();
                if (item.TryGetProperty("reasoningEfforts", out var effArr) && effArr.ValueKind == JsonValueKind.Array)
                {
                    foreach (var eff in effArr.EnumerateArray())
                    {
                        if (eff.ValueKind == JsonValueKind.String && eff.GetString()?.Trim() is { Length: > 0 } level)
                            efforts.Add(level);
                    }
                }
                models.Add(new WorkerModelOption(id, name, efforts, TryGetString(item, "defaultReasoningEffort")));
            }
        }

        var defaultModel = TryGetString(cfg, "defaultModel");
        var defaultEffort = TryGetString(cfg, "defaultReasoningEffort");
        return models.Count == 0 && defaultModel is null && defaultEffort is null
            ? null
            : new WorkerProviderConfiguration(models, defaultModel, defaultEffort);
    }

    internal static TokenUsage? TryParseUsage(JsonElement container, string propertyName = "usage")
    {
        if (container.ValueKind != JsonValueKind.Object ||
            !container.TryGetProperty(propertyName, out var u) || u.ValueKind != JsonValueKind.Object)
            return null;
        var (input, output, cached, window, used) = (
            TryGetInt64(u, "inputTokens") ?? 0,
            TryGetInt64(u, "outputTokens") ?? 0,
            TryGetInt64(u, "cachedInputTokens") ?? 0,
            TryGetInt64(u, "contextWindowTokens"),
            TryGetInt64(u, "usedTokens"));
        return input == 0 && output == 0 && cached == 0 && window is null && used is null
            ? null
            : new TokenUsage(input, output, cached, window, used);
    }

    private static string? TryGetString(JsonElement obj, string prop) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String
            ? v.GetString()?.Trim() : null;

    private static string? TryGetRawString(JsonElement obj, string prop) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String
            ? v.GetString() : null;

    private static bool? TryGetBool(JsonElement obj, string prop) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(prop, out var v) &&
        v.ValueKind is JsonValueKind.True or JsonValueKind.False
            ? v.GetBoolean() : null;

    private static long? TryGetInt64(JsonElement obj, string prop) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(prop, out var v) &&
        v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out var n)
            ? n : null;
}

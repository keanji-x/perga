using System.Collections.Concurrent;
using System.Text.Json;
using Perga.AgentKit;

namespace Perga.AgentKit.Tests;

public sealed class SubprocessTransportTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task NonLocalTransport_OnlyProbesDshWhenConfigured(bool configured)
    {
        var overrides = new Dictionary<string, ProviderCommandOverride>();
        if (configured) overrides["dsh"] = new("/remote/bin/dsh");
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions
        {
            SubprocessTransport = new RecordingRemoteTransport(),
            ProviderOverrides = overrides
        });

        var providers = await runtime.ProbeProvidersAsync(CancellationToken.None);

        Assert.Equal(configured, providers.Any(provider => provider.Provider == "dsh"));
    }

    [Fact]
    public async Task LocalShellEnvironmentResolutionIsSharedAcrossRequestsWithoutExecutingTheBridge()
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS()) return;
        var resolution = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls = 0;
        var transport = new LocalSubprocessTransport(() =>
        {
            Interlocked.Increment(ref calls);
            return resolution.Task;
        });
        using var cancellation = new CancellationTokenSource();
        var session = transport.GetShellEnvironmentAsync(["CANCELLED_KEY"], cancellation.Token).AsTask();
        var probe = transport.GetShellEnvironmentAsync(["PROBE_KEY"], CancellationToken.None).AsTask();
        await cancellation.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => session);
        const string path = "/nonexistent/terminal bridge";
        resolution.SetResult(path);

        var probeOptions = Assert.IsType<ShellEnvironmentOptions>(await probe);
        Assert.Equal(path, probeOptions.BridgePath);
        Assert.Equal(["PROBE_KEY"], probeOptions.PreserveKeys);
        var sessionOptions = Assert.IsType<ShellEnvironmentOptions>(
            await transport.GetShellEnvironmentAsync(["SESSION_KEY"], CancellationToken.None));
        Assert.Equal(path, sessionOptions.BridgePath);
        Assert.Equal(["SESSION_KEY"], sessionOptions.PreserveKeys);
        Assert.Equal(1, calls);
    }

    [Fact]
    public async Task LocalShellEnvironmentResolutionRetriesMissingFaultedAndCancelledLookups()
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS()) return;
        const string path = "/resolved/terminal bridge";
        var calls = 0;
        var transport = new LocalSubprocessTransport(() => ++calls switch
        {
            1 => Task.FromResult<string?>(null),
            2 => Task.FromException<string?>(new IOException("temporary lookup failure")),
            3 => Task.FromCanceled<string?>(new CancellationToken(true)),
            _ => Task.FromResult<string?>(path)
        });

        Assert.Null(await transport.GetShellEnvironmentAsync([], CancellationToken.None));
        await Assert.ThrowsAsync<IOException>(() => transport.GetShellEnvironmentAsync([], CancellationToken.None).AsTask());
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => transport.GetShellEnvironmentAsync([], CancellationToken.None).AsTask());
        Assert.Equal(path, (await transport.GetShellEnvironmentAsync([], CancellationToken.None))?.BridgePath);
        Assert.Equal(path, (await transport.GetShellEnvironmentAsync([], CancellationToken.None))?.BridgePath);
        Assert.Equal(4, calls);
    }

    [Fact]
    public async Task NonLocalTransport_DoesNotLeakHostEnvironment_AndDelegatesResolution()
    {
        var transport = new RecordingRemoteTransport();
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions
        {
            SubprocessTransport = transport,
            BridgeScriptPath = "/host/private/perga-oar-bridge.mjs",
            ProviderOverrides = new Dictionary<string, ProviderCommandOverride>(StringComparer.OrdinalIgnoreCase)
            {
                ["codex"] = new(
                    "/home/jasper/.local/bin/codex",
                    new Dictionary<string, string> { ["CUSTOM_TARGET_VAR"] = "from-spec" })
            }
        });

        await using var session = runtime.CreateSession(new HarnessLaunchSpec(
            Provider: "codex",
            Model: null,
            Cwd: "/home/jasper/repo",
            ResumeNativeThreadId: null,
            SystemPrompt: null,
            McpServers: new Dictionary<string, McpServerConfig>()));

        await session.InitializeAsync(CancellationToken.None);

        var inv = Assert.Single(transport.StartedInvocations);
        Assert.Equal("/remote/bin/node24", inv.FileName);
        Assert.Equal(["/remote/staged/perga-oar-bridge.mjs"], inv.Arguments);
        Assert.Equal("/home/jasper/repo", inv.WorkingDirectory);

        // Must NOT inherit Host HOME/USER/PATH/SSH_AUTH_SOCK for non-local targets.
        Assert.False(inv.Environment.ContainsKey("HOME"));
        Assert.False(inv.Environment.ContainsKey("USER"));
        Assert.False(inv.Environment.ContainsKey("SSH_AUTH_SOCK"));
        Assert.Equal("from-spec", inv.Environment["CUSTOM_TARGET_VAR"]);
        var open = Assert.Single(transport.Requests, request => request.Method == "session/open");
        Assert.Equal("/remote/bin/perga-term-bridge", open.ShellEnvironment.GetProperty("bridgePath").GetString());
        Assert.Equal("CUSTOM_TARGET_VAR", Assert.Single(open.ShellEnvironment.GetProperty("preserveKeys").EnumerateArray()).GetString());

        await runtime.ProbeProvidersAsync(CancellationToken.None);
        var probes = transport.Requests.Where(request => request.Method == "probe").ToArray();
        Assert.Equal(4, probes.Length);
        Assert.All(probes, probe => Assert.Equal("/remote/bin/perga-term-bridge",
            probe.ShellEnvironment.GetProperty("bridgePath").GetString()));
        Assert.Single(probes, probe => probe.ShellEnvironment.GetProperty("preserveKeys").GetArrayLength() == 1);
        await runtime.ProbeProvidersAsync(CancellationToken.None);
        Assert.Equal(4, transport.Requests.Count(request => request.Method == "probe"));
    }

    [Fact]
    public async Task ProviderProbeCacheRefreshesOnlyExpiredProviders()
    {
        var time = new ManualTimeProvider();
        var claudeAvailable = false;
        var transport = new RecordingRemoteTransport(provider => provider != "claude" || claudeAvailable);
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions
        {
            SubprocessTransport = transport,
            TimeProvider = time
        });

        var initial = await runtime.ProbeProvidersAsync(CancellationToken.None);
        var unavailable = Assert.Single(initial, provider => !provider.Available);
        Assert.Equal("claude", unavailable.Provider);
        Assert.Equal(initial.Count, transport.Requests.Count);

        claudeAvailable = true;
        time.Advance(TimeSpan.FromSeconds(4));
        Assert.Same(initial, await runtime.ProbeProvidersAsync(CancellationToken.None));
        Assert.Equal(initial.Count, transport.Requests.Count);

        time.Advance(TimeSpan.FromSeconds(2));
        var recovered = await runtime.ProbeProvidersAsync(CancellationToken.None);
        Assert.All(recovered, provider => Assert.True(provider.Available));
        Assert.Equal(initial.Select(provider => provider.Provider), recovered.Select(provider => provider.Provider));
        Assert.Equal("claude", Assert.Single(transport.Requests.Skip(initial.Count)).Runtime);

        time.Advance(TimeSpan.FromSeconds(53));
        Assert.Same(recovered, await runtime.ProbeProvidersAsync(CancellationToken.None));
        Assert.Equal(initial.Count + 1, transport.Requests.Count);

        time.Advance(TimeSpan.FromSeconds(1));
        var renewed = await runtime.ProbeProvidersAsync(CancellationToken.None);
        Assert.Equal(initial.Count - 1, transport.Requests.Skip(initial.Count + 1).Count());
        Assert.DoesNotContain(transport.Requests.Skip(initial.Count + 1), request => request.Runtime == "claude");

        var beforeForceRefresh = transport.Requests.Count;
        var refreshed = await runtime.ProbeProvidersAsync(forceRefresh: true);
        Assert.NotSame(renewed, refreshed);
        Assert.Equal(initial.Count, transport.Requests.Count - beforeForceRefresh);
        Assert.Same(refreshed, await runtime.ProbeProvidersAsync(CancellationToken.None));
    }

    private sealed class ManualTimeProvider : TimeProvider
    {
        private DateTimeOffset _now = DateTimeOffset.UnixEpoch;

        public override DateTimeOffset GetUtcNow() => _now;

        public void Advance(TimeSpan elapsed) => _now += elapsed;
    }

    [Theory]
    [InlineData("agy@B", "acp:antigravity@b", "antigravity", "GEMINI_HOME", ".gemini-b")]
    [InlineData("codex@Work", "codex@work", "codex", "CODEX_HOME", "/home/jasper/.codex-work")]
    public async Task NamedAccountUsesSameDirectoryForProbeAndResume(
        string key, string route, string runtimeId, string variable, string directory)
    {
        var transport = new RecordingRemoteTransport(_ => true);
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions
        {
            SubprocessTransport = transport,
            Accounts = [new ProviderAccount(key, directory)]
        });
        var providers = await runtime.ProbeProvidersAsync(CancellationToken.None);
        Assert.Contains(providers, p => p.Provider == route && p.Available);
        Assert.Single(transport.StartedInvocations, inv => inv.Environment.ContainsKey(variable));
        await using var session = runtime.CreateSession(new HarnessLaunchSpec(
            route, null, "/home/jasper/repo", "remote-ses-1", null, new Dictionary<string, McpServerConfig>()));
        await session.InitializeAsync(CancellationToken.None);
        Assert.Equal(directory, transport.StartedInvocations.Last().Environment[variable]);
        var selected = transport.Requests.Where(r => r.ShellEnvironment.GetProperty("preserveKeys")
            .EnumerateArray().Any(k => k.GetString() == variable)).ToArray();
        Assert.Equal(["probe", "session/open"], selected.Select(r => r.Method));
        Assert.All(selected, r => Assert.Equal(runtimeId, r.Runtime));
    }

    [Fact]
    public async Task RemovedAccountCannotResumeUsingDefaultCredentials()
    {
        var transport = new RecordingRemoteTransport();
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions { SubprocessTransport = transport });
        Assert.Throws<InvalidOperationException>(() => runtime.CreateSession(new HarnessLaunchSpec(
            "codex@removed", null, "/home/jasper/repo", "old", null, new Dictionary<string, McpServerConfig>())));
        Assert.Empty(transport.StartedInvocations);
    }

    [Fact]
    public async Task OarAliasCannotBypassAccountLookup()
    {
        var transport = new RecordingRemoteTransport();
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions { SubprocessTransport = transport });
        Assert.Throws<NotSupportedException>(() => runtime.CreateSession(new HarnessLaunchSpec(
            "oar:codex@removed", null, "/home/jasper/repo", "old", null, new Dictionary<string, McpServerConfig>())));
        Assert.Empty(transport.StartedInvocations);
    }

    [Theory]
    [InlineData("claude@b", ".test")]
    [InlineData("agy@", ".test")]
    [InlineData("agy@b", "../test")]
    [InlineData("codex@b", "relative")]
    public void RejectInvalidAccountConfiguration(string key, string directory) =>
        Assert.Throws<ArgumentException>(() => new ProviderAccount(key, directory));

    private sealed class RecordingRemoteTransport(Func<string, bool>? isAvailable = null) : ISubprocessTransport
    {
        public ConcurrentQueue<CommandInvocation> StartedInvocations { get; } = new();
        public ConcurrentQueue<(string Method, JsonElement ShellEnvironment, string Runtime)> Requests { get; } = new();
        public bool IsLocal => false;

        public ISubprocessHandle StartInteractive(CommandInvocation invocation)
        {
            StartedInvocations.Enqueue(invocation);
            return new FakeOarRpcHandle(Requests, isAvailable);
        }

        public ValueTask<ShellEnvironmentOptions?> GetShellEnvironmentAsync(
            IReadOnlyCollection<string> preserveKeys, CancellationToken ct) =>
            ValueTask.FromResult<ShellEnvironmentOptions?>(new("/remote/bin/perga-term-bridge", preserveKeys));

        public string ResolveNodeExecutable(string? configuredExecutable, IReadOnlyDictionary<string, string>? environment) =>
            "/remote/bin/node24";

        public string ResolveBridgeScriptPath(string? configuredBridgeScriptPath) =>
            "/remote/staged/perga-oar-bridge.mjs";

        public bool DirectoryExists(string path) => path == "/home/jasper/repo";
    }

    private sealed class FakeOarRpcHandle(
        ConcurrentQueue<(string Method, JsonElement ShellEnvironment, string Runtime)> requests,
        Func<string, bool>? isAvailable) : ISubprocessHandle
    {
        private readonly System.Threading.Channels.Channel<string> _stdout =
            System.Threading.Channels.Channel.CreateUnbounded<string>();

        public int? ProcessId => 4242;
        public bool HasExited { get; private set; }
        public bool ShutdownConfirmed => HasExited;
        public int? TryGetExitCode() => HasExited ? 0 : null;

        public async Task WriteLineAsync(string line, CancellationToken ct, Func<CancellationToken, Task>? beforeWrite = null)
        {
            if (beforeWrite is not null) await beforeWrite(ct);
            using var doc = JsonDocument.Parse(line);
            var root = doc.RootElement;
            if (root.TryGetProperty("id", out var idElem) && root.TryGetProperty("method", out var methodElem))
            {
                var method = methodElem.GetString();
                var idRaw = idElem.GetRawText();
                if (method is "session/open" or "probe")
                {
                    var parameters = root.GetProperty("params");
                    var runtime = parameters.GetProperty("runtime").GetString()!;
                    requests.Enqueue((method, parameters.GetProperty("shellEnv").Clone(), runtime));
                    if (method == "probe")
                    {
                        var available = isAvailable?.Invoke(runtime) ?? false;
                        _stdout.Writer.TryWrite(JsonSerializer.Serialize(new
                        {
                            jsonrpc = "2.0", id = idElem, result = new { available }
                        }));
                        return;
                    }
                }
                if (method == "session/open")
                {
                    _stdout.Writer.TryWrite(
                        "{\"jsonrpc\":\"2.0\",\"id\":" + idRaw + ",\"result\":{\"sessionId\":\"remote-ses-1\",\"capabilities\":{\"supportsSteer\":true,\"supportsResume\":true}}}");
                }
                else
                {
                    _stdout.Writer.TryWrite("{\"jsonrpc\":\"2.0\",\"id\":" + idRaw + ",\"result\":{}}");
                }
            }

            return;
        }

        public async ValueTask<string?> ReadStdoutLineAsync(CancellationToken ct)
        {
            try
            {
                return await _stdout.Reader.ReadAsync(ct).ConfigureAwait(false);
            }
            catch (System.Threading.Channels.ChannelClosedException)
            {
                return null;
            }
        }

        public string GetStderrSummary() => string.Empty;
        public bool SendInterruptSignal() => true;

        public ValueTask DisposeAsync()
        {
            HasExited = true;
            _stdout.Writer.TryComplete();
            return ValueTask.CompletedTask;
        }
    }
}

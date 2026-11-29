using System.Collections.Concurrent;
using System.Text.Json;
using Perga.AgentKit;

namespace Perga.AgentKit.Tests;

public sealed class SubprocessTransportTests
{
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task LocalSessionLaunch_UsesSupportedWorkspaceShell(bool supported)
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS()) return;
        var workspace = Directory.CreateTempSubdirectory("perga-local-shell-");
        try
        {
            var bridge = Path.Combine(workspace.FullName, "terminal bridge");
            await File.WriteAllTextAsync(bridge, $$"""
                #!/bin/sh
                if [ "$2" = "--help" ]; then exit {{(supported ? 0 : 2)}}; fi
                shift
                while [ "$1" != "--" ]; do shift; done
                shift
                exec "$@"
                """);
            File.SetUnixFileMode(bridge, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            var transport = new LocalSubprocessTransport(() => bridge);
            var original = new CommandInvocation("/bin/sh",
                ["-c", "printf '%s\\n' \"$PROVIDER_SETTING\""], workspace.FullName,
                new Dictionary<string, string> { ["PROVIDER_SETTING"] = "explicit provider value" });

            var launch = transport.PrepareSessionLaunch(original, ["PROVIDER_SETTING"]);

            if (supported)
                Assert.Equal(["shell-agent", "--preserve-env=PROVIDER_SETTING", "--", original.FileName, .. original.Arguments], launch.Arguments);
            else
                Assert.Same(original, launch);
            await using var handle = transport.StartInteractive(launch);
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            Assert.Equal("explicit provider value", await handle.ReadStdoutLineAsync(deadline.Token));
            if (supported)
            {
                await File.WriteAllTextAsync(bridge, "#!/bin/sh\nexit 2\n");
                Assert.Same(original, transport.PrepareSessionLaunch(original, ["PROVIDER_SETTING"]));
            }
        }
        finally { workspace.Delete(recursive: true); }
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

        Assert.Single(transport.StartedInvocations);
        var inv = Assert.Single(transport.StartedInvocations);
        Assert.Equal("/remote/bin/node24", inv.FileName);
        Assert.Equal(["/remote/staged/perga-oar-bridge.mjs"], inv.Arguments);
        Assert.Equal("/home/jasper/repo", inv.WorkingDirectory);

        // Must NOT inherit Host HOME/USER/PATH/SSH_AUTH_SOCK for non-local targets.
        Assert.False(inv.Environment.ContainsKey("HOME"));
        Assert.False(inv.Environment.ContainsKey("USER"));
        Assert.False(inv.Environment.ContainsKey("SSH_AUTH_SOCK"));
        Assert.Equal("from-spec", inv.Environment["CUSTOM_TARGET_VAR"]);
        Assert.Equal(["CUSTOM_TARGET_VAR"], Assert.Single(transport.PreparedEnvironments));
        await runtime.ProbeProvidersAsync(CancellationToken.None);
        Assert.Single(transport.PreparedEnvironments);
    }

    private sealed class RecordingRemoteTransport : ISubprocessTransport
    {
        public ConcurrentQueue<CommandInvocation> StartedInvocations { get; } = new();
        public List<IReadOnlyCollection<string>> PreparedEnvironments { get; } = [];
        public bool IsLocal => false;

        public ISubprocessHandle StartInteractive(CommandInvocation invocation)
        {
            StartedInvocations.Enqueue(invocation);
            return new FakeOarRpcHandle();
        }

        public CommandInvocation PrepareSessionLaunch(CommandInvocation invocation, IReadOnlyCollection<string> preservedEnvironment)
        {
            PreparedEnvironments.Add(preservedEnvironment);
            return invocation;
        }

        public string ResolveNodeExecutable(string? configuredExecutable, IReadOnlyDictionary<string, string>? environment) =>
            "/remote/bin/node24";

        public string ResolveBridgeScriptPath(string? configuredBridgeScriptPath) =>
            "/remote/staged/perga-oar-bridge.mjs";

        public bool DirectoryExists(string path) => path == "/home/jasper/repo";
    }

    private sealed class FakeOarRpcHandle : ISubprocessHandle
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
                if (method == "session.open")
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

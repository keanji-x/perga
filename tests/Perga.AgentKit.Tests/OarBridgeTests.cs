using System.Text.Json;
using Perga.AgentKit;
using Perga.AgentKit.Internal;
using Xunit;

namespace Perga.AgentKit.Tests;

[Collection("OAR process environment")]
public sealed class OarBridgeTests : IDisposable
{
    private readonly string _tempDir;
    private readonly string _workspaceDir;
    private readonly string _mockBridgePath;
    private readonly string _logPath;

    public OarBridgeTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"perga-oar-tests-{Guid.NewGuid():N}");
        _workspaceDir = Path.Combine(_tempDir, "workspace");
        Directory.CreateDirectory(_workspaceDir);
        _logPath = Path.Combine(_tempDir, "bridge-log.jsonl");
        _mockBridgePath = Path.Combine(_tempDir, "mock-oar-bridge.mjs");
        File.WriteAllText(_mockBridgePath, MockBridgeScript);
    }

    public void Dispose()
    {
        try { if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true); } catch { }
    }

    [Theory]
    [InlineData("codex", true)]
    [InlineData("claude", true)]
    [InlineData("acp:antigravity", true)]
    [InlineData("acp:antigravity", false)]
    public async Task ImageDispatchEncodesOncePerAttemptAndRefusesBeforeSending(string provider, bool supportsImages)
    {
        if (supportsImages)
            File.WriteAllText(_mockBridgePath, MockBridgeScript.Replace(
                "supportsNativeSteer: true, supportsNativeCompact: openRuntime",
                "supportsImages: true, supportsNativeSteer: true, supportsNativeCompact: openRuntime"));
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions
        {
            BridgeScriptPath = _mockBridgePath,
            ProviderOverrides = new Dictionary<string, ProviderCommandOverride>
            {
                [provider] = new("mock-executable", Env: new Dictionary<string, string> { ["MOCK_OAR_LOG"] = _logPath })
            }
        });
        await using var session = runtime.CreateSession(new HarnessLaunchSpec(
            provider, null, _workspaceDir, null, null, new Dictionary<string, McpServerConfig>()));
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = deadline.Token;
        await session.InitializeAsync(ct);
        Assert.Equal(supportsImages, session.SupportsImages);

        var readCount = 0;
        var bytes = new byte[] { 1, 7, 99 };
        var image = new TurnImage("image/png", bytes.Length, _ =>
        {
            readCount++;
            return Task.FromResult<Stream?>(new MemoryStream(bytes));
        });
        var input = new TurnInput("", "turn", Attachments: [image]);
        var events = new List<UnifiedAgentEvent>();
        await foreach (var observation in session.StreamTurnAsync(input, ct)) events.Add(observation);
        if (supportsImages)
        {
            Assert.Contains(events, observation => observation is UnifiedAgentEvent.TurnCompleted);
            Assert.Equal(SteerDelivery.Accepted, await session.SteerAsync(input, ct));
        }
        else
        {
            var refused = Assert.Single(events.OfType<UnifiedAgentEvent.TurnError>());
            Assert.True(refused.BeforePrompt);
            Assert.Equal("attachments_unsupported", refused.Code);
            var steerRefusal = await Assert.ThrowsAsync<AttachmentDispatchException>(() => session.SteerAsync(input, ct));
            Assert.True(steerRefusal.BeforePrompt);
            Assert.Equal(refused.Code, steerRefusal.Code);
        }
        Assert.Equal(supportsImages ? 2 : 0, readCount);

        if (supportsImages)
        {
            var missing = input with { Attachments = [image with { OpenAsync = _ => Task.FromResult<Stream?>(null) }] };
            var refused = await Assert.ThrowsAsync<AttachmentDispatchException>(() => session.SteerAsync(missing, ct));
            Assert.True(refused.BeforePrompt);
            Assert.Equal("attachment_unavailable", refused.Code);
        }

        var calls = File.ReadLines(_logPath).Select(line => JsonSerializer.Deserialize<JsonElement>(line))
            .Where(call => call.GetProperty("method").GetString() is "session/prompt" or "session/steer").ToArray();
        Assert.Equal(supportsImages ? 2 : 0, calls.Length);
        foreach (var call in calls)
        {
            var encoded = call.GetProperty("params").GetProperty("images")[0];
            Assert.Equal("image/png", encoded.GetProperty("mediaType").GetString());
            Assert.Equal(bytes, Convert.FromBase64String(encoded.GetProperty("data").GetString()!));
        }
    }

    [Fact]
    public async Task SteerRechecksAuthorityAfterAcquiringRealStdinLock()
    {
        File.WriteAllText(_mockBridgePath, MockBridgeScript.Replace(
            "if (req.method === 'session/steer') {", """
            if (req.method === 'session/steer') {
              fs.appendFileSync(req.params.message + '/steer-was-written', 'written');
            """));
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions { BridgeScriptPath = _mockBridgePath });
        await using var session = Assert.IsType<OarAgentSession>(runtime.CreateSession(new HarnessLaunchSpec(
            "codex", null, _workspaceDir, null, null, new Dictionary<string, McpServerConfig>())));
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = deadline.Token;
        await session.InitializeAsync(ct);
        var stdinLock = (SemaphoreSlim)typeof(StdioSubprocess)
            .GetField("_stdinLock", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!
            .GetValue(session.Subprocess)!;
        var checks = 0;
        var allowed = true;
        await stdinLock.WaitAsync(ct);
        Task<SteerDelivery> pending;
        try
        {
            pending = session.SteerAsync("turn", _workspaceDir, ct, _ =>
            {
                checks++;
                return allowed ? Task.CompletedTask : Task.FromException(new InvalidOperationException("Runtime authority revoked."));
            });
            Assert.False(pending.IsCompleted);
            Assert.Equal(0, checks);
            allowed = false;
        }
        finally { stdinLock.Release(); }
        var failure = await Assert.ThrowsAsync<InvalidOperationException>(() => pending.WaitAsync(ct));
        Assert.Equal("Runtime authority revoked.", failure.Message);
        Assert.Equal(1, checks);
        Assert.False(File.Exists(Path.Combine(_workspaceDir, "steer-was-written")));
    }

    [Theory]
    [InlineData("codex", true)]
    [InlineData("claude", true)]
    [InlineData("opencode", true)]
    [InlineData("acp:opencode", true)]
    [InlineData("antigravity", true)]
    [InlineData("agy", true)]
    [InlineData("kimi", false)]
    public async Task KernelMcpStatusIsRuntimeActivityAndExpectationFollowsLaunchSpec(string provider, bool expectsHandshake)
    {
        File.WriteAllText(_mockBridgePath, MockBridgeScript
            .Replace("if (req.method === 'session/open') {", """
                if (req.method === 'session/open') {
                  send({jsonrpc:'2.0',method:'oar/event',params:{kind:'mcp_status',server:'perga',status:'failed',error:'MCP startup was cancelled.'}});
                """)
            .Replace("if (req.method === 'session/prompt') {", """
                if (req.method === 'session/prompt') {
                  send({jsonrpc:'2.0',method:'oar/event',params:{kind:'mcp_status',server:'perga',status:'ready'}});
                  send({jsonrpc:'2.0',method:'oar/event',params:{kind:'mcp_status',server:'perga',status:'failed',error:'MCP server returned HTTP 502.'}});
                """));
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions { BridgeScriptPath = _mockBridgePath });
        await using var withoutKernel = runtime.CreateSession(new HarnessLaunchSpec(provider, null, _workspaceDir,
            null, null, new Dictionary<string, McpServerConfig>()));
        Assert.False(withoutKernel.ExpectsKernelMcpHandshake);
        await using var session = runtime.CreateSession(new HarnessLaunchSpec(provider, null, _workspaceDir,
            null, null, new Dictionary<string, McpServerConfig>
            {
                ["perga"] = new McpServerConfig.HttpMcpServer("http://localhost/mcp/kernel", new Dictionary<string, string>())
            }));
        Assert.Equal(expectsHandshake, session.ExpectsKernelMcpHandshake);
        await session.InitializeAsync(default);
        var live = new List<UnifiedAgentEvent.McpServerStatusChanged>();
        var pending = session.AttachRuntimeActivityHandler(observation =>
        {
            if (observation is UnifiedAgentEvent.McpServerStatusChanged status) live.Add(status);
        });
        Assert.Equal(new UnifiedAgentEvent.McpServerStatusChanged("perga", "failed", "MCP startup was cancelled."),
            Assert.Single(pending.OfType<UnifiedAgentEvent.McpServerStatusChanged>()));
        await foreach (var observation in session.StreamTurnAsync(new TurnInput("hello", "mcp-status"), default))
            Assert.IsNotType<UnifiedAgentEvent.McpServerStatusChanged>(observation);
        Assert.Equal(new UnifiedAgentEvent.McpServerStatusChanged("perga", "failed", "MCP server returned HTTP 502."), Assert.Single(live));
    }

    [Fact]
    public async Task RuntimeActivityReplaysBeforeAttachAndForwardsDuringAndAfterTurns()
    {
        File.WriteAllText(_mockBridgePath, MockBridgeScript
            .Replace("if (req.method === 'session/open') {", """
                if (req.method === 'session/open') {
                  send({jsonrpc:'2.0',method:'oar/event',params:{kind:'task_started',taskId:'background',taskType:'shell',background:true}});
                  send({jsonrpc:'2.0',method:'oar/event',params:{kind:'agent_status',status:{kind:'idle',activity:{since:1,lastEventAt:2}}}});
                """)
            .Replace("if (req.method === 'session/prompt') {", """
                if (req.method === 'session/prompt') {
                  send({jsonrpc:'2.0',method:'oar/event',params:{kind:'task_updated',taskId:'background',description:'progress'}});
                  send({jsonrpc:'2.0',method:'oar/event',params:{kind:'agent_status',status:{kind:'running',sinceSeq:3,phase:{tool:'shell',callId:'call',writing:true}}}});
                  send({jsonrpc:'2.0',method:'oar/event',params:{kind:'task_ended',taskId:'background',status:'completed',summary:'done'}});
                  setTimeout(() => send({jsonrpc:'2.0',method:'oar/event',params:{kind:'agent_status',status:{kind:'idle',lastTurnOutcome:{kind:'completed'},activity:{since:4,lastEventAt:5}}}}),100);
                  setTimeout(() => send({jsonrpc:'2.0',method:'oar/event',params:{kind:'exited',code:0}}),200);
                """));
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions { BridgeScriptPath = _mockBridgePath });
        await using var session = runtime.CreateSession(new HarnessLaunchSpec("codex", null, _workspaceDir,
            null, null, new Dictionary<string, McpServerConfig>()));
        await session.InitializeAsync(CancellationToken.None);
        var idle = new TaskCompletionSource<AgentRuntimeStatus>(TaskCreationOptions.RunContinuationsAsynchronously);
        var exited = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var live = new System.Collections.Concurrent.ConcurrentQueue<UnifiedAgentEvent>();
        var pending = session.AttachRuntimeActivityHandler(observation =>
        {
            live.Enqueue(observation);
            if (observation is UnifiedAgentEvent.AgentStatusChanged { Status.IdleActivity.Since: 4 } changed)
                idle.TrySetResult(changed.Status);
            if (observation is UnifiedAgentEvent.RuntimeExited) exited.TrySetResult();
        });
        Assert.Contains(pending, observation => observation is UnifiedAgentEvent.TaskStarted { Task.TaskId: "background" });
        Assert.Contains(pending, observation => observation is UnifiedAgentEvent.AgentStatusChanged { Status.IdleActivity.LastEventAt: 2 });
        var streamed = new List<UnifiedAgentEvent>();
        await foreach (var observation in session.StreamTurnAsync(new TurnInput("hello", "runtime-test"), default))
            streamed.Add(observation);
        Assert.Contains(streamed, observation => observation is UnifiedAgentEvent.TaskUpdated);
        Assert.Contains(streamed, observation => observation is UnifiedAgentEvent.TaskEnded { Task.Summary: "done" });
        Assert.Contains(streamed, observation => observation is UnifiedAgentEvent.AgentStatusChanged
            { Status.Phase: "tool", Status.ToolName: "shell", Status.Writing: true });
        Assert.Equal("completed", (await idle.Task.WaitAsync(TimeSpan.FromSeconds(5))).LastTurnOutcome?.Kind);
        await exited.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(5, live.Count);
        Assert.Empty(session.AttachRuntimeActivityHandler(null));
    }

    [Fact]
    public async Task PreservesALatePhaseForAnIdentifiedMessage()
    {
        File.WriteAllText(_mockBridgePath, MockBridgeScript.Replace("phase: 'commentary', delta:", "delta:")
            .Replace("${req.params.prompt}` } });", """
                ${req.params.prompt}` } });
                for (const params of [
                  {kind:'text_delta',delta:'',messageId:'reply-1',phase:'final_answer'},
                  {kind:'text_delta',delta:'',phase:'final_answer'},
                  {kind:'text_delta',delta:'',messageId:'reply-1'}
                ]) send({jsonrpc:'2.0',method:'oar/event',params});
                """));
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions { BridgeScriptPath = _mockBridgePath });
        await using var session = runtime.CreateSession(new HarnessLaunchSpec("codex", null, _workspaceDir,
            null, null, new Dictionary<string, McpServerConfig>()));
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        await session.InitializeAsync(deadline.Token);
        var text = new List<UnifiedAgentEvent.TextDelta>();
        await foreach (var observation in session.StreamTurnAsync(new TurnInput("hello", "turn"), deadline.Token))
            if (observation is UnifiedAgentEvent.TextDelta part) text.Add(part);
        Assert.Collection(text,
            part => Assert.Equal(new UnifiedAgentEvent.TextDelta("Reply from codex: hello", "reply-1"), part),
            part => Assert.Equal(new UnifiedAgentEvent.TextDelta("", "reply-1", "final_answer"), part));
    }

    [Fact]
    public async Task BackgroundOutputAfterPromptIsDeliveredOnlyAsRuntimeActivity()
    {
        File.WriteAllText(_mockBridgePath, MockBridgeScript.Replace("usedTokens: 150 } } });", """
            usedTokens: 150 } } });
              for (const params of [
                {kind:'thinking_delta',delta:'background thinking'},
                {kind:'tool_call_started',callId:'background',name:'perga:flow_commit',args:{}},
                {kind:'tool_call_completed',callId:'background',output:'committed'},
                {kind:'text_delta',delta:'background reply'}
              ]) send({jsonrpc:'2.0',method:'oar/event',params});
            """));
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions { BridgeScriptPath = _mockBridgePath });
        await using var session = runtime.CreateSession(new HarnessLaunchSpec("agy", null, _workspaceDir,
            null, null, new Dictionary<string, McpServerConfig>()));
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        await session.InitializeAsync(deadline.Token);
        var activity = new System.Collections.Concurrent.ConcurrentQueue<UnifiedAgentEvent>();
        var finished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Assert.Empty(session.AttachRuntimeActivityHandler(observation =>
        {
            activity.Enqueue(observation);
            if (observation is UnifiedAgentEvent.TextDelta { Delta: "background reply" })
                finished.TrySetResult();
        }));
        var streamed = new List<UnifiedAgentEvent>();
        await foreach (var observation in session.StreamTurnAsync(new TurnInput("hello", "turn"), deadline.Token))
            streamed.Add(observation);
        Assert.Contains(streamed, e => e is UnifiedAgentEvent.TextDelta
            { Delta: "Reply from antigravity: hello", MessageId: "reply-1", Phase: "commentary" });
        Assert.Contains(streamed, e => e is UnifiedAgentEvent.ThinkingDelta { Delta: "thinking..." });
        Assert.Contains(streamed, e => e is UnifiedAgentEvent.ToolCallStarted { CallId: "c1" });
        Assert.Contains(streamed, e => e is UnifiedAgentEvent.ToolCallCompleted { CallId: "c1" });
        Assert.DoesNotContain(streamed, e => e is UnifiedAgentEvent.ToolCallStarted { CallId: "background" });

        await finished.Task.WaitAsync(deadline.Token);
        Assert.Collection(activity,
            e => Assert.Equal("background thinking", Assert.IsType<UnifiedAgentEvent.ThinkingDelta>(e).Delta),
            e => Assert.Equal("background", Assert.IsType<UnifiedAgentEvent.ToolCallStarted>(e).CallId),
            e => Assert.Equal("background", Assert.IsType<UnifiedAgentEvent.ToolCallCompleted>(e).CallId),
            e => Assert.Equal("background reply", Assert.IsType<UnifiedAgentEvent.TextDelta>(e).Delta));
    }

    [Fact]
    public async Task ExitDuringOpenSuppressesInitialAndSubsequentRuntimeStatus()
    {
        File.WriteAllText(_mockBridgePath, MockBridgeScript
            .Replace("if (req.method === 'session/open') {", """
                if (req.method === 'session/open') {
                  send({jsonrpc:'2.0',method:'oar/event',params:{kind:'exited',code:0}});
                  send({jsonrpc:'2.0',method:'oar/event',params:{kind:'agent_status',status:{kind:'idle'}}});
                """)
            .Replace("supportsNativeSteer: true, supportsNativeCompact: openRuntime", "agentStatus: {kind:'idle'}, supportsNativeSteer: true, supportsNativeCompact: openRuntime"));
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions { BridgeScriptPath = _mockBridgePath });
        await using var session = runtime.CreateSession(new HarnessLaunchSpec("codex", null, _workspaceDir,
            null, null, new Dictionary<string, McpServerConfig>()));
        await session.InitializeAsync(CancellationToken.None);
        Assert.IsType<UnifiedAgentEvent.RuntimeExited>(Assert.Single(session.AttachRuntimeActivityHandler(_ => { })));
    }

    [Theory]
    [InlineData("codex", "codex")]
    [InlineData("claude", "claude")]
    [InlineData("acp:antigravity", "antigravity")]
    [InlineData("agy", "antigravity")]
    [InlineData("acp:opencode", "opencode")]
    [InlineData("opencode", "opencode")]
    [InlineData("oar:qwen", "qwen")]
    [InlineData("oar:antigravity", "antigravity")]
    [InlineData("acp:custom-cli", null)]
    public void TryMapProviderToOarRuntimeMapsCanonicalAndOarProviders(string input, string? expected)
    {
        Assert.Equal(expected, OarNodeResolver.TryMapProviderToOarRuntime(input));
    }

    [Theory]
    [InlineData("v24.4.1", 24, 4, 1)]
    [InlineData("v25.0.0-nightly.1", 25, 0, 0)]
    [InlineData("22.22.2", 22, 22, 2)]
    public void ParseNodeVersionParsesSemverStrings(string raw, int major, int minor, int build)
    {
        Assert.Equal(new Version(major, minor, build), OarNodeResolver.ParseNodeVersion(raw));
    }

    [Theory]
    [InlineData(null, 120_000)]
    [InlineData(185_500L, 185_500)]
    [InlineData(0L, 1)]
    [InlineData(2_147_483_648L, int.MaxValue)]
    public async Task SessionCompactSendsCallTimeoutToBridge(long? budgetMs, int expectedMs)
    {
        var options = new AgentRuntimeOptions
        {
            BridgeScriptPath = _mockBridgePath,
            ProviderOverrides = new Dictionary<string, ProviderCommandOverride>
            {
                ["acp:opencode"] = new("fake-opencode",
                    Env: new Dictionary<string, string> { ["MOCK_OAR_LOG"] = _logPath })
            }
        };
        await using var runtime = new AgentRuntime(options);
        await using var session = runtime.CreateSession(new HarnessLaunchSpec(
            "acp:opencode", null, _workspaceDir, null, null, new Dictionary<string, McpServerConfig>()));
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        await session.InitializeAsync(deadline.Token);
        if (budgetMs is { } milliseconds)
            await session.CompactAsync(TimeSpan.FromMilliseconds(milliseconds), deadline.Token);
        else
            await session.CompactAsync(deadline.Token);

        var compact = Assert.Single(File.ReadLines(_logPath).Select(line => JsonSerializer.Deserialize<JsonElement>(line)),
            call => call.GetProperty("method").GetString() == "session/compact");
        Assert.Equal(expectedMs, compact.GetProperty("params").GetProperty("timeoutMs").GetInt32());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task NativeForkCarriesAnchorAndConfigurationAndReturnsTheNextAnchor(bool skipModelCatalog)
    {
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions
        {
            BridgeScriptPath = _mockBridgePath,
            ProviderOverrides = new Dictionary<string, ProviderCommandOverride>
            {
                ["codex"] = new("mock", Env: new Dictionary<string, string> { ["MOCK_OAR_LOG"] = _logPath })
            }
        });
        await using var session = runtime.CreateSession(new HarnessLaunchSpec(
            "codex", "selected", _workspaceDir, "original", null, new Dictionary<string, McpServerConfig>(),
            ReasoningEffort: "high", ForkThroughAnchor: "opaque", SkipModelCatalog: skipModelCatalog));
        await session.InitializeAsync(default);
        Assert.True(session.SupportsFork);
        Assert.True(runtime.CanForkSession("codex"));
        Assert.Equal("codex-sess-1", session.NativeThreadId);
        var events = new List<UnifiedAgentEvent>();
        await foreach (var evt in session.StreamTurnAsync(new TurnInput("next", "corr"), default)) events.Add(evt);
        Assert.Equal("next-anchor", Assert.Single(events.OfType<UnifiedAgentEvent.TurnCompleted>()).ForkAnchor);
        var open = Assert.Single(File.ReadLines(_logPath).Select(line => JsonSerializer.Deserialize<JsonElement>(line)),
            call => call.GetProperty("method").GetString() == "session/open").GetProperty("params");
        Assert.Equal("original", open.GetProperty("resume").GetString());
        Assert.Equal("opaque", open.GetProperty("fork").GetProperty("through").GetString());
        Assert.Equal(skipModelCatalog, open.TryGetProperty("skipModelCatalog", out var skip));
        if (skipModelCatalog) Assert.True(skip.GetBoolean());
        Assert.Equal("selected", open.GetProperty("model").GetString());
        Assert.Equal("high", open.GetProperty("effort").GetString());
    }

    [Fact]
    public async Task AgentRuntimeCoversProbeTurnSteerCompactAndReopenForBuiltInProviders()
    {
        var node24 = OarNodeResolver.ResolveNode24Executable(null, null);

        await using var runtime = new AgentRuntime(new AgentRuntimeOptions
        {
            NodeExecutablePath = node24,
            BridgeScriptPath = _mockBridgePath,
            ProviderOverrides = new Dictionary<string, ProviderCommandOverride>(StringComparer.OrdinalIgnoreCase)
            {
                ["codex"] = new("fake-codex", Env: new Dictionary<string, string> { ["MOCK_OAR_LOG"] = _logPath }),
                ["claude"] = new("fake-claude", Env: new Dictionary<string, string> { ["MOCK_OAR_LOG"] = _logPath }),
                ["acp:antigravity"] = new("fake-agy", Env: new Dictionary<string, string> { ["MOCK_OAR_LOG"] = _logPath }),
                ["acp:opencode"] = new("fake-opencode", Env: new Dictionary<string, string> { ["MOCK_OAR_LOG"] = _logPath })
            }
        });

        var statuses = await runtime.ProbeProvidersAsync(forceRefresh: true, CancellationToken.None);
        Assert.Equal(["codex", "claude", "acp:antigravity", "acp:opencode", "dsh"], statuses.Select(s => s.Provider).ToArray());
        Assert.All(statuses, s => Assert.True(s.Available));
        Assert.Equal("deepseek-official/deepseek-v4-pro", Assert.Single(Assert.Single(statuses, s => s.Provider == "dsh").Models));
        Assert.True(runtime.CanForkSession("codex"));
        Assert.False(runtime.CanForkSession("claude"));
        Assert.Equal("codex", Assert.Single(statuses, status => status.SupportsFork).Provider);
        Assert.True(runtime.CanResumeSession("codex"));
        Assert.False(runtime.CanResumeSession("acp:custom-cli"));

        foreach (var provider in new[] { "codex", "claude", "acp:opencode", "acp:antigravity", "dsh" })
        {
            var mcpServers = new Dictionary<string, McpServerConfig>
            {
                ["perga"] = new McpServerConfig.HttpMcpServer(
                    "http://127.0.0.1:5000/mcp/kernel",
                    new Dictionary<string, string> { ["Authorization"] = "Bearer pg_test" })
            };

            await using var session = runtime.CreateSession(
                new HarnessLaunchSpec(provider, null, _workspaceDir, null, "Track instructions", mcpServers));
            await session.InitializeAsync(CancellationToken.None);

            Assert.IsType<OarAgentSession>(session);
            Assert.NotNull(session.NativeThreadId);
            if (provider == "dsh") Assert.Equal("dsh-sess-1", session.NativeThreadId);
            Assert.NotNull(session.ConfigurationState);

            Assert.IsType<SessionConfigurationOutcome.Applied>(
                await session.ConfigureAsync(SessionConfiguration.FromNullable(null), CancellationToken.None));
            Assert.IsType<SessionConfigurationOutcome.RequiresReopen>(
                await session.ConfigureAsync(SessionConfiguration.FromNullable("other-model"), CancellationToken.None));

            var events = new List<UnifiedAgentEvent>();
            await foreach (var evt in session.StreamTurnAsync(new TurnInput("hello", "corr-1"), CancellationToken.None))
            {
                events.Add(evt);
            }

            Assert.Contains(events, e => e is UnifiedAgentEvent.ThreadBound);
            Assert.Contains(events, e => e is UnifiedAgentEvent.ThinkingDelta { Delta: "thinking..." });
            Assert.Contains(events, e => e is UnifiedAgentEvent.ToolCallStarted { Name: "perga:status" });
            Assert.Contains(events, e => e is UnifiedAgentEvent.ToolCallCompleted { Output: "tool-done", IsError: false });
            Assert.Contains(events, e => e is UnifiedAgentEvent.TextDelta { Delta: var d } && d.Contains("hello", StringComparison.Ordinal));
            Assert.Contains(events, e => e is UnifiedAgentEvent.TurnCompleted { Usage.ContextWindowTokens: 200000 });

            Assert.Equal(SteerDelivery.Accepted, await session.SteerAsync("corr-1", "focus on tests", CancellationToken.None));
            Assert.True(await session.ResolveNativeCompactSupportAsync(CancellationToken.None));
            var compacted = await session.CompactAsync(CancellationToken.None);
            Assert.Contains("Compacted", compacted.Summary ?? string.Empty, StringComparison.Ordinal);
            Assert.Equal(200000, compacted.Usage?.ContextWindowTokens);
        }

        var logLines = await File.ReadAllLinesAsync(_logPath);
        foreach (var rt in new[] { "codex", "claude", "opencode", "antigravity" })
        {
            Assert.Contains(logLines, l => l.Contains($"\"runtime\":\"{rt}\"", StringComparison.Ordinal));
        }
        Assert.Contains(logLines, l => l.Contains("\"method\":\"session/compact\"", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("grok")]
    [InlineData("oar:dsh")]
    public async Task DshDiscoveryPreservesExistingConfiguredProviders(string configuredProvider)
    {
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions
        {
            BridgeScriptPath = _mockBridgePath,
            ProviderOverrides = new Dictionary<string, ProviderCommandOverride>
            {
                [configuredProvider] = new("configured-executable")
            }
        });

        var statuses = await runtime.ProbeProvidersAsync(CancellationToken.None);
        var relevantProviders = statuses.Select(s => s.Provider).Where(id => id == configuredProvider || id == "dsh");
        Assert.Equal([configuredProvider, "dsh"], relevantProviders);
    }

    [Fact]
    public async Task OarAgentSessionEnforcesPermissionPolicyTurnSelectionAndCompactionPoisoning()
    {
        var node24 = OarNodeResolver.ResolveNode24Executable(null, null);
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions
        {
            NodeExecutablePath = node24,
            BridgeScriptPath = _mockBridgePath,
            ProviderOverrides = new Dictionary<string, ProviderCommandOverride>(StringComparer.OrdinalIgnoreCase)
            {
                ["codex"] = new("fake-codex", Env: new Dictionary<string, string> { ["MOCK_OAR_LOG"] = _logPath, ["MOCK_SLOW_COMPACT"] = "1" }),
                ["claude"] = new("fake-claude", Env: new Dictionary<string, string> { ["MOCK_OAR_LOG"] = _logPath }),
                ["acp:antigravity"] = new("fake-agy", Env: new Dictionary<string, string> { ["MOCK_OAR_LOG"] = _logPath }),
                ["acp:opencode"] = new("fake-opencode", Env: new Dictionary<string, string> { ["MOCK_OAR_LOG"] = _logPath })
            }
        });

        // 1. Every provider's catalog default mode opens cleanly through OarAgentSession.
        foreach (var provider in new[] { "codex", "claude", "acp:antigravity", "acp:opencode" })
        {
            var defaultMode = ProviderPermissionModes.GetDefaultMode(provider);
            await using var defaultSession = runtime.CreateSession(
                new HarnessLaunchSpec(provider, null, _workspaceDir, null, null, new Dictionary<string, McpServerConfig>(), PermissionMode: defaultMode));
            await defaultSession.InitializeAsync(CancellationToken.None);
            Assert.NotNull(defaultSession.ConfigurationState);
        }

        // 2. Unsupported interactive permission modes are rejected instead of falsely acknowledged.
        var askEx = await Assert.ThrowsAsync<SessionConfigurationException>(async () =>
        {
            await using var rejected = runtime.CreateSession(
                new HarnessLaunchSpec("codex", null, _workspaceDir, null, null, new Dictionary<string, McpServerConfig>(), PermissionMode: "ask"));
            await rejected.InitializeAsync(CancellationToken.None);
        });
        Assert.IsType<SessionConfigurationOutcome.Unsupported>(askEx.Outcome);

        var claudeDefaultEx = await Assert.ThrowsAsync<SessionConfigurationException>(async () =>
        {
            await using var rejected = runtime.CreateSession(
                new HarnessLaunchSpec("claude", null, _workspaceDir, null, null, new Dictionary<string, McpServerConfig>(), PermissionMode: "default"));
            await rejected.InitializeAsync(CancellationToken.None);
        });
        Assert.IsType<SessionConfigurationOutcome.Unsupported>(claudeDefaultEx.Outcome);

        var claudeAutoEx = await Assert.ThrowsAsync<SessionConfigurationException>(async () =>
        {
            await using var rejected = runtime.CreateSession(
                new HarnessLaunchSpec("claude", null, _workspaceDir, null, null, new Dictionary<string, McpServerConfig>(), PermissionMode: "auto"));
            await rejected.InitializeAsync(CancellationToken.None);
        });
        Assert.IsType<SessionConfigurationOutcome.Unsupported>(claudeAutoEx.Outcome);

        // 2b. Missing native resume session maps OAR SessionNotFoundError to ProviderSessionNotFoundException.
        await Assert.ThrowsAsync<ProviderSessionNotFoundException>(async () =>
        {
            await using var rejected = runtime.CreateSession(
                new HarnessLaunchSpec("codex", null, _workspaceDir, "missing-thread-id", null, new Dictionary<string, McpServerConfig>(), PermissionMode: "never"));
            await rejected.InitializeAsync(CancellationToken.None);
        });

        // 3. Claude supported modes propagate --permission-mode or bypassPermissions accurately.
        foreach (var claudeMode in new[] { "dontAsk", "acceptEdits", "plan", "bypassPermissions" })
        {
            await using var claudeSession = runtime.CreateSession(
                new HarnessLaunchSpec("claude", null, _workspaceDir, null, null, new Dictionary<string, McpServerConfig>(), PermissionMode: claudeMode));
            await claudeSession.InitializeAsync(CancellationToken.None);
            Assert.Equal(claudeMode, claudeSession.ConfigurationState?.Selection.Permission.ValueOrNull);
        }

        // 4. Codex "never" propagates OAR_CODEX_SANDBOX=workspace-write, rejects mismatched per-turn model/effort,
        //    tracks mid-turn model_changed, and poisons on canceled compact while still returning RequiresReopen to ConfigureAsync.
        await using var session = runtime.CreateSession(
            new HarnessLaunchSpec("codex", "gpt-5.4", _workspaceDir, null, null, new Dictionary<string, McpServerConfig>(), ReasoningEffort: "high", PermissionMode: "never"));
        await session.InitializeAsync(CancellationToken.None);

        var modelMismatchEvents = new List<UnifiedAgentEvent>();
        await foreach (var evt in session.StreamTurnAsync(new TurnInput("hi", "c-1", Model: "other-model"), CancellationToken.None))
            modelMismatchEvents.Add(evt);
        var modelErr = Assert.Single(modelMismatchEvents.OfType<UnifiedAgentEvent.TurnError>());
        Assert.True(modelErr.BeforePrompt);
        Assert.Equal("OAR_TURN_MODEL_MISMATCH", modelErr.Code);

        var effortMismatchEvents = new List<UnifiedAgentEvent>();
        await foreach (var evt in session.StreamTurnAsync(new TurnInput("hi", "c-1b", ReasoningEffort: "low"), CancellationToken.None))
            effortMismatchEvents.Add(evt);
        var effortErr = Assert.Single(effortMismatchEvents.OfType<UnifiedAgentEvent.TurnError>());
        Assert.True(effortErr.BeforePrompt);
        Assert.Equal("OAR_TURN_EFFORT_MISMATCH", effortErr.Code);

        // Mid-turn model_changed bumps ContextUsageRevision on TurnCompleted and causes ConfigureAsync to require reopen.
        var initialRev = session.ContextUsageRevision!.Value;
        var driftEvents = new List<UnifiedAgentEvent>();
        await foreach (var evt in session.StreamTurnAsync(new TurnInput("trigger-model-change", "c-drift"), CancellationToken.None))
            driftEvents.Add(evt);
        var completedDrift = Assert.Single(driftEvents.OfType<UnifiedAgentEvent.TurnCompleted>());
        Assert.Equal("gpt-5.4-drifted", session.ConfigurationState?.NativeModel);
        Assert.True(completedDrift.ContextUsageRevision > initialRev);
        Assert.IsType<SessionConfigurationOutcome.RequiresReopen>(
            await session.ConfigureAsync(SessionConfiguration.FromLaunch(
                new HarnessLaunchSpec("codex", "gpt-5.4", _workspaceDir, null, null, new Dictionary<string, McpServerConfig>(), ReasoningEffort: "high", PermissionMode: "never")),
                CancellationToken.None));

        // 5. Canceled compaction disposes/poisons the session so StreamTurnAsync throws ObjectDisposedException,
        //    while ConfigureAsync returns RequiresReopen so TrackActor can reopen transparently on the next turn.
        using var cancelCompact = new CancellationTokenSource(TimeSpan.FromMilliseconds(50));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => session.CompactAsync(cancelCompact.Token));
        Assert.IsType<SessionConfigurationOutcome.RequiresReopen>(
            await session.ConfigureAsync(SessionConfiguration.FromLaunch(
                new HarnessLaunchSpec("codex", "gpt-5.4", _workspaceDir, null, null, new Dictionary<string, McpServerConfig>(), ReasoningEffort: "high", PermissionMode: "never")),
                CancellationToken.None));
        await Assert.ThrowsAsync<ObjectDisposedException>(async () =>
        {
            await foreach (var _ in session.StreamTurnAsync(new TurnInput("after-cancel", "c-2"), CancellationToken.None)) { }
        });

        var logLines = await File.ReadAllLinesAsync(_logPath);
        Assert.Contains(logLines, l => l.Contains("\"OAR_CODEX_SANDBOX\":\"workspace-write\"", StringComparison.Ordinal));
        Assert.Contains(logLines, l => l.Contains("\"--permission-mode\",\"dontAsk\"", StringComparison.Ordinal));
        Assert.Contains(logLines, l => l.Contains("\"--permission-mode\",\"acceptEdits\"", StringComparison.Ordinal));
        Assert.Contains(logLines, l => l.Contains("\"--permission-mode\",\"plan\"", StringComparison.Ordinal));
    }

    [Fact]
    public async Task WorkspaceLoginEnvironmentReachesOnlyTheAgentInItsActualDirectory()
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS()) return;
        var terminalBridge = Environment.GetEnvironmentVariable("PERGA_TERM_BRIDGE_BIN");
        var zsh = AgentRuntime.FindExecutableOnPath("zsh", null);
        var direnv = AgentRuntime.FindExecutableOnPath("direnv", null);
        var bridgeScript = FindBuiltBridge();
        if (terminalBridge is null || zsh is null || direnv is null || bridgeScript is null) return;

        var home = Directory.CreateDirectory(Path.Combine(_tempDir, "home")).FullName;
        var original = Directory.CreateDirectory(Path.Combine(_tempDir, "original")).FullName;
        var providerBin = Directory.CreateDirectory(Path.Combine(home, "profile-bin")).FullName;
        var discoveryOnly = Directory.CreateDirectory(Path.Combine(home, ".local", "bin")).FullName;
        File.CreateSymbolicLink(Path.Combine(providerBin, "direnv"), direnv);
        await WriteCodexFixtureAsync(providerBin);
        const string badNodeOptions = "--require=/perga-fixture/does-not-exist.cjs";
        await File.WriteAllTextAsync(Path.Combine(home, ".zprofile"), $"export PATH={ShellQuote(providerBin)}:\"$PATH\"\n");
        await File.WriteAllTextAsync(Path.Combine(home, ".zshrc"), """
            print 'shell startup output stays in the PTY'
            eval "$(direnv hook zsh)"
            _perga_test_workspace() {
              export FIRST_PROMPT_VALUE="$(cat workspace-value 2>/dev/null)"
              if [[ "$FIXTURE_ORDINARY_TERM" == 1 ]]; then
                print -rl -- "$FIRST_PROMPT_VALUE" "$DIRENV_VALUE" "$NODE_OPTIONS" "$PATH" > ordinary-terminal-env
              fi
            }
            precmd_functions+=(_perga_test_workspace)
            unset REMOVE_FROM_AGENT
            export PROVIDER_OVERRIDE_SEEN="${TEST_PROVIDER_OVERRIDE-unset}"
            export TEST_PROVIDER_OVERRIDE="shell"
            """);
        foreach (var (directory, value) in new[] { (original, "original"), (_workspaceDir, "isolated") })
        {
            await File.WriteAllTextAsync(Path.Combine(directory, ".envrc"),
                $"export DIRENV_VALUE={value}\nexport NODE_OPTIONS={badNodeOptions}\n");
            await File.WriteAllTextAsync(Path.Combine(directory, "workspace-value"), value + "-hook");
        }

        var baseEnv = new Dictionary<string, string>
        {
            ["HOME"] = home, ["ZDOTDIR"] = home, ["SHELL"] = zsh, ["PATH"] = "/usr/bin:/bin",
            ["REMOVE_FROM_AGENT"] = "before-shell", ["TMPDIR"] = Path.GetTempPath()
        };
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        foreach (var directory in new[] { original, _workspaceDir })
        {
            var allow = new System.Diagnostics.ProcessStartInfo(direnv) { WorkingDirectory = directory };
            allow.ArgumentList.Add("allow");
            Perga.Processes.ChildProcessEnvironment.Apply(allow, baseEnv);
            using var process = System.Diagnostics.Process.Start(allow)!;
            await process.WaitForExitAsync(deadline.Token);
            Assert.Equal(0, process.ExitCode);
        }

        var resolutions = 0;
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions
        {
            BridgeScriptPath = bridgeScript,
            NodeExecutablePath = OarNodeResolver.ResolveNode24Executable(null, null),
            BaseEnvironment = baseEnv,
            SubprocessTransport = new LocalSubprocessTransport(() =>
            {
                Interlocked.Increment(ref resolutions);
                return Task.FromResult<string?>(terminalBridge);
            }),
            ProviderOverrides = new Dictionary<string, ProviderCommandOverride>
            {
                ["codex"] = new("codex", new Dictionary<string, string> { ["TEST_PROVIDER_OVERRIDE"] = "configured" })
            }
        });

        var statuses = await runtime.ProbeProvidersAsync(deadline.Token);
        var codex = Assert.Single(statuses, status => status.Provider == "codex");
        Assert.True(codex.Available, codex.Reason);
        Assert.Equal("codex-cli 90.0.9", codex.Version);
        Assert.Same(statuses, await runtime.ProbeProvidersAsync(deadline.Token));

        foreach (var (directory, value) in new[] { (original, "original"), (_workspaceDir, "isolated") })
        {
            var ordinary = OperatingSystem.IsLinux() && AgentRuntime.FindExecutableOnPath("script", null) is { } script
                ? await ReadOrdinaryTerminalAsync(script, zsh, directory, baseEnv, deadline.Token)
                : null;
            await using var session = runtime.CreateSession(new HarnessLaunchSpec("codex", null, directory, null, null, new Dictionary<string, McpServerConfig>()));
            await session.InitializeAsync(deadline.Token);
            using var env = JsonDocument.Parse(session.NativeThreadId!);
            var launch = env.RootElement;
            Assert.Equal(value + "-hook", launch.GetProperty("hook").GetString());
            Assert.Equal(value, launch.GetProperty("direnv").GetString());
            Assert.Equal(badNodeOptions, launch.GetProperty("nodeOptions").GetString());
            Assert.Equal("unset", launch.GetProperty("removed").GetString());
            Assert.Equal("configured", launch.GetProperty("configured").GetString());
            Assert.Equal("unset", launch.GetProperty("seenByShell").GetString());
            var path = launch.GetProperty("path").GetString()!;
            Assert.StartsWith(providerBin + ":", path, StringComparison.Ordinal);
            Assert.DoesNotContain(discoveryOnly, path, StringComparison.Ordinal);
            if (ordinary is not null)
                Assert.Equal(ordinary, new[] { "hook", "direnv", "nodeOptions", "path" }
                    .Select(key => launch.GetProperty(key).GetString()));
            Assert.Single(await File.ReadAllLinesAsync(Path.Combine(directory, "agent-launches"), deadline.Token));
        }
        Assert.Equal(1, resolutions);
    }

    [Fact]
    public async Task MissingShellCaptureHelperFallsBackToOneAgentLaunch()
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS()) return;
        var bridgeScript = FindBuiltBridge();
        if (bridgeScript is null) return;

        var executable = await WriteCodexFixtureAsync(_tempDir);
        await using var runtime = new AgentRuntime(new AgentRuntimeOptions
        {
            BridgeScriptPath = bridgeScript,
            NodeExecutablePath = OarNodeResolver.ResolveNode24Executable(null, null),
            BaseEnvironment = new Dictionary<string, string>
            {
                ["HOME"] = _tempDir, ["PATH"] = "/usr/bin:/bin", ["REMOVE_FROM_AGENT"] = "baseline"
            },
            SubprocessTransport = new LocalSubprocessTransport(() => Task.FromResult<string?>(Path.Combine(_tempDir, "absent"))),
            ProviderOverrides = new Dictionary<string, ProviderCommandOverride> { ["codex"] = new(executable) }
        });
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        await using var session = runtime.CreateSession(new HarnessLaunchSpec("codex", null, _workspaceDir, null, null, new Dictionary<string, McpServerConfig>()));
        await session.InitializeAsync(deadline.Token);
        using var env = JsonDocument.Parse(session.NativeThreadId!);
        Assert.Equal("baseline", env.RootElement.GetProperty("removed").GetString());
        Assert.Single(await File.ReadAllLinesAsync(Path.Combine(_workspaceDir, "agent-launches"), deadline.Token));
    }

    private static async Task<string[]> ReadOrdinaryTerminalAsync(
        string script, string zsh, string cwd, IReadOnlyDictionary<string, string> baseEnv, CancellationToken ct)
    {
        var start = new System.Diagnostics.ProcessStartInfo(script)
        {
            WorkingDirectory = cwd, RedirectStandardInput = true, RedirectStandardOutput = true
        };
        foreach (var argument in new[] { "-qec", "exec " + ShellQuote(zsh) + " -i -l", "/dev/null" })
            start.ArgumentList.Add(argument);
        Perga.Processes.ChildProcessEnvironment.Apply(start, baseEnv);
        start.Environment["FIXTURE_ORDINARY_TERM"] = "1";
        using var terminal = System.Diagnostics.Process.Start(start)!;
        var output = terminal.StandardOutput.ReadToEndAsync(ct);
        await terminal.StandardInput.WriteLineAsync("exit");
        terminal.StandardInput.Close();
        await terminal.WaitForExitAsync(ct);
        Assert.True(terminal.ExitCode == 0, await output);
        return await File.ReadAllLinesAsync(Path.Combine(cwd, "ordinary-terminal-env"), ct);
    }

    private static string? FindBuiltBridge()
    {
        for (var directory = new DirectoryInfo(AppContext.BaseDirectory); directory is not null; directory = directory.Parent)
        {
            var script = Path.Combine(directory.FullName, "tools", "perga-oar-bridge", "dist", "perga-oar-bridge.mjs");
            if (File.Exists(script)) return script;
        }
        return null;
    }

    [System.Runtime.Versioning.UnsupportedOSPlatform("windows")]
    private async Task<string> WriteCodexFixtureAsync(string directory)
    {
        var stub = Path.Combine(_tempDir, "provider.mjs");
        await File.WriteAllTextAsync(stub, """
            import {appendFileSync} from "node:fs";
            import {createInterface} from "node:readline";
            for await (const line of createInterface({input: process.stdin})) {
              const {id, method} = JSON.parse(line);
              if (id === undefined) continue;
              let result = {};
              if (method === "model/list") result = {data: []};
              if (method === "thread/start") {
                appendFileSync("agent-launches", "launch\n");
                const env = {
                  hook: process.env.FIRST_PROMPT_VALUE,
                  direnv: process.env.DIRENV_VALUE,
                  nodeOptions: process.env.FIXTURE_NODE_OPTIONS,
                  removed: process.env.REMOVE_FROM_AGENT ?? "unset",
                  configured: process.env.TEST_PROVIDER_OVERRIDE,
                  seenByShell: process.env.PROVIDER_OVERRIDE_SEEN,
                  path: process.env.PATH
                };
                result = {thread: {id: JSON.stringify(env)}, model: "fixture-model"};
              }
              console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
            }
            """);
        var executable = Path.Combine(directory, "codex");
        var node = OarNodeResolver.ResolveNode24Executable(null, null);
        await File.WriteAllTextAsync(executable, $$"""
            #!/bin/sh
            if [ "$1" = --version ]; then echo 'codex-cli 90.0.9'; exit 0; fi
            if [ "$1 $2" = 'app-server --help' ]; then echo 'Usage: codex app-server'; exit 0; fi
            export FIXTURE_NODE_OPTIONS="$NODE_OPTIONS"
            unset NODE_OPTIONS
            exec {{ShellQuote(node)}} {{ShellQuote(stub)}}
            """);
        File.SetUnixFileMode(executable, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        return executable;
    }

    private static string ShellQuote(string path) => "'" + path.Replace("'", "'\\''") + "'";

    [Fact]
    public async Task AmbientHostSettingsDoNotReachProviderProbeOrSessionWhileDeveloperEnvPassesThrough()
    {
        var previous = new Dictionary<string, string?>();
        var overrides = new Dictionary<string, string?>
        {
            ["Perga__DataDir"] = _tempDir,
            ["PERGA_DB_PATH"] = Path.Combine(_tempDir, "perga.db"),
            ["ASPNETCORE_Perga__DataDir"] = _tempDir,
            ["DOTNET_Perga__DataDir"] = _tempDir,
            ["DOTNET_ENVIRONMENT"] = "Production",
            ["VIRTUAL_ENV"] = "/simulated/venv",
            ["OAR_TEST_CUSTOM_ENV"] = "custom-ok"
        };
        try
        {
            foreach (var (key, value) in overrides)
            {
                previous[key] = Environment.GetEnvironmentVariable(key);
                Environment.SetEnvironmentVariable(key, value);
            }

            var mockEnvironment = new Dictionary<string, string> { ["MOCK_OAR_LOG"] = _logPath };
            await using var runtime = new AgentRuntime(new AgentRuntimeOptions
            {
                BridgeScriptPath = _mockBridgePath,
                ProviderOverrides = new Dictionary<string, ProviderCommandOverride>
                {
                    ["codex"] = new("fake-codex", mockEnvironment),
                    ["claude"] = new("fake-claude", mockEnvironment)
                }
            });

            var statuses = await runtime.ProbeProvidersAsync(CancellationToken.None);
            Assert.Contains(statuses, status => status.Provider == "codex" && status.Available);
            await using var session = runtime.CreateSession(
                new HarnessLaunchSpec("codex", null, _workspaceDir, null, null, new Dictionary<string, McpServerConfig>()));
            await session.InitializeAsync(CancellationToken.None);

            var calls = new List<(string? Method, string? Runtime)>();
            foreach (var line in await File.ReadAllLinesAsync(_logPath))
            {
                using var log = JsonDocument.Parse(line);
                var method = log.RootElement.GetProperty("method").GetString();
                if (method is not ("probe" or "session/open")) continue;
                var runtimeName = log.RootElement.GetProperty("params").GetProperty("runtime").GetString();
                calls.Add((method, runtimeName));
                Assert.True(log.RootElement.GetProperty("hasDeveloperEnv").GetBoolean());
                Assert.False(log.RootElement.GetProperty("hasHostStorage").GetBoolean(),
                    "The bridge inherited Host-reserved settings.");
            }
            Assert.Contains(("probe", "codex"), calls);
            Assert.Contains(("probe", "claude"), calls);
            Assert.Contains(("session/open", "codex"), calls);
        }
        finally
        {
            foreach (var (key, value) in previous)
                Environment.SetEnvironmentVariable(key, value);
        }
    }

    private const string MockBridgeScript = """
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = process.env.MOCK_OAR_LOG;
const log = (entry) => { if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + '\n'); };
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

let openRuntime = null;
let lastModel = null;
readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const req = JSON.parse(trimmed);
  const hasHostStorage =
    Object.hasOwn(process.env, "Perga__DataDir") ||
    Object.hasOwn(process.env, "PERGA_DB_PATH") ||
    Object.hasOwn(process.env, "ASPNETCORE_Perga__DataDir") ||
    Object.hasOwn(process.env, "DOTNET_Perga__DataDir") ||
    Object.hasOwn(process.env, "DOTNET_ENVIRONMENT");
  const hasDeveloperEnv =
    process.env.VIRTUAL_ENV === "/simulated/venv" &&
    process.env.OAR_TEST_CUSTOM_ENV === "custom-ok";
  log({ method: req.method, params: req.params, hasHostStorage, hasDeveloperEnv });

  if (req.method === 'probe') {
    const rt = req.params.runtime;
    const modelId = {
      codex: 'gpt-5.4',
      claude: 'claude-sonnet-4-6',
      antigravity: 'gemini-4-neon',
      dsh: 'deepseek-official/deepseek-v4-pro',
    }[rt] ?? 'opencode/default';
    send({ jsonrpc: '2.0', id: req.id, result: { runtime: rt, available: true, supportsFork: rt === 'codex', version: 'mock-1.0.0', reason: null, supportsNativeSteer: true, supportsManualCompaction: true, models: [{ id: modelId, displayName: modelId, description: '', isDefault: true, defaultEffort: 'high', effortLevels: ['low', 'high'] }] } });
    return;
  }
  if (req.method === 'session/open') {
    if (req.params.resume === 'missing-thread-id') {
      send({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'Thread was not found', data: { errorName: 'SessionNotFoundError' } } });
      return;
    }
    openRuntime = req.params.runtime;
    lastModel = req.params.model ?? null;
    send({ jsonrpc: '2.0', id: req.id, result: { sessionId: `${openRuntime}-sess-1`, model: req.params.model ?? `${openRuntime}-default`, effort: req.params.effort ?? 'high', supportsNativeSteer: true, supportsNativeCompact: openRuntime !== 'antigravity', supportsSessionResume: true, supportsFork: openRuntime === 'codex', contextUsage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, contextWindowTokens: 200000, usedTokens: 0 } } });
    return;
  }
  if (req.method === 'session/prompt') {
    if (req.params.prompt === 'trigger-model-change') {
      send({ jsonrpc: '2.0', method: 'oar/event', params: { kind: 'model_changed', model: 'gpt-5.4-drifted' } });
    }
    send({ jsonrpc: '2.0', method: 'oar/event', params: { kind: 'thinking_delta', delta: 'thinking...' } });
    send({ jsonrpc: '2.0', method: 'oar/event', params: { kind: 'tool_call_started', callId: 'c1', name: 'perga:status', args: { ok: true } } });
    send({ jsonrpc: '2.0', method: 'oar/event', params: { kind: 'tool_call_completed', callId: 'c1', output: 'tool-done', isError: false } });
    send({ jsonrpc: '2.0', method: 'oar/event', params: { kind: 'text_delta', messageId: 'reply-1', phase: 'commentary', delta: `Reply from ${openRuntime}: ${req.params.prompt}` } });
    send({ jsonrpc: '2.0', id: req.id, result: { status: 'completed', forkAnchor: 'next-anchor', usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 10, contextWindowTokens: 200000, usedTokens: 150 } } });
    return;
  }
  if (req.method === 'session/steer') { send({ jsonrpc: '2.0', id: req.id, result: { delivery: 'accepted' } }); return; }
  if (req.method === 'session/abort') { send({ jsonrpc: '2.0', id: req.id, result: { accepted: true } }); return; }
  if (req.method === 'session/compact_support') { send({ jsonrpc: '2.0', id: req.id, result: { supported: true, mode: openRuntime === 'antigravity' ? 'slash_command' : 'native' } }); return; }
  if (req.method === 'session/compact') {
    if (process.env.MOCK_SLOW_COMPACT === '1') {
      setTimeout(() => send({ jsonrpc: '2.0', id: req.id, result: { completed: true, mode: 'native', summary: 'Late', usage: null } }), 5000);
      return;
    }
    send({ jsonrpc: '2.0', id: req.id, result: { completed: true, mode: openRuntime === 'antigravity' ? 'slash_command' : 'native', summary: `Compacted (${openRuntime})`, usage: { inputTokens: 20, outputTokens: 10, cachedInputTokens: 0, contextWindowTokens: 200000, usedTokens: 30 } } }); return;
  }
  if (req.method === 'session/close') { send({ jsonrpc: '2.0', id: req.id, result: { closed: true } }); return; }
  send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'unknown method' } });
});
""";
}

[CollectionDefinition("OAR process environment", DisableParallelization = true)]
public sealed class OarProcessEnvironmentCollection;

using Dapper;
using Microsoft.Data.Sqlite;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Perga.Host.IntegrationTests.Fixtures;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel;
using Perga.Kernel.Ports;
using Perga.Kernel.Events;
using Microsoft.Extensions.DependencyInjection;
using System.Runtime.CompilerServices;

namespace Perga.Host.IntegrationTests;

public sealed class SessionRecoveryTests
{
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task StartupStopAllowsNextSendOrReturnsDedicatedRecoveryErrorUntilShutdownRetry(bool confirmed)
    {
        await using var host = new PergaHostTestCluster();
        var (track, id) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        host.AgentRuntime.ShutdownConfirmed = confirmed;
        host.AgentRuntime.BeforeOpenAsync = async (_, ct) =>
        {
            entered.TrySetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, ct);
        };
        var accepted = await kernel.SendSessionMessageAsync(id, new(Content: "cancel startup", RequestKey: "cancel-startup"),
            new InteropPrincipal.Human(), default);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        using var stopped = await host.AuthenticatedClient.PostAsJsonAsync($"/api/v1/sessions/{id}/control", new { action = "stop", turnId = accepted.TurnId });
        stopped.EnsureSuccessStatusCode();
        await kernel.WaitForTrackIdleAsync(track).WaitAsync(TimeSpan.FromSeconds(5));
        var page = await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default);
        Assert.Equal("interrupted", page.LastTurn!.Status);
        if (!confirmed)
        {
            Assert.Equal("shutdown_unconfirmed", page.UnknownDetail!.Reason);
            using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/sessions/{id}/messages")
            { Content = JsonContent.Create(new { content = "blocked" }) };
            request.Headers.Add("Idempotency-Key", "blocked");
            using var refused = await host.AuthenticatedClient.SendAsync(request);
            Assert.Equal(HttpStatusCode.Conflict, refused.StatusCode);
            using var error = JsonDocument.Parse(await refused.Content.ReadAsStringAsync());
            Assert.Equal("session_recovery_required", error.RootElement.GetProperty("code").GetString());
            var store = host.Services.GetRequiredService<ITrackStore>();
            Assert.Equal("shutdown_unconfirmed", (await store.LoadTrackAggregateAsync(track, default))!.Sessions.Single().UnknownReason);
            host.AgentRuntime.ShutdownConfirmed = true;
            using var reset = await host.AuthenticatedClient.PostAsJsonAsync($"/api/v1/sessions/{id}/control", new { action = "reset_context" });
            reset.EnsureSuccessStatusCode();
        }
        else Assert.Equal("idle", page.State);
        host.AgentRuntime.BeforeOpenAsync = null;
        await kernel.SendSessionMessageAsync(id, new(Content: "next", RequestKey: "next"), new InteropPrincipal.Human(), default);
        await kernel.WaitForTrackIdleAsync(track);
        Assert.Equal("completed", (await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default)).LastTurn!.Status);
    }

    [Fact]
    public async Task FailedCompactItemWriteRetiresUndoAcrossRestart()
    {
        var directory = Directory.CreateTempSubdirectory("perga-compact-");
        try
        {
            var human = new InteropPrincipal.Human();
            string id;
            await using (var host = new PergaHostTestCluster(directory.FullName))
            {
                host.AgentRuntime.SupportsFork = true;
                var (track, sessionId) = await host.CreateTrackAsync();
                id = sessionId;
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                foreach (var text in new[] { "first", "second" })
                {
                    await kernel.SendSessionMessageAsync(id, new(Content: text, RequestKey: text), human, default);
                    await kernel.WaitForTrackIdleAsync(track);
                }
                Assert.All((await kernel.GetSessionItemsAsync(id, new(), human, default)).Turns!, t => Assert.True(t.HasForkAnchor));
                host.AgentRuntime.CompactHandler = _ => Task.FromResult(new NativeCompactResult());
                await using var db = new SqliteConnection($"Data Source={Path.Combine(host.DataDir, "perga.db")};Pooling=False");
                await db.OpenAsync();
                await db.ExecuteAsync("""
                    CREATE TRIGGER fail_compact BEFORE INSERT ON session_items
                    BEGIN SELECT RAISE(ABORT, 'compact write failed'); END;
                    """);
                var error = await Assert.ThrowsAsync<SqliteException>(() => kernel.ControlSessionAsync(id, new("compact"), human, default));
                Assert.Contains("compact write failed", error.Message);
                await db.ExecuteAsync("DROP TRIGGER fail_compact");
                await AssertRetiredAsync(kernel);
            }
            await using var reopened = new PergaHostTestCluster(directory.FullName);
            reopened.AgentRuntime.SupportsFork = true;
            await AssertRetiredAsync(reopened.Services.GetRequiredService<IPergaKernel>());

            async Task AssertRetiredAsync(IPergaKernel kernel)
            {
                var page = await kernel.GetSessionItemsAsync(id, new(), human, default);
                Assert.Equal("idle", page.State);
                Assert.True(page.Capabilities!.SupportsRollback);
                Assert.Equal((2, false), (page.Capabilities.RollbackFloorTurnIndex, page.Capabilities.RollbackStartsEmpty));
                Assert.Equal(2, page.Turns!.Count);
                Assert.All(page.Turns, t => Assert.False(t.HasForkAnchor));
                foreach (var action in new[] { "reset_context", "rollback" })
                    Assert.Equal(KernelErrorCode.PreconditionFailed, (await Assert.ThrowsAsync<KernelException>(() =>
                        kernel.ControlSessionAsync(id, new(action, page.Turns[0].Id, page.Session.Epoch), human, default))).Code);
            }
        }
        finally { directory.Delete(true); }
    }

    [Fact]
    public async Task RollbackThroughHttpKeepsOpaqueAnchorsPrivateAndCanRetryAfterCommitFailure()
    {
        await using var host = new PergaHostTestCluster();
        host.AgentRuntime.SupportsFork = true;
        host.AgentRuntime.SetTurnHandler((_, input, _) => Stream(input));
        static async IAsyncEnumerable<UnifiedAgentEvent> Stream(TurnInput input)
        {
            yield return new UnifiedAgentEvent.ThreadBound("thr-1");
            yield return new UnifiedAgentEvent.TurnAccepted(input.CorrelationId);
            yield return new UnifiedAgentEvent.ContextUsageUpdated(new TokenUsage(10, 0, 0, 1000));
            await Task.Yield();
            yield return new UnifiedAgentEvent.TurnCompleted(null, ForkAnchor: $"opaque-{input.CorrelationId}");
        }
        var (track, id) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var path = $"/api/v1/sessions/{id}";
        foreach (var prompt in new[] { "first", "second" })
        {
            await kernel.SendSessionMessageAsync(id, new(Content: prompt, RequestKey: prompt), new InteropPrincipal.Human(), default);
            await kernel.WaitForTrackIdleAsync(track);
        }
        using var before = await host.AuthenticatedClient.GetFromJsonAsync<JsonDocument>(path + "/items");
        var root = before!.RootElement;
        Assert.True(root.GetProperty("capabilities").GetProperty("supportsRollback").GetBoolean());
        var target = root.GetProperty("turns")[0];
        var events = await host.Services.GetRequiredService<ITrackStore>().ListEventsSinceAsync(0, track);
        var completed = events.First(e => e.Kind == KernelEventKinds.TurnCompleted).Payload;
        Assert.True(completed.GetProperty("hasForkAnchor").GetBoolean());
        Assert.Equal(JsonValueKind.Null, completed.GetProperty("supersededByEpoch").ValueKind);
        Assert.Equal(root.GetProperty("items")[0].GetProperty("id").GetInt64(), target.GetProperty("userItemId").GetInt64());
        Assert.True(target.GetProperty("hasForkAnchor").GetBoolean());
        Assert.Equal(JsonValueKind.Null, target.GetProperty("supersededByEpoch").ValueKind);
        Assert.Equal("thr-1", root.GetProperty("session").GetProperty("nativeThreadId").GetString());
        Assert.False(target.TryGetProperty("forkAnchor", out _));
        Assert.DoesNotContain("opaque-", root.GetRawText());
        var epoch = root.GetProperty("session").GetProperty("epoch").GetInt32();
        var original = root.GetProperty("session").GetProperty("nativeThreadId").GetString();
        var request = new { action = "rollback", turnId = target.GetProperty("id").GetString(), expectedEpoch = epoch };
        await using var db = new SqliteConnection($"Data Source={Path.Combine(host.DataDir, "perga.db")};Pooling=False");
        await db.OpenAsync();
        await db.ExecuteAsync("CREATE TRIGGER reject_update BEFORE INSERT ON events WHEN NEW.kind = 'session.updated' BEGIN SELECT RAISE(ABORT, 'failure'); END;");
        using var failed = await host.AuthenticatedClient.PostAsJsonAsync(path + "/control", request);
        Assert.Equal(HttpStatusCode.Conflict, failed.StatusCode);
        var fork = host.AgentRuntime.OpenedSessions.Last();
        Assert.Equal(original, fork.Spec.ResumeNativeThreadId);
        Assert.StartsWith("opaque-", fork.Spec.ForkThroughAnchor);
        Assert.Contains(fork.NativeThreadId, host.AgentRuntime.DisposedSessions);
        var unchanged = await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default);
        Assert.Equal((original, epoch, "idle"), (unchanged.Session.NativeThreadId, unchanged.Session.Epoch, unchanged.State));
        Assert.All(unchanged.Turns!, turn => Assert.Null(turn.SupersededByEpoch));
        await db.ExecuteAsync("DROP TRIGGER reject_update;");
        using var retry = await host.AuthenticatedClient.PostAsJsonAsync(path + "/control", request);
        retry.EnsureSuccessStatusCode();
        var after = await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default);
        Assert.Equal(epoch + 1, after.Session.Epoch);
        Assert.Equal(host.AgentRuntime.OpenedSessions.Last().NativeThreadId, after.Session.NativeThreadId);
        Assert.Null(after.Turns![0].SupersededByEpoch);
        Assert.Equal(epoch + 1, after.Turns[1].SupersededByEpoch);
        Assert.False(after.Turns[1].HasForkAnchor);
        Assert.DoesNotContain(after.Items, i => i.Kind == "epoch_boundary");
        using var stale = await host.AuthenticatedClient.PostAsJsonAsync(path + "/control", request);
        Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        Assert.Equal(2, host.AgentRuntime.ExecutedTurns.Count);
    }

    [Fact]
    public async Task RestartResumesCommittedForkAndResetRetiresRemainingAnchors()
    {
        var directory = Directory.CreateTempSubdirectory("perga-rollback-");
        try
        {
            string track, id;
            AgentSessionDto fork;
            var human = new InteropPrincipal.Human();
            await using (var host = new PergaHostTestCluster(directory.FullName))
            {
                host.AgentRuntime.SupportsFork = true;
                (track, id) = await host.CreateTrackAsync();
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                await kernel.SendSessionMessageAsync(id, new(Content: "original", RequestKey: "original"), human, default);
                await kernel.WaitForTrackIdleAsync(track);
                var page = await kernel.GetSessionItemsAsync(id, new(), human, default);
                await kernel.SendSessionMessageAsync(id, new(Content: "discard", RequestKey: "discard"), human, default);
                await kernel.WaitForTrackIdleAsync(track);
                fork = await kernel.ControlSessionAsync(id, new("rollback", page.LastTurn!.Id, page.Session.Epoch), human, default);
            }
            await using var reopened = new PergaHostTestCluster(directory.FullName);
            reopened.AgentRuntime.SupportsFork = true;
            var next = reopened.Services.GetRequiredService<IPergaKernel>();
            await next.SendSessionMessageAsync(id, new(Content: "continue", RequestKey: "continue"), human, default);
            await next.WaitForTrackIdleAsync(track);
            var launch = Assert.Single(reopened.AgentRuntime.OpenedSessions).Spec;
            Assert.Equal(fork.NativeThreadId, launch.ResumeNativeThreadId);
            Assert.Null(launch.ForkThroughAnchor);
            var reset = await next.ControlSessionAsync(id, new("reset_context", ExpectedEpoch: fork.Epoch), human, default);
            Assert.Null(reset.NativeThreadId);
            var history = await next.GetSessionItemsAsync(id, new(), human, default);
            Assert.Equal(new int?[] { null, fork.Epoch, null }, history.Turns!.Select(t => t.SupersededByEpoch));
            Assert.All(history.Turns!, turn => Assert.False(turn.HasForkAnchor));
            Assert.Equal(3, history.Capabilities!.RollbackFloorTurnIndex);
            await next.SendSessionMessageAsync(id, new(Content: "fresh", RequestKey: "fresh"), human, default);
            await next.WaitForTrackIdleAsync(track);
            var fresh = (await next.GetSessionItemsAsync(id, new(), human, default)).LastTurn!;
            var undo = await next.ControlSessionAsync(id, new("reset_context", fresh.Id, reset.Epoch), human, default);
            var after = await next.GetSessionItemsAsync(id, new(), human, default);
            Assert.Equal(new int?[] { null, fork.Epoch, null, undo.Epoch }, after.Turns!.Select(t => t.SupersededByEpoch));
            Assert.All(after.Turns!, t => Assert.False(t.HasForkAnchor));
            Assert.Equal(reset.Epoch + 1, undo.Epoch);
            var boundary = Assert.Single(after.Items, i => i.Kind == "epoch_boundary").Payload;
            Assert.Equal("reset_context", boundary.GetProperty("reason").GetString());
            Assert.Equal(reset.Epoch, boundary.GetProperty("epoch").GetInt32());
        }
        finally { directory.Delete(true); }
    }

    [Fact]
    public async Task IdleSessionCanResetContextAndRetainsBoundary()
    {
        await using var host = new PergaHostTestCluster();
        var (_, id) = await host.CreateTrackAsync();
        var path = $"/api/v1/sessions/{id}";
        using var before = await host.AuthenticatedClient.GetFromJsonAsync<JsonDocument>(path + "/items");
        Assert.Equal("idle", before!.RootElement.GetProperty("state").GetString());
        using var reset = await host.AuthenticatedClient.PostAsJsonAsync(path + "/control", new { action = "reset_context" });
        Assert.Equal(HttpStatusCode.OK, reset.StatusCode);
        using var after = await host.AuthenticatedClient.GetFromJsonAsync<JsonDocument>(path + "/items");
        Assert.Equal("idle", after!.RootElement.GetProperty("state").GetString());
        Assert.Equal(before.RootElement.GetProperty("session").GetProperty("epoch").GetInt32() + 1,
            after.RootElement.GetProperty("session").GetProperty("epoch").GetInt32());
        Assert.Contains(after.RootElement.GetProperty("items").EnumerateArray(), i => i.GetProperty("kind").GetString() == "epoch_boundary");
    }

    [Fact]
    public async Task MissingAndInvalidNativeIdsPersistReconnectInvalidationAcrossRestart()
    {
        var dir = Directory.CreateTempSubdirectory("perga-recover-");
        try
        {
            string id;
            await using (var host = new PergaHostTestCluster(dir.FullName))
            {
                var (track, session) = await host.CreateTrackAsync();
                id = session;
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                host.AgentRuntime.SetTurnHandler(Unknown);
                await kernel.SendSessionMessageAsync(id, new(Content: "unknown", RequestKey: "unknown"), new InteropPrincipal.Human(), default);
                await kernel.WaitForTrackIdleAsync(track);
                host.AgentRuntime.OpenError = _ => new ProviderSessionNotFoundException("Original thread not found");
                using var fail = await host.AuthenticatedClient.PostAsJsonAsync($"/api/v1/sessions/{id}/control", new { action = "reconnect" });
                Assert.Equal(HttpStatusCode.Conflict, fail.StatusCode);
                var page = await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default);
                Assert.False(page.UnknownDetail?.CanReconnect);
                Assert.Equal("Original thread not found", page.UnknownDetail?.LastError);
            }
            await using (var host = new PergaHostTestCluster(dir.FullName))
            {
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var page = await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default);
                Assert.Equal("unknown", page.State);
                Assert.False(page.UnknownDetail?.CanReconnect);
                Assert.Equal("Original thread not found", page.UnknownDetail?.LastError);
            }
            // Simulate a missing binding on disk. Same-epoch session updates preserve an existing ID.
            await using (var db = new SqliteConnection($"Data Source={Path.Combine(dir.FullName, "perga.db")};Pooling=False"))
            {
                await db.OpenAsync();
                Assert.Equal(1, await db.ExecuteAsync(
                    "UPDATE agent_sessions SET native_thread_id = NULL, reconnect_invalidated = 0 WHERE id = @Id;", new { Id = id }));
            }
            await using (var host = new PergaHostTestCluster(dir.FullName))
            {
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                Assert.False((await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default)).UnknownDetail?.CanReconnect);
                using var fail = await host.AuthenticatedClient.PostAsJsonAsync($"/api/v1/sessions/{id}/control", new { action = "reconnect" });
                Assert.Equal(HttpStatusCode.Conflict, fail.StatusCode);
                Assert.True((await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default)).Session.ReconnectInvalidated);
                using var reset = await host.AuthenticatedClient.PostAsJsonAsync($"/api/v1/sessions/{id}/control", new { action = "reset_context" });
                reset.EnsureSuccessStatusCode();
                Assert.Equal("idle", (await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default)).State);
            }
        }
        finally { dir.Delete(true); }
    }

    [Fact]
    public async Task ResetDoesNotClearIdentityUntilSubprocessShutdownIsConfirmed()
    {
        await using var host = new PergaHostTestCluster();
        var (track, id) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        host.AgentRuntime.SetTurnHandler(Unknown);
        await kernel.SendSessionMessageAsync(id, new(Content: "unknown", RequestKey: "unknown"), new InteropPrincipal.Human(), default);
        await kernel.WaitForTrackIdleAsync(track);
        var before = await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default);
        host.AgentRuntime.ShutdownConfirmed = false;
        using var failed = await host.AuthenticatedClient.PostAsJsonAsync($"/api/v1/sessions/{id}/control", new { action = "reset_context" });
        Assert.Equal(HttpStatusCode.Conflict, failed.StatusCode);
        var after = await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default);
        Assert.Equal("unknown", after.State);
        Assert.Equal(before.Session.Epoch, after.Session.Epoch);
        Assert.Equal(before.Session.NativeThreadId, after.Session.NativeThreadId);
        Assert.DoesNotContain(after.Items, item => item.Kind == "epoch_boundary");
        host.AgentRuntime.ShutdownConfirmed = true;
        using var retry = await host.AuthenticatedClient.PostAsJsonAsync($"/api/v1/sessions/{id}/control", new { action = "reset_context" });
        retry.EnsureSuccessStatusCode();
        Assert.Null((await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default)).Session.NativeThreadId);
    }

    [Fact]
    public async Task StopTimeoutSettlesUnknownAndPublishesStoppingAndUnknown()
    {
        await using var host = new PergaHostTestCluster(configureHostOptions: options =>
        {
            options.ProviderCancelDispatchGrace = TimeSpan.FromMilliseconds(100);
            options.ProviderTerminalStopGrace = TimeSpan.FromMilliseconds(100);
        });
        var (track, id) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        host.AgentRuntime.RequiresTerminalStop = true;
        host.AgentRuntime.CancelHandler = _ => Task.CompletedTask;
        host.AgentRuntime.SetTurnHandler(Stream);
        async IAsyncEnumerable<UnifiedAgentEvent> Stream(HarnessLaunchSpec spec, TurnInput input,
            [EnumeratorCancellation] CancellationToken ct)
        {
            yield return new UnifiedAgentEvent.TextDelta("running");
            started.TrySetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, ct);
        }
        await kernel.SendSessionMessageAsync(id, new(Content: "running", RequestKey: "running"), new InteropPrincipal.Human(), default);
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await Assert.ThrowsAsync<KernelException>(async () => await kernel.ControlSessionAsync(id, new("stop", TurnId: (await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default)).ActiveTurn!.Id), new InteropPrincipal.Human(), default));
        await kernel.WaitForTrackIdleAsync(track).WaitAsync(TimeSpan.FromSeconds(5));
        var page = await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default);
        Assert.Equal("unknown", page.State);
        Assert.Equal("unknown", page.LastTurn?.Status);
        Assert.Equal("stop_timeout", page.UnknownDetail?.Reason);
        var events = await host.Services.GetRequiredService<ITrackStore>().ListEventsSinceAsync(0, track);
        var states = events.Where(e => e.Kind == KernelEventKinds.SessionUpdated && e.Payload.TryGetProperty("id", out var session) && session.GetString() == id)
            .Select(e => e.Payload.GetProperty("status").GetString()).ToArray();
        Assert.Contains("stopping", states);
        Assert.Equal("unknown", states.Last());
    }

    [Fact]
    public async Task ResetTransactionFailureKeepsEpochAndUnresolvedInputForRetry()
    {
        await using var host = new PergaHostTestCluster();
        var (track, id) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        host.AgentRuntime.SetTurnHandler(Unknown);
        var accepted = await kernel.SendSessionMessageAsync(id, new(Content: "unknown", RequestKey: "unknown"), new InteropPrincipal.Human(), default);
        await kernel.WaitForTrackIdleAsync(track);
        var before = await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default);
        var oldMcp = Assert.IsType<McpServerConfig.HttpMcpServer>(host.AgentRuntime.OpenedSessions.Last().Spec.McpServers["perga"]);
        await using var db = new SqliteConnection($"Data Source={Path.Combine(host.DataDir, "perga.db")};Pooling=False");
        await db.OpenAsync();
        await db.ExecuteAsync("CREATE TRIGGER reject_boundary BEFORE INSERT ON session_items WHEN NEW.kind = 'epoch_boundary' BEGIN SELECT RAISE(ABORT, 'injected boundary failure'); END;");
        using var failed = await host.AuthenticatedClient.PostAsJsonAsync($"/api/v1/sessions/{id}/control", new { action = "reset_context" });
        Assert.Equal(HttpStatusCode.Conflict, failed.StatusCode);
        var after = await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default);
        Assert.Equal("unknown", after.State);
        Assert.Equal(before.Session.Epoch, after.Session.Epoch);
        Assert.Equal(before.Session.NativeThreadId, after.Session.NativeThreadId);
        Assert.Null(((await host.Services.GetRequiredService<ITrackStore>().SessionInputs.FindByIdAsync(id, accepted.MessageId, default))!.Receipt).ResolvedAtMs);
        Assert.DoesNotContain(after.Items, item => item.Kind == "epoch_boundary");
        Assert.Null(kernel.McpSessionBridge.ResolveToken(oldMcp.Headers["Authorization"]["Bearer ".Length..]));
        await db.ExecuteAsync("DROP TRIGGER reject_boundary;");
        using var retry = await host.AuthenticatedClient.PostAsJsonAsync($"/api/v1/sessions/{id}/control", new { action = "reset_context" });
        retry.EnsureSuccessStatusCode();
        var restored = await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default);
        Assert.Equal(before.Session.Epoch + 1, restored.Session.Epoch);
        Assert.Single(restored.Items, item => item.Kind == "epoch_boundary");
        Assert.NotNull(((await host.Services.GetRequiredService<ITrackStore>().SessionInputs.FindByIdAsync(id, accepted.MessageId, default))!.Receipt).ResolvedAtMs);
    }

    [Fact]
    public async Task NativeCompactionPublishesBothStatesAndCompletedLastTurnSurvivesIdle()
    {
        await using var host = new PergaHostTestCluster();
        var (track, id) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finish = new TaskCompletionSource<NativeCompactResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        host.AgentRuntime.CompactHandler = ct => { entered.TrySetResult(); return finish.Task.WaitAsync(ct); };
        var compact = kernel.ControlSessionAsync(id, new("compact"), new InteropPrincipal.Human(), default);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal("compacting", (await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default)).State);
        finish.TrySetResult(new());
        await compact;
        var page = await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default);
        Assert.Equal("idle", page.State);
        Assert.Equal("completed", page.LastTurn?.Status);
        Assert.Null(page.ActiveTurn);
        var events = await host.Services.GetRequiredService<ITrackStore>().ListEventsSinceAsync(0, track);
        var states = events.Where(e => e.Kind == KernelEventKinds.SessionUpdated && e.Payload.TryGetProperty("id", out var session) && session.GetString() == id)
            .Select(e => e.Payload.GetProperty("status").GetString()).ToArray();
        Assert.Contains("compacting", states);
        Assert.Equal("idle", states.Last());
    }

    [Fact]
    public async Task FinishedWorkerCannotResetContextWithoutItsLease()
    {
        var dir = Directory.CreateTempSubdirectory("perga-worker-recover-");
        try
        {
            AgentSessionDto worker;
            await using (var host = new PergaHostTestCluster(dir.FullName))
            {
                var (track, _) = await host.CreateTrackAsync();
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var dispatched = await FlowFixture.StartWorkerAsync(kernel, track, "recover-worker", "Inspect");
                await kernel.WaitForTrackIdleAsync(track);
                worker = Assert.Single(await kernel.ListSessionsAsync(track, new(IncludeArchived: true), new InteropPrincipal.Human(), default), summary => summary.TaskId == dispatched.Task.Id).Session;
                await host.Services.GetRequiredService<ITrackStore>().UpsertSessionAsync(worker with
                    { Status = "unknown", UnknownReason = "host_restarted" }, null, default);
            }
            await using (var host = new PergaHostTestCluster(dir.FullName))
            {
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var page = await kernel.GetSessionItemsAsync(worker.Id, new(), new InteropPrincipal.Human(), default);
                Assert.Equal("unknown", page.State);
                Assert.False(page.UnknownDetail?.CanResetContext);
                Assert.False(page.UnknownDetail?.CanReconnect);
                using var reset = await host.AuthenticatedClient.PostAsJsonAsync($"/api/v1/sessions/{worker.Id}/control", new { action = "reset_context" });
                Assert.Equal(HttpStatusCode.Conflict, reset.StatusCode);
                Assert.Equal(worker.Epoch, (await kernel.GetSessionItemsAsync(worker.Id, new(), new InteropPrincipal.Human(), default)).Session.Epoch);
            }
        }
        finally { dir.Delete(true); }
    }

    private static async IAsyncEnumerable<UnifiedAgentEvent> Unknown(HarnessLaunchSpec spec, TurnInput input,
        [EnumeratorCancellation] CancellationToken ct)
    {
        await Task.Yield();
        ct.ThrowIfCancellationRequested();
        yield return new UnifiedAgentEvent.TextDelta("partial");
        yield return new UnifiedAgentEvent.TurnError("stream_lost", "Disconnected", false);
    }
}

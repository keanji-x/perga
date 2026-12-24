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

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ShutdownKeepsDeliveryEvidenceFromTheInFlightProviderRead(bool acceptedFirst)
    {
        await using var host = new PergaHostTestCluster();
        var (track, id) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var actor = kernel.Actors.GetOrActivate(track);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var ct = deadline.Token;
        var reading = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        async IAsyncEnumerable<UnifiedAgentEvent> Stream(HarnessLaunchSpec spec, TurnInput input,
            [EnumeratorCancellation] CancellationToken token)
        {
            var bound = new UnifiedAgentEvent.ThreadBound("delivered-thread");
            var accepted = new UnifiedAgentEvent.TurnAccepted("accepted-turn");
            yield return acceptedFirst ? accepted : bound;
            reading.TrySetResult();
            // The read in progress returns the other half of the receipt as the actor closes admission.
            await Task.Delay(Timeout.Infinite, token).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            yield return acceptedFirst ? bound : accepted;
        }

        host.AgentRuntime.SetTurnHandler(Stream);
        var receipt = await kernel.SendSessionMessageAsync(id, new("first", "first"), new InteropPrincipal.Human(), ct);
        await reading.Task.WaitAsync(ct);
        await actor.DisposeAsync().AsTask().WaitAsync(ct);
        try { await actor.WaitForBackgroundWorkAsync(ct); }
        catch (ObjectDisposedException) { } // Turn settlement cannot enter the closed mailbox.

        await using var db = new SqliteConnection($"Data Source={Path.Combine(host.DataDir, "perga.db")};Pooling=False");
        var evidence = await db.QuerySingleAsync<(string Delivery, string? Thread, string? Turn)>("""
            SELECT m.delivery, s.native_thread_id, t.provider_turn_ref FROM session_messages m
            JOIN session_turns t ON t.id = m.turn_id JOIN agent_sessions s ON s.id = t.session_id
            WHERE t.id = @TurnId;
            """, new { receipt.TurnId });
        Assert.Equal(("delivered", "delivered-thread", "accepted-turn"), evidence);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task StreamingUsageKeepsDeliveredThreadAndFirstTurnUndoable(bool afterReset)
    {
        await using var host = new PergaHostTestCluster();
        host.AgentRuntime.SupportsFork = true;
        var (track, id) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var store = host.Services.GetRequiredService<ITrackStore>();
        var human = new InteropPrincipal.Human();
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var ct = deadline.Token;
        if (afterReset)
        {
            await kernel.SendSessionMessageAsync(id, new("previous", "previous"), human, ct);
            await kernel.WaitForTrackIdleAsync(track, ct);
            await kernel.ControlSessionAsync(id, new("reset_context"), human, ct);
        }

        var sampled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        async IAsyncEnumerable<UnifiedAgentEvent> Stream(HarnessLaunchSpec spec, TurnInput input,
            [EnumeratorCancellation] CancellationToken token)
        {
            yield return new UnifiedAgentEvent.ThreadBound(host.AgentRuntime.OpenedSessions.Last().NativeThreadId!);
            yield return new UnifiedAgentEvent.TextDelta("reply");
            var usage = new TokenUsage(10, 5, 0, 1000, UsedTokens: 15);
            yield return new UnifiedAgentEvent.ContextUsageUpdated(usage);
            sampled.TrySetResult();
            await release.Task.WaitAsync(token);
            yield return new UnifiedAgentEvent.TurnCompleted(usage, ForkAnchor: $"opaque-{input.CorrelationId}");
        }

        host.AgentRuntime.SetTurnHandler(Stream);
        await kernel.SendSessionMessageAsync(id, new("first", "first"), human, ct);
        try
        {
            await sampled.Task.WaitAsync(ct);
            var thread = Assert.IsType<string>(host.AgentRuntime.OpenedSessions.Last().NativeThreadId);
            var stored = Assert.Single((await store.LoadTrackAggregateAsync(track, ct))!.Sessions);
            Assert.Equal(15, stored.ContextUsage!.UsedTokens);
            Assert.Null((await store.ListSessionTurnsAsync(id, ct)).Last().SupersededByEpoch);
            Assert.Equal(thread, stored.NativeThreadId);
            var events = await store.ListEventsSinceAsync(0, track);
            var update = events.Last(e => e.Kind == KernelEventKinds.SessionUpdated);
            Assert.Equal(thread, update.Payload.GetProperty("nativeThreadId").GetString());
            Assert.Equal(thread, (await kernel.GetSessionItemsAsync(id, new(), human, ct)).Session.NativeThreadId);
        }
        finally { release.TrySetResult(); }

        await kernel.WaitForTrackIdleAsync(track, ct);
        await kernel.SendSessionMessageAsync(id, new("second", "second"), human, ct);
        await kernel.WaitForTrackIdleAsync(track, ct);
        var page = await kernel.GetSessionItemsAsync(id, new(), human, ct);
        var first = page.Turns![^2];
        Assert.Null(first.SupersededByEpoch);
        var fork = await kernel.ControlSessionAsync(id, new("rollback", first.Id, page.Session.Epoch), human, ct);
        var turns = await store.ListSessionTurnsAsync(id, ct);
        Assert.Null(turns[^2].SupersededByEpoch);
        Assert.Equal(fork.Epoch, turns[^1].SupersededByEpoch);
    }

    [Theory]
    [InlineData("text-first")]
    [InlineData("accepted-first")]
    [InlineData("conflict")]
    [InlineData("two-bindings")]
    [InlineData("stop")]
    public async Task DeliveredThreadIsStableBeforeSettlementAndAfterStopOrStreamLoss(string scenario)
    {
        await using var host = new PergaHostTestCluster();
        host.AgentRuntime.SupportsFork = true;
        var (track, id) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var store = host.Services.GetRequiredService<ITrackStore>();
        var human = new InteropPrincipal.Human();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        SessionContextUsage? originalUsage = null;
        string? original = null;
        if (scenario == "conflict")
        {
            await kernel.SendSessionMessageAsync(id, new("previous", "previous"), human, ct);
            await kernel.WaitForTrackIdleAsync(track, ct);
            var session = (await kernel.GetSessionItemsAsync(id, new(), human, ct)).Session;
            original = Assert.IsType<string>(session.NativeThreadId);
            originalUsage = session.ContextUsage;
        }

        var observed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        async IAsyncEnumerable<UnifiedAgentEvent> Stream(HarnessLaunchSpec spec, TurnInput input,
            [EnumeratorCancellation] CancellationToken token)
        {
            if (observed.Task.IsCompleted)
            {
                yield return new UnifiedAgentEvent.TurnCompleted(null);
                yield break;
            }
            var binding = new UnifiedAgentEvent.ThreadBound(scenario == "conflict"
                ? "unrelated-thread" : host.AgentRuntime.OpenedSessions.Last().NativeThreadId!);
            if (scenario is "stop" or "conflict" or "two-bindings") yield return binding;
            yield return scenario == "accepted-first"
                ? new UnifiedAgentEvent.TurnAccepted("accept")
                : new UnifiedAgentEvent.TextDelta("started");
            if (scenario is "text-first" or "accepted-first") yield return binding;
            if (scenario == "two-bindings") yield return new UnifiedAgentEvent.ThreadBound("unrelated-thread");
            var unrelatedUsage = new TokenUsage(50, 25, 0, 1000, UsedTokens: 75);
            if (scenario == "conflict") yield return new UnifiedAgentEvent.ContextUsageUpdated(unrelatedUsage);
            observed.TrySetResult();
            await release.Task.WaitAsync(token).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            if (scenario == "stop") yield return new UnifiedAgentEvent.TurnInterrupted();
            else if (scenario is "conflict" or "two-bindings")
                yield return new UnifiedAgentEvent.TurnCompleted(unrelatedUsage, ForkAnchor: "wrong-thread-anchor");
            else throw new IOException("stream lost");
        }

        host.AgentRuntime.SetTurnHandler(Stream);
        var receipt = await kernel.SendSessionMessageAsync(id, new("next", "next"), human, ct);
        string thread;
        try
        {
            await observed.Task.WaitAsync(ct);
            thread = original ?? Assert.IsType<string>(host.AgentRuntime.OpenedSessions.Last().NativeThreadId);
            var stored = Assert.Single((await store.LoadTrackAggregateAsync(track, ct))!.Sessions);
            Assert.Equal(thread, stored.NativeThreadId);
            Assert.Equal(thread, (await kernel.GetSessionItemsAsync(id, new(), human, ct)).Session.NativeThreadId);
            if (scenario == "conflict") Assert.Equal(originalUsage, stored.ContextUsage);
            if (scenario == "stop")
            {
                var change = await Assert.ThrowsAsync<KernelException>(() =>
                    kernel.UpdateSessionAsync(id, new(Provider: "claude"), human, ct));
                Assert.Equal(KernelErrorCode.PreconditionFailed, change.Code);
                await kernel.ControlSessionAsync(id, new("stop", TurnId: receipt.TurnId), human, ct);
            }
            var events = await store.ListEventsSinceAsync(0, track);
            var last = events.Last(e => e.Kind == KernelEventKinds.SessionUpdated);
            Assert.Equal(thread, last.Payload.GetProperty("nativeThreadId").GetString());
        }
        finally { release.TrySetResult(); }

        await kernel.WaitForTrackIdleAsync(track, ct);
        var page = await kernel.GetSessionItemsAsync(id, new(), human, ct);
        Assert.Equal(thread, page.Session.NativeThreadId);
        Assert.All(page.Turns!, turn => Assert.Null(turn.SupersededByEpoch));
        if (scenario is "conflict" or "two-bindings")
        {
            Assert.Equal(originalUsage, page.Session.ContextUsage);
            if (scenario == "conflict") Assert.True(page.Turns![0].HasForkAnchor);
            Assert.False(page.Turns![^1].HasForkAnchor);
            Assert.Contains(thread, host.AgentRuntime.DisposedSessions);
            await kernel.SendSessionMessageAsync(id, new("resume", "resume"), human, ct);
            await kernel.WaitForTrackIdleAsync(track, ct);
            Assert.Equal(thread, host.AgentRuntime.OpenedSessions.Last().Spec.ResumeNativeThreadId);
        }
        else if (scenario == "stop")
        {
            Assert.Equal("interrupted", page.LastTurn!.Status);
            var switched = await kernel.UpdateSessionAsync(id, new(Provider: "claude"), human, ct);
            Assert.Null(switched.NativeThreadId);
            Assert.Equal(switched.Epoch, Assert.Single(await store.ListSessionTurnsAsync(id, ct)).SupersededByEpoch);
        }
        else
        {
            Assert.Equal("unknown", page.LastTurn!.Status);
            Assert.Equal(thread, (await kernel.ControlSessionAsync(id, new("reconnect"), human, ct)).NativeThreadId);
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task WakeAndWorkerPublishTheirThreadBeforeSettlement(bool worker)
    {
        await using var host = new PergaHostTestCluster();
        var (track, lead) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var store = host.Services.GetRequiredService<ITrackStore>();
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = deadline.Token;
        var observed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        async IAsyncEnumerable<UnifiedAgentEvent> Stream(HarnessLaunchSpec spec, TurnInput input,
            [EnumeratorCancellation] CancellationToken token)
        {
            yield return new UnifiedAgentEvent.ThreadBound(host.AgentRuntime.OpenedSessions.Last().NativeThreadId!);
            yield return new UnifiedAgentEvent.TextDelta("started");
            observed.TrySetResult();
            await release.Task.WaitAsync(token);
            yield return new UnifiedAgentEvent.TurnCompleted(null);
        }
        host.AgentRuntime.SetTurnHandler(Stream);
        try
        {
            var id = lead;
            if (worker)
                id = (await FlowFixture.StartWorkerAsync(kernel, track, "review", "review", ct)).Session.Id;
            else
            {
                await store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(track, "mail", "test", "wake"), ct);
                await kernel.Actors.GetOrActivate(track).PokePendingWakesAsync(allowInline: false);
            }
            await observed.Task.WaitAsync(ct);
            var thread = Assert.IsType<string>(host.AgentRuntime.OpenedSessions.Last().NativeThreadId);
            var saved = (await store.LoadTrackAggregateAsync(track, ct))!.Sessions.Single(s => s.Id == id);
            Assert.Equal("running", saved.Status);
            Assert.Equal(thread, saved.NativeThreadId);
            var events = await store.ListEventsSinceAsync(0, track);
            var last = events.Last(e => e.Kind == KernelEventKinds.SessionUpdated && e.Payload.GetProperty("id").GetString() == id);
            Assert.Equal(thread, last.Payload.GetProperty("nativeThreadId").GetString());
        }
        finally { release.TrySetResult(); }
        await kernel.WaitForTrackIdleAsync(track, ct);
    }

    [Fact]
    public async Task DeliveredWakeIsNotRetriedIfThreadBindingFails()
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = deadline.Token;
        var directory = Directory.CreateTempSubdirectory("perga-wake-");
        try
        {
            string track;
            await using (var host = new PergaHostTestCluster(directory.FullName))
            {
                (track, var id) = await host.CreateTrackAsync();
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var store = host.Services.GetRequiredService<ITrackStore>();
                await using var db = new SqliteConnection($"Data Source={Path.Combine(directory.FullName, "perga.db")};Pooling=False");
                await db.ExecuteAsync("""
                    CREATE TRIGGER fail_binding BEFORE UPDATE OF native_thread_id ON agent_sessions
                    WHEN NEW.native_thread_id IS NOT NULL AND NEW.status = 'running'
                    BEGIN SELECT RAISE(ABORT, 'binding-failed'); END;
                    """);
                await store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(track, "mail", "test", "wake-once"), ct);
                await kernel.Actors.GetOrActivate(track).PokePendingWakesAsync(allowInline: false);
                await kernel.WaitForTrackIdleAsync(track, ct);
                var turn = Assert.Single(await store.ListSessionTurnsAsync(id, ct));
                Assert.Contains("binding-failed", turn.ErrorText);
                await db.ExecuteAsync("DROP TRIGGER fail_binding;");
            }

            await using var reopened = new PergaHostTestCluster(directory.FullName);
            await reopened.Services.GetRequiredService<IPergaKernel>().WaitForTrackIdleAsync(track, ct);
            var wakes = await reopened.Services.GetRequiredService<ITrackStore>().TrackWakes.ListAsync(track, ct);
            var wake = Assert.Single(wakes, w => w.CoalesceKey == "test");
            Assert.Equal(TrackWakeStates.Done, wake.State);
            Assert.Equal(TrackWakeReasons.Delivered, wake.Reason);
            Assert.Equal(1, wake.Attempts);
            Assert.DoesNotContain(reopened.AgentRuntime.ExecutedTurns, t => t.Input.Prompt.Contains("wake-once"));
        }
        finally { directory.Delete(true); }
    }

    [Fact]
    public async Task RollbackThroughHttpKeepsOpaqueAnchorsPrivateAndCanRetryAfterCommitFailure()
    {
        await using var host = new PergaHostTestCluster();
        host.AgentRuntime.SupportsFork = true;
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
        Assert.False(target.TryGetProperty("forkAnchor", out _));
        Assert.DoesNotContain("opaque-", root.GetRawText());
        var epoch = root.GetProperty("session").GetProperty("epoch").GetInt32();
        var original = root.GetProperty("session").GetProperty("nativeThreadId").GetString();
        var request = new { action = "rollback", turnId = target.GetProperty("id").GetString(), expectedEpoch = epoch };
        await using var db = new SqliteConnection($"Data Source={Path.Combine(host.DataDir, "perga.db")};Pooling=False");
        await db.OpenAsync();
        await db.ExecuteAsync("CREATE TRIGGER reject_boundary BEFORE INSERT ON session_items WHEN NEW.kind = 'epoch_boundary' BEGIN SELECT RAISE(ABORT, 'failure'); END;");
        using var failed = await host.AuthenticatedClient.PostAsJsonAsync(path + "/control", request);
        Assert.Equal(HttpStatusCode.Conflict, failed.StatusCode);
        var fork = host.AgentRuntime.OpenedSessions.Last();
        Assert.Equal(original, fork.Spec.ResumeNativeThreadId);
        Assert.StartsWith("opaque-", fork.Spec.ForkThroughAnchor);
        Assert.Contains(fork.NativeThreadId, host.AgentRuntime.DisposedSessions);
        var unchanged = await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default);
        Assert.Equal((original, epoch, "idle"), (unchanged.Session.NativeThreadId, unchanged.Session.Epoch, unchanged.State));
        Assert.All(unchanged.Turns!, turn => Assert.Null(turn.SupersededByEpoch));
        await db.ExecuteAsync("DROP TRIGGER reject_boundary;");
        using var retry = await host.AuthenticatedClient.PostAsJsonAsync(path + "/control", request);
        retry.EnsureSuccessStatusCode();
        var after = await kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default);
        Assert.Equal(epoch + 1, after.Session.Epoch);
        Assert.Equal(host.AgentRuntime.OpenedSessions.Last().NativeThreadId, after.Session.NativeThreadId);
        Assert.Null(after.Turns![0].SupersededByEpoch);
        Assert.Equal(epoch + 1, after.Turns[1].SupersededByEpoch);
        var boundary = Assert.Single(after.Items, i => i.Kind == "epoch_boundary").Payload;
        Assert.Equal("rollback", boundary.GetProperty("reason").GetString());
        Assert.Equal(request.turnId, boundary.GetProperty("throughTurnId").GetString());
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
            Assert.Equal(2, history.Turns!.Count);
            Assert.All(history.Turns, turn => Assert.Equal(reset.Epoch, turn.SupersededByEpoch));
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
                // Simulate a historical missing ID. An ordinary session save now preserves the binding.
                await using var db = new SqliteConnection($"Data Source={Path.Combine(host.DataDir, "perga.db")};Pooling=False");
                await db.ExecuteAsync("UPDATE agent_sessions SET native_thread_id = NULL, reconnect_invalidated = 0 WHERE id = @id", new { id });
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

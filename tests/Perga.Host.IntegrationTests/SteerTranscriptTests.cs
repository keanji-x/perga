using System.Net.Http.Json;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Dapper;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Host.IntegrationTests.Fixtures;
using Perga.Host.Serialization;
using Perga.Kernel;
using Perga.Kernel.Ports;
using Perga.Storage.Sqlite;

namespace Perga.Host.IntegrationTests;

public sealed class SteerTranscriptTests
{
    [Fact]
    public async Task StopReachesProviderWhileOutputWaitsForSQLite()
    {
        AnswerPublicationStoreProxy proxy = null!;
        await using var host = new PergaHostTestCluster(configureExtraServices: services =>
        {
            services.RemoveAll<ITrackStore>();
            services.AddSingleton<ITrackStore>(sp =>
            {
                var store = DispatchProxy.Create<ITrackStore, AnswerPublicationStoreProxy>();
                proxy = (AnswerPublicationStoreProxy)store;
                var sqlite = sp.GetRequiredService<SqliteTrackStore>();
                sqlite.InitializeAsync().GetAwaiter().GetResult();
                proxy.Inner = sqlite;
                return store;
            });
        });
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var writing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var stopped = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        host.AgentRuntime.RequiresTerminalStop = true;
        host.AgentRuntime.CancelHandler = _ => { stopped.TrySetResult(); return Task.CompletedTask; };
        host.AgentRuntime.SetTurnHandler(Stream);
        async IAsyncEnumerable<UnifiedAgentEvent> Stream(
            HarnessLaunchSpec spec, TurnInput input, [EnumeratorCancellation] CancellationToken ct)
        {
            yield return new UnifiedAgentEvent.TextDelta("Checking files");
            ready.TrySetResult();
            await resume.Task.WaitAsync(ct);
            yield return new UnifiedAgentEvent.ToolCallStarted("x", "read", JsonSerializer.SerializeToElement(new { }));
            await stopped.Task.WaitAsync(ct);
            yield return new UnifiedAgentEvent.TurnInterrupted();
        }

        var (track, session) = await host.CreateTrackAsync();
        using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/sessions/{session}/messages")
            { Content = JsonContent.Create(new { content = "Check files" }) };
        request.Headers.Add("Idempotency-Key", "start");
        using var response = await host.AuthenticatedClient.SendAsync(request);
        var turn = (await response.Content.ReadFromJsonAsync<SessionMessageReceipt>(PergaJsonDefaults.ApiOptions))!.TurnId;
        await ready.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await using var db = new SqliteConnection($"Data Source={Path.Combine(host.DataDir, "perga.db")};Pooling=False");
        await db.OpenAsync();
        await db.ExecuteAsync("BEGIN IMMEDIATE;");
        try
        {
            proxy.BeforeNextOutput = () => writing.TrySetResult();
            resume.TrySetResult();
            await writing.Task.WaitAsync(TimeSpan.FromSeconds(5));
            using var stop = await host.AuthenticatedClient.PostAsJsonAsync($"/api/v1/sessions/{session}/control",
                new { action = "stop", turnId = turn }).WaitAsync(TimeSpan.FromSeconds(5));
            stop.EnsureSuccessStatusCode();
            Assert.True(stopped.Task.IsCompletedSuccessfully);
        }
        finally { await db.ExecuteAsync("ROLLBACK;"); }
        await host.Services.GetRequiredService<IPergaKernel>().WaitForTrackIdleAsync(track);
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public async Task SteerPreservesProgressAcrossALateToolResult(bool fromQueue, bool rollback)
    {
        var directory = Directory.CreateTempSubdirectory("perga-steer-");
        try
        {
            string session, turn;
            await using (var host = new PergaHostTestCluster(directory.FullName))
                (session, turn) = await RunAsync(host, fromQueue, rollback);
            await using var restarted = new PergaHostTestCluster(directory.FullName);
            var history = await ReadAsync(restarted, session, turn);
            if (rollback)
                Assert.Equal(["user", "assistant_text", "tool_call", "tool_result", "assistant_text", "assistant_text"],
                    history.Select(i => i.Kind));
            else
                Assert.Equal(["user", "assistant_text", "tool_call", "assistant_text", "user", "tool_result", "assistant_text"],
                    history.Select(i => i.Kind));
            Assert.Equal(["Checking files", "Need confirmation", "Including tests"], history
                .Where(i => i.Kind == "assistant_text").Select(i => i.Payload.GetProperty("text").GetString()));
            var result = Assert.Single(history, i => i.Kind == "tool_result");
            // A failed steer leaves "Need confirmation" pending at sequence 4.
            Assert.Equal(rollback ? 3 : 5, result.Payload.GetProperty("through").GetInt64());
            var answer = history.Last().Payload;
            Assert.Equal(6, answer.GetProperty("sequence").GetInt64());
            Assert.Equal("final_answer", answer.GetProperty("phase").GetString());
            Assert.Empty(restarted.AgentRuntime.ExecutedTurns);
        }
        finally { directory.Delete(recursive: true); }
    }

    private static async Task<SessionItemDto[]> ReadAsync(PergaHostTestCluster host, string session, string turn)
    {
        var page = await host.AuthenticatedClient.GetFromJsonAsync<SessionItemsPageDto>($"/api/v1/sessions/{session}/items",
            PergaJsonDefaults.ApiOptions);
        return page!.Items.Where(i => i.TurnId == turn).ToArray();
    }

    private static async Task<(string Session, string Turn)> RunAsync(PergaHostTestCluster host, bool fromQueue, bool rollback)
    {
        var (track, session) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var steers = 0;
        host.AgentRuntime.SetSteerHandler(_ => { Interlocked.Increment(ref steers); return Task.FromResult(true); });
        host.AgentRuntime.SetTurnHandler(Stream);
        async IAsyncEnumerable<UnifiedAgentEvent> Stream(
            HarnessLaunchSpec spec, TurnInput input, [EnumeratorCancellation] CancellationToken ct)
        {
            yield return new UnifiedAgentEvent.TextDelta("Checking ");
            yield return new UnifiedAgentEvent.TextDelta("files");
            yield return new UnifiedAgentEvent.ToolCallStarted("x", "read", JsonSerializer.SerializeToElement(new { }));
            yield return new UnifiedAgentEvent.TextDelta("Need confirmation", "before");
            ready.TrySetResult();
            await resume.Task.WaitAsync(ct);
            yield return new UnifiedAgentEvent.ToolCallCompleted("x", "done", false);
            var messageId = rollback ? "after" : "before";
            yield return new UnifiedAgentEvent.TextDelta("Including tests", messageId, rollback ? "commentary" : null);
            yield return new UnifiedAgentEvent.TextDelta("", messageId, "final_answer");
            yield return new UnifiedAgentEvent.TextDelta("", "unrelated", "commentary");
            yield return new UnifiedAgentEvent.TurnCompleted(null);
        }

        async Task<SessionMessageReceipt> Send(string key, object body)
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/sessions/{session}/messages") { Content = JsonContent.Create(body) };
            request.Headers.Add("Idempotency-Key", key);
            using var response = await host.AuthenticatedClient.SendAsync(request);
            response.EnsureSuccessStatusCode();
            return (await response.Content.ReadFromJsonAsync<SessionMessageReceipt>(PergaJsonDefaults.ApiOptions))!;
        }
        var turn = (await Send("start", new { content = "Check files" })).TurnId!;
        await ready.Task.WaitAsync(TimeSpan.FromSeconds(10));
        try
        {
            var queued = fromQueue ? await Send("queue", new { mode = "queue", content = "Add tests" }) : null;
            var steer = new { mode = "steer", turnId = turn, messageId = queued?.MessageId, content = fromQueue ? null : "Add tests" };
            if (rollback)
            {
                await using var db = new SqliteConnection($"Data Source={Path.Combine(host.DataDir, "perga.db")};Pooling=False");
                await db.OpenAsync();
                await db.ExecuteAsync("""
                    CREATE TRIGGER fail_steer BEFORE INSERT ON session_items WHEN NEW.kind = 'user'
                    BEGIN SELECT RAISE(ABORT, 'steer write failed'); END;
                    """);
            }
            Assert.Equal(rollback ? "unknown" : "delivered", (await Send("add", steer)).Delivery);
            Assert.True((await Send("add", steer)).Replay);
            var live = await ReadAsync(host, session, turn);
            Assert.Equal("Checking files", live[1].Payload.GetProperty("text").GetString());
            if (rollback)
                Assert.Equal(["user", "assistant_text", "tool_call"], live.Select(i => i.Kind));
            else
            {
                Assert.Equal(["user", "assistant_text", "tool_call", "assistant_text", "user"], live.Select(i => i.Kind));
                Assert.Equal("Need confirmation", live[3].Payload.GetProperty("text").GetString());
                Assert.True(live[4].Payload.GetProperty("steered").GetBoolean());
                Assert.Equal(4, live[4].Payload.GetProperty("sequence").GetInt64());
                if (queued is not null)
                {
                    var store = host.Services.GetRequiredService<ITrackStore>().SessionMessages!;
                    var delivered = await store.GetAsync(session, queued.MessageId, default);
                    var replay = await store.SettleQueuedSteerAsync(delivered!, turn, "delivered", [live[3], live[4]], default);
                    Assert.Equal(("delivered", false), replay);
                }
            }
        }
        finally { resume.TrySetResult(); }
        await kernel.WaitForTrackIdleAsync(track);
        Assert.Equal(1, steers);
        return (session, turn);
    }

    [Fact]
    public async Task WakeSteerPreservesStreamedTextOrder()
    {
        var directory = Directory.CreateTempSubdirectory("perga-wake-steer-order-");
        try
        {
            await using var host = new PergaHostTestCluster(directory.FullName,
                configureHostOptions: options => options.ActiveTurnWakeSteerDelay = TimeSpan.Zero);
            var (track, session) = await host.CreateTrackAsync();
            var kernel = host.Services.GetRequiredService<IPergaKernel>();
            var store = host.Services.GetRequiredService<ITrackStore>();
            var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            host.AgentRuntime.SetSteerHandler(_ => Task.FromResult(true));
            host.AgentRuntime.SetTurnHandler(Stream);
            async IAsyncEnumerable<UnifiedAgentEvent> Stream(
                HarnessLaunchSpec spec, TurnInput input, [EnumeratorCancellation] CancellationToken ct)
            {
                yield return new UnifiedAgentEvent.TextDelta("Before wake", "msg-1");
                ready.TrySetResult();
                await resume.Task.WaitAsync(ct);
                yield return new UnifiedAgentEvent.TextDelta("After wake", "msg-1");
                yield return new UnifiedAgentEvent.TurnCompleted(null);
            }

            using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/sessions/{session}/messages")
            { Content = JsonContent.Create(new { content = "Start" }) };
            request.Headers.Add("Idempotency-Key", "start");
            using var response = await host.AuthenticatedClient.SendAsync(request);
            response.EnsureSuccessStatusCode();
            var turn = (await response.Content.ReadFromJsonAsync<SessionMessageReceipt>(PergaJsonDefaults.ApiOptions))!.TurnId!;
            await ready.Task.WaitAsync(TimeSpan.FromSeconds(10));
            try
            {
                await store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(track, "mail", null, "Incoming mail", "system_mail"), default);
                await kernel.Actors.GetOrActivate(track).PokePendingWakesAsync();
                var deadline = DateTime.UtcNow.AddSeconds(5);
                SessionItemDto[] live;
                do
                {
                    live = await ReadAsync(host, session, turn);
                    if (live.Length >= 3) break;
                    await Task.Delay(20);
                } while (DateTime.UtcNow < deadline);
                Assert.Equal(["user", "assistant_text", "user"], live.Select(i => i.Kind));
                Assert.Equal("Before wake", live[1].Payload.GetProperty("text").GetString());
                Assert.True(live[2].Payload.GetProperty("steered").GetBoolean());
                Assert.Equal("system_mail", live[2].Payload.GetProperty("presentation").GetString());
                Assert.True(live[2].Payload.TryGetProperty("sequence", out _));
            }
            finally { resume.TrySetResult(); }
            await kernel.WaitForTrackIdleAsync(track);
            var history = await ReadAsync(host, session, turn);
            Assert.Equal(["user", "assistant_text", "user", "assistant_text"], history.Select(i => i.Kind));
            Assert.Equal(["Before wake", "After wake"], history
                .Where(i => i.Kind == "assistant_text").Select(i => i.Payload.GetProperty("text").GetString()));
        }
        finally { directory.Delete(recursive: true); }
    }
}

using System.Runtime.CompilerServices;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Host.IntegrationTests.Fixtures;
using Perga.Kernel;
using Perga.Kernel.Ports;

namespace Perga.Host.IntegrationTests;

public sealed class SessionSchedulingTests
{
    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(10);

    [Fact]
    public async Task ShutdownBeforeSteerWriteRefundsCriticalAndNoncriticalClaims()
    {
        var directory = Directory.CreateTempSubdirectory("perga-wake-shutdown-");
        try
        {
            await using (var host = new PergaHostTestCluster(directory.FullName,
                configureHostOptions: options => options.ActiveTurnWakeSteerDelay = TimeSpan.Zero))
            {
                var (id, lead) = await host.CreateTrackAsync();
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var wakes = host.Services.GetRequiredService<ITrackStore>().TrackWakes;
                var actor = kernel.Actors.GetOrActivate(id);
                var running = Signal();
                var blocked = Signal();
                host.AgentRuntime.SetTurnHandler((_, _, ct) => Stream(Task.Delay(Timeout.Infinite, ct), running, ct));
                host.AgentRuntime.BeforeSteerWrite = ct =>
                {
                    blocked.TrySetResult();
                    return Task.Delay(Timeout.Infinite, ct);
                };
                await kernel.SendSessionMessageAsync(lead, new("busy", "busy"), new InteropPrincipal.Human(), default);
                await running.Task.WaitAsync(Deadline);
                await actor.EnqueueAsync(_ => Task.CompletedTask);
                foreach (var kind in new[] { "mail", "schedule" })
                    await wakes.EnqueueAsync(TrackWakeRequests.Prompt(id, kind, null, kind), default);
                await actor.PokePendingWakesAsync();
                await blocked.Task.WaitAsync(Deadline);
                Assert.All(await wakes.ListAsync(id, default), row => Assert.Equal("delivering", row.State));
                var entered = Signal();
                var release = Signal();
                var busy = actor.EnqueueAsync(_ => { entered.SetResult(); return release.Task; });
                await entered.Task.WaitAsync(Deadline);
                var queued = actor.EnqueueAsync(_ => Task.CompletedTask);
                var disposing = kernel.Actors.RemoveAndDisposeAsync(id);
                release.SetResult();
                await Task.WhenAll(busy, queued, disposing).WaitAsync(Deadline);
                Assert.All(await wakes.ListAsync(id, default), row => Assert.Equal(("pending", 0L), (row.State, row.Attempts)));
            }

            // Inspect the durable state before a fresh host can run boot recovery.
            await using var db = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = Path.Combine(directory.FullName, "perga.db"), Pooling = false, Mode = SqliteOpenMode.ReadOnly
            }.ToString());
            await db.OpenAsync();
            await using var command = db.CreateCommand();
            command.CommandText = "SELECT count(*) FROM track_wakes WHERE state='pending' AND attempts=0 AND turn_id IS NULL;";
            Assert.Equal(2L, await command.ExecuteScalarAsync());
        }
        finally { directory.Delete(true); }
    }

    [Fact]
    public async Task CrossTrackMailSteersOnceAndSurvivesRestart()
    {
        var directory = Directory.CreateTempSubdirectory("perga-steered-mail-");
        try
        {
            string target, lead;
            await using (var host = new PergaHostTestCluster(directory.FullName,
                configureHostOptions: options => options.ActiveTurnWakeSteerDelay = TimeSpan.Zero))
            {
                var (sender, senderLead) = await host.CreateTrackAsync();
                (target, lead) = await host.CreateTrackAsync();
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var store = host.Services.GetRequiredService<ITrackStore>();
                var started = Signal();
                var release = Signal();
                var steers = new System.Collections.Concurrent.ConcurrentQueue<string>();
                host.AgentRuntime.SetTurnHandler((_, _, ct) => Stream(release.Task, started, ct));
                host.AgentRuntime.SetSteerHandler(message => { steers.Enqueue(message); return Task.FromResult(true); });
                var turn = await kernel.SendSessionMessageAsync(lead, new("busy", "busy"), new InteropPrincipal.Human(), default);
                try
                {
                    await started.Task.WaitAsync(Deadline);
                    var mail = await kernel.SendMailAsync(sender, senderLead, target, "Review", "Check the diff");
                    using var timeout = new CancellationTokenSource(Deadline);
                    while ((await store.ListSessionItemsAsync(lead)).Count(i => i.Kind == "user") < 2)
                        await Task.Delay(10, timeout.Token);
                    Assert.Contains(mail.Id, Assert.Single(steers));
                    var wake = Assert.Single(await store.TrackWakes.ListAsync(target, default));
                    Assert.Equal(("done", turn.TurnId), (wake.State, wake.TurnId));
                }
                finally { release.TrySetResult(); }
                await kernel.WaitForTrackIdleAsync(target).WaitAsync(Deadline);
                Assert.Single(steers);
                Assert.Single(host.AgentRuntime.ExecutedTurns);
            }
            await using var restarted = new PergaHostTestCluster(directory.FullName);
            await restarted.Services.GetRequiredService<IPergaKernel>().WaitForTrackIdleAsync(target).WaitAsync(Deadline);
            Assert.Empty(restarted.AgentRuntime.ExecutedTurns);
            var items = await restarted.Services.GetRequiredService<ITrackStore>().ListSessionItemsAsync(lead);
            var item = Assert.Single(items, i => i.Kind == "user" && i.Payload.TryGetProperty("steered", out _));
            Assert.Equal("wake", item.Payload.GetProperty("triggerKind").GetString());
            Assert.Equal("system_mail", item.Payload.GetProperty("presentation").GetString());
        }
        finally { directory.Delete(true); }
    }

    [Fact]
    public async Task DrainKeepsWakeAndQueuedMessagePendingUntilResume()
    {
        await using var host = new PergaHostTestCluster();
        var (trackId, lead) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var store = host.Services.GetRequiredService<ITrackStore>();
        kernel.DispatchAdmission.SetDraining(true);
        await store.SessionMessages!.InsertAsync(new("drained-queue", lead, "owner:installation", "drained-key", "hash",
            null, null, "queued during drain", "queued", 1, "queue"), default);
        await store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(trackId, "mail", "mail:drained", "wake during drain"), default);
        await kernel.Actors.GetOrActivate(trackId).PokePendingWakesAsync();
        Assert.Equal("pending", Assert.Single(await store.TrackWakes.ListAsync(trackId, default)).State);
        Assert.Null((await store.SessionMessages.GetAsync(lead, "drained-queue", default))!.TurnId);
        Assert.Empty(host.AgentRuntime.ExecutedTurns);
        Assert.Equal(0, kernel.DispatchAdmission.ActiveDispatches);
        kernel.DispatchAdmission.SetDraining(false);
        // Wait until the resume callback has scheduled its first durable turn.
        using var deadline = new CancellationTokenSource(Deadline);
        while (host.AgentRuntime.ExecutedTurns.Count < 2)
            await Task.Delay(10, deadline.Token);
        await kernel.WaitForTrackIdleAsync(trackId).WaitAsync(Deadline);
        Assert.Equal(new[] { "queued during drain", "wake during drain" }, host.AgentRuntime.ExecutedTurns.Select(t => t.Input.Prompt.WithoutReportState()));
        Assert.Equal("done", Assert.Single(await store.TrackWakes.ListAsync(trackId, default)).State);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task WakeConsumesAlreadyQueuedMessagesFirst(bool background)
    {
        await using var host = new PergaHostTestCluster(configureHostOptions: options => options.DispatchWakesInBackground = background);
        var (trackId, lead) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var store = host.Services.GetRequiredService<ITrackStore>();
        // Pause at the persisted queue boundary, before any actor Poke can claim it.
        await store.SessionMessages!.InsertAsync(new("queued-message", lead, "owner:installation", "queued-key", "hash",
            null, null, "queued human message", "queued", 1, "queue"), default);
        await WakeAsync(host, trackId, "system wake");
        await kernel.WaitForTrackIdleAsync(trackId).WaitAsync(Deadline);
        Assert.Equal(new[] { "queued human message", "system wake" }, host.AgentRuntime.ExecutedTurns.Select(t => t.Input.Prompt.WithoutReportState()));
    }

    [Fact]
    public async Task WakeWaitsForSteeringAfterTheTargetTurnSettles()
    {
        await using var host = new PergaHostTestCluster();
        var (trackId, lead) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var turnStarted = Signal();
        var releaseTurn = Signal();
        var steeringStarted = Signal();
        var releaseSteering = Signal();
        host.AgentRuntime.SetTurnHandler((_, input, ct) => Stream(input.Prompt.WithoutReportState() == "first" ? releaseTurn.Task : Task.CompletedTask, turnStarted, ct));
        host.AgentRuntime.SetSteerHandler(async _ =>
        {
            steeringStarted.TrySetResult();
            await releaseSteering.Task;
            return true;
        });
        var firstWake = WakeAsync(host, trackId, "first");
        try
        {
            await turnStarted.Task.WaitAsync(Deadline);
            var turn = (await kernel.GetSessionItemsAsync(lead, new(), new InteropPrincipal.Human(), default)).ActiveTurn!;
            var steering = kernel.SendSessionMessageAsync(lead, new(Content: "steer", RequestKey: "steer-key", Mode: "steer", TurnId: turn.Id), new InteropPrincipal.Human(), default);
            await steeringStarted.Task.WaitAsync(Deadline);
            releaseTurn.TrySetResult();
            await firstWake.WaitAsync(Deadline);
            await WakeAsync(host, trackId, "after steering");
            Assert.Single(host.AgentRuntime.ExecutedTurns);
            releaseSteering.TrySetResult();
            Assert.Equal("delivered", (await steering.WaitAsync(Deadline)).Delivery);
            await kernel.WaitForTrackIdleAsync(trackId).WaitAsync(Deadline);
            Assert.Equal(2, host.AgentRuntime.ExecutedTurns.Count);
            Assert.Equal("after steering", host.AgentRuntime.ExecutedTurns.Last().Input.Prompt.WithoutReportState());
        }
        finally { releaseTurn.TrySetResult(); releaseSteering.TrySetResult(); }
    }

    [Fact]
    public async Task PendingTrackWakeFollowsTheNewLead()
    {
        await using var host = new PergaHostTestCluster();
        var (trackId, oldLead) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var newLead = (await kernel.CreateSessionAsync(trackId, new(), Guid.NewGuid().ToString("N"), new InteropPrincipal.Human(), default)).Receipt.Session;
        var started = Signal();
        var release = Signal();
        var wakeStarted = Signal();
        host.AgentRuntime.SetTurnHandler((_, input, ct) => Stream(input.Prompt.WithoutReportState() == "first" ? release.Task : Task.CompletedTask,
            input.Prompt.WithoutReportState() == "first" ? started : wakeStarted, ct));
        await kernel.SendSessionMessageAsync(oldLead, new(Content: "first", RequestKey: "first"), new InteropPrincipal.Human(), default);
        try
        {
            await started.Task.WaitAsync(Deadline);
            await WakeAsync(host, trackId, "pending track wake");
            Assert.Single(host.AgentRuntime.ExecutedTurns);
            await kernel.PatchTrackAsync(trackId, new(LeadSessionId: newLead.Id));
            await wakeStarted.Task.WaitAsync(Deadline);
            var wake = Assert.Single(host.AgentRuntime.ExecutedTurns, t => t.Input.Prompt.WithoutReportState() == "pending track wake");
            Assert.Equal(newLead.Id, wake.Spec.StateKey);
        }
        finally { release.TrySetResult(); }
        await kernel.WaitForTrackIdleAsync(trackId).WaitAsync(Deadline);
        Assert.Equal(2, host.AgentRuntime.ExecutedTurns.Count);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task IdleWakeHonorsBackgroundDispatchOption(bool background)
    {
        await using var host = new PergaHostTestCluster(configureHostOptions: options => options.DispatchWakesInBackground = background);
        var (trackId, _) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var started = Signal();
        var release = Signal();
        host.AgentRuntime.SetTurnHandler((_, _, ct) => Stream(release.Task, started, ct));
        var wake = WakeAsync(host, trackId, "wake");
        try
        {
            await started.Task.WaitAsync(Deadline);
            if (background) await wake.WaitAsync(Deadline);
            else Assert.False(wake.IsCompleted);
        }
        finally { release.TrySetResult(); }
        await wake.WaitAsync(Deadline);
        await kernel.WaitForTrackIdleAsync(trackId).WaitAsync(Deadline);
        Assert.Single(host.AgentRuntime.ExecutedTurns);
    }

    private static async Task WakeAsync(PergaHostTestCluster host, string trackId, string prompt)
    {
        await host.Services.GetRequiredService<ITrackStore>().TrackWakes.EnqueueAsync(
            TrackWakeRequests.Prompt(trackId, "boot", null, prompt), default);
        await host.Services.GetRequiredService<IPergaKernel>().Actors.GetOrActivate(trackId).PokePendingWakesAsync();
    }

    private static TaskCompletionSource Signal() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    internal static async IAsyncEnumerable<UnifiedAgentEvent> Stream(Task release, TaskCompletionSource started,
        [EnumeratorCancellation] CancellationToken ct)
    {
        yield return new UnifiedAgentEvent.TurnAccepted("provider-turn");
        started.TrySetResult();
        await release.WaitAsync(ct);
        yield return new UnifiedAgentEvent.TurnCompleted(null);
    }
}

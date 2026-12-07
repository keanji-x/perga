using Perga.Kernel.Ports;
using Perga.Kernel.Tests.Fakes;

namespace Perga.Kernel.Tests;

public sealed partial class TrackFlowTests
{
    [Fact]
    public async Task ProbeWakesSleepingWatchWithoutExtendingDeadlineOrBypassingWorkspaceLock()
    {
        var clock = new ControllableTimeProvider();
        await using var ctx = new KernelTestContext(timeProvider: clock);
        var trackId = (await ctx.CreateDefaultTrackAsync()).TrackSnap.Track.Id;
        var releaseBuild = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.CommandRunner.Handler = async (request, ct) =>
        {
            if (request.Command != "build")
                return new ShellCommandResult(-1, "", "", true, 1);
            await releaseBuild.Task.WaitAsync(ct);
            return new ShellCommandResult(0, "", "", false, 1);
        };
        var commit = await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 0, Human, content: """
            {"rev":0,"nodes":[{"id":"watch","do":{"kind":"watch","cmd":"probe","interval":"10m","timeout":"24h"}}]}
            """);
        Assert.True(commit.Ok);
        await WaitUntilAsync(() => Task.FromResult(clock.HasTimerDueAt(clock.GetUtcNow().AddMinutes(10))));
        clock.Advance(TimeSpan.FromMinutes(10));
        await WaitUntilAsync(() => Task.FromResult(clock.HasTimerDueAt(clock.GetUtcNow().AddMinutes(10))));
        var update = await ctx.Kernel.CommitTrackFlowAsync(trackId, false, commit.FlowRev, Human, content: """
            {"rev":1,"nodes":[
              {"id":"watch","do":{"kind":"watch","cmd":"probe","interval":"10m","timeout":"24h"}},
              {"id":"build","do":{"kind":"run","cmd":"build"}}
            ]}
            """);
        Assert.True(update.Ok);
        await WaitUntilAsync(() => Task.FromResult(ctx.CommandRunner.ExecutedCommands.Any(c => c.Command == "build")));
        var before = await ctx.Kernel.GetTrackFlowAsync(trackId);
        var storedBefore = (await ctx.Store.GetTrackAsync(trackId, default))!;
        var file = await File.ReadAllTextAsync(before.FilePath!);
        var watch = Assert.Single(before.Projection.Nodes, n => n.Id == "watch");
        Assert.Contains("(2/3); retrying", watch.WatchProgress!.Detail);

        clock.Advance(TimeSpan.FromSeconds(1));
        var blockedByWorkspace = await ctx.Kernel.ControlTrackFlowNodeAsync(trackId, "watch", new("probe"), Human, default);
        Assert.Equal("probing_now", blockedByWorkspace.Effect);
        await WaitUntilAsync(() => Task.FromResult(clock.HasTimerDueAt(clock.GetUtcNow().AddMinutes(10))));
        Assert.Equal(2, ctx.CommandRunner.ExecutedCommands.Count(c => c.Command == "probe"));

        releaseBuild.SetResult();
        await WaitUntilAsync(async () => (await ctx.Kernel.GetTrackFlowAsync(trackId)).Projection.Archived.Any(n => n.Id == "build"));
        var result = await ctx.Kernel.ControlTrackFlowNodeAsync(trackId, "watch", new("probe"), Human, default);
        Assert.Equal(("watch", "probe", "probing_now"), (result.NodeId, result.Action, result.Effect));
        await WaitUntilAsync(async () =>
            (await ctx.Kernel.GetTrackFlowAsync(trackId)).Projection.Nodes.Single().WatchProgress?.Detail ==
            "Probe timed out after 60s (1/3); retrying");
        Assert.Equal(3, ctx.CommandRunner.ExecutedCommands.Count(c => c.Command == "probe"));
        var after = await ctx.Kernel.GetTrackFlowAsync(trackId);
        Assert.Equal(watch.StartedAtMs, after.Projection.Nodes.Single().StartedAtMs);
        Assert.Equal(watch.WatchProgress.TimeoutAtMs, after.Projection.Nodes.Single().WatchProgress!.TimeoutAtMs);
        Assert.Equal(before.FlowRev, after.FlowRev);
        Assert.Equal(storedBefore.FlowSpecJson, (await ctx.Store.GetTrackAsync(trackId, default))!.FlowSpecJson);
        Assert.Equal(file, await File.ReadAllTextAsync(before.FilePath!));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ProbeDuringAttemptQueuesOneImmediateRetry(bool transientError)
    {
        var clock = new ControllableTimeProvider();
        await using var ctx = new KernelTestContext(timeProvider: clock);
        var trackId = (await ctx.CreateDefaultTrackAsync()).TrackSnap.Track.Id;
        var releaseProbe = new TaskCompletionSource<ShellCommandResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.CommandRunner.Handler = (_, ct) => ctx.CommandRunner.ExecutedCommands.Count == 1 ? releaseProbe.Task.WaitAsync(ct)
            : Task.FromResult(new ShellCommandResult(75, "Still waiting", "", false, 1));
        Assert.True((await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 0, Human, content: """
            {"rev":0,"nodes":[{"id":"watch","do":{"kind":"watch","cmd":"probe","interval":"10m"}}]}
            """)).Ok);
        await WaitUntilAsync(() => Task.FromResult(ctx.CommandRunner.ExecutedCommands.Count == 1));

        for (var i = 0; i < 2; i++)
        {
            var result = await ctx.Kernel.ControlTrackFlowNodeAsync(trackId, "watch", new("probe"), Human, default)
                .WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Equal("queued_reprobe", result.Effect);
        }
        Assert.Single(ctx.CommandRunner.ExecutedCommands);
        if (transientError)
            releaseProbe.SetException(new IOException("Temporary probe error"));
        else
            releaseProbe.SetResult(new ShellCommandResult(75, "", "", false, 1));
        await WaitUntilAsync(async () => (await ctx.Kernel.GetTrackFlowAsync(trackId)).Projection.Nodes.Single()
            .WatchProgress?.Detail == "Still waiting");
        Assert.Equal(2, ctx.CommandRunner.ExecutedCommands.Count);
    }

    [Fact]
    public async Task ProbeRearmsCooldownOnlyAfterDownstreamWaveConverges()
    {
        var clock = new ControllableTimeProvider();
        await using var ctx = new KernelTestContext(timeProvider: clock);
        var trackId = (await ctx.CreateDefaultTrackAsync()).TrackSnap.Track.Id;
        var releaseTail = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.CommandRunner.Handler = async (request, ct) =>
        {
            if (request.Command == "tail") await releaseTail.Task.WaitAsync(ct);
            return new ShellCommandResult(0, "", "", false, 1);
        };
        Assert.True((await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 0, Human, content: """
            {"rev":0,"nodes":[
              {"id":"watch","do":{"kind":"watch","cmd":"probe","repeat":true,"interval":"10m"}},
              {"id":"tail","when":{"after":["watch"]},"do":{"kind":"run","cmd":"tail"}}
            ]}
            """)).Ok);
        await WaitUntilAsync(() => Task.FromResult(ctx.CommandRunner.ExecutedCommands.Any(c => c.Command == "tail")));
        var conflict = await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.ControlTrackFlowNodeAsync(trackId, "watch", new("probe"), Human, default));
        Assert.Equal(KernelErrorCode.Conflict, conflict.Code);
        Assert.Contains("downstream", conflict.Message);

        releaseTail.SetResult();
        await WaitUntilAsync(() => Task.FromResult(clock.HasTimerDueAt(clock.GetUtcNow().AddMinutes(10))));
        var result = await ctx.Kernel.ControlTrackFlowNodeAsync(trackId, "watch", new("probe"), Human, default);
        Assert.Equal("probing_now", result.Effect);
        Assert.Equal("waiting", result.Node.Status);
        await WaitUntilAsync(async () => (await ctx.Kernel.GetTrackFlowAsync(trackId)).Projection.Nodes
            .Any(n => n.Id == "tail" && n.RunCount == 2 && n.Status == "done"));
        Assert.Equal(2, ctx.CommandRunner.ExecutedCommands.Count(c => c.Command == "probe"));
    }

    [Fact]
    public async Task ProbeResumesPausedWatchWithFreshProgressEvenAfterActorEviction()
    {
        var clock = new ControllableTimeProvider();
        await using var ctx = new KernelTestContext(timeProvider: clock);
        var trackId = (await ctx.CreateDefaultTrackAsync()).TrackSnap.Track.Id;
        ctx.CommandRunner.Handler = (_, _) => Task.FromResult(new ShellCommandResult(1, "", "Check failed", false, 1));
        var commit = await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 0, Human, content: """
            {"rev":0,"nodes":[{"id":"watch","do":{"kind":"watch","cmd":"probe","repeat":true,"interval":"10m","timeout":"24h"}}]}
            """);
        Assert.True(commit.Ok);
        await WaitUntilAsync(async () => (await ctx.Kernel.GetTrackFlowAsync(trackId)).Projection.Nodes.Single().Outcome == "attention");
        var stopped = await ctx.Kernel.GetTrackFlowAsync(trackId);
        var previous = stopped.Projection.Nodes.Single();
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(trackId);
        File.Delete(stopped.FilePath!);
        clock.Advance(TimeSpan.FromMinutes(5));
        ctx.CommandRunner.Handler = (_, _) => Task.FromResult(new ShellCommandResult(75, "", "", false, 1));

        var result = await ctx.Kernel.ControlTrackFlowNodeAsync(trackId, "watch", new("probe"), Human, default);
        Assert.False(File.Exists(stopped.FilePath!));
        Assert.Equal("resumed", result.Effect);
        Assert.Equal("waiting", result.Node.Status);
        Assert.Equal("none", result.Node.Outcome);
        Assert.Null(result.Node.OutcomeSummary);
        Assert.Null(result.Node.FinishedAtMs);
        Assert.Null(result.Node.WatchProgress!.LastCheckedAtMs);
        Assert.Equal(previous.StartedAtMs + 300_000, result.Node.StartedAtMs);
        Assert.Equal(previous.WatchProgress!.TimeoutAtMs + 300_000, result.Node.WatchProgress.TimeoutAtMs);
        Assert.Equal(stopped.FlowRev, (await ctx.Kernel.GetTrackFlowAsync(trackId)).FlowRev);
    }

    [Fact]
    public async Task ProbeCannotResumePausedWatchWhileItsUpstreamIsWaiting()
    {
        await using var ctx = new KernelTestContext(timeProvider: new ControllableTimeProvider());
        var trackId = (await ctx.CreateDefaultTrackAsync()).TrackSnap.Track.Id;
        var upstreamRuns = 0;
        ctx.CommandRunner.Handler = (request, _) => Task.FromResult(new ShellCommandResult(
            request.Command == "child" ? 1 : Interlocked.Increment(ref upstreamRuns) == 1 ? 0 : 75,
            "", "", false, 1));
        Assert.True((await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 0, Human, content: """
            {"rev":0,"nodes":[
              {"id":"upstream","do":{"kind":"watch","cmd":"upstream","interval":"10m","repeat":true}},
              {"id":"child","when":{"after":["upstream"]},"do":{"kind":"watch","cmd":"child","repeat":true}}
            ]}
            """)).Ok);
        await WaitUntilAsync(async () => (await ctx.Kernel.GetTrackFlowAsync(trackId)).Projection.Nodes
            .Any(n => n.Id == "child" && n.Outcome == "attention"));

        var upstream = await ctx.Kernel.ControlTrackFlowNodeAsync(trackId, "upstream", new("probe"), Human, default);
        Assert.Equal("waiting", upstream.Node.Status);
        var conflict = await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.ControlTrackFlowNodeAsync(trackId, "child", new("probe"), Human, default));
        Assert.Equal(KernelErrorCode.Conflict, conflict.Code);
        Assert.Contains("when.after", conflict.Message);
        Assert.Single(ctx.CommandRunner.ExecutedCommands, c => c.Command == "child");
    }

    [Fact]
    public async Task ProbeRejectsUnsupportedActionsAndIneligibleNodes()
    {
        await using var ctx = new KernelTestContext();
        var snapshot = (await ctx.CreateDefaultTrackAsync()).TrackSnap;
        var trackId = snapshot.Track.Id;
        Assert.True((await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 0, Human, content: """
            {"rev":0,"nodes":[
              {"id":"done","do":{"kind":"watch","cmd":"complete"}},
              {"id":"archived","do":{"kind":"watch","cmd":"complete"}},
              {"id":"pending","when":{"after":[{"node":"done","on":"attention"}]},"do":{"kind":"watch","cmd":"inspect"}},
              {"id":"repeat","when":{"after":["pending"]},"do":{"kind":"watch","cmd":"inspect","repeat":true}},
              {"id":"run","when":{"after":["repeat"]},"do":{"kind":"run","cmd":"build"}}
            ]}
            """)).Ok);
        await WaitUntilAsync(async () => (await ctx.Kernel.GetTrackFlowAsync(trackId)).Projection.Archived.Any(n => n.Id == "archived"));
        await RejectAsync("pending", KernelErrorCode.InvalidArgument, "Probe");
        await RejectAsync("run", KernelErrorCode.InvalidArgument);
        await RejectAsync("pending", KernelErrorCode.Conflict);
        await RejectAsync("done", KernelErrorCode.Conflict);
        await RejectAsync("archived", KernelErrorCode.NotFound);
        await RejectAsync("missing", KernelErrorCode.NotFound);
        await ctx.Kernel.CancelTaskAsync(trackId, snapshot.Track.LeadSessionId, "pending");
        await RejectAsync("pending", KernelErrorCode.Conflict);
        await ctx.Kernel.CloseTrackAsync(trackId, snapshot.Track.LeadSessionId!);
        await RejectAsync("missing", KernelErrorCode.Conflict);

        async Task RejectAsync(string id, KernelErrorCode code, string action = "probe") =>
            Assert.Equal(code, (await Assert.ThrowsAsync<KernelException>(() =>
                ctx.Kernel.ControlTrackFlowNodeAsync(trackId, id, new(action), Human, default))).Code);
    }

    [Fact]
    public async Task ProbeWaitsForPausedWatchFailureHandlersBeforeResuming()
    {
        await using var ctx = new KernelTestContext(timeProvider: new ControllableTimeProvider());
        var trackId = (await ctx.CreateDefaultTrackAsync()).TrackSnap.Track.Id;
        var firstHandler = new TaskCompletionSource<ShellCommandResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        var watchRuns = 0;
        ctx.CommandRunner.Handler = (request, _) => request.Command switch
        {
            "probe" => Task.FromResult(new ShellCommandResult(Interlocked.Increment(ref watchRuns) == 1 ? 1 : 75, "", "", false, 1)),
            "handle-a" => firstHandler.Task,
            _ => Task.FromResult(new ShellCommandResult(0, "", "", false, 1))
        };
        Assert.True((await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 0, Human, content: """
            {"rev":0,"nodes":[
              {"id":"watch","do":{"kind":"watch","cmd":"probe","interval":"10m","repeat":true}},
              {"id":"handle-a","when":{"after":[{"node":"watch","on":"attention"}]},"do":{"kind":"run","cmd":"handle-a"}},
              {"id":"handle-b","when":{"after":[{"node":"watch","on":"attention"}]},"do":{"kind":"run","cmd":"handle-b"}}
            ]}
            """)).Ok);
        await WaitUntilAsync(() => Task.FromResult(ctx.CommandRunner.ExecutedCommands.Any(c => c.Command == "handle-a")));

        var conflict = await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.ControlTrackFlowNodeAsync(trackId, "watch", new("probe"), Human, default));
        Assert.Equal(KernelErrorCode.Conflict, conflict.Code);
        Assert.Contains("downstream wave", conflict.Message);

        firstHandler.SetResult(new ShellCommandResult(0, "", "", false, 1));
        await WaitUntilAsync(async () => (await ctx.Kernel.GetTrackFlowAsync(trackId)).Projection.Nodes
            .Where(n => n.Id is "handle-a" or "handle-b").All(n => n.Status == "done"));

        var resumed = await ctx.Kernel.ControlTrackFlowNodeAsync(trackId, "watch", new("probe"), Human, default);
        Assert.Equal("resumed", resumed.Effect);
        Assert.Equal("waiting", resumed.Node.Status);
    }

    [Fact]
    public async Task ProbeSchedulesResumedWatchEvenWhenEventPublicationFails()
    {
        await using var ctx = new KernelTestContext(timeProvider: new ControllableTimeProvider());
        var trackId = (await ctx.CreateDefaultTrackAsync()).TrackSnap.Track.Id;
        var watchRuns = 0;
        ctx.CommandRunner.Handler = (_, _) => Task.FromResult(new ShellCommandResult(
            Interlocked.Increment(ref watchRuns) == 1 ? 1 : 75, "", "", false, 1));
        Assert.True((await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 0, Human, content: """
            {"rev":0,"nodes":[{"id":"watch","do":{"kind":"watch","cmd":"probe","interval":"10m","repeat":true}}]}
            """)).Ok);
        await WaitUntilAsync(async () => (await ctx.Kernel.GetTrackFlowAsync(trackId)).Projection.Nodes.Single().Outcome == "attention");

        var failOnce = 1;
        ctx.Store.BeforeEventPublication = _ =>
        {
            if (Interlocked.Exchange(ref failOnce, 0) == 1)
                throw new InvalidOperationException("Simulated event publication failure");
            return Task.CompletedTask;
        };

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            ctx.Kernel.ControlTrackFlowNodeAsync(trackId, "watch", new("probe"), Human, default));
        await WaitUntilAsync(() => Task.FromResult(ctx.CommandRunner.ExecutedCommands.Count(c => c.Command == "probe") == 2));
        Assert.Equal("waiting", (await ctx.Kernel.GetTrackFlowAsync(trackId)).Projection.Nodes.Single().Status);
    }
}

using System.Runtime.CompilerServices;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Ports;
using Perga.Kernel.Tests.Fakes;
using Perga.VcsKit;

namespace Perga.Kernel.Tests;

public sealed partial class TrackFlowTests
{
    [Fact]
    public async Task CommandWatchAndExplicitWakeNotifyLeadOnce()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        await FlowFixture.AddAsync(ctx.Kernel, trackId,
            new("launch", new("run", Cmd: "launch")),
            new("poll", new("watch", Cmd: "probe"), When: new(After: [new("launch")])),
            new("notify", new("wake", Session: "lead", Prompt: "Job finished"), When: new(After: [new("poll")])));
        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));

        Assert.Equal(new[] { "launch", "probe" }, ctx.CommandRunner.ExecutedCommands.Select(request => request.Command));
        Assert.Single(ctx.Store.GetTurnsForSession(snapshot.Track.LeadSessionId!));
        Assert.Single(ctx.AgentRuntime.OpenedSessions.SelectMany(s => s.RecordedInputs),
            input => input.Prompt.WithoutReportState() == "Job finished");
        Assert.Empty(await ctx.Store.TrackWakes.ListAsync(trackId, default));
    }

    [Fact]
    public async Task UnboundedWatchClaimsSingleParentSettlement()
    {
        var clock = new ControllableTimeProvider();
        await using var ctx = new KernelTestContext(timeProvider: clock);
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        ctx.CommandRunner.Handler = (request, _) => Task.FromResult(
            new ShellCommandResult(request.Command == "probe" ? 75 : 0, "", "", false, 1));
        var nextProbe = clock.GetUtcNow().AddSeconds(5);
        await FlowFixture.AddAsync(ctx.Kernel, trackId,
            new FlowNodeSpecDto("launch", new("run", Cmd: "launch")),
            new FlowNodeSpecDto("poll", new("watch", Cmd: "probe", Interval: "5s", Timeout: "never"),
                When: new(After: [new("launch")])));
        await WaitUntilAsync(() => Task.FromResult(clock.HasTimerDueAt(nextProbe)));

        Assert.Empty(await ctx.Store.TrackWakes.ListAsync(trackId, default));
        Assert.Empty(ctx.Store.GetTurnsForSession(snapshot.Track.LeadSessionId!));
    }

    [Theory]
    [InlineData(false, FlowOutcome.Attention)]
    [InlineData(true, FlowOutcome.Blocked)]
    public async Task LaunchFailureWakesLeadWhenWatchRequiresSuccess(bool timedOut, FlowOutcome outcome)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        ctx.CommandRunner.Handler = (_, _) => Task.FromResult(new ShellCommandResult(2, "", "Launch failed", timedOut, 1));
        await FlowFixture.AddAsync(ctx.Kernel, trackId,
            new FlowNodeSpecDto("launch", new("run", Cmd: "launch")),
            new FlowNodeSpecDto("poll", new("watch", Cmd: "probe"), When: new(After: [new("launch")])));
        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));

        Assert.Equal("launch", Assert.Single(ctx.CommandRunner.ExecutedCommands).Command);
        var launch = Assert.Single(await ctx.Kernel.ListTasksAsync(trackId), task => task.TaskKey == "launch");
        Assert.Equal(outcome, launch.Outcome);
        Assert.Equal(TrackWakeStates.Done, (await ReadTaskWakeAsync(ctx, launch)).State);
        Assert.Single(ctx.Store.GetTurnsForSession(snapshot.Track.LeadSessionId!));
    }

    [Fact]
    public async Task CommandChainWakesLeadOnlyForTheLeaf()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        await FlowFixture.AddAsync(ctx.Kernel, trackId,
            new FlowNodeSpecDto("step1", new("run", Cmd: "first")),
            new FlowNodeSpecDto("step2", new("run", Cmd: "second"), When: new(After: [new("step1")])));
        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));

        var wake = Assert.Single(await ctx.Store.TrackWakes.ListAsync(trackId, default));
        var leaf = Assert.Single(await ctx.Kernel.ListTasksAsync(trackId), task => task.TaskKey == "step2");
        Assert.Equal(TrackWakeRequests.TaskSettledKey(leaf.Id, leaf.RunCount), wake.CoalesceKey);
        Assert.Equal(TrackWakeStates.Done, wake.State);
        Assert.Single(ctx.Store.GetTurnsForSession(snapshot.Track.LeadSessionId!));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task CommandJoinClaimsDeferredWakesOnStartOrReleasesThemOnSiblingCancellation(bool cancelSibling)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var leadId = snapshot.Track.LeadSessionId!;
        var first = await FlowFixture.StartWorkerAsync(ctx.Kernel, trackId, FlowFixture.Worker("review-a", "First review"));
        var second = await FlowFixture.StartWorkerAsync(ctx.Kernel, trackId, FlowFixture.Worker("review-b", "Second review"));
        var merging = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.CommandRunner.Handler = async (_, ct) =>
        {
            merging.TrySetResult();
            await release.Task.WaitAsync(ct);
            return new ShellCommandResult(0, "", "", false, 1);
        };
        await FlowFixture.AddAsync(ctx.Kernel, trackId,
            new FlowNodeSpecDto("merge", new("run", Cmd: "merge"), When: new(After: [new("review-a"), new("review-b")])),
            new FlowNodeSpecDto("notify", new("wake", Session: "lead", Prompt: "Merged"), When: new(After: [new("merge")])));

        await ctx.Kernel.CompleteTaskDoneAsync(trackId, first.Session.Id);
        var deferred = await ReadTaskWakeAsync(ctx, first.Task);
        Assert.Equal(TrackWakeStates.Pending, deferred.State);
        Assert.Equal(0, deferred.Attempts);
        Assert.Empty(ctx.Store.GetTurnsForSession(leadId));

        if (cancelSibling)
        {
            await ctx.Kernel.Actors.RemoveAndDisposeAsync(trackId);
            await ctx.Kernel.CancelTaskAsync(trackId, leadId, second.Task.TaskKey, "Aborted", default);
        }
        else
        {
            try
            {
                await ctx.Kernel.CompleteTaskDoneAsync(trackId, second.Session.Id);
                await merging.Task.WaitAsync(TimeSpan.FromSeconds(5));
                foreach (var upstream in new[] { first.Task, second.Task })
                {
                    var wake = await ReadTaskWakeAsync(ctx, upstream);
                    Assert.Equal(TrackWakeStates.Dropped, wake.State);
                    Assert.Equal(TrackWakeReasons.ClaimedByFlowJoin, wake.Reason);
                    Assert.Equal(0, wake.Attempts);
                    Assert.Null(wake.TurnId);
                }
                Assert.Empty(ctx.Store.GetTurnsForSession(leadId));
            }
            finally
            {
                release.TrySetResult();
            }
        }

        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Single(ctx.Store.GetTurnsForSession(leadId));
        var firstWake = await ReadTaskWakeAsync(ctx, first.Task);
        Assert.Equal(deferred.Id, firstWake.Id);
        Assert.Equal(cancelSibling ? TrackWakeStates.Done : TrackWakeStates.Dropped, firstWake.State);
        Assert.Equal(cancelSibling ? 0 : 1, ctx.AgentRuntime.OpenedSessions.SelectMany(s => s.RecordedInputs)
            .Count(input => input.Prompt.WithoutReportState() == "Merged"));
        if (cancelSibling)
            Assert.Empty(ctx.CommandRunner.ExecutedCommands);
    }

    [Fact]
    public async Task JoinRetriesWakeClaimAtSettlementWhenStartCleanupFails()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var leadId = snapshot.Track.LeadSessionId!;
        var first = await FlowFixture.StartWorkerAsync(ctx.Kernel, trackId, FlowFixture.Worker("review-a", "First review"));
        var second = await FlowFixture.StartWorkerAsync(ctx.Kernel, trackId, FlowFixture.Worker("review-b", "Second review"));
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.CommandRunner.Handler = async (_, ct) =>
        {
            started.TrySetResult();
            await release.Task.WaitAsync(ct);
            return new ShellCommandResult(0, "", "", false, 1);
        };
        await FlowFixture.AddAsync(ctx.Kernel, trackId,
            new FlowNodeSpecDto("merge", new("run", Cmd: "merge"), When: new(After: [new("review-a"), new("review-b")])));
        var actor = ctx.Kernel.Actors.GetOrActivate(trackId);

        await ctx.Kernel.CompleteTaskDoneAsync(trackId, first.Session.Id);
        var dropAttempts = 0;
        ctx.Store.OnBeforeMarkWakeDropped = reason =>
        {
            if (reason == TrackWakeReasons.ClaimedByFlowJoin && Interlocked.Increment(ref dropAttempts) == 1)
                throw new IOException("Wake store unavailable after persisting Running");
        };
        try
        {
            await ctx.Kernel.CompleteTaskDoneAsync(trackId, second.Session.Id);
            await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
            var running = Assert.Single(await ctx.Kernel.ListTasksAsync(trackId), task => task.TaskKey == "merge");
            Assert.Equal((TaskRunStatus.Running, 1), (running.Status, running.RunCount));
            Assert.Equal(1, dropAttempts);
            await actor.PokePendingWakesAsync();
            foreach (var upstream in new[] { first.Task, second.Task })
            {
                var wake = await ReadTaskWakeAsync(ctx, upstream);
                Assert.Equal((TrackWakeStates.Pending, 0L), (wake.State, wake.Attempts));
            }
        }
        finally
        {
            release.TrySetResult();
        }

        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Same(actor, ctx.Kernel.Actors.GetOrActivate(trackId));
        Assert.Equal("merge", Assert.Single(ctx.CommandRunner.ExecutedCommands).Command);
        Assert.Equal(2, dropAttempts);
        foreach (var upstream in new[] { first.Task, second.Task })
        {
            var wake = await ReadTaskWakeAsync(ctx, upstream);
            Assert.Equal((TrackWakeStates.Dropped, TrackWakeReasons.ClaimedByFlowJoin, 0L), (wake.State, wake.Reason, wake.Attempts));
        }
        var settled = Assert.Single(await ctx.Kernel.ListTasksAsync(trackId), task => task.TaskKey == "merge");
        Assert.Equal((TaskRunStatus.Done, 1), (settled.Status, settled.RunCount));
        Assert.Equal(TrackWakeStates.Done, (await ReadTaskWakeAsync(ctx, settled)).State);
        Assert.Single(ctx.Store.GetTurnsForSession(leadId));
    }

    [Theory]
    [InlineData(TaskRunStatus.Running, true)]
    [InlineData(TaskRunStatus.Verifying, true)]
    [InlineData(TaskRunStatus.Done, true)]
    [InlineData(TaskRunStatus.Failed, true)]
    [InlineData(TaskRunStatus.Failed, false)]
    public async Task RehydratedCommandJoinClaimsUpstreamWakesOnlyIfItStarted(TaskRunStatus status, bool started)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var first = await FlowFixture.StartWorkerAsync(ctx.Kernel, trackId, FlowFixture.Worker("review-a", "First review"));
        var second = await FlowFixture.StartWorkerAsync(ctx.Kernel, trackId, FlowFixture.Worker("review-b", "Second review"));
        await FlowFixture.AddAsync(ctx.Kernel, trackId,
            new FlowNodeSpecDto("merge", new("run", Cmd: "merge"), When: new(After: [new("review-a"), new("review-b")])));
        await ctx.Kernel.CompleteTaskDoneAsync(trackId, first.Session.Id);
        var merge = Assert.Single(await ctx.Kernel.ListTasksAsync(trackId), task => task.TaskKey == "merge");
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(trackId);

        // Recreate the persisted state before the upstream wakes were either claimed or delivered.
        await ctx.Store.SettleTaskAsync(second.Task with { Status = TaskRunStatus.Done, Outcome = FlowOutcome.Ok }, null, default);
        await ctx.Store.UpsertTaskAsync(merge with
        {
            Status = status, Ready = true, RunCount = 1,
            StartedAtMs = started ? ctx.Time.GetUtcNow().ToUnixTimeMilliseconds() : null,
            TriggerRunKey = "review-a#1,review-b#1"
        }, null, default);
        var actor = ctx.Kernel.Actors.GetOrActivate(trackId);
        await actor.PokePendingWakesAsync();
        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
        foreach (var upstream in new[] { first.Task, second.Task })
            Assert.Equal(started ? TrackWakeReasons.ClaimedByFlowJoin : TrackWakeReasons.Delivered,
                (await ReadTaskWakeAsync(ctx, upstream)).Reason);

        Assert.Empty(ctx.CommandRunner.ExecutedCommands);
    }

    [Fact]
    public async Task FailedNonLeadWakeJoinNotifiesLeadWhenSettlementRetryClaimsItsUpstreamWakes()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var target = (await ctx.Kernel.CreateSessionAsync(trackId, new(), "target", Human, default)).Receipt.Session;
        var first = await FlowFixture.StartWorkerAsync(ctx.Kernel, trackId, FlowFixture.Worker("review-a", "First review"));
        var second = await FlowFixture.StartWorkerAsync(ctx.Kernel, trackId, FlowFixture.Worker("review-b", "Second review"));
        ctx.AgentRuntime.OnBeforeOpenSession = spec =>
        {
            if (spec.StateKey == target.Id)
                throw new IOException("Could not open wake target");
        };
        var dropAttempts = 0;
        ctx.Store.OnBeforeMarkWakeDropped = reason =>
        {
            if (reason == TrackWakeReasons.ClaimedByFlowJoin && Interlocked.Increment(ref dropAttempts) == 1)
                throw new IOException("Transient failure claiming upstream wakes");
        };
        await FlowFixture.AddAsync(ctx.Kernel, trackId, new FlowNodeSpecDto("notify",
            new("wake", Session: target.Id, Prompt: "Both reviews finished"), When: new(After: [new("review-a"), new("review-b")])));

        await ctx.Kernel.CompleteTaskDoneAsync(trackId, first.Session.Id);
        await ctx.Kernel.CompleteTaskDoneAsync(trackId, second.Session.Id);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));

        foreach (var upstream in new[] { first.Task, second.Task })
            Assert.Equal(TrackWakeReasons.ClaimedByFlowJoin, (await ReadTaskWakeAsync(ctx, upstream)).Reason);
        var failed = Assert.Single(await ctx.Kernel.ListTasksAsync(trackId), task => task.TaskKey == "notify");
        Assert.Equal((TaskRunStatus.Failed, FlowOutcome.Attention), (failed.Status, failed.Outcome));
        Assert.Equal(TrackWakeStates.Done, (await ReadTaskWakeAsync(ctx, failed)).State);
        Assert.Single(ctx.Store.GetTurnsForSession(snapshot.Track.LeadSessionId!));
    }

    [Theory]
    [InlineData("startup", true)]
    [InlineData("rpc", true)]
    [InlineData("rpc", false)]
    [InlineData("timeout", true)]
    [InlineData("unreachable-join", true)]
    public async Task FailedExplicitWakeAfterWatchWakesLead(string failure, bool wakeTargetsLead)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var leadId = snapshot.Track.LeadSessionId!;
        var targetId = leadId;
        if (!wakeTargetsLead)
        {
            var target = (await ctx.Kernel.CreateSessionAsync(trackId, new(), "target", Human, default)).Receipt.Session;
            await ctx.Kernel.Actors.RemoveAndDisposeAsync(trackId);
            await ctx.Store.UpsertSessionAsync(target with { ParentSessionId = leadId, SpawnDepth = 1, NotifyParent = "none" }, null, default);
            targetId = target.Id;
        }
        var attempts = 0;
        if (failure is "startup" or "timeout")
            ctx.AgentRuntime.OnBeforeOpenSession = spec =>
            {
                if (spec.StateKey == targetId && Interlocked.Increment(ref attempts) == 1)
                    throw failure == "timeout"
                        ? new OperationCanceledException("Internal provider startup timed out")
                        : new IOException("Could not start the explicit wake");
            };
        else
            ctx.AgentRuntime.TurnScript = (_, input, ct) => ReplyAsync(input, ct);
        List<FlowNodeSpecDto> nodes =
        [
            new FlowNodeSpecDto("poll", new("watch", Cmd: "probe")),
            new FlowNodeSpecDto("notify", new("wake", Session: targetId, Prompt: "Explicit wake"), When: new(After: [new("poll")]))
        ];
        if (failure == "unreachable-join")
        {
            nodes.Add(new("sibling", new("run", Cmd: "sibling"), Canceled: true));
            nodes.Add(new("recover", new("run", Cmd: "recover"), When: new(After: [new("notify", "attention"), new("sibling")])));
        }
        await FlowFixture.AddAsync(ctx.Kernel, trackId, [.. nodes]);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));

        var wake = Assert.Single(await ctx.Store.TrackWakes.ListAsync(trackId, default));
        var notify = Assert.Single(await ctx.Kernel.ListTasksAsync(trackId), task => task.TaskKey == "notify");
        Assert.Equal(TaskRunStatus.Failed, notify.Status);
        Assert.Equal(FlowOutcome.Attention, notify.Outcome);
        Assert.Equal(TrackWakeRequests.TaskSettledKey(notify.Id, notify.RunCount), wake.CoalesceKey);
        Assert.Equal(TrackWakeStates.Done, wake.State);
        Assert.Equal(1, wake.Attempts);
        Assert.Single(ctx.AgentRuntime.OpenedSessions.Where(s => s.LaunchSpec.StateKey == leadId).SelectMany(s => s.RecordedInputs),
            input => input.Prompt.WithoutReportState().Contains("Task 'notify'", StringComparison.Ordinal));

        static async IAsyncEnumerable<UnifiedAgentEvent> ReplyAsync(TurnInput input, [EnumeratorCancellation] CancellationToken ct)
        {
            await Task.Yield();
            ct.ThrowIfCancellationRequested();
            if (input.Prompt.WithoutReportState() == "Explicit wake")
                yield return new UnifiedAgentEvent.TurnError("OAR_RPC_ERROR", "Process exited before delivery", false,
                    IsConclusive: true, BeforePrompt: false);
            else
                yield return new UnifiedAgentEvent.TurnCompleted(null);
        }
    }

    [Fact]
    public async Task CronSettlementWakesLeadWhenRepeatingWatchHasPaused()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        ctx.CommandRunner.Handler = (request, _) => Task.FromResult(
            new ShellCommandResult(request.Command == "probe" ? 2 : 0, "", "", false, 1));
        await FlowFixture.AddAsync(ctx.Kernel, trackId,
            new FlowNodeSpecDto("tick", new("run", Cmd: "tick"), When: new(Cron: "0 * * * *", Tz: "UTC")),
            new FlowNodeSpecDto("poll", new("watch", Cmd: "probe", Repeat: true), When: new(After: [new("tick")])));

        for (var occurrence = 0; occurrence < 2; occurrence++)
        {
            ctx.Time.Advance(TimeSpan.FromHours(1));
            Assert.Single(await ctx.Kernel.FireDueTrackSchedulesAsync(ctx.Time.GetUtcNow().ToUnixTimeMilliseconds()));
            await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
        }

        var tasks = await ctx.Kernel.ListTasksAsync(trackId);
        var tick = Assert.Single(tasks, task => task.TaskKey == "tick");
        var watch = Assert.Single(tasks, task => task.TaskKey == "poll");
        Assert.Equal((2, FlowOutcome.Ok), (tick.RunCount, tick.Outcome));
        Assert.Equal((1, FlowOutcome.Attention), (watch.RunCount, watch.Outcome));
        Assert.Equal(TrackWakeStates.Done, (await ReadTaskWakeAsync(ctx, tick)).State);
        Assert.Single(ctx.CommandRunner.ExecutedCommands, request => request.Command == "probe");
    }

    [Fact]
    public async Task CronStartupPersistenceFailureWakesLeadAfterDownstreamConsumedPriorRun()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        await FlowFixture.AddAsync(ctx.Kernel, trackId,
            new FlowNodeSpecDto("tick", new("run", Cmd: "tick"), When: new(Cron: "0 * * * *", Tz: "UTC")),
            new FlowNodeSpecDto("next", new("run", Cmd: "next"), When: new(After: [new("tick", "any")])));
        await FireNextAsync();
        ctx.Store.OnBeforeUpsertTask = (task, _) =>
        {
            if (task.TaskKey == "tick" && task.Status == TaskRunStatus.Running)
                throw new IOException("Could not persist cron startup");
        };
        await FireNextAsync();

        var tasks = await ctx.Kernel.ListTasksAsync(trackId);
        var tick = Assert.Single(tasks, task => task.TaskKey == "tick");
        var next = Assert.Single(tasks, task => task.TaskKey == "next");
        Assert.Equal((1, FlowOutcome.Attention), (tick.RunCount, tick.Outcome));
        Assert.Equal((1, "tick#1"), (next.RunCount, next.TriggerRunKey));
        var wake = Assert.Single(await ctx.Store.TrackWakes.ListAsync(trackId, default),
            row => row.CoalesceKey?.StartsWith($"task:{tick.Id}:1:start:", StringComparison.Ordinal) == true);
        Assert.Equal(TrackWakeStates.Done, wake.State);
        Assert.Single(ctx.CommandRunner.ExecutedCommands, request => request.Command == "next");

        async Task FireNextAsync()
        {
            ctx.Time.Advance(TimeSpan.FromHours(1));
            Assert.Single(await ctx.Kernel.FireDueTrackSchedulesAsync(ctx.Time.GetUtcNow().ToUnixTimeMilliseconds()));
            await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task CommandDataOutputFailureWakesLeadOnlyIfUnclaimed(bool handled)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        ctx.CommandRunner.Handler = (request, _) => Task.FromResult(
            new ShellCommandResult(request.Command == "fetch" ? 2 : 0, "", "", false, 1));
        var fetch = new FlowNodeSpecDto("fetch", new("run", Cmd: "fetch", Into: new("data", "replace")));
        var recover = new FlowNodeSpecDto("recover", new("run", Cmd: "recover"), When: new(After: [new("fetch", "attention")]));
        await FlowFixture.AddAsync(ctx.Kernel, trackId, handled ? [fetch, recover] : [fetch]);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));

        var tasks = await ctx.Kernel.ListTasksAsync(trackId);
        Assert.Equal(FlowOutcome.Attention, Assert.Single(tasks, task => task.TaskKey == "fetch").Outcome);
        var leaf = Assert.Single(tasks, task => task.TaskKey == (handled ? "recover" : "fetch"));
        var wake = Assert.Single(await ctx.Store.TrackWakes.ListAsync(trackId, default));
        Assert.Equal(TrackWakeRequests.TaskSettledKey(leaf.Id, leaf.RunCount), wake.CoalesceKey);
        Assert.Equal(TrackWakeStates.Done, wake.State);
        Assert.Single(ctx.Store.GetTurnsForSession(snapshot.Track.LeadSessionId!));
    }
}

using System.Runtime.CompilerServices;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Ports;
using Perga.Kernel.Tests.Fakes;
using Perga.PolicyVm;

namespace Perga.Kernel.Tests;

public sealed class TrackWakeSchedulingTests
{
    private static readonly InteropPrincipal Human = new InteropPrincipal.Human();
    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(5);
    private static TaskCompletionSource Signal() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    private static async IAsyncEnumerable<UnifiedAgentEvent> Hold(TaskCompletionSource started, Task release,
        [EnumeratorCancellation] CancellationToken ct)
    {
        yield return new UnifiedAgentEvent.TextDelta("running");
        started.TrySetResult();
        await release.WaitAsync(ct);
        yield return new UnifiedAgentEvent.TurnCompleted(null);
    }

    private static async Task UntilAsync(Func<Task<bool>> condition)
    {
        using var timeout = new CancellationTokenSource(Deadline);
        while (!await condition()) await Task.Delay(5, timeout.Token);
    }

    private static async Task<(string Track, string Lead, ScriptableFakeAgentSession Provider)> StartBusyLeadAsync(
        KernelTestContext ctx, Task release)
    {
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var lead = snapshot.Track.LeadSessionId!;
        var started = Signal();
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Hold(started, release, ct);
        await ctx.Kernel.SendSessionMessageAsync(lead, new("start", "start"), Human, default);
        await started.Task.WaitAsync(Deadline);
        // Drain the acceptance poke before callers stage a batch.
        await ctx.Kernel.Actors.GetOrActivate(snapshot.Track.Id).EnqueueAsync(_ => Task.CompletedTask);
        return (snapshot.Track.Id, lead, Assert.Single(ctx.AgentRuntime.OpenedSessions));
    }

    [Theory]
    [InlineData("queue")]
    [InlineData("approval")]
    [InlineData("draining")]
    [InlineData("unsupported")]
    [InlineData("disabled")]
    public async Task ActiveWakeRespectsPriorityAndAdmission(string gate)
    {
        await using var ctx = new KernelTestContext(new()
        {
            ActiveTurnWakeSteerDelay = gate == "disabled" ? Timeout.InfiniteTimeSpan : TimeSpan.Zero
        });
        var release = Signal();
        var (id, lead, provider) = await StartBusyLeadAsync(ctx, release.Task);
        try
        {
            switch (gate)
            {
                case "queue":
                    await ctx.Kernel.SendSessionMessageAsync(lead, new("queued", "later", Mode: "queue"), Human, default);
                    break;
                case "approval":
                    ctx.AgentRuntime.TurnScript = (_, _, ct) => Approval(ct);
                    await FlowFixture.StartWorkerAsync(ctx.Kernel, id, FlowFixture.Worker("review", "Review"));
                    await UntilAsync(async () => (await ctx.Kernel.GetTrackAggregateAsync(id)).PendingApprovals.Any(a => a.DelegateSessionId == lead));
                    break;
                case "draining":
                    ctx.Kernel.DispatchAdmission.SetDraining(true);
                    break;
                case "unsupported":
                    provider.SupportsNativeSteer = false;
                    break;
            }
            await AssertPendingAsync(ctx, id, lead, provider);
            if (gate == "approval")
            {
                var approval = Assert.Single((await ctx.Kernel.GetTrackAggregateAsync(id)).PendingApprovals);
                await ctx.Kernel.RespondInteractionAsync(approval.SessionId, approval.Id, new(approval.ExecutionId, "approve"), Human, default);
                await UntilAsync(() => Task.FromResult(!provider.SteeredMessages.IsEmpty));
                Assert.Equal("notice", Assert.Single(provider.SteeredMessages));
            }
        }
        finally { release.TrySetResult(); }

        async IAsyncEnumerable<UnifiedAgentEvent> Approval([EnumeratorCancellation] CancellationToken ct)
        {
            yield return new UnifiedAgentEvent.ApprovalRequested("review-approval", "shell", TestJson.Parse("{}"));
            await release.Task.WaitAsync(ct);
            yield return new UnifiedAgentEvent.TurnCompleted(null);
        }
    }

    private static async Task AssertPendingAsync(KernelTestContext ctx, string id, string target, ScriptableFakeAgentSession provider)
    {
        await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "notice") with { TargetSessionId = target }, default);
        await ctx.Kernel.Actors.GetOrActivate(id).PokePendingWakesAsync();
        var wake = Assert.Single(await ctx.Store.TrackWakes.ListAsync(id, default), w => w.TargetSessionId == target);
        Assert.Equal(("pending", 0L), (wake.State, wake.Attempts));
        Assert.Empty(provider.SteeredMessages);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task FrozenOrPausedWorkerKeepsTargetedWakePending(bool paused)
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        var gate = Signal();
        var release = Signal();
        var started = Signal();
        ctx.CommandRunner.Handler = async (_, ct) =>
        {
            gate.TrySetResult();
            await release.Task.WaitAsync(ct);
            return new(0, "", "", false, 1);
        };
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Hold(started, release.Task, ct);
        var worker = await FlowFixture.StartWorkerAsync(ctx.Kernel, id, FlowFixture.Worker("worker", "inspect", gate: "verify"));
        var target = worker.Session.Id;
        Task? finish = null;
        try
        {
            await started.Task.WaitAsync(Deadline);
            var provider = Assert.Single(ctx.AgentRuntime.OpenedSessions);
            if (paused)
            {
                var turn = (await ctx.Kernel.GetSessionItemsAsync(target, new(), Human, default)).ActiveTurn!;
                await ctx.Kernel.ControlSessionAsync(target, new("stop", TurnId: turn.Id), Human, default);
                await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(Deadline);
                Assert.True((await ctx.Kernel.GetSessionItemsAsync(target, new(), Human, default)).WorkerPaused);
            }
            else
            {
                finish = ctx.Kernel.CompleteTaskDoneAsync(id, target);
                await gate.Task.WaitAsync(Deadline);
            }
            await AssertPendingAsync(ctx, id, target, provider);
        }
        finally { release.TrySetResult(); }
        if (finish is not null) await finish.WaitAsync(Deadline);
    }

    [Fact]
    public async Task ExplicitFlowWakeDefersTaskSettlementDuringActiveLeadTurn()
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        var lead = snapshot.Track.LeadSessionId!;
        var worker = await FlowFixture.StartWorkerAsync(ctx.Kernel, id, FlowFixture.Worker("review", "Review"));
        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(Deadline);
        await FlowFixture.AddAsync(ctx.Kernel, id, new FlowNodeSpecDto("notify", new("wake", Session: "lead", Prompt: "Ready"),
            When: new(After: [new("review", "any")])));
        var release = Signal();
        var started = Signal();
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Hold(started, release.Task, ct);
        try
        {
            await ctx.Kernel.SendSessionMessageAsync(lead, new("busy", "busy"), Human, default);
            await started.Task.WaitAsync(Deadline);
            await ctx.Kernel.CompleteTaskDoneAsync(id, worker.Session.Id, outcome: FlowOutcome.Attention);
            await ctx.Kernel.Actors.GetOrActivate(id).PokePendingWakesAsync();
            var wake = Assert.Single(await ctx.Store.TrackWakes.ListAsync(id, default), w => w.Kind == "task_settled");
            Assert.Equal(("pending", 0L), (wake.State, wake.Attempts));
            Assert.Empty(ctx.AgentRuntime.OpenedSessions.SelectMany(s => s.SteeredMessages));

            // The older task wake becomes eligible after the provider refuses a newer mail.
            var provider = Assert.Single(ctx.AgentRuntime.OpenedSessions, s => s.LaunchSpec.StateKey == lead);
            provider.SteerResult = SteerDelivery.Declined;
            await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "later"), default);
            await ctx.Kernel.Actors.GetOrActivate(id).PokePendingWakesAsync();
            await UntilAsync(async () => !provider.SteeredMessages.IsEmpty &&
                (await ctx.Store.TrackWakes.ListAsync(id, default)).Last().State == "pending");
            provider.SteerResult = SteerDelivery.Accepted;
            await ctx.Kernel.CancelTaskAsync(id, lead, "notify", "Superseded", default);
            await UntilAsync(async () => (await ctx.Store.TrackWakes.ListAsync(id, default)).Single(w => w.Id == wake.Id).State == "done");
            Assert.Equal(new[] { "later", TrackWakePayload.Parse(wake.PayloadJson).Prompt + "\n\nlater" }, provider.SteeredMessages);
        }
        finally { release.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(Deadline);
    }

    [Fact]
    public void WakeDelayAcceptsZeroAndInfiniteAndNormalizesInvalidValues()
    {
        foreach (var value in new[] { TimeSpan.Zero, Timeout.InfiniteTimeSpan, TimeSpan.FromMinutes(1) })
            Assert.Equal(value, new KernelOptions { ActiveTurnWakeSteerDelay = value }.ActiveTurnWakeSteerDelay);
        foreach (var value in new[] { TimeSpan.FromSeconds(-1), TimeSpan.MaxValue })
            Assert.Equal(TimeSpan.FromSeconds(10), new KernelOptions { ActiveTurnWakeSteerDelay = value }.ActiveTurnWakeSteerDelay);
    }

    [Fact]
    public async Task RepeatedDeclinesRefundAttemptsAndIdleTurnDelivers()
    {
        var clock = new TrackFlowTests.ControllableTimeProvider();
        await using var ctx = new KernelTestContext(timeProvider: clock);
        ctx.Store.WakeClock = clock;
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        var lead = snapshot.Track.LeadSessionId!;
        var actor = ctx.Kernel.Actors.GetOrActivate(id);
        var wakes = ctx.Store.TrackWakes;
        var started = Signal();
        var release = Signal();
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Hold(started, release.Task, ct);
        await ctx.Kernel.SendSessionMessageAsync(lead, new("first", "first"), Human, default);
        await started.Task.WaitAsync(Deadline);
        var provider = Assert.Single(ctx.AgentRuntime.OpenedSessions);
        var calls = 0;
        provider.SteerHandler = (_, _) =>
        {
            Interlocked.Increment(ref calls);
            return Task.FromResult(SteerDelivery.Declined);
        };

        await wakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "notice"), default);
        await actor.PokePendingWakesAsync();
        try
        {
            for (var i = 1; i <= 4; i++)
            {
                clock.Advance(TimeSpan.FromSeconds(10));
                await UntilAsync(async () => Volatile.Read(ref calls) >= i && (await wakes.ListAsync(id, default)).Single().State == "pending");
                var row = Assert.Single(await wakes.ListAsync(id, default));
                Assert.Equal(0, row.Attempts);
                Assert.Null(row.TurnId);
                Assert.Equal(i, calls);
                await actor.PokePendingWakesAsync();
                if (i == 4) break;
                await ctx.Kernel.SendSessionMessageAsync(lead, new("next", $"next-{i}", Mode: "queue"), Human, default);
                started = Signal();
                var previous = release;
                release = Signal();
                previous.SetResult();
                await started.Task.WaitAsync(Deadline);
            }
        }
        finally { release.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(Deadline);
        Assert.Equal(4, calls);
        Assert.Equal(5, ctx.Store.GetTurnsForSession(lead).Count);
        var delivered = Assert.Single(await wakes.ListAsync(id, default));
        Assert.Equal(("done", 1L), (delivered.State, delivered.Attempts));
    }

    [Fact]
    public async Task ResumeAfterPreWriteDrainRetriesOnSameTurn()
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var release = Signal();
        var (id, lead, provider) = await StartBusyLeadAsync(ctx, release.Task);
        var actor = ctx.Kernel.Actors.GetOrActivate(id);
        var wakes = ctx.Store.TrackWakes;
        provider.WaitForSteerWrite = _ =>
        {
            provider.WaitForSteerWrite = null;
            ctx.Kernel.DispatchAdmission.SetDraining(true);
            return Task.CompletedTask;
        };
        try
        {
            await wakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "resume"), default);
            await actor.PokePendingWakesAsync();
            await UntilAsync(async () => (await wakes.ListAsync(id, default)).Single().State == "pending");
            Assert.Empty(provider.SteeredMessages);
            Assert.Equal(0, Assert.Single(await wakes.ListAsync(id, default)).Attempts);
            ctx.Kernel.DispatchAdmission.SetDraining(false);
            await actor.ResumeSchedulingAsync();
            await UntilAsync(async () => (await wakes.ListAsync(id, default)).Single().State == "done");
            Assert.Equal("resume", Assert.Single(provider.SteeredMessages));
            Assert.Equal(Assert.Single(ctx.Store.GetTurnsForSession(lead)).Id, Assert.Single(await wakes.ListAsync(id, default)).TurnId);
        }
        finally { release.TrySetResult(); }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task PreWriteFailureWaitsForAnotherPokeBeforeRetrying(bool returnDeclined)
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var release = Signal();
        var (id, lead, provider) = await StartBusyLeadAsync(ctx, release.Task);
        var actor = ctx.Kernel.Actors.GetOrActivate(id);
        var wakes = ctx.Store.TrackWakes;
        if (returnDeclined) provider.DeclineBeforeSteerWrite = true;
        else provider.WaitForSteerWrite = _ =>
        {
            provider.WaitForSteerWrite = null;
            throw new IOException("unavailable before write");
        };
        try
        {
            await wakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "notice"), default);
            await actor.PokePendingWakesAsync();
            await UntilAsync(async () => (await wakes.ListAsync(id, default)).Single().State != "delivering");
            await actor.EnqueueAsync(_ => Task.CompletedTask);
            var refunded = Assert.Single(await wakes.ListAsync(id, default));
            Assert.Equal(("pending", 0L), (refunded.State, refunded.Attempts));
            Assert.Empty(provider.SteeredMessages);
            provider.DeclineBeforeSteerWrite = false;
            await actor.PokePendingWakesAsync();
            await UntilAsync(async () => (await wakes.ListAsync(id, default)).Single().State == "done");
            Assert.Equal(Assert.Single(ctx.Store.GetTurnsForSession(lead)).Id, Assert.Single(await wakes.ListAsync(id, default)).TurnId);
            Assert.Single(provider.SteeredMessages);
        }
        finally { release.TrySetResult(); }
    }

    [Fact]
    public async Task TransientRefundFailureRetriesWithoutResending()
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var release = Signal();
        var (id, _, provider) = await StartBusyLeadAsync(ctx, release.Task);
        provider.SteerResult = SteerDelivery.Declined;
        var writes = 0;
        ctx.Store.BeforeWakeRelease = () =>
        {
            if (Interlocked.Increment(ref writes) == 1) throw new IOException("temporary refund failure");
        };
        try
        {
            var wakes = ctx.Store.TrackWakes;
            await wakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "notice"), default);
            await ctx.Kernel.Actors.GetOrActivate(id).PokePendingWakesAsync();
            await UntilAsync(async () => (await wakes.ListAsync(id, default)).Single().State == "pending");
            Assert.Equal(2, writes);
            Assert.Equal(0, Assert.Single(await wakes.ListAsync(id, default)).Attempts);
            Assert.Single(provider.SteeredMessages);
        }
        finally { release.TrySetResult(); }
    }

    [Fact]
    public async Task WakeClaimFailureAtAcceptanceDoesNotFailForegroundTurn()
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        var lead = snapshot.Track.LeadSessionId!;
        var running = Signal();
        var accept = Signal();
        var fault = Signal();
        var release = Signal();
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Stream(ct);
        async IAsyncEnumerable<UnifiedAgentEvent> Stream([EnumeratorCancellation] CancellationToken ct)
        {
            running.SetResult();
            await accept.Task.WaitAsync(ct);
            yield return new UnifiedAgentEvent.TurnAccepted("initial");
            yield return new UnifiedAgentEvent.TextDelta("still running");
            await release.Task.WaitAsync(ct);
            yield return new UnifiedAgentEvent.TurnCompleted(null);
        }
        var input = await ctx.Kernel.SendSessionMessageAsync(lead, new("busy", "busy"), Human, default);
        try
        {
            await running.Task.WaitAsync(Deadline);
            await ctx.Kernel.Actors.GetOrActivate(id).EnqueueAsync(_ => Task.CompletedTask);
            ctx.AgentRuntime.TurnScript = null;
            await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "notice"), default);
            ctx.Store.BeforeWakeClaim = () =>
            {
                ctx.Store.BeforeWakeClaim = null;
                fault.TrySetResult();
                throw new IOException("claim failed");
            };
            accept.SetResult();
            await fault.Task.WaitAsync(Deadline);
            await UntilAsync(async () => (await ctx.Kernel.GetSessionItemsAsync(lead, new(), Human, default)).Activity?.Text == "still running");
            Assert.Equal("running", Assert.Single(ctx.Store.GetTurnsForSession(lead)).Status);
        }
        finally { release.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(Deadline);
        Assert.Equal("completed", ctx.Store.GetTurnsForSession(lead).Single(t => t.Id == input.TurnId).Status);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ShutdownDrainsQueuedRefundWithoutAdmittingNewWork(bool readyFlow)
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var release = Signal();
        var (id, lead, provider) = await StartBusyLeadAsync(ctx, release.Task);
        var actor = ctx.Kernel.Actors.GetOrActivate(id);
        var entered = Signal();
        var decline = Signal();
        var busy = Signal();
        var drain = Signal();
        provider.SteerHandler = async (_, ct) =>
        {
            entered.SetResult();
            await decline.Task.WaitAsync(ct);
            return SteerDelivery.Declined;
        };
        try
        {
            foreach (var kind in new[] { "mail", "schedule" })
                await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, kind, null, kind), default);
            await actor.PokePendingWakesAsync();
            await entered.Task.WaitAsync(Deadline);
            if (readyFlow)
                await FlowFixture.AddAsync(ctx.Kernel, id, new FlowNodeSpecDto("notify", new("wake", Session: "lead", Prompt: "ready")));
            release.SetResult();
            await UntilAsync(() => Task.FromResult(!actor.IsSessionOrTaskRunning));
            var held = actor.EnqueueAsync(_ => { busy.SetResult(); return drain.Task; });
            await busy.Task.WaitAsync(Deadline);
            decline.SetResult();
            await UntilAsync(() => Task.FromResult(actor.QueuedMailboxOperations >= 2));
            var queuedResume = actor.ResumeSchedulingAsync();
            var disposing = ctx.Kernel.Actors.RemoveAndDisposeAsync(id);
            drain.SetResult();
            await Task.WhenAll(held, queuedResume, disposing).WaitAsync(Deadline);
            var rows = await ctx.Store.TrackWakes.ListAsync(id, default);
            Assert.Equal(2, rows.Count);
            Assert.All(rows, row => Assert.Equal(("pending", 0L), (row.State, row.Attempts)));
            Assert.Single(ctx.Store.GetTurnsForSession(lead));
            if (readyFlow) Assert.Equal(TaskRunStatus.Pending, Assert.Single((await ctx.Store.LoadTrackAggregateAsync(id, default))!.Tasks).Status);
        }
        finally { release.TrySetResult(); decline.TrySetResult(); drain.TrySetResult(); }
    }

    [Fact]
    public async Task InitialAcceptanceRetriesSteerDeclinedDuringStartup()
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        var lead = snapshot.Track.LeadSessionId!;
        var running = Signal();
        var accept = Signal();
        var release = Signal();
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Stream(ct);
        async IAsyncEnumerable<UnifiedAgentEvent> Stream([EnumeratorCancellation] CancellationToken ct)
        {
            running.SetResult();
            await accept.Task.WaitAsync(ct);
            yield return new UnifiedAgentEvent.TurnAccepted("initial");
            await release.Task.WaitAsync(ct);
            yield return new UnifiedAgentEvent.TurnCompleted(null);
        }
        try
        {
            await ctx.Kernel.SendSessionMessageAsync(lead, new("busy", "busy"), Human, default);
            await running.Task.WaitAsync(Deadline);
            var provider = Assert.Single(ctx.AgentRuntime.OpenedSessions);
            provider.SteerHandler = (_, _) => Task.FromResult(accept.Task.IsCompleted ? SteerDelivery.Accepted : SteerDelivery.Declined);
            var wakes = ctx.Store.TrackWakes;
            await wakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "notice"), default);
            await ctx.Kernel.Actors.GetOrActivate(id).PokePendingWakesAsync();
            await UntilAsync(async () => !provider.SteeredMessages.IsEmpty && (await wakes.ListAsync(id, default)).Single().State == "pending");
            accept.SetResult();
            await UntilAsync(async () => (await wakes.ListAsync(id, default)).Single().State == "done");
            Assert.Equal(new[] { "notice", "notice" }, provider.SteeredMessages);
            Assert.Equal(1, Assert.Single(await wakes.ListAsync(id, default)).Attempts);
        }
        finally { release.TrySetResult(); }
    }

    [Fact]
    public async Task AcceptedSteerRetriesOnlyMarkDoneAndPublishesLiveSessionUpdate()
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var release = Signal();
        var (id, lead, provider) = await StartBusyLeadAsync(ctx, release.Task);
        using var events = ctx.EventHub.Subscribe(id);
        var writes = 0;
        ctx.Store.BeforeWakeDone = () =>
        {
            if (Interlocked.Increment(ref writes) == 1) throw new IOException("transient write failure");
        };
        try
        {
            await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "notice"), default);
            await ctx.Kernel.Actors.GetOrActivate(id).PokePendingWakesAsync();
            using var deadline = new CancellationTokenSource(Deadline);
            EventEnvelopeDto evt;
            do { evt = await events.Reader.ReadAsync(deadline.Token); } while (evt.Kind != "session.updated");
            Assert.Equal(lead, evt.Payload.GetProperty("id").GetString());
            Assert.Equal("running", evt.Payload.GetProperty("status").GetString());
            Assert.Contains(ctx.Store.PersistedEvents, stored => stored.EventId == evt.EventId);
            Assert.Contains(await ctx.Store.ListSessionItemsAsync(lead), item => item.Payload.TryGetProperty("steered", out _));
            Assert.Equal("done", Assert.Single(await ctx.Store.TrackWakes.ListAsync(id, default)).State);
            Assert.Equal(2, writes);
            Assert.Equal("notice", Assert.Single(provider.SteeredMessages));
        }
        finally { release.TrySetResult(); }
    }

    [Fact]
    public async Task PendingFlowWakeRunsWhenSteerOutlivesTurn()
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var release = Signal();
        var (id, lead, provider) = await StartBusyLeadAsync(ctx, release.Task);
        var actor = ctx.Kernel.Actors.GetOrActivate(id);
        var entered = Signal();
        var finish = Signal();
        provider.SteerHandler = async (_, ct) =>
        {
            entered.SetResult();
            await finish.Task.WaitAsync(ct);
            return SteerDelivery.Accepted;
        };
        try
        {
            await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "notice"), default);
            await actor.PokePendingWakesAsync();
            await entered.Task.WaitAsync(Deadline);
            await FlowFixture.AddAsync(ctx.Kernel, id, new FlowNodeSpecDto("notify", new("wake", Session: "lead", Prompt: "ready")));
            release.SetResult();
            await UntilAsync(() => Task.FromResult(!actor.IsSessionOrTaskRunning));
            var task = Assert.Single(await ctx.Kernel.ListTasksAsync(id));
            Assert.Equal((TaskRunStatus.Pending, true), (task.Status, task.Ready));
            Assert.Single(ctx.Store.GetTurnsForSession(lead));
        }
        finally { release.TrySetResult(); finish.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(Deadline);
        Assert.Equal(TaskRunStatus.Done, Assert.Single(await ctx.Kernel.ListTasksAsync(id)).Status);
        Assert.Equal("ready", ctx.Store.GetTurnsForSession(lead).Last().Input.GetProperty("prompt").GetString());
        Assert.Equal(2, provider.RecordedInputs.Count);
    }

    [Fact]
    public async Task DeclinedDynamicWakeFollowsLeadChangedDuringSteer()
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var release = Signal();
        var (id, _, provider) = await StartBusyLeadAsync(ctx, release.Task);
        var next = (await ctx.Kernel.CreateSessionAsync(id, new(), "next", Human, default)).Receipt.Session;
        var entered = Signal();
        var decline = Signal();
        provider.SteerHandler = async (_, ct) =>
        {
            entered.SetResult();
            await decline.Task.WaitAsync(ct);
            return SteerDelivery.Declined;
        };
        try
        {
            await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "notice"), default);
            await ctx.Kernel.Actors.GetOrActivate(id).PokePendingWakesAsync();
            await entered.Task.WaitAsync(Deadline);
            await ctx.Kernel.PatchTrackAsync(id, new(LeadSessionId: next.Id));
            decline.SetResult();
            await UntilAsync(async () => (await ctx.Store.TrackWakes.ListAsync(id, default)).Single().State == "done");
            var turn = Assert.Single(ctx.Store.GetTurnsForSession(next.Id));
            Assert.Equal("notice", turn.Input.GetProperty("prompt").GetString());
            Assert.Equal(turn.Id, Assert.Single(await ctx.Store.TrackWakes.ListAsync(id, default)).TurnId);
        }
        finally { decline.TrySetResult(); release.TrySetResult(); }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task EachPendingWakeGetsItsFullObservationWindow(bool dismissOldest)
    {
        var clock = new TrackFlowTests.ControllableTimeProvider();
        await using var ctx = new KernelTestContext(timeProvider: clock);
        ctx.Store.WakeClock = clock;
        var release = Signal();
        var (id, lead, provider) = await StartBusyLeadAsync(ctx, release.Task);
        var actor = ctx.Kernel.Actors.GetOrActivate(id);
        var wakes = ctx.Store.TrackWakes;
        try
        {
            await wakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "mail"), default);
            await actor.PokePendingWakesAsync();
            var mail = Assert.Single(await wakes.ListAsync(id, default));
            clock.Advance(TimeSpan.FromSeconds(9));
            var parent = await ctx.AuthorizeAsync(ctx.RuntimeCaller(lead));
            ctx.AgentRuntime.TurnScript = null;
            var child = (await ctx.Kernel.CreateSessionAsync(id, new(Prompt: "child", NotifyParent: "turn_end"),
                "child", parent, default)).Receipt.Session;
            await UntilAsync(async () => (await wakes.ListAsync(id, default)).Count == 2);
            await actor.PokePendingWakesAsync();
            if (dismissOldest) Assert.True(await actor.CancelPendingWakeAsync(mail.Id));
            clock.Advance(TimeSpan.FromSeconds(1));
            await actor.EnqueueAsync(_ => Task.CompletedTask);
            if (!dismissOldest)
                await UntilAsync(async () => (await wakes.ListAsync(id, default))[0].State == "done");
            var younger = (await wakes.ListAsync(id, default))[1];
            Assert.Equal(("pending", 0L), (younger.State, younger.Attempts));
            if (dismissOldest)
            {
                Assert.Empty(provider.SteeredMessages);
                Assert.True(clock.HasTimerDueAt(clock.GetUtcNow().AddSeconds(9)));
                clock.Advance(TimeSpan.FromSeconds(9));
                await UntilAsync(async () => (await wakes.ListAsync(id, default))[1].State == "done");
                Assert.Contains(child.Id, Assert.Single(provider.SteeredMessages));
            }
            else
            {
                await ctx.Kernel.GetSessionItemsAsync(child.Id, new(), parent, default);
                Assert.Equal(TrackWakeReasons.ObservedByParent, (await wakes.ListAsync(id, default))[1].Reason);
                clock.Advance(TimeSpan.FromSeconds(9));
                await actor.EnqueueAsync(_ => Task.CompletedTask);
                Assert.Equal("mail", Assert.Single(provider.SteeredMessages));
            }
        }
        finally { release.TrySetResult(); }
    }

    [Fact]
    public async Task WakeInsertedBetweenAgeCheckAndClaimKeepsItsGracePeriod()
    {
        var clock = new TrackFlowTests.ControllableTimeProvider();
        await using var ctx = new KernelTestContext(timeProvider: clock);
        ctx.Store.WakeClock = clock;
        var release = Signal();
        var (id, _, provider) = await StartBusyLeadAsync(ctx, release.Task);
        var wakes = ctx.Store.TrackWakes;
        try
        {
            await wakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "first"), default);
            await ctx.Kernel.Actors.GetOrActivate(id).PokePendingWakesAsync();
            ctx.Store.InsertBeforeWakeClaim = TrackWakeRequests.Prompt(id, "mail", null, "late");
            clock.Advance(TimeSpan.FromSeconds(10));
            await UntilAsync(async () => (await wakes.ListAsync(id, default))[0].State == "done");
            Assert.Equal("first", Assert.Single(provider.SteeredMessages));
            Assert.Equal("pending", (await wakes.ListAsync(id, default))[1].State);
        }
        finally { release.TrySetResult(); }
    }

    [Fact]
    public async Task RefusedFullBatchCannotStarveOrLoopOnNextDueWake()
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var release = Signal();
        var (id, _, provider) = await StartBusyLeadAsync(ctx, release.Task);
        var actor = ctx.Kernel.Actors.GetOrActivate(id);
        var wakes = ctx.Store.TrackWakes;
        var first = string.Join("\n\n", Enumerable.Range(1, 32));
        provider.SteerResult = SteerDelivery.Declined;
        try
        {
            for (var i = 1; i <= 33; i++)
                await wakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, i.ToString()), default);
            await actor.PokePendingWakesAsync();
            await UntilAsync(() => Task.FromResult(provider.SteeredMessages.Count >= 2));
            Assert.Equal(new[] { first, "33" }, provider.SteeredMessages);
            await UntilAsync(async () => (await wakes.ListAsync(id, default)).All(w => w.State == "pending"));
            await actor.PokePendingWakesAsync();
            Assert.All(await wakes.ListAsync(id, default), w => Assert.Equal(0, w.Attempts));
        }
        finally { release.TrySetResult(); }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task WakeArrivingDuringDeclineGetsItsOwnPoke(bool beforeWrite)
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var release = Signal();
        var (id, _, provider) = await StartBusyLeadAsync(ctx, release.Task);
        var actor = ctx.Kernel.Actors.GetOrActivate(id);
        var entered = Signal();
        var decline = Signal();
        if (beforeWrite)
            provider.WaitForSteerWrite = async ct =>
            {
                provider.WaitForSteerWrite = null;
                entered.TrySetResult();
                await decline.Task.WaitAsync(ct);
                throw new IOException("before write");
            };
        else
            provider.SteerHandler = async (prompt, ct) =>
            {
                if (prompt != "first") return SteerDelivery.Accepted;
                entered.TrySetResult();
                await decline.Task.WaitAsync(ct);
                return SteerDelivery.Declined;
            };
        try
        {
            await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "first"), default);
            await actor.PokePendingWakesAsync();
            await entered.Task.WaitAsync(Deadline);
            await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "second"), default);
            await actor.PokePendingWakesAsync();
            decline.SetResult();
            await UntilAsync(async () => (await ctx.Store.TrackWakes.ListAsync(id, default)).All(w => w.State == "done"));
            if (beforeWrite) Assert.Equal("first\n\nsecond", Assert.Single(provider.SteeredMessages));
            else Assert.Equal(new[] { "first", "first\n\nsecond" }, provider.SteeredMessages);
        }
        finally { decline.TrySetResult(); release.TrySetResult(); }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task UnconfirmedWakeDoesNotRepeatBeforeBoot(bool lostAck)
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var release = Signal();
        var (id, lead, provider) = await StartBusyLeadAsync(ctx, release.Task);
        var actor = ctx.Kernel.Actors.GetOrActivate(id);
        var wakes = ctx.Store.TrackWakes;
        provider.SteerHandler = (_, _) => lostAck ? throw new IOException("lost acknowledgement")
            : Task.FromResult(SteerDelivery.Unconfirmed);
        try
        {
            await wakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "mail"), default);
            await wakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "schedule", null, "timer"), default);
            await actor.PokePendingWakesAsync();
            await UntilAsync(async () => provider.SteeredMessages.Count > 1 || (await wakes.ListAsync(id, default))[1].State == "dropped");
            await actor.PokePendingWakesAsync();
            var rows = await wakes.ListAsync(id, default);
            Assert.Equal(("delivering", 1L), (rows[0].State, rows[0].Attempts));
            Assert.Equal(("dropped", "runtime_failed"), (rows[1].State, rows[1].Reason));
            var turn = Assert.Single(ctx.Store.GetTurnsForSession(lead));
            Assert.All(rows, row => Assert.Equal(turn.Id, row.TurnId));
        }
        finally { release.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(Deadline);
        Assert.Equal("mail\n\ntimer", Assert.Single(provider.SteeredMessages));
        Assert.Single(ctx.Store.GetTurnsForSession(lead));
        await wakes.RecoverOnBootAsync(default);
        await actor.PokePendingWakesAsync();
        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(Deadline);
        Assert.Equal("mail", ctx.Store.GetTurnsForSession(lead).Last().Input.GetProperty("prompt").GetString());
        var recovered = (await wakes.ListAsync(id, default))[0];
        Assert.Equal(("done", 2L), (recovered.State, recovered.Attempts));
    }

    [Fact]
    public async Task WakeClaimFailureAfterHumanSteerPreservesDeliveryAndReplay()
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var release = Signal();
        var (id, lead, provider) = await StartBusyLeadAsync(ctx, release.Task);
        var actor = ctx.Kernel.Actors.GetOrActivate(id);
        var entered = Signal();
        var finish = Signal();
        provider.SteerHandler = async (_, ct) =>
        {
            entered.TrySetResult();
            await finish.Task.WaitAsync(ct);
            return SteerDelivery.Accepted;
        };
        try
        {
            var turn = Assert.Single(ctx.Store.GetTurnsForSession(lead));
            var request = new SendSessionMessageRequest("human", "same", Mode: "steer", TurnId: turn.Id);
            var first = ctx.Kernel.SendSessionMessageAsync(lead, request, Human, default);
            await entered.Task.WaitAsync(Deadline);
            await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "notice"), default);
            ctx.Store.BeforeWakeClaim = () =>
            {
                ctx.Store.BeforeWakeClaim = null;
                throw new IOException("follow-up claim failed");
            };
            var replay = ctx.Kernel.SendSessionMessageAsync(lead, request, Human, default);
            await actor.EnqueueAsync(_ => Task.CompletedTask);
            Assert.False(replay.IsCompleted);
            finish.SetResult();
            var receipt = await first.WaitAsync(Deadline);
            Assert.Null(ctx.Store.BeforeWakeClaim);
            Assert.Equal("delivered", receipt.Delivery);
            Assert.Equal(receipt with { Replay = true }, await replay.WaitAsync(Deadline));
            Assert.Equal(receipt with { Replay = true }, await ctx.Kernel.SendSessionMessageAsync(lead, request, Human, default));
            Assert.Equal("human", Assert.Single(provider.SteeredMessages));
        }
        finally { finish.TrySetResult(); release.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(Deadline);
    }

    [Fact]
    public async Task HumanSteerAndReplayWaitForWakeAndSendOnlyOnce()
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var release = Signal();
        var (id, lead, provider) = await StartBusyLeadAsync(ctx, release.Task);
        var actor = ctx.Kernel.Actors.GetOrActivate(id);
        var entered = Signal();
        var finish = Signal();
        provider.SteerHandler = async (message, ct) =>
        {
            if (message == "wake")
            {
                entered.TrySetResult();
                await finish.Task.WaitAsync(ct);
            }
            return SteerDelivery.Accepted;
        };
        try
        {
            await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "wake"), default);
            await actor.PokePendingWakesAsync();
            await entered.Task.WaitAsync(Deadline);
            var turn = Assert.Single(ctx.Store.GetTurnsForSession(lead));
            var request = new SendSessionMessageRequest("human", "same", Mode: "steer", TurnId: turn.Id);
            var first = ctx.Kernel.SendSessionMessageAsync(lead, request, Human, default);
            var replay = ctx.Kernel.SendSessionMessageAsync(lead, request, Human, default);
            await actor.EnqueueAsync(_ => Task.CompletedTask);
            Assert.False(first.IsCompleted);
            Assert.False(replay.IsCompleted);
            Assert.Equal("wake", Assert.Single(provider.SteeredMessages));
            finish.SetResult();
            var receipt = await first.WaitAsync(Deadline);
            Assert.Equal("delivered", receipt.Delivery);
            Assert.Equal(receipt with { Replay = true }, await replay.WaitAsync(Deadline));
            Assert.Equal(new[] { "wake", "human" }, provider.SteeredMessages);
        }
        finally { finish.TrySetResult(); release.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(Deadline);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task BlankWakeNeverReachesActiveProvider(bool withSchedule)
    {
        await using var ctx = new KernelTestContext(new() { ActiveTurnWakeSteerDelay = TimeSpan.Zero });
        var release = Signal();
        var (id, lead, provider) = await StartBusyLeadAsync(ctx, release.Task);
        var wakes = ctx.Store.TrackWakes;
        try
        {
            await wakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "schedule", null, "  "), default);
            if (withSchedule) await wakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "schedule", null, "timer"), default);
            await ctx.Kernel.Actors.GetOrActivate(id).PokePendingWakesAsync();
            await UntilAsync(async () => (await wakes.ListAsync(id, default)).All(w => w.State is "dropped" or "done"));
        }
        finally { release.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(Deadline);
        var blank = (await wakes.ListAsync(id, default))[0];
        Assert.Equal("canceled", blank.Reason);
        Assert.Null(blank.TurnId);
        if (!withSchedule) Assert.Empty(provider.SteeredMessages);
        else
        {
            Assert.Equal("timer", Assert.Single(provider.SteeredMessages));
            var item = (await ctx.Store.ListSessionItemsAsync(lead)).Last(i => i.Kind == "user");
            Assert.Equal("scheduler", item.Payload.GetProperty("triggerKind").GetString());
        }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task WakeDuringStartupUsesTurnOverlapAndDisposesTimerOnSettlement(bool shortTurn)
    {
        var clock = new TrackFlowTests.ControllableTimeProvider();
        await using var ctx = new KernelTestContext(timeProvider: clock);
        ctx.Store.WakeClock = clock;
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        var lead = snapshot.Track.LeadSessionId!;
        var opening = Signal();
        var opened = Signal();
        var started = Signal();
        var release = Signal();
        ctx.AgentRuntime.BeforeOpenAsync = () => { opening.TrySetResult(); return opened.Task; };
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Hold(started, release.Task, ct);
        await ctx.Kernel.SendSessionMessageAsync(lead, new(Content: "start", RequestKey: "start"), Human, default);
        try
        {
            await opening.Task.WaitAsync(Deadline);
            await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", null, "notice", "system_mail"), default);
            await ctx.Kernel.Actors.GetOrActivate(id).PokePendingWakesAsync();
            opened.SetResult();
            await started.Task.WaitAsync(Deadline);
            var due = clock.GetUtcNow().AddSeconds(10);
            await UntilAsync(() => Task.FromResult(clock.HasTimerDueAt(due)));
            clock.Advance(TimeSpan.FromSeconds(9));
            var provider = Assert.Single(ctx.AgentRuntime.OpenedSessions);
            Assert.Empty(provider.SteeredMessages);
            if (!shortTurn)
            {
                clock.Advance(TimeSpan.FromSeconds(1));
                await UntilAsync(async () => (await ctx.Store.ListSessionItemsAsync(lead)).Count(i => i.Kind == "user") == 2);
                Assert.Equal("notice", Assert.Single(provider.SteeredMessages));
                var item = (await ctx.Store.ListSessionItemsAsync(lead)).Last(i => i.Kind == "user");
                Assert.True(item.Payload.GetProperty("steered").GetBoolean());
                Assert.Equal("wake", item.Payload.GetProperty("triggerKind").GetString());
                Assert.Equal("system_mail", item.Payload.GetProperty("presentation").GetString());
                Assert.Equal(Assert.Single(ctx.Store.GetTurnsForSession(lead)).Id, item.TurnId);
            }
        }
        finally { opened.TrySetResult(); release.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(Deadline);
        Assert.False(clock.HasTimerDueAt(clock.GetUtcNow().AddSeconds(1)));
        Assert.Equal(shortTurn ? 2 : 1, ctx.Store.GetTurnsForSession(lead).Count);
        Assert.Equal("done", Assert.Single(await ctx.Store.TrackWakes.ListAsync(id, default)).State);
    }

    [Theory]
    [InlineData(" \t", false)]
    [InlineData("", true)]
    [InlineData("stored prompt", false)]
    public async Task BlankScheduleSegmentsSettleWithoutEmptyTurns(string staticPrompt, bool withMail)
    {
        await using var ctx = new KernelTestContext();
        ctx.Kernel.Templates.RegisterTemplate("export default defineTemplate({id:'schedule-test',title:'Schedule'});");
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync(templateId: "schedule-test");
        var id = snapshot.Track.Id;
        await ctx.Store.TrackWakes.EnqueueAsync(new(id, "schedule", "track_schedule:daily", TestJson.FromObject(new { scheduleId = "daily", sourceKind = "template", prompt = staticPrompt })), default);
        if (withMail)
            await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", "mail:test", "mail prompt", "system_mail"), default);
        await ctx.Kernel.Actors.GetOrActivate(id).PokePendingWakesAsync();
        await ctx.Kernel.WaitForTrackIdleAsync(id);
        var expected = staticPrompt;
        var suppressed = string.IsNullOrWhiteSpace(expected);
        var turns = ctx.Store.GetTurnsForSession(snapshot.Track.LeadSessionId!);
        if (suppressed && !withMail)
            Assert.Empty(turns);
        else
            Assert.Equal(withMail ? "mail prompt" : expected, Assert.Single(turns).Input.GetProperty("prompt").GetString());
        if (withMail)
        {
            Assert.Equal("wake", Assert.Single(turns).TriggerKind);
            var user = Assert.Single(await ctx.Store.ListSessionItemsAsync(snapshot.Track.LeadSessionId!), i => i.Kind == "user");
            Assert.Equal("system_mail", user.Payload.GetProperty("presentation").GetString());
        }
        var wakes = await ctx.Store.TrackWakes.ListAsync(id, default);
        Assert.Equal(suppressed ? ("dropped", "canceled") : ("done", "delivered"), (wakes[0].State, wakes[0].Reason));
        if (suppressed) Assert.Null(wakes[0].TurnId);
        await ctx.Kernel.Actors.GetOrActivate(id).PokePendingWakesAsync();
        Assert.Equal(suppressed && !withMail ? 0 : 1, ctx.Store.GetTurnsForSession(snapshot.Track.LeadSessionId!).Count);
    }

    [Fact]
    public async Task WakeSetupConflictStillKeepsFailedTurnIdentity()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        ctx.AgentRuntime.OnBeforeOpenSession = _ => throw KernelException.Conflict("Setup refused");
        await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", "mail:test", "notice"), default);
        var ex = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.Actors.GetOrActivate(id).PokePendingWakesAsync());
        Assert.Equal(KernelErrorCode.Conflict, ex.Code);
        var turn = Assert.Single(ctx.Store.GetTurnsForSession(snapshot.Track.LeadSessionId!));
        Assert.Equal("failed", turn.Status);
        Assert.Equal(turn.Id, Assert.Single(await ctx.Store.TrackWakes.ListAsync(id, default)).TurnId);
    }

    [Fact]
    public async Task NonWakeSetupConflictDoesNotCreateGhostTurn()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        ctx.AgentRuntime.OnBeforeOpenSession = spec =>
        {
            if (spec.SystemPrompt?.Contains("BoundTaskId=", StringComparison.Ordinal) == true) throw KernelException.Conflict("Setup refused");
        };
        await FlowFixture.AddAsync(ctx.Kernel, snapshot.Track.Id, FlowFixture.Worker("worker", "Inspect report"));
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);
        var worker = Assert.Single(await ctx.Kernel.ListSessionsAsync(snapshot.Track.Id, new(IncludeArchived: true), new InteropPrincipal.Human(), default), s => !s.Session.IsLead).Session;
        Assert.Empty(ctx.Store.GetTurnsForSession(worker.Id));
        Assert.Empty(await ctx.Store.ListSessionItemsAsync(worker.Id));
    }

    [Fact]
    public async Task InMemoryPromotionPreservesSessionIdentityForSameIds()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var lead = Assert.Single(snapshot.Sessions);
        var other = (await ctx.Kernel.CreateSessionAsync(snapshot.Track.Id, new CreateSessionRequest(), Guid.NewGuid().ToString("N"), new InteropPrincipal.Human(), default)).Receipt.Session;
        var first = new SessionMessage("first", lead.Id, "owner:installation", "first", "hash",
            null, null, "First", "queued", 1, "queue");
        foreach (var message in new[] { first, first with { Id = "second", RequestKey = "second", Content = "Second" },
                     first with { SessionId = other.Id } })
            await ctx.Store.SessionMessages.InsertAsync(message, default);
        var input = (await ctx.Store.SessionInputs.PromoteQueuedBatchAsync(lead with { Status = "queued" }, first,
            new(null, null, snapshot.Track.Id, "session.updated", TestJson.FromObject(lead), 1), default))!;
        Assert.Equal("First\n\nSecond", input.Content);
        Assert.Null((await ctx.Store.SessionMessages.GetAsync(other.Id, "first", default))!.TurnId);
        Assert.NotNull(await ctx.Store.SessionInputs.FindByIdAsync(lead.Id, "first", default));
        Assert.Null(await ctx.Store.SessionInputs.FindByIdAsync(other.Id, "first", default));
        var otherInput = await ctx.Store.SessionInputs.PromoteQueuedBatchAsync(other with { Status = "queued" }, first with { SessionId = other.Id },
            new(null, null, snapshot.Track.Id, "session.updated", TestJson.FromObject(other), 1), default);
        Assert.NotNull(otherInput);
        Assert.NotEqual(input.Receipt.TurnId, otherInput.Receipt.TurnId);
    }

    [Fact]
    public async Task InMemoryWakeTransitionsStampUpdatedAt()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        ctx.Store.WakeClock = ctx.Time;
        var wakes = ctx.Store.TrackWakes;
        foreach (var key in new[] { "done", "recovered", "canceled" })
            await wakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", $"mail:{key}", key), default);
        var created = (await wakes.ListAsync(id, default)).Where(w => w.State == TrackWakeStates.Pending).ToArray();
        Assert.Equal(3, created.Length);
        var createdAt = created[0].CreatedAtMs;

        async Task<TrackWake> Stamped(TrackWake wake, Func<Task> transition)
        {
            ctx.Time.Advance(TimeSpan.FromSeconds(1));
            await transition();
            var stored = Assert.Single(await wakes.ListAsync(id, default), w => w.Id == wake.Id);
            Assert.Equal(ctx.Time.GetUtcNow().ToUnixTimeMilliseconds(), stored.UpdatedAtMs);
            Assert.Equal(createdAt, stored.CreatedAtMs);
            return stored;
        }

        var canceled = await Stamped(created[2], () => wakes.CancelPendingWakeAsync(id, created[2].Id, default));
        Assert.Equal(TrackWakeStates.Dropped, canceled.State);
        IReadOnlyList<TrackWake> claimed = [];
        var done = await Stamped(created[0], async () => claimed = await wakes.ClaimBatchAsync(id, snapshot.Track.LeadSessionId!, 32, default));
        Assert.Equal(TrackWakeStates.Delivering, done.State);
        Assert.Equal(created[1].UpdatedAtMs + 2000, Assert.Single(claimed, w => w.Id == created[1].Id).UpdatedAtMs);
        done = await Stamped(created[0], () => wakes.LinkTurnAsync([done], "trn_linked", default));
        Assert.Equal("trn_linked", done.TurnId);
        done = await Stamped(created[0], () => wakes.MarkDoneAsync([done], TrackWakeReasons.Delivered, "trn_linked", default));
        Assert.Equal(TrackWakeStates.Done, done.State);
        var recovered = await Stamped(created[1], () => wakes.RecoverOnBootAsync(default));
        Assert.NotEqual(TrackWakeStates.Delivering, recovered.State);
    }

    [Fact]
    public async Task LeadSwitchRoutesPendingDynamicWakesToNewLead()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        var next = (await ctx.Kernel.CreateSessionAsync(id, new CreateSessionRequest(Title: "Next Lead"), Guid.NewGuid().ToString("N"), new InteropPrincipal.Human(), default)).Receipt.Session;
        await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", "mail:test", "notice"), default);
        await ctx.Kernel.PatchTrackAsync(id, new PatchTrackRequest(LeadSessionId: next.Id));
        await ctx.Kernel.WaitForTrackIdleAsync(id);
        Assert.Single(ctx.Store.GetTurnsForSession(next.Id));
        Assert.Empty(ctx.Store.GetTurnsForSession(snapshot.Track.LeadSessionId!));
        Assert.Equal("done", Assert.Single(await ctx.Store.TrackWakes.ListAsync(id, default)).State);
    }

    [Theory]
    [InlineData("mail", "delivering", null)]
    [InlineData("schedule", "dropped", "runtime_failed")]
    public async Task UndeliveredFailureReturnsIdleWithoutRetrying(string kind, string state, string? reason)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        ctx.AgentRuntime.TurnScript = Fail;
        var payload = kind == "schedule" ? TestJson.FromObject(new { scheduleId = "daily", sourceKind = "user", prompt = "notice" }) : TestJson.FromObject(new { prompt = "notice" });
        await ctx.Store.TrackWakes.EnqueueAsync(new(id, kind, null, payload), default);
        await ctx.Kernel.Actors.GetOrActivate(id).PokePendingWakesAsync();
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await ctx.Kernel.WaitForTrackIdleAsync(id, deadline.Token);
        var wake = Assert.Single(await ctx.Store.TrackWakes.ListAsync(id, default));
        Assert.Equal((state, reason), (wake.State, wake.Reason));
        Assert.NotNull(wake.TurnId);
        Assert.Equal(1, wake.Attempts);
        Assert.Equal("idle", (await ctx.Store.LoadTrackAggregateAsync(id, default))!.Sessions.Single(s => s.IsLead).Status);
        await ctx.Kernel.Actors.GetOrActivate(id).PokePendingWakesAsync();
        Assert.Single(ctx.Store.GetTurnsForSession(snapshot.Track.LeadSessionId!));

        static async IAsyncEnumerable<UnifiedAgentEvent> Fail(ScriptableFakeAgentSession session, TurnInput input,
            [EnumeratorCancellation] CancellationToken ct)
        {
            await Task.Yield();
            yield return new UnifiedAgentEvent.TurnError("runtime", "failed", false);
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task PreStreamFailureDropsEphemeralAndLeavesCriticalDormant(bool duringPreparation)
    {
        await using var ctx = new KernelTestContext();
        ctx.Kernel.Templates.RegisterTemplate("export default defineTemplate({id:'schedule-test',title:'Schedule'});");
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync(templateId: "schedule-test");
        var id = snapshot.Track.Id;
        if (!duringPreparation)
            ctx.AgentRuntime.OnBeforeOpenSession = _ => throw new InvalidOperationException("provider open failed");
        await ctx.Store.TrackWakes.EnqueueAsync(new(id, "schedule", "track_schedule:daily", TestJson.FromObject(new { scheduleId = "daily", sourceKind = "template", prompt = duringPreparation ? null : "stored prompt" })), default);
        await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", "mail:test", "mail"), default);
        var actor = ctx.Kernel.Actors.GetOrActivate(id);
        await Assert.ThrowsAsync<InvalidOperationException>(() => actor.PokePendingWakesAsync());
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await ctx.Kernel.WaitForTrackIdleAsync(id, deadline.Token);
        var rows = await ctx.Store.TrackWakes.ListAsync(id, default);
        Assert.Equal(("dropped", "runtime_failed"), (rows[0].State, rows[0].Reason));
        Assert.Equal("delivering", rows[1].State);
        Assert.Equal("idle", (await ctx.Store.LoadTrackAggregateAsync(id, default))!.Sessions.Single(s => s.IsLead).Status);
        await actor.PokePendingWakesAsync();
        Assert.All(await ctx.Store.TrackWakes.ListAsync(id, default), w => Assert.Equal(1, w.Attempts));
    }

    [Fact]
    public async Task ScheduleUsesStoredPromptAndBatchesInOrdinalOrder()
    {
        await using var ctx = new KernelTestContext();
        ctx.Kernel.Templates.RegisterTemplate("export default defineTemplate({id:'schedule-test',title:'Schedule'});");
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync(templateId: "schedule-test");
        var id = snapshot.Track.Id;
        var actor = ctx.Kernel.Actors.GetOrActivate(id);
        await ctx.Store.TrackWakes.EnqueueAsync(TrackWakeRequests.Prompt(id, "mail", "mail:test", "first notice"), default);
        await ctx.Store.TrackWakes.EnqueueAsync(new(id, "schedule", "track_schedule:daily", TestJson.FromObject(new { scheduleId = "daily", sourceKind = "template", prompt = "stored prompt" })), default);
        await actor.PokePendingWakesAsync();
        var turn = Assert.Single(ctx.Store.GetTurnsForSession(snapshot.Track.LeadSessionId!));
        Assert.Equal("system", turn.TriggerKind);
        Assert.Equal("first notice\n\nstored prompt", turn.Input.GetProperty("prompt").GetString());
        Assert.All(await ctx.Store.TrackWakes.ListAsync(id, default), w => Assert.Equal(("done", "delivered"), (w.State, w.Reason)));
        await actor.PokePendingWakesAsync();
    }
}

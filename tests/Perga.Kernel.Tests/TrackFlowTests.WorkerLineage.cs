using System.Runtime.CompilerServices;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.Kernel.Tests.Fakes;

namespace Perga.Kernel.Tests;

public sealed partial class TrackFlowTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task FlowWorkerRerunKeepsLineageInFreshEpoch(bool historical)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = deadline.Token;
        await using var ctx = new KernelTestContext();
        ctx.AgentRuntime.SupportsFork = true;
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var leadId = snapshot.Track.LeadSessionId!;
        var node = FlowFixture.Worker("review", "Review") with { When = new(Cron: "0 * * * *", Tz: "UTC") };
        await FlowFixture.AddAsync(ctx.Kernel, trackId, node);

        await FireNextOccurrenceAsync();
        var first = await WaitForWorkerRunningAsync(ctx.Kernel, trackId, node.Id);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId, ct);
        await ctx.Kernel.CompleteTaskDoneAsync(trackId, first.SessionId!, ct: ct);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId, ct);
        var prior = Assert.Single(ctx.Store.GetTurnsForSession(first.SessionId!));
        Assert.True(prior.HasForkAnchor);
        var original = (await ctx.Kernel.GetSessionItemsAsync(first.SessionId!, new(), Human, ct)).Session;
        if (historical)
        {
            await ctx.Kernel.Actors.RemoveAndDisposeAsync(trackId);
            await ctx.Store.UpsertSessionAsync(original with { ParentSessionId = null, SpawnDepth = 0 }, null, ct);
        }

        await FireNextOccurrenceAsync();
        var second = await WaitForWorkerRunningAsync(ctx.Kernel, trackId, node.Id);
        Assert.Equal((first.Id, first.SessionId, 2), (second.Id, second.SessionId, second.RunCount));
        var rerun = (await ctx.Kernel.GetSessionItemsAsync(second.SessionId!, new(), Human, ct)).Session;
        Assert.Equal(historical ? (null, 0, original.Epoch + 1) : (leadId, 1, original.Epoch + 1),
            (rerun.ParentSessionId, rerun.SpawnDepth, rerun.Epoch));

        await ctx.Kernel.WaitForTrackIdleAsync(trackId, ct);
        Assert.Equal(prior.TurnIndex, rerun.RollbackFloorTurnIndex);
        await SessionRollbackTests.AssertOldAnchorRejectedAsync(ctx, rerun.Id, prior.Id);

        async Task FireNextOccurrenceAsync()
        {
            ctx.Time.Advance(TimeSpan.FromHours(1));
            Assert.Single(await ctx.Kernel.FireDueTrackSchedulesAsync(ctx.Time.GetUtcNow().ToUnixTimeMilliseconds(), ct));
        }
    }

    [Theory]
    [InlineData(false, TaskRunStatus.Done)]
    [InlineData(false, TaskRunStatus.Failed)]
    [InlineData(true, TaskRunStatus.Done)]
    [InlineData(true, TaskRunStatus.Failed)]
    public async Task ReusingAChildWakesLeadOnSettlement(bool flowCreated, TaskRunStatus status)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = deadline.Token;
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var leadId = snapshot.Track.LeadSessionId!;
        AgentSessionDto child;
        if (flowCreated)
        {
            child = await StartAndSettleFlowWorkerAsync(ctx, trackId, ct);
        }
        else
        {
            var lead = await ctx.AuthorizeAsync(await ctx.OpenMcpCallerAsync(leadId, ct), ct);
            child = (await ctx.Kernel.CreateSessionAsync(trackId, new(NotifyParent: "none"), "ordinary", lead, ct)).Receipt.Session;
        }
        Assert.Equal((leadId, "none"), (child.ParentSessionId, child.NotifyParent));
        var priorLeadTurns = ctx.Store.GetTurnsForSession(leadId).Count;

        var (borrowed, _) = await FlowFixture.StartWorkerAsync(ctx.Kernel, trackId,
            FlowFixture.Worker("borrowed", "Use existing child", session: child.Id));
        Assert.Equal(child.Id, borrowed.Id);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId, ct);
        var settled = status == TaskRunStatus.Done
            ? await ctx.Kernel.CompleteTaskDoneAsync(trackId, borrowed.Id, ct: ct)
            : await ctx.Kernel.CompleteTaskFailAsync(trackId, borrowed.Id, "Review failed", ct: ct);
        Assert.Equal(status, settled.Status);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId, ct);

        var wake = await ReadTaskWakeAsync(ctx, settled);
        Assert.Equal(TrackWakeKinds.TaskSettled, wake.Kind);
        Assert.Null(wake.TargetSessionId);
        Assert.Equal(TrackWakeStates.Done, wake.State);
        var leadTurn = Assert.Single(ctx.Store.GetTurnsForSession(leadId).Skip(priorLeadTurns));
        Assert.Equal((wake.TurnId, "completed"), (leadTurn.Id, leadTurn.Status));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task DownstreamRunClaimsReusedWorkerSettlement(bool writesTrackData)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = deadline.Token;
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var leadId = snapshot.Track.LeadSessionId!;
        var worker = await StartAndSettleFlowWorkerAsync(ctx, trackId, ct);
        var originalWake = Assert.Single(await ctx.Store.TrackWakes.ListAsync(trackId, ct));
        var originalLeadTurn = Assert.Single(ctx.Store.GetTurnsForSession(leadId));
        ctx.CommandRunner.Handler = (_, _) => Task.FromResult(new ShellCommandResult(0, """{"reviewed":true}""", "", false, 1));
        var downstream = writesTrackData
            ? new FlowNodeSpecDto("next", new("run", Cmd: "write review data", Into: new()), When: new(After: [new("borrowed")]))
            : FlowFixture.Worker("next", "Continue the review", after: "borrowed");

        await FlowFixture.AddAsync(ctx.Kernel, trackId,
            FlowFixture.Worker("borrowed", "Use existing child", session: worker.Id), downstream);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId, ct);
        await ctx.Kernel.CompleteTaskDoneAsync(trackId, worker.Id, ct: ct);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId, ct);

        var next = Assert.Single(await ctx.Kernel.ListTasksAsync(trackId, ct), task => task.TaskKey == downstream.Id);
        if (writesTrackData)
        {
            Assert.Equal((TaskRunStatus.Done, FlowOutcome.Ok), (next.Status, next.Outcome));
            var track = (await ctx.Kernel.GetTrackAggregateAsync(trackId, ct)).Track;
            Assert.True(track.Data.GetProperty("reviewed").GetBoolean());
        }
        else
        {
            Assert.Equal(TaskRunStatus.Running, next.Status);
            Assert.NotNull(next.SessionId);
        }
        Assert.Equal(originalWake.Id, Assert.Single(await ctx.Store.TrackWakes.ListAsync(trackId, ct)).Id);
        Assert.Equal(originalLeadTurn.Id, Assert.Single(ctx.Store.GetTurnsForSession(leadId)).Id);
    }

    [Fact]
    public async Task ExplicitLeadWakeSupersedesReusedWorkerSettlement()
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = deadline.Token;
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var leadId = snapshot.Track.LeadSessionId!;
        var worker = await StartAndSettleFlowWorkerAsync(ctx, trackId, ct);
        var priorLeadTurns = ctx.Store.GetTurnsForSession(leadId).Count;
        const string prompt = "Review finished";

        await FlowFixture.AddAsync(ctx.Kernel, trackId,
            FlowFixture.Worker("borrowed", "Use existing child", session: worker.Id),
            new("notify", new("wake", Session: "lead", Prompt: prompt), When: new(After: [new("borrowed")])));
        await ctx.Kernel.WaitForTrackIdleAsync(trackId, ct);
        var settled = await ctx.Kernel.CompleteTaskDoneAsync(trackId, worker.Id, ct: ct);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId, ct);

        var leadTurn = Assert.Single(ctx.Store.GetTurnsForSession(leadId).Skip(priorLeadTurns));
        Assert.Equal("completed", leadTurn.Status);
        AssertSuperseded(await ReadTaskWakeAsync(ctx, settled), leadTurn.Id);
        Assert.Single(ctx.AgentRuntime.OpenedSessions.Where(s => s.LaunchSpec.StateKey == leadId).SelectMany(s => s.RecordedInputs),
            input => input.Prompt.WithoutReportState() == prompt);
    }

    private static async Task<AgentSessionDto> StartAndSettleFlowWorkerAsync(KernelTestContext ctx, string trackId, CancellationToken ct)
    {
        var (worker, _) = await FlowFixture.StartWorkerAsync(ctx.Kernel, trackId, FlowFixture.Worker("original", "Original task", session: "new"));
        await ctx.Kernel.WaitForTrackIdleAsync(trackId, ct);
        await ctx.Kernel.CompleteTaskDoneAsync(trackId, worker.Id, ct: ct);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId, ct);
        return worker;
    }

    [Fact]
    public async Task FlowWorkerRoutesApprovalAndAskToLead()
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = deadline.Token;
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var lead = await ctx.AuthorizeAsync(await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!, ct), ct);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.TurnScript = (_, input, turnCt) => input.Prompt.Contains("Execute contract task", StringComparison.Ordinal)
            ? RequestApprovalAsync(turnCt) : DefaultCompletedTurnAsync();

        try
        {
            var (worker, _) = await FlowFixture.StartWorkerAsync(ctx.Kernel, trackId, FlowFixture.Worker("review", "Review"));
            await WaitUntilAsync(async () => (await ctx.Kernel.GetTrackAggregateAsync(trackId, ct)).PendingApprovals.Count > 0);
            var approval = Assert.Single((await ctx.Kernel.GetTrackAggregateAsync(trackId, ct)).PendingApprovals);
            Assert.Equal(snapshot.Track.LeadSessionId, approval.DelegateSessionId);
            await ctx.Kernel.RespondInteractionAsync(worker.Id, approval.Id, new(approval.ExecutionId, "approve"), lead, ct);
            Assert.Single(ctx.AgentRuntime.OpenedSessions.Single(agent => agent.LaunchSpec.StateKey == worker.Id).Approvals);

            var answer = KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, ctx.RuntimeCaller(worker.Id), KernelMcpToolNames.UserAsk,
                TestJson.FromObject(new { questions = new[] { new { question = "Continue?", options = new[] { "Yes", "No" } } } }), ct);
            await WaitUntilAsync(async () => (await ctx.Kernel.GetTrackAggregateAsync(trackId, ct)).OpenAsks.Count > 0);
            var ask = Assert.Single((await ctx.Kernel.GetTrackAggregateAsync(trackId, ct)).OpenAsks);
            Assert.Equal(snapshot.Track.LeadSessionId, ask.TargetSessionId);
            await ctx.Kernel.RespondInteractionAsync(worker.Id, ask.Id, new(Answers: TestJson.FromObject(new { choice = "Yes" })), lead, ct);
            Assert.Equal("Yes", (await answer).GetProperty("choice").GetString());
        }
        finally { release.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(trackId, ct);

        async IAsyncEnumerable<UnifiedAgentEvent> RequestApprovalAsync([EnumeratorCancellation] CancellationToken turnCt)
        {
            yield return new UnifiedAgentEvent.ApprovalRequested("review-approval", "shell", TestJson.Parse("{}"));
            await release.Task.WaitAsync(turnCt);
            yield return new UnifiedAgentEvent.TurnCompleted(null);
        }
    }

    [Fact]
    public async Task FlowWorkerInheritsPromotedLeadDepthAndLegacyTaskStaysUnparented()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var root = await ctx.AuthorizeAsync(await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!));
        var lead = (await ctx.Kernel.CreateSessionAsync(trackId, new(), "child-lead", root, default)).Receipt.Session;
        Assert.Equal(1, lead.SpawnDepth);
        await ctx.Kernel.PatchTrackAsync(trackId, new(LeadSessionId: lead.Id));
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(trackId);
        await ctx.Store.UpsertTaskAsync(new("tsk_legacy", trackId, "block", "legacy", 1, "agent", null,
            AccessMode.ReadOnly, true, [], "Legacy task", null, null, null,
            TaskRunStatus.Pending, null, SemanticVerdict.None, null, 1, 1), null, default);

        var (worker, _) = await FlowFixture.StartWorkerAsync(ctx.Kernel, trackId, FlowFixture.Worker("review", "Review"));
        Assert.Equal((lead.Id, 2), (worker.ParentSessionId, worker.SpawnDepth));
        var legacy = await WaitForWorkerRunningAsync(ctx.Kernel, trackId, "legacy");
        var session = (await ctx.Kernel.GetSessionItemsAsync(legacy.SessionId!, new(), Human, default)).Session;
        Assert.Equal((null, 0), (session.ParentSessionId, session.SpawnDepth));
    }
}

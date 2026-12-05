using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel.Flow;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.Kernel.Tests.Fakes;

namespace Perga.Kernel.Tests;

public sealed partial class TrackFlowTests
{
    [Theory]
    [InlineData("content")]
    [InlineData("ops")]
    [InlineData("file")]
    public async Task ArchivedReusePreviewsNewNodesAndWaitsForTheNewUpstream(string submission)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        await FlowFixture.AddAsync(ctx.Kernel, trackId, new FlowNodeSpecDto("review", new("run", Cmd: "original")));
        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
        var before = await ctx.Kernel.GetTrackFlowAsync(trackId);
        Assert.Empty(before.Projection.Nodes);
        var archived = Assert.Single((await ctx.Store.LoadTrackAggregateAsync(trackId, default))!.Tasks);
        Assert.Null(FlowConstants.SatisfiedWaveKey([new("review")], TrackFlowReconciler.BuildTasksByKey([archived])));

        const string review = """{"id":"review","when":{"at":"2099-01-01T00:00:00Z"},"do":{"kind":"run","cmd":"new"}}""";
        const string next = """{"id":"next","when":{"after":["review"]},"do":{"kind":"run","cmd":"next"}}""";
        var content = $$"""{"rev":{{before.FlowRev}},"nodes":[{{review}},{{next}}]}""";
        var ops = TestJson.Parse($$"""[{"op":"upsert","node":{{review}}},{"op":"upsert","node":{{next}}}]""");
        if (submission == "file")
            await File.WriteAllTextAsync(before.FilePath!, content);
        var draft = await File.ReadAllTextAsync(before.FilePath!);

        var preview = await CommitAsync(dryRun: true);
        Assert.True(preview.Ok, string.Join(Environment.NewLine, preview.Diagnostics));
        Assert.Equal(before.FlowRev, preview.FlowRev);
        Assert.Equal(["review", "next"], preview.Plan.Added);
        Assert.Equal(["review"], Assert.Single(preview.Flow.Nodes, node => node.Id == "next").WaitingOn);
        var afterPreview = (await ctx.Store.LoadTrackAggregateAsync(trackId, default))!;
        Assert.Equal(before.FlowRev, afterPreview.Track.FlowRev);
        Assert.Equal(archived, Assert.Single(afterPreview.Tasks));
        Assert.Equal(draft, await File.ReadAllTextAsync(before.FilePath!));

        var committed = await CommitAsync(dryRun: false);
        Assert.True(committed.Ok, string.Join(Environment.NewLine, committed.Diagnostics));
        Assert.Equal(["review", "next"], committed.Plan.Added);
        Assert.Equal(["review"], Assert.Single(committed.Flow.Nodes, node => node.Id == "next").WaitingOn);
        var tasks = await ctx.Kernel.ListTasksAsync(trackId);
        var replacement = Assert.Single(tasks, task => task.TaskKey == "review");
        Assert.NotEqual(archived.Id, replacement.Id);
        Assert.Equal(2, replacement.Generation);
        Assert.Null(replacement.ArchivedAtMs);
        Assert.False(Assert.Single(tasks, task => task.TaskKey == "next").Ready);
        Assert.Equal("original", Assert.Single(ctx.CommandRunner.ExecutedCommands).Command);

        Task<FlowCommitResultDto> CommitAsync(bool dryRun) =>
            ctx.Kernel.CommitTrackFlowAsync(trackId, dryRun, submission == "file" ? null : before.FlowRev, Human,
                content: submission == "content" ? content : null, opsJson: submission == "ops" ? ops : null);
    }

    [Fact]
    public async Task ArchivedReuseKeepsThreeGenerationsOfWorkerEvidenceAndMcpResults()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var runs = new List<TaskDto>();
        for (var generation = 1; generation <= 3; generation++)
        {
            var output = $"verified {generation}";
            ctx.CommandRunner.Handler = (_, _) => Task.FromResult(new ShellCommandResult(0, output, "", false, 1));
            var worker = await FlowFixture.StartWorkerAsync(ctx.Kernel, trackId,
                FlowFixture.Worker("review", $"Review {generation}", gate: "verify"));
            Assert.Equal(generation, worker.Task.Generation);
            var settled = await ctx.Kernel.CompleteTaskDoneAsync(trackId, worker.Session.Id,
                TestJson.FromObject(new { message = $"Completed review {generation}" }));
            Assert.NotNull(settled.WorkerResult);
            Assert.NotNull(settled.GateVerdict);
            Assert.NotNull(settled.OutcomeSummary);
            Assert.Equal(worker.Session.Id, settled.SessionId);
            runs.Add(settled);
            await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Empty((await ctx.Kernel.GetTrackFlowAsync(trackId)).Projection.Nodes);
        }

        var tasks = await ctx.Kernel.ListTasksAsync(trackId);
        Assert.Equal(3, tasks.Count);
        foreach (var run in runs)
        {
            var archived = Assert.Single(tasks, task => task.Id == run.Id);
            Assert.Equal(run.Generation == 3 ? "review" : FlowConstants.MakeArchivedTaskKey(run.Id), archived.TaskKey);
            Assert.Equal((run.Generation, run.BlockId, run.SessionId, run.OutcomeSummary),
                (archived.Generation, archived.BlockId, archived.SessionId, archived.OutcomeSummary));
            Assert.NotNull(archived.ArchivedAtMs);
            Assert.True(JsonElement.DeepEquals(run.WorkerResult!.Value, archived.WorkerResult!.Value));
            Assert.True(JsonElement.DeepEquals(run.GateVerdict!.Value, archived.GateVerdict!.Value));
        }

        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var flow = await CallAsync(KernelMcpToolNames.FlowRead, new { includeArchived = true });
        var history = flow.GetProperty("projection").GetProperty("archived").EnumerateArray().ToArray();
        Assert.Equal(3, history.Length);
        Assert.All(history, node =>
        {
            Assert.Equal("review", node.GetProperty("id").GetString());
            Assert.Equal("review", node.GetProperty("title").GetString());
        });
        var latest = await CallAsync(KernelMcpToolNames.TaskList, new { taskKey = "review" });
        Assert.Equal(runs[^1].Id, Assert.Single(latest.EnumerateArray()).GetProperty("id").GetString());
        var all = await CallAsync(KernelMcpToolNames.TaskList, new { taskKey = "review", includeArchived = true });
        Assert.Equal(runs.Select(run => run.Id).Reverse(),
            all.EnumerateArray().Select(task => task.GetProperty("id").GetString()));

        Task<JsonElement> CallAsync(string tool, object args) =>
            KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, caller, tool, TestJson.FromObject(args));
    }

    [Fact]
    public async Task ArchivedReusePreservesThePreviousRowWhenTheReplacementIsImmediatelyPruned()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var node = new FlowNodeSpecDto("review", new("run", Cmd: "original"));
        await FlowFixture.AddAsync(ctx.Kernel, trackId, node);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
        var prior = Assert.Single(await ctx.Kernel.ListTasksAsync(trackId));

        var canceled = await FlowFixture.AppendAsync(ctx.Kernel, trackId, node with { Canceled = true });
        Assert.True(canceled.Ok, string.Join(Environment.NewLine, canceled.Diagnostics));
        Assert.Empty(canceled.Flow.Nodes);
        var tasks = await ctx.Kernel.ListTasksAsync(trackId);
        var original = Assert.Single(tasks, task => task.Id == prior.Id);
        Assert.Equal(prior with { TaskKey = FlowConstants.MakeArchivedTaskKey(prior.Id) }, original);
        var pruned = Assert.Single(tasks, task => task.Id != prior.Id);
        Assert.Equal(("review", 2, TaskRunStatus.Canceled), (pruned.TaskKey, pruned.Generation, pruned.Status));
        Assert.NotNull(pruned.ArchivedAtMs);
        Assert.Equal("original", Assert.Single(ctx.CommandRunner.ExecutedCommands).Command);
    }

    [Fact]
    public async Task ArchivedReuseRejectsStaleEditsAndStripsAnUnchangedGcNodeFromContent()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var initial = await FlowFixture.AppendAsync(ctx.Kernel, trackId, new FlowNodeSpecDto("finished", new("run", Cmd: "once")));
        Assert.True(initial.Ok);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
        var afterGc = await ctx.Kernel.GetTrackFlowAsync(trackId);
        Assert.True(afterGc.FlowRev > initial.FlowRev);
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        const string edited = """{"id":"finished","do":{"kind":"run","cmd":"again"}}""";
        var staleContent = await ctx.Kernel.CommitTrackFlowAsync(trackId, false, initial.FlowRev, Human,
            content: $$"""{"rev":{{initial.FlowRev}},"nodes":[{{edited}}]}""");
        Assert.False(staleContent.Ok);
        Assert.Contains(staleContent.Diagnostics, diagnostic => diagnostic.Message.Contains("archived run", StringComparison.Ordinal));
        var staleOps = await Assert.ThrowsAsync<KernelException>(() => CommitFlowOpsAsync(ctx, caller,
            $$"""{"expectedFlowRev":{{initial.FlowRev}},"ops":[{"op":"upsert","node":{{edited}}}]}"""));
        Assert.Equal(KernelErrorCode.Conflict, staleOps.Code);
        Assert.Equal(afterGc.FlowRev, (await ctx.Kernel.GetTrackFlowAsync(trackId)).FlowRev);

        const string original = """{"id":"finished","do":{"kind":"run","cmd":"once"}}""";
        var unchanged = await ctx.Kernel.CommitTrackFlowAsync(trackId, false, initial.FlowRev, Human,
            content: $$"""{"rev":{{initial.FlowRev}},"nodes":[{{original}}]}""");
        Assert.True(unchanged.Ok, string.Join(Environment.NewLine, unchanged.Diagnostics));
        Assert.Empty(unchanged.Flow.Nodes);
        Assert.Single(unchanged.Flow.Archived);
        Assert.Equal("once", Assert.Single(ctx.CommandRunner.ExecutedCommands).Command);
    }

    [Fact]
    public async Task ArchivedReuseDoesNotPermitUncancelingANodeStillInTheFlow()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var canceled = new FlowNodeSpecDto("review", new("run", Cmd: "review"), Canceled: true);
        await FlowFixture.AddAsync(ctx.Kernel, trackId, canceled,
            new("clock", new("run", Cmd: "tick"), When: new(Cron: "0 * * * *", Tz: "UTC")),
            new("join", new("run", Cmd: "join"), When: new(After: [new("review"), new("clock")])));
        var flow = await ctx.Kernel.GetTrackFlowAsync(trackId);
        Assert.Null(Assert.Single(await ctx.Kernel.ListTasksAsync(trackId), task => task.TaskKey == "review").ArchivedAtMs);
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        const string uncanceled = """{"id":"review","do":{"kind":"run","cmd":"review"}}""";
        var receipt = await CommitFlowOpsAsync(ctx, caller,
            $$"""{"expectedFlowRev":{{flow.FlowRev}},"ops":[{"op":"upsert","node":{{uncanceled}}}]}""");
        Assert.False(receipt.GetProperty("ok").GetBoolean());
        Assert.Contains(receipt.GetProperty("diagnostics").EnumerateArray(), diagnostic =>
            diagnostic.GetProperty("message").GetString() == "Node 'review' was already canceled.");
    }

    [Fact]
    public async Task StaleEmbeddedFlowRevCannotResurrectArchivedNodeEvenWithCurrentExpectedRev()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        const string oneShot = """{"id":"one-shot","do":{"kind":"run","cmd":"once"}}""";
        var first = await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 0, Human,
            content: $$"""{"rev":0,"nodes":[{{oneShot}}]}""");
        Assert.True(first.Ok);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
        var afterGc = await ctx.Kernel.GetTrackFlowAsync(trackId);
        Assert.Equal(2, afterGc.FlowRev);

        var rejected = await ctx.Kernel.CommitTrackFlowAsync(trackId, false, afterGc.FlowRev, Human,
            content: $$"""{"rev":1,"nodes":[{{oneShot}}]}""");
        Assert.False(rejected.Ok);
        Assert.Contains(rejected.Diagnostics, diagnostic =>
            diagnostic.Message.Contains("already belongs to another task or archived run"));
        Assert.Equal("once", Assert.Single(ctx.CommandRunner.ExecutedCommands).Command);
    }
}

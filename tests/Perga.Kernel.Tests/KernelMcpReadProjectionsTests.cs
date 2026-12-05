using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel.Internal;
using Perga.Kernel.Mcp;
using Perga.Kernel.Tests.Fakes;

namespace Perga.Kernel.Tests;

public sealed class KernelMcpReadProjectionsTests
{
    [Fact]
    public async Task TrackStatusReturnsActiveSessionsAndBoundedTaskSummariesWithArchivedCounts()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(trackId);

        var lead = Assert.Single(snapshot.Sessions) with { SystemPrompt = "Lead system prompt" };
        var archivedSession = lead with { Id = "archived-worker", IsLead = false, ArchivedAtMs = 10 };
        await ctx.Store.UpsertSessionAsync(lead, null, default);
        await ctx.Store.UpsertSessionAsync(archivedSession, null, default);

        var outcomeSummary = new string('s', 1024);
        var activeTask = new TaskDto("active", trackId, "flow:review", "review", 1, "agent", null, AccessMode.ReadOnly,
            false, [], "Review prompt", null, null, null, TaskRunStatus.Pending, null, SemanticVerdict.None, null, 1, 1,
            WorkerResult: TestJson.Parse("""{"findings":["Finding"]}"""),
            GateVerdict: TestJson.Parse("""{"passed":true}"""), OutcomeSummary: outcomeSummary);
        var archivedTask = activeTask with
        {
            Id = "archived", BlockId = "flow:previous", TaskKey = "previous", Status = TaskRunStatus.Done, ArchivedAtMs = 10
        };
        await ctx.Store.UpsertTaskAsync(activeTask, null, default);
        await ctx.Store.UpsertTaskAsync(archivedTask, null, default);
        await ctx.Store.UpsertTaskAsync(archivedTask with
        {
            Id = "archived-older", BlockId = "flow:older", TaskKey = "older", ArchivedAtMs = 5
        }, null, default);

        var caller = await ctx.OpenMcpCallerAsync(lead.Id);
        var status = await KernelMcpDispatcher.ExecuteGuardedAsync(
            ctx.Kernel, caller, KernelMcpToolNames.TrackStatus, TestJson.Parse("{}"));

        var session = Assert.Single(status.GetProperty("sessions").EnumerateArray());
        Assert.Equal(lead.Id, session.GetProperty("id").GetString());
        Assert.False(session.TryGetProperty("systemPrompt", out _));
        Assert.Equal(1, status.GetProperty("archivedSessionCount").GetInt32());

        var task = Assert.Single(status.GetProperty("tasks").EnumerateArray());
        Assert.Equal(activeTask.Id, task.GetProperty("id").GetString());
        Assert.False(task.TryGetProperty("goalOrCmd", out _));
        Assert.False(task.TryGetProperty("workerResult", out _));
        Assert.False(task.TryGetProperty("gateVerdict", out _));
        Assert.Equal(outcomeSummary[..397] + "...", task.GetProperty("outcomeSummary").GetString());
        Assert.Equal(2, status.GetProperty("archivedTaskCount").GetInt32());
    }

    [Fact]
    public void TrackStatusPreservesTrackAsksTerminalsApprovalsAndUnreadMailCount()
    {
        var track = new TrackDto("trk_1", "area_1", "Review Track", "/workspace/demo", "direct",
            JsonHelpers.EmptyObject, "ses_1", null, JsonHelpers.EmptyObject, [], null, null, 0, 1, 1);
        var ask = new AskDto("ask_1", track.Id, AskStatus.Open, [new("Proceed?", ["Yes", "No"])],
            null, 1, null, AskDelivery.Hold);
        var terminal = new TerminalDto("term_1", track.Id, track.LeadSessionId, null, "Build", null,
            track.Cwd, TerminalStatus.Running, null, 1, null);
        var approval = new ApprovalDto("approval_1", "exec_1", "ses_1", null, "Approve build?",
            [new("approve", "Approve", true)], 1);
        var status = new TrackStatusDto(track, [], [], [ask], [terminal], UnreadMailCount: 3)
        {
            PendingApprovals = [approval]
        };

        var projection = KernelMcpReadProjections.ProjectTrackStatus(status);

        Assert.True(JsonElement.DeepEquals(JsonHelpers.ToElement(status.Track), projection.GetProperty("track")));
        Assert.True(JsonElement.DeepEquals(JsonHelpers.ToElement(status.OpenAsks), projection.GetProperty("openAsks")));
        Assert.True(JsonElement.DeepEquals(JsonHelpers.ToElement(status.Terminals), projection.GetProperty("terminals")));
        Assert.True(JsonElement.DeepEquals(JsonHelpers.ToElement(status.PendingApprovals), projection.GetProperty("pendingApprovals")));
        Assert.Equal(3, projection.GetProperty("unreadMailCount").GetInt32());
        Assert.Equal(0, projection.GetProperty("archivedSessionCount").GetInt32());
        Assert.Equal(0, projection.GetProperty("archivedTaskCount").GetInt32());
    }

    [Fact]
    public async Task TaskListPrefersTheActiveMatchAndCanReadArchivedGenerations()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(trackId);
        var statusDetail = new string('d', 1024);
        var legacyGate = TestJson.Parse("""{"v":1,"passed":false,"failedReason":"Gate could not start"}""");
        var active = new TaskDto("active", trackId, "flow:review", "review", 3, "agent", null, AccessMode.ReadOnly,
            false, [], "Review", TestJson.Parse("""{"title":"Code review"}"""), null, null, TaskRunStatus.Pending,
            statusDetail, SemanticVerdict.None, null, 1, 1);
        var older = active with
        {
            Id = "older", TaskKey = "@archived:older", Generation = 1, Status = TaskRunStatus.Done, ArchivedAtMs = 10
        };
        var newer = older with
        {
            Id = "newer", TaskKey = "@archived:newer", Generation = 2, ArchivedAtMs = 20, GateVerdict = legacyGate
        };
        await ctx.Store.UpsertTaskAsync(older, null, default);
        await ctx.Store.UpsertTaskAsync(newer, null, default);
        await ctx.Store.UpsertTaskAsync(active, null, default);
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);

        var summary = Assert.Single((await List(new { })).EnumerateArray());
        Assert.Equal(active.Id, summary.GetProperty("id").GetString());
        Assert.Equal("Code review", summary.GetProperty("title").GetString());
        Assert.Equal(statusDetail[..397] + "...", summary.GetProperty("outcomeSummary").GetString());
        Assert.False(summary.TryGetProperty("dependsOn", out _));

        Assert.Equal(active.Id,
            Assert.Single((await List(new { taskKey = "review" })).EnumerateArray()).GetProperty("id").GetString());
        var all = (await List(new { taskKey = "review", includeArchived = true })).EnumerateArray().ToArray();
        Assert.Equal([active.Id, newer.Id, older.Id], all.Select(task => task.GetProperty("id").GetString()));
        Assert.True(JsonElement.DeepEquals(legacyGate, all[1].GetProperty("gateVerdict")));
        Assert.Empty((await List(new { taskKey = "missing" })).EnumerateArray());

        Task<JsonElement> List(object args) => KernelMcpDispatcher.ExecuteGuardedAsync(
            ctx.Kernel, caller, KernelMcpToolNames.TaskList, TestJson.FromObject(args));
    }

    [Fact]
    public async Task TaskListBreaksArchivedTimestampTiesByGenerationAndPreservesOutputExpired()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(trackId);
        var expiredGate = TestJson.Parse("""
            {"v":1,"passed":true,"outputExpired":true,"steps":[{"name":"gate","cmd":"dotnet test","passed":true,"exitCode":0,"outputTail":"ok","outputExpired":true,"stdout":"dup","stderr":"dup","timedOut":false,"durationMs":12}]}
            """);
        var gen1 = new TaskDto("gen1", trackId, "flow:review", "@archived:gen1", 1, "agent", null, AccessMode.ReadOnly,
            false, [], "Review v1", null, null, null, TaskRunStatus.Done, null, SemanticVerdict.None, null, 1, 10,
            ArchivedAtMs: 100);
        var gen2 = gen1 with
        {
            Id = "gen2", TaskKey = "review", Generation = 2, CreatedAtMs = 2, UpdatedAtMs = 10, ArchivedAtMs = 100,
            GateVerdict = expiredGate
        };
        await ctx.Store.UpsertTaskAsync(gen1, null, default);
        await ctx.Store.UpsertTaskAsync(gen2, null, default);
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);

        var latest = Assert.Single((await KernelMcpDispatcher.ExecuteGuardedAsync(
            ctx.Kernel, caller, KernelMcpToolNames.TaskList, TestJson.FromObject(new { taskKey = "review" }))).EnumerateArray());
        Assert.Equal("gen2", latest.GetProperty("id").GetString());
        var gate = latest.GetProperty("gateVerdict");
        Assert.True(gate.GetProperty("outputExpired").GetBoolean());
        var step = Assert.Single(gate.GetProperty("steps").EnumerateArray());
        Assert.True(step.GetProperty("outputExpired").GetBoolean());
        Assert.False(step.TryGetProperty("stdout", out _));
        Assert.False(step.TryGetProperty("stderr", out _));
    }

    [Fact]
    public void SlimSessionReadCoalescesIncrementalTextDeltasIntoActivityText()
    {
        var session = new AgentSessionDto("ses_1", "trk_1", false, "Worker", "codex", "gpt-6.2-sol", null, 1, "running",
            null, 1, 1, SystemPrompt: "secret system prompt");
        var activity = new SessionActivityDto("trn_1", 4, false,
        [
            new(2, Perga.Kernel.Events.KernelEventKinds.SessionTextDelta, TestJson.FromObject(new { delta = "hello " }), 2),
            new(3, Perga.Kernel.Events.KernelEventKinds.SessionThinkingDelta, TestJson.FromObject(new { delta = "think" }), 3),
            new(4, Perga.Kernel.Events.KernelEventKinds.SessionTextDelta, TestJson.FromObject(new { delta = "world" }), 4)
        ], string.Empty, false);
        var page = new SessionItemsPageDto([], null, session, false, [], false, [], "running", null, false, false, null, null,
            Activity: activity);

        var slim = KernelMcpReadProjections.SlimSessionRead(page);

        Assert.Null(slim.Session.SystemPrompt);
        Assert.Equal(4, slim.Activity!.Sequence);
        Assert.Equal("hello world", slim.Activity.Text);
        Assert.Empty(slim.Activity.Events);
    }
}

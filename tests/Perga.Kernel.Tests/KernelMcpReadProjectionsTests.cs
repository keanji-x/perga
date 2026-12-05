using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel.Mcp;
using Perga.Kernel.Tests.Fakes;

namespace Perga.Kernel.Tests;

public sealed class KernelMcpReadProjectionsTests
{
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

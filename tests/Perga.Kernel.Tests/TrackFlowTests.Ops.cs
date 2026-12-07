using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel.Flow;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.Kernel.Tests.Fakes;

namespace Perga.Kernel.Tests;

public sealed partial class TrackFlowTests
{
    [Fact]
    public async Task FlowOpsAppendAndUpdatePendingNodesWithoutResendingTheRunningNode()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.CommandRunner.Handler = async (_, ct) =>
        {
            started.TrySetResult();
            await release.Task.WaitAsync(ct);
            return new ShellCommandResult(0, "", "", false, 1);
        };
        try
        {
            await FlowFixture.AddAsync(ctx.Kernel, trackId, new FlowNodeSpecDto("active", new("run", Cmd: "original")));
            await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
            var before = await ctx.Kernel.GetTrackFlowAsync(trackId);
            var running = Assert.Single(await ctx.Kernel.ListTasksAsync(trackId));

            var added = await CommitFlowOpsAsync(ctx, caller, """
                {"expectedFlowRev":1,"ops":[
                  {"op":"upsert","node":{"id":"follow-up","when":{"after":["active"]},"do":{"kind":"run","cmd":"first"}}},
                  {"op":"upsert","node":{"id":"future","when":{"at":"2099-01-01T00:00:00Z"},"do":{"kind":"run","cmd":"later"}}}
                ]}
                """);
            Assert.True(added.GetProperty("ok").GetBoolean(), added.GetRawText());
            Assert.Equal(["follow-up", "future"], FlowOpsPlanIds(added, "added"));
            Assert.Equal(["active"], FlowOpsPlanIds(added, "unchanged"));
            Assert.False(added.GetProperty("flow").TryGetProperty("archived", out _));
            var active = Assert.Single(await ctx.Kernel.ListTasksAsync(trackId), task => task.Id == running.Id);
            Assert.Equal((running.Status, running.RunCount, running.StartedAtMs, running.GoalOrCmd),
                (active.Status, active.RunCount, active.StartedAtMs, active.GoalOrCmd));

            var updated = await CommitFlowOpsAsync(ctx, caller, """
                {"expectedFlowRev":2,"ops":[
                  {"op":"upsert","node":{"id":"follow-up","when":{"after":["active"]},"do":{"kind":"run","cmd":"intermediate"}}},
                  {"op":"upsert","node":{"id":"follow-up","when":{"after":["active"]},"do":{"kind":"run","cmd":"updated"}}}
                ]}
                """);
            Assert.True(updated.GetProperty("ok").GetBoolean(), updated.GetRawText());
            Assert.Equal(["follow-up"], FlowOpsPlanIds(updated, "updated"));
            var file = await File.ReadAllTextAsync(before.FilePath!);
            var (spec, errors) = TrackFlowParser.Parse(file);
            Assert.Empty(errors);
            Assert.NotNull(spec);
            Assert.Equal(3, spec.Rev);
            Assert.Equal(["active", "follow-up", "future"], spec.Nodes.Select(node => node.Id));
            Assert.Equal(["original", "updated", "later"], spec.Nodes.Select(node => node.Do.Cmd));
            Assert.Equal(TrackFlowSerializer.SerializeCanonical(spec), file);

            var rejected = await CommitFlowOpsAsync(ctx, caller, """
                {"expectedFlowRev":3,"ops":[
                  {"op":"upsert","node":{"id":"active","do":{"kind":"run","cmd":"mutated"}}}
                ]}
                """);
            Assert.False(rejected.GetProperty("ok").GetBoolean());
            Assert.Contains(rejected.GetProperty("diagnostics").EnumerateArray(), diagnostic =>
                diagnostic.GetProperty("message").GetString() == "Cannot mutate 'when' or 'do' of running node 'active'.");
            Assert.Equal(file, await File.ReadAllTextAsync(before.FilePath!));
            Assert.Equal("original", Assert.Single(ctx.CommandRunner.ExecutedCommands).Command);
        }
        finally
        {
            release.TrySetResult();
        }
        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public async Task FlowOpsRejectRemovingActiveAndRecurringNodesAndAllowCancelingAnActiveNode()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.CommandRunner.Handler = async (_, ct) =>
        {
            started.TrySetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, ct);
            return new ShellCommandResult(0, "", "", false, 1);
        };
        await FlowFixture.AddAsync(ctx.Kernel, trackId,
            new("active", new("run", Cmd: "hold")),
            new FlowNodeSpecDto("clock", new("run", Cmd: "tick"), When: new(Cron: "0 * * * *", Tz: "UTC")));
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5));

        var rejected = await CommitFlowOpsAsync(ctx, caller, """
            {"expectedFlowRev":1,"ops":[{"op":"cancel","id":"active"},{"op":"remove","id":"active"},{"op":"remove","id":"clock"}]}
            """);
        Assert.False(rejected.GetProperty("ok").GetBoolean());
        var messages = rejected.GetProperty("diagnostics").EnumerateArray().Select(d => d.GetProperty("message").GetString()!);
        Assert.Contains(messages, message => message.Contains("Cannot delete active node 'active'", StringComparison.Ordinal));
        Assert.Contains(messages, message => message.Contains("Cannot delete active cron node 'clock'", StringComparison.Ordinal));
        Assert.Equal(1, (await ctx.Kernel.GetTrackFlowAsync(trackId)).FlowRev);

        var canceled = await CommitFlowOpsAsync(ctx, caller, """{"expectedFlowRev":1,"ops":[{"op":"cancel","id":"active"}]}""");
        Assert.True(canceled.GetProperty("ok").GetBoolean(), canceled.GetRawText());
        Assert.Equal(["active"], FlowOpsPlanIds(canceled, "canceled"));
        Assert.Equal(TaskRunStatus.Canceled, Assert.Single(await ctx.Kernel.ListTasksAsync(trackId), task => task.TaskKey == "active").Status);
    }

    [Fact]
    public async Task FlowOpsRemoveAlreadyArchivedNodeBeforeAndAfterPruning()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        await FlowFixture.AddAsync(ctx.Kernel, trackId, new FlowNodeSpecDto("finished", new("run", Cmd: "once")));
        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(trackId);
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);

        var removed = await CommitFlowOpsAsync(ctx, caller, """{"expectedFlowRev":1,"ops":[{"op":"remove","id":"finished"}]}""");
        Assert.True(removed.GetProperty("ok").GetBoolean(), removed.GetRawText());
        Assert.Empty(FlowOpsPlanIds(removed, "archived"));
        var current = await ctx.Kernel.GetTrackFlowAsync(trackId);
        Assert.Empty(current.Projection.Nodes);
        Assert.Equal("finished", Assert.Single(current.Projection.Archived).Id);
        Assert.Equal(2, current.FlowRev);
        var committedJson = TestJson.Parse(await File.ReadAllTextAsync(current.FilePath!));
        Assert.Empty(committedJson.GetProperty("nodes").EnumerateArray());

        await ctx.Kernel.Actors.RemoveAndDisposeAsync(trackId);
        caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var removedAgain = await CommitFlowOpsAsync(ctx, caller,
            """{"expectedFlowRev":2,"ops":[{"op":"remove","id":"finished"}]}""");
        Assert.True(removedAgain.GetProperty("ok").GetBoolean(), removedAgain.GetRawText());
        Assert.Empty(FlowOpsPlanIds(removedAgain, "archived"));
        Assert.Equal(3, removedAgain.GetProperty("flowRev").GetInt64());

        var rejected = await CommitFlowOpsAsync(ctx, caller, """
            {"expectedFlowRev":3,"ops":[{"op":"cancel","id":"finished"},{"op":"remove","id":"typo"}]}
            """);
        Assert.False(rejected.GetProperty("ok").GetBoolean());
        Assert.Equal(["Node 'finished' is already archived.", "Node 'typo' does not exist in flow.json."],
            rejected.GetProperty("diagnostics").EnumerateArray().Select(diagnostic => diagnostic.GetProperty("message").GetString()));
    }

    [Fact]
    public async Task FlowOpsDryRunReturnsThePlanWithoutTouchingTheDraftOrDispatching()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var before = await ctx.Kernel.GetTrackFlowAsync(trackId);
        const string draft = "uncommitted Host draft";
        await File.WriteAllTextAsync(before.FilePath!, draft);

        var preview = await CommitFlowOpsAsync(ctx, caller, """
            {"expectedFlowRev":0,"dryRun":true,"ops":[{"op":"upsert","node":{"id":"preview","do":{"kind":"run","cmd":"once"}}}]}
            """);
        Assert.True(preview.GetProperty("ok").GetBoolean(), preview.GetRawText());
        Assert.True(preview.GetProperty("dryRun").GetBoolean());
        Assert.Equal(0, preview.GetProperty("flowRev").GetInt64());
        Assert.Equal(["preview"], FlowOpsPlanIds(preview, "added"));
        var current = await ctx.Kernel.GetTrackFlowAsync(trackId);
        Assert.Equal(0, current.FlowRev);
        Assert.Empty(current.Projection.Nodes);
        Assert.Empty(await ctx.Kernel.ListTasksAsync(trackId));
        Assert.Empty(ctx.CommandRunner.ExecutedCommands);
        Assert.Equal(draft, await File.ReadAllTextAsync(before.FilePath!));
    }

    [Fact]
    public async Task FlowOpsValidateReferencesToArchivedNodesAtTheCurrentRevision()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        await FlowFixture.AddAsync(ctx.Kernel, trackId, new FlowNodeSpecDto("finished", new("run", Cmd: "once")));
        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
        var afterGc = await ctx.Kernel.GetTrackFlowAsync(trackId);
        Assert.Equal(1, afterGc.FlowRev);
        Assert.Equal("finished", Assert.Single(afterGc.Projection.Archived).Id);
        var canceled = await CommitFlowOpsAsync(ctx, caller,
            """{"expectedFlowRev":1,"ops":[{"op":"cancel","id":"finished"}]}""");
        Assert.False(canceled.GetProperty("ok").GetBoolean());
        Assert.Contains("Node 'finished' is already archived.",
            Assert.Single(canceled.GetProperty("diagnostics").EnumerateArray()).GetProperty("message").GetString());

        var missingDependency = await CommitFlowOpsAsync(ctx, caller, """
            {"expectedFlowRev":1,"ops":[
              {"op":"upsert","node":{"id":"next","when":{"after":["finished"]},"do":{"kind":"run","cmd":"next"}}}
            ]}
            """);
        Assert.False(missingDependency.GetProperty("ok").GetBoolean());
        Assert.Contains("Upstream node 'finished'", Assert.Single(missingDependency.GetProperty("diagnostics").EnumerateArray())
            .GetProperty("message").GetString());

        const string future = """{"op":"upsert","node":{"id":"future","when":{"at":"2099-01-01T00:00:00Z"},"do":{"kind":"run","cmd":"later"}}}""";
        var added = await CommitFlowOpsAsync(ctx, caller, $$"""{"expectedFlowRev":1,"ops":[{{future}}]}""");
        Assert.True(added.GetProperty("ok").GetBoolean(), added.GetRawText());
        Assert.Equal(2, added.GetProperty("flowRev").GetInt64());
        Assert.Equal(["future"], FlowOpsPlanIds(added, "added"));
        var current = await ctx.Kernel.GetTrackFlowAsync(trackId);
        Assert.Equal("future", Assert.Single(current.Projection.Nodes).Id);
        Assert.Equal("finished", Assert.Single(current.Projection.Archived).Id);
        Assert.Equal("once", Assert.Single(ctx.CommandRunner.ExecutedCommands).Command);

        foreach (var rev in new[] { 1, 3 })
        {
            var error = await Assert.ThrowsAsync<KernelException>(() =>
                CommitFlowOpsAsync(ctx, caller, $$"""{"expectedFlowRev":{{rev}},"ops":[{{future}}]}"""));
            Assert.Equal(KernelErrorCode.Conflict, error.Code);
            Assert.Contains($"Flow revision conflict: expected {rev}, current 2", error.Message);
        }
    }

    [Theory]
    [InlineData("""{"content":"{}","expectedFlowRev":0,"ops":[{"op":"cancel","id":"a"}]}""", "mutually exclusive")]
    [InlineData("""{"ops":[{"op":"cancel","id":"a"}]}""", "'expectedFlowRev' is required")]
    [InlineData("""{"expectedFlowRev":0,"ops":[]}""", "must be a non-empty array")]
    [InlineData("""{"expectedFlowRev":0,"ops":{}}""", "must be a non-empty array")]
    [InlineData("""{"expectedFlowRev":0,"ops":null}""", "must be a non-empty array")]
    [InlineData("""{"expectedFlowRev":0,"ops":[null]}""", "'$.ops[0]' must be an object")]
    [InlineData("""{"expectedFlowRev":0,"ops":[{"op":"replace","node":{}}]}""", "Unknown operation 'replace'")]
    [InlineData("""{"expectedFlowRev":0,"ops":[{"op":"cancel","id":"a","node":{}}]}""", "Unknown field 'node'")]
    [InlineData("""{"expectedFlowRev":0,"ops":[{"op":"remove","id":"a","id":"b"}]}""", "Duplicate field 'id'")]
    [InlineData("""{"expectedFlowRev":0,"ops":[{"op":"cancel"}]}""", "'$.ops[0].id' must be a non-blank string")]
    [InlineData("""{"expectedFlowRev":0,"ops":[{"op":"remove","id":" "}]}""", "'$.ops[0].id' must be a non-blank string")]
    [InlineData("""{"expectedFlowRev":0,"ops":[{"op":"remove","id":1}]}""", "'$.ops[0].id' must be a non-blank string")]
    [InlineData("""{"expectedFlowRev":0,"ops":[{"op":"upsert"}]}""", "'$.ops[0].node' must be an object")]
    [InlineData("""{"expectedFlowRev":0,"ops":[{"op":"upsert","node":[]}]}""", "'$.ops[0].node' must be an object")]
    public async Task FlowOpsRejectMalformedArguments(string args, string expectedMessage)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var error = await Assert.ThrowsAsync<KernelException>(() => CommitFlowOpsAsync(ctx, caller, args));
        Assert.Equal(KernelErrorCode.InvalidArgument, error.Code);
        Assert.Contains(expectedMessage, error.Message);
    }

    [Fact]
    public async Task FlowOpsReportMissingIdsWithoutApplyingAnyOfTheBatch()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var rejected = await CommitFlowOpsAsync(ctx, caller, """
            {"expectedFlowRev":0,"ops":[
              {"op":"upsert","node":{"id":"valid","do":{"kind":"run","cmd":"once"}}},
              {"op":"cancel","id":"missing-cancel"},
              {"op":"remove","id":"missing-remove"}
            ]}
            """);
        Assert.False(rejected.GetProperty("ok").GetBoolean());
        var diagnostics = rejected.GetProperty("diagnostics").EnumerateArray().ToArray();
        Assert.Equal(["$.ops[1].id", "$.ops[2].id"], diagnostics.Select(d => d.GetProperty("path").GetString()));
        Assert.Equal(["Node 'missing-cancel' does not exist in flow.json.", "Node 'missing-remove' does not exist in flow.json."],
            diagnostics.Select(d => d.GetProperty("message").GetString()));
        var current = await ctx.Kernel.GetTrackFlowAsync(snapshot.Track.Id);
        Assert.Equal(0, current.FlowRev);
        Assert.Empty(current.Projection.Nodes);
        Assert.Empty(ctx.CommandRunner.ExecutedCommands);
    }

    [Fact]
    public async Task FlowOpsUseTheSameNodeSchemaDiagnosticsAsContent()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        const string invalid = """{"id":"Bad ID","when":{"after":[2]},"cmd":"move inside do"}""";
        var content = await ctx.Kernel.CommitTrackFlowAsync(snapshot.Track.Id, true, 0, Human,
            content: $$"""{"rev":0,"nodes":[{{invalid}}]}""");
        var rejected = await CommitFlowOpsAsync(ctx, caller,
            $$"""{"expectedFlowRev":0,"dryRun":true,"ops":[{"op":"upsert","node":{{invalid}}}]}""");
        Assert.False(content.Ok);
        Assert.False(rejected.GetProperty("ok").GetBoolean());
        var diagnostics = rejected.GetProperty("diagnostics").EnumerateArray().ToArray();
        Assert.NotEmpty(diagnostics);
        Assert.Equal(content.Diagnostics.Select(d => d.Path.Replace("$.nodes[0]", "$.ops[0].node", StringComparison.Ordinal)),
            diagnostics.Select(d => d.GetProperty("path").GetString()));
        Assert.Equal(content.Diagnostics.Select(d => d.Message), diagnostics.Select(d => d.GetProperty("message").GetString()));
    }

    [Fact]
    public async Task FlowOpsPreserveDirtyHostFlowDraftOnDisk()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var before = await ctx.Kernel.GetTrackFlowAsync(trackId);
        const string dirtyDraft = """{"rev":0,"nodes":[{"id":"local-draft","when":{"at":"2099-01-01T00:00:00Z"},"do":{"kind":"run","cmd":"draft"}}]}""";
        await File.WriteAllTextAsync(before.FilePath!, dirtyDraft);
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);

        var committed = await CommitFlowOpsAsync(ctx, caller, """
            {"expectedFlowRev":0,"ops":[{"op":"upsert","node":{"id":"remote-op","when":{"at":"2099-01-01T00:00:00Z"},"do":{"kind":"run","cmd":"op"}}}]}
            """);
        Assert.True(committed.GetProperty("ok").GetBoolean());
        Assert.Equal(1, committed.GetProperty("flowRev").GetInt64());
        Assert.Equal(dirtyDraft, await File.ReadAllTextAsync(before.FilePath!));
    }

    [Fact]
    public void TrackFlowParserStillReportsDuplicateIdsWhenNodeLacksDo()
    {
        var (spec, errors) = TrackFlowParser.Parse("""
            {"rev":0,"nodes":[{"id":"dup","do":{"kind":"run","cmd":"ok"}},{"id":"dup"}]}
            """);
        Assert.Null(spec);
        Assert.Contains(errors, err => err.Path == "$.nodes[1].id" && err.Message.Contains("Duplicate node id 'dup'"));
        Assert.Contains(errors, err => err.Path == "$.nodes[1].do");
    }

    private static Task<JsonElement> CommitFlowOpsAsync(KernelTestContext ctx, McpSessionPrincipal caller, string args) =>
        ctx.Kernel.InvokeKernelMcpToolAsync(caller, KernelMcpToolNames.FlowCommit, TestJson.Parse(args));

    private static string[] FlowOpsPlanIds(JsonElement receipt, string kind) =>
        receipt.GetProperty("plan").GetProperty(kind).Deserialize<string[]>()!;
}

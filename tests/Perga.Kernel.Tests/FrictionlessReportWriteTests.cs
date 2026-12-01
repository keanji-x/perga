using System.Runtime.CompilerServices;
using System.Text.Json;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.Kernel.Tests.Fakes;
using Perga.ReportDoc;

namespace Perga.Kernel.Tests;

[Collection("Template policy sandbox")]
public sealed class FrictionlessReportWriteTests
{
    private static readonly InteropPrincipal.Human Human = new();

    [Fact]
    public async Task ExplicitAnchorStillWorksAndNullUsesTheSessionAnchor()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var initial = await ctx.Kernel.ReadReportAsync(caller.TrackId);
        var ops = new[] { Section("Plan", "Draft") };

        Assert.Equal(1, Revision(await Commit(ctx, caller, new { ops, anchor = initial.Anchor })));
        Assert.Equal(2, Revision(await Commit(ctx, caller, new { ops, anchor = (object?)null })));
    }

    [Theory]
    [InlineData("""{"docRev":0,"knownBlockRevs":{}}""")]
    [InlineData("""{"docRev":0,"wholeDocumentRead":true}""")]
    [InlineData("""{"knownBlockRevs":{},"wholeDocumentRead":true}""")]
    [InlineData("""{"docRev":0,"knownBlockRevs":{"draft":-1},"wholeDocumentRead":true}""")]
    [InlineData("""{"docRev":0,"knownBlockRevs":{},"wholeDocumentRead":"true"}""")]
    public async Task MalformedExplicitAnchorIsRejected(string anchorJson)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var invalid = await Assert.ThrowsAsync<KernelException>(() => Commit(ctx, caller,
            new { ops = new[] { Section("Plan", "Draft") }, anchor = TestJson.Parse(anchorJson) }));
        Assert.Equal(KernelErrorCode.InvalidArgument, invalid.Code);
        Assert.Contains("Invalid 'anchor' object", invalid.Message);
        Assert.Equal(0, (await ctx.Kernel.ReadReportAsync(caller.TrackId)).DocRev);
    }

    [Fact]
    public async Task LeadCreatesUpdatesAndEditsAcrossTurnsWithoutReading()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var leadId = snapshot.Track.LeadSessionId!;
        JsonElement receipt = default;
        ctx.AgentRuntime.TurnScript = (_, input, ct) => RunTurn(input, ct);

        async IAsyncEnumerable<UnifiedAgentEvent> RunTurn(TurnInput input, [EnumeratorCancellation] CancellationToken ct)
        {
            object operation = input.Prompt.Split('\n')[^1] switch
            {
                "Create" => Section("Plan", "Draft"),
                "Update" => Section("Plan", "Updated"),
                "Edit" => new { op = "edit_block", id = BlockId(receipt), target = "Updated", replacement = "Final" },
                _ => throw new InvalidOperationException("Unexpected test prompt.")
            };
            receipt = await Commit(ctx, ctx.RuntimeCaller(leadId), new { ops = new[] { operation } }, ct);
            yield return new UnifiedAgentEvent.ThreadBound("frictionless-lead");
            yield return new UnifiedAgentEvent.TurnCompleted(new TokenUsage(100, 50, 0, 100_000));
        }

        foreach (var prompt in new[] { "Create", "Update", "Edit" })
            Assert.Equal("completed", (await ctx.SendAndWaitForTurnAsync(leadId, new(prompt, prompt))).Status);

        Assert.Equal(3, Revision(receipt));
        var session = Assert.Single(ctx.AgentRuntime.OpenedSessions);
        Assert.Contains("The Report is empty.", session.LaunchSpec.SystemPrompt);
        Assert.DoesNotContain("ReadAnchor", session.LaunchSpec.SystemPrompt);
        Assert.StartsWith("<report_state>Report empty (docRev 0).</report_state>",
            session.RecordedInputs.First().Prompt);
        Assert.Contains("Final", (await ctx.Kernel.ReadReportAsync(snapshot.Track.Id)).RenderedMarkdown);
    }

    [Theory]
    [InlineData("outline")]
    [InlineData("blocks")]
    public async Task SameRevisionOutlineOrScopedReadPreservesWholeDocumentAnchor(string format)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var lead = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var initial = await Commit(ctx, lead, new
        {
            ops = new[] { Upsert("a", "A1"), Upsert("b", "B1") }
        });

        var scoped = await Read(ctx, lead, new { format, blockIds = new[] { "a" } });
        Assert.Equal(Revision(initial), Revision(scoped));
        var scopedAnchor = scoped.GetProperty("anchor");
        Assert.False(scopedAnchor.GetProperty("wholeDocumentRead").GetBoolean());
        var known = scopedAnchor.GetProperty("knownBlockRevs").EnumerateObject();
        if (format == "outline")
            Assert.Empty(known);
        else
            Assert.Equal("a", Assert.Single(known).Name);

        var receipt = await Commit(ctx, lead, new { ops = new[] { Edit("b", "B1", "B2") } });
        Assert.True(receipt.GetProperty("anchor").GetProperty("wholeDocumentRead").GetBoolean());
        Assert.Contains("B2", (await ctx.Kernel.ReadReportAsync(lead.TrackId)).RenderedMarkdown);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ResumedSessionAfterEvictionRequiresReadOnlyForNonemptyReport(bool populated)
    {
        await using var ctx = new KernelTestContext();
        ctx.AgentRuntime.SupportsSessionResume = true;
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var lead = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var ops = new[] { Section("Plan", "Draft") };
        if (populated)
            await Commit(ctx, lead, new { ops });

        await ctx.Kernel.WaitForTrackIdleAsync(lead.TrackId);
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(lead.TrackId);
        Assert.False(ctx.Kernel.Actors.IsTrackActiveInMemory(lead.TrackId));
        var resumed = await ctx.OpenMcpCallerAsync(lead.SessionId);
        Assert.NotNull(ctx.AgentRuntime.OpenedSessions.Last().LaunchSpec.ResumeNativeThreadId);
        if (populated)
        {
            var conflict = await Assert.ThrowsAsync<KernelException>(() => Commit(ctx, resumed, new { ops }));
            Assert.Equal(KernelErrorCode.Conflict, conflict.Code);
            Assert.Contains("No Report revision is recorded for this session", conflict.Message);
            await Read(ctx, resumed, new { sectionH1 = "Plan" });
        }

        Assert.Equal(populated ? 2 : 1, Revision(await Commit(ctx, resumed, new { ops })));
    }

    [Fact]
    public async Task ResumedSessionAfterEvictionCannotRestoreAPeerDeletedReportWithoutReading()
    {
        await using var ctx = new KernelTestContext();
        ctx.AgentRuntime.SupportsSessionResume = true;
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var lead = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        const string id = "draft";
        await Commit(ctx, lead, new { ops = new[] { Upsert(id, "Draft") } });
        var peer = await OpenPeer(ctx, lead.TrackId);
        var deletion = await Commit(ctx, peer, new { ops = new[] { new { op = "delete", id } } });

        await ctx.Kernel.WaitForTrackIdleAsync(lead.TrackId);
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(lead.TrackId);
        Assert.False(ctx.Kernel.Actors.IsTrackActiveInMemory(lead.TrackId));
        var resumed = await ctx.OpenMcpCallerAsync(lead.SessionId);
        Assert.NotNull(ctx.AgentRuntime.OpenedSessions.Last().LaunchSpec.ResumeNativeThreadId);

        var conflict = await Assert.ThrowsAsync<KernelException>(() =>
            Commit(ctx, resumed, new { ops = new[] { Upsert(id, "Edited draft") } }));
        Assert.Equal(KernelErrorCode.Conflict, conflict.Code);
        Assert.Contains("No Report revision is recorded for this session", conflict.Message);
        var report = await ctx.Kernel.ReadReportAsync(lead.TrackId);
        Assert.Equal(Revision(deletion), report.DocRev);
        Assert.Empty(report.Blocks);
    }

    [Fact]
    public async Task TemplateSeedAndEpochHandoverRefreshTheObservedReport()
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var lead = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var seeded = await Call(ctx, lead, KernelMcpToolNames.TrackSet, new
        {
            source = """
                export default { id: 'e2', title: 'E2', report: { initialMarkdown: '# Plan\n\nSeed' } };
                """
        });
        Assert.Equal(1, seeded.GetProperty("reportAnchor").GetProperty("docRev").GetInt32());
        await Commit(ctx, lead, new { ops = new[] { Section("Plan", "Lead update") } });

        var peer = await OpenPeer(ctx, lead.TrackId);
        await Commit(ctx, peer, new { ops = new[] { Section("Plan", "Peer update") } });
        var compacted = await ctx.Kernel.ControlSessionAsync(lead.SessionId, new("compact"), Human, default);
        Assert.Equal(2, compacted.Epoch);
        Assert.Contains("Peer update", ctx.AgentRuntime.OpenedSessions.Last().LaunchSpec.SystemPrompt);

        var receipt = await Commit(ctx, ctx.RuntimeCaller(lead.SessionId), new { ops = new[] { Section("Plan", "After handover") } });
        Assert.Equal(4, Revision(receipt));
    }

    [Fact]
    public async Task ScopedReadDoesNotRestoreAuthorityOverRecreatedBlockId()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var lead = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        await Commit(ctx, lead, new { ops = new[] { Upsert("old", "Original"), Upsert("keep", "Keep") } });
        var peer = await OpenPeer(ctx, lead.TrackId);
        var delete = new { ops = new[] { new { op = "delete", id = "old" } } };
        await Commit(ctx, peer, delete);
        var replacement = await Commit(ctx, peer, new { ops = new[] { Upsert("old", "Peer replacement") } });
        Assert.Equal(1, replacement.GetProperty("anchor").GetProperty("knownBlockRevs").GetProperty("old").GetInt32());

        var scoped = await Read(ctx, lead, new { blockIds = new[] { "keep" } });
        Assert.Equal(3, Revision(scoped));
        Assert.Equal("keep", BlockId(scoped));

        var overwrite = new { ops = new[] { Upsert("old", "Overwrite") } };
        Assert.Equal("unread_block", (await Assert.ThrowsAsync<ReportConflictException>(() => Commit(ctx, lead, delete))).Code);
        Assert.Equal("unread_block", (await Assert.ThrowsAsync<ReportConflictException>(() => Commit(ctx, lead, overwrite))).Code);

        var receipt = await Commit(ctx, lead, new { ops = new[] { Edit("keep", "Keep", "Updated") } });
        Assert.Equal("keep", BlockId(receipt));
        Assert.Contains("Peer replacement", (await ctx.Kernel.ReadReportAsync(lead.TrackId)).RenderedMarkdown);
    }

    [Fact]
    public async Task PeerDeletionRejectsAnOmittedAnchorUpsertWithoutARefresh()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var lead = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        const string id = "draft";
        await Commit(ctx, lead, new { ops = new[] { Upsert(id, "Draft") } });
        var peer = await OpenPeer(ctx, lead.TrackId);
        await Commit(ctx, peer, new { ops = new[] { new { op = "delete", id } } });

        var conflict = await Assert.ThrowsAsync<ReportConflictException>(() =>
            Commit(ctx, lead, new { ops = new[] { Upsert(id, "Edited draft") } }));
        Assert.Equal("block_deleted", conflict.Code);
        var report = await ctx.Kernel.ReadReportAsync(lead.TrackId);
        Assert.Equal(2, report.DocRev);
        Assert.DoesNotContain(report.Blocks, block => block.Id == id);
    }

    [Theory]
    [InlineData("report.commit", false)]
    [InlineData("tool.report_commit", false)]
    [InlineData("report.commit", true)]
    [InlineData("tool.report_commit", true)]
    public async Task ApprovalReusesTheOriginalAnchorEvenAfterTheCallerRefreshesItsRead(string action, bool deleteBlock)
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var lead = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!, ct);
        await Call(ctx, lead, KernelMcpToolNames.TrackSet, new
        {
            source = $$"""
                export default { id: 'e2', title: 'E2',
                  before(a) {
                    return a.type === '{{action}}' && (a.nextMarkdown ?? JSON.stringify(a.arguments)).includes('Approval candidate')
                      ? AskHuman('Approve?') : Allow();
                  }
                };
                """
        }, ct);
        const string id = "draft";
        await Commit(ctx, lead, new { ops = new[] { Upsert(id, "Draft") } }, ct);
        var peer = await OpenPeer(ctx, lead.TrackId);
        var pending = Commit(ctx, lead, new { ops = new[] { Upsert(id, "Approval candidate") } }, ct);
        ApprovalDto? approval;
        while ((approval = (await ctx.Kernel.GetTrackAggregateAsync(lead.TrackId, ct)).PendingApprovals.SingleOrDefault()) is null)
        {
            if (pending.IsCompleted)
                await pending;
            await Task.Delay(10, ct);
        }

        if (deleteBlock)
            await Commit(ctx, peer, new { ops = new[] { new { op = "delete", id } } }, ct);
        else
            await Commit(ctx, peer, new { ops = new[] { Edit(id, "Draft", "Peer update") } }, ct);
        await Read(ctx, lead, new { }, ct);
        await ctx.Kernel.RespondInteractionAsync(approval.SessionId, approval.Id,
            new(ExecutionId: approval.ExecutionId, OptionId: approval.Options.Single(option => option.IsApproval).Id), Human, ct);

        Assert.Equal(deleteBlock ? "block_deleted" : "stale_block_rev",
            (await Assert.ThrowsAsync<ReportConflictException>(() => pending)).Code);
        var report = await ctx.Kernel.ReadReportAsync(lead.TrackId, ct: ct);
        Assert.Equal(2, report.DocRev);
        if (deleteBlock)
            Assert.Empty(report.Blocks);
        else
            Assert.Contains("Peer update", report.RenderedMarkdown);
    }

    [Fact]
    public async Task RuntimeAndPolicyDenialsPrecedeImplicitCommitArgumentErrors()
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var lead = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        await Call(ctx, lead, KernelMcpToolNames.TrackSet, new
        {
            source = """
                export default { id: 'e2', title: 'E2',
                  before(a) { return a.type === 'tool.report_commit' ? Deny('Writes disabled') : Allow(); }
                };
                """
        });
        var invalid = new { ops = "not an array" };

        var rejected = await Assert.ThrowsAsync<KernelException>(() =>
            Commit(ctx, lead with { Token = "invalid" }, invalid));
        Assert.Equal(KernelErrorCode.Conflict, rejected.Code);
        Assert.Contains("runtime", rejected.Message);

        var denied = await Assert.ThrowsAsync<KernelException>(() => Commit(ctx, lead, invalid));
        Assert.Equal(KernelErrorCode.PolicyDenied, denied.Code);
        Assert.Equal("Writes disabled", denied.Message);
    }

    private static async Task<McpSessionPrincipal> OpenPeer(KernelTestContext ctx, string trackId)
    {
        var (peer, _) = await ctx.Kernel.CreateSessionAsync(trackId, new(Title: "Peer"), "peer", Human, default);
        return await ctx.OpenMcpCallerAsync(peer.Session.Id);
    }

    private static object Section(string title, string markdown) => new { op = "replace_section", sectionH1 = title, markdown };
    private static object Upsert(string id, string markdown) => new { op = "upsert", id, markdown };
    private static int Revision(JsonElement receipt) => receipt.GetProperty("docRev").GetInt32();
    private static object Edit(string id, string target, string replacement) => new { op = "edit_block", id, target, replacement };
    private static string BlockId(JsonElement receipt) =>
        Assert.Single(receipt.GetProperty("anchor").GetProperty("knownBlockRevs").EnumerateObject()).Name;

    private static Task<JsonElement> Commit(KernelTestContext ctx, McpSessionPrincipal caller, object args, CancellationToken ct = default) =>
        Call(ctx, caller, KernelMcpToolNames.ReportCommit, args, ct);

    private static Task<JsonElement> Read(KernelTestContext ctx, McpSessionPrincipal caller, object args, CancellationToken ct = default) =>
        Call(ctx, caller, KernelMcpToolNames.ReportRead, args, ct);

    private static Task<JsonElement> Call(KernelTestContext ctx, McpSessionPrincipal caller, string tool, object args, CancellationToken ct = default) =>
        KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, caller, tool, TestJson.FromObject(args), ct);
}

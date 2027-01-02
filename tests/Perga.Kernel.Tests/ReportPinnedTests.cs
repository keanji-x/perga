using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Events;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.Kernel.Tests.Fakes;
using Perga.ReportDoc;

namespace Perga.Kernel.Tests;

public sealed class ReportPinnedTests
{
    [Fact]
    public async Task PinNormalizesBlankLinesAndVersionsOnlyChangesIndependentlyOfReportEdits()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        var original = await ctx.Kernel.ReadReportAsync(id);
        var tip = await ctx.Store.GetEventTipIdAsync(default);
        var first = await ctx.Kernel.SetReportPinnedAsync(id, new("\t\r\n  A\rB  \r\n \n", 0));
        Assert.Equal(new ReportPinnedResult("  A\nB  ", 1, 7, 4096), first);
        Assert.Equal(first, await ctx.Kernel.SetReportPinnedAsync(id, new(first.PinnedMarkdown, 1)));
        var stale = await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.SetReportPinnedAsync(id, new(first.PinnedMarkdown, 0)));
        Assert.Equal(KernelErrorCode.Conflict, stale.Code);
        var evt = Assert.Single(await ctx.Store.ListEventsSinceAsync(tip, id), e => e.Kind == KernelEventKinds.ReportUpdated);
        Assert.Equal(1, evt.Payload.GetProperty("pinnedRev").GetInt32());
        var read = await ctx.Kernel.ReadReportAsync(id);
        Assert.Equal(original.DocRev, read.DocRev);
        Assert.Equal(first.PinnedMarkdown, read.PinnedMarkdown);
        var edit = await ctx.Kernel.CommitReportAsync(id, snapshot.Track.LeadSessionId!,
            new(original.Anchor, [new BlockOp.UpsertBlockOp(null, ReportBlockKind.Prose, "body", null)]));
        Assert.Equal((first.PinnedMarkdown, 1), (edit.PinnedMarkdown, edit.PinnedRev));
        var stored = await ctx.Kernel.ReadReportSnapshotAsync(id, null, null, false);
        Assert.Equal((first.PinnedMarkdown, 1), (stored.PinnedMarkdown, stored.PinnedRev));
    }

    [Fact]
    public async Task PinLimitsUtf8BytesAndRejectsClosedTracks()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        var text = new string('字', 1365) + "!";
        var large = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.SetReportPinnedAsync(id, new(text + "!")));
        Assert.Equal(KernelErrorCode.InvalidArgument, large.Code);
        Assert.Equal(new ReportPinnedResult(text, 1, 4096, 4096), await ctx.Kernel.SetReportPinnedAsync(id, new(text + "\r\n")));
        await ctx.Kernel.CloseTrackAsync(id, snapshot.Track.LeadSessionId!);
        var closed = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.SetReportPinnedAsync(id, new("")));
        Assert.Equal(KernelErrorCode.Conflict, closed.Code);
    }

    [Fact]
    public async Task MemoryTrackRejectsPinAndSkipsExistingContent()
    {
        await using var ctx = new KernelTestContext();
        var (area, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        await ctx.Kernel.SetReportPinnedAsync(id, new("existing"));
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(id);
        ctx.Store.MemoryBinding = new(MemoryTrackBinding.ScopeKeyFor(area.Id), area.Id, id);
        var error = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.SetReportPinnedAsync(id, new("other")));
        Assert.Equal(KernelErrorCode.Forbidden, error.Code);
        await ctx.SendAndWaitForTurnAsync(snapshot.Track.LeadSessionId!, new("review", "review"));
        Assert.Equal("review", Assert.Single(Assert.Single(ctx.AgentRuntime.OpenedSessions).RecordedInputs).Prompt);
    }

    [Fact]
    public async Task InjectsOnlyChangesPerSessionAndRefreshesAfterNativeCompactionAndReset()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        var lead = snapshot.Track.LeadSessionId!;
        var human = new InteropPrincipal.Human();
        async Task<string> Prompt(string key)
        {
            Assert.Equal("completed", (await ctx.SendAndWaitForTurnAsync(lead, new(key, key))).Status);
            return ctx.AgentRuntime.OpenedSessions.Last().RecordedInputs.Last().Prompt;
        }

        await ctx.Kernel.SetReportPinnedAsync(id, new("alpha"));
        Assert.StartsWith("<pinned_report rev=\"1\">\nalpha\n</pinned_report>\n\n", await Prompt("first"));
        var session = Assert.Single(ctx.AgentRuntime.OpenedSessions);
        Assert.DoesNotContain("<pinned_report", await Prompt("same"));
        await ctx.Kernel.SetReportPinnedAsync(id, new("beta"));
        const string updated = "<pinned_report rev=\"2\">\nbeta\n</pinned_report>\n\n";
        Assert.StartsWith(updated, await Prompt("updated"));
        session.SupportsNativeCompact = true;
        await ctx.Kernel.ControlSessionAsync(lead, new("compact"), human, default);
        Assert.Equal(1, session.CompactCalls);
        Assert.StartsWith(updated, await Prompt("compacted"));
        await ctx.Kernel.ControlSessionAsync(lead, new("reset_context"), human, default);
        Assert.StartsWith(updated, await Prompt("reset"));
        var resumed = ctx.AgentRuntime.OpenedSessions.Last();
        Assert.NotSame(session, resumed);
        Assert.Equal(session.LaunchSpec.SystemPrompt, resumed.LaunchSpec.SystemPrompt);
        Assert.Equal(new ReportPinnedResult("", 3, 0, 4096), await ctx.Kernel.SetReportPinnedAsync(id, new(" \r\n\t")));
        resumed.SupportsNativeCompact = true;
        await ctx.Kernel.ControlSessionAsync(lead, new("compact"), human, default);
        Assert.StartsWith("<pinned_report>cleared</pinned_report>\n\n", await Prompt("cleared"));
        Assert.DoesNotContain("<pinned_report", await Prompt("empty"));
    }

    [Fact]
    public async Task FailedBeforeDeliveryDoesNotConsumePin()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var lead = snapshot.Track.LeadSessionId!;
        await ctx.Kernel.SetReportPinnedAsync(snapshot.Track.Id, new("retry"));
        ctx.AgentRuntime.TurnScript = (_, _, _) => Reject();
        Assert.Equal("failed", (await ctx.SendAndWaitForTurnAsync(lead, new("first", "first"))).Status);
        ctx.AgentRuntime.TurnScript = null;
        Assert.Equal("completed", (await ctx.SendAndWaitForTurnAsync(lead, new("again", "again"))).Status);
        var inputs = ctx.AgentRuntime.OpenedSessions.SelectMany(s => s.RecordedInputs).ToArray();
        Assert.Equal(2, inputs.Length);
        Assert.All(inputs, input => Assert.StartsWith("<pinned_report rev=\"1\">\nretry\n</pinned_report>\n\n", input.Prompt));

        static async IAsyncEnumerable<UnifiedAgentEvent> Reject()
        {
            await Task.Yield();
            yield return new UnifiedAgentEvent.TurnError("rejected", "Before prompt", false, IsConclusive: true, BeforePrompt: true);
        }
    }

    [Fact]
    public async Task McpPinReachesUnboundAndBoundSessionsButWorkerCannotWrite()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        var lead = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var emptyRead = await KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, lead, KernelMcpToolNames.ReportRead,
            TestJson.Parse("""{"format":"outline"}"""));
        Assert.False(emptyRead.TryGetProperty("pinnedMarkdown", out _));
        Assert.False(emptyRead.TryGetProperty("pinnedRev", out _));
        var args = TestJson.FromObject(new { content = "shared", expectedPinnedRev = 0 });
        var receipt = await KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, lead, KernelMcpToolNames.ReportPin, args);
        Assert.Equal(1, receipt.GetProperty("pinnedRev").GetInt32());
        var read = await KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, lead, KernelMcpToolNames.ReportRead,
            TestJson.Parse("""{"format":"outline"}"""));
        Assert.Equal("shared", read.GetProperty("pinnedMarkdown").GetString());
        Assert.Equal(1, read.GetProperty("pinnedRev").GetInt32());

        await ctx.SendAndWaitForTurnAsync(lead.SessionId, new("lead", "lead"));
        await ctx.Kernel.CreateSessionAsync(id, new(Title: "Helper", Prompt: "review"), "helper", new InteropPrincipal.Human(), default);
        await ctx.Kernel.WaitForTrackIdleAsync(id);
        var worker = await FlowFixture.StartWorkerAsync(ctx.Kernel, id, FlowFixture.Worker("worker", "inspect"));
        await ctx.Kernel.WaitForTrackIdleAsync(id);
        var sessions = ctx.AgentRuntime.OpenedSessions.ToArray();
        Assert.Equal(3, sessions.Length);
        Assert.All(sessions, s => Assert.StartsWith("<pinned_report rev=\"1\">\nshared\n</pinned_report>\n\n", s.RecordedInputs.Last().Prompt));
        var caller = ctx.RuntimeCaller(worker.Session.Id);
        Assert.DoesNotContain(KernelMcpCatalog.GetToolsForSession(caller.BoundTaskId), t => t.Name == KernelMcpToolNames.ReportPin);
        var denied = await Assert.ThrowsAsync<KernelException>(() =>
            KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, caller, KernelMcpToolNames.ReportPin, args));
        Assert.Equal(KernelErrorCode.Forbidden, denied.Code);
    }

    [Fact]
    public async Task ProviderSwitchRollbackAndFailedNativeCompactPreservePinnedContext()
    {
        await using var ctx = new KernelTestContext();
        ctx.AgentRuntime.SupportsFork = true;
        ctx.AgentRuntime.Providers =
        [
            new("codex", true, "1", null, []),
            new("claude", true, "1", null, [])
        ];
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        var lead = snapshot.Track.LeadSessionId!;
        var human = new InteropPrincipal.Human();

        async Task<string> Prompt(string text)
        {
            await ctx.SendAndWaitForTurnAsync(lead, new(text, text));
            return ctx.AgentRuntime.OpenedSessions.Last().RecordedInputs.Last().Prompt;
        }

        await ctx.Kernel.SetReportPinnedAsync(id, new("pinned"));
        Assert.StartsWith("<pinned_report rev=\"1\">\npinned\n</pinned_report>\n\n", await Prompt("t1"));

        // Provider switch starts an empty lineage while preserving epoch; unchanged pin must be injected once.
        await ctx.Kernel.UpdateSessionAsync(lead, new(Provider: "claude"), human, default);
        Assert.StartsWith("<pinned_report rev=\"1\">\npinned\n</pinned_report>\n\n", await Prompt("t2"));
        Assert.DoesNotContain("<pinned_report", await Prompt("t3"));

        // Failed native compaction after provider compact still invalidates the pin cursor.
        var claude = ctx.AgentRuntime.OpenedSessions.Last();
        claude.SupportsNativeCompact = true;
        claude.CompactHandler = (_, _) => Task.FromException<NativeCompactResult>(new InvalidOperationException("commit aborted"));
        await Assert.ThrowsAsync<InvalidOperationException>(() => ctx.Kernel.ControlSessionAsync(lead, new("compact"), human, default));
        var beforeClear = await ctx.SendAndWaitForTurnAsync(lead, new("t4", "t4"));
        Assert.StartsWith("<pinned_report rev=\"1\">\npinned\n</pinned_report>\n\n", ctx.AgentRuntime.OpenedSessions.Last().RecordedInputs.Last().Prompt);

        // Clearing pin then rolling back to before the clear emits cleared once so resurrected history is invalidated.
        await ctx.Kernel.SetReportPinnedAsync(id, new(""));
        var clearedTurn = await ctx.SendAndWaitForTurnAsync(lead, new("t5", "t5"));
        Assert.StartsWith("<pinned_report>cleared</pinned_report>\n\n", ctx.AgentRuntime.OpenedSessions.Last().RecordedInputs.Last().Prompt);
        await ctx.Kernel.ControlSessionAsync(lead, new("rollback", beforeClear.Id, clearedTurn.Epoch), human, default);
        Assert.StartsWith("<pinned_report>cleared</pinned_report>\n\n", await Prompt("t6"));
        Assert.DoesNotContain("<pinned_report", await Prompt("t7"));
    }
}

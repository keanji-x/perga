using System.Runtime.CompilerServices;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.Kernel.Tests.Fakes;
using Perga.ReportDoc;

namespace Perga.Kernel.Tests;

[Collection("Template policy sandbox")]
public sealed class TemplateEntryOptimizationTests
{
    [Fact]
    public async Task LeadSystemPrompt_UsesReportFirstModelAndKeepsTurnStateOutOfSystemPrompt()
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        ctx.Kernel.Templates.RegisterTemplate("""
            export default {
              id: 'research', title: 'Research', description: 'Compare sources and document findings.',
              inputs: { topic: { type: 'string', default: 'Example' } }
            };
            """);
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        await ctx.SendAndWaitForTurnAsync(snap.Track.LeadSessionId!, new SendSessionMessageRequest("帮我做小米投研", "lead-prompt-check"));

        var session = Assert.Single(ctx.AgentRuntime.OpenedSessions);
        var leadPrompt = session.LaunchSpec.SystemPrompt;

        var flow = await ctx.Kernel.GetTrackFlowAsync(snap.Track.Id);
        Assert.Equal($$"""
            You are the Lead Session for Perga Track `{{snap.Track.Id}}` (title: `{{snap.Track.Title}}`).

            ## Workspace & Collaboration Model
            The user sees two surfaces side by side:
            - **Report** — the primary deliverable for analysis, decisions, and current progress.
            - **Conversation** — a brief intercom for a 2–4 sentence guide to the Report and any questions the user needs to answer.

            ## How to Work
            - **Report-first by default**: Write or update the Report with `report_commit` before ending the turn for any analysis, comparison, plan, design, decision, research finding, progress update, or multi-point structured output. Give an untitled Track a clear title with `track_rename`.
            - **Trivial Q&A only**: Reply briefly in Conversation.
            - **Structured or recurring work**: Templates are optional and composable (widgets, structured `data`, starter Flow, worker routing). If the task fits a repeatable workflow (e.g., structured engineering delivery, ongoing tracking, or periodic checks), check `template_list` before writing the first Report, resolve any task-specific inputs (`template_read` if needed), and apply a fit with `track_set`; skip templates for ad-hoc work.
            - **Parallel work, independent review, gates, or schedules**: Use a child session (`session_create`) for lightweight collaboration, or declare formal multi-step tasks, reviews, watches, schedules, and independent child Tracks in Flow (`flow_commit`; Host file: `{{flow.FilePath}}`, `flowRev`: {{snap.Track.FlowRev}}).

            ## Boundaries
            - You are the single authority over template binding and Flow orchestration on this Track; never stop, reset, or archive yourself.
            - Follow each tool's schema for exact parameters and receipts.

            ## Current Report
            The Report is empty. Commit directly with ReadAnchor `{"docRev":0,"knownBlockRevs":{},"wholeDocumentRead":true}` (no `report_read` needed), or apply a fitting template with `track_set` first and use its `reportAnchor`.
            """, leadPrompt);
        Assert.Equal("""
            <report_state>Report empty (docRev 0). Ready anchor: {"docRev":0,"knownBlockRevs":{},"wholeDocumentRead":true}. Write substantive work to the Report and keep chat brief.</report_state>

            帮我做小米投研
            """, Assert.Single(session.RecordedInputs).Prompt);
    }

    [Fact]
    public async Task LeadTurnState_FollowsReportAndDataRevisions()
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        ctx.Kernel.Templates.RegisterTemplate("""
            export default { id: 'e1', title: 'E1', data: { initial: { ready: false } } };
            """);
        var (_, snap) = await ctx.CreateDefaultTrackAsync(templateId: "e1");
        var trackId = snap.Track.Id;
        var leadId = snap.Track.LeadSessionId!;
        const string readyAnchor = """{"docRev":0,"knownBlockRevs":{},"wholeDocumentRead":true}""";
        ctx.AgentRuntime.TurnScript = (_, input, ct) => RunTurnAsync(input, ct);

        async IAsyncEnumerable<UnifiedAgentEvent> RunTurnAsync(TurnInput input, [EnumeratorCancellation] CancellationToken ct)
        {
            if (input.Prompt.EndsWith("Write the report", StringComparison.Ordinal))
            {
                await KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, ctx.RuntimeCaller(leadId),
                    KernelMcpToolNames.ReportCommit, TestJson.FromObject(new
                    {
                        anchor = TestJson.Parse(readyAnchor),
                        ops = new[]
                        {
                            new { op = "replace_section", sectionH1 = "Result", markdown = "Initial conclusion." },
                            new { op = "replace_section", sectionH1 = "Evidence", markdown = "Supporting detail." }
                        }
                    }), ct);
            }
            if (input.Prompt.EndsWith("Update the data", StringComparison.Ordinal))
                await ctx.Kernel.PatchTrackDataAsync(trackId, TestJson.Parse("""{"ready":true}"""), "test", ct: ct);

            yield return new UnifiedAgentEvent.ThreadBound("thr_e1");
            yield return new UnifiedAgentEvent.TextDelta("Done.");
            yield return new UnifiedAgentEvent.TurnCompleted(new TokenUsage(100, 50, 0, 100_000));
        }

        async Task<string> SendAsync(string message, string key)
        {
            Assert.Equal("completed", (await ctx.SendAndWaitForTurnAsync(leadId, new(message, key))).Status);
            return Assert.Single(ctx.AgentRuntime.OpenedSessions).RecordedInputs.Last().Prompt;
        }

        var blank = await SendAsync("Write the report", "write");
        Assert.Contains($"<report_state>Report empty (docRev 0). Ready anchor: {readyAnchor}.", blank, StringComparison.Ordinal);
        Assert.Contains("Write substantive work to the Report and keep chat brief.</report_state>", blank, StringComparison.Ordinal);

        const string outline = """<report_state>Report docRev 1; H1: ["Result","Evidence"]""";
        Assert.Contains(outline + ".</report_state>", await SendAsync("Review it", "review"), StringComparison.Ordinal);
        Assert.Contains(outline + "; unchanged for 1 lead turn.</report_state>", await SendAsync("Check it", "check"), StringComparison.Ordinal);
        Assert.Contains(outline + "; unchanged for 2 lead turns.</report_state>", await SendAsync("Update the data", "data"), StringComparison.Ordinal);
        Assert.Contains(outline + ".</report_state>", await SendAsync("Review again", "after-data"), StringComparison.Ordinal);

        var report = await ctx.Kernel.ReadReportAsync(trackId);
        await ctx.Kernel.CommitReportAsync(trackId, leadId,
            new(report.Anchor, [new BlockOp.ReplaceSectionOp("Result", "Updated conclusion.")]));
        Assert.Contains(outline.Replace("docRev 1", "docRev 2") + ".</report_state>",
            await SendAsync("Read the updated result", "after-report"), StringComparison.Ordinal);
    }

    [Fact]
    public async Task LeadTurnState_BoundsReportOutlineAndPreservesValidTitleText()
    {
        await using var ctx = new KernelTestContext();
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        var trackId = snap.Track.Id;
        var leadId = snap.Track.LeadSessionId!;
        var exactTitle = new string('a', 60);
        var longTitle = new string('b', 63);
        var emojiPrefix = new string('c', 58);
        var emojiTitle = emojiPrefix + "😀 and more";
        string[] titles = [exactTitle, longTitle, emojiTitle, "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];
        var report = await ctx.Kernel.ReadReportAsync(trackId);
        await ctx.Kernel.CommitReportAsync(trackId, leadId,
            new(report.Anchor, titles.Select(title => (BlockOp)new BlockOp.ReplaceSectionOp(title, "Content.")).ToArray()));

        await ctx.SendAndWaitForTurnAsync(leadId, new("Review the report", "review-long-outline"));

        var prompt = Assert.Single(Assert.Single(ctx.AgentRuntime.OpenedSessions).RecordedInputs).Prompt;
        Assert.StartsWith($"""
            <report_state>Report docRev 1; H1: ["{exactTitle}","{longTitle[..59]}…","{emojiPrefix}…","Four","Five","Six","Seven","Eight"] (+2 more).</report_state>
            """, prompt);
    }

    [Fact]
    public async Task LeadSystemPrompt_SwitchesTemplateGuidanceWhenTemplateIsActive()
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        ctx.Kernel.Templates.RegisterTemplate("""
            export default { id: 'delivery', title: 'Delivery', description: 'Deliver changes cleanly.' };
            """);
        var (_, snap) = await ctx.CreateDefaultTrackAsync(templateId: "delivery");
        await ctx.SendAndWaitForTurnAsync(snap.Track.LeadSessionId!, new("Review the scope", "lead-bound-template"));

        var leadPrompt = Assert.Single(ctx.AgentRuntime.OpenedSessions).LaunchSpec.SystemPrompt;
        Assert.Contains("**Active template**", leadPrompt, StringComparison.Ordinal);
        Assert.DoesNotContain("check `template_list`", leadPrompt, StringComparison.Ordinal);
        Assert.DoesNotContain("apply a fitting template with `track_set` first", leadPrompt, StringComparison.Ordinal);
        Assert.Contains("""{"docRev":0,"knownBlockRevs":{},"wholeDocumentRead":true}""", leadPrompt, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task LeadSystemPrompt_ReflectsTheCurrentReportAfterEarlierCommits(bool emptyAfterDeletion)
    {
        await using var ctx = new KernelTestContext();
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        var leadId = snap.Track.LeadSessionId!;
        var committed = await ctx.Kernel.CommitReportAsync(snap.Track.Id, leadId,
            new(new ReadAnchor(0, new Dictionary<string, int>(), WholeDocumentRead: true),
                [new BlockOp.ReplaceSectionOp("Overview", "An existing plan.")]));
        if (emptyAfterDeletion)
        {
            await ctx.Kernel.CommitReportAsync(snap.Track.Id, leadId,
                new(committed.Anchor, [new BlockOp.DeleteBlockOp(Assert.Single(committed.Blocks).Id)]));
        }

        await ctx.SendAndWaitForTurnAsync(leadId, new("Review the plan", "lead-current-report"));

        var prompt = Assert.Single(ctx.AgentRuntime.OpenedSessions).LaunchSpec.SystemPrompt;
        if (emptyAfterDeletion)
        {
            Assert.Contains("""{"docRev":2,"knownBlockRevs":{},"wholeDocumentRead":true}""", prompt, StringComparison.Ordinal);
        }
        else
        {
            Assert.Contains($"## Current Report\n{committed.RenderedMarkdown}", prompt, StringComparison.Ordinal);
            Assert.DoesNotContain("The Report is empty.", prompt, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task LeadSystemPrompt_PreservesLeadingCommentOnlyReport()
    {
        var reportEngine = new ReportDocEngine();
        await using var ctx = new KernelTestContext(reportEngine: reportEngine);
        var (area, snap) = await ctx.CreateDefaultTrackAsync();
        var leadId = snap.Track.LeadSessionId!;
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(snap.Track.Id);

        var commentOnly = new ReportDocument(0, string.Empty, "<!-- track header -->", []);
        await ctx.Store.SaveReportAsync(
            snap.Track.Id,
            commentOnly,
            reportEngine.CompressZstd(commentOnly.Blocks),
            leadId,
            "seed comment-only report",
            new EventEnvelopeDto(null, area.Id, snap.Track.Id, "report.updated", TestJson.FromObject(new { }), 0),
            default);

        await ctx.SendAndWaitForTurnAsync(leadId, new("Review header", "lead-comment-only-report"));

        var prompt = Assert.Single(ctx.AgentRuntime.OpenedSessions).LaunchSpec.SystemPrompt;
        Assert.Contains("## Current Report\n<!-- track header -->", prompt, StringComparison.Ordinal);
        Assert.DoesNotContain("The Report is empty.", prompt, StringComparison.Ordinal);
    }

    [Fact]
    public async Task MemoryLead_OmitsReportFirstGuidanceAndTurnStateAcrossEpochs()
    {
        await using var ctx = new KernelTestContext();
        var (area, snap) = await ctx.CreateDefaultTrackAsync();
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(snap.Track.Id);
        ctx.Store.MemoryBinding = new(MemoryTrackBinding.ScopeKeyFor(area.Id), area.Id, snap.Track.Id);

        var leadId = snap.Track.LeadSessionId!;
        var human = new InteropPrincipal.Human();
        await ctx.SendAndWaitForTurnAsync(leadId, new("Review memory", "memory-prompt-check"));

        var session = Assert.Single(ctx.AgentRuntime.OpenedSessions);
        var prompt = session.LaunchSpec.SystemPrompt;
        Assert.DoesNotContain("<report_state>", Assert.Single(session.RecordedInputs).Prompt, StringComparison.Ordinal);
        Assert.Contains("This Track's report projects live Memory entries", prompt, StringComparison.Ordinal);
        Assert.Contains("live read-only projection", prompt, StringComparison.Ordinal);
        Assert.DoesNotContain("The Report is empty.", prompt, StringComparison.Ordinal);
        Assert.DoesNotContain("Report-first", prompt, StringComparison.Ordinal);
        Assert.DoesNotContain("`report_commit`", prompt, StringComparison.Ordinal);
        Assert.DoesNotContain("`track_rename`", prompt, StringComparison.Ordinal);
        Assert.DoesNotContain("`template_list`", prompt, StringComparison.Ordinal);

        Assert.Equal(2, (await ctx.Kernel.ControlSessionAsync(leadId, new("compact"), human, default)).Epoch);
        await ctx.SendAndWaitForTurnAsync(leadId, new("Review again", "memory-after-compaction"));
        var resumed = ctx.AgentRuntime.OpenedSessions.Last();
        Assert.DoesNotContain("Report-first", resumed.LaunchSpec.SystemPrompt, StringComparison.Ordinal);
        Assert.Equal("Review again", Assert.Single(resumed.RecordedInputs).Prompt);
    }

    [Fact]
    public async Task Subagent_OmitsReportFirstGuidanceAndTurnStateAcrossEpochs()
    {
        await using var ctx = new KernelTestContext();
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        var human = new InteropPrincipal.Human();
        var created = await ctx.Kernel.CreateSessionAsync(snap.Track.Id, new CreateSessionRequest(Title: "Helper", Prompt: "Inspect the workspace"),
            requestKey: "subagent-prompt-check", caller: human, ct: default);
        await ctx.Kernel.WaitForTrackIdleAsync(snap.Track.Id);

        var session = Assert.Single(ctx.AgentRuntime.OpenedSessions);
        var prompt = session.LaunchSpec.SystemPrompt;
        Assert.DoesNotContain("<report_state>", Assert.Single(session.RecordedInputs).Prompt, StringComparison.Ordinal);
        Assert.Contains("Collaborative Subagent", prompt, StringComparison.Ordinal);
        Assert.DoesNotContain("The Report is empty.", prompt, StringComparison.Ordinal);
        Assert.DoesNotContain("Report-first", prompt, StringComparison.Ordinal);
        Assert.DoesNotContain("`report_commit`", prompt, StringComparison.Ordinal);
        Assert.DoesNotContain("`track_rename`", prompt, StringComparison.Ordinal);

        var subagentId = created.Receipt.Session.Id;
        Assert.Equal(2, (await ctx.Kernel.ControlSessionAsync(subagentId, new("compact"), human, default)).Epoch);
        await ctx.SendAndWaitForTurnAsync(subagentId, new("Check again", "subagent-after-compaction"));
        var resumed = ctx.AgentRuntime.OpenedSessions.Last();
        Assert.DoesNotContain("Report-first", resumed.LaunchSpec.SystemPrompt, StringComparison.Ordinal);
        Assert.Equal("Check again", Assert.Single(resumed.RecordedInputs).Prompt);
    }
}

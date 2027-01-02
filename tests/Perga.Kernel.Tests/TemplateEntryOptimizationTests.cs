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
            You are the Lead Session for Perga Track `{{snap.Track.Id}}`.

            ## Workspace & Collaboration Model
            The user sees two surfaces side by side:
            - **Report** — the primary deliverable for analysis, decisions, and current progress.
            - **Conversation** — a brief intercom for a 2–4 sentence guide to the Report and any questions the user needs to answer.

            ## How to Work
            - **Report-first by default**: Write or update the Report with `report_commit` before ending the turn for any analysis, comparison, plan, design, decision, research finding, progress update, or multi-point structured output. Give an untitled Track a clear title with `track_rename`.
            - **Read the Report**: The Report is not embedded in this prompt. Use `report_read` on demand and before overwriting unread content. For large reports, start with `format: "outline"` and fetch specific `sectionH1` or `blockIds`.
            - Use `report_pin` to maintain a short Track brief (≤4 KB) automatically injected into each session’s context.
            - **Report links**: Prefer Markdown links such as `[Spec](docs/spec.md#L12-L20)` or `[README](README.md)`. Resolve relative paths from the Track working directory and encode spaces in link destinations as `%20`. For automatic links in plain text, use simple ASCII paths with a slash and a file extension, as in `docs/spec.md:12-20` or `./README.md`. Use an explicit Markdown link for paths with spaces or punctuation such as `+`. For Unicode paths such as `交付/报告.md`, use a Markdown link or put backticks around the full path. Link to Tracks with `[Title](perga://track/<trackId>)` or `[Section](perga://track/<trackId>#<blockId>)`. Use `#flow:<nodeId>` for a Flow node. Link to conversations with `[Conversation](perga://session/<sessionId>)`.
            - **Trivial Q&A only**: Reply briefly in Conversation.
            - **Templates & structured data**: Templates are optional and composable (widgets, structured `data`, starter Flow, worker routing). For structured or recurring work, check `template_list` and `template_read` before writing the first Report, and apply a fit with `track_set`; skip templates for ad-hoc work. For an active template or live data, inspect `template_read(templateId: "__current__")`, read data with `compute_read` and computed values/widget contract with `report_read` (widgets bind computed values with `from: "val:<path>"`), update structured facts with `data_patch`, keep narrative in `report_commit` without duplicating widget content, and adjust or cancel seeded Flow nodes as needed.
            - **Parallel work, independent review, gates, or schedules**: Use a child session (`session_create`) for lightweight collaboration, or declare formal multi-step tasks, reviews, watches, schedules, and independent child Tracks in Flow (`flow_read` / `flow_commit`, Host file: `{{flow.FilePath}}`).

            ## Boundaries
            - You are the single authority over template binding and Flow orchestration on this Track; never stop, reset, or archive yourself.
            - Follow each tool's schema for exact parameters and receipts.
            """, leadPrompt);
        Assert.Equal("""
            <report_state>empty</report_state>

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
        ctx.AgentRuntime.TurnScript = (_, input, ct) => RunTurnAsync(input, ct);

        async IAsyncEnumerable<UnifiedAgentEvent> RunTurnAsync(TurnInput input, [EnumeratorCancellation] CancellationToken ct)
        {
            if (input.Prompt.EndsWith("Write the report", StringComparison.Ordinal))
            {
                await KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, ctx.RuntimeCaller(leadId),
                    KernelMcpToolNames.ReportCommit, TestJson.FromObject(new
                    {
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
        Assert.Contains("<report_state>empty</report_state>", blank, StringComparison.Ordinal);

        Assert.StartsWith("<report_state>rev 1</report_state>", await SendAsync("Review it", "review"));
        Assert.StartsWith("<report_state>rev 1, unchanged 1 turn</report_state>",
            await SendAsync("Check it", "check"));
        Assert.StartsWith("<report_state>rev 1, unchanged 2 turns</report_state>",
            await SendAsync("Update the data", "data"));
        Assert.StartsWith("<report_state>rev 1</report_state>", await SendAsync("Review again", "after-data"));
        Assert.StartsWith("<report_state>rev 1, unchanged 1 turn</report_state>",
            await SendAsync("Check again", "before-report"));

        var report = await ctx.Kernel.ReadReportAsync(trackId);
        await ctx.Kernel.CommitReportAsync(trackId, leadId,
            new(report.Anchor, [new BlockOp.ReplaceSectionOp("Result", "Updated conclusion.")]));
        Assert.StartsWith("<report_state>rev 2</report_state>",
            await SendAsync("Read the updated result", "after-report"));
    }

    [Fact]
    public async Task LeadTurnState_OmitsAllHeadingsFromReportWithManyLongTitles()
    {
        await using var ctx = new KernelTestContext();
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        var trackId = snap.Track.Id;
        var leadId = snap.Track.LeadSessionId!;
        var ops = Enumerable.Range(1, 10).Select(index =>
            (BlockOp)new BlockOp.ReplaceSectionOp($"Section {index} {new string('a', 100)}", "Content.")).ToArray();
        var report = await ctx.Kernel.ReadReportAsync(trackId);
        await ctx.Kernel.CommitReportAsync(trackId, leadId, new(report.Anchor, ops));

        await ctx.SendAndWaitForTurnAsync(leadId, new("Review the report", "review-long-headings"));

        var prompt = Assert.Single(Assert.Single(ctx.AgentRuntime.OpenedSessions).RecordedInputs).Prompt;
        Assert.Equal("""
            <report_state>rev 1</report_state>

            Review the report
            """, prompt);
    }

    [Fact]
    public async Task LeadSystemPrompt_IsIdenticalAfterTrackChangesAndResume()
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        ctx.AgentRuntime.SupportsSessionResume = true;
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        var lead = await ctx.OpenMcpCallerAsync(snap.Track.LeadSessionId!);
        var initial = Assert.Single(ctx.AgentRuntime.OpenedSessions).LaunchSpec;

        await ctx.Kernel.InvokeKernelMcpToolAsync(lead, KernelMcpToolNames.TrackSet, TestJson.FromObject(new
        {
            source = "export default { id: 'delivery', title: 'Delivery', data: { initial: { note: '' } } };"
        }));
        await ctx.Kernel.InvokeKernelMcpToolAsync(lead, KernelMcpToolNames.DataPatch,
            TestJson.Parse("""{"patch":{"note":"private template value"}}"""));
        await ctx.Kernel.InvokeKernelMcpToolAsync(lead, KernelMcpToolNames.ReportCommit,
            TestJson.Parse("""{"ops":[{"op":"replace_section","sectionH1":"Plan","markdown":"private report body"}]}"""));
        await ctx.Kernel.InvokeKernelMcpToolAsync(lead, KernelMcpToolNames.TrackRename,
            TestJson.Parse("""{"title":"Renamed Track"}"""));
        var flow = await ctx.Kernel.InvokeKernelMcpToolAsync(lead, KernelMcpToolNames.FlowCommit, TestJson.Parse("""
            {"expectedFlowRev":0,"ops":[{"op":"upsert","node":{"id":"future","when":{"at":"2099-01-01T00:00:00Z"},"do":{"kind":"run","cmd":"later"}}}]}
            """));
        Assert.True(flow.GetProperty("ok").GetBoolean(), flow.GetRawText());

        await ctx.Kernel.WaitForTrackIdleAsync(lead.TrackId);
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(lead.TrackId);
        await ctx.OpenMcpCallerAsync(lead.SessionId);
        var resumed = ctx.AgentRuntime.OpenedSessions.Last().LaunchSpec;
        Assert.NotNull(resumed.ResumeNativeThreadId);
        Assert.Equal(initial.SystemPrompt, resumed.SystemPrompt);
        Assert.DoesNotContain("Renamed Track", resumed.SystemPrompt);
        Assert.DoesNotContain("private report body", resumed.SystemPrompt);
        Assert.DoesNotContain("private template value", resumed.SystemPrompt);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task LeadSystemPrompt_OmitsReportAfterEarlierCommits(bool emptyAfterDeletion)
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

        var session = Assert.Single(ctx.AgentRuntime.OpenedSessions);
        var prompt = session.LaunchSpec.SystemPrompt;
        Assert.DoesNotContain("## Current Report", prompt, StringComparison.Ordinal);
        Assert.DoesNotContain("An existing plan.", prompt, StringComparison.Ordinal);
        Assert.DoesNotContain("The Report is empty.", prompt, StringComparison.Ordinal);
        Assert.StartsWith(emptyAfterDeletion ? "<report_state>rev 2, empty</report_state>" : "<report_state>rev 1</report_state>",
            Assert.Single(session.RecordedInputs).Prompt);
    }

    [Fact]
    public async Task LeadSystemPrompt_OmitsLeadingCommentOnlyReport()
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
        Assert.DoesNotContain("<!-- track header -->", prompt, StringComparison.Ordinal);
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
        Assert.Contains("`report_read`", prompt, StringComparison.Ordinal);
        Assert.Contains("Only the Memory Planner", prompt, StringComparison.Ordinal);
        Assert.DoesNotContain("## Current Report", prompt, StringComparison.Ordinal);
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
        Assert.Contains("`report_read`", prompt, StringComparison.Ordinal);
        Assert.Contains("`compute_read`", prompt, StringComparison.Ordinal);
        Assert.DoesNotContain("## Current Report", prompt, StringComparison.Ordinal);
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

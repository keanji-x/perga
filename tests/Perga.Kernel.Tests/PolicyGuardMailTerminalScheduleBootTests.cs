using Perga.Contracts;
using Perga.Kernel.Mcp;
using Perga.Kernel.Tests.Fakes;
using Perga.PolicyVm;
using Perga.ReportDoc;
using Perga.TermClient;
using Perga.VcsKit;

namespace Perga.Kernel.Tests;

public sealed class PolicyGuardMailTerminalScheduleBootTests
{
    [Fact]
    public async Task AskUserRejectsMultiSelectBeforePersistingAnAsk()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var error = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.AskUserAsync(
            snapshot.Track.Id, snapshot.Track.LeadSessionId,
            [new AskQuestionDto("Choose", ["One", "Two"], IsMultiSelect: true)]));
        Assert.Equal(KernelErrorCode.InvalidArgument, error.Code);
        Assert.Empty((await ctx.Kernel.GetTrackAggregateAsync(snapshot.Track.Id)).OpenAsks);
    }

    [Fact]
    public async Task GuardMcpToolCall_EnforcesAllowDenyAndAskHumanSuspension()
    {
        await using var ctx = new KernelTestContext();
        ctx.Kernel.Templates.RegisterTemplate(
            """
            export default defineTemplate({
              id: "sec-tpl",
              title: "Security Policy"
            });
            """);

        var (_, snap) = await ctx.CreateDefaultTrackAsync(templateId: "sec-tpl");
        var trackId = snap.Track.Id;
        var leadId = snap.Track.LeadSessionId!;

        var caller = await ctx.OpenMcpCallerAsync(leadId);

        // 1. Allow
        ctx.PolicyVm.OnBefore = (_, action, _, _) =>
            new GuardDecision.Allow();
        await ctx.Kernel.GuardMcpToolCallAsync(caller, "vcs", "status", TestJson.Parse("{}"));

        // 2. Disabled plugin rejected immediately
        var disabledEx = await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.GuardMcpToolCallAsync(caller, "unapproved-plugin", "fetch", TestJson.Parse("{}")));
        Assert.Equal(KernelErrorCode.Forbidden, disabledEx.Code);

        // 3. Policy Deny
        ctx.PolicyVm.OnBefore = (_, action, call, _) =>
            new GuardDecision.Deny($"Blocked tool {call.GetProperty("toolName").GetString()}");
        var denyEx = await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.GuardMcpToolCallAsync(caller, "vcs", "pr_merge", TestJson.Parse("{}")));
        Assert.Equal(KernelErrorCode.PolicyDenied, denyEx.Code);

        // 4. Policy AskHuman -> suspends until human approves -> allows; if human denies -> throws PolicyDenied!
        ctx.PolicyVm.OnBefore = (_, action, _, _) =>
            new GuardDecision.AskHuman("Allow vcs_push?", "拒绝", "Approve");

        var guardTask = ctx.Kernel.GuardMcpToolCallAsync(caller, "vcs", "publish_pr", TestJson.Parse("{}"));
        ApprovalDto? openAsk = null;
        for (var i = 0; i < 50 && openAsk is null; i++)
        {
            openAsk = (await ctx.Kernel.GetTrackAggregateAsync(trackId)).PendingApprovals.FirstOrDefault();
            if (openAsk is null)
            {
                await Task.Delay(10);
            }
        }

        Assert.NotNull(openAsk);
        Assert.False(guardTask.IsCompleted);
        Assert.Equal(["approve", "deny"], openAsk.Options.Select(o => o.Id));
        Assert.Equal(["拒绝", "Approve"], openAsk.Options.Select(o => o.Label));
        Assert.Equal([true, false], openAsk.Options.Select(o => o.IsApproval));

        await ctx.Kernel.RespondInteractionAsync(openAsk!.SessionId, openAsk!.Id, new(ExecutionId: openAsk!.ExecutionId, OptionId: "approve"), new InteropPrincipal.Human(), default);
        await guardTask; // Completes cleanly!

        // Now verify human rejection throws PolicyDenied
        var rejectGuardTask = ctx.Kernel.GuardMcpToolCallAsync(caller, "vcs", "pr_merge", TestJson.Parse("{}"));
        ApprovalDto? rejectAsk = null;
        for (var i = 0; i < 50 && rejectAsk is null; i++)
        {
            rejectAsk = (await ctx.Kernel.GetTrackAggregateAsync(trackId)).PendingApprovals.FirstOrDefault();
            if (rejectAsk is null)
            {
                await Task.Delay(10);
            }
        }

        Assert.NotNull(rejectAsk);
        await ctx.Kernel.RespondInteractionAsync(rejectAsk!.SessionId, rejectAsk!.Id, new(ExecutionId: rejectAsk!.ExecutionId, OptionId: "deny"), new InteropPrincipal.Human(), default);
        var humanRejectEx = await Assert.ThrowsAsync<KernelException>(() => rejectGuardTask);
        Assert.Equal(KernelErrorCode.PolicyDenied, humanRejectEx.Code);
    }

    [Fact]
    public async Task CrossTrackMail_PersistsToTarget_WakesTargetLead_AndSupportsListAndCat()
    {
        await using var ctx = new KernelTestContext();
        var (area, senderSnap) = await ctx.CreateDefaultTrackAsync();
        var receiverSnap = await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "Receiver Track"));

        var senderTrackId = senderSnap.Track.Id;
        var senderLeadId = senderSnap.Track.LeadSessionId!;
        var receiverTrackId = receiverSnap.Track.Id;
        var receiverLeadId = receiverSnap.Track.LeadSessionId!;

        Assert.Empty(ctx.Store.GetTurnsForSession(receiverLeadId));

        var sentMail = await ctx.Kernel.SendMailAsync(
            senderTrackId,
            senderLeadId,
            receiverTrackId,
            "API Schema Ready",
            "All 18 MCP tools landed.");

        // Delivery can complete after the durable mail write returns.
        await ctx.Kernel.WaitForTrackIdleAsync(receiverTrackId);
        var receiverTurns = ctx.Store.GetTurnsForSession(receiverLeadId);
        Assert.Single(receiverTurns);
        Assert.Equal("wake", receiverTurns[0].TriggerKind);

        var unread = await ctx.Kernel.ListMailsAsync(receiverTrackId, unreadOnly: true);
        Assert.Single(unread);
        Assert.Equal(sentMail.Id, unread[0].Id);
        Assert.Null(unread[0].ReadAtMs);

        var readMail = await ctx.Kernel.ReadMailAsync(receiverTrackId, sentMail.Id);
        Assert.NotNull(readMail.ReadAtMs);
        Assert.Empty(await ctx.Kernel.ListMailsAsync(receiverTrackId, unreadOnly: true));
    }

    [Fact]
    public async Task TerminalsAndMcpCatalogWorkEndToEnd()
    {
        await using var ctx = new KernelTestContext();
        ctx.Kernel.Templates.RegisterTemplate("""export default defineTemplate({ id: "ops-tpl", title: "Ops" });""");
        var (_, snap) = await ctx.CreateDefaultTrackAsync(templateId: "ops-tpl");
        var trackId = snap.Track.Id;
        var leadId = snap.Track.LeadSessionId!;

        // 1. Terminal IdempotencyKey deduplication + observe exit status update
        var term1 = await ctx.Kernel.OpenTerminalAsync(trackId, leadId, new OpenTerminalRequest(Title: "Dev", IdempotencyKey: "term-k1"));
        var term2 = await ctx.Kernel.OpenTerminalAsync(trackId, leadId, new OpenTerminalRequest(Title: "Dev", IdempotencyKey: "term-k1"));
        Assert.Equal(term1.Id, term2.Id);
        Assert.Null(Assert.Single(ctx.TerminalClient.EnsureCalls).Program);
        Assert.Equal("/usr/bin/zsh", term1.Program);
        Assert.Equal(term1.Program, term2.Program);

        ctx.TerminalClient.ObserveHandler = _ => new TermObserveResult(
            5,
            new TerminalFrame(120, 40, new TerminalCursor(0, 1, true), false, 0, 0, 0, ["done"]),
            Exited: true,
            ExitCode: 0);

        var obs = await ctx.Kernel.ObserveTerminalAsync(trackId, new TermObserveRequest(term1.Id));
        Assert.True(obs.Exited);
        var terms = await ctx.Kernel.ListTerminalsAsync(trackId);
        Assert.Equal(TerminalStatus.Exited, terms[0].Status);
        Assert.Equal(term1.Program, terms[0].Program);

        // 4. Independent sessions get unified controls; bound Workers retain observation and completion.
        var leadTools = KernelMcpCatalog.GetToolsForSession(boundTaskId: null, isLead: true);
        Assert.Contains(leadTools, tool => tool.Name == KernelMcpToolNames.SessionSend);
        Assert.Contains(leadTools, tool => tool.Name == KernelMcpToolNames.MailSend);
        Assert.DoesNotContain(KernelMcpCatalog.GetToolsForSession(null, isLead: false), tool => tool.Name == KernelMcpToolNames.MailSend);
        Assert.Contains(leadTools, tool => tool.Name == KernelMcpToolNames.FlowCommit);
        Assert.True(Assert.Single(leadTools, tool => tool.Name == KernelMcpToolNames.FlowRead).Annotations?.ReadOnlyHint);
        Assert.Contains(KernelMcpCatalog.GetToolsForSession(boundTaskId: null), tool => tool.Name == KernelMcpToolNames.SessionCreate);
        var workerTools = KernelMcpCatalog.GetToolsForSession(boundTaskId: "att_1");
        Assert.Contains(workerTools, tool => tool.Name == KernelMcpToolNames.ProviderList);
        Assert.Contains(workerTools, tool => tool.Name == KernelMcpToolNames.DataPatch);
        Assert.DoesNotContain(workerTools, tool => tool.Name == KernelMcpToolNames.FlowRead);

        var reg = ctx.Kernel.McpSessionBridge.RegisterSession(trackId, leadId, isLead: true, null, null, ["market"]);
        var statusJson = await ctx.Kernel.InvokeKernelMcpToolAsync(reg.Principal, KernelMcpToolNames.TrackStatus, TestJson.Parse("{}"));
        Assert.Equal(trackId, statusJson.GetProperty("track").GetProperty("id").GetString());
    }

    [Fact]
    public async Task BootReconciler_MarksInterrupted_AndWakesOpenTracksOnly()
    {
        await using var ctx = new KernelTestContext();
        var area = await ctx.Kernel.CreateAreaAsync(new CreateAreaRequest("Boot Area"));
        var emptyJson = TestJson.Parse("{}");

        // Open track with an in-flight Running task
        var openTrack = new TrackDto(
            "trk_boot_open", area.Id, "Open Interrupted Track", "/repo/open", "direct",
            emptyJson, "ses_open_lead", null, emptyJson, [], ClosedAtMs: null, PinnedAtMs: null, 0, 1000, 1000);
        var openLead = new AgentSessionDto(
            "ses_open_lead", "trk_boot_open", true, "Lead", "codex", null, null, 1, "idle", null, 1000, 1000);
        var inFlightTask = new TaskDto(
            "tsk_inflight", "trk_boot_open", "b_1", "crashed-task", 1, "agent", null, AccessMode.ReadWrite, true, [],
            "Build", null, null, null, TaskRunStatus.Running, null, SemanticVerdict.None, null, 1000, 1000,
            RunCount: 1, StartedAtMs: 1000);

        ctx.Store.SeedDirectAggregate(
            openTrack,
            new ReportDocument(0, "", "", []),
            [inFlightTask],
            [openLead]);

        // Closed track with an interrupted turn -> should be reconciled in DB, NOT woken!
        var closedTrack = new TrackDto(
            "trk_boot_closed", area.Id, "Closed Track", "/repo/closed", "direct",
            emptyJson, "ses_closed_lead", null, emptyJson, [], ClosedAtMs: 2000, PinnedAtMs: null, 0, 1000, 2000);
        var closedLead = new AgentSessionDto(
            "ses_closed_lead", "trk_boot_closed", true, "Lead", "codex", null, null, 1, "running", null, 1000, 1000);
        ctx.Store.SeedDirectAggregate(
            closedTrack,
            new ReportDocument(0, "", "", []),
            [],
            [closedLead]);

        var reconcileResult = await ctx.Kernel.ReconcileOnBootAsync();

        Assert.Equal(1, reconcileResult.WokenTracks);
        Assert.Equal(1, ctx.Store.MarkInterruptedCalls);
        Assert.Equal(["trk_boot_closed", "trk_boot_open"], reconcileResult.AffectedTrackIds);

        // Verify open track's LeadSessionId received system wake turn, and closed track's Lead did NOT!
        var openLeadTurns = ctx.Store.GetTurnsForSession("ses_open_lead");
        Assert.Single(openLeadTurns);
        Assert.Equal("system", openLeadTurns[0].TriggerKind);
        Assert.Empty(ctx.Store.GetTurnsForSession("ses_closed_lead"));
    }

    [Fact]
    public async Task AskUserSuspension_And_WorkspaceFileReads_WorkCorrectly()
    {
        var tempWs = Path.Combine(Path.GetTempPath(), $"perga-ws-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempWs);
        await File.WriteAllTextAsync(Path.Combine(tempWs, "hello.txt"), "safe-content");

        try
        {
            await using var ctx = new KernelTestContext();
            var (_, snap) = await ctx.CreateDefaultTrackAsync(cwd: tempWs);
            var trackId = snap.Track.Id;
            var leadId = snap.Track.LeadSessionId!;
            var sub = (await ctx.Kernel.CreateSessionAsync(trackId, new CreateSessionRequest(Title: "Worker"), Guid.NewGuid().ToString("N"), new InteropPrincipal.Human(), default)).Receipt.Session;

            // The durable answer wakes the asking session.
            var askTask = ctx.Kernel.AskUserAsync(
                trackId,
                sub.Id,
                [new AskQuestionDto("Which deployment target?", ["staging", "prod"])]);

            AskDto? pendingAsk = null;
            for (var i = 0; i < 50 && pendingAsk is null; i++)
            {
                pendingAsk = (await ctx.Kernel.GetTrackAggregateAsync(trackId)).OpenAsks.FirstOrDefault();
                if (pendingAsk is null)
                {
                    await Task.Delay(10);
                }
            }

            Assert.NotNull(pendingAsk);
            var askingTurnsBefore = ctx.Store.GetTurnsForSession(sub.Id).Count;

            await ctx.Kernel.RespondInteractionAsync(pendingAsk!.SessionId!, pendingAsk!.Id, new(Answers: TestJson.FromObject(new { choice = "staging" })), new InteropPrincipal.Human(), default);
            var resolvedAnswer = await askTask;
            Assert.Equal("staging", resolvedAnswer.GetProperty("choice").GetString());
            await ctx.Kernel.WaitForTrackIdleAsync(trackId);
            Assert.Equal(askingTurnsBefore + 1, ctx.Store.GetTurnsForSession(sub.Id).Count);

            // 2. Read files both in the workspace and on its execution target.
            var fileRes = await ctx.Kernel.BrowseOrReadWorkspaceFileAsync(trackId, "hello.txt");
            Assert.False(fileRes.IsDirectory);
            Assert.Equal("safe-content", fileRes.Content);

            var outside = await ctx.Kernel.BrowseOrReadWorkspaceFileAsync(trackId, "..");
            Assert.True(outside.IsDirectory);
            Assert.True(Path.IsPathFullyQualified(outside.RelativePath));
        }
        finally
        {
            if (Directory.Exists(tempWs))
            {
                Directory.Delete(tempWs, recursive: true);
            }
        }
    }
}

using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Dapper;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Host.IntegrationTests.Fixtures;
using Perga.Host.Serialization;
using Perga.Kernel;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using static Perga.Host.IntegrationTests.McpKernelAndVcsIntegrationTests;

namespace Perga.Host.IntegrationTests;

public sealed class FlowCompactAndMailIntegrationTests
{
    [Fact]
    public async Task CompactThenMailCompactsBeforeMailingAndWakesRecipientOnce()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();

        var eventsOrder = new ConcurrentQueue<string>();
        var compactCalls = 0;
        host.AgentRuntime.CompactHandler = _ =>
        {
            Interlocked.Increment(ref compactCalls);
            eventsOrder.Enqueue("compact");
            return Task.FromResult(new NativeCompactResult(
                new TokenUsage(200_000, 0, 0, 1_000_000, UsedTokens: 200_000),
                "Compacted context to 20%."));
        };

        var (parent, child, childLead) = await CreateParentAndCodexChildWithUsageAsync(
            host, kernel, usedTokens: 740_000, windowTokens: 1_000_000, threadId: "thr_child_1",
            onTurnPrompt: prompt =>
            {
                if (prompt.Contains("Continue phase 2", StringComparison.Ordinal))
                    eventsOrder.Enqueue("mail_wake");
            }, ct);

        host.TimeProvider.Advance(TimeSpan.FromHours(10) + TimeSpan.FromMinutes(1));

        var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
        var flowJson = $$"""
            {
              "rev": 0,
              "nodes": [
                {
                  "id": "compact-child",
                  "title": "Compact child",
                  "do": {
                    "kind": "compact",
                    "trackId": "{{child.Id}}",
                    "minIdle": "10h",
                    "minContextUsageRatio": 0.7
                  }
                },
                {
                  "id": "send-mail",
                  "title": "Send follow-up",
                  "when": { "after": ["compact-child"] },
                  "do": {
                    "kind": "mail",
                    "toTrackId": "{{child.Id}}",
                    "summary": "Phase 2",
                    "body": "Continue phase 2"
                  }
                }
              ]
            }
            """;

        var commit = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = flowJson, expectedFlowRev = 0 }, ct);
        Assert.True(commit.Ok, string.Join(Environment.NewLine, commit.Diagnostics));

        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        await kernel.WaitForTrackIdleAsync(child.Id, ct);

        Assert.Equal(1, Volatile.Read(ref compactCalls));
        Assert.Equal(["compact", "mail_wake"], eventsOrder.ToArray());

        var mails = await kernel.ListMailsAsync(child.Id, ct: ct);
        var mail = Assert.Single(mails);
        Assert.Equal("Phase 2", mail.Summary);
        Assert.Equal("Continue phase 2", mail.Body);

        var mailTurns = host.AgentRuntime.ExecutedTurns
            .Where(t => t.Spec.StateKey == childLead && t.Input.Prompt.Contains("Continue phase 2", StringComparison.Ordinal))
            .ToArray();
        Assert.Single(mailTurns);

        var flowSnap = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
        Assert.Contains(flowSnap.Projection.Archived, a => a.Id == "compact-child" && a.DoKind == "compact" && a.Outcome == "ok");
        Assert.Contains(flowSnap.Projection.Archived, a => a.Id == "send-mail" && a.DoKind == "mail" && a.Outcome == "ok" && a.MailId == mail.Id);
    }

    [Fact]
    public async Task MinIdleAndMinContextUsageThresholdsActIndependentlyAndSkipContinuesToMail()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();

        var compactCalls = 0;
        host.AgentRuntime.CompactHandler = _ =>
        {
            Interlocked.Increment(ref compactCalls);
            return Task.FromResult(new NativeCompactResult(
                new TokenUsage(200_000, 0, 0, 1_000_000, UsedTokens: 200_000),
                "Compacted."));
        };

        var (parent, child, _) = await CreateParentAndCodexChildWithUsageAsync(
            host, kernel, usedTokens: 740_000, windowTokens: 1_000_000, threadId: "thr_thresholds", ct: ct);

        // Idle only 5h -> minIdle=10h should skip even though usage 74% >= 70%.
        host.TimeProvider.Advance(TimeSpan.FromHours(5));
        var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);

        var skipIdleFlow = $$"""
            {
              "rev": 0,
              "nodes": [
                {
                  "id": "compact-idle",
                  "do": { "kind": "compact", "trackId": "{{child.Id}}", "minIdle": "10h", "minContextUsageRatio": 0.7 }
                },
                {
                  "id": "mail-idle",
                  "when": { "after": ["compact-idle"] },
                  "do": { "kind": "mail", "toTrackId": "{{child.Id}}", "summary": "After idle skip", "body": "Body 1" }
                }
              ]
            }
            """;
        var res1 = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = skipIdleFlow, expectedFlowRev = 0 }, ct);
        Assert.True(res1.Ok, string.Join(Environment.NewLine, res1.Diagnostics));
        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        await kernel.WaitForTrackIdleAsync(child.Id, ct);

        Assert.Equal(0, Volatile.Read(ref compactCalls));
        var flow1 = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
        var idleArchived = Assert.Single(flow1.Projection.Archived, a => a.Id == "compact-idle");
        Assert.Equal("ok", idleArchived.Outcome);
        Assert.Contains("Skipped:", idleArchived.OutcomeSummary);
        Assert.Contains("minIdle", idleArchived.OutcomeSummary);
        Assert.Single(await kernel.ListMailsAsync(child.Id, ct: ct));

        // Advance another 5h -> idle 5h >= minIdle 4h, but usage 74% < minContextUsageRatio 0.8 -> skips on usage!
        host.TimeProvider.Advance(TimeSpan.FromHours(5));
        var rev2 = flow1.FlowRev;
        var skipUsageFlow = $$"""
            {
              "rev": {{rev2}},
              "nodes": [
                {
                  "id": "compact-usage",
                  "do": { "kind": "compact", "trackId": "{{child.Id}}", "minIdle": "4h", "minContextUsageRatio": 0.8 }
                },
                {
                  "id": "mail-usage",
                  "when": { "after": ["compact-usage"] },
                  "do": { "kind": "mail", "toTrackId": "{{child.Id}}", "summary": "After usage skip", "body": "Body 2" }
                }
              ]
            }
            """;
        var res2 = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = skipUsageFlow, expectedFlowRev = rev2 }, ct);
        Assert.True(res2.Ok, string.Join(Environment.NewLine, res2.Diagnostics));
        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        await kernel.WaitForTrackIdleAsync(child.Id, ct);

        Assert.Equal(0, Volatile.Read(ref compactCalls));
        var flow2 = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
        var usageArchived = Assert.Single(flow2.Projection.Archived, a => a.Id == "compact-usage");
        Assert.Equal("ok", usageArchived.Outcome);
        Assert.Contains("Skipped:", usageArchived.OutcomeSummary);
        Assert.Contains("minContextUsageRatio", usageArchived.OutcomeSummary);
        Assert.Equal(2, (await kernel.ListMailsAsync(child.Id, ct: ct)).Count);

        // Now advance 5h and lower minContextUsageRatio to 0.7 with minIdle=4h -> BOTH satisfied -> compacts!
        host.TimeProvider.Advance(TimeSpan.FromHours(5));
        var rev3 = flow2.FlowRev;
        var bothMetFlow = $$"""
            {
              "rev": {{rev3}},
              "nodes": [
                {
                  "id": "compact-met",
                  "do": { "kind": "compact", "trackId": "{{child.Id}}", "minIdle": "4h", "minContextUsageRatio": 0.7 }
                },
                {
                  "id": "mail-met",
                  "when": { "after": ["compact-met"] },
                  "do": { "kind": "mail", "toTrackId": "{{child.Id}}", "summary": "After compact", "body": "Body 3" }
                }
              ]
            }
            """;
        var res3 = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = bothMetFlow, expectedFlowRev = rev3 }, ct);
        Assert.True(res3.Ok, string.Join(Environment.NewLine, res3.Diagnostics));
        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        await kernel.WaitForTrackIdleAsync(child.Id, ct);

        Assert.Equal(1, Volatile.Read(ref compactCalls));
        Assert.Equal(3, (await kernel.ListMailsAsync(child.Id, ct: ct)).Count);
    }

    [Fact]
    public async Task ReclaimedChildProcessStillCompactsUsingVerifiedPersistedUsage()
    {
        await using var host = new PergaHostTestCluster(configureHostOptions: o =>
        {
            o.SessionIdleTimeout = TimeSpan.FromMinutes(15);
        });
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();

        var compactCalls = 0;
        host.AgentRuntime.CompactHandler = _ =>
        {
            Interlocked.Increment(ref compactCalls);
            return Task.FromResult(new NativeCompactResult(
                new TokenUsage(150_000, 0, 0, 1_000_000, UsedTokens: 150_000),
                "Compacted after process reclamation."));
        };

        var (parent, child, childLead) = await CreateParentAndCodexChildWithUsageAsync(
            host, kernel, usedTokens: 760_000, windowTokens: 1_000_000, threadId: "thr_reclaimed_1", ct: ct);

        // Advance past SessionIdleTimeout and evict the child subprocess.
        host.TimeProvider.Advance(TimeSpan.FromHours(11));
        var evicted = await kernel.Actors.EvictIdleSessionRuntimesAsync(ct);
        Assert.True(evicted >= 1);
        Assert.NotEmpty(host.AgentRuntime.DisposedSessions);

        var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
        var flowJson = $$"""
            {
              "rev": 0,
              "nodes": [
                { "id": "compact", "do": { "kind": "compact", "trackId": "{{child.Id}}", "minIdle": "10h", "minContextUsageRatio": 0.7 } },
                { "id": "mail", "when": { "after": ["compact"] }, "do": { "kind": "mail", "toTrackId": "{{child.Id}}", "summary": "Resume", "body": "Run next task" } }
              ]
            }
            """;
        var commit = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = flowJson, expectedFlowRev = 0 }, ct);
        Assert.True(commit.Ok, string.Join(Environment.NewLine, commit.Diagnostics));

        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        await kernel.WaitForTrackIdleAsync(child.Id, ct);

        Assert.Equal(1, Volatile.Read(ref compactCalls));
        Assert.Contains(host.AgentRuntime.OpenedSessions, s =>
            s.Spec.StateKey == childLead && s.Spec.ResumeNativeThreadId == "thr_reclaimed_1");
        Assert.Single(await kernel.ListMailsAsync(child.Id, ct: ct));
    }

    [Fact]
    public async Task InvalidatedUsageSkipsCompactionAndContinuesToMail()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();

        var compactCalls = 0;
        host.AgentRuntime.CompactHandler = _ =>
        {
            Interlocked.Increment(ref compactCalls);
            return Task.FromResult(new NativeCompactResult());
        };

        var (parent, child, childLead) = await CreateParentAndCodexChildWithUsageAsync(
            host, kernel, usedTokens: 780_000, windowTokens: 1_000_000, threadId: "thr_invalidated", ct: ct);

        // Changing the child session model invalidates its recorded context usage.
        await kernel.UpdateSessionAsync(childLead, new UpdateSessionRequest(Model: new OptionalString("next-model")),
            new InteropPrincipal.Human(), ct);

        host.TimeProvider.Advance(TimeSpan.FromHours(12));
        var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
        var flowJson = $$"""
            {
              "rev": 0,
              "nodes": [
                { "id": "compact", "do": { "kind": "compact", "trackId": "{{child.Id}}", "minIdle": "10h", "minContextUsageRatio": 0.7 } },
                { "id": "mail", "when": { "after": ["compact"] }, "do": { "kind": "mail", "toTrackId": "{{child.Id}}", "summary": "Proceed", "body": "Model changed" } }
              ]
            }
            """;
        var commit = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = flowJson, expectedFlowRev = 0 }, ct);
        Assert.True(commit.Ok, string.Join(Environment.NewLine, commit.Diagnostics));

        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        await kernel.WaitForTrackIdleAsync(child.Id, ct);

        Assert.Equal(0, Volatile.Read(ref compactCalls));
        var flowAfterModelSwitch = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
        var archived = Assert.Single(flowAfterModelSwitch.Projection.Archived, a => a.Id == "compact");
        Assert.Equal("ok", archived.Outcome);
        Assert.Contains("invalidated", archived.OutcomeSummary, StringComparison.OrdinalIgnoreCase);
        Assert.Single(await kernel.ListMailsAsync(child.Id, ct: ct));

        // Persisted usage whose binding mismatches epoch or model must also fail closed and skip.
        await using (var db = OpenDatabase(host.DataDir))
        {
            await db.OpenAsync(ct);
            await db.ExecuteAsync("""
                UPDATE agent_sessions
                SET context_used_tokens = 900000, context_window_tokens = 1000000, context_usage_at_ms = 1000,
                    context_usage_provider = 'codex', context_usage_native_thread_id = 'thr_invalidated',
                    context_usage_model = 'gpt-5.4', context_usage_epoch = 99
                WHERE id = @Id;
                """, new { Id = childLead });
        }
        await kernel.Actors.RemoveAndDisposeAsync(child.Id);
        host.TimeProvider.Advance(TimeSpan.FromHours(12));

        var rev2 = flowAfterModelSwitch.FlowRev;
        var mismatchedBindingFlow = $$"""
            {
              "rev": {{rev2}},
              "nodes": [
                { "id": "compact-stale", "do": { "kind": "compact", "trackId": "{{child.Id}}", "minIdle": "10h", "minContextUsageRatio": 0.7 } },
                { "id": "mail-stale", "when": { "after": ["compact-stale"] }, "do": { "kind": "mail", "toTrackId": "{{child.Id}}", "summary": "Proceed 2", "body": "Binding mismatch" } }
              ]
            }
            """;
        var commit2 = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = mismatchedBindingFlow, expectedFlowRev = rev2 }, ct);
        Assert.True(commit2.Ok, string.Join(Environment.NewLine, commit2.Diagnostics));
        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        await kernel.WaitForTrackIdleAsync(child.Id, ct);

        Assert.Equal(0, Volatile.Read(ref compactCalls));
        var staleArchived = Assert.Single((await kernel.GetTrackFlowAsync(parent.Track.Id, ct)).Projection.Archived, a => a.Id == "compact-stale");
        Assert.Equal("ok", staleArchived.Outcome);
        Assert.Contains("invalidated", staleArchived.OutcomeSummary, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(2, (await kernel.ListMailsAsync(child.Id, ct: ct)).Count);
    }

    [Fact]
    public async Task CompactDoesNotPreemptActiveChildTurnAndRoutesToAttentionBranch()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();

        var compactCalls = 0;
        host.AgentRuntime.CompactHandler = _ =>
        {
            Interlocked.Increment(ref compactCalls);
            return Task.FromResult(new NativeCompactResult());
        };

        var busyStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseBusy = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        var (parent, child, childLead) = await CreateParentAndCodexChildWithUsageAsync(
            host, kernel, usedTokens: 780_000, windowTokens: 1_000_000, threadId: "thr_busy", ct: ct);

        host.TimeProvider.Advance(TimeSpan.FromHours(12));
        host.AgentRuntime.SetTurnHandler((spec, input, turnCt) => StreamBusyTurn(spec, input, turnCt));
        async IAsyncEnumerable<UnifiedAgentEvent> StreamBusyTurn(HarnessLaunchSpec spec, TurnInput input, [EnumeratorCancellation] CancellationToken turnCt)
        {
            if (spec.StateKey == childLead && input.Prompt.WithoutReportState() == "long turn")
            {
                busyStarted.TrySetResult();
                await releaseBusy.Task.WaitAsync(turnCt);
            }
            yield return new UnifiedAgentEvent.TextDelta("done");
            yield return new UnifiedAgentEvent.TurnCompleted(new TokenUsage(10, 5, 0, 1_000_000, UsedTokens: 780_000));
        }

        // Start an active turn on the child Lead before parent's Flow runs compact.
        await kernel.SendSessionMessageAsync(childLead, new("long turn", RequestKey: "busy-1"),
            new InteropPrincipal.Human(), ct);
        await busyStarted.Task.WaitAsync(ct);

        var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
        var flowJson = $$"""
            {
              "rev": 0,
              "nodes": [
                { "id": "compact", "do": { "kind": "compact", "trackId": "{{child.Id}}", "minIdle": "10h", "minContextUsageRatio": 0.7 } },
                { "id": "mail-ok", "when": { "after": [{ "node": "compact", "on": "ok" }] }, "do": { "kind": "mail", "toTrackId": "{{child.Id}}", "summary": "Ok", "body": "Should not send" } },
                { "id": "mail-busy", "when": { "after": [{ "node": "compact", "on": "attention" }] }, "do": { "kind": "mail", "toTrackId": "{{child.Id}}", "summary": "Fallback", "body": "Busy fallback" } }
              ]
            }
            """;
        var commit = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = flowJson, expectedFlowRev = 0 }, ct);
        Assert.True(commit.Ok, string.Join(Environment.NewLine, commit.Diagnostics));

        await WaitUntilAsync(async () =>
        {
            var snap = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
            return snap.Projection.Archived.Any(a => a.Id == "compact") &&
                   snap.Projection.Archived.Any(a => a.Id == "mail-busy");
        }, ct);

        Assert.Equal(0, Volatile.Read(ref compactCalls));
        var flowSnap = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
        var compactArchived = Assert.Single(flowSnap.Projection.Archived, a => a.Id == "compact");
        Assert.Equal("attention", compactArchived.Outcome);
        Assert.Contains("busy", compactArchived.OutcomeSummary, StringComparison.OrdinalIgnoreCase);

        var childMails = await kernel.ListMailsAsync(child.Id, ct: ct);
        Assert.Equal("Fallback", Assert.Single(childMails).Summary);

        releaseBusy.TrySetResult();
        await kernel.WaitForTrackIdleAsync(child.Id, ct);
        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
    }

    [Fact]
    public async Task UnauthorizedClosedArchivedAndNonCodexTargetsAreRejectedWithoutCompacting()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();

        var compactCalls = 0;
        host.AgentRuntime.CompactHandler = _ =>
        {
            Interlocked.Increment(ref compactCalls);
            return Task.FromResult(new NativeCompactResult());
        };

        var (parent, child, _) = await CreateParentAndCodexChildWithUsageAsync(
            host, kernel, usedTokens: 780_000, windowTokens: 1_000_000, threadId: "thr_auth_child", ct: ct);
        var unrelated = await kernel.CreateTrackAsync(new CreateTrackRequest(parent.Track.AreaId, Title: "Unrelated"), ct);
        var childSnap = await kernel.GetTrackAggregateAsync(child.Id, ct);
        var grandchild = await ((IFlowTrackSpawner)kernel).SpawnAsync(childSnap.Track, Assert.Single(childSnap.Sessions),
            "tsk_gc", 1, new FlowDoSpecDto("track", Prompt: "Grandchild start", Title: "Grandchild"), ct);
        await kernel.WaitForTrackIdleAsync(grandchild.Id, ct);

        var parentCaller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
        var unrelatedCaller = await kernel.OpenMcpCallerAsync(unrelated.Track.LeadSessionId!, ct);

        // 1. Commit-time authorization rejects unrelated, grandchild, and self targets.
        foreach (var (token, targetId) in new[]
        {
            (unrelatedCaller.Token, child.Id),
            (parentCaller.Token, grandchild.Id),
            (parentCaller.Token, parent.Track.Id),
            (parentCaller.Token, unrelated.Track.Id),
        })
        {
            var unauthorizedFlow = $$"""{"rev":0,"nodes":[{"id":"c","do":{"kind":"compact","trackId":"{{targetId}}"} }]}""";
            var rejected = await CallAsync<FlowCommitResultDto>(host, token, KernelMcpToolNames.FlowCommit,
                new { content = unauthorizedFlow, expectedFlowRev = 0 }, ct);
            Assert.False(rejected.Ok);
            Assert.Contains(rejected.Diagnostics, d => d.Path == "$.nodes[0].do.trackId");
        }

        // 2. Closed child Track is rejected at execution time without compacting.
        await kernel.PatchTrackAsync(child.Id, new PatchTrackRequest(Closed: true), ct);
        var closedFlow = $$"""{"rev":0,"nodes":[{"id":"c-closed","do":{"kind":"compact","trackId":"{{child.Id}}"} }]}""";
        var rClosed = await CallAsync<FlowCommitResultDto>(host, parentCaller.Token, KernelMcpToolNames.FlowCommit,
            new { content = closedFlow, expectedFlowRev = 0 }, ct);
        Assert.True(rClosed.Ok, string.Join(Environment.NewLine, rClosed.Diagnostics));
        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        var flowAfterClosed = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
        var closedNode = Assert.Single(flowAfterClosed.Projection.Archived, a => a.Id == "c-closed");
        Assert.Equal("blocked", closedNode.Outcome);
        Assert.Contains("closed", closedNode.OutcomeSummary, StringComparison.OrdinalIgnoreCase);

        // 3. Reopen child and archive its Lead session -> rejected at execution time without compacting.
        await kernel.PatchTrackAsync(child.Id, new PatchTrackRequest(Closed: false), ct);
        await using (var db = OpenDatabase(host.DataDir))
        {
            await db.OpenAsync(ct);
            await db.ExecuteAsync("UPDATE agent_sessions SET archived_at_ms = 12345 WHERE id = @Id;", new { Id = child.LeadSessionId });
        }
        await kernel.Actors.RemoveAndDisposeAsync(child.Id);

        var revArchived = flowAfterClosed.FlowRev;
        var archivedFlow = $$"""{"rev":{{revArchived}},"nodes":[{"id":"c-arch","do":{"kind":"compact","trackId":"{{child.Id}}"} }]}""";
        var rArch = await CallAsync<FlowCommitResultDto>(host, parentCaller.Token, KernelMcpToolNames.FlowCommit,
            new { content = archivedFlow, expectedFlowRev = revArchived }, ct);
        Assert.True(rArch.Ok, string.Join(Environment.NewLine, rArch.Diagnostics));
        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        var flowAfterArch = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
        var archNode = Assert.Single(flowAfterArch.Projection.Archived, a => a.Id == "c-arch");
        Assert.Equal("blocked", archNode.Outcome);
        Assert.Contains("archived", archNode.OutcomeSummary, StringComparison.OrdinalIgnoreCase);

        // 4. Non-Codex (claude) child Lead is rejected at execution time without compacting.
        var claudeChild = await ((IFlowTrackSpawner)kernel).SpawnAsync(parent.Track, Assert.Single(parent.Sessions),
            "tsk_claude", 1, new FlowDoSpecDto("track", Prompt: "Claude start", Title: "Claude child", Provider: "claude"), ct);
        await kernel.WaitForTrackIdleAsync(claudeChild.Id, ct);

        var revClaude = flowAfterArch.FlowRev;
        var claudeFlow = $$"""{"rev":{{revClaude}},"nodes":[{"id":"c-claude","do":{"kind":"compact","trackId":"{{claudeChild.Id}}"} }]}""";
        var rClaude = await CallAsync<FlowCommitResultDto>(host, parentCaller.Token, KernelMcpToolNames.FlowCommit,
            new { content = claudeFlow, expectedFlowRev = revClaude }, ct);
        Assert.True(rClaude.Ok, string.Join(Environment.NewLine, rClaude.Diagnostics));
        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        var flowAfterClaude = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
        var claudeNode = Assert.Single(flowAfterClaude.Projection.Archived, a => a.Id == "c-claude");
        Assert.Equal("blocked", claudeNode.Outcome);
        Assert.Contains("Codex", claudeNode.OutcomeSummary, StringComparison.OrdinalIgnoreCase);

        // 5. Execution-time re-check rejects when OriginTrackId is cleared before execution.
        await using (var db = OpenDatabase(host.DataDir))
        {
            await db.OpenAsync(ct);
            await db.ExecuteAsync("UPDATE agent_sessions SET archived_at_ms = NULL WHERE id = @Id;", new { Id = child.LeadSessionId });
        }
        await kernel.Actors.RemoveAndDisposeAsync(child.Id);
        var revRel = flowAfterClaude.FlowRev;
        var delayedFlow = $$"""
            {
              "rev": {{revRel}},
              "nodes": [
                { "id": "gate", "do": { "kind": "run", "cmd": "true" } },
                { "id": "c-recheck", "when": { "after": ["gate"] }, "do": { "kind": "compact", "trackId": "{{child.Id}}" } }
              ]
            }
            """;
        // Pause dispatch while clearing OriginTrackId so commit succeeds while child is still direct child,
        // then execution-time re-check runs after OriginTrackId is cleared.
        kernel.DispatchAdmission.SetDraining(true);
        try
        {
            var rDelayed = await CallAsync<FlowCommitResultDto>(host, parentCaller.Token, KernelMcpToolNames.FlowCommit,
                new { content = delayedFlow, expectedFlowRev = revRel }, ct);
            Assert.True(rDelayed.Ok, string.Join(Environment.NewLine, rDelayed.Diagnostics));
            await using (var db = OpenDatabase(host.DataDir))
            {
                await db.OpenAsync(ct);
                await db.ExecuteAsync("UPDATE tracks SET origin_track_id = NULL WHERE id = @Id;", new { Id = child.Id });
            }
            await kernel.Actors.RemoveAndDisposeAsync(child.Id);
        }
        finally
        {
            kernel.DispatchAdmission.SetDraining(false);
        }

        await WaitUntilAsync(async () =>
        {
            var snap = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
            return snap.Projection.Archived.Any(a => a.Id == "c-recheck");
        }, ct);
        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        var flowAfterRecheck = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
        var recheckNode = Assert.Single(flowAfterRecheck.Projection.Archived, a => a.Id == "c-recheck");
        Assert.Equal("blocked", recheckNode.Outcome);
        Assert.Contains("not a direct child", recheckNode.OutcomeSummary, StringComparison.OrdinalIgnoreCase);

        Assert.Equal(0, Volatile.Read(ref compactCalls));
    }

    [Fact]
    public async Task ExplicitCompactionFailureRoutesToFlowFailureBranch()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();

        host.AgentRuntime.CompactHandler = _ => throw new InvalidOperationException("Codex upstream rejected compaction.");

        var (parent, child, childLead) = await CreateParentAndCodexChildWithUsageAsync(
            host, kernel, usedTokens: 760_000, windowTokens: 1_000_000, threadId: "thr_fail_1", ct: ct);

        host.TimeProvider.Advance(TimeSpan.FromHours(12));
        var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
        var flowJson = $$"""
            {
              "rev": 0,
              "nodes": [
                { "id": "compact", "do": { "kind": "compact", "trackId": "{{child.Id}}", "minIdle": "10h", "minContextUsageRatio": 0.7 } },
                { "id": "mail-ok", "when": { "after": [{ "node": "compact", "on": "ok" }] }, "do": { "kind": "mail", "toTrackId": "{{child.Id}}", "summary": "Ok", "body": "Only on ok" } },
                { "id": "mail-fallback", "when": { "after": [{ "node": "compact", "on": "attention" }] }, "do": { "kind": "mail", "toTrackId": "{{child.Id}}", "summary": "Fallback", "body": "Continue despite compact failure" } }
              ]
            }
            """;

        var commit = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = flowJson, expectedFlowRev = 0 }, ct);
        Assert.True(commit.Ok, string.Join(Environment.NewLine, commit.Diagnostics));

        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        await kernel.WaitForTrackIdleAsync(child.Id, ct);

        var flowSnap = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
        var compactArchived = Assert.Single(flowSnap.Projection.Archived, a => a.Id == "compact");
        Assert.Equal("attention", compactArchived.Outcome);
        Assert.Contains("Codex upstream rejected compaction.", compactArchived.OutcomeSummary);

        var childSession = Assert.Single((await kernel.GetTrackAggregateAsync(child.Id, ct)).Sessions, s => s.Id == childLead);
        Assert.Equal("idle", childSession.Status);

        var mail = Assert.Single(await kernel.ListMailsAsync(child.Id, ct: ct));
        Assert.Equal("Fallback", mail.Summary);
    }

    [Fact]
    public async Task CompactionTimeoutKeepsMailPendingAcrossRestartUntilReconnectOrResetContext()
    {
        var dataDir = Directory.CreateTempSubdirectory("perga-compact-timeout-");
        try
        {
            string parentId;
            string childId;
            string childLeadId;

            // Phase 1: Trigger compaction timeout -> child enters unknown, compact enters waiting, mails stay pending.
            await using (var host = new PergaHostTestCluster(
                explicitDataDir: dataDir.FullName,
                configureHostOptions: o => o.SessionCompactionTimeout = TimeSpan.FromMilliseconds(150)))
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
                var ct = timeout.Token;
                var kernel = host.Services.GetRequiredService<IPergaKernel>();

                var neverCompletes = new TaskCompletionSource<NativeCompactResult>(TaskCreationOptions.RunContinuationsAsynchronously);
                host.AgentRuntime.CompactHandler = _ => neverCompletes.Task;

                var (parent, child, childLead) = await CreateParentAndCodexChildWithUsageAsync(
                    host, kernel, usedTokens: 760_000, windowTokens: 1_000_000, threadId: "thr_timeout_1", ct: ct);
                parentId = parent.Track.Id;
                childId = child.Id;
                childLeadId = childLead;

                host.TimeProvider.Advance(TimeSpan.FromHours(12));
                var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
                var flowJson = $$"""
                    {
                      "rev": 0,
                      "nodes": [
                        { "id": "compact", "do": { "kind": "compact", "trackId": "{{childId}}", "minIdle": "10h", "minContextUsageRatio": 0.7 } },
                        { "id": "mail-ok", "when": { "after": [{ "node": "compact", "on": "ok" }] }, "do": { "kind": "mail", "toTrackId": "{{childId}}", "summary": "Ok", "body": "Only after confirmed compact" } },
                        { "id": "mail-any", "when": { "after": [{ "node": "compact", "on": "any" }] }, "do": { "kind": "mail", "toTrackId": "{{childId}}", "summary": "After recovery", "body": "Safe to continue after recovery" } }
                      ]
                    }
                    """;
                var commit = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
                    new { content = flowJson, expectedFlowRev = 0 }, ct);
                Assert.True(commit.Ok, string.Join(Environment.NewLine, commit.Diagnostics));

                await WaitUntilAsync(async () =>
                {
                    var snap = await kernel.GetTrackFlowAsync(parentId, ct);
                    var node = snap.Projection.Nodes.FirstOrDefault(n => n.Id == "compact");
                    var cs = (await kernel.GetTrackAggregateAsync(childId, ct)).Sessions.Single(s => s.Id == childLeadId);
                    return node is { Status: "waiting" } && cs.Status == "unknown" && kernel.DispatchAdmission.ActiveDispatches == 0;
                }, ct);

                var pendingFlow = await kernel.GetTrackFlowAsync(parentId, ct);
                Assert.Equal("pending", Assert.Single(pendingFlow.Projection.Nodes, n => n.Id == "mail-ok").Status);
                Assert.Equal("pending", Assert.Single(pendingFlow.Projection.Nodes, n => n.Id == "mail-any").Status);
                Assert.Empty(await kernel.ListMailsAsync(childId, ct: ct));
            }

            // Phase 2: Restart host while waiting for recovery -> still waiting & pending -> reconnect -> attention -> mail-any runs!
            await using (var reopened = new PergaHostTestCluster(explicitDataDir: dataDir.FullName))
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
                var ct = timeout.Token;
                var kernel = reopened.Services.GetRequiredService<IPergaKernel>();

                await WaitUntilAsync(async () =>
                {
                    var snap = await kernel.GetTrackFlowAsync(parentId, ct);
                    return snap.Projection.Nodes.Any(n => n.Id == "compact" && n.Status == "waiting");
                }, ct);
                Assert.Empty(await kernel.ListMailsAsync(childId, ct: ct));

                await kernel.ControlSessionAsync(childLeadId, new SessionControlRequest("reconnect"), new InteropPrincipal.Human(), ct);

                await kernel.WaitForTrackIdleAsync(parentId, ct);
                await kernel.WaitForTrackIdleAsync(childId, ct);

                var flowAfterReconnect = await kernel.GetTrackFlowAsync(parentId, ct);
                var compactArchived = Assert.Single(flowAfterReconnect.Projection.Archived, a => a.Id == "compact");
                Assert.Equal("attention", compactArchived.Outcome);
                Assert.Contains("reconnected", compactArchived.OutcomeSummary, StringComparison.OrdinalIgnoreCase);

                var mail = Assert.Single(await kernel.ListMailsAsync(childId, ct: ct));
                Assert.Equal("After recovery", mail.Summary);
                Assert.Single(reopened.AgentRuntime.ExecutedTurns, t =>
                    t.Spec.StateKey == childLeadId && t.Input.Prompt.Contains("Safe to continue after recovery", StringComparison.Ordinal));
            }

            // Phase 3: Reset-context recovery path settles compact as Ok and triggers on: ok mail!
            await using (var resetHost = new PergaHostTestCluster(
                configureHostOptions: o => o.SessionCompactionTimeout = TimeSpan.FromMilliseconds(150)))
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
                var ct = timeout.Token;
                var kernel = resetHost.Services.GetRequiredService<IPergaKernel>();

                var neverCompletes = new TaskCompletionSource<NativeCompactResult>(TaskCreationOptions.RunContinuationsAsynchronously);
                resetHost.AgentRuntime.CompactHandler = _ => neverCompletes.Task;

                var (parent, child, childLead) = await CreateParentAndCodexChildWithUsageAsync(
                    resetHost, kernel, usedTokens: 760_000, windowTokens: 1_000_000, threadId: "thr_timeout_reset", ct: ct);

                resetHost.TimeProvider.Advance(TimeSpan.FromHours(12));
                var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
                var flowJson = $$"""
                    {
                      "rev": 0,
                      "nodes": [
                        { "id": "compact", "do": { "kind": "compact", "trackId": "{{child.Id}}", "minIdle": "10h", "minContextUsageRatio": 0.7 } },
                        { "id": "mail-ok", "when": { "after": ["compact"] }, "do": { "kind": "mail", "toTrackId": "{{child.Id}}", "summary": "After reset", "body": "Fresh epoch work" } }
                      ]
                    }
                    """;
                var commit = await CallAsync<FlowCommitResultDto>(resetHost, caller.Token, KernelMcpToolNames.FlowCommit,
                    new { content = flowJson, expectedFlowRev = 0 }, ct);
                Assert.True(commit.Ok, string.Join(Environment.NewLine, commit.Diagnostics));

                await WaitUntilAsync(async () =>
                {
                    var snap = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
                    return snap.Projection.Nodes.Any(n => n.Id == "compact" && n.Status == "waiting");
                }, ct);
                Assert.Empty(await kernel.ListMailsAsync(child.Id, ct: ct));

                await kernel.ControlSessionAsync(childLead, new SessionControlRequest("reset_context"), new InteropPrincipal.Human(), ct);

                await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
                await kernel.WaitForTrackIdleAsync(child.Id, ct);

                var flowAfterReset = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
                var compactArchived = Assert.Single(flowAfterReset.Projection.Archived, a => a.Id == "compact");
                Assert.Equal("ok", compactArchived.Outcome);
                var mail = Assert.Single(await kernel.ListMailsAsync(child.Id, ct: ct));
                Assert.Equal("After reset", mail.Summary);
                Assert.Single(resetHost.AgentRuntime.ExecutedTurns, t =>
                    t.Spec.StateKey == childLead && t.Input.Prompt.Contains("Fresh epoch work", StringComparison.Ordinal));
            }
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            dataDir.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task RestartAfterMailWriteBeforeNodeSettlementDoesNotDuplicateMailOrWake()
    {
        var dataDir = Directory.CreateTempSubdirectory("perga-flow-mail-restart-");
        try
        {
            string parentId;
            string targetId;
            string originalMailId;

            await using (var host = new PergaHostTestCluster(explicitDataDir: dataDir.FullName))
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
                var ct = timeout.Token;
                var kernel = host.Services.GetRequiredService<IPergaKernel>();

                var parent = await CreateParentAsync(host, kernel, ct);
                var target = await kernel.CreateTrackAsync(new CreateTrackRequest(parent.Track.AreaId, Title: "Recipient"), ct);
                await kernel.WaitForTrackIdleAsync(target.Track.Id, ct);
                parentId = parent.Track.Id;
                targetId = target.Track.Id;

                var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
                var flowJson = $$"""
                    {
                      "rev": 0,
                      "nodes": [
                        {
                          "id": "notify",
                          "title": "Standalone mail",
                          "do": {
                            "kind": "mail",
                            "toTrackId": "{{targetId}}",
                            "summary": "Idempotent ping",
                            "body": "Must be delivered exactly once"
                          }
                        }
                      ]
                    }
                    """;

                // Pause dispatch to simulate a host stop right after mail persistence, before node settlement or wake delivery.
                kernel.DispatchAdmission.SetDraining(true);
                var commit = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
                    new { content = flowJson, expectedFlowRev = 0 }, ct);
                Assert.True(commit.Ok, string.Join(Environment.NewLine, commit.Diagnostics));

                var store = host.Services.GetRequiredService<ITrackStore>();
                var parentAgg = await store.LoadTrackAggregateAsync(parentId, ct);
                var mailTask = Assert.Single(parentAgg!.Tasks, t => t.TaskKey == "notify");
                var action = new FlowDoSpecDto("mail", ToTrackId: targetId, Summary: "Idempotent ping", Body: "Must be delivered exactly once");
                var running = mailTask with
                {
                    RunCount = 1,
                    Status = TaskRunStatus.Running,
                    Meta = JsonSerializer.SerializeToElement(action, PergaJsonDefaults.ApiOptions),
                    StartedAtMs = 1000,
                    UpdatedAtMs = 1000
                };
                await store.UpsertTaskAsync(running, new EventEnvelopeDto(null, parent.Track.AreaId, parentId, "task.updated",
                    JsonSerializer.SerializeToElement(new { }), 1000), ct);

                // Execute the production mail persistence boundary right before crash (task remains Running).
                var delivered = await ((IFlowCrossTrackActions)kernel).SendMailAsync(parent.Track, running.TaskKey, running.Id, running.RunCount, action, ct);
                originalMailId = delivered.Id;
                Assert.DoesNotContain(host.AgentRuntime.ExecutedTurns, t => t.Spec.StateKey == target.Track.LeadSessionId);
            }

            // Reopen the database in a fresh host: boot recovery must resume flow_mail, hit creation_receipts,
            // settle the node with the original mailId, and wake the recipient Track exactly once.
            await using (var reopened = new PergaHostTestCluster(explicitDataDir: dataDir.FullName))
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
                var ct = timeout.Token;
                var kernel = reopened.Services.GetRequiredService<IPergaKernel>();

                await kernel.WaitForTrackIdleAsync(parentId, ct);
                await kernel.WaitForTrackIdleAsync(targetId, ct);

                var mails = await kernel.ListMailsAsync(targetId, ct: ct);
                var onlyMail = Assert.Single(mails);
                Assert.Equal(originalMailId, onlyMail.Id);

                var targetTurns = reopened.AgentRuntime.ExecutedTurns
                    .Where(t => t.Input.Prompt.Contains(originalMailId, StringComparison.Ordinal))
                    .ToArray();
                Assert.Single(targetTurns);

                var flowSnap = await kernel.GetTrackFlowAsync(parentId, ct);
                var archived = Assert.Single(flowSnap.Projection.Archived, a => a.Id == "notify");
                Assert.Equal("mail", archived.DoKind);
                Assert.Equal("ok", archived.Outcome);
                Assert.Equal(originalMailId, archived.MailId);
            }

            // Second restart must produce zero additional wakes or turns.
            await using (var thirdBoot = new PergaHostTestCluster(explicitDataDir: dataDir.FullName))
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
                var ct = timeout.Token;
                var kernel = thirdBoot.Services.GetRequiredService<IPergaKernel>();
                await kernel.WaitForTrackIdleAsync(parentId, ct);
                await kernel.WaitForTrackIdleAsync(targetId, ct);
                Assert.Single(await kernel.ListMailsAsync(targetId, ct: ct));
                Assert.Empty(thirdBoot.AgentRuntime.ExecutedTurns);
            }
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            dataDir.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task CancelingFlowCompactMidProviderCallHoldsAdmissionAndBlocksDownstreamUntilChildFinishes()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();

        var (parent, child, childLeadId) = await CreateParentAndCodexChildWithUsageAsync(
            host, kernel, usedTokens: 760_000, windowTokens: 1_000_000, threadId: "thr_cancel_barrier", ct: ct);

        var compactStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var allowCompactFinish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        host.AgentRuntime.CompactHandler = async token =>
        {
            compactStarted.TrySetResult();
            await allowCompactFinish.Task.WaitAsync(token);
            return new NativeCompactResult(new TokenUsage(120_000, 0, 0, 1_000_000, UsedTokens: 120_000), "Compacted before cancel completed.");
        };

        var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
        var flowJson = $$"""
            {
              "rev": 0,
              "nodes": [
                {
                  "id": "c-cancel",
                  "do": { "kind": "compact", "trackId": "{{child.Id}}", "minContextUsageRatio": 0.5 }
                },
                {
                  "id": "after-any",
                  "when": { "after": [{ "node": "c-cancel", "on": "any" }] },
                  "do": { "kind": "mail", "toTrackId": "{{child.Id}}", "summary": "After cancel", "body": "Must not run during compaction." }
                }
              ]
            }
            """;

        var commit = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = flowJson, expectedFlowRev = 0 }, ct);
        Assert.True(commit.Ok, string.Join(Environment.NewLine, commit.Diagnostics));

        await compactStarted.Task.WaitAsync(ct);

        var cancelTask = CallAsync<JsonElement>(host, caller.Token, KernelMcpToolNames.TaskCancel,
            new { taskKey = "c-cancel", reason = "Stop mid-compaction" }, ct);

        // Give cancellation a moment to propagate; it must NOT settle or release admission while child compacts.
        await Task.Delay(250, ct);
        Assert.False(cancelTask.IsCompleted);
        Assert.True(kernel.DispatchAdmission.ActiveDispatches > 0);
        Assert.Empty(await kernel.ListMailsAsync(child.Id, ct: ct));

        allowCompactFinish.TrySetResult();
        await cancelTask.WaitAsync(ct);

        await WaitUntilAsync(async () =>
        {
            var flow = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
            return flow.Projection.Archived.Any(a => a.Id == "c-cancel");
        }, ct);
        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        await kernel.WaitForTrackIdleAsync(child.Id, ct);

        var finalFlow = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
        var archivedCancel = Assert.Single(finalFlow.Projection.Archived, a => a.Id == "c-cancel");
        Assert.Equal("canceled", archivedCancel.Status);
        Assert.Empty(await kernel.ListMailsAsync(child.Id, ct: ct));

        var childAgg = await kernel.GetTrackAggregateAsync(child.Id, ct);
        var childLead = Assert.Single(childAgg.Sessions, s => s.Id == childLeadId);
        Assert.Equal("idle", childLead.Status);
        Assert.Equal(0, kernel.DispatchAdmission.ActiveDispatches);
    }

    [Fact]
    public async Task ClosingChildTrackDuringCompactionClosesRuntimeAndSettlesCompactBlocked()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();

        var (parent, child, childLeadId) = await CreateParentAndCodexChildWithUsageAsync(
            host, kernel, usedTokens: 760_000, windowTokens: 1_000_000, threadId: "thr_close_mid", ct: ct);

        var compactStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var allowCompactFinish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        host.AgentRuntime.CompactHandler = async token =>
        {
            compactStarted.TrySetResult();
            await allowCompactFinish.Task.WaitAsync(token);
            return new NativeCompactResult(new TokenUsage(100_000, 0, 0, 1_000_000, UsedTokens: 100_000), "Compacted while closing.");
        };

        var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
        var flowJson = $$"""
            {
              "rev": 0,
              "nodes": [
                {
                  "id": "c-close",
                  "do": { "kind": "compact", "trackId": "{{child.Id}}", "minContextUsageRatio": 0.5 }
                }
              ]
            }
            """;

        var commit = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = flowJson, expectedFlowRev = 0 }, ct);
        Assert.True(commit.Ok, string.Join(Environment.NewLine, commit.Diagnostics));

        await compactStarted.Task.WaitAsync(ct);

        // Deleting a Track while compaction is active must fail closed with Conflict.
        var deleteEx = await Assert.ThrowsAsync<KernelException>(() => kernel.DeleteTrackAsync(child.Id, ct));
        Assert.Equal(KernelErrorCode.Conflict, deleteEx.Code);

        // Close the child Track while compaction is in progress.
        await kernel.CloseTrackAsync(child.Id, childLeadId, ct);
        allowCompactFinish.TrySetResult();

        await WaitUntilAsync(async () =>
        {
            var flow = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
            return flow.Projection.Archived.Any(a => a.Id == "c-close");
        }, ct);
        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        await WaitUntilAsync(() => Task.FromResult(host.AgentRuntime.DisposedSessions.Count > 0), ct);

        var finalFlow = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
        var archived = Assert.Single(finalFlow.Projection.Archived, a => a.Id == "c-close");
        Assert.Equal("blocked", archived.Outcome);
        Assert.NotEmpty(host.AgentRuntime.DisposedSessions);
    }

    [Fact]
    public async Task ReconnectAfterUnknownInvalidatesContextUsageBindingForSubsequentFlowCompact()
    {
        await using var host = new PergaHostTestCluster(configureHostOptions: o => o.SessionCompactionTimeout = TimeSpan.FromMilliseconds(200));
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();

        var (parent, child, childLeadId) = await CreateParentAndCodexChildWithUsageAsync(
            host, kernel, usedTokens: 760_000, windowTokens: 1_000_000, threadId: "thr_unknown_invalidate", ct: ct);

        var compactCalls = 0;
        var neverCompletes = new TaskCompletionSource<NativeCompactResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        host.AgentRuntime.CompactHandler = async token =>
        {
            Interlocked.Increment(ref compactCalls);
            return await neverCompletes.Task.WaitAsync(token);
        };

        var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
        var firstFlow = $$"""
            {
              "rev": 0,
              "nodes": [
                {
                  "id": "c-timeout",
                  "do": { "kind": "compact", "trackId": "{{child.Id}}", "minContextUsageRatio": 0.5 }
                }
              ]
            }
            """;
        var commit1 = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = firstFlow, expectedFlowRev = 0 }, ct);
        Assert.True(commit1.Ok, string.Join(Environment.NewLine, commit1.Diagnostics));

        await WaitUntilAsync(async () =>
        {
            var agg = await kernel.GetTrackAggregateAsync(child.Id, ct);
            return agg.Sessions.Single(s => s.Id == childLeadId).Status == "unknown";
        }, ct);

        // Recover via reconnect (same epoch, no new turn usage yet).
        var childBeforeReconnect = (await kernel.GetTrackAggregateAsync(child.Id, ct)).Sessions.Single(s => s.Id == childLeadId);
        Assert.Null(childBeforeReconnect.ContextUsageBinding);

        await kernel.ControlSessionAsync(childLeadId, new SessionControlRequest("reconnect"), new InteropPrincipal.Human(), ct);
        await WaitUntilAsync(async () =>
        {
            var flow = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
            return flow.Projection.Archived.Any(a => a.Id == "c-timeout");
        }, ct);

        var childAfterReconnect = (await kernel.GetTrackAggregateAsync(child.Id, ct)).Sessions.Single(s => s.Id == childLeadId);
        Assert.Equal("idle", childAfterReconnect.Status);
        Assert.Null(childAfterReconnect.ContextUsageBinding);

        // Subsequent flow_compact with minContextUsageRatio must skip as unverified/invalidated rather than trusting pre-unknown usage.
        host.AgentRuntime.CompactHandler = _ =>
        {
            Interlocked.Increment(ref compactCalls);
            return Task.FromResult(new NativeCompactResult());
        };
        var rev = (await kernel.GetTrackFlowAsync(parent.Track.Id, ct)).FlowRev;
        var secondFlow = $$"""
            {
              "rev": {{rev}},
              "nodes": [
                {
                  "id": "c-after-reconnect",
                  "do": { "kind": "compact", "trackId": "{{child.Id}}", "minContextUsageRatio": 0.5 }
                }
              ]
            }
            """;
        var commit2 = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = secondFlow, expectedFlowRev = rev }, ct);
        Assert.True(commit2.Ok, string.Join(Environment.NewLine, commit2.Diagnostics));

        await WaitUntilAsync(async () =>
        {
            var flow = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
            return flow.Projection.Archived.Any(a => a.Id == "c-after-reconnect");
        }, ct);

        var finalFlow = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
        var archived = Assert.Single(finalFlow.Projection.Archived, a => a.Id == "c-after-reconnect");
        Assert.Equal("ok", archived.Outcome);
        Assert.Contains("unavailable or invalidated", archived.OutcomeSummary, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(1, Volatile.Read(ref compactCalls));
    }

    [Fact]
    public async Task CancelingFlowCompactExceedingSessionStartupTimeoutStillCompletesAndUnblocksParent()
    {
        await using var host = new PergaHostTestCluster(configureHostOptions: o =>
        {
            o.SessionStartupTimeout = TimeSpan.FromMilliseconds(300);
            o.SessionCompactionTimeout = TimeSpan.FromSeconds(3);
        });
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();

        var (parent, child, _) = await CreateParentAndCodexChildWithUsageAsync(
            host, kernel, usedTokens: 760_000, windowTokens: 1_000_000, threadId: "thr_cancel_longer_than_startup", ct: ct);

        var compactStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        host.AgentRuntime.CompactHandler = async token =>
        {
            compactStarted.TrySetResult();
            // Longer than SessionStartupTimeout (300ms), well within SessionCompactionTimeout (3s).
            await Task.Delay(TimeSpan.FromMilliseconds(550), token);
            return new NativeCompactResult(new TokenUsage(120_000, 0, 0, 1_000_000, UsedTokens: 120_000), "Compacted.");
        };

        var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
        var flow1 = $$"""
            {
              "rev": 0,
              "nodes": [
                {
                  "id": "c-slow-cancel",
                  "do": { "kind": "compact", "trackId": "{{child.Id}}", "minContextUsageRatio": 0.5 }
                }
              ]
            }
            """;
        var commit1 = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = flow1, expectedFlowRev = 0 }, ct);
        Assert.True(commit1.Ok, string.Join(Environment.NewLine, commit1.Diagnostics));

        await compactStarted.Task.WaitAsync(ct);

        // Must NOT throw TimeoutException at 150ms and must NOT leak Settling state in _activeTasks.
        await CallAsync<JsonElement>(host, caller.Token, KernelMcpToolNames.TaskCancel,
            new { taskKey = "c-slow-cancel", reason = "Cancel slow compact" }, ct);

        await WaitUntilAsync(async () =>
        {
            var flow = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
            return flow.Projection.Archived.Any(a => a.Id == "c-slow-cancel");
        }, ct);
        Assert.Equal(0, kernel.DispatchAdmission.ActiveDispatches);

        // Follow-up workspace Flow task on the parent must schedule and complete (proving no leaked Settling run).
        var rev = (await kernel.GetTrackFlowAsync(parent.Track.Id, ct)).FlowRev;
        var flow2 = $$"""
            {
              "rev": {{rev}},
              "nodes": [
                {
                  "id": "post-cancel-work",
                  "do": { "kind": "run", "cmd": "true" }
                }
              ]
            }
            """;
        var commit2 = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = flow2, expectedFlowRev = rev }, ct);
        Assert.True(commit2.Ok, string.Join(Environment.NewLine, commit2.Diagnostics));

        await WaitUntilAsync(async () =>
        {
            var flow = await kernel.GetTrackFlowAsync(parent.Track.Id, ct);
            return flow.Projection.Archived.Any(a => a.Id == "post-cancel-work" && a.Outcome == "ok");
        }, ct);
    }

    [Fact]
    public async Task RestartWhileCompactingAndChildReconnectedBeforeParentResumesSettlesAttention()
    {
        var dataDir = Directory.CreateTempSubdirectory("perga-compact-phase-reconnect-");
        try
        {
            string parentId;
            string childId;
            string childLeadId;

            await using (var host = new PergaHostTestCluster(explicitDataDir: dataDir.FullName))
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
                var ct = timeout.Token;
                var kernel = host.Services.GetRequiredService<IPergaKernel>();

                var (parent, child, childLead) = await CreateParentAndCodexChildWithUsageAsync(
                    host, kernel, usedTokens: 760_000, windowTokens: 1_000_000, threadId: "thr_compacting_crash", ct: ct);
                parentId = parent.Track.Id;
                childId = child.Id;
                childLeadId = childLead;

                var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
                var flowJson = $$"""
                    {
                      "rev": 0,
                      "nodes": [
                        { "id": "compact", "do": { "kind": "compact", "trackId": "{{childId}}", "minContextUsageRatio": 0.5 } },
                        { "id": "mail-ok", "when": { "after": [{ "node": "compact", "on": "ok" }] }, "do": { "kind": "mail", "toTrackId": "{{childId}}", "summary": "OkOnly", "body": "Should not fire" } },
                        { "id": "mail-any", "when": { "after": [{ "node": "compact", "on": "any" }] }, "do": { "kind": "mail", "toTrackId": "{{childId}}", "summary": "Fallback", "body": "Allowed on attention" } }
                      ]
                    }
                    """;

                // Pause dispatch and persist crash-time state: parent in Phase="compacting", child Lead in Status="compacting".
                kernel.DispatchAdmission.SetDraining(true);
                var commit = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
                    new { content = flowJson, expectedFlowRev = 0 }, ct);
                Assert.True(commit.Ok, string.Join(Environment.NewLine, commit.Diagnostics));

                var store = host.Services.GetRequiredService<ITrackStore>();
                var parentAgg = await store.LoadTrackAggregateAsync(parentId, ct);
                var compactTask = Assert.Single(parentAgg!.Tasks, t => t.TaskKey == "compact");
                var childAgg = await store.LoadTrackAggregateAsync(childId, ct);
                var leadSession = Assert.Single(childAgg!.Sessions, s => s.Id == childLeadId);
                var compactAction = new FlowDoSpecDto("compact", TrackId: childId, MinContextUsageRatio: 0.5);
                var compactingMeta = JsonSerializer.SerializeToElement(
                    new
                    {
                        phase = "compacting",
                        action = compactAction,
                        targetTrackId = childId,
                        targetSessionId = childLeadId,
                        targetEpoch = leadSession.Epoch,
                        targetTurnIndex = 2
                    },
                    PergaJsonDefaults.ApiOptions);
                await store.UpsertTaskAsync(
                    compactTask with
                    {
                        RunCount = 1,
                        Status = TaskRunStatus.Running,
                        Meta = compactingMeta,
                        StartedAtMs = leadSession.UpdatedAtMs + 1,
                        UpdatedAtMs = leadSession.UpdatedAtMs + 1
                    },
                    new EventEnvelopeDto(null, parent.Track.AreaId, parentId, "task.updated", JsonSerializer.SerializeToElement(new { }), leadSession.UpdatedAtMs + 1),
                    ct);
                await store.UpsertSessionAsync(
                    leadSession with { Status = "compacting", UpdatedAtMs = leadSession.UpdatedAtMs + 1 },
                    null,
                    ct);
            }

            // Reopen host: BootRecoveryRepository marks child unknown and clears context_usage_*.
            // Reconnect child BEFORE parent's flow_compact resumes.
            await using (var reopened = new PergaHostTestCluster(explicitDataDir: dataDir.FullName))
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
                var ct = timeout.Token;
                var kernel = reopened.Services.GetRequiredService<IPergaKernel>();

                // Wait for boot recovery + reconnect child (even if parent already entered awaiting_recovery or is still resuming,
                // either path must settle compact as attention, never ok/Skipped).
                await WaitUntilAsync(async () =>
                {
                    var agg = await kernel.GetTrackAggregateAsync(childId, ct);
                    return agg.Sessions.Single(s => s.Id == childLeadId).Status == "unknown";
                }, ct);

                await kernel.ControlSessionAsync(childLeadId, new SessionControlRequest("reconnect"), new InteropPrincipal.Human(), ct);

                await WaitUntilAsync(async () =>
                {
                    var flow = await kernel.GetTrackFlowAsync(parentId, ct);
                    return flow.Projection.Archived.Any(a => a.Id == "compact");
                }, ct);
                await kernel.WaitForTrackIdleAsync(parentId, ct);
                await kernel.WaitForTrackIdleAsync(childId, ct);

                var finalFlow = await kernel.GetTrackFlowAsync(parentId, ct);
                var archivedCompact = Assert.Single(finalFlow.Projection.Archived, a => a.Id == "compact");
                Assert.Equal("attention", archivedCompact.Outcome);

                var mails = await kernel.ListMailsAsync(childId, ct: ct);
                var onlyMail = Assert.Single(mails);
                Assert.Equal("Fallback", onlyMail.Summary);
            }
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            dataDir.Delete(recursive: true);
        }
    }

    private static async Task<(TrackAggregateSnapshot Parent, TrackDto Child, string ChildLeadId)> CreateParentAndCodexChildWithUsageAsync(
        PergaHostTestCluster host,
        IPergaKernel kernel,
        long usedTokens,
        long windowTokens,
        string threadId,
        Action<string>? onTurnPrompt = null,
        CancellationToken ct = default)
    {
        host.AgentRuntime.SetTurnHandler((spec, input, _) => StreamWithUsage(spec, input));
        async IAsyncEnumerable<UnifiedAgentEvent> StreamWithUsage(HarnessLaunchSpec spec, TurnInput input)
        {
            onTurnPrompt?.Invoke(input.Prompt);
            await Task.Yield();
            yield return new UnifiedAgentEvent.ThreadBound(spec.ResumeNativeThreadId ?? threadId);
            yield return new UnifiedAgentEvent.TextDelta("ok");
            yield return new UnifiedAgentEvent.TurnCompleted(new TokenUsage(usedTokens, 0, 0, windowTokens, UsedTokens: usedTokens));
        }

        var parent = await CreateParentAsync(host, kernel, ct);
        var child = await ((IFlowTrackSpawner)kernel).SpawnAsync(
            parent.Track,
            Assert.Single(parent.Sessions),
            "tsk_spawn_child",
            1,
            new FlowDoSpecDto("track", Prompt: "Initial child work", Title: "Codex Child", Provider: "codex"),
            ct);
        await kernel.WaitForTrackIdleAsync(child.Id, ct);

        var childAgg = await kernel.GetTrackAggregateAsync(child.Id, ct);
        var childLead = Assert.Single(childAgg.Sessions, s => s.Id == child.LeadSessionId);
        Assert.Equal(usedTokens, childLead.ContextUsage?.UsedTokens);
        Assert.NotNull(childLead.ContextUsageBinding);
        return (parent, child, childLead.Id);
    }

    private static async Task<TrackAggregateSnapshot> CreateParentAsync(PergaHostTestCluster host, IPergaKernel kernel, CancellationToken ct)
    {
        var source = Directory.CreateDirectory(Path.Combine(host.DataDir, "source")).FullName;
        var area = await kernel.CreateAreaAsync(new CreateAreaRequest("Flow source", DefaultCwd: source), ct);
        var parent = await kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "Parent"), ct);
        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        return await kernel.GetTrackAggregateAsync(parent.Track.Id, ct);
    }

    private static SqliteConnection OpenDatabase(string directory) =>
        new($"Data Source={Path.Combine(directory, "perga.db")};Pooling=False");

    private static async Task<T> CallAsync<T>(PergaHostTestCluster host, string token, string tool, object args, CancellationToken ct)
    {
        var (result, error) = await CallToolAsync(host, "/mcp/kernel", token, tool, args, ct);
        Assert.False(error, result);
        return JsonSerializer.Deserialize<T>(result, PergaJsonDefaults.ApiOptions)!;
    }

    private static async Task WaitUntilAsync(Func<Task<bool>> predicate, CancellationToken ct)
    {
        while (!await predicate().ConfigureAwait(false))
        {
            ct.ThrowIfCancellationRequested();
            await Task.Delay(25, ct).ConfigureAwait(false);
        }
    }
}

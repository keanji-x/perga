using System.Diagnostics;
using System.Net.Http.Json;
using System.Text.Json;
using Dapper;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Perga.Contracts;
using Perga.Host.IntegrationTests.Fixtures;
using Perga.Host.Serialization;
using Perga.Kernel;
using Perga.Kernel.Events;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.ReportDoc;
using Perga.VcsKit;
using static Perga.Host.IntegrationTests.McpKernelAndVcsIntegrationTests;

namespace Perga.Host.IntegrationTests;

[Collection("Template policy sandbox")]
public sealed class FlowTrackIntegrationTests
{
    private const string Prompt = "Investigate the cache design";
    private const string Flow = """
        {"rev":0,"nodes":[{
          "id":"research","do":{"kind":"track","title":"Cache Research","prompt":"Investigate the cache design"}
        }]}
        """;

    [Fact]
    public async Task LeadMcpCommitSpawnsTrackAndDiscoveryReturnsLineageAfterGc()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var parent = await CreateParentAsync(host, kernel, ct);
        var parentId = parent.Track.Id;
        var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);

        var preview = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = Flow, dryRun = true, expectedFlowRev = 0 }, ct);
        Assert.True(preview.Ok);
        Assert.Single(await kernel.ListTracksAsync(ct: ct));
        var commit = await CallAsync<FlowCommitResultDto>(host, caller.Token, KernelMcpToolNames.FlowCommit,
            new { content = Flow, expectedFlowRev = 0 }, ct);
        Assert.True(commit.Ok, string.Join(Environment.NewLine, commit.Diagnostics));
        await kernel.WaitForTrackIdleAsync(parentId, ct);
        var archive = Assert.Single((await kernel.GetTrackFlowAsync(parentId, ct)).Projection.Archived);
        Assert.Equal(("research", "track", "done", "ok", 1),
            (archive.Id, archive.DoKind, archive.Status, archive.Outcome, archive.RunCount));

        var discovery = await CallAsync<TrackDiscoveryResult>(host, caller.Token, KernelMcpToolNames.TrackList,
            new { query = "Cache Research" }, ct);
        var child = Assert.Single(discovery.Tracks);
        Assert.Equal(archive.ChildTrackId, child.Id);
        Assert.Equal(parentId, child.OriginTrackId);
        Assert.Equal("Cache Research", child.Title);
        await kernel.WaitForTrackIdleAsync(child.Id, ct);

        var launch = Assert.Single(host.AgentRuntime.ExecutedTurns, turn => turn.Input.Prompt.EndsWith("\n\n" + Prompt, StringComparison.Ordinal));
        Assert.StartsWith("[Peer message from Track", launch.Input.Prompt.WithoutReportState());
        Assert.Contains(caller.SessionId, launch.Input.Prompt);
        Assert.Contains(parentId, launch.Spec.SystemPrompt);
        Assert.Contains("report_read(trackId:", launch.Spec.SystemPrompt);
        Assert.Contains("session_send(trackId:", launch.Spec.SystemPrompt);
    }

    [Fact]
    public async Task ParentLeadClosesDirectChildAndReportsOncePerTransition()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var parent = await CreateParentAsync(host, kernel, ct);
        var actor = kernel.Actors.GetOrActivate(parent.Track.Id);
        var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
        var initial = await actor.ReadReportAsync(ct: ct);
        var before = await actor.CommitReportBySessionAsync(parent.Track.LeadSessionId!,
            new(initial.Anchor, [new BlockOp.UpsertBlockOp(null, null, "Prior findings", null)], Summary: "Prior summary"), ct);
        var child = await SpawnChildAsync(kernel, parent, "review", ct);
        var target = new { trackId = child.Id };
        var store = host.Services.GetRequiredService<ITrackStore>();
        var eventTip = await store.GetEventTipIdAsync(ct);

        var closed = await CallAsync<TrackDto>(host, caller.Token, KernelMcpToolNames.TrackClose, target, ct);
        Assert.Equal(child.Id, closed.Id);
        Assert.NotNull(closed.ClosedAtMs);
        var after = await actor.ReadReportAsync(ct: ct);
        Assert.Equal(before.DocRev + 1, after.DocRev);
        Assert.Equal("Prior summary", after.Summary);
        Assert.Contains(before.Blocks[0], after.Blocks);
        var link = $@"[review \[archive\]](perga://track/{child.Id})";
        Assert.Contains(link, after.Blocks[^1].Markdown);
        Assert.Null((await actor.GetAggregateSnapshotAsync(ct)).Track.ClosedAtMs);
        var events = await store.ListEventsSinceAsync(eventTip, ct: ct);
        var closedEvent = Assert.Single(events, evt => evt.TrackId == child.Id &&
            evt.Kind == KernelEventKinds.TrackUpdated && evt.Payload.TryGetProperty("closedAtMs", out var time) &&
            time.ValueKind == JsonValueKind.Number);
        var reportEvent = Assert.Single(events, evt => evt.TrackId == parent.Track.Id && evt.Kind == KernelEventKinds.ReportUpdated);
        Assert.Equal(closed.ClosedAtMs, closedEvent.Payload.GetProperty("closedAtMs").GetInt64());
        Assert.Equal(after.DocRev, reportEvent.Payload.GetProperty("docRev").GetInt32());

        var repeated = await CallAsync<TrackDto>(host, caller.Token, KernelMcpToolNames.TrackClose, target, ct);
        Assert.Equal(closed.ClosedAtMs, repeated.ClosedAtMs);
        Assert.Equal(after.DocRev, (await actor.ReadReportAsync(ct: ct)).DocRev);

        await kernel.PatchTrackAsync(child.Id, new(Title: " ", Closed: false), ct);
        await CallAsync<TrackDto>(host, caller.Token, KernelMcpToolNames.TrackClose, target, ct);
        var reopenedThenClosed = await actor.ReadReportAsync(ct: ct);
        Assert.Equal(after.DocRev + 1, reopenedThenClosed.DocRev);
        Assert.Contains(link, reopenedThenClosed.Blocks[^2].Markdown);
        Assert.Contains($"[{child.Id.Replace("_", "\\_")}](perga://track/{child.Id})", reopenedThenClosed.Blocks[^1].Markdown);
    }

    [Fact]
    public async Task OnlyParentInitiatedCloseWritesParentReport()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var parent = await CreateParentAsync(host, kernel, ct);
        var parentId = parent.Track.Id;
        var child = await SpawnChildAsync(kernel, parent, "child", ct);
        var childSnapshot = await kernel.GetTrackAggregateAsync(child.Id, ct);
        var grandchild = await SpawnChildAsync(kernel, childSnapshot, "grandchild", ct);
        var unrelated = await kernel.CreateTrackAsync(new(parent.Track.AreaId, Title: "Unrelated"), ct);
        var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
        var collaborator = (await kernel.CreateSessionAsync(parentId, new(), "collaborator", new InteropPrincipal.Human(), ct)).Receipt.Session;
        var collaboratorCaller = await kernel.OpenMcpCallerAsync(collaborator.Id, ct);

        foreach (var (token, id, code) in new[]
        {
            (caller.Token, grandchild.Id, "forbidden"),
            (caller.Token, unrelated.Track.Id, "forbidden"),
            (collaboratorCaller.Token, child.Id, "forbidden"),
            (caller.Token, " ", "invalid_argument")
        })
        {
            var (text, error) = await CallToolAsync(host, "/mcp/kernel", token,
                KernelMcpToolNames.TrackClose, new { trackId = id }, ct);
            Assert.True(error, text);
            using var payload = JsonDocument.Parse(text);
            Assert.Equal(code, payload.RootElement.GetProperty("code").GetString());
        }
        Assert.Null((await kernel.GetTrackAggregateAsync(grandchild.Id, ct)).Track.ClosedAtMs);
        Assert.Null((await kernel.GetTrackAggregateAsync(unrelated.Track.Id, ct)).Track.ClosedAtMs);
        Assert.Null((await kernel.GetTrackAggregateAsync(child.Id, ct)).Track.ClosedAtMs);

        using var webClose = await host.AuthenticatedClient.PatchAsJsonAsync($"/api/v1/tracks/{child.Id}", new { closed = true }, ct);
        webClose.EnsureSuccessStatusCode();
        Assert.NotNull((await kernel.GetTrackAggregateAsync(child.Id, ct)).Track.ClosedAtMs);
        Assert.Equal(parent.Report.DocRev, (await kernel.GetTrackAggregateAsync(parentId, ct)).Report.DocRev);
        await CallAsync<TrackDto>(host, caller.Token, KernelMcpToolNames.TrackClose, new { trackId = child.Id }, ct);
        Assert.Equal(parent.Report.DocRev, (await kernel.GetTrackAggregateAsync(parentId, ct)).Report.DocRev);

        var selfClosing = await SpawnChildAsync(kernel, parent, "self-close", ct);
        var childCaller = await kernel.OpenMcpCallerAsync(selfClosing.LeadSessionId!, ct);
        var closed = await CallAsync<TrackDto>(host, childCaller.Token, KernelMcpToolNames.TrackClose, new { }, ct);
        Assert.Equal(selfClosing.Id, closed.Id);
        Assert.NotNull(closed.ClosedAtMs);
        var after = await kernel.GetTrackAggregateAsync(parentId, ct);
        Assert.Null(after.Track.ClosedAtMs);
        Assert.Equal(parent.Report.DocRev, after.Report.DocRev);
    }

    [Fact]
    public async Task ConcurrentParentReportEditAndChildCloseBothPersist()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var parent = await CreateParentAsync(host, kernel, ct);
        var actor = kernel.Actors.GetOrActivate(parent.Track.Id);
        var anchor = (await actor.ReadReportAsync(ct: ct)).Anchor;
        var leadId = parent.Track.LeadSessionId!;
        var caller = await kernel.OpenMcpCallerAsync(leadId, ct);
        var child = await SpawnChildAsync(kernel, parent, "concurrent", ct);

        var close = CallAsync<TrackDto>(host, caller.Token, KernelMcpToolNames.TrackClose, new { trackId = child.Id }, ct);
        var edit = actor.CommitReportBySessionAsync(leadId,
            new(anchor, [new BlockOp.UpsertBlockOp(null, null, "Concurrent findings", null)]), ct);
        await Task.WhenAll(close, edit);

        var store = host.Services.GetRequiredService<ITrackStore>();
        var stored = (await store.LoadTrackAggregateAsync(parent.Track.Id, ct))!.Report;
        Assert.Equal(anchor.DocRev + 2, stored.DocRev);
        Assert.Contains(stored.Blocks, block => block.Markdown == "Concurrent findings");
        Assert.Contains(stored.Blocks, block => block.Markdown?.Contains($"perga://track/{child.Id}", StringComparison.Ordinal) == true);
    }

    [Fact]
    public async Task FailedWebCloseLeavesChildAvailableForParentClose()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var parent = await CreateParentAsync(host, kernel, ct);
        var child = await SpawnChildAsync(kernel, parent, "web-close", ct);
        var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
        await using var db = OpenDatabase(host.DataDir);
        await db.ExecuteAsync("""
            CREATE TRIGGER reject_web_close BEFORE UPDATE OF closed_at_ms ON tracks
            WHEN NEW.origin_track_id IS NOT NULL AND NEW.closed_at_ms IS NOT OLD.closed_at_ms
            BEGIN SELECT RAISE(ABORT, 'injected web close failure'); END;
            """);
        using var webClose = await host.AuthenticatedClient.PatchAsJsonAsync(
            $"/api/v1/tracks/{child.Id}", new { closed = true }, ct);
        Assert.False(webClose.IsSuccessStatusCode);
        await db.ExecuteAsync("DROP TRIGGER reject_web_close");

        var closed = await CallAsync<TrackDto>(host, caller.Token, KernelMcpToolNames.TrackClose, new { trackId = child.Id }, ct);
        var store = host.Services.GetRequiredService<ITrackStore>();
        Assert.NotNull(closed.ClosedAtMs);
        Assert.Equal(closed.ClosedAtMs, (await store.GetTrackAsync(child.Id, ct))!.ClosedAtMs);
        Assert.Equal(parent.Report.DocRev + 1, (await store.LoadTrackAggregateAsync(parent.Track.Id, ct))!.Report.DocRev);
    }

    [Fact]
    public async Task ChildCloseRollsBackWhenParentReportWriteFails()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var parent = await CreateParentAsync(host, kernel, ct);
        var child = await SpawnChildAsync(kernel, parent, "retry", ct);
        var caller = await kernel.OpenMcpCallerAsync(parent.Track.LeadSessionId!, ct);
        await using var db = OpenDatabase(host.DataDir);
        await db.ExecuteAsync("""
            CREATE TRIGGER reject_close_report BEFORE UPDATE ON reports
            BEGIN SELECT RAISE(ABORT, 'injected parent report failure'); END;
            """);
        var target = new { trackId = child.Id };
        var store = host.Services.GetRequiredService<ITrackStore>();
        var eventTip = await store.GetEventTipIdAsync(ct);
        var (text, error) = await CallToolAsync(host, "/mcp/kernel", caller.Token, KernelMcpToolNames.TrackClose, target, ct);
        Assert.True(error, text);
        Assert.Null((await store.GetTrackAsync(child.Id, ct))!.ClosedAtMs);
        Assert.Null((await kernel.GetTrackAggregateAsync(child.Id, ct)).Track.ClosedAtMs);
        Assert.Equal(parent.Report.DocRev, (await kernel.GetTrackAggregateAsync(parent.Track.Id, ct)).Report.DocRev);
        Assert.Equal(parent.Report.DocRev, await db.ExecuteScalarAsync<int>(
            "SELECT doc_rev FROM reports WHERE track_id = @Id", new { parent.Track.Id }));
        Assert.DoesNotContain(await store.ListEventsSinceAsync(eventTip, ct: ct), evt =>
            (evt.TrackId == parent.Track.Id && evt.Kind == KernelEventKinds.ReportUpdated) ||
            (evt.TrackId == child.Id && evt.Kind == KernelEventKinds.TrackUpdated &&
                evt.Payload.TryGetProperty("closedAtMs", out var time) && time.ValueKind == JsonValueKind.Number));

        await db.ExecuteAsync("DROP TRIGGER reject_close_report");
        var closed = await CallAsync<TrackDto>(host, caller.Token, KernelMcpToolNames.TrackClose, target, ct);
        Assert.NotNull(closed.ClosedAtMs);
        Assert.Equal(parent.Report.DocRev + 1, (await kernel.GetTrackAggregateAsync(parent.Track.Id, ct)).Report.DocRev);
    }

    private static async Task<TrackDto> SpawnChildAsync(IPergaKernel kernel, TrackAggregateSnapshot parent, string key, CancellationToken ct)
    {
        var child = await ((IFlowTrackSpawner)kernel).SpawnAsync(parent.Track, Assert.Single(parent.Sessions),
            key, 1, new("track", Title: $"{key} [archive]", Prompt: Prompt), ct);
        await kernel.WaitForTrackIdleAsync(child.Id, ct);
        return child;
    }

    [Fact]
    public async Task FirstInputFailureRollsBackTrackAndCreationReceipt()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var parent = await CreateParentAsync(host, kernel, ct);
        var spawner = (IFlowTrackSpawner)kernel;
        await using var db = OpenDatabase(host.DataDir);
        await db.ExecuteAsync("""
            CREATE TRIGGER reject_flow_first_input BEFORE INSERT ON session_messages
            WHEN NEW.request_key GLOB 'flow_track_prompt:*'
            BEGIN SELECT RAISE(ABORT, 'injected initial prompt failure'); END;
            """);

        var action = new FlowDoSpecDto("track", Prompt: Prompt);
        var failure = await Assert.ThrowsAsync<SqliteException>(() =>
            spawner.SpawnAsync(parent.Track, Assert.Single(parent.Sessions), "research", 1, action, ct));
        Assert.Contains("injected initial prompt failure", failure.Message);
        Assert.Equal(parent.Track.Id, Assert.Single(await kernel.ListTracksAsync(ct: ct)).Id);
        Assert.Equal(0, await db.ExecuteScalarAsync<int>(
            "SELECT COUNT(*) FROM creation_receipts WHERE operation = 'flow_track'"));
        Assert.Equal(1, await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM agent_sessions"));
    }

    [Fact]
    public async Task BootDispatchesTheOriginalAtomicFirstInputExactlyOnce()
    {
        var directory = Directory.CreateTempSubdirectory("perga-flow-track-recovery-");
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var ct = timeout.Token;
        try
        {
            TrackAggregateSnapshot parent;
            TrackDto child;
            PersistedSessionInput input;
            const string taskId = "research";
            var action = new FlowDoSpecDto("track", Prompt: Prompt);
            string inputKey;
            await using (var host = new PergaHostTestCluster(directory.FullName))
            {
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var store = host.Services.GetRequiredService<ITrackStore>();
                parent = await CreateParentAsync(host, kernel, ct);

                // Hold provider dispatch so shutdown leaves the real creation transaction committed
                // with its first input still unclaimed, while letting non-repeatable workspace
                // preparation finish before disposing the first host.
                kernel.DispatchAdmission.SetDraining(true);
                var parentLead = Assert.Single(parent.Sessions);
                child = await ((IFlowTrackSpawner)kernel).SpawnAsync(parent.Track, parentLead,
                    taskId, 1, action, ct);
                await kernel.Actors.GetOrActivate(child.Id).EnsureMountedAsync(ct);
                var runKey = $"{parent.Track.Id}:{taskId}:r1";
                var creationKey = $"flow_track:{runKey}";
                inputKey = $"flow_track_prompt:{runKey}";
                var message = Assert.IsType<SessionMessage>(
                    await store.SessionMessages!.FindAsync(child.LeadSessionId!, parentLead.Id, inputKey, ct));
                input = Assert.IsType<PersistedSessionInput>(
                    await store.SessionInputs.FindByIdAsync(child.LeadSessionId!, message.Id, ct));
                Assert.Equal(("accepted", "queued", Prompt), (input.Receipt.DeliveryState, input.Receipt.TurnStatus, input.Content));
                Assert.Empty(host.AgentRuntime.ExecutedTurns);
                await using var db = OpenDatabase(directory.FullName);
                Assert.Equal((child.Id, input.Receipt.InputId), await db.QuerySingleAsync<(string, string)>(
                    "SELECT resource_id, first_input_id FROM creation_receipts WHERE request_key = @creationKey",
                    new { creationKey }));
            }

            await using var reopened = new PergaHostTestCluster(directory.FullName);
            var restarted = reopened.Services.GetRequiredService<IPergaKernel>();
            var reopenedStore = reopened.Services.GetRequiredService<ITrackStore>();
            await restarted.WaitForTrackIdleAsync(child.Id, ct);

            var execution = Assert.Single(reopened.AgentRuntime.ExecutedTurns);
            Assert.Equal(input.Receipt.TurnId, execution.Input.CorrelationId);
            Assert.StartsWith("[Peer message from Track", execution.Input.Prompt.WithoutReportState());
            Assert.Contains(parent.Track.LeadSessionId!, execution.Input.Prompt);
            Assert.EndsWith("\n\n" + Prompt, execution.Input.Prompt);
            var replay = await ((IFlowTrackSpawner)restarted).SpawnAsync(parent.Track, Assert.Single(parent.Sessions),
                taskId, 1, action, ct);
            Assert.Equal(child.Id, replay.Id);
            await restarted.WaitForTrackIdleAsync(child.Id, ct);

            var completed = Assert.IsType<PersistedSessionInput>(
                await reopenedStore.SessionInputs.FindByIdAsync(child.LeadSessionId!, input.Receipt.InputId, ct));
            Assert.Equal((input.Receipt.InputId, "completed"), (completed.Receipt.InputId, completed.Receipt.TurnStatus));
            Assert.Single(reopened.AgentRuntime.ExecutedTurns);
            Assert.Equal(child.Id, Assert.Single(await restarted.ListTracksAsync(ct: ct), candidate => candidate.OriginTrackId == parent.Track.Id).Id);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task FlowTrackUsesDirectByDefaultOnPlainDirectoryAndCopiesOnlyWhenRequested()
    {
        await using var host = new PergaHostTestCluster(configureHostOptions: options => options.DefaultWorkspaceDriver = VcsWorkspaceDriver.Id);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        kernel.Templates.RegisterTemplate(
            """
            export default defineTemplate({
              id: "copy-plain",
              title: "Copy plain",
              workspace: { driver: "vcs-workspace" }
            });
            """);

        var parent = await CreateParentAsync(host, kernel, ct);
        var source = parent.Track.Cwd;
        await File.WriteAllTextAsync(Path.Combine(source, "baseline.txt"), "source file", ct);
        var explicitPlainDir = Directory.CreateDirectory(Path.Combine(host.DataDir, "explicit-plain")).FullName;
        await File.WriteAllTextAsync(Path.Combine(explicitPlainDir, "explicit.txt"), "explicit plain", ct);

        var commit = await kernel.CommitTrackFlowAsync(parent.Track.Id, false, 0, new InteropPrincipal.Human(), ct, content: $$$"""
            {"rev":0,"nodes":[
                {"id":"inherited-default","do":{"kind":"track","prompt":"Use inherited plain directory directly"}},
                {"id":"explicit-cwd-default","do":{"kind":"track","prompt":"Use explicit plain directory directly","cwd":{{{JsonSerializer.Serialize(explicitPlainDir)}}}}},
                {"id":"explicit-copy","do":{"kind":"track","prompt":"Copy when explicitly requested","workspaceDriver":"vcs-workspace"}},
                {"id":"template-copy","do":{"kind":"track","prompt":"Copy when template requests vcs-workspace","template":"copy-plain"}}
            ]}
            """);
        Assert.True(commit.Ok, string.Join(Environment.NewLine, commit.Diagnostics));
        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        var archived = (await kernel.GetTrackFlowAsync(parent.Track.Id, ct)).Projection.Archived;

        var inheritedDefault = await ReadChildAsync("inherited-default");
        Assert.Equal((DirectWorkspaceDriver.Id, source), (inheritedDefault.WorkspaceDriver, inheritedDefault.Cwd));

        var explicitCwdDefault = await ReadChildAsync("explicit-cwd-default");
        Assert.Equal((DirectWorkspaceDriver.Id, explicitPlainDir), (explicitCwdDefault.WorkspaceDriver, explicitCwdDefault.Cwd));

        var explicitCopy = await ReadChildAsync("explicit-copy");
        Assert.Equal(VcsWorkspaceDriver.Id, explicitCopy.WorkspaceDriver);
        Assert.NotEqual(source, explicitCopy.Cwd);
        Assert.Equal("source file", await File.ReadAllTextAsync(Path.Combine(explicitCopy.Cwd, "baseline.txt"), ct));

        var templateCopy = await ReadChildAsync("template-copy");
        Assert.Equal(VcsWorkspaceDriver.Id, templateCopy.WorkspaceDriver);
        Assert.NotEqual(source, templateCopy.Cwd);
        Assert.Equal("source file", await File.ReadAllTextAsync(Path.Combine(templateCopy.Cwd, "baseline.txt"), ct));

        var blankDriverChild = await ((IFlowTrackSpawner)kernel).SpawnAsync(parent.Track, Assert.Single(parent.Sessions),
            "blank-driver", 1, new("track", Prompt: "Use direct default on blank driver", WorkspaceDriver: "   "), ct);
        await kernel.WaitForTrackIdleAsync(blankDriverChild.Id, ct);
        var blankDriver = (await kernel.GetTrackAggregateAsync(blankDriverChild.Id, ct)).Track;
        Assert.Equal((DirectWorkspaceDriver.Id, source), (blankDriver.WorkspaceDriver, blankDriver.Cwd));

        async Task<TrackDto> ReadChildAsync(string nodeId)
        {
            var node = Assert.Single(archived, candidate => candidate.Id == nodeId);
            Assert.Equal("ok", node.Outcome);
            await kernel.WaitForTrackIdleAsync(node.ChildTrackId!, ct);
            return (await kernel.GetTrackAggregateAsync(node.ChildTrackId!, ct)).Track;
        }
    }

    [Fact]
    public async Task FlowTrackUsesIsolatedGitWorktreeByDefaultAndPreservesExplicitDirect()
    {
        await using var host = new PergaHostTestCluster(configureHostOptions: options => options.DefaultWorkspaceDriver = DirectWorkspaceDriver.Id);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();

        var repo = Directory.CreateDirectory(Path.Combine(host.DataDir, "git-source")).FullName;
        await File.WriteAllTextAsync(Path.Combine(repo, "baseline.txt"), "repo file", ct);
        await InitGitRepositoryAsync(repo, ct);

        var area = await kernel.CreateAreaAsync(new("Git flow source", DefaultCwd: repo), ct);
        var parent = await kernel.CreateTrackAsync(new(area.Id), ct);
        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        var parentAggregate = await kernel.GetTrackAggregateAsync(parent.Track.Id, ct);

        var commit = await kernel.CommitTrackFlowAsync(parent.Track.Id, false, 0, new InteropPrincipal.Human(), ct, content: """
            {"rev":0,"nodes":[
                {"id":"isolated","do":{"kind":"track","prompt":"Use an isolated git worktree"}},
                {"id":"direct","do":{"kind":"track","prompt":"Use the source folder directly","workspaceDriver":"direct"}}
            ]}
            """);
        Assert.True(commit.Ok, string.Join(Environment.NewLine, commit.Diagnostics));
        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        var archived = (await kernel.GetTrackFlowAsync(parent.Track.Id, ct)).Projection.Archived;

        var isolated = await ReadChildAsync("isolated");
        Assert.Equal(VcsWorkspaceDriver.Id, isolated.WorkspaceDriver);
        Assert.NotEqual(repo, isolated.Cwd);
        Assert.Equal("GitWorktree", isolated.WorkspaceSpec.GetProperty("metadata").GetProperty("Kind").GetString());
        Assert.Equal("repo file", await File.ReadAllTextAsync(Path.Combine(isolated.Cwd, "baseline.txt"), ct));

        var direct = await ReadChildAsync("direct");
        Assert.Equal((DirectWorkspaceDriver.Id, repo), (direct.WorkspaceDriver, direct.Cwd));

        var blankDriverChild = await ((IFlowTrackSpawner)kernel).SpawnAsync(parentAggregate.Track, Assert.Single(parentAggregate.Sessions),
            "blank-driver", 1, new("track", Prompt: "Use isolated git worktree on blank driver", WorkspaceDriver: "   "), ct);
        await kernel.WaitForTrackIdleAsync(blankDriverChild.Id, ct);
        var blankDriver = (await kernel.GetTrackAggregateAsync(blankDriverChild.Id, ct)).Track;
        Assert.Equal(VcsWorkspaceDriver.Id, blankDriver.WorkspaceDriver);
        Assert.NotEqual(repo, blankDriver.Cwd);
        Assert.Equal("GitWorktree", blankDriver.WorkspaceSpec.GetProperty("metadata").GetProperty("Kind").GetString());

        async Task<TrackDto> ReadChildAsync(string nodeId)
        {
            var node = Assert.Single(archived, candidate => candidate.Id == nodeId);
            Assert.Equal("ok", node.Outcome);
            await kernel.WaitForTrackIdleAsync(node.ChildTrackId!, ct);
            return (await kernel.GetTrackAggregateAsync(node.ChildTrackId!, ct)).Track;
        }
    }

    [Fact]
    public async Task DeletingParentClearsTheHydratedChildAndPublishesItsUpdatedTrack()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var store = host.Services.GetRequiredService<ITrackStore>();
        var parent = await CreateParentAsync(host, kernel, ct);
        var child = await ((IFlowTrackSpawner)kernel).SpawnAsync(parent.Track, Assert.Single(parent.Sessions),
            "research", 1, new("track", Prompt: Prompt), ct);
        await kernel.WaitForTrackIdleAsync(child.Id, ct);

        var childActor = kernel.Actors.GetOrActivate(child.Id);
        Assert.Equal(parent.Track.Id, (await childActor.GetAggregateSnapshotAsync(ct)).Track.OriginTrackId);
        var cursor = await store.GetEventTipIdAsync(ct);
        using var socket = await host.ConnectEventsWebSocketAsync($"?since={cursor}&trackId={child.Id}", ct);
        using var ready = await PergaHostTestCluster.ReceiveTextJsonFrameAsync(socket, ct);
        Assert.Equal("_replay_complete", ready.RootElement.GetProperty("kind").GetString());

        await kernel.DeleteTrackAsync(parent.Track.Id, ct);

        Assert.Null((await store.GetTrackAsync(child.Id, ct))!.OriginTrackId);
        Assert.Same(childActor, kernel.Actors.GetOrActivate(child.Id));
        Assert.Null((await childActor.GetAggregateSnapshotAsync(ct)).Track.OriginTrackId);
        using var frame = await PergaHostTestCluster.ReceiveTextJsonFrameAsync(socket, ct);
        Assert.Equal(KernelEventKinds.TrackUpdated, frame.RootElement.GetProperty("kind").GetString());
        var updated = frame.RootElement.GetProperty("payload").Deserialize<TrackDto>(PergaJsonDefaults.ApiOptions)!;
        Assert.Equal(child.Id, updated.Id);
        Assert.Null(updated.OriginTrackId);
    }

    [Fact]
    public async Task FlowTrackFirstInputUsesNonOwnerAuthorAndSkipsOwnerMemoryExpansion()
    {
        await using var host = new PergaHostTestCluster();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var store = host.Services.GetRequiredService<ITrackStore>();
        var parent = await CreateParentAsync(host, kernel, ct);
        var parentLead = Assert.Single(parent.Sessions);

        var child = await ((IFlowTrackSpawner)kernel).SpawnAsync(parent.Track, parentLead,
            "memory-check", 1, new("track", Prompt: "Check @memory:area/release-notes before planning"), ct);
        await kernel.WaitForTrackIdleAsync(child.Id, ct);

        var message = await store.SessionMessages!.FindAsync(child.LeadSessionId!, parentLead.Id,
            $"flow_track_prompt:{parent.Track.Id}:memory-check:r1", ct);
        Assert.NotNull(message);
        var input = await store.SessionInputs.FindByIdAsync(child.LeadSessionId!, message!.Id, ct);
        Assert.NotNull(input);
        Assert.Null(input!.OwnerContent);
        var delivered = Assert.Single(host.AgentRuntime.ExecutedTurns);
        Assert.StartsWith("[Peer message from Track", delivered.Input.Prompt.WithoutReportState());
        Assert.EndsWith("\n\nCheck @memory:area/release-notes before planning", delivered.Input.Prompt);
    }

    private static async Task<TrackAggregateSnapshot> CreateParentAsync(PergaHostTestCluster host, IPergaKernel kernel, CancellationToken ct)
    {
        var source = Directory.CreateDirectory(Path.Combine(host.DataDir, "source")).FullName;
        var area = await kernel.CreateAreaAsync(new("Flow source", DefaultCwd: source), ct);
        var parent = await kernel.CreateTrackAsync(new(area.Id), ct);
        await kernel.WaitForTrackIdleAsync(parent.Track.Id, ct);
        return await kernel.GetTrackAggregateAsync(parent.Track.Id, ct);
    }

    private static async Task InitGitRepositoryAsync(string directory, CancellationToken ct)
    {
        await RunGitAsync(directory, ["init", "-q"], ct);
        await RunGitAsync(directory, ["add", "."], ct);
        await RunGitAsync(directory, ["-c", "user.name=Perga Test", "-c", "user.email=test@perga.local", "commit", "-q", "-m", "initial"], ct);
    }

    private static async Task RunGitAsync(string directory, IReadOnlyList<string> args, CancellationToken ct)
    {
        var startInfo = new ProcessStartInfo("git")
        {
            WorkingDirectory = directory,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        foreach (var arg in args)
            startInfo.ArgumentList.Add(arg);
        using var process = Process.Start(startInfo)
            ?? throw new InvalidOperationException("Failed to start git.");
        var stdoutTask = process.StandardOutput.ReadToEndAsync(ct);
        var stderrTask = process.StandardError.ReadToEndAsync(ct);
        await process.WaitForExitAsync(ct);
        var stdout = await stdoutTask;
        var stderr = await stderrTask;
        Assert.True(process.ExitCode == 0, $"git {string.Join(' ', args)} failed ({process.ExitCode}): {stderr}{stdout}");
    }

    private static SqliteConnection OpenDatabase(string directory) =>
        new($"Data Source={Path.Combine(directory, "perga.db")};Pooling=False");

    private static async Task<T> CallAsync<T>(PergaHostTestCluster host, string token, string tool, object args, CancellationToken ct)
    {
        var (result, error) = await CallToolAsync(host, "/mcp/kernel", token, tool, args, ct);
        Assert.False(error, result);
        return JsonSerializer.Deserialize<T>(result, PergaJsonDefaults.ApiOptions)!;
    }

}

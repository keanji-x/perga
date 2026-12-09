using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Perga.Contracts;
using Perga.Host.IntegrationTests.Fixtures;
using Perga.Host.Lifecycle;
using Perga.Host.Serialization;
using Perga.Kernel;
using Perga.Kernel.Flow;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.ReportDoc;
using Perga.Storage.Sqlite;

namespace Perga.Host.IntegrationTests;

public sealed class TrackFlowIntegrationTests
{
    [Fact]
    public async Task BootRecoversRevisionZeroWatchWithRemainingInitialDelay()
    {
        var directory = Directory.CreateTempSubdirectory("perga-flow-watch-recovery-");
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = deadline.Token;
        try
        {
            string trackId;
            string emptyTrackId;
            long startedAtMs;
            await using (var host = NewHost(directory.FullName))
            {
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                kernel.Templates.RegisterTemplate("""
                    export default defineTemplate({
                      id: 'watch-recovery', title: 'Watch recovery',
                      setup() {
                        return {flow:[{id:'watch', do:{kind:'watch', cmd:'true', initialDelay:'10s'}}]};
                      }
                    });
                    """);
                var area = await kernel.CreateAreaAsync(new("Flow area", DefaultCwd: host.DataDir), ct);
                var track = (await kernel.CreateTrackAsync(new(area.Id, TemplateId: "watch-recovery"), ct)).Track;
                trackId = track.Id;
                var emptyTrack = (await kernel.CreateTrackAsync(new(area.Id, Title: "Empty canonical flow"), ct)).Track;
                emptyTrackId = emptyTrack.Id;
                var store = host.Services.GetRequiredService<ITrackStore>();
                TaskDto waiting;
                do
                {
                    waiting = await ReadWatchAsync(store, trackId, ct);
                    if (waiting.Status != TaskRunStatus.Running) await Task.Delay(20, ct);
                } while (waiting.Status != TaskRunStatus.Running);
                startedAtMs = waiting.Meta!.Value.GetProperty("watchProgress").GetProperty("startedAtMs").GetInt64();
                Assert.Equal("10s", waiting.Context!.Value.GetProperty("initialDelay").GetString());

                // Seed the revision-zero storage shape after the live actors finish setup and stop.
                await kernel.Actors.GetOrActivate(emptyTrackId).EnsureMountedAsync(ct);
                await kernel.Actors.RemoveAndDisposeAsync(trackId);
                await kernel.Actors.RemoveAndDisposeAsync(emptyTrackId);
                var corruptTrack = (await kernel.CreateTrackAsync(new(area.Id, Title: "Corrupt persisted flow"), ct)).Track;
                await kernel.Actors.GetOrActivate(corruptTrack.Id).EnsureMountedAsync(ct);
                await kernel.Actors.RemoveAndDisposeAsync(corruptTrack.Id);
                var spec = TrackFlowParser.Parse(track.FlowSpecJson!).Spec! with { Rev = 0 };
                await store.CommitTrackFlowAsync(track with
                {
                    FlowRev = 0,
                    FlowSpecJson = TrackFlowSerializer.SerializeCanonical(spec)
                }, track.FlowRev, [], [], [], [], ct);
                await store.CommitTrackFlowAsync(emptyTrack with
                {
                    FlowRev = 0,
                    FlowSpecJson = TrackFlowSerializer.SerializeCanonical(new FlowSpecDto(0, [], FlowConstants.SchemaPointer))
                }, emptyTrack.FlowRev, [], [], [], [], ct);
                await store.CommitTrackFlowAsync(corruptTrack with
                {
                    FlowRev = 2,
                    FlowSpecJson = "{\"rev\":1,\"nodes\":[]}"
                }, corruptTrack.FlowRev, [], [], [], [], ct);
            }

            var clock = new AdvanceableTimeProvider(DateTimeOffset.FromUnixTimeMilliseconds(startedAtMs + 9_000));
            await using var reopened = NewHost(directory.FullName, services => services.AddSingleton<TimeProvider>(clock));
            var reopenedKernel = reopened.Services.GetRequiredService<IPergaKernel>();
            Assert.True(reopenedKernel.Actors.IsTrackActiveInMemory(trackId));
            Assert.False(reopenedKernel.Actors.IsTrackActiveInMemory(emptyTrackId));
            var reopenedStore = reopened.Services.GetRequiredService<ITrackStore>();
            var recovered = await ReadWatchAsync(reopenedStore, trackId, ct);
            Assert.Equal(TaskRunStatus.Running, recovered.Status);
            Assert.Equal(startedAtMs, recovered.StartedAtMs);
            clock.Advance(TimeSpan.FromSeconds(1));

            // Read storage directly so only boot recovery can start the probe.
            TaskDto settled;
            do
            {
                settled = await ReadWatchAsync(reopenedStore, trackId, ct);
                if (settled.Status != TaskRunStatus.Done) await Task.Delay(20, ct);
            } while (settled.Status != TaskRunStatus.Done);
            Assert.Equal(FlowOutcome.Ok, settled.Outcome);
            Assert.Equal(startedAtMs + 10_000,
                settled.Meta!.Value.GetProperty("watchProgress").GetProperty("lastCheckedAtMs").GetInt64());
            Assert.Equal(0, (await reopenedStore.GetTrackAsync(trackId, ct))!.FlowRev);
        }
        finally
        {
            directory.Delete(recursive: true);
        }

        static async Task<TaskDto> ReadWatchAsync(ITrackStore store, string trackId, CancellationToken ct) =>
            Assert.Single((await store.LoadTrackAggregateAsync(trackId, ct))!.Tasks, task => task.TaskKey == "watch");
    }

    [Fact]
    public async Task FlowControlProbesThroughHttpAndResumesThroughLeadMcp()
    {
        await using var host = new PergaHostTestCluster();
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = deadline.Token;
        var (trackId, leadId) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var leadToken = (await kernel.OpenMcpCallerAsync(leadId, ct)).Token;
        await FlowFixture.AddAsync(kernel, trackId,
            new FlowNodeSpecDto("waiting", new("watch", Cmd: "exit 75", Interval: "10m")));
        var waiting = await WaitForNodeAsync("waiting", n => n.WatchProgress?.LastCheckedAtMs is not null);
        var before = await kernel.GetTrackFlowAsync(trackId, ct);
        var file = await File.ReadAllTextAsync(before.FilePath!, ct);

        var path = $"/api/v1/tracks/{trackId}/flow/nodes/waiting/control";
        using var invalid = await host.AuthenticatedClient.PostAsJsonAsync(path, new { action = "Probe" }, ct);
        Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
        using var extra = await host.AuthenticatedClient.PostAsJsonAsync(path, new { action = "probe", force = true }, ct);
        Assert.Equal(HttpStatusCode.BadRequest, extra.StatusCode);
        host.TimeProvider.Advance(TimeSpan.FromSeconds(1));
        using var response = await host.AuthenticatedClient.PostAsJsonAsync(path, new { action = "probe" }, ct);
        response.EnsureSuccessStatusCode();
        var http = await response.Content.ReadFromJsonAsync<FlowNodeControlResultDto>(PergaJsonDefaults.ApiOptions, ct);
        Assert.NotNull(http);
        Assert.Equal(("waiting", "probe"), (http.NodeId, http.Action));
        Assert.Contains(http.Effect, new[] { "probing_now", "queued_reprobe" });
        Assert.Equal(waiting.WatchProgress!.TimeoutAtMs, http.Node.WatchProgress?.TimeoutAtMs);
        await WaitForNodeAsync("waiting", n => n.WatchProgress?.LastCheckedAtMs > waiting.WatchProgress.LastCheckedAtMs);
        Assert.Equal(before.FlowRev, (await kernel.GetTrackFlowAsync(trackId, ct)).FlowRev);
        Assert.Equal(file, await File.ReadAllTextAsync(before.FilePath!, ct));

        await FlowFixture.AddAsync(kernel, trackId,
            new FlowNodeSpecDto("paused", new("watch", Cmd: "exit 1", Repeat: true, Interval: "10m")));
        var paused = await WaitForNodeAsync("paused", n => n.Outcome == "attention");
        var beforeResume = await kernel.GetTrackFlowAsync(trackId, ct);
        var resumeFile = await File.ReadAllTextAsync(beforeResume.FilePath!, ct);
        var tools = await McpKernelAndVcsIntegrationTests.ListToolNamesAsync(host, "/mcp/kernel", leadToken, ct);
        Assert.Contains(KernelMcpToolNames.FlowControl, tools);
        var (text, isError) = await McpKernelAndVcsIntegrationTests.CallToolAsync(
            host, "/mcp/kernel", leadToken, KernelMcpToolNames.FlowControl, new { nodeId = "paused", action = "probe" }, ct);
        Assert.False(isError, text);
        var mcp = JsonSerializer.Deserialize<FlowNodeControlResultDto>(text, PergaJsonDefaults.ApiOptions);
        Assert.NotNull(mcp);
        Assert.Equal(("paused", "probe", "resumed"), (mcp.NodeId, mcp.Action, mcp.Effect));
        await WaitForNodeAsync("paused", n => n.Outcome == "attention" && n.RunCount == paused.RunCount + 1);

        Assert.Equal(beforeResume.FlowRev, (await kernel.GetTrackFlowAsync(trackId, ct)).FlowRev);
        Assert.Equal(resumeFile, await File.ReadAllTextAsync(beforeResume.FilePath!, ct));
        var worker = await FlowFixture.StartWorkerAsync(kernel, trackId, "worker", "Review progress", ct);
        while (kernel.McpSessionBridge.GetTokenForSession(worker.Session.Id) is null)
            await Task.Delay(20, ct);
        var workerToken = kernel.RuntimeCaller(worker.Session.Id).Token;
        var (denial, denied) = await McpKernelAndVcsIntegrationTests.CallToolAsync(host, "/mcp/kernel", workerToken,
            KernelMcpToolNames.FlowControl, new { nodeId = "paused", action = "probe" }, ct);
        Assert.True(denied);
        using var error = JsonDocument.Parse(denial);
        Assert.Equal("forbidden", error.RootElement.GetProperty("code").GetString());

        async Task<FlowNodeProjectionDto> WaitForNodeAsync(string id, Func<FlowNodeProjectionDto, bool> predicate)
        {
            while (true)
            {
                var node = (await kernel.GetTrackFlowAsync(trackId, ct)).Projection.Nodes.Single(n => n.Id == id);
                if (predicate(node)) return node;
                await Task.Delay(20, ct);
            }
        }
    }

    [Fact]
    public async Task FlowEndpointsAndViews_WorkOnTemplateLessTrack_AndPersistAcrossHostRestart()
    {
        var tempDir = Directory.CreateTempSubdirectory("perga-flow-it-");
        try
        {
            string trackId;
            string flowFilePath;

            await using (var host = NewHost(tempDir.FullName))
            {
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var area = await kernel.CreateAreaAsync(new("Flow Area", DefaultCwd: host.DataDir));
                var created = await kernel.CreateTrackAsync(new(area.Id, Title: "Flow Track"));
                trackId = created.Track.Id;
                await kernel.Actors.GetOrActivate(trackId).EnsureMountedAsync();

                // 1. GET /views works even without an active template and returns flowRev=0 + flow projection
                var views0 = await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>($"/api/v1/tracks/{trackId}/views");
                Assert.Equal(0, views0.GetProperty("flowRev").GetInt64());
                Assert.Equal(0, views0.GetProperty("flow").GetProperty("rev").GetInt64());
                Assert.Equal(0, views0.GetProperty("flow").GetProperty("nodes").GetArrayLength());

                // 2. GET /flow materializes flow.json and returns its path
                var flow0 = await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>($"/api/v1/tracks/{trackId}/flow");
                Assert.Equal(0, flow0.GetProperty("flowRev").GetInt64());
                flowFilePath = flow0.GetProperty("filePath").GetString()!;
                Assert.True(File.Exists(flowFilePath));

                // 3. Edit flow.json with a cron rule + downstream node and dryRun commit via HTTP
                await File.WriteAllTextAsync(flowFilePath, """
                    {
                      "rev": 0,
                      "nodes": [
                        {
                          "id": "hourly-check",
                          "title": "Hourly Check",
                          "when": { "cron": "0 * * * *", "tz": "UTC" },
                            "do": { "kind": "run", "cmd": "echo ok", "timeout": "15m" }
                        },
                        {
                          "id": "triage",
                          "title": "Triage Failure",
                          "when": { "after": ["hourly-check"], "on": "attention" },
                            "do": { "kind": "watch", "cmd": "echo triage", "timeout": "24h", "probeTimeout": "2m" }
                        }
                      ]
                    }
                    """);

                using var dryResp = await host.AuthenticatedClient.PostAsJsonAsync($"/api/v1/tracks/{trackId}/flow/commit",
                    new { dryRun = true, expectedFlowRev = 0 });
                dryResp.EnsureSuccessStatusCode();
                var dryBody = await dryResp.Content.ReadFromJsonAsync<JsonElement>();
                Assert.True(dryBody.GetProperty("ok").GetBoolean());
                Assert.True(dryBody.GetProperty("dryRun").GetBoolean());
                Assert.Equal(0, dryBody.GetProperty("flowRev").GetInt64());
                Assert.Equal(2, dryBody.GetProperty("plan").GetProperty("added").GetArrayLength());

                // 4. Real commit via HTTP advances flowRev to 1
                using var commitResp = await host.AuthenticatedClient.PostAsJsonAsync($"/api/v1/tracks/{trackId}/flow/commit",
                    new { dryRun = false, expectedFlowRev = 0 });
                commitResp.EnsureSuccessStatusCode();
                var commitBody = await commitResp.Content.ReadFromJsonAsync<JsonElement>();
                Assert.True(commitBody.GetProperty("ok").GetBoolean());
                Assert.Equal(1, commitBody.GetProperty("flowRev").GetInt64());
                var projected = commitBody.GetProperty("flow").GetProperty("nodes").EnumerateArray().ToArray();
                Assert.Equal(2, projected.Length);
                var run = Assert.Single(projected, node => node.GetProperty("id").GetString() == "hourly-check");
                Assert.Equal("15m", run.GetProperty("timeout").GetString());
                Assert.False(run.TryGetProperty("probeTimeout", out _));
                var watch = Assert.Single(projected, node => node.GetProperty("id").GetString() == "triage");
                Assert.Equal("24h", watch.GetProperty("timeout").GetString());
                Assert.Equal("2m", watch.GetProperty("probeTimeout").GetString());

                var (persisted, errors) = TrackFlowParser.Parse(await File.ReadAllTextAsync(flowFilePath));
                Assert.Empty(errors);
                Assert.Equal("15m", Assert.Single(persisted!.Nodes, node => node.Id == "hourly-check").Do.Timeout);
                Assert.Equal("2m", Assert.Single(persisted.Nodes, node => node.Id == "triage").Do.ProbeTimeout);

                // 5. Stale expectedFlowRev -> 409 Conflict
                using var staleResp = await host.AuthenticatedClient.PostAsJsonAsync($"/api/v1/tracks/{trackId}/flow/commit",
                    new { dryRun = false, expectedFlowRev = 0 });
                Assert.Equal(HttpStatusCode.Conflict, staleResp.StatusCode);

                // 6. Cancel cron node explicitly via flow.json canceled=true + POST /flow/commit
                await File.WriteAllTextAsync(flowFilePath, """
                    {
                      "rev": 1,
                      "nodes": [
                        {
                          "id": "hourly-check",
                          "title": "Hourly Check",
                          "when": { "cron": "0 * * * *", "tz": "UTC" },
                            "do": { "kind": "run", "cmd": "echo ok", "timeout": "15m" },
                          "canceled": true
                        },
                        {
                          "id": "triage",
                          "title": "Triage Failure",
                          "when": { "after": ["hourly-check"], "on": "attention" },
                            "do": { "kind": "watch", "cmd": "echo triage", "timeout": "24h", "probeTimeout": "2m" }
                        }
                      ]
                    }
                    """);
                using var cancelResp = await host.AuthenticatedClient.PostAsJsonAsync($"/api/v1/tracks/{trackId}/flow/commit",
                    new { dryRun = false });
                cancelResp.EnsureSuccessStatusCode();
                var cancelBody = await cancelResp.Content.ReadFromJsonAsync<JsonElement>();
                Assert.True(cancelBody.GetProperty("ok").GetBoolean());
                Assert.Equal(2, cancelBody.GetProperty("flowRev").GetInt64());
                Assert.Equal("hourly-check", cancelBody.GetProperty("plan").GetProperty("canceled")[0].GetString());
                await kernel.WaitForTrackIdleAsync(trackId);
            }

            // Reopen SQLite after GC archives the canceled cron node and its unreachable branch.
            await using (var reopened = NewHost(tempDir.FullName))
            {
                var viewsAfterRestart = await reopened.AuthenticatedClient.GetFromJsonAsync<JsonElement>($"/api/v1/tracks/{trackId}/views");
                Assert.Equal(2, viewsAfterRestart.GetProperty("flowRev").GetInt64());
                var flow = viewsAfterRestart.GetProperty("flow");
                Assert.Equal(0, flow.GetProperty("nodes").GetArrayLength());
                var archived = flow.GetProperty("archived");
                Assert.Equal(2, archived.GetArrayLength());
                Assert.All(archived.EnumerateArray(), item => Assert.Equal("canceled", item.GetProperty("status").GetString()));
            }
        }
        finally
        {
            if (Directory.Exists(tempDir.FullName))
                Directory.Delete(tempDir.FullName, recursive: true);
        }
    }

    [Theory]
    [InlineData("ops")]
    [InlineData("content")]
    public async Task LazyPruningSurvivesSqliteReopen(string submission)
    {
        var directory = Directory.CreateTempSubdirectory("perga-flow-prune-");
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = deadline.Token;
        var human = new InteropPrincipal.Human();
        var due = new DateTimeOffset(2026, 11, 17, 12, 5, 0, TimeSpan.Zero);
        try
        {
            string trackId;
            string path;
            string committedFile;
            await using (var host = NewHost(directory.FullName))
            {
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var store = host.Services.GetRequiredService<ITrackStore>();
                kernel.Templates.RegisterTemplate("""
                    export default defineTemplate({
                      id: 'flow-history', title: 'Flow history',
                      compute: (_, kernel) => ({ history: kernel.flow })
                    });
                    """);
                var area = await kernel.CreateAreaAsync(new("Flow", DefaultCwd: host.DataDir), ct);
                var track = (await kernel.CreateTrackAsync(new(area.Id, TemplateId: "flow-history"), ct)).Track;
                trackId = track.Id;
                await kernel.Actors.GetOrActivate(trackId).EnsureMountedAsync(ct);
                var report = await kernel.ReadReportAsync(trackId, track.LeadSessionId, ct);
                using var widget = JsonDocument.Parse("""{"use":"builtin:list","from":"val:history"}""");
                await kernel.CommitReportAsync(trackId, track.LeadSessionId!, new ReportCommitRequest(
                    report.Anchor, [new BlockOp.UpsertBlockOp(null, ReportBlockKind.Widget, null, widget.RootElement)]), ct);

                var first = await kernel.CommitTrackFlowAsync(trackId, false, 0, human, ct, content: """
                    {"rev":0,"nodes":[{"id":"once","when":{"at":"2026-11-17T12:05:00Z"},"do":{"kind":"run","cmd":"true"}}]}
                    """);
                Assert.True(first.Ok, string.Join(Environment.NewLine, first.Diagnostics));
                path = first.Flow.FilePath!;
                committedFile = await File.ReadAllTextAsync(path, ct);
                var before = (await store.GetTrackAsync(trackId, ct))!;

                host.TimeProvider.SetUtcNow(due);
                Assert.Single(await kernel.FireDueTrackSchedulesAsync(due.ToUnixTimeMilliseconds(), ct));
                await kernel.WaitForTrackIdleAsync(trackId, ct);
                var after = (await store.GetTrackAsync(trackId, ct))!;
                Assert.Equal((before.FlowRev, before.FlowSpecJson, before.FlowFileSha256),
                    (after.FlowRev, after.FlowSpecJson, after.FlowFileSha256));
                Assert.Equal(committedFile, await File.ReadAllTextAsync(path, ct));
            }

            await using var reopened = NewHost(directory.FullName);
            var restarted = reopened.Services.GetRequiredService<IPergaKernel>();
            var reportSnapshot = await restarted.ReadReportSnapshotAsync(trackId, null, null, includeValues: true, ct);
            var view = reportSnapshot.Values!.Computed!.Value.GetProperty("history");
            Assert.Empty(view.GetProperty("nodes").EnumerateArray());
            Assert.Equal("once", Assert.Single(view.GetProperty("archived").EnumerateArray()).GetProperty("id").GetString());

            const string opsJson = """[{"op":"remove","id":"once"}]""";
            using var ops = JsonDocument.Parse(opsJson);
            var commit = await restarted.CommitTrackFlowAsync(trackId, false, 1, human, ct,
                content: submission == "content" ? committedFile : null,
                opsJson: submission == "ops" ? ops.RootElement : null);
            Assert.True(commit.Ok, string.Join(Environment.NewLine, commit.Diagnostics));
            Assert.Equal(2, commit.FlowRev);
            Assert.Empty(commit.Flow.Nodes);
            Assert.Equal("once", Assert.Single(commit.Flow.Archived).Id);
            var task = Assert.Single(await restarted.ListTasksAsync(trackId, ct));
            Assert.Equal((1, 1), (task.Generation, task.RunCount));
            using var prunedFile = JsonDocument.Parse(await File.ReadAllTextAsync(path, ct));
            Assert.Empty(prunedFile.RootElement.GetProperty("nodes").EnumerateArray());
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task DueFlowClocksSurviveRestartAndAnUnchangedCommitPreservesOccurrenceLimit()
    {
        var directory = Directory.CreateTempSubdirectory("perga-flow-clock-");
        try
        {
            string trackId;
            string flowPath;
            var due = new DateTimeOffset(2026, 11, 17, 12, 5, 0, TimeSpan.Zero);
            await using (var host = NewHost(directory.FullName))
            {
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var area = await kernel.CreateAreaAsync(new("Clocks", DefaultCwd: host.DataDir));
                trackId = (await kernel.CreateTrackAsync(new(area.Id, Title: "Clocks"))).Track.Id;
                await kernel.Actors.GetOrActivate(trackId).EnsureMountedAsync();
                flowPath = (await kernel.GetTrackFlowAsync(trackId)).FilePath!;
                await File.WriteAllTextAsync(flowPath, """
                    {"rev":0,"nodes":[
                      {"id":"once","when":{"at":"2026-11-17T12:05:00Z"},"do":{"kind":"run","cmd":"true"}},
                      {"id":"limited","when":{"cron":"5 * * * *","tz":"UTC","maxOccurrences":1},"do":{"kind":"run","cmd":"true"}}
                    ]}
                    """);
                Assert.True((await kernel.CommitTrackFlowAsync(trackId, false, 0, new InteropPrincipal.Human())).Ok);

                // Simulate a process ending after looking up due schedules but before an actor consumes them.
                var store = host.Services.GetRequiredService<ITrackScheduleStore>();
                var discovered = await store.ListDueFlowClocksAsync(due.ToUnixTimeMilliseconds(), default);
                Assert.Equal(2, discovered.Count);
                Assert.All(discovered, item => Assert.Equal(due.ToUnixTimeMilliseconds(), item.DueAtMs));
            }

            await using var reopened = NewHost(directory.FullName);
            reopened.TimeProvider.SetUtcNow(due);
            var restarted = reopened.Services.GetRequiredService<IPergaKernel>();
            Assert.Equal(2, (await restarted.FireDueTrackSchedulesAsync(due.ToUnixTimeMilliseconds())).Count);
            await restarted.WaitForTrackIdleAsync(trackId);
            var flow = await restarted.GetTrackFlowAsync(trackId);
            Assert.Equal("ok", Assert.Single(flow.Projection.Archived, node => node.Id == "once").Outcome);
            var limited = Assert.Single(flow.Projection.Nodes);
            Assert.Equal("limited", limited.Id);
            Assert.Equal(1, limited.RunCount);
            Assert.Equal(1, limited.FiredCount);
            Assert.Null(limited.NextFireAtMs);

            Assert.True((await restarted.CommitTrackFlowAsync(trackId, false, flow.FlowRev, new InteropPrincipal.Human())).Ok);
            reopened.TimeProvider.Advance(TimeSpan.FromHours(2));
            Assert.Empty(await restarted.FireDueTrackSchedulesAsync(reopened.TimeProvider.GetUtcNow().ToUnixTimeMilliseconds()));
            Assert.Equal(1, Assert.Single((await restarted.GetTrackFlowAsync(trackId)).Projection.Nodes).RunCount);

            // The same schedule on a new generation gets a fresh occurrence.
            var beforeReuse = await restarted.GetTrackFlowAsync(trackId);
            var ops = JsonSerializer.SerializeToElement(new[]
            {
                new { op = "upsert", node = new { id = "once", when = new { at = "2026-11-17T12:05:00Z" }, @do = new { kind = "run", cmd = "true" } } }
            });
            var human = new InteropPrincipal.Human();
            var preview = await restarted.CommitTrackFlowAsync(trackId, true, beforeReuse.FlowRev, human, opsJson: ops);
            Assert.True(preview.Ok);
            Assert.Equal(0, Assert.Single(preview.Flow.Nodes, node => node.Id == "once").FiredCount);

            var commit = await restarted.CommitTrackFlowAsync(trackId, false, beforeReuse.FlowRev, human, opsJson: ops);
            Assert.True(commit.Ok);
            var reused = Assert.Single(commit.Flow.Nodes, node => node.Id == "once");
            Assert.Equal(0, reused.FiredCount);
            Assert.Equal(due.ToUnixTimeMilliseconds(), reused.NextFireAtMs);
            Assert.Single(await restarted.FireDueTrackSchedulesAsync(reopened.TimeProvider.GetUtcNow().ToUnixTimeMilliseconds()));
            await restarted.WaitForTrackIdleAsync(trackId);
            var archived = (await restarted.GetTrackFlowAsync(trackId)).Projection.Archived;
            Assert.Equal(2, archived.Count(node => node.Id == "once" && node.Outcome == "ok"));
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task CancelingPendingJoinAfterSqliteRehydrationDeliversBothDeferredWakes()
    {
        var directory = Directory.CreateTempSubdirectory("perga-flow-join-");
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = deadline.Token;
        try
        {
            await using var host = NewHost(directory.FullName);
            var (trackId, leadId) = await host.CreateTrackAsync();
            var kernel = host.Services.GetRequiredService<IPergaKernel>();
            var store = host.Services.GetRequiredService<ITrackStore>();
            var first = await FlowFixture.StartWorkerAsync(kernel, trackId, "review-a", "First review", ct);
            var second = await FlowFixture.StartWorkerAsync(kernel, trackId, "review-b", "Second review", ct);
            var blocker = await FlowFixture.StartWorkerAsync(kernel, trackId, "blocker", "Hold workspace read lease", ct);
            await FlowFixture.AddAsync(kernel, trackId, new FlowNodeSpecDto("merge", new("run", Cmd: "true"),
                When: new(After: [new("review-a"), new("review-b")])));

            await kernel.CompleteTaskDoneAsync(trackId, first.Session.Id, ct: ct);
            await kernel.CompleteTaskDoneAsync(trackId, second.Session.Id, ct: ct);
            var tasks = await kernel.ListTasksAsync(trackId, ct);
            var merge = Assert.Single(tasks, task => task.TaskKey == "merge");
            Assert.Equal((TaskRunStatus.Pending, true, "review-a#1,review-b#1"), (merge.Status, merge.Ready, merge.TriggerRunKey));
            Assert.Equal(TaskRunStatus.Running, Assert.Single(tasks, task => task.Id == blocker.Task.Id).Status);
            var deferred = await store.TrackWakes.ListAsync(trackId, ct);
            Assert.Equal(2, deferred.Count);
            Assert.All(deferred, row => Assert.Equal((TrackWakeStates.Pending, 0L), (row.State, row.Attempts)));

            await kernel.Actors.RemoveAndDisposeAsync(trackId);
            await kernel.Actors.GetOrActivate(trackId).PokePendingWakesAsync(ct);
            Assert.Equal(deferred.ToArray(), (await store.TrackWakes.ListAsync(trackId, ct)).ToArray());

            await kernel.CancelTaskAsync(trackId, leadId, "merge", "Canceled while waiting for the workspace", ct);
            await kernel.WaitForTrackIdleAsync(trackId, ct);
            var delivered = await store.TrackWakes.ListAsync(trackId, ct);
            Assert.Equal(deferred.Select(row => row.Id), delivered.Select(row => row.Id));
            Assert.All(delivered, row => Assert.Equal((TrackWakeStates.Done, TrackWakeReasons.Delivered, 1L),
                (row.State, row.Reason, row.Attempts)));
            Assert.Single(host.AgentRuntime.ExecutedTurns, turn => turn.Spec.StateKey == leadId);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task ReopenedHostDeliversOriginalSettlementWakeAfterLeadReconnects()
    {
        var directory = Directory.CreateTempSubdirectory("perga-flow-wake-recovery-");
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = deadline.Token;
        var human = new InteropPrincipal.Human();
        const string explicitPrompt = "Explicit review update";
        const string interruptedTurnId = "turn_explicit_before_delivery";
        const string leadThread = "thr_interrupted_lead";
        try
        {
            string trackId;
            string leadId;
            TrackWake pending;
            await using (var host = NewHost(directory.FullName))
            {
                (trackId, leadId) = await host.CreateTrackAsync();
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var store = host.Services.GetRequiredService<ITrackStore>();
                var review = await FlowFixture.StartWorkerAsync(kernel, trackId, "review", "Review", ct);
                await FlowFixture.AddAsync(kernel, trackId,
                    FlowFixture.Wake("notify", explicitPrompt, new(After: [new("review", "any")])));
                await kernel.WaitForTrackIdleAsync(trackId, ct);
                var snapshot = (await store.LoadTrackAggregateAsync(trackId, ct))!;
                var notify = Assert.Single(snapshot.Tasks, task => task.TaskKey == "notify");
                var lead = Assert.Single(snapshot.Sessions, session => session.Id == leadId);
                await kernel.Actors.RemoveAndDisposeAsync(trackId);

                // Persist the state left by a process exit before the explicit prompt reached the provider.
                var now = host.TimeProvider.GetUtcNow().ToUnixTimeMilliseconds();
                var settled = review.Task with
                {
                    Status = TaskRunStatus.Done, Outcome = FlowOutcome.Attention, FinishedAtMs = now, UpdatedAtMs = now
                };
                await store.SettleTaskAsync(settled, null, ct);
                await store.UpsertTaskAsync(notify with
                {
                    Status = TaskRunStatus.Running, Ready = true, SessionId = leadId, RunCount = 1,
                    TriggerRunKey = $"review#{settled.RunCount}", StartedAtMs = now, UpdatedAtMs = now
                }, null, ct);
                var turn = new SessionTurnDto(interruptedTurnId, leadId, 1, lead.Epoch, "wake",
                    JsonSerializer.SerializeToElement(new { prompt = explicitPrompt }), "running", null, null, now, null);
                await store.RecordTurnAndItemsAsync(turn, [], lead with { Status = "running", NativeThreadId = leadThread }, ct);
                pending = Assert.Single(await store.TrackWakes.ListAsync(trackId, ct),
                    row => row.CoalesceKey == TrackWakeRequests.TaskSettled(settled).CoalesceKey);
                Assert.Equal(TrackWakeStates.Pending, pending.State);
                Assert.Equal(0, pending.Attempts);
            }

            await using var reopened = NewHost(directory.FullName);
            var restarted = reopened.Services.GetRequiredService<IPergaKernel>();
            var reopenedStore = reopened.Services.GetRequiredService<ITrackStore>();
            var boot = reopened.Services.GetRequiredService<PergaBootHostedService>();
            Assert.Contains(trackId, boot.LastReconcileResult!.AffectedTrackIds);
            var blocked = await restarted.GetSessionItemsAsync(leadId, new(), human, ct);
            Assert.Equal("unknown", blocked.State);
            Assert.Equal(interruptedTurnId, blocked.LastTurn?.Id);
            Assert.Equal("unknown", blocked.LastTurn?.Status);
            Assert.Equal("host_restarted", blocked.UnknownDetail?.Reason);
            Assert.True(blocked.UnknownDetail?.CanReconnect);
            var actor = restarted.Actors.GetOrActivate(trackId);
            await actor.EnsureMountedAsync(ct);
            await actor.PokePendingWakesAsync(ct);
            await restarted.WaitForTrackIdleAsync(trackId, ct);
            Assert.Equal(pending, Assert.Single(await reopenedStore.TrackWakes.ListAsync(trackId, ct), row => row.Id == pending.Id));
            Assert.Empty(reopened.AgentRuntime.ExecutedTurns);
            var recoveredTask = Assert.Single((await reopenedStore.LoadTrackAggregateAsync(trackId, ct))!.Tasks,
                task => task.TaskKey == "notify");
            Assert.Equal(TaskRunStatus.Failed, recoveredTask.Status);
            Assert.Equal(FlowOutcome.Blocked, recoveredTask.Outcome);

            await restarted.ControlSessionAsync(leadId, new("reconnect"), human, ct);
            await restarted.WaitForTrackIdleAsync(trackId, ct);
            var delivered = Assert.Single(await reopenedStore.TrackWakes.ListAsync(trackId, ct),
                row => row.CoalesceKey == pending.CoalesceKey);
            Assert.Equal(pending.Id, delivered.Id);
            Assert.Equal(TrackWakeStates.Done, delivered.State);
            Assert.Equal(TrackWakeReasons.Delivered, delivered.Reason);
            Assert.Equal(1, delivered.Attempts);
            var execution = Assert.Single(reopened.AgentRuntime.ExecutedTurns);
            Assert.Equal(leadId, execution.Spec.StateKey);
            Assert.Equal(leadThread, execution.Spec.ResumeNativeThreadId);
            Assert.Contains("Task 'review' (run #1) settled", execution.Input.Prompt);
            Assert.DoesNotContain(explicitPrompt, execution.Input.Prompt);
            var completed = (await restarted.GetSessionItemsAsync(leadId, new(), human, ct)).LastTurn;
            Assert.Equal("completed", completed?.Status);
            Assert.Equal(completed?.Id, delivered.TurnId);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task ArchivedFlowReusePreservesSqliteTaskEvidenceWhenReopenedBetweenGenerations()
    {
        var directory = Directory.CreateTempSubdirectory("perga-flow-archived-reuse-");
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = deadline.Token;
        try
        {
            string? trackId = null;
            var runs = new List<TaskDto>();
            for (var generation = 1; generation <= 3; generation++)
            {
                await using var host = NewHost(directory.FullName);
                if (trackId is null)
                    (trackId, _) = await host.CreateTrackAsync();
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var store = Assert.IsType<SqliteTrackStore>(host.Services.GetRequiredService<ITrackStore>());
                var worker = await FlowFixture.StartWorkerAsync(kernel, trackId, "review", $"Review {generation}", ct,
                    gate: $"echo verified-{generation}");
                Assert.Equal(generation, worker.Task.Generation);
                var result = JsonSerializer.SerializeToElement(new { message = $"Completed review {generation}" });
                var settled = await kernel.CompleteTaskDoneAsync(trackId, worker.Session.Id, result, ct: ct);
                Assert.Equal(TaskRunStatus.Done, settled.Status);
                Assert.NotNull(settled.GateVerdict);
                Assert.NotNull(settled.WorkerResult);
                Assert.NotNull(settled.OutcomeSummary);
                await kernel.WaitForTrackIdleAsync(trackId, ct);
                var aggregate = (await store.LoadTrackAggregateAsync(trackId, ct))!;
                Assert.Equal(generation, aggregate.Tasks.Count);
                var archived = Assert.Single(aggregate.Tasks, task => task.Id == settled.Id);
                Assert.NotNull(archived.ArchivedAtMs);
                runs.Add(archived);

                if (generation == 3)
                {
                    await FlowFixture.AddAsync(kernel, trackId,
                        new FlowNodeSpecDto("review", new("run", Cmd: "echo should-not-run"), Canceled: true));
                    await kernel.WaitForTrackIdleAsync(trackId, ct);
                }
            }

            Assert.NotNull(trackId);
            await using var reopened = NewHost(directory.FullName);
            var reopenedStore = Assert.IsType<SqliteTrackStore>(reopened.Services.GetRequiredService<ITrackStore>());
            var reloaded = (await reopenedStore.LoadTrackAggregateAsync(trackId, ct))!;
            Assert.Equal(4, reloaded.Tasks.Count);
            foreach (var run in runs)
            {
                var persisted = Assert.Single(reloaded.Tasks, task => task.Id == run.Id);
                Assert.Equal($"@archived:{run.Id}", persisted.TaskKey);
                Assert.Equal((run.Generation, run.BlockId, run.SessionId, run.OutcomeSummary, run.ArchivedAtMs),
                    (persisted.Generation, persisted.BlockId, persisted.SessionId, persisted.OutcomeSummary, persisted.ArchivedAtMs));
                Assert.True(JsonElement.DeepEquals(run.WorkerResult!.Value, persisted.WorkerResult!.Value));
                Assert.True(JsonElement.DeepEquals(run.GateVerdict!.Value, persisted.GateVerdict!.Value));
                Assert.Contains(reloaded.Sessions, session => session.Id == run.SessionId);
            }
            var canceled = Assert.Single(reloaded.Tasks, task => task.TaskKey == "review");
            Assert.Equal((4, TaskRunStatus.Canceled), (canceled.Generation, canceled.Status));
            Assert.NotNull(canceled.ArchivedAtMs);
            var flow = await reopened.Services.GetRequiredService<IPergaKernel>().GetTrackFlowAsync(trackId, ct);
            Assert.Empty(flow.Projection.Nodes);
            Assert.Equal(4, flow.Projection.Archived.Count);
            Assert.All(flow.Projection.Archived, row => Assert.Equal("review", row.Id));
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    private static PergaHostTestCluster NewHost(string directory, Action<IServiceCollection>? configureServices = null) =>
        new(explicitDataDir: directory, configureHostOptions: options =>
        {
            options.EnableScheduleService = false;
            options.EnableMaintenanceService = false;
        }, configureExtraServices: configureServices);
}

using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.ReportDoc;
using Perga.Kernel.Tests.Fakes;

namespace Perga.Kernel.Tests;

public sealed class LiveReportBackendTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task FactUpdatesPreserveExistingAuthorizationWithoutABeforeHook(bool template)
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        if (template)
            ctx.Kernel.Templates.RegisterTemplate("export default { id: 'report', title: 'Report' };");
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync(templateId: template ? "report" : null);
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var authorization = await ctx.AuthorizeAsync(caller);

        await ctx.Kernel.PatchTrackDataAsync(caller.TrackId, TestJson.Parse("""{"price":42}"""), "flow:quotes");
        var followup = await ctx.Kernel.PatchTrackDataAsync(caller.TrackId, TestJson.Parse("""{"shares":2}"""), "session",
            caller.SessionId, expectedDataRev: 1, expectedPolicyGeneration: authorization.AuthorizedPolicyGeneration,
            authorization: authorization);
        Assert.Equal(2, followup.DataRev);
        Assert.Equal(42, followup.Data.GetProperty("price").GetInt32());
    }

    [Fact]
    public async Task SchemalessDataKeepsRevisionClosedAndReadOnlyGuards()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var track = snapshot.Track;
        var facts = TestJson.Parse("""{"positions":{"$upsert":[{"id":"a","shares":2}]}}""");
        var initial = await ctx.Kernel.PatchTrackDataAsync(track.Id, facts, "test", expectedDataRev: 0);
        Assert.Equal(1, initial.DataRev);
        Assert.Equal(1, (await ctx.Kernel.PatchTrackDataAsync(track.Id, facts, "test", expectedDataRev: 1)).DataRev);
        Assert.Equal(KernelErrorCode.Conflict, (await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.PatchTrackDataAsync(track.Id, facts, "test", expectedDataRev: 0))).Code);

        var worker = await FlowFixture.StartWorkerAsync(ctx.Kernel, track.Id, FlowFixture.Worker("worker", "Read", "read_only"));
        Assert.Equal(KernelErrorCode.PolicyDenied, (await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.PatchTrackDataAsync(track.Id, facts, "test", worker.Session.Id))).Code);

        await ctx.Kernel.WaitForTrackIdleAsync(track.Id).WaitAsync(TimeSpan.FromSeconds(10));
        await ctx.Kernel.CompleteTaskDoneAsync(track.Id, worker.Session.Id);
        await ctx.Kernel.WaitForTrackIdleAsync(track.Id).WaitAsync(TimeSpan.FromSeconds(10));
        await ctx.Kernel.CloseTrackAsync(track.Id, track.LeadSessionId!);
        Assert.Equal(KernelErrorCode.Conflict, (await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.PatchTrackDataAsync(track.Id, facts, "test"))).Code);
        Assert.Equal(KernelErrorCode.Conflict, (await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.SetTrackComputeAsync(track.Id, code: "export default () => ({});"))).Code);
    }

    [Fact]
    public async Task RecordPatchesOnlyAdvanceTheRevisionOnAChange()
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        ctx.Kernel.Templates.RegisterTemplate("""
            export default { id: 'market', title: 'Market',
              data: { schema: t => ({ quotes: t.record(t.number()) }) } };
            """);
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync(templateId: "market");
        var id = snapshot.Track.Id;
        var seed = await ctx.Kernel.PatchTrackDataAsync(id, TestJson.Parse("""{"quotes":{"0700.HK":541,"BRK.B":500}}"""), "seed");
        var patch = TestJson.Parse("""{"quotes":{"$delete":["0700.HK"],"BRK.B":501}}""");
        var updated = await ctx.Kernel.PatchTrackDataAsync(id, patch, "test", expectedDataRev: seed.DataRev);
        Assert.Equal(seed.DataRev + 1, updated.DataRev);
        Assert.False(updated.Data.GetProperty("quotes").TryGetProperty("0700.HK", out _));
        var retry = await ctx.Kernel.PatchTrackDataAsync(id, patch, "retry", expectedDataRev: updated.DataRev);
        Assert.Equal(updated.DataRev, retry.DataRev);
        Assert.Equal(updated.Data.GetRawText(), retry.Data.GetRawText());

        var invalid = TestJson.Parse("""{"quotes":{"$delete":["BRK.B"],"600519.SH":"invalid"}}""");
        var error = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.PatchTrackDataAsync(id, invalid, "test"));
        Assert.Equal(KernelErrorCode.InvalidArgument, error.Code);
        var persisted = (await ctx.Store.GetTrackAsync(id, default))!;
        Assert.Equal(updated.DataRev, persisted.DataRev);
        Assert.Equal(updated.Data.GetRawText(), persisted.Data.GetRawText());
    }

    [Fact]
    public async Task DeclarativeTableCommitsOnAPlainTrack()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        var report = await ctx.Kernel.ReadReportAsync(id);
        var widget = TestJson.Parse("""{"use":"builtin:table","from":"data:rows","columns":[{"key":"price","label":"Price"}]}""");
        var committed = await ctx.Kernel.CommitReportAsync(id, snapshot.Track.LeadSessionId!,
            new(report.Anchor, [new BlockOp.UpsertBlockOp("live", ReportBlockKind.Widget, null, widget)]));
        var saved = await ctx.Kernel.ReadReportAsync(id);
        Assert.Contains(saved.Blocks, block => block.Kind == ReportBlockKind.Widget);
        var warning = Assert.Single(committed.Diagnostics);
        Assert.Equal("warning", warning.Severity);
        Assert.Equal("unresolved_live_value", warning.Code);
        Assert.Equal("live", warning.BlockId);
        Assert.Equal(warning, Assert.Single(saved.Diagnostics));

        await ctx.Kernel.PatchTrackDataAsync(id, TestJson.Parse("""{"rows":[{"price":42}]}"""), "test");
        Assert.Empty((await ctx.Kernel.ReadReportAsync(id)).Diagnostics);
    }

    [Fact]
    public async Task LiveReportReferencesSkipMarkdownCodeAndWarnOncePerDestinationPerBlock()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        await ctx.Kernel.PatchTrackDataAsync(id, TestJson.Parse("""{"market":{"price":42}}"""), "test");
        var report = await ctx.Kernel.ReadReportAsync(id);
        var markdown = """
            [Old path](perga://data/market.price) <perga://data/market.price>
            [Computed](perga://val/other) <perga://ref/quote/price>
            [Broken](perga://data/missing#fragment) <perga://data/missing#fragment>
            ![Image](<perga://data/image>) `[example](perga://data/inline)`
            ``nested ` <perga://val/inline>``

            - ```md
              <perga://data/bullet>
              ```

            > 1. ~~~md
            >    [Ordered](perga://data/ordered)
            >    ~~~

            1) ~~~md
               <perga://data/hidden-ordered>
               ~~~
            <perga://data/after-ordered>

            - > ~~~md
              > <perga://data/hidden-quoted>
              > ~~~
            <perga://data/after-quoted>
            """;
        var result = await ctx.Kernel.CommitReportAsync(id, snapshot.Track.LeadSessionId!,
            new(report.Anchor, [new BlockOp.UpsertBlockOp("links", ReportBlockKind.Prose, markdown, null),
                new BlockOp.UpsertBlockOp("other", ReportBlockKind.Prose, "<perga://data/market.price>", null)]));

        Assert.Equal(7, result.Diagnostics.Count);
        var links = result.Diagnostics.Where(warning => warning.BlockId == "links").ToArray();
        Assert.Contains(links, warning => warning.Message.Contains("Did you mean 'perga://data/market/price'?", StringComparison.Ordinal));
        Assert.Contains(links, warning => warning.Message.Contains("'perga://val/other'", StringComparison.Ordinal));
        Assert.Contains(links, warning => warning.Message.Contains("'perga://ref/quote/price'", StringComparison.Ordinal));
        Assert.Contains(links, warning => warning.Message.Contains("'perga://data/after-ordered'", StringComparison.Ordinal));
        Assert.Contains(links, warning => warning.Message.Contains("'perga://data/after-quoted'", StringComparison.Ordinal));
        Assert.Contains(links, warning => warning.Code == "invalid_live_value");
        Assert.Equal("other", Assert.Single(result.Diagnostics, warning => warning.BlockId != "links").BlockId);
    }

    [Fact]
    public async Task CrossTrackReportReadDiagnosesOnlySelectedBlocksWithoutActivatingTarget()
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        var (area, source) = await ctx.CreateDefaultTrackAsync();
        ctx.Kernel.Templates.RegisterTemplate("""
            export default defineTemplate({
              id: 'report-diagnostics', title: 'Report diagnostics',
              inputs: { enabled: { type: 'boolean', default: true } },
              compute: (_, __, inputs, refs) => inputs.enabled ? { summary: { items: [], quote: refs.quote.last } } : {}
            });
            """);
        var target = await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, TemplateId: "report-diagnostics"));
        var trackId = target.Track.Id;
        var leadId = target.Track.LeadSessionId!;
        await ctx.Kernel.PatchTrackDataAsync(source.Track.Id, TestJson.Parse("""{"last":42}"""), "test");
        await ctx.Kernel.SetTrackMountsAsync(trackId, [new("quote", source.Track.Id)], new InteropPrincipal.Human());
        await ctx.Kernel.PatchTrackDataAsync(trackId, TestJson.Parse("""{"market":{"price":7}}"""), "test");
        await FlowFixture.AddAsync(ctx.Kernel, trackId,
            new FlowNodeSpecDto("refresh", new("run", Cmd: "refresh"), When: new(Cron: "0 * * * *", Tz: "UTC")));
        await ctx.Kernel.SetTrackComputeAsync(trackId,
            code: """
                export default (_, kernel, inputs, refs) => {
                    const live = { currentPrice: refs.quote.last };
                    const nextFireAtMs = kernel.flow.nodes.find(node => node.id === "refresh").nextFireAtMs;
                    if (typeof nextFireAtMs === "number") live.nextFireAtMs = nextFireAtMs;
                    return { live };
                };
                """);

        var report = await ctx.Kernel.ReadReportAsync(trackId);
        await ctx.Kernel.CommitReportAsync(trackId, leadId, new(report.Anchor,
        [
            new BlockOp.UpsertBlockOp("valid", ReportBlockKind.Prose,
                """
                <perga://val/live/currentPrice> <perga://data/market/price> <perga://ref/quote/last>
                [Next refresh](perga://val/live/nextFireAtMs)
                """, null, SectionH1: "Current"),
            new BlockOp.UpsertBlockOp("legacy", ReportBlockKind.Prose, "<perga://val/live.currentPrice>", null,
                SectionH1: "Legacy"),
            new BlockOp.UpsertBlockOp("widget", ReportBlockKind.Widget, null,
                TestJson.Parse("""{"use":"builtin:list","from":"val:summary"}"""), SectionH1: "Summary")
        ]));

        Assert.Equal(42, (await ctx.Kernel.GetTrackViewsAsync(trackId)).Computed!.Value.GetProperty("summary").GetProperty("quote").GetInt32());
        var mounted = await ctx.Kernel.ReadReportSnapshotAsync(trackId, "Summary", null, includeValues: true);
        Assert.Equal(42, mounted.Values!.Computed!.Value.GetProperty("summary").GetProperty("quote").GetInt32());
        Assert.Equal(source.Track.Id, Assert.Single(mounted.Values.SourceTrackIds!));
        var targetCaller = await ctx.OpenMcpCallerAsync(leadId);
        await KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, targetCaller, KernelMcpToolNames.TemplateUpdateInputs,
            TestJson.FromObject(new { inputs = new { enabled = false } }));
        var local = await KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, targetCaller, KernelMcpToolNames.ReportRead,
            TestJson.FromObject(new { format = "full" }));
        Assert.DoesNotContain(local.GetProperty("diagnostics").EnumerateArray(),
            diagnostic => diagnostic.GetProperty("blockId").GetString() == "valid");
        await ctx.Kernel.WaitForTrackIdleAsync(trackId);
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(trackId);

        var sourceCaller = await ctx.OpenMcpCallerAsync(source.Track.LeadSessionId!);
        Assert.Empty((await ReadDiagnosticsAsync(new { trackId, sectionH1 = "Current" })).EnumerateArray());

        var full = await ReadDiagnosticsAsync(new { trackId, format = "full" });
        Assert.Equal(2, full.GetArrayLength());
        Assert.True(JsonElement.DeepEquals(local.GetProperty("diagnostics"), full));

        var legacy = Assert.Single((await ReadDiagnosticsAsync(new { trackId, sectionH1 = "Legacy" })).EnumerateArray());
        Assert.Equal("legacy", legacy.GetProperty("blockId").GetString());
        Assert.Equal("warning", legacy.GetProperty("severity").GetString());
        Assert.Equal("unresolved_live_value", legacy.GetProperty("code").GetString());
        Assert.Contains("Did you mean 'perga://val/live/currentPrice'?", legacy.GetProperty("message").GetString());

        var widget = Assert.Single((await ReadDiagnosticsAsync(new { trackId, blockIds = new[] { "widget" } })).EnumerateArray());
        Assert.Equal("widget", widget.GetProperty("blockId").GetString());
        Assert.Equal("unresolved_live_value", widget.GetProperty("code").GetString());

        async Task<JsonElement> ReadDiagnosticsAsync(object args)
        {
            Assert.False(ctx.Kernel.Actors.IsTrackActiveInMemory(trackId));
            var response = await KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, sourceCaller, KernelMcpToolNames.ReportRead,
                TestJson.FromObject(args));
            Assert.False(ctx.Kernel.Actors.IsTrackActiveInMemory(trackId));
            return response.GetProperty("diagnostics");
        }
    }

    [Fact]
    public async Task ReportReadsAndCommitsUseOnlyRequiredDiagnosticSourcesAndSurviveUnavailableMounts()
    {
        await using var ctx = new KernelTestContext();
        var (area, snapshot) = await ctx.CreateDefaultTrackAsync();
        var hub = await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id));
        var track = snapshot.Track;
        await ctx.Kernel.SetTrackMountsAsync(track.Id, [new("quote", hub.Track.Id)], new InteropPrincipal.Human());

        var mountReads = 0;
        ctx.Store.BeforeReadTrackFactSnapshots = () =>
        {
            mountReads++;
            throw new IOException("Mount snapshots unavailable");
        };
        var report = await ctx.Kernel.ReadReportAsync(track.Id);
        const string localLinks = "<perga://data/missing> <perga://val/missing>";
        var local = await ctx.Kernel.CommitReportAsync(track.Id, track.LeadSessionId!,
            new(report.Anchor, [new BlockOp.UpsertBlockOp("live", ReportBlockKind.Prose, localLinks, null)]));
        Assert.Equal(0, mountReads);
        Assert.Equal(2, local.Diagnostics.Count);
        Assert.All(local.Diagnostics, warning => Assert.Equal("unresolved_live_value", warning.Code));
        Assert.Contains(local.Diagnostics, warning => warning.Message.Contains("Value not found at val:missing.", StringComparison.Ordinal));

        var withRef = $"{localLinks} <perga://ref/quote/last>";
        var committed = await ctx.Kernel.CommitReportAsync(track.Id, track.LeadSessionId!,
            new(local.Anchor, [new BlockOp.UpsertBlockOp("live", null, withRef, null)]));
        Assert.Equal(1, mountReads);
        Assert.Equal(local.DocRev + 1, committed.DocRev);
        Assert.Equal(local.Diagnostics, committed.Diagnostics);

        var read = await ctx.Kernel.ReadReportAsync(track.Id);
        Assert.Equal(2, mountReads);
        Assert.Equal(committed.DocRev, read.DocRev);
        Assert.Equal(withRef, Assert.Single(read.Blocks).Markdown);

        await ctx.Kernel.Actors.RemoveAndDisposeAsync(track.Id);
        var caller = await ctx.OpenMcpCallerAsync(hub.Track.LeadSessionId!);
        var crossTrack = await KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, caller, KernelMcpToolNames.ReportRead,
            TestJson.FromObject(new { trackId = track.Id, format = "full" }));
        Assert.Equal(3, mountReads);
        Assert.Equal(read.Diagnostics, crossTrack.GetProperty("diagnostics")
            .Deserialize<ReportDiagnosticDto[]>(JsonSerializerOptions.Web));
        Assert.False(ctx.Kernel.Actors.IsTrackActiveInMemory(track.Id));
    }

    [Fact]
    public async Task InvalidFlowOutputCannotBypassAnActiveTemplateSchema()
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        ctx.Kernel.Templates.RegisterTemplate("""
            export default { id: 'market', title: 'Market',
                data: { schema: t => ({ quotes: t.object({ price: t.number() }) }),
                    initial: () => ({ quotes: { price: 5 } }) } };
            """);
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync(templateId: "market");
        var id = snapshot.Track.Id;
        ctx.CommandRunner.Handler = (_, _) => Task.FromResult(new ShellCommandResult(0, """{"price":"bad"}""", "", false, 1));
        await FlowFixture.AddAsync(ctx.Kernel, id,
            new FlowNodeSpecDto("feed", new("run", Cmd: "fetch", Into: new("quotes", "replace"))));
        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(TimeSpan.FromSeconds(10));
        var result = Assert.Single(await ctx.Kernel.ListTasksAsync(id));
        Assert.Equal(FlowOutcome.Attention, result.Outcome);
        Assert.Contains("quotes.price", result.OutcomeSummary);
        var views = await ctx.Kernel.GetTrackViewsAsync(id);
        Assert.Equal(0, views.DataRev);
        Assert.Equal(5, views.Data!.Value.GetProperty("quotes").GetProperty("price").GetInt32());
    }

    [Fact]
    public async Task SetComputeFencesInvalidChangesAndViewsReportRuntimeErrors()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync(cwd: ctx.DataDir);
        var id = snapshot.Track.Id;
        var patch = await ctx.Kernel.PatchTrackDataAsync(id, TestJson.Parse("""{"price":6}"""), "test");
        var docRev = (await ctx.Kernel.ReadReportAsync(id)).DocRev;
        const string code = """
            export default (data) => {
                if (!data.price) throw new Error('Missing price');
                return { total: 7 * data.price };
            };
            """;
        var set = await ctx.Kernel.SetTrackComputeAsync(id, code: code, expectedComputeRev: 0);
        Assert.Equal(1, set.ComputeRev);
        Assert.Equal(42, set.Computed!.Value.GetProperty("total").GetInt32());
        var events = await ctx.Store.ListEventsSinceAsync(0, id, 100, default);
        var update = Assert.Single(events, evt => evt.Kind == "track.updated" &&
            evt.Payload.TryGetProperty("computeRev", out var rev) && rev.GetInt64() == 1);
        Assert.True(update.Payload.GetProperty("hasCompute").GetBoolean());
        Assert.DoesNotContain(events, evt => evt.Kind == "track.updated" && evt.Payload.TryGetProperty("computeSource", out _));
        Assert.Equal(KernelErrorCode.InvalidArgument, (await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.SetTrackComputeAsync(id, code: "export default () => [];"))).Code);
        Assert.Equal(KernelErrorCode.Conflict, (await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.SetTrackComputeAsync(id, clear: true, expectedComputeRev: 0))).Code);
        Assert.Equal(code, (await ctx.Kernel.ReadTrackComputeAsync(id)).Source);

        await ctx.Kernel.PatchTrackDataAsync(id, TestJson.Parse("""{"price":null}"""), "test", expectedDataRev: patch.DataRev);
        var views = await ctx.Kernel.GetTrackViewsAsync(id);
        Assert.Equal(JsonValueKind.Null, views.Data!.Value.GetProperty("price").ValueKind);
        Assert.Null(views.Computed);
        Assert.Equal(1, views.ComputeRev);
        var diagnostic = Assert.Single(views.Diagnostics);
        Assert.Equal("$compute", diagnostic.View);
        Assert.Contains("Missing price", diagnostic.Message);
        Assert.Equal(docRev, (await ctx.Kernel.ReadReportAsync(id)).DocRev);

        var updated = await ctx.Kernel.SetTrackComputeAsync(id, code: "export const compute = () => ({ fixed: 4 });", expectedComputeRev: 1);
        Assert.Equal(2, updated.ComputeRev);
        Assert.Equal(4, updated.Computed!.Value.GetProperty("fixed").GetInt32());
        Assert.False((await ctx.Kernel.SetTrackComputeAsync(id, clear: true, expectedComputeRev: 2)).HasCompute);
        Assert.Null((await ctx.Kernel.GetTrackViewsAsync(id)).Computed);
    }

    [Fact]
    public async Task ReportProjectionKeepsSuccessfulComputeValuesWhenOneSourceFails()
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        ctx.Kernel.Templates.RegisterTemplate("""
            export default defineTemplate({
              id: "mixed-compute", title: "Mixed compute",
              data: {
                schema: t => ({ templateFails: t.boolean(), trackFails: t.boolean() }),
                initial: { templateFails: false, trackFails: false }
              },
              compute: data => {
                if (data.templateFails) throw new Error("template failure");
                return { templateValue: 1 };
              }
            });
            """);
        var (_, track) = await ctx.CreateDefaultTrackAsync(templateId: "mixed-compute");
        var id = track.Track.Id;
        await ctx.Kernel.SetTrackComputeAsync(id, code: """
            export default data => {
              if (data.trackFails) throw new Error("track failure");
              return { localValue: 2 };
            };
            """);
        var report = await ctx.Kernel.ReadReportAsync(id);
        await ctx.Kernel.CommitReportAsync(id, track.Track.LeadSessionId!, new(report.Anchor,
            [new BlockOp.UpsertBlockOp("values", ReportBlockKind.Prose,
                "[Template](perga://val/templateValue) and [Track](perga://val/localValue)", null)]));

        await ctx.Kernel.PatchTrackDataAsync(id, TestJson.Parse("""{"templateFails":true}"""), "test");
        var templateFailed = await ctx.Kernel.GetTrackViewsAsync(id);
        Assert.Equal(2, templateFailed.Computed!.Value.GetProperty("localValue").GetInt32());
        var templateDiagnostic = Assert.Single(templateFailed.Diagnostics);
        Assert.Equal("$template_compute", templateDiagnostic.View);
        Assert.Contains("template failure", templateDiagnostic.Message);
        var templateWarning = Assert.Single((await ctx.Kernel.ReadReportAsync(id)).Diagnostics);
        Assert.Equal("unresolved_live_value", templateWarning.Code);
        Assert.Contains("'perga://val/templateValue'", templateWarning.Message);
        Assert.Contains("template failure", templateWarning.Message);

        await ctx.Kernel.PatchTrackDataAsync(id,
            TestJson.Parse("""{"templateFails":false,"trackFails":true}"""), "test");
        var trackFailed = await ctx.Kernel.GetTrackViewsAsync(id);
        Assert.Equal(1, trackFailed.Computed!.Value.GetProperty("templateValue").GetInt32());
        var trackDiagnostic = Assert.Single(trackFailed.Diagnostics);
        Assert.Equal("$compute", trackDiagnostic.View);
        Assert.Contains("track failure", trackDiagnostic.Message);
        var trackWarning = Assert.Single((await ctx.Kernel.ReadReportAsync(id)).Diagnostics);
        Assert.Equal("unresolved_live_value", trackWarning.Code);
        Assert.Contains("'perga://val/localValue'", trackWarning.Message);
        Assert.Contains("track failure", trackWarning.Message);
    }

    [Theory]
    [InlineData("merge")]
    [InlineData("replace")]
    public async Task FlowOutputSettlesAsAttentionWhenRouteCrossesArray(string mode)
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        var seed = await ctx.Kernel.PatchTrackDataAsync(id, TestJson.Parse("""{"holdings":[{"id":"A","shares":3}]}"""), "seed");
        ctx.CommandRunner.Handler = (_, _) => Task.FromResult(new ShellCommandResult(0, """{"A":4}""", "", false, 1));
        await FlowFixture.AddAsync(ctx.Kernel, id,
            new FlowNodeSpecDto("feed", new("run", Cmd: "fetch", Into: new("holdings/prices", mode)),
                When: new(Cron: "0 * * * *", Tz: "UTC")));
        var eventCount = ctx.Store.PersistedEvents.Count(evt => evt.TrackId == id && evt.Kind == "track.updated");
        ctx.Time.Advance(TimeSpan.FromHours(1));
        Assert.Single(await ctx.Kernel.FireDueTrackSchedulesAsync(ctx.Time.GetUtcNow().ToUnixTimeMilliseconds()));
        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(TimeSpan.FromSeconds(10));

        var persisted = (await ctx.Store.GetTrackAsync(id, default))!;
        var task = Assert.Single(await ctx.Kernel.ListTasksAsync(id));
        Assert.Equal(FlowOutcome.Attention, task.Outcome);
        Assert.Contains("holdings: Target path ancestor must be a JSON object.", task.OutcomeSummary);
        Assert.Equal(seed.DataRev, persisted.DataRev);
        Assert.True(JsonElement.DeepEquals(seed.Data, persisted.Data));
        Assert.Equal(eventCount, ctx.Store.PersistedEvents.Count(evt => evt.TrackId == id && evt.Kind == "track.updated"));
    }

    [Theory]
    [InlineData("merge", "ok")]
    [InlineData("replace", "ok")]
    [InlineData("merge", "invalid")]
    [InlineData("merge", "truncated")]
    [InlineData("merge", "exit")]
    [InlineData("merge", "timeout")]
    [InlineData("merge", "gate")]
    public async Task FlowOutputCommitsOnlyACompleteSuccessfulRun(string mode, string result)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        await ctx.Kernel.PatchTrackDataAsync(id, TestJson.Parse("""{"market":{"quotes":{"0700.HK":{"old":1}},"provider":"demo"}}"""), "seed");
        var stdout = result == "invalid" ? "{bad}" : JsonSerializer.Serialize(new { latest = new string('x', 6000) });
        ctx.CommandRunner.Handler = (request, _) => Task.FromResult(request.Command == "check"
            ? new ShellCommandResult(1, "", "Gate failed", false, 1)
            : new ShellCommandResult(result == "exit" ? 2 : 0, stdout, "", result == "timeout", 1,
                StdoutTruncated: result == "truncated"));
        await FlowFixture.AddAsync(ctx.Kernel, id, new FlowNodeSpecDto("feed",
            new("run", Cmd: "fetch", Gate: result == "gate" ? "check" : null, Into: new("market/quotes/0700.HK", mode))));
        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(TimeSpan.FromSeconds(10));

        var task = Assert.Single(await ctx.Kernel.ListTasksAsync(id));
        var persisted = await ctx.Kernel.GetTrackViewsAsync(id);
        var market = persisted.Data!.Value.GetProperty("market");
        var quotes = market.GetProperty("quotes").GetProperty("0700.HK");
        Assert.Equal("demo", market.GetProperty("provider").GetString());
        Assert.Equal(262_144, ctx.CommandRunner.ExecutedCommands.First().OutputTailChars);
        var leadTurns = await ctx.Store.ListSessionTurnsAsync(snapshot.Track.LeadSessionId!, default);
        if (result == "ok")
        {
            Assert.Equal(FlowOutcome.Ok, task.Outcome);
            Assert.Equal(2, persisted.DataRev);
            Assert.Equal(6000, quotes.GetProperty("latest").GetString()!.Length);
            Assert.Equal(mode == "merge", quotes.TryGetProperty("old", out _));
            Assert.Equal(4096, task.WorkerResult!.Value.GetProperty("stdout").GetString()!.Length);
            Assert.True(task.WorkerResult.Value.GetProperty("stdoutTruncated").GetBoolean());
            Assert.Empty(leadTurns);
        }
        else
        {
            Assert.Equal(result == "timeout" ? FlowOutcome.Blocked : FlowOutcome.Attention, task.Outcome);
            Assert.Equal(1, persisted.DataRev);
            Assert.Equal(1, quotes.GetProperty("old").GetInt32());
            Assert.NotEmpty(leadTurns);
        }
    }

    [Theory]
    [InlineData("""{"kind":"run","cmd":"fetch","into":{"path":"prices//today"}}""")]
    [InlineData("""{"kind":"run","cmd":"fetch","into":{"path":"prices/constructor"}}""")]
    [InlineData("""{"kind":"run","cmd":"fetch","into":{"path":"prices/_meta"}}""")]
    [InlineData("""{"kind":"run","cmd":"fetch","into":{"mode":"replace"}}""")]
    [InlineData("""{"kind":"watch","cmd":"fetch","into":{}}""")]
    [InlineData("""{"kind":"run","prompt":"fetch","into":{}}""")]
    public void FlowParserRejectsInvalidRoutes(string action)
    {
        var (spec, errors) = TrackFlowParser.Parse($$"""{"rev":0,"nodes":[{"id":"feed","do":{{action}}}]}""");
        Assert.Null(spec);
        Assert.Contains(errors, error => error.Path.Contains(".do.into", StringComparison.Ordinal));
    }
}

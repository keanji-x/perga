using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel.Mcp;
using Perga.Kernel.Tests.Fakes;
using Perga.ReportDoc;
using Perga.VcsKit;

namespace Perga.Kernel.Tests;

public sealed class TrackMountTests
{
    [Fact]
    public async Task MountsAreValidatedAndOnlyChangeThroughTrackGovernance()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.Id;
        var lead = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var valid = new TrackMountSpecDto("market", "missing", "quotes/0700.HK");
        TrackMountSpecDto[][] invalid =
        [
            [valid with { SourceTrackId = $" {id} " }],
            [valid with { SourceTrackId = " " }],
            [valid with { SourceTrackId = new string('a', 129) }],
            [valid with { Name = "_meta" }],
            [valid with { Name = "a/b" }],
            [valid with { Path = "quotes/../a" }],
            [valid with { Source = (TrackMountSource)42 }],
            [valid, valid],
            Enumerable.Range(0, 33).Select(i => valid with { Name = $"mount{i}" }).ToArray()
        ];
        foreach (var mounts in invalid)
        {
            var failure = await Assert.ThrowsAsync<KernelException>(() =>
                ctx.Kernel.SetTrackMountsAsync(id, mounts, new InteropPrincipal.Human()));
            Assert.Equal(KernelErrorCode.InvalidArgument, failure.Code);
        }
        Assert.Empty((await ctx.Kernel.ReadTrackMountsAsync(id)).Mounts);

        var mountSet = KernelMcpCatalog.GetAllTools().Single(tool => tool.Name == KernelMcpToolNames.MountSet);
        Assert.Equal(32, mountSet.InputSchema.GetProperty("properties").GetProperty("mounts").GetProperty("maxItems").GetInt32());

        var request = JsonSerializer.SerializeToElement(new { mounts = new[] { new { name = "market", sourceTrackId = " missing ", path = valid.Path } } });
        var result = await KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, lead, KernelMcpToolNames.MountSet, request);
        Assert.True(result.GetProperty("ok").GetBoolean());
        var worker = await FlowFixture.StartWorkerAsync(ctx.Kernel, id, FlowFixture.Worker("worker", "Read", "read_only"));
        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(TimeSpan.FromSeconds(10));
        var workerCaller = ctx.RuntimeCaller(worker.Session.Id);
        var listed = await KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, workerCaller, KernelMcpToolNames.MountList, TestJson.Parse("{}"));
        Assert.Equal("missing", listed.GetProperty("mounts")[0].GetProperty("sourceTrackId").GetString());
        Assert.Equal("missing_track", listed.GetProperty("resolved")[0].GetProperty("status").GetString());
        Assert.DoesNotContain(KernelMcpCatalog.GetToolsForSession(workerCaller.BoundTaskId),
            tool => tool.Name == KernelMcpToolNames.MountSet);
        await Assert.ThrowsAsync<KernelException>(() =>
            KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, workerCaller, KernelMcpToolNames.MountSet, request));

        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(TimeSpan.FromSeconds(10));
        await ctx.Kernel.CompleteTaskDoneAsync(id, worker.Session.Id);
        await ctx.Kernel.WaitForTrackIdleAsync(id).WaitAsync(TimeSpan.FromSeconds(10));
        await ctx.Kernel.CloseTrackAsync(id, snapshot.Track.LeadSessionId!);
        var closed = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.SetTrackMountsAsync(id, [], new InteropPrincipal.Human()));
        Assert.Equal(KernelErrorCode.Conflict, closed.Code);
        Assert.Equal(valid, Assert.Single((await ctx.Kernel.ReadTrackMountsAsync(id)).Mounts));
    }

    [Fact]
    public async Task SystemMemoryTrackCannotPublishOrConsumeMountedFacts()
    {
        await using var ctx = new KernelTestContext();
        ctx.DriverRegistry.Register(new SpyWorkspaceDriver(VcsWorkspaceDriver.Id));
        var (_, consumer) = await ctx.CreateDefaultTrackAsync();
        var memory = await ctx.Kernel.GetOrEnsureMemoryTrackAsync(null);
        var human = new InteropPrincipal.Human();
        var denied = await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.SetTrackMountsAsync(memory.TrackId, [new("project", consumer.Track.Id)], human));
        Assert.Equal(KernelErrorCode.Forbidden, denied.Code);
        var mounted = await ctx.Kernel.SetTrackMountsAsync(consumer.Track.Id, [new("memory", memory.TrackId)], human);
        Assert.Equal(TrackMountStatus.MissingTrack, Assert.Single(mounted.Resolved).Status);
    }

    [Fact]
    public async Task ResolvingMountsPreservesNullAndContinuesAfterAnOversizeOrMissingPath()
    {
        await using var ctx = new KernelTestContext();
        var (_, consumer) = await ctx.CreateDefaultTrackAsync();
        var (_, publisher) = await ctx.CreateDefaultTrackAsync();
        var child = consumer.Track.Id;
        var source = publisher.Track.Id;
        var facts = JsonSerializer.SerializeToElement(new
        {
            large = new string('z', 600_000),
            values = new int?[] { null }
        });
        await ctx.Kernel.PatchTrackDataAsync(source, facts, "quotes");
        var mounts = new TrackMountSpecDto[]
        {
            new("first", source, "large"), new("second", source, "large"),
            new("zero", source, "values/0"), new("leading", source, "values/00")
        };
        await ctx.Kernel.SetTrackMountsAsync(child, mounts, new InteropPrincipal.Human());
        var views = await ctx.Kernel.GetTrackViewsAsync(child);
        Assert.Equal(source, Assert.Single(views.SourceTrackIds!));
        Assert.Equal(JsonValueKind.Null, views.Refs!.Value.GetProperty("zero").ValueKind);
        Assert.False(views.Refs.Value.TryGetProperty("second", out _));
        Assert.Equal(TrackMountStatus.Error, views.Mounts!.Single(mount => mount.Name == "second").Status);
        Assert.Equal(TrackMountStatus.MissingPath, views.Mounts!.Single(mount => mount.Name == "leading").Status);
        Assert.Equal(new[] { "$mount:leading", "$mount:second" }, views.Diagnostics.Select(diagnostic => diagnostic.View));
        Assert.Equal(0, views.DataRev);
    }

    [Fact]
    public async Task DerivedMountsResolveWholeAndSlicedValuesOnceAndRefreshFromTransitiveFacts()
    {
        await using var ctx = new KernelTestContext();
        var (area, hub) = await ctx.CreateDefaultTrackAsync();
        var portfolio = await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "Portfolio"));
        var overview = await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "Overview"));
        var reader = await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "Reader"));
        var hubId = hub.Track.Id;
        var portfolioId = portfolio.Track.Id;
        var overviewId = overview.Track.Id;
        var readerCaller = await ctx.OpenMcpCallerAsync(reader.Track.LeadSessionId!);
        await ctx.Kernel.PatchTrackDataAsync(hubId, TestJson.Parse("""{"quote":42}"""), "test");
        await SetMountsAsync(ctx, portfolioId, new TrackMountSpecDto("quote", hubId, "quote"));
        await SetMountsAsync(ctx, overviewId, Val("net", portfolioId, "netTotalCny"), Val("whole", portfolioId),
            Val("missing", portfolioId, "missing"));
        await ctx.Kernel.SetTrackComputeAsync(portfolioId, code: """
            export default (_, kernel, inputs, refs) => ({ netTotalCny: refs.quote * 10, publisher: kernel.trackId });
            """);
        await ctx.Kernel.SetTrackComputeAsync(overviewId, code: """
            export default (_, kernel, inputs, refs) => ({ total: refs.net });
            """);

        var report = await ctx.Kernel.ReadReportAsync(overviewId);
        await ctx.Kernel.CommitReportAsync(overviewId, overview.Track.LeadSessionId!, new(report.Anchor,
        [
            new BlockOp.UpsertBlockOp("total", ReportBlockKind.Prose, "[Total](perga://ref/net) <perga://ref/whole/netTotalCny>", null)
        ]));
        await ctx.Kernel.PatchTrackDataAsync(hubId, TestJson.Parse("""{"quote":61}"""), "test");
        foreach (var id in new[] { hubId, portfolioId, overviewId })
        {
            await ctx.Kernel.WaitForTrackIdleAsync(id);
            await ctx.Kernel.Actors.RemoveAndDisposeAsync(id);
        }

        var read = await KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, readerCaller, KernelMcpToolNames.ReportRead,
            TestJson.FromObject(new { trackId = overviewId, format = "full" }));
        Assert.Empty(read.GetProperty("diagnostics").EnumerateArray());
        Assert.All(new[] { hubId, portfolioId, overviewId }, id => Assert.False(ctx.Kernel.Actors.IsTrackActiveInMemory(id)));

        var evaluations = 0;
        ctx.PolicyVm.OnEvaluateCompute = (source, _) =>
        {
            if (source.Contains("netTotalCny", StringComparison.Ordinal))
                evaluations++;
            return null;
        };
        var views = await ctx.Kernel.GetTrackViewsAsync(overviewId);
        Assert.Equal(1, evaluations);
        Assert.Equal(new[] { hubId, portfolioId }.Order(StringComparer.Ordinal), views.SourceTrackIds);
        Assert.Equal(610, views.Refs!.Value.GetProperty("net").GetInt32());
        Assert.Equal(610, views.Refs.Value.GetProperty("whole").GetProperty("netTotalCny").GetInt32());
        Assert.Equal(portfolioId, views.Refs.Value.GetProperty("whole").GetProperty("publisher").GetString());
        Assert.Equal(610, views.Computed!.Value.GetProperty("total").GetInt32());
        Assert.Equal(TrackMountStatus.MissingPath, views.Mounts!.Single(m => m.Name == "missing").Status);
        var mount = views.Mounts!.Single(m => m.Name == "net");
        Assert.Equal(TrackMountSource.Val, mount.Source);
        Assert.Equal("Portfolio", mount.SourceTitle);
        Assert.Equal(0, mount.DataRev);
        Assert.Equal(1, mount.ComputeRev);
        Assert.All(new[] { hubId, portfolioId }, id => Assert.False(ctx.Kernel.Actors.IsTrackActiveInMemory(id)));
    }

    [Fact]
    public async Task DerivedMountReportsTheLatestPublisherOrReadyDependencyUpdate()
    {
        await using var ctx = new KernelTestContext();
        var (area, hub) = await ctx.CreateDefaultTrackAsync();
        var portfolio = await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "Portfolio"));
        var overview = await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "Overview"));
        var hubId = hub.Track.Id;
        var portfolioId = portfolio.Track.Id;
        var overviewId = overview.Track.Id;
        await ctx.Kernel.PatchTrackDataAsync(hubId, TestJson.Parse("""{"quote":42}"""), "test");
        await SetMountsAsync(ctx, portfolioId, new TrackMountSpecDto("quote", hubId, "quote"));
        await ctx.Kernel.SetTrackComputeAsync(portfolioId,
            code: "export default (data, kernel, inputs, refs) => ({ net: refs.quote * (data.shares ?? 1) });");
        await SetMountsAsync(ctx, overviewId, Val("net", portfolioId, "net"));

        ctx.Time.Advance(TimeSpan.FromMinutes(1));
        await ctx.Kernel.PatchTrackDataAsync(hubId, TestJson.Parse("""{"quote":61}"""), "test");
        var afterHubUpdate = Assert.Single((await ctx.Kernel.GetTrackViewsAsync(overviewId)).Mounts!);
        Assert.Equal(TrackMountStatus.Ready, afterHubUpdate.Status);
        Assert.Equal(ctx.Time.GetUtcNow().ToUnixTimeMilliseconds(), afterHubUpdate.UpdatedAtMs);

        ctx.Time.Advance(TimeSpan.FromMinutes(1));
        await ctx.Kernel.PatchTrackDataAsync(portfolioId, TestJson.Parse("""{"shares":10}"""), "test");
        var afterPortfolioUpdate = Assert.Single((await ctx.Kernel.GetTrackViewsAsync(overviewId)).Mounts!);
        Assert.Equal(TrackMountStatus.Ready, afterPortfolioUpdate.Status);
        Assert.Equal(ctx.Time.GetUtcNow().ToUnixTimeMilliseconds(), afterPortfolioUpdate.UpdatedAtMs);
    }

    [Fact]
    public async Task DerivedCyclesAndThirdHopsFailWithoutAffectingSiblingMounts()
    {
        await using var ctx = new KernelTestContext();
        var (area, first) = await ctx.CreateDefaultTrackAsync();
        var a = first.Track.Id;
        var b = (await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "B"))).Track.Id;
        var c = (await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "C"))).Track.Id;
        var d = (await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "D"))).Track.Id;
        foreach (var id in new[] { a, b, c })
            await ctx.Kernel.SetTrackComputeAsync(id, code: "export default () => ({ total: 17 });");

        await SetMountsAsync(ctx, b, Val("back", a));
        var cycle = await SetMountsAsync(ctx, a, Val("cycle", b), Val("independent", c, "total"));
        Assert.Equal(TrackMountStatus.Error, cycle.Resolved[0].Status);
        Assert.Equal("Mount cycle detected.", cycle.Resolved[0].Diagnostic);
        Assert.Equal(TrackMountStatus.Ready, cycle.Resolved[1].Status);
        Assert.DoesNotContain(a, (await ctx.Kernel.GetTrackViewsAsync(a)).SourceTrackIds!);

        await SetMountsAsync(ctx, b);
        await SetMountsAsync(ctx, c, Val("inner", b));
        var nodes = new[] { Val("deep", c), Val("shallow", b, "total") };
        Assert.All((await SetMountsAsync(ctx, d, nodes)).Resolved, mount => Assert.Equal(TrackMountStatus.Ready, mount.Status));

        await SetMountsAsync(ctx, b, new TrackMountSpecDto("extra", a));
        var depth = await ctx.Kernel.GetTrackViewsAsync(d);
        Assert.Equal(TrackMountStatus.Error, depth.Mounts![0].Status);
        Assert.Equal("Mount dependency depth exceeds maximum (2).", depth.Mounts[0].Diagnostic);
        Assert.Equal(17, depth.Refs!.Value.GetProperty("shallow").GetInt32());
        Assert.Equal(new[] { a, b, c }.Order(StringComparer.Ordinal), depth.SourceTrackIds);
    }

    [Fact]
    public async Task DerivedMountsExposeFailuresAndKeepClosedPublishersReadable()
    {
        await using var ctx = new KernelTestContext();
        ctx.DriverRegistry.Register(new SpyWorkspaceDriver(VcsWorkspaceDriver.Id));
        var (area, consumer) = await ctx.CreateDefaultTrackAsync();
        var child = consumer.Track.Id;
        var publisher = await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "Publisher"));
        var source = publisher.Track.Id;
        var memory = await ctx.Kernel.GetOrEnsureMemoryTrackAsync(null);
        var mounts = await SetMountsAsync(ctx, child, Val("memory", memory.TrackId), Val("total", source, "total"));
        Assert.Equal(TrackMountStatus.MissingTrack, mounts.Resolved[0].Status);
        Assert.Null(mounts.Resolved[0].SourceTitle);
        Assert.Equal(TrackMountStatus.Error, mounts.Resolved[1].Status);
        Assert.Equal("Mounted Track 'Publisher' has no compute module.", mounts.Resolved[1].Diagnostic);

        await ctx.Kernel.SetTrackComputeAsync(source, code: """
            export default data => {
                if (data.fail) throw new Error('upstream compute failed');
                return { total: 42 };
            };
            """);
        await ctx.Kernel.PatchTrackDataAsync(source, TestJson.Parse("""{"fail":true}"""), "test");
        var error = (await ctx.Kernel.ReadTrackMountsAsync(child)).Resolved[1];
        Assert.Equal(TrackMountStatus.Error, error.Status);
        Assert.Contains("upstream compute failed", error.Diagnostic);
        Assert.Equal(1, error.ComputeRev);

        await ctx.Kernel.PatchTrackDataAsync(source, TestJson.Parse("""{"fail":false}"""), "test");
        await ctx.Kernel.CloseTrackAsync(source, publisher.Track.LeadSessionId!);
        var closed = await ctx.Kernel.GetTrackViewsAsync(child);
        Assert.True(closed.Mounts![1].SourceClosed);
        Assert.Equal(42, closed.Refs!.Value.GetProperty("total").GetInt32());
        await ctx.Kernel.DeleteTrackAsync(source);
        var deleted = await ctx.Kernel.GetTrackViewsAsync(child);
        Assert.Equal(TrackMountStatus.MissingTrack, deleted.Mounts![1].Status);
        Assert.Contains(source, deleted.SourceTrackIds!);
    }

    [Fact]
    public async Task DerivedMountsShareTheComputeCountBudget()
    {
        await using var ctx = new KernelTestContext();
        var (area, consumer) = await ctx.CreateDefaultTrackAsync();
        ctx.PolicyVm.OnEvaluateCompute = (_, _) => new(true, TestJson.Parse("""{"total":1}"""), null);
        async Task<string> NewPublisherAsync()
        {
            var id = (await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id))).Track.Id;
            await ctx.Kernel.SetTrackComputeAsync(id, code: "export default () => ({ total: 1 });");
            return id;
        }

        var mounts = new List<TrackMountSpecDto>();
        for (var i = 0; i < 4; i++)
        {
            var parent = await NewPublisherAsync();
            var leaves = new List<TrackMountSpecDto>();
            for (var j = 0; j < 8; j++)
                leaves.Add(Val($"leaf{j}", await NewPublisherAsync()));
            await SetMountsAsync(ctx, parent, [.. leaves]);
            mounts.Add(Val($"mount{i}", parent));
        }
        await SetMountsAsync(ctx, consumer.Track.Id, [.. mounts]);
        var evaluations = 0;
        ctx.PolicyVm.OnEvaluateCompute = (_, _) =>
        {
            evaluations++;
            return new(true, TestJson.Parse("""{"total":1}"""), null);
        };
        var result = await ctx.Kernel.ReadTrackMountsAsync(consumer.Track.Id);
        Assert.Equal(32, evaluations);
        Assert.All(result.Resolved.Take(3), mount => Assert.Equal(TrackMountStatus.Ready, mount.Status));
        Assert.Equal(TrackMountStatus.Error, result.Resolved[3].Status);
        Assert.Contains("compute budget (32 evaluations)", result.Resolved[3].Diagnostic);
    }

    [Fact]
    public async Task DerivedMountDeadlinePreservesStoredFactsAndDiscoversLaterPublisherDependencies()
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        var (area, consumer) = await ctx.CreateDefaultTrackAsync();
        var slow = (await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "Slow"))).Track.Id;
        var publisher = (await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "Publisher"))).Track.Id;
        var hub = (await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "Hub"))).Track.Id;
        await ctx.Kernel.SetTrackComputeAsync(slow, code: """
            export default data => {
                if (data.spin) {
                    const text = ' '.repeat(1500000);
                    while (text.trim().length === 0) {}
                }
                return { total: 1 };
            };
            """);
        await ctx.Kernel.SetTrackComputeAsync(publisher, code: "export default () => ({ total: 1 });");
        await SetMountsAsync(ctx, publisher, new TrackMountSpecDto("input", hub));
        await ctx.Kernel.PatchTrackDataAsync(slow, TestJson.Parse("""{"spin":true}"""), "test");

        // Leave the real VM less time than its own 200ms timeout. The slow module
        // must hit the shared deadline while Jint is executing its loop.
        ctx.Store.BeforeReadTrackFactSnapshots = () => Thread.Sleep(880);
        var set = await SetMountsAsync(ctx, consumer.Track.Id, Val("aSlow", slow), Val("bLater", publisher), new("stored", slow));
        AssertMounts(set.Resolved);
        var views = await ctx.Kernel.GetTrackViewsAsync(consumer.Track.Id);
        AssertMounts(views.Mounts!);
        Assert.Equal(new[] { slow, publisher, hub }.Order(StringComparer.Ordinal), views.SourceTrackIds);

        static void AssertMounts(IReadOnlyList<TrackMountResolutionDto> mounts)
        {
            Assert.Equal(TrackMountStatus.Error, mounts[0].Status);
            Assert.Contains("time budget (1000ms)", mounts[0].Diagnostic);
            Assert.Equal("Slow", mounts[0].SourceTitle);
            Assert.Equal(TrackMountStatus.Error, mounts[1].Status);
            Assert.Contains("time budget (1000ms)", mounts[1].Diagnostic);
            Assert.Equal(TrackMountStatus.Ready, mounts[2].Status);
        }
    }

    [Fact]
    public async Task DerivedPublisherWithoutComputeStillContributesItsDependencies()
    {
        await using var ctx = new KernelTestContext();
        var (area, consumer) = await ctx.CreateDefaultTrackAsync();
        var publisher = (await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "Publisher"))).Track.Id;
        var hub = (await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "Hub"))).Track.Id;
        await SetMountsAsync(ctx, publisher, new TrackMountSpecDto("input", hub));
        await SetMountsAsync(ctx, consumer.Track.Id, Val("derived", publisher));

        var views = await ctx.Kernel.GetTrackViewsAsync(consumer.Track.Id);
        Assert.Equal(new[] { hub, publisher }.Order(StringComparer.Ordinal), views.SourceTrackIds);
        var mount = Assert.Single(views.Mounts!);
        Assert.Equal(TrackMountStatus.Error, mount.Status);
        Assert.Equal("Mounted Track 'Publisher' has no compute module.", mount.Diagnostic);
    }

    private static TrackMountSpecDto Val(string name, string trackId, string? path = null) =>
        new(name, trackId, path, TrackMountSource.Val);

    private static Task<TrackMountsResult> SetMountsAsync(KernelTestContext ctx, string trackId, params TrackMountSpecDto[] mounts) =>
        ctx.Kernel.SetTrackMountsAsync(trackId, mounts, new InteropPrincipal.Human());
}

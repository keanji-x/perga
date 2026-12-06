using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel.Mcp;
using Perga.Kernel.Tests.Fakes;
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
            [valid, valid],
            Enumerable.Range(0, 9).Select(i => valid with { Name = $"mount{i}" }).ToArray()
        ];
        foreach (var mounts in invalid)
        {
            var failure = await Assert.ThrowsAsync<KernelException>(() =>
                ctx.Kernel.SetTrackMountsAsync(id, mounts, new InteropPrincipal.Human()));
            Assert.Equal(KernelErrorCode.InvalidArgument, failure.Code);
        }
        Assert.Empty((await ctx.Kernel.ReadTrackMountsAsync(id)).Mounts);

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
}

using System.Text.Json;
using Perga.Kernel.Events;
using Perga.Kernel.Ports;
using Perga.Kernel.Tests.Fakes;
using Perga.PolicyVm;
using Perga.ReportDoc;

namespace Perga.Kernel.Tests;

public sealed class LegacyReportWidgetsTests
{
    [Theory]
    [InlineData("FY/25")]
    [InlineData("FY 25")]
    public void PreservesWidgetWhenTheLegacyKeyCannotBeRepresented(string key)
    {
        var payload = JsonSerializer.SerializeToElement(new { use = "builtin:list", view = key });
        var block = new ReportBlock("b_legacy", 1, ReportBlockKind.Widget, null, null, payload);

        Assert.Same(block, LegacyReportWidgets.UpgradeBlock(block, isMemory: false));
    }

    [Fact]
    public async Task HydrationKeepsTheStoredReportUntilACommitAtTheOriginalRevision()
    {
        await using var ctx = new KernelTestContext();
        var (_, track) = await ctx.CreateDefaultTrackAsync();
        var id = track.Track.Id;
        var leadId = track.Track.LeadSessionId!;
        var engine = new ReportDocEngine();
        var original = engine.Parse("""
            # Execution

            ```perga-block widget
            {"use":"builtin:flow","view":"flow"}
            ```
            """, docRev: 1);
        var widget = Assert.Single(original.Blocks, block => block.Kind == ReportBlockKind.Widget);
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(id);
        await ctx.Store.SaveReportAsync(id, original, engine.CompressZstd(original.Blocks), leadId, "Legacy fixture",
            new(null, track.Track.AreaId, id, KernelEventKinds.ReportUpdated, TestJson.FromObject(new { docRev = 1 }), 0),
            default);
        var tip = await ctx.Store.GetEventTipIdAsync(default);

        var observed = await ctx.Kernel.ReadReportAsync(id, leadId);
        Assert.Equal(original.DocRev, observed.DocRev);
        var normalized = Assert.Single(observed.Blocks, block => block.Kind == ReportBlockKind.Widget);
        Assert.Equal((widget.Id, widget.Rev), (normalized.Id, normalized.Rev));
        Assert.Equal("builtin:flow", normalized.Payload!.Value.GetProperty("use").GetString());
        Assert.Single(normalized.Payload.Value.EnumerateObject());
        Assert.Same(original, (await ctx.Store.LoadTrackAggregateAsync(id, default))!.Report);
        Assert.DoesNotContain(await ctx.Store.ListEventsSinceAsync(tip, id, ct: default),
            evt => evt.Kind == KernelEventKinds.ReportUpdated);
        Assert.DoesNotContain(await ctx.Store.TrackWakes.ListAsync(id, default),
            wake => wake.Kind == TrackWakeKinds.ReportEdited);

        var anchor = new ReadAnchor(original.DocRev, original.Blocks.ToDictionary(block => block.Id, block => block.Rev), true);
        var commit = await ctx.Kernel.CommitReportAsync(id, leadId, new(anchor,
            [new BlockOp.UpsertBlockOp(null, ReportBlockKind.Prose, "Follow-up.", null)]));
        Assert.Equal(original.DocRev + 1, commit.DocRev);
        var persisted = (await ctx.Store.LoadTrackAggregateAsync(id, default))!.Report;
        var persistedWidget = Assert.Single(persisted.Blocks, block => block.Kind == ReportBlockKind.Widget);
        Assert.True(normalized.HasSameContentAs(persistedWidget));
        Assert.Equal(widget.Rev, persistedWidget.Rev);
    }

    [Theory]
    [InlineData(252, true)]
    [InlineData(253, false)]
    public void RespectsBindingLengthLimit(int keyLength, bool migrates)
    {
        var key = new string('a', keyLength);
        var payload = JsonSerializer.SerializeToElement(new { use = "builtin:list", view = key });
        var block = new ReportBlock("b_legacy", 1, ReportBlockKind.Widget, null, null, payload);

        var upgraded = LegacyReportWidgets.UpgradeBlock(block, isMemory: false);

        if (!migrates)
        {
            Assert.Same(block, upgraded);
            return;
        }

        Assert.True(WidgetPayloadValidator.TryValidatePayload(upgraded.Payload, out _, out var error), error);
        Assert.Equal($"val:{key}", upgraded.Payload!.Value.GetProperty("from").GetString());
    }
}

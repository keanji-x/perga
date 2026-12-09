using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Perga.Contracts;
using Perga.Host.IntegrationTests.Fixtures;
using Perga.Kernel;
using Perga.Kernel.Events;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.ReportDoc;
using Perga.VcsKit;

namespace Perga.Host.IntegrationTests;

public sealed class LegacyReportHydrationTests
{
    [Fact]
    public async Task ReopenProjectsLegacyWidgetsWithoutWritingUntilReportCommit()
    {
        var directory = Directory.CreateTempSubdirectory("perga-legacy-report-");
        try
        {
            const string seed = """
                # Overview

                ```perga-block widget
                {"use":"builtin:list","view":"events","title":"Events"}
                ```

                ```perga-block widget
                {"use":"builtin:flow","view":"flow"}
                ```
                """;
            var source = $$"""
                export default defineTemplate({
                  id: "legacy-equity",
                  title: "Legacy equity",
                  before() { return Allow(); },
                  report: {
                    initialMarkdown: {{JsonSerializer.Serialize(seed)}},
                    views: { events: (_, kernel) => ({ items: [{ id: "event", title: kernel.trackId }] }) }
                  }
                });
                """;
            var oldReport = new ReportDocEngine().Parse(seed, docRev: 2);
            string trackId;
            string leadId;
            await using (var host = new PergaHostTestCluster(explicitDataDir: directory.FullName))
            {
                var store = host.Services.GetRequiredService<ITrackStore>();
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var area = await kernel.CreateAreaAsync(new("Legacy tracks"));
                var sample = await kernel.CreateTrackAsync(new(area.Id, Cwd: directory.FullName));
                trackId = $"trk_{Guid.NewGuid():N}";
                leadId = $"ses_{Guid.NewGuid():N}";
                var workspace = Directory.CreateDirectory(Path.Combine(directory.FullName, "legacy-workspace")).FullName;
                var spec = new WorkspaceSpec(DirectWorkspaceDriver.Id, workspace, [], null, null, workspace,
                    JsonSerializer.SerializeToElement(new { }));
                var track = sample.Track with
                {
                    Id = trackId,
                    TemplateId = "legacy-equity",
                    LeadSessionId = leadId,
                    Cwd = workspace,
                    WorkspaceDriver = DirectWorkspaceDriver.Id,
                    WorkspaceSpec = JsonSerializer.SerializeToElement(spec)
                };
                var lead = sample.Sessions.Single() with { Id = leadId, TrackId = trackId };
                await store.CreateTrackAsync(new(track, oldReport, source, lead, [], null, null, []), null, default);
            }

            await using (var reopened = new PergaHostTestCluster(explicitDataDir: directory.FullName))
            {
                var kernel = reopened.Services.GetRequiredService<IPergaKernel>();
                var store = reopened.Services.GetRequiredService<ITrackStore>();

                await using var db = new SqliteConnection($"Data Source={Path.Combine(directory.FullName, "perga.db")};Mode=ReadOnly;Pooling=False");
                await db.OpenAsync();
                await using var dataVersion = db.CreateCommand();
                dataVersion.CommandText = "PRAGMA data_version;";
                var beforeReads = await dataVersion.ExecuteScalarAsync();
                var eventTip = await store.GetEventTipIdAsync(default);

                var snapshot = await kernel.ReadReportSnapshotAsync(trackId, null, null, includeValues: true);
                Assert.Equal(oldReport.DocRev, snapshot.DocRev);
                AssertNormalized(snapshot.Blocks, oldReport);
                Assert.Equal(trackId, snapshot.Values!.Computed!.Value.GetProperty("events").GetProperty("items")[0]
                    .GetProperty("title").GetString());
                Assert.Throws<InvalidOperationException>(() => kernel.Templates.GetOrCompileSnapshot(source));

                var projected = await kernel.GetTrackViewsAsync(trackId);
                Assert.Empty(projected.Diagnostics);
                Assert.Equal(trackId, projected.Computed!.Value.GetProperty("events").GetProperty("items")[0]
                    .GetProperty("title").GetString());
                var current = await kernel.ReadReportAsync(trackId);
                Assert.Equal(oldReport.DocRev, current.DocRev);
                AssertNormalized(current.Blocks, oldReport);

                var persisted = (await store.LoadTrackAggregateAsync(trackId, default))!.Report;
                Assert.Equal(oldReport.DocRev, persisted.DocRev);
                Assert.Equal(oldReport.Blocks.Count, persisted.Blocks.Count);
                Assert.All(oldReport.Blocks.Zip(persisted.Blocks), pair => Assert.True(pair.First.HasSameContentAs(pair.Second)));
                Assert.Equal(beforeReads, await dataVersion.ExecuteScalarAsync());
                Assert.DoesNotContain(await store.ListEventsSinceAsync(eventTip, trackId, ct: default),
                    evt => evt.Kind == KernelEventKinds.ReportUpdated);
                Assert.DoesNotContain(await store.TrackWakes.ListAsync(trackId, default),
                    wake => wake.Kind == TrackWakeKinds.ReportEdited);

                var caller = await kernel.OpenMcpCallerAsync(leadId);
                var report = await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, caller, KernelMcpToolNames.ReportRead,
                    JsonSerializer.SerializeToElement(new { }));
                Assert.Equal(oldReport.DocRev, report.GetProperty("anchor").GetProperty("docRev").GetInt32());
                var receipt = await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, caller, KernelMcpToolNames.ReportCommit,
                    JsonSerializer.SerializeToElement(new
                    {
                        anchor = report.GetProperty("anchor"),
                        ops = new[] { new { op = "replace_section", sectionH1 = "Notes", markdown = "Still editable." } }
                    }));
                Assert.Equal(oldReport.DocRev + 1, receipt.GetProperty("docRev").GetInt32());
                var afterCommit = (await store.LoadTrackAggregateAsync(trackId, default))!.Report;
                AssertNormalized(afterCommit.Blocks, oldReport);
                var updated = Assert.Single(await store.ListEventsSinceAsync(eventTip, trackId, ct: default),
                    evt => evt.Kind == KernelEventKinds.ReportUpdated);
                Assert.Equal(oldReport.DocRev + 1, updated.Payload.GetProperty("docRev").GetInt32());
            }

            await using var again = new PergaHostTestCluster(explicitDataDir: directory.FullName);
            Assert.Equal(oldReport.DocRev + 1, (await again.Services.GetRequiredService<IPergaKernel>().ReadReportAsync(trackId)).DocRev);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    private static void AssertNormalized(IReadOnlyList<ReportBlock> blocks, ReportDocument original)
    {
        var widgets = blocks.Where(block => block.Kind == ReportBlockKind.Widget).ToArray();
        Assert.Equal(original.Blocks.Where(block => block.Kind == ReportBlockKind.Widget).Select(block => (block.Id, block.Rev)),
            widgets.Select(block => (block.Id, block.Rev)));
        Assert.Equal("val:events", widgets[0].Payload!.Value.GetProperty("from").GetString());
        Assert.Equal("Events", widgets[0].Payload!.Value.GetProperty("title").GetString());
        Assert.Equal("builtin:flow", widgets[1].Payload!.Value.GetProperty("use").GetString());
        Assert.Single(widgets[1].Payload!.Value.EnumerateObject());
        Assert.All(widgets, block => Assert.False(block.Payload!.Value.TryGetProperty("view", out _)));
    }
}

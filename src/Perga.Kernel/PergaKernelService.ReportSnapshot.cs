using System.Collections.ObjectModel;
using System.Data.Common;
using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel.Templates;
using Perga.PolicyVm;
using Perga.ReportDoc;

namespace Perga.Kernel;

public sealed partial class PergaKernelService
{
    public async Task<ReportSnapshot> ReadReportSnapshotAsync(
        string trackId, string? sectionH1, IReadOnlySet<string>? blockIds, bool includeTemplateViews, CancellationToken ct = default)
    {
        var snapshot = await _store.LoadTrackAggregateAsync(trackId, ct).ConfigureAwait(false)
            ?? throw KernelException.NotFound($"Track '{trackId}' not found.");
        var report = snapshot.Report;
        if (sectionH1 is not null || blockIds is not null)
        {
            report = report with
            {
                LeadingComment = string.Empty,
                Blocks = ReportBlockSelection.FilterBlocks(report.Blocks, sectionH1, blockIds)
            };
        }

        var track = snapshot.Track;
        var hasWidgets = report.Blocks.Any(block => block.Kind == ReportBlockKind.Widget);
        var policy = hasWidgets ? TrackSnapshotFacts.LoadPolicy(Templates, snapshot) : null;
        List<ReportLiveValueDiagnostics.Binding> bindings = [];
        var diagnostics = ReportWidgetValidator.Diagnose(report, policy, _policyVm, track.TemplateInputs, liveBindings: bindings);

        var viewNames = includeTemplateViews && track.TemplateId != MemoryTemplate.Id && policy is not null
            ? ReportBlockSelection.GetReferencedViews(report.Blocks)
            : [];
        var needsViews = viewNames.Count > 0;
        var needsCompute = bindings.Any(binding => binding.Root == "val") && snapshot.ComputeSource is not null;
        var needsRef = bindings.Any(binding => binding.Root == "ref");
        var needsMounts = needsViews || needsCompute || needsRef;
        var needsFacts = needsViews || needsCompute;
        TemplateViewsProjection? projection = null;
        if (needsMounts)
        {
            try
            {
                var mounts = await _store.ReadTrackMountsAsync(track.Id, ct).ConfigureAwait(false);
                var mounted = await TrackMountProjection.ResolveAsync(_store, track.Id, mounts, _policyVm, ct).ConfigureAwait(false);
                JsonElement facts = default;
                if (needsFacts)
                {
                    var schedules = _store.TrackSchedules is { } scheduleStore
                        ? await scheduleStore.ListForTrackAsync(track.Id, includeTerminal: true, ct).ConfigureAwait(false)
                        : [];
                    facts = TrackSnapshotFacts.Build(track, snapshot.Tasks, snapshot.Sessions, schedules,
                        hasWidgets ? policy : TrackSnapshotFacts.LoadPolicy(Templates, snapshot), _policyVm, ct);
                }
                var views = needsViews
                    ? _policyVm.ProjectViews(policy!, track.TemplateInputs, track.Data, facts, viewNames, mounted.Refs).Views
                    : ReadOnlyDictionary<string, JsonElement>.Empty;
                var compute = needsCompute && snapshot.ComputeSource is { } source
                    ? _policyVm.EvaluateCompute(source, track.Data, facts, track.TemplateInputs, mounted.Refs)
                    : null;
                projection = new TemplateViewsProjection(track.TemplateId ?? string.Empty, views,
                    ReadOnlyDictionary<string, string>.Empty, compute?.Error is { } error ? [new("$compute", error)] : [],
                    Computed: compute?.Computed, Refs: mounted.Refs, Mounts: mounted.Resolved);
            }
            catch (Exception ex) when (!needsViews &&
                ex is (DbException or IOException or UnauthorizedAccessException or TimeoutException
                    or InvalidOperationException or JsonException or KernelException))
            {
                bindings.RemoveAll(binding => binding.Root == "ref" || (needsCompute && binding.Root == "val"));
            }
        }
        if (bindings.Count > 0)
            ReportLiveValueDiagnostics.AppendWarnings(diagnostics, bindings, track.Data, projection);

        return new ReportSnapshot(
            report.DocRev,
            report.Summary,
            _reportEngine.RenderMarkdown(report, withMarkers: true),
            report.Blocks,
            diagnostics,
            track.TemplateId is not null || track.DataRev > 0 ? track.DataRev : null,
            projection is { Views.Count: > 0 } ? projection.Views : null);
    }
}

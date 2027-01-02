using System.Collections.ObjectModel;
using System.Data.Common;
using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel.Ports;
using Perga.Kernel.Templates;
using Perga.PolicyVm;
using Perga.ReportDoc;

namespace Perga.Kernel;

public sealed partial class PergaKernelService
{
    public async Task<ReportSnapshot> ReadReportSnapshotAsync(
        string trackId, string? sectionH1, IReadOnlySet<string>? blockIds, bool includeValues, CancellationToken ct = default)
    {
        var snapshot = await _store.LoadTrackAggregateAsync(trackId, ct).ConfigureAwait(false)
            ?? throw KernelException.NotFound($"Track '{trackId}' not found.");
        var track = snapshot.Track;
        if (track.AreaId == MemoryTrackBinding.SystemAreaId)
            throw KernelException.Forbidden("System Tracks are private.");
        var isMemory = track.TemplateId == MemoryTemplate.Id;
        var report = LegacyReportWidgets.Normalize(snapshot.Report, isMemory);
        if (sectionH1 is not null || blockIds is not null)
        {
            report = report with
            {
                LeadingComment = string.Empty,
                Blocks = ReportBlockSelection.FilterBlocks(report.Blocks, sectionH1, blockIds)
            };
        }

        var hasWidgets = report.Blocks.Any(block => block.Kind == ReportBlockKind.Widget);
        string? policyError = null;
        var policy = hasWidgets ? TrackSnapshotFacts.LoadPolicy(Templates, snapshot, out policyError) : null;
        List<ReportLiveValueDiagnostics.Binding> bindings = [];
        var diagnostics = ReportWidgetValidator.Diagnose(report, policy, liveBindings: bindings);

        var hasComputedBindings = bindings.Any(binding => binding.Root == "val");
        if (hasComputedBindings && !hasWidgets)
            policy = TrackSnapshotFacts.LoadPolicy(Templates, snapshot, out policyError);
        var needsCompute = hasComputedBindings &&
            (snapshot.ComputeSource is not null || (!isMemory && (policy?.Manifest.HasCompute == true || policyError is not null)));
        var needsRef = bindings.Any(binding => binding.Root == "ref");
        TemplateViewsProjection? projection = null;
        if (needsCompute || needsRef)
        {
            try
            {
                projection = await ProjectSnapshotBindingsAsync(snapshot, policy, policyError, needsCompute, ct).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is DbException or IOException or UnauthorizedAccessException or TimeoutException
                or InvalidOperationException or JsonException or KernelException)
            {
                bindings.RemoveAll(binding => binding.Root == "ref" || (needsCompute && binding.Root == "val"));
            }
        }
        ReportLiveValueDiagnostics.AppendWarnings(diagnostics, bindings, track.Data, projection);

        var values = includeValues && !isMemory && bindings.Any(binding => !binding.IsLink)
            ? (projection ?? new TemplateViewsProjection(track.TemplateId ?? string.Empty,
                ReadOnlyDictionary<string, string>.Empty, [], DataRev: track.DataRev, ComputeRev: track.ComputeRev)) with
            {
                Data = ReportBlockSelection.ProjectValues(track.Data, WidgetPaths("data")),
                Computed = ReportBlockSelection.ProjectValues(projection?.Computed, WidgetPaths("val")),
                Refs = ReportBlockSelection.ProjectValues(projection?.Refs, WidgetPaths("ref"))
            }
            : null;
        return new ReportSnapshot(
            report.DocRev,
            report.Summary,
            _reportEngine.RenderMarkdown(report, withMarkers: true),
            report.Blocks,
            diagnostics,
            track.TemplateId is not null || track.DataRev > 0 ? track.DataRev : null,
            values,
            report.PinnedMarkdown,
            report.PinnedRev);

        string[] WidgetPaths(string root) => bindings
            .Where(binding => !binding.IsLink && binding.Root == root)
            .Select(binding => binding.Destination[(root.Length + 1)..])
            .Distinct(StringComparer.Ordinal).ToArray();
    }

    private async Task<TemplateViewsProjection> ProjectSnapshotBindingsAsync(
        TrackAggregateSnapshot snapshot, CompiledPolicy? policy, string? policyError, bool needsCompute, CancellationToken ct)
    {
        var track = snapshot.Track;
        var mounts = await _store.ReadTrackMountsAsync(track.Id, ct).ConfigureAwait(false);
        var mounted = await TrackMountProjection.ResolveAsync(_store, track.Id, mounts, _policyVm, ct).ConfigureAwait(false);
        JsonElement? computed = null;
        List<TemplateViewDiagnostic> diagnostics = [];
        if (needsCompute)
        {
            var schedules = _store.TrackSchedules is { } scheduleStore
                ? await scheduleStore.ListForTrackAsync(track.Id, includeTerminal: true, ct).ConfigureAwait(false)
                : [];
            var facts = TrackSnapshotFacts.Build(track, snapshot.Tasks, snapshot.Sessions, schedules, policy, _policyVm, ct);
            var (values, computeDiagnostics) = ReportComputeProjection.Evaluate(
                _policyVm, track.TemplateId == MemoryTemplate.Id ? null : policy,
                snapshot.ComputeSource, track, track.Data, facts, mounted.Refs, ct);
            computed = values;
            if (policyError is not null)
                diagnostics.Add(new("$template_compute", policyError));
            diagnostics.AddRange(computeDiagnostics);
        }
        return new TemplateViewsProjection(track.TemplateId ?? string.Empty, ReadOnlyDictionary<string, string>.Empty,
            diagnostics, DataRev: track.DataRev, Computed: computed, ComputeRev: track.ComputeRev,
            Refs: mounted.Refs, SourceTrackIds: mounted.SourceTrackIds, Mounts: mounted.Resolved);
    }
}

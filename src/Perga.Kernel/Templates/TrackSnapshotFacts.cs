using System.Collections.ObjectModel;
using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel.Flow;
using Perga.Kernel.Ports;
using Perga.PolicyVm;

namespace Perga.Kernel.Templates;

internal static class TrackSnapshotFacts
{
    public static CompiledPolicy? LoadPolicy(ITemplateCatalog templates, TrackAggregateSnapshot snapshot, out string? error)
    {
        error = null;
        if (string.IsNullOrWhiteSpace(snapshot.TemplateSnapshotSource))
            return null;

        try
        {
            return templates.GetOrCompilePersistedSnapshot(snapshot.TemplateSnapshotSource);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // Snapshot compute and reads can proceed without a usable template.
            error = ex.Message;
            System.Diagnostics.Trace.TraceWarning("Could not load template snapshot for Track {0}: {1}", snapshot.Track.Id, ex.Message);
            return null;
        }
    }

    public static JsonElement Build(
        TrackDto track, IReadOnlyList<TaskDto> tasks, IReadOnlyList<AgentSessionDto> sessions,
        IReadOnlyList<TrackScheduleDto> schedules, CompiledPolicy? policy, IPolicyVm policyVm, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var sessionsById = sessions.ToDictionary(session => session.Id,
            session => session with { IsLead = session.Id == track.LeadSessionId }, StringComparer.Ordinal);
        var spec = TrackFlowParser.ParsePersisted(track.FlowSpecJson, track.FlowRev);
        var liveSpec = TrackFlowReconciler.SplitLiveSpec(spec, tasks).LiveSpec;
        var flow = TrackFlowProjector.BuildProjection(liveSpec, filePath: null, tasks, sessionsById, schedules,
            ReadOnlyDictionary<string, ActiveWatchState>.Empty,
            text =>
            {
                ct.ThrowIfCancellationRequested();
                return TemplateFlow.Interpolate(text, track.TemplateInputs, policy, policyVm);
            });
        return KernelFactsSnapshot.BuildKernelFactsSnapshot(track.Id, tasks, sessionsById, flow);
    }
}

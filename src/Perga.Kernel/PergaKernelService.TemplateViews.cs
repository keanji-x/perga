using System.Text.Json;
using Perga.PolicyVm;
using Perga.Contracts;

namespace Perga.Kernel;

public sealed partial class PergaKernelService
{
    public Task<TemplateViewsProjection> GetTrackViewsAsync(string trackId, CancellationToken ct = default) =>
        Actors.GetOrActivate(trackId).GetTemplateViewsAsync(ct);

    public Task<TrackMountsResult> ReadTrackMountsAsync(string trackId, CancellationToken ct = default, InteropPrincipal.Session? authorization = null) =>
        Actors.GetOrActivate(trackId).ReadTrackMountsAsync(ct, authorization);

    public Task<TrackMountsResult> SetTrackMountsAsync(string trackId, IReadOnlyList<TrackMountSpecDto> mounts, InteropPrincipal caller, CancellationToken ct = default) =>
        Actors.GetOrActivate(trackId).SetTrackMountsAsync(mounts, caller, ct);

    public Task<FlowSnapshotDto> GetTrackFlowAsync(string trackId, CancellationToken ct = default, InteropPrincipal.Session? authorization = null) =>
        authorization is not null && authorization.TrackId != trackId
            ? ObserveAsync(trackId, authorization, (model, _) =>
                model.FlowAsync(_options, model.Interpolator(Templates, _policyVm), ct), ct, flow: true)
            : Actors.GetOrActivate(trackId).GetFlowSnapshotAsync(ct, authorization);

    public Task<FlowCommitResultDto> CommitTrackFlowAsync(
        string trackId,
        bool dryRun,
        long? expectedFlowRev,
        InteropPrincipal caller,
        CancellationToken ct = default,
        string? content = null,
        JsonElement? opsJson = null) =>
        Actors.GetOrActivate(trackId).CommitFlowAsync(dryRun, expectedFlowRev, caller, ct, content, opsJson);

    public Task<FlowNodeControlResultDto> ControlTrackFlowNodeAsync(string trackId, string nodeId, FlowNodeControlRequest request,
        InteropPrincipal caller, CancellationToken ct) =>
        Actors.GetOrActivate(trackId).ControlFlowNodeAsync(nodeId, request, caller, ct);

    public Task<TrackComputeSnapshot> ReadTrackComputeAsync(
        string trackId, CancellationToken ct = default, InteropPrincipal.Session? authorization = null) =>
        Actors.GetOrActivate(trackId).ReadTrackComputeAsync(ct, authorization);

    public Task<TrackComputeResult> SetTrackComputeAsync(
        string trackId, string? code = null, bool clear = false, long? expectedComputeRev = null,
        string? callerSessionId = null, CancellationToken ct = default, InteropPrincipal.Session? authorization = null) =>
        Actors.GetOrActivate(trackId).SetTrackComputeAsync(code, clear, expectedComputeRev, callerSessionId, ct, authorization);

    public Task<TrackDataPatchResult> PatchTrackDataAsync(
        string trackId,
        JsonElement patch,
        string source,
        string? callerSessionId = null,
        CancellationToken ct = default,
        long? expectedDataRev = null,
        string? expectedPolicyGeneration = null, InteropPrincipal.Session? authorization = null) =>
        Actors.GetOrActivate(trackId).PatchTemplateDataAsync(patch, source, callerSessionId, ct, expectedDataRev, expectedPolicyGeneration, authorization);
}

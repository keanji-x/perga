using System.Collections.ObjectModel;
using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel.Events;
using Perga.Kernel.Internal;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.Kernel.Templates;
using Perga.PolicyVm;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    private string? _computeSource;

    public Task<TemplateViewsProjection> GetTemplateViewsAsync(CancellationToken ct = default) =>
        EnqueueAsync(_ => GetTemplateViewsCoreAsync(ct), ct);

    private async Task<TemplateViewsProjection> GetTemplateViewsCoreAsync(
        CancellationToken ct, bool includeWidgetAssets = true, bool includeCompute = true,
        bool includeMounts = true, bool includeFlow = true)
    {
        await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
        if (includeWidgetAssets && _memoryBinding is not null)
            await EnsureMemoryTemplateCoreAsync(ct).ConfigureAwait(false);
        var flow = includeFlow ? await BuildFlowProjectionCoreAsync(ct).ConfigureAwait(false) : null;
        var facts = flow is not null ? BuildViewFactsCore(flow) : default;
        var mounts = includeMounts
            ? await TrackMountProjection.ResolveAsync(_store, TrackId, _mounts, _policyVm, ct).ConfigureAwait(false)
            : null;
        JsonElement? computed = null;
        List<TemplateViewDiagnostic> diagnostics = [.. mounts?.Diagnostics ?? []];
        if (includeCompute)
        {
            var templateTrack = await ProjectMemoryDataCoreAsync(ct).ConfigureAwait(false);
            var (values, computeDiagnostics) = ReportComputeProjection.Evaluate(
                _policyVm, _policy, _computeSource, _track, templateTrack.Data, facts, mounts?.Refs ?? default, ct,
                isMemory: _memoryBinding is not null);
            computed = values;
            if (_policyUnavailableReason is { } reason)
                diagnostics.Add(new("$template_compute", reason));
            diagnostics.AddRange(computeDiagnostics);
        }
        return new TemplateViewsProjection(
            _track.TemplateId ?? string.Empty,
            includeWidgetAssets && _policy is { } policy ? _policyVm.GetBundledWidgets(policy) : ReadOnlyDictionary<string, string>.Empty,
            diagnostics,
            DataRev: _track.DataRev,
            FlowRev: _track.FlowRev,
            Flow: flow is not null ? JsonHelpers.ToElement(flow) : null,
            Data: _track.Data,
            Computed: computed,
            ComputeRev: _track.ComputeRev,
            Refs: mounts?.Refs,
            SourceTrackIds: mounts?.SourceTrackIds,
            Mounts: mounts?.Resolved);
    }

    public Task<TrackComputeSnapshot> ReadTrackComputeAsync(CancellationToken ct, InteropPrincipal.Session? authorization) =>
        EnqueueAsync(async _ =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            RequireMcpAuthorizationCore(authorization);
            var compute = _computeSource is { } source
                ? await EvaluateMountedComputeCoreAsync(source, ct).ConfigureAwait(false)
                : null;
            return new TrackComputeSnapshot(_track.ComputeRev, _computeSource, _track.Data, _track.DataRev,
                compute?.Computed, compute?.Error);
        }, ct);

    public Task<TrackComputeResult> SetTrackComputeAsync(
        string? code, bool clear, long? expectedComputeRev, string? callerSessionId,
        CancellationToken ct, InteropPrincipal.Session? authorization)
    {
        if ((code is null) == !clear)
            throw KernelException.InvalidArgument("Supply either code or clear: true.");
        return EnqueueAsync(async _ =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            RequireTrackComputeWriteCore(expectedComputeRev, callerSessionId, authorization);
            return await PersistTrackComputeCoreAsync(code, ct, authorization).ConfigureAwait(false);
        }, ct);
    }

    private void RequireTrackComputeWriteCore(
        long? expectedComputeRev, string? callerSessionId, InteropPrincipal.Session? authorization)
    {
        RequireMcpAuthorizationCore(authorization);
        RequireMutableTemplateCore();
        if ((authorization?.SessionId ?? callerSessionId) is { } sessionId)
        {
            var caller = RequireGovernanceSessionCore(sessionId, KernelMcpToolNames.ComputeSet);
            if (caller.Id != _track.LeadSessionId || caller.ArchivedAtMs is not null)
                throw KernelException.Forbidden("Only the current Track Lead can set compute.");
        }

        if (_track.ClosedAtMs is not null || _closingTrack || _deletingTrack)
            throw KernelException.Conflict("Cannot set compute on a closed Track.");
        if (expectedComputeRev is < 0)
            throw KernelException.InvalidArgument("expectedComputeRev must be a non-negative integer.");
        if (expectedComputeRev is { } expected && expected != _track.ComputeRev)
            throw KernelException.Conflict($"Compute revision conflict: expected {expected}, current {_track.ComputeRev}.");
    }

    private async Task<TrackComputeResult> PersistTrackComputeCoreAsync(
        string? source, CancellationToken ct, InteropPrincipal.Session? authorization)
    {
        ComputeEvaluationResult? compute = null;
        if (source is not null)
        {
            compute = await EvaluateMountedComputeCoreAsync(source, ct).ConfigureAwait(false);
            if (!compute.Ok)
                throw KernelException.InvalidArgument($"Compute validation failed: {compute.Error}");
        }

        var next = _track with { HasCompute = source is not null, ComputeRev = checked(_track.ComputeRev + 1), UpdatedAtMs = NowMs() };
        var evt = CreateDataTrackUpdatedEventCore(next);
        await _eventHub.EnsureInitializedFromStoreAsync(_store, ct).ConfigureAwait(false);
        await _store.UpdateTrackComputeAndEmitAsync(next, source, evt, ct, CaptureMcpWriteFenceCore(authorization)).ConfigureAwait(false);
        _track = next;
        _computeSource = source;
        await _eventHub.PublishSyncedAfterStoreWriteAsync(_store, evt, CancellationToken.None).ConfigureAwait(false);
        return new TrackComputeResult(true, next.ComputeRev, next.HasCompute, compute?.Computed);
    }

    private JsonElement BuildViewFactsCore(FlowProjectionDto flow) =>
        KernelFactsSnapshot.BuildKernelFactsSnapshot(TrackId, _taskCoordinator.Snapshot(), _sessions, flow);

    private async Task<ComputeEvaluationResult> EvaluateMountedComputeCoreAsync(string source, CancellationToken ct)
    {
        var facts = BuildViewFactsCore(await BuildFlowProjectionCoreAsync(ct).ConfigureAwait(false));
        var mounts = await TrackMountProjection.ResolveAsync(_store, TrackId, _mounts, _policyVm, ct).ConfigureAwait(false);
        return _policyVm.EvaluateCompute(source, _track.Data, facts, _track.TemplateInputs, mounts.Refs, ct);
    }

    public Task<TrackDataPatchResult> PatchTemplateDataAsync(
        JsonElement patch,
        string source,
        string? callerSessionId = null,
        CancellationToken ct = default,
        long? expectedDataRev = null,
        string? expectedPolicyGeneration = null, InteropPrincipal.Session? authorization = null) =>
        EnqueueAsync(async _ =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            RequireMcpAuthorizationCore(authorization);
            if (expectedPolicyGeneration is not null && _policyGeneration != expectedPolicyGeneration)
                throw KernelException.PolicyDenied("Active policy changed after data patch authorization.");

            if (!string.IsNullOrWhiteSpace(callerSessionId))
            {
                var caller = RequireSessionCore(callerSessionId);
                if (_taskCoordinator.TryGetActiveOwningTaskCore(caller.Id) is { Access: AccessMode.ReadOnly })
                    throw KernelException.PolicyDenied("Read-only bound worker sessions cannot patch Track data.");
            }

            if (expectedDataRev is { } expected && expected != _track.DataRev)
                throw KernelException.Conflict($"Data revision conflict: expected {expected}, current {_track.DataRev}.");

            if (PrepareTrackDataWriteCore(patch, source) is { } write)
            {
                await _eventHub.EnsureInitializedFromStoreAsync(_store, ct).ConfigureAwait(false);
                await _store.UpdateTrackAndEmitAsync(write.Track, write.Event, ct, writeData: true,
                    beforeWrite: CaptureMcpWriteFenceCore(authorization)).ConfigureAwait(false);
                ApplyTrackDataWriteCore(write);
                await _eventHub.PublishSyncedAfterStoreWriteAsync(_store, write.Event, CancellationToken.None).ConfigureAwait(false);
            }

            return new TrackDataPatchResult(true, _track.DataRev, _track.Data);
        }, ct);

    private TrackDataWrite? PrepareTrackDataWriteCore(JsonElement patch, string source, FlowDataIntoSpecDto? into = null)
    {
        RequireMutableTemplateCore();
        if (_track.ClosedAtMs is not null || _closingTrack || _deletingTrack)
            throw KernelException.Conflict("Cannot patch data on a closed Track.");
        if (_policyUnavailableReason is { } reason)
            throw KernelException.PolicyDenied(reason);

        var nowIso = _timeProvider.GetUtcNow().ToString("O");
        source = string.IsNullOrWhiteSpace(source) ? "system" : source;
        DataPatchValidationResult result;
        try
        {
            result = _policy is { } policy
                ? _policyVm.ValidateAndPatchData(policy, _track.TemplateInputs, _track.Data, patch,
                    _taskCoordinator.Snapshot().Select(t => t.TaskKey).Distinct(StringComparer.Ordinal).ToArray(), nowIso, source, into)
                : _policyVm.PatchSchemalessData(_track.Data, patch, nowIso, source, into);
        }
        catch (Exception ex) when (ex is InvalidOperationException or JsonException or ArgumentException)
        {
            throw KernelException.InvalidArgument($"Track data could not be validated: {ex.Message}");
        }

        if (!result.Valid)
        {
            var detail = string.Join("; ", result.Errors.Select(e =>
                $"{(string.IsNullOrEmpty(e.Path) ? "$" : e.Path)}: {e.Message}"));
            throw KernelException.InvalidArgument($"Track data failed schema validation: {detail}");
        }

        if (result.NextData.ValueKind == JsonValueKind.Undefined || JsonElement.DeepEquals(_track.Data, result.NextData))
            return null;

        var next = _track with { Data = result.NextData.Clone(), DataRev = checked(_track.DataRev + 1), UpdatedAtMs = NowMs() };
        return new TrackDataWrite(next, CreateDataTrackUpdatedEventCore(next));
    }

    private EventEnvelopeDto CreateDataTrackUpdatedEventCore(TrackDto track) =>
        new(null, track.AreaId, TrackId, KernelEventKinds.TrackUpdated,
            JsonHelpers.ToElement(TemplatePresentation.Project(track, _policy, _policyVm)), track.UpdatedAtMs);

    private void ApplyTrackDataWriteCore(TrackDataWrite write)
    {
        _track = write.Track;
        if (_policy?.Manifest.HasBefore == true)
            _policyGeneration = Guid.NewGuid().ToString("N");
    }
}

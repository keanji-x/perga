using Perga.Contracts;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.Kernel.Templates;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    private const int MaxTrackMounts = 32;
    private IReadOnlyList<TrackMountSpecDto> _mounts = [];

    public Task<TrackMountsResult> ReadTrackMountsAsync(CancellationToken ct, InteropPrincipal.Session? authorization) =>
        EnqueueAsync(async _ =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            RequireMcpAuthorizationCore(authorization);
            var projection = await TrackMountProjection.ResolveAsync(_store, TrackId, _mounts, _policyVm, ct).ConfigureAwait(false);
            return new TrackMountsResult(true, [.. _mounts], projection.Resolved);
        }, ct);

    public Task<TrackMountsResult> SetTrackMountsAsync(
        IReadOnlyList<TrackMountSpecDto> mounts, InteropPrincipal caller, CancellationToken ct) =>
        EnqueueAsync(async _ =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            if (caller is not (InteropPrincipal.Human or InteropPrincipal.Session))
                throw KernelException.Forbidden("Setting mounts requires a human or Track Lead session.");
            var authorization = caller as InteropPrincipal.Session;
            RequireMcpAuthorizationCore(authorization);
            if (authorization is not null)
            {
                var session = RequireGovernanceSessionCore(authorization.SessionId, KernelMcpToolNames.MountSet);
                if (session.Id != _track.LeadSessionId || session.ArchivedAtMs is not null)
                    throw KernelException.Forbidden("Only the current Track Lead can set mounts.");
            }

            if (_track.AreaId == MemoryTrackBinding.SystemAreaId)
                throw KernelException.Forbidden("System Memory Tracks cannot set fact mounts.");
            if (_track.ClosedAtMs is not null || _closingTrack || _deletingTrack)
                throw KernelException.Conflict("Cannot set mounts on a closed Track.");

            var nextMounts = ValidateTrackMounts(mounts);
            var projection = await TrackMountProjection.ResolveAsync(_store, TrackId, nextMounts, _policyVm, ct).ConfigureAwait(false);
            var next = _track with { UpdatedAtMs = NowMs() };
            var evt = CreateDataTrackUpdatedEventCore(next);
            await _eventHub.EnsureInitializedFromStoreAsync(_store, ct).ConfigureAwait(false);
            var fence = CaptureMcpWriteFenceCore(authorization);
            await _store.ReplaceTrackMountsAndEmitAsync(next, nextMounts, evt, ct,
                fence is null ? null : _ =>
                {
                    fence();
                    return Task.CompletedTask;
                }).ConfigureAwait(false);
            _track = next;
            _mounts = nextMounts;
            await _eventHub.PublishSyncedAfterStoreWriteAsync(_store, evt, CancellationToken.None).ConfigureAwait(false);
            return new TrackMountsResult(true, [.. _mounts], projection.Resolved);
        }, ct);

    private IReadOnlyList<TrackMountSpecDto> ValidateTrackMounts(IReadOnlyList<TrackMountSpecDto> mounts)
    {
        if (mounts is null || mounts.Count > MaxTrackMounts)
            throw KernelException.InvalidArgument($"'mounts' must be an array of at most {MaxTrackMounts} mounts.");

        var names = new HashSet<string>(StringComparer.Ordinal);
        var normalized = new List<TrackMountSpecDto>(mounts.Count);
        foreach (var mount in mounts)
        {
            if (mount?.Name is not { } name || name == "_meta" || !DataPath.IsValidSegment(name) || !names.Add(name))
                throw KernelException.InvalidArgument("Mount names must be unique safe path segments other than '_meta'.");
            if (mount.SourceTrackId?.Trim() is not { Length: > 0 and <= 128 } sourceId || sourceId == TrackId)
                throw KernelException.InvalidArgument("sourceTrackId must be 1 to 128 characters and refer to another Track.");
            if (mount.Path is not null && !DataPath.TryParseReadablePath(mount.Path, out _))
                throw KernelException.InvalidArgument($"Invalid source path for mount '{name}'.");
            if (!Enum.IsDefined(mount.Source))
                throw KernelException.InvalidArgument($"Invalid source for mount '{name}'.");
            normalized.Add(mount with { SourceTrackId = sourceId });
        }
        return normalized.OrderBy(mount => mount.Name, StringComparer.Ordinal).ToArray();
    }
}

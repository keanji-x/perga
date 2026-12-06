using System.Globalization;
using System.Text;
using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel.Ports;
using Perga.PolicyVm;

namespace Perga.Kernel.Templates;

internal sealed record TrackMountProjection(
    JsonElement Refs,
    IReadOnlyList<string> SourceTrackIds,
    IReadOnlyList<TrackMountResolutionDto> Resolved)
{
    private const int MaxMountDepth = 2;
    private const int MaxUpstreamComputeEvaluations = 32;
    private const int MaxUpstreamWallTimeMs = 1000;
    private static readonly TrackMountProjection Empty = new(JsonSerializer.SerializeToElement(new { }), [], []);

    public IEnumerable<TemplateViewDiagnostic> Diagnostics => Resolved
        .Where(mount => mount.Diagnostic is not null)
        .Select(mount => new TemplateViewDiagnostic($"$mount:{mount.Name}", mount.Diagnostic!));

    public static async Task<TrackMountProjection> ResolveAsync(
        ITrackStore store, string consumerTrackId, IReadOnlyList<TrackMountSpecDto> mounts,
        IPolicyVm policyVm, CancellationToken ct)
    {
        if (mounts.Count == 0)
            return Empty;

        using var deadline = mounts.Any(mount => mount.Source == TrackMountSource.Val)
            ? CancellationTokenSource.CreateLinkedTokenSource(ct)
            : null;
        deadline?.CancelAfter(MaxUpstreamWallTimeMs);
        var resolver = new Resolver(store, policyVm, consumerTrackId, ct, deadline?.Token ?? ct);
        var scope = await resolver.ResolveScopeAsync(mounts, depth: 0, ct).ConfigureAwait(false);
        return new(scope.Refs, resolver.SourceTrackIds, scope.Resolved);
    }

    private sealed record MountScope(
        JsonElement Refs, IReadOnlyList<TrackMountResolutionDto> Resolved, string? DependencyError);

    private sealed record DerivedValue(
        TrackDto? Track, JsonElement? Computed = null, string? Error = null, bool DependencyFailed = false)
    {
        public long? EffectiveUpdatedAtMs { get; init; } = Track?.UpdatedAtMs;
    }

    private sealed class Resolver(
        ITrackStore store, IPolicyVm policyVm, string consumerTrackId,
        CancellationToken requestToken, CancellationToken budgetToken)
    {
        private readonly SortedSet<string> _sourceTrackIds = new(StringComparer.Ordinal);
        private readonly HashSet<string> _visiting = new(StringComparer.Ordinal) { consumerTrackId };
        private readonly Dictionary<string, TrackFactSnapshot?> _facts = new(StringComparer.Ordinal);
        private readonly Dictionary<(string TrackId, int Depth), DerivedValue> _computed = new();
        private int _computeEvaluations;

        public IReadOnlyList<string> SourceTrackIds => [.. _sourceTrackIds];

        public async Task<MountScope> ResolveScopeAsync(
            IReadOnlyList<TrackMountSpecDto> mounts, int depth, CancellationToken ct)
        {
            if (mounts.Count == 0)
                return new(Empty.Refs, [], null);

            DiscoverSourceTrackIds(mounts);

            if (depth < MaxMountDepth)
                await ReadFactSnapshotsAsync(mounts, ct).ConfigureAwait(false);

            var resolved = new List<TrackMountResolutionDto>(mounts.Count);
            var refs = new StringBuilder("{");
            string? dependencyError = null;
            foreach (var mount in mounts)
            {
                ct.ThrowIfCancellationRequested();
                var resolution = new TrackMountResolutionDto(
                    mount.Name, mount.SourceTrackId, mount.Path, TrackMountStatus.Ready, Source: mount.Source);
                JsonElement? rawValue = null;
                string? failure = null;
                if (mount.Source == TrackMountSource.Val && _visiting.Contains(mount.SourceTrackId))
                {
                    failure = "Mount cycle detected.";
                    dependencyError ??= failure;
                }
                else if (depth >= MaxMountDepth)
                {
                    failure = $"Mount dependency depth exceeds maximum ({MaxMountDepth}).";
                    dependencyError ??= failure;
                }
                else if (mount.Source == TrackMountSource.Val)
                {
                    var upstream = await EvaluateUpstreamAsync(mount.SourceTrackId, depth + 1).ConfigureAwait(false);
                    if (upstream.Track is { } track)
                    {
                        resolution = resolution with
                        {
                            SourceTitle = track.Title, DataRev = track.DataRev, ComputeRev = track.ComputeRev,
                            UpdatedAtMs = upstream.EffectiveUpdatedAtMs, SourceClosed = track.ClosedAtMs is not null
                        };
                    }
                    rawValue = upstream.Computed;
                    failure = upstream.Error;
                    if (upstream.DependencyFailed)
                        dependencyError ??= failure;
                }
                else if (_facts[mount.SourceTrackId] is { } fact)
                {
                    resolution = resolution with
                    {
                        SourceTitle = fact.Title, DataRev = fact.DataRev, UpdatedAtMs = fact.UpdatedAtMs,
                        SourceClosed = fact.ClosedAtMs is not null
                    };
                    rawValue = fact.Data;
                }

                if (failure is not null)
                    resolution = resolution with { Status = TrackMountStatus.Error, Diagnostic = failure };
                else if (rawValue is not { } source)
                {
                    resolution = resolution with
                    {
                        Status = TrackMountStatus.MissingTrack,
                        Diagnostic = $"Mounted Track '{mount.SourceTrackId}' was not found."
                    };
                }
                else if (!TryResolvePath(source, mount.Path, out var value))
                {
                    resolution = resolution with
                    {
                        Status = TrackMountStatus.MissingPath,
                        Diagnostic = $"Path '{mount.Path}' not found in mounted Track '{resolution.SourceTitle}'."
                    };
                }
                else if (!TryAppendRef(refs, mount.Name, value))
                {
                    resolution = resolution with
                    {
                        Status = TrackMountStatus.Error,
                        Diagnostic = $"Mount '{mount.Name}' exceeds the combined fact budget ({PolicyVm.PolicyVm.MaxSandboxDataChars} characters)."
                    };
                }
                resolved.Add(resolution);
            }

            using var doc = JsonDocument.Parse(refs.Append('}').ToString(), new JsonDocumentOptions { MaxDepth = 65 });
            return new(doc.RootElement.Clone(), resolved, dependencyError);
        }

        private void DiscoverSourceTrackIds(IReadOnlyList<TrackMountSpecDto> mounts)
        {
            foreach (var mount in mounts)
            {
                if (mount.SourceTrackId != consumerTrackId)
                    _sourceTrackIds.Add(mount.SourceTrackId);
            }
        }

        private async Task ReadFactSnapshotsAsync(IReadOnlyList<TrackMountSpecDto> mounts, CancellationToken ct)
        {
            var ids = mounts
                .Where(mount => mount.Source == TrackMountSource.Data && !_facts.ContainsKey(mount.SourceTrackId))
                .Select(mount => mount.SourceTrackId).Distinct(StringComparer.Ordinal).ToArray();
            if (ids.Length == 0)
                return;

            var snapshots = await store.ReadTrackFactSnapshotsAsync(ids, ct).ConfigureAwait(false);
            foreach (var id in ids)
                _facts.Add(id, snapshots.GetValueOrDefault(id));
        }

        private async Task<DerivedValue> EvaluateUpstreamAsync(string sourceTrackId, int depth)
        {
            var key = (sourceTrackId, depth);
            if (_computed.TryGetValue(key, out var cached))
                return cached;

            TrackDto? track = null;
            _visiting.Add(sourceTrackId);
            try
            {
                budgetToken.ThrowIfCancellationRequested();
                var snapshot = await store.ReadTrackComputeSnapshotAsync(sourceTrackId, budgetToken).ConfigureAwait(false);
                if (snapshot is null)
                {
                    budgetToken.ThrowIfCancellationRequested();
                    return _computed[key] = new(null);
                }

                track = snapshot.Track;
                if (depth < MaxMountDepth)
                    DiscoverSourceTrackIds(snapshot.Mounts);
                budgetToken.ThrowIfCancellationRequested();
                if (string.IsNullOrWhiteSpace(snapshot.ComputeSource))
                    return _computed[key] = new(track, Error: $"Mounted Track '{track.Title}' has no compute module.");

                var scope = await ResolveScopeAsync(snapshot.Mounts, depth, budgetToken).ConfigureAwait(false);
                // A traversal error depends on the active path and must not be memoized.
                if (scope.DependencyError is { } dependencyError)
                    return new(track, Error: dependencyError, DependencyFailed: true);

                if (_computeEvaluations >= MaxUpstreamComputeEvaluations)
                    return new(track, Error: $"Mount dependency compute budget ({MaxUpstreamComputeEvaluations} evaluations) exceeded.",
                        DependencyFailed: true);

                var facts = TrackSnapshotFacts.Build(track, snapshot.Tasks, snapshot.Sessions, snapshot.Schedules,
                    policy: null, policyVm, budgetToken);
                budgetToken.ThrowIfCancellationRequested();
                _computeEvaluations++;
                var result = policyVm.EvaluateCompute(snapshot.ComputeSource, track.Data, facts, track.TemplateInputs,
                    scope.Refs, budgetToken);
                budgetToken.ThrowIfCancellationRequested();
                if (result is not { Ok: true, Computed: { } computed })
                    return _computed[key] = new(track, Error: result.Error ?? $"Mounted Track '{track.Title}' compute failed.");

                var latestDependencyUpdate = scope.Resolved
                    .Where(mount => mount.Status == TrackMountStatus.Ready)
                    .Max(mount => mount.UpdatedAtMs);
                return _computed[key] = new(track, computed)
                {
                    EffectiveUpdatedAtMs = Math.Max(track.UpdatedAtMs, latestDependencyUpdate ?? track.UpdatedAtMs)
                };
            }
            catch (OperationCanceledException) when (!requestToken.IsCancellationRequested && budgetToken.IsCancellationRequested)
            {
                // Preserve refresh dependencies for publishers skipped by the shared deadline.
                if (track is null && depth < MaxMountDepth)
                {
                    var mounts = await store.ReadTrackMountsAsync(sourceTrackId, requestToken).ConfigureAwait(false);
                    DiscoverSourceTrackIds(mounts);
                }
                return new(track, Error: $"Mount dependency time budget ({MaxUpstreamWallTimeMs}ms) exceeded.",
                    DependencyFailed: true);
            }
            finally
            {
                _visiting.Remove(sourceTrackId);
            }
        }
    }

    private static bool TryAppendRef(StringBuilder refs, string name, JsonElement value)
    {
        var key = JsonSerializer.Serialize(name);
        var raw = value.GetRawText();
        var separator = refs.Length > 1 ? "," : "";
        if (refs.Length + separator.Length + key.Length + 1 + raw.Length + 1 > PolicyVm.PolicyVm.MaxSandboxDataChars)
            return false;

        refs.Append(separator).Append(key).Append(':').Append(raw);
        return true;
    }

    private static bool TryResolvePath(JsonElement data, string? path, out JsonElement value)
    {
        value = data;
        if (path is null)
            return true;
        if (!DataPath.TryParseReadablePath(path, out var segments))
            return false;

        return TryResolvePath(data, segments, out value);
    }

    internal static bool TryResolvePath(JsonElement data, string[] segments, out JsonElement value)
    {
        value = data;
        foreach (var key in segments)
        {
            if (value.ValueKind == JsonValueKind.Object && value.TryGetProperty(key, out var child))
                value = child;
            else if (value.ValueKind == JsonValueKind.Array && (key.Length == 1 || key[0] != '0') &&
                     int.TryParse(key, NumberStyles.None, CultureInfo.InvariantCulture, out var index) &&
                     index >= 0 && index < value.GetArrayLength())
                value = value[index];
            else
                return false;
        }
        return true;
    }
}

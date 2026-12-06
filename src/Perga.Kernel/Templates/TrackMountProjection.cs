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
    private static readonly TrackMountProjection Empty = new(JsonSerializer.SerializeToElement(new { }), [], []);

    public IEnumerable<TemplateViewDiagnostic> Diagnostics => Resolved
        .Where(mount => mount.Diagnostic is not null)
        .Select(mount => new TemplateViewDiagnostic($"$mount:{mount.Name}", mount.Diagnostic!));

    public static async Task<TrackMountProjection> ResolveAsync(
        ITrackStore store, IReadOnlyList<TrackMountSpecDto> mounts, CancellationToken ct)
    {
        if (mounts.Count == 0)
            return Empty;

        var sourceIds = mounts.Select(mount => mount.SourceTrackId).Distinct(StringComparer.Ordinal).ToArray();
        var snapshots = await store.ReadTrackFactSnapshotsAsync(sourceIds, ct).ConfigureAwait(false);
        var resolved = new List<TrackMountResolutionDto>(mounts.Count);
        var refs = new StringBuilder("{");
        foreach (var mount in mounts)
        {
            var resolution = new TrackMountResolutionDto(mount.Name, mount.SourceTrackId, mount.Path, TrackMountStatus.Ready);
            if (!snapshots.TryGetValue(mount.SourceTrackId, out var snapshot))
            {
                resolved.Add(resolution with
                {
                    Status = TrackMountStatus.MissingTrack,
                    Diagnostic = $"Mounted Track '{mount.SourceTrackId}' was not found."
                });
                continue;
            }

            resolution = resolution with
            {
                SourceTitle = snapshot.Title, DataRev = snapshot.DataRev, UpdatedAtMs = snapshot.UpdatedAtMs,
                SourceClosed = snapshot.ClosedAtMs is not null
            };
            if (!TryResolvePath(snapshot.Data, mount.Path, out var value))
            {
                resolved.Add(resolution with
                {
                    Status = TrackMountStatus.MissingPath,
                    Diagnostic = $"Path '{mount.Path}' not found in mounted Track '{snapshot.Title}'."
                });
                continue;
            }

            var key = JsonSerializer.Serialize(mount.Name);
            var raw = value.GetRawText();
            var separator = refs.Length > 1 ? "," : "";
            if (refs.Length + separator.Length + key.Length + 1 + raw.Length + 1 > PolicyVm.PolicyVm.MaxSandboxDataChars)
            {
                resolved.Add(resolution with
                {
                    Status = TrackMountStatus.Error,
                    Diagnostic = $"Mount '{mount.Name}' exceeds the combined fact budget ({PolicyVm.PolicyVm.MaxSandboxDataChars} characters)."
                });
                continue;
            }

            refs.Append(separator).Append(key).Append(':').Append(raw);
            resolved.Add(resolution);
        }

        using var doc = JsonDocument.Parse(refs.Append('}').ToString(), new JsonDocumentOptions { MaxDepth = 65 });
        return new(doc.RootElement.Clone(), sourceIds, resolved);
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

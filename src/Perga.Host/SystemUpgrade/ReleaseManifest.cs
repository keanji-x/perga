using System.Collections.Frozen;
using System.Text.Json;
using System.Text.RegularExpressions;
using Perga.Kernel;

namespace Perga.Host.SystemUpgrade;

internal sealed record ReleaseManifest(string ReleaseId, string WebBuildId, int SchemaVersion,
    IReadOnlyDictionary<string, string> Components)
{
    private static readonly string[] ComponentNames = ["host", "web", "templates", "termBridge"];

    internal static bool IsReleaseId(string? id) =>
        id is not null && Regex.IsMatch(id, @"\A[A-Za-z0-9][A-Za-z0-9._-]{0,127}\z");

    internal static ReleaseManifest Parse(ReadOnlyMemory<byte> json)
    {
        try
        {
            using var document = JsonDocument.Parse(json);
            var manifest = document.RootElement;
            var schema = manifest.GetProperty("schemaVersion").GetInt32();
            if (manifest.GetProperty("formatVersion").GetInt32() != 1 || schema < 0 ||
                manifest.GetProperty("releaseId").GetString() is not { } id || !IsReleaseId(id) ||
                manifest.GetProperty("webBuildId").GetString() is not { } webId || string.IsNullOrWhiteSpace(webId))
                throw KernelException.InvalidArgument("Invalid release manifest.");

            var components = manifest.GetProperty("components");
            if (components.EnumerateObject().Count() != ComponentNames.Length)
                throw KernelException.InvalidArgument("Invalid manifest components.");
            var hashes = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var name in ComponentNames)
            {
                if (components.GetProperty(name).GetString() is not { } hash || !Regex.IsMatch(hash, @"\A[0-9a-f]{64}\z"))
                    throw KernelException.InvalidArgument("Invalid manifest components.");
                hashes.Add(name, hash);
            }
            return new(id, webId, schema, hashes.ToFrozenDictionary(StringComparer.Ordinal));
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException or FormatException or KeyNotFoundException)
        {
            throw KernelException.InvalidArgument("Invalid release manifest.");
        }
    }

    internal string[] ChangesFrom(ReleaseManifest current) =>
        ComponentNames.Where(name => Components[name] != current.Components[name]).ToArray();
}

using System.Collections;
using System.Diagnostics;

namespace Perga.Processes;

/// <summary>
/// Isolates child subprocesses from Perga Host configuration and launcher handles
/// while keeping the caller's normal OS, network, VCS, and toolchain environment intact.
/// </summary>
public static class ChildProcessEnvironment
{
    private static readonly StringComparer NameComparer =
        OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;

    private static readonly string[] ReservedPrefixes =
    [
        "PERGA_",
        "PERGA:",
        "ASPNETCORE_",
        "DOTNET_PERGA_",
        "DOTNET_PERGA:"
    ];

    private static readonly HashSet<string> ReservedNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "DOTNET_ENVIRONMENT",
        "DOTNET_APPLICATIONNAME",
        "DOTNET_CONTENTROOT"
    };

    public static bool IsHostReserved(string name)
    {
        if (string.IsNullOrEmpty(name))
        {
            return false;
        }

        if (ReservedNames.Contains(name))
        {
            return true;
        }

        foreach (var prefix in ReservedPrefixes)
        {
            if (name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }

    public static Dictionary<string, string> Capture()
    {
        var result = new Dictionary<string, string>(NameComparer);
        foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables())
        {
            if (entry.Key is string name && entry.Value is string value && !IsHostReserved(name))
            {
                result[name] = value;
            }
        }

        return result;
    }

    public static Dictionary<string, string> Capture(IReadOnlyDictionary<string, string> source)
    {
        var result = new Dictionary<string, string>(NameComparer);
        foreach (var (name, value) in source)
        {
            if (!IsHostReserved(name))
                result[name] = value;
        }
        return result;
    }

    public static void AppendLocalUserToolchainPaths(
        IDictionary<string, string> environment,
        Func<string, bool>? directoryExists = null,
        Func<string, IEnumerable<string>>? enumerateNodeVersions = null)
    {
        if (OperatingSystem.IsWindows())
            return;

        directoryExists ??= Directory.Exists;
        enumerateNodeVersions ??= ListNodeVersionDirectories;
        environment.TryGetValue("HOME", out var home);
        if (string.IsNullOrEmpty(home))
            home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

        // A shell started with no PATH can still find system commands.
        const string defaultSystemPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
        environment.TryGetValue("PATH", out var path);
        var entries = new HashSet<string>((path ?? defaultSystemPath).Split(Path.PathSeparator), StringComparer.Ordinal);
        void AppendIfPresent(string candidate)
        {
            if (!entries.Contains(candidate) && directoryExists(candidate))
            {
                entries.Add(candidate);
                path = (path ?? defaultSystemPath) + Path.PathSeparator + candidate;
            }
        }

        if (!string.IsNullOrEmpty(home))
        {
            AppendIfPresent(Path.Combine(home, ".local", "bin"));
            AppendIfPresent(Path.Combine(home, ".cargo", "bin"));
            AppendIfPresent(Path.Combine(home, ".dotnet"));
            AppendIfPresent(Path.Combine(home, ".opencode", "bin"));
        }
        AppendIfPresent("/usr/local/bin");

        if (!string.IsNullOrEmpty(home))
        {
            Version? newestVersion = null;
            string? newestBin = null;
            foreach (var versionDirectory in enumerateNodeVersions(Path.Combine(home, ".nvm", "versions", "node")))
            {
                var name = Path.GetFileName(versionDirectory);
                if (!name.StartsWith('v') || !Version.TryParse(name.AsSpan(1), out var version) || version <= newestVersion)
                    continue;
                var bin = Path.Combine(versionDirectory, "bin");
                if (directoryExists(bin))
                {
                    newestVersion = version;
                    newestBin = bin;
                }
            }
            if (newestBin is not null)
                AppendIfPresent(newestBin);
        }

        if (path is not null)
            environment["PATH"] = path;
    }

    private static string[] ListNodeVersionDirectories(string path)
    {
        try
        {
            return Directory.GetDirectories(path, "v*");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return [];
        }
    }

    public static void Apply(ProcessStartInfo process, IReadOnlyDictionary<string, string> environment)
    {
        ArgumentNullException.ThrowIfNull(process);
        ArgumentNullException.ThrowIfNull(environment);

        process.Environment.Clear();
        foreach (var (name, value) in environment)
        {
            process.Environment[name] = value;
        }
    }
}

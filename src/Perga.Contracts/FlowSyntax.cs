using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Perga.Contracts;

public static partial class FlowSyntax
{
    public const string DefaultFlowSpecJson = """{"rev":0,"nodes":[]}""";
    public const string DefaultWatchInterval = "60s";
    public const string DefaultWatchTimeout = "60m";
    public const string NoWatchTimeout = "never";
    public const int MinWatchIntervalSeconds = 5;

    public static string WatchTimeout(FlowDoSpecDto action) =>
        action.Timeout ?? (action.Repeat == true ? NoWatchTimeout : DefaultWatchTimeout);

    public static void ValidateActionOptions(FlowDoSpecDto action, string path, List<FlowValidationErrorDto> errors)
    {
        var hasCommand = !string.IsNullOrWhiteSpace(action.Cmd);
        if (action.Repeat is not null && (action.Kind != "watch" || !hasCommand || action.PrChecks.HasValue))
            errors.Add(new($"{path}.repeat", "'repeat' is only valid for command watches."));
        var supportsAgentOptions = action.Kind == "track" || (action.Kind == "run" && !hasCommand);
        if (action.ReasoningEffort is { } effort && (!supportsAgentOptions || string.IsNullOrWhiteSpace(effort)))
            errors.Add(new($"{path}.reasoningEffort", "'reasoningEffort' must be non-blank and is only valid for agent runs and Track spawns."));
        if (action.PermissionMode is { } permissionMode && (!supportsAgentOptions || string.IsNullOrWhiteSpace(permissionMode)))
            errors.Add(new($"{path}.permissionMode", "'permissionMode' must be non-blank and is only valid for agent runs and Track spawns."));

        if (action.Into is { } into)
        {
            if (action.Kind != "run" || !hasCommand || !string.IsNullOrWhiteSpace(action.Prompt))
                errors.Add(new($"{path}.into", "'into' is only valid for command runs."));
            if (into.Mode is not ("merge" or "replace"))
                errors.Add(new($"{path}.into.mode", "'mode' must be 'merge' or 'replace'."));
            if (into.Path is { } target && !DataPath.IsValidWritablePath(target))
                errors.Add(new($"{path}.into.path", "'path' must be at most 256 characters with 1 to 16 safe slash-separated segments of 1 to 64 characters."));
            if (into.Path is null && into.Mode == "replace")
                errors.Add(new($"{path}.into.path", "'replace' requires an explicit 'path'."));
        }

        if (action.Kind == "track")
        {
            if (string.IsNullOrWhiteSpace(action.Prompt))
                errors.Add(new($"{path}.prompt", "kind='track' requires a non-blank 'prompt' for the new Track Lead."));
            if (action.TemplateInputs is { } inputs &&
                (inputs.ValueKind != JsonValueKind.Object || string.IsNullOrWhiteSpace(action.Template)))
                errors.Add(new($"{path}.templateInputs", "'templateInputs' must be a JSON object paired with a non-blank 'template'."));
        }

        if (action.Kind == "compact")
        {
            if (string.IsNullOrWhiteSpace(action.TrackId))
                errors.Add(new($"{path}.trackId", "kind='compact' requires a non-blank 'trackId' of a direct child Track.",
                    "Pass the target direct child Track ID (e.g. \"trackId\": \"trk_...\")."));
            if (action.MinIdle is not null &&
                (!string.Equals(action.MinIdle, action.MinIdle.Trim(), StringComparison.Ordinal) ||
                 !TryParseDuration(action.MinIdle, out _, allowDays: true)))
                errors.Add(new($"{path}.minIdle", $"Invalid compact minIdle duration '{action.MinIdle}'.",
                    "Use a positive duration in seconds, minutes, hours, or days (e.g. '30m', '10h', '2d')."));
            if (action.MinContextUsageRatio is { } ratio &&
                (double.IsNaN(ratio) || double.IsInfinity(ratio) || ratio <= 0d || ratio > 1d))
                errors.Add(new($"{path}.minContextUsageRatio",
                    $"Invalid compact minContextUsageRatio '{ratio.ToString(CultureInfo.InvariantCulture)}'.",
                    "Use a ratio in (0, 1], such as 0.7 for 70%."));
        }

        if (action.Kind == "mail")
        {
            if (string.IsNullOrWhiteSpace(action.ToTrackId))
                errors.Add(new($"{path}.toTrackId", "kind='mail' requires a non-blank 'toTrackId'.",
                    "Pass the recipient Track ID (e.g. \"toTrackId\": \"trk_...\")."));
            if (string.IsNullOrWhiteSpace(action.Summary))
                errors.Add(new($"{path}.summary", "kind='mail' requires a non-blank 'summary'."));
            if (string.IsNullOrWhiteSpace(action.Body))
                errors.Add(new($"{path}.body", "kind='mail' requires a non-blank 'body'."));
        }
    }

    [GeneratedRegex(@"^[a-z0-9][a-z0-9._:-]{0,63}$", RegexOptions.CultureInvariant)]
    public static partial Regex NodeIdRegex();

    [GeneratedRegex(@"^([1-9][0-9]*)([smh])$", RegexOptions.CultureInvariant)]
    public static partial Regex DurationRegex();

    [GeneratedRegex(@"^([1-9][0-9]*)([smhd])$", RegexOptions.CultureInvariant)]
    private static partial Regex WatchTimeoutRegex();

    public static bool TryParseDuration(string? raw, out TimeSpan duration, bool allowDays = false)
    {
        duration = default;
        if (string.IsNullOrWhiteSpace(raw))
        {
            return false;
        }

        var match = (allowDays ? WatchTimeoutRegex() : DurationRegex()).Match(raw.Trim());
        if (!match.Success ||
            !long.TryParse(match.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var amount) ||
            amount <= 0)
        {
            return false;
        }

        var unit = match.Groups[2].Value;
        try
        {
            duration = unit switch
            {
                "s" => TimeSpan.FromSeconds(amount),
                "m" => TimeSpan.FromMinutes(amount),
                "h" => TimeSpan.FromHours(amount),
                "d" => TimeSpan.FromDays(amount),
                _ => default
            };
            return duration > TimeSpan.Zero;
        }
        catch (OverflowException)
        {
            return false;
        }
    }
}

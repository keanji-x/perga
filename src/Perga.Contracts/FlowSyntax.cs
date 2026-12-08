using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Perga.Contracts;

public static partial class FlowSyntax
{
    public const string DefaultFlowSpecJson = """{"rev":0,"nodes":[]}""";
    public const string DefaultCommandTimeout = "5m";
    public const int DefaultCommandTimeoutSeconds = 300;
    public const int MinCommandTimeoutSeconds = 1;
    public const int MaxCommandTimeoutSeconds = 3600;
    public const string DefaultWatchInterval = "60s";
    public const string DefaultWatchTimeout = "60m";
    public const string DefaultWatchProbeTimeout = "60s";
    public const int MinWatchProbeTimeoutSeconds = 5;
    public const int MaxWatchProbeTimeoutSeconds = 300;
    public const int MinWatchInitialDelaySeconds = 1;
    public const int MaxWatchInitialDelaySeconds = 86_400;
    public const string NoWatchTimeout = "never";
    public const int MinWatchIntervalSeconds = 5;

    public static string WatchTimeout(FlowDoSpecDto action) =>
        action.Timeout ?? (action.Repeat == true ? NoWatchTimeout : DefaultWatchTimeout);

    public static void ValidateActionOptions(FlowDoSpecDto action, string path, List<FlowValidationErrorDto> errors)
    {
        var hasCommand = !string.IsNullOrWhiteSpace(action.Cmd);
        if (action.ProbeTimeout is not null && action.Kind != "watch")
            errors.Add(new($"{path}.probeTimeout", "'probeTimeout' is only valid for watches."));
        if (action.InitialDelay is not null && action.Kind != "watch")
            errors.Add(new($"{path}.initialDelay", "'initialDelay' is only valid for watches."));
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

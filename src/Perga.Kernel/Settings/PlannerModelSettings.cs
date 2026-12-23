using System.Text.Json;
using System.Text.Json.Serialization;

namespace Perga.Kernel.Settings;

/// <summary>
/// New Track preferences belong to the target and complete provider route. The available
/// catalog is dynamic, so loading settings must survive a disconnected target or retired model.
/// </summary>
internal static class PlannerModelSettings
{
    internal const string Key = "planners.default_models";
    private sealed record Choice(string TargetId, string Provider, string Model);

    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        PropertyNameCaseInsensitive = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        AllowDuplicateProperties = false,
        RespectRequiredConstructorParameters = true
    };

    // The settings store accepts scalar TOML values. Use the same canonical representation
    // for patches and reloads so a read after an unchanged write keeps the revision.
    internal static string Encode(JsonElement value)
    {
        try
        {
            var choices = value.Deserialize<Choice[]>(Options);
            if (choices is null) throw Invalid();
            var seen = new HashSet<(string Target, string Provider)>();
            foreach (var choice in choices)
            {
                if (choice is null || !ValidId(choice.TargetId) || !ValidId(choice.Provider) || !ValidId(choice.Model)
                    || !seen.Add((choice.TargetId, choice.Provider)))
                    throw Invalid();
            }
            return JsonSerializer.Serialize(choices, Options);
        }
        catch (JsonException) { throw Invalid(); }
    }

    internal static JsonElement Decode(object? value)
    {
        if (value is not string text) throw Invalid();
        try { return JsonSerializer.Deserialize<JsonElement>(text); }
        catch (JsonException) { throw Invalid(); }
    }

    private static bool ValidId(string? id) =>
        !string.IsNullOrWhiteSpace(id) && id.Trim() == id && !id.Any(char.IsControl);

    private static AppSettingValidationException Invalid() =>
        new(Key, "Expected one model per target and provider, with non-empty targetId, provider and model.");
}

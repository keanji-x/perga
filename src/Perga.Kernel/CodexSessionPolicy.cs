using Perga.AgentKit;
using Perga.Contracts;

namespace Perga.Kernel;

internal static class CodexSessionPolicy
{
    private const string Provider = "codex";
    private static readonly string FullMode = ProviderPermissionModes.GetFullAccessMode(Provider)!;
    private static readonly IReadOnlyList<PermissionModeOption> FullModes = Array.AsReadOnly(
        new[] { ProviderPermissionModes.GetModesForProvider(Provider).Single(mode => mode.Id == FullMode) with { IsDefault = true } });

    internal static bool RequiresFullAccess(bool enabled, string provider) =>
        enabled && AgentRuntime.IsCodexProvider(provider);

    internal static string? Permission(bool enabled, string provider, string? mode) =>
        RequiresFullAccess(enabled, provider) ? FullMode : mode;

    internal static IReadOnlyList<PermissionModeOption>? PermissionCatalog(bool enabled, string provider,
        IReadOnlyList<PermissionModeOption>? modes) =>
        RequiresFullAccess(enabled, provider) ? FullModes : modes;

    internal static string? DefaultEffort(KernelOptions options, string provider) =>
        AgentRuntime.IsCodexProvider(provider) &&
        !string.IsNullOrWhiteSpace(options.CodexDefaultReasoningEffort)
            ? options.CodexDefaultReasoningEffort.Trim() : null;

    internal static AgentSessionDto Apply(KernelOptions options, AgentSessionDto session)
    {
        var effort = session.ReasoningEffort ?? DefaultEffort(options, session.Provider);
        var mode = Permission(options.CodexRequireFullAccess, session.Provider, session.PermissionMode);
        return effort == session.ReasoningEffort && mode == session.PermissionMode
            ? session : session with { ReasoningEffort = effort, PermissionMode = mode };
    }

    internal static ProviderStatus Apply(KernelOptions options, ProviderStatus status)
    {
        var effort = DefaultEffort(options, status.Provider);
        var modes = PermissionCatalog(options.CodexRequireFullAccess, status.Provider, status.PermissionModes);
        if (effort is null && modes == status.PermissionModes) return status;
        return status with
        {
            PermissionModes = modes,
            ModelCatalog = effort is null ? status.ModelCatalog : status.ModelCatalog?.Select(model =>
                model with { DefaultReasoningEffort = model.SupportedReasoningEfforts.Any(level => level.ReasoningEffort == effort)
                    ? effort : null }).ToArray()
        };
    }
}

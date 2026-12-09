using System.Text.Json;
using Perga.Contracts;

namespace Perga.PolicyVm;

public closed record GuardDecision
{
    public sealed record Allow : GuardDecision;
    public sealed record Deny(string Reason) : GuardDecision;
    public sealed record AskHuman(string Title, string ApproveLabel = "Approve", string DenyLabel = "Deny") : GuardDecision;
}

public sealed record DataValidationError(
    string Path,
    string Message);

public sealed record DataPatchValidationResult(
    bool Valid,
    JsonElement NextData,
    IReadOnlyList<DataValidationError> Errors);

public sealed record TemplateViewDiagnostic(
    string View,
    string Message);

public sealed record TemplateViewsProjection(
    string TemplateId,
    IReadOnlyDictionary<string, string> Widgets,
    IReadOnlyList<TemplateViewDiagnostic> Diagnostics,
    long DataRev = 0,
    long FlowRev = 0,
    JsonElement? Flow = null,
    JsonElement? Data = null,
    JsonElement? Computed = null,
    long ComputeRev = 0,
    JsonElement? Refs = null,
    IReadOnlyList<string>? SourceTrackIds = null,
    IReadOnlyList<TrackMountResolutionDto>? Mounts = null);

public sealed record ComputeEvaluationResult(bool Ok, JsonElement? Computed, string? Error);

public sealed record CompiledTemplateManifest(
    string Id,
    string Title,
    string? Description,
    IReadOnlyList<string> DefaultPlugins,
    JsonElement InputsSchema,
    bool RequireGateForReadWrite,
    string? WorkspaceDriver,
    IReadOnlyList<string> WorkspaceLowerCacheDirs,
    string? WorkspaceCreateCmd,
    string? WorkspaceCloseCmd,
    string? AfterWorkerDoneCmd,
    JsonElement Flow,
    IReadOnlyList<TaskRoutingRule> Routing,
    string? Extends = null,
    bool HasHeaderView = false,
    string InitialReportMarkdown = "",
    bool HasCompute = false,
    bool HasBefore = false);

public sealed record CompiledPolicy(
    string TemplateId,
    string JsSource,
    CompiledTemplateManifest Manifest,
    IReadOnlySet<string>? WidgetAssets = null)
{
    internal bool AllowLegacyViews { get; init; }
}

public sealed record PolicyTurnPreparation(string? Context, GuardDecision Decision);

public sealed record TemplateHeaderBadge(string Label, string? Tone = null);
public sealed record TemplateHeaderNotice(string Text, string? Tone = null);
public sealed record TemplateHeaderMetric(string Label, string Value, string? Delta = null,
    string? Tone = null, string? Sub = null, IReadOnlyList<double>? Spark = null);
public sealed record TemplateHeaderRule(string Label, string Text);
public sealed record TemplateHeaderView(
    IReadOnlyList<TemplateHeaderBadge>? Badges = null,
    TemplateHeaderNotice? Notice = null,
    IReadOnlyList<TemplateHeaderMetric>? Metrics = null,
    IReadOnlyList<TemplateHeaderRule>? Rules = null);

public sealed record HeaderViewEvaluation(TemplateHeaderView? View, string? Error);

public sealed record PolicyHeaderViewContext(string TrackId, JsonElement Inputs);

public sealed record PolicySessionContext(
    string SessionId,
    bool IsLead,
    double ContextUsageRatio,
    string? BoundTaskId = null);

public sealed record PolicyTurnContext(
    string TrackId,
    string SessionId,
    bool IsLead,
    string? BoundTaskId,
    double ContextUsageRatio,
    JsonElement Inputs);

public sealed record TaskRoutingWhen(string? Role, string? Access);
public sealed record TaskRoutingRule(TaskRoutingWhen When, string? Provider, string? Model, bool Enforce, string? TargetAccess = null);

public sealed record PolicyTaskRoute(string? Provider, string? Model, string? Denial = null, string? Access = null);

public interface IPolicyVm
{
    CompiledPolicy Compile(string jsModuleSource);
    internal CompiledPolicy CompilePersistedSnapshot(string source) => Compile(source);
    GuardDecision Before(CompiledPolicy policy, string action, string trackId, JsonElement payload, JsonElement inputs, JsonElement data, PolicySessionContext? session = null);
    TemplateHeaderView? EvaluateHeaderView(CompiledPolicy policy, PolicyHeaderViewContext ctx, JsonElement data) =>
        EvaluateHeaderViewWithDiagnostic(policy, ctx, data).View;
    HeaderViewEvaluation EvaluateHeaderViewWithDiagnostic(CompiledPolicy policy, PolicyHeaderViewContext ctx, JsonElement data);
    JsonElement InitData(CompiledPolicy policy, JsonElement inputs);
    IReadOnlyList<DataValidationError> ValidateData(CompiledPolicy policy, JsonElement inputs, JsonElement data, IReadOnlyList<string>? knownTaskKeys);
    PolicyTurnPreparation PrepareTurn(CompiledPolicy policy, PolicyTurnContext ctx, JsonElement data);
    PolicyTaskRoute RouteTaskDispatch(CompiledPolicy policy, string? role, string? access, string? provider, string? model, JsonElement inputs);
    IReadOnlyList<PolicyTaskRoute> ResolveRoutingTargets(CompiledPolicy policy, JsonElement inputs);
    IReadOnlyList<Perga.Contracts.FlowNodeSpecDto> ResolveFlow(CompiledPolicy policy, JsonElement inputs);
    void ValidateInputs(CompiledPolicy policy, JsonElement inputs);
    string InterpolateInputs(CompiledPolicy policy, string text, JsonElement inputs);
    ComputeEvaluationResult EvaluateCompute(string jsModuleSource, JsonElement data, JsonElement kernelSnapshot,
        JsonElement inputs, JsonElement refs = default, CancellationToken ct = default);
    DataPatchValidationResult PatchSchemalessData(JsonElement currentData, JsonElement patch, string nowIso, string source,
        Perga.Contracts.FlowDataIntoSpecDto? into = null);
    DataPatchValidationResult ValidateAndPatchData(
        CompiledPolicy policy,
        JsonElement inputs,
        JsonElement currentData,
        JsonElement patch,
        IReadOnlyList<string>? knownTaskKeys,
        string nowIso,
        string source,
        Perga.Contracts.FlowDataIntoSpecDto? into = null);
    ComputeEvaluationResult? EvaluateTemplateCompute(
        CompiledPolicy policy, JsonElement data, JsonElement kernelSnapshot, JsonElement inputs,
        JsonElement refs = default, CancellationToken ct = default);
    internal ComputeEvaluationResult? EvaluateMemoryCompute(
        CompiledPolicy policy, JsonElement data, JsonElement kernelSnapshot, JsonElement inputs,
        JsonElement refs = default, CancellationToken ct = default) =>
        EvaluateTemplateCompute(policy, data, kernelSnapshot, inputs, refs, ct);
    IReadOnlyDictionary<string, string> GetBundledWidgets(CompiledPolicy policy);
}

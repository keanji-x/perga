using Perga.Contracts;
using Perga.Kernel.Ports;
using Perga.VcsKit;

namespace Perga.Kernel;

public sealed partial class PergaKernelService
{
    public async Task<WorkspaceFileSearchResultDto> SearchDraftWorkspaceFilesAsync(
        string areaId, string? cwd, string? targetId, string? workspaceOptionId, string? query, int limit,
        CancellationToken ct = default)
    {
        var area = await _store.GetAreaAsync(areaId, ct).ConfigureAwait(false)
            ?? throw KernelException.NotFound($"Area '{areaId}' not found.");
        var effectiveTargetId = string.IsNullOrWhiteSpace(targetId)
            ? area.ExecutionTargetId : ExecutionTargetIds.Normalize(targetId);
        var env = _executionEnvironments.GetRequired(effectiveTargetId);
        var source = WorkspaceSource(area, cwd, effectiveTargetId);
        if (source is null)
            return new([], Truncated: false);

        var root = NormalizeExecutionPath(env, source);
        using var scan = CancellationTokenSource.CreateLinkedTokenSource(ct);
        scan.CancelAfter(TimeSpan.FromSeconds(env.IsLocal ? WorkspaceFileSearch.ScanTimeoutSeconds : 15));
        try
        {
            var choices = await ResolveWorkspaceChoicesAsync(env, source, null, scan.Token, readOnlyPreview: true)
                .ConfigureAwait(false);
            var choice = (workspaceOptionId is null ? choices.Recommended : RequireWorkspaceChoice(choices, workspaceOptionId))
                ?? throw KernelException.PreconditionFailed("Choose a workspace option to search its files.");
            if (choice.Backend is VcsBackendKind.GitWorktree or VcsBackendKind.JjColocated ||
                choice.DriverId == OverlayWorkspaceDriver.Id)
            {
                var scanLimit = string.IsNullOrWhiteSpace(query)
                    ? WorkspaceFileSearch.ScanLimit : WorkspaceFileSearch.QueryScanLimit;
                var revision = await env.Vcs.ListWorkspaceRevisionFilesAsync(root, choice.Backend, scanLimit, scan.Token)
                    .ConfigureAwait(false);
                if (revision is not null)
                    return WorkspaceFileSearch.Rank(revision.Paths.Select(WorkspaceFileSearch.EscapeRelativePath),
                        revision.Truncated, query, limit);
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return new([], Truncated: true);
        }
        catch (Exception ex) when (ex is WorkspaceUnavailableException or VcsCommandException)
        {
            throw KernelException.PreconditionFailed("Could not preview the selected workspace revision.", ex.Message);
        }

        return await env.Files.SearchWorkspaceFilesAsync(root, query, limit, ct).ConfigureAwait(false);
    }
}

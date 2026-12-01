namespace Perga.VcsKit;

public sealed partial class VcsService
{
    public async Task<WorkspaceRevisionFiles?> ListWorkspaceRevisionFilesAsync(
        string sourcePath, VcsBackendKind? backend, int scanLimit, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        // The overlay driver resolves directory aliases before taking a Git snapshot.
        var source = backend is null ? WorkspaceFileReader.ResolveCanonicalPath(sourcePath) : sourcePath;
        var root = _fs.FindNearestVcsRoot(source, ignoreAmbientRoots: backend is not null, ct: ct);
        if (backend is null && root is not { HasGit: true })
            return null;
        if (root is null)
            throw new WorkspaceUnavailableException("The source repository is unavailable.");

        if (backend == VcsBackendKind.JjColocated)
        {
            var jj = ResolveJjExecutable(ct: ct)
                ?? throw new WorkspaceUnavailableException("Jujutsu is unavailable on the selected target.");
            var readOnly = new[] { "--at-operation", "@", "--ignore-working-copy" };
            var sparse = await RunJjCheckedAsync(jj, root.Value.RootPath, [..readOnly, "sparse", "list"], ct)
                .ConfigureAwait(false);
            if (sparse.StandardOutput is not (".\n" or ".\r\n"))
                throw new WorkspaceUnavailableException("The source has a sparse Jujutsu workspace.");

            // Jujutsu workspace add starts at the current working copy's parents.
            // A merged parent tree cannot be listed with the metadata-only file command.
            var tree = await RunJjAsync(jj, root.Value.RootPath,
                [..readOnly, "file", "list", "-r", "parents(@)", "-T", """if(file_type == "file", path ++ "\0")"""], ct, scanLimit)
                .ConfigureAwait(false);
            if (tree.ExitCode != 0 && !tree.OutputTruncated)
                throw new WorkspaceUnavailableException("Jujutsu could not list files in the source revision.");
            return ReadRevisionFileList(tree, git: false, scanLimit, ct);
        }

        var gitRoot = root.Value.RootPath;
        if (backend == VcsBackendKind.GitWorktree)
        {
            var sparse = await RunPreviewGitAsync(gitRoot, ["config", "--type=bool", "--get", "core.sparseCheckout"], ct)
                .ConfigureAwait(false);
            if (sparse.ExitCode != 0 && (sparse.ExitCode != 1 || sparse.StandardError.Length != 0))
                throw new WorkspaceUnavailableException("Git could not read the source workspace configuration.");
            if (sparse.StandardOutput.Trim() == "true")
                throw new WorkspaceUnavailableException("The source has a sparse Git worktree.");
        }

        var gitTree = await RunPreviewGitAsync(gitRoot, ["ls-tree", "-rz", "--full-tree", "HEAD^{commit}", "--"], ct, scanLimit)
            .ConfigureAwait(false);
        if (gitTree.ExitCode != 0 && !gitTree.OutputTruncated)
            throw new WorkspaceUnavailableException("Git could not list files in the source revision.");
        return ReadRevisionFileList(gitTree, git: true, scanLimit, ct);
    }

    private Task<ProcessRunResult> RunPreviewGitAsync(string root, string[] args, CancellationToken ct, int? nulRecordLimit = null) =>
        _processRunner.RunAsync(new ProcessRunRequest(_options.GitExecutablePath, args, root,
            new Dictionary<string, string?>
            {
                ["GIT_OPTIONAL_LOCKS"] = "0",
                ["GIT_NO_LAZY_FETCH"] = "1",
                ["GIT_DIR"] = null,
                ["GIT_WORK_TREE"] = null,
                ["GIT_COMMON_DIR"] = null,
                ["GIT_INDEX_FILE"] = null,
            }, NulRecordLimit: nulRecordLimit), ct);

    private static WorkspaceRevisionFiles ReadRevisionFileList(
        ProcessRunResult result, bool git, int scanLimit, CancellationToken ct)
    {
        var paths = new List<string>();
        var output = result.StandardOutput;
        var scanned = 0;
        for (var start = 0; start < output.Length;)
        {
            ct.ThrowIfCancellationRequested();
            if (++scanned > scanLimit) return new(paths, true);
            var end = output.IndexOf('\0', start);
            if (end < 0) throw new WorkspaceUnavailableException("The source revision returned an invalid file listing.");
            var record = output.AsSpan(start, end - start);
            start = end + 1;
            if (git)
            {
                // Skip symlinks and gitlinks. Only regular files are keyword candidates.
                if (!record.StartsWith("100", StringComparison.Ordinal)) continue;
                var separator = record.IndexOf('\t');
                if (separator < 0) throw new WorkspaceUnavailableException("Git returned an invalid file listing.");
                record = record[(separator + 1)..];
            }
            if (record.Length != 0) paths.Add(record.ToString());
        }
        return new(paths, result.OutputTruncated);
    }
}

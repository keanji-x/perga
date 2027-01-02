using System.Collections.Concurrent;
using System.Data.Common;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Channels;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Events;
using Perga.Kernel.Flow;
using Perga.Kernel.Internal;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.Kernel.Tasks;
using Perga.Kernel.Templates;
using Perga.PolicyVm;
using Perga.ReportDoc;
using Perga.TermClient;
using Perga.VcsKit;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    // State transitions run in the owning Actor mailbox; external phases explicitly re-enter it.
    private sealed class TrackReport(TrackActor actor)
    {
        private ReportDocument _report = null!;
        private readonly Dictionary<string, ReadAnchor> _sessionAnchors = new(StringComparer.Ordinal);

        public ReportDocument Document => _report;
        public void Hydrate(ReportDocument document) =>
            _report = LegacyReportWidgets.Normalize(document, actor._track.TemplateId == MemoryTemplate.Id);

        public ReadAnchor CreateReadAnchor() => new(_report.DocRev,
            _report.Blocks.ToDictionary(block => block.Id, block => block.Rev, StringComparer.Ordinal),
            WholeDocumentRead: true);

        public void ForgetRead(string sessionId) => _sessionAnchors.Remove(sessionId);

        public void ObserveRead(string sessionId, ReadAnchor anchor)
        {
            if (!anchor.WholeDocumentRead &&
                _sessionAnchors.TryGetValue(sessionId, out var prior) &&
                prior.WholeDocumentRead &&
                prior.DocRev == anchor.DocRev)
            {
                return;
            }
            _sessionAnchors[sessionId] = anchor;
        }

        public ReadAnchor? TryResolveImplicitCommitAnchor(string sessionId)
        {
            if (_sessionAnchors.TryGetValue(sessionId, out var observed))
                return observed;
            return _report.DocRev == 0 && TemplateReport.IsBlank(_report) ? CreateReadAnchor() : null;
        }

        public string DescribeTurnState(int unchangedTurns)
        {
            if (TemplateReport.IsBlank(_report))
                return _report.DocRev == 0 ? "empty" : $"rev {_report.DocRev}, empty";
            return unchangedTurns == 0
                ? $"rev {_report.DocRev}"
                : $"rev {_report.DocRev}, unchanged {unchangedTurns} {(unchangedTurns == 1 ? "turn" : "turns")}";
        }

        private sealed record ReportPolicyInputs(
            string EditorRole, string PrevMarkdown, string NextMarkdown, PolicySessionContext Session);

        public Task<ReportReadResult> ReadReportAsync(string? callerSessionId, CancellationToken ct) =>
            actor.EnqueueAsync(async _ =>
            {
                await actor.EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
                if (callerSessionId is not null)
                    actor.RequireSessionCore(callerSessionId);
                var (diagnostics, _) = await DiagnoseReportCoreAsync(_report, ct).ConfigureAwait(false);
                var result = ReadReportCore(diagnostics);
                if (callerSessionId is not null)
                    ObserveRead(callerSessionId, result.Anchor);
                return result;
            }, ct);

        public Task<ReportPinnedResult> SetReportPinnedAsync(
            SetReportPinnedRequest request, CancellationToken ct, InteropPrincipal.Session? authorization) =>
            actor.EnqueueAsync(async _ =>
            {
                await actor.EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
                if (actor._track.ClosedAtMs is not null || actor._closingTrack || actor._deletingTrack)
                    throw KernelException.Conflict("Cannot pin a report on a closed Track.");
                if (actor._memoryBinding is not null)
                    throw KernelException.Forbidden("Memory Tracks cannot pin reports.");
                if (authorization is not null)
                {
                    if (authorization.BoundTaskId is not null)
                        throw KernelException.Forbidden("Only unbound sessions can pin reports.");
                    actor.RequireGovernanceSessionCore(authorization.SessionId, KernelMcpToolNames.ReportPin);
                    actor.RequireMcpAuthorizationCore(authorization);
                }

                var markdown = NormalizePinned(request.PinnedMarkdown);
                var bytes = Encoding.UTF8.GetByteCount(markdown);
                if (bytes > ReportPinnedLimits.MaxBytes)
                    throw KernelException.InvalidArgument($"Pinned report exceeds {ReportPinnedLimits.MaxBytes} UTF-8 bytes.");
                if (request.ExpectedPinnedRev is { } expected && expected != _report.PinnedRev)
                    throw KernelException.Conflict("Pinned report revision changed.");
                if (markdown == _report.PinnedMarkdown)
                    return new ReportPinnedResult(markdown, _report.PinnedRev, bytes, ReportPinnedLimits.MaxBytes);

                var rev = checked(_report.PinnedRev + 1);
                var now = actor.NowMs();
                // The daily report links events carrying docRev to document revisions.
                var evt = new EventEnvelopeDto(null, actor._track.AreaId, actor.TrackId, KernelEventKinds.ReportUpdated,
                    JsonHelpers.ToElement(new { pinnedRev = rev }), now);
                await actor._eventHub.EnsureInitializedFromStoreAsync(actor._store, ct).ConfigureAwait(false);
                await actor._store.SaveReportPinnedAsync(actor.TrackId, markdown, rev, _report.PinnedRev, evt, ct,
                    actor.CaptureMcpWriteFenceCore(authorization)).ConfigureAwait(false);

                _report = _report with { PinnedMarkdown = markdown, PinnedRev = rev };
                actor._track = actor._track with { UpdatedAtMs = now };
                await actor._eventHub.PublishSyncedAfterStoreWriteAsync(actor._store, evt, actor._actorShutdownCts.Token)
                    .ConfigureAwait(false);
                return new ReportPinnedResult(markdown, rev, bytes, ReportPinnedLimits.MaxBytes);
            }, ct);

        private static string NormalizePinned(string markdown)
        {
            if (markdown is null)
                throw KernelException.InvalidArgument("Pinned markdown is required.");
            var lines = markdown.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
            var first = Array.FindIndex(lines, line => !string.IsNullOrWhiteSpace(line));
            if (first < 0) return "";
            var last = Array.FindLastIndex(lines, line => !string.IsNullOrWhiteSpace(line));
            return string.Join('\n', lines, first, last - first + 1);
        }

        public Task<JsonElement> ReadMcpReportAsync(
            InteropPrincipal.Session authorization, KernelMcpReportSupport.ReportReadOptions options, CancellationToken ct) =>
            actor.EnqueueAsync(async _ =>
            {
                await actor.EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
                actor.RequireSessionCore(authorization.SessionId);
                var includeValues = actor._memoryBinding is null && options.Format != "outline";
                var (diagnostics, values) = await DiagnoseReportCoreAsync(_report, ct, includeValues).ConfigureAwait(false);
                var result = ReadReportCore(diagnostics);
                var response = KernelMcpReportSupport.FormatReportReadResponse(
                    result, options, values, out var anchor);

                ct.ThrowIfCancellationRequested();
                if (authorization.RuntimeBindingId is not null)
                    actor.RequireRuntimeBindingCore(authorization, authorized: false);
                ObserveRead(authorization.SessionId, anchor);
                return response;
            }, ct);

        private ReportReadResult ReadReportCore(IReadOnlyList<ReportDiagnosticDto> diagnostics) => new(
            DocRev: _report.DocRev,
            Summary: _report.Summary,
            RenderedMarkdown: actor._reportEngine.RenderMarkdown(_report, withMarkers: true),
            Blocks: _report.Blocks,
            Tasks: actor._taskCoordinator.Snapshot().Select(actor.ProjectFlowTaskCore).ToArray(),
            Anchor: CreateReadAnchor(),
            Diagnostics: diagnostics,
            PinnedMarkdown: _report.PinnedMarkdown,
            PinnedRev: _report.PinnedRev,
            DataRev: actor._policy is not null || actor._track.DataRev > 0 ? actor._track.DataRev : null);

        private async Task<(IReadOnlyList<ReportDiagnosticDto> Diagnostics, TemplateViewsProjection? Values)>
            DiagnoseReportCoreAsync(
                ReportDocument document, CancellationToken ct, bool includeValues = false, bool isCommit = false)
        {
            List<ReportLiveValueDiagnostics.Binding> bindings = [];
            var diagnostics = ReportWidgetValidator.Diagnose(
                document, actor._policy, isCommit ? _report : null,
                rejectInvalidChanges: isCommit, liveBindings: bindings);
            if (!includeValues && bindings.Count == 0)
                return (diagnostics, null);

            var needsCompute = (includeValues || bindings.Any(binding => binding.Root == "val")) &&
                (actor._computeSource is not null || actor._policy?.Manifest.HasCompute == true || actor._policyUnavailableReason is not null);
            var needsRef = bindings.Any(binding => binding.Root == "ref");
            TemplateViewsProjection? projection = null;
            if (includeValues || needsCompute || needsRef)
            {
                try
                {
                    projection = await actor.GetTemplateViewsCoreAsync(ct, includeWidgetAssets: false,
                        includeCompute: needsCompute,
                        includeMounts: needsRef || needsCompute,
                        includeFlow: needsCompute).ConfigureAwait(false);
                }
                catch (Exception ex) when (!includeValues &&
                    ex is (DbException or IOException or UnauthorizedAccessException or TimeoutException
                        or InvalidOperationException or JsonException or KernelException))
                {
                    bindings.RemoveAll(binding => binding.Root == "ref" || (needsCompute && binding.Root == "val"));
                }
            }
            if (bindings.Count != 0)
                ReportLiveValueDiagnostics.AppendWarnings(diagnostics, bindings, actor._track.Data, projection);
            return (diagnostics, includeValues ? projection : null);
        }

        public async Task<ReportReadResult> CommitReportBySessionAsync(
            string callerSessionId,
            ReportCommitRequest request,
            CancellationToken ct = default,
            InteropPrincipal.Session? authorization = null, bool includeDocument = true, int? approvedReportRevision = null)
        {
            // The dispatcher has pinned any implicit anchor before the outer approval.
            var anchor = request.Anchor;
            var hasExactEdit = request.Ops.Any(op => op is BlockOp.EditBlockOp);
            Interlocked.Increment(ref actor._inFlightExternalOps);
            try
            {
                var (completed, approval, evaluatedInputs, evaluatedDocRev) =
                    await actor.EnqueueAsync<(ReportReadResult?, PolicyApproval?, ReportPolicyInputs?, int?)>(async _ =>
                {
                    await actor.EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
                    actor.RequirePolicyAvailableCore();
                    actor.RequireMcpAuthorizationCore(authorization);

                    if (anchor is null)
                    {
                        if (request.Summary is not null || request.Ops.Count == 0 || !request.Ops.All(op => op is BlockOp.EditBlockOp))
                            throw KernelException.Conflict("No Report revision is recorded for this session. Call report_read once to sync before retrying.");

                        anchor = new ReadAnchor(_report.DocRev, new Dictionary<string, int>(StringComparer.Ordinal),
                            WholeDocumentRead: false);
                    }

                    var (preview, editorRole, diagnostics) = await PreviewReportCommitCoreAsync(callerSessionId, request, anchor, ct)
                        .ConfigureAwait(false);
                    if (hasExactEdit)
                        EnsureApprovedReportRevision(approvedReportRevision);
                    if (actor._policy is not null)
                    {
                        var inputs = BuildReportPolicyInputsCore(callerSessionId, editorRole, preview);
                        var eval = actor._policyVm.Before(actor._policy, "report.commit", actor.TrackId, JsonHelpers.ToElement(new
                        {
                            inputs.EditorRole, inputs.PrevMarkdown, inputs.NextMarkdown
                        }), actor._track.TemplateInputs, actor._track.Data, inputs.Session);

                        if (eval is GuardDecision.Deny denied)
                            throw KernelException.PolicyDenied(denied.Reason);
                        if (eval is GuardDecision.AskHuman ask)
                        {
                            if (authorization is null)
                                throw KernelException.Conflict("A policy approval requires an authorized runtime.");
                            var open = actor.RequireRuntimeBindingCore(authorization);
                            actor._scheduler.TryGetActive(callerSessionId, out var approvalTurn);
                            return (null, actor.ApplyGuardDecisionCore(ask, callerSessionId, open.RuntimeControl, ct, turn: approvalTurn)!, inputs, _report.DocRev);
                        }
                    }

                    return (await FinalizeReportCommitCoreAsync(preview, callerSessionId,
                        request.CommitMessage ?? $"Report commit ({editorRole})", diagnostics, anchor, includeDocument, ct, authorization)
                        .ConfigureAwait(false), null, null, null);
                }, CancellationToken.None).ConfigureAwait(false);

                if (completed is not null) return completed;
                try { await actor.RequirePolicyApprovalAsync(approval!, ct).ConfigureAwait(false); }
                finally { actor.ExpireApproval(approval!.Pending); }

                return await actor.EnqueueAsync(async _ =>
                {
                    actor.RequireMcpAuthorizationCore(authorization);
                    var (preview, editorRole, diagnostics) = await PreviewReportCommitCoreAsync(callerSessionId, request, anchor!, ct)
                        .ConfigureAwait(false);
                    if (hasExactEdit)
                        EnsureApprovedReportRevision(evaluatedDocRev);
                    if (evaluatedInputs != BuildReportPolicyInputsCore(callerSessionId, editorRole, preview))
                        throw KernelException.PolicyDenied("Report preview or session context changed during report approval.");
                    return await FinalizeReportCommitCoreAsync(preview, callerSessionId,
                        request.CommitMessage ?? $"Report commit ({editorRole}, human-approved)", diagnostics,
                        anchor!, includeDocument, ct, authorization).ConfigureAwait(false);
                }, ct).ConfigureAwait(false);
            }
            finally
            {
                Interlocked.Decrement(ref actor._inFlightExternalOps);
            }
        }

        private void EnsureApprovedReportRevision(int? approvedRevision)
        {
            if (approvedRevision is { } revision && revision != _report.DocRev)
                throw KernelException.PolicyDenied("Report revision changed during report approval.");
        }

        private ReportPolicyInputs BuildReportPolicyInputsCore(string callerSessionId, string editorRole, ReportCommitResult preview) =>
            new(editorRole,
                actor._reportEngine.RenderMarkdown(_report, withMarkers: false),
                actor._reportEngine.RenderMarkdown(preview.NextDocument, withMarkers: false),
                actor.BuildPolicySessionContextCore(actor.RequireSessionCore(callerSessionId)));

        private async Task<(ReportCommitResult Preview, string EditorRole, IReadOnlyList<ReportDiagnosticDto> Diagnostics)>
            PreviewReportCommitCoreAsync(string callerSessionId, ReportCommitRequest request, ReadAnchor anchor, CancellationToken ct)
        {
            var editorRole = actor.RequireSessionCore(callerSessionId).IsLead ? "lead" : "subagent";
            ReportCommitResult preview;
            try
            {
                preview = actor._reportEngine.ApplyCommit(_report, anchor, request.Ops, request.Summary);
            }
            catch (ArgumentException ex)
            {
                throw KernelException.InvalidArgument(CleanArgumentMessage(ex));
            }
            catch (KeyNotFoundException ex)
            {
                throw KernelException.InvalidArgument(ex.Message);
            }

            ReportAuthoring.Validate(preview.NextDocument, _report);
            var (diagnostics, _) = await DiagnoseReportCoreAsync(preview.NextDocument, ct, isCommit: true).ConfigureAwait(false);
            return (preview, editorRole, diagnostics);
        }

        private static string CleanArgumentMessage(ArgumentException ex)
        {
            var message = ex.Message;
            if (ex.ParamName is not { Length: > 0 } paramName)
            {
                return message;
            }

            var suffix = $" (Parameter '{paramName}')";
            return message.EndsWith(suffix, StringComparison.Ordinal) ? message[..^suffix.Length] : message;
        }

        public Task AppendChildTrackCloseAsync(TrackDto child, EventEnvelopeDto trackEvent, InteropPrincipal.Session authorization) =>
            actor.EnqueueAsync(async _ =>
            {
                actor.RequireChildCloseLeadCore(authorization);
                var label = string.IsNullOrWhiteSpace(child.Title) ? child.Id : child.Title;
                var title = Regex.Replace(label.ReplaceLineEndings(" "),
                    @"[\x21-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E]", @"\$&");
                var closedAt = DateTimeOffset.FromUnixTimeMilliseconds(trackEvent.CreatedAtMs);
                var markdown = FormattableString.Invariant(
                    $"Closed [{title}](perga://track/{Uri.EscapeDataString(child.Id)}) · {closedAt:yyyy-MM-dd HH:mm:ss} UTC");
                var commit = actor._reportEngine.ApplyCommit(_report, CreateReadAnchor(),
                    [new BlockOp.UpsertBlockOp(null, ReportBlockKind.Prose, markdown, null)], null);
                var reportEvent = CreateReportUpdatedEventCore(commit, actor.NowMs());
                var update = new ParentReportCloseEntry(actor.TrackId, commit.NextDocument,
                    actor._reportEngine.CompressZstd(commit.NextDocument.Blocks), authorization.SessionId, reportEvent);

                await actor._eventHub.EnsureInitializedFromStoreAsync(actor._store, CancellationToken.None).ConfigureAwait(false);
                await actor._store.CloseChildTrackAndAppendReportAsync(child, trackEvent, update, CancellationToken.None,
                    actor.CaptureMcpWriteFenceCore(authorization)).ConfigureAwait(false);
                _report = commit.NextDocument;
            }, CancellationToken.None);

        private EventEnvelopeDto CreateReportUpdatedEventCore(ReportCommitResult commit, long now) =>
            new(EventId: null, AreaId: actor._track.AreaId, TrackId: actor.TrackId, Kind: KernelEventKinds.ReportUpdated,
                Payload: JsonHelpers.ToElement(new
                {
                    docRev = commit.NextDocument.DocRev,
                    summary = commit.NextDocument.Summary,
                    changes = commit.Changes
                }),
                CreatedAtMs: now);

        private async Task<ReportReadResult> FinalizeReportCommitCoreAsync(
            ReportCommitResult commitResult,
            string authorSessionId,
            string commitMessage,
            IReadOnlyList<ReportDiagnosticDto> diagnostics,
            ReadAnchor effectiveAnchor,
            bool includeDocument,
            CancellationToken ct,
            InteropPrincipal.Session? authorization)
        {
            var now = actor.NowMs();
            var compressedBlocks = actor._reportEngine.CompressZstd(commitResult.NextDocument.Blocks);
            var reportEvt = CreateReportUpdatedEventCore(commitResult, now);

            await actor._eventHub.EnsureInitializedFromStoreAsync(actor._store, ct).ConfigureAwait(false);
            await actor._store.SaveReportAsync(
                actor.TrackId,
                commitResult.NextDocument,
                compressedBlocks,
                authorSessionId,
                commitMessage,
                reportEvt,
                ct,
                actor.CaptureMcpWriteFenceCore(authorization)).ConfigureAwait(false);

            _report = commitResult.NextDocument;
            var committedCt = actor._actorShutdownCts.Token;
            await actor._eventHub.PublishSyncedAfterStoreWriteAsync(actor._store, reportEvt, committedCt).ConfigureAwait(false);

            var rendered = actor._reportEngine.RenderMarkdown(_report, withMarkers: true);
            var result = new ReportReadResult(
                DocRev: _report.DocRev,
                Summary: _report.Summary,
                RenderedMarkdown: rendered,
                Blocks: _report.Blocks,
                Tasks: actor._taskCoordinator.Snapshot().Select(actor.ProjectFlowTaskCore).ToArray(),
                Anchor: CreateReadAnchor(),
                Diagnostics: diagnostics,
                Changes: commitResult.Changes,
                PinnedMarkdown: _report.PinnedMarkdown,
                PinnedRev: _report.PinnedRev);
            var anchor = KernelMcpReportSupport.ProjectCommitAnchor(result, effectiveAnchor, includeDocument);
            ObserveRead(authorSessionId, anchor);
            return result with { Anchor = anchor };
        }
    }
}

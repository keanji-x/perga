using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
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
        public void Hydrate(ReportDocument document) => _report = document;

        public ReadAnchor CreateReadAnchor() => new(_report.DocRev,
            _report.Blocks.ToDictionary(block => block.Id, block => block.Rev, StringComparer.Ordinal),
            WholeDocumentRead: true);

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
            const int maxSections = 8;
            const int maxTitleLength = 60;
            if (TemplateReport.IsBlank(_report))
                return $"Report empty (docRev {_report.DocRev}).";

            var sections = ReportBlockSelection.CollectOrderedSections(_report.Blocks);
            var outline = string.Empty;
            if (sections.Count > 0)
            {
                var titles = sections.Take(maxSections).Select(title =>
                    title.Length <= maxTitleLength ? title : TruncatePreview(title, maxTitleLength - 1));
                outline = $"; H1: {JsonSerializer.Serialize(titles, JsonHelpers.SerializerOptions)}";
                if (sections.Count > maxSections)
                    outline += $" (+{sections.Count - maxSections} more)";
            }
            var unchanged = unchangedTurns == 0 ? string.Empty :
                $"; unchanged for {unchangedTurns} lead turn{(unchangedTurns == 1 ? "" : "s")}";
            return $"Report docRev {_report.DocRev}{outline}{unchanged}.";
        }

        private sealed record ReportPolicyInputs(
            string EditorRole, string PrevMarkdown, string NextMarkdown, PolicySessionContext Session);

        public Task<ReportReadResult> ReadReportAsync(string? callerSessionId, CancellationToken ct) =>
            actor.EnqueueAsync(async _ =>
            {
                await actor.EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
                if (callerSessionId is not null)
                    actor.RequireSessionCore(callerSessionId);
                var result = ReadReportCore();
                if (callerSessionId is not null)
                    ObserveRead(callerSessionId, result.Anchor);
                return result;
            }, ct);

        public Task<JsonElement> ReadMcpReportAsync(
            InteropPrincipal.Session authorization, KernelMcpReportSupport.ReportReadOptions options, CancellationToken ct) =>
            actor.EnqueueAsync(async _ =>
            {
                await actor.EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
                actor.RequireSessionCore(authorization.SessionId);
                var result = ReadReportCore();
                var views = result.Blocks.Any(b => b.Kind == ReportBlockKind.Widget)
                    ? await actor.GetTemplateViewsCoreAsync(ct).ConfigureAwait(false)
                    : null;
                var response = KernelMcpReportSupport.FormatReportReadResponse(
                    result, options, views, actor._options.ExpInlinePrimitives, out var anchor);

                ct.ThrowIfCancellationRequested();
                if (authorization.RuntimeBindingId is not null)
                    actor.RequireRuntimeBindingCore(authorization, authorized: false);
                ObserveRead(authorization.SessionId, anchor);
                return response;
            }, ct);

        private ReportReadResult ReadReportCore() => new(
            DocRev: _report.DocRev,
            Summary: _report.Summary,
            RenderedMarkdown: actor._reportEngine.RenderMarkdown(_report, withMarkers: true),
            Blocks: _report.Blocks,
            Tasks: actor._taskCoordinator.Snapshot().Select(actor.ProjectFlowTaskCore).ToArray(),
            Anchor: CreateReadAnchor(),
            Diagnostics: ReportWidgetValidator.Diagnose(_report, actor._policy, actor._policyVm, actor._track.TemplateInputs,
                allowInlinePrimitives: actor._options.ExpInlinePrimitives),
            DataRev: actor._policy is not null || actor._track.DataRev > 0 ? actor._track.DataRev : null);

        public async Task<ReportReadResult> CommitReportBySessionAsync(
            string callerSessionId,
            ReportCommitRequest request,
            CancellationToken ct = default,
            InteropPrincipal.Session? authorization = null, bool includeDocument = true)
        {
            // The dispatcher has pinned any implicit anchor before the outer approval.
            var anchor = request.Anchor;
            Interlocked.Increment(ref actor._inFlightExternalOps);
            try
            {
                var (completed, approval, evaluatedInputs) =
                    await actor.EnqueueAsync<(ReportReadResult?, PolicyApproval?, ReportPolicyInputs?)>(async _ =>
                {
                    await actor.EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
                    actor.RequirePolicyAvailableCore();
                    actor.RequireMcpAuthorizationCore(authorization);

                    if (anchor is null)
                        throw KernelException.Conflict("No Report revision is recorded for this session. Call report_read once to sync before retrying.");
                    var (preview, editorRole, diagnostics) = PreviewReportCommitCore(callerSessionId, request, anchor);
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
                            return (null, actor.ApplyGuardDecisionCore(ask, callerSessionId, open.RuntimeControl, ct, turn: approvalTurn)!, inputs);
                        }
                    }

                    return (await FinalizeReportCommitCoreAsync(preview, callerSessionId,
                        request.CommitMessage ?? $"Report commit ({editorRole})", diagnostics, anchor, includeDocument, ct, authorization)
                        .ConfigureAwait(false), null, null);
                }, CancellationToken.None).ConfigureAwait(false);

                if (completed is not null) return completed;
                try { await actor.RequirePolicyApprovalAsync(approval!, ct).ConfigureAwait(false); }
                finally { actor.ExpireApproval(approval!.Pending); }

                return await actor.EnqueueAsync(async _ =>
                {
                    actor.RequireMcpAuthorizationCore(authorization);
                    var (preview, editorRole, diagnostics) = PreviewReportCommitCore(callerSessionId, request, anchor!);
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

        private ReportPolicyInputs BuildReportPolicyInputsCore(string callerSessionId, string editorRole, ReportCommitResult preview) =>
            new(editorRole,
                actor._reportEngine.RenderMarkdown(_report, withMarkers: false),
                actor._reportEngine.RenderMarkdown(preview.NextDocument, withMarkers: false),
                actor.BuildPolicySessionContextCore(actor.RequireSessionCore(callerSessionId)));

        private (ReportCommitResult Preview, string EditorRole, IReadOnlyList<ReportDiagnosticDto> Diagnostics)
            PreviewReportCommitCore(string callerSessionId, ReportCommitRequest request, ReadAnchor anchor)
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
            var diagnostics = ReportWidgetValidator.Diagnose(
                preview.NextDocument, actor._policy, actor._policyVm, actor._track.TemplateInputs, _report,
                rejectInvalidChanges: true, allowInlinePrimitives: actor._options.ExpInlinePrimitives);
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
            var reportPayload = JsonHelpers.ToElement(new
            {
                docRev = commitResult.NextDocument.DocRev,
                summary = commitResult.NextDocument.Summary,
                changes = commitResult.Changes
            });
            var reportEvt = new EventEnvelopeDto(
                EventId: null,
                AreaId: actor._track.AreaId,
                TrackId: actor.TrackId,
                Kind: KernelEventKinds.ReportUpdated,
                Payload: reportPayload,
                CreatedAtMs: now);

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
                Changes: commitResult.Changes);
            var anchor = KernelMcpReportSupport.ProjectCommitAnchor(result, effectiveAnchor, includeDocument);
            ObserveRead(authorSessionId, anchor);
            return result with { Anchor = anchor };
        }
    }
}

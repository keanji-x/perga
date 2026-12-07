using Perga.Contracts;
using Perga.Kernel.Actors;
using Perga.Kernel.Ports;

namespace Perga.Kernel;

public sealed partial class PergaKernelService : IFlowCrossTrackActions
{
    async Task<FlowCompactResult> IFlowCrossTrackActions.CompactChildLeadAsync(
        TrackDto parent,
        FlowDoSpecDto action,
        string compactKey,
        Func<string, string, int, int, CancellationToken, Task<bool>> onCompactionReserved,
        CancellationToken ct,
        Func<string, string, int, string, CancellationToken, Task<bool>>? onAwaitingRecovery)
    {
        if (Actors.IsShuttingDown) throw new OperationCanceledException(ct);
        var targetTrackId = action.TrackId?.Trim();
        if (string.IsNullOrWhiteSpace(targetTrackId) || string.Equals(targetTrackId, parent.Id, StringComparison.Ordinal))
        {
            return FlowCompactResult.Blocked(targetTrackId, null, "Flow compact requires a direct child Track ID.");
        }

        var target = await _store.GetTrackAsync(targetTrackId, ct).ConfigureAwait(false);
        if (target is null)
        {
            return FlowCompactResult.Blocked(targetTrackId, null, $"Target Track '{targetTrackId}' was not found.");
        }

        if (!string.Equals(target.OriginTrackId, parent.Id, StringComparison.Ordinal))
        {
            return FlowCompactResult.Blocked(targetTrackId, target.LeadSessionId,
                $"Track '{targetTrackId}' is not a direct child of Track '{parent.Id}'.");
        }

        return await InvokeTargetActorAsync(
            targetTrackId,
            actor => actor.CompactLeadForParentFlowAsync(parent.Id, action, compactKey, onCompactionReserved, onAwaitingRecovery, ct),
            ct).ConfigureAwait(false);
    }

    async Task<FlowCompactRecoveryInspection> IFlowCrossTrackActions.InspectChildCompactionAsync(
        string parentTrackId,
        string targetTrackId,
        string targetSessionId,
        int recordedEpoch,
        string? compactKey,
        CancellationToken ct)
    {
        if (Actors.IsShuttingDown) throw new OperationCanceledException(ct);
        var target = await _store.GetTrackAsync(targetTrackId, ct).ConfigureAwait(false);
        if (target is null || !string.Equals(target.OriginTrackId, parentTrackId, StringComparison.Ordinal) || target.ClosedAtMs is not null)
        {
            return new FlowCompactRecoveryInspection(FlowCompactRecoveryStatus.Unavailable,
                $"Target Track '{targetTrackId}' is closed, deleted, or no longer a direct child of Track '{parentTrackId}'.");
        }

        return await InvokeTargetActorAsync(
            targetTrackId,
            actor => actor.InspectChildCompactionForParentFlowAsync(
                parentTrackId, targetSessionId, recordedEpoch, compactKey, ct),
            ct).ConfigureAwait(false);
    }

    async Task<MailDto> IFlowCrossTrackActions.SendMailAsync(
        TrackDto parent,
        string nodeId,
        string taskId,
        int runCount,
        FlowDoSpecDto action,
        CancellationToken ct)
    {
        if (Actors.IsShuttingDown) throw new OperationCanceledException(ct);
        var toTrackId = action.ToTrackId?.Trim();
        if (string.IsNullOrWhiteSpace(toTrackId))
            throw KernelException.InvalidArgument("Flow mail requires a non-blank 'toTrackId'.");
        if (string.IsNullOrWhiteSpace(action.Summary))
            throw KernelException.InvalidArgument("Flow mail requires a non-blank 'summary'.");
        if (string.IsNullOrWhiteSpace(action.Body))
            throw KernelException.InvalidArgument("Flow mail requires a non-blank 'body'.");

        var runKey = FormattableString.Invariant($"{parent.Id}:{nodeId}:{taskId}:r{runCount}");
        var creationKey = CreateKey("flow_mail", parent.Id, $"flow_mail:{runKey}",
            new { ToTrackId = toTrackId, Summary = action.Summary, Body = action.Body })!;
        var mail = new MailDto(
            Id: $"mail_{Guid.NewGuid():N}",
            FromTrackId: parent.Id,
            ToTrackId: toTrackId,
            Summary: action.Summary,
            Body: action.Body,
            ReadAtMs: null,
            CreatedAtMs: NowMs(),
            ReplyToMailId: null);

        if (await _store.GetTrackAsync(toTrackId, ct).ConfigureAwait(false) is null)
            throw KernelException.NotFound($"Target Track '{toTrackId}' was not found.");

        return await InvokeTargetActorAsync(
            toTrackId,
            actor => actor.ReceiveMailAsync(mail, ct, authorizeDelivery: null, creationKey: creationKey, allowInlineWake: false),
            ct).ConfigureAwait(false);
    }

    private async Task<T> InvokeTargetActorAsync<T>(string targetTrackId, Func<TrackActor, Task<T>> action, CancellationToken ct)
    {
        for (var attempt = 0; attempt < 2; attempt++)
        {
            if (Actors.IsShuttingDown) throw new OperationCanceledException(ct);
            var targetActor = Actors.GetOrActivate(targetTrackId);
            try
            {
                return await action(targetActor).ConfigureAwait(false);
            }
            catch (Exception ex) when (attempt == 0 && !Actors.IsShuttingDown && !ct.IsCancellationRequested &&
                ex is ObjectDisposedException or OperationCanceledException)
            {
                // Target actor raced with idle eviction between GetOrActivate and mailbox entry; re-activate once.
            }
        }

        throw new OperationCanceledException(ct);
    }
}

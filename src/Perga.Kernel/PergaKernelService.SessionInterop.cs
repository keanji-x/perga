using Perga.Kernel.Actors;
using Perga.Contracts;
using Perga.Kernel.Ports;

namespace Perga.Kernel;

public partial interface IPergaKernel
{
    Task<SessionSearchPageDto> SearchSessionsAsync(string? q, string? areaId, string? trackId, int? limit, string? cursor, CancellationToken ct);
    Task<IReadOnlyList<SessionSummaryDto>> ListSessionsAsync(string trackId, SessionListFilter filter, InteropPrincipal caller, CancellationToken ct);
    Task<(SessionCreationReceipt Receipt, bool Replay)> CreateSessionAsync(string trackId, CreateSessionRequest request, string requestKey, InteropPrincipal caller, CancellationToken ct);
    Task<SessionItemsPageDto> GetSessionItemsAsync(string sessionId, SessionReadQuery query, InteropPrincipal caller, CancellationToken ct);
    Task<AgentSessionDto> UpdateSessionAsync(string sessionId, UpdateSessionRequest request, InteropPrincipal caller, CancellationToken ct);
    Task<SessionMessageReceipt> SendSessionMessageAsync(string sessionId, SendSessionMessageRequest request, InteropPrincipal caller, CancellationToken ct);
    Task<SessionMessageReceipt> SendSessionMessageToTrackAsync(string trackId, SendSessionMessageRequest request, InteropPrincipal.Session caller, CancellationToken ct);
    Task WithdrawSessionMessageAsync(string sessionId, string messageId, InteropPrincipal caller, CancellationToken ct);
    Task<AgentSessionDto> ControlSessionAsync(string sessionId, SessionControlRequest request, InteropPrincipal caller, CancellationToken ct);
    Task<SessionInteractionResult> RespondInteractionAsync(string sessionId, string interactionId, RespondInteractionRequest request, InteropPrincipal caller, CancellationToken ct);
}

public sealed partial class PergaKernelService
{
    public Task<IReadOnlyList<SessionSummaryDto>> ListSessionsAsync(string trackId, SessionListFilter filter, InteropPrincipal caller, CancellationToken ct) =>
        caller is InteropPrincipal.Session identity && identity.TrackId != trackId
            ? ObserveAsync(trackId, identity, (model, _) => model.ListSessionsAsync(filter, ct), ct)
            : Actors.GetOrActivate(trackId).ListSessionsAsync(filter, caller, ct);

    public Task<(SessionCreationReceipt Receipt, bool Replay)> CreateSessionAsync(string trackId, CreateSessionRequest request,
        string requestKey, InteropPrincipal caller, CancellationToken ct) =>
        WriteActor(trackId, caller).CreateConversationAsync(request, requestKey, ct, caller);

    private TrackActor WriteActor(string trackId, InteropPrincipal caller)
    {
        if (caller is InteropPrincipal.Session identity && identity.TrackId != trackId)
            throw KernelException.Forbidden("The caller belongs to another Track.");
        return Actors.GetOrActivate(trackId);
    }

    public async Task<SessionItemsPageDto> GetSessionItemsAsync(string sessionId, SessionReadQuery query, InteropPrincipal caller, CancellationToken ct)
    {
        var trackId = await ResolveTrackIdForSessionAsync(sessionId, ct).ConfigureAwait(false);
        if (caller is not InteropPrincipal.Session identity || identity.TrackId == trackId)
            return await Actors.GetOrActivate(trackId).GetSessionItemsAsync(sessionId, query, caller, ct).ConfigureAwait(false);

        return await TrackActor.ReadWithWaitAsync(_eventHub, trackId, sessionId, query,
            () => ObserveAsync(trackId, identity, async (model, source) =>
                (await model.ReadPageAsync(sessionId, query, identity, source, ct).ConfigureAwait(false), model.InMemory), ct),
            ct).ConfigureAwait(false);
    }

    private async Task<T> ObserveAsync<T>(string trackId, InteropPrincipal.Session identity,
        Func<TrackActor.TrackReadModel, AgentSessionDto, Task<T>> read, CancellationToken ct, bool flow = false)
    {
        if (!Actors.TryGetActive(identity.TrackId, out var origin))
            throw KernelException.Forbidden("The calling Track is inactive.");
        var source = await origin.RequireObserverAsync(identity, flow, ct).ConfigureAwait(false);

        Task<T> Inspect(TrackActor.TrackReadModel model)
        {
            if (model.Track.AreaId == MemoryTrackBinding.SystemAreaId)
                throw KernelException.Forbidden("System Tracks are private.");
            return read(model, source);
        }

        if (Actors.TryGetActive(trackId, out var actor))
        {
            try { return await actor.ObserveAsync(Inspect, ct).ConfigureAwait(false); }
            catch (ObjectDisposedException ex) when (ex.ObjectName == typeof(TrackActor).FullName)
            {
                // Eviction won the race with mailbox admission.
                ct.ThrowIfCancellationRequested();
            }
        }
        var stored = await TrackActor.TrackReadModel.LoadAsync(_store, trackId, ct).ConfigureAwait(false);
        return await Inspect(stored).ConfigureAwait(false);
    }

    public async Task<AgentSessionDto> UpdateSessionAsync(string sessionId, UpdateSessionRequest request, InteropPrincipal caller, CancellationToken ct) =>
        await WriteActor(await ResolveTrackIdForSessionAsync(sessionId, ct).ConfigureAwait(false), caller)
            .UpdateSessionAsync(sessionId, request, caller, ct).ConfigureAwait(false);

    public Task<SessionMessageReceipt> SendSessionMessageAsync(string sessionId, SendSessionMessageRequest request,
        InteropPrincipal caller, CancellationToken ct) => SendCoreAsync(sessionId, null, request, caller, ct);

    public Task<SessionMessageReceipt> SendSessionMessageToTrackAsync(string trackId, SendSessionMessageRequest request,
        InteropPrincipal.Session caller, CancellationToken ct) => SendCoreAsync(null, trackId, request, caller, ct);

    private async Task<SessionMessageReceipt> SendCoreAsync(string? sessionId, string? trackId, SendSessionMessageRequest request,
        InteropPrincipal caller, CancellationToken ct)
    {
        // Pin the originating turn before any address lookup can outlive a stop.
        TrackActor.VerifiedSender? sender = null;
        if (caller is InteropPrincipal.Session identity)
        {
            if (!Actors.TryGetActive(identity.TrackId, out var origin))
                throw KernelException.Forbidden("The calling Track is inactive.");
            sender = await origin.RequireSenderAsync(identity, ct).ConfigureAwait(false);
        }
        trackId ??= await ResolveTrackIdForSessionAsync(sessionId!, ct).ConfigureAwait(false);
        if (sender is not null && sender.Session.TrackId != trackId)
        {
            var target = await _store.GetTrackAsync(trackId, ct).ConfigureAwait(false);
            if (target is null)
            {
                if (sessionId is null && request.RequestKey is { } key && _store.SessionMessages is { } messages &&
                    await messages.FindTrackSendReceiptAsync(trackId, sender.Session.Id, key, ct).ConfigureAwait(false) is not null)
                    throw KernelException.Gone("The original Track was deleted.");
                throw KernelException.NotFound("Track not found.");
            }
            if (target.AreaId == MemoryTrackBinding.SystemAreaId)
                throw KernelException.Forbidden("System Tracks are private.");
        }
        return await Actors.GetOrActivate(trackId).SendSessionMessageAsync(sessionId, request, caller, ct, sender).ConfigureAwait(false);
    }

    public async Task WithdrawSessionMessageAsync(string sessionId, string messageId, InteropPrincipal caller, CancellationToken ct) =>
        await WriteActor(await ResolveTrackIdForSessionAsync(sessionId, ct).ConfigureAwait(false), caller)
            .WithdrawSessionMessageAsync(sessionId, messageId, caller, ct).ConfigureAwait(false);
    public async Task<AgentSessionDto> ControlSessionAsync(string sessionId, SessionControlRequest request, InteropPrincipal caller, CancellationToken ct) =>
        await WriteActor(await ResolveTrackIdForSessionAsync(sessionId, ct).ConfigureAwait(false), caller)
            .ControlSessionAsync(sessionId, request, caller, ct).ConfigureAwait(false);
    public async Task<SessionInteractionResult> RespondInteractionAsync(string sessionId, string interactionId, RespondInteractionRequest request,
        InteropPrincipal caller, CancellationToken ct) =>
        await WriteActor(await ResolveTrackIdForSessionAsync(sessionId, ct).ConfigureAwait(false), caller)
            .RespondInteractionAsync(sessionId, interactionId, request, caller, ct).ConfigureAwait(false);
}

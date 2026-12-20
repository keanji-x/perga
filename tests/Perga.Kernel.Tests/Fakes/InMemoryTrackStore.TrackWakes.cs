using Perga.Kernel.Ports;

namespace Perga.Kernel.Tests.Fakes;

internal sealed partial class InMemoryTrackStore : ITrackWakeStore
{
    private readonly List<TrackWake> _trackWakes = [];
    private long _wakeOrdinal;
    public ITrackWakeStore TrackWakes => this;
    public TimeProvider WakeClock { get; set; } = TimeProvider.System;
    public Action<string>? OnBeforeMarkWakeDropped { get; set; }
    private long NowMs() => WakeClock.GetUtcNow().ToUnixTimeMilliseconds();
    private void EnqueueWakeLocked(TrackWakeRequest request, bool once = false)
    {
        if (!_tracks.TryGetValue(request.TrackId, out var track) || track.ClosedAtMs is not null) return;
        if (once && _trackWakes.Any(w => w.TrackId == request.TrackId && w.CoalesceKey == request.CoalesceKey)) return;
        var now = NowMs();
        for (var i = 0; i < _trackWakes.Count; i++)
            if (_trackWakes[i] is { State: TrackWakeStates.Pending } w && request.CoalesceKey is not null &&
                w.TrackId == request.TrackId && w.CoalesceKey == request.CoalesceKey)
                _trackWakes[i] = w with { State = TrackWakeStates.Dropped, Reason = TrackWakeReasons.Coalesced, UpdatedAtMs = now };
        _trackWakes.Add(new(++_wakeOrdinal, $"wke_{Guid.NewGuid():N}", request.TrackId, request.TargetSessionId,
            request.Kind, request.CoalesceKey, request.Payload.GetRawText(), TrackWakeStates.Pending, null, null, 0, now, now));
    }
    public Task EnqueueAsync(TrackWakeRequest request, CancellationToken ct)
    { lock (_gate) EnqueueWakeLocked(request); return Task.CompletedTask; }
    public Task<IReadOnlyList<TrackWake>> ListAsync(string trackId, CancellationToken ct)
    { lock (_gate) return Task.FromResult<IReadOnlyList<TrackWake>>(_trackWakes.Where(w => w.TrackId == trackId).ToArray()); }
    public Task<IReadOnlyList<string>> ListPendingTracksAsync(CancellationToken ct)
    { lock (_gate) return Task.FromResult<IReadOnlyList<string>>(_trackWakes.Where(w => w.State == TrackWakeStates.Pending && _tracks[w.TrackId].ClosedAtMs is null).Select(w => w.TrackId).Distinct().Order().ToArray()); }
    public Action? BeforeWakeClaim { get; set; }
    public TrackWakeRequest? InsertBeforeWakeClaim { get; set; }
    public Task<IReadOnlyList<TrackWake>> ClaimBatchAsync(string trackId, string targetSessionId, int limit, CancellationToken ct,
        IReadOnlyCollection<string>? excludeWakeIds = null, long throughOrdinal = long.MaxValue)
    {
        lock (_gate)
        {
            BeforeWakeClaim?.Invoke();
            if (InsertBeforeWakeClaim is { } request)
            {
                InsertBeforeWakeClaim = null;
                EnqueueWakeLocked(request);
            }
            var now = NowMs();
            var claimed = new List<TrackWake>();
            for (var i = 0; i < _trackWakes.Count && claimed.Count < Math.Clamp(limit, 1, 32); i++)
                if (_trackWakes[i] is { State: TrackWakeStates.Pending } w && w.TrackId == trackId &&
                    w.Ordinal <= throughOrdinal && excludeWakeIds?.Contains(w.Id) != true &&
                    _tracks[trackId].ClosedAtMs is null && (w.TargetSessionId == targetSessionId || (w.TargetSessionId is null && _tracks[trackId].LeadSessionId == targetSessionId)))
                { w = w with { State = TrackWakeStates.Delivering, Attempts = w.Attempts + 1, UpdatedAtMs = now }; _trackWakes[i] = w; claimed.Add(w); }
            return Task.FromResult<IReadOnlyList<TrackWake>>(claimed);
        }
    }
    private bool Superseded(TrackWake w) => w.CoalesceKey is not null && _trackWakes.Any(n =>
        n.TrackId == w.TrackId && n.CoalesceKey == w.CoalesceKey &&
        (n.State == TrackWakeStates.Pending || n.State == TrackWakeStates.Delivering && n.Ordinal > w.Ordinal));

    public Action? BeforeWakeRelease { get; set; }
    public Task ReleaseClaimAsync(IReadOnlyList<TrackWake> batch, CancellationToken ct)
    {
        BeforeWakeRelease?.Invoke();
        lock (_gate)
        {
            var now = NowMs();
            for (var i = 0; i < _trackWakes.Count; i++)
                if (_trackWakes[i] is { State: TrackWakeStates.Delivering, TurnId: null } w && batch.Any(b => b.Id == w.Id))
                    _trackWakes[i] = Superseded(w)
                        ? w with { State = TrackWakeStates.Dropped, Reason = TrackWakeReasons.Coalesced, UpdatedAtMs = now }
                        : w with { State = TrackWakeStates.Pending, Attempts = Math.Max(0, w.Attempts - 1), UpdatedAtMs = now };
        }
        return Task.CompletedTask;
    }

    private Task TransitionAsync(IReadOnlyList<TrackWake> batch, string state, string? reason, string? turnId)
    {
        lock (_gate)
        {
            var now = NowMs();
            var expectedState = reason is TrackWakeReasons.SupersededByFlowWake or TrackWakeReasons.ClaimedByFlowJoin or TrackWakeReasons.ObservedByParent
                ? TrackWakeStates.Pending : TrackWakeStates.Delivering;
            for (var i = 0; i < _trackWakes.Count; i++)
                if (_trackWakes[i] is { } w && w.State == expectedState && batch.Any(b => b.Id == w.Id))
                    _trackWakes[i] = w with { State = state, Reason = reason, TurnId = turnId ?? w.TurnId, UpdatedAtMs = now };
        }
        return Task.CompletedTask;
    }
    public Action? BeforeWakeDone { get; set; }
    public Task MarkDoneAsync(IReadOnlyList<TrackWake> batch, string reason, string turnId, CancellationToken ct)
    {
        BeforeWakeDone?.Invoke();
        return TransitionAsync(batch, TrackWakeStates.Done, reason, turnId);
    }
    public Task MarkDroppedAsync(IReadOnlyList<TrackWake> batch, string reason, string? turnId, CancellationToken ct)
    {
        OnBeforeMarkWakeDropped?.Invoke(reason);
        return TransitionAsync(batch, TrackWakeStates.Dropped, reason, turnId);
    }
    public Task LinkTurnAsync(IReadOnlyList<TrackWake> batch, string turnId, CancellationToken ct, string? reason = null) => TransitionAsync(batch, TrackWakeStates.Delivering, reason, turnId);
    public Task<bool> CancelPendingWakeAsync(string trackId, string wakeId, CancellationToken ct)
    {
        lock (_gate)
        {
            var i = _trackWakes.FindIndex(w => w.Id == wakeId && w.TrackId == trackId && w.State == TrackWakeStates.Pending);
            if (i < 0) return Task.FromResult(false);
            _trackWakes[i] = _trackWakes[i] with { State = TrackWakeStates.Dropped, Reason = TrackWakeReasons.Canceled, UpdatedAtMs = NowMs() };
            return Task.FromResult(true);
        }
    }
    public Task<IReadOnlyList<string>> RecoverOnBootAsync(CancellationToken ct)
    {
        lock (_gate)
        {
            var now = NowMs();
            var tracks = _trackWakes.Where(w => w.State == TrackWakeStates.Delivering).Select(w => w.TrackId).Distinct().ToArray();
            for (var i = 0; i < _trackWakes.Count; i++)
                if (_trackWakes[i] is { State: TrackWakeStates.Delivering } w && Superseded(w))
                    _trackWakes[i] = w with { State = TrackWakeStates.Dropped, Reason = TrackWakeReasons.BootSuperseded, UpdatedAtMs = now };
            for (var i = 0; i < _trackWakes.Count; i++)
                if (_trackWakes[i] is { State: TrackWakeStates.Delivering } w)
                    _trackWakes[i] = w with { State = w.IsCritical ? TrackWakeStates.Pending : TrackWakeStates.Dropped,
                        Reason = w.IsCritical ? TrackWakeReasons.BootRequeued : TrackWakeReasons.BootDropped, TurnId = w.IsCritical ? null : w.TurnId,
                        UpdatedAtMs = now };
            return Task.FromResult<IReadOnlyList<string>>(tracks);
        }
    }
}

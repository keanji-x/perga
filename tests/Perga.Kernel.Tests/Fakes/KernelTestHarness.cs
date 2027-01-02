using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Events;
using Perga.Kernel.Tasks;
using Perga.Kernel.Ports;
using Perga.Kernel.Settings;
using Perga.Kernel.Templates;
using Perga.PolicyVm;
using Perga.ReportDoc;
using Perga.TermClient;
using Perga.VcsKit;

namespace Perga.Kernel.Tests.Fakes;

internal static class ReportStatePromptExtensions
{
    public static string WithoutReportState(this string prompt)
    {
        const string separator = "</report_state>\n\n";
        var end = prompt.StartsWith("<report_state>", StringComparison.Ordinal)
            ? prompt.IndexOf(separator, StringComparison.Ordinal)
            : -1;
        return end < 0 ? prompt : prompt[(end + separator.Length)..];
    }
}

internal static class TestJson
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        PropertyNameCaseInsensitive = true
    };

    public static JsonElement Parse(string json)
    {
        using var doc = JsonDocument.Parse(json);
        return doc.RootElement.Clone();
    }

    public static JsonElement FromObject<T>(T value) =>
        JsonSerializer.SerializeToElement(value, Options).Clone();
}

internal sealed class FakeManualTimeProvider : TimeProvider
{
    private DateTimeOffset _utcNow = new(2026, 11, 17, 12, 0, 0, TimeSpan.Zero);

    public override DateTimeOffset GetUtcNow() => _utcNow;

    public void Advance(TimeSpan delta)
    {
        _utcNow = _utcNow.Add(delta);
    }
}

internal sealed partial class InMemoryTrackStore : ITrackStore
{
    private readonly object _gate = new();
    private readonly Dictionary<string, AreaDto> _areas = new(StringComparer.Ordinal);
    private readonly Dictionary<string, TrackDto> _tracks = new(StringComparer.Ordinal);
    private readonly Dictionary<string, IReadOnlyList<TrackMountSpecDto>> _trackMounts = new(StringComparer.Ordinal);
    private readonly Dictionary<string, MemoryTrackBinding> _memoryBindings = new(StringComparer.Ordinal);
    private readonly Dictionary<string, ReportDocument> _reports = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string?> _templateSnapshots = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> _computeSources = new(StringComparer.Ordinal);
    private readonly Dictionary<(string TrackId, int DocRev), byte[]> _revisions = new();
    private readonly Dictionary<string, List<TaskDto>> _tasksByTrack = new(StringComparer.Ordinal);
    private readonly Dictionary<string, AgentSessionDto> _sessions = new(StringComparer.Ordinal);
    private readonly Dictionary<string, List<SessionTurnDto>> _turnsBySession = new(StringComparer.Ordinal);
    private readonly Dictionary<string, List<SessionItemDto>> _itemsBySession = new(StringComparer.Ordinal);
    private readonly Dictionary<string, AskDto> _asks = new(StringComparer.Ordinal);
    private readonly Dictionary<string, List<MailDto>> _mailsByToTrack = new(StringComparer.Ordinal);
    private readonly Dictionary<string, TerminalDto> _terminals = new(StringComparer.Ordinal);
    private readonly List<EventEnvelopeDto> _events = [];
    private long _nextItemId = 1;
    private long _nextEventId = 1;

    public bool FailTemplateUpdate { get; set; }
    public Action? AfterTemplateCommit { get; set; }
    public MemoryTrackBinding? MemoryBinding { get; set; }
    public Func<CancellationToken, Task>? BeforeMemoryTrackCreateAsync { get; set; }

    public int MarkInterruptedCalls { get; private set; }
    public int ListTracksCalls { get; private set; }

    public IReadOnlyList<EventEnvelopeDto> PersistedEvents
    {
        get
        {
            lock (_gate)
            {
                return _events.ToArray();
            }
        }
    }

    public IReadOnlyList<SessionTurnDto> GetTurnsForSession(string sessionId)
    {
        lock (_gate)
        {
            return _turnsBySession.TryGetValue(sessionId, out var list) ? list.ToArray() : [];
        }
    }

    public void SeedDirectAggregate(
        TrackDto track,
        ReportDocument report,
        IReadOnlyList<TaskDto> tasks,
        IReadOnlyList<AgentSessionDto> sessions,
        IReadOnlyList<SessionTurnDto>? turns = null,
        string? templateSnapshot = null)
    {
        lock (_gate)
        {
            _tracks[track.Id] = track;
            _reports[track.Id] = report;
            _templateSnapshots[track.Id] = templateSnapshot;
            _tasksByTrack[track.Id] = tasks.ToList();

            foreach (var ses in sessions)
            {
                _sessions[ses.Id] = ses;
            }

            if (turns is not null)
            {
                foreach (var trn in turns)
                {
                    if (!_turnsBySession.TryGetValue(trn.SessionId, out var tList))
                    {
                        tList = [];
                        _turnsBySession[trn.SessionId] = tList;
                    }

                    tList.Add(trn);
                }
            }
        }
    }

    public Task<IReadOnlyList<AreaDto>> ListAreasAsync(CancellationToken ct, bool includeSystem = false)
    {
        lock (_gate)
        {
            return Task.FromResult<IReadOnlyList<AreaDto>>(
                _areas.Values.OrderBy(a => a.SortOrder).ThenBy(a => a.CreatedAtMs).ToArray());
        }
    }

    public Task<AreaDto?> GetAreaAsync(string areaId, CancellationToken ct)
    {
        lock (_gate)
        {
            return Task.FromResult(_areas.TryGetValue(areaId, out var a) ? a : null);
        }
    }

    public Task<bool> IsUserAreaAsync(string areaId, CancellationToken ct)
    {
        lock (_gate)
        {
            return Task.FromResult(areaId is not ("sys_daily" or MemoryTrackBinding.SystemAreaId) && _areas.ContainsKey(areaId));
        }
    }

    public Task<string?> GetMemoryTrackIdAsync(string scopeKey, CancellationToken ct)
    {
        lock (_gate)
        {
            if (_memoryBindings.TryGetValue(scopeKey, out var stored))
                return Task.FromResult<string?>(stored.TrackId);
            return Task.FromResult(MemoryBinding is { } binding && binding.ScopeKey == scopeKey ? binding.TrackId : null);
        }
    }

    public Task<MemoryTrackBinding?> FindMemoryBindingByTrackIdAsync(string trackId, CancellationToken ct)
    {
        lock (_gate)
        {
            if (_memoryBindings.Values.FirstOrDefault(binding => binding.TrackId == trackId) is { } stored)
                return Task.FromResult<MemoryTrackBinding?>(stored);
            return Task.FromResult(MemoryBinding is { } binding && binding.TrackId == trackId ? binding : null);
        }
    }

    // Persisted context receipts are exercised with SQLite.
    public Task<string?> GetLatestMemoryContextModeAsync(string sessionId, int epoch, CancellationToken ct) =>
        Task.FromResult<string?>(null);

    public Task DeleteAreaWithMemoryTrackAsync(string areaId, string? expectedMemoryTrackId, CancellationToken ct) =>
        DeleteAreaAsync(areaId, ct, requireEmpty: true);

    public Task<IReadOnlyDictionary<string, AreaTrackCounts>> GetAreaTrackCountsAsync(CancellationToken ct = default)
    {
        lock (_gate)
        {
            return Task.FromResult<IReadOnlyDictionary<string, AreaTrackCounts>>(
                _tracks.Values.GroupBy(t => t.AreaId, StringComparer.Ordinal).ToDictionary(
                    group => group.Key,
                    group =>
                    {
                        var open = group.Count(t => t.ClosedAtMs is null);
                        return new AreaTrackCounts(open, group.Count() - open);
                    },
                    StringComparer.Ordinal));
        }
    }

    public Task<IReadOnlyList<TrackDto>> ListTracksAsync(string? areaId = null, bool includeClosed = false, CancellationToken ct = default)
    {
        lock (_gate)
        {
            ListTracksCalls++;
            var q = _tracks.Values.AsEnumerable();
            if (areaId is not null)
            {
                q = q.Where(t => t.AreaId == areaId);
            }

            if (!includeClosed)
            {
                q = q.Where(t => t.ClosedAtMs is null);
            }

            return Task.FromResult<IReadOnlyList<TrackDto>>(q.OrderBy(t => t.SortOrder).ThenBy(t => t.CreatedAtMs).ToArray());
        }
    }

    public Task<IReadOnlyDictionary<string, string>> GetReportSummariesAsync(
        IReadOnlyCollection<string> trackIds, CancellationToken ct = default)
    {
        lock (_gate)
        {
            return Task.FromResult<IReadOnlyDictionary<string, string>>(trackIds.Distinct(StringComparer.Ordinal)
                .Where(_reports.ContainsKey)
                .ToDictionary(id => id, id => _reports[id].Summary, StringComparer.Ordinal));
        }
    }

    public Task<TrackDto?> GetTrackAsync(string trackId, CancellationToken ct)
    {
        lock (_gate)
        {
            return Task.FromResult(_tracks.TryGetValue(trackId, out var t) ? t : null);
        }
    }

    public Task<TrackAggregateSnapshot?> LoadTrackAggregateAsync(string trackId, CancellationToken ct)
    {
        lock (_gate)
        {
            if (!_tracks.TryGetValue(trackId, out var track))
            {
                return Task.FromResult<TrackAggregateSnapshot?>(null);
            }

            var report = _reports.TryGetValue(trackId, out var r) ? r : new ReportDocument(0, "", "", []);
            var tasks = _tasksByTrack.TryGetValue(trackId, out var tl) ? tl.ToArray() : [];
            var sessions = _sessions.Values.Where(s => s.TrackId == trackId).OrderBy(s => s.CreatedAtMs).ToArray();
            var openAsks = _asks.Values.Where(a => a.TrackId == trackId && a.Status == AskStatus.Open).OrderBy(a => a.CreatedAtMs).ToArray();
            _templateSnapshots.TryGetValue(trackId, out var snap);

            return Task.FromResult<TrackAggregateSnapshot?>(
                new TrackAggregateSnapshot(track, report, tasks, sessions, openAsks, snap)
                {
                    ComputeSource = _computeSources.GetValueOrDefault(trackId)
                });
        }
    }

    public Task<IReadOnlyList<ReportBlock>> GetReportRevisionBlocksAsync(string trackId, int docRev, CancellationToken ct)
    {
        lock (_gate)
        {
            if (!_revisions.TryGetValue((trackId, docRev), out var compressed))
            {
                return Task.FromResult<IReadOnlyList<ReportBlock>>([]);
            }

            var json = Encoding.UTF8.GetString(compressed);
            var blocks = JsonSerializer.Deserialize<List<ReportBlock>>(json) ?? [];
            return Task.FromResult<IReadOnlyList<ReportBlock>>(blocks);
        }
    }

    public Task<IReadOnlyList<SessionSearchItemDto>> ReadSessionSearchItemsAsync(string? areaId, string? trackId,
        (long UpdatedAtMs, string SessionId)? before, int? limit, CancellationToken ct) =>
        throw new NotSupportedException();

    public Action<string>? OnListSessionItems { get; set; }

    public Task<IReadOnlyList<SessionItemDto>> ListSessionItemsAsync(string sessionId, long afterId = 0, int limit = 100,
        CancellationToken ct = default, bool latest = false, long? beforeId = null, IReadOnlyList<string>? kinds = null)
    {
        OnListSessionItems?.Invoke(sessionId);
        lock (_gate)
        {
            if (!_itemsBySession.TryGetValue(sessionId, out var list))
            {
                return Task.FromResult<IReadOnlyList<SessionItemDto>>([]);
            }

            var items = list.Where(item => item.Id > afterId && (beforeId is null || item.Id < beforeId));
            if (kinds is { Count: > 0 })
                items = items.Where(item => kinds.Contains(item.Kind));
            var page = latest || beforeId is not null
                ? items.OrderByDescending(item => item.Id).Take(limit).Reverse()
                : items.OrderBy(item => item.Id).Take(limit);
            return Task.FromResult<IReadOnlyList<SessionItemDto>>(page.Select(WithAuthor).ToArray());
        }

        SessionItemDto WithAuthor(SessionItemDto item)
        {
            if (item.Kind != "user" || !item.Payload.TryGetProperty("inputId", out var input) ||
                !_messages.TryGetValue((sessionId, input.GetString()!), out var message))
                return item;
            if (message.AuthorId == SessionMessageAuthors.Owner) return item with { OwnerRequestKey = message.RequestKey };
            var sender = _sessions.GetValueOrDefault(message.AuthorId);
            var track = sender is null ? null : _tracks.GetValueOrDefault(sender.TrackId);
            var payload = item.Payload.EnumerateObject().ToDictionary(p => p.Name, p => (object?)p.Value);
            payload["authorSessionId"] = message.AuthorId;
            payload["authorTrackId"] = sender?.TrackId;
            payload["authorSessionTitle"] = sender?.Title;
            payload["authorTrackTitle"] = track?.Title;
            payload["authorIsLead"] = track?.LeadSessionId == message.AuthorId;
            return item with { Payload = TestJson.FromObject(payload) };
        }
    }

    public Task<IReadOnlyList<MailDto>> ListMailsAsync(string trackId, bool unreadOnly = false, CancellationToken ct = default)
    {
        lock (_gate)
        {
            if (!_mailsByToTrack.TryGetValue(trackId, out var list))
            {
                return Task.FromResult<IReadOnlyList<MailDto>>([]);
            }

            var q = list.Where(m => m.Direction != MailDirections.ExternalOut && (!unreadOnly || m.ReadAtMs is null));
            return Task.FromResult<IReadOnlyList<MailDto>>(q.OrderByDescending(m => m.CreatedAtMs).ToArray());
        }
    }

    public Task<IReadOnlyList<TerminalDto>> ListTerminalsAsync(string trackId, CancellationToken ct)
    {
        lock (_gate)
        {
            return Task.FromResult<IReadOnlyList<TerminalDto>>(
                _terminals.Values.Where(t => t.TrackId == trackId).OrderBy(t => t.CreatedAtMs).ToArray());
        }
    }

    public Task<long> GetEventTipIdAsync(CancellationToken ct)
    {
        lock (_gate)
        {
            return Task.FromResult(_events.Max(e => e.EventId) ?? 0);
        }
    }

    public Func<IReadOnlyList<EventEnvelopeDto>, Task>? BeforeEventPublication { get; set; }

    public async Task<IReadOnlyList<EventEnvelopeDto>> ListEventsSinceAsync(long sinceEventId, string? trackId = null, int limit = 500, CancellationToken ct = default)
    {
        IReadOnlyList<EventEnvelopeDto> events;
        lock (_gate)
        {
            var q = _events.Where(e => e.EventId > sinceEventId);
            if (trackId is not null) q = q.Where(e => e.TrackId == trackId);
            events = q.OrderBy(e => e.EventId).Take(limit).ToArray();
        }
        if (BeforeEventPublication is { } before) await before(events);
        return events;
    }

    public string DatabaseId { get; } = Guid.NewGuid().ToString("N");

    public Task<IReadOnlyList<StoredTrackOverlay>> ListStoredTrackOverlaysAsync(bool includeClosed = false, CancellationToken ct = default)
    {
        lock (_gate)
        {
            var tracks = _tracks.Values
                .Where(t => includeClosed || t.ClosedAtMs is null)
                .OrderByDescending(t => t.UpdatedAtMs)
                .ThenBy(t => t.Id, StringComparer.Ordinal)
                .ToArray();

            var list = new List<StoredTrackOverlay>(tracks.Length);
            foreach (var tr in tracks)
            {
                var isWorking = _sessions.Values.Any(s => s.TrackId == tr.Id && s.Status is "queued" or "running")
                                || (_tasksByTrack.TryGetValue(tr.Id, out var tl) && tl.Any(t => t.Status is TaskRunStatus.Running or TaskRunStatus.Verifying));
                var openAsks = _asks.Values.Count(a => a.TrackId == tr.Id && a.Status == AskStatus.Open);
                var previews = new TrackOverlayPreviewCandidates(Summary: _reports.GetValueOrDefault(tr.Id)?.Summary);
                var open = tr.ClosedAtMs is null;
                var (text, kind) = TrackOverlayPreview.Select(previews, open);
                list.Add(new(new(tr.Id, tr.AreaId, open && isWorking, open ? openAsks : 0, 0, false, false, tr.UpdatedAtMs,
                    PreviewText: text, PreviewKind: kind), previews));
            }

            return Task.FromResult<IReadOnlyList<StoredTrackOverlay>>(list);
        }
    }

    public Func<string, Task>? BeforeSessionLookup { get; set; }

    public async Task<string?> FindTrackIdBySessionAsync(string sessionId, CancellationToken ct)
    {
        if (BeforeSessionLookup is { } before) await before(sessionId).WaitAsync(ct);
        lock (_gate) return _sessions.GetValueOrDefault(sessionId)?.TrackId;
    }

    public Task<AreaDto> UpsertAreaAsync(AreaDto area, CancellationToken ct)
    {
        lock (_gate)
        {
            _areas[area.Id] = area;
            return Task.FromResult(area);
        }
    }

    public Task<AreaDto> UpdateAreaAsync(AreaDto area, CancellationToken ct)
    {
        lock (_gate)
        {
            if (!_areas.ContainsKey(area.Id))
                throw KernelException.NotFound($"Area '{area.Id}' not found.");
            _areas[area.Id] = area;
            return Task.FromResult(area);
        }
    }

    public Task DeleteAreaAsync(string areaId, CancellationToken ct, bool requireEmpty = false)
    {
        lock (_gate)
        {
            _areas.Remove(areaId);
            foreach (var track in _tracks.Values.Where(t => t.AreaId == areaId).ToArray())
            {
                DeleteTrackLocked(track.Id);
            }

            return Task.CompletedTask;
        }
    }

    private readonly Dictionary<(string Operation, string Scope, string Key), (string Id, string Hash)> _creationReceipts = [];
    private readonly Dictionary<string, WorkspacePreparation> _workspacePreparations = [];

    public Task<string?> FindCreationAsync(ResourceCreationKey key, CancellationToken ct)
    {
        lock (_gate)
        {
            if (!_creationReceipts.TryGetValue((key.Operation, key.ScopeId, key.Key), out var receipt))
                return Task.FromResult<string?>(null);
            if (receipt.Hash != key.Hash)
                throw KernelException.Conflict("This request key was already used with different input.");
            return Task.FromResult<string?>(receipt.Id);
        }
    }

    public Task<string> CreateAreaAsync(AreaDto area, ResourceCreationKey? key, CancellationToken ct, EventEnvelopeDto? evt = null)
    {
        lock (_gate)
        {
            if (key is not null && FindCreationAsync(key, ct).Result is { } replay)
                return Task.FromResult(replay);
            _areas.Add(area.Id, area);
            SaveReceipt(key, area.Id);
            if (evt is not null)
                AppendEventLocked(evt);
            return Task.FromResult(area.Id);
        }
    }

    public async Task<string> CreateTrackAsync(TrackCreation creation, ResourceCreationKey? key, CancellationToken ct)
    {
        var (track, report, templateSnapshot, lead, tasks, firstInput, preparation, events, _, _) = creation;
        var memory = creation.MemoryBinding;
        if (memory is not null && BeforeMemoryTrackCreateAsync is { } before)
            await before(ct);
        lock (_gate)
        {
            if (key is not null && FindCreationAsync(key, ct).Result is { } replay)
                return replay;
            if (memory is not null && _memoryBindings.TryGetValue(memory.ScopeKey, out var existing))
                return existing.TrackId;
            _tracks.Add(track.Id, track);
            if (memory is not null)
                _memoryBindings.Add(memory.ScopeKey, memory);
            _trackSchedules.AddRange(creation.FlowClocks);
            _reports[track.Id] = report;
            _revisions[(track.Id, report.DocRev)] = new InMemoryReportDocEngine().CompressZstd(report.Blocks);
            _templateSnapshots[track.Id] = templateSnapshot;
            _tasksByTrack[track.Id] = tasks.ToList();
            _sessions[lead.Id] = lead;
            if (firstInput is not null)
                InsertInputLocked(lead, firstInput);
            if (preparation is not null)
                _workspacePreparations.Add(track.Id, preparation);
            foreach (var evt in events)
                AppendEventLocked(evt);
            SaveReceipt(key, track.Id);
            return track.Id;
        }
    }

    private void SaveReceipt(ResourceCreationKey? key, string id)
    {
        if (key is not null)
            _creationReceipts.Add((key.Operation, key.ScopeId, key.Key), (id, key.Hash));
    }

    public Task<WorkspacePreparation?> GetWorkspacePreparationAsync(string trackId, CancellationToken ct)
    {
        lock (_gate)
            return Task.FromResult(_workspacePreparations.GetValueOrDefault(trackId));
    }

    public Task<IReadOnlyList<PersistedSessionInput>> ListAcceptedTrackInputsAsync(string trackId, CancellationToken ct)
    {
        lock (_gate) return Task.FromResult<IReadOnlyList<PersistedSessionInput>>(_inputs.Values
            .Where(i => _sessions[i.Receipt.SessionId].TrackId == trackId && i.Receipt.TurnStatus == "queued")
            .GroupBy(i => i.Receipt.TurnId).Select(g => g.First() with { Content = string.Join("\n\n", g.Select(i => i.Content)) }).ToArray());
    }

    public Task<IReadOnlyList<string>> RecoverWorkspacePreparationsAsync(CancellationToken ct) =>
        Task.FromResult<IReadOnlyList<string>>([]);

    public Task<bool> TryClaimWorkspacePreparationAsync(string trackId, WorkspacePreparationPhase expected, WorkspacePreparation claimed, CancellationToken ct)
    {
        lock (_gate)
        {
            if (!_workspacePreparations.TryGetValue(trackId, out var preparation) || preparation.Phase != expected)
                return Task.FromResult(false);
            _workspacePreparations[trackId] = claimed;
            return Task.FromResult(true);
        }
    }

    public Task SaveWorkspacePreparationAsync(string trackId, WorkspacePreparation preparation, TrackDto? readyTrack, EventEnvelopeDto? evt, CancellationToken ct)
    {
        lock (_gate)
        {
            _workspacePreparations[trackId] = preparation;
            if (readyTrack is not null)
                _tracks[trackId] = readyTrack;
            if (evt is not null)
                AppendEventLocked(evt);
            return Task.CompletedTask;
        }
    }

    public Task<IReadOnlyList<TrackMountSpecDto>> ReadTrackMountsAsync(string trackId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
            return Task.FromResult(_tracks.TryGetValue(trackId, out var track) && track.AreaId != MemoryTrackBinding.SystemAreaId
                ? _trackMounts.GetValueOrDefault(trackId) ?? [] : []);
    }

    public Task<TrackComputeSourceSnapshot?> ReadTrackComputeSnapshotAsync(string trackId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (!_tracks.TryGetValue(trackId, out var track) || track.AreaId == MemoryTrackBinding.SystemAreaId)
                return Task.FromResult<TrackComputeSourceSnapshot?>(null);

            return Task.FromResult<TrackComputeSourceSnapshot?>(new(
                track,
                _computeSources.GetValueOrDefault(trackId),
                _tasksByTrack.TryGetValue(trackId, out var tasks) ? tasks.ToArray() : [],
                _sessions.Values.Where(session => session.TrackId == trackId).OrderBy(session => session.CreatedAtMs).ToArray(),
                _trackSchedules.Where(schedule => schedule.TrackId == trackId)
                    .OrderBy(schedule => schedule.NextFireAtMs ?? long.MaxValue).ThenBy(schedule => schedule.CreatedAtMs).ToArray(),
                _trackMounts.GetValueOrDefault(trackId) ?? []));
        }
    }

    public async Task ReplaceTrackMountsAndEmitAsync(TrackDto track, IReadOnlyList<TrackMountSpecDto> mounts,
        EventEnvelopeDto evt, CancellationToken ct, Func<CancellationToken, Task>? beforeWrite = null)
    {
        if (beforeWrite is not null)
            await beforeWrite(ct);
        lock (_gate)
        {
            var current = _tracks[track.Id];
            if (current.ClosedAtMs is not null || current.AreaId == MemoryTrackBinding.SystemAreaId)
                throw KernelException.Conflict("Track is no longer available for mount updates.");
            _tracks[track.Id] = current with { UpdatedAtMs = track.UpdatedAtMs };
            _trackMounts[track.Id] = mounts.ToArray();
            AppendEventLocked(evt);
        }
    }

    internal Action? BeforeReadTrackFactSnapshots { get; set; }

    public Task<IReadOnlyDictionary<string, TrackFactSnapshot>> ReadTrackFactSnapshotsAsync(
        IReadOnlyList<string> sourceTrackIds, CancellationToken ct)
    {
        BeforeReadTrackFactSnapshots?.Invoke();
        lock (_gate)
        {
            IReadOnlyDictionary<string, TrackFactSnapshot> snapshots = _tracks.Values
                .Where(track => track.AreaId != MemoryTrackBinding.SystemAreaId && sourceTrackIds.Contains(track.Id))
                .ToDictionary(track => track.Id, track => new TrackFactSnapshot(
                    track.Title, track.Data, track.DataRev, track.UpdatedAtMs, track.ClosedAtMs), StringComparer.Ordinal);
            return Task.FromResult(snapshots);
        }
    }

    public Task UpdateTrackComputeAndEmitAsync(TrackDto track, string? source, EventEnvelopeDto evt, CancellationToken ct, Action? beforeWrite = null)
    {
        lock (_gate)
        {
            beforeWrite?.Invoke();
            var existing = _tracks[track.Id];
            if (existing.ComputeRev != track.ComputeRev - 1 || existing.ClosedAtMs is not null)
                throw KernelException.Conflict("Track compute revision conflict or Track closed.");
            _tracks[track.Id] = existing with
            {
                HasCompute = source is not null,
                ComputeRev = track.ComputeRev,
                UpdatedAtMs = track.UpdatedAtMs
            };
            if (source is not null)
                _computeSources[track.Id] = source;
            else
                _computeSources.Remove(track.Id);
            AppendEventLocked(evt);
            return Task.CompletedTask;
        }
    }

    public Task UpdateTrackAndEmitAsync(TrackDto track, EventEnvelopeDto? evt, CancellationToken ct, bool writeData = false, Action? beforeWrite = null)
    {
        lock (_gate)
        {
            beforeWrite?.Invoke();
            if (_tracks.TryGetValue(track.Id, out var existing))
            {
                if (!writeData)
                    track = track with { Data = existing.Data, DataRev = existing.DataRev };
                track = track with { HasCompute = existing.HasCompute, ComputeRev = existing.ComputeRev };
                track = track with { FlowRev = existing.FlowRev, FlowSpecJson = existing.FlowSpecJson, FlowFileSha256 = existing.FlowFileSha256 };
            }
            _tracks[track.Id] = track;
            if (track.ClosedAtMs is not null)
            {
                for (var i = 0; i < _trackWakes.Count; i++)
                    if (_trackWakes[i] is { State: TrackWakeStates.Pending or TrackWakeStates.Delivering } w && w.TrackId == track.Id)
                        _trackWakes[i] = w with { State = TrackWakeStates.Dropped, Reason = TrackWakeReasons.TrackClosed };
                for (var i = 0; i < _trackSchedules.Count; i++)
                    if (_trackSchedules[i] is { State: TrackScheduleStates.Active } s && s.TrackId == track.Id)
                        _trackSchedules[i] = s with { State = TrackScheduleStates.Canceled, NextFireAtMs = null, UpdatedAtMs = track.UpdatedAtMs };
            }
            if (evt is not null)
            {
                AppendEventLocked(evt);
            }

            return Task.CompletedTask;
        }
    }

    public Func<Task>? BeforeChildCloseWrite { get; set; }

    public async Task CloseChildTrackAndAppendReportAsync(TrackDto child, EventEnvelopeDto trackEvent, ParentReportCloseEntry report,
        CancellationToken ct, Action? beforeWrite)
    {
        if (BeforeChildCloseWrite is { } before) await before();
        lock (_gate)
        {
            beforeWrite?.Invoke();
            if (!_tracks.TryGetValue(child.Id, out var current) || current.OriginTrackId != report.TrackId || current.ClosedAtMs is not null)
                throw KernelException.Conflict("Child Track state or origin changed before closing.");
            if (_reports[report.TrackId].DocRev + 1 != report.Document.DocRev)
                throw KernelException.Conflict("Report revision changed before saving.");

            UpdateTrackAndEmitAsync(child, trackEvent, ct).GetAwaiter().GetResult();
            SaveReportAsync(report.TrackId, report.Document, report.CompressedBlocks, report.AuthorSessionId,
                "Close child Track", report.Event, ct).GetAwaiter().GetResult();
        }
    }

    public Task RecordFlowFileHashAsync(string trackId, long flowRev, string sha256, CancellationToken ct)
    {
        lock (_gate)
        {
            if (_tracks.TryGetValue(trackId, out var track) && track.FlowRev == flowRev)
                _tracks[trackId] = track with { FlowFileSha256 = sha256 };
        }
        return Task.CompletedTask;
    }

    public Action<TrackDto, long>? OnBeforeCommitTrackFlow { get; set; }

    public Task<IReadOnlyDictionary<string, TaskSettlementResult>> CommitTrackFlowAsync(
        TrackDto track,
        long expectedFlowRev,
        IReadOnlyList<TaskDto> upsertedTasks,
        IReadOnlyList<TrackScheduleDto> activeFlowSchedules,
        IReadOnlyList<string> canceledFlowScheduleIds,
        IReadOnlyList<EventEnvelopeDto> events,
        CancellationToken ct,
        Action? beforeWrite = null,
        IReadOnlyDictionary<string, string?>? settlingTasks = null,
        IReadOnlySet<string>? resetClockIds = null)
    {
        OnBeforeCommitTrackFlow?.Invoke(track, expectedFlowRev);
        return Task.FromResult(CommitTrackFlow(track, expectedFlowRev, upsertedTasks, activeFlowSchedules, canceledFlowScheduleIds, events,
            resetClockIds, beforeWrite, settlingTasks));
    }

    private IReadOnlyDictionary<string, TaskSettlementResult> CommitTrackFlow(
        TrackDto track,
        long expectedFlowRev,
        IReadOnlyList<TaskDto> upsertedTasks,
        IReadOnlyList<TrackScheduleDto> activeFlowSchedules,
        IReadOnlyList<string> canceledFlowScheduleIds,
        IReadOnlyList<EventEnvelopeDto> events,
        IReadOnlySet<string>? resetClockIds = null,
        Action? beforeWrite = null,
        IReadOnlyDictionary<string, string?>? settlingTasks = null)
    {
        lock (_gate)
        {
            beforeWrite?.Invoke();
            if (!_tracks.TryGetValue(track.Id, out var existing))
                throw KernelException.NotFound($"Track '{track.Id}' not found.");
            if (existing.FlowRev != expectedFlowRev)
                throw KernelException.Conflict($"Flow revision conflict: expected {expectedFlowRev}, current {existing.FlowRev}.");
            if (settlingTasks is not null)
                foreach (var task in upsertedTasks.Where(task => settlingTasks.ContainsKey(task.Id)))
                    OnBeforeUpsertTask?.Invoke(task, null);

            _tracks[track.Id] = existing with
            {
                FlowSpecJson = track.FlowSpecJson,
                FlowRev = track.FlowRev,
                FlowFileSha256 = track.FlowFileSha256,
                UpdatedAtMs = track.UpdatedAtMs
            };

            var settled = WriteFlowTasksLocked(track.Id, upsertedTasks, settlingTasks);

            foreach (var schedule in activeFlowSchedules)
            {
                var idx = _trackSchedules.FindIndex(s => s.TrackId == track.Id && s.Id == schedule.Id);
                if (idx >= 0)
                {
                    var prev = _trackSchedules[idx];
                    var keepProgress = resetClockIds?.Contains(schedule.Id) != true && prev.State != TrackScheduleStates.Canceled &&
                        prev.ScheduleKind == schedule.ScheduleKind &&
                        prev.CronExpr == schedule.CronExpr &&
                        prev.Timezone == schedule.Timezone &&
                        prev.RunAtMs == schedule.RunAtMs;
                    var nextFire = schedule.MaxOccurrences is { } cap && prev.FiredCount >= cap
                        ? null : prev.NextFireAtMs ?? schedule.NextFireAtMs;
                    _trackSchedules[idx] = keepProgress
                        ? schedule with
                        {
                            State = nextFire is null ? TrackScheduleStates.Done : TrackScheduleStates.Active,
                            NextFireAtMs = nextFire,
                            LastFiredAtMs = prev.LastFiredAtMs,
                            FiredCount = prev.FiredCount,
                            CreatedAtMs = prev.CreatedAtMs
                        }
                        : schedule with { CreatedAtMs = prev.CreatedAtMs };
                }
                else
                {
                    _trackSchedules.Add(schedule);
                }
            }

            CancelFlowSchedulesLocked(track.Id, canceledFlowScheduleIds, track.UpdatedAtMs);

            foreach (var evt in events)
            {
                AppendEventLocked(evt);
            }

            return settled;
        }
    }

    public Task<IReadOnlyDictionary<string, TaskSettlementResult>> ArchiveFlowTasksAsync(
        string trackId, IReadOnlyList<TaskDto> archivedTasks, IReadOnlyList<string> canceledFlowScheduleIds,
        EventEnvelopeDto evt, CancellationToken ct, IReadOnlyDictionary<string, string?> settlingTasks)
    {
        lock (_gate)
        {
            ct.ThrowIfCancellationRequested();
            // Run failure injection before changing tasks, session settlement state, clocks, or events.
            foreach (var task in archivedTasks)
                OnBeforeUpsertTask?.Invoke(task, null);

            var settled = WriteFlowTasksLocked(trackId, archivedTasks, settlingTasks);
            if (CancelFlowSchedulesLocked(trackId, canceledFlowScheduleIds, evt.CreatedAtMs))
                AppendEventLocked(new(null, evt.AreaId, trackId, KernelEventKinds.TrackSchedulesUpdated,
                    TestJson.FromObject(new { trackId }), evt.CreatedAtMs));
            AppendEventLocked(evt);
            return Task.FromResult(settled);
        }
    }

    private IReadOnlyDictionary<string, TaskSettlementResult> WriteFlowTasksLocked(
        string trackId, IReadOnlyList<TaskDto> upsertedTasks, IReadOnlyDictionary<string, string?>? settlingTasks)
    {
        if (!_tasksByTrack.TryGetValue(trackId, out var list))
        {
            list = [];
            _tasksByTrack[trackId] = list;
        }

        var settled = new Dictionary<string, TaskSettlementResult>(StringComparer.Ordinal);
        foreach (var task in upsertedTasks)
        {
            list.RemoveAll(t => t.TaskKey == task.TaskKey && t.Id != task.Id);
            var idx = list.FindIndex(t => t.Id == task.Id);
            if (idx >= 0) list[idx] = task;
            else list.Add(task);

            if (settlingTasks?.TryGetValue(task.Id, out var ownedSessionId) == true && ownedSessionId is not null)
            {
                var result = SettleOwnedSessionLocked(task, ownedSessionId);
                if (result.QueueChanged)
                    settled[ownedSessionId] = result;
            }
        }

        return settled;
    }

    private bool CancelFlowSchedulesLocked(string trackId, IReadOnlyList<string> canceledFlowScheduleIds, long now)
    {
        var canceled = false;
        foreach (var scheduleId in canceledFlowScheduleIds)
        {
            var idx = _trackSchedules.FindIndex(s => s.TrackId == trackId && s.Id == scheduleId &&
                s.NodeKey is not null && s.State == TrackScheduleStates.Active);
            if (idx >= 0)
            {
                canceled = true;
                _trackSchedules[idx] = _trackSchedules[idx] with
                {
                    State = TrackScheduleStates.Canceled,
                    NextFireAtMs = null,
                    UpdatedAtMs = now
                };
            }
        }
        return canceled;
    }

    public Task<IReadOnlyDictionary<string, TaskSettlementResult>> UpdateTrackTemplateAndEmitAsync(TrackDto track, string? templateSnapshot, EventEnvelopeDto evt, CancellationToken ct, bool writeData = false, TrackFlowUpdate? flow = null, TemplateReportSeed? reportSeed = null, Action? beforeWrite = null)
    {
        lock (_gate)
        {
            beforeWrite?.Invoke();
            if (FailTemplateUpdate) throw new IOException("template persistence failure");
            if (reportSeed is not null)
            {
                var previous = _reports[track.Id];
                if (!TemplateReport.IsBlank(previous))
                    throw KernelException.Conflict("Cannot seed a non-empty report.");
                if (reportSeed.Document.DocRev != checked(previous.DocRev + 1))
                    throw KernelException.Conflict("Report revision changed before seeding.");
            }
            _templateSnapshots[track.Id] = templateSnapshot;
            var settled = flow is not null
                ? CommitTrackFlow(track, flow.ExpectedRev, flow.Tasks, flow.Clocks, flow.CanceledClockIds, [],
                    flow.ResetClockIds, settlingTasks: flow.SettlingTasks)
                : new Dictionary<string, TaskSettlementResult>();
            UpdateTrackAndEmitAsync(track, evt, ct, writeData).GetAwaiter().GetResult();
            if (reportSeed is not null)
                SaveReportAsync(track.Id, reportSeed.Document, reportSeed.CompressedBlocks, reportSeed.AuthorSessionId,
                    "Seed template report", reportSeed.Event, ct).GetAwaiter().GetResult();
            AfterTemplateCommit?.Invoke();
            return Task.FromResult(settled);
        }
    }

    public Task DeleteTrackAsync(string trackId, CancellationToken ct)
    {
        lock (_gate)
        {
            DeleteTrackLocked(trackId);
            return Task.CompletedTask;
        }
    }

    public Task SaveReportPinnedAsync(
        string trackId, string pinnedMarkdown, int pinnedRev, int expectedPinnedRev,
        EventEnvelopeDto evt, CancellationToken ct, Action? beforeWrite = null)
    {
        lock (_gate)
        {
            beforeWrite?.Invoke();
            var report = _reports[trackId];
            if (expectedPinnedRev != report.PinnedRev)
                throw KernelException.Conflict("Pinned report revision changed.");
            _reports[trackId] = report with { PinnedMarkdown = pinnedMarkdown, PinnedRev = pinnedRev };
            _tracks[trackId] = _tracks[trackId] with { UpdatedAtMs = evt.CreatedAtMs };
            AppendEventLocked(evt);
            return Task.CompletedTask;
        }
    }

    public Task SaveReportAsync(
        string trackId,
        ReportDocument report,
        byte[] compressedRevisionBlocks,
        string? authorSessionId,
        string commitMessage,
        EventEnvelopeDto evt,
        CancellationToken ct,
        Action? beforeWrite = null)
    {
        lock (_gate)
        {
            beforeWrite?.Invoke();
            var previous = _reports[trackId];
            if (report.PinnedRev != previous.PinnedRev || report.PinnedMarkdown != previous.PinnedMarkdown)
                report = report with { PinnedMarkdown = previous.PinnedMarkdown, PinnedRev = previous.PinnedRev };
            _reports[trackId] = report;
            if (authorSessionId is null) EnqueueWakeLocked(TrackWakeRequests.Report(trackId, report.DocRev, evt.Payload));
            _revisions[(trackId, report.DocRev)] = compressedRevisionBlocks.ToArray();

            AppendEventLocked(evt);
            return Task.CompletedTask;
        }
    }

    public Action<TaskDto, AgentSessionDto?>? OnBeforeUpsertTask { get; set; }

    public Task UpsertTaskAsync(
        TaskDto task,
        EventEnvelopeDto? evt,
        CancellationToken ct,
        AgentSessionDto? session = null,
        EventEnvelopeDto? sessionEvent = null, SessionMessage? initialMessage = null,
        bool writeNewRunBoundary = false)
    {
        lock (_gate)
        {
            OnBeforeUpsertTask?.Invoke(task, session);
            if (session is not null)
                StoreSessionLocked(session);
            if (sessionEvent is not null)
                AppendEventLocked(sessionEvent);
            if (initialMessage is not null) _messages.Add(Key(initialMessage), initialMessage);
            if (!_tasksByTrack.TryGetValue(task.TrackId, out var list))
            {
                list = [];
                _tasksByTrack[task.TrackId] = list;
            }

            var idx = list.FindIndex(t => t.Id == task.Id);
            if (idx >= 0)
            {
                list[idx] = task;
            }
            else
            {
                list.Add(task);
            }

            if (evt is not null)
                AppendEventLocked(evt);
            return Task.CompletedTask;
        }
    }

    public Task<TaskSettlementResult> SettleTaskAsync(TaskDto task, EventEnvelopeDto? evt, CancellationToken ct,
        string? interruptOwnedSessionId = null, string? wakePrompt = null, bool suppressDefaultWake = false,
        string? wakeCoalesceKey = null, TrackDataWrite? dataWrite = null)
    {
        lock (_gate)
        {
            if (dataWrite is { Track: var track, Event: var trackEvent })
                UpdateTrackAndEmitAsync(track, trackEvent, ct, writeData: true).GetAwaiter().GetResult();
            UpsertTaskAsync(task, null, ct).GetAwaiter().GetResult();
            var result = interruptOwnedSessionId is { } sessionId
                ? SettleOwnedSessionLocked(task, sessionId)
                : new TaskSettlementResult(false);
            if (!suppressDefaultWake)
            {
                var child = task.SessionId is { } childId ? _sessions.GetValueOrDefault(childId) : null;
                if (child?.ParentSessionId is { } parentId && child.NotifyParent == "task_settled")
                {
                    if (_sessions.TryGetValue(parentId, out var parent) && parent.ArchivedAtMs is null)
                        EnqueueWakeLocked(TrackWakeRequests.TaskSettled(task, wakePrompt, wakeCoalesceKey) with { TargetSessionId = parentId }, once: true);
                }
                else if (TaskSessionOwnership.DefaultsSettlementToLead(task, child?.ParentSessionId))
                    EnqueueWakeLocked(TrackWakeRequests.TaskSettled(task, wakePrompt, wakeCoalesceKey), once: true);
            }

            if (evt is not null)
            {
                AppendEventLocked(evt);
            }

            return Task.FromResult(result);
        }
    }

    private TaskSettlementResult SettleOwnedSessionLocked(TaskDto task, string sessionId)
    {
        var result = InterruptUnstartedOwnedSessionWorkLocked(sessionId, task.UpdatedAtMs);
        if (result.Session is { } session)
        {
            AppendEventLocked(new(null, _tracks[session.TrackId].AreaId, session.TrackId,
                KernelEventKinds.SessionUpdated, TestJson.FromObject(session), session.UpdatedAtMs));
        }
        return result;
    }

    public Action<AgentSessionDto>? OnBeforeUpsertSession { get; set; }

    public Task<AgentSessionDto> UpsertSessionAsync(AgentSessionDto session, EventEnvelopeDto? evt, CancellationToken ct,
        bool invalidateForkAnchors = false, bool rollbackStartsEmpty = true)
    {
        OnBeforeUpsertSession?.Invoke(session);
        lock (_gate)
        {
            if (invalidateForkAnchors)
            {
                var latest = _turnsBySession.GetValueOrDefault(session.Id)?.Max(turn => (int?)turn.TurnIndex) ?? 0;
                session = session with { RollbackFloorTurnIndex = Math.Max(session.RollbackFloorTurnIndex, latest),
                    RollbackStartsEmpty = rollbackStartsEmpty };
            }
            StoreSessionLocked(session, invalidateForkAnchors: invalidateForkAnchors);
            if (evt is not null)
            {
                AppendEventLocked(evt);
            }

            return Task.FromResult(_sessions[session.Id]);
        }
    }

    public Task<IReadOnlyList<(string TrackId, PersistedSessionInput Input)>> RecoverSessionInputsAsync(CancellationToken ct)
    {
        lock (_gate)
        {
            foreach (var group in _inputs.Values.Where(i => i.Receipt.TurnStatus == "running").GroupBy(i => i.Receipt.TurnId).ToArray())
            {
                var first = group.First();
                var session = _sessions[first.Receipt.SessionId];
                foreach (var member in group)
                {
                    _inputs[Key(member)] = member with { Receipt = member.Receipt with { TurnStatus = "unknown",
                        DeliveryState = member.Receipt.DeliveryState == "dispatching" ? "unknown" : member.Receipt.DeliveryState } };
                }
                var turns = _turnsBySession[session.Id];
                var index = turns.FindIndex(t => t.Id == first.Receipt.TurnId);
                turns[index] = turns[index] with { Status = "unknown", ErrorText = "Host stopped during dispatch." };
                _sessions[session.Id] = session with { Status = "unknown" };
                AppendEventLocked(new(null, _tracks[session.TrackId].AreaId, session.TrackId, KernelEventKinds.TurnCompleted,
                    TestJson.FromObject(turns[index]), DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
            }
            return Task.FromResult<IReadOnlyList<(string, PersistedSessionInput)>>(_inputs.Values.Where(i =>
                    i.Receipt.TurnStatus == "queued" && i.Receipt.DeliveryState == "accepted" &&
                    _sessions[i.Receipt.SessionId].ArchivedAtMs is null)
                .GroupBy(i => i.Receipt.TurnId).Select(g => (_sessions[g.First().Receipt.SessionId].TrackId,
                    g.First() with { Content = string.Join("\n\n", g.Select(i => i.Content)) })).ToArray());
        }
    }

    public Action? BeforeRollbackCommit { get; set; }

    private void StoreSessionLocked(AgentSessionDto session, int? through = null, bool invalidateForkAnchors = false)
    {
        if (_sessions.TryGetValue(session.Id, out var old))
        {
            var sameContext = old.Epoch == session.Epoch && old.Provider == session.Provider;
            if (sameContext && session.NativeThreadId is null)
                session = session with { NativeThreadId = old.NativeThreadId };
            if ((invalidateForkAnchors || !sameContext || old.NativeThreadId is not null && old.NativeThreadId != session.NativeThreadId)
                && _turnsBySession.TryGetValue(session.Id, out var turns))
            {
                for (var i = 0; i < turns.Count; i++)
                {
                    var turn = turns[i];
                    if (session.NativeThreadId is not null && turn.TurnIndex <= through) continue;
                    turns[i] = turn with
                    {
                        ForkAnchor = null, HasForkAnchor = false,
                        SupersededByEpoch = turn.SupersededByEpoch ?? (turn.TurnIndex > through ? session.Epoch : null)
                    };
                }
            }
        }
        _sessions[session.Id] = session;
    }

    public Task CompleteSessionRollbackAsync(AgentSessionDto session, int throughTurnIndex,
        EventEnvelopeDto sessionEvent, int expectedEpoch, CancellationToken ct, Action? beforeWrite = null) =>
        CompleteRecoveryAsync(session, null, sessionEvent, expectedEpoch, ct, advanceEpoch: true, boundary: null, throughTurnIndex, beforeWrite);

    public Task CompleteSessionResumeAsync(AgentSessionDto session, PersistedSessionInput? unresolved,
        EventEnvelopeDto sessionEvent, int expectedEpoch, CancellationToken ct, bool advanceEpoch, SessionItemDto? boundary = null, Action? beforeWrite = null) =>
        CompleteRecoveryAsync(session, unresolved, sessionEvent, expectedEpoch, ct, advanceEpoch, boundary, null, beforeWrite);

    private Task CompleteRecoveryAsync(AgentSessionDto session, PersistedSessionInput? unresolved,
        EventEnvelopeDto sessionEvent, int expectedEpoch, CancellationToken ct, bool advanceEpoch, SessionItemDto? boundary, int? through, Action? beforeWrite)
    {
        lock (_gate)
        {
            beforeWrite?.Invoke();
            if (_sessions[session.Id].Epoch != expectedEpoch || session.Epoch != expectedEpoch + (advanceEpoch ? 1 : 0))
                throw new InvalidOperationException("Session epoch changed during recovery.");
            if (through.HasValue) BeforeRollbackCommit?.Invoke();
            StoreSessionLocked(session, through);
            if (boundary is not null) AppendSessionItemsAsync(session.Id, [boundary], ct).GetAwaiter().GetResult();
            if (unresolved is not null) return ResolveAsync(unresolved, session, sessionEvent, ct);
            AppendEventLocked(sessionEvent);
            return Task.CompletedTask;
        }
    }

    public Task<bool> HasSessionTurnAsync(string sessionId, string turnId, CancellationToken ct)
    {
        lock (_gate)
            return Task.FromResult(_turnsBySession.TryGetValue(sessionId, out var turns) && turns.Any(turn => turn.Id == turnId));
    }

    public Task<int> GetLastTurnIndexAsync(string sessionId, CancellationToken ct)
    {
        lock (_gate)
            return Task.FromResult(_turnsBySession.TryGetValue(sessionId, out var turns) && turns.Count > 0
                ? turns.Max(turn => turn.TurnIndex)
                : 0);
    }

    public Task RecordTurnAndItemsAsync(
        SessionTurnDto turn,
        IReadOnlyList<SessionItemDto> newItems,
        AgentSessionDto? updatedSession,
        CancellationToken ct, bool invalidateForkAnchors = false, bool rollbackStartsEmpty = false)
    {
        lock (_gate)
            RecordTurnAndItemsLocked(turn, newItems, updatedSession, invalidateForkAnchors);
        return Task.CompletedTask;
    }

    public Task<(SessionTurnDto Turn, IReadOnlyList<long> ItemIds)> RecordTurnAndItemsWithIdsAsync(
        SessionTurnDto turn,
        IReadOnlyList<SessionItemDto> newItems,
        AgentSessionDto? updatedSession,
        CancellationToken ct = default, SessionMessage? dispatchMessage = null)
    {
        lock (_gate)
            return Task.FromResult(RecordTurnAndItemsLocked(turn, newItems, updatedSession));
    }

    private (SessionTurnDto Turn, IReadOnlyList<long> ItemIds) RecordTurnAndItemsLocked(
        SessionTurnDto turn,
        IReadOnlyList<SessionItemDto> newItems,
        AgentSessionDto? updatedSession, bool invalidateForkAnchors = false)
    {
        if (!_turnsBySession.TryGetValue(turn.SessionId, out var turns))
        {
            turns = [];
            _turnsBySession[turn.SessionId] = turns;
        }

        if (!_itemsBySession.TryGetValue(turn.SessionId, out var items))
        {
            items = [];
            _itemsBySession[turn.SessionId] = items;
        }

        var ids = new List<long>(newItems.Count);
        long? userItemId = turn.UserItemId;
        foreach (var item in newItems)
        {
            var assignedId = _nextItemId++;
            items.Add(item with { Id = assignedId });
            ids.Add(assignedId);
            if (userItemId is null && item.Kind == "user")
            {
                userItemId = assignedId;
            }
        }

        userItemId ??= items.FirstOrDefault(i => i.TurnId == turn.Id && i.Kind == "user")?.Id;
        var storedTurn = userItemId == turn.UserItemId ? turn : turn with { UserItemId = userItemId };

        var tIdx = turns.FindIndex(t => t.Id == storedTurn.Id);
        if (tIdx >= 0)
        {
            turns[tIdx] = storedTurn;
        }
        else
        {
            if (turns.Any(t => t.TurnIndex == storedTurn.TurnIndex))
            {
                throw new InvalidOperationException(
                    $"Duplicate (session_id={storedTurn.SessionId}, turn_index={storedTurn.TurnIndex}) violated!");
            }

            turns.Add(storedTurn);
        }

        if (updatedSession is not null)
        {
            StoreSessionLocked(updatedSession, invalidateForkAnchors: invalidateForkAnchors);
        }

        return (storedTurn, ids);
    }

    public bool FailAppendSessionItems { get; set; }

    public Task<IReadOnlyList<long>> AppendSessionItemsAsync(
        string sessionId,
        IReadOnlyList<SessionItemDto> newItems,
        CancellationToken ct = default, EventEnvelopeDto? evt = null)
    {
        if (FailAppendSessionItems) throw new IOException("Transcript append failed.");
        lock (_gate)
        {
            var ids = AppendSessionItemsLocked(sessionId, newItems);
            if (evt is not null) AppendEventLocked(evt);
            return Task.FromResult(ids);
        }
    }

    private IReadOnlyList<long> AppendSessionItemsLocked(string sessionId, IReadOnlyList<SessionItemDto> newItems)
    {
        if (!_itemsBySession.TryGetValue(sessionId, out var items))
        {
            items = [];
            _itemsBySession[sessionId] = items;
        }

        var ids = new List<long>(newItems.Count);
        foreach (var item in newItems)
        {
            var id = _nextItemId++;
            items.Add(item with { Id = id });
            ids.Add(id);
        }

        return ids;
    }

    public Task UpsertAskAsync(AskDto ask, EventEnvelopeDto evt, CancellationToken ct)
    {
        lock (_gate)
        {
            _asks[ask.Id] = ask;
            if (ask.Delivery == AskDelivery.Wake && ask.AnsweredAtMs is not null)
                EnqueueWakeLocked(TrackWakeRequests.Ask(ask), once: true);
            AppendEventLocked(evt);
            return Task.CompletedTask;
        }
    }

    public Task<MailDto?> FindReceivedMailAsync(string trackId, string mailId, CancellationToken ct)
    {
        lock (_gate)
            return Task.FromResult(_mailsByToTrack.GetValueOrDefault(trackId)?.Find(mail => mail.Id == mailId && mail.Direction != MailDirections.ExternalOut));
    }

    public Task<MailDto> UpsertMailAsync(MailDto mail, EventEnvelopeDto evt, CancellationToken ct, bool requestWake = true, Action? beforeWrite = null, ResourceCreationKey? creationKey = null)
    {
        lock (_gate)
        {
            var isNew = _mailsByToTrack.GetValueOrDefault(mail.ToTrackId)?.Exists(existing => existing.Id == mail.Id) != true;
            var link = isNew && mail.MailLinkId is { } linkId ? ValidateExternalMail(mail, linkId) : null;
            if (creationKey is not null && FindCreationAsync(creationKey, ct).Result is { } replay)
            {
                var existing = _mailsByToTrack.Values.SelectMany(items => items).FirstOrDefault(item => item.Id == replay)
                    ?? throw new KernelException(KernelErrorCode.IdempotencyKeyExhausted, "The created mail was deleted.");
                return Task.FromResult(existing);
            }

            beforeWrite?.Invoke();
            if (link is not null)
            {
                var row = _mailLinks[link.Id];
                if (mail.Direction == MailDirections.ExternalIn)
                    _mailLinks[link.Id] = (row.Link with { LastUsedAtMs = mail.CreatedAtMs }, row.TokenHash);
                var nextTime = Math.Max(mail.CreatedAtMs, ThreadMails(link.Id).Select(m => m.CreatedAtMs + 1).DefaultIfEmpty().Max());
                if (nextTime != mail.CreatedAtMs)
                {
                    mail = mail with { CreatedAtMs = nextTime, ReadAtMs = mail.ReadAtMs is null ? null : nextTime };
                    evt = evt with { CreatedAtMs = nextTime, Payload = JsonSerializer.SerializeToElement(mail, JsonSerializerOptions.Web) };
                }
            }

            if (!_mailsByToTrack.TryGetValue(mail.ToTrackId, out var list))
            {
                list = [];
                _mailsByToTrack[mail.ToTrackId] = list;
            }

            var idx = list.FindIndex(m => m.Id == mail.Id);
            if (idx >= 0)
            {
                list[idx] = mail;
            }
            else
            {
                list.Add(mail);
                if (requestWake)
                    EnqueueWakeLocked(TrackWakeRequests.Mail(mail, link?.Label), once: true);
            }

            SaveReceipt(creationKey, mail.Id);
            AppendEventLocked(evt);
            return Task.FromResult(mail);
        }
    }

    public Task UpsertTerminalAsync(TerminalDto terminal, EventEnvelopeDto? evt, CancellationToken ct)
    {
        lock (_gate)
        {
            _terminals[terminal.Id] = terminal;
            if (evt is not null)
            {
                AppendEventLocked(evt);
            }

            return Task.CompletedTask;
        }
    }

    public Task DeleteTerminalAsync(string trackId, string terminalId, EventEnvelopeDto? evt, CancellationToken ct)
    {
        lock (_gate)
        {
            if (_terminals.TryGetValue(terminalId, out var existing) && existing.TrackId == trackId)
            {
                _terminals.Remove(terminalId);
            }

            if (evt is not null)
            {
                AppendEventLocked(evt);
            }

            return Task.CompletedTask;
        }
    }

    public Func<EventEnvelopeDto, Task>? BeforeEventAppend { get; set; }

    public async Task AppendEventAsync(EventEnvelopeDto evt, CancellationToken ct)
    {
        if (BeforeEventAppend is { } before) await before(evt);
        lock (_gate)
        {
            AppendEventLocked(evt);
        }
    }

    public Task<IReadOnlyList<string>> MarkInFlightInterruptedOnBootAsync(CancellationToken ct)
    {
        lock (_gate)
        {
            MarkInterruptedCalls++;
            var affected = new HashSet<string>(StringComparer.Ordinal);

            foreach (var kvp in _turnsBySession)
            {
                for (var i = 0; i < kvp.Value.Count; i++)
                {
                    var turn = kvp.Value[i];
                    if (string.Equals(turn.Status, "running", StringComparison.OrdinalIgnoreCase))
                    {
                        if (_inputs.Values.Any(input => input.Receipt.TurnId == turn.Id))
                        {
                            affected.Add(_sessions[turn.SessionId].TrackId);
                            continue;
                        }
                        kvp.Value[i] = turn with { Status = "interrupted", ErrorText = "Interrupted on boot." };
                        if (_sessions.TryGetValue(turn.SessionId, out var ses))
                        {
                            _sessions[ses.Id] = ses with { Status = "idle" };
                            affected.Add(ses.TrackId);
                        }
                    }
                }
            }

            foreach (var kvp in _sessions.ToArray())
            {
                if (string.Equals(kvp.Value.Status, "running", StringComparison.OrdinalIgnoreCase))
                {
                    _sessions[kvp.Key] = kvp.Value with { Status = "idle" };
                    affected.Add(kvp.Value.TrackId);
                }
            }

            foreach (var kvp in _tasksByTrack)
            {
                for (var i = 0; i < kvp.Value.Count; i++)
                {
                    var t = kvp.Value[i];
                    if (t.Kind is not ("flow_watch" or "flow_track") && t.Status is TaskRunStatus.Running or TaskRunStatus.Verifying)
                    {
                        if (TaskSessionOwnership.OwnsSessionLifecycle(t) && t.SessionId is { } owned &&
                            _tracks[t.TrackId].LeadSessionId != owned && _sessions.TryGetValue(owned, out var session))
                        {
                            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                            var result = InterruptUnstartedOwnedSessionWorkLocked(owned, now);
                            _sessions[owned] = (result.Session ?? session) with { ArchivedAtMs = session.ArchivedAtMs ?? now };
                        }
                        kvp.Value[i] = t with { Status = TaskRunStatus.Failed, StatusDetail = "interrupted", FinishedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() };
                        affected.Add(t.TrackId);
                    }
                }
            }

            foreach (var id in affected)
                if (_tracks[id].LeadSessionId is not null) EnqueueWakeLocked(TrackWakeRequests.Boot(id));
            return Task.FromResult<IReadOnlyList<string>>(affected.ToArray());
        }
    }

    public Task<DbMaintenanceStatsDto> RunMaintenancePassAsync(long nowMs, CancellationToken ct) =>
        Task.FromResult(new DbMaintenanceStatsDto(0, 0, 0, 0));

    private void AppendEventLocked(EventEnvelopeDto evt)
    {
        if (KernelEventKinds.IsTransient(evt.Kind))
        {
            throw new InvalidOperationException($"Transient event '{evt.Kind}' must never be written to ITrackStore!");
        }

        var persisted = evt with { EventId = _nextEventId++ };
        _events.Add(persisted);
    }

    private void DeleteTrackLocked(string trackId)
    {
        _tracks.Remove(trackId);
        _trackMounts.Remove(trackId);
        _computeSources.Remove(trackId);
        _reports.Remove(trackId);
        _templateSnapshots.Remove(trackId);
        _tasksByTrack.Remove(trackId);

        foreach (var ses in _sessions.Values.Where(s => s.TrackId == trackId).ToArray())
        {
            _sessions.Remove(ses.Id);
            _turnsBySession.Remove(ses.Id);
            _itemsBySession.Remove(ses.Id);
        }

        foreach (var ask in _asks.Values.Where(a => a.TrackId == trackId).ToArray())
        {
            _asks.Remove(ask.Id);
        }

        _mailsByToTrack.Remove(trackId);
        foreach (var linkId in _mailLinks.Values.Where(row => row.Link.TrackId == trackId).Select(row => row.Link.Id).ToArray())
            _mailLinks.Remove(linkId);
        _trackSchedules.RemoveAll(s => s.TrackId == trackId);
        _trackWakes.RemoveAll(w => w.TrackId == trackId);
        foreach (var term in _terminals.Values.Where(t => t.TrackId == trackId).ToArray())
        {
            _terminals.Remove(term.Id);
        }
    }
}

internal sealed class InMemoryReportDocEngine : IReportDocEngine
{
    private readonly ReportDocEngine _engine = new();

    public ReportDocument Parse(string rawMarkdown, int docRev = 0, string summary = "") =>
        _engine.Parse(rawMarkdown, docRev, summary);

    public string RenderMarkdown(ReportDocument doc, bool withMarkers = false) =>
        _engine.RenderMarkdown(doc, withMarkers);

    public ReportCommitResult ApplyCommit(
        ReportDocument current,
        ReadAnchor callerAnchor,
        IReadOnlyList<BlockOp> ops,
        string? newSummary = null) =>
        _engine.ApplyCommit(current, callerAnchor, ops, newSummary);

    public byte[] CompressZstd(IReadOnlyList<ReportBlock> blocks) =>
        Encoding.UTF8.GetBytes(JsonSerializer.Serialize(blocks));

    public IReadOnlyList<ReportBlock> DecompressZstd(byte[] compressed) =>
        JsonSerializer.Deserialize<List<ReportBlock>>(Encoding.UTF8.GetString(compressed)) ?? [];
}

internal sealed class ConfigurableFakePolicyVm : IPolicyVm
{
    private int _compileCount;

    public int CompileCallCount => Volatile.Read(ref _compileCount);

    public Func<string, CompiledTemplateManifest>? CustomManifestFactory { get; set; }
    public Func<CompiledPolicy, string, JsonElement, JsonElement, GuardDecision>? OnBefore { get; set; }

    public HeaderViewEvaluation EvaluateHeaderViewWithDiagnostic(CompiledPolicy policy, PolicyHeaderViewContext ctx, JsonElement data) => new(null, null);

    public CompiledPolicy Compile(string jsModuleSource)
    {
        Interlocked.Increment(ref _compileCount);
        var source = jsModuleSource;
        CompiledTemplateManifest manifest;
        if (CustomManifestFactory is not null)
        {
            manifest = CustomManifestFactory(source);
        }
        else
        {
            var idMatch = Regex.Match(source, @"id\s*:\s*[""']([^""']+)[""']");
            var titleMatch = Regex.Match(source, @"title\s*:\s*[""']([^""']+)[""']");
            var afterCmdMatch = Regex.Match(source, @"afterWorkerDoneCmd\s*:\s*[""']([^""']+)[""']");
            var createCmdMatch = Regex.Match(source, @"onCreateCmd\s*:\s*[""']([^""']+)[""']");
            var closeCmdMatch = Regex.Match(source, @"onCloseCmd\s*:\s*[""']([^""']+)[""']");

            var id = idMatch.Success ? idMatch.Groups[1].Value : $"tpl_{_compileCount}";
            var title = titleMatch.Success ? titleMatch.Groups[1].Value : $"Template {id}";

            manifest = new CompiledTemplateManifest(
                Id: id,
                Title: title,
                Description: "Test template",
                DefaultPlugins: ["market"],
                InputsSchema: TestJson.Parse("{}"),
                RequireGateForReadWrite: false,
                WorkspaceDriver: "direct",
                WorkspaceLowerCacheDirs: [],
                WorkspaceCreateCmd: createCmdMatch.Success ? createCmdMatch.Groups[1].Value : null,
                WorkspaceCloseCmd: closeCmdMatch.Success ? closeCmdMatch.Groups[1].Value : null,
                AfterWorkerDoneCmd: afterCmdMatch.Success ? afterCmdMatch.Groups[1].Value : null,
                Flow: TestJson.Parse("[]"),
                Routing: []);
        }

        return new CompiledPolicy(manifest.Id, jsModuleSource, manifest);
    }

    public JsonElement InitData(CompiledPolicy policy, JsonElement inputs) => TestJson.Parse("{}");
    public IReadOnlyList<DataValidationError> ValidateData(CompiledPolicy policy, JsonElement inputs, JsonElement data,
        IReadOnlyList<string>? knownTaskKeys) => [];

    public PolicyTurnPreparation PrepareTurn(CompiledPolicy policy, PolicyTurnContext ctx, JsonElement data) =>
        new(null, new GuardDecision.Allow());

    public GuardDecision Before(CompiledPolicy policy, string action, string trackId, JsonElement payload, JsonElement inputs, JsonElement data, PolicySessionContext? session = null) =>
        OnBefore?.Invoke(policy, action, payload, data) ?? new GuardDecision.Allow();

    public PolicyTaskRoute RouteTaskDispatch(CompiledPolicy policy, string? role, string? access, string? provider, string? model, JsonElement inputs) => new(provider, model, Access: access);
    public IReadOnlyList<PolicyTaskRoute> ResolveRoutingTargets(CompiledPolicy policy, JsonElement inputs) => [];

    public IReadOnlyList<FlowNodeSpecDto> ResolveFlow(CompiledPolicy policy, JsonElement inputs) => [];

    public void ValidateInputs(CompiledPolicy policy, JsonElement inputs) => new PolicyVm.PolicyVm().ValidateInputs(policy, inputs);
    public string InterpolateInputs(CompiledPolicy policy, string text, JsonElement inputs) => new PolicyVm.PolicyVm().InterpolateInputs(policy, text, inputs);

    public Func<string, CancellationToken, ComputeEvaluationResult?>? OnEvaluateCompute { get; set; }

    public ComputeEvaluationResult EvaluateCompute(string jsModuleSource, JsonElement data, JsonElement kernelSnapshot,
        JsonElement inputs, JsonElement refs = default, CancellationToken ct = default) =>
        OnEvaluateCompute?.Invoke(jsModuleSource, ct)
        ?? new PolicyVm.PolicyVm().EvaluateCompute(jsModuleSource, data, kernelSnapshot, inputs, refs, ct);

    public DataPatchValidationResult PatchSchemalessData(JsonElement currentData, JsonElement patch, string nowIso, string source,
        FlowDataIntoSpecDto? into = null) => new PolicyVm.PolicyVm().PatchSchemalessData(currentData, patch, nowIso, source, into);

    public DataPatchValidationResult ValidateAndPatchData(
        CompiledPolicy policy,
        JsonElement inputs,
        JsonElement currentData,
        JsonElement patch,
        IReadOnlyList<string>? knownTaskKeys,
        string nowIso,
        string source, FlowDataIntoSpecDto? into = null) =>
        into is not null ? PatchSchemalessData(currentData, patch, nowIso, source, into)
            : new(true, patch.EnumerateObject().Any() ? patch.Clone() : currentData.Clone(), []);

    public ComputeEvaluationResult? EvaluateTemplateCompute(
        CompiledPolicy policy, JsonElement data, JsonElement kernelSnapshot, JsonElement inputs,
        JsonElement refs = default, CancellationToken ct = default) => null;

    public IReadOnlyDictionary<string, string> GetBundledWidgets(CompiledPolicy policy) =>
        new Dictionary<string, string>();

}

internal sealed class ScriptableFakeAgentSession : IAgentSession
{
    private readonly Func<ScriptableFakeAgentSession, TurnInput, CancellationToken, IAsyncEnumerable<UnifiedAgentEvent>> _turnHandler;

    public ScriptableFakeAgentSession(
        HarnessLaunchSpec launchSpec,
        string initialNativeThreadId,
        Func<ScriptableFakeAgentSession, TurnInput, CancellationToken, IAsyncEnumerable<UnifiedAgentEvent>> turnHandler)
    {
        LaunchSpec = launchSpec;
        ConfigurationState = new(SessionConfiguration.FromLaunch(launchSpec));
        NativeThreadId = initialNativeThreadId;
        _turnHandler = turnHandler;
    }

    private Action<IdleContextUsage>? _idleUsageHandler;
    private readonly object _approvalLock = new();
    private readonly HashSet<string> _seenApprovalRequests = new(StringComparer.Ordinal);
    private readonly HashSet<string> _pendingApprovalRequests = new(StringComparer.Ordinal);
    private bool _approvalsActive;

    internal Func<CancellationToken, Task>? InitializeHandler { get; set; }
    public Task InitializeAsync(CancellationToken ct) => InitializeHandler?.Invoke(ct) ?? Task.CompletedTask;

    public HarnessLaunchSpec LaunchSpec { get; }
    public IReadOnlyList<PermissionModeOption> AvailablePermissionModes { get; set; } = [];
    public string? NativeThreadId { get; set; }
    public bool SupportsNativeSteer { get; set; } = true;
    public bool ExpectsKernelMcpHandshake { get; set; }
    public bool CanReuseContextWindow => true;
    public bool SupportsNativeCompact { get; set; }
    public bool SupportsSessionResume { get; set; }
    public bool SupportsFork { get; set; }
    public bool SupportsScopedClose { get; set; }
    public Func<CancellationToken, Task<bool>>? CloseSessionHandler { get; set; }
    public Task<bool> TryCloseSessionAsync(CancellationToken ct) =>
        CloseSessionHandler is not null ? CloseSessionHandler(ct) : Task.FromResult(SupportsScopedClose);
    public Func<ScriptableFakeAgentSession, CancellationToken, ValueTask<bool>>? ResolveNativeCompactSupportHandler { get; set; }
    public Func<ScriptableFakeAgentSession, CancellationToken, Task<NativeCompactResult>>? CompactHandler { get; set; }
    public IdleContextUsage? PendingIdleUsage { get; set; }
    public int CompactCalls { get; private set; }
    public bool Disposed { get; private set; }
    public bool CancelCalled { get; private set; }
    public bool RequiresTerminalStop { get; set; }
    public Action? OnCancelTurn { get; set; }
    public ConcurrentQueue<string> SteeredMessages { get; } = new();
    public ConcurrentQueue<(string RequestId, bool Approved, string? Reason)> Approvals { get; } = new();
    public ConcurrentQueue<(string RequestId, bool Approved, string? SelectedOptionId, string? Reason)> DetailedApprovals { get; } = new();
    public ConcurrentQueue<TurnInput> RecordedInputs { get; } = new();

    public async IAsyncEnumerable<UnifiedAgentEvent> StreamTurnAsync(
        TurnInput input, [EnumeratorCancellation] CancellationToken ct)
    {
        RecordedInputs.Enqueue(input);
        lock (_approvalLock)
            _approvalsActive = !Disposed;
        try
        {
            await foreach (var evt in _turnHandler(this, input, ct).ConfigureAwait(false))
            {
                lock (_approvalLock)
                {
                    if (evt is UnifiedAgentEvent.ApprovalRequested request
                        && _seenApprovalRequests.Add(request.RequestId) && _approvalsActive)
                        _pendingApprovalRequests.Add(request.RequestId);
                    if (evt is UnifiedAgentEvent.TurnCompleted or UnifiedAgentEvent.TurnInterrupted)
                        ExpireApprovals();
                }
                yield return evt;
            }
        }
        finally
        {
            lock (_approvalLock)
                ExpireApprovals();
        }
    }

    // Called under _approvalLock, shared by stream completion, cancellation and disposal.
    private void ExpireApprovals()
    {
        _approvalsActive = false;
        _pendingApprovalRequests.Clear();
    }

    public Task CancelTurnAsync(CancellationToken ct)
    {
        lock (_approvalLock)
        {
            ExpireApprovals();
            CancelCalled = true;
        }
        OnCancelTurn?.Invoke();
        return Task.CompletedTask;
    }

    public Func<Task>? TryClaimApprovalResponse(
        string requestId, bool approved, string? selectedOptionId, string? reason, CancellationToken ct)
    {
        lock (_approvalLock)
        {
            if (Disposed || !_approvalsActive || !_pendingApprovalRequests.Remove(requestId))
                return null;
        }
        return () =>
        {
            Approvals.Enqueue((requestId, approved, reason));
            DetailedApprovals.Enqueue((requestId, approved, selectedOptionId, reason));
            return Task.CompletedTask;
        };
    }

    public bool SupportsModelSwitch { get; set; }
    public ConcurrentQueue<string?> ModelSwitches { get; } = new();
    public SessionConfigurationCapabilities ConfigurationCapabilities => SessionConfigurationCapabilities.LaunchOnly with
    {
        Model = SessionConfigurationCapabilities.LaunchDimension() with { LiveChange = SupportsModelSwitch ? ConfigurationSupport.Supported : ConfigurationSupport.Unsupported },
        Effort = SessionConfigurationCapabilities.LaunchDimension() with { LiveChange = SupportsModelSwitch ? ConfigurationSupport.Supported : ConfigurationSupport.Unsupported }
    };
    public ConfirmedConfiguration? ConfigurationState { get; set; }
    public WorkerProviderConfiguration? WorkerConfiguration { get; set; }
    public Func<SessionConfiguration, SessionConfigurationOutcome>? ConfigureHandler { get; set; }
    public ConcurrentQueue<SessionConfiguration> Configurations { get; } = new();
    public Task<SessionConfigurationOutcome> ConfigureAsync(SessionConfiguration configuration, CancellationToken ct = default)
    {
        if (ConfigurationState?.Selection == configuration)
            return Task.FromResult<SessionConfigurationOutcome>(new SessionConfigurationOutcome.Applied(ConfigurationState));
        Configurations.Enqueue(configuration);
        if (ConfigurationState?.Selection.Permission == configuration.Permission)
            ModelSwitches.Enqueue(configuration.Model.ValueOrNull);
        var outcome = ConfigureHandler?.Invoke(configuration) ?? ((SupportsModelSwitch && ConfigurationState?.Selection.Permission == configuration.Permission) || ConfigurationState?.Selection == configuration
            ? (SessionConfigurationOutcome)new SessionConfigurationOutcome.Applied(new(configuration))
            : new SessionConfigurationOutcome.RequiresReopen("Scripted launch-only configuration."));
        ConfigurationState = outcome is SessionConfigurationOutcome.Applied applied ? applied.Configuration : null;
        return Task.FromResult(outcome);
    }

    public ValueTask<bool> ResolveNativeCompactSupportAsync(CancellationToken ct) =>
        ResolveNativeCompactSupportHandler is not null
            ? ResolveNativeCompactSupportHandler(this, ct)
            : ValueTask.FromResult(SupportsNativeCompact);

    public Action? OnAttachIdleContextUsage { get; set; }

    public IReadOnlyList<IdleContextUsage> AttachIdleContextUsageHandler(Action<IdleContextUsage>? handler)
    {
        if (handler is not null) OnAttachIdleContextUsage?.Invoke();
        _idleUsageHandler = handler;
        if (handler is null)
        {
            return [];
        }

        var pending = PendingIdleUsage;
        PendingIdleUsage = null;
        return pending is null ? [] : [pending];
    }

    public void EmitIdleContextUsage(IdleContextUsage usage) => _idleUsageHandler?.Invoke(usage);
    private Action<UnifiedAgentEvent>? _runtimeActivityHandler;
    public IReadOnlyList<UnifiedAgentEvent> PendingRuntimeActivity { get; set; } = [];
    public IReadOnlyList<UnifiedAgentEvent> AttachRuntimeActivityHandler(Action<UnifiedAgentEvent>? handler)
    {
        _runtimeActivityHandler = handler;
        var pending = PendingRuntimeActivity;
        PendingRuntimeActivity = [];
        return handler is null ? [] : pending;
    }
    public void EmitRuntimeActivity(UnifiedAgentEvent observation) => _runtimeActivityHandler?.Invoke(observation);

    public Task<NativeCompactResult> CompactAsync(CancellationToken ct)
    {
        CompactCalls++;
        return CompactHandler is not null
            ? CompactHandler(this, ct)
            : Task.FromResult(new NativeCompactResult(null, "Context compacted."));
    }

    public Func<CancellationToken, Task>? WaitForSteerWrite { get; set; }
    public SteerDelivery SteerResult { get; set; } = SteerDelivery.Accepted;
    public Func<string, CancellationToken, Task<SteerDelivery>>? SteerHandler { get; set; }

    public async Task<SteerDelivery> SteerAsync(string turnCorrelationId, string message, CancellationToken ct, Func<CancellationToken, Task>? beforeWrite = null)
    {
        if (!SupportsNativeSteer)
            return SteerDelivery.Declined;

        if (WaitForSteerWrite is { } wait) await wait(ct);
        if (beforeWrite is not null) await beforeWrite(ct);
        SteeredMessages.Enqueue(message);
        return SteerHandler is { } handler ? await handler(message, ct) : SteerResult;
    }

    private bool? _shutdownConfirmed;
    public bool ShutdownConfirmed { get => _shutdownConfirmed ?? Disposed; set => _shutdownConfirmed = value; }
    public bool FailDisposal { get; set; }
    public Func<Task>? DisposeHandler { get; set; }
    public int DisposeCalls { get; private set; }

    public Task? DisposeTask { get; private set; }
    public ValueTask DisposeAsync() => new(DisposeTask = DisposeCoreAsync());

    private async Task DisposeCoreAsync()
    {
        DisposeCalls++;
        if (FailDisposal) throw new IOException("shutdown failed");
        if (DisposeHandler is not null) await DisposeHandler();
        lock (_approvalLock)
        {
            Disposed = true;
            ExpireApprovals();
        }
    }
}

internal sealed class ScriptableFakeAgentRuntime : IAgentRuntime
{
    public bool CanResumeSession(string provider) => SupportsSessionResume;
    public bool CanForkSession(string provider) => SupportsFork;
    public bool SupportsFork { get; set; }
    private int _threadCounter;
    public bool SupportsSessionResume { get; set; }

    public ConcurrentQueue<ScriptableFakeAgentSession> OpenedSessions { get; } = new();
    public Action<HarnessLaunchSpec>? OnBeforeOpenSession { get; set; }
    public Func<Task>? BeforeOpenAsync { get; set; }
    public Action<ScriptableFakeAgentSession>? OnOpenedSession { get; set; }

    public Func<ScriptableFakeAgentSession, TurnInput, CancellationToken, IAsyncEnumerable<UnifiedAgentEvent>>? TurnScript { get; set; }

    public Func<CancellationToken, Task<IReadOnlyList<ProviderStatus>>>? ProbeScript { get; set; }

    // Most kernel tests use synthetic model IDs. Tests of discovery and validation supply a catalog.
    public IReadOnlyList<ProviderStatus> Providers { get; set; } =
    [
        new("codex", true, "1.0.0", null, []),
        new("claude", true, "1.0.0", null, []),
        new("acp:custom", true, "1.0.0", null, []),
        new("acp:other", true, "1.0.0", null, [])
    ];

    public int ProviderProbeCalls { get; private set; }
    public Task<IReadOnlyList<ProviderStatus>> ProbeProvidersAsync(CancellationToken ct)
    {
        ProviderProbeCalls++;
        return ProbeScript?.Invoke(ct) ?? Task.FromResult(Providers);
    }

    public IAgentSession CreateSession(HarnessLaunchSpec spec)
    {
        OnBeforeOpenSession?.Invoke(spec);
        var threadId = (spec.ForkThroughAnchor is null ? spec.ResumeNativeThreadId : null) ?? $"thr_{Interlocked.Increment(ref _threadCounter)}";
        var session = new ScriptableFakeAgentSession(
            spec,
            threadId,
            (s, inp, token) => (TurnScript ?? DefaultTurnScript)(s, inp, token));
        session.SupportsSessionResume = SupportsSessionResume;
        session.SupportsFork = SupportsFork;
        session.InitializeHandler = async ct =>
        {
            if (BeforeOpenAsync is not null) await BeforeOpenAsync();
        };
        OpenedSessions.Enqueue(session);
        OnOpenedSession?.Invoke(session);
        return session;
    }

    private static async IAsyncEnumerable<UnifiedAgentEvent> DefaultTurnScript(
        ScriptableFakeAgentSession session,
        TurnInput input,
        [EnumeratorCancellation] CancellationToken ct)
    {
        await Task.Yield();
        ct.ThrowIfCancellationRequested();
        yield return new UnifiedAgentEvent.ThreadBound(session.NativeThreadId ?? "thr_default");
        yield return new UnifiedAgentEvent.ThinkingDelta("Thinking...");
        yield return new UnifiedAgentEvent.TextDelta($"Ack: {input.Prompt[..Math.Min(40, input.Prompt.Length)]}");
        yield return new UnifiedAgentEvent.TurnCompleted(new TokenUsage(100, 50, 0, 100_000),
            ForkAnchor: session.SupportsFork ? $"anchor-{input.CorrelationId}" : null);
    }

    public ValueTask DisposeAsync() => ValueTask.CompletedTask;
}

internal sealed class SpyWorkspaceDriver : IWorkspaceDriver
{
    public SpyWorkspaceDriver(string driverId = "direct")
    {
        DriverId = driverId;
    }

    public string DriverId { get; }
    public IReadOnlyList<WorkspaceOverlayLayer>? OverlayLayersToInject { get; set; }
    public string? OverrideMountedMergedCwd { get; set; }
    public bool VerifyMountOnAccess { get; set; }
    public Task? ProvisionGate { get; set; }
    public Func<CancellationToken, Task>? BeforeEnsureMounted { get; set; }
    public Exception? TeardownError { get; set; }

    public ConcurrentQueue<WorkspaceProvisionRequest> ProvisionCalls { get; } = new();
    public ConcurrentQueue<WorkspaceSpec> EnsureMountedCalls { get; } = new();
    public ConcurrentQueue<WorkspaceSpec> TeardownCalls { get; } = new();
    public ConcurrentQueue<string> LifecycleTimeline { get; } = new();

    public async Task<WorkspaceSpec> ProvisionTrackAsync(WorkspaceProvisionRequest req, CancellationToken ct = default)
    {
        ProvisionCalls.Enqueue(req);
        if (ProvisionGate is { } gate) await gate.WaitAsync(ct);
        LifecycleTimeline.Enqueue($"provision:{req.TrackId}");
        var merged = OverrideMountedMergedCwd ?? req.SourcePath;
        return new WorkspaceSpec(
            DriverId: DriverId,
            LogicalRoot: req.SourcePath,
            LowerDirs: req.LowerCacheDirs,
            UpperDir: null,
            WorkDir: null,
            MergedCwd: merged,
            Metadata: TestJson.Parse("{}"));
    }

    public async Task<MountedWorkspace> EnsureMountedAsync(WorkspaceSpec spec, CancellationToken ct = default)
    {
        if (BeforeEnsureMounted is { } before) await before(ct);
        EnsureMountedCalls.Enqueue(spec);
        LifecycleTimeline.Enqueue($"ensure_mounted:{spec.MergedCwd}");
        var merged = OverrideMountedMergedCwd ?? spec.MergedCwd;
        return new MountedWorkspace(DriverId, merged, OverlayLayersToInject);
    }

    public Task TeardownTrackAsync(WorkspaceSpec spec, CancellationToken ct = default)
    {
        if (TeardownError is { } error) throw error;
        TeardownCalls.Enqueue(spec);
        LifecycleTimeline.Enqueue($"teardown:{spec.MergedCwd}");
        return Task.CompletedTask;
    }
}

internal sealed class FakeWorkspaceDriverRegistry : IWorkspaceDriverRegistry
{
    private readonly Dictionary<string, IWorkspaceDriver> _drivers = new(StringComparer.Ordinal);

    public FakeWorkspaceDriverRegistry(params IWorkspaceDriver[] drivers)
    {
        foreach (var d in drivers)
        {
            _drivers[d.DriverId] = d;
        }
    }

    public void Register(IWorkspaceDriver driver) => _drivers[driver.DriverId] = driver;

    public IWorkspaceDriver GetRequired(string driverId)
    {
        if (!_drivers.TryGetValue(driverId, out var d))
        {
            throw new KeyNotFoundException($"Workspace driver '{driverId}' is not registered.");
        }

        return d;
    }

    public IReadOnlyList<string> RegisteredDrivers => _drivers.Keys.ToArray();
}

internal sealed class FakeShellCommandRunner : IShellCommandRunner
{
    public ConcurrentQueue<ShellCommandRequest> ExecutedCommands { get; } = new();
    public Func<ShellCommandRequest, CancellationToken, Task<ShellCommandResult>>? Handler { get; set; }

    public Task<ShellCommandResult> RunAsync(ShellCommandRequest request, CancellationToken ct = default)
    {
        ExecutedCommands.Enqueue(request);
        if (Handler is not null)
        {
            return Handler(request, ct);
        }

        return Task.FromResult(new ShellCommandResult(0, "", "", TimedOut: false, DurationMs: 5));
    }
}

internal sealed class FakeTerminalBridgeClient : ITerminalBridgeClient
{
    public ConcurrentQueue<TermEnsureRequest> EnsureCalls { get; } = new();
    public ConcurrentQueue<TermObserveRequest> ObserveCalls { get; } = new();
    public ConcurrentQueue<TermActionRequest> ActionCalls { get; } = new();
    public ConcurrentQueue<string> KillCalls { get; } = new();

    public Func<TermObserveRequest, TermObserveResult>? ObserveHandler { get; set; }
    public TerminalBridgeException? KillFailure { get; set; }

    public Task<TermEnsureResult> EnsureAsync(TermEnsureRequest req, CancellationToken ct)
    {
        EnsureCalls.Enqueue(req);
        return Task.FromResult(new TermEnsureResult(req.TerminalId, Pid: 4242, Created: true, Program: req.Program ?? "/usr/bin/zsh"));
    }

    public Task<TermObserveResult> ObserveAsync(TermObserveRequest req, CancellationToken ct)
    {
        ObserveCalls.Enqueue(req);
        if (ObserveHandler is not null)
        {
            return Task.FromResult(ObserveHandler(req));
        }

        var frame = new TerminalFrame(120, 40, new TerminalCursor(0, 0, true), false, 0, 0, 0, ["$ ready"]);
        return Task.FromResult(new TermObserveResult(1, frame, Exited: false, ExitCode: null));
    }

    public Task<TermActionResult> SendActionAsync(TermActionRequest req, CancellationToken ct)
    {
        ActionCalls.Enqueue(req);
        return Task.FromResult(new TermActionResult(2));
    }

    public Task ResizeAsync(string terminalId, ushort cols, ushort rows, CancellationToken ct) =>
        Task.CompletedTask;

    public Task KillAsync(string terminalId, int graceMs = 2000, CancellationToken ct = default)
    {
        KillCalls.Enqueue(terminalId);
        return KillFailure is { } failure ? Task.FromException(failure) : Task.CompletedTask;
    }

    public Uri GetWebSocketRelayUri(string terminalId) =>
        new($"ws://127.0.0.1:19400/ws/{terminalId}");

    public ValueTask DisposeAsync() => ValueTask.CompletedTask;
}

internal sealed class FakeVcsService : IVcsService
{
    public Task<WorkspaceRevisionFiles?> ListWorkspaceRevisionFilesAsync(
        string sourcePath, VcsBackendKind? backend, int scanLimit, CancellationToken ct = default) =>
        throw new NotSupportedException();

    public Task<VcsBackendKind> DetectAsync(string path, CancellationToken ct) =>
        Task.FromResult(VcsBackendKind.JjColocated);

    public IReadOnlyList<VcsBackendKind> ListWorkspaceBackends(string path) =>
        [VcsBackendKind.JjColocated, VcsBackendKind.GitWorktree];

    public Task<IsolatedWorkspace> CreateWorkspaceAsync(string repoPath, string workspaceName, string targetDir, string? baseRev = null,
        CancellationToken ct = default, VcsBackendKind? backend = null) =>
        Task.FromResult(new IsolatedWorkspace(backend ?? VcsBackendKind.JjColocated, repoPath, workspaceName, targetDir, baseRev));

    public Task RemoveWorkspaceAsync(IsolatedWorkspace workspace, CancellationToken ct = default) =>
        Task.CompletedTask;

    public Task<RevisionSnapshot> SnapshotWorkingCopyAsync(string workspacePath, string? commitMessageIfGit = null, CancellationToken ct = default, Func<CancellationToken, Task>? authorizeMutation = null) =>
        Task.FromResult(new RevisionSnapshot(VcsBackendKind.JjColocated, "kkmpptxz", "abc123", "op_1", false, []));

    public Task RestoreOperationAsync(string workspacePath, string opId, CancellationToken ct = default, Func<CancellationToken, Task>? authorizeMutation = null) =>
        Task.CompletedTask;

    public Task<RevisionSnapshot> RebaseOntoUpstreamAsync(string workspacePath, string upstreamBranch = "main", CancellationToken ct = default, Func<CancellationToken, Task>? authorizeMutation = null) =>
        Task.FromResult(new RevisionSnapshot(VcsBackendKind.JjColocated, "kkmpptxz", "def456", "op_2", false, []));

    public Task<DiffSummary> DiffAsync(string workspacePath, string? fromRev = null, string? toRev = null, CancellationToken ct = default, Func<CancellationToken, Task>? authorizeMutation = null) =>
        Task.FromResult(new DiffSummary($"diff in {workspacePath}", Truncated: false, ChangedFiles: ["README.md"]));

    public Task<PushResult> PushBookmarkAsync(string workspacePath, string bookmarkOrBranch, string? targetRev = null, CancellationToken ct = default, Func<CancellationToken, Task>? authorizeMutation = null) =>
        Task.FromResult(new PushResult(bookmarkOrBranch, "origin", "def456"));
}

internal sealed partial class KernelTestContext : IAsyncDisposable
{
    public InMemoryTrackStore Store { get; } = new();
    public InMemoryReportDocEngine ReportEngine { get; } = new();
    public ConfigurableFakePolicyVm PolicyVm { get; } = new();
    public ScriptableFakeAgentRuntime AgentRuntime { get; } = new();
    public SpyWorkspaceDriver DirectDriver { get; } = new("direct");
    public SpyWorkspaceDriver CowOverlayDriver { get; } = new("cow-overlay");
    public FakeWorkspaceDriverRegistry DriverRegistry { get; }
    public FakeVcsService VcsService { get; } = new();
    public FakeTerminalBridgeClient TerminalClient { get; } = new();
    public FakeShellCommandRunner CommandRunner { get; } = new();
    public FakeManualTimeProvider Time { get; } = new();
    public EventHub EventHub { get; } = new();
    public string DataDir { get; }
    public PergaKernelService Kernel { get; }

    public KernelTestContext(
        KernelOptions? options = null,
        IPolicyVm? policyVm = null,
        IAgentRuntime? agentRuntime = null,
        TimeProvider? timeProvider = null,
        IGitHubForgeService? gitHubForgeService = null,
        IMcpSessionBridge? mcpSessionBridge = null,
        IReportDocEngine? reportEngine = null,
        AppSettingsService? appSettings = null)
    {
        DriverRegistry = new FakeWorkspaceDriverRegistry(DirectDriver, CowOverlayDriver);
        DataDir = Path.Combine(Path.GetTempPath(), $"perga-kernel-test-{Guid.NewGuid():N}");
        var effectiveOptions = (options ?? new KernelOptions
        {
            ActorEvictionSweepInterval = TimeSpan.Zero // Manual deterministic eviction in unit tests unless configured
        }) with
        {
            DataDir = options?.DataDir ?? DataDir
        };

        Kernel = new PergaKernelService(
            Store,
            reportEngine ?? ReportEngine,
            policyVm ?? PolicyVm,
            agentRuntime ?? AgentRuntime,
            DriverRegistry,
            VcsService,
            TerminalClient,
            options: effectiveOptions,
            commandRunner: CommandRunner,
            eventHub: EventHub,
            timeProvider: timeProvider ?? Time,
            scheduleCronEvaluator: new TestScheduleCronEvaluator(),
            gitHubForgeService: gitHubForgeService,
            mcpSessionBridge: mcpSessionBridge,
            appSettings: appSettings);
    }

    public async Task<(AreaDto Area, TrackAggregateSnapshot TrackSnap)> CreateDefaultTrackAsync(
        string? templateId = null,
        string? workspaceDriver = null,
        string? cwd = "/workspace/demo")
    {
        var area = await Kernel.CreateAreaAsync(new CreateAreaRequest("Core Engineering", DefaultCwd: cwd));
        var snap = await Kernel.CreateTrackAsync(new CreateTrackRequest(
            AreaId: area.Id,
            Title: "Demo Track",
            Cwd: cwd,
            WorkspaceDriver: workspaceDriver,
            TemplateId: templateId));
        await Kernel.Actors.GetOrActivate(snap.Track.Id).EnsureMountedAsync();
        return (area, await Kernel.GetTrackAggregateAsync(snap.Track.Id));
    }

    public async ValueTask DisposeAsync()
    {
        await Kernel.DisposeAsync();
        try
        {
            if (Directory.Exists(DataDir))
                Directory.Delete(DataDir, recursive: true);
        }
        catch { /* best effort cleanup */ }
    }
}

internal sealed class TestScheduleCronEvaluator : IScheduleCronEvaluator
{
    public bool TryValidate(string cron, string timezone, out string normalizedTimezone, out string? error)
    {
        normalizedTimezone = timezone; error = null; return true;
    }
    public long? GetNextOccurrenceMs(string cron, string timezone, long afterMs) => afterMs + 60_000;
}

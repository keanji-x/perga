using Perga.Contracts;
using Perga.Kernel.Ports;

namespace Perga.Kernel.Tests.Fakes;

internal sealed partial class InMemoryTrackStore : ISessionInputStore, ISessionMessageStore
{
    private readonly Dictionary<(string SessionId, string Id), PersistedSessionInput> _inputs = new();
    private readonly Dictionary<(string SessionId, string Id), SessionMessage> _messages = new();
    private readonly Dictionary<(string Track, string Author, string Key), StoredSessionCreation> _sessionCreations = new();
    private readonly Dictionary<(string Track, string Author, string Key), TrackSendReceipt> _trackSends = new();
    private readonly Dictionary<(string Id, string Turn), string> _queuedSteers = new();

    private static (string SessionId, string Id) Key(SessionMessage message) => (message.SessionId, message.Id);
    private static (string SessionId, string Id) Key(PersistedSessionInput input) => (input.Receipt.SessionId, input.Receipt.InputId);

    public Task<int> CountConsecutivePeerMessagesAsync(string sessionId, int limit, CancellationToken ct)
    {
        lock (_gate) return Task.FromResult(_messages.Values.Reverse()
            .Where(m => m.SessionId == sessionId && m.Kind != "worker" && m.Delivery is "queued" or "dispatching" or "delivered" or "unknown")
            .Where(m => !(m.Kind == "steer" && m.Delivery == "dispatching"))
            .Take(limit).TakeWhile(m => m.AuthorId != SessionMessageAuthors.Owner).Count());
    }

    public Task<TrackSendReceipt?> FindTrackSendReceiptAsync(string trackId, string authorId, string requestKey, CancellationToken ct)
    {
        lock (_gate) return Task.FromResult(_trackSends.GetValueOrDefault((trackId, authorId, requestKey)));
    }

    private void RecordTrackSend(SessionMessage message)
    {
        if (message.TrackSend is { } key)
            _trackSends.Add((key.ScopeId, message.AuthorId, key.Key), new(key.Hash, message.SessionId, message.Id));
    }

    public Task<SessionMessageSender?> FindSenderAsync(string authorId, string sessionId, CancellationToken ct)
    {
        lock (_gate)
        {
            if (!_sessions.TryGetValue(authorId, out var sender)) return Task.FromResult<SessionMessageSender?>(null);
            var track = _tracks[sender.TrackId];
            return Task.FromResult<SessionMessageSender?>(new(track.Id, track.Title, sender.Title,
                track.LeadSessionId, _sessions[sessionId].ParentSessionId));
        }
    }

    public Action? BeforeInputWrite { get; set; }

    public ISessionInputStore SessionInputs => this;
    public ISessionMessageStore SessionMessages => this;
    public Task<IReadOnlyList<SessionTurnDto>> ListSessionTurnsAsync(string sessionId, CancellationToken ct) =>
        Task.FromResult(GetTurnsForSession(sessionId));

    private TaskSettlementResult InterruptUnstartedOwnedSessionWorkLocked(string sessionId, long now)
    {
        var turns = _turnsBySession.GetValueOrDefault(sessionId);
        var interrupted = new HashSet<string>(StringComparer.Ordinal);
        if (turns is not null)
        {
            for (var i = 0; i < turns.Count; i++)
            {
                var turn = turns[i];
                if (turn.Status != "queued" || turn.StartedAtMs is not null) continue;
                var messages = _messages.Values.Where(message => message.TurnId == turn.Id).ToArray();
                if (messages.Length == 0 || messages.Any(message => message.SessionId != sessionId ||
                    message.Delivery != "queued" || message.DeliveredTurnId is not null))
                    continue;
                turns[i] = turn with { Status = "interrupted", CompletedAtMs = now, ErrorText = "Task settled before turn started." };
                interrupted.Add(turn.Id);
            }
        }

        var changed = false;
        foreach (var message in _messages.Values.Where(message => message.SessionId == sessionId && message.Delivery == "queued" &&
            (message.TurnId is null || interrupted.Contains(message.TurnId))).ToArray())
        {
            var key = Key(message);
            _messages[key] = message with { Delivery = "interrupted" };
            if (_inputs.TryGetValue(key, out var input))
                _inputs[key] = input with { Receipt = input.Receipt with { DeliveryState = "interrupted", TurnStatus = "interrupted" } };
            changed = true;
        }

        if (interrupted.Count > 0 && _sessions[sessionId] is { Status: "queued" } session &&
            !turns!.Any(turn => turn.Status is "queued" or "running" or "verifying"))
        {
            var idle = session with { Status = "idle", UpdatedAtMs = now };
            _sessions[sessionId] = idle;
            return new(changed, idle);
        }
        return new(changed);
    }

    public Task<PersistedSessionInput?> FindByKeyAsync(string sessionId, string key, CancellationToken ct)
    {
        lock (_gate)
            return Task.FromResult(_messages.Values.Where(m => m.SessionId == sessionId && m.RequestKey == key && m.Kind == "input")
                .Select(m => _inputs.GetValueOrDefault(Key(m))).FirstOrDefault());
    }

    public Task<PersistedSessionInput?> FindByIdAsync(string sessionId, string inputId, CancellationToken ct)
    {
        lock (_gate)
            return Task.FromResult(_inputs.GetValueOrDefault((sessionId, inputId)) is { } input && input.Receipt.SessionId == sessionId ? input : null);
    }

    public Task<PersistedSessionInput?> FindUnresolvedAsync(string sessionId, CancellationToken ct)
    {
        lock (_gate)
            return Task.FromResult(_inputs.Values.LastOrDefault(i => i.Receipt.SessionId == sessionId &&
                i.Receipt.TurnStatus == "unknown" && i.Receipt.ResolvedAtMs is null));
    }



    public Task<StoredSessionCreation?> FindCreationAsync(SessionCreateIntent intent, CancellationToken ct)
    {
        lock (_gate)
        {
            var creation = _sessionCreations.GetValueOrDefault((intent.TrackId, intent.AuthorId, intent.Key));
            return Task.FromResult(creation is null ? null : creation with
            {
                Session = creation.Session is { } session ? _sessions.GetValueOrDefault(session.Id) : null,
                FirstInput = creation.FirstInput is { } input ? _inputs.GetValueOrDefault(Key(input)) : null
            });
        }
    }

    private PersistedSessionInput BindInputLocked(AgentSessionDto session, SessionMessage message, bool followUp, string? sourceExcerpt = null)
    {
        var index = (_turnsBySession.GetValueOrDefault(session.Id)?.Select(t => t.TurnIndex).DefaultIfEmpty().Max() ?? 0) + 1;
        var turnId = $"trn_{index:D6}_{Guid.NewGuid():N}";
        var input = new PersistedSessionInput(new(message.Id, turnId, session.Id, "accepted", "queued", null),
            message.RequestHash, message.Content, index, session.Epoch, session.Provider, session.Model, session.ReasoningEffort, followUp, SourceExcerpt: sourceExcerpt)
            { AuthorId = message.AuthorId };
        _inputs.Add(Key(message), input);
        _messages[Key(message)] = message with { TurnId = turnId };
        var turn = new SessionTurnDto(turnId, session.Id, index, session.Epoch, "user", TestJson.FromObject(new { }), "queued", null, null, null, null);
        var recorded = RecordTurnAndItemsLocked(turn, [new(0, session.Id, turnId, "user",
            TestJson.FromObject(new { v = 1, content = message.Content, triggerKind = "user", inputId = message.Id }), session.UpdatedAtMs)], session);
        input = input with { UserItemId = recorded.Turn.UserItemId };
        _inputs[Key(message)] = input;
        return input;
    }

    public Task<PersistedSessionInput> AcceptAsync(AgentSessionDto session, SessionInputRequest request, EventEnvelopeDto sessionEvent, CancellationToken ct, Action? beforeWrite = null)
    {
        lock (_gate)
        {
            if (_sessions[session.Id].Status is "queued" or "running" or "unknown")
                throw KernelException.Conflict("The session already has an active or unresolved turn.");
            BeforeInputWrite?.Invoke();
            beforeWrite?.Invoke();
            var input = InsertInputLocked(session, request);
            AppendEventLocked(sessionEvent);
            return Task.FromResult(input);
        }
    }

    private PersistedSessionInput InsertInputLocked(AgentSessionDto session, SessionInputRequest request)
    {
        var message = new SessionMessage($"inp_{Guid.NewGuid():N}", session.Id, request.AuthorId, request.Key,
            request.Hash, null, null, request.Content, "queued", session.UpdatedAtMs, "input") { TrackSend = request.TrackSend };
        RecordTrackSend(message);
        return BindInputLocked(session, message, false, request.SourceExcerpt);
    }

    public Task<PersistedSessionInput?> PromoteQueuedBatchAsync(AgentSessionDto session, SessionMessage message, EventEnvelopeDto sessionEvent, CancellationToken ct, TaskQueueScope? scope = null)
    {
        lock (_gate)
        {
            var batch = EligibleQueue(session.Id, scope).TakeWhile(m => m.AuthorId == message.AuthorId).ToArray();
            if (batch.Length == 0 || batch[0].Id != message.Id || _sessions[session.Id].Status is "queued" or "running" or "unknown")
                return Task.FromResult<PersistedSessionInput?>(null);
            var input = BindInputLocked(session, message, true);
            foreach (var next in batch.Where(m => m.Id != message.Id))
            {
                _messages[Key(next)] = next with { TurnId = input.Receipt.TurnId };
                var itemIds = AppendSessionItemsLocked(session.Id, [new(0, session.Id, input.Receipt.TurnId, "user",
                    TestJson.FromObject(new { v = 1, content = next.Content, triggerKind = "user", inputId = next.Id }), session.UpdatedAtMs)]);
                _inputs[Key(next)] = input with { Receipt = input.Receipt with { InputId = next.Id }, Content = next.Content, UserItemId = itemIds[0] };
            }
            input = input with { Content = string.Join("\n\n", batch.Select(m => m.Content)) };
            AppendEventLocked(sessionEvent);
            return Task.FromResult<PersistedSessionInput?>(input);
        }
    }

    public Task<PersistedSessionInput?> CreateAsync(SessionCreateIntent intent, AgentSessionDto session, SessionInputRequest? firstInput, EventEnvelopeDto sessionEvent, CancellationToken ct)
    {
        lock (_gate)
        {
            _sessions[session.Id] = session;
            var input = firstInput is null ? null : InsertInputLocked(session, firstInput);
            _sessionCreations.Add((intent.TrackId, intent.AuthorId, intent.Key), new(intent.Hash, session, input));
            AppendEventLocked(sessionEvent);
            return Task.FromResult(input);
        }
    }

    public Task<bool> ClaimAsync(PersistedSessionInput input, AgentSessionDto session, EventEnvelopeDto sessionEvent, CancellationToken ct)
    {
        lock (_gate)
        {
            var stored = _inputs[Key(input)];
            if (stored.Receipt.DeliveryState != "accepted") return Task.FromResult(false);
            foreach (var member in _inputs.Values.Where(i => i.Receipt.TurnId == input.Receipt.TurnId).ToArray())
            {
                _inputs[Key(member)] = member with { Receipt = member.Receipt with { DeliveryState = "dispatching", TurnStatus = "running" } };
                _messages[Key(member)] = _messages[Key(member)] with { Delivery = "dispatching" };
            }
            var turns = _turnsBySession[session.Id];
            var idx = turns.FindIndex(t => t.Id == input.Receipt.TurnId);
            turns[idx] = turns[idx] with { Status = "running", StartedAtMs = session.UpdatedAtMs };
            _sessions[session.Id] = session;
            AppendEventLocked(sessionEvent);
            return Task.FromResult(true);
        }
    }

    public Task MarkDeliveredAsync(PersistedSessionInput input, string? nativeThreadId, string? providerTurnId, CancellationToken ct)
    {
        lock (_gate)
        {
            var stored = _inputs[Key(input)];
            foreach (var member in _inputs.Values.Where(i => i.Receipt.TurnId == input.Receipt.TurnId).ToArray())
            {
                _inputs[Key(member)] = member with { Receipt = member.Receipt with { DeliveryState = "delivered" } };
                _messages[Key(member)] = _messages[Key(member)] with { Delivery = "delivered", DeliveredTurnId = input.Receipt.TurnId };
            }
            if (nativeThreadId is not null) _sessions[input.Receipt.SessionId] = _sessions[input.Receipt.SessionId] with { NativeThreadId = nativeThreadId };
            return Task.CompletedTask;
        }
    }

    public Task SettleAsync(PersistedSessionInput input, string delivery, SessionTurnDto turn, IReadOnlyList<SessionItemDto> items,
        AgentSessionDto session, IReadOnlyList<EventEnvelopeDto> events, CancellationToken ct)
    {
        lock (_gate)
        {
            var stored = _inputs[Key(input)];
            foreach (var member in _inputs.Values.Where(i => i.Receipt.TurnId == input.Receipt.TurnId).ToArray())
            {
                _inputs[Key(member)] = member with { Receipt = member.Receipt with { DeliveryState = delivery, TurnStatus = turn.Status } };
                _messages[Key(member)] = _messages[Key(member)] with { Delivery = delivery };
            }
            RecordTurnAndItemsLocked(turn, items, session);
            foreach (var evt in events) AppendEventLocked(evt);
            return Task.CompletedTask;
        }
    }

    public Task ResolveAsync(PersistedSessionInput input, AgentSessionDto session, EventEnvelopeDto sessionEvent, CancellationToken ct)
    {
        lock (_gate)
        {
            var stored = _inputs[Key(input)];
            foreach (var member in _inputs.Values.Where(i => i.Receipt.TurnId == input.Receipt.TurnId).ToArray())
                _inputs[Key(member)] = member with { Receipt = member.Receipt with { ResolvedAtMs = session.UpdatedAtMs } };
            _sessions[session.Id] = session;
            AppendEventLocked(sessionEvent);
            return Task.CompletedTask;
        }
    }

    public Task<SessionMessage?> FindAsync(string sessionId, string authorId, string requestKey, CancellationToken ct)
    {
        lock (_gate)
            return Task.FromResult(_messages.Values.FirstOrDefault(m => m.SessionId == sessionId && m.AuthorId == authorId && m.RequestKey == requestKey));
    }

    Task<SessionMessage?> ISessionMessageStore.GetAsync(string sessionId, string messageId, CancellationToken ct)
    {
        lock (_gate)
            return Task.FromResult(_messages.GetValueOrDefault((sessionId, messageId)) is { } m && m.SessionId == sessionId ? m : null);
    }

    private IEnumerable<SessionMessage> EligibleQueue(string sessionId, TaskQueueScope? scope) =>
        _messages.Values.Where(m => m.SessionId == sessionId && m.Delivery == "queued" && m.TurnId is null &&
            m.Kind is "queue" or "steer" && (scope is null || scope.Allows(m)));

    public Task<SessionMessage?> NextAsync(string sessionId, CancellationToken ct, TaskQueueScope? scope = null)
    {
        lock (_gate) return Task.FromResult(EligibleQueue(sessionId, scope).FirstOrDefault());
    }

    public Task InsertAsync(SessionMessage message, CancellationToken ct) =>
        InsertWithMediaAsync("", message, [], ct);

    public Task InsertWithMediaAsync(string trackId, SessionMessage message, IReadOnlyList<ImageMediaWrite> images,
        CancellationToken ct, Action? beforeWrite = null)
    {
        if (images.Count != 0) throw new NotSupportedException("This message store does not support image attachments.");
        BeforeInputWrite?.Invoke();
        lock (_gate)
        {
            beforeWrite?.Invoke();
            RecordTrackSend(message);
            _messages.Add(Key(message), message);
        }
        return Task.CompletedTask;
    }

    public Task<bool> TransitionAsync(SessionMessage message, string expected, CancellationToken ct)
    {
        lock (_gate)
        {
            if (_messages.GetValueOrDefault(Key(message))?.Delivery != expected) return Task.FromResult(false);
            _messages[Key(message)] = message;
            return Task.FromResult(true);
        }
    }

    public Task<string?> FindQueuedSteerAsync(SessionMessage message, string turnId, CancellationToken ct)
    {
        lock (_gate) return Task.FromResult(_queuedSteers.GetValueOrDefault((message.Id, turnId)));
    }

    public Task<bool> ClaimQueuedSteerAsync(SessionMessage message, string turnId, CancellationToken ct, Action? beforeWrite)
    {
        beforeWrite?.Invoke();
        lock (_gate) return Task.FromResult(_messages.GetValueOrDefault(Key(message)) is { Delivery: "queued", TurnId: null } && _queuedSteers.TryAdd((message.Id, turnId), "dispatching"));
    }

    public Task<(string Delivery, bool Appended)> SettleQueuedSteerAsync(SessionMessage message, string turnId, string outcome, IReadOnlyList<SessionItemDto> items, CancellationToken ct)
    {
        lock (_gate)
        {
            var previous = _queuedSteers.GetValueOrDefault((message.Id, turnId));
            if (previous != "dispatching") return Task.FromResult((previous ?? "unknown", false));
            _queuedSteers[(message.Id, turnId)] = outcome;
            if (outcome == "delivered")
            {
                _messages[Key(message)] = message with { TurnId = turnId, DeliveredTurnId = turnId, Delivery = outcome };
                AppendSessionItemsLocked(message.SessionId, items);
            }
            return Task.FromResult((outcome, outcome == "delivered" && items.Count != 0));
        }
    }

    public async Task<bool> DeliverSteerAsync(SessionMessage message, IReadOnlyList<SessionItemDto> items, CancellationToken ct)
    {
        if (!await TransitionAsync(message, "dispatching", ct)) return false;
        await AppendSessionItemsAsync(message.SessionId, items, ct);
        return true;
    }

    public Task<IReadOnlyDictionary<string, int>> CountQueuedBySessionAsync(string trackId, CancellationToken ct)
    {
        lock (_gate) return Task.FromResult<IReadOnlyDictionary<string, int>>(_messages.Values
            .Where(m => _sessions[m.SessionId].TrackId == trackId && m.TurnId is null &&
                m.Kind is "queue" or "steer" && m.Delivery is "queued" or "dispatching" or "unknown")
            .GroupBy(m => m.SessionId).ToDictionary(g => g.Key, g => g.Count()));
    }

    public Task<IReadOnlyList<SessionMessage>> ListQueueAsync(string sessionId, CancellationToken ct)
    {
        lock (_gate) return Task.FromResult<IReadOnlyList<SessionMessage>>(_messages.Values.Where(m => m.SessionId == sessionId && m.TurnId is null && m.Delivery is "queued" or "dispatching" or "unknown").ToArray());
    }

    public Task<IReadOnlyList<string>> ListHandoffsAsync(string sessionId, CancellationToken ct)
    {
        lock (_gate) return Task.FromResult<IReadOnlyList<string>>(_messages.Values.Where(m => m.SessionId == sessionId && m.DeliveredTurnId is not null).Select(m => m.Id).ToArray());
    }

    public Task<IReadOnlyList<(string TrackId, string SessionId)>> ListRecoverableQueuesAsync(CancellationToken ct)
    {
        lock (_gate)
        {
            var taskOwnedSessions = _tasksByTrack.Values.SelectMany(list => list)
                .Where(t => t.SessionId is not null).Select(t => t.SessionId!).ToHashSet(StringComparer.Ordinal);
            return Task.FromResult<IReadOnlyList<(string, string)>>(_messages.Values
                .Where(m => m.Delivery == "queued" && m.TurnId is null && !taskOwnedSessions.Contains(m.SessionId))
                .Select(m => (_sessions[m.SessionId].TrackId, m.SessionId)).Distinct().ToArray());
        }
    }
}

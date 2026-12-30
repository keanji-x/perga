using Dapper;
using Perga.Contracts;
using Perga.Kernel;
using Perga.Kernel.Ports;
using Perga.Kernel.Events;

namespace Perga.Storage.Tests;

public sealed class SessionInputBatchTests
{
    [Theory]
    [InlineData("first")]
    [InlineData("second")]
    public async Task PromotionRollsBackWhenAnySelectedMemberCannotBeBound(string rejectedId)
    {
        await using var h = await StorageTestHarness.CreateAsync();
        await h.Store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await h.Store.CreateTrackAsync(track, report, null, lead, default);
        var first = new SessionMessage("first", lead.Id, "owner:installation", "first", "hash",
            null, null, "First", "queued", 1000, "queue");
        await h.Store.SessionMessages!.InsertAsync(first, default);
        await h.Store.SessionMessages.InsertAsync(first with { Id = "second", RequestKey = "second" }, default);
        using var db = h.OpenRawInspectConnection();
        await db.ExecuteAsync($"""
            CREATE TRIGGER refuse_binding BEFORE UPDATE OF turn_id ON session_messages
            WHEN OLD.id='{rejectedId}' BEGIN SELECT RAISE(IGNORE); END;
            """);
        await Assert.ThrowsAsync<InvalidOperationException>(() => h.Store.SessionInputs.PromoteQueuedBatchAsync(
            lead with { Status = "queued" }, first, StorageTestHarness.CreateEvent("session.updated"), default));
        Assert.Equal(0, await db.ExecuteScalarAsync<int>("SELECT count(*) FROM session_turns;"));
        Assert.Equal(0, await db.ExecuteScalarAsync<int>("SELECT count(*) FROM session_items;"));
        Assert.Equal(2, await db.ExecuteScalarAsync<int>("SELECT count(*) FROM session_messages WHERE turn_id IS NULL AND delivery='queued';"));
        Assert.Equal("idle", await db.ExecuteScalarAsync<string>("SELECT status FROM agent_sessions WHERE id=@Id;", lead));
    }

    [Fact]
    public async Task PromotionDoesNotBindIdenticalMessageIdsInAnotherSession()
    {
        await using var h = await StorageTestHarness.CreateAsync();
        await h.Store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await h.Store.CreateTrackAsync(track, report, null, lead, default);
        var other = lead with { Id = "other-session", IsLead = false };
        await h.Store.UpsertSessionAsync(other, null, default);
        var first = new SessionMessage("first", lead.Id, "owner:installation", "first", "hash",
            null, null, "First", "queued", 1000, "queue");
        var second = first with { Id = "second", RequestKey = "second", Content = "Second" };
        foreach (var message in new[] { first, second, first with { SessionId = other.Id }, second with { SessionId = other.Id } })
            await h.Store.SessionMessages!.InsertAsync(message, default);

        var input = (await h.Store.SessionInputs.PromoteQueuedBatchAsync(lead with { Status = "queued" },
            first, StorageTestHarness.CreateEvent("session.updated"), default))!;
        Assert.Equal("First\n\nSecond", input.Content);
        foreach (var id in new[] { "first", "second" })
        {
            Assert.Equal(input.Receipt.TurnId, (await h.Store.SessionMessages!.GetAsync(lead.Id, id, default))!.TurnId);
            var untouched = (await h.Store.SessionMessages.GetAsync(other.Id, id, default))!;
            Assert.Null(untouched.TurnId);
            Assert.Equal("queued", untouched.Delivery);
        }
        Assert.Equal(2, (await h.Store.ListSessionItemsAsync(lead.Id)).Count);
        Assert.Empty(await h.Store.ListSessionItemsAsync(other.Id));
    }

    [Theory]
    [InlineData(SessionMessageAuthors.Owner)]
    [InlineData("parent")]
    [InlineData("new-lead")]
    public async Task WorkerSelectionAndPromotionSkipOnlyHeldMessages(string author)
    {
        await using var h = await StorageTestHarness.CreateAsync();
        await h.Store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await h.Store.CreateTrackAsync(track, report, null, lead, default);
        var messages = h.Store.SessionMessages!;
        var held = new SessionMessage("held", lead.Id, "new-lead", "before", "hash", null, null, "peer", "queued", 1, "queue");
        var followUp = held with { Id = "allowed", AuthorId = author, RequestKey = "after", Content = "follow-up" };
        await messages.InsertAsync(held, default);
        await messages.InsertAsync(followUp, default);
        var scope = new TaskQueueScope("parent", new HashSet<string> { "allowed" });
        var next = await messages.NextAsync(lead.Id, default, scope);
        Assert.Equal(followUp.Id, next!.Id);
        var input = await h.Store.SessionInputs.PromoteQueuedBatchAsync(lead with { Status = "queued" },
            next, StorageTestHarness.CreateEvent("session.updated"), default, scope);
        Assert.Equal(followUp.Content, input!.Content);
        Assert.Null(await messages.NextAsync(lead.Id, default, scope));
        Assert.Equal(held.Id, (await messages.NextAsync(lead.Id, default))!.Id);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task TrackSendReceiptFailureRollsBackMessageAndTurn(bool queue)
    {
        await using var h = await StorageTestHarness.CreateAsync();
        await h.Store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await h.Store.CreateTrackAsync(track, report, null, lead, default);
        using var db = h.OpenRawInspectConnection();
        await db.ExecuteAsync("""
            CREATE TRIGGER fail_receipt AFTER INSERT ON creation_receipts WHEN NEW.operation = 'track-send'
            BEGIN SELECT RAISE(ABORT, 'receipt failed'); END;
            """);
        var key = new ResourceCreationKey(TrackSendReceipt.Operation, track.Id, "raw", "hash");
        var messages = h.Store.SessionMessages!;
        var error = await Assert.ThrowsAsync<Microsoft.Data.Sqlite.SqliteException>(() => queue
            ? messages.InsertWithMediaAsync(track.Id, new("message", lead.Id, "agent", "token", "hash",
                null, null, "text", "queued", 1, "queue") { TrackSend = key }, [], default)
            : h.Store.SessionInputs.AcceptAsync(lead with { Status = "queued" },
                new("token", "hash", "text", "agent") { TrackSend = key }, StorageTestHarness.CreateEvent("session.updated"), default));
        Assert.Contains("receipt failed", error.Message);
        Assert.Null(await messages.FindTrackSendReceiptAsync(track.Id, "agent", "raw", default));
        Assert.Null(await messages.FindAsync(lead.Id, "agent", "token", default));
        Assert.Empty(await h.Store.ListSessionTurnsAsync(lead.Id, default));
        Assert.Equal("idle", await db.ExecuteScalarAsync<string>("SELECT status FROM agent_sessions WHERE id=@Id", lead));
    }

    [Fact]
    public async Task PeerLimitUsesCommittedOrderAndOnlyHumanInputResetsIt()
    {
        await using var h = await StorageTestHarness.CreateAsync();
        await h.Store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await h.Store.CreateTrackAsync(track, report, null, lead, default);
        var messages = h.Store.SessionMessages!;
        Task Add(string author, string delivery, string kind = "queue") => messages.InsertAsync(
            new(Guid.NewGuid().ToString(), lead.Id, author, Guid.NewGuid().ToString(), "hash",
                null, null, "text", delivery, 1000, kind), default);
        foreach (var delivery in new[] { "delivered", "queued", "dispatching", "unknown" })
            await Add("peer", delivery);
        foreach (var delivery in new[] { "withdrawn", "interrupted", "rejected" })
            await Add(SessionMessageAuthors.Owner, delivery);
        await Add(SessionMessageAuthors.Owner, "delivered", "worker");
        await Add(SessionMessageAuthors.Owner, "dispatching", "steer");
        Assert.Equal(4, await messages.CountConsecutivePeerMessagesAsync(lead.Id, 12, default));
        Assert.Equal(2, await messages.CountConsecutivePeerMessagesAsync(lead.Id, 2, default));
        await Add(SessionMessageAuthors.Owner, "queued");
        await Add("other", "queued");
        Assert.Equal(1, await messages.CountConsecutivePeerMessagesAsync(lead.Id, 12, default));
    }

    [Fact]
    public async Task QueueAttributesLocalAndRemoteSendersAndKeepsDeletedSenderId()
    {
        await using var h = await StorageTestHarness.CreateAsync();
        await h.Store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await h.Store.CreateTrackAsync(track, report, null, lead, default);
        var peer = lead with { Id = "peer", Title = "Reviewer", IsLead = false };
        await h.Store.UpsertSessionAsync(peer, null, default);
        var (other, otherReport, remote) = StorageTestHarness.CreateSeedTrack("other", leadSessionId: "remote");
        await h.Store.CreateTrackAsync(other, otherReport, null, remote, default);
        var messages = h.Store.SessionMessages!;
        foreach (var author in new[] { SessionMessageAuthors.Owner, peer.Id, remote.Id })
            await messages.InsertAsync(new(author, lead.Id, author, "key", "hash", null, null, "Update", "queued", 1, "queue"), default);

        Assert.Collection(await messages.ListQueueAsync(lead.Id, default),
            owner => Assert.Null(owner.Author),
            local => Assert.Equal(new SessionMessageAuthorDto(peer.Id, track.Id, peer.Title, track.Title), local.Author),
            cross => Assert.Equal(new SessionMessageAuthorDto(remote.Id, other.Id, remote.Title, other.Title, true), cross.Author));

        using var db = h.OpenRawInspectConnection();
        await db.ExecuteAsync("DELETE FROM agent_sessions WHERE id = @Id", peer);
        var deleted = Assert.Single(await messages.ListQueueAsync(lead.Id, default), m => m.AuthorId == peer.Id);
        Assert.Equal(new SessionMessageAuthorDto(peer.Id), deleted.Author);
    }

    [Fact]
    public async Task RecoveryKeepsOnlyTheContiguousAuthorBatchAndDeletedSenderId()
    {
        await using var h = await StorageTestHarness.CreateAsync();
        await h.Store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await h.Store.CreateTrackAsync(track, report, null, lead, default);
        var first = new SessionMessage("one", lead.Id, "deleted", "one", "hash", null, null, "First", "queued", 1000, "queue");
        var messages = h.Store.SessionMessages!;
        await messages.InsertAsync(first, default);
        await messages.InsertAsync(first with { Id = "two", RequestKey = "two", Content = "Second" }, default);
        await messages.InsertAsync(first with { Id = "human", AuthorId = SessionMessageAuthors.Owner }, default);
        await messages.InsertAsync(first with { Id = "three", RequestKey = "three" }, default);

        var batch = (await h.Store.SessionInputs.PromoteQueuedBatchAsync(lead with { Status = "queued" },
            first, StorageTestHarness.CreateEvent("session.updated"), default))!;
        Assert.Equal("First\n\nSecond", batch.Content);
        Assert.Equal("deleted", batch.AuthorId);
        Assert.Null(batch.OwnerContent);
        var restored = Assert.Single(await h.Store.RecoverSessionInputsAsync(default)).Input;
        Assert.Equal(batch.AuthorId, restored.AuthorId);
        Assert.Equal(batch.Content, restored.Content);
        Assert.Equal("human", (await messages.NextAsync(lead.Id, default))!.Id);
        Assert.All(await h.Store.ListSessionItemsAsync(lead.Id), item =>
            Assert.Equal("deleted", item.Payload.GetProperty("authorSessionId").GetString()));
    }

    [Fact]
    public async Task BatchPromotionDeliveryRecoveryAndResolutionApplyToWholeTurn()
    {
        await using var h = await StorageTestHarness.CreateAsync();
        await h.Store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await h.Store.CreateTrackAsync(track, report, null, lead, default);
        var messages = h.Store.SessionMessages!;
        var first = new SessionMessage("first", lead.Id, "owner:installation", "first-key", "hash1",
            null, null, "First prompt", "queued", 1000, "queue");
        var second = first with { Id = "second", RequestKey = "second-key", RequestHash = "hash2", Content = "Second prompt" };
        await messages.InsertAsync(first, default);
        await messages.InsertAsync(second, default);
        using var db = h.OpenRawInspectConnection();
        Assert.Equal(2, await db.ExecuteScalarAsync<int>("SELECT count(*) FROM session_messages WHERE turn_id IS NULL;"));
        var queued = lead with { Status = "queued" };
        var evt = StorageTestHarness.CreateEvent("session.updated");
        var input = (await h.Store.SessionInputs.PromoteQueuedBatchAsync(queued, first, evt, default))!;
        Assert.Equal("First prompt\n\nSecond prompt", input.Content);
        Assert.Equal(1, await db.ExecuteScalarAsync<int>("SELECT count(DISTINCT turn_id) FROM session_messages;"));
        var bubbles = await h.Store.ListSessionItemsAsync(lead.Id);
        Assert.Equal(["First prompt", "Second prompt"], bubbles.Select(i => i.Payload.GetProperty("content").GetString()));
        Assert.All(bubbles, i => Assert.Equal(input.Receipt.TurnId, i.TurnId));
        Assert.Equal(input.Content, Assert.Single(await h.Store.ListAcceptedTrackInputsAsync(track.Id, default)).Content);
        Assert.Equal(input.Content, Assert.Single(await h.Store.RecoverSessionInputsAsync(default)).Input.Content);
        var running = lead with { Status = "running", UpdatedAtMs = 2000 };
        Assert.True(await h.Store.SessionInputs.ClaimAsync(input, running, evt, default));
        Assert.Equal(2, await db.ExecuteScalarAsync<int>("SELECT count(*) FROM session_messages WHERE delivery='dispatching';"));
        await h.Store.SessionInputs.MarkDeliveredAsync(input, "thread", "provider-turn", default);
        Assert.Equal(2, await db.ExecuteScalarAsync<int>("SELECT count(*) FROM session_messages WHERE delivery='delivered';"));
        Assert.Empty(await h.Store.RecoverSessionInputsAsync(default));
        Assert.Single(await h.Store.ListEventsSinceAsync(0, track.Id), e => e.Kind == KernelEventKinds.TurnCompleted);
        var unknown = (await h.Store.SessionInputs.FindUnresolvedAsync(lead.Id, default))!;
        Assert.Equal("first", unknown.Receipt.InputId);
        await h.Store.SessionInputs.ResolveAsync(unknown, lead with { UpdatedAtMs = 3000 }, evt, default);
        Assert.Null(await h.Store.SessionInputs.FindUnresolvedAsync(lead.Id, default));
        Assert.Equal(2, await db.ExecuteScalarAsync<int>("SELECT count(*) FROM session_messages WHERE resolved_at_ms=3000;"));
    }

    [Fact]
    public async Task ImageBatchKeepsTheNextWholeMessageQueuedAndRecoversAttachments()
    {
        await using var h = await StorageTestHarness.CreateAsync();
        await h.Store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await h.Store.CreateTrackAsync(track, report, null, lead, default);
        var bytes = new byte[] { 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a };
        var id = $"{Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(bytes))}.png";
        var image = new StoredImageAttachment(id, "image/png", bytes.Length);
        ImageMediaWrite write = new(image, bytes);
        var first = new SessionMessage("first-images", lead.Id, "owner:installation", "first", "hash",
            null, null, "", "queued", 1000, "queue")
        { Attachments = Enumerable.Repeat(image, ImageAttachmentContract.MaxAttachmentsPerMessage).ToArray() };
        var second = first with
        {
            Id = "second-image", RequestKey = "second", Content = "Read @`memory:global/secret`", Attachments = [image]
        };
        var messages = h.Store.SessionMessages!;
        await messages.InsertWithMediaAsync(track.Id, first, Enumerable.Repeat(write, first.Attachments.Count).ToArray(), default);
        await messages.InsertWithMediaAsync(track.Id, second, [write], default);

        var inputs = h.Store.SessionInputs;
        var queued = lead with { Status = "queued" };
        var evt = StorageTestHarness.CreateEvent("session.updated");
        var input = (await inputs.PromoteQueuedBatchAsync(queued, first, evt, default))!;
        Assert.Equal("", input.Content);
        Assert.Null(input.OwnerContent);
        Assert.Equal(first.Attachments, input.Attachments);
        var waiting = await messages.GetAsync(lead.Id, second.Id, default);
        Assert.Null(waiting!.TurnId);
        Assert.Equal(second.Attachments, waiting.Attachments);
        Assert.Equal(first.Attachments, Assert.Single(await h.Store.RecoverSessionInputsAsync(default)).Input.Attachments);

        Assert.True(await inputs.ClaimAsync(input, lead with { Status = "running" }, evt, default));
        await inputs.MarkDeliveredAsync(input, null, null, default);
        var completed = new SessionTurnDto(input.Receipt.TurnId, lead.Id, input.TurnIndex, lead.Epoch, "user",
            StorageTestHarness.Json("{}"), "completed", null, null, 1000, 2000);
        await inputs.SettleAsync(input, "delivered", completed, [], lead, [evt], default);
        var followUp = (await inputs.PromoteQueuedBatchAsync(queued, second, evt, default))!;
        Assert.Equal(second.Content, followUp.OwnerContent);
    }

    [Fact]
    public async Task PromotionIsolatesAnImageBetweenTextBatchesInQueueOrder()
    {
        await using var h = await StorageTestHarness.CreateAsync();
        await h.Store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await h.Store.CreateTrackAsync(track, report, null, lead, default);
        var messages = h.Store.SessionMessages!;
        var first = new SessionMessage("text1", lead.Id, "owner:installation", "text1", "hash",
            null, null, "First", "queued", 1000, "queue");
        var second = first with { Id = "text2", RequestKey = "text2", Content = "Second" };
        var bytes = new byte[] { 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a };
        var image = new StoredImageAttachment($"{Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(bytes))}.png",
            "image/png", bytes.Length);
        var imageMessage = first with { Id = "img1", RequestKey = "img1", Content = "Image", Attachments = [image] };
        var last = first with { Id = "text3", RequestKey = "text3", Content = "Third" };
        await messages.InsertAsync(first, default);
        await messages.InsertAsync(second, default);
        await messages.InsertWithMediaAsync(track.Id, imageMessage, [new(image, bytes)], default);
        await messages.InsertAsync(last, default);

        var evt = StorageTestHarness.CreateEvent("session.updated");
        var batches = new[] { (first, "First\n\nSecond"), (imageMessage, "Image"), (last, "Third") };
        foreach (var (message, prompt) in batches)
        {
            Assert.Equal(message.Id, (await messages.NextAsync(lead.Id, default))?.Id);
            var input = await h.Store.SessionInputs.PromoteQueuedBatchAsync(lead with { Status = "queued" }, message, evt, default);
            Assert.NotNull(input);
            Assert.Equal(prompt, input.Content);
            Assert.Equal(message.Attachments, input.Attachments);
            Assert.True(await h.Store.SessionInputs.ClaimAsync(input, lead with { Status = "running" }, evt, default));
            var turn = new SessionTurnDto(input.Receipt.TurnId, lead.Id, input.TurnIndex, lead.Epoch, "user",
                StorageTestHarness.Json("{}"), "completed", null, null, 1000, 2000);
            await h.Store.SessionInputs.SettleAsync(input, "delivered", turn, [], lead, [evt], default);
        }
        Assert.Null(await messages.NextAsync(lead.Id, default));
    }

    [Fact]
    public async Task SettlementUpdatesAllMessagesAndKeepsEachReceiptIdentity()
    {
        await using var h = await StorageTestHarness.CreateAsync();
        await h.Store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await h.Store.CreateTrackAsync(track, report, null, lead, default);
        var first = new SessionMessage("first", lead.Id, "owner:installation", "first-key", "hash1",
            null, null, "First", "queued", 1000, "queue");
        await h.Store.SessionMessages!.InsertAsync(first, default);
        await h.Store.SessionMessages.InsertAsync(first with { Id = "second", RequestKey = "second", Content = "Second" }, default);
        var evt = StorageTestHarness.CreateEvent("session.updated");
        var input = (await h.Store.SessionInputs.PromoteQueuedBatchAsync(lead with { Status = "queued" }, first, evt, default))!;
        await h.Store.SessionInputs.ClaimAsync(input, lead with { Status = "running" }, evt, default);
        await h.Store.SessionInputs.MarkDeliveredAsync(input, null, null, default);
        var turn = new SessionTurnDto(input.Receipt.TurnId, lead.Id, input.TurnIndex, lead.Epoch, "user",
            StorageTestHarness.Json("{}"), "completed", null, null, 1000, 2000);
        await h.Store.SessionInputs.SettleAsync(input, "delivered", turn, [], lead, [evt], default);
        foreach (var id in new[] { "first", "second" })
        {
            var receipt = (await h.Store.SessionInputs.FindByIdAsync(lead.Id, id, default))!.Receipt;
            Assert.Equal((id, input.Receipt.TurnId, "delivered", "completed"),
                (receipt.InputId, receipt.TurnId, receipt.DeliveryState, receipt.TurnStatus));
        }
    }
}

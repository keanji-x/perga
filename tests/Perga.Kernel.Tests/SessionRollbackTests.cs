using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Tests.Fakes;

namespace Perga.Kernel.Tests;

public sealed class SessionRollbackTests
{
    private static readonly InteropPrincipal Human = new InteropPrincipal.Human();

    private static async Task<SessionItemsPageDto> SeedAsync(KernelTestContext ctx, int count = 1)
    {
        ctx.AgentRuntime.SupportsFork = true;
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.LeadSessionId!;
        for (var i = 0; i < count; i++)
            await ctx.SendAndWaitForTurnAsync(id, new($"message-{i}", $"key-{i}"));
        return await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default);
    }

    private static async IAsyncEnumerable<UnifiedAgentEvent> UnsuccessfulTurn(string status)
    {
        await Task.Yield();
        if (status == "interrupted") yield return new UnifiedAgentEvent.TurnInterrupted();
        else yield return new UnifiedAgentEvent.TurnError("model", "Model error", false, IsConclusive: true);
    }

    [Theory]
    [InlineData("failed", false)]
    [InlineData("failed", true)]
    [InlineData("interrupted", true)]
    public async Task ResetUndoesUnsuccessfulFirstTurnEvenWithoutThread(string status, bool bound)
    {
        await using var ctx = new KernelTestContext();
        var id = (await SeedAsync(ctx, 0)).Session.Id;
        if (!bound) ctx.AgentRuntime.OnOpenedSession = agent => agent.NativeThreadId = null;
        ctx.AgentRuntime.TurnScript = (_, _, _) => UnsuccessfulTurn(status);
        var turn = await ctx.SendAndWaitForTurnAsync(id, new("first", "first"));
        Assert.Equal(status, turn.Status);
        Assert.False(turn.HasForkAnchor);
        Assert.Equal(bound, (await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default)).Session.NativeThreadId is not null);

        var reset = await ctx.Kernel.ControlSessionAsync(id, new("reset_context", turn.Id, turn.Epoch), Human, default);
        Assert.Equal(turn.Epoch + 1, reset.Epoch);
        Assert.Null(reset.NativeThreadId);
        Assert.Equal(reset.Epoch, Assert.Single(ctx.Store.GetTurnsForSession(id)).SupersededByEpoch);
        Assert.Single(ctx.AgentRuntime.OpenedSessions);
    }

    [Theory]
    [InlineData("failed")]
    [InlineData("interrupted")]
    public async Task RollbackUndoesUnsuccessfulSecondTurnThroughFirstAnchor(string status)
    {
        await using var ctx = new KernelTestContext();
        var page = await SeedAsync(ctx);
        var id = page.Session.Id;
        ctx.AgentRuntime.TurnScript = (_, _, _) => UnsuccessfulTurn(status);
        var second = await ctx.SendAndWaitForTurnAsync(id, new("second", "second"));
        Assert.Equal(status, second.Status);
        Assert.False(second.HasForkAnchor);
        await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.ControlSessionAsync(id,
            new("reset_context", second.Id, second.Epoch), Human, default));

        var fork = await ctx.Kernel.ControlSessionAsync(id, new("rollback", page.LastTurn!.Id, second.Epoch), Human, default);
        Assert.Equal(page.LastTurn.ForkAnchor, ctx.AgentRuntime.OpenedSessions.Last().LaunchSpec.ForkThroughAnchor);
        Assert.Equal(new int?[] { null, fork.Epoch }, ctx.Store.GetTurnsForSession(id).Select(t => t.SupersededByEpoch));
    }

    [Theory]
    [InlineData("older-epoch")]
    [InlineData("unsupported")]
    public async Task ResetRejectsFailedTurnOutsideCurrentSupportedContext(string reason)
    {
        await using var ctx = new KernelTestContext();
        var id = (await SeedAsync(ctx, 0)).Session.Id;
        ctx.AgentRuntime.SupportsFork = reason != "unsupported";
        ctx.AgentRuntime.TurnScript = (_, _, _) => UnsuccessfulTurn("failed");
        var turn = await ctx.SendAndWaitForTurnAsync(id, new("first", "first"));
        Assert.Equal("failed", turn.Status);
        var epoch = reason == "older-epoch"
            ? (await ctx.Kernel.ControlSessionAsync(id, new("reset_context"), Human, default)).Epoch
            : turn.Epoch;
        var error = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.ControlSessionAsync(id,
            new("reset_context", turn.Id, epoch), Human, default));
        Assert.Equal(KernelErrorCode.PreconditionFailed, error.Code);
        Assert.Null(Assert.Single(ctx.Store.GetTurnsForSession(id)).SupersededByEpoch);
    }

    [Fact]
    public async Task NativeCompactRetiresUndoBeforeProviderEvenWhenCallerIsRevoked()
    {
        await using var ctx = new KernelTestContext();
        var lead = (await SeedAsync(ctx)).Session;
        var caller = ctx.RuntimeCaller(lead.Id);
        var principal = await ctx.AuthorizeAsync(caller);
        var id = (await ctx.Kernel.CreateSessionAsync(lead.TrackId, new(), "child", Human, default)).Receipt.Session.Id;
        var first = await ctx.SendAndWaitForTurnAsync(id, new("first", "first"));
        var second = await ctx.SendAndWaitForTurnAsync(id, new("second", "second"));
        var agent = ctx.AgentRuntime.OpenedSessions.Last();
        agent.SupportsNativeCompact = true;
        SessionItemsPageDto? during = null;
        agent.CompactHandler = async (_, token) =>
        {
            during = await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, token);
            ctx.Kernel.McpSessionBridge.RevokeSession(lead.Id, caller.RuntimeBindingId);
            return new(null, "summary");
        };
        var error = await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.ControlSessionAsync(id, new("compact"), principal, default));
        Assert.Equal(KernelErrorCode.Conflict, error.Code);
        Assert.Equal(second.TurnIndex, during!.Capabilities!.RollbackFloorTurnIndex);
        Assert.False(during.Capabilities.RollbackStartsEmpty);
        Assert.All(during.Turns!, turn => Assert.False(turn.HasForkAnchor));
        Assert.Equal(2, ctx.Store.GetTurnsForSession(id).Count);
        await AssertOldAnchorRejectedAsync(ctx, id, first.Id);
        await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.ControlSessionAsync(id,
            new("reset_context", first.Id, first.Epoch), Human, default));
    }

    [Fact]
    public async Task FirstTurnKeepsItsThreadDuringStreamingUsageAndRemainsVisible()
    {
        await using var ctx = new KernelTestContext();
        ctx.AgentRuntime.SupportsFork = true;
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.LeadSessionId!;
        Assert.Null((await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default)).Session.NativeThreadId);
        AgentSessionDto? streaming = null;
        async IAsyncEnumerable<UnifiedAgentEvent> Stream()
        {
            yield return new UnifiedAgentEvent.ThreadBound("thr-1");
            yield return new UnifiedAgentEvent.TurnAccepted("turn-1");
            yield return new UnifiedAgentEvent.ContextUsageUpdated(new TokenUsage(10, 0, 0, 1000));
            streaming = (await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default)).Session;
            yield return new UnifiedAgentEvent.TurnCompleted(null, ForkAnchor: "anchor-1");
        }
        ctx.AgentRuntime.OnOpenedSession = agent => agent.NativeThreadId = null;
        ctx.AgentRuntime.TurnScript = (_, _, _) => Stream();
        await ctx.SendAndWaitForTurnAsync(id, new("first", "first"));
        Assert.NotNull(streaming?.ContextUsage);
        Assert.Equal("thr-1", streaming.NativeThreadId);
        var page = await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default);
        Assert.Equal("thr-1", page.Session.NativeThreadId);
        var turn = Assert.Single(page.Turns!);
        Assert.Equal("completed", turn.Status);
        Assert.Null(turn.SupersededByEpoch);
        Assert.True(turn.HasForkAnchor);
        Assert.Equal("anchor-1", turn.ForkAnchor);
    }

    [Fact]
    public async Task ThreadReplacementDuringDeliveryAdvancesTheFloorBeforeUsageAndSettlement()
    {
        await using var ctx = new KernelTestContext();
        var page = await SeedAsync(ctx);
        var id = page.Session.Id;
        async IAsyncEnumerable<UnifiedAgentEvent> Replace()
        {
            yield return new UnifiedAgentEvent.ThreadBound("replacement");
            yield return new UnifiedAgentEvent.TurnAccepted("new-turn");
            yield return new UnifiedAgentEvent.ContextUsageUpdated(new TokenUsage(10, 0, 0, 1000));
            var current = await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default);
            Assert.Equal(2, current.Capabilities!.RollbackFloorTurnIndex);
            yield return new UnifiedAgentEvent.TurnCompleted(null, ForkAnchor: "new-anchor");
        }
        ctx.AgentRuntime.TurnScript = (_, _, _) => Replace();
        var turn = await ctx.SendAndWaitForTurnAsync(id, new("replace", "replace"));
        Assert.Equal("completed", turn.Status);
        var after = await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default);
        Assert.Equal(("replacement", 2, true), (after.Session.NativeThreadId,
            after.Capabilities!.RollbackFloorTurnIndex, after.Capabilities.RollbackStartsEmpty));
        Assert.All(after.Turns!, item => Assert.False(item.HasForkAnchor));
    }

    [Fact]
    public async Task ResetRejectsBlankTurnIdsButAcceptsOmittedTurnId()
    {
        await using var ctx = new KernelTestContext();
        var session = (await SeedAsync(ctx)).Session;
        var source = Assert.Single(ctx.AgentRuntime.OpenedSessions);
        foreach (var id in new[] { "", "  " })
            Assert.Equal(KernelErrorCode.InvalidArgument, (await Assert.ThrowsAsync<KernelException>(() =>
                ctx.Kernel.ControlSessionAsync(session.Id, new("reset_context", id, session.Epoch), Human, default))).Code);
        Assert.False(source.Disposed);
        Assert.Equal(session, (await ctx.Kernel.GetSessionItemsAsync(session.Id, new(), Human, default)).Session);
        var reset = await ctx.Kernel.ControlSessionAsync(session.Id, new("reset_context"), Human, default);
        Assert.Equal(session.Epoch + 1, reset.Epoch);
    }

    [Theory]
    [InlineData("none")]
    [InlineData("session")]
    [InlineData("actor")]
    public async Task ConsecutiveRollbacksReuseOnlyTheLiveModelCatalog(string eviction)
    {
        await using var ctx = new KernelTestContext(new KernelOptions
        {
            ActorIdleTimeout = TimeSpan.FromMinutes(1),
            SessionIdleTimeout = TimeSpan.FromMinutes(1),
            ActorEvictionSweepInterval = TimeSpan.Zero
        });
        ctx.AgentRuntime.SupportsSessionResume = true;
        var catalog = new WorkerProviderConfiguration(
            [new("main", "Main", ["low", "high"], "high"), new("mini", "Mini", ["low"], "low")], "main", "high");
        ctx.AgentRuntime.OnOpenedSession = agent =>
        {
            if (!agent.LaunchSpec.SkipModelCatalog) agent.WorkerConfiguration = catalog;
        };
        var page = await SeedAsync(ctx, 3);
        var session = page.Session;
        Assert.False(Assert.Single(ctx.AgentRuntime.OpenedSessions).LaunchSpec.SkipModelCatalog);
        if (eviction != "none")
        {
            await ctx.WaitForActorQuiescenceAsync(session.TrackId, default);
            ctx.Time.Advance(TimeSpan.FromMinutes(2));
            if (eviction == "actor")
                Assert.Equal(1, await ctx.Kernel.Actors.EvictIdleActorsAsync());
            else
            {
                Assert.Equal(1, await ctx.Kernel.Actors.EvictIdleSessionRuntimesAsync());
                Assert.True(ctx.Kernel.Actors.IsTrackActiveInMemory(session.TrackId));
            }
            catalog = catalog with { DefaultModel = "mini", DefaultReasoningEffort = "low" };
        }

        foreach (var index in new[] { 1, 0 })
        {
            session = await ctx.Kernel.ControlSessionAsync(session.Id, new("rollback", page.Turns![index].Id, session.Epoch), Human, default);
            var fork = ctx.AgentRuntime.OpenedSessions.Last();
            Assert.Equal(eviction == "none" || index == 0, fork.LaunchSpec.SkipModelCatalog);
            var capabilities = (await ctx.Kernel.GetSessionItemsAsync(session.Id, new(), Human, default)).Capabilities!;
            Assert.Equal(catalog.Models, capabilities.Models);
            Assert.Equal(catalog.DefaultModel, capabilities.DefaultModel);
            Assert.Equal(catalog.DefaultReasoningEffort, capabilities.DefaultReasoningEffort);
        }
    }

    [Fact]
    public async Task RollbackReloadsAfterReopenWithoutCatalog()
    {
        await using var ctx = new KernelTestContext();
        ctx.AgentRuntime.OnOpenedSession = agent => agent.WorkerConfiguration = new([new("main", "Main", [])]);
        var page = await SeedAsync(ctx);
        var id = page.Session.Id;
        ctx.AgentRuntime.OnOpenedSession = null;
        await ctx.Kernel.UpdateSessionAsync(id, new(Model: new("other")), Human, default);
        var second = await ctx.SendAndWaitForTurnAsync(id, new("second", "second"));
        Assert.Equal(2, ctx.AgentRuntime.OpenedSessions.Count);
        var reopened = ctx.AgentRuntime.OpenedSessions.Last();
        Assert.False(reopened.LaunchSpec.SkipModelCatalog);
        Assert.Null(reopened.WorkerConfiguration);

        await ctx.Kernel.ControlSessionAsync(id, new("rollback", page.LastTurn!.Id, second.Epoch), Human, default);
        Assert.False(ctx.AgentRuntime.OpenedSessions.Last().LaunchSpec.SkipModelCatalog);
    }

    [Fact]
    public async Task RepeatedRollbackForksTheCurrentThreadAndRefusesSupersededTurns()
    {
        await using var ctx = new KernelTestContext();
        var page = await SeedAsync(ctx, 3);
        var session = await ctx.Kernel.UpdateSessionAsync(page.Session.Id,
            new(Model: new("selected"), ReasoningEffort: new("high"), PermissionMode: new("full")), Human, default);
        var turns = page.Turns!;
        Assert.True(page.Capabilities!.SupportsRollback);
        Assert.All(turns, turn => Assert.True(turn.HasForkAnchor));
        Task<AgentSessionDto> Rollback(int index, int epoch) =>
            ctx.Kernel.ControlSessionAsync(session.Id, new("rollback", turns[index].Id, epoch), Human, default);

        var first = await Rollback(1, session.Epoch);
        Assert.Equal(session.Epoch + 1, first.Epoch);
        Assert.NotEqual(session.NativeThreadId, first.NativeThreadId);
        var opened = ctx.AgentRuntime.OpenedSessions.Last();
        Assert.Equal(session.NativeThreadId, opened.LaunchSpec.ResumeNativeThreadId);
        Assert.Equal(turns[1].ForkAnchor, opened.LaunchSpec.ForkThroughAnchor);
        Assert.Equal((session.Model, session.ReasoningEffort, session.PermissionMode),
            (opened.LaunchSpec.Model, opened.LaunchSpec.ReasoningEffort, opened.LaunchSpec.PermissionMode));
        Assert.Empty(opened.RecordedInputs);
        await Assert.ThrowsAsync<KernelException>(() => Rollback(2, first.Epoch));
        Assert.False(opened.Disposed);
        var second = await Rollback(0, first.Epoch);
        Assert.True(opened.Disposed);
        Assert.Equal(first.Epoch + 1, second.Epoch);
        Assert.DoesNotContain((await ctx.Kernel.GetSessionItemsAsync(session.Id, new(), Human, default)).Items,
            item => item.Kind == "epoch_boundary");
        Assert.Equal(first.NativeThreadId, ctx.AgentRuntime.OpenedSessions.Last().LaunchSpec.ResumeNativeThreadId);
        Assert.Equal(new int?[] { null, second.Epoch, first.Epoch },
            ctx.Store.GetTurnsForSession(session.Id).Select(t => t.SupersededByEpoch));
    }

    [Theory]
    [InlineData("provider")]
    [InlineData("reset_context")]
    [InlineData("compact")]
    [InlineData("native_compact")]
    public async Task FreshThreadRejectsOldAnchorsBeforeClosing(string boundary)
    {
        await using var ctx = new KernelTestContext();
        var page = await SeedAsync(ctx);
        var id = page.Session.Id;
        if (boundary == "provider")
        {
            await ctx.Kernel.UpdateSessionAsync(id, new(Provider: "claude"), Human, default);
            await ctx.Kernel.UpdateSessionAsync(id, new(Provider: "codex"), Human, default);
        }
        else
        {
            ctx.AgentRuntime.OpenedSessions.Last().SupportsNativeCompact = boundary == "native_compact";
            await ctx.Kernel.ControlSessionAsync(id, new(boundary == "native_compact" ? "compact" : boundary), Human, default);
        }
        var fresh = await ctx.SendAndWaitForTurnAsync(id, new("fresh", "fresh"));
        await AssertOldAnchorRejectedAsync(ctx, id, page.LastTurn!.Id);
        var caps = (await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default)).Capabilities!;
        Assert.Equal(fresh.TurnIndex - 1, caps.RollbackFloorTurnIndex);
        if (boundary is "compact" or "native_compact")
        {
            Assert.False(caps.RollbackStartsEmpty);
            await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.ControlSessionAsync(id,
                new("reset_context", fresh.Id, fresh.Epoch), Human, default));
            await ctx.SendAndWaitForTurnAsync(id, new("later", "later"));
            var fork = await ctx.Kernel.ControlSessionAsync(id, new("rollback", fresh.Id, fresh.Epoch), Human, default);
            Assert.Equal((caps.RollbackFloorTurnIndex, false), (fork.RollbackFloorTurnIndex, fork.RollbackStartsEmpty));
            return;
        }
        Assert.True(caps.RollbackStartsEmpty);
        await ctx.Store.InsertAsync(new("pending", id, "user", "key", "hash", null, null, "pending", "queued", 100, "queue"), default);
        var current = ctx.AgentRuntime.OpenedSessions.Last();
        await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.ControlSessionAsync(id,
            new("reset_context", page.LastTurn.Id, fresh.Epoch), Human, default));
        Assert.False(current.Disposed);
        Assert.Single(await ctx.Store.ListQueueAsync(id, default));
        var before = await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default);
        var reset = await ctx.Kernel.ControlSessionAsync(id, new("reset_context", fresh.Id, fresh.Epoch), Human, default);
        Assert.Equal(fresh.Epoch + 1, reset.Epoch);
        var after = await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default);
        Assert.All(after.Turns!, turn =>
        {
            Assert.False(turn.HasForkAnchor);
            Assert.Equal(turn.Id == fresh.Id ? reset.Epoch : (int?)null, turn.SupersededByEpoch);
        });
        Assert.Equal(before.Items.Where(i => i.Kind == "epoch_boundary").Select(i => i.Id),
            after.Items.Where(i => i.Kind == "epoch_boundary").Select(i => i.Id));
        if (boundary == "reset_context")
            Assert.Equal("reset_context", Assert.Single(after.Items, i => i.Kind == "epoch_boundary").Payload.GetProperty("reason").GetString());
    }

    [Theory]
    [InlineData("failed", true)]
    [InlineData("interrupted", false)]
    public async Task UnsuccessfulTurnBeforeBoundaryCannotResetTheNewLineage(string status, bool compact)
    {
        await using var ctx = new KernelTestContext();
        var id = (await SeedAsync(ctx, 0)).Session.Id;
        ctx.AgentRuntime.TurnScript = (_, _, _) => UnsuccessfulTurn(status);
        var old = await ctx.SendAndWaitForTurnAsync(id, new("first", "first"));
        if (compact)
        {
            ctx.AgentRuntime.OpenedSessions.Last().SupportsNativeCompact = true;
            await ctx.Kernel.ControlSessionAsync(id, new("compact"), Human, default);
        }
        else
        {
            await ctx.Kernel.UpdateSessionAsync(id, new(Provider: "claude"), Human, default);
            await ctx.Kernel.UpdateSessionAsync(id, new(Provider: "codex"), Human, default);
        }
        await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.ControlSessionAsync(id,
            new("reset_context", old.Id, old.Epoch), Human, default));
    }

    internal static async Task AssertOldAnchorRejectedAsync(KernelTestContext ctx, string id, string turnId)
    {
        var page = await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default);
        var current = ctx.AgentRuntime.OpenedSessions.Last(s => s.LaunchSpec.StateKey == id);
        Assert.True(page.Capabilities!.SupportsRollback);
        await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.ControlSessionAsync(id,
            new("rollback", turnId, page.Session.Epoch), Human, default));
        Assert.False(current.Disposed);
        var old = page.Turns!.Single(t => t.Id == turnId);
        Assert.Null(old.SupersededByEpoch);
        Assert.False(old.HasForkAnchor);
    }

    [Theory]
    [InlineData("user", null)]
    [InlineData("user", "wake")]
    [InlineData("user", "system")]
    [InlineData("wake", "user")]
    public async Task RollbackRequiresAnImmediateUserSuccessor(string predecessor, string? successor)
    {
        await using var ctx = new KernelTestContext();
        var page = await SeedAsync(ctx, successor is null ? 1 : 2);
        var turns = page.Turns!;
        var id = page.Session.Id;
        await ctx.Store.RecordTurnAndItemsAsync(turns[0] with { TriggerKind = predecessor }, [], null, default);
        if (successor is not null)
            await ctx.Store.RecordTurnAndItemsAsync(turns[1] with { TriggerKind = successor }, [], null, default);
        Task<AgentSessionDto> Rollback() => ctx.Kernel.ControlSessionAsync(id,
            new("rollback", turns[0].Id, page.Session.Epoch), Human, default);
        if (successor == "user")
            Assert.Equal(page.Session.Epoch + 1, (await Rollback()).Epoch);
        else
            Assert.Equal(KernelErrorCode.PreconditionFailed, (await Assert.ThrowsAsync<KernelException>(Rollback)).Code);
    }

    [Fact]
    public async Task RevokedLeadCannotCommitFork()
    {
        await using var ctx = new KernelTestContext();
        var lead = (await SeedAsync(ctx)).Session;
        var caller = ctx.RuntimeCaller(lead.Id);
        var principal = await ctx.AuthorizeAsync(caller);
        var id = (await ctx.Kernel.CreateSessionAsync(lead.TrackId, new(), "child", Human, default)).Receipt.Session.Id;
        var turn = await ctx.SendAndWaitForTurnAsync(id, new("original", "original"));
        await ctx.SendAndWaitForTurnAsync(id, new("undo", "undo"));
        var before = await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default);
        ctx.AgentRuntime.OnOpenedSession = _ => ctx.Kernel.McpSessionBridge.RevokeSession(lead.Id, caller.RuntimeBindingId);
        var error = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.ControlSessionAsync(id,
            new("rollback", turn.Id, turn.Epoch), principal, default));
        Assert.Equal(KernelErrorCode.Conflict, error.Code);
        Assert.Equal("The originating session runtime is no longer authorized.", error.Message);
        var fork = ctx.AgentRuntime.OpenedSessions.Last();
        Assert.Equal(turn.ForkAnchor, fork.LaunchSpec.ForkThroughAnchor);
        Assert.True(fork.Disposed);
        Assert.Equal(before.Session, (await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default)).Session);
    }

    [Fact]
    public async Task UnconfirmedForkShutdownFencesDispatchWithoutLeakingAnchor()
    {
        await using var ctx = new KernelTestContext();
        var page = await SeedAsync(ctx, 2);
        var target = page.Turns![0];
        ctx.AgentRuntime.OnOpenedSession = agent =>
        {
            agent.ShutdownConfirmed = false;
            agent.InitializeHandler = _ => throw new InvalidOperationException($"Rejected {agent.LaunchSpec.ForkThroughAnchor}");
        };
        var error = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.ControlSessionAsync(page.Session.Id,
            new("rollback", target.Id, target.Epoch), Human, default));
        var after = await ctx.Kernel.GetSessionItemsAsync(page.Session.Id, new(), Human, default);
        ctx.AgentRuntime.OpenedSessions.Last().ShutdownConfirmed = true;
        Assert.Equal("shutdown_unconfirmed", after.Session.UnknownReason);
        Assert.Equal("Native rollback failed. The original conversation is unchanged.", error.Message);
        Assert.Equal(error.Message, after.Session.UnknownLastError);
        Assert.DoesNotContain(target.ForkAnchor!, error.ToString());
    }

    [Theory]
    [InlineData("unsupported")]
    [InlineData("missing-anchor")]
    [InlineData("missing-id")]
    [InlineData("missing-epoch")]
    [InlineData("foreign-turn")]
    [InlineData("stale")]
    public async Task RejectionDoesNotCloseTheSource(string reason)
    {
        await using var ctx = new KernelTestContext();
        var page = await SeedAsync(ctx, 2);
        var source = Assert.Single(ctx.AgentRuntime.OpenedSessions);
        var target = page.Turns![0];
        if (reason == "unsupported") source.SupportsFork = false;
        if (reason == "missing-anchor")
            await ctx.Store.RecordTurnAndItemsAsync(target with { ForkAnchor = null, HasForkAnchor = false }, [], null, default);
        var turnId = reason switch { "missing-id" => " ", "foreign-turn" => "other", _ => target.Id };
        int? epoch = reason switch { "missing-epoch" => null, "stale" => target.Epoch - 1, _ => target.Epoch };
        await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.ControlSessionAsync(page.Session.Id, new("rollback", turnId, epoch), Human, default));
        Assert.False(source.Disposed);
        Assert.Single(ctx.AgentRuntime.OpenedSessions);
    }

    [Theory]
    [InlineData("same-id")]
    [InlineData("empty-id")]
    [InlineData("open")]
    [InlineData("commit")]
    public async Task FailedForkClosesReplacementAndRetryUsesOriginal(string failure)
    {
        await using var ctx = new KernelTestContext();
        var page = await SeedAsync(ctx, 2);
        var session = page.Session;
        var request = new SessionControlRequest("rollback", page.Turns![0].Id, session.Epoch);
        ctx.AgentRuntime.OnOpenedSession = agent =>
        {
            agent.WorkerConfiguration = new([new("main", "Main", [])]);
            if (failure == "same-id") agent.NativeThreadId = session.NativeThreadId;
            if (failure == "empty-id") agent.NativeThreadId = "";
            if (failure == "open") agent.InitializeHandler = _ => throw new ProviderSessionNotFoundException("lost");
        };
        if (failure == "commit") ctx.Store.BeforeRollbackCommit = () => throw new InvalidOperationException("commit failed");
        await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.ControlSessionAsync(session.Id, request, Human, default));
        Assert.Equal(2, ctx.AgentRuntime.OpenedSessions.Count);
        Assert.False(ctx.AgentRuntime.OpenedSessions.Last().LaunchSpec.SkipModelCatalog);
        Assert.All(ctx.AgentRuntime.OpenedSessions, agent => Assert.True(agent.Disposed));
        var after = await ctx.Kernel.GetSessionItemsAsync(session.Id, new(), Human, default);
        Assert.Equal(session, after.Session);
        Assert.DoesNotContain(after.Items, item => item.Kind == "epoch_boundary");
        ctx.AgentRuntime.OnOpenedSession = null;
        ctx.Store.BeforeRollbackCommit = null;
        await ctx.Kernel.ControlSessionAsync(session.Id, request, Human, default);
        Assert.Equal(session.NativeThreadId, ctx.AgentRuntime.OpenedSessions.Last().LaunchSpec.ResumeNativeThreadId);
        Assert.False(ctx.AgentRuntime.OpenedSessions.Last().LaunchSpec.SkipModelCatalog);
    }

    [Fact]
    public async Task ActiveTurnAndRecoveryExcludeConcurrentOperations()
    {
        await using var ctx = new KernelTestContext();
        var page = await SeedAsync(ctx, 2);
        var id = page.Session.Id;
        var request = new SessionControlRequest("rollback", page.Turns![0].Id, page.Session.Epoch);
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.BeforeOpenAsync = () => { entered.TrySetResult(); return release.Task; };
        var recovery = ctx.Kernel.ControlSessionAsync(id, request, Human, default);
        try
        {
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.ControlSessionAsync(id, request, Human, default));
            await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.SendSessionMessageAsync(id,
                new(Content: "blocked", RequestKey: "blocked"), Human, default));
        }
        finally { release.TrySetResult(); }
        var recovered = await recovery;
        var active = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        async IAsyncEnumerable<UnifiedAgentEvent> Hold()
        {
            active.TrySetResult();
            await finish.Task;
            yield return new UnifiedAgentEvent.TurnCompleted(null);
        }
        ctx.AgentRuntime.TurnScript = (_, _, _) => Hold();
        await ctx.Kernel.SendSessionMessageAsync(id, new(Content: "next", RequestKey: "next"), Human, default);
        try
        {
            await active.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.ControlSessionAsync(id,
                request with { ExpectedEpoch = recovered.Epoch }, Human, default));
        }
        finally { finish.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(page.Session.TrackId);
        Assert.Equal(2, ctx.AgentRuntime.OpenedSessions.Count);
    }
}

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
        Assert.Equal(first.NativeThreadId, ctx.AgentRuntime.OpenedSessions.Last().LaunchSpec.ResumeNativeThreadId);
        Assert.Equal(new int?[] { null, second.Epoch, first.Epoch },
            ctx.Store.GetTurnsForSession(session.Id).Select(t => t.SupersededByEpoch));
    }

    [Theory]
    [InlineData("provider")]
    [InlineData("reset_context")]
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
        else await ctx.Kernel.ControlSessionAsync(id, new(boundary), Human, default);
        var fresh = await ctx.SendAndWaitForTurnAsync(id, new("fresh", "fresh"));
        await AssertOldAnchorRejectedAsync(ctx, id, page.LastTurn!.Id);
        await ctx.Store.InsertAsync(new("pending", id, "user", "key", "hash", null, null, "pending", "queued", 100, "queue"), default);
        var current = ctx.AgentRuntime.OpenedSessions.Last();
        await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.ControlSessionAsync(id,
            new("reset_context", page.LastTurn.Id, fresh.Epoch), Human, default));
        Assert.False(current.Disposed);
        Assert.Single(await ctx.Store.ListQueueAsync(id, default));
        var reset = await ctx.Kernel.ControlSessionAsync(id, new("reset_context", fresh.Id, fresh.Epoch), Human, default);
        Assert.Equal(fresh.Epoch + 1, reset.Epoch);
    }

    internal static async Task AssertOldAnchorRejectedAsync(KernelTestContext ctx, string id, string turnId)
    {
        var page = await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default);
        var current = ctx.AgentRuntime.OpenedSessions.Last(s => s.LaunchSpec.StateKey == id);
        Assert.True(page.Capabilities!.SupportsRollback);
        await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.ControlSessionAsync(id,
            new("rollback", turnId, page.Session.Epoch), Human, default));
        Assert.False(current.Disposed);
        Assert.Equal(page.Session.Epoch, page.Turns!.Single(t => t.Id == turnId).SupersededByEpoch);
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
        var before = await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default);
        ctx.AgentRuntime.OnOpenedSession = _ => ctx.Kernel.McpSessionBridge.RevokeSession(lead.Id, caller.RuntimeBindingId);
        var error = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.ControlSessionAsync(id,
            new("rollback", turn.Id, turn.Epoch), principal, default));
        Assert.Equal(KernelErrorCode.Conflict, error.Code);
        var fork = ctx.AgentRuntime.OpenedSessions.Last();
        Assert.Equal(turn.ForkAnchor, fork.LaunchSpec.ForkThroughAnchor);
        Assert.True(fork.Disposed);
        Assert.Equal(before.Session, (await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default)).Session);
    }

    [Fact]
    public async Task UnconfirmedForkShutdownFencesDispatchWithoutLeakingAnchor()
    {
        await using var ctx = new KernelTestContext();
        var page = await SeedAsync(ctx);
        var target = page.LastTurn!;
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
        Assert.DoesNotContain(target.ForkAnchor!, after.Session.UnknownLastError);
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
        var page = await SeedAsync(ctx);
        var source = Assert.Single(ctx.AgentRuntime.OpenedSessions);
        var target = page.LastTurn!;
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
        var page = await SeedAsync(ctx);
        var session = page.Session;
        var request = new SessionControlRequest("rollback", page.LastTurn!.Id, session.Epoch);
        ctx.AgentRuntime.OnOpenedSession = agent =>
        {
            if (failure == "same-id") agent.NativeThreadId = session.NativeThreadId;
            if (failure == "empty-id") agent.NativeThreadId = "";
            if (failure == "open") agent.InitializeHandler = _ => throw new ProviderSessionNotFoundException("lost");
        };
        if (failure == "commit") ctx.Store.BeforeRollbackCommit = () => throw new InvalidOperationException("commit failed");
        await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.ControlSessionAsync(session.Id, request, Human, default));
        Assert.Equal(2, ctx.AgentRuntime.OpenedSessions.Count);
        Assert.All(ctx.AgentRuntime.OpenedSessions, agent => Assert.True(agent.Disposed));
        var after = await ctx.Kernel.GetSessionItemsAsync(session.Id, new(), Human, default);
        Assert.Equal(session, after.Session);
        Assert.DoesNotContain(after.Items, item => item.Kind == "epoch_boundary");
        ctx.AgentRuntime.OnOpenedSession = null;
        ctx.Store.BeforeRollbackCommit = null;
        await ctx.Kernel.ControlSessionAsync(session.Id, request, Human, default);
        Assert.Equal(session.NativeThreadId, ctx.AgentRuntime.OpenedSessions.Last().LaunchSpec.ResumeNativeThreadId);
    }

    [Fact]
    public async Task ActiveTurnAndRecoveryExcludeConcurrentOperations()
    {
        await using var ctx = new KernelTestContext();
        var page = await SeedAsync(ctx);
        var id = page.Session.Id;
        var request = new SessionControlRequest("rollback", page.LastTurn!.Id, page.Session.Epoch);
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

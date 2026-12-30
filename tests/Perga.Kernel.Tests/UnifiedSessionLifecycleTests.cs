using System.Runtime.CompilerServices;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Ports;
using Perga.Kernel.Events;
using Perga.Kernel.Tests.Fakes;

namespace Perga.Kernel.Tests;

public sealed class UnifiedSessionLifecycleTests
{
    private static readonly InteropPrincipal Human = new InteropPrincipal.Human();

    private static async Task<SessionItemsPageDto> WaitForPage(KernelTestContext ctx, string id,
        Func<SessionItemsPageDto, bool> ready)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        while (true)
        {
            var page = await ctx.Kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), deadline.Token);
            if (ready(page)) return page;
            await Task.Delay(5, deadline.Token);
        }
    }

    private static async IAsyncEnumerable<UnifiedAgentEvent> Hold(Task release,
        [EnumeratorCancellation] CancellationToken ct)
    {
        yield return new UnifiedAgentEvent.TextDelta("started");
        await release.WaitAsync(ct);
        yield return new UnifiedAgentEvent.TextDelta("finished");
        yield return new UnifiedAgentEvent.TurnCompleted(null);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task CrossTrackLongPollRechecksRuntimeBeforeReadingNewActivity(bool revoke)
    {
        await using var ctx = new KernelTestContext();
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = deadline.Token;
        var (_, origin) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(origin.Track.LeadSessionId!, ct);
        var (_, target) = await ctx.CreateDefaultTrackAsync();
        var sessionId = target.Track.LeadSessionId!;
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.TurnScript = (_, _, token) => Hold(release.Task, token);
        try
        {
            await ctx.Kernel.SendSessionMessageAsync(sessionId, new("work", "work"), Human, ct);
            var page = await WaitForPage(ctx, sessionId, p => p.Activity?.Text == "started");
            var firstRead = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var reads = 0;
            ctx.Store.OnListSessionItems = id =>
            {
                if (id == sessionId && Interlocked.Increment(ref reads) == 1) firstRead.SetResult();
            };
            var poll = ctx.Kernel.InvokeKernelMcpToolAsync(caller, "session_read", TestJson.FromObject(new
            {
                sessionId, activityTurnId = page.ActiveTurn!.Id, afterSequence = page.Activity!.Sequence, waitMs = 10_000
            }), ct);
            await firstRead.Task.WaitAsync(ct);
            // Drain the first page's mailbox operation before changing credentials or publishing the event.
            await ctx.Kernel.Actors.GetOrActivate(target.Track.Id).EnqueueAsync(_ => Task.CompletedTask, ct, touchActivity: false);
            Assert.False(poll.IsCompleted);
            if (revoke) ctx.Kernel.McpSessionBridge.RevokeSession(caller.SessionId, caller.RuntimeBindingId);
            var provider = Assert.Single(ctx.AgentRuntime.OpenedSessions, s => s.LaunchSpec.StateKey == sessionId);
            provider.EmitRuntimeActivity(new UnifiedAgentEvent.AgentStatusChanged(new("running", Phase: "tool", ToolName: "new-tool")));
            if (revoke)
            {
                var error = await Assert.ThrowsAsync<KernelException>(() => poll);
                Assert.Equal(KernelErrorCode.Conflict, error.Code);
                Assert.Equal(1, reads);
            }
            else
            {
                Assert.Equal("new-tool", (await poll).GetProperty("runtimeStatus").GetProperty("toolName").GetString());
                Assert.Equal(2, reads);
            }
        }
        finally { release.TrySetResult(); }
    }

    [Fact]
    public async Task OlderRuntimeEventDoesNotReplaceNewerTurnActivity()
    {
        await using var ctx = new KernelTestContext();
        var (_, target) = await ctx.CreateDefaultTrackAsync();
        var id = target.Track.LeadSessionId!;
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Hold(release.Task, ct);
        try
        {
            await ctx.Kernel.SendSessionMessageAsync(id, new("work", "work"), Human, default);
            var page = await WaitForPage(ctx, id, p => p.Activity?.Text == "started");
            Assert.Equal(KernelEventKinds.SessionTextDelta, page.LastEventKind);
            ctx.Time.Advance(TimeSpan.FromSeconds(-1));
            Assert.Single(ctx.AgentRuntime.OpenedSessions).EmitRuntimeActivity(new UnifiedAgentEvent.AgentStatusChanged(new("running")));
            var updated = await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default);
            Assert.Equal("running", updated.RuntimeStatus?.Kind);
            Assert.Equal((page.LastActivityAtMs, page.LastEventKind), (updated.LastActivityAtMs, updated.LastEventKind));
        }
        finally { release.TrySetResult(); }
    }

    [Fact]
    public async Task VerifyingFreezesQueuedFollowUpAndRevokesWorkerToken()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var releaseTurn = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var gateEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var turns = 0;
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Interlocked.Increment(ref turns) == 2
            ? Hold(releaseTurn.Task, ct) : Completed();
        ctx.CommandRunner.Handler = async (_, ct) =>
        {
            gateEntered.TrySetResult();
            await releaseGate.Task.WaitAsync(ct);
            return new(0, "", "", false, 1);
        };
        var worker = await FlowFixture.StartWorkerAsync(ctx.Kernel, snapshot.Track.Id,
            FlowFixture.Worker("slow-gate", "inspect", gate: "verify"));
        var id = worker.Session.Id;
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);
        await ctx.Kernel.SendSessionMessageAsync(id, new(Content: "working", RequestKey: "working"), Human, default);
        await WaitForPage(ctx, id, p => p.Activity?.Text == "started");
        var session = ctx.AgentRuntime.OpenedSessions.Single(s => s.LaunchSpec.StateKey == id);
        var http = Assert.IsType<McpServerConfig.HttpMcpServer>(session.LaunchSpec.McpServers["perga"]);
        var token = http.Headers["Authorization"];
        Assert.NotNull(ctx.Kernel.McpSessionBridge.ResolveToken(token));
        var queued = await ctx.Kernel.SendSessionMessageAsync(id,
            new(Content: "follow-up", RequestKey: "follow-up", Mode: "queue"), Human, default);
        var finish = ctx.Kernel.CompleteTaskDoneAsync(snapshot.Track.Id, id);
        try
        {
            await gateEntered.Task.WaitAsync(TimeSpan.FromSeconds(3));
            releaseTurn.TrySetResult();
            var page = await WaitForPage(ctx, id, p => p.ActiveTurn is null);
            Assert.Equal(TaskRunStatus.Verifying, Assert.Single(await ctx.Kernel.ListTasksAsync(snapshot.Track.Id)).Status);
            Assert.Equal("task_verifying", page.ReadonlyReason);
            Assert.Null(ctx.Kernel.McpSessionBridge.ResolveToken(token));
            Assert.Equal("queued", (await ctx.Store.SessionMessages.GetAsync(id, queued.MessageId, default))!.Delivery);
            Assert.Equal(2, session.RecordedInputs.Count);
            await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.SendSessionMessageAsync(id,
                new(Content: "blocked", RequestKey: "blocked"), Human, default));
        }
        finally { releaseTurn.TrySetResult(); releaseGate.TrySetResult(); }
        Assert.Equal(TaskRunStatus.Done, (await finish).Status);
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);
        Assert.Equal(2, session.RecordedInputs.Count);
    }

    private static async IAsyncEnumerable<UnifiedAgentEvent> Failed()
    {
        await Task.Yield();
        yield return new UnifiedAgentEvent.TurnError("provider", "conclusive failure", false, IsConclusive: true);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task PausedWorkerResumesExistingQueueAndNewMessageInOrder(bool existingQueue)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls = 0;
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Interlocked.Increment(ref calls) == 1 ? Hold(release.Task, ct) : Completed();
        var created = await FlowFixture.StartWorkerAsync(ctx.Kernel, snapshot.Track.Id, FlowFixture.Worker("resume-queue", "worker"));
        var id = created.Session.Id;
        var page = await WaitForPage(ctx, id, p => p.Activity?.Text == "started");
        var queued = existingQueue ? await ctx.Kernel.SendSessionMessageAsync(id,
            new(Content: "earlier", RequestKey: "earlier", Mode: "queue"), Human, default) : null;
        await ctx.Kernel.ControlSessionAsync(id, new("stop", TurnId: page.ActiveTurn!.Id), Human, default);
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);
        page = await WaitForPage(ctx, id, p => p.State == "idle" && p.WorkerPaused);
        ctx.Store.BeforeInputWrite = () => throw new IOException("resume write failed");
        await Assert.ThrowsAsync<IOException>(() => ctx.Kernel.SendSessionMessageAsync(id,
            new(Content: "resume", RequestKey: "resume"), Human, default));
        Assert.True((await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default)).WorkerPaused);
        ctx.Store.BeforeInputWrite = null;
        var resumed = await ctx.Kernel.SendSessionMessageAsync(id,
            new(Content: "resume", RequestKey: "resume"), Human, default);
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);
        Assert.False((await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default)).WorkerPaused);
        var inputs = ctx.AgentRuntime.OpenedSessions.SelectMany(s => s.RecordedInputs).ToArray();
        Assert.Equal(2, inputs.Length);
        Assert.Equal(existingQueue ? "earlier\n\nresume" : "resume", inputs[1].Prompt.WithoutReportState());
        if (queued is not null)
            Assert.Equal("delivered", (await ctx.Store.SessionMessages.GetAsync(id, queued.MessageId, default))!.Delivery);
        Assert.Equal("delivered", (await ctx.Store.SessionMessages.GetAsync(id, resumed.MessageId, default))!.Delivery);
    }

    [Fact]
    public async Task ExplicitSteerDeclinedByCapableRuntimeNeverExecutesOnNextTurn()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.LeadSessionId!;
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.OnOpenedSession = s => s.SteerResult = SteerDelivery.Declined;
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Hold(release.Task, ct);
        await ctx.Kernel.SendSessionMessageAsync(id, new(Content: "running", RequestKey: "running"), Human, default);
        var page = await WaitForPage(ctx, id, p => p.ActiveTurn is not null);
        try
        {
            Assert.True(Assert.Single(ctx.AgentRuntime.OpenedSessions).SupportsNativeSteer);
            var receipt = await ctx.Kernel.SendSessionMessageAsync(id,
                new(Content: "declined", RequestKey: "declined", Mode: "steer", TurnId: page.ActiveTurn!.Id), Human, default);
            Assert.Equal("rejected", receipt.Delivery);
            Assert.Equal("rejected", (await ctx.Store.SessionMessages.GetAsync(id, receipt.MessageId, default))!.Delivery);
        }
        finally { release.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);
        await ctx.SendAndWaitForTurnAsync(id, new("next", "next"));
        Assert.DoesNotContain(ctx.AgentRuntime.OpenedSessions.SelectMany(s => s.RecordedInputs), i => i.Prompt.WithoutReportState() == "declined");
    }

    [Fact]
    public async Task CancelledLazyConfigurationUpdateLeavesNoReservation()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.LeadSessionId!;
        await ctx.SendAndWaitForTurnAsync(id, new("first", "first"));
        using var caller = new CancellationTokenSource();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            ctx.Store.BeforeEventPublication = async events =>
            {
                if (!events.Any(e => e.Kind == KernelEventKinds.SessionUpdated)) return;
                entered.TrySetResult();
                await release.Task;
            };
        try
        {
            var update = Task.Run(() => ctx.Kernel.UpdateSessionAsync(id, new(Model: new("new-model")), Human, caller.Token));
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(2));
            caller.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => update);
        }
        finally { release.TrySetResult(); ctx.Store.BeforeEventPublication = null; }
        // Flush the preparation callback before observing the background operation.
        await ctx.Kernel.ListSessionsAsync(snapshot.Track.Id, new(), Human, default);
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id).WaitAsync(TimeSpan.FromSeconds(3));
        await ctx.SendAndWaitForTurnAsync(id, new("after cancellation", "after-cancellation"));
        Assert.Contains(ctx.AgentRuntime.OpenedSessions.SelectMany(s => s.RecordedInputs), i => i.Prompt.WithoutReportState() == "after cancellation");
        Assert.Equal("new-model", ctx.AgentRuntime.OpenedSessions.Last().LaunchSpec.Model);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ActorShutdownJoinsLazyRebindBeforeOwnershipCleanup(bool duringConfigure)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.LeadSessionId!;
        await ctx.SendAndWaitForTurnAsync(id, new("first", "first"));
        using var release = new ManualResetEventSlim();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var agent = Assert.Single(ctx.AgentRuntime.OpenedSessions);
        void Pause()
        {
            entered.TrySetResult();
            if (!release.Wait(TimeSpan.FromSeconds(5))) throw new TimeoutException();
        }
        if (duringConfigure)
            agent.ConfigureHandler = _ =>
            {
                Pause();
                return new SessionConfigurationOutcome.RequiresReopen("Launch-only model.");
            };
        else
            ctx.AgentRuntime.BeforeOpenAsync = () => { Pause(); return Task.CompletedTask; };
        await ctx.Kernel.UpdateSessionAsync(id, new(Model: new("new-model")), Human, default);
        Assert.Single(ctx.AgentRuntime.OpenedSessions);
        var update = Task.Run(() => ctx.SendAndWaitForTurnAsync(id, new("next", "lazy-next")));
        Task? shutdown = null;
        try
        {
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(2));
            shutdown = ctx.Kernel.Actors.GetOrActivate(snapshot.Track.Id).DisposeAsync().AsTask();
            Assert.NotSame(shutdown, await Task.WhenAny(shutdown, Task.Delay(100)));
            if (duringConfigure) Assert.False(agent.Disposed);
        }
        finally
        {
            release.Set();
            await Assert.ThrowsAnyAsync<Exception>(() => update);
            if (shutdown is not null) await shutdown.WaitAsync(TimeSpan.FromSeconds(3));
        }
        Assert.True(agent.Disposed);
        Assert.Equal(1, agent.DisposeCalls);
        Assert.All(ctx.AgentRuntime.OpenedSessions, s =>
        {
            Assert.True(s.ShutdownConfirmed);
            Assert.True(s.Disposed);
            Assert.Equal(1, s.DisposeCalls);
        });
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ExplicitSteerRejectsUnsupportedRuntimeBeforeAdmission(bool queuedMessage)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.LeadSessionId!;
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.OnOpenedSession = s => s.SupportsNativeSteer = false;
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Hold(release.Task, ct);
        await ctx.Kernel.SendSessionMessageAsync(id, new(Content: "running", RequestKey: "running"), Human, default);
        var page = await WaitForPage(ctx, id, p => p.ActiveTurn is not null);
        var queued = queuedMessage ? await ctx.Kernel.SendSessionMessageAsync(id,
            new(Content: "waiting", RequestKey: "waiting", Mode: "queue"), Human, default) : null;
        try
        {
            var failure = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.SendSessionMessageAsync(id,
                new(Content: queuedMessage ? null : "unsupported", RequestKey: "unsupported", Mode: "steer",
                    TurnId: page.ActiveTurn!.Id, MessageId: queued?.MessageId), Human, default));
            Assert.Equal(KernelErrorCode.PreconditionFailed, failure.Code);
            if (queued is not null)
                Assert.Equal("queued", (await ctx.Store.SessionMessages.GetAsync(id, queued.MessageId, default))!.Delivery);
            else
                Assert.Null(await ctx.Store.SessionMessages.FindAsync(id, "owner:installation", "unsupported", default));
        }
        finally { release.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);
        Assert.DoesNotContain(ctx.AgentRuntime.OpenedSessions.SelectMany(s => s.RecordedInputs), i => i.Prompt.WithoutReportState() == "unsupported");
    }

    [Theory]
    [InlineData("reset_context", false)]
    [InlineData("reset_context", true)]
    public async Task InterruptedWorkerRecoveryMustConfirmRetainedHandleShutdown(string action, bool disposalThrows)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        ctx.AgentRuntime.SupportsSessionResume = true;
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.TurnScript = (s, _, ct) => BoundHold(s, release.Task, ct);
        var created = await FlowFixture.StartWorkerAsync(ctx.Kernel, snapshot.Track.Id, FlowFixture.Worker("worker", "worker"));
        var id = created.Session.Id;
        var page = await WaitForPage(ctx, id, p => p.Activity?.Text == "started");
        var agent = Assert.Single(ctx.AgentRuntime.OpenedSessions);
        agent.FailDisposal = disposalThrows;
        agent.ShutdownConfirmed = false;
        await ctx.Kernel.ControlSessionAsync(id, new("stop", TurnId: page.ActiveTurn!.Id), Human, default);
        await WaitForPage(ctx, id, p => p.ActiveTurn is null);
        var before = (await ctx.Kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default)).Session;
        try
        {
            var failure = await Assert.ThrowsAsync<KernelException>(() =>
                ctx.Kernel.ControlSessionAsync(id, new(action), Human, default));
            Assert.Equal(KernelErrorCode.PreconditionFailed, failure.Code);
            Assert.Equal(before.Epoch, (await ctx.Kernel.GetSessionItemsAsync(id, new(), new InteropPrincipal.Human(), default)).Session.Epoch);
            Assert.Single(ctx.AgentRuntime.OpenedSessions);
            await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.SendSessionMessageAsync(id,
                new(Content: "blocked", RequestKey: "blocked"), Human, default));
        }
        finally { agent.FailDisposal = false; agent.ShutdownConfirmed = true; release.TrySetResult(); }
        if (action == "reset_context")
        {
            var recovered = await ctx.Kernel.ControlSessionAsync(id, new(action), Human, default);
            Assert.Equal(before.Epoch + 1, recovered.Epoch);
            Assert.True(agent.DisposeCalls >= 2);
            var afterTask = Assert.Single(await ctx.Kernel.ListTasksAsync(snapshot.Track.Id), t => t.Id == created.Task!.Id);
            Assert.Equal(id, afterTask.SessionId);
            Assert.Equal(TaskRunStatus.Running, afterTask.Status);
        }
    }

    private static async IAsyncEnumerable<UnifiedAgentEvent> BoundHold(ScriptableFakeAgentSession session, Task release,
        [EnumeratorCancellation] CancellationToken ct)
    {
        yield return new UnifiedAgentEvent.ThreadBound(session.NativeThreadId!);
        await foreach (var evt in Hold(release, ct)) yield return evt;
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public async Task LazyConfigurationReopensOnNextTurnOutsideMailboxAndKeepsItResponsive(bool worker, bool slowDisposal)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var session = worker
            ? (await FlowFixture.StartWorkerAsync(ctx.Kernel, snapshot.Track.Id, FlowFixture.Worker("create", "first"))).Session
            : (await ctx.Kernel.CreateSessionAsync(snapshot.Track.Id, new(Prompt: "first"), "create", Human, default)).Receipt.Session;
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);
        var id = session.Id;
        var turnRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Hold(turnRelease.Task, ct);
        var leadId = snapshot.Track.LeadSessionId!;
        await ctx.Kernel.SendSessionMessageAsync(leadId, new(Content: "running", RequestKey: "running"), Human, default);
        var running = await WaitForPage(ctx, leadId, p => p.Activity?.Text == "started");
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Task Pause() { entered.TrySetResult(); return release.Task; }
        if (slowDisposal) ctx.AgentRuntime.OpenedSessions.Single(s => s.LaunchSpec.StateKey == id).DisposeHandler = Pause;
        else ctx.AgentRuntime.BeforeOpenAsync = Pause;
        try
        {
            var updated = await ctx.Kernel.UpdateSessionAsync(id, new(Model: new("new-model")), Human, default);
            Assert.Equal("new-model", updated.Model);
            var update = Task.Run(async () =>
            {
                await ctx.Kernel.SendSessionMessageAsync(id, new(Content: "next", RequestKey: "lazy-next"), Human, default);
                await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);
            });
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(2));
            Assert.False(update.IsCompleted);
            await ctx.Kernel.ListSessionsAsync(snapshot.Track.Id, new(), Human, default).WaitAsync(TimeSpan.FromSeconds(2));
            // Control on another session must also stay responsive while this provider is opening.
            await ctx.Kernel.ControlSessionAsync(leadId, new("stop", TurnId: running.ActiveTurn!.Id), Human, default)
                .WaitAsync(TimeSpan.FromSeconds(2));
            release.TrySetResult();
            turnRelease.TrySetResult();
            await update.WaitAsync(TimeSpan.FromSeconds(2));
        }
        finally { release.TrySetResult(); turnRelease.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);
        Assert.Equal("new-model", ctx.AgentRuntime.OpenedSessions.Last().LaunchSpec.Model);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task QueuedPeerKeepsAttributionAfterBecomingLead(bool steer)
    {
        await using var ctx = new KernelTestContext(new KernelOptions { MaxConsecutivePeerMessages = 1 });
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = deadline.Token;
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var track = snapshot.Track.Id;
        var from = (await ctx.Kernel.CreateSessionAsync(track, new(), "writer", Human, ct)).Receipt.Session.Id;
        var target = (await ctx.Kernel.CreateSessionAsync(track, new(), "reader", Human, ct)).Receipt.Session.Id;
        var sender = await ctx.AuthorizeAsync(await ctx.OpenMcpCallerAsync(from, ct), ct);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.TurnScript = (_, _, token) => Hold(release.Task, token);
        var active = await ctx.Kernel.SendSessionMessageAsync(target, new("work", "work"), Human, ct);
        await WaitForPage(ctx, target, p => p.Activity?.Text == "started");
        var provider = ctx.AgentRuntime.OpenedSessions.Single(s => s.LaunchSpec.StateKey == target);
        try
        {
            var queued = await ctx.Kernel.SendSessionMessageAsync(target, new("peer", "peer", Mode: "queue"), sender, ct);
            await ctx.Kernel.PatchTrackAsync(track, new(LeadSessionId: from), ct);
            if (steer)
                await ctx.Kernel.SendSessionMessageAsync(target,
                    new(MessageId: queued.MessageId, Mode: "steer", TurnId: active.TurnId), Human, ct);
        }
        finally { release.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(track, ct);
        var prompt = steer ? Assert.Single(provider.SteeredMessages) : provider.RecordedInputs.Last().Prompt.WithoutReportState();
        Assert.StartsWith("[Peer message from Track", prompt);
        Assert.EndsWith("\n\npeer", prompt);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task FlowReuseHoldsPeerQueueUntilReleaseAndRejectsNewPeersDuringReservation(bool promoteSender)
    {
        await using var ctx = new KernelTestContext();
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var ct = deadline.Token;
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var track = snapshot.Track.Id;
        var from = (await ctx.Kernel.CreateSessionAsync(track, new(), "sender", Human, ct)).Receipt.Session.Id;
        var target = (await ctx.Kernel.CreateSessionAsync(track, new(), "target", Human, ct)).Receipt.Session.Id;
        var sender = await ctx.AuthorizeAsync(await ctx.OpenMcpCallerAsync(from, ct), ct);
        await ctx.OpenMcpCallerAsync(target, ct);
        var closing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var provider = ctx.AgentRuntime.OpenedSessions.Single(s => s.LaunchSpec.StateKey == target);
        provider.DisposeHandler = () => { closing.TrySetResult(); return release.Task; };
        try
        {
            // Start at the durable queue boundary, before the scheduler has promoted the message.
            await ctx.Store.SessionMessages.InsertAsync(new("queued", target, from, "peer", "hash",
                null, null, "peer", "queued", 1, "queue"), ct);
            await FlowFixture.AddAsync(ctx.Kernel, track, FlowFixture.Worker("borrow", "work", session: target));
            await closing.Task.WaitAsync(ct);
            Assert.Equal(KernelErrorCode.Forbidden, (await Assert.ThrowsAsync<KernelException>(() =>
                ctx.Kernel.SendSessionMessageAsync(target, new("late", "late", Mode: "queue"), sender, ct))).Code);
            if (promoteSender) await ctx.Kernel.PatchTrackAsync(track, new(LeadSessionId: from), ct);
            release.TrySetResult();
            await ctx.Kernel.WaitForTrackIdleAsync(track, ct);
            Assert.Equal(TaskRunStatus.Running, Assert.Single(await ctx.Kernel.ListTasksAsync(track, ct)).Status);
            Assert.Equal("completed", ctx.Store.GetTurnsForSession(target).Last().Status);
            Assert.Null((await ctx.Store.SessionMessages.GetAsync(target, "queued", ct))!.TurnId);
            var human = await ctx.Kernel.SendSessionMessageAsync(target, new("follow-up", "human", Mode: "queue"), Human, ct);
            await ctx.Kernel.WaitForTrackIdleAsync(track, ct);
            Assert.Equal("delivered", (await ctx.Store.SessionMessages.GetAsync(target, human.MessageId, ct))!.Delivery);
            if (!promoteSender)
            {
                ctx.AgentRuntime.TurnScript = (_, _, token) => Hold(Task.Delay(Timeout.Infinite, token), token);
                var running = await ctx.Kernel.SendSessionMessageAsync(target, new("pause", "pause"), Human, ct);
                await WaitForPage(ctx, target, p => p.Activity?.Text == "started");
                Assert.Equal(KernelErrorCode.Forbidden, (await Assert.ThrowsAsync<KernelException>(() =>
                    ctx.Kernel.SendSessionMessageAsync(target,
                        new(MessageId: "queued", Mode: "steer", TurnId: running.TurnId), Human, ct))).Code);
                await ctx.Kernel.ControlSessionAsync(target, new("stop", TurnId: running.TurnId), Human, ct);
                await WaitForPage(ctx, target, p => p.WorkerPaused && p.State == "idle");
                await ctx.Kernel.WaitForTrackIdleAsync(track, ct);
                ctx.AgentRuntime.TurnScript = null;
            }
            await ctx.Kernel.SendSessionMessageAsync(target, new("continue", "default"), Human, ct);
            await ctx.Kernel.WaitForTrackIdleAsync(track, ct);
            Assert.Contains(ctx.AgentRuntime.OpenedSessions.SelectMany(s => s.RecordedInputs),
                input => input.Prompt.WithoutReportState() == "continue");
            if (promoteSender)
            {
                var lead = await ctx.Kernel.SendSessionMessageAsync(target, new("lead", "lead", Mode: "queue"), sender, ct);
                await ctx.Kernel.WaitForTrackIdleAsync(track, ct);
                Assert.Equal("delivered", (await ctx.Store.SessionMessages.GetAsync(target, lead.MessageId, ct))!.Delivery);
            }
            Assert.Equal(TaskRunStatus.Running, Assert.Single(await ctx.Kernel.ListTasksAsync(track, ct)).Status);
            Assert.Null((await ctx.Store.SessionMessages.GetAsync(target, "queued", ct))!.TurnId);
            await ctx.Kernel.CompleteTaskDoneAsync(track, target, ct: ct);
            await ctx.Kernel.WaitForTrackIdleAsync(track, ct);
            Assert.Equal("delivered", (await ctx.Store.SessionMessages.GetAsync(target, "queued", ct))!.Delivery);
            Assert.Single(ctx.AgentRuntime.OpenedSessions.SelectMany(s => s.RecordedInputs),
                input => input.Prompt.EndsWith("\n\npeer", StringComparison.Ordinal));
        }
        finally { release.TrySetResult(); }
    }

    [Fact]
    public async Task DeclinedQueuedSteerAndEpochCompactionDoNotResetPeerLimit()
    {
        await using var ctx = new KernelTestContext(new KernelOptions { MaxConsecutivePeerMessages = 1 });
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var ct = deadline.Token;
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.LeadSessionId!;
        var writer = (await ctx.Kernel.CreateSessionAsync(snapshot.Track.Id, new(), "writer", Human, ct)).Receipt.Session;
        var sender = await ctx.AuthorizeAsync(await ctx.OpenMcpCallerAsync(writer.Id, ct), ct);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.OnOpenedSession = s => s.SteerResult = SteerDelivery.Declined;
        ctx.AgentRuntime.TurnScript = (_, _, token) => Hold(release.Task, token);
        var active = await ctx.Kernel.SendSessionMessageAsync(id, new("work", "work"), Human, ct);
        await WaitForPage(ctx, id, p => p.Activity?.Text == "started");
        async Task Blocked() => Assert.Equal(KernelErrorCode.PreconditionFailed,
            (await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.SendSessionMessageAsync(id,
                new("next", "next", Mode: "queue"), sender, ct))).Code);
        try
        {
            var queued = await ctx.Kernel.SendSessionMessageAsync(id, new("peer", "peer", Mode: "queue"), sender, ct);
            var waiting = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var permit = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var provider = ctx.AgentRuntime.OpenedSessions.Single(s => s.LaunchSpec.StateKey == id);
            provider.WaitForSteerWrite = token => { waiting.TrySetResult(); return permit.Task.WaitAsync(token); };
            var pending = ctx.Kernel.SendSessionMessageAsync(id,
                new("human", "steer", Mode: "steer", TurnId: active.TurnId), Human, ct);
            try
            {
                await waiting.Task.WaitAsync(ct);
                await Blocked();
            }
            finally { permit.TrySetResult(); }
            Assert.Equal("rejected", (await pending).Delivery);
            await Blocked();
            var steer = await ctx.Kernel.SendSessionMessageAsync(id,
                new(MessageId: queued.MessageId, Mode: "steer", TurnId: active.TurnId), Human, ct);
            Assert.Equal("queued", steer.Delivery);
            await Blocked();
        }
        finally { release.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id, ct);
        var compacted = await ctx.Kernel.ControlSessionAsync(id, new("compact"), Human, ct);
        Assert.True(compacted.Epoch > snapshot.Sessions.Single().Epoch);
        await Blocked();
    }

    [Fact]
    public async Task SiblingsAndChildrenSendWithAttributionAndPerConversationLimit()
    {
        await using var ctx = new KernelTestContext(new KernelOptions { MaxConsecutivePeerMessages = 1 });
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var ct = deadline.Token;
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var lead = await ctx.AuthorizeAsync(await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!, ct), ct);
        async Task<string> Child(string title) => (await ctx.Kernel.CreateSessionAsync(lead.TrackId,
            new(Title: title), title, lead, ct)).Receipt.Session.Id;
        var sender = await Child("Writer");
        var sibling = await Child("Reader");
        var writer = await ctx.AuthorizeAsync(await ctx.OpenMcpCallerAsync(sender, ct), ct);
        Task<SessionMessageReceipt> Send(string target, string key, InteropPrincipal caller) =>
            ctx.Kernel.SendSessionMessageAsync(target, new(key, key, Mode: "queue"), caller, ct);

        var first = await Send(sibling, "sibling", writer);
        Assert.Equal(first.MessageId, (await Send(sibling, "sibling", writer)).MessageId);
        Assert.Equal(KernelErrorCode.PreconditionFailed, (await Assert.ThrowsAsync<KernelException>(
            () => Send(sibling, "blocked", writer))).Code);
        await Send(lead.SessionId, "to lead", writer);
        await Send(sibling, "owner", Human);
        await Send(sibling, "after human", writer);
        await Send(sibling, "from parent", lead);
        Assert.Equal(KernelErrorCode.PreconditionFailed, (await Assert.ThrowsAsync<KernelException>(
            () => Send(sibling, "after parent", writer))).Code);
        await ctx.Kernel.WaitForTrackIdleAsync(lead.TrackId, ct);
        var prompts = ctx.AgentRuntime.OpenedSessions.SelectMany(s => s.RecordedInputs)
            .Select(i => i.Prompt.WithoutReportState()).ToArray();
        Assert.Contains("owner", prompts);
        Assert.Contains("from parent", prompts);
        foreach (var body in new[] { "sibling", "to lead", "after human" })
        {
            var prompt = Assert.Single(prompts, p => p.EndsWith("\n\n" + body, StringComparison.Ordinal));
            Assert.Contains("[Peer message from Track", prompt);
            Assert.Contains($"Session \"Writer\" (`{sender}`)", prompt);
        }
        var item = (await ctx.Store.ListSessionItemsAsync(sibling, ct: ct)).First(i => i.Kind == "user");
        Assert.Equal(sender, item.Payload.GetProperty("authorSessionId").GetString());
        Assert.Null(item.OwnerRequestKey);
    }

    [Fact]
    public async Task QueueObservationIncludesOnlyPeerAuthors()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var id = snapshot.Track.LeadSessionId!;
        var author = new SessionMessageAuthorDto("sender", "other", "Reviewer", "Release", true);
        var peer = new SessionMessage("peer", id, author.SessionId, "key", "hash", null, null, "Update", "queued", 1, "queue")
            { Author = author };
        await ctx.Store.SessionMessages.InsertAsync(peer, default);
        await ctx.Store.SessionMessages.InsertAsync(peer with { Id = "human", AuthorId = SessionMessageAuthors.Owner, Author = null }, default);

        var page = await ctx.Kernel.GetSessionItemsAsync(id, new(), Human, default);
        Assert.Equal(author, Assert.Single(page.QueuedMessages, m => m.Id == peer.Id).Author);
        var owner = Assert.Single(page.QueuedMessages, m => m.Id == "human");
        Assert.Null(owner.Author);
        Assert.False(System.Text.Json.JsonSerializer.SerializeToElement(owner, System.Text.Json.JsonSerializerOptions.Web)
            .TryGetProperty("author", out _));
    }

    [Fact]
    public async Task QueueSteerAndAuthorReceiptsShareAdmission()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var lead = snapshot.Sessions.Single();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Hold(release.Task, ct);
        await ctx.Kernel.SendSessionMessageAsync(lead.Id, new(Content: "caller", RequestKey: "caller"), Human, default);
        var parentPage = await WaitForPage(ctx, lead.Id, p => p.ActiveTurn is not null);
        var caller = await ctx.AuthorizeAsync(ctx.RuntimeCaller(lead.Id));
        var created = await ctx.Kernel.CreateSessionAsync(lead.TrackId,
            new(Prompt: "target"), "child", caller, default);
        Assert.NotNull(created.Receipt.FirstInput);
        var id = created.Receipt.Session.Id;
        var page = await WaitForPage(ctx, id, p => p.ActiveTurn is not null);
        var request = new SendSessionMessageRequest(Content: "queued", RequestKey: "shared-key", Mode: "queue");
        var queued = await ctx.Kernel.SendSessionMessageAsync(id, request, caller, default);
        var replay = await ctx.Kernel.SendSessionMessageAsync(id, request, caller, default);
        Assert.Equal(queued.MessageId, replay.MessageId);
        Assert.True(replay.Replay);
        var stored = await ctx.Store.SessionMessages.GetAsync(id, queued.MessageId, default);
        Assert.Equal(lead.Id, stored!.AuthorId);
        var human = await ctx.Kernel.SendSessionMessageAsync(id, request, Human, default);
        Assert.NotEqual(queued.MessageId, human.MessageId);
        var steer = new SendSessionMessageRequest(MessageId: queued.MessageId, Mode: "steer", TurnId: page.ActiveTurn!.Id);
        Assert.Equal("delivered", (await ctx.Kernel.SendSessionMessageAsync(id, steer, caller, default)).Delivery);
        Assert.True((await ctx.Kernel.SendSessionMessageAsync(id, steer, caller, default)).Replay);
        var steered = ctx.AgentRuntime.OpenedSessions.Single(s => s.LaunchSpec.StateKey == id).SteeredMessages;
        Assert.Equal("queued", Assert.Single(steered));
        Assert.Equal("delivered", (await ctx.Store.SessionMessages.GetAsync(id, queued.MessageId, default))!.Delivery);
        var peer = await ctx.AuthorizeAsync(ctx.RuntimeCaller(id));
        var toParent = await ctx.Kernel.SendSessionMessageAsync(lead.Id, request, peer, default);
        await ctx.Kernel.SendSessionMessageAsync(lead.Id,
            steer with { MessageId = toParent.MessageId, TurnId = parentPage.ActiveTurn!.Id }, Human, default);
        var promoted = Assert.Single(ctx.AgentRuntime.OpenedSessions.Single(s => s.LaunchSpec.StateKey == lead.Id).SteeredMessages);
        Assert.Contains("[Peer message", promoted);
        Assert.Contains(id, promoted);
        var stale = caller with { RuntimeBindingId = "old-binding" };
        Assert.Equal(KernelErrorCode.Conflict, (await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.SendSessionMessageAsync(id, request, stale, default))).Code);
        release.TrySetResult();
        await ctx.Kernel.WaitForTrackIdleAsync(lead.TrackId);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task WaitMsWaitsForActivityOnEverySession(bool worker)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Hold(release.Task, ct);
        var session = worker
            ? (await FlowFixture.StartWorkerAsync(ctx.Kernel, snapshot.Track.Id, FlowFixture.Worker("child", "target"))).Session
            : (await ctx.Kernel.CreateSessionAsync(snapshot.Track.Id, new(Prompt: "target"), "child", Human, default)).Receipt.Session;
        var id = session.Id;
        var page = await WaitForPage(ctx, id, p => p.Activity?.Text == "started");
        var read = ctx.Kernel.GetSessionItemsAsync(id,
            new(ActivityTurnId: page.ActiveTurn!.Id, AfterSequence: page.Activity!.Sequence, WaitMs: 1000), Human, default);
        await Task.Delay(25);
        Assert.False(read.IsCompleted);
        release.TrySetResult();
        var updated = await read.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.True(updated.ActiveTurn is null || updated.Activity!.Sequence > page.Activity.Sequence);
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);
    }

    [Fact]
    public async Task MessageIdentitySurvivesAdjacentRepliesAndTruncatedActivity()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var session = snapshot.Sessions.Single();
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var extend = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Stream(ct);
        async IAsyncEnumerable<UnifiedAgentEvent> Stream([EnumeratorCancellation] CancellationToken ct)
        {
            yield return new UnifiedAgentEvent.TextDelta("Progress", "a", "commentary");
            yield return new UnifiedAgentEvent.TextDelta("One", "b", "commentary");
            yield return new UnifiedAgentEvent.TextDelta(" two", "b", "commentary");
            await resume.Task.WaitAsync(ct);
            yield return new UnifiedAgentEvent.TextDelta("🙂" + new string('x', 65535), "c", "final_answer");
            await extend.Task.WaitAsync(ct);
            yield return new UnifiedAgentEvent.TextDelta("yz", "c", "final_answer");
            await finish.Task.WaitAsync(ct);
            yield return new UnifiedAgentEvent.TurnCompleted(null);
        }
        await ctx.Kernel.SendSessionMessageAsync(session.Id, new(Content: "Review", RequestKey: "run"), Human, default);
        try
        {
            var page = await WaitForPage(ctx, session.Id, p => p.Activity?.Text == "ProgressOne two");
            Assert.Equal([new SessionTextSegment(1, 8), new SessionTextSegment(2, 7)], page.Activity!.TextSegments);
            Assert.Equal([0, 0, 3], page.Activity.Events.Where(e => e.Kind == KernelEventKinds.SessionTextDelta)
                .Select(e => e.Payload.GetProperty("offset").GetInt32()));
            Assert.Equal("a", page.Items.Last().Payload.GetProperty("messageId").GetString());
            resume.TrySetResult();
            var truncated = (await WaitForPage(ctx, session.Id, p => p.Activity?.Truncated == true)).Activity!;
            Assert.Equal([new SessionTextSegment(4, 65535, Offset: 2)], truncated.TextSegments);
            Assert.Equal(new string('x', 65535), truncated.Text);
            extend.TrySetResult();
            var next = (await WaitForPage(ctx, session.Id, p => p.Activity?.Sequence == 5)).Activity!;
            Assert.Equal([new SessionTextSegment(4, 65536, Offset: 3)], next.TextSegments);
            Assert.Equal(65537, next.Events.Last().Payload.GetProperty("offset").GetInt32());
        }
        finally { resume.TrySetResult(); extend.TrySetResult(); finish.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);
        var stored = (await ctx.Kernel.GetSessionItemsAsync(session.Id, new(), Human, default)).Items
            .Where(item => item.Kind == "assistant_text").ToArray();
        Assert.Equal(["a", "b", "c"], stored.Select(i => i.Payload.GetProperty("messageId").GetString()));
        Assert.Equal("One two", stored[1].Payload.GetProperty("text").GetString());
        Assert.Equal("final_answer", stored[2].Payload.GetProperty("phase").GetString());
        Assert.Equal("🙂" + new string('x', 65535) + "yz", stored[2].Payload.GetProperty("text").GetString());
    }

    [Fact]
    public async Task StopCancelsProviderStartupThroughMailbox()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.BeforeOpenAsync = () => { entered.TrySetResult(); return release.Task; };
        var created = await ctx.Kernel.CreateSessionAsync(snapshot.Track.Id,
            new(Prompt: "target"), "child", Human, default);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.NotNull(created.Receipt.FirstInput);
        var id = created.Receipt.Session.Id;
        try
        {
            await ctx.Kernel.ControlSessionAsync(id, new("stop", TurnId: created.Receipt.FirstInput!.TurnId), Human, default)
                .WaitAsync(TimeSpan.FromSeconds(2));
        }
        finally { release.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);
        Assert.Equal("interrupted", Assert.Single(ctx.Store.GetTurnsForSession(id)).Status);
        Assert.All(ctx.AgentRuntime.OpenedSessions, s => Assert.Empty(s.RecordedInputs));
    }

    [Theory]
    [InlineData("stop")]
    [InlineData("reset_context")]
    [InlineData("compact")]
    [InlineData("archive")]
    [InlineData("provider")]
    public async Task LiveCallerCannotDestroyItself(string action)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var lead = snapshot.Sessions.Single();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.TurnScript = (_, _, ct) => Hold(release.Task, ct);
        await ctx.Kernel.SendSessionMessageAsync(lead.Id, new(Content: "caller", RequestKey: "caller"), Human, default);
        var page = await WaitForPage(ctx, lead.Id, p => p.ActiveTurn is not null);
        var caller = await ctx.AuthorizeAsync(ctx.RuntimeCaller(lead.Id));
        var failure = await Assert.ThrowsAsync<KernelException>(() => action switch
        {
            "archive" => ctx.Kernel.UpdateSessionAsync(lead.Id, new(Archived: true), caller, default),
            "provider" => ctx.Kernel.UpdateSessionAsync(lead.Id, new(Provider: "claude"), caller, default),
            _ => ctx.Kernel.ControlSessionAsync(lead.Id, new(action, TurnId: page.ActiveTurn!.Id), caller, default)
        });
        Assert.Equal(KernelErrorCode.Forbidden, failure.Code);
        Assert.Equal(page.ActiveTurn!.Id, (await ctx.Kernel.GetSessionItemsAsync(lead.Id, new(), new InteropPrincipal.Human(), default)).ActiveTurn!.Id);
        release.TrySetResult();
        await ctx.Kernel.WaitForTrackIdleAsync(lead.TrackId);
    }
    private static async IAsyncEnumerable<UnifiedAgentEvent> Completed()
    {
        await Task.Yield();
        yield return new UnifiedAgentEvent.TurnCompleted(null);
    }

    [Theory]
    [InlineData("turn_end", false, 2)]
    [InlineData("none", false, 1)]
    public async Task NotifyParentTargetsOnlyLiveParents(string notify, bool archived, int turns)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var parent = (await ctx.Kernel.CreateSessionAsync(snapshot.Track.Id, new(), "parent", Human, default)).Receipt.Session;
        var parentRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var childRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.TurnScript = (s, _, ct) => Hold(s.LaunchSpec.StateKey == parent.Id ? parentRelease.Task : childRelease.Task, ct);
        await ctx.Kernel.SendSessionMessageAsync(parent.Id, new(Content: "parent", RequestKey: "parent"), Human, default);
        var parentPage = await WaitForPage(ctx, parent.Id, p => p.ActiveTurn is not null);
        var child = (await ctx.Kernel.CreateSessionAsync(snapshot.Track.Id,
            new(Prompt: "child", NotifyParent: notify), "child",
            await ctx.AuthorizeAsync(ctx.RuntimeCaller(parent.Id)), default)).Receipt.Session;
        await WaitForPage(ctx, child.Id, p => p.ActiveTurn is not null);
        parentRelease.TrySetResult();
        await WaitForPage(ctx, parent.Id, p => p.State == "idle");
        if (archived) await ctx.Kernel.UpdateSessionAsync(parent.Id, new(Archived: true), Human, default);
        childRelease.TrySetResult();
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);
        Assert.Equal(turns, ctx.Store.GetTurnsForSession(parent.Id).Count);
        Assert.Empty(ctx.Store.GetTurnsForSession(snapshot.Track.LeadSessionId!));
    }

    [Theory]
    [InlineData("human", false)]
    [InlineData("lead", false)]
    [InlineData("other-track", false)]
    [InlineData("parent-history", false)]
    [InlineData("parent-canceled-wait", false)]
    [InlineData("parent-turn-items", true)]
    [InlineData("parent-last-turn", true)]
    public async Task ChildTurnEndWakeIsDismissedOnlyWhenParentObservesTurn(string reader, bool dismisses)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var parent = (await ctx.Kernel.CreateSessionAsync(trackId, new(), "parent", Human, default)).Receipt.Session;
        var parentRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.TurnScript = (s, _, ct) => s.LaunchSpec.StateKey == parent.Id
            ? Hold(parentRelease.Task, ct) : Completed();
        var leadCaller = reader == "lead"
            ? await ctx.AuthorizeAsync(await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!))
            : null;
        await ctx.Kernel.SendSessionMessageAsync(parent.Id, new(Content: "parent", RequestKey: "parent"), Human, default);
        try
        {
            await WaitForPage(ctx, parent.Id, p => p.Activity?.Text == "started");
            var parentCaller = await ctx.AuthorizeAsync(ctx.RuntimeCaller(parent.Id));
            var child = (await ctx.Kernel.CreateSessionAsync(trackId, new(Prompt: "child", NotifyParent: "turn_end"),
                "child", parentCaller, default)).Receipt.Session;
            var completed = await WaitForPage(ctx, child.Id, p => p.LastTurn?.Status == "completed" && p.ActiveTurn is null);
            var turnId = completed.LastTurn!.Id;
            var turnItems = completed.Items.Where(item => item.TurnId == turnId).ToArray();
            async Task<TrackWake> ReadWakeAsync() => Assert.Single(await ctx.Store.TrackWakes.ListAsync(trackId, default),
                wake => wake.CoalesceKey == "turn:" + turnId && wake.TargetSessionId == parent.Id);

            Assert.Equal(TrackWakeStates.Pending, (await ReadWakeAsync()).State);
            if (reader == "parent-canceled-wait")
            {
                var childRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                ctx.AgentRuntime.TurnScript = (_, _, ct) => Hold(childRelease.Task, ct);
                try
                {
                    await ctx.Kernel.SendSessionMessageAsync(child.Id, new(Content: "continue", RequestKey: "continue"), Human, default);
                    await WaitForPage(ctx, child.Id, p => p.Activity?.Text == "started");
                    var actor = ctx.Kernel.Actors.GetOrActivate(trackId);
                    using var cancellation = new CancellationTokenSource();
                    var read = actor.GetSessionItemsAsync(child.Id, new(WaitMs: 10_000), parentCaller, cancellation.Token);
                    await actor.EnqueueAsync(_ => Task.CompletedTask);
                    Assert.False(read.IsCompleted);
                    cancellation.Cancel();
                    await Assert.ThrowsAnyAsync<OperationCanceledException>(() => read);
                    Assert.Equal(TrackWakeStates.Pending, (await ReadWakeAsync()).State);
                }
                finally
                {
                    childRelease.TrySetResult();
                }
                return;
            }

            var caller = reader switch
            {
                "human" => Human,
                "lead" => leadCaller!,
                "other-track" => await ctx.AuthorizeAsync(await ctx.OpenMcpCallerAsync(
                    (await ctx.CreateDefaultTrackAsync()).TrackSnap.Track.LeadSessionId!)),
                _ => parentCaller
            };
            var query = reader switch
            {
                "parent-history" => new SessionReadQuery(BeforeId: turnItems.Min(item => item.Id)),
                "parent-turn-items" => new SessionReadQuery(BeforeId: turnItems.Max(item => item.Id) + 1),
                "parent-last-turn" => new SessionReadQuery(AfterId: turnItems.Max(item => item.Id)),
                _ => new SessionReadQuery()
            };
            var page = await ctx.Kernel.GetSessionItemsAsync(child.Id, query, caller: caller, default);
            Assert.Equal(turnId, page.LastTurn?.Id);
            Assert.Equal(reader is not ("parent-history" or "parent-last-turn"), page.Items.Any(item => item.TurnId == turnId));
            var wake = await ReadWakeAsync();
            Assert.Equal(dismisses ? TrackWakeStates.Dropped : TrackWakeStates.Pending, wake.State);
            Assert.Equal(dismisses ? TrackWakeReasons.ObservedByParent : null, wake.Reason);
        }
        finally
        {
            parentRelease.TrySetResult();
        }

        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(dismisses ? 1 : 2, ctx.Store.GetTurnsForSession(parent.Id).Count);
    }

    [Theory]
    [InlineData("approve")]
    [InlineData("deny")]
    public async Task ApprovalDeliveryAbortsWhenCallerStopsDuringAudit(string option)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var parent = snapshot.Sessions.Single();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.TurnScript = (s, _, ct) => s.LaunchSpec.StateKey == parent.Id
            ? Hold(release.Task, ct) : Approval(release.Task, ct);
        await ctx.Kernel.SendSessionMessageAsync(parent.Id, new(Content: "parent", RequestKey: "parent"), Human, default);
        var parentPage = await WaitForPage(ctx, parent.Id, p => p.ActiveTurn is not null);
        var caller = await ctx.AuthorizeAsync(ctx.RuntimeCaller(parent.Id));
        var child = (await ctx.Kernel.CreateSessionAsync(snapshot.Track.Id, new(Prompt: "child"), "child", caller, default)).Receipt.Session;
        var childPage = await WaitForPage(ctx, child.Id, p => p.PendingInteractions?.Count == 1);
        var approval = Assert.Single(childPage.PendingInteractions!);
        Assert.True(approval.CanRespond);
        Assert.Equal("approval", approval.Kind);
        Assert.Equal(["approve", "deny"], approval.Options!.Select(o => o.Id));
        var self = caller with { SessionId = child.Id, IsLead = false };
        Assert.False(Assert.Single((await ctx.Kernel.GetSessionItemsAsync(child.Id, new SessionReadQuery(), self, default))
            .PendingInteractions!).CanRespond);
        ctx.Store.BeforeEventAppend = async evt =>
        {
            if (evt.Kind != KernelEventKinds.ApprovalDecided) return;
            await ctx.Kernel.ControlSessionAsync(parent.Id, new("stop", TurnId: parentPage.ActiveTurn!.Id), Human, default);
        };
        var failure = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.RespondInteractionAsync(child.Id,
            approval.Id, new(approval.ExecutionId, option), caller, default));
        Assert.Equal(KernelErrorCode.Conflict, failure.Code);
        Assert.Single((await ctx.Kernel.GetSessionItemsAsync(child.Id, new(), new InteropPrincipal.Human(), default)).PendingInteractions!);
        Assert.Empty(ctx.AgentRuntime.OpenedSessions.Single(s => s.LaunchSpec.StateKey == child.Id).Approvals);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        while (!ctx.Store.PersistedEvents.Any(e => e.Kind == KernelEventKinds.ApprovalDelivery))
            await Task.Delay(5, deadline.Token);
        var audit = Assert.Single(ctx.Store.PersistedEvents, e => e.Kind == KernelEventKinds.ApprovalDelivery);
        Assert.Contains("aborted", audit.Payload.ToString());
        ctx.Store.BeforeEventAppend = null;
        await ctx.Kernel.RespondInteractionAsync(child.Id, approval.Id, new(approval.ExecutionId, option), Human, default);
        Assert.Empty((await ctx.Kernel.GetSessionItemsAsync(child.Id, new(), new InteropPrincipal.Human(), default)).PendingInteractions!);
        release.TrySetResult();
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);
    }

    [Fact]
    public async Task FormerLeadCannotRespondToAnotherSessionsApprovalAfterAudit()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var lead = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var caller = await ctx.AuthorizeAsync(lead);
        var successor = (await ctx.Kernel.CreateSessionAsync(trackId, new(), "successor", Human, default)).Receipt.Session;
        var target = (await ctx.Kernel.CreateSessionAsync(trackId, new(), "independent-target", Human, default)).Receipt.Session;
        Assert.Null(target.ParentSessionId);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.AgentRuntime.TurnScript = (provider, _, ct) => provider.LaunchSpec.StateKey == target.Id
            ? Approval(release.Task, ct) : Completed();
        await ctx.Kernel.SendSessionMessageAsync(target.Id, new("request approval", "approval"), Human, default);
        try
        {
            var page = await WaitForPage(ctx, target.Id, page => page.PendingInteractions?.Count == 1);
            var approval = Assert.Single(page.PendingInteractions!);
            ctx.Store.BeforeEventAppend = async evt =>
            {
                if (evt.Kind == KernelEventKinds.ApprovalDecided)
                    await ctx.Kernel.PatchTrackAsync(trackId, new(LeadSessionId: successor.Id));
            };

            var rejected = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.RespondInteractionAsync(
                target.Id, approval.Id, new(approval.ExecutionId, "approve"), caller, default));
            Assert.Equal(KernelErrorCode.Forbidden, rejected.Code);
            Assert.Equal(lead.RuntimeBindingId, ctx.RuntimeCaller(lead.SessionId).RuntimeBindingId);
            Assert.Single((await ctx.Kernel.GetSessionItemsAsync(target.Id, new(), Human, default)).PendingInteractions!);
            var provider = Assert.Single(ctx.AgentRuntime.OpenedSessions, session => session.LaunchSpec.StateKey == target.Id);
            Assert.Empty(provider.Approvals);

            ctx.Store.BeforeEventAppend = null;
            await ctx.Kernel.RespondInteractionAsync(target.Id, approval.Id, new(approval.ExecutionId, "approve"), Human, default);
            Assert.Single(provider.Approvals);
        }
        finally { release.TrySetResult(); }
        await ctx.Kernel.WaitForTrackIdleAsync(trackId);
    }

    private static async IAsyncEnumerable<UnifiedAgentEvent> Approval(Task release,
        [EnumeratorCancellation] CancellationToken ct)
    {
        yield return new UnifiedAgentEvent.ApprovalRequested("approval", "shell", TestJson.Parse("{}"));
        await release.WaitAsync(ct);
        yield return new UnifiedAgentEvent.TurnCompleted(null);
    }

    [Fact]
    public async Task TaskOwnedSessionSupportsIdleContextUsageAndCompactionParity()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        ctx.AgentRuntime.OnOpenedSession = s => s.SupportsNativeCompact = true;
        var created = await FlowFixture.StartWorkerAsync(ctx.Kernel, trackId, FlowFixture.Worker("parity", "Analyze"));
        await ctx.Kernel.WaitForTrackIdleAsync(trackId);
        var sessionId = created.Session.Id;
        var agent = Assert.Single(ctx.AgentRuntime.OpenedSessions, s => s.LaunchSpec.StateKey == sessionId);

        agent.EmitIdleContextUsage(new IdleContextUsage(
            new TokenUsage(42_000, 0, 0, 100_000),
            ContextUsageRevision: 0,
            NativeThreadId: agent.NativeThreadId,
            CompletedPromptId: 1));
        var withUsage = await WaitForPage(ctx, sessionId, p => p.Session.ContextUsage?.UsedTokens == 42_000);
        Assert.Equal(100_000, withUsage.Session.ContextUsage!.WindowTokens);

        var compacted = await ctx.Kernel.ControlSessionAsync(sessionId, new("compact"), Human, default);
        Assert.Equal(1, agent.CompactCalls);
        Assert.Equal("idle", compacted.Status);
    }

}

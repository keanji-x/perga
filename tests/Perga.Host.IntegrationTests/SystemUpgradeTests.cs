using System.Net;
using System.Net.Http.Json;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Dapper;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Host.Configuration;
using Perga.Host.IntegrationTests.Fixtures;
using Perga.Host.Serialization;
using Perga.Host.SystemUpgrade;
using Perga.Kernel;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.Storage.Sqlite;

namespace Perga.Host.IntegrationTests;

public sealed class SystemUpgradeTests
{
    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(15);

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task DrainAllowsAcpPermissionPersistenceWithoutDiscovery(bool createTrack)
    {
        await using var host = new PergaHostTestCluster();
        var (track, lead) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        await kernel.UpdateSessionAsync(lead, new(Provider: "acp:antigravity"), new InteropPrincipal.Human(), default);
        var areaId = (await kernel.ListTracksAsync()).Single(t => t.Id == track).AreaId;
        var probes = host.AgentRuntime.ProbeCount;
        kernel.DispatchAdmission.SetDraining(true);
        if (createTrack)
        {
            var created = await kernel.CreateTrackAsync(new(areaId, Cwd: host.DataDir, Provider: "acp:antigravity", PermissionMode: "act")).WaitAsync(Deadline);
            Assert.Equal("act", Assert.Single((await kernel.ListSessionsAsync(created.Track.Id, new(IncludeArchived: true), new InteropPrincipal.Human(), default)).Select(summary => summary.Session).ToArray()).PermissionMode);
        }
        else
            Assert.Equal("act", (await kernel.UpdateSessionAsync(lead, new(PermissionMode: new("act")), new InteropPrincipal.Human(), default).WaitAsync(Deadline)).PermissionMode);
        Assert.Equal(probes, host.AgentRuntime.ProbeCount);
        Assert.Equal(0, kernel.DispatchAdmission.ActiveDispatches);
        Assert.Empty(host.AgentRuntime.OpenedSessions);
        kernel.DispatchAdmission.SetDraining(false);
    }

    [Fact]
    public async Task IdleModelChangeDuringDrainDefersProviderRecreation()
    {
        await using var host = new PergaHostTestCluster();
        var (track, lead) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        await kernel.SendSessionMessageAsync(lead, new(Content: "prime cache", RequestKey: "model-cache"), new InteropPrincipal.Human(), default);
        await kernel.WaitForTrackIdleAsync(track).WaitAsync(Deadline);
        var opened = host.AgentRuntime.OpenedSessions.Count;
        Assert.True(opened > 0);
        kernel.DispatchAdmission.SetDraining(true);
        var updated = await kernel.UpdateSessionAsync(lead, new(Model: new("new-model"), ReasoningEffort: new("high")), new InteropPrincipal.Human(), default).WaitAsync(Deadline);
        Assert.Equal("new-model", updated.Model);
        Assert.Equal(0, kernel.DispatchAdmission.ActiveDispatches);
        Assert.Equal(opened, host.AgentRuntime.OpenedSessions.Count);
        kernel.DispatchAdmission.SetDraining(false);
        await kernel.SendSessionMessageAsync(lead, new(Content: "reuse cache", RequestKey: "model-reuse"), new InteropPrincipal.Human(), default);
        await kernel.WaitForTrackIdleAsync(track).WaitAsync(Deadline);
        Assert.Equal(opened + 1, host.AgentRuntime.OpenedSessions.Count);
        Assert.Equal("new-model", host.AgentRuntime.OpenedSessions.Last().Spec.Model);
    }

    [Fact]
    public async Task ReceiptImportReturnsBeforeProviderSettlesWithInlineWakesConfigured()
    {
        var source = new MutableReceipt();
        await using var host = new PergaHostTestCluster(configureExtraServices: services =>
            services.AddSingleton<ISystemUpgradeReceiptSource>(source));
        var (track, _) = await host.CreateTrackAsync();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        host.AgentRuntime.SetTurnHandler(Wait);
        async IAsyncEnumerable<UnifiedAgentEvent> Wait(HarnessLaunchSpec spec, TurnInput input, [EnumeratorCancellation] CancellationToken ct)
        {
            started.TrySetResult();
            await release.Task.WaitAsync(ct);
            yield return new UnifiedAgentEvent.TurnCompleted(null);
        }
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        source.Value = new("nonblocking-receipt", "old", "new", "succeeded", null, null, track, 1234, []);
        var importing = kernel.UpgradeReceipts.ImportAsync(default);
        try
        {
            await started.Task.WaitAsync(Deadline);
            await importing.WaitAsync(TimeSpan.FromSeconds(1));
            Assert.Equal(1, kernel.DispatchAdmission.ActiveDispatches);
        }
        finally
        {
            release.TrySetResult();
            await importing.WaitAsync(Deadline);
            await kernel.WaitForTrackIdleAsync(track).WaitAsync(Deadline);
        }
        Assert.Single(host.AgentRuntime.ExecutedTurns);
    }

    [Fact]
    public async Task ReceiptImportRepairsAcknowledgementAfterWakeDeliveryCommitted()
    {
        var source = new MutableReceipt();
        await using var host = new PergaHostTestCluster(configureExtraServices: services =>
            services.AddSingleton<ISystemUpgradeReceiptSource>(source));
        var (track, lead) = await host.CreateTrackAsync();
        var store = host.Services.GetRequiredService<ITrackStore>();
        var upgrades = host.Services.GetRequiredService<ISystemUpgradeStore>();
        var receipt = new SystemUpgradeReceipt("projection-receipt", "old", "new", "succeeded", null, null, track, 1234, []);
        await upgrades.ConsumeUpgradeReceiptAsync(receipt, default);
        var batch = await store.TrackWakes.ClaimBatchAsync(track, lead, 32, default);
        await store.TrackWakes.MarkDoneAsync(batch, "delivered", "delivered-turn", default);
        await host.Services.GetRequiredService<IPergaKernel>().UpgradeReceipts.ImportAsync(default);
        await using var db = Open(host.DataDir);
        Assert.Equal("notified", await db.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts WHERE job_id='projection-receipt';"));
        Assert.Equal(0, await db.ExecuteScalarAsync<int>("SELECT wake_pending FROM mails WHERE id='system-upgrade:projection-receipt';"));
        Assert.Empty(host.AgentRuntime.ExecutedTurns);
    }

    [Fact]
    public async Task ReceiptWakeRetriesAfterStreamFailsBeforeAcknowledgement()
    {
        var source = new MutableReceipt();
        await using var host = new PergaHostTestCluster(configureExtraServices: services =>
            services.AddSingleton<ISystemUpgradeReceiptSource>(source));
        var (track, _) = await host.CreateTrackAsync();
        var calls = 0;
        host.AgentRuntime.SetTurnHandler(FailFirst);
        async IAsyncEnumerable<UnifiedAgentEvent> FailFirst(HarnessLaunchSpec spec, TurnInput input, [EnumeratorCancellation] CancellationToken ct)
        {
            await Task.Yield();
            if (Interlocked.Increment(ref calls) == 1) throw new IOException("before first acknowledgement");
            yield return new UnifiedAgentEvent.TurnCompleted(new TokenUsage(1, 1, 0, 100000));
        }
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        source.Value = new("retry-receipt", "old", "new", "succeeded", null, null, track, 1795080000.125, []);
        await kernel.UpgradeReceipts.ImportAsync(default);
        await using var db = Open(host.DataDir);
        await Until(async () => (await db.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts WHERE job_id = 'retry-receipt';"))?.StartsWith("delivery_failed:", StringComparison.Ordinal) == true);
        Assert.Equal(1, await db.ExecuteScalarAsync<int>("SELECT wake_pending FROM mails WHERE id = 'system-upgrade:retry-receipt';"));
        await Until(async () =>
        {
            await kernel.UpgradeReceipts.ImportAsync(default);
            return await db.ExecuteScalarAsync<int>("SELECT wake_pending FROM mails WHERE id = 'system-upgrade:retry-receipt';") == 0;
        });
        await kernel.WaitForTrackIdleAsync(track).WaitAsync(Deadline);
        Assert.Equal(2, Volatile.Read(ref calls));
        Assert.Single(await kernel.ListMailsAsync(track));
    }

    [Fact]
    public async Task ReceiptStaysNotifiedWhenTurnFailsAfterDelivery()
    {
        var source = new MutableReceipt();
        await using var host = new PergaHostTestCluster(configureExtraServices: services =>
            services.AddSingleton<ISystemUpgradeReceiptSource>(source));
        var (track, _) = await host.CreateTrackAsync();
        var calls = 0;
        host.AgentRuntime.SetTurnHandler(FailAfterDelivery);
        async IAsyncEnumerable<UnifiedAgentEvent> FailAfterDelivery(HarnessLaunchSpec spec, TurnInput input, [EnumeratorCancellation] CancellationToken ct)
        {
            Interlocked.Increment(ref calls);
            yield return new UnifiedAgentEvent.TextDelta("delivered");
            await Task.Yield();
            throw new IOException("after acknowledgement");
        }
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        source.Value = new("delivered-then-failed", "old", "new", "succeeded", null, null, track, 1234, []);
        await kernel.UpgradeReceipts.ImportAsync(default);
        await kernel.WaitForTrackIdleAsync(track).WaitAsync(Deadline);
        await using var db = Open(host.DataDir);
        Assert.Equal("done", await db.ExecuteScalarAsync<string>("SELECT state FROM track_wakes WHERE coalesce_key = 'mail:system-upgrade:delivered-then-failed';"));
        Assert.Equal("notified", await db.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts WHERE job_id = 'delivered-then-failed';"));
        // A later import must neither redeliver the wake nor regress the projection.
        await kernel.UpgradeReceipts.ImportAsync(default);
        await kernel.WaitForTrackIdleAsync(track).WaitAsync(Deadline);
        Assert.Equal("notified", await db.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts WHERE job_id = 'delivered-then-failed';"));
        Assert.Equal(0, await db.ExecuteScalarAsync<int>("SELECT wake_pending FROM mails WHERE id = 'system-upgrade:delivered-then-failed';"));
        Assert.Equal(1, Volatile.Read(ref calls));
    }

    [Fact]
    public async Task ClosingTrackAfterNotificationKeepsReceiptNotified()
    {
        await using var host = new PergaHostTestCluster(configureExtraServices: services =>
        {
            services.AddSingleton<ISystemUpgradeReceiptSource>(new MutableReceipt());
            // This test drives imports explicitly; the timer must not retry seeded receipts.
            services.Remove(services.Single(d => d.ImplementationType == typeof(UpgradeReceiptHostedService)));
        });
        var (track, lead) = await host.CreateTrackAsync();
        var store = host.Services.GetRequiredService<ITrackStore>();
        var upgrades = host.Services.GetRequiredService<ISystemUpgradeStore>();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        await upgrades.ConsumeUpgradeReceiptAsync(new("notified-before-close", "old", "new", "succeeded", null, null, track, 1234, []), default);
        var batch = await store.TrackWakes.ClaimBatchAsync(track, lead, 32, default);
        await store.TrackWakes.MarkDoneAsync(batch, "delivered", "delivered-turn", default);
        await upgrades.AcknowledgeUpgradeNotificationAsync("system-upgrade:notified-before-close", default);
        // A receipt that was never delivered still becomes unavailable once its track closes.
        await upgrades.ConsumeUpgradeReceiptAsync(new("queued-before-close", "old", "new", "succeeded", null, null, track, 1235, []), default);
        await using var db = Open(host.DataDir);
        Assert.Equal("notified", await db.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts WHERE job_id = 'notified-before-close';"));
        Assert.Equal("queued", await db.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts WHERE job_id = 'queued-before-close';"));

        await kernel.CloseTrackAsync(track, lead).WaitAsync(Deadline);
        await kernel.UpgradeReceipts.ImportAsync(default);

        Assert.Equal("notified", await db.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts WHERE job_id = 'notified-before-close';"));
        Assert.Equal("target_unavailable", await db.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts WHERE job_id = 'queued-before-close';"));
        Assert.Equal(0, await db.ExecuteScalarAsync<int>("SELECT SUM(wake_pending) FROM mails;"));
    }

    [Fact]
    public async Task DeletingTrackMarksUndeliveredReceiptsUnavailableAndKeepsNotified()
    {
        await using var host = new PergaHostTestCluster(configureExtraServices: services =>
        {
            services.AddSingleton<ISystemUpgradeReceiptSource>(new MutableReceipt());
            // This test drives imports explicitly; the timer must not retry seeded receipts.
            services.Remove(services.Single(d => d.ImplementationType == typeof(UpgradeReceiptHostedService)));
        });
        var (track, lead) = await host.CreateTrackAsync();
        var store = host.Services.GetRequiredService<ITrackStore>();
        var upgrades = host.Services.GetRequiredService<ISystemUpgradeStore>();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        await upgrades.ConsumeUpgradeReceiptAsync(new("notified-before-delete", "old", "new", "succeeded", null, null, track, 1234, []), default);
        var batch = await store.TrackWakes.ClaimBatchAsync(track, lead, 32, default);
        await store.TrackWakes.MarkDoneAsync(batch, "delivered", "delivered-turn", default);
        await upgrades.AcknowledgeUpgradeNotificationAsync("system-upgrade:notified-before-delete", default);
        await upgrades.ConsumeUpgradeReceiptAsync(new("queued-before-delete", "old", "new", "succeeded", null, null, track, 1235, []), default);
        await upgrades.ConsumeUpgradeReceiptAsync(new("failed-before-delete", "old", "new", "succeeded", null, null, track, 1236, []), default);
        await upgrades.MarkUpgradeNotificationFailedAsync("system-upgrade:failed-before-delete", "stream broke", default);
        await using var db = Open(host.DataDir);
        Assert.Equal("notified", await db.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts WHERE job_id = 'notified-before-delete';"));
        Assert.Equal("queued", await db.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts WHERE job_id = 'queued-before-delete';"));
        Assert.StartsWith("delivery_failed:", await db.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts WHERE job_id = 'failed-before-delete';"));

        await kernel.DeleteTrackAsync(track).WaitAsync(Deadline);
        // Track deletion cascades away the notification mails and wakes.
        Assert.Equal(0, await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM mails WHERE id LIKE 'system-upgrade:%';"));
        Assert.Equal(0, await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM track_wakes WHERE coalesce_key LIKE 'mail:system-upgrade:%';"));
        await kernel.UpgradeReceipts.ImportAsync(default);

        Assert.Equal("notified", await db.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts WHERE job_id = 'notified-before-delete';"));
        Assert.Equal("target_unavailable", await db.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts WHERE job_id = 'queued-before-delete';"));
        Assert.Equal("target_unavailable", await db.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts WHERE job_id = 'failed-before-delete';"));
        Assert.Empty(host.AgentRuntime.ExecutedTurns);
    }

    [Fact]
    public async Task InfoDrainAndResumePreserveAcceptedMessages()
    {
        await using var host = new PergaHostTestCluster();
        var (track, lead) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        using var sub = kernel.EventBus.Subscribe();
        using var infoResponse = await host.AuthenticatedClient.GetAsync("/api/v1/system/info");
        Assert.Equal("no-store", infoResponse.Headers.CacheControl!.ToString());
        var info = (await infoResponse.Content.ReadFromJsonAsync<SystemInfoDto>(PergaJsonDefaults.ApiOptions))!;
        Assert.Equal(SqliteMigrator.CurrentSchemaVersion, info.SchemaVersion);
        Assert.False(info.Draining);
        using var draining = await host.ManagementClient.PostAsJsonAsync("/api/v1/system/drain", new { draining = true });
        Assert.Equal(HttpStatusCode.Accepted, draining.StatusCode);
        var accepted = await kernel.SendSessionMessageAsync(lead, new(Content: "during drain", RequestKey: "drain-input"), new InteropPrincipal.Human(), default);
        Assert.Equal("accepted", accepted.Delivery);
        Assert.Empty(host.AgentRuntime.OpenedSessions);
        Assert.Equal(0, (await Info(host)).ActiveDispatches);
        Assert.True((await Info(host)).Draining);
        using var resumed = await host.ManagementClient.PostAsJsonAsync("/api/v1/system/drain", new { draining = false });
        Assert.Equal(HttpStatusCode.Accepted, resumed.StatusCode);
        await kernel.WaitForTrackIdleAsync(track).WaitAsync(Deadline);
        Assert.Single(host.AgentRuntime.ExecutedTurns);
        Assert.Equal(0, (await Info(host)).ActiveDispatches);
        Assert.True(sub.Reader.TryRead(out var evt));
        Assert.Equal("system.upgrade_status", evt.Kind);
        Assert.True(evt.Payload.GetProperty("draining").GetBoolean());
        using var missing = await host.ManagementClient.PostAsJsonAsync("/api/v1/system/drain", new { });
        Assert.Equal(HttpStatusCode.BadRequest, missing.StatusCode);
    }

    [Fact]
    public async Task DrainReturnsWhileProviderTurnIsBusyAndCountsUntilItSettles()
    {
        await using var host = new PergaHostTestCluster();
        var (track, lead) = await host.CreateTrackAsync();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        host.AgentRuntime.SetTurnHandler(Wait);
        async IAsyncEnumerable<UnifiedAgentEvent> Wait(HarnessLaunchSpec spec, TurnInput input, [EnumeratorCancellation] CancellationToken ct)
        {
            started.TrySetResult();
            yield return new UnifiedAgentEvent.TextDelta("working");
            await finish.Task.WaitAsync(ct);
            yield return new UnifiedAgentEvent.TurnCompleted(new TokenUsage(1, 1, 0, 100000));
        }
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        await kernel.SendSessionMessageAsync(lead, new(Content: "work", RequestKey: "busy"), new InteropPrincipal.Human(), default);
        await started.Task.WaitAsync(Deadline);
        using var response = await host.ManagementClient.PostAsJsonAsync("/api/v1/system/drain", new { draining = true }).WaitAsync(Deadline);
        Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
        Assert.Equal(1, (await Info(host)).ActiveDispatches);
        finish.SetResult();
        await kernel.WaitForTrackIdleAsync(track).WaitAsync(Deadline);
        Assert.Equal(0, (await Info(host)).ActiveDispatches);
        Assert.True((await Info(host)).Draining);
    }

    [Fact]
    public async Task AcceptedDuringDrainSurvivesRestart()
    {
        var directory = Directory.CreateTempSubdirectory("perga-drain-restart-");
        try
        {
            string track, lead;
            await using (var host = new PergaHostTestCluster(directory.FullName))
            {
                (track, lead) = await host.CreateTrackAsync();
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                kernel.DispatchAdmission.SetDraining(true);
                await kernel.SendSessionMessageAsync(lead, new(Content: "durable", RequestKey: "restart-drain"), new InteropPrincipal.Human(), default);
                Assert.Empty(host.AgentRuntime.ExecutedTurns);
            }
            await using var restarted = new PergaHostTestCluster(directory.FullName);
            await restarted.Services.GetRequiredService<IPergaKernel>().WaitForTrackIdleAsync(track).WaitAsync(Deadline);
            Assert.False((await Info(restarted)).Draining);
            Assert.Single(restarted.AgentRuntime.ExecutedTurns);
        }
        finally { directory.Delete(true); }
    }

    [Fact]
    public async Task ManagementWritesDenyCrossOriginAndUntrustedHost()
    {
        await using var host = new PergaHostTestCluster();
        using var csrf = new HttpRequestMessage(HttpMethod.Post, "/api/v1/system/drain") { Content = JsonContent.Create(new { draining = true }) };
        csrf.Headers.Add("Origin", "https://attacker.example");
        using var denied = await host.ManagementClient.SendAsync(csrf);
        Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
        using var noToken = new HttpRequestMessage(HttpMethod.Post, "/api/v1/system/drain") { Content = JsonContent.Create(new { draining = true }) };
        noToken.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", "wrong");
        using var noTokenResponse = await host.AuthenticatedClient.SendAsync(noToken);
        Assert.Equal(HttpStatusCode.Forbidden, noTokenResponse.StatusCode);
        using var remote = await host.ManagementClient.PostAsJsonAsync("http://untrusted.example/api/v1/system/drain", new { draining = true });
        Assert.Equal(HttpStatusCode.Forbidden, remote.StatusCode);
        Assert.False((await Info(host)).Draining);
    }

    [Theory]
    [InlineData("check")]
    [InlineData("apply")]
    public async Task ReleaseUpdatesRequireUserSessionAndSameOrigin(string action)
    {
        var github = new ReleaseClient();
        await using var host = new PergaHostTestCluster(configureExtraServices: services => services.AddSingleton<IGitHubReleaseClient>(github));

        using var anonymous = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/system/updates/{action}");
        anonymous.Headers.Add("Origin", "http://localhost");
        if (action == "apply") anonymous.Content = JsonContent.Create(new { tag = "v1.2.0" });
        using var unauthenticated = await host.Client.SendAsync(anonymous);
        Assert.Equal(HttpStatusCode.Unauthorized, unauthenticated.StatusCode);

        using var csrf = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/system/updates/{action}");
        csrf.Headers.Add("Origin", "https://attacker.example");
        if (action == "apply") csrf.Content = JsonContent.Create(new { tag = "v1.2.0" });
        using var denied = await host.AuthenticatedClient.SendAsync(csrf);
        Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
        Assert.Empty(github.Lookups);
        Assert.Empty(github.Downloads);
    }

    [Theory]
    [InlineData("web", 33, false, false, true)]
    [InlineData("host", 33, true, false, true)]
    [InlineData("termBridge", 33, true, true, true)]
    [InlineData(null, 34, true, false, true)]
    [InlineData(null, 32, true, false, false)]
    public async Task ManualReleaseCheckReportsManifestImpact(string? changed, int schemaVersion, bool restartHost,
        bool restartTermBridge, bool canApply)
    {
        if (!OperatingSystem.IsLinux() || RuntimeInformation.ProcessArchitecture != Architecture.X64) return;
        var github = new ReleaseClient { Manifest = ReleaseManifest("v1.2.0", schemaVersion, changed) };
        var root = CreateManagedRelease();
        try
        {
            await using var host = ReleaseHost(github, root);
            Assert.Empty(github.Lookups);
            using var response = await host.AuthenticatedClient.PostAsync("/api/v1/system/updates/check", null);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            var check = Assert.IsType<SystemReleaseCheckResponse>(await response.Content.ReadFromJsonAsync<SystemReleaseCheckResponse>());
            Assert.Equal("v1.1.0", check.CurrentReleaseId);
            Assert.Equal(ReleaseClient.Repository, check.Repository);
            Assert.Equal("v1.2.0", check.LatestTag);
            Assert.True(check.UpdateAvailable);
            Assert.Equal(canApply, check.CanApply);
            if (!canApply) Assert.Contains("older database schema", check.CannotApplyReason);
            Assert.Equal<string>(changed is null ? [] : [changed], check.ChangedComponents!);
            Assert.Equal(restartHost, check.RestartHost);
            Assert.Equal(restartTermBridge, check.RestartTermBridge);
            Assert.Equal((ReleaseClient.Repository, null), Assert.Single(github.Lookups));
            Assert.Equal(ReleaseClient.AssetUrl(check.LatestTag, ReleaseClient.ManifestName), Assert.Single(github.Downloads));
        }
        finally { root.Delete(true); }
    }

    [Fact]
    public async Task ReleaseCheckAndApplyDegradeGracefullyWhenManifestPreviewFailsOrTimesOut()
    {
        if (!OperatingSystem.IsLinux() || RuntimeInformation.ProcessArchitecture != Architecture.X64) return;
        const string tag = "v1.2.0";
        var digest = new string('a', 64);
        var github = new ReleaseClient
        {
            LatestTag = tag,
            Checksum = $"{digest}  {ReleaseClient.ArchiveName}\n",
            ManifestException = KernelException.Conflict("GitHub release request timed out."),
        };
        var runner = new RecordingRunner();
        var root = CreateManagedRelease();
        try
        {
            await using var host = ReleaseHost(github, root, runner);
            using var response = await host.AuthenticatedClient.PostAsync("/api/v1/system/updates/check", null);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            var check = Assert.IsType<SystemReleaseCheckResponse>(await response.Content.ReadFromJsonAsync<SystemReleaseCheckResponse>());
            Assert.True(check.UpdateAvailable);
            Assert.True(check.CanApply);
            Assert.Null(check.CannotApplyReason);
            Assert.Null(check.ChangedComponents);
            Assert.Null(check.RestartHost);
            Assert.Null(check.RestartTermBridge);

            using var unconfirmed = await host.AuthenticatedClient.PostAsJsonAsync("/api/v1/system/updates/apply", new { tag });
            Assert.Equal(HttpStatusCode.Conflict, unconfirmed.StatusCode);
            Assert.Contains("terminal bridge restart", await unconfirmed.Content.ReadAsStringAsync());

            using var confirmed = await host.AuthenticatedClient.PostAsJsonAsync("/api/v1/system/updates/apply", new { tag, restartTermBridge = true });
            Assert.Equal(HttpStatusCode.Accepted, confirmed.StatusCode);
            Assert.Single(runner.Commands);
        }
        finally { root.Delete(true); }
    }

    [Fact]
    public async Task ReleaseCheckCancelsStalledManifestPreviewAtDeadlineAndDegrades()
    {
        if (!OperatingSystem.IsLinux() || RuntimeInformation.ProcessArchitecture != Architecture.X64) return;
        var time = new ControllableTimeProvider();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var github = new ReleaseClient
        {
            ManifestDownload = async ct =>
            {
                started.TrySetResult();
                await Task.Delay(Timeout.InfiniteTimeSpan, ct);
                return [];
            },
        };
        var root = CreateManagedRelease();
        try
        {
            await using var host = ReleaseHost(github, root, timeProvider: time);
            var updater = host.Services.GetRequiredService<SystemReleaseUpdater>();
            var checkTask = updater.CheckAsync(CancellationToken.None);
            await started.Task.WaitAsync(Deadline);
            Assert.False(checkTask.IsCompleted);
            Assert.Equal(TimeSpan.FromSeconds(5), time.LastDueTime);

            time.FireAllTimers();
            var check = await checkTask.WaitAsync(Deadline);
            Assert.True(check.UpdateAvailable);
            Assert.True(check.CanApply);
            Assert.Null(check.CannotApplyReason);
            Assert.Null(check.ChangedComponents);
            Assert.Null(check.RestartHost);
            Assert.Null(check.RestartTermBridge);
        }
        finally { root.Delete(true); }
    }

    [Fact]
    public async Task ReleaseCheckAndApplyPropagateCallerCancellationDuringManifestPreview()
    {
        if (!OperatingSystem.IsLinux() || RuntimeInformation.ProcessArchitecture != Architecture.X64) return;
        const string tag = "v1.2.0";
        var digest = new string('a', 64);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var github = new ReleaseClient
        {
            LatestTag = tag,
            Checksum = $"{digest}  {ReleaseClient.ArchiveName}\n",
            ManifestDownload = async ct =>
            {
                started.TrySetResult();
                await Task.Delay(Timeout.InfiniteTimeSpan, ct);
                return [];
            },
        };
        var runner = new RecordingRunner();
        var root = CreateManagedRelease();
        try
        {
            await using var host = ReleaseHost(github, root, runner, timeProvider: new ControllableTimeProvider());
            var updater = host.Services.GetRequiredService<SystemReleaseUpdater>();

            using (var checkCts = new CancellationTokenSource())
            {
                var checkTask = updater.CheckAsync(checkCts.Token);
                await started.Task.WaitAsync(Deadline);
                checkCts.Cancel();
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() => checkTask.WaitAsync(Deadline));
            }

            started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            using (var applyCts = new CancellationTokenSource())
            {
                var applyTask = updater.ApplyAsync(new(tag, RestartTermBridge: true), applyCts.Token);
                await started.Task.WaitAsync(Deadline);
                applyCts.Cancel();
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() => applyTask.WaitAsync(Deadline));
            }
            Assert.Empty(runner.Commands);
        }
        finally { root.Delete(true); }
    }

    [Fact]
    public async Task SystemInfoReportsActiveUpgradeProgressAndIgnoresTerminalOrUnsafeStateFiles()
    {
        var root = CreateManagedRelease();
        try
        {
            var runtime = Path.Combine(root.FullName, "runtime");
            Directory.CreateDirectory(runtime);
            var statePath = Path.Combine(runtime, "upgrade-state.json");
            await using var host = ReleaseHost(new ReleaseClient(), root);

            Assert.Null((await Info(host)).UpgradeProgress);

            await File.WriteAllTextAsync(statePath,
                """{"jobId":"job-42","phase":"queued","operation":"upgrade","priorState":{"phase":"failed"}}""");
            var queued = await host.AuthenticatedClient.GetFromJsonAsync<SystemInfoDto>("/api/v1/system/info");
            Assert.Equal(new SystemUpgradeProgress("job-42", "queued", null, null), queued!.UpgradeProgress);

            await File.WriteAllTextAsync(statePath,
                """{"jobId":"job-42","phase":"staging","newReleaseId":"v1.2.0","mode":"restart"}""");
            var staging = (await Info(host)).UpgradeProgress;
            Assert.Equal(new SystemUpgradeProgress("job-42", "staging", "v1.2.0", "restart"), staging);

            await File.WriteAllTextAsync(statePath,
                """{"jobId":"job-42","phase":"activating","newReleaseId":"../bad","mode":"reload"}""");
            var activating = (await Info(host)).UpgradeProgress;
            Assert.Equal(new SystemUpgradeProgress("job-42", "activating", null, "reload"), activating);

            await File.WriteAllTextAsync(statePath, """{"jobId":"job-42","phase":"restoring-database"}""");
            Assert.Equal("restoring-database", (await Info(host)).UpgradeProgress?.Phase);

            foreach (var terminal in new[] { "succeeded", "failed", "rolled-back", "recovery-required", "unknown" })
            {
                await File.WriteAllTextAsync(statePath,
                    $$"""{"jobId":"job-42","phase":"{{terminal}}","newReleaseId":"v1.2.0","mode":"restart"}""");
                Assert.Null((await Info(host)).UpgradeProgress);
            }

            await File.WriteAllTextAsync(statePath, "{not-json");
            Assert.Null((await Info(host)).UpgradeProgress);

            await File.WriteAllTextAsync(statePath, """{"jobId":"job-42","phase":"staging"}""" + new string(' ', 1024 * 1024));
            Assert.Null((await Info(host)).UpgradeProgress);

            await File.WriteAllTextAsync(statePath,
                """{"jobId":"../bad","phase":"staging","newReleaseId":"v1.2.0","mode":"restart"}""");
            Assert.Null((await Info(host)).UpgradeProgress);

            var target = Path.Combine(runtime, "real-state.json");
            await File.WriteAllTextAsync(target,
                """{"jobId":"job-42","phase":"staging","newReleaseId":"v1.2.0","mode":"restart"}""");
            File.Delete(statePath);
            File.CreateSymbolicLink(statePath, target);
            Assert.Null((await Info(host)).UpgradeProgress);
            File.Delete(statePath);
            Directory.CreateDirectory(statePath);
            Assert.Null((await Info(host)).UpgradeProgress);
        }
        finally { root.Delete(true); }
    }

    [Theory]
    [InlineData("host", true)]
    [InlineData("web", false)]
    public async Task ManagedOverlayReleaseUsesOnlyPrivatePipesAndConfirmsHostOwnedTerminals(string component, bool confirm)
    {
        if (!OperatingSystem.IsLinux() || RuntimeInformation.ProcessArchitecture != Architecture.X64) return;
        const string tag = "v1.2.0";
        var digest = new string('a', 64);
        var github = new ReleaseClient { Checksum = digest, Manifest = ReleaseManifest(tag, 33, component) };
        var root = CreateManagedRelease();
        var runner = new RecordingRunner();
        using var output = new StringWriter();
        using var channel = new OverlayReleaseChannel(true, new StringReader("{\"jobId\":\"outside\"}\n"), output);
        try
        {
            await using var host = ReleaseHost(github, root, runner, channel: channel);
            var client = host.AuthenticatedClient;
            using var check = await client.PostAsync("/api/v1/system/updates/check", null);
            Assert.Equal(confirm, (await check.Content.ReadFromJsonAsync<SystemReleaseCheckResponse>())!.RestartTermBridge);
            const string route = "/api/v1/system/updates/apply";
            if (confirm)
            {
                using var unconfirmed = await client.PostAsJsonAsync(route, new { tag });
                Assert.Equal(HttpStatusCode.Conflict, unconfirmed.StatusCode);
                Assert.Equal("precondition_failed", (await unconfirmed.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString());
                Assert.Empty(output.ToString());
            }
            using var accepted = await client.PostAsJsonAsync(route, new { tag, restartTermBridge = confirm });
            Assert.Equal(HttpStatusCode.Accepted, accepted.StatusCode);
            Assert.Equal(new SystemUpgradeHandoff("outside", "queued"), await accepted.Content.ReadFromJsonAsync<SystemUpgradeHandoff>());
            Assert.Equal(JsonSerializer.Serialize(new { tag, sha256 = digest, restartTermBridge = confirm }), output.ToString().Trim());
            Assert.Empty(runner.Commands);
        }
        finally { root.Delete(true); }
    }

    [Fact]
    public async Task LegacyOverlayLauncherDisablesUpdatesWithoutFallingBackToDirectLaunch()
    {
        if (!OperatingSystem.IsLinux() || RuntimeInformation.ProcessArchitecture != Architecture.X64) return;
        var root = CreateManagedRelease();
        var runner = new RecordingRunner();
        using var channel = new OverlayReleaseChannel(true);
        try
        {
            await using var host = ReleaseHost(new ReleaseClient(), root, runner, channel: channel);
            using var response = await host.AuthenticatedClient.PostAsync("/api/v1/system/updates/check", null);
            var check = await response.Content.ReadFromJsonAsync<SystemReleaseCheckResponse>();
            Assert.False(check!.CanApply);
            Assert.Contains("deployment tools", check.CannotApplyReason);
            using var apply = await host.AuthenticatedClient.PostAsJsonAsync("/api/v1/system/updates/apply", new { tag = check.LatestTag });
            Assert.Equal(HttpStatusCode.Conflict, apply.StatusCode);
            Assert.Empty(runner.Commands);
        }
        finally { root.Delete(true); }
    }

    [Fact]
    public async Task OverlaySubmissionDistinguishesCancelledAndUnconfirmedLaunches()
    {
        if (!OperatingSystem.IsLinux() || RuntimeInformation.ProcessArchitecture != Architecture.X64) return;
        var root = CreateManagedRelease();
        using var channel = new OverlayReleaseChannel(true, new StringReader(
            "{\"error\":\"launch_failed\"}\n{\"error\":\"launch_unconfirmed\"}\n"), new StringWriter());
        try
        {
            var github = new ReleaseClient { Checksum = new string('a', 64) };
            await using var host = ReleaseHost(github, root, channel: channel);
            var request = new { tag = "v1.2.0", restartTermBridge = true };
            const string route = "/api/v1/system/updates/apply";
            using var failed = await host.AuthenticatedClient.PostAsJsonAsync(route, request);
            Assert.Equal(HttpStatusCode.Conflict, failed.StatusCode);
            Assert.Contains("current version is still running", await failed.Content.ReadAsStringAsync());
            using var unknown = await host.AuthenticatedClient.PostAsJsonAsync(route, request);
            Assert.Equal(HttpStatusCode.ServiceUnavailable, unknown.StatusCode);
            Assert.Contains("upgrade_status_unknown", await unknown.Content.ReadAsStringAsync());
        }
        finally { root.Delete(true); }
    }

    [Fact]
    public async Task LostLauncherReplyCannotBeReused()
    {
        using var output = new StringWriter();
        using var channel = new OverlayReleaseChannel(true, new StringReader(""), output);
        await Assert.ThrowsAsync<UpgradeStatusUnknownException>(() => channel.SubmitAsync("v1", new string('a', 64), true, default));
        Assert.Contains("stopped responding", channel.UnavailableReason);
        await Assert.ThrowsAsync<KernelException>(() => channel.SubmitAsync("v2", new string('b', 64), false, default));
        Assert.DoesNotContain("v2", output.ToString());
    }

    [Fact]
    public async Task ReleaseControllerDoesNotExposeSubprocessErrors()
    {
        if (!OperatingSystem.IsLinux()) return;
        var error = await Assert.ThrowsAsync<KernelException>(() => new UpgradeProcessRunner().RunAsync(
            ["/bin/sh", "-c", "echo PRIVATE_MARKER >&2; exit 1"], default));
        Assert.Equal(KernelErrorCode.Conflict, error.Code);
        Assert.DoesNotContain("PRIVATE_MARKER", error.Message);
    }

    [Fact]
    public async Task SystemInfoIgnoresStaleProgressOnlyForAMatchingTerminalReceipt()
    {
        var root = CreateManagedRelease();
        try
        {
            var runtime = Directory.CreateDirectory(Path.Combine(root.FullName, "runtime"));
            var resultPath = Path.Combine(runtime.FullName, "upgrade-result.json");
            await using var host = ReleaseHost(new ReleaseClient(), root);
            await File.WriteAllTextAsync(Path.Combine(runtime.FullName, "upgrade-state.json"),
                """{"jobId":"job-42","phase":"staging"}""");
            var receipt = new SystemUpgradeReceipt("job-42", "old", null, "failed", "download failed", null, null, 1234, []);
            await File.WriteAllTextAsync(resultPath, JsonSerializer.Serialize(receipt with { JobId = "previous" }));
            Assert.Equal("job-42", (await Info(host)).UpgradeProgress?.JobId);
            await File.WriteAllTextAsync(resultPath, JsonSerializer.Serialize(receipt with { Status = "unknown" }));
            Assert.Equal("job-42", (await Info(host)).UpgradeProgress?.JobId);

            // The controller can be interrupted after writing the receipt but before replacing the state.
            await File.WriteAllTextAsync(resultPath, JsonSerializer.Serialize(receipt));
            Assert.Null((await Info(host)).UpgradeProgress);
            using var info = await host.ManagementClient.GetAsync("/api/v1/system/info");
            var json = await info.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal("job-42", json.GetProperty("upgradeReceipt").GetProperty("jobId").GetString());
            Assert.DoesNotContain("download failed", json.ToString());
        }
        finally { root.Delete(true); }
    }

    [Fact]
    public async Task ReleaseCheckStillBlocksInvalidManifestIntegrityError()
    {
        if (!OperatingSystem.IsLinux() || RuntimeInformation.ProcessArchitecture != Architecture.X64) return;
        var github = new ReleaseClient { Manifest = Encoding.UTF8.GetBytes("{not-json") };
        var root = CreateManagedRelease();
        try
        {
            await using var host = ReleaseHost(github, root);
            using var response = await host.AuthenticatedClient.PostAsync("/api/v1/system/updates/check", null);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            var check = Assert.IsType<SystemReleaseCheckResponse>(await response.Content.ReadFromJsonAsync<SystemReleaseCheckResponse>());
            Assert.False(check.CanApply);
            Assert.Contains("manifest is invalid", check.CannotApplyReason);
        }
        finally { root.Delete(true); }
    }

    [Theory]
    [InlineData(null, "v0.1.2", true)]
    [InlineData("dev-abcd1234", "v0.1.2", true)]
    [InlineData("v1.1.0", "0.9.0", false)]
    [InlineData("v1.1.0", "v1.1.0", false)]
    [InlineData("v1.1.0", "v1.10.0", true)]
    [InlineData("v1.1.0", "repo-abcd", true)]
    [InlineData("v1.2.0-rc.1", "v1.1.0", false)]
    [InlineData("v1.2.0-rc.1", "v1.2.0", true)]
    public async Task UnmanagedReleaseCheckReportsVersionNotesAndDownloadLink(string? version, string tag, bool updateAvailable)
    {
        var github = new ReleaseClient { LatestTag = tag };
        await using var host = ReleaseHost(github, version: version);
        using var response = await host.AuthenticatedClient.PostAsync("/api/v1/system/updates/check", null);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var check = Assert.IsType<SystemReleaseCheckResponse>(await response.Content.ReadFromJsonAsync<SystemReleaseCheckResponse>());
        Assert.Equal(version ?? "1.0.0", check.CurrentVersion);
        Assert.Equal(updateAvailable, check.UpdateAvailable);
        Assert.False(check.CanApply);
        Assert.NotNull(check.CannotApplyReason);
        Assert.Equal($"https://github.com/{ReleaseClient.Repository}/releases/tag/{tag}", check.HtmlUrl);
        Assert.Equal("Release notes", check.Body);
        Assert.Null(check.ChangedComponents);
        Assert.Null(check.RestartTermBridge);
        using var rejected = await host.AuthenticatedClient.PostAsJsonAsync("/api/v1/system/updates/apply", new { tag });
        Assert.Equal(HttpStatusCode.Conflict, rejected.StatusCode);
        Assert.Equal((ReleaseClient.Repository, null), Assert.Single(github.Lookups));
        Assert.Empty(github.Downloads);
    }

    [Theory]
    [InlineData("v1.2.0-rc.1", "v1.1.0", false)]
    [InlineData("v1.2.0-rc.1", "v1.2.0", true)]
    [InlineData("v1.2.0", "v1.2.0-rc.1", false)]
    [InlineData("v1.2.0-rc.2", "v1.2.0-rc.10", true)]
    [InlineData("v1.2.0-rc.10", "v1.2.0-rc.2", false)]
    [InlineData("v1.2.0-alpha", "v1.2.0-alpha.1", true)]
    [InlineData("v1.2.0-1", "v1.2.0-alpha", true)]
    [InlineData("v1.2.0-rc.1", "v1.2.0-rc.1", false)]
    [InlineData("repo-abcd", "v1.2.0", true)]
    [InlineData("adopted-abcd", "v1.2.0", true)]
    [InlineData("v1.2.2147483648", "v1.2.2147483648-rc.1", false)]
    public async Task ManagedReleaseCheckReportsUpdateAvailability(string current, string latest, bool updateAvailable)
    {
        if (!OperatingSystem.IsLinux() || RuntimeInformation.ProcessArchitecture != Architecture.X64) return;
        var github = new ReleaseClient { LatestTag = latest, Manifest = null };
        var root = CreateManagedRelease(current);
        try
        {
            await using var host = ReleaseHost(github, root);
            using var response = await host.AuthenticatedClient.PostAsync("/api/v1/system/updates/check", null);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            var check = Assert.IsType<SystemReleaseCheckResponse>(await response.Content.ReadFromJsonAsync<SystemReleaseCheckResponse>());
            Assert.Equal(current, check.CurrentReleaseId);
            Assert.Equal(updateAvailable, check.UpdateAvailable);
        }
        finally { root.Delete(true); }
    }

    [Fact]
    public void HostVersionReadsFirstNonEmptyBundledLineAndHonorsOverride()
    {
        var package = Directory.CreateTempSubdirectory();
        try
        {
            var config = new ConfigurationBuilder().AddInMemoryCollection().Build();
            Assert.Equal("1.0.0", PergaHostOptions.BindFrom(config, AppContext.BaseDirectory, package.FullName).Version);

            File.WriteAllText(Path.Combine(package.FullName, "VERSION"), "\n  \n  v0.1.3  \nv0.1.4\n");
            Assert.Equal("v0.1.3", PergaHostOptions.BindFrom(config, AppContext.BaseDirectory, package.FullName).Version);

            config["Perga:Version"] = "v0.1.5";
            Assert.Equal("v0.1.5", PergaHostOptions.BindFrom(config, AppContext.BaseDirectory, package.FullName).Version);
        }
        finally { package.Delete(true); }
    }

    [Fact]
    public async Task ReleaseApplyResolvesTagAndVerifiesChecksumAndRestartConfirmationBeforeHandoff()
    {
        if (!OperatingSystem.IsLinux() || RuntimeInformation.ProcessArchitecture != Architecture.X64) return;
        const string route = "/api/v1/system/updates/apply";
        const string tag = "v1.3.0";
        var digest = new string('a', 64);
        var github = new ReleaseClient { Manifest = ReleaseManifest(tag, 33, "termBridge"), Checksum = "malformed" };
        var runner = new RecordingRunner();
        var root = CreateManagedRelease();
        try
        {
            await using var host = ReleaseHost(github, root, runner);
            using var invalidTag = await host.AuthenticatedClient.PostAsJsonAsync(route, new { tag = "../other" });
            Assert.Equal(HttpStatusCode.BadRequest, invalidTag.StatusCode);
            using var suppliedUrl = await host.AuthenticatedClient.PostAsJsonAsync(route, new { tag, url = "https://example.org/other.tar.gz" });
            Assert.Equal(HttpStatusCode.BadRequest, suppliedUrl.StatusCode);
            Assert.Empty(github.Lookups);

            using var invalidHash = await host.AuthenticatedClient.PostAsJsonAsync(route, new { tag });
            Assert.Equal(HttpStatusCode.Conflict, invalidHash.StatusCode);
            Assert.Contains("SHA-256 file is invalid", await invalidHash.Content.ReadAsStringAsync());
            Assert.Equal(ReleaseClient.AssetUrl(tag, ReleaseClient.ArchiveName + ".sha256"), Assert.Single(github.Downloads));

            github.Checksum = $"{digest.ToUpperInvariant()}  {ReleaseClient.ArchiveName}\n";
            github.Manifest = ReleaseManifest(tag, 32, "termBridge");
            using var downgrade = await host.AuthenticatedClient.PostAsJsonAsync(route, new { tag, restartTermBridge = true });
            Assert.Equal(HttpStatusCode.Conflict, downgrade.StatusCode);
            Assert.Contains("older database schema", await downgrade.Content.ReadAsStringAsync());

            github.Manifest = ReleaseManifest(tag, 33, "termBridge");
            using var confirmation = await host.AuthenticatedClient.PostAsJsonAsync(route, new { tag });
            Assert.Equal(HttpStatusCode.Conflict, confirmation.StatusCode);
            Assert.Contains("terminal bridge restart", await confirmation.Content.ReadAsStringAsync());

            github.Manifest = null;
            using var unknownImpact = await host.AuthenticatedClient.PostAsJsonAsync(route, new { tag });
            Assert.Equal(HttpStatusCode.Conflict, unknownImpact.StatusCode);
            Assert.Contains("terminal bridge restart", await unknownImpact.Content.ReadAsStringAsync());
            Assert.Empty(runner.Commands);

            using var accepted = await host.AuthenticatedClient.PostAsJsonAsync(route, new { tag, restartTermBridge = true });
            Assert.Equal(HttpStatusCode.Accepted, accepted.StatusCode);
            Assert.Equal(new SystemUpgradeHandoff("detached-job", "queued"), await accepted.Content.ReadFromJsonAsync<SystemUpgradeHandoff>());
            Assert.Equal(Enumerable.Repeat((ReleaseClient.Repository, (string?)tag), 5), github.Lookups);
            Assert.Equal<string>(["/usr/bin/python3", Path.Combine(root.FullName, "bin/perga_ctl.py"), "--root", root.FullName,
                "--name", "perga", "upgrade", "--from-release", ReleaseClient.AssetUrl(tag, ReleaseClient.ArchiveName),
                "--expected-sha256", digest, "--expected-release-id", tag, "--restart-term-bridge"], Assert.Single(runner.Commands));
        }
        finally { root.Delete(true); }
    }

    [Fact]
    public async Task ReleaseHandoffContinuesWhenRequestIsCanceled()
    {
        if (!OperatingSystem.IsLinux() || RuntimeInformation.ProcessArchitecture != Architecture.X64) return;
        const string tag = "v1.2.0";
        using var request = new CancellationTokenSource();
        var github = new ReleaseClient { Checksum = new string('a', 64) };
        var runner = new RecordingRunner { OnRun = _ => request.Cancel() };
        var root = CreateManagedRelease();
        try
        {
            await using var host = ReleaseHost(github, root, runner);
            var updater = host.Services.GetRequiredService<SystemReleaseUpdater>();
            var handoff = await updater.ApplyAsync(new(tag), request.Token);
            Assert.True(request.IsCancellationRequested);
            Assert.Equal(new SystemUpgradeHandoff("detached-job", "queued"), handoff);
        }
        finally { root.Delete(true); }
    }

    [Fact]
    public async Task LeadOnlyToolsUsePersistedIdentityAndRejectArbitraryOptions()
    {
        var runner = new RecordingRunner();
        await using var host = new PergaHostTestCluster(configureHostOptions: opts =>
        {
            // Configure after startup via the shared options object below, avoiding managed release requirements.
            opts.UpgradeSources["trusted"] = new() { Kind = UpgradeSourceKind.Tarball, Location = "/owner/release.tar" };
        }, configureExtraServices: services => services.AddSingleton<IUpgradeProcessRunner>(runner));
        var (track, lead) = await host.CreateTrackAsync();
        host.Services.GetRequiredService<Perga.Host.Configuration.PergaHostOptions>().InstallationRoot = host.DataDir;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var principal = (await kernel.OpenMcpCallerAsync(lead)) with { IsLead = false };
        var subagent = (await kernel.CreateSessionAsync(track, new CreateSessionRequest(), Guid.NewGuid().ToString("N"), new InteropPrincipal.Human(), default)).Receipt.Session;
        foreach (var name in new[] { KernelMcpToolNames.SystemUpgradeCheck, KernelMcpToolNames.SystemUpgradeApply, KernelMcpToolNames.SystemUpgradeRollback })
        {
            var args = JsonSerializer.SerializeToElement(name == KernelMcpToolNames.SystemUpgradeApply ? new { sourceId = "trusted" } : (object)new { });
            foreach (var forbidden in new[] { principal with { SessionId = subagent.Id, IsLead = true }, principal with { BoundTaskId = "worker" } })
            {
                var error = await Assert.ThrowsAsync<KernelException>(() => kernel.InvokeKernelMcpToolAsync(forbidden, name, args));
                Assert.Equal(KernelErrorCode.SystemUpgradeLeadRequired, error.Code);
            }
        }
        var backend = host.Services.GetRequiredService<Perga.Host.Mcp.KernelMcpBackend>();
        var denied = await backend.CallToolAsync(principal with { SessionId = subagent.Id, IsLead = true },
            KernelMcpToolNames.SystemUpgradeCheck, JsonSerializer.SerializeToElement(new { }), default);
        Assert.True(denied.IsError);
        using var denial = JsonDocument.Parse(Assert.Single(denied.Content).Text);
        Assert.Equal("system_upgrade_lead_required", denial.RootElement.GetProperty("code").GetString());
        Assert.DoesNotContain(KernelMcpCatalog.GetToolsForSession(null, false), x => x.Name == KernelMcpToolNames.SystemUpgradeApply);
        Assert.Contains(KernelMcpCatalog.GetToolsForSession(null, true), x => x.Name == KernelMcpToolNames.SystemUpgradeApply);
        var invalid = await Assert.ThrowsAsync<KernelException>(() => kernel.InvokeKernelMcpToolAsync(principal,
            KernelMcpToolNames.SystemUpgradeApply, JsonSerializer.SerializeToElement(new { sourceId = "trusted", force = true })));
        Assert.Equal(KernelErrorCode.InvalidArgument, invalid.Code);
        await Assert.ThrowsAsync<KernelException>(() => kernel.InvokeKernelMcpToolAsync(principal,
            KernelMcpToolNames.SystemUpgradeApply, JsonSerializer.SerializeToElement(new { sourceId = "/tmp/arbitrary" })));
        Assert.Empty(runner.Commands);
        var check = await kernel.InvokeKernelMcpToolAsync(principal, KernelMcpToolNames.SystemUpgradeCheck, JsonSerializer.SerializeToElement(new { sourceId = "trusted" }));
        Assert.True(check.GetProperty("verified").GetBoolean());
        var apply = await kernel.InvokeKernelMcpToolAsync(principal, KernelMcpToolNames.SystemUpgradeApply, JsonSerializer.SerializeToElement(new { sourceId = "trusted" })).WaitAsync(Deadline);
        Assert.Equal("detached-job", apply.GetProperty("jobId").GetString());
        Assert.Contains("upgrade", runner.Commands[1]);
        Assert.Contains("--notify-track-id", runner.Commands[1]);
        Assert.DoesNotContain("--wait", runner.Commands[1]);
        await kernel.InvokeKernelMcpToolAsync(principal, KernelMcpToolNames.SystemUpgradeRollback, JsonSerializer.SerializeToElement(new { })).WaitAsync(Deadline);
        var rollback = runner.Commands[2];
        Assert.Equal("/usr/bin/python3", rollback[0]);
        Assert.DoesNotContain("--wait", rollback);
        Assert.DoesNotContain("/usr/bin/systemd-run", rollback);
        Assert.Contains("rollback", rollback);
        Assert.All(runner.Commands, command => Assert.DoesNotContain("--force", command));
        var store = host.Services.GetRequiredService<ITrackStore>();
        var persisted = (await store.GetTrackAsync(track, default))!;
        await store.UpdateTrackAndEmitAsync(persisted with { LeadSessionId = subagent.Id }, null, default);
        var stale = await Assert.ThrowsAsync<KernelException>(() => kernel.InvokeKernelMcpToolAsync(principal with { IsLead = true }, KernelMcpToolNames.SystemUpgradeCheck, JsonSerializer.SerializeToElement(new { })));
        Assert.Equal(KernelErrorCode.SystemUpgradeLeadRequired, stale.Code);
    }

    [Fact]
    public async Task UpgradeApprovalCannotBeUsedAfterLeadTransfer()
    {
        var runner = new RecordingRunner();
        await using var host = new PergaHostTestCluster(configureHostOptions: options =>
            options.UpgradeSources["trusted"] = new() { Kind = UpgradeSourceKind.Tarball, Location = "/owner/release.tar" },
            configureExtraServices: services => services.AddSingleton<IUpgradeProcessRunner>(runner));
        using var deadline = new CancellationTokenSource(Deadline);
        var ct = deadline.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        host.Services.GetRequiredService<Perga.Host.Configuration.PergaHostOptions>().InstallationRoot = host.DataDir;
        var (track, lead) = await host.CreateTrackAsync();
        var caller = await kernel.OpenMcpCallerAsync(lead, ct);
        var human = new InteropPrincipal.Human();
        var successor = (await kernel.CreateSessionAsync(track, new(), "successor", human, ct)).Receipt.Session;
        await kernel.InvokeKernelMcpToolAsync(caller, KernelMcpToolNames.TrackSet, JsonSerializer.SerializeToElement(new
        {
            source = "export default {id:'guard',title:'Guard',before:a=>a.toolName==='system_upgrade_apply'?AskHuman('Upgrade?'):Allow()};"
        }), ct);

        var pending = kernel.InvokeKernelMcpToolAsync(caller, KernelMcpToolNames.SystemUpgradeApply,
            JsonSerializer.SerializeToElement(new { sourceId = "trusted" }), ct);
        await Until(async () => (await kernel.GetTrackAggregateAsync(track, ct)).PendingApprovals.Count == 1);
        var approval = Assert.Single((await kernel.GetTrackAggregateAsync(track, ct)).PendingApprovals);
        await kernel.PatchTrackAsync(track, new(LeadSessionId: successor.Id), ct);
        Assert.Equal(caller.RuntimeBindingId, kernel.RuntimeCaller(lead).RuntimeBindingId);
        await kernel.RespondInteractionAsync(lead, approval.Id, new(ExecutionId: approval.ExecutionId, OptionId: "approve"), human, ct);

        var denied = await Assert.ThrowsAsync<KernelException>(() => pending.WaitAsync(ct));
        Assert.Equal(KernelErrorCode.SystemUpgradeLeadRequired, denied.Code);
        Assert.Empty(runner.Commands);
    }

    [Fact]
    public async Task UpgradeCallFromProviderReturnsBeforeDrainWaitsForItsTurn()
    {
        var runner = new RecordingRunner();
        await using var host = new PergaHostTestCluster(configureHostOptions: options =>
            options.UpgradeSources["trusted"] = new() { Kind = UpgradeSourceKind.Tarball, Location = "/owner/release.tar" },
            configureExtraServices: services => services.AddSingleton<IUpgradeProcessRunner>(runner));
        var (track, lead) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        host.Services.GetRequiredService<Perga.Host.Configuration.PergaHostOptions>().InstallationRoot = host.DataDir;
        runner.OnRun = args => { if (args.Contains("upgrade")) kernel.DispatchAdmission.SetDraining(true); };
        var returned = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        host.AgentRuntime.SetTurnHandler(Upgrade);
        async IAsyncEnumerable<UnifiedAgentEvent> Upgrade(HarnessLaunchSpec spec, TurnInput input, [EnumeratorCancellation] CancellationToken ct)
        {
            var principal = kernel.RuntimeCaller(lead);
            var result = await kernel.InvokeKernelMcpToolAsync(principal, KernelMcpToolNames.SystemUpgradeApply,
                JsonSerializer.SerializeToElement(new { sourceId = "trusted" }), ct);
            Assert.Equal("queued", result.GetProperty("status").GetString());
            Assert.Equal(1, kernel.DispatchAdmission.ActiveDispatches);
            returned.SetResult();
            yield return new UnifiedAgentEvent.TurnCompleted(new TokenUsage(1, 1, 0, 100000));
        }
        await kernel.SendSessionMessageAsync(lead, new(Content: "upgrade", RequestKey: "upgrade-from-provider"), new InteropPrincipal.Human(), default);
        await returned.Task.WaitAsync(Deadline);
        await kernel.WaitForTrackIdleAsync(track).WaitAsync(Deadline);
        Assert.True(kernel.DispatchAdmission.Draining);
        Assert.Equal(0, kernel.DispatchAdmission.ActiveDispatches);
    }

    [Fact]
    public async Task FlowWorkerStaysPendingUntilDrainIsReopened()
    {
        await using var host = new PergaHostTestCluster();
        var (track, _) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        kernel.DispatchAdmission.SetDraining(true);
        await FlowFixture.AddAsync(kernel, track, new FlowNodeSpecDto("drained-worker", new("run", Prompt: "Inspect the report")));
        Assert.Equal(TaskRunStatus.Pending, Assert.Single(await kernel.ListTasksAsync(track)).Status);
        Assert.Empty(host.AgentRuntime.OpenedSessions);
        Assert.Equal(0, kernel.DispatchAdmission.ActiveDispatches);
        kernel.DispatchAdmission.SetDraining(false);
        await Until(() => Task.FromResult(host.AgentRuntime.ExecutedTurns.Count == 1));
        await kernel.WaitForTrackIdleAsync(track).WaitAsync(Deadline);
        Assert.Equal(0, kernel.DispatchAdmission.ActiveDispatches);
    }

    [Fact]
    public async Task LateReceiptIsConsumedOnceAndNotificationSurvivesRestart()
    {
        var directory = Directory.CreateTempSubdirectory("perga-upgrade-receipt-");
        try
        {
            string track;
            await using (var host = new PergaHostTestCluster(Path.Combine(directory.FullName, "data")))
            {
                (track, _) = await host.CreateTrackAsync();
                var options = host.Services.GetRequiredService<Perga.Host.Configuration.PergaHostOptions>();
                options.InstallationRoot = directory.FullName;
                Directory.CreateDirectory(Path.Combine(directory.FullName, "runtime"));
                var receipt = new SystemUpgradeReceipt("receipt-job", "old", "new", "succeeded", null, null, track, 1234, ["web"]);
                await File.WriteAllTextAsync(Path.Combine(directory.FullName, "runtime", "upgrade-result.json"), JsonSerializer.Serialize(receipt, PergaJsonDefaults.ApiOptions));
                await Until(() => Task.FromResult(host.AgentRuntime.ExecutedTurns.Count == 1));
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                await kernel.WaitForTrackIdleAsync(track).WaitAsync(Deadline);
                await kernel.UpgradeReceipts.ImportAsync(default);
                Assert.Single(host.AgentRuntime.ExecutedTurns);
                Assert.Single(await kernel.ListMailsAsync(track));
                await using var db = Open(host.DataDir);
                Assert.Equal(1, await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM system_upgrade_receipts;"));
                Assert.Equal(0, await db.ExecuteScalarAsync<int>("SELECT SUM(wake_pending) FROM mails;"));
                var turn = Assert.Single(await host.Services.GetRequiredService<ITrackStore>().ListSessionTurnsAsync((await kernel.GetTrackAggregateAsync(track)).Track.LeadSessionId!, default));
                Assert.Equal("system", turn.TriggerKind);
            }
            // Boot reads the same receipt (configure root after startup would miss this path).
            await using var restarted = new PergaHostTestCluster(Path.Combine(directory.FullName, "data"), configureExtraServices: services =>
                services.AddSingleton<ISystemUpgradeReceiptSource>(new FixedReceipt(new("receipt-job", "old", "new", "succeeded", null, null, track, 1234, ["web"]))));
            await restarted.Services.GetRequiredService<IPergaKernel>().WaitForTrackIdleAsync(track).WaitAsync(Deadline);
            Assert.Empty(restarted.AgentRuntime.ExecutedTurns);
            Assert.Single(await restarted.Services.GetRequiredService<IPergaKernel>().ListMailsAsync(track));
        }
        finally { directory.Delete(true); }
    }

    [Fact]
    public async Task ReceiptPollingDoesNotRetryDeclinedWakeOnSameTurn()
    {
        var source = new MutableReceipt();
        await using var host = new PergaHostTestCluster(
            configureHostOptions: options => options.ActiveTurnWakeSteerDelay = TimeSpan.Zero,
            configureExtraServices: services =>
            {
                services.AddSingleton<ISystemUpgradeReceiptSource>(source);
                services.Remove(services.Single(d => d.ImplementationType == typeof(UpgradeReceiptHostedService)));
            });
        var (track, lead) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var wakes = host.Services.GetRequiredService<ITrackStore>().TrackWakes;
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls = 0;
        host.AgentRuntime.SetTurnHandler((_, _, ct) => SessionSchedulingTests.Stream(finish.Task, started, ct));
        host.AgentRuntime.SetSteerHandler(_ => { Interlocked.Increment(ref calls); return Task.FromResult(false); });
        await kernel.SendSessionMessageAsync(lead, new("busy", "busy"), new InteropPrincipal.Human(), default);
        try
        {
            await started.Task.WaitAsync(Deadline);
            source.Value = new("declined", "old", "new", "succeeded", null, null, track, 1234, []);
            await kernel.UpgradeReceipts.ImportAsync(default);
            await Until(async () => Volatile.Read(ref calls) > 0 && (await wakes.ListAsync(track, default)).Single().State == "pending");
            for (var i = 0; i < 5; i++)
            {
                host.TimeProvider.Advance(TimeSpan.FromSeconds(1));
                await kernel.UpgradeReceipts.ImportAsync(default);
                var row = Assert.Single(await wakes.ListAsync(track, default));
                Assert.Equal(("pending", 0L), (row.State, row.Attempts));
            }
            Assert.Equal(1, calls);
        }
        finally { finish.TrySetResult(); }
        await kernel.WaitForTrackIdleAsync(track).WaitAsync(Deadline);
        Assert.Equal(2, host.AgentRuntime.ExecutedTurns.Count);
        Assert.Equal("done", Assert.Single(await wakes.ListAsync(track, default)).State);
    }

    [Theory]
    [InlineData("accepted")]
    [InlineData("item_failure")]
    [InlineData("lost_ack")]
    public async Task SteeredReceiptSurvivesPollingAndRestart(string outcome)
    {
        var directory = Directory.CreateTempSubdirectory("perga-steered-upgrade-");
        var source = new MutableReceipt();
        var unconfirmed = outcome == "lost_ack";
        try
        {
            string track;
            await using (var host = new PergaHostTestCluster(directory.FullName,
                configureHostOptions: options => options.ActiveTurnWakeSteerDelay = TimeSpan.Zero,
                configureExtraServices: services =>
                {
                    services.AddSingleton<ISystemUpgradeReceiptSource>(source);
                    services.Remove(services.Single(d => d.ImplementationType == typeof(UpgradeReceiptHostedService)));
                }))
            {
                var created = await host.CreateTrackAsync();
                track = created.TrackId;
                var lead = created.SessionId;
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var store = host.Services.GetRequiredService<ITrackStore>();
                var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var calls = 0;
                host.AgentRuntime.SetTurnHandler((_, _, ct) => SessionSchedulingTests.Stream(finish.Task, started, ct));
                host.AgentRuntime.SetSteerHandler(_ =>
                {
                    Interlocked.Increment(ref calls);
                    if (unconfirmed) throw new IOException("lost acknowledgement");
                    return Task.FromResult(true);
                });
                var turn = await kernel.SendSessionMessageAsync(lead, new("busy", "busy"), new InteropPrincipal.Human(), default);
                await using var db = Open(host.DataDir);
                try
                {
                    await started.Task.WaitAsync(Deadline);
                    if (outcome == "item_failure")
                        await db.ExecuteAsync("""
                            CREATE TRIGGER fail_item BEFORE INSERT ON session_items WHEN NEW.kind='user'
                            BEGIN SELECT RAISE(ABORT, 'injected item failure'); END;
                            """);
                    source.Value = new("steered", "old", "new", "succeeded", null, null, track, 1234, []);
                    await kernel.UpgradeReceipts.ImportAsync(default);
                    await Until(async () =>
                    {
                        var status = await db.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts;");
                        return unconfirmed ? status?.StartsWith("delivery_failed:", StringComparison.Ordinal) == true : status == "notified";
                    });
                    await kernel.UpgradeReceipts.ImportAsync(default);
                    Assert.Equal(unconfirmed ? 1 : 0, await db.ExecuteScalarAsync<int>("SELECT wake_pending FROM mails WHERE id='system-upgrade:steered';"));
                    var wake = Assert.Single(await store.TrackWakes.ListAsync(track, default));
                    Assert.Equal((unconfirmed ? "delivering" : "done", turn.TurnId, 1L), (wake.State, wake.TurnId, wake.Attempts));
                    var items = (await store.ListSessionItemsAsync(lead)).Where(i => i.Kind == "user" && i.Payload.TryGetProperty("steered", out _));
                    if (outcome == "accepted") Assert.Equal("system", Assert.Single(items).Payload.GetProperty("triggerKind").GetString());
                    else Assert.Empty(items);
                }
                finally { finish.TrySetResult(); }
                await kernel.WaitForTrackIdleAsync(track).WaitAsync(Deadline);
                await kernel.UpgradeReceipts.ImportAsync(default);
                await kernel.WaitForTrackIdleAsync(track).WaitAsync(Deadline);
                Assert.Equal(1, calls);
                Assert.Single(host.AgentRuntime.ExecutedTurns);
            }
            var recovering = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            await using var restarted = new PergaHostTestCluster(directory.FullName,
                configureHostOptions: options => options.DispatchWakesInBackground = true,
                configureExtraServices: services => services.AddSingleton<ISystemUpgradeReceiptSource>(source),
                configureAgentRuntime: runtime => runtime.BeforeTurn = (_, ct) =>
                {
                    recovering.TrySetResult();
                    return resume.Task.WaitAsync(ct);
                });
            var recovered = restarted.Services.GetRequiredService<IPergaKernel>();
            try
            {
                if (unconfirmed)
                {
                    await recovering.Task.WaitAsync(Deadline);
                    await recovered.UpgradeReceipts.ImportAsync(default);
                    var wakes = restarted.Services.GetRequiredService<ITrackStore>().TrackWakes;
                    var retry = Assert.Single(await wakes.ListAsync(track, default));
                    Assert.Equal(("delivering", 2L), (retry.State, retry.Attempts));
                }
            }
            finally { resume.TrySetResult(); }
            await recovered.WaitForTrackIdleAsync(track).WaitAsync(Deadline);
            if (unconfirmed) Assert.Contains("system-upgrade:steered", Assert.Single(restarted.AgentRuntime.ExecutedTurns).Input.Prompt);
            else Assert.Empty(restarted.AgentRuntime.ExecutedTurns);
            await using var reopened = Open(restarted.DataDir);
            Assert.Equal("notified", await reopened.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts;"));
            Assert.Equal(0, await reopened.ExecuteScalarAsync<int>("SELECT wake_pending FROM mails WHERE id='system-upgrade:steered';"));
        }
        finally { directory.Delete(true); }
    }

    [Fact]
    public async Task ReceiptPollingDoesNotDuplicateWakeWhileLeadIsBusy()
    {
        var source = new MutableReceipt();
        await using var host = new PergaHostTestCluster(configureExtraServices: services =>
            services.AddSingleton<ISystemUpgradeReceiptSource>(source));
        var (track, lead) = await host.CreateTrackAsync();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var first = 0;
        host.AgentRuntime.SetTurnHandler(Wait);
        async IAsyncEnumerable<UnifiedAgentEvent> Wait(HarnessLaunchSpec spec, TurnInput input, [EnumeratorCancellation] CancellationToken ct)
        {
            if (Interlocked.Increment(ref first) == 1)
            {
                started.SetResult();
                yield return new UnifiedAgentEvent.TextDelta("busy");
                await finish.Task.WaitAsync(ct);
            }
            yield return new UnifiedAgentEvent.TurnCompleted(new TokenUsage(1, 1, 0, 100000));
        }
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        await kernel.SendSessionMessageAsync(lead, new(Content: "busy", RequestKey: "receipt-busy"), new InteropPrincipal.Human(), default);
        await started.Task.WaitAsync(Deadline);
        source.Value = new("busy-receipt", "old", "new", "succeeded", null, null, track, 1234, ["templates"]);
        for (var i = 0; i < 5; i++) await kernel.UpgradeReceipts.ImportAsync(default);
        finish.SetResult();
        await kernel.WaitForTrackIdleAsync(track).WaitAsync(Deadline);
        Assert.Equal(2, host.AgentRuntime.ExecutedTurns.Count);
        Assert.Single(await kernel.ListMailsAsync(track));
    }

    [Fact]
    public async Task ReceiptAndWakeCommitTogetherAndUnavailableTargetIsRecorded()
    {
        await using var host = new PergaHostTestCluster();
        var (track, _) = await host.CreateTrackAsync();
        var store = host.Services.GetRequiredService<ISystemUpgradeStore>();
        var receipt = new SystemUpgradeReceipt("atomic-job", "old", "new", "failed", "error", null, track, 1234, []);
        await using var db = Open(host.DataDir);
        await db.ExecuteAsync("CREATE TRIGGER fail_upgrade_mail BEFORE INSERT ON mails BEGIN SELECT RAISE(ABORT, 'injected mail failure'); END;");
        await Assert.ThrowsAnyAsync<Exception>(() => store.ConsumeUpgradeReceiptAsync(receipt, default));
        Assert.Equal(0, await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM system_upgrade_receipts;"));
        await db.ExecuteAsync("DROP TRIGGER fail_upgrade_mail;");
        await db.ExecuteAsync("CREATE TRIGGER fail_upgrade_wake BEFORE INSERT ON track_wakes BEGIN SELECT RAISE(ABORT, 'injected wake failure'); END;");
        await Assert.ThrowsAnyAsync<Exception>(() => store.ConsumeUpgradeReceiptAsync(receipt, default));
        Assert.Equal(0, await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM system_upgrade_receipts;"));
        Assert.Equal(0, await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM mails;"));
        await db.ExecuteAsync("DROP TRIGGER fail_upgrade_wake;");
        Assert.True(await store.ConsumeUpgradeReceiptAsync(receipt, default));
        Assert.False(await store.ConsumeUpgradeReceiptAsync(receipt, default));
        Assert.Single(await host.Services.GetRequiredService<IPergaKernel>().ListMailsAsync(track));
        Assert.True(await store.ConsumeUpgradeReceiptAsync(receipt with { JobId = "missing", NotifyTrackId = "missing-track" }, default));
        Assert.Equal("target_unavailable", await db.ExecuteScalarAsync<string>("SELECT notification_status FROM system_upgrade_receipts WHERE job_id = 'missing';"));
    }

    private static async Task<SystemInfoDto> Info(PergaHostTestCluster host) =>
        (await host.ManagementClient.GetFromJsonAsync<SystemInfoDto>("/api/v1/system/info", PergaJsonDefaults.ApiOptions))!;
    private static SqliteConnection Open(string dataDir) => new(new SqliteConnectionStringBuilder { DataSource = Path.Combine(dataDir, "perga.db"), Pooling = false }.ToString());
    private static async Task Until(Func<Task<bool>> condition)
    {
        using var timeout = new CancellationTokenSource(Deadline);
        while (!await condition()) await Task.Delay(20, timeout.Token);
    }
    private static PergaHostTestCluster ReleaseHost(ReleaseClient github, DirectoryInfo? root = null, RecordingRunner? runner = null,
        string? version = null, TimeProvider? timeProvider = null, OverlayReleaseChannel? channel = null) =>
        new(explicitDataDir: root is null ? null : Path.Combine(root.FullName, "data"), configureHostOptions: options =>
        {
            options.InstallationRoot = root?.FullName;
            options.ReleaseRepository = ReleaseClient.Repository;
            if (version is not null) options.Version = version;
        }, configureExtraServices: services =>
        {
            services.AddSingleton<IGitHubReleaseClient>(github);
            if (channel is not null) services.AddSingleton(channel);
            if (runner is not null) services.AddSingleton<IUpgradeProcessRunner>(runner);
            if (timeProvider is not null) services.AddSingleton(timeProvider);
        });

    private static DirectoryInfo CreateManagedRelease(string releaseId = "v1.1.0")
    {
        var root = Directory.CreateTempSubdirectory("perga-release-update-");
        var current = Path.Combine(root.FullName, "releases", releaseId);
        Directory.CreateDirectory(Path.Combine(current, "web"));
        Directory.CreateDirectory(Path.Combine(current, "templates"));
        File.WriteAllBytes(Path.Combine(current, "manifest.json"), ReleaseManifest(releaseId, 33));
        Directory.CreateSymbolicLink(Path.Combine(root.FullName, "current"), current);
        Directory.CreateDirectory(Path.Combine(root.FullName, "bin"));
        File.WriteAllText(Path.Combine(root.FullName, "bin", "perga_ctl.py"), "");
        return root;
    }

    private static byte[] ReleaseManifest(string tag, int schemaVersion, string? changed = null)
    {
        var components = new[] { "host", "web", "templates", "termBridge" }
            .ToDictionary(name => name, name => new string(name == changed ? 'b' : 'a', 64));
        return JsonSerializer.SerializeToUtf8Bytes(new { formatVersion = 1, releaseId = tag, schemaVersion, webBuildId = components["web"], components });
    }

    private sealed class ReleaseClient : IGitHubReleaseClient
    {
        public const string Repository = "owner/perga-fork";
        public const string ArchiveName = "perga-release-linux-x64.tar.gz";
        public const string ManifestName = "perga-release-linux-x64.manifest.json";
        public string LatestTag { get; init; } = "v1.2.0";
        public byte[]? Manifest { get; set; } = ReleaseManifest("v1.2.0", 33);
        public Exception? ManifestException { get; set; }
        public Func<CancellationToken, Task<byte[]>>? ManifestDownload { get; set; }
        public string Checksum { get; set; } = "";
        public List<(string Repository, string? Tag)> Lookups { get; } = [];
        public List<string> Downloads { get; } = [];

        public static string AssetUrl(string tag, string asset) => $"https://github.com/{Repository}/releases/download/{tag}/{asset}";

        public Task<GitHubRelease> GetReleaseAsync(string repository, string? tag, CancellationToken ct)
        {
            Lookups.Add((repository, tag));
            var resolvedTag = tag ?? LatestTag;
            List<string> names = [ArchiveName, ArchiveName + ".sha256"];
            if (Manifest is not null || ManifestException is not null || ManifestDownload is not null) names.Add(ManifestName);
            var assets = names.Select(name => new GitHubReleaseAsset(name, AssetUrl(resolvedTag, name))).ToArray();
            return Task.FromResult(new GitHubRelease(resolvedTag, "Release name", "2026-10-01T00:00:00Z", "Release notes", assets));
        }

        public Task<byte[]> GetAssetAsync(Uri uri, int maxBytes, CancellationToken ct)
        {
            Downloads.Add(uri.AbsoluteUri);
            if (Path.GetFileName(uri.AbsolutePath) == ManifestName)
            {
                if (ManifestDownload is { } download) return download(ct);
                if (ManifestException is { } ex) return Task.FromException<byte[]>(ex);
            }
            return Task.FromResult(Path.GetFileName(uri.AbsolutePath) switch
            {
                ManifestName when Manifest is { } manifest => manifest,
                ArchiveName + ".sha256" => Encoding.ASCII.GetBytes(Checksum),
                _ => throw new InvalidOperationException("Unexpected release download.")
            });
        }
    }

    private sealed class ControllableTimeProvider : TimeProvider
    {
        private readonly List<(TimerCallback Callback, object? State)> _timers = [];
        public TimeSpan? LastDueTime { get; private set; }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            lock (_timers)
            {
                LastDueTime = dueTime;
                _timers.Add((callback, state));
            }
            return new NoopTimer();
        }

        public void FireAllTimers()
        {
            (TimerCallback Callback, object? State)[] snapshot;
            lock (_timers)
            {
                snapshot = [.. _timers];
                _timers.Clear();
            }
            foreach (var (callback, state) in snapshot) callback(state);
        }

        private sealed class NoopTimer : ITimer
        {
            public bool Change(TimeSpan dueTime, TimeSpan period) => true;
            public void Dispose() { }
            public ValueTask DisposeAsync() => ValueTask.CompletedTask;
        }
    }

    private sealed class RecordingRunner : IUpgradeProcessRunner
    {
        public List<string[]> Commands { get; } = [];
        public Action<IReadOnlyList<string>>? OnRun { get; set; }
        public Task<string> RunAsync(IReadOnlyList<string> arguments, CancellationToken ct)
        {
            Commands.Add(arguments.ToArray());
            OnRun?.Invoke(arguments);
            ct.ThrowIfCancellationRequested();
            return Task.FromResult(arguments.Contains("check") ? "{\"verified\":true}" : "{\"jobId\":\"detached-job\"}");
        }
    }
    private sealed class MutableReceipt : ISystemUpgradeReceiptSource
    {
        public SystemUpgradeReceipt? Value { get; set; }
        public Task<SystemUpgradeReceipt?> ReadAsync(CancellationToken ct) => Task.FromResult(Value);
    }
    private sealed class FixedReceipt(SystemUpgradeReceipt receipt) : ISystemUpgradeReceiptSource
    {
        public Task<SystemUpgradeReceipt?> ReadAsync(CancellationToken ct) => Task.FromResult<SystemUpgradeReceipt?>(receipt);
    }
}

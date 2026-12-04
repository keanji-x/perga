using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Host.Configuration;
using Perga.Host.IntegrationTests.Fixtures;
using Perga.Kernel;
using Perga.Kernel.Ports;

namespace Perga.Host.IntegrationTests;

[Collection("Template policy sandbox")]
public sealed class CodexInstanceSettingsTests
{
    private static readonly InteropPrincipal.Human Human = new();

    [Fact]
    public async Task HostBindsSettingsFromThePergaCodexSection()
    {
        var directory = Directory.CreateTempSubdirectory("perga-codex-section-");
        try
        {
            await using var host = new IsolatedPergaHostFactory(directory.FullName,
                configureHost: builder => builder.ConfigureAppConfiguration((_, config) =>
                    config.AddInMemoryCollection(new Dictionary<string, string?>
                    {
                        ["Perga:Codex:DefaultReasoningEffort"] = "high",
                        ["Perga:Codex:RequireFullAccess"] = "true"
                    })));
            var kernel = host.Services.GetRequiredService<KernelOptions>();
            Assert.Equal("high", kernel.CodexDefaultReasoningEffort);
            Assert.True(kernel.CodexRequireFullAccess);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task InstanceSettingsSetTheCodexCatalogAndLaunchDefaults()
    {
        await using var host = new PergaHostTestCluster(configureHostOptions: ConfigureDefaults);
        host.AgentRuntime.ProviderStatuses =
        [
            new("codex", true, "1", null, ["test-model", "limited-model"], ModelCatalog:
                [new("test-model", "Test Model", "", true, "low", [new("low", ""), new("high", "")]),
                 new("limited-model", "Limited Model", "", false, "low", [new("low", "")])]),
            new("oar:codex", true, "1", null, ["test-model"], ModelCatalog:
                [new("test-model", "Test Model", "", true, "low", [new("low", ""), new("high", "")])]),
            new("claude", true, "1", null, ["sonnet"])
        ];
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var catalog = await kernel.GetTargetProvidersAsync("local", ct: ct);
        var codex = Assert.Single(catalog, provider => provider.Provider == "codex");
        Assert.Equal("high", codex.ModelCatalog!.Single(model => model.IsDefault).DefaultReasoningEffort);
        Assert.Null(codex.ModelCatalog!.Single(model => model.Model == "limited-model").DefaultReasoningEffort);
        var full = Assert.Single(codex.PermissionModes!);
        Assert.Equal("full", full.Id);
        Assert.True(full.IsDefault);
        Assert.Equal("full", Assert.Single(catalog.Single(provider => provider.Provider == "oar:codex").PermissionModes!).Id);

        var area = await kernel.CreateAreaAsync(new("Policy", DefaultCwd: host.DataDir), ct);
        var alias = await kernel.CreateTrackAsync(new(area.Id, Provider: "oar:codex", PermissionMode: "full", Prompt: "Start through alias"), ct);
        await kernel.WaitForTrackIdleAsync(alias.Track.Id, ct);
        var created = await kernel.CreateTrackAsync(new(area.Id, Prompt: "Start", PermissionMode: "never"), ct);
        var trackId = created.Track.Id;
        await kernel.WaitForTrackIdleAsync(trackId, ct);
        var lead = Assert.Single((await kernel.GetTrackAggregateAsync(trackId, ct)).Sessions);
        Assert.Equal(("high", "full"), (lead.ReasoningEffort, lead.PermissionMode));

        var collaborator = (await kernel.CreateSessionAsync(trackId, new(Provider: "codex", PermissionMode: "never"),
            "new-agent", Human, ct)).Receipt.Session;
        Assert.Equal(("high", "full"), (collaborator.ReasoningEffort, collaborator.PermissionMode));
        var updated = await kernel.UpdateSessionAsync(collaborator.Id,
            new(PermissionMode: new("never"), ReasoningEffort: new(null)), Human, ct);
        Assert.Equal(("high", "full"), (updated.ReasoningEffort, updated.PermissionMode));
        var claude = (await kernel.CreateSessionAsync(trackId, new(Provider: "claude"),
            "claude", Human, ct)).Receipt.Session;
        Assert.Equal("dontAsk", claude.PermissionMode);
        Assert.Null(claude.ReasoningEffort);

        var task = await kernel.CommitTrackFlowAsync(trackId, false, 0, Human, ct, content: $$$"""
            {"rev":0,"nodes":[
              {"id":"review","do":{"kind":"run","access":"read_only","provider":"codex","prompt":"Review the plan"}},
              {"id":"explicit-sandbox","do":{"kind":"run","access":"read_only","provider":"codex","permissionMode":"never","prompt":"Check the plan"}},
              {"id":"reuse-review","do":{"kind":"run","access":"read_only","session":"{{{collaborator.Id}}}","reasoningEffort":"high","prompt":"Reuse the reviewer"}}
            ]}
            """);
        Assert.True(task.Ok, string.Join(Environment.NewLine, task.Diagnostics));
        await kernel.WaitForTrackIdleAsync(trackId, ct);
        Assert.Equal(5, host.AgentRuntime.ExecutedTurns.Count);
        Assert.All(host.AgentRuntime.ExecutedTurns, turn =>
            Assert.Equal(("high", "full"), (turn.Spec.ReasoningEffort, turn.Spec.PermissionMode)));
    }

    [Fact]
    public async Task CodexAliasDoesNotInheritFullAccessWhenInstancePolicyIsDisabled()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        host.AgentRuntime.ProviderStatuses =
        [
            new("codex", true, "1", null, ["test-model"]),
            new("oar:codex", true, "1", null, ["test-model"])
        ];
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var area = await kernel.CreateAreaAsync(new("Disabled policy", DefaultCwd: host.DataDir), ct);
        var parent = await kernel.CreateTrackAsync(new(area.Id, Provider: "codex", PermissionMode: "full"), ct);
        var child = await ((IFlowTrackSpawner)kernel).SpawnAsync(parent.Track, Assert.Single(parent.Sessions),
            "alias", 1, new("track", Provider: "oar:codex", Prompt: "Use sandbox"), ct);

        await kernel.WaitForTrackIdleAsync(child.Id, ct);
        Assert.Null(Assert.Single(host.AgentRuntime.ExecutedTurns).Spec.PermissionMode);
    }

    [Fact]
    public async Task QueuedInputAcceptedBeforePolicyUsesDefaultsOnDispatch()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var directory = Directory.CreateTempSubdirectory("perga-codex-queued-");
        try
        {
            string trackId;
            await using (var initial = new PergaHostTestCluster(directory.FullName))
            {
                var kernel = initial.Services.GetRequiredService<IPergaKernel>();
                var area = await kernel.CreateAreaAsync(new("Queued input", DefaultCwd: directory.FullName), ct);
                kernel.DispatchAdmission.SetDraining(true);
                var created = await kernel.CreateTrackAsync(new(area.Id, Provider: "codex", Prompt: "Dispatch after restart"), ct);
                trackId = created.Track.Id;
                await kernel.Actors.GetOrActivate(trackId).EnsureMountedAsync(ct);
                Assert.Empty(initial.AgentRuntime.ExecutedTurns);
            }

            await using var reopened = new PergaHostTestCluster(directory.FullName, configureHostOptions: ConfigureDefaults);
            var kernelAfterRestart = reopened.Services.GetRequiredService<IPergaKernel>();
            await kernelAfterRestart.WaitForTrackIdleAsync(trackId, ct);
            var turn = Assert.Single(reopened.AgentRuntime.ExecutedTurns);
            Assert.Equal(("high", "full"), (turn.Spec.ReasoningEffort, turn.Spec.PermissionMode));
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task InstanceSettingsApplyWhenAnExistingSandboxSessionResumes()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        var directory = Directory.CreateTempSubdirectory("perga-codex-settings-");
        try
        {
            string trackId;
            AgentSessionDto before;
            await using (var initial = new PergaHostTestCluster(directory.FullName))
            {
                var kernel = initial.Services.GetRequiredService<IPergaKernel>();
                var area = await kernel.CreateAreaAsync(new("Existing policy", DefaultCwd: directory.FullName), ct);
                var created = await kernel.CreateTrackAsync(new(area.Id, Prompt: "Before configuration"), ct);
                trackId = created.Track.Id;
                await kernel.WaitForTrackIdleAsync(trackId, ct);
                before = Assert.Single((await kernel.GetTrackAggregateAsync(trackId, ct)).Sessions);
                Assert.Equal("never", before.PermissionMode);
                Assert.Null(before.ReasoningEffort);
                Assert.NotNull(before.NativeThreadId);
            }

            await using (var reopened = new PergaHostTestCluster(directory.FullName, configureHostOptions: ConfigureDefaults))
            {
                var restarted = reopened.Services.GetRequiredService<IPergaKernel>();
                var after = Assert.Single((await restarted.GetTrackAggregateAsync(trackId, ct)).Sessions);
                Assert.Equal(("high", "full"), (after.ReasoningEffort, after.PermissionMode));
                await restarted.SendSessionMessageAsync(before.Id, new("After configuration", "after-config"), Human, ct);
                await restarted.WaitForTrackIdleAsync(trackId, ct);
                var turn = Assert.Single(reopened.AgentRuntime.ExecutedTurns);
                Assert.Equal((before.NativeThreadId, "high", "full"),
                    (turn.Spec.ResumeNativeThreadId, turn.Spec.ReasoningEffort, turn.Spec.PermissionMode));
            }

            await using var disabled = new PergaHostTestCluster(directory.FullName);
            var withoutPolicy = disabled.Services.GetRequiredService<IPergaKernel>();
            var original = Assert.Single((await withoutPolicy.GetTrackAggregateAsync(trackId, ct)).Sessions);
            Assert.Equal("never", original.PermissionMode);
            Assert.Null(original.ReasoningEffort);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    private static void ConfigureDefaults(PergaHostOptions options)
    {
        options.Codex.DefaultReasoningEffort = "high";
        options.Codex.RequireFullAccess = true;
    }
}

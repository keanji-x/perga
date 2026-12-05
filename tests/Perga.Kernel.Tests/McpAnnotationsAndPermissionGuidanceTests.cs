using Perga.Contracts;
using Perga.Kernel;
using Perga.Kernel.Mcp;
using Perga.Kernel.Tests.Fakes;
using Perga.ReportDoc;
using Perga.PolicyVm;

namespace Perga.Kernel.Tests;

public sealed class McpAnnotationsAndPermissionGuidanceTests
{
    [Fact]
    public void EveryKernelMcpToolDeclaresExplicitAnnotations()
    {
        var all = KernelMcpCatalog.GetAllTools();
        Assert.Equal(KernelMcpToolNames.All.Count, all.Count);

        foreach (var tool in all)
        {
            Assert.NotNull(tool.Annotations);
            Assert.NotNull(tool.Annotations.ReadOnlyHint);
            Assert.NotNull(tool.Annotations.DestructiveHint);
            Assert.NotNull(tool.Annotations.IdempotentHint);
            Assert.NotNull(tool.Annotations.OpenWorldHint);
        }

        var byName = all.ToDictionary(t => t.Name, StringComparer.Ordinal);
        Assert.Equal(false, byName[KernelMcpToolNames.TaskDone].Annotations!.ReadOnlyHint);
        Assert.Equal(false, byName[KernelMcpToolNames.TaskDone].Annotations!.DestructiveHint);
        Assert.Equal(false, byName[KernelMcpToolNames.TaskDone].Annotations!.OpenWorldHint);

        Assert.Equal(false, byName[KernelMcpToolNames.TaskFail].Annotations!.ReadOnlyHint);
        Assert.Equal(false, byName[KernelMcpToolNames.TaskFail].Annotations!.DestructiveHint);
        Assert.Equal(false, byName[KernelMcpToolNames.TaskFail].Annotations!.OpenWorldHint);

        Assert.Equal(true, byName[KernelMcpToolNames.SystemUpgradeApply].Annotations!.DestructiveHint);
        Assert.Equal(true, byName[KernelMcpToolNames.SystemUpgradeApply].Annotations!.OpenWorldHint);
        Assert.Equal(true, byName[KernelMcpToolNames.SystemUpgradeRollback].Annotations!.DestructiveHint);
        Assert.Equal(true, byName[KernelMcpToolNames.TrackClose].Annotations!.DestructiveHint);
        Assert.Equal(true, byName[KernelMcpToolNames.TerminalOpen].Annotations!.DestructiveHint);
        Assert.Equal(true, byName[KernelMcpToolNames.TerminalOpen].Annotations!.OpenWorldHint);
        Assert.Equal(false, byName[KernelMcpToolNames.TerminalOpen].Annotations!.IdempotentHint);
        Assert.Equal(true, byName[KernelMcpToolNames.TerminalRead].Annotations!.OpenWorldHint);
        Assert.Equal(true, byName[KernelMcpToolNames.TerminalInput].Annotations!.DestructiveHint);
        Assert.Equal(true, byName[KernelMcpToolNames.TerminalInput].Annotations!.OpenWorldHint);
    }

    [Theory]
    [InlineData(KernelMcpToolNames.SystemUpgradeCheck, "check", "{}")]
    [InlineData(KernelMcpToolNames.SystemUpgradeApply, "apply", """{"sourceId":"trusted"}""")]
    [InlineData(KernelMcpToolNames.SystemUpgradeRollback, "rollback", "{}")]
    public async Task SystemUpgradeRunsPolicyGuardExactlyOnceForMcpAndDirectCalls(string tool, string operation, string json)
    {
        await using var ctx = new KernelTestContext();
        ctx.Kernel.Templates.RegisterTemplate("""export default {id:"upgrades", title:"Upgrades"};""");
        var (_, snap) = await ctx.CreateDefaultTrackAsync(templateId: "upgrades");
        var caller = await ctx.OpenMcpCallerAsync(snap.Track.LeadSessionId!);
        var actions = new List<string>();
        ctx.PolicyVm.OnBefore = (_, action, _, _) =>
        {
            actions.Add(action);
            return new GuardDecision.Allow();
        };
        var args = TestJson.Parse(json);
        var mcp = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.InvokeKernelMcpToolAsync(caller, tool, args));
        Assert.Equal(KernelErrorCode.Conflict, mcp.Code);
        Assert.Equal($"tool.{tool}", Assert.Single(actions));

        actions.Clear();
        var direct = await Assert.ThrowsAsync<KernelException>(() =>
            ctx.Kernel.InvokeSystemUpgradeAsync(caller, operation, args, default));
        Assert.Equal(KernelErrorCode.Conflict, direct.Code);
        Assert.Equal($"tool.{tool}", Assert.Single(actions));
    }

    [Fact]
    public void ReadOnlyClassificationMatchesEveryToolAnnotation()
    {
        Assert.All(KernelMcpCatalog.GetAllTools(), tool =>
            Assert.Equal(tool.Annotations?.ReadOnlyHint == true && tool.Annotations?.OpenWorldHint == false,
                KernelMcpCatalog.IsReadOnlyTool(tool.Name)));
    }

    [Fact]
    public async Task BoundWorkersAndChildSubagentsReceivePermissionEscalationGuidanceInPrompts()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();

        await ctx.Kernel.SendSessionMessageAsync(
            snapshot.Track.LeadSessionId!,
            new(Content: "Check status", RequestKey: "req-lead-guidance"),
            new InteropPrincipal.Human(),
            CancellationToken.None);
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);

        var leadLaunch = ctx.AgentRuntime.OpenedSessions.Single(s =>
            s.LaunchSpec.SystemPrompt?.Contains("Lead Session", StringComparison.Ordinal) == true);
        Assert.DoesNotContain("If blocked by missing permissions", leadLaunch.LaunchSpec.SystemPrompt!, StringComparison.Ordinal);

        await FlowFixture.AddAsync(ctx.Kernel, snapshot.Track.Id, FlowFixture.Worker("perm-worker", "Run checks"));

        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);

        var workerLaunch = ctx.AgentRuntime.OpenedSessions.Single(s =>
            s.LaunchSpec.SystemPrompt?.Contains("Contract Subagent", StringComparison.Ordinal) == true);
        Assert.Contains("user_ask", workerLaunch.LaunchSpec.SystemPrompt!, StringComparison.Ordinal);
        Assert.Contains("permissionMode", workerLaunch.LaunchSpec.SystemPrompt!, StringComparison.Ordinal);
        Assert.Contains("settles the task", workerLaunch.LaunchSpec.SystemPrompt!, StringComparison.Ordinal);
        var workerTurnPrompt = Assert.Single(workerLaunch.RecordedInputs).Prompt;
        Assert.Contains("user_ask", workerTurnPrompt, StringComparison.Ordinal);
        Assert.Contains("settles the task", workerTurnPrompt, StringComparison.Ordinal);

        await ctx.Kernel.CreateSessionAsync(
            snapshot.Track.Id,
            new CreateSessionRequest(Title: "Helper", Prompt: "Inspect repository"),
            requestKey: "req-helper-guidance",
            caller: new InteropPrincipal.Human(),
            ct: CancellationToken.None);
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);

        var childLaunch = ctx.AgentRuntime.OpenedSessions.Single(s =>
            s.LaunchSpec.SystemPrompt?.Contains("Collaborative Subagent", StringComparison.Ordinal) == true);
        Assert.Contains("user_ask", childLaunch.LaunchSpec.SystemPrompt!, StringComparison.Ordinal);
        Assert.Contains("permissionMode", childLaunch.LaunchSpec.SystemPrompt!, StringComparison.Ordinal);
    }

    [Fact]
    public async Task BoundWorkerWithHostGateReceivesGateGuidanceInBothPrompts()
    {
        await using var ctx = new KernelTestContext(policyVm: new Perga.PolicyVm.PolicyVm());
        ctx.Kernel.Templates.RegisterTemplate("""
            export default defineTemplate({
              id: "host-gate",
              title: "Host Gate",
              inputs: { testProject: { type: "string", default: "Perga.Kernel.Tests" } }
            });
            """);
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync(templateId: "host-gate");
        await FlowFixture.AddAsync(ctx.Kernel, snapshot.Track.Id,
            FlowFixture.Worker("gated-worker", "Implement the change", gate: "dotnet test tests/${inputs.testProject}"));
        await ctx.Kernel.WaitForTrackIdleAsync(snapshot.Track.Id);

        var workerLaunch = Assert.Single(ctx.AgentRuntime.OpenedSessions, s =>
            s.LaunchSpec.SystemPrompt?.Contains("Contract Subagent", StringComparison.Ordinal) == true);
        var initialPrompt = Assert.Single(workerLaunch.RecordedInputs).Prompt;
        foreach (var prompt in new[] { workerLaunch.LaunchSpec.SystemPrompt!, initialPrompt })
        {
            Assert.Contains("The Host automatically runs the configured Host verification gate outside the sandbox after you call `task_done`.", prompt, StringComparison.Ordinal);
            Assert.Contains("do not call `task_fail` for those checks", prompt, StringComparison.Ordinal);
            Assert.Contains("call `task_done` so the Host gate can verify them", prompt, StringComparison.Ordinal);
            Assert.DoesNotContain("If blocked by missing permissions or sandbox restrictions", prompt, StringComparison.Ordinal);
        }

        Assert.Contains("## Host Verification Gate", initialPrompt, StringComparison.Ordinal);
        Assert.Contains("dotnet test tests/Perga.Kernel.Tests", initialPrompt, StringComparison.Ordinal);
        Assert.DoesNotContain("${inputs.testProject}", initialPrompt, StringComparison.Ordinal);
    }
}

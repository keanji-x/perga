using System.Text.RegularExpressions;
using Perga.Contracts;
using Perga.Kernel.Ports;
using Perga.Kernel.Tests.Fakes;

namespace Perga.Kernel.Tests;

public sealed partial class TrackFlowTests
{
    [Theory]
    [InlineData("1s", true)]
    [InlineData("30s", true)]
    [InlineData("15m", true)]
    [InlineData("60m", true)]
    [InlineData("1h", true)]
    [InlineData("3600s", true)]
    [InlineData("3601s", false)]
    [InlineData("61m", false)]
    [InlineData("2h", false)]
    [InlineData("1d", false)]
    [InlineData("never", false)]
    [InlineData("0s", false)]
    public void CommandTimeoutBoundsMatchPublishedSchema(string timeout, bool accepted)
    {
        var (spec, errors) = TrackFlowParser.Parse($$"""
            {"rev":0,"nodes":[{"id":"build","do":{"kind":"run","cmd":"build","timeout":"{{timeout}}" } }]}
            """);
        Assert.Equal(accepted, spec is not null);
        if (accepted)
            Assert.Equal(timeout, Assert.Single(spec!.Nodes).Do.Timeout);
        else
            Assert.Contains("launch detached (nohup/tmux)", Assert.Single(errors, e => e.Path.EndsWith(".timeout")).Suggestion);

        using var schema = ReadPublishedFlowSchema();
        var commandProperties = schema.RootElement.GetProperty("$defs").GetProperty("do").GetProperty("oneOf").EnumerateArray()
            .Select(variant => variant.GetProperty("properties"))
            .Single(properties => properties.GetProperty("kind").GetProperty("const").GetString() == "run" &&
                properties.TryGetProperty("cmd", out _));
        Assert.Equal(accepted, Regex.IsMatch(timeout, commandProperties.GetProperty("timeout").GetProperty("pattern").GetString()!));
    }

    [Theory]
    [InlineData("""{"kind":"run","prompt":"Review","timeout":"30s"}""", "timeout")]
    [InlineData("""{"kind":"run","cmd":" ","prompt":"Review","timeout":"30s"}""", "timeout")]
    [InlineData("""{"kind":"run","cmd":"build","probeTimeout":"30s"}""", "probeTimeout")]
    [InlineData("""{"kind":"wake","session":"lead","prompt":"Review","probeTimeout":"30s"}""", "probeTimeout")]
    public void TimeoutFieldsAreRejectedOnOtherActions(string action, string field)
    {
        var (spec, errors) = TrackFlowParser.Parse($$"""
            {"rev":0,"nodes":[{"id":"entry","do":{{action}} }]}
            """);
        Assert.Null(spec);
        Assert.Contains(errors, error => error.Path == $"$.nodes[0].do.{field}");
    }

    [Theory]
    [InlineData("5s", "10s", true, true)]
    [InlineData("5m", "never", true, true)]
    [InlineData("300s", "5m", true, true)]
    [InlineData("4s", "10s", false, false)]
    [InlineData("301s", "24h", false, false)]
    [InlineData("6m", "24h", false, false)]
    [InlineData("never", "never", false, false)]
    [InlineData("11s", "10s", false, true)]
    public void WatchProbeTimeoutBoundsMatchPublishedSchema(string probeTimeout, string timeout, bool accepted, bool inRange)
    {
        using var schema = ReadPublishedFlowSchema();
        var defs = schema.RootElement.GetProperty("$defs");
        var pattern = defs.GetProperty("watchProbeTimeout").GetProperty("pattern").GetString()!;
        Assert.Equal(inRange, Regex.IsMatch(probeTimeout, pattern));
        var watches = defs.GetProperty("do").GetProperty("oneOf").EnumerateArray()
            .Select(variant => variant.GetProperty("properties"))
            .Where(properties => properties.GetProperty("kind").GetProperty("const").GetString() == "watch").ToArray();
        Assert.Equal(2, watches.Length);
        foreach (var properties in watches)
        {
            Assert.Equal("#/$defs/watchProbeTimeout", properties.GetProperty("probeTimeout").GetProperty("$ref").GetString());
            var probe = properties.TryGetProperty("prChecks", out _) ? "\"prChecks\":1" : "\"cmd\":\"probe\"";
            var (spec, errors) = TrackFlowParser.Parse($$"""
                {"rev":0,"nodes":[{"id":"watch","do":{"kind":"watch",{{probe}},"interval":"5s","timeout":"{{timeout}}","probeTimeout":"{{probeTimeout}}" } }]}
                """);
            Assert.Equal(accepted, spec is not null);
            if (accepted)
                Assert.Equal(probeTimeout, Assert.Single(spec!.Nodes).Do.ProbeTimeout);
            else
                Assert.Contains(errors, error => error.Path == "$.nodes[0].do.probeTimeout");
        }
    }

    [Theory]
    [InlineData("", 300, "5m (default limit)", true)]
    [InlineData(", \"timeout\":\"15m\"", 900, "15m", false)]
    [InlineData(", \"timeout\":\"3600s\"", 3600, "60m (max run limit)", true)]
    public async Task CommandTimeoutIsIndependentOfGate(string timeoutProperty, int seconds, string label, bool gatePasses)
    {
        await using var ctx = new KernelTestContext(options: new KernelOptions
        {
            ActorEvictionSweepInterval = TimeSpan.Zero,
            DefaultHookTimeoutSecs = 7200
        });
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        ctx.CommandRunner.Handler = (request, _) => Task.FromResult(request.Command == "build"
            ? new ShellCommandResult(-1, "", "", TimedOut: true, DurationMs: (long)request.Timeout.TotalMilliseconds)
            : new ShellCommandResult(gatePasses ? 0 : 1, "", "", TimedOut: false, DurationMs: 1));
        var commit = await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 0, Human, content: $$$"""
            {"rev":0,"nodes":[{"id":"run","do":{"kind":"run","cmd":"build","gate":"verify"{{{timeoutProperty}}}}}]}
            """);
        Assert.True(commit.Ok);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));

        Assert.Collection(ctx.CommandRunner.ExecutedCommands,
            command =>
            {
                Assert.Equal("build", command.Command);
                Assert.Equal(TimeSpan.FromSeconds(seconds), command.Timeout);
            },
            gate =>
            {
                Assert.Equal("verify", gate.Command);
                Assert.Equal(TimeSpan.FromSeconds(1800), gate.Timeout);
            });
        var flow = await ctx.Kernel.GetTrackFlowAsync(trackId);
        var run = Assert.Single(flow.Projection.Archived);
        Assert.Equal("blocked", run.Outcome);
        Assert.StartsWith($"Command timed out after {label}.", run.OutcomeSummary);
        Assert.Contains("poll with a watch node", run.OutcomeSummary);
        if (seconds < 3600)
            Assert.Contains("Increase do.timeout (up to 60m)", run.OutcomeSummary);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task LongWatchRetriesProbeTimeoutsAndReleasesWorkspace(bool recovers)
    {
        var clock = new ControllableTimeProvider();
        var interval = TimeSpan.FromSeconds(90);
        var probeTimeoutLabel = recovers ? "5s" : "60s";
        var probeTimeoutSeconds = recovers ? 5 : 60;
        await using var ctx = new KernelTestContext(timeProvider: clock);
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        var firstProbe = new TaskCompletionSource<ShellCommandResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        var attempts = 0;
        ctx.CommandRunner.Handler = (request, ct) =>
        {
            if (request.Command != "probe")
                return Task.FromResult(new ShellCommandResult(0, "", "", false, 1));
            var attempt = Interlocked.Increment(ref attempts);
            if (attempt == 1)
                return firstProbe.Task.WaitAsync(ct);
            if (recovers && attempt == 2)
                return Task.FromResult(new ShellCommandResult(75, "Waiting for readiness", "", false, 1));
            if (recovers && attempt == 4)
                return Task.FromResult(new ShellCommandResult(0, "Ready", "", false, 1));
            return Task.FromResult(new ShellCommandResult(-1, "", "", true, 60_000));
        };
        var startedAt = clock.GetUtcNow();
        var checkAt = startedAt;
        var limit = recovers ? """, "probeTimeout":"5s" """ : "";
        var watchNode = $$$"""{"id":"watch","do":{"kind":"watch","cmd":"probe","interval":"90s","timeout":"24h"{{{limit}}}}}""";
        var commit = await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 0, Human, content: $$"""
            {"rev":0,"nodes":[{{watchNode}}]}
            """);
        Assert.True(commit.Ok);
        await WaitUntilAsync(() => Task.FromResult(Volatile.Read(ref attempts) == 1));

        var addRun = await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 1, Human, content: $$"""
            {"rev":1,"nodes":[
              {{watchNode}},
              {"id":"other","do":{"kind":"run","cmd":"other"} }
            ]}
            """);
        Assert.True(addRun.Ok);
        Assert.DoesNotContain(ctx.CommandRunner.ExecutedCommands, request => request.Command == "other");

        if (recovers)
            clock.Advance(TimeSpan.FromSeconds(probeTimeoutSeconds)); // The actor deadline cancels the runner.
        else
            firstProbe.SetResult(new ShellCommandResult(-1, "", "", true, 60_000)); // The runner reports its own timeout.
        await WaitForRetryAsync($"Probe timed out after {probeTimeoutLabel} (1/3); retrying");
        await WaitUntilAsync(async () => (await ctx.Kernel.GetTrackFlowAsync(trackId)).Projection.Archived.Any(node => node.Id == "other"));
        await AdvanceToNextProbeAsync();

        if (recovers)
        {
            await WaitForRetryAsync("Waiting for readiness");
            await AdvanceToNextProbeAsync();
            await WaitForRetryAsync($"Probe timed out after {probeTimeoutLabel} (1/3); retrying");
            await AdvanceToNextProbeAsync();
        }
        else
        {
            await WaitForRetryAsync("Probe timed out after 60s (2/3); retrying");
            await AdvanceToNextProbeAsync();
        }

        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
        var flow = await ctx.Kernel.GetTrackFlowAsync(trackId);
        var watch = Assert.Single(flow.Projection.Archived, node => node.Id == "watch");
        Assert.Equal(recovers ? "ok" : "blocked", watch.Outcome);
        Assert.Equal(recovers ? "Ready" :
            "Watch 'watch' blocked: probe timed out 3 consecutive times (probeTimeout=60s). Increase do.probeTimeout (up to 5m) or speed up the probe command.",
            watch.OutcomeSummary);
        var probes = ctx.CommandRunner.ExecutedCommands.Where(request => request.Command == "probe").ToArray();
        Assert.Equal(recovers ? 4 : 3, probes.Length);
        Assert.All(probes, request => Assert.Equal(TimeSpan.FromSeconds(probeTimeoutSeconds), request.Timeout));

        Task WaitForRetryAsync(string detail) => WaitUntilAsync(async () =>
        {
            var current = await ctx.Kernel.GetTrackFlowAsync(trackId);
            var node = current.Projection.Nodes.SingleOrDefault(node => node.Id == "watch");
            return node is { Status: "waiting", WatchProgress: { } progress } &&
                progress.Detail == detail &&
                node.ProbeTimeout == probeTimeoutLabel &&
                progress.LastCheckedAtMs == checkAt.ToUnixTimeMilliseconds() &&
                progress.TimeoutAtMs == startedAt.AddHours(24).ToUnixTimeMilliseconds();
        });

        async Task AdvanceToNextProbeAsync()
        {
            checkAt += interval;
            await WaitUntilAsync(() => Task.FromResult(clock.HasTimerDueAt(checkAt)));
            clock.Advance(checkAt - clock.GetUtcNow());
        }
    }

    [Fact]
    public async Task WatchOverallTimeoutClampsProbeAndReportsOverallLimit()
    {
        var clock = new ControllableTimeProvider();
        await using var ctx = new KernelTestContext(timeProvider: clock);
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        ctx.CommandRunner.Handler = async (_, ct) =>
        {
            await Task.Delay(Timeout.InfiniteTimeSpan, ct);
            return new ShellCommandResult(0, "", "", false, 0);
        };
        var commit = await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 0, Human, content: """
            {"rev":0,"nodes":[{"id":"watch","do":{"kind":"watch","cmd":"probe","interval":"5s","timeout":"10s"}}]}
            """);
        Assert.True(commit.Ok);
        await WaitUntilAsync(() => Task.FromResult(!ctx.CommandRunner.ExecutedCommands.IsEmpty));
        Assert.Equal(TimeSpan.FromSeconds(10), Assert.Single(ctx.CommandRunner.ExecutedCommands).Timeout);

        clock.Advance(TimeSpan.FromSeconds(10));
        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
        var flow = await ctx.Kernel.GetTrackFlowAsync(trackId);
        var watch = Assert.Single(flow.Projection.Archived);
        Assert.Equal("blocked", watch.Outcome);
        Assert.Equal("Watch 'watch' timed out after 10s (overall timeout). Increase do.timeout (e.g. '24h' or 'never') if a longer wait is expected.",
            watch.OutcomeSummary);
        Assert.Single(ctx.CommandRunner.ExecutedCommands);
    }
}

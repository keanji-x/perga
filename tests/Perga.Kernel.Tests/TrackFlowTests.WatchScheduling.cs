using System.Text.Json;
using System.Text.RegularExpressions;
using Perga.Contracts;
using Perga.Kernel.Flow;
using Perga.Kernel.Ports;
using Perga.Kernel.Tests.Fakes;

namespace Perga.Kernel.Tests;

public sealed partial class TrackFlowTests
{
    [Theory]
    [InlineData("workspace")]
    [InlineData("sibling")]
    [InlineData("drain")]
    public async Task DeferredWatchProbesWhenBlockerClears(string blocker)
    {
        var clock = new ControllableTimeProvider();
        await using var ctx = new KernelTestContext(timeProvider: clock);
        var trackId = (await ctx.CreateDefaultTrackAsync()).TrackSnap.Track.Id;
        var interval = TimeSpan.FromMinutes(10);
        var tick = clock.GetUtcNow() + interval;
        var sibling = blocker == "sibling";
        var drain = blocker == "drain";
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var held = 0;
        ctx.CommandRunner.Handler = async (request, ct) =>
        {
            if (request.Command == "hold" ||
                (sibling && clock.GetUtcNow() == tick && Interlocked.Exchange(ref held, 1) == 0))
                await release.Task.WaitAsync(ct);
            return new ShellCommandResult(request.Command == "hold" ? 0 : 75, "", "", false, 1);
        };
        var secondWatch = sibling ? """
            ,{"id":"second","do":{"kind":"watch","cmd":"second","interval":"10m"}}
            """ : "";
        Assert.True((await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 0, Human, content: $$$"""
            {"rev":0,"nodes":[{"id":"first","do":{"kind":"watch","cmd":"first","interval":"10m"}}{{{secondWatch}}}]}
            """)).Ok);
        await WaitUntilAsync(() => Task.FromResult(clock.HasTimerDueAt(tick, sibling ? 2 : 1)));
        if (drain)
            ctx.Kernel.DispatchAdmission.SetDraining(true);
        else if (!sibling)
        {
            Assert.True((await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 1, Human, content: """
                {"rev":0,"nodes":[
                    {"id":"first","do":{"kind":"watch","cmd":"first","interval":"10m"}},
                    {"id":"hold","do":{"kind":"run","cmd":"hold","timeout":"15m"}}
                ]}
                """)).Ok);
            await WaitUntilAsync(() => Task.FromResult(ctx.CommandRunner.ExecutedCommands.Any(cmd => cmd.Command == "hold")));
        }

        clock.Advance(interval);
        await WaitUntilAsync(() => Task.FromResult(clock.HasTimerDueAt(tick.AddSeconds(10))));
        Assert.Equal(sibling ? 3 : drain ? 1 : 2, ctx.CommandRunner.ExecutedCommands.Count);

        if (drain)
            ctx.Kernel.DispatchAdmission.SetDraining(false);
        else
            release.SetResult();
        await WaitUntilAsync(async () => (await ctx.Kernel.GetTrackFlowAsync(trackId)).Projection.Nodes
            .Count(node => node.WatchProgress?.LastCheckedAtMs == tick.ToUnixTimeMilliseconds()) == (sibling ? 2 : 1));
    }

    [Fact]
    public async Task DeferredWatchWakePreservesConsecutiveProbeErrorCount()
    {
        var clock = new ControllableTimeProvider();
        await using var ctx = new KernelTestContext(timeProvider: clock);
        var trackId = (await ctx.CreateDefaultTrackAsync()).TrackSnap.Track.Id;
        var interval = TimeSpan.FromMinutes(10);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ctx.CommandRunner.Handler = async (request, ct) =>
        {
            if (request.Command == "hold")
            {
                await release.Task.WaitAsync(ct);
                return new ShellCommandResult(0, "", "", false, 1);
            }
            return new ShellCommandResult(-1, "", "", true, 60_000);
        };
        Assert.True((await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 0, Human, content: """
            {"rev":0,"nodes":[{"id":"watch","do":{"kind":"watch","cmd":"probe","interval":"10m","timeout":"24h"}}]}
            """)).Ok);
        var tick1 = clock.GetUtcNow() + interval;
        await WaitUntilAsync(() => Task.FromResult(clock.HasTimerDueAt(tick1)));
        clock.Advance(interval);
        var tick2 = tick1 + interval;
        await WaitUntilAsync(() => Task.FromResult(clock.HasTimerDueAt(tick2)));

        Assert.True((await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 1, Human, content: """
            {"rev":1,"nodes":[
                {"id":"watch","do":{"kind":"watch","cmd":"probe","interval":"10m","timeout":"24h"}},
                {"id":"hold","do":{"kind":"run","cmd":"hold","timeout":"15m"}}
            ]}
            """)).Ok);
        await WaitUntilAsync(() => Task.FromResult(ctx.CommandRunner.ExecutedCommands.Any(cmd => cmd.Command == "hold")));

        clock.Advance(interval);
        await WaitUntilAsync(() => Task.FromResult(clock.HasTimerDueAt(tick2.AddSeconds(10))));
        release.SetResult();

        await ctx.Kernel.WaitForTrackIdleAsync(trackId).WaitAsync(TimeSpan.FromSeconds(5));
        var archived = Assert.Single((await ctx.Kernel.GetTrackFlowAsync(trackId)).Projection.Archived, n => n.Id == "watch");
        Assert.Equal("blocked", archived.Outcome);
        Assert.Equal(3, ctx.CommandRunner.ExecutedCommands.Count(cmd => cmd.Command == "probe"));
    }

    [Theory]
    [InlineData("1s", "", true, true)]
    [InlineData("24h", ",\"timeout\":\"never\"", true, true)]
    [InlineData("86400s", ",\"timeout\":\"2d\"", true, true)]
    [InlineData("1440m", ",\"timeout\":\"2d\"", true, true)]
    [InlineData("0s", "", false, false)]
    [InlineData("01s", "", false, false)]
    [InlineData("1d", ",\"timeout\":\"never\"", false, false)]
    [InlineData(" 1s", "", false, false)]
    [InlineData("86401s", ",\"timeout\":\"never\"", false, false)]
    [InlineData("1441m", ",\"timeout\":\"never\"", false, false)]
    [InlineData("25h", ",\"timeout\":\"never\"", false, false)]
    [InlineData("60m", "", true, false)]
    [InlineData("2m", ",\"timeout\":\"1m\"", true, false)]
    public void InitialDelayRespectsSchemaBoundsAndEffectiveTimeout(string delay, string options, bool inRange, bool accepted)
    {
        using var schema = ReadPublishedFlowSchema();
        var defs = schema.RootElement.GetProperty("$defs");
        Assert.Equal(inRange, Regex.IsMatch(delay, defs.GetProperty("watchInitialDelay").GetProperty("pattern").GetString()!));
        var actions = defs.GetProperty("do").GetProperty("oneOf").EnumerateArray()
            .Select(variant => variant.GetProperty("properties")).ToArray();
        Assert.Equal(2, actions.Count(properties => properties.TryGetProperty("initialDelay", out _)));
        foreach (var properties in actions.Where(p => p.GetProperty("kind").GetProperty("const").GetString() == "watch"))
        {
            Assert.Equal("#/$defs/watchInitialDelay", properties.GetProperty("initialDelay").GetProperty("$ref").GetString());
            var probe = properties.TryGetProperty("prChecks", out _) ? "\"prChecks\":1" : "\"cmd\":\"probe\"";
            var (spec, errors) = TrackFlowParser.Parse($$"""
                {"rev":0,"nodes":[{"id":"watch","do":{"kind":"watch",{{probe}},"initialDelay":{{JsonSerializer.Serialize(delay)}}{{options}} } }]}
                """);
            if (accepted)
            {
                Assert.Empty(errors);
                Assert.Equal(delay, Assert.Single(spec!.Nodes).Do.InitialDelay);
                var serialized = TrackFlowSerializer.SerializeCanonical(spec);
                Assert.Equal(delay, Assert.Single(TrackFlowParser.Parse(serialized).Spec!.Nodes).Do.InitialDelay);
            }
            else
            {
                Assert.Null(spec);
                Assert.Contains(errors, error => error.Path == "$.nodes[0].do.initialDelay");
            }
        }
    }

    [Theory]
    [InlineData("""{"kind":"run","cmd":"build","initialDelay":"30s"}""")]
    [InlineData("""{"kind":"wake","session":"lead","prompt":"Review","initialDelay":"30s"}""")]
    [InlineData("""{"kind":"track","prompt":"Review","initialDelay":"30s"}""")]
    [InlineData("""{"kind":"watch","cmd":"probe","initialDelay":null}""")]
    public void InitialDelayRejectsNonWatchActionsAndNull(string action)
    {
        var (spec, errors) = TrackFlowParser.Parse($$"""
            {"rev":0,"nodes":[{"id":"entry","do":{{action}} }]}
            """);
        Assert.Null(spec);
        Assert.Contains(errors, error => error.Path == "$.nodes[0].do.initialDelay");
    }

    [Theory]
    [InlineData("automatic")]
    [InlineData("manual")]
    [InlineData("repeating")]
    public async Task WatchInitialDelayAppliesBeforeFirstProbeOnly(string mode)
    {
        var clock = new ControllableTimeProvider();
        await using var ctx = new KernelTestContext(timeProvider: clock);
        var trackId = (await ctx.CreateDefaultTrackAsync()).TrackSnap.Track.Id;
        var repeat = mode == "repeating" ? "true" : "false";
        var firstDue = clock.GetUtcNow().AddMinutes(2);

        var commit = await ctx.Kernel.CommitTrackFlowAsync(trackId, false, 0, Human, content: $$"""
            {"rev":0,"nodes":[{"id":"watch","do":{"kind":"watch","cmd":"probe","interval":"10m","initialDelay":"2m","repeat":{{repeat}} } }]}
            """);
        Assert.True(commit.Ok);
        await WaitUntilAsync(() => Task.FromResult(clock.HasTimerDueAt(firstDue)));
        var waiting = Assert.Single((await ctx.Kernel.GetTrackFlowAsync(trackId)).Projection.Nodes);
        Assert.Equal("2m", waiting.InitialDelay);
        Assert.Equal("Waiting 2m before first probe...", waiting.WatchProgress!.Detail);
        Assert.Null(waiting.WatchProgress.LastCheckedAtMs);

        clock.Advance(TimeSpan.FromSeconds(119));
        Assert.Empty(ctx.CommandRunner.ExecutedCommands);
        if (mode == "manual")
        {
            var control = await ctx.Kernel.ControlTrackFlowNodeAsync(trackId, "watch", new("probe"), Human, default);
            Assert.Equal("probing_now", control.Effect);
            Assert.Equal(waiting.WatchProgress.TimeoutAtMs, control.Node.WatchProgress!.TimeoutAtMs);
        }
        else
            clock.Advance(TimeSpan.FromSeconds(1));
        await WaitUntilAsync(() => Task.FromResult(ctx.CommandRunner.ExecutedCommands.Count == 1));

        if (mode == "repeating")
        {
            var nextDue = firstDue.AddMinutes(10);
            await WaitUntilAsync(() => Task.FromResult(clock.HasTimerDueAt(nextDue)));
            clock.Advance(TimeSpan.FromMinutes(10));
            await WaitUntilAsync(() => Task.FromResult(ctx.CommandRunner.ExecutedCommands.Count == 2));
        }
    }
}

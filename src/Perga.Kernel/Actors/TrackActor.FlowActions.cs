using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Flow;
using Perga.Kernel.Internal;
using Perga.Kernel.Ports;
using Perga.Kernel.Tasks;
using Perga.VcsKit;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    private const int MaxConsecutiveWatchProbeErrors = 3;

    private async Task StartFlowTrackRunCoreAsync(TaskDto task, CancellationToken ct)
    {
        var admission = _options.DispatchAdmission.TryEnter();
        if (admission is null) return;

        var parent = _track;
        var lead = parent.LeadSessionId is { } leadId ? _sessions.GetValueOrDefault(leadId) : null;
        var running = task;
        EventEnvelopeDto? evt = null;
        try
        {
            // The action (including the prompt) must replay unchanged if the host stops before settlement.
            if (task.Status != TaskRunStatus.Running)
            {
                var node = GetLiveFlowSpecCore().Nodes.First(n => n.Id == task.TaskKey);
                var action = FlowTrackAction.Interpolate(node, InterpolateFlowTextCore);
                var now = NowMs();
                running = task with
                {
                    RunCount = checked(task.RunCount + 1),
                    Status = TaskRunStatus.Running,
                    StatusDetail = null,
                    Outcome = FlowOutcome.None,
                    OutcomeSummary = null,
                    Meta = JsonHelpers.ToElement(action),
                    StartedAtMs = now,
                    FinishedAtMs = null,
                    UpdatedAtMs = now
                };
                evt = _taskCoordinator.CreateTaskUpdatedEventCore(now);
                await _eventHub.EnsureInitializedFromStoreAsync(_store, ct).ConfigureAwait(false);
                await _store.UpsertTaskAsync(running, evt, ct).ConfigureAwait(false);
                _taskCoordinator.ReplaceTaskInMemoryCore(running);
            }

            var runCts = CancellationTokenSource.CreateLinkedTokenSource(_actorShutdownCts.Token);
            var active = new TrackTasks.ActiveTaskRunState(task.Id, running.RunCount, null, runCts);
            _taskCoordinator.RegisterActiveRun(active);
            var runToken = runCts.Token;
            active.Execution = TrackBackgroundJob(async () =>
            {
                using (admission)
                    await RunFlowTrackInBackgroundAsync(parent, lead, running, runToken).ConfigureAwait(false);
            });
        }
        catch
        {
            admission.Dispose();
            throw;
        }

        if (evt is not null)
        {
            await TryDropClaimedJoinWakesCoreAsync(running, ct).ConfigureAwait(false);
            try
            {
                await _eventHub.PublishSyncedAfterStoreWriteAsync(_store, evt, _actorShutdownCts.Token).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                System.Diagnostics.Trace.TraceWarning("Could not publish Track spawn startup for task {0}: {1}", task.Id, ex);
            }
        }
    }

    private async Task RunFlowTrackInBackgroundAsync(TrackDto parent, AgentSessionDto? lead, TaskDto running, CancellationToken ct)
    {
        TrackDto? child = null;
        string? error = null;
        try
        {
            var action = JsonHelpers.Deserialize<FlowDoSpecDto>(running.Meta!.Value)!;
            child = await _flowTrackSpawner.SpawnAsync(parent, lead, running.Id, running.RunCount, action, ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return;
        }
        catch (Exception ex)
        {
            error = ex.Message;
        }

        if (_actorShutdownCts.IsCancellationRequested) return;

        await EnqueueAsync(async _ =>
        {
            if (!_taskCoordinator.TryGetActiveRun(running.Id, out var active) ||
                active.Settling || active.RunCount != running.RunCount)
                return;

            var now = NowMs();
            var settled = _taskCoordinator.RequireTaskCore(running.Id) with
            {
                Status = child is not null ? TaskRunStatus.Done : TaskRunStatus.Failed,
                Outcome = child is not null ? FlowOutcome.Ok : FlowOutcome.Attention,
                OutcomeSummary = child is not null ? $"Created Track '{child.Title}' ({child.Id})." : error,
                StatusDetail = error,
                Meta = child is not null ? JsonHelpers.ToElement(new { childTrackId = child.Id, childTrackTitle = child.Title }) : null,
                FinishedAtMs = now,
                UpdatedAtMs = now
            };
            await _taskCoordinator.PersistAndEmitTaskSettlementCoreAsync(settled, now, CancellationToken.None,
                activeRun: active).ConfigureAwait(false);
            await OnTaskSettledFlowHookCoreAsync(settled, CancellationToken.None).ConfigureAwait(false);
        }, CancellationToken.None).ConfigureAwait(false);
    }

    // ------------------- Flow `wake` and `watch` Runners -------------------

    private async Task<bool> StartFlowWakeRunCoreAsync(TaskDto task, CancellationToken ct)
    {
        var node = GetLiveFlowSpecCore().Nodes.FirstOrDefault(n => string.Equals(n.Id, task.TaskKey, StringComparison.Ordinal));
        var targetSpec = node?.Do.Session;
        var targetSessionId = string.Equals(targetSpec, "lead", StringComparison.Ordinal)
            ? _track.LeadSessionId
            : targetSpec;

        if (string.IsNullOrWhiteSpace(targetSessionId) ||
            !_sessions.TryGetValue(targetSessionId, out var targetSession) ||
            targetSession.ArchivedAtMs is not null)
        {
            var failNow = NowMs();
            var failed = task with
            {
                Status = TaskRunStatus.Failed,
                RunCount = checked(task.RunCount + 1),
                Outcome = FlowOutcome.Blocked,
                OutcomeSummary = $"Wake target session '{targetSpec ?? "lead"}' is unavailable.",
                StatusDetail = $"Wake target session '{targetSpec ?? "lead"}' is unavailable.",
                FinishedAtMs = failNow,
                UpdatedAtMs = failNow
            };
            await _taskCoordinator.PersistAndEmitTaskSettlementCoreAsync(failed, failNow, ct).ConfigureAwait(false);
            await OnTaskSettledFlowHookCoreAsync(failed, ct).ConfigureAwait(false);
            return false;
        }

        if (_scheduler.IsOccupied(targetSession))
        {
            // Target session is busy; retry once its current turn settles.
            return true;
        }

        var now = NowMs();
        var nextRunCount = checked(task.RunCount + 1);
        var prompt = InterpolateFlowTextCore(node?.Do.Prompt ?? task.GoalOrCmd) ?? task.GoalOrCmd;
        var runningTask = task with
        {
            SessionId = targetSessionId,
            RunCount = nextRunCount,
            Status = TaskRunStatus.Running,
            StatusDetail = null,
            Outcome = FlowOutcome.None,
            OutcomeSummary = null,
            StartedAtMs = now,
            FinishedAtMs = null,
            UpdatedAtMs = now
        };

        var admission = _options.DispatchAdmission.TryEnter();
        if (admission is null) return true;
        var evt = _taskCoordinator.CreateTaskUpdatedEventCore(now);
        try
        {
            await _eventHub.EnsureInitializedFromStoreAsync(_store, ct).ConfigureAwait(false);
            await _store.UpsertTaskAsync(runningTask, evt, ct).ConfigureAwait(false);
            _taskCoordinator.ReplaceTaskInMemoryCore(runningTask);
        }
        catch
        {
            admission.Dispose();
            throw;
        }
        var runCts = CancellationTokenSource.CreateLinkedTokenSource(_actorShutdownCts.Token);
        var active = new TrackTasks.ActiveTaskRunState(task.Id, nextRunCount, null, runCts);
        _taskCoordinator.RegisterActiveRun(active);

        var reservation = Guid.NewGuid();
        _scheduler.Reserve(targetSessionId, reservation);
        var runToken = runCts.Token;

        active.Execution = TrackBackgroundJob(async () =>
        {
            using (admission)
            {
                await RunFlowWakeInBackgroundAsync(runningTask, targetSessionId, prompt, reservation, runToken)
                    .ConfigureAwait(false);
            }
        });

        await TryDropClaimedJoinWakesCoreAsync(runningTask, ct).ConfigureAwait(false);
        try
        {
            await _eventHub.PublishSyncedAfterStoreWriteAsync(_store, evt, _actorShutdownCts.Token).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            System.Diagnostics.Trace.TraceWarning("Could not publish wake startup for task {0}: {1}", task.Id, ex);
        }
        return true;
    }

    private async Task RunFlowWakeInBackgroundAsync(
        TaskDto runningTask,
        string targetSessionId,
        string prompt,
        Guid reservation,
        CancellationToken ct)
    {
        SessionTurnDto? turn = null;
        string? errorMessage = null;
        try
        {
            var work = new FlowWakeWorkItem(this, targetSessionId, prompt, reservation, runningTask.Id, runningTask.TriggerRunKey);
            turn = await _turnRunner.RunAsync(work, ct, alreadyAdmitted: true).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return;
        }
        catch (Exception ex)
        {
            errorMessage = ex.Message;
        }
        finally
        {
            if (!_actorShutdownCts.IsCancellationRequested)
            {
                await EnqueueAsync(_ =>
                {
                    if (_scheduler.TryGetReservation(targetSessionId, out var held) && held == reservation)
                    {
                        _scheduler.ReleaseReservation(targetSessionId);
                    }

                    return Task.CompletedTask;
                }, CancellationToken.None).ConfigureAwait(false);
            }
        }

        if (_actorShutdownCts.IsCancellationRequested)
        {
            return;
        }

        await EnqueueAsync(async _ =>
        {
            var taskId = runningTask.Id;
            if (!_taskCoordinator.TryGetActiveRun(taskId, out var active) || active.RunCount != runningTask.RunCount || active.Settling)
            {
                return;
            }

            var now = NowMs();
            var current = _taskCoordinator.RequireTaskCore(taskId);
            var succeeded = errorMessage is null && turn is { Status: "completed" };
            var settled = current with
            {
                Status = succeeded ? TaskRunStatus.Done : TaskRunStatus.Failed,
                Outcome = succeeded ? FlowOutcome.Ok : FlowOutcome.Attention,
                OutcomeSummary = succeeded ? "Wake turn completed." : (errorMessage ?? turn?.ErrorText ?? "Wake turn failed."),
                StatusDetail = succeeded ? null : (errorMessage ?? turn?.ErrorText ?? "Wake turn failed."),
                FinishedAtMs = now,
                UpdatedAtMs = now
            };
            await _taskCoordinator.PersistAndEmitTaskSettlementCoreAsync(settled, now, CancellationToken.None,
                activeRun: active).ConfigureAwait(false);
            await OnTaskSettledFlowHookCoreAsync(settled, CancellationToken.None).ConfigureAwait(false);
            if (targetSessionId != _track.LeadSessionId)
                await PokeSessionCoreAsync(targetSessionId).ConfigureAwait(false);
        }, CancellationToken.None).ConfigureAwait(false);
    }

    private async Task<bool> StartFlowWatchRunCoreAsync(TaskDto task, MountedWorkspace mounted, CancellationToken ct)
    {
        var node = GetLiveFlowSpecCore().Nodes.FirstOrDefault(n => string.Equals(n.Id, task.TaskKey, StringComparison.Ordinal));
        if (node is null)
        {
            return false;
        }

        var now = NowMs();
        var repeat = FlowConstants.IsRepeatingWatch(node);
        var priorProgress = task.Status == TaskRunStatus.Running ? TrackFlowProjector.ExtractPersistedWatchProgress(task) : null;
        var timeoutSeconds = FlowConstants.WatchTimeoutSeconds(node.Do);
        var initialDelay = !repeat || task.RunCount == 0 ? FlowConstants.WatchInitialDelay(node.Do) : null;
        var initialProgress = priorProgress ?? new FlowWatchProgressDto(
            ProbeKind: node.Do.PrChecks.HasValue ? "prChecks" : "cmd",
            Label: node.Do.PrChecks is { } pr ? $"PR #{pr}" : (node.Title ?? node.Id),
            PassedChecks: null, TotalChecks: null, LastCheckedAtMs: null,
            StartedAtMs: now, TimeoutAtMs: timeoutSeconds is { } seconds ? now + (long)(seconds * 1000) : null,
            Detail: initialDelay is not null ? $"Waiting {node.Do.InitialDelay} before first probe..." : "Starting probe...");

        var runningTask = task;
        EventEnvelopeDto? evt = null;
        if (priorProgress is null)
        {
            runningTask = task with
            {
                RunCount = repeat ? task.RunCount : checked(task.RunCount + 1),
                Status = TaskRunStatus.Running,
                StatusDetail = null,
                Outcome = FlowOutcome.None,
                OutcomeSummary = null,
                Meta = JsonHelpers.ToElement(new { watchProgress = initialProgress }),
                StartedAtMs = now,
                FinishedAtMs = null,
                UpdatedAtMs = now
            };
            evt = _taskCoordinator.CreateTaskUpdatedEventCore(now);
            await _eventHub.EnsureInitializedFromStoreAsync(_store, ct).ConfigureAwait(false);
            await _store.UpsertTaskAsync(runningTask, evt, ct).ConfigureAwait(false);
            _taskCoordinator.ReplaceTaskInMemoryCore(runningTask);
        }

        var watchCts = CancellationTokenSource.CreateLinkedTokenSource(_actorShutdownCts.Token);
        var watchState = new ActiveWatchState(task.Id, node.Id, watchCts,
            isCommandWatch: !node.Do.PrChecks.HasValue, repeat, initialProgress)
        {
            LastPersistedCheckAtMs = priorProgress?.LastCheckedAtMs is not null ? task.UpdatedAtMs : null
        };
        _activeWatches[task.Id] = watchState;

        var interpolatedCmd = InterpolateFlowTextCore(node.Do.Cmd);
        var interpolatedRepo = InterpolateFlowTextCore(node.Do.Repo);
        var interpolatedHeadSha = InterpolateFlowTextCore(node.Do.HeadSha);
        var cwd = mounted.MergedCwd;

        var watchToken = watchCts.Token;
        watchState.Execution = TrackBackgroundJob(() => RunWatchProbeLoopAsync(
            watchState, node.Do, initialDelay, interpolatedRepo, interpolatedHeadSha, interpolatedCmd, cwd, watchToken));

        if (task.Status != TaskRunStatus.Running)
            await TryDropClaimedJoinWakesCoreAsync(runningTask, ct).ConfigureAwait(false);
        if (evt is not null)
        {
            try
            {
                await _eventHub.PublishSyncedAfterStoreWriteAsync(_store, evt, _actorShutdownCts.Token).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                System.Diagnostics.Trace.TraceWarning("Could not publish watch startup for task {0}: {1}", task.Id, ex);
            }
        }
        return true;
    }

    private async Task RunWatchProbeLoopAsync(
        ActiveWatchState watchState,
        FlowDoSpecDto action,
        TimeSpan? initialDelay,
        string? repo,
        string? expectedHeadSha,
        string? cmd,
        string workspaceCwd,
        CancellationToken ct)
    {
        var interval = FlowConstants.WatchInterval(action);
        var deferredRetry = TimeSpan.FromMilliseconds(Math.Min(interval.TotalMilliseconds, 10_000));
        var probeTimeout = FlowConstants.WatchProbeTimeout(action);
        var probeTimeoutLabel = action.ProbeTimeout?.Trim() ?? FlowSyntax.DefaultWatchProbeTimeout;
        var timeoutAtMs = watchState.Progress.TimeoutAtMs ?? long.MaxValue;
        var consecutiveProbeErrors = 0;
        var consecutiveProbeTimeouts = 0;
        try
        {
            if (watchState.Progress.LastCheckedAtMs is { } lastCheck)
                await WaitForNextWatchProbeAsync(watchState, lastCheck, interval, timeoutAtMs, ct).ConfigureAwait(false);
            else if (initialDelay is { } delay && watchState.Progress.StartedAtMs is { } startedAtMs)
                await WaitForNextWatchProbeAsync(watchState, startedAtMs, delay, timeoutAtMs, ct).ConfigureAwait(false);

            while (!ct.IsCancellationRequested && NowMs() < timeoutAtMs)
            {
                if (watchState.BeginProbe())
                    consecutiveProbeErrors = consecutiveProbeTimeouts = 0;

                var checkNow = NowMs();
                FlowOutcome? outcome = null;
                string? summary = null;
                var progress = watchState.Progress;
                var probed = false;
                string? terminalProbeDetail = null;
                using (var admission = _options.DispatchAdmission.TryEnter())
                {
                    if (admission is null)
                    {
                        watchState.MarkDeferred();
                        // Drain may have cleared before the scheduler could see the deferral.
                        if (!_options.DispatchAdmission.Draining)
                            watchState.WakeIfDeferred();
                    }
                    else if (!watchState.IsCommandWatch || await TryEnterWatchProbeCoreAsync(watchState, timeoutAtMs, ct).ConfigureAwait(false))
                    {
                        checkNow = NowMs();
                        if (checkNow >= timeoutAtMs)
                            break;
                        probed = true;
                        var budget = TimeSpan.FromMilliseconds(Math.Min(timeoutAtMs - checkNow, probeTimeout.TotalMilliseconds));
                        using var deadline = new CancellationTokenSource(budget, _timeProvider);
                        using var probe = CancellationTokenSource.CreateLinkedTokenSource(ct, deadline.Token);
                        var probeTimedOut = false;
                        string? probeError = null;
                        try
                        {
                            var result = action.PrChecks is { } pr
                                ? await EvaluatePrChecksProbeAsync(pr, repo ?? workspaceCwd, expectedHeadSha, progress, checkNow, probe.Token)
                                    .ConfigureAwait(false)
                                : await EvaluateCmdProbeAsync(cmd!, workspaceCwd, progress, checkNow, budget, probe.Token)
                                    .ConfigureAwait(false);
                            if (result is { } completed)
                                (outcome, summary, progress) = completed;
                            else
                                probeTimedOut = true;
                        }
                        catch (OperationCanceledException) when (deadline.IsCancellationRequested && !ct.IsCancellationRequested)
                        {
                            probeTimedOut = true;
                        }
                        catch (Exception ex) when (ex is not OperationCanceledException && !_actorShutdownCts.IsCancellationRequested)
                        {
                            probeError = ex.Message;
                        }

                        consecutiveProbeTimeouts = probeTimedOut ? consecutiveProbeTimeouts + 1 : 0;
                        if (!probeTimedOut && probeError is null)
                        {
                            consecutiveProbeErrors = 0;
                        }
                        else
                        {
                            consecutiveProbeErrors++;
                            var detail = probeTimedOut ? $"Probe timed out after {probeTimeoutLabel}" : probeError!;
                            progress = progress with
                            {
                                LastCheckedAtMs = checkNow,
                                Detail = probeTimedOut
                                    ? $"{detail} ({consecutiveProbeErrors}/{MaxConsecutiveWatchProbeErrors}); retrying"
                                    : $"Transient probe error ({consecutiveProbeErrors}/{MaxConsecutiveWatchProbeErrors}): {detail}"
                            };
                            if (consecutiveProbeErrors >= MaxConsecutiveWatchProbeErrors)
                            {
                                outcome = FlowOutcome.Blocked;
                                summary = consecutiveProbeTimeouts == consecutiveProbeErrors
                                    ? $"Watch '{watchState.NodeId}' blocked: probe timed out {consecutiveProbeErrors} consecutive times (probeTimeout={probeTimeoutLabel}). Increase do.probeTimeout (up to 5m) or speed up the probe command."
                                    : $"Watch probe error after {consecutiveProbeErrors} consecutive failures: {detail}";
                                terminalProbeDetail = probeTimedOut ? summary : detail;
                            }
                        }
                    }
                }
                ct.ThrowIfCancellationRequested();
                if (NowMs() >= timeoutAtMs)
                    break;

                if (outcome is { } finalOutcome)
                {
                    var finalProgress = terminalProbeDetail is null ? progress : progress with { Detail = terminalProbeDetail };
                    if (await SettleWatchAsync(watchState, finalOutcome, summary, finalProgress, terminalProbeDetail is not null).ConfigureAwait(false))
                        return;
                }
                if (probed && (outcome is null || terminalProbeDetail is not null))
                    await UpdateWatchProgressAsync(watchState, progress).ConfigureAwait(false);

                watchState.EndProbe();
                await WaitForNextWatchProbeAsync(watchState, checkNow, probed ? interval : deferredRetry, timeoutAtMs, ct).ConfigureAwait(false);
            }

            if (!ct.IsCancellationRequested)
            {
                var overallTimeoutLabel = FlowSyntax.WatchTimeout(action).Trim();
                var summary = $"Watch '{watchState.NodeId}' timed out after {overallTimeoutLabel} (overall timeout). Increase do.timeout (e.g. '24h' or 'never') if a longer wait is expected.";
                await SettleWatchAsync(watchState, FlowOutcome.Blocked, summary, watchState.Progress with { Detail = summary })
                    .ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
        }
        catch (Exception ex) when (!_actorShutdownCts.IsCancellationRequested)
        {
            await SettleWatchAsync(watchState, FlowOutcome.Blocked, $"Watch probe error: {ex.Message}", watchState.Progress with { Detail = ex.Message })
                .ConfigureAwait(false);
        }
    }

    private Task WaitForNextWatchProbeAsync(ActiveWatchState watch, long checkAtMs, TimeSpan interval, long timeoutAtMs, CancellationToken ct)
    {
        var nextCheckAtMs = Math.Min(timeoutAtMs, checkAtMs + (long)interval.TotalMilliseconds);
        return watch.SleepAsync(token => WaitUntilWatchTimeAsync(nextCheckAtMs, token), ct);
    }

    private async Task WaitUntilWatchTimeAsync(long atMs, CancellationToken ct)
    {
        while (atMs - NowMs() is > 0 and var delayMs)
            await Task.Delay(TimeSpan.FromMilliseconds(Math.Min(delayMs, uint.MaxValue - 1L)), _timeProvider, ct)
                .ConfigureAwait(false);
    }

    private Task<bool> TryEnterWatchProbeCoreAsync(ActiveWatchState watch, long timeoutAtMs, CancellationToken ct) =>
        EnqueueAsync(_ =>
        {
            if (ct.IsCancellationRequested || NowMs() >= timeoutAtMs ||
                _closingTrack || _deletingTrack || _track.ClosedAtMs is not null)
                return Task.FromResult(false);

            if (_policyUnavailableReason is not null || IsWatchWorkspaceOccupiedCore() ||
                (watch.Repeat && HasActiveDescendantCore(watch.NodeId)))
            {
                watch.MarkDeferred();
                return Task.FromResult(false);
            }

            watch.HoldsWorkspace = true;
            return Task.FromResult(true);
        }, ct);

    private bool IsWatchWorkspaceOccupiedCore() =>
        _activeWatches.Values.Any(watch => watch.HoldsWorkspace) ||
        _taskCoordinator.HasCanceledRunStillSettling() ||
        _taskCoordinator.Snapshot().Any(task => task.ArchivedAtMs is null &&
            task.Status is TaskRunStatus.Running or TaskRunStatus.Verifying &&
            !TaskGraphScheduler.IsWorkspaceLockExempt(task) &&
            !(task.Kind == "flow_watch" && FlowConstants.IsFlowTask(task)));

    private void WakeDeferredWatchesCore()
    {
        if (_activeWatches.Count == 0) return;
        var canProbeWorkspace = _policyUnavailableReason is null && !IsWatchWorkspaceOccupiedCore();
        foreach (var watch in _activeWatches.Values)
            if (!watch.IsCommandWatch || canProbeWorkspace)
                watch.WakeIfDeferred();
    }

    private async Task<(FlowOutcome? Outcome, string? Summary, FlowWatchProgressDto Progress)?> EvaluateCmdProbeAsync(
        string cmd,
        string cwd,
        FlowWatchProgressDto prevProgress,
        long checkNow,
        TimeSpan probeTimeout,
        CancellationToken ct)
    {
        var res = await EffectiveCommandRunner.RunAsync(
            new ShellCommandRequest(cmd, cwd, probeTimeout, OutputTailChars: TrackTasks.TaskOutputTailChars),
            ct).ConfigureAwait(false);

        if (res.TimedOut)
            return null;

        var tail = FlowConstants.ExtractTailLine(res.Stdout, res.Stderr);
        if (res.ExitCode == 0)
        {
            var summary = tail ?? "Command probe succeeded (exit 0).";
            return (FlowOutcome.Ok, summary, prevProgress with { LastCheckedAtMs = checkNow, Detail = summary });
        }

        if (res.ExitCode == 75)
        {
            // EX_TEMPFAIL: continue polling silently
            var detail = tail ?? "Waiting (exit 75)...";
            return (null, null, prevProgress with { LastCheckedAtMs = checkNow, Detail = detail });
        }

        var failSummary = tail ?? $"Command probe exited with code {res.ExitCode}.";
        return (FlowOutcome.Attention, failSummary, prevProgress with { LastCheckedAtMs = checkNow, Detail = failSummary });
    }

    private async Task<(FlowOutcome? Outcome, string? Summary, FlowWatchProgressDto Progress)> EvaluatePrChecksProbeAsync(
        int prNumber,
        string repoOrPath,
        string? expectedHeadSha,
        FlowWatchProgressDto prevProgress,
        long checkNow,
        CancellationToken ct)
    {
        var forge = Env.Forge;
        if (forge is null)
        {
            const string msg = "GitHub forge service is not configured on this execution target.";
            return (FlowOutcome.Blocked, msg, prevProgress with { LastCheckedAtMs = checkNow, Detail = msg });
        }

        var status = expectedHeadSha is null
            ? await forge.GetPrChecksAsync(repoOrPath, prNumber, ct).ConfigureAwait(false)
            : await forge.GetPrChecksSnapshotAsync(repoOrPath, prNumber, ct).ConfigureAwait(false);
        var total = status.Checks.Count;
        var passed = status.Checks.Count(c =>
            string.Equals(c.Status, "completed", StringComparison.OrdinalIgnoreCase) &&
            c.Conclusion is not null &&
            (c.Conclusion.Equals("success", StringComparison.OrdinalIgnoreCase) ||
             c.Conclusion.Equals("neutral", StringComparison.OrdinalIgnoreCase) ||
             c.Conclusion.Equals("skipped", StringComparison.OrdinalIgnoreCase)));
        var failedChecks = status.Checks
            .Where(c => c.Conclusion is not null &&
                        (c.Conclusion.Equals("failure", StringComparison.OrdinalIgnoreCase) ||
                         c.Conclusion.Equals("timed_out", StringComparison.OrdinalIgnoreCase) ||
                         c.Conclusion.Equals("cancelled", StringComparison.OrdinalIgnoreCase) ||
                         c.Conclusion.Equals("action_required", StringComparison.OrdinalIgnoreCase) ||
                         c.Conclusion.Equals("startup_failure", StringComparison.OrdinalIgnoreCase) ||
                         c.Conclusion.Equals("stale", StringComparison.OrdinalIgnoreCase)))
            .Select(c => c.Name)
            .ToArray();

        var progress = prevProgress with
        {
            PassedChecks = passed,
            TotalChecks = total,
            LastCheckedAtMs = checkNow
        };

        if (!string.IsNullOrWhiteSpace(expectedHeadSha) &&
            !string.Equals(status.HeadSha, expectedHeadSha, StringComparison.OrdinalIgnoreCase) &&
            !status.HeadSha.StartsWith(expectedHeadSha, StringComparison.OrdinalIgnoreCase))
        {
            return (null, null, progress with
            {
                Detail = $"Waiting for headSha {expectedHeadSha} (current: {(string.IsNullOrEmpty(status.HeadSha) ? "unknown" : status.HeadSha)})"
            });
        }

        if (total == 0)
        {
            return (null, null, progress with { Detail = $"Waiting for checks on PR #{prNumber}..." });
        }

        if (failedChecks.Length > 0)
        {
            var summary = $"PR #{prNumber} check failed: {string.Join(", ", failedChecks)}";
            return (FlowOutcome.Attention, summary, progress with { Detail = summary });
        }

        if (status.AllCompleted && status.AllGreen)
        {
            var summary = $"PR #{prNumber} all {total} checks passed.";
            return (FlowOutcome.Ok, summary, progress with { Detail = summary });
        }

        if (status.AllCompleted && !status.AllGreen)
        {
            var summary = $"PR #{prNumber} checks completed with failures ({passed}/{total} passed).";
            return (FlowOutcome.Attention, summary, progress with { Detail = summary });
        }

        return (null, null, progress with { Detail = $"{passed}/{total} checks passed" });
    }

    private async Task UpdateWatchProgressAsync(ActiveWatchState watchState, FlowWatchProgressDto progress)
    {
        if (_actorShutdownCts.IsCancellationRequested) return;
        await EnqueueAsync(async _ =>
        {
            if (!_activeWatches.TryGetValue(watchState.TaskId, out var current) || !ReferenceEquals(current, watchState))
            {
                return;
            }

            var task = _taskCoordinator.Snapshot().FirstOrDefault(t => t.Id == watchState.TaskId);
            if (watchState.Cts.IsCancellationRequested || task?.Status != TaskRunStatus.Running)
                return;
            var now = NowMs();
            var persist = progress.ProbeKind != "cmd" ||
                watchState.LastPersistedCheckAtMs is not { } lastPersisted || now - lastPersisted >= 60_000 ||
                progress.Detail != watchState.Progress.Detail;
            watchState.Progress = progress;
            if (persist)
            {
                var updated = task with
                {
                    Meta = JsonHelpers.ToElement(new { watchProgress = progress }),
                    UpdatedAtMs = now
                };
                await _taskCoordinator.PersistAndEmitTaskUpdatedCoreAsync(updated, now, CancellationToken.None).ConfigureAwait(false);
                _taskCoordinator.ReplaceTaskInMemoryCore(updated);
                watchState.LastPersistedCheckAtMs = now;
            }
            if (watchState.HoldsWorkspace)
            {
                watchState.HoldsWorkspace = false;
                await _taskCoordinator.ScheduleEligibleTasksCoreAsync(CancellationToken.None).ConfigureAwait(false);
            }
        }, CancellationToken.None).ConfigureAwait(false);
    }

    private async Task<bool> SettleWatchAsync(
        ActiveWatchState watchState,
        FlowOutcome outcome,
        string? summary,
        FlowWatchProgressDto finalProgress,
        bool exhaustedProbeRetries = false)
    {
        if (_actorShutdownCts.IsCancellationRequested) return true;
        var settledRun = true;
        await EnqueueAsync(async _ =>
        {
            if (!_activeWatches.TryGetValue(watchState.TaskId, out var current) || !ReferenceEquals(current, watchState))
            {
                return;
            }

            var task = _taskCoordinator.RequireTaskCore(watchState.TaskId);
            if (watchState.Cts.IsCancellationRequested || task.Status != TaskRunStatus.Running)
                return;

            // A request made during a transient probe error gets its fresh attempt before we block the watch.
            if (exhaustedProbeRetries && watchState.HasQueuedReprobe)
            {
                settledRun = false;
                return;
            }

            // Enforce Downstream Convergence Barrier right before publishing a new repeating wave:
            // an independent upstream (e.g. cron join wake) may have activated a descendant while patrolling.
            if (watchState.Repeat && outcome == FlowOutcome.Ok && HasActiveDescendantCore(watchState.NodeId))
            {
                settledRun = false;
                watchState.Progress = finalProgress with { Detail = "Waiting for active downstream to finish" };
                if (watchState.HoldsWorkspace)
                {
                    watchState.HoldsWorkspace = false;
                    await _taskCoordinator.ScheduleEligibleTasksCoreAsync(CancellationToken.None).ConfigureAwait(false);
                }
                return;
            }

            var now = NowMs();
            var settled = task with
            {
                Status = TaskRunStatus.Done,
                RunCount = watchState.Repeat ? checked(task.RunCount + 1) : task.RunCount,
                Outcome = outcome,
                OutcomeSummary = summary,
                StatusDetail = outcome == FlowOutcome.Ok ? null : summary,
                Meta = JsonHelpers.ToElement(new { watchProgress = finalProgress }),
                FinishedAtMs = now,
                UpdatedAtMs = now
            };
            var wakePrompt = $"Flow watch node '{settled.TaskKey}' settled as {FlowConstants.FormatOutcome(outcome)}: {summary}";
            await _taskCoordinator.PersistAndEmitTaskSettlementCoreAsync(settled, now, CancellationToken.None, wakePrompt: wakePrompt)
                .ConfigureAwait(false);
            _activeWatches.Remove(watchState.TaskId);
            watchState.Cts.Dispose();
            await OnTaskSettledFlowHookCoreAsync(settled, CancellationToken.None).ConfigureAwait(false);
            await _taskCoordinator.ScheduleEligibleTasksCoreAsync(CancellationToken.None).ConfigureAwait(false);
        }, CancellationToken.None).ConfigureAwait(false);

        return settledRun;
    }

    private ActiveWatchState[] BeginWatchCancellationForNodeCore(string nodeId)
    {
        var canceled = new List<ActiveWatchState>();
        foreach (var kvp in _activeWatches.ToArray())
        {
            if (string.Equals(kvp.Value.NodeId, nodeId, StringComparison.Ordinal))
            {
                try { kvp.Value.Cts.Cancel(); } catch { }
                canceled.Add(kvp.Value);
            }
        }

        return [.. canceled];
    }

    private void CancelAllActiveWatchesCore()
    {
        ScheduleWatchRearmCore(null);
        foreach (var kvp in _activeWatches.ToArray())
        {
            _activeWatches.Remove(kvp.Key);
            try { kvp.Value.Cts.Cancel(); } catch { }
            kvp.Value.Cts.Dispose();
        }
    }

    private async Task<bool> HasReleasableUpstreamWakeCoreAsync(FlowSpecDto liveSpec, TaskDto failedWake)
    {
        if (_track.LeadSessionId is not { } leadId || failedWake.TriggerRunKey is not { } waveKey)
            return false;

        // A started ordinary join will claim these wakes when its failed settlement is persisted.
        if (_taskCoordinator.RequireTaskCore(failedWake.Id).Status is TaskRunStatus.Running or TaskRunStatus.Verifying &&
            liveSpec.Nodes.Any(node => node.Id == failedWake.TaskKey && FlowWakePolicy.ClaimsUpstreamWakesOnStart(node, leadId)))
            return false;

        var tasks = _taskCoordinator.Snapshot();
        var keys = FlowWakePolicy.GetUpstreamWakeKeys(waveKey, TrackFlowReconciler.BuildTasksByKey(tasks));
        var pending = await ListPendingLeadWakesForKeysCoreAsync(leadId, keys).ConfigureAwait(false);
        if (pending.Length == 0)
            return false;

        var schedules = await ListTrackSchedulesSafeCoreAsync(CancellationToken.None).ConfigureAwait(false);
        return FlowWakePolicy.HasReleasableUpstreamWake(liveSpec, tasks, failedWake, pending, leadId, schedules);
    }

    private async Task<IReadOnlyCollection<string>?> GetDeferredLeadWakeIdsCoreAsync(string sessionId)
    {
        if (sessionId != _track.LeadSessionId)
            return null;
        var tasks = _taskCoordinator.Snapshot();
        var liveSpec = TrackFlowReconciler.SplitLiveSpec(_flowSpec, tasks).LiveSpec;
        if (!liveSpec.Nodes.Any(node => !node.Canceled && node.When?.After is { Count: > 0 }))
            return null;

        var wakes = await _store.TrackWakes.ListAsync(TrackId, CancellationToken.None).ConfigureAwait(false);
        var pending = wakes.Where(wake => FlowWakePolicy.IsPendingLeadTaskWake(wake, sessionId)).ToArray();
        if (pending.Length == 0)
            return null;

        var schedules = await ListTrackSchedulesSafeCoreAsync(CancellationToken.None).ConfigureAwait(false);
        return FlowWakePolicy.GetDeferredLeadWakeIds(liveSpec, tasks, pending, sessionId, schedules);
    }

    private async Task DropSupersededLeadWakesCoreAsync(string wakeTaskId, string triggerRunKey, SessionTurnDto turn)
    {
        if (turn.SessionId != _track.LeadSessionId)
            return;

        var tasks = _taskCoordinator.Snapshot();
        if (!tasks.Any(task => task.Id == wakeTaskId && task.ArchivedAtMs is null && task.TriggerRunKey == triggerRunKey))
            return;

        var keys = FlowWakePolicy.GetUpstreamWakeKeys(triggerRunKey, TrackFlowReconciler.BuildTasksByKey(tasks));
        var superseded = await ListPendingLeadWakesForKeysCoreAsync(turn.SessionId, keys).ConfigureAwait(false);
        if (superseded.Length > 0)
            await _store.TrackWakes.MarkDroppedAsync(superseded, TrackWakeReasons.SupersededByFlowWake, turn.Id, CancellationToken.None)
                .ConfigureAwait(false);
    }

    private async Task TryDropClaimedJoinWakesCoreAsync(TaskDto task, CancellationToken ct)
    {
        if (_track.LeadSessionId is not { } leadId || task.TriggerRunKey is not { } waveKey ||
            !FlowConstants.IsFlowTask(task) ||
            _flowSpec.Nodes.FirstOrDefault(node => node.Id == task.TaskKey) is not { } join ||
            !FlowWakePolicy.ClaimsUpstreamWakesOnStart(join, leadId))
            return;

        var tasksByKey = TrackFlowReconciler.BuildTasksByKey(_taskCoordinator.Snapshot(), includeArchived: false);
        try
        {
            await DropClaimedJoinWakesCoreAsync(leadId, FlowWakePolicy.GetUpstreamWakeKeys(waveKey, tasksByKey)).ConfigureAwait(false);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            System.Diagnostics.Trace.TraceWarning("Could not drop upstream wakes for Flow join {0}: {1}", task.Id, ex);
        }
    }

    private Task RecoverClaimedJoinWakesCoreAsync()
    {
        if (_track.LeadSessionId is not { } leadId)
            return Task.CompletedTask;

        var tasksByKey = TrackFlowReconciler.BuildTasksByKey(_taskCoordinator.Snapshot(), includeArchived: false);
        var keys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var node in _flowSpec.Nodes)
        {
            // Boot can mark an interrupted run failed before the actor hydrates.
            if (FlowWakePolicy.ClaimsUpstreamWakesOnStart(node, leadId) &&
                tasksByKey.GetValueOrDefault(node.Id) is { TriggerRunKey: { } waveKey } join &&
                FlowConstants.IsFlowTask(join) &&
                (join.Status is TaskRunStatus.Running or TaskRunStatus.Verifying ||
                 join is { Status: TaskRunStatus.Done or TaskRunStatus.Failed, StartedAtMs: not null }) &&
                FlowConstants.ComputeWaveTriggerKey(node.When!.After!, tasksByKey) == waveKey)
                keys.UnionWith(FlowWakePolicy.GetUpstreamWakeKeys(waveKey, tasksByKey));
        }
        return DropClaimedJoinWakesCoreAsync(leadId, keys);
    }

    private async Task DropClaimedJoinWakesCoreAsync(string leadId, IReadOnlySet<string> keys)
    {
        var superseded = await ListPendingLeadWakesForKeysCoreAsync(leadId, keys).ConfigureAwait(false);
        if (superseded.Length > 0)
            await _store.TrackWakes.MarkDroppedAsync(superseded, TrackWakeReasons.ClaimedByFlowJoin, null, CancellationToken.None)
                .ConfigureAwait(false);
    }

    private async Task<TrackWake[]> ListPendingLeadWakesForKeysCoreAsync(string leadId, IReadOnlySet<string> keys)
    {
        if (keys.Count == 0)
            return [];

        var wakes = await _store.TrackWakes.ListAsync(TrackId, CancellationToken.None).ConfigureAwait(false);
        return wakes.Where(wake => FlowWakePolicy.IsPendingLeadTaskWake(wake, leadId) &&
            wake.CoalesceKey is { } key && keys.Contains(key)).ToArray();
    }

    private sealed class FlowWakeWorkItem(TrackActor actor, string sessionId, string prompt, Guid reservation,
        string taskId, string? triggerRunKey)
        : ReservedTurnWorkItem(actor, sessionId, reservation)
    {
        private bool _deliveryRecorded;

        public override string TriggerKind => "wake";
        protected override string? Presentation => TrackWakePresentations.System;
        public override Task<string?> PreparePromptAsync(CancellationToken ct) => Task.FromResult<string?>(prompt);
        public override Task OnProviderDeliveredAsync(SessionTurnDto turn, UnifiedAgentEvent evt, string? nativeThreadId)
        {
            if (evt is not (UnifiedAgentEvent.TurnAccepted or UnifiedAgentEvent.TextDelta or
                UnifiedAgentEvent.ThinkingDelta or UnifiedAgentEvent.ToolCallStarted or
                UnifiedAgentEvent.ToolCallCompleted or UnifiedAgentEvent.ApprovalRequested or
                UnifiedAgentEvent.TurnCompleted))
                return Task.CompletedTask;
            if (_deliveryRecorded || string.IsNullOrEmpty(triggerRunKey))
                return Task.CompletedTask;
            _deliveryRecorded = true;
            return Actor.EnqueueAsync(_ => Actor.DropSupersededLeadWakesCoreAsync(taskId, triggerRunKey, turn), CancellationToken.None);
        }
        public override async Task OnTurnSettledAsync(TurnSettlement settlement) =>
            await settlement.SettleAsync().ConfigureAwait(false);
    }
}

using System.Net;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Perga.Host.IntegrationTests.Fixtures;

namespace Perga.Host.IntegrationTests;

public sealed class WorkspaceFileWatchTests
{
    [Fact]
    public async Task FileRoutesRequireRevalidation()
    {
        await using var cluster = new PergaHostTestCluster();
        var (trackId, _) = await cluster.CreateTrackAsync();
        await File.WriteAllTextAsync(Path.Combine(cluster.DataDir, "sample.txt"), "original");

        foreach (var suffix in new[] { "", "?path=sample.txt", "/raw?path=sample.txt" })
        {
            using var response = await cluster.AuthenticatedClient.GetAsync($"/api/v1/tracks/{trackId}/files{suffix}");
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.True(response.Headers.CacheControl?.NoCache);
        }
    }

    [Fact]
    public async Task FileWatchFlushesBeforeAChangeAndObservesWritesAndAtomicReplacement()
    {
        var disconnect = new WatchRequestCompletion();
        await using var cluster = new PergaHostTestCluster(
            configureExtraServices: services => services.AddSingleton<IStartupFilter>(disconnect));
        var (trackId, _) = await cluster.CreateTrackAsync();
        var folder = Directory.CreateDirectory(Path.Combine(cluster.DataDir, "documents")).FullName;
        var path = Path.Combine(folder, "note.txt");
        await File.WriteAllTextAsync(path, "original");

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var response = await cluster.AuthenticatedClient.GetAsync(
            $"/api/v1/tracks/{trackId}/files/watch?path=documents/note.txt",
            HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("text/event-stream", response.Content.Headers.ContentType?.MediaType);
        Assert.True(response.Headers.CacheControl?.NoCache);

        using var stream = new StreamReader(await response.Content.ReadAsStreamAsync(timeout.Token));
        // A sibling event must never produce a file notification.
        await File.WriteAllTextAsync(Path.Combine(folder, "unrelated.txt"), "ignored");
        var firstChange = ReadChangeAsync(stream, timeout.Token);
        await Task.Delay(350, timeout.Token);
        Assert.False(firstChange.IsCompleted);

        await File.WriteAllTextAsync(path, "modified");
        Assert.Equal(1, await firstChange);

        var temp = Path.Combine(folder, ".note.tmp");
        await File.WriteAllTextAsync(temp, "replaced");
        File.Move(temp, path, overwrite: true);
        Assert.Equal(2, await ReadChangeAsync(stream, timeout.Token));

        File.Move(path, temp);
        Assert.Equal(3, await ReadChangeAsync(stream, timeout.Token));

        response.Dispose();
        await disconnect.Finished.Task.WaitAsync(timeout.Token);
    }

    [Fact]
    public async Task LogoutClosesAnOpenFileWatch()
    {
        await using var cluster = new PergaHostTestCluster();
        var (trackId, _) = await cluster.CreateTrackAsync();
        var client = cluster.AuthenticatedClient;
        var url = $"/api/v1/tracks/{trackId}/files/watch?path=note.txt";
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var response = await client.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var stream = new StreamReader(await response.Content.ReadAsStreamAsync(timeout.Token));

        using var logout = await client.PostAsync("/api/v1/auth/logout", content: null, timeout.Token);
        Assert.Equal(HttpStatusCode.NoContent, logout.StatusCode);
        Assert.Null(await stream.ReadLineAsync(timeout.Token));
        using var denied = await client.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        Assert.Equal(HttpStatusCode.Unauthorized, denied.StatusCode);
    }

    [Fact]
    public async Task FileWatchFollowsAContainedSymlinkToItsTarget()
    {
        await using var cluster = new PergaHostTestCluster();
        var (trackId, _) = await cluster.CreateTrackAsync();
        var folder = Directory.CreateDirectory(Path.Combine(cluster.DataDir, "documents")).FullName;
        var target = Path.Combine(folder, "note.txt");
        await File.WriteAllTextAsync(target, "original");
        File.CreateSymbolicLink(Path.Combine(cluster.DataDir, "shortcut.txt"), target);

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var response = await cluster.AuthenticatedClient.GetAsync(
            $"/api/v1/tracks/{trackId}/files/watch?path=shortcut.txt",
            HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var stream = new StreamReader(await response.Content.ReadAsStreamAsync(timeout.Token));
        await File.WriteAllTextAsync(target, "updated");
        Assert.Equal(1, await ReadChangeAsync(stream, timeout.Token));
    }

    [Fact]
    public async Task DirectoryWatchRecoversAfterDeletionAndRecreation()
    {
        await using var cluster = new PergaHostTestCluster();
        var (trackId, _) = await cluster.CreateTrackAsync();
        var client = cluster.AuthenticatedClient;
        var folder = Directory.CreateDirectory(Path.Combine(cluster.DataDir, "documents")).FullName;
        var filesUrl = $"/api/v1/tracks/{trackId}/files";
        var watchUrl = $"{filesUrl}/watch?path=documents";
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var response = await client.GetAsync(watchUrl, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var stream = new StreamReader(await response.Content.ReadAsStreamAsync(timeout.Token));

        Directory.Delete(folder);
        Assert.Equal(1, await ReadChangeAsync(stream, timeout.Token));
        Assert.Null(await stream.ReadLineAsync(timeout.Token));
        using var missing = await client.GetAsync($"{filesUrl}?path=documents", timeout.Token);
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        using var failure = JsonDocument.Parse(await missing.Content.ReadAsStringAsync(timeout.Token));
        Assert.Equal("path_not_found", failure.RootElement.GetProperty("code").GetString());

        using var resumed = await client.GetAsync(watchUrl, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        Assert.Equal(HttpStatusCode.OK, resumed.StatusCode);
        using var resumedStream = new StreamReader(await resumed.Content.ReadAsStreamAsync(timeout.Token));
        Directory.CreateDirectory(folder);
        Assert.Equal(1, await ReadChangeAsync(resumedStream, timeout.Token));
        Assert.Null(await resumedStream.ReadLineAsync(timeout.Token));

        using var restored = await client.GetAsync(watchUrl, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        Assert.Equal(HttpStatusCode.OK, restored.StatusCode);
        using var restoredStream = new StreamReader(await restored.Content.ReadAsStreamAsync(timeout.Token));
        await File.WriteAllTextAsync(Path.Combine(folder, "restored.txt"), "restored");
        Assert.Equal(1, await ReadChangeAsync(restoredStream, timeout.Token));
    }

    [Theory]
    [InlineData("", "entry.txt", false)]
    [InlineData("documents", "documents/subfolder", true)]
    [InlineData("documents/missing.txt", "documents/missing.txt", false)]
    public async Task WatchesDirectoryChangesAndCreationOfMissingFiles(string target, string created, bool isDirectory)
    {
        await using var cluster = new PergaHostTestCluster();
        var (trackId, _) = await cluster.CreateTrackAsync();
        Directory.CreateDirectory(Path.Combine(cluster.DataDir, "documents"));

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var response = await cluster.AuthenticatedClient.GetAsync(
            $"/api/v1/tracks/{trackId}/files/watch?path={Uri.EscapeDataString(target)}",
            HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var stream = new StreamReader(await response.Content.ReadAsStreamAsync(timeout.Token));
        var createdPath = Path.Combine(cluster.DataDir, created);
        if (isDirectory)
            Directory.CreateDirectory(createdPath);
        else
            await File.WriteAllTextAsync(createdPath, "created");
        Assert.Equal(1, await ReadChangeAsync(stream, timeout.Token));
    }

    [Fact]
    public async Task FileWatchFlushesDuringContinuousWrites()
    {
        await using var cluster = new PergaHostTestCluster();
        var (trackId, _) = await cluster.CreateTrackAsync();
        var path = Path.Combine(cluster.DataDir, "continuous.log");
        await File.WriteAllTextAsync(path, "start");

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var response = await cluster.AuthenticatedClient.GetAsync(
            $"/api/v1/tracks/{trackId}/files/watch?path=continuous.log",
            HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var stream = new StreamReader(await response.Content.ReadAsStreamAsync(timeout.Token));

        using var stopWriting = new CancellationTokenSource();
        var writer = WriteContinuouslyAsync(path, stopWriting.Token);
        try
        {
            using var changeDeadline = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            Assert.Equal(1, await ReadChangeAsync(stream, changeDeadline.Token));
            Assert.False(writer.IsCompleted);
        }
        finally
        {
            await stopWriting.CancelAsync();
            await writer;
        }
    }

    private static async Task WriteContinuouslyAsync(string path, CancellationToken ct)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMilliseconds(25));
        try
        {
            while (await timer.WaitForNextTickAsync(ct))
                await File.AppendAllTextAsync(path, "changed");
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task WatchesFilesOutsideTheWorkspaceUsingTheSamePathAsReads(bool useHomePath)
    {
        await using var cluster = new PergaHostTestCluster();
        var (trackId, _) = await cluster.CreateTrackAsync();
        var outside = Directory.CreateTempSubdirectory("perga-watch-outside-");
        try
        {
            var target = Path.Combine(outside.FullName, "note.txt");
            await File.WriteAllTextAsync(target, "outside");
            var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            var path = useHomePath ? $"~/{Path.GetRelativePath(home, target)}" : target;
            var filesUrl = $"/api/v1/tracks/{trackId}/files";
            var query = $"?path={Uri.EscapeDataString(path)}";
            var client = cluster.AuthenticatedClient;

            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            using var read = await client.GetAsync(filesUrl + query, timeout.Token);
            Assert.Equal(HttpStatusCode.OK, read.StatusCode);
            using var response = await client.GetAsync(
                filesUrl + "/watch" + query, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            using var stream = new StreamReader(await response.Content.ReadAsStreamAsync(timeout.Token));
            await File.WriteAllTextAsync(target, "updated");
            Assert.Equal(1, await ReadChangeAsync(stream, timeout.Token));
        }
        finally
        {
            outside.Delete(recursive: true);
        }
    }

    [Theory]
    [InlineData("/watch", "bad\0path", HttpStatusCode.BadRequest, "invalid_argument")]
    [InlineData("", "missing-parent/note.txt", HttpStatusCode.NotFound, "path_not_found")]
    [InlineData("/raw", "missing-parent/note.txt", HttpStatusCode.NotFound, "path_not_found")]
    [InlineData("/watch", "missing-parent/note.txt", HttpStatusCode.NotFound, "path_not_found")]
    public async Task WorkspaceFileRoutesReturnExpectedPathErrors(
        string routeSuffix, string path, HttpStatusCode status, string code)
    {
        await using var cluster = new PergaHostTestCluster();
        var (trackId, _) = await cluster.CreateTrackAsync();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var response = await cluster.AuthenticatedClient.GetAsync(
            $"/api/v1/tracks/{trackId}/files{routeSuffix}?path={Uri.EscapeDataString(path)}",
            HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        Assert.Equal(status, response.StatusCode);
        using var failure = JsonDocument.Parse(await response.Content.ReadAsStringAsync(timeout.Token));
        Assert.Equal(code, failure.RootElement.GetProperty("code").GetString());
    }

    [Fact]
    public async Task WorkspaceFileRoutesKeepNotFoundForMissingTracks()
    {
        await using var cluster = new PergaHostTestCluster();
        foreach (var routeSuffix in new[] { "", "/raw", "/watch" })
        {
            using var response = await cluster.AuthenticatedClient.GetAsync(
                $"/api/v1/tracks/missing/files{routeSuffix}?path=note.txt");
            Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
            using var failure = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            Assert.Equal("not_found", failure.RootElement.GetProperty("code").GetString());
        }
    }

    private static async Task<long> ReadChangeAsync(StreamReader reader, CancellationToken ct)
    {
        Assert.Equal("event: changed", await reader.ReadLineAsync(ct));
        var data = await reader.ReadLineAsync(ct);
        Assert.NotNull(data);
        Assert.StartsWith("data: ", data);
        using var json = JsonDocument.Parse(data[6..]);
        Assert.Equal(string.Empty, await reader.ReadLineAsync(ct));
        return json.RootElement.GetProperty("rev").GetInt64();
    }

    private sealed class WatchRequestCompletion : IStartupFilter
    {
        public TaskCompletionSource Finished { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
        {
            app.Use(async (context, proceed) =>
            {
                try
                {
                    await proceed(context);
                }
                finally
                {
                    if (context.Request.Path.Value?.EndsWith("/files/watch", StringComparison.Ordinal) == true
                        && context.RequestAborted.IsCancellationRequested)
                        Finished.TrySetResult();
                }
            });
            next(app);
        };
    }
}

using System.Diagnostics;
using System.IO.Compression;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Host.IntegrationTests.Fixtures;
using Perga.Host.Serialization;
using Perga.Kernel;

namespace Perga.Host.IntegrationTests;

public sealed class ApiV1AuditFixesIntegrationTests
{
    [Fact]
    public async Task SessionProbeSkipsProviderProbeAndBootstrapKeepsPersistentDatabaseId()
    {
        var sharedDataDir = Directory.CreateTempSubdirectory("perga-boot-dbid-").FullName;
        try
        {
            string firstDatabaseId;
            string firstInstanceId;

            await using (var cluster1 = new PergaHostTestCluster(explicitDataDir: sharedDataDir))
            {
                using var session = await cluster1.AuthenticatedClient.GetAsync("/api/v1/auth/session");
                Assert.Equal(HttpStatusCode.OK, session.StatusCode);
                Assert.Equal(0, cluster1.AgentRuntime.ProbeCount);

                using var boot1 = await cluster1.AuthenticatedClient.GetAsync("/api/v1/bootstrap");
                Assert.Equal(HttpStatusCode.OK, boot1.StatusCode);
                Assert.Equal(1, cluster1.AgentRuntime.ProbeCount);
                using var bootstrap = JsonDocument.Parse(await boot1.Content.ReadAsStringAsync());

                firstDatabaseId = bootstrap.RootElement.GetProperty("databaseId").GetString()!;
                firstInstanceId = bootstrap.RootElement.GetProperty("dbInstanceId").GetString()!;
                Assert.False(string.IsNullOrWhiteSpace(firstDatabaseId));
                Assert.False(string.IsNullOrWhiteSpace(firstInstanceId));
                Assert.True(bootstrap.RootElement.GetProperty("authRequired").GetBoolean());

                using var boot2 = await cluster1.AuthenticatedClient.GetAsync("/api/v1/bootstrap");
                Assert.Equal(HttpStatusCode.OK, boot2.StatusCode);
                Assert.Equal(1, cluster1.AgentRuntime.ProbeCount); // Served from 60s cache!

                // 3. ?refresh=true bypasses cache and invokes ProbeProvidersAsync(forceRefresh: true, ct)
                using var bootRefresh = await cluster1.AuthenticatedClient.GetAsync("/api/v1/bootstrap?refresh=true");
                Assert.Equal(HttpStatusCode.OK, bootRefresh.StatusCode);
                Assert.Equal(2, cluster1.AgentRuntime.ProbeCount);
                Assert.Equal(1, cluster1.AgentRuntime.ForceRefreshProbeCount);
            }

            // 4. Reopening SQLite on same DataDir preserves exact same databaseId!
            await using (var cluster2 = new PergaHostTestCluster(explicitDataDir: sharedDataDir))
            {
                using var bootReopen = await cluster2.AuthenticatedClient.GetAsync("/api/v1/bootstrap");
                Assert.Equal(HttpStatusCode.OK, bootReopen.StatusCode);
                using var reopenDoc = JsonDocument.Parse(await bootReopen.Content.ReadAsStringAsync());
                Assert.Equal(firstDatabaseId, reopenDoc.RootElement.GetProperty("databaseId").GetString());
            }
        }
        finally
        {
            try { Directory.Delete(sharedDataDir, recursive: true); } catch { }
        }
    }

    [Fact]
    public async Task HostListDir_BinaryFiles_RawFilesSecurity_AndDetailedVcsDiff_WorkForGitAndJj()
    {
        await using var cluster = new PergaHostTestCluster();
        var client = cluster.AuthenticatedClient;

        // 1. GET /api/v1/fs/listdir default ($HOME), explicit sorted dir, 404 missing, 400 file
        using var homeResp = await client.GetAsync("/api/v1/fs/listdir");
        Assert.Equal(HttpStatusCode.OK, homeResp.StatusCode);
        using var homeDoc = JsonDocument.Parse(await homeResp.Content.ReadAsStringAsync());
        Assert.False(string.IsNullOrWhiteSpace(homeDoc.RootElement.GetProperty("path").GetString()));

        var browseRoot = Path.Combine(cluster.DataDir, "browse-test");
        Directory.CreateDirectory(Path.Combine(browseRoot, "zeta-dir"));
        Directory.CreateDirectory(Path.Combine(browseRoot, "Alpha-Dir"));
        await File.WriteAllTextAsync(Path.Combine(browseRoot, "b-file.txt"), "hello");
        await File.WriteAllTextAsync(Path.Combine(browseRoot, "A-File.txt"), "world");
        var symlinkTarget = Path.Combine(browseRoot, "b-file.txt");
        File.CreateSymbolicLink(Path.Combine(browseRoot, "link-file.txt"), symlinkTarget);

        using var listResp = await client.GetAsync($"/api/v1/fs/listdir?path={Uri.EscapeDataString(browseRoot)}");
        Assert.Equal(HttpStatusCode.OK, listResp.StatusCode);
        using var listDoc = JsonDocument.Parse(await listResp.Content.ReadAsStringAsync());
        Assert.Equal(Path.GetFullPath(browseRoot), listDoc.RootElement.GetProperty("path").GetString());
        Assert.Equal(Directory.GetParent(Path.GetFullPath(browseRoot))?.FullName, listDoc.RootElement.GetProperty("parent").GetString());

        var entries = listDoc.RootElement.GetProperty("entries").EnumerateArray().ToArray();
        Assert.Equal(5, entries.Length);
        // Directories first (case-insensitive), then files (case-insensitive)
        Assert.Equal("Alpha-Dir", entries[0].GetProperty("name").GetString());
        Assert.True(entries[0].GetProperty("isDir").GetBoolean());
        Assert.Equal("zeta-dir", entries[1].GetProperty("name").GetString());
        Assert.True(entries[1].GetProperty("isDir").GetBoolean());
        Assert.Equal("A-File.txt", entries[2].GetProperty("name").GetString());
        Assert.False(entries[2].GetProperty("isDir").GetBoolean());
        Assert.Equal("b-file.txt", entries[3].GetProperty("name").GetString());
        Assert.Equal("link-file.txt", entries[4].GetProperty("name").GetString());
        Assert.True(entries[4].GetProperty("isSymlink").GetBoolean());

        using var missingDirResp = await client.GetAsync($"/api/v1/fs/listdir?path={Uri.EscapeDataString(Path.Combine(browseRoot, "does-not-exist"))}");
        Assert.Equal(HttpStatusCode.NotFound, missingDirResp.StatusCode);

        using var fileAsDirResp = await client.GetAsync($"/api/v1/fs/listdir?path={Uri.EscapeDataString(symlinkTarget)}");
        Assert.Equal(HttpStatusCode.BadRequest, fileAsDirResp.StatusCode);

        // 1b. SHELL-04: listing /tmp (which contains root-only systemd-private-* entries) and a readable parent
        //     containing a chmod-000 child MUST return 200 OK, while listing the chmod-000 dir itself returns 403!
        using var tmpResp = await client.GetAsync("/api/v1/fs/listdir?path=%2Ftmp");
        var tmpBody = await tmpResp.Content.ReadAsStringAsync();
        Assert.True(tmpResp.StatusCode == HttpStatusCode.OK, $"Expected 200 OK for /tmp, got {tmpResp.StatusCode}: {tmpBody}");

        if (!OperatingSystem.IsWindows())
        {
            using var rootResp = await client.GetAsync("/api/v1/fs/listdir?path=%2F");
            Assert.Equal(HttpStatusCode.OK, rootResp.StatusCode);
        }

        if (!OperatingSystem.IsWindows())
        {
            var lockedChild = Path.Combine(browseRoot, "locked-child");
            Directory.CreateDirectory(lockedChild);
            File.SetUnixFileMode(lockedChild, UnixFileMode.None);
            try
            {
                using var parentWithLockedChildResp = await client.GetAsync($"/api/v1/fs/listdir?path={Uri.EscapeDataString(browseRoot)}");
                Assert.Equal(HttpStatusCode.OK, parentWithLockedChildResp.StatusCode);

                // Root inside containers bypasses UnixFileMode.None; non-root users get 403 Forbidden on the locked target itself.
                using var lockedSelfResp = await client.GetAsync($"/api/v1/fs/listdir?path={Uri.EscapeDataString(lockedChild)}");
                if (Environment.IsPrivilegedProcess)
                {
                    Assert.Equal(HttpStatusCode.OK, lockedSelfResp.StatusCode);
                }
                else
                {
                    Assert.Equal(HttpStatusCode.Forbidden, lockedSelfResp.StatusCode);
                }
            }
            finally
            {
                File.SetUnixFileMode(lockedChild, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            }
        }

        // 2. Initialize a Git repo workspace and test /files (binary detection), /files/raw (headers + path resolution), and /vcs-diff
        var gitRepo = Path.Combine(cluster.DataDir, "git-diff-ws");
        Directory.CreateDirectory(gitRepo);
        await RunCmdAsync(gitRepo, "git", "init", "-q");
        await RunCmdAsync(gitRepo, "git", "config", "user.email", "test@perga.local");
        await RunCmdAsync(gitRepo, "git", "config", "user.name", "Perga Test");

        await File.WriteAllTextAsync(Path.Combine(gitRepo, "modified.txt"), "line 1\nline 2\n");
        await File.WriteAllTextAsync(Path.Combine(gitRepo, "deleted.txt"), "old content\n");
        await RunCmdAsync(gitRepo, "git", "add", ".");
        await RunCmdAsync(gitRepo, "git", "commit", "-q", "-m", "initial");

        // Working tree edits and fixtures for raw file streaming.
        await File.WriteAllTextAsync(Path.Combine(gitRepo, "modified.txt"), "line 1\nline 2 updated\n");
        File.Delete(Path.Combine(gitRepo, "deleted.txt"));
        await File.WriteAllTextAsync(Path.Combine(gitRepo, "untracked.txt"), "brand new file\n");
        var pngBytes = new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01, 0x02, 0xFF };
        await File.WriteAllBytesAsync(Path.Combine(gitRepo, "logo.png"), pngBytes);
        var pdfBytes = "%PDF-1.7\nPDF test bytes\n%%EOF\n"u8.ToArray();
        await File.WriteAllBytesAsync(Path.Combine(gitRepo, "reader notes.PDF"), pdfBytes);
        const string html = "<script>document.title = 'Workspace preview';</script>";
        const string xhtml = "<html xmlns=\"http://www.w3.org/1999/xhtml\"><body>Preview</body></html>";
        await File.WriteAllTextAsync(Path.Combine(gitRepo, "preview.html"), html);
        await File.WriteAllTextAsync(Path.Combine(gitRepo, "uppercase.HTML"), html);
        await File.WriteAllTextAsync(Path.Combine(gitRepo, "preview.htm"), html);
        await File.WriteAllTextAsync(Path.Combine(gitRepo, "preview.xhtml"), xhtml);
        const string svg = "<svg xmlns=\"http://www.w3.org/2000/svg\"/>";
        await File.WriteAllTextAsync(Path.Combine(gitRepo, "preview.svg"), svg);
        await File.WriteAllTextAsync(Path.Combine(gitRepo, "uppercase.SVG"), svg);
        await using (var compressedFile = File.Create(Path.Combine(gitRepo, "preview.svgz")))
        await using (var gzip = new GZipStream(compressedFile, CompressionMode.Compress))
        {
            await gzip.WriteAsync(Encoding.UTF8.GetBytes(svg));
        }
        await File.WriteAllTextAsync(Path.Combine(gitRepo, "preview.xml"), "<preview/>");
        await File.WriteAllTextAsync(Path.Combine(gitRepo, "preview.xsd"), "<preview/>");
        File.CreateSymbolicLink(Path.Combine(gitRepo, "svg-link.html"), "preview.svg");

        const string externalHtml = "<p>External file</p>";
        var externalFile = Path.Combine(cluster.DataDir, "external.html");
        await File.WriteAllTextAsync(externalFile, externalHtml);
        File.CreateSymbolicLink(Path.Combine(gitRepo, "external-link.txt"), externalFile);

        using var areaResp = await client.PostAsJsonAsync("/api/v1/areas", new { name = "VCS Area", defaultCwd = gitRepo });
        var area = (await areaResp.Content.ReadFromJsonAsync<AreaDto>(PergaJsonDefaults.ApiOptions))!;

        using var trackResp = await client.PostAsJsonAsync(
            "/api/v1/tracks",
            new { areaId = area.Id, title = "Git Diff Track", cwd = gitRepo, workspaceDriver = "direct" });
        using var trackDoc = JsonDocument.Parse(await trackResp.Content.ReadAsStringAsync());
        var trackId = trackDoc.RootElement.GetProperty("track").GetProperty("id").GetString()!;

        // Binary vs Text file check on GET /tracks/{trackId}/files
        using var binFileResp = await client.GetAsync($"/api/v1/tracks/{trackId}/files?path=logo.png");
        Assert.Equal(HttpStatusCode.OK, binFileResp.StatusCode);
        using var binFileDoc = JsonDocument.Parse(await binFileResp.Content.ReadAsStringAsync());
        Assert.True(binFileDoc.RootElement.GetProperty("isBinary").GetBoolean());
        Assert.Equal(JsonValueKind.Null, binFileDoc.RootElement.GetProperty("content").ValueKind);

        using var txtFileResp = await client.GetAsync($"/api/v1/tracks/{trackId}/files?path=modified.txt");
        Assert.Equal(HttpStatusCode.OK, txtFileResp.StatusCode);
        using var txtFileDoc = JsonDocument.Parse(await txtFileResp.Content.ReadAsStringAsync());
        Assert.False(txtFileDoc.RootElement.GetProperty("isBinary").GetBoolean());
        Assert.Contains("line 2 updated", txtFileDoc.RootElement.GetProperty("content").GetString());

        // Raw file streaming and isolation headers, including paths outside the workspace.
        const string htmlCsp = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; " +
            "style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; " +
            "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
        foreach (var (path, expectedType, expectedBody) in new[]
        {
            ("preview.html", "text/html", html),
            ("uppercase.HTML", "text/html", html),
            ("preview.htm", "text/html", html),
            ("preview.xhtml", "application/xhtml+xml", xhtml),
            ("../external.html", "text/html", externalHtml),
            (externalFile, "text/html", externalHtml),
            ("external-link.txt", "text/html", externalHtml),
        })
        {
            using var response = await client.GetAsync($"/api/v1/tracks/{trackId}/files/raw?path={Uri.EscapeDataString(path)}");
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal(expectedType, response.Content.Headers.ContentType?.MediaType);
            var policy = Assert.Single(response.Headers.GetValues("Content-Security-Policy"));
            Assert.DoesNotContain("allow-same-origin", policy, StringComparison.OrdinalIgnoreCase);
            Assert.Equal(htmlCsp, policy);
            Assert.Equal("nosniff", Assert.Single(response.Headers.GetValues("X-Content-Type-Options")));
            Assert.Equal("same-origin", Assert.Single(response.Headers.GetValues("Cross-Origin-Resource-Policy")));
            Assert.Equal(expectedBody, await response.Content.ReadAsStringAsync());
        }

        foreach (var (path, expectedType) in new[]
        {
            ("preview.svg", "image/svg+xml"),
            ("preview.svgz", "image/svg+xml"),
            ("uppercase.SVG", "image/svg+xml"),
            ("svg-link.html", "image/svg+xml"),
            ("preview.xml", "text/xml"),
            ("preview.xsd", "text/xml"),
        })
        {
            using var response = await client.GetAsync($"/api/v1/tracks/{trackId}/files/raw?path={path}");
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal(expectedType, response.Content.Headers.ContentType?.MediaType);
            Assert.Equal("sandbox", Assert.Single(response.Headers.GetValues("Content-Security-Policy")));
            Assert.Equal("nosniff", Assert.Single(response.Headers.GetValues("X-Content-Type-Options")));
            Assert.Equal("same-origin", Assert.Single(response.Headers.GetValues("Cross-Origin-Resource-Policy")));
        }

        using var rawPngResp = await client.GetAsync($"/api/v1/tracks/{trackId}/files/raw?path=logo.png");
        Assert.Equal(HttpStatusCode.OK, rawPngResp.StatusCode);
        Assert.Equal("image/png", rawPngResp.Content.Headers.ContentType?.MediaType);
        Assert.False(rawPngResp.Headers.Contains("Content-Security-Policy"));
        Assert.Equal("nosniff", Assert.Single(rawPngResp.Headers.GetValues("X-Content-Type-Options")));
        Assert.Equal("same-origin", Assert.Single(rawPngResp.Headers.GetValues("Cross-Origin-Resource-Policy")));
        Assert.Equal(pngBytes, await rawPngResp.Content.ReadAsByteArrayAsync());

        var pdfUrl = $"/api/v1/tracks/{trackId}/files/raw?path=reader%20notes.PDF";
        using var inlinePdf = await client.GetAsync(pdfUrl);
        Assert.Equal(HttpStatusCode.OK, inlinePdf.StatusCode);
        Assert.Equal("application/pdf", inlinePdf.Content.Headers.ContentType?.MediaType);
        Assert.Equal("nosniff", Assert.Single(inlinePdf.Headers.GetValues("X-Content-Type-Options")));
        Assert.Equal("same-origin", Assert.Single(inlinePdf.Headers.GetValues("Cross-Origin-Resource-Policy")));
        Assert.False(inlinePdf.Headers.Contains("Content-Security-Policy"));
        Assert.Null(inlinePdf.Content.Headers.ContentDisposition);
        Assert.Equal(pdfBytes, await inlinePdf.Content.ReadAsByteArrayAsync());

        using var rangeRequest = new HttpRequestMessage(HttpMethod.Get, pdfUrl);
        rangeRequest.Headers.Range = new RangeHeaderValue(0, 15);
        using var partialPdf = await client.SendAsync(rangeRequest);
        Assert.Equal(HttpStatusCode.PartialContent, partialPdf.StatusCode);
        Assert.Equal($"bytes 0-15/{pdfBytes.Length}", partialPdf.Content.Headers.ContentRange?.ToString());
        Assert.Equal(pdfBytes[..16], await partialPdf.Content.ReadAsByteArrayAsync());

        using var downloadPdf = await client.GetAsync($"{pdfUrl}&download=true");
        Assert.Equal(HttpStatusCode.OK, downloadPdf.StatusCode);
        Assert.Equal("attachment", downloadPdf.Content.Headers.ContentDisposition?.DispositionType);
        Assert.Equal("reader notes.PDF", downloadPdf.Content.Headers.ContentDisposition?.FileNameStar);
        Assert.Equal(pdfBytes, await downloadPdf.Content.ReadAsByteArrayAsync());
        using var rawDirResp = await client.GetAsync($"/api/v1/tracks/{trackId}/files/raw");
        Assert.Equal(HttpStatusCode.NotFound, rawDirResp.StatusCode);

        // Detailed VCS diff on Git repo (+ ?path= filter)
        using var diffResp = await client.GetAsync($"/api/v1/tracks/{trackId}/vcs-diff");
        var diffRaw = await diffResp.Content.ReadAsStringAsync();
        Assert.True(diffResp.StatusCode == HttpStatusCode.OK, $"Expected 200 OK from /vcs-diff, got {diffResp.StatusCode}: {diffRaw}");
        using var diffDoc = JsonDocument.Parse(diffRaw);
        var filesMap = diffDoc.RootElement.GetProperty("files")
            .EnumerateArray()
            .ToDictionary(e => e.GetProperty("path").GetString()!);

        Assert.Equal("modified", filesMap["modified.txt"].GetProperty("status").GetString());
        Assert.Equal("line 1\nline 2\n", filesMap["modified.txt"].GetProperty("headText").GetString());
        Assert.Equal("line 1\nline 2 updated\n", filesMap["modified.txt"].GetProperty("workingText").GetString());
        Assert.Contains("-line 2", filesMap["modified.txt"].GetProperty("patch").GetString());
        Assert.Contains("+line 2 updated", filesMap["modified.txt"].GetProperty("patch").GetString());

        Assert.Equal("deleted", filesMap["deleted.txt"].GetProperty("status").GetString());
        Assert.Equal("old content\n", filesMap["deleted.txt"].GetProperty("headText").GetString());
        Assert.Equal(JsonValueKind.Null, filesMap["deleted.txt"].GetProperty("workingText").ValueKind);

        Assert.Equal("untracked", filesMap["untracked.txt"].GetProperty("status").GetString());
        Assert.Equal(JsonValueKind.Null, filesMap["untracked.txt"].GetProperty("headText").ValueKind);
        Assert.Equal("brand new file\n", filesMap["untracked.txt"].GetProperty("workingText").GetString());

        Assert.True(filesMap["logo.png"].GetProperty("isBinary").GetBoolean());
        Assert.Equal(JsonValueKind.Null, filesMap["logo.png"].GetProperty("headText").ValueKind);
        Assert.Equal(JsonValueKind.Null, filesMap["logo.png"].GetProperty("workingText").ValueKind);

        using var filteredDiffResp = await client.GetAsync($"/api/v1/tracks/{trackId}/vcs-diff?path=modified.txt");
        Assert.Equal(HttpStatusCode.OK, filteredDiffResp.StatusCode);
        using var filteredDoc = JsonDocument.Parse(await filteredDiffResp.Content.ReadAsStringAsync());
        var singleFiltered = Assert.Single(filteredDoc.RootElement.GetProperty("files").EnumerateArray());
        Assert.Equal("modified.txt", singleFiltered.GetProperty("path").GetString());
    }

    private const string VcsWorkspaceTemplate = """
        export default {id:'vcs-fixture',title:'VCS workspace',workspace:{driver:'vcs-workspace'}};
        """;

    [Theory]
    [InlineData("vcs-fixture", "vcs-workspace")]
    [InlineData(null, "direct")]
    public async Task BlankWorkspaceDoesNotUseTheRepositoryContainingTheDataDirectory(string? templateId, string driver)
    {
        var enclosingRepo = Directory.CreateTempSubdirectory("perga-enclosing-repo-");
        try
        {
            var root = enclosingRepo.FullName;
            await RunCmdAsync(root, "git", "init", "-q");
            await RunCmdAsync(root, "git", "config", "user.email", "test@perga.local");
            await RunCmdAsync(root, "git", "config", "user.name", "Perga Test");
            await File.WriteAllTextAsync(Path.Combine(root, "parent-only.txt"), "Parent repository");
            await RunCmdAsync(root, "git", "add", "parent-only.txt");
            await RunCmdAsync(root, "git", "commit", "-q", "-m", "initial");
            await using var cluster = new PergaHostTestCluster(Path.Combine(root, "perga-data"));
            cluster.Services.GetRequiredService<IPergaKernel>().Templates.RegisterTemplate(VcsWorkspaceTemplate);
            using var areaResponse = await cluster.AuthenticatedClient.PostAsJsonAsync("/api/v1/areas", new { name = "Blank area" });
            var area = (await areaResponse.Content.ReadFromJsonAsync<AreaDto>(PergaJsonDefaults.ApiOptions))!;
            using var trackResponse = await cluster.AuthenticatedClient.PostAsJsonAsync("/api/v1/tracks",
                new { areaId = area.Id, templateId });
            Assert.Equal(HttpStatusCode.Created, trackResponse.StatusCode);

            using var snapshot = JsonDocument.Parse(await trackResponse.Content.ReadAsStringAsync());
            var track = snapshot.RootElement.GetProperty("track");
            Assert.Equal(driver, track.GetProperty("workspaceDriver").GetString());
            var id = track.GetProperty("id").GetString()!;
            await cluster.Services.GetRequiredService<IPergaKernel>().WaitForTrackIdleAsync(id);
            using var ready = JsonDocument.Parse(await cluster.AuthenticatedClient.GetStringAsync($"/api/v1/tracks/{id}"));
            var cwd = ready.RootElement.GetProperty("track").GetProperty("cwd").GetString()!;
            Assert.Equal(driver == "vcs-workspace", Directory.Exists(Path.Combine(cwd, ".git")));
            Assert.False(File.Exists(Path.Combine(cwd, "parent-only.txt")));
            Directory.CreateDirectory(Path.Combine(cwd, ".git"));
            File.Delete(Path.Combine(cwd, ".git", "HEAD"));
            await File.AppendAllTextAsync(Path.Combine(root, "parent-only.txt"), " changed");
            using var diff = JsonDocument.Parse(await cluster.AuthenticatedClient.GetStringAsync($"/api/v1/tracks/{id}/vcs-diff"));
            Assert.Empty(diff.RootElement.GetProperty("changedFiles").EnumerateArray());
        }
        finally
        {
            enclosingRepo.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task BlankCwdIsolation_IdempotencyHeaders_NonBlockingFirstMessage_PatchSession_AndBeforeIdPagination_WorkEndToEnd()
    {
        await using var cluster = new PergaHostTestCluster();
        var client = cluster.AuthenticatedClient;
        cluster.Services.GetRequiredService<IPergaKernel>().Templates.RegisterTemplate(VcsWorkspaceTemplate);

        // 1. POST /api/v1/areas with Idempotency-Key + blank DefaultCwd
        using var areaReq1 = new HttpRequestMessage(HttpMethod.Post, "/api/v1/areas")
        {
            Content = JsonContent.Create(new { name = "Blank Area" })
        };
        areaReq1.Headers.Add("Idempotency-Key", "idem-area-1");
        using var areaResp1 = await client.SendAsync(areaReq1);
        Assert.Equal(HttpStatusCode.Created, areaResp1.StatusCode);
        var area1 = (await areaResp1.Content.ReadFromJsonAsync<AreaDto>(PergaJsonDefaults.ApiOptions))!;

        using var areaReq2 = new HttpRequestMessage(HttpMethod.Post, "/api/v1/areas")
        {
            Content = JsonContent.Create(new { name = "Blank Area" })
        };
        areaReq2.Headers.Add("Idempotency-Key", "idem-area-1");
        using var areaResp2 = await client.SendAsync(areaReq2);
        var area2 = (await areaResp2.Content.ReadFromJsonAsync<AreaDto>(PergaJsonDefaults.ApiOptions))!;
        Assert.Equal(area1.Id, area2.Id);

        // 2. Gate the firstMessage LLM turn so we prove POST /api/v1/tracks returns 201 IMMEDIATELY without blocking on LLM!
        var turnStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseTurn = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        cluster.AgentRuntime.SetTurnHandler((_, input, ct) => StreamBlockedFirstMessage(turnStarted, releaseTurn.Task, input, ct));

        using var trackReq1 = new HttpRequestMessage(HttpMethod.Post, "/api/v1/tracks")
        {
            Content = JsonContent.Create(new
            {
                areaId = area1.Id,
                title = "Isolated Blank Track",
                templateId = "vcs-fixture"
            })
        };
        trackReq1.Headers.Add("Idempotency-Key", "idem-track-1");

        var createSw = Stopwatch.StartNew();
        using var trackResp1 = await client.SendAsync(trackReq1);
        createSw.Stop();
        Assert.Equal(HttpStatusCode.Created, trackResp1.StatusCode);

        using var trackSnap1 = JsonDocument.Parse(await trackResp1.Content.ReadAsStringAsync());
        var trackDto = trackSnap1.RootElement.GetProperty("track");
        var trackId = trackDto.GetProperty("id").GetString()!;
        Assert.Equal("vcs-workspace", trackDto.GetProperty("workspaceDriver").GetString());
        var leadSessionId = trackDto.GetProperty("leadSessionId").GetString()!;

        // Idempotent retry of POST /api/v1/tracks returns exact same trackId!
        using var trackReq2 = new HttpRequestMessage(HttpMethod.Post, "/api/v1/tracks")
        {
            Content = JsonContent.Create(new
            {
                areaId = area1.Id,
                title = "Isolated Blank Track",
                templateId = "vcs-fixture"
            })
        };
        trackReq2.Headers.Add("Idempotency-Key", "idem-track-1");
        using var trackResp2 = await client.SendAsync(trackReq2);
        using var trackSnap2 = JsonDocument.Parse(await trackResp2.Content.ReadAsStringAsync());
        Assert.Equal(trackId, trackSnap2.RootElement.GetProperty("track").GetProperty("id").GetString());

        var kernel = cluster.Services.GetRequiredService<IPergaKernel>();
        await kernel.WaitForTrackIdleAsync(trackId);

        using var msgReq = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/sessions/{leadSessionId}/messages")
        {
            Content = JsonContent.Create(new { content = "Kick off async first turn" })
        };
        msgReq.Headers.Add("Idempotency-Key", "idem-msg-1");
        using var msgResp = await client.SendAsync(msgReq);
        Assert.Equal(HttpStatusCode.OK, msgResp.StatusCode);

        // Wait for background firstMessage turn to enter StreamTurnAsync -> verify 409 Conflict on PATCH model while running!
        await turnStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        using var readySnapshot = JsonDocument.Parse(await client.GetStringAsync($"/api/v1/tracks/{trackId}"));
        var trackCwd = readySnapshot.RootElement.GetProperty("track").GetProperty("cwd").GetString()!;
        // Isolated blank workspace MUST be inside WorkspacesRootDirectory, NEVER Directory.GetCurrentDirectory()!
        Assert.NotEqual(Path.GetFullPath(Directory.GetCurrentDirectory()), Path.GetFullPath(trackCwd));
        Assert.StartsWith(Path.GetFullPath(Path.Combine(cluster.DataDir, "workspaces")), Path.GetFullPath(trackCwd), StringComparison.Ordinal);
        Assert.True(Directory.Exists(trackCwd));


        using var conflictPatch = await client.PatchAsJsonAsync(
            $"/api/v1/sessions/{leadSessionId}",
            new { provider = "claude", model = "claude-sonnet-4-6" });
        Assert.Equal(HttpStatusCode.Conflict, conflictPatch.StatusCode);

        // Release firstMessage turn and wait for idle
        releaseTurn.TrySetResult();
        await kernel.WaitForTrackIdleAsync(trackId);

        // Restore default fast turn handler
        cluster.AgentRuntime.SetTurnHandler((_, input, _) => StreamQuickTurn(input));

        // 3. PATCH /api/v1/sessions/{sessionId} when idle: update title, provider, model, then explicit model: null!
        using var patchSesResp = await client.PatchAsJsonAsync(
            $"/api/v1/sessions/{leadSessionId}",
            new { title = "Lead (Claude)", provider = "claude", model = "claude-sonnet-4-6" });
        Assert.Equal(HttpStatusCode.OK, patchSesResp.StatusCode);
        var patchedSes = (await patchSesResp.Content.ReadFromJsonAsync<AgentSessionDto>(PergaJsonDefaults.ApiOptions))!;
        Assert.Equal("Lead (Claude)", patchedSes.Title);
        Assert.Equal("claude", patchedSes.Provider);
        Assert.Equal("claude-sonnet-4-6", patchedSes.Model);
        Assert.Null(patchedSes.NativeThreadId); // Reset when switching provider!

        using var clearModelReq = new HttpRequestMessage(HttpMethod.Patch, $"/api/v1/sessions/{leadSessionId}")
        {
            Content = new StringContent("""{"model":null}""", Encoding.UTF8, "application/json")
        };
        using var clearModelResp = await client.SendAsync(clearModelReq);
        Assert.Equal(HttpStatusCode.OK, clearModelResp.StatusCode);
        var clearedSes = (await clearModelResp.Content.ReadFromJsonAsync<AgentSessionDto>(PergaJsonDefaults.ApiOptions))!;
        Assert.Null(clearedSes.Model);

        // 4. POST /api/v1/tracks/{trackId}/sessions with Idempotency-Key header returns SessionCreationReceipt (#7)
        using var subReq1 = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/tracks/{trackId}/sessions")
        {
            Content = JsonContent.Create(new { title = "Explorer", provider = "antigravity" })
        };
        subReq1.Headers.Add("Idempotency-Key", "idem-sub-1");
        using var subResp1 = await client.SendAsync(subReq1);
        Assert.Equal(HttpStatusCode.Created, subResp1.StatusCode);
        var sub1 = (await subResp1.Content.ReadFromJsonAsync<SessionCreationReceipt>(PergaJsonDefaults.ApiOptions))!;
        Assert.Equal("acp:antigravity", sub1.Session.Provider);

        using var subReq2 = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/tracks/{trackId}/sessions")
        {
            Content = JsonContent.Create(new { title = "Explorer", provider = "antigravity" })
        };
        subReq2.Headers.Add("Idempotency-Key", "idem-sub-1");
        using var subResp2 = await client.SendAsync(subReq2);
        Assert.Equal(HttpStatusCode.OK, subResp2.StatusCode);
        var sub2 = (await subResp2.Content.ReadFromJsonAsync<SessionCreationReceipt>(PergaJsonDefaults.ApiOptions))!;
        Assert.Equal(sub1.Session.Id, sub2.Session.Id);

        // 5. Generate additional durable items (unified message receipts) and test ?beforeId=...&limit=...
        using var msg2Req = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/sessions/{leadSessionId}/messages")
        {
            Content = JsonContent.Create(new { content = "Turn 2" })
        };
        msg2Req.Headers.Add("Idempotency-Key", "idem-msg-2");
        using var msg2 = await client.SendAsync(msg2Req);
        Assert.Equal(HttpStatusCode.OK, msg2.StatusCode);
        var receipt2 = (await msg2.Content.ReadFromJsonAsync<SessionMessageReceipt>(PergaJsonDefaults.ApiOptions))!;
        Assert.False(string.IsNullOrWhiteSpace(receipt2.MessageId));
        await kernel.WaitForTrackIdleAsync(trackId);

        using var msg3Req = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/sessions/{leadSessionId}/messages")
        {
            Content = JsonContent.Create(new { content = "Turn 3" })
        };
        msg3Req.Headers.Add("Idempotency-Key", "idem-msg-3");
        using var msg3 = await client.SendAsync(msg3Req);
        Assert.Equal(HttpStatusCode.OK, msg3.StatusCode);
        await kernel.WaitForTrackIdleAsync(trackId);

        // Also verify durable turn conclusive error persists `turn_outcome` item in /items!
        cluster.AgentRuntime.SetTurnHandler((_, _, _) => StreamConclusiveDurableFailure());
        using var msgFailReq = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/sessions/{leadSessionId}/messages")
        {
            Content = JsonContent.Create(new { content = "Turn 4 fail" })
        };
        msgFailReq.Headers.Add("Idempotency-Key", "idem-msg-4-fail");
        using var msgFail = await client.SendAsync(msgFailReq);
        Assert.Equal(HttpStatusCode.OK, msgFail.StatusCode);
        await kernel.WaitForTrackIdleAsync(trackId);

        using var fullPageResp = await client.GetAsync($"/api/v1/sessions/{leadSessionId}/items?limit=100");
        using var fullPageDoc = JsonDocument.Parse(await fullPageResp.Content.ReadAsStringAsync());
        var allItems = fullPageDoc.RootElement.GetProperty("items").EnumerateArray().ToArray();
        Assert.Contains(allItems, i => i.GetProperty("kind").GetString() == "turn_outcome");
        var allIds = allItems
            .Select(i => i.GetProperty("id").GetInt64())
            .ToArray();
        Assert.True(allIds.Length >= 6);

        var anchorBeforeId = allIds[^1];
        using var beforePageResp = await client.GetAsync($"/api/v1/sessions/{leadSessionId}/items?beforeId={anchorBeforeId}&limit=3");
        Assert.Equal(HttpStatusCode.OK, beforePageResp.StatusCode);
        using var beforePageDoc = JsonDocument.Parse(await beforePageResp.Content.ReadAsStringAsync());
        Assert.True(beforePageDoc.RootElement.GetProperty("hasMoreBefore").GetBoolean());
        var pageIds = beforePageDoc.RootElement.GetProperty("items")
            .EnumerateArray()
            .Select(i => i.GetProperty("id").GetInt64())
            .ToArray();
        Assert.Equal(allIds[^4..^1], pageIds); // Latest 3 items strictly < anchorBeforeId, sorted ASC!
    }

    [Fact]
    public async Task TaskGovernanceEndpoints_PermanentTerminalDelete_Overlays_AndLifecycleEvents_WorkEndToEnd()
    {
        await using var cluster = new PergaHostTestCluster();
        var client = cluster.AuthenticatedClient;
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(20));

        var wsDir = Path.Combine(cluster.DataDir, "gov-ws");
        Directory.CreateDirectory(wsDir);

        // Connect live WebSocket with since=0 -> MUST immediately receive _replay_complete with zero historical replay!
        using var ws = await cluster.ConnectEventsWebSocketAsync("?since=0", cts.Token);
        using var initFrame = await PergaHostTestCluster.ReceiveTextJsonFrameAsync(ws, cts.Token);
        Assert.Equal("_replay_complete", initFrame.RootElement.GetProperty("kind").GetString());

        using var areaResp = await client.PostAsJsonAsync("/api/v1/areas", new { name = "Ops Area", defaultCwd = wsDir }, cts.Token);
        var area = (await areaResp.Content.ReadFromJsonAsync<AreaDto>(PergaJsonDefaults.ApiOptions, cts.Token))!;

        using var patchAreaResp = await client.PatchAsJsonAsync($"/api/v1/areas/{area.Id}", new { name = "Ops Area Renamed" }, cts.Token);
        Assert.Equal(HttpStatusCode.OK, patchAreaResp.StatusCode);

        using var trackResp = await client.PostAsJsonAsync(
            "/api/v1/tracks",
            new { areaId = area.Id, title = "Gov Track", cwd = wsDir, workspaceDriver = "direct" },
            cts.Token);
        using var trackDoc = JsonDocument.Parse(await trackResp.Content.ReadAsStringAsync(cts.Token));
        var trackId = trackDoc.RootElement.GetProperty("track").GetProperty("id").GetString()!;

        var kernel = cluster.Services.GetRequiredService<IPergaKernel>();
        await FlowFixture.AddAsync(kernel, trackId,
            new("failing-check", new("run", Cmd: "exit 2", Access: "read_only")),
            new("cancel-me", new("run", Cmd: "echo noop", Access: "read_only"), When: new(At: "2099-01-01T00:00:00Z")));
        await kernel.WaitForTrackIdleAsync(trackId, cts.Token);

        // Historical task failures do not make the Track blocked.
        using var overlaysBefore = await client.GetAsync("/api/v1/overlays", cts.Token);
        var overlaysRaw = await overlaysBefore.Content.ReadAsStringAsync(cts.Token);
        Assert.True(overlaysBefore.StatusCode == HttpStatusCode.OK, $"Expected 200 OK from /overlays, got {overlaysBefore.StatusCode}: {overlaysRaw}");
        using var overlaysDoc1 = JsonDocument.Parse(overlaysRaw);
        var trackOverlay1 = overlaysDoc1.RootElement.GetProperty("tracks")
            .EnumerateArray()
            .Single(t => t.GetProperty("trackId").GetString() == trackId);
        Assert.False(trackOverlay1.TryGetProperty("hasFailedTask", out _));
        Assert.False(trackOverlay1.TryGetProperty("unreadMailCount", out _));
        Assert.False(trackOverlay1.GetProperty("hasBlockedSession").GetBoolean());
        Assert.False(trackOverlay1.GetProperty("workspaceFailed").GetBoolean());
        Assert.Equal(0, trackOverlay1.GetProperty("pendingApprovalCount").GetInt32());
        Assert.Equal(JsonValueKind.Array, trackOverlay1.GetProperty("notifiableSessions").ValueKind);

        // Cancel through the task route and check the committed Flow.
        using var cancelResp = await client.PostAsJsonAsync(
            $"/api/v1/tracks/{trackId}/tasks/cancel-me/cancel",
            new { reason = "Skipped by operator" },
            cts.Token);
        Assert.Equal(HttpStatusCode.OK, cancelResp.StatusCode);
        var canceledTask = (await cancelResp.Content.ReadFromJsonAsync<TaskDto>(PergaJsonDefaults.ApiOptions, cts.Token))!;
        Assert.Equal(TaskRunStatus.Canceled, canceledTask.Status);

        Assert.Equal("Skipped by operator", canceledTask.StatusDetail);
        var canceledFlow = await kernel.GetTrackFlowAsync(trackId, cts.Token);
        Assert.True(canceledFlow.FlowRev > 1);
        Assert.DoesNotContain(canceledFlow.Projection.Nodes, node => node.Id == "cancel-me" && !node.Canceled);

        // 2. Open terminal and DELETE permanently -> GET /terminals must be empty!
        using var openTermResp = await client.PostAsJsonAsync(
            $"/api/v1/tracks/{trackId}/terminals",
            new { title = "Temp Shell" },
            cts.Token);
        Assert.Equal(HttpStatusCode.Created, openTermResp.StatusCode);
        var term = (await openTermResp.Content.ReadFromJsonAsync<TerminalDto>(PergaJsonDefaults.ApiOptions, cts.Token))!;

        using var delTermResp = await client.DeleteAsync($"/api/v1/tracks/{trackId}/terminals/{term.Id}", cts.Token);
        Assert.Equal(HttpStatusCode.NoContent, delTermResp.StatusCode);

        using var listTermsResp = await client.GetAsync($"/api/v1/tracks/{trackId}/terminals", cts.Token);
        var termsAfterDelete = (await listTermsResp.Content.ReadFromJsonAsync<List<TerminalDto>>(PergaJsonDefaults.ApiOptions, cts.Token))!;
        Assert.Empty(termsAfterDelete);

        // 3. Delete track & area and verify area.updated, terminal.changed(deleted:true), track.deleted, area.deleted arrived on WS!
        using var delTrackResp = await client.DeleteAsync($"/api/v1/tracks/{trackId}", cts.Token);
        Assert.Equal(HttpStatusCode.NoContent, delTrackResp.StatusCode);

        using var delAreaResp = await client.DeleteAsync($"/api/v1/areas/{area.Id}", cts.Token);
        Assert.Equal(HttpStatusCode.NoContent, delAreaResp.StatusCode);

        var observedKinds = new HashSet<string>(StringComparer.Ordinal);
        var sawTerminalDeletedPayload = false;
        while (!observedKinds.Contains("area.deleted"))
        {
            using var evtFrame = await PergaHostTestCluster.ReceiveTextJsonFrameAsync(ws, cts.Token);
            var kind = evtFrame.RootElement.GetProperty("kind").GetString()!;
            observedKinds.Add(kind);
            if (kind == "terminal.changed" &&
                evtFrame.RootElement.TryGetProperty("payload", out var termPayload) &&
                termPayload.TryGetProperty("deleted", out var delProp) &&
                delProp.ValueKind == JsonValueKind.True)
            {
                sawTerminalDeletedPayload = true;
            }
        }

        Assert.Contains("area.updated", observedKinds);
        Assert.Contains("track.deleted", observedKinds);
        Assert.Contains("area.deleted", observedKinds);
        Assert.True(sawTerminalDeletedPayload);
    }

    private static async IAsyncEnumerable<UnifiedAgentEvent> StreamBlockedFirstMessage(
        TaskCompletionSource started,
        Task release,
        TurnInput input,
        [EnumeratorCancellation] CancellationToken ct)
    {
        yield return new UnifiedAgentEvent.ThreadBound($"thr_{Guid.NewGuid():N}");
        yield return new UnifiedAgentEvent.ThinkingDelta("Starting async first turn...");
        started.TrySetResult();
        await release.WaitAsync(ct);
        yield return new UnifiedAgentEvent.TextDelta($"First response: {input.Prompt}");
        yield return new UnifiedAgentEvent.TurnCompleted(new TokenUsage(50, 20, 0, 100_000));
    }

    private static async IAsyncEnumerable<UnifiedAgentEvent> StreamQuickTurn(TurnInput input)
    {
        await Task.Yield();
        yield return new UnifiedAgentEvent.ThinkingDelta("Quick thought");
        yield return new UnifiedAgentEvent.TextDelta($"Echo: {input.Prompt}");
        yield return new UnifiedAgentEvent.TurnCompleted(new TokenUsage(30, 10, 0, 100_000));
    }

    private static async IAsyncEnumerable<UnifiedAgentEvent> StreamConclusiveDurableFailure()
    {
        await Task.Yield();
        yield return new UnifiedAgentEvent.TurnError("quota_exhausted", "Provider quota exceeded", IsRetryable: false, IsConclusive: true);
    }

    private static async Task RunCmdAsync(string workingDir, string fileName, params string[] args)
    {
        var psi = new ProcessStartInfo(fileName)
        {
            WorkingDirectory = workingDir,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false
        };
        foreach (var a in args)
        {
            psi.ArgumentList.Add(a);
        }

        using var proc = Process.Start(psi)!;
        await proc.WaitForExitAsync();
        if (proc.ExitCode != 0)
        {
            var err = await proc.StandardError.ReadToEndAsync();
            throw new InvalidOperationException($"{fileName} {string.Join(' ', args)} failed ({proc.ExitCode}): {err}");
        }
    }
}

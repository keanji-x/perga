using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Reflection;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Perga.Contracts;
using Perga.Host.Http;
using Perga.Host.IntegrationTests.Fixtures;
using Perga.Host.Serialization;
using Perga.Kernel;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.Storage.Sqlite;

namespace Perga.Host.IntegrationTests;

public sealed class TrackMailLinksIntegrationTests
{
    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(10);

    [Fact]
    public async Task OwnerAndBearerAreIsolatedAndLinkRevocationReturnsUniformUnauthorized()
    {
        await using var host = new PergaHostTestCluster(configureHostOptions: options =>
            options.AuthPublicOrigin = "https://mail.example.test/");
        var (trackId, _) = await host.CreateTrackAsync();
        var (otherTrackId, _) = await host.CreateTrackAsync();
        var first = await CreateLinkAsync(host, trackId, "Review partner", "create-once");
        var second = await CreateLinkAsync(host, trackId);
        Assert.Equal("https://mail.example.test", first.PublicOrigin);
        Assert.StartsWith("pgm_", first.Token);
        Assert.Equal($"/api/v1/mail-links/{first.Link.Id}", first.Link.EndpointPath);
        Assert.DoesNotContain(first.Token, first.Link.EndpointPath);

        using var replay = await CreateRequestAsync(host, trackId, "Review partner", "create-once");
        Assert.Equal(HttpStatusCode.Gone, replay.StatusCode);
        var ownerPath = OwnerPath(trackId);
        using var ownerWithBearer = await ExternalAsync(host, HttpMethod.Get, ownerPath, first.Token);
        Assert.Equal(HttpStatusCode.Unauthorized, ownerWithBearer.StatusCode);
        using var externalWithOwner = await host.AuthenticatedClient.GetAsync(first.Link.EndpointPath);
        await AssertUnauthorizedAsync(externalWithOwner);

        using var missing = await host.Client.GetAsync(first.Link.EndpointPath);
        using var invalid = await ExternalAsync(host, HttpMethod.Get, first.Link.EndpointPath, "pgm_" + new string('a', 43));
        using var mismatch = await ExternalAsync(host, HttpMethod.Get, first.Link.EndpointPath, second.Token);
        await AssertUnauthorizedAsync(missing, invalid, mismatch);
        using var wrongTrack = await RevokeAsync(host, otherTrackId, first.Link.Id);
        Assert.Equal(HttpStatusCode.NotFound, wrongTrack.StatusCode);

        using var infoResponse = await ExternalAsync(host, HttpMethod.Get, first.Link.EndpointPath, first.Token);
        var info = await ReadAsync<ExternalMailLinkInfoDto>(infoResponse);
        Assert.Equal(first.Link.Id, info.LinkId);
        Assert.Equal("Review partner", info.Label);
        Assert.Equal("open", info.TrackStatus);
        Assert.Equal(MessagesPath(first), info.Endpoints.SendMessage);
        Assert.Equal(MessagesPath(first), info.Endpoints.ListMessages);

        using var revoked = await RevokeAsync(host, trackId, first.Link.Id);
        Assert.NotNull((await ReadAsync<TrackMailLinkDto>(revoked)).RevokedAtMs);
        using var revokedInfo = await ExternalAsync(host, HttpMethod.Get, first.Link.EndpointPath, first.Token);
        using var revokedSend = await SendAsync(host, first, new("Question", "Text"));
        await AssertUnauthorizedAsync(revokedInfo, revokedSend);

        var listedJson = await host.AuthenticatedClient.GetStringAsync(ownerPath);
        Assert.DoesNotContain(first.Token, listedJson);
        Assert.DoesNotContain(second.Token, listedJson);
        Assert.Equal(2, JsonSerializer.Deserialize<TrackMailLinksResponseDto>(listedJson, PergaJsonDefaults.ApiOptions)!.Links.Count);
    }

    [Fact]
    public async Task ExternalDeliveryRepliesThroughMailSendAndRevocationEndsPendingLongPoll()
    {
        await using var host = CreateHostWithStoreProxy();
        var proxy = (MailLinkStoreProxy)host.Services.GetRequiredService<ITrackStore>();
        using var cancel = new CancellationTokenSource(TimeSpan.FromSeconds(45));
        var ct = cancel.Token;
        var (trackId, leadId) = await host.CreateTrackAsync();
        var link = await CreateLinkAsync(host, trackId, "Reviewer");
        var other = await CreateLinkAsync(host, trackId);
        var input = new SendExternalMailRequest("Follow-up", "Can you review this change?", "Peer AI");

        using var accepted = await SendAsync(host, link, input, "delivery-1");
        Assert.Equal(HttpStatusCode.Accepted, accepted.StatusCode);
        Assert.True(accepted.Headers.CacheControl?.NoStore);
        var inbound = await ReadAsync<ExternalMailMessageDto>(accepted);
        Assert.Equal("inbound", inbound.Direction);
        Assert.Equal("Peer AI", inbound.Sender);

        using var replay = await SendAsync(host, link, input, "delivery-1");
        Assert.Equal(HttpStatusCode.Accepted, replay.StatusCode);
        Assert.Equal(inbound, await ReadAsync<ExternalMailMessageDto>(replay));
        using var conflictingReplay = await SendAsync(host, link, input with { Body = "Changed" }, "delivery-1");
        Assert.Equal(HttpStatusCode.Conflict, conflictingReplay.StatusCode);
        using var foreignCursor = await ExternalAsync(host, HttpMethod.Get, $"{MessagesPath(other)}?after={inbound.Id}", other.Token);
        Assert.Equal(HttpStatusCode.BadRequest, foreignCursor.StatusCode);
        Assert.Equal("invalid_argument", (await ReadErrorAsync(foreignCursor)).Code);
        using var foreignParent = await SendAsync(host, other, input with { ReplyToMailId = inbound.Id });
        Assert.Equal(HttpStatusCode.BadRequest, foreignParent.StatusCode);

        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        await kernel.WaitForTrackIdleAsync(trackId, ct);
        Assert.Contains("[External Mail]", Assert.Single(host.AgentRuntime.ExecutedTurns).Input.Prompt);
        var caller = await kernel.OpenMcpCallerAsync(leadId, ct);
        var releaseRead = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var observed = proxy.ObserveNextEmptyPage(releaseRead.Task);
        var pending = ExternalAsync(host, HttpMethod.Get, $"{MessagesPath(link)}?after={inbound.Id}&waitMs=25000", link.Token, ct: ct);
        JsonElement result;
        try
        {
            await observed.WaitAsync(Deadline, ct);
            Assert.False(pending.IsCompleted);
            result = await kernel.InvokeKernelMcpToolAsync(caller, KernelMcpToolNames.MailSend,
                JsonSerializer.SerializeToElement(new { replyToMailId = inbound.Id, summary = "Reviewed", body = "Comments ready" }), ct);
        }
        finally
        {
            releaseRead.TrySetResult();
        }
        using var polled = await pending.WaitAsync(Deadline, ct);
        var reply = Assert.Single((await ReadAsync<ExternalMailMessagesPageDto>(polled)).Messages);
        Assert.Equal(result.GetProperty("id").GetString(), reply.Id);
        Assert.Equal("outbound", reply.Direction);
        Assert.Equal(inbound.Id, reply.ReplyToMailId);
        Assert.Equal("Comments ready", reply.Body);
        Assert.Equal(inbound.Id, Assert.Single(await kernel.ListMailsAsync(trackId, ct: ct)).Id);
        Assert.Single(host.AgentRuntime.ExecutedTurns);

        using var paged = await ExternalAsync(host, HttpMethod.Get, MessagesPath(link) + "?limit=1", link.Token);
        var page = await ReadAsync<ExternalMailMessagesPageDto>(paged);
        Assert.True(page.HasMore);
        Assert.Equal(inbound, Assert.Single(page.Messages));

        observed = proxy.ObserveNextEmptyPage();
        pending = ExternalAsync(host, HttpMethod.Get, $"{MessagesPath(link)}?after={reply.Id}&waitMs=25000", link.Token, ct: ct);
        await observed.WaitAsync(Deadline, ct);
        Assert.False(pending.IsCompleted);
        using var revoked = await RevokeAsync(host, trackId, link.Link.Id);
        var linkState = await ReadAsync<TrackMailLinkDto>(revoked);
        Assert.Equal(2, linkState.MessageCount);
        Assert.NotNull(linkState.LastUsedAtMs);
        using var interrupted = await pending.WaitAsync(Deadline, ct);
        await AssertUnauthorizedAsync(interrupted);
    }

    [Fact]
    public async Task AuthenticatedSendLosesToARevocationCommittedBeforeTheMailWrite()
    {
        await using var host = CreateHostWithStoreProxy();
        var (trackId, _) = await host.CreateTrackAsync();
        var link = await CreateLinkAsync(host, trackId);
        var proxy = (MailLinkStoreProxy)host.Services.GetRequiredService<ITrackStore>();
        var writeReached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseWrite = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        proxy.BeforeNextMailWrite = () =>
        {
            writeReached.SetResult();
            return releaseWrite.Task;
        };

        using var cancel = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var send = ExternalAsync(host, HttpMethod.Post, MessagesPath(link), link.Token,
            JsonContent.Create(new SendExternalMailRequest("Racing mail", "Body")), "racing-mail", cancel.Token);
        try
        {
            await writeReached.Task.WaitAsync(Deadline, cancel.Token);
            // Commit via SQLite while the authenticated request's actor is paused at the write port.
            var revoked = await proxy.Inner.RevokeTrackMailLinkAsync(trackId, link.Link.Id,
                host.TimeProvider.GetUtcNow().ToUnixTimeMilliseconds(), cancel.Token);
            Assert.NotNull(revoked?.RevokedAtMs);
        }
        finally
        {
            releaseWrite.TrySetResult();
        }

        using var denied = await send.WaitAsync(Deadline, cancel.Token);
        await AssertUnauthorizedAsync(denied);
        Assert.Empty(await proxy.Inner.ListMailsAsync(trackId, unreadOnly: false, ct: cancel.Token));
        Assert.DoesNotContain(await proxy.Inner.TrackWakes.ListAsync(trackId, cancel.Token), wake => wake.Kind == TrackWakeKinds.Mail);
    }

    [Fact]
    public async Task ClosedTrackKeepsThreadReadableAndRejectsExternalDelivery()
    {
        await using var host = new PergaHostTestCluster();
        var (trackId, _) = await host.CreateTrackAsync();
        var link = await CreateLinkAsync(host, trackId);
        using var sent = await SendAsync(host, link, new("First", "Delivered"));
        var inbound = await ReadAsync<ExternalMailMessageDto>(sent);
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        await kernel.WaitForTrackIdleAsync(trackId);
        await kernel.PatchTrackAsync(trackId, new PatchTrackRequest(Closed: true));

        using var denied = await SendAsync(host, link, new("Second", "Rejected"));
        Assert.Equal(HttpStatusCode.Conflict, denied.StatusCode);
        Assert.Equal("track_closed", (await ReadErrorAsync(denied)).Code);
        using var history = await ExternalAsync(host, HttpMethod.Get, MessagesPath(link), link.Token);
        var page = await ReadAsync<ExternalMailMessagesPageDto>(history);
        Assert.Equal("closed", page.TrackStatus);
        Assert.Equal(inbound, Assert.Single(page.Messages));
        Assert.Single(host.AgentRuntime.ExecutedTurns);
    }

    [Fact]
    public async Task StrictJsonAndFieldLimitsAreAppliedBeforeDelivery()
    {
        await using var host = new PergaHostTestCluster();
        var (trackId, _) = await host.CreateTrackAsync();
        var link = await CreateLinkAsync(host, trackId);
        foreach (var raw in new[]
        {
            """{"summary":"a","summary":"b","body":"valid"}""",
            """{"summary":"x","body":" ", "extra":true}""",
            """{"summary":"x","body":" "}""",
            """{"summary":"x"}""",
            $$"""{"summary":"{{new string('s', 201)}}","body":"valid"}""",
            $$"""{"summary":"x","body":"valid","sender":"{{new string('s', 81)}}"}"""
        })
        {
            using var invalid = await ExternalAsync(host, HttpMethod.Post, MessagesPath(link), link.Token,
                new StringContent(raw, Encoding.UTF8, "application/json"));
            Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
        }

        var maxBody = new string('é', 32_768);
        using var bodyTooLarge = await ExternalAsync(host, HttpMethod.Post, MessagesPath(link), link.Token,
            new StringContent($$"""{"summary":"x","body":"{{maxBody}}a"}""", Encoding.UTF8, "application/json"));
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, bodyTooLarge.StatusCode);

        var padded = """{"summary":"x","body":"valid"}""" + new string(' ', 96 * 1024);
        using var requestTooLarge = await ExternalAsync(host, HttpMethod.Post, MessagesPath(link), link.Token,
            new StringContent(padded, Encoding.UTF8, "application/json"));
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, requestTooLarge.StatusCode);

        using var maxBodyResponse = await ExternalAsync(host, HttpMethod.Post, MessagesPath(link), link.Token,
            new StringContent($$"""{"summary":"x","body":"{{maxBody}}"}""", Encoding.UTF8, "application/json"));
        Assert.Equal(HttpStatusCode.Accepted, maxBodyResponse.StatusCode);
        Assert.Equal(maxBody, (await ReadAsync<ExternalMailMessageDto>(maxBodyResponse)).Body);
    }

    [Fact]
    public async Task SendAndFailedAuthenticationWindowsReturnRetryAfter()
    {
        await using var host = CreateHostWithStoreProxy();
        var (trackId, _) = await host.CreateTrackAsync();
        var link = await CreateLinkAsync(host, trackId);
        var other = await CreateLinkAsync(host, trackId);
        for (var i = 0; i < 20; i++)
        {
            using var response = await SendAsync(host, link, new("Invalid", " "));
            Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        }
        using var sendLimited = await SendAsync(host, link, new("Invalid", " "));
        AssertRateLimited(sendLimited);
        using var otherLink = await SendAsync(host, other, new("Invalid", " "));
        Assert.Equal(HttpStatusCode.BadRequest, otherLink.StatusCode);

        var proxy = (MailLinkStoreProxy)host.Services.GetRequiredService<ITrackStore>();
        var tokenLookups = 0;
        proxy.AfterStoreCall = method =>
        {
            if (method == nameof(ITrackStore.FindActiveTrackMailLinkByTokenHashAsync))
                Interlocked.Increment(ref tokenLookups);
        };
        var invalidToken = "pgm_" + new string('a', 43);
        for (var i = 0; i < 30; i++)
        {
            using var unauthorized = await ExternalAsync(host, HttpMethod.Get, link.Link.EndpointPath, invalidToken);
            Assert.Equal(HttpStatusCode.Unauthorized, unauthorized.StatusCode);
        }
        Assert.Equal(30, Volatile.Read(ref tokenLookups));
        using var authLimited = await ExternalAsync(host, HttpMethod.Get, other.Link.EndpointPath, invalidToken);
        AssertRateLimited(authLimited);
        using var valid = await ExternalAsync(host, HttpMethod.Get, link.Link.EndpointPath, link.Token);
        AssertRateLimited(valid);
        Assert.Equal(30, Volatile.Read(ref tokenLookups));
    }

    [Fact]
    public async Task ClientPreGeneratedLinkAndTokenAreValidatedPersistedAndDeduplicated()
    {
        await using var host = new PergaHostTestCluster();
        var (trackId, _) = await host.CreateTrackAsync();
        var linkId = $"mlink_{Guid.NewGuid():N}";
        var token = "pgm_" + new string('A', 43);

        using var partial = await host.AuthenticatedClient.PostAsJsonAsync(OwnerPath(trackId),
            new CreateTrackMailLinkRequest("Bad", LinkId: linkId));
        Assert.Equal(HttpStatusCode.BadRequest, partial.StatusCode);

        using var badFormat = await host.AuthenticatedClient.PostAsJsonAsync(OwnerPath(trackId),
            new CreateTrackMailLinkRequest("Bad", LinkId: "mlink_short", Token: token));
        Assert.Equal(HttpStatusCode.BadRequest, badFormat.StatusCode);

        using var createdResponse = await host.AuthenticatedClient.PostAsJsonAsync(OwnerPath(trackId),
            new CreateTrackMailLinkRequest("Pre-generated", LinkId: linkId, Token: token));
        Assert.Equal(HttpStatusCode.Created, createdResponse.StatusCode);
        var created = await ReadAsync<CreateTrackMailLinkResponseDto>(createdResponse);
        Assert.Equal(linkId, created.Link.Id);
        Assert.Equal(token, created.Token);
        Assert.Equal(token[..10], created.Link.TokenPrefix);

        using var info = await ExternalAsync(host, HttpMethod.Get, created.Link.EndpointPath, token);
        Assert.Equal(HttpStatusCode.OK, info.StatusCode);

        using var duplicate = await host.AuthenticatedClient.PostAsJsonAsync(OwnerPath(trackId),
            new CreateTrackMailLinkRequest("Duplicate", LinkId: linkId, Token: "pgm_" + new string('B', 43)));
        Assert.Equal(HttpStatusCode.Conflict, duplicate.StatusCode);
    }

    private static PergaHostTestCluster CreateHostWithStoreProxy() => new(configureExtraServices: services =>
    {
        services.RemoveAll<ITrackStore>();
        services.AddSingleton<ITrackStore>(sp =>
        {
            var store = DispatchProxy.Create<ITrackStore, MailLinkStoreProxy>();
            var sqlite = sp.GetRequiredService<SqliteTrackStore>();
            sqlite.InitializeAsync().GetAwaiter().GetResult();
            ((MailLinkStoreProxy)store).Inner = sqlite;
            return store;
        });
    });

    private static void AssertRateLimited(HttpResponseMessage response)
    {
        Assert.Equal(HttpStatusCode.TooManyRequests, response.StatusCode);
        Assert.InRange(response.Headers.RetryAfter?.Delta?.TotalSeconds ?? 0, 1, 60);
        Assert.True(response.Headers.CacheControl?.NoStore);
    }

    private static async Task AssertUnauthorizedAsync(params HttpResponseMessage[] responses)
    {
        foreach (var response in responses)
        {
            Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
            Assert.True(response.Headers.CacheControl?.NoStore);
            Assert.Equal(new ApiErrorResponse("unauthorized", "Missing or invalid authorization token."), await ReadErrorAsync(response));
        }
    }

    private static string OwnerPath(string trackId) => $"/api/v1/tracks/{trackId}/mail-links";
    private static string MessagesPath(CreateTrackMailLinkResponseDto link) => link.Link.EndpointPath + "/messages";

    private static async Task<CreateTrackMailLinkResponseDto> CreateLinkAsync(
        PergaHostTestCluster host, string trackId, string? label = null, string? key = null)
    {
        using var response = await CreateRequestAsync(host, trackId, label, key);
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        Assert.True(response.Headers.CacheControl?.NoStore);
        return await ReadAsync<CreateTrackMailLinkResponseDto>(response);
    }

    private static async Task<HttpResponseMessage> CreateRequestAsync(PergaHostTestCluster host, string trackId, string? label, string? key)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, OwnerPath(trackId))
        {
            Content = JsonContent.Create(new CreateTrackMailLinkRequest(label))
        };
        if (key is not null) request.Headers.Add("Idempotency-Key", key);
        return await host.AuthenticatedClient.SendAsync(request);
    }

    private static Task<HttpResponseMessage> RevokeAsync(PergaHostTestCluster host, string trackId, string linkId) =>
        host.AuthenticatedClient.PostAsync($"{OwnerPath(trackId)}/{linkId}/revoke", content: null);

    private static Task<HttpResponseMessage> SendAsync(
        PergaHostTestCluster host, CreateTrackMailLinkResponseDto link, SendExternalMailRequest body, string? key = null) =>
        ExternalAsync(host, HttpMethod.Post, MessagesPath(link), link.Token, JsonContent.Create(body), key);

    private static async Task<HttpResponseMessage> ExternalAsync(PergaHostTestCluster host, HttpMethod method, string path,
        string token, HttpContent? content = null, string? key = null, CancellationToken ct = default)
    {
        using var request = new HttpRequestMessage(method, path) { Content = content };
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (key is not null) request.Headers.Add("Idempotency-Key", key);
        return await host.Client.SendAsync(request, ct);
    }

    private static async Task<T> ReadAsync<T>(HttpResponseMessage response)
    {
        Assert.True(response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
        return (await response.Content.ReadFromJsonAsync<T>(PergaJsonDefaults.ApiOptions))!;
    }

    private static async Task<ApiErrorResponse> ReadErrorAsync(HttpResponseMessage response) =>
        (await response.Content.ReadFromJsonAsync<ApiErrorResponse>(PergaJsonDefaults.ApiOptions))!;

    public class MailLinkStoreProxy : AnswerPublicationStoreProxy
    {
        private sealed record EmptyPageObservation(TaskCompletionSource Observed, Task Release);
        private EmptyPageObservation? _nextEmptyPage;
        public Func<Task>? BeforeNextMailWrite;

        public Task ObserveNextEmptyPage(Task? release = null)
        {
            var observed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            Interlocked.Exchange(ref _nextEmptyPage, new EmptyPageObservation(observed, release ?? Task.CompletedTask));
            return observed.Task;
        }

        protected override object? Invoke(MethodInfo? method, object?[]? args)
        {
            if (method?.Name == nameof(ITrackStore.UpsertMailAsync) && Interlocked.Exchange(ref BeforeNextMailWrite, null) is { } beforeWrite)
                return WriteAfterAsync(method, args, beforeWrite);

            var result = base.Invoke(method, args);
            return method?.Name == nameof(ITrackStore.ListExternalMailAsync) && _nextEmptyPage is not null
                ? ObserveReadAsync((Task<IReadOnlyList<MailDto>?>)result!)
                : result;
        }

        private async Task<MailDto> WriteAfterAsync(MethodInfo method, object?[]? args, Func<Task> beforeWrite)
        {
            await beforeWrite();
            return await (Task<MailDto>)base.Invoke(method, args)!;
        }

        private async Task<IReadOnlyList<MailDto>?> ObserveReadAsync(Task<IReadOnlyList<MailDto>?> read)
        {
            var mails = await read;
            if (mails is { Count: 0 } && Interlocked.Exchange(ref _nextEmptyPage, null) is { } observation)
            {
                observation.Observed.TrySetResult();
                await observation.Release;
            }
            return mails;
        }
    }
}

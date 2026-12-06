using Microsoft.AspNetCore.Http.HttpResults;
using Perga.Contracts;
using Perga.Host.Auth;
using Perga.Host.Configuration;
using Perga.Host.Serialization;
using Perga.Kernel;
using Perga.Kernel.Ports;

namespace Perga.Host.Http;

internal static class MailLinkEndpoints
{
    private const int MaxRequestBytes = 96 * 1024;

    public static void MapMailLinkEndpoints(this IEndpointRouteBuilder endpoints)
    {
        var owner = endpoints.MapGroup("/api/v1/tracks/{trackId}")
            .RequireAuthorization(PergaAuthPolicies.UserSession).WithMetadata(new RequestOriginGuard.BrowserWriteApi());

        owner.MapGet("/mail-links", ListLinksAsync);
        owner.MapPost("/mail-links", CreateLinkAsync).WithMetadata(
            new JsonRequestContract(typeof(CreateTrackMailLinkRequest), IsOptional: false),
            new StrictRequest(), new SuccessStatus(201), new ResponseHeader(201, "Cache-Control"));
        owner.MapPost("/mail-links/{linkId}/revoke", RevokeLinkAsync).WithMetadata(new NoRequestBody());

        var external = endpoints.MapGroup(TrackMailLinks.EndpointRoot)
            .RequireAuthorization(PergaAuthPolicies.TrackMailLinkOnly);

        external.MapPost("/{linkId}/messages", SendMessageAsync)
            .RequireRateLimiting(MailLinkRateLimiter.SendPolicy)
            .WithMetadata(new JsonRequestContract(typeof(SendExternalMailRequest), IsOptional: false),
                new StrictRequest(), new RequestHeader("Idempotency-Key", false),
                new ResponseHeader(202, "Cache-Control"), new ResponseHeader(429, "Retry-After", "integer"))
            .Produces<ExternalMailMessageDto>(202).Produces<ApiErrorResponse>(409)
            .Produces<ApiErrorResponse>(413).Produces<ApiErrorResponse>(429);
        external.MapGet("/{linkId}/messages", ListMessagesAsync).WithMetadata(new ResponseHeader(200, "Cache-Control"))
            .Produces<ApiErrorResponse>(429);
    }

    private static async Task<JsonHttpResult<TrackMailLinksResponseDto>> ListLinksAsync(
        string trackId, IPergaKernel kernel, PergaHostOptions options, CancellationToken ct) =>
        TypedResults.Json(new TrackMailLinksResponseDto(PublicOrigin(options),
            await kernel.ListTrackMailLinksAsync(trackId, ct).ConfigureAwait(false)), PergaJsonDefaults.ApiOptions);

    private static async Task<JsonHttpResult<CreateTrackMailLinkResponseDto>> CreateLinkAsync(
        string trackId, HttpContext context, IPergaKernel kernel, PergaHostOptions options, CancellationToken ct)
    {
        context.Response.Headers.CacheControl = "no-store";
        var request = await ReadStrictJsonAsync<CreateTrackMailLinkRequest>(context.Request, ct).ConfigureAwait(false);
        var (link, token) = await kernel.CreateTrackMailLinkAsync(trackId, request.Label, ct,
            request.LinkId, request.Token).ConfigureAwait(false);
        return TypedResults.Json(new CreateTrackMailLinkResponseDto(PublicOrigin(options), link, token), PergaJsonDefaults.ApiOptions,
            statusCode: StatusCodes.Status201Created);
    }

    private static async Task<JsonHttpResult<TrackMailLinkDto>> RevokeLinkAsync(
        string trackId, string linkId, IPergaKernel kernel, CancellationToken ct) =>
        TypedResults.Json(await kernel.RevokeTrackMailLinkAsync(trackId, linkId, ct).ConfigureAwait(false), PergaJsonDefaults.ApiOptions);

    private static async Task<JsonHttpResult<ExternalMailMessageDto>> SendMessageAsync(
        string linkId, HttpContext context, IPergaKernel kernel, CancellationToken ct)
    {
        _ = linkId;
        var request = await ReadStrictJsonAsync<SendExternalMailRequest>(context.Request, ct).ConfigureAwait(false);
        var access = context.Features.Get<TrackMailLinkAccess>()!;
        var message = await kernel.ReceiveExternalMailAsync(access, request, HttpIdempotency.OptionalKey(context), ct)
            .ConfigureAwait(false);
        return TypedResults.Json(message, PergaJsonDefaults.ApiOptions, statusCode: StatusCodes.Status202Accepted);
    }

    private static async Task<JsonHttpResult<ExternalMailMessagesPageDto>> ListMessagesAsync(
        string linkId, string? after, int? limit, int? waitMs, IPergaKernel kernel, CancellationToken ct) =>
        TypedResults.Json(await kernel.ListExternalMailAsync(linkId, after, limit ?? TrackMailLinks.DefaultPageSize, waitMs ?? 0, ct)
            .ConfigureAwait(false), PergaJsonDefaults.ApiOptions);

    private static string? PublicOrigin(PergaHostOptions options) =>
        RequestOriginGuard.TryOrigin(options.AuthPublicOrigin, out var origin) ? origin : null;

    private static async Task<T> ReadStrictJsonAsync<T>(HttpRequest request, CancellationToken ct) where T : class
    {
        var result = await StrictJsonRequest.TryReadAsync<T>(request, MaxRequestBytes, ct, zeroMemory: true).ConfigureAwait(false);
        return result.Status switch
        {
            StrictJsonReadStatus.Ok => result.Value!,
            StrictJsonReadStatus.UnsupportedMediaType =>
                throw new BadHttpRequestException("Content-Type must be application/json.", StatusCodes.Status415UnsupportedMediaType),
            StrictJsonReadStatus.PayloadTooLarge =>
                throw new KernelException(KernelErrorCode.PayloadTooLarge, "The JSON request exceeds 96 KB."),
            StrictJsonReadStatus.InvalidJson =>
                throw KernelException.InvalidArgument("Invalid JSON request body."),
            _ => throw KernelException.InvalidArgument("Request body must be a JSON object.")
        };
    }
}

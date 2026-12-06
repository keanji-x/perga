using System.Net.Http.Headers;
using System.Security.Claims;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Authentication;
using Microsoft.Extensions.Options;
using Perga.Kernel;
using Perga.Kernel.Ports;

namespace Perga.Host.Auth;

internal sealed class TrackMailLinkAuthenticationHandler(
    IOptionsMonitor<AuthenticationSchemeOptions> options, ILoggerFactory logger, UrlEncoder encoder, ITrackStore store,
    MailLinkRateLimiter limiter)
    : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    protected override async Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        Response.Headers.CacheControl = "no-store";
        if (limiter.IsAuthThrottled(Context))
            return AuthenticateResult.NoResult();

        if (Request.RouteValues["linkId"] is not string linkId ||
            Request.Headers.Authorization.Count != 1 ||
            !AuthenticationHeaderValue.TryParse(Request.Headers.Authorization[0], out var header) ||
            !string.Equals(header.Scheme, "Bearer", StringComparison.OrdinalIgnoreCase) ||
            header.Parameter is not { Length: 47 } token || !token.StartsWith("pgm_", StringComparison.Ordinal))
            return AuthenticateResult.NoResult();

        var link = await store.FindActiveTrackMailLinkByTokenHashAsync(TrackMailLinks.HashToken(token), Context.RequestAborted)
            .ConfigureAwait(false);
        if (link is null || link.Id != linkId)
            return AuthenticateResult.NoResult();

        Context.Features.Set(link);
        return PergaAuthentication.Ticket(Scheme.Name, new Claim(ClaimTypes.NameIdentifier, link.Id));
    }
}

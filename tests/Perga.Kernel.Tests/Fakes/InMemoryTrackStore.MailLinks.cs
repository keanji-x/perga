using Perga.Contracts;
using Perga.Kernel.Ports;

namespace Perga.Kernel.Tests.Fakes;

internal sealed partial class InMemoryTrackStore
{
    private readonly Dictionary<string, (TrackMailLink Link, string TokenHash)> _mailLinks = new();

    public Task CreateTrackMailLinkAsync(TrackMailLink link, string tokenHash, ResourceCreationKey? key, CancellationToken ct)
    {
        lock (_gate)
        {
            if (key is not null && FindCreationAsync(key, ct).GetAwaiter().GetResult() is not null)
                throw new KernelException(KernelErrorCode.IdempotencyKeyExhausted, "Token was shown once.");
            _mailLinks.Add(link.Id, (link, tokenHash));
            SaveReceipt(key, link.Id);
            return Task.CompletedTask;
        }
    }

    public Task<IReadOnlyList<TrackMailLink>> ListTrackMailLinksAsync(string trackId, CancellationToken ct)
    {
        lock (_gate)
            return Task.FromResult<IReadOnlyList<TrackMailLink>>(_mailLinks.Values.Select(row => row.Link)
                .Where(link => link.TrackId == trackId).OrderByDescending(link => link.CreatedAtMs)
                .Select(WithMessageCount).ToArray());
    }

    public Task<TrackMailLink?> RevokeTrackMailLinkAsync(string trackId, string linkId, long nowMs, CancellationToken ct)
    {
        lock (_gate)
        {
            if (!_mailLinks.TryGetValue(linkId, out var row) || row.Link.TrackId != trackId)
                return Task.FromResult<TrackMailLink?>(null);
            var link = row.Link with { RevokedAtMs = row.Link.RevokedAtMs ?? nowMs };
            _mailLinks[linkId] = (link, row.TokenHash);
            return Task.FromResult<TrackMailLink?>(WithMessageCount(link));
        }
    }

    public Task<TrackMailLinkAccess?> FindActiveTrackMailLinkAsync(string linkId, CancellationToken ct)
    {
        lock (_gate)
            return Task.FromResult(GetActiveMailLink(linkId));
    }

    public Task<TrackMailLinkAccess?> FindActiveTrackMailLinkByTokenHashAsync(string tokenHash, CancellationToken ct)
    {
        lock (_gate)
            return Task.FromResult(_mailLinks.Values.Where(row => row.TokenHash == tokenHash)
                .Select(row => GetActiveMailLink(row.Link.Id)).SingleOrDefault());
    }

    private TrackMailLinkAccess? GetActiveMailLink(string linkId) =>
        _mailLinks.TryGetValue(linkId, out var row) && row.Link.RevokedAtMs is null &&
        _tracks.TryGetValue(row.Link.TrackId, out var track)
            ? new(linkId, row.Link.TrackId, row.Link.Label, track.ClosedAtMs)
            : null;

    public Task<IReadOnlyList<MailDto>?> ListExternalMailAsync(string linkId, string? after, int limit, CancellationToken ct)
    {
        lock (_gate)
        {
            var ordered = ThreadMails(linkId).OrderBy(mail => mail.CreatedAtMs).ThenBy(mail => mail.Id, StringComparer.Ordinal).ToArray();
            var offset = after is null ? 0 : Array.FindIndex(ordered, mail => mail.Id == after) + 1;
            return Task.FromResult<IReadOnlyList<MailDto>?>(after is not null && offset == 0
                ? null : ordered.Skip(offset).Take(limit).ToArray());
        }
    }

    private IEnumerable<MailDto> ThreadMails(string linkId) =>
        _mailsByToTrack.Values.SelectMany(list => list).Where(mail => mail.MailLinkId == linkId);

    private TrackMailLink WithMessageCount(TrackMailLink link) => link with { MessageCount = ThreadMails(link.Id).Count() };

    private TrackMailLinkAccess ValidateExternalMail(MailDto mail, string linkId)
    {
        var link = GetActiveMailLink(linkId);
        var inbound = mail.Direction == MailDirections.ExternalIn;
        if (link is null || link.TrackId != mail.ToTrackId)
            throw inbound ? TrackMailLinks.Unauthorized() : KernelException.Conflict("This external mail link has been revoked.");
        if (inbound && link.ClosedAtMs is not null)
            throw TrackMailLinks.Closed();
        if (inbound && mail.ReplyToMailId is { } parentId && !ThreadMails(linkId).Any(parent => parent.Id == parentId))
            throw KernelException.InvalidArgument("replyToMailId must refer to a message in this mail link.");
        return link;
    }
}

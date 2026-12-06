namespace Perga.Contracts;

public static class MailDirections
{
    public const string Internal = "internal";
    public const string ExternalIn = "external_in";
    public const string ExternalOut = "external_out";
}

public sealed record TrackMailLinkDto(string Id, string TrackId, string Label, string TokenPrefix, string EndpointPath,
    long CreatedAtMs, long? LastUsedAtMs, long? RevokedAtMs, int MessageCount);

public sealed record TrackMailLinksResponseDto(string? PublicOrigin, IReadOnlyList<TrackMailLinkDto> Links);
public sealed record CreateTrackMailLinkRequest(string? Label = null, string? LinkId = null, string? Token = null);
public sealed record CreateTrackMailLinkResponseDto(string? PublicOrigin, TrackMailLinkDto Link, string Token);

public sealed record ExternalMailLinkInfoDto(string LinkId, string Label, string TrackStatus, ExternalMailEndpointsDto Endpoints);
public sealed record ExternalMailEndpointsDto(string SendMessage, string ListMessages);
public sealed record SendExternalMailRequest(string Summary, string Body, string? Sender = null, string? ReplyToMailId = null);
public sealed record ExternalMailMessageDto(string Id, string Direction, string Summary, string Body, string? Sender,
    string? ReplyToMailId, long CreatedAtMs);
public sealed record ExternalMailMessagesPageDto(string LinkId, string TrackStatus, IReadOnlyList<ExternalMailMessageDto> Messages, bool HasMore);

using System.Security.Cryptography;
using System.Text;
using Perga.Contracts;
using Perga.Kernel.Ports;

namespace Perga.Kernel;

public static class TrackMailLinks
{
    public const string EndpointRoot = "/api/v1/mail-links";
    public const int MaxWaitMs = 25_000;
    public const int DefaultPageSize = 50;
    public const int MaxPageSize = 100;

    public static string HashToken(string token) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(token)));

    internal static string NewToken() => "pgm_" + Convert.ToBase64String(RandomNumberGenerator.GetBytes(32))
        .TrimEnd('=').Replace('+', '-').Replace('/', '_');

    internal static bool IsValidLinkId(string value) =>
        value.Length == 38 && value.StartsWith("mlink_", StringComparison.Ordinal) &&
        IsLowerHex(value.AsSpan(6));

    internal static bool IsValidToken(string value) =>
        value.Length == 47 && value.StartsWith("pgm_", StringComparison.Ordinal) &&
        IsBase64Url(value.AsSpan(4));

    private static bool IsLowerHex(ReadOnlySpan<char> chars)
    {
        foreach (var ch in chars)
            if (ch is not (>= '0' and <= '9' or >= 'a' and <= 'f'))
                return false;
        return true;
    }

    private static bool IsBase64Url(ReadOnlySpan<char> chars)
    {
        foreach (var ch in chars)
            if (ch is not (>= '0' and <= '9' or >= 'a' and <= 'z' or >= 'A' and <= 'Z' or '-' or '_'))
                return false;
        return true;
    }

    internal static string EndpointPath(string linkId) => $"{EndpointRoot}/{linkId}";

    internal static TrackMailLinkDto ToDto(TrackMailLink link) =>
        new(link.Id, link.TrackId, link.Label, link.TokenPrefix, EndpointPath(link.Id), link.CreatedAtMs,
            link.LastUsedAtMs, link.RevokedAtMs, link.MessageCount);

    internal static ExternalMailMessageDto ToExternalMessage(MailDto mail) =>
        new(mail.Id, mail.Direction == MailDirections.ExternalIn ? "inbound" : "outbound",
            mail.Summary, mail.Body, mail.SenderLabel, mail.ReplyToMailId, mail.CreatedAtMs);

    public static KernelException Unauthorized() =>
        new(KernelErrorCode.Unauthorized, "Missing or invalid authorization token.");

    public static KernelException Closed() => new(KernelErrorCode.TrackClosed, "The Track is closed.");
}

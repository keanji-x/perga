using System.Buffers.Text;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Perga.Contracts;

namespace Perga.Kernel;

public sealed partial class PergaKernelService
{
    // Search cursors are short-lived navigation state and expire when the host restarts.
    private static readonly byte[] SessionSearchCursorKey = RandomNumberGenerator.GetBytes(32);
    private sealed record SessionSearchPosition(int Score, long UpdatedAtMs, string SessionId);

    public async Task<SessionSearchPageDto> SearchSessionsAsync(
        string? q, string? areaId, string? trackId, int? limit, string? cursor, CancellationToken ct)
    {
        q = q?.Trim() ?? "";
        areaId = string.IsNullOrEmpty(areaId) ? null : areaId;
        trackId = string.IsNullOrEmpty(trackId) ? null : trackId;
        if (areaId is not null && trackId is not null)
            throw KernelException.InvalidArgument("Specify either areaId or trackId.");
        if (limit is < 1 or > 100)
            throw KernelException.InvalidArgument("Limit must be between 1 and 100.");

        var pageSize = limit ?? 30;
        SessionSearchPosition? after = null;
        if (cursor is not null)
        {
            var parts = cursor.Split('.', 2);
            if (parts.Length != 2 || !CryptographicOperations.FixedTimeEquals(
                Encoding.UTF8.GetBytes(parts[1]), Encoding.UTF8.GetBytes(Sign(parts[0]))))
                throw KernelException.InvalidArgument("Invalid session search cursor.");

            after = JsonSerializer.Deserialize<SessionSearchPosition>(Base64Url.DecodeFromChars(parts[0]));
        }

        var ranked = q.Length > 0;
        var rows = await _store.ReadSessionSearchItemsAsync(areaId, trackId,
            !ranked && after is not null ? (after.UpdatedAtMs, after.SessionId) : null,
            ranked ? null : pageSize + 1, ct).ConfigureAwait(false);
        var tokens = q.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        var scored = rows.Select(item => (Item: item, Score: ranked ? ScoreSessionSearch(item, q, tokens) : 0));
        if (ranked)
        {
            scored = scored.Where(row => row.Score > 0 && (after is null || row.Score < after.Score ||
                    (row.Score == after.Score && (row.Item.UpdatedAtMs < after.UpdatedAtMs ||
                        (row.Item.UpdatedAtMs == after.UpdatedAtMs &&
                            string.CompareOrdinal(row.Item.SessionId, after.SessionId) < 0)))))
                .OrderByDescending(row => row.Score)
                .ThenByDescending(row => row.Item.UpdatedAtMs)
                .ThenByDescending(row => row.Item.SessionId, StringComparer.Ordinal);
        }

        var page = scored.Take(pageSize + 1).ToArray();
        string? nextCursor = null;
        if (page.Length > pageSize)
        {
            var last = page[pageSize - 1];
            var position = new SessionSearchPosition(last.Score, last.Item.UpdatedAtMs, last.Item.SessionId);
            var payload = Base64Url.EncodeToString(JsonSerializer.SerializeToUtf8Bytes(position));
            nextCursor = $"{payload}.{Sign(payload)}";
        }

        return new(page.Take(pageSize).Select(row => row.Item).ToArray(), nextCursor);

        string Sign(string payload) => Base64Url.EncodeToString(HMACSHA256.HashData(SessionSearchCursorKey,
            JsonSerializer.SerializeToUtf8Bytes(new { payload, q, areaId, trackId })));
    }

    private static int ScoreSessionSearch(SessionSearchItemDto item, string query, string[] tokens)
    {
        const StringComparison comparison = StringComparison.OrdinalIgnoreCase;
        var trackTitle = DisplayTrackTitle(item.TrackTitle);
        var effectiveTitle = EffectiveSessionTitle(item, trackTitle);
        if (string.Equals(effectiveTitle, query, comparison)) return 6;
        if (effectiveTitle.StartsWith(query, comparison)) return 5;
        if (effectiveTitle.Contains(query, comparison)) return 4;
        if (trackTitle.Contains(query, comparison)) return 3;
        if (item.AreaName.Contains(query, comparison)) return 2;
        return tokens.All(token => IsSubsequence(token, effectiveTitle) ||
            IsSubsequence(token, trackTitle) || IsSubsequence(token, item.AreaName)) ? 1 : 0;
    }

    private static string DisplayTrackTitle(string trackTitle)
    {
        var trimmed = trackTitle.Trim();
        return trimmed.Length > 0 ? trimmed : "Untitled track";
    }

    private static string EffectiveSessionTitle(SessionSearchItemDto item, string displayTrackTitle)
    {
        if (item.IsLead && (item.Title is null || string.Equals(item.Title, "Lead", StringComparison.Ordinal)))
            return displayTrackTitle;
        return item.Title ?? "Assistant";
    }

    private static bool IsSubsequence(string token, string text)
    {
        if (token.Length > text.Length) return false;
        var index = 0;
        foreach (var character in text)
        {
            if (char.ToUpperInvariant(character) == char.ToUpperInvariant(token[index]) && ++index == token.Length)
                return true;
        }

        return false;
    }
}

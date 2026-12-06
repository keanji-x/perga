using Dapper;
using Microsoft.Data.Sqlite;
using Perga.Kernel;
using Perga.Kernel.Ports;

namespace Perga.Storage.Sqlite;

internal sealed class TrackMailLinkRepository(SqliteStoreContext context)
{
    private const string LinkSelect = """
        SELECT id AS Id, track_id AS TrackId, label AS Label, token_prefix AS TokenPrefix,
               created_at_ms AS CreatedAtMs, last_used_at_ms AS LastUsedAtMs, revoked_at_ms AS RevokedAtMs,
               (SELECT COUNT(*) FROM mails WHERE mail_link_id = track_mail_links.id) AS MessageCount
        FROM track_mail_links
        """;

    private sealed class LinkRow
    {
        public string Id { get; init; } = string.Empty;
        public string TrackId { get; init; } = string.Empty;
        public string Label { get; init; } = string.Empty;
        public string TokenPrefix { get; init; } = string.Empty;
        public long CreatedAtMs { get; init; }
        public long? LastUsedAtMs { get; init; }
        public long? RevokedAtMs { get; init; }
        public long MessageCount { get; init; }

        public TrackMailLink ToLink() =>
            new(Id, TrackId, Label, TokenPrefix, CreatedAtMs, LastUsedAtMs, RevokedAtMs, checked((int)MessageCount));
    }

    private const string ActiveLinkSelect = """
        SELECT l.id AS Id, l.track_id AS TrackId, l.label AS Label, t.closed_at_ms AS ClosedAtMs
        FROM track_mail_links l JOIN tracks t ON t.id = l.track_id
        WHERE l.revoked_at_ms IS NULL
        """;

    public Task CreateAsync(TrackMailLink link, string tokenHash, ResourceCreationKey? key, CancellationToken ct) =>
        context.Writer.EnqueueAsync(async (conn, tx, token) =>
        {
            if (await CreationRepository.FindCreationInternalAsync(conn, tx, key, token).ConfigureAwait(false) is not null)
                throw new KernelException(KernelErrorCode.IdempotencyKeyExhausted,
                    "This request already created a mail link. Its token was shown once.",
                    "List this Track's mail links to find or revoke the previously created link.");

            try
            {
                await conn.ExecuteAsync(new CommandDefinition(
                    """
                    INSERT INTO track_mail_links (id, track_id, label, token_hash, token_prefix, created_at_ms)
                    VALUES (@Id, @TrackId, @Label, @TokenHash, @TokenPrefix, @CreatedAtMs);
                    """,
                    new { link.Id, link.TrackId, link.Label, TokenHash = tokenHash, link.TokenPrefix, link.CreatedAtMs },
                    tx, cancellationToken: token)).ConfigureAwait(false);
            }
            catch (SqliteException ex) when (ex.SqliteExtendedErrorCode is 1555 or 2067) // PRIMARYKEY / UNIQUE
            {
                throw KernelException.Conflict("Mail link ID or token already exists.");
            }
            await CreationRepository.InsertResourceReceiptAsync(conn, tx, key, link.Id, link.CreatedAtMs, null, token).ConfigureAwait(false);
        }, ct);

    public async Task<IReadOnlyList<TrackMailLink>> ListAsync(string trackId, CancellationToken ct)
    {
        await using var conn = await context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        return (await conn.QueryAsync<LinkRow>(new CommandDefinition(
            LinkSelect + " WHERE track_id = @trackId ORDER BY created_at_ms DESC, id;",
            new { trackId }, cancellationToken: ct)).ConfigureAwait(false)).Select(row => row.ToLink()).ToArray();
    }

    public Task<TrackMailLink?> RevokeAsync(string trackId, string linkId, long nowMs, CancellationToken ct) =>
        context.Writer.EnqueueAsync(async (conn, tx, token) =>
        {
            var args = new { trackId, linkId, nowMs };
            await conn.ExecuteAsync(new CommandDefinition(
                """
                UPDATE track_mail_links SET revoked_at_ms = @nowMs
                WHERE id = @linkId AND track_id = @trackId AND revoked_at_ms IS NULL;
                """, args, tx, cancellationToken: token)).ConfigureAwait(false);
            var row = await conn.QuerySingleOrDefaultAsync<LinkRow>(new CommandDefinition(
                LinkSelect + " WHERE id = @linkId AND track_id = @trackId;", args, tx, cancellationToken: token)).ConfigureAwait(false);
            return row?.ToLink();
        }, ct);

    public async Task<TrackMailLinkAccess?> FindActiveByIdAsync(string linkId, CancellationToken ct)
    {
        await using var conn = await context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        return await FindActiveByIdAsync(conn, null, linkId, ct).ConfigureAwait(false);
    }

    public async Task<TrackMailLinkAccess?> FindActiveByHashAsync(string tokenHash, CancellationToken ct)
    {
        await using var conn = await context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        return await conn.QuerySingleOrDefaultAsync<TrackMailLinkAccess>(new CommandDefinition(
            ActiveLinkSelect + " AND l.token_hash = @tokenHash;", new { tokenHash }, cancellationToken: ct)).ConfigureAwait(false);
    }

    internal static Task<TrackMailLinkAccess?> FindActiveByIdAsync(SqliteConnection conn, SqliteTransaction? tx, string linkId, CancellationToken ct) =>
        conn.QuerySingleOrDefaultAsync<TrackMailLinkAccess>(new CommandDefinition(
            ActiveLinkSelect + " AND l.id = @linkId;", new { linkId }, tx, cancellationToken: ct));

    internal static Task TouchAsync(SqliteConnection conn, SqliteTransaction tx, string linkId, long nowMs, CancellationToken ct) =>
        conn.ExecuteAsync(new CommandDefinition(
            """
            UPDATE track_mail_links SET last_used_at_ms = @nowMs
            WHERE id = @linkId AND (last_used_at_ms IS NULL OR last_used_at_ms < @nowMs);
            """, new { linkId, nowMs }, tx, cancellationToken: ct));
}

using System.Net;
using System.Text.Json;
using System.Text.Json.Serialization;
using Perga.Kernel;

namespace Perga.Host.SystemUpgrade;

public sealed record GitHubRelease(
    [property: JsonPropertyName("tag_name")] string Tag,
    [property: JsonPropertyName("name")] string? Name,
    [property: JsonPropertyName("published_at")] string? PublishedAt,
    [property: JsonPropertyName("body")] string? Body,
    [property: JsonPropertyName("assets")] IReadOnlyList<GitHubReleaseAsset> Assets);

public sealed record GitHubReleaseAsset(
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("browser_download_url")] string DownloadUrl);

public interface IGitHubReleaseClient
{
    Task<GitHubRelease> GetReleaseAsync(string repository, string? tag, CancellationToken ct);
    Task<byte[]> GetAssetAsync(Uri uri, int maxBytes, CancellationToken ct);
}

internal sealed class GitHubReleaseClient(HttpClient http) : IGitHubReleaseClient
{
    public async Task<GitHubRelease> GetReleaseAsync(string repository, string? tag, CancellationToken ct)
    {
        var route = tag is null ? "latest" : $"tags/{Uri.EscapeDataString(tag)}";
        var bytes = await GetAsync(new Uri($"https://api.github.com/repos/{repository}/releases/{route}"),
            1024 * 1024, followAssetRedirects: false, ct).ConfigureAwait(false);
        try
        {
            return JsonSerializer.Deserialize<GitHubRelease>(bytes) is { Tag.Length: > 0, Assets: not null } release
                ? release
                : throw KernelException.Conflict("GitHub returned invalid release metadata.");
        }
        catch (JsonException ex)
        {
            throw new KernelException(KernelErrorCode.Conflict, "GitHub returned invalid release metadata.", innerException: ex);
        }
    }

    public Task<byte[]> GetAssetAsync(Uri uri, int maxBytes, CancellationToken ct) =>
        GetAsync(uri, maxBytes, followAssetRedirects: true, ct);

    private async Task<byte[]> GetAsync(Uri uri, int maxBytes, bool followAssetRedirects, CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(http.Timeout);
        try
        {
            for (var hops = 0; ; hops++)
            {
                using var response = await http.GetAsync(uri, HttpCompletionOption.ResponseHeadersRead, deadline.Token).ConfigureAwait(false);
                if (followAssetRedirects && response.StatusCode is HttpStatusCode.MovedPermanently or HttpStatusCode.Found
                    or HttpStatusCode.SeeOther or HttpStatusCode.TemporaryRedirect or HttpStatusCode.PermanentRedirect)
                {
                    if (hops >= 3 || response.Headers.Location is not { } location ||
                        !Uri.TryCreate(uri, location, out var next) || next.Scheme != Uri.UriSchemeHttps ||
                        !next.IsDefaultPort || next.UserInfo.Length != 0 || next.Fragment.Length != 0 ||
                        next.Host is not ("github.com" or "objects.githubusercontent.com" or "release-assets.githubusercontent.com"))
                        throw KernelException.Conflict("GitHub release asset redirected outside the allowed download locations or exceeded three redirects.");
                    uri = next;
                    continue;
                }

                if (response.StatusCode == HttpStatusCode.NotFound)
                    throw KernelException.NotFound("GitHub release or release asset was not found.");
                if (!response.IsSuccessStatusCode)
                    throw KernelException.Conflict($"GitHub release request failed (HTTP {(int)response.StatusCode}).");

                await response.Content.LoadIntoBufferAsync(maxBytes, deadline.Token).ConfigureAwait(false);
                return await response.Content.ReadAsByteArrayAsync(deadline.Token).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw KernelException.Conflict("GitHub release request timed out.");
        }
        catch (HttpRequestException ex)
        {
            throw new KernelException(KernelErrorCode.Conflict, "Could not read the GitHub release response.", innerException: ex);
        }
    }
}

using System.Buffers;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using Perga.Host.Serialization;

namespace Perga.Host.Http;

internal enum StrictJsonReadStatus { Ok, UnsupportedMediaType, PayloadTooLarge, InvalidJson, NullBody }

internal readonly record struct StrictJsonReadResult<T>(StrictJsonReadStatus Status, T? Value = default) where T : class;

internal static class StrictJsonRequest
{
    public static readonly JsonSerializerOptions Options = new(PergaJsonDefaults.ApiOptions)
    {
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        AllowDuplicateProperties = false,
        PropertyNameCaseInsensitive = false
    };

    public static async Task<StrictJsonReadResult<T>> TryReadAsync<T>(
        HttpRequest request, int maxBytes, CancellationToken ct, bool zeroMemory = false) where T : class
    {
        if (!RequestOriginGuard.HasApplicationJson(request))
            return new(StrictJsonReadStatus.UnsupportedMediaType);
        if (request.ContentLength > maxBytes)
            return new(StrictJsonReadStatus.PayloadTooLarge);

        var buffer = ArrayPool<byte>.Shared.Rent(maxBytes + 1);
        try
        {
            var length = await request.Body.ReadAtLeastAsync(buffer.AsMemory(0, maxBytes + 1), maxBytes + 1,
                throwOnEndOfStream: false, cancellationToken: ct).ConfigureAwait(false);
            if (length > maxBytes)
                return new(StrictJsonReadStatus.PayloadTooLarge);
            try
            {
                var value = JsonSerializer.Deserialize<T>(buffer.AsSpan(0, length), Options);
                return value is null ? new(StrictJsonReadStatus.NullBody) : new(StrictJsonReadStatus.Ok, value);
            }
            catch (JsonException)
            {
                return new(StrictJsonReadStatus.InvalidJson);
            }
        }
        finally
        {
            if (zeroMemory) CryptographicOperations.ZeroMemory(buffer.AsSpan(0, maxBytes + 1));
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }
}

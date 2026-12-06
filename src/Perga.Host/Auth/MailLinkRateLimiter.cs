using System.Globalization;
using System.Net;
using Perga.Host.Http;
using Perga.Host.Serialization;

namespace Perga.Host.Auth;

internal sealed class MailLinkRateLimiter(TimeProvider time)
{
    private readonly SlidingWindow<IPAddress> _failedAuth = new(time, 30);
    private readonly SlidingWindow<(string LinkId, IPAddress Ip)> _sends = new(time, 20);

    public bool IsAuthThrottled(HttpContext context) => _failedAuth.IsThrottled(RemoteIp(context));

    public int RecordAuthFailure(HttpContext context) => _failedAuth.Record(RemoteIp(context));

    public int RecordSend(HttpContext context, string linkId) => _sends.Record((linkId, RemoteIp(context)));

    public static IResult Rejected(HttpContext context, int retryAfterSeconds)
    {
        context.Response.Headers.RetryAfter = retryAfterSeconds.ToString(CultureInfo.InvariantCulture);
        return TypedResults.Json(new ApiErrorResponse("rate_limited", "Too many mail link requests."),
            PergaJsonDefaults.ApiOptions, statusCode: StatusCodes.Status429TooManyRequests);
    }

    private static IPAddress RemoteIp(HttpContext context)
    {
        var address = context.Connection.RemoteIpAddress ?? IPAddress.None;
        return address.IsIPv4MappedToIPv6 ? address.MapToIPv4() : address;
    }

    private sealed class SlidingWindow<TKey>(TimeProvider time, int limit) where TKey : notnull
    {
        private static readonly TimeSpan Window = TimeSpan.FromMinutes(1);
        private readonly object _gate = new();
        private readonly Queue<(TKey Key, long At)> _events = new();
        private readonly Dictionary<TKey, Queue<long>> _partitions = new();

        public bool IsThrottled(TKey key)
        {
            lock (_gate)
            {
                return _partitions.TryGetValue(key, out var attempts) && attempts.Count >= limit &&
                    time.GetElapsedTime(attempts.Peek(), time.GetTimestamp()) < Window;
            }
        }

        public int Record(TKey key)
        {
            lock (_gate)
            {
                var now = time.GetTimestamp();
                while (_events.TryPeek(out var oldest) && time.GetElapsedTime(oldest.At, now) >= Window)
                {
                    _events.Dequeue();
                    var expired = _partitions[oldest.Key];
                    expired.Dequeue();
                    if (expired.Count == 0)
                        _partitions.Remove(oldest.Key);
                }

                if (!_partitions.TryGetValue(key, out var attempts))
                    _partitions.Add(key, attempts = new Queue<long>());
                if (attempts.Count >= limit)
                    return (int)Math.Ceiling((Window - time.GetElapsedTime(attempts.Peek(), now)).TotalSeconds);

                attempts.Enqueue(now);
                _events.Enqueue((key, now));
                return 0;
            }
        }
    }
}

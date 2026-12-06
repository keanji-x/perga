using System.Globalization;
using System.Net;
using System.Threading.RateLimiting;
using Perga.Host.Http;
using Perga.Host.Serialization;

namespace Perga.Host.Auth;

internal sealed class MailLinkRateLimiter : IDisposable
{
    private readonly BoundedWindow<IPAddress> _failedAuth = new(permits: 30, capacity: 4_096);
    private readonly BoundedWindow<(string LinkId, IPAddress Ip)> _sends = new(permits: 20, capacity: 16_384);

    public bool IsAuthThrottled(HttpContext context) => _failedAuth.IsExhausted(RemoteIp(context));

    public int RecordAuthFailure(HttpContext context) => _failedAuth.Acquire(RemoteIp(context));

    public int RecordSend(HttpContext context, string linkId) => _sends.Acquire((linkId, RemoteIp(context)));

    public static IResult Rejected(HttpContext context, int retryAfterSeconds)
    {
        context.Response.Headers.RetryAfter = retryAfterSeconds.ToString(CultureInfo.InvariantCulture);
        return TypedResults.Json(new ApiErrorResponse("rate_limited", "Too many mail link requests."),
            PergaJsonDefaults.ApiOptions, statusCode: StatusCodes.Status429TooManyRequests);
    }

    public void Dispose()
    {
        _failedAuth.Dispose();
        _sends.Dispose();
    }

    private static IPAddress RemoteIp(HttpContext context)
    {
        var address = context.Connection.RemoteIpAddress ?? IPAddress.None;
        return address.IsIPv4MappedToIPv6 ? address.MapToIPv4() : address;
    }

    private sealed class BoundedWindow<TKey>(int permits, int capacity) : IDisposable where TKey : notnull
    {
        private static readonly TimeSpan Window = TimeSpan.FromMinutes(1);
        private const int SegmentsPerWindow = 6;
        private static readonly int RetryFallbackSeconds = (int)(Window.TotalSeconds / SegmentsPerWindow);

        private readonly object _gate = new();
        private readonly Dictionary<TKey, SlidingWindowRateLimiter> _partitions = new();
        private long _nextSweep;
        private bool _disposed;

        public bool IsExhausted(TKey key)
        {
            lock (_gate)
            {
                if (_disposed)
                    return true;
                if (!_partitions.TryGetValue(key, out var limiter))
                    return _partitions.Count >= capacity && !TrySweepIdle();
                if (limiter.IdleDuration is not null)
                {
                    _partitions.Remove(key);
                    limiter.Dispose();
                    return false;
                }
                if (limiter.GetStatistics()!.CurrentAvailablePermits > 0)
                    return false;
                using var probe = limiter.AttemptAcquire(0);
                return !probe.IsAcquired;
            }
        }

        public int Acquire(TKey key)
        {
            lock (_gate)
            {
                if (_disposed)
                    return RetryFallbackSeconds;
                if (!_partitions.TryGetValue(key, out var limiter))
                {
                    if (_partitions.Count >= capacity && !TrySweepIdle())
                        return RetryFallbackSeconds;
                    limiter = new SlidingWindowRateLimiter(new()
                    {
                        PermitLimit = permits,
                        Window = Window,
                        SegmentsPerWindow = SegmentsPerWindow,
                        AutoReplenishment = true,
                        QueueLimit = 0,
                        QueueProcessingOrder = QueueProcessingOrder.OldestFirst
                    });
                    _partitions.Add(key, limiter);
                }

                using var lease = limiter.AttemptAcquire(1);
                if (lease.IsAcquired)
                    return 0;
                return lease.TryGetMetadata(MetadataName.RetryAfter, out var retry)
                    ? Math.Max(1, (int)Math.Ceiling(retry.TotalSeconds))
                    : RetryFallbackSeconds;
            }
        }

        private bool TrySweepIdle()
        {
            var now = Environment.TickCount64;
            if (now >= _nextSweep)
            {
                _nextSweep = now + 1_000;
                foreach (var (key, limiter) in _partitions.ToArray())
                {
                    if (limiter.IdleDuration is null)
                        continue;
                    _partitions.Remove(key);
                    limiter.Dispose();
                }
            }
            return _partitions.Count < capacity;
        }

        public void Dispose()
        {
            lock (_gate)
            {
                if (_disposed)
                    return;
                _disposed = true;
                foreach (var limiter in _partitions.Values)
                    limiter.Dispose();
                _partitions.Clear();
            }
        }
    }
}

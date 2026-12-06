using System.Globalization;
using System.Net;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.Caching.Memory;
using Perga.Host.Http;
using Perga.Host.Serialization;

namespace Perga.Host.Auth;

internal sealed class MailLinkRateLimiter : IDisposable
{
    public const string SendPolicy = "MailLinkSend";
    private const int AuthFailureLimit = 30;
    private const int SendLimit = 20;
    private const int MaxAuthPartitions = 4_096;
    private const int SegmentsPerWindow = 6;
    private static readonly TimeSpan Window = TimeSpan.FromMinutes(1);
    private static readonly int RetryFallbackSeconds = (int)(Window.TotalSeconds / SegmentsPerWindow);

    private readonly object _gate = new();
    private readonly MemoryCache _failedAuth = new(new MemoryCacheOptions { SizeLimit = MaxAuthPartitions });
    private bool _disposed;

    public static void ConfigureServices(IServiceCollection services)
    {
        services.AddSingleton<MailLinkRateLimiter>();
        services.AddRateLimiter(options =>
        {
            options.AddPolicy(SendPolicy, context =>
            {
                var linkId = context.Request.RouteValues["linkId"] as string ?? string.Empty;
                return RateLimitPartition.GetSlidingWindowLimiter((linkId, RemoteIp(context)), _ => NewWindowOptions(SendLimit));
            });
            options.OnRejected = (rejected, _) =>
            {
                rejected.HttpContext.Response.Headers.CacheControl = "no-store";
                var retry = rejected.Lease.TryGetMetadata(MetadataName.RetryAfter, out var delay)
                    ? RetrySeconds(delay) : RetryFallbackSeconds;
                return new ValueTask(Rejected(rejected.HttpContext, retry).ExecuteAsync(rejected.HttpContext));
            };
        });
    }

    public bool IsAuthThrottled(HttpContext context)
    {
        var ip = RemoteIp(context);
        lock (_gate)
        {
            if (_disposed) return true;
            if (!_failedAuth.TryGetValue(ip, out SlidingWindowRateLimiter? limiter))
            {
                if (_failedAuth.Count < MaxAuthPartitions) return false;
                _failedAuth.Compact(0);
                return _failedAuth.Count >= MaxAuthPartitions;
            }
            if (limiter!.GetStatistics()!.CurrentAvailablePermits > 0) return false;
            using var probe = limiter.AttemptAcquire(0);
            return !probe.IsAcquired;
        }
    }

    public int RecordAuthFailure(HttpContext context)
    {
        var ip = RemoteIp(context);
        lock (_gate)
        {
            if (_disposed) return RetryFallbackSeconds;
            if (!_failedAuth.TryGetValue(ip, out SlidingWindowRateLimiter? limiter))
            {
                if (_failedAuth.Count >= MaxAuthPartitions)
                {
                    _failedAuth.Compact(0);
                    if (_failedAuth.Count >= MaxAuthPartitions) return RetryFallbackSeconds;
                }
                limiter = new SlidingWindowRateLimiter(NewWindowOptions(AuthFailureLimit));
                using var entry = _failedAuth.CreateEntry(ip);
                entry.Value = limiter;
                entry.Size = 1;
                entry.SlidingExpiration = Window;
                entry.RegisterPostEvictionCallback((_, value, _, _) =>
                {
                    lock (_gate) (value as IDisposable)?.Dispose();
                });
            }

            using var lease = limiter!.AttemptAcquire(1);
            if (lease.IsAcquired) return 0;
            return lease.TryGetMetadata(MetadataName.RetryAfter, out var delay)
                ? RetrySeconds(delay) : RetryFallbackSeconds;
        }
    }

    public static IResult Rejected(HttpContext context, int retryAfterSeconds)
    {
        context.Response.Headers.RetryAfter = retryAfterSeconds.ToString(CultureInfo.InvariantCulture);
        return TypedResults.Json(new ApiErrorResponse("rate_limited", "Too many mail link requests."),
            PergaJsonDefaults.ApiOptions, statusCode: StatusCodes.Status429TooManyRequests);
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            _failedAuth.Compact(1.0);
            _failedAuth.Dispose();
        }
    }

    private static SlidingWindowRateLimiterOptions NewWindowOptions(int permits) => new()
    {
        PermitLimit = permits,
        Window = Window,
        SegmentsPerWindow = SegmentsPerWindow,
        AutoReplenishment = true,
        QueueLimit = 0,
        QueueProcessingOrder = QueueProcessingOrder.OldestFirst
    };

    private static int RetrySeconds(TimeSpan delay) => Math.Max(1, (int)Math.Ceiling(delay.TotalSeconds));

    private static IPAddress RemoteIp(HttpContext context)
    {
        var address = context.Connection.RemoteIpAddress ?? IPAddress.None;
        return address.IsIPv4MappedToIPv6 ? address.MapToIPv4() : address;
    }
}

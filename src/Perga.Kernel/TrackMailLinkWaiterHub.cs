namespace Perga.Kernel;

internal sealed class TrackMailLinkWaiterHub
{
    private const int MaxWaitersPerLink = 4;
    private readonly object _gate = new();
    private readonly Dictionary<string, LinkWaiters> _links = new(StringComparer.Ordinal);

    internal Subscription? TrySubscribe(string linkId)
    {
        lock (_gate)
        {
            if (!_links.TryGetValue(linkId, out var waiters))
                _links.Add(linkId, waiters = new LinkWaiters());
            if (waiters.Count == MaxWaitersPerLink)
                return null;
            waiters.Count++;
            return new Subscription(this, linkId, waiters.Signal.Task);
        }
    }

    internal void NotifyMessage(string linkId) => Notify(linkId);

    internal void NotifyRevoked(string linkId) => Notify(linkId);

    private void Notify(string linkId)
    {
        lock (_gate)
        {
            if (!_links.TryGetValue(linkId, out var waiters))
                return;
            waiters.Signal.TrySetResult();
            waiters.Signal = NewSignal();
        }
    }

    private Task CaptureSignal(string linkId)
    {
        lock (_gate)
            return _links[linkId].Signal.Task;
    }

    private void Unsubscribe(string linkId)
    {
        lock (_gate)
        {
            if (--_links[linkId].Count == 0)
                _links.Remove(linkId);
        }
    }

    private static TaskCompletionSource NewSignal() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    private sealed class LinkWaiters
    {
        public int Count { get; set; }
        public TaskCompletionSource Signal { get; set; } = NewSignal();
    }

    internal sealed class Subscription : IDisposable
    {
        private TrackMailLinkWaiterHub? _hub;
        private readonly string _linkId;

        internal Subscription(TrackMailLinkWaiterHub hub, string linkId, Task initialSignal)
        {
            _hub = hub;
            _linkId = linkId;
            InitialSignal = initialSignal;
        }

        public Task InitialSignal { get; }

        public Task CaptureSignal() => _hub!.CaptureSignal(_linkId);

        public void Dispose() => Interlocked.Exchange(ref _hub, null)?.Unsubscribe(_linkId);
    }
}

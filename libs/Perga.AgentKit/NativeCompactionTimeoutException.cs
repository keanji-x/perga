namespace Perga.AgentKit;

/// <summary>The provider bridge stopped waiting at its compaction deadline without confirming completion.</summary>
public sealed class NativeCompactionTimeoutException(string message, Exception inner, CancellationToken cancellationToken)
    : OperationCanceledException(message, inner, cancellationToken);

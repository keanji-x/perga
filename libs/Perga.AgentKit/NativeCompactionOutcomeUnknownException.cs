namespace Perga.AgentKit;

/// <summary>
/// Provider native compaction reached an ambiguous state (such as stream disconnect or post-compaction
/// persistence failure) and the session must go through explicit recovery before reuse.
/// </summary>
public sealed class NativeCompactionOutcomeUnknownException(string message, Exception? inner = null)
    : Exception(message, inner);

namespace Perga.TermClient;

/// <summary>
/// Exception thrown when <c>perga-term-bridge</c> returns a JSON-RPC error or encounters a protocol failure.
/// </summary>
public sealed class TerminalBridgeException : Exception
{
    private const int TerminalNotFoundCode = -32001;

    public int? ErrorCode { get; }
    public bool IsTerminalNotFound => ErrorCode == TerminalNotFoundCode;

    public TerminalBridgeException(string message, int? errorCode = null, Exception? innerException = null)
        : base(message, innerException)
    {
        ErrorCode = errorCode;
    }
}

namespace Perga.Contracts;

public static class DataPath
{
    public const int MaxPathLength = 256;
    public const int MaxSegmentLength = 64;
    public const int MaxPathSegments = 16;

    public static bool IsValidSegment(string segment) => IsValidSegment(segment, MaxSegmentLength);

    public static bool IsValidSegment(string segment, int maxLength) =>
        segment.Length > 0 && segment.Length <= maxLength &&
        segment is not ("." or ".." or "__proto__" or "prototype" or "constructor") &&
        segment.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '_' or ':' or '@' or '+' or '-');

    public static bool IsValidWritablePath(string path) => TryParseWritablePath(path, out _);

    public static bool TryParseReadablePath(string path, out string[] segments) =>
        TryParsePath(path, writable: false, out segments);

    public static bool TryParseWritablePath(string path, out string[] segments) =>
        TryParsePath(path, writable: true, out segments);

    private static bool TryParsePath(string path, bool writable, out string[] segments)
    {
        segments = [];
        if (path.Length is 0 or > MaxPathLength)
            return false;

        var keys = path.Split('/');
        if (keys.Length > MaxPathSegments || keys.Any(key => !IsValidSegment(key) || writable && key == "_meta"))
            return false;

        segments = keys;
        return true;
    }
}

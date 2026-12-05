namespace Perga.Contracts;

public static class DataPath
{
    public static bool IsValidSegment(string segment, int maxLength) =>
        segment.Length > 0 && segment.Length <= maxLength &&
        segment is not ("__proto__" or "prototype" or "constructor") &&
        segment.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-');
}

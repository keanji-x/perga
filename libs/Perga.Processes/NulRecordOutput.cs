using System.Diagnostics;
using System.Text;

namespace Perga.Processes;

public static class NulRecordOutput
{
    private const int ByteLimit = 32 * 1024 * 1024;
    private static readonly UTF8Encoding PathEncoding = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    public static async Task<(string Text, bool Truncated)> ReadAsync(
        Process process, int? limit, CancellationToken ct)
    {
        if (limit is null)
            return (await process.StandardOutput.ReadToEndAsync(ct).ConfigureAwait(false), false);

        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(limit.Value);
        var output = new StringBuilder();
        var buffer = new byte[8192];
        using var record = new MemoryStream();
        var bytes = 0;
        var records = 0;
        int count;
        while ((count = await process.StandardOutput.BaseStream.ReadAsync(buffer, ct).ConfigureAwait(false)) != 0)
        {
            var captured = Math.Min(count, ByteLimit - bytes);
            bytes += captured;
            for (var offset = 0; offset < captured;)
            {
                if (records == limit) return FinishPrefix();
                var delimiter = Array.IndexOf(buffer, (byte)0, offset, captured - offset);
                var end = delimiter < 0 ? captured : delimiter;
                record.Write(buffer, offset, end - offset);
                if (delimiter < 0) break;

                try
                {
                    output.Append(PathEncoding.GetString(record.GetBuffer(), 0, (int)record.Length)).Append('\0');
                }
                catch (DecoderFallbackException) { } // Paths on the wire must be valid UTF-8.
                record.SetLength(0);
                records++;
                offset = delimiter + 1;
            }
            if (bytes == ByteLimit)
                return FinishPrefix();
        }
        if (record.Length != 0)
            output.Append(Encoding.UTF8.GetString(record.GetBuffer(), 0, (int)record.Length));
        return (output.ToString(), false);

        (string, bool) FinishPrefix()
        {
            try { process.Kill(entireProcessTree: true); }
            catch (InvalidOperationException) { } // Producer already exited.
            return (output.ToString(), true);
        }
    }
}

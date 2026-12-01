using System.Diagnostics;
using System.Text;

namespace Perga.Processes;

public static class NulRecordOutput
{
    private const int CharacterLimit = 32 * 1024 * 1024;

    public static async Task<(string Text, bool Truncated)> ReadAsync(
        Process process, int? limit, CancellationToken ct)
    {
        if (limit is null)
            return (await process.StandardOutput.ReadToEndAsync(ct).ConfigureAwait(false), false);

        var output = new StringBuilder();
        var buffer = new char[8192];
        var completeLength = 0;
        var records = 0;
        int count;
        while ((count = await process.StandardOutput.ReadAsync(buffer, ct).ConfigureAwait(false)) != 0)
        {
            var start = output.Length;
            var captured = Math.Min(count, CharacterLimit - start);
            output.Append(buffer, 0, captured);
            for (var index = 0; index < captured; index++)
            {
                if (buffer[index] != '\0') continue;
                if (records++ == limit)
                    return FinishPrefix();
                completeLength = start + index + 1;
            }
            if (output.Length == CharacterLimit)
                return FinishPrefix();
        }
        return (output.ToString(), false);

        (string, bool) FinishPrefix()
        {
            try { process.Kill(entireProcessTree: true); }
            catch (InvalidOperationException) { } // Producer already exited.
            return (output.ToString(0, completeLength), true);
        }
    }
}

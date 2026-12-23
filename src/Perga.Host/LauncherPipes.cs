using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Perga.Host;

internal static class LauncherPipes
{
    // PR_SET_DUMPABLE protects inherited pipes through /proc.
    internal static bool ProtectProcess() => Prctl(4, 0, 0, 0, 0) == 0;

    internal static SafeFileHandle? TakeDescriptor(string variable)
    {
        var raw = Environment.GetEnvironmentVariable(variable);
        Environment.SetEnvironmentVariable(variable, null);
        // F_SETFD, FD_CLOEXEC. Agent and terminal subprocesses must not inherit these channels.
        if (!int.TryParse(raw, out var descriptor) || descriptor < 3 || Fcntl(descriptor, 2, 1) < 0)
            return null;
        return new SafeFileHandle(descriptor, ownsHandle: true);
    }

    [DllImport("libc", SetLastError = true, EntryPoint = "prctl")]
    private static extern int Prctl(int option, nuint arg2, nuint arg3, nuint arg4, nuint arg5);

    [DllImport("libc", SetLastError = true, EntryPoint = "fcntl")]
    private static extern int Fcntl(int descriptor, int command, int value);
}

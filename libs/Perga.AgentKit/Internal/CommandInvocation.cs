namespace Perga.AgentKit;

public sealed record CommandInvocation(
    string FileName,
    IReadOnlyList<string> Arguments,
    string WorkingDirectory,
    IReadOnlyDictionary<string, string> Environment)
{
    public CommandInvocation WithWorkspaceShell(string terminalBridge, IEnumerable<string> preservedEnvironment)
    {
        List<string> arguments = ["shell-agent"];
        arguments.AddRange(preservedEnvironment.Distinct(StringComparer.Ordinal)
            .Select(name => $"--preserve-env={name}"));
        arguments.AddRange(["--", FileName]);
        arguments.AddRange(Arguments);
        return this with { FileName = terminalBridge, Arguments = arguments };
    }
}

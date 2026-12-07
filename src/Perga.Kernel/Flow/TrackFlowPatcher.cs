using System.Text.Json;
using Perga.Contracts;

namespace Perga.Kernel.Flow;

internal abstract record FlowPatchOp(string Id)
{
    internal sealed record Upsert(FlowNodeSpecDto Node) : FlowPatchOp(Node.Id);
    internal sealed record Cancel(string Id) : FlowPatchOp(Id);
    internal sealed record Remove(string Id) : FlowPatchOp(Id);
}

internal static class TrackFlowPatcher
{
    internal static (IReadOnlyList<FlowPatchOp>? Ops, IReadOnlyList<FlowValidationErrorDto> Errors) ParseOps(JsonElement opsEl)
    {
        if (opsEl.ValueKind != JsonValueKind.Array || opsEl.GetArrayLength() == 0)
            throw KernelException.InvalidArgument("'ops' must be a non-empty array.");

        var ops = new List<FlowPatchOp>();
        var errors = new List<FlowValidationErrorDto>();
        var i = 0;
        foreach (var opEl in opsEl.EnumerateArray())
        {
            var path = $"$.ops[{i++}]";
            if (opEl.ValueKind != JsonValueKind.Object)
                throw KernelException.InvalidArgument($"'{path}' must be an object.");

            var name = RequireString(opEl, "op", path);
            var operand = name switch
            {
                "upsert" => "node",
                "cancel" or "remove" => "id",
                _ => throw KernelException.InvalidArgument($"Unknown operation '{name}' at '{path}.op'. Use upsert, cancel, or remove.")
            };
            var fields = new HashSet<string>(StringComparer.Ordinal);
            foreach (var field in opEl.EnumerateObject())
            {
                if (field.Name != "op" && field.Name != operand)
                    throw KernelException.InvalidArgument($"Unknown field '{field.Name}' at '{path}'.");
                if (!fields.Add(field.Name))
                    throw KernelException.InvalidArgument($"Duplicate field '{field.Name}' at '{path}'.");
            }

            if (name == "upsert")
            {
                if (!opEl.TryGetProperty("node", out var nodeEl) || nodeEl.ValueKind != JsonValueKind.Object)
                    throw KernelException.InvalidArgument($"'{path}.node' must be an object.");
                if (TrackFlowParser.ParseNode(nodeEl, $"{path}.node", errors) is { } node)
                    ops.Add(new FlowPatchOp.Upsert(node));
            }
            else
            {
                var id = RequireString(opEl, "id", path);
                ops.Add(name == "cancel" ? new FlowPatchOp.Cancel(id) : new FlowPatchOp.Remove(id));
            }
        }

        return (errors.Count == 0 ? ops : null, errors);
    }

    internal static (FlowSpecDto? Spec, IReadOnlyList<FlowValidationErrorDto> Errors) Apply(
        FlowSpecDto current, IReadOnlyList<FlowPatchOp> ops, IReadOnlySet<string> archivedFlowIds)
    {
        var nodes = current.Nodes.ToList();
        var errors = new List<FlowValidationErrorDto>();
        for (var i = 0; i < ops.Count; i++)
        {
            var op = ops[i];
            var index = nodes.FindIndex(node => node.Id == op.Id);
            if (op is FlowPatchOp.Upsert upsert)
            {
                if (index < 0)
                    nodes.Add(upsert.Node);
                else
                    nodes[index] = upsert.Node;
            }
            else if (index < 0)
            {
                var archived = archivedFlowIds.Contains(op.Id);
                if (!archived || op is not FlowPatchOp.Remove)
                    errors.Add(new($"$.ops[{i}].id", archived
                        ? $"Node '{op.Id}' is already archived."
                        : $"Node '{op.Id}' does not exist in flow.json.",
                        "Use a current node ID from flow_read with format 'spec'."));
            }
            else if (op is FlowPatchOp.Cancel)
            {
                nodes[index] = nodes[index] with { Canceled = true };
            }
            else
            {
                nodes.RemoveAt(index);
            }
        }

        return (errors.Count == 0 ? current with { Nodes = nodes } : null, errors);
    }

    private static string RequireString(JsonElement op, string field, string path)
    {
        if (!op.TryGetProperty(field, out var value) || value.ValueKind != JsonValueKind.String ||
            value.GetString() is not { } text || string.IsNullOrWhiteSpace(text))
            throw KernelException.InvalidArgument($"'{path}.{field}' must be a non-blank string.");
        return text;
    }
}

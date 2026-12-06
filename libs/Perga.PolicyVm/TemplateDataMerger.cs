using Perga.Contracts;
using System.Text.Json;
using System.Text.Json.Nodes;
using static Perga.PolicyVm.ResourceBudget;

namespace Perga.PolicyVm;

internal static partial class TemplateDataValidator
{
    public static (bool Ok, JsonElement Data, IReadOnlyList<DataValidationError> Errors) MergeAndStamp(
        JsonElement prevData,
        JsonElement patch,
        string nowIso,
        string source,
        bool stampUnchanged = false,
        FlowDataIntoSpecDto? into = null,
        TemplateSchemaNode? schema = null)
    {
        string[]? segments = null;
        if (into?.Path is { } path)
        {
            if (!DataPath.TryParseWritablePath(path, out segments))
                return (false, prevData, [new("$", "Invalid target path.")]);
        }
        else
        {
            if (into?.Mode == "replace")
                return (false, prevData, [new("$", "A replacement requires an explicit path.")]);
            if (patch.ValueKind != JsonValueKind.Object)
                return (false, prevData, [new("$", "Patch payload must be a JSON object.")]);
        }

        var safetyBudget = ResourceBudget.Create();
        var safetyErrors = new List<DataValidationError>();
        ScanPatchSafety(patch, segments is null ? string.Empty : string.Join('/', segments),
            safetyErrors, depth: segments?.Length ?? 0, ref safetyBudget);
        if (safetyErrors.Count > 0)
            return (false, prevData, safetyErrors);

        var merger = new ObjectMerger(nowIso, source, stampUnchanged);
        try
        {
            var result = segments is null
                ? merger.MergeObject(prevData, patch, string.Empty, MergeMode.Merge, schema)
                : merger.MergeAtPath(prevData, patch, segments, into!.Mode == "replace", schema);
            return (true, result.Changed ? SerializeMergedData(result.Value!) : prevData, []);
        }
        catch (PatchMergeException ex)
        {
            return (false, prevData, [ex.Error]);
        }
    }

    private enum MergeMode { Merge, Replace, Recreate, MergeShallow }

    // An unchanged value can be taken verbatim from the previous snapshot.
    private readonly record struct MergeResult(bool Changed, JsonNode? Value, bool Exists = true);
    private sealed class PatchMergeException(string path, string message) : Exception(message)
    {
        public DataValidationError Error { get; } = new(path.Length == 0 ? "$" : path, message);
    }

    private sealed class ObjectMerger(string nowIso, string source, bool stampUnchanged)
    {
        private ResourceBudget _budget = ResourceBudget.Create();
        private ResourceBudget _compareBudget = ResourceBudget.Create();

        public MergeResult MergeObject(
            JsonElement previous, JsonElement patch, string path, MergeMode mode, TemplateSchemaNode? schema)
        {
            var deletes = new HashSet<string>(StringComparer.Ordinal);
            var acceptDeletes = mode is MergeMode.Merge or MergeMode.Recreate;
            if (acceptDeletes && patch.TryGetProperty("$delete", out var delete))
            {
                var target = mode == MergeMode.Recreate ? default : previous.ValueKind;
                if (target is not (JsonValueKind.Object or JsonValueKind.Undefined))
                    throw new PatchMergeException(path, "$delete must target an object or a keyed array.");
                if (delete.ValueKind != JsonValueKind.Array)
                    throw new PatchMergeException(path, "$delete must be an array of string keys.");
                foreach (var item in delete.EnumerateArray())
                {
                    _budget.ConsumeNode("merge");
                    if (item.ValueKind != JsonValueKind.String || !IsRecordKey(item.GetString()!))
                        throw new PatchMergeException(path, "$delete requires non-empty, non-reserved string keys.");
                    deletes.Add(item.GetString()!);
                }
            }

            var prior = ReadBusinessProperties(previous, ref _budget);
            var next = new JsonObject();
            if (mode is MergeMode.Merge or MergeMode.MergeShallow)
            {
                foreach (var (key, value) in prior)
                    if (!deletes.Contains(key))
                        next[key] = JsonNode.Parse(value.GetRawText());
            }

            var changed = stampUnchanged || previous.ValueKind != JsonValueKind.Object;
            var incoming = ReadBusinessProperties(patch, ref _budget);
            foreach (var (key, value) in incoming)
            {
                if (acceptDeletes && key == "$delete")
                    continue;
                if (key.StartsWith('$'))
                    throw new PatchMergeException(path, $"Unsupported patch operator '{key}'.");

                var before = prior.GetValueOrDefault(key);
                var childMode = mode == MergeMode.MergeShallow ? MergeMode.Replace
                    : mode == MergeMode.Merge && deletes.Contains(key) ? MergeMode.Recreate : mode;
                var childPath = path.Length == 0 ? key : $"{path}.{key}";
                var child = MergeValue(before, value, childPath, childMode, PropertySchema(schema, key));
                if (child.Changed)
                {
                    changed = true;
                    if (child.Exists)
                        next[key] = child.Value;
                    else
                        next.Remove(key);
                }
                else if (before.ValueKind != JsonValueKind.Undefined && !next.ContainsKey(key))
                {
                    next[key] = JsonNode.Parse(before.GetRawText());
                }
            }

            if (next.Count == 0 && incoming.Count > 0 &&
                (previous.ValueKind == JsonValueKind.Undefined || mode == MergeMode.Recreate))
                return new(previous.ValueKind != JsonValueKind.Undefined, null, Exists: false);

            if (!changed && next.Count == prior.Count)
                return default;

            if (schema?.Kind != "record")
                next["_meta"] = BuildMetaObject(nowIso, source);
            return new(true, next);
        }

        public MergeResult MergeAtPath(
            JsonElement previous, JsonElement patch, string[] path, bool replace, TemplateSchemaNode? schema, int index = 0)
        {
            if (previous.ValueKind is not (JsonValueKind.Object or JsonValueKind.Undefined))
                throw new PatchMergeException(string.Join('/', path, 0, index), "Target path ancestor must be a JSON object.");

            var key = path[index];
            var before = previous.ValueKind == JsonValueKind.Object && previous.TryGetProperty(key, out var child)
                ? child : default;
            var childSchema = PropertySchema(schema, key);
            var updated = index == path.Length - 1
                ? MergeValue(before, patch, string.Join('/', path), replace ? MergeMode.Replace : MergeMode.Merge, childSchema)
                : MergeAtPath(before, patch, path, replace, childSchema, index + 1);
            if (!updated.Changed)
                return default;

            var next = new JsonObject();
            foreach (var (name, value) in ReadBusinessProperties(previous, ref _budget))
                next[name] = JsonNode.Parse(value.GetRawText());
            if (updated.Exists)
                next[key] = updated.Value;
            else
                next.Remove(key);
            if (schema?.Kind != "record")
                next["_meta"] = BuildMetaObject(nowIso, source);
            return new(true, next);
        }

        public MergeResult MergeValue(
            JsonElement previous, JsonElement patch, string path, MergeMode mode, TemplateSchemaNode? schema)
        {
            if (patch.ValueKind == JsonValueKind.Object)
            {
                var target = mode == MergeMode.Recreate ? default : previous;
                if (mode is MergeMode.Merge or MergeMode.Recreate && (patch.TryGetProperty("$upsert", out _) ||
                    target.ValueKind == JsonValueKind.Array && patch.TryGetProperty("$delete", out _)))
                {
                    var (valid, records, changed, error) = MergeKeyedArray(
                        target, patch, path, nowIso, source, ref _budget, schema?.Item, this);
                    if (!valid)
                        throw new PatchMergeException(path, error!);
                    if (!changed || mode == MergeMode.Recreate && SameContent(previous, JsonSerializer.SerializeToElement(records)))
                        return default;
                    return new(true, records);
                }

                return MergeObject(previous, patch, path, mode, schema);
            }

            if (SameContent(previous, patch))
                return default;

            return new(true, patch.ValueKind == JsonValueKind.Array
                ? StampItemMeta(previous, patch, path, nowIso, source, ref _budget, schema?.Item, this)
                : ToSafeJsonNode(patch, ref _budget, path));
        }

        private bool SameContent(JsonElement previous, JsonElement next)
        {
            if (previous.ValueKind != next.ValueKind)
                return false;
            return next.ValueKind switch
            {
                JsonValueKind.Array => previous.GetArrayLength() == next.GetArrayLength() &&
                    CanonicalJsonWithoutMeta(previous, ref _compareBudget) == CanonicalJsonWithoutMeta(next, ref _compareBudget),
                JsonValueKind.Number => previous.GetRawText() == next.GetRawText(),
                _ => JsonElement.DeepEquals(previous, next)
            };
        }
    }

    private static TemplateSchemaNode? PropertySchema(TemplateSchemaNode? schema, string key) =>
        schema?.Kind == "record" ? schema.Value : schema?.Shape?.GetValueOrDefault(key);

    private static Dictionary<string, JsonElement> ReadBusinessProperties(
        JsonElement obj, ref ResourceBudget budget, string phase = "merge")
    {
        var properties = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        if (obj.ValueKind == JsonValueKind.Object)
        {
            foreach (var prop in obj.EnumerateObject())
            {
                budget.ConsumeNode(phase);
                budget.ConsumeChars(prop.Name.Length, phase);
                if (prop.Name != "_meta" && !ForbiddenKeys.Contains(prop.Name))
                    properties[prop.Name] = prop.Value;
            }
        }
        return properties;
    }

    private static JsonElement SerializeMergedData(JsonNode nextObj)
    {
        var serialized = nextObj.ToJsonString();
        if (serialized.Length > MaxTotalStringChars)
        {
            throw new InvalidOperationException($"Merged template data exceeds maximum serialized size ({MaxTotalStringChars} chars).");
        }

        using var doc = JsonDocument.Parse(serialized);
        return doc.RootElement.Clone();
    }

    private static (bool Valid, JsonArray? Records, bool Changed, string? Error) MergeKeyedArray(
        JsonElement previous, JsonElement delta, string path, string nowIso, string source, ref ResourceBudget budget,
        TemplateSchemaNode? itemSchema, ObjectMerger merger)
    {
        if (previous.ValueKind is not (JsonValueKind.Array or JsonValueKind.Undefined))
            return (false, null, false, "Keyed array delta must target an array.");
        if (delta.EnumerateObject().Any(p => p.Name is not ("$upsert" or "$delete")))
            return (false, null, false, "Array delta accepts only $upsert and $delete.");

        var entries = new List<(string Key, JsonElement? PrevRaw, JsonObject? Updated)>();
        var indexes = new Dictionary<string, int>(StringComparer.Ordinal);
        if (previous.ValueKind == JsonValueKind.Array)
        {
            foreach (var record in previous.EnumerateArray())
            {
                if (record.ValueKind != JsonValueKind.Object || !TryGetItemKey(record, out var key) ||
                    string.IsNullOrWhiteSpace(key) || !indexes.TryAdd(key, entries.Count))
                    return (false, null, false, "Existing array records must have unique non-empty id or code keys.");
                entries.Add((key, record, null));
            }
        }
        var prevKeys = entries.Select(e => e.Key).ToList();

        var deletes = new HashSet<string>(StringComparer.Ordinal);
        if (delta.TryGetProperty("$delete", out var delete))
        {
            if (delete.ValueKind != JsonValueKind.Array)
                return (false, null, false, "$delete must be an array of string keys.");
            foreach (var key in delete.EnumerateArray())
            {
                budget.ConsumeNode("keyed merge");
                if (key.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(key.GetString()))
                    return (false, null, false, "$delete requires non-empty string keys.");
                deletes.Add(key.GetString()!);
            }
        }

        var changed = false;
        var upserted = new HashSet<string>(StringComparer.Ordinal);
        if (delta.TryGetProperty("$upsert", out var upsert))
        {
            if (upsert.ValueKind != JsonValueKind.Array)
                return (false, null, false, "$upsert must be an array of records.");
            foreach (var record in upsert.EnumerateArray())
            {
                budget.ConsumeNode("keyed merge");
                if (record.ValueKind != JsonValueKind.Object || !TryGetItemKey(record, out var key) ||
                    string.IsNullOrWhiteSpace(key) || !upserted.Add(key))
                    return (false, null, false, "$upsert requires records with unique non-empty id or code keys.");

                // Deleting then re-inserting the same key starts a new record (preserving _meta if identical).
                if (indexes.TryGetValue(key, out var index) && !deletes.Contains(key))
                {
                    var prevRecord = entries[index].PrevRaw!.Value;
                    if (itemSchema is not null)
                    {
                        var updated = merger.MergeValue(prevRecord, record, path, MergeMode.MergeShallow, itemSchema);
                        if (updated.Changed)
                        {
                            entries[index] = (key, prevRecord, updated.Value!.AsObject());
                            changed = true;
                        }
                        continue;
                    }

                    var merged = JsonNode.Parse(prevRecord.GetRawText())!.AsObject();
                    CopySafeObject(record, path, ref budget, merged);
                    using var mergedDoc = JsonDocument.Parse(merged.ToJsonString());
                    if (!string.Equals(
                            CanonicalJsonWithoutMeta(prevRecord, ref budget),
                            CanonicalJsonWithoutMeta(mergedDoc.RootElement, ref budget),
                            StringComparison.Ordinal))
                    {
                        merged["_meta"] = BuildMetaObject(nowIso, source);
                        entries[index] = (key, prevRecord, merged);
                        changed = true;
                    }
                }
                else
                {
                    deletes.Remove(key);
                    if (indexes.TryGetValue(key, out index))
                    {
                        var prevRecord = entries[index].PrevRaw!.Value;
                        entries[index] = (string.Empty, null, null);
                        if (string.Equals(
                                CanonicalJsonWithoutMeta(prevRecord, ref budget),
                                CanonicalJsonWithoutMeta(record, ref budget),
                                StringComparison.Ordinal))
                        {
                            entries.Add((key, prevRecord, null));
                            continue;
                        }
                    }

                    JsonObject fresh;
                    if (itemSchema is not null)
                        fresh = merger.MergeValue(default, record, path, MergeMode.Replace, itemSchema).Value!.AsObject();
                    else
                    {
                        fresh = CopySafeObject(record, path, ref budget);
                        fresh["_meta"] = BuildMetaObject(nowIso, source);
                    }
                    entries.Add((key, null, fresh));
                    changed = true;
                }
            }
        }

        var surviving = new List<(string Key, JsonElement? PrevRaw, JsonObject? Updated)>(entries.Count);
        foreach (var entry in entries)
        {
            if (string.IsNullOrEmpty(entry.Key) || deletes.Contains(entry.Key)) continue;
            surviving.Add(entry);
        }

        var structureChanged = previous.ValueKind == JsonValueKind.Undefined || surviving.Count != prevKeys.Count;
        if (!structureChanged)
        {
            for (var i = 0; i < surviving.Count; i++)
            {
                if (!string.Equals(surviving[i].Key, prevKeys[i], StringComparison.Ordinal))
                {
                    structureChanged = true;
                    break;
                }
            }
        }

        if (!changed && !structureChanged)
            return (true, null, false, null);

        if (surviving.Count > MaxArrayLength)
            return (false, null, false, "Keyed array exceeds maximum length.");

        var result = new JsonArray();
        foreach (var (_, prevRaw, updated) in surviving)
        {
            result.Add(updated ?? JsonNode.Parse(prevRaw!.Value.GetRawText()));
        }
        return (true, result, true, null);
    }

    private static JsonArray StampItemMeta(
        JsonElement prevArr, JsonElement nextArr, string path, string nowIso, string source, ref ResourceBudget budget,
        TemplateSchemaNode? itemSchema, ObjectMerger merger)
    {
        if (nextArr.GetArrayLength() > MaxArrayLength)
        {
            throw new InvalidOperationException($"Template data array length ({nextArr.GetArrayLength()}) exceeds maximum allowed ({MaxArrayLength}).");
        }

        var recordItems = itemSchema?.Kind == "record";
        var prevByKey = recordItems ? null : IndexKeyedItems(prevArr, ref budget);
        var prevItems = recordItems && prevArr.ValueKind == JsonValueKind.Array ? prevArr.EnumerateArray() : default;

        var result = new JsonArray();
        foreach (var item in nextArr.EnumerateArray())
        {
            budget.ConsumeNode("merge");
            var prevItem = prevItems.MoveNext() ? prevItems.Current : default;
            if (prevByKey is not null && item.ValueKind == JsonValueKind.Object && TryGetItemKey(item, out var key))
                prevItem = prevByKey.GetValueOrDefault(key);
            if (itemSchema is not null)
            {
                var updated = merger.MergeValue(prevItem, item, path, MergeMode.Replace, itemSchema);
                result.Add(updated.Changed ? updated.Value : JsonNode.Parse(prevItem.GetRawText()));
                continue;
            }

            if (item.ValueKind != JsonValueKind.Object)
            {
                result.Add(ToSafeJsonNode(item, ref budget, path));
                continue;
            }

            var copy = CopySafeObject(item, path, ref budget);
            var changed = prevItem.ValueKind == JsonValueKind.Undefined ||
                          !string.Equals(
                              CanonicalJsonWithoutMeta(prevItem, ref budget),
                              CanonicalJsonWithoutMeta(item, ref budget),
                              StringComparison.Ordinal);

            if (!changed)
                copy = JsonNode.Parse(prevItem.GetRawText())!.AsObject();
            if (changed || !prevItem.TryGetProperty("_meta", out var meta) || meta.ValueKind != JsonValueKind.Object)
                copy["_meta"] = BuildMetaObject(nowIso, source);

            result.Add(copy);
        }

        return result;
    }

    private static Dictionary<string, JsonElement> IndexKeyedItems(JsonElement previous, ref ResourceBudget budget)
    {
        var items = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        if (previous.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in previous.EnumerateArray())
            {
                budget.ConsumeNode("keyed items");
                if (item.ValueKind == JsonValueKind.Object && TryGetItemKey(item, out var key))
                    items[key] = item;
            }
        }
        return items;
    }

    private static bool TryGetItemKey(JsonElement item, out string key)
    {
        if (item.TryGetProperty("id", out var idEl) && idEl.ValueKind == JsonValueKind.String)
        {
            key = idEl.GetString()!;
            return true;
        }

        if (item.TryGetProperty("code", out var codeEl) && codeEl.ValueKind == JsonValueKind.String)
        {
            key = codeEl.GetString()!;
            return true;
        }

        key = string.Empty;
        return false;
    }

    private static string CanonicalJsonWithoutMeta(JsonElement val, ref ResourceBudget budget)
    {
        var node = StripMetaCanonical(val, ref budget);
        return node?.ToJsonString() ?? "null";
    }

    private static JsonNode? StripMetaCanonical(JsonElement val, ref ResourceBudget budget)
    {
        budget.ConsumeNode("merge");
        if (val.ValueKind == JsonValueKind.String) budget.ConsumeChars(val.GetString()!.Length, "merge");
        return val.ValueKind switch
        {
            JsonValueKind.Object => BuildSortedObjectWithoutMeta(val, ref budget),
            JsonValueKind.Array => BuildArrayWithoutMeta(val, ref budget),
            JsonValueKind.String => JsonValue.Create(val.GetString()),
            JsonValueKind.Number => JsonNode.Parse(val.GetRawText()),
            JsonValueKind.True => JsonValue.Create(true),
            JsonValueKind.False => JsonValue.Create(false),
            _ => null
        };
    }

    private static JsonObject BuildSortedObjectWithoutMeta(JsonElement obj, ref ResourceBudget budget)
    {
        var result = new JsonObject();
        foreach (var prop in obj.EnumerateObject().OrderBy(static p => p.Name, StringComparer.Ordinal))
        {
            budget.ConsumeNode("merge");
            budget.ConsumeChars(prop.Name.Length, "merge");
            if (string.Equals(prop.Name, "_meta", StringComparison.Ordinal) || ForbiddenKeys.Contains(prop.Name))
            {
                continue;
            }

            result[prop.Name] = StripMetaCanonical(prop.Value, ref budget);
        }

        return result;
    }

    private static JsonArray BuildArrayWithoutMeta(JsonElement arr, ref ResourceBudget budget)
    {
        var result = new JsonArray();
        foreach (var item in arr.EnumerateArray())
        {
            result.Add(StripMetaCanonical(item, ref budget));
        }

        return result;
    }

    private static JsonObject CopySafeObject(
        JsonElement obj, string path, ref ResourceBudget budget, JsonObject? destination = null)
    {
        var result = destination ?? new JsonObject();
        if (obj.ValueKind != JsonValueKind.Object)
        {
            return result;
        }

        foreach (var prop in obj.EnumerateObject())
        {
            budget.ConsumeNode("merge");
            budget.ConsumeChars(prop.Name.Length, "merge");
            if (ForbiddenKeys.Contains(prop.Name))
            {
                continue;
            }

            if (prop.Name.StartsWith('$'))
                throw new PatchMergeException(path, $"Unsupported patch operator '{prop.Name}'.");

            result[prop.Name] = ToSafeJsonNode(prop.Value, ref budget, path);
        }

        return result;
    }

    private static JsonNode? ToSafeJsonNode(JsonElement val, ref ResourceBudget budget, string path = "")
    {
        budget.ConsumeNode("merge");
        switch (val.ValueKind)
        {
            case JsonValueKind.Object:
                return CopySafeObject(val, path, ref budget);
            case JsonValueKind.Array:
                return CopySafeArray(val, path, ref budget);
            case JsonValueKind.String:
            {
                var str = val.GetString() ?? string.Empty;
                budget.ConsumeChars(str.Length, "merge");
                return JsonValue.Create(str);
            }
            case JsonValueKind.Number:
                return JsonNode.Parse(val.GetRawText());
            case JsonValueKind.True:
                return JsonValue.Create(true);
            case JsonValueKind.False:
                return JsonValue.Create(false);
            default:
                return null;
        }
    }

    private static JsonArray CopySafeArray(JsonElement arr, string path, ref ResourceBudget budget)
    {
        if (arr.GetArrayLength() > MaxArrayLength)
        {
            throw new InvalidOperationException($"Template data array length ({arr.GetArrayLength()}) exceeds maximum allowed ({MaxArrayLength}).");
        }

        var result = new JsonArray();
        foreach (var item in arr.EnumerateArray())
        {
            result.Add(ToSafeJsonNode(item, ref budget, path));
        }

        return result;
    }

    private static JsonObject BuildMetaObject(string nowIso, string source) =>
        new()
        {
            ["updatedAt"] = nowIso,
            ["source"] = source
        };
}

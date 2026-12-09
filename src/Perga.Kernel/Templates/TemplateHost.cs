using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using Perga.PolicyVm;
using Vm = Perga.PolicyVm.PolicyVm;

namespace Perga.Kernel.Templates;

public interface ITemplateCatalog
{
    IReadOnlyList<CompiledTemplateManifest> ListManifests();
    IReadOnlyList<CompiledPolicy> ListPolicies();
    CompiledPolicy? TryGetPolicy(string templateId);
    CompiledPolicy GetRequiredPolicy(string templateId);
    CompiledPolicy GetOrCompileSnapshot(string templateSnapshotSource);
    CompiledPolicy GetOrCompilePersistedSnapshot(string source);
    CompiledPolicy RegisterTemplate(string jsModuleSource);
    int LoadFromDirectory(string directoryPath);
}

public class TemplateHost : ITemplateCatalog
{
    private readonly IPolicyVm _policyVm;
    private readonly ConcurrentDictionary<string, CompiledPolicy> _policiesById = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, Lazy<CompiledPolicy>> _snapshotCacheByHash = new(StringComparer.Ordinal);

    public TemplateHost(IPolicyVm policyVm, string? initialTemplatesDirectory = null)
    {
        _policyVm = policyVm ?? throw new ArgumentNullException(nameof(policyVm));
        if (!string.IsNullOrWhiteSpace(initialTemplatesDirectory) && Directory.Exists(initialTemplatesDirectory))
        {
            LoadFromDirectory(initialTemplatesDirectory);
        }
    }

    public IReadOnlyList<CompiledTemplateManifest> ListManifests()
    {
        return _policiesById.Values
            .OrderBy(p => p.TemplateId, StringComparer.Ordinal)
            .Select(p => p.Manifest)
            .ToArray();
    }

    public IReadOnlyList<CompiledPolicy> ListPolicies()
    {
        return _policiesById.Values
            .OrderBy(p => p.TemplateId, StringComparer.Ordinal)
            .ToArray();
    }

    public CompiledPolicy? TryGetPolicy(string templateId)
    {
        if (string.IsNullOrWhiteSpace(templateId))
        {
            return null;
        }

        return _policiesById.TryGetValue(templateId, out var policy) ? policy : null;
    }

    public CompiledPolicy GetRequiredPolicy(string templateId)
    {
        var policy = TryGetPolicy(templateId);
        if (policy is null)
        {
            throw KernelException.NotFound($"Template '{templateId}' was not found in TemplateCatalog.");
        }

        return policy;
    }

    public CompiledPolicy GetOrCompileSnapshot(string templateSnapshotSource) =>
        GetOrCompileSnapshot(templateSnapshotSource, allowLegacyViews: false);

    public CompiledPolicy GetOrCompilePersistedSnapshot(string source) =>
        GetOrCompileSnapshot(source, allowLegacyViews: true);

    private CompiledPolicy GetOrCompileSnapshot(string templateSnapshotSource, bool allowLegacyViews)
    {
        if (string.IsNullOrWhiteSpace(templateSnapshotSource))
        {
            throw KernelException.InvalidArgument("Template snapshot source cannot be empty.");
        }

        var hash = ComputeSha256Hex(templateSnapshotSource);
        var cacheKey = allowLegacyViews ? "persisted:" + hash : hash;
        var lazy = _snapshotCacheByHash.GetOrAdd(cacheKey, _ => new Lazy<CompiledPolicy>(
            () => allowLegacyViews
                ? CompilePersistedSnapshot(templateSnapshotSource)
                : ResolveInheritance(_policyVm.Compile(templateSnapshotSource)),
            LazyThreadSafetyMode.ExecutionAndPublication));
        try
        {
            return lazy.Value;
        }
        catch
        {
            _snapshotCacheByHash.TryRemove(new KeyValuePair<string, Lazy<CompiledPolicy>>(cacheKey, lazy));
            throw;
        }
    }

    private CompiledPolicy CompilePersistedSnapshot(string source)
    {
        // Only a successful strict compilation can populate the authoring cache.
        try
        {
            return GetOrCompileSnapshot(source);
        }
        catch (InvalidOperationException)
        {
            return ResolveInheritance(_policyVm.CompilePersistedSnapshot(source), allowLegacyViews: true);
        }
    }

    private CompiledPolicy CompileSnapshot(string source, bool allowLegacyViews) =>
        allowLegacyViews ? _policyVm.CompilePersistedSnapshot(source) : _policyVm.Compile(source);

    private CompiledPolicy ResolveInheritance(CompiledPolicy policy, bool allowLegacyViews = false) =>
        policy.Manifest.Extends is { } baseId
            ? CompileSnapshot(Vm.Inherit(GetRequiredPolicy(baseId), policy.JsSource), allowLegacyViews)
            : policy;

    public CompiledPolicy RegisterTemplate(string jsModuleSource) =>
        Register(ResolveInheritance(_policyVm.Compile(jsModuleSource)));

    private CompiledPolicy Register(CompiledPolicy compiled)
    {
        if (compiled.TemplateId == MemoryTemplate.Id)
            throw KernelException.Forbidden(MemoryTemplate.ReservedMessage);
        _policiesById[compiled.TemplateId] = compiled;
        _snapshotCacheByHash[ComputeSha256Hex(compiled.JsSource)] = new Lazy<CompiledPolicy>(compiled);
        return compiled;
    }

    public int LoadFromDirectory(string directoryPath) => LoadFromDirectory(directoryPath, includePlainJson: true);

    public int LoadFromDirectory(string directoryPath, bool includePlainJson)
    {
        var sources = TemplateBundle.DiscoverDirectorySources(directoryPath, includePlainJson);
        if (sources.Count == 0)
        {
            return 0;
        }

        // An older installation may still have the former public Memory package on disk.
        var pending = sources.Select(_policyVm.Compile).Where(policy => policy.TemplateId != MemoryTemplate.Id).ToList();
        var count = 0;
        while (pending.Count > 0)
        {
            var progressed = false;
            foreach (var definition in pending.ToArray())
            {
                if (definition.Manifest.Extends is { } baseId && TryGetPolicy(baseId) is null) continue;
                Register(ResolveInheritance(definition));
                pending.Remove(definition);
                count++;
                progressed = true;
            }
            if (!progressed) throw new InvalidOperationException("Template inheritance contains a cycle or an unavailable base.");
        }

        return count;
    }

    private static string ComputeSha256Hex(string input)
    {
        var bytes = Encoding.UTF8.GetBytes(input);
        var hash = SHA256.HashData(bytes);
        return Convert.ToHexStringLower(hash);
    }
}

public sealed class TemplateCatalog : TemplateHost
{
    public TemplateCatalog(IPolicyVm policyVm, string? initialTemplatesDirectory = null)
        : base(policyVm, initialTemplatesDirectory)
    {
    }
}

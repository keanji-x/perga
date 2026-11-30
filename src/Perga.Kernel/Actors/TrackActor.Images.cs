using Perga.AgentKit;
using Perga.Contracts;
using Perga.Kernel.Internal;
using Perga.Kernel.Ports;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    internal static string HashMessage(string? content, string mode, string? turnId, int? expectedEpoch,
        IReadOnlyList<ImageMediaWrite> images)
    {
        var identity = new { version = 4, Content = content, Mode = mode, TurnId = turnId, ExpectedEpoch = expectedEpoch };
        return images.Count == 0 ? RequestIdentity.Hash(identity)
            : RequestIdentity.Hash(new { identity, attachments = images.Select(image => image.Attachment.Id) });
    }

    private bool ReadAttachmentSupportCore(AgentSessionDto session)
    {
        if (_runtimes.TryGetOpen(session.Id, out var handle) &&
            SessionLaunchValidator.NormalizeProvider(handle.LaunchSpec.Provider) == session.Provider)
            return handle.Agent.SupportsImages;
        return ReadColdAttachmentSupport(EffectiveAgentRuntime, session.Provider);
    }

    private static bool ReadColdAttachmentSupport(IAgentRuntime runtime, string provider) =>
        runtime.GetImageSupport(provider) ?? provider.StartsWith("acp:", StringComparison.OrdinalIgnoreCase);

    internal static void RequireNewSessionImagesSupported(IAgentRuntime runtime, string provider, IReadOnlyList<ProviderStatus> providers)
    {
        var advertised = providers.FirstOrDefault(status =>
            SessionLaunchValidator.NormalizeProvider(status.Provider) == provider)?.SupportsImages;
        RequireImagesSupported(advertised ?? ReadColdAttachmentSupport(runtime, provider));
    }

    private static void RequireImagesSupported(bool supported)
    {
        if (!supported)
            throw new KernelException(KernelErrorCode.AttachmentsUnsupported,
                "The provider session does not support image attachments.");
    }

    private IReadOnlyList<TurnImage>? ResolveTurnImages(IReadOnlyList<StoredImageAttachment> attachments)
    {
        if (attachments.Count == 0) return null;
        return attachments.Select(image => new TurnImage(image.ContentType, checked((int)image.Size), async ct =>
        {
            var media = await _store.OpenTrackMediaAsync(TrackId, image.Id, ct).ConfigureAwait(false);
            return media?.Content;
        })).ToArray();
    }
}

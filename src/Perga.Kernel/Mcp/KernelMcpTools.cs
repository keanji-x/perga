using System.Text.Json;
using System.Text.Json.Serialization;
using Perga.Contracts;
using Perga.Kernel.Internal;
using Perga.Kernel.Ports;
using Perga.ReportDoc;
using Perga.TermClient;

namespace Perga.Kernel.Mcp;

public static class KernelMcpToolNames
{
    public const string SystemUpgradeCheck = "system_upgrade_check";
    public const string SystemUpgradeApply = "system_upgrade_apply";
    public const string SystemUpgradeRollback = "system_upgrade_rollback";

    // Shared across all sessions (Lead, free Subagent, contract Subagent)
    public const string AreaList = "area_list";
    public const string TrackList = "track_list";
    public const string ReportRead = "report_read";
    public const string ReportCommit = "report_commit";
    public const string DataPatch = "data_patch";
    public const string ComputeRead = "compute_read";
    public const string ComputeSet = "compute_set";
    public const string MountList = "mount_list";
    public const string MountSet = "mount_set";
    public const string TaskList = "task_list";
    public const string UserAsk = "user_ask";
    public const string MailList = "mail_list";
    public const string MailRead = "mail_read";
    public const string ProviderList = "provider_list";
    public const string TrackStatus = "track_status";
    public const string TerminalOpen = "terminal_open";
    public const string TerminalRead = "terminal_read";
    public const string TerminalInput = "terminal_input";

    // Governance tools (BoundTaskId == null ONLY)
    public const string ReportPin = "report_pin";
    public const string FileOpen = "file_open";
    public const string FlowRead = "flow_read";
    public const string FlowCommit = "flow_commit";
    public const string FlowControl = "flow_control";
    public const string TaskCancel = "task_cancel";
    public const string MailSend = "mail_send";
    public const string TrackRename = "track_rename";
    public const string TemplateList = "template_list";
    public const string TemplateRead = "template_read";
    public const string TemplateUpdateInputs = "template_update_inputs";
    public const string TrackSet = "track_set";
    public const string TrackClose = "track_close";

    // Contract completion tools (BoundTaskId != null ONLY)
    public const string TaskDone = "task_done";
    public const string TaskFail = "task_fail";
    public const string SessionRespond = "session_respond";
    public const string SessionRead = "session_read";
    public const string SessionSend = "session_send";
    public const string SessionWithdraw = "session_withdraw";
    public const string SessionList = "session_list";
    public const string SessionCreate = "session_create";
    public const string SessionUpdate = "session_update";
    public const string SessionControl = "session_control";

    public static readonly IReadOnlyList<string> All =
    [
        SystemUpgradeCheck, SystemUpgradeApply, SystemUpgradeRollback,
        AreaList,
        TrackList,
        ReportRead,
        ReportCommit,
        ReportPin,
        DataPatch,
        ComputeRead,
        ComputeSet,
        MountList,
        MountSet,
        TaskList,
        UserAsk,
        MailList,
        MailRead,
        TrackStatus,
        ProviderList,
        TerminalOpen,
        TerminalRead,
        TerminalInput,
        FileOpen,
        FlowRead,
        FlowCommit,
        FlowControl,
        TaskCancel,
        MailSend,
        TrackRename,
        TrackClose,
        TemplateList,
        TemplateRead,
        TemplateUpdateInputs,
        TrackSet,
        TaskDone,
        TaskFail,
        SessionRespond,
        SessionRead,
        SessionSend,
        SessionWithdraw,
        SessionList,
        SessionCreate,
        SessionUpdate,
        SessionControl
    ];
}

public sealed record McpToolAnnotations(
    [property: JsonPropertyName("title"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Title = null,
    [property: JsonPropertyName("readOnlyHint"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? ReadOnlyHint = null,
    [property: JsonPropertyName("destructiveHint"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? DestructiveHint = null,
    [property: JsonPropertyName("idempotentHint"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? IdempotentHint = null,
    [property: JsonPropertyName("openWorldHint"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? OpenWorldHint = null);

public sealed record McpToolDescriptor(
    string Name,
    string Description,
    JsonElement InputSchema,
    McpToolAnnotations? Annotations = null);

public static class KernelMcpCatalog
{
    private static readonly IReadOnlyList<McpToolDescriptor> AllDescriptors = BuildDescriptors();
    private static readonly HashSet<string> ReadOnlyTools = AllDescriptors
        .Where(d => d.Annotations?.ReadOnlyHint == true && d.Annotations?.OpenWorldHint == false)
        .Select(d => d.Name)
        .ToHashSet(StringComparer.Ordinal);

    public static IReadOnlyList<McpToolDescriptor> GetAllTools() => AllDescriptors;

    public static IReadOnlyList<McpToolDescriptor> GetToolsForSession(
        string? boundTaskId, bool isLead = false)
    {
        var isBound = boundTaskId is not null;
        return AllDescriptors
            .Where(d => isBound ? !IsGovernanceOnly(d.Name) : !IsCompletionOnly(d.Name))
            .Where(d => !IsLeadOnly(d.Name) || (!isBound && isLead))
            .ToArray();
    }

    public static bool IsGovernanceOnly(string toolName) => toolName is
        KernelMcpToolNames.ReportPin or KernelMcpToolNames.FileOpen or KernelMcpToolNames.ComputeSet or KernelMcpToolNames.MountSet or
        KernelMcpToolNames.FlowRead or KernelMcpToolNames.FlowCommit or KernelMcpToolNames.FlowControl or
        KernelMcpToolNames.TaskCancel or
        KernelMcpToolNames.SessionCreate or KernelMcpToolNames.SessionUpdate or KernelMcpToolNames.SessionSend or
        KernelMcpToolNames.SessionWithdraw or KernelMcpToolNames.SessionControl or KernelMcpToolNames.SessionRespond or
        KernelMcpToolNames.MailSend or
        KernelMcpToolNames.TrackRename or
        KernelMcpToolNames.TrackClose or
        KernelMcpToolNames.TemplateList or
        KernelMcpToolNames.TemplateRead or
        KernelMcpToolNames.TemplateUpdateInputs or
        KernelMcpToolNames.TrackSet;

    public static bool IsReadOnlyTool(string toolName) => ReadOnlyTools.Contains(toolName);

    public static bool IsCompletionOnly(string toolName) => toolName is
        KernelMcpToolNames.TaskDone or
        KernelMcpToolNames.TaskFail;

    public static bool IsLeadOnly(string toolName) => toolName is
        KernelMcpToolNames.ComputeSet or KernelMcpToolNames.MountSet or
        KernelMcpToolNames.FlowRead or KernelMcpToolNames.FlowCommit or KernelMcpToolNames.FlowControl or
        KernelMcpToolNames.MailSend or KernelMcpToolNames.TrackSet or KernelMcpToolNames.TemplateUpdateInputs or
        KernelMcpToolNames.SystemUpgradeCheck or KernelMcpToolNames.SystemUpgradeApply or KernelMcpToolNames.SystemUpgradeRollback;

    private static IReadOnlyList<McpToolDescriptor> BuildDescriptors()
    {
        static JsonElement Schema(string json) => JsonHelpers.ParseClone(json);

        var readOnlyLocal = new McpToolAnnotations(ReadOnlyHint: true, DestructiveHint: false, IdempotentHint: true, OpenWorldHint: false);
        var readOnlyOpenWorld = new McpToolAnnotations(ReadOnlyHint: true, DestructiveHint: false, IdempotentHint: true, OpenWorldHint: true);
        var localWrite = new McpToolAnnotations(ReadOnlyHint: false, DestructiveHint: false, IdempotentHint: false, OpenWorldHint: false);
        var localIdempotentWrite = new McpToolAnnotations(ReadOnlyHint: false, DestructiveHint: false, IdempotentHint: true, OpenWorldHint: false);
        var localDestructive = new McpToolAnnotations(ReadOnlyHint: false, DestructiveHint: true, IdempotentHint: false, OpenWorldHint: false);
        var openWorldDestructive = new McpToolAnnotations(ReadOnlyHint: false, DestructiveHint: true, IdempotentHint: false, OpenWorldHint: true);

        return
        [
            new(KernelMcpToolNames.SystemUpgradeCheck, "Check an installation-owner configured upgrade source (Lead only).",
                Schema("""{"type":"object","additionalProperties":false,"properties":{"sourceId":{"type":"string"}}}"""), readOnlyOpenWorld),
            new(KernelMcpToolNames.SystemUpgradeApply, "Schedule a detached upgrade from a configured source ID and return immediately (Lead only).",
                Schema("""{"type":"object","additionalProperties":false,"required":["sourceId"],"properties":{"sourceId":{"type":"string"}}}"""), openWorldDestructive),
            new(KernelMcpToolNames.SystemUpgradeRollback, "Schedule detached rollback to the previous release (Lead only).",
                Schema("""{"type":"object","additionalProperties":false,"properties":{}}"""), localDestructive),
            new(KernelMcpToolNames.AreaList, "List Areas and their open and closed Track counts.",
                Schema("""{"type":"object","additionalProperties":false,"properties":{}}"""), readOnlyLocal),
            new(KernelMcpToolNames.TrackList, "List Tracks with their activity state and report summaries. Defaults to open Tracks in the current Area.",
                Schema("""
                {"type":"object","additionalProperties":false,"properties":{
                  "area":{"type":"string","minLength":1,"description":"Area ID or exact Area name (case-insensitive). Use '*' for all Areas."},
                  "query":{"type":"string","minLength":1,"description":"Case-insensitive substring of a Track title, report summary, or ID."},
                  "includeClosed":{"type":"boolean","description":"Include closed Tracks. Defaults to false."}
                }}
                """), readOnlyLocal),
            new(KernelMcpToolNames.FileOpen, "Open a readable file in the Track viewer. Relative paths start in the Track workspace.",
                Schema("""
                {"type":"object","additionalProperties":false,"required":["path"],"dependentRequired":{"endLine":["line"]},"properties":{
                  "path":{"type":"string","minLength":1,"description":"Relative, absolute, or home-relative file path on the Track execution target."},
                  "line":{"type":"integer","minimum":1,"maximum":2147483647,"description":"First line to highlight (1-based)."},
                  "endLine":{"type":"integer","minimum":1,"maximum":2147483647,"description":"Optional inclusive last line to highlight. Requires line."}
                }}
                """), readOnlyLocal),
            new(KernelMcpToolNames.ReportRead, "Read a Track report. Omit trackId for the current Track and its read anchor, or pass another Track ID for a read-only snapshot. Supports format ('full'|'blocks'|'markdown'|'outline'), sectionH1/blockIds scoping, and includeContract for perga-block authoring specs. Content formats include data and computed values when available.",
                Schema(KernelMcpReportSupport.ReportReadSchemaJson), readOnlyLocal),
            new(KernelMcpToolNames.ReportPin, $"Set the Track's pinned context brief automatically injected into every session ({ReportPinnedLimits.MaxBytes} UTF-8 bytes maximum). Prefer concise bullet points of key constraints, decisions, or facts; avoid H1 headings or long prose. Pass empty content to clear it.",
                Schema("""{"type":"object","additionalProperties":false,"required":["content"],"properties":{"content":{"type":"string"},"expectedPinnedRev":{"type":"integer","minimum":0}}}"""), localIdempotentWrite),
            new(KernelMcpToolNames.ReportCommit,
                $$"""
                Atomically apply block operations to the Track Report. The compact receipt includes the revision, summary, anchor, changes, and diagnostics.
                Cheatsheet:
                - anchor is optional. The kernel uses this session's latest observed Report revision when omitted. Commits containing only edit_block and no summary can proceed without a recorded revision. Call report_read to inspect text or resolve a conflict.
                - ops (non-empty array):
                  - { op: "replace_section", sectionH1, markdown?, newSectionH1?, beforeBlockId?, afterBlockId? } creates, replaces, renames, or deletes an H1 section. Omit markdown with newSectionH1 to rename while keeping blocks; pass blank markdown alone to delete. Use at most one placement ID outside the section.
                  - { op: "edit_block", id?, target, replacement } replaces a unique, exact match in the given prose block or across the report if id is omitted. Use "" as replacement to delete the match.
                  - { op: "upsert", id?, blockKind?: "prose"|"widget", markdown?, payload?, position?, sectionH1? } defaults to prose on insert. Omit position to append on insert or section move, or keep position on in-section update; omit blockKind, markdown and payload on update to preserve them.
                  - { op: "delete", id }
                  - { op: "move", id, toIndex }
                - Optional: summary, commitMessage, includeDocument. Set includeDocument=true to add renderedMarkdown and blocks to the receipt.
                - Report links: {{ReportAuthoring.LinkGuidance}}
                - Live widgets bind values with from:"val:<path>", from:"data:<path>", or from:"ref:<mount>/<path>". Use {"use":"builtin:flow"} to show committed Flow state.
                - Inline editorial widgets (no template needed): upsert(blockKind:"widget", payload:{use,data}) for builtin:metrics ({items:[{label,value,delta?,tone?,note?,sparkline?}]}), builtin:scale ({current?,points:[{value,label?,display?,emphasis?,tone?,note?}]}), builtin:sankey ({nodes:[{id,label}],links:[{source,target,value}]}), builtin:table ({columns,rows}), builtin:list ({items}). Use sparingly when structured visuals genuinely sharpen readability; call report_read(includeContract:true) for full schema.
                """,
                Schema(KernelMcpReportSupport.ReportCommitSchemaJson), localWrite),
            new(KernelMcpToolNames.DataPatch, "Patch structured data on any Track. An active template's schema applies when present. Changed data is stamped with _meta.updatedAt/source.",
                Schema("""{"type":"object","required":["patch"],"properties":{"patch":{"type":"object","description":"Partial JSON object. Keyed arrays accept {$upsert: [{id|code, ...}], $delete: [key]}. Object and record fields accept {$delete: [key]}."},"expectedDataRev":{"type":"integer","minimum":0}}}"""), localWrite),
            new(KernelMcpToolNames.ComputeRead, "Read the Track's compute source, current data, and evaluated values or diagnostic.",
                Schema("""{"type":"object","additionalProperties":false}"""), readOnlyLocal),
            new(KernelMcpToolNames.ComputeSet, "Set or clear the saved JavaScript compute function (Track Lead only). Export (data, kernel, inputs, refs) => ({ ... }) as default or named compute.",
                Schema("""
                {"type":"object","additionalProperties":false,"properties":{
                  "code":{"type":"string","description":"ES module with a default or named compute export: (data, kernel, inputs, refs) => ({ ... }). Data has non-enumerable _meta, kernel is an evaluation-local read-only facts snapshot, inputs is shallow-frozen, and refs holds read-only mounts in a deeply frozen null-prototype object."},
                  "clear":{"type":"boolean"},
                  "expectedComputeRev":{"type":"integer","minimum":0}
                }}
                """), localWrite),
            new(KernelMcpToolNames.MountList, "List configured read-only mounts and their current resolution. The source is data for stored facts or val for evaluated compute output.",
                Schema("""{"type":"object","additionalProperties":false,"properties":{}}"""), readOnlyLocal),
            new(KernelMcpToolNames.MountSet, "Replace the Track's read-only mounts (Track Lead only). Pass an empty array to clear. Source data (default) reads stored facts and val reads evaluated compute output. Use slash-separated paths or omit path to mount the entire source.",
                Schema("""
                {"type":"object","additionalProperties":false,"required":["mounts"],"properties":{
                  "mounts":{"type":"array","maxItems":32,"items":{"type":"object","additionalProperties":false,"required":["name","sourceTrackId"],"properties":{
                    "name":{"type":"string","minLength":1,"maxLength":64},
                    "sourceTrackId":{"type":"string","minLength":1,"maxLength":128},
                    "path":{"type":["string","null"],"maxLength":256},
                    "source":{"type":"string","enum":["data","val"],"default":"data"}
                  }}}
                }}
                """), localWrite),
            new(KernelMcpToolNames.TaskList,
                "List active task summaries by default. Pass taskKey (a task key, task ID, or Flow node ID) for the active or latest archived result. Set includeArchived to include archived runs. Choose detail summary, result, or full.",
                Schema("""
                {"type":"object","additionalProperties":false,"properties":{
                  "trackId":{"type":"string","minLength":1},
                  "taskKey":{"type":"string","minLength":1},
                  "includeArchived":{"type":"boolean","default":false},
                  "detail":{"type":"string","enum":["summary","result","full"]}
                }}
                """), readOnlyLocal),
            new(KernelMcpToolNames.UserAsk, "Suspend and ask the human user one or more structured multiple-choice questions.",
                Schema(KernelMcpReportSupport.UserAskSchemaJson), localWrite),
            new(KernelMcpToolNames.MailList, "List external mail link messages and system inbox notifications. Use session_send for internal conversations.",
                Schema("""{"type":"object","properties":{"unreadOnly":{"type":"boolean"}}}"""), readOnlyLocal),
            new(KernelMcpToolNames.MailRead, "Read an external mail link message or system inbox notification and mark it as read. Use session_send for internal Tracks.",
                Schema("""{"type":"object","required":["mailId"],"properties":{"mailId":{"type":"string"}}}"""), localIdempotentWrite),
            new(KernelMcpToolNames.TrackStatus, "Inspect track status, active sessions, active task summaries, archived counts, open asks, terminals, pending approvals, and unread mail count.",
                Schema("""{"type":"object","additionalProperties":false,"properties":{"trackId":{"type":"string","minLength":1}}}"""), readOnlyLocal),
            new(KernelMcpToolNames.ProviderList, "List providers, models, supported reasoning efforts, and permission modes for this Track. " +
                "If permissionCatalogSource is dynamic and permissionModes is empty, the Track has no observed modes for that provider yet. Omit permissionMode to use its workspace default.",
                Schema("""
                {"type":"object","additionalProperties":false,"properties":{
                  "provider":{"type":"string","description":"Filter to one provider, including if unavailable. Accepts canonical IDs and aliases such as agy or opencode."},
                  "refresh":{"type":"boolean","description":"Bypass the probe cache (60s available, 5s unavailable). Defaults to false."},
                  "includeUnavailable":{"type":"boolean","description":"Include unavailable providers and their diagnostic reasons. Defaults to false."}
                }}
                """), readOnlyLocal),
            new(KernelMcpToolNames.TerminalOpen, "Open or reuse an idempotent PTY terminal in the workspace.",
                Schema("""{"type":"object","properties":{"title":{"type":"string"},"program":{"type":"string"},"args":{"type":"array","items":{"type":"string"}},"cwd":{"type":"string"},"idempotencyKey":{"type":"string"},"cols":{"type":"integer"},"rows":{"type":"integer"}}}"""), openWorldDestructive),
            new(KernelMcpToolNames.TerminalRead, "Observe terminal screen frame and optional wait condition.",
                Schema(KernelMcpReportSupport.TerminalReadSchemaJson), readOnlyOpenWorld),
            new(KernelMcpToolNames.TerminalInput, "Send text, keys, paste, or submit action to a terminal.",
                Schema(KernelMcpReportSupport.TerminalInputSchemaJson), openWorldDestructive),
            new(KernelMcpToolNames.FlowRead, "Read the current Flow revision and Host file path (Lead only). Use format 'summary' (default) for live status, 'spec' for editable JSON containing live nodes, or 'full' for both with prompts and gate output. Archived nodes are included by default in full only. Override with includeArchived.",
                Schema("""
                {"type":"object","additionalProperties":false,"properties":{
                  "trackId":{"type":"string","minLength":1},
                  "format":{"type":"string","enum":["summary","spec","full"]},
                  "includeArchived":{"type":"boolean"}
                }}
                """), readOnlyLocal),
            new(KernelMcpToolNames.FlowCommit,
                "Validate and commit a Flow from ordered ops, full JSON content, or the Host's flow.json (Lead only).\n" +
                "Cheatsheet:\n" +
                "- ops: [{ op:'upsert', node }] adds or replaces a full node; { op:'cancel', id } cancels a node; { op:'remove', id } removes a terminal or canceled node. Requires expectedFlowRev and is mutually exclusive with content.\n" +
                "- Root: { rev, nodes: [{ id, title?, source?, when?, do, canceled? }] }\n" +
                "- when (omit = run once immediately): { after: [\"id\" | { node, on?: ok|attention|blocked|any }], on? } | { cron, tz?, maxOccurrences? } | { at: ISO-8601 }\n" +
                "- do.kind='run': { kind:'run', prompt, session?:'new'|'ses_...', role?, access?, provider?, model?, reasoningEffort?, permissionMode?, gate?, acceptance? } OR { kind:'run', cmd, timeout?, gate? }. Use provider_list for supported reasoning efforts and permission modes. Reused sessions preserve their configured mode and must match any explicit effort or permissionMode (read_only reuse of an elevated static session requires an explicit matching permissionMode); for new workers, omitted permissionMode inherits from Lead on read_write runs and uses the provider default on read_only runs.\n" +
                "- run(cmd) timeout defaults to 5m and accepts 1s to 60m, independent of gate. For longer jobs, launch detached in a short run and poll with a watch node.\n" +
                "- Use Host do.gate for builds and tests that need loopback sockets restricted in the Worker sandbox.\n" +
                "- do.kind='wake': { kind:'wake', session:'lead'|'ses_...', prompt }\n" +
                "- do.kind='track': { kind:'track', prompt, title?, area?, template?, templateInputs?, cwd?, workspaceDriver?, executionTargetId?, provider?, model?, reasoningEffort?, permissionMode? }. area is an ID or exact name. Settles when the new Track exists and its first Lead prompt is durably queued.\n" +
                "- do.kind='watch' (0-token): { kind:'watch', prChecks, repo?, headSha?, interval?, timeout?, probeTimeout?, initialDelay? } OR { kind:'watch', cmd, interval?, timeout?, probeTimeout?, initialDelay?, repeat? } (exit 0=ok, 75=wait, other=attention). Default interval is 60s. Overall timeout accepts 'never' or a duration (e.g. '60m', '7d'), defaulting to 'never' with repeat:true and '60m' otherwise. Per-probe probeTimeout defaults to 60s and accepts 5s to 5m within the overall timeout. Optional initialDelay waits 1s to 24h before the first probe and must be shorter than any finite overall timeout. Repeating command watches re-arm after downstream tasks settle.\n" +
                "- Use flow_control({ nodeId, action: 'probe' }) to probe a waiting watch or resume a paused repeating watch without rewriting the Flow.\n" +
                "- A settled node wakes Lead when no matching non-canceled downstream node claims its outcome. Successful run+into, track, and wake nodes stay silent.\n" +
                "- Reusing an existing ses_... preserves NativeThreadId & context.\n" +
                "- Set canceled:true before removing active nodes, cron nodes, or repeating watches. Background GC archives terminal orphan one-shot nodes without advancing flowRev or changing flow.json. The next commit prunes unchanged archived nodes from the file. To reuse an archived ID, upsert it with ops or change the node in full JSON with the current embedded rev.\n" +
                "- Pass dryRun:true first to inspect plan diff & diagnostics with zero side effects.",
                Schema("""
                {"type":"object","additionalProperties":false,"properties":{
                  "dryRun":{"type":"boolean","description":"Validate the proposed Flow and return the plan diff. Defaults to false."},
                  "expectedFlowRev":{"type":"integer","minimum":0,"description":"Expected committed revision. Required with ops. Otherwise defaults to the draft rev."},
                  "content":{"type":["string","null"],"description":"Full Flow JSON text. Omit both content and ops to read the Host's flow.json."},
                  "ops":{"type":"array","minItems":1,"items":{"oneOf":[
                    {"type":"object","additionalProperties":false,"required":["op","node"],"properties":{"op":{"const":"upsert"},"node":{"type":"object"}}},
                    {"type":"object","additionalProperties":false,"required":["op","id"],"properties":{"op":{"enum":["cancel","remove"]},"id":{"type":"string","minLength":1}}}
                  ]}}
                }}
                """), localWrite),
            new(KernelMcpToolNames.FlowControl, "Probe a waiting watch or resume a paused repeating watch (Lead only). Returns immediately.",
                Schema("""{"type":"object","additionalProperties":false,"required":["nodeId","action"],"properties":{"nodeId":{"type":"string","minLength":1},"action":{"const":"probe"}}}"""), localWrite),
            new(KernelMcpToolNames.TaskCancel, "Cancel a task and stop any active execution (task parent or Track Lead).",
                Schema("""{"type":"object","required":["taskKey"],"properties":{"taskKey":{"type":"string"},"reason":{"type":"string"}}}"""), localWrite),
            new(KernelMcpToolNames.MailSend, "Reply only to inbound external mail links (Lead only). Use session_send for internal conversations and Tracks.",
                Schema("""{"type":"object","additionalProperties":false,"required":["replyToMailId","summary","body"],"properties":{"replyToMailId":{"type":"string","minLength":1},"summary":{"type":"string"},"body":{"type":"string"}}}"""),
                localWrite with { OpenWorldHint = true }),
            new(KernelMcpToolNames.TrackRename, "Rename the current track (governance only).",
                Schema("""{"type":"object","required":["title"],"properties":{"title":{"type":"string"}}}"""), localIdempotentWrite),
            new(KernelMcpToolNames.TemplateList, "List concise template summaries (governance only).",
                Schema("""{"type":"object","properties":{}}"""), readOnlyLocal),
            new(KernelMcpToolNames.TemplateRead, "Inspect a template manifest and file list. Use format files for readable sources or full for a round-trippable snapshot. Use __current__ for the active template, inputs, data and header view. Omit templateId or use __contract__ for the authoring contract (governance only).",
                Schema("""{"type":"object","properties":{"templateId":{"type":"string"},"format":{"enum":["summary","files","full"]},"file":{"type":"string","description":"One package-relative file to return with format files."}}}"""), readOnlyLocal),
            new(KernelMcpToolNames.TemplateUpdateInputs, "Merge inputs into the active template. Stored business data can be changed with data_patch (Track Lead only).",
                Schema("""{"type":"object","required":["inputs"],"properties":{"inputs":{"type":"object"}}}"""), localIdempotentWrite),
            new(KernelMcpToolNames.TrackSet, "Apply a templateId, local template package path, or JSON/.perga.js source with inputs. Seeding an empty Report returns reportAnchor ready for report_commit. Use dryRun to preview or clear to detach while keeping the report (Track Lead only).",
                Schema("""{"type":"object","properties":{"templateId":{"type":"string","minLength":1},"source":{"type":"string","minLength":1},"path":{"type":"string","minLength":1,"description":"Package directory or template file inside the local Track workspace. Selecting a subdirectory's template.perga.js or template.perga.json packs its parent directory. Workspace-root and custom-named template files load standalone."},"inputs":{"type":"object"},"dryRun":{"type":"boolean"},"clear":{"type":"boolean"},"resetData":{"type":"boolean","description":"Initialize fresh template data, or clear stored data when used with clear: true."},"seedReport":{"type":"boolean","description":"Seed an empty report. Defaults to true when the report is empty and the template provides initial Markdown."}}}"""), localWrite),
            new(KernelMcpToolNames.TrackClose, "Close the current Track and cancel active tasks (governance only). " +
                "The current Track Lead can specify a direct child Track ID and record the closure in the current Track's report.",
                Schema("""{"type":"object","additionalProperties":false,"properties":{"trackId":{"type":"string","minLength":1,"description":"Direct child Track to close. Omit to close the current Track."}}}"""), localDestructive),
            new(KernelMcpToolNames.TaskDone, "Submit completed work for the bound task with optional neutral outcome (ok|attention|blocked) and summary, and trigger gate verification (contract subagent only).",
                Schema("""{"type":"object","properties":{"outcome":{"enum":["ok","attention","blocked"],"description":"Domain-neutral business outcome. Defaults to 'ok'."},"summary":{"type":"string","description":"Concise settlement summary."},"result":{}}}"""), localWrite),
            new(KernelMcpToolNames.TaskFail, "Report failure for the bound task (contract subagent only).",
                Schema("""{"type":"object","required":["reason"],"properties":{"reason":{"type":"string"},"result":{}}}"""), localWrite),
            new(KernelMcpToolNames.SessionList, "List conversations in the requested Track (defaults to this Track).",
                Schema("""
                {"type":"object","additionalProperties":false,"properties":{
                  "trackId":{"type":"string","minLength":1},
                  "includeArchived":{"type":"boolean","description":"Set true to include archived conversations."},
                  "parentSessionId":{"type":"string","description":"Filter to direct children of this conversation."}
                }}
                """), readOnlyLocal),
            new(KernelMcpToolNames.SessionCreate,
                "Create a lightweight multi-turn collaborator sharing the Track workspace. Avoid concurrent writers. " +
                "Declare formal tasks with flow_commit. Call provider_list if unsure of provider, model, reasoningEffort, or permissionMode. Reuse requestKey to retry safely.",
                Schema("""
                {"type":"object","additionalProperties":false,"properties":{
                  "title":{"type":"string","description":"Human-readable conversation title."},
                  "provider":{"type":"string","description":"Provider ID from provider_list. Omit to use the parent provider."},
                  "model":{"type":"string","description":"Model ID for the target provider. Omit to use inherited or default settings."},
                  "reasoningEffort":{"type":"string","description":"Reasoning effort supported by the selected model. Omit to use inherited or default settings."},
                  "permissionMode":{"type":"string","description":"Use a native permission mode ID from provider_list. If permissionCatalogSource is dynamic and permissionModes is empty, omit this field to use the provider's workspace default or an applicable inherited mode."},
                  "systemPrompt":{"type":"string","description":"Additional system instructions for this conversation."},
                  "prompt":{"type":"string","description":"Initial instruction. Omit to create an idle child."},
                  "requestKey":{"type":"string","description":"Idempotency key scoped to the calling session and Track. Reuse with the same arguments."},
                  "notifyParent":{"enum":["none","turn_end"],"description":"Parent wakeup policy. Notify after a turn. Defaults to none."}
                }}
                """), localWrite),
            new(KernelMcpToolNames.SessionRead, "Read conversation state, history, progress and pending interactions.",
                Schema("""
                {"type":"object","additionalProperties":false,"properties":{
                  "sessionId":{"type":"string","description":"ID of the conversation to read."},
                  "beforeId":{"type":"integer","description":"Read history items older than this item ID."},
                  "afterId":{"type":"integer","description":"Read history items newer than this item ID, or omit to page backward from the latest items."},
                  "limit":{"type":"integer","minimum":1,"maximum":100,"description":"Maximum history items to return, defaulting to 20."},
                  "kinds":{"type":"array","minItems":1,"items":{"type":"string","minLength":1},"description":"Filter history by item kind, for example user, assistant_text, or turn_outcome."},
                  "activityTurnId":{"type":"string","description":"ID of the active turn whose activity you last observed."},
                  "afterSequence":{"type":"integer","minimum":0,"description":"Last activity sequence observed for activityTurnId, used to request incremental updates."},
                  "waitMs":{"type":"integer","minimum":0,"maximum":10000,"description":"Wait up to this many milliseconds for a relevant update when the current state permits waiting."}
                },"required":["sessionId"]}
                """), readOnlyLocal),
            new(KernelMcpToolNames.SessionUpdate,
                "Update a child conversation. Configuration changes require expectedConfigVersion. Use provider_list to discover supported values.",
                Schema("""
                {"type":"object","additionalProperties":false,"properties":{
                  "sessionId":{"type":"string","description":"ID of the conversation to update."},
                  "expectedConfigVersion":{"type":"integer","description":"Current configuration version from session read or list. Required for provider, model, effort, or permission changes."},
                  "title":{"type":"string","description":"New title. Omit to keep the current title."},
                  "archived":{"type":"boolean","description":"Set true to archive or false to reopen. Omit to preserve the current state."},
                  "provider":{"type":"string","description":"Provider ID for an idle session. Omit to keep the current provider. Changing providers resets omitted model, reasoningEffort, and permissionMode."},
                  "model":{"type":["string","null"],"description":"Omit to keep the current model on the same provider, use null for the provider default, or pass a model ID."},
                  "reasoningEffort":{"type":["string","null"],"description":"Omit to keep the current effort on the same provider, use null for the model default, or pass a supported effort."},
                  "permissionMode":{"type":["string","null"],"description":"Omit to keep the current mode on the same provider, use null for the provider default, or pass a native mode ID."}
                },"required":["sessionId"]}
                """), localIdempotentWrite),
            new(KernelMcpToolNames.SessionSend, "Specify exactly one sessionId or trackId (Lead). Send content with requestKey. Default requires idle, queue waits. Only owners can steer content or a queued messageId into turnId. Peers cannot target task workers.",
                Schema("""
                {"type":"object","additionalProperties":false,"properties":{
                  "sessionId":{"type":"string","minLength":1,"description":"ID of the conversation that should receive the message."},
                  "trackId":{"type":"string","minLength":1,"description":"Send to this Track's Lead instead of specifying sessionId."},
                  "expectedEpoch":{"type":"integer","description":"Require this conversation epoch."},
                  "content":{"type":"string","description":"Text for a new message, supplied with requestKey in place of messageId."},
                  "requestKey":{"type":"string","description":"Idempotency key required with new content and reused for identical retries."},
                  "messageId":{"type":"string","description":"ID of a queued message to steer into the active turn."},
                  "turnId":{"type":"string","description":"ID of the active turn targeted by steer mode."},
                  "mode":{"enum":["default","queue","steer"],"description":"Choose default for idle delivery, queue to wait for dispatch, or steer to target the active turn."}
                },"oneOf":[{"required":["sessionId"]},{"required":["trackId"]}]}
                """), localWrite),
            new(KernelMcpToolNames.SessionWithdraw, "Withdraw a queued or unresolved conversation message.",
                Schema("""
                {"type":"object","additionalProperties":false,"properties":{
                  "sessionId":{"type":"string","description":"ID of the conversation that owns the message."},
                  "messageId":{"type":"string","description":"ID of the queued or unresolved message to withdraw."}
                },"required":["sessionId","messageId"]}
                """), localIdempotentWrite),
            new(KernelMcpToolNames.SessionControl, "Stop a specific turn, reconnect an unknown session, reset context, roll back through a completed turn, or compact an idle conversation.",
                Schema("""
                {"type":"object","additionalProperties":false,"properties":{
                  "sessionId":{"type":"string","description":"ID of the conversation to control."},
                  "action":{"enum":["stop","reconnect","reset_context","rollback","compact"],"description":"Lifecycle operation to perform on the target conversation."},
                  "turnId":{"type":"string","description":"Required for stop or rollback. Rollback keeps the conversation through this turn."},
                  "expectedEpoch":{"type":"integer","description":"Require this conversation epoch. Mandatory for rollback."}
                },"required":["sessionId","action"]}
                """), localWrite),
            new(KernelMcpToolNames.SessionRespond, "Answer a pending ask with answers, or an approval with executionId and optionId.",
                Schema("""
                {"type":"object","additionalProperties":false,"properties":{
                  "sessionId":{"type":"string","description":"ID of the conversation with the pending interaction."},
                  "interactionId":{"type":"string","description":"ID of the pending ask or approval."},
                  "executionId":{"type":"string","description":"Execution ID from the pending approval, required for approval responses."},
                  "optionId":{"type":"string","description":"ID of the option selected for the pending approval."},
                  "answers":{"description":"Answers to the pending ask in the format specified by that interaction."}
                },"required":["sessionId","interactionId"]}
                """), localWrite)
        ];
    }
}

public static class KernelMcpDispatcher
{
    public static async Task<JsonElement> ExecuteGuardedAsync(
        IPergaKernel kernel,
        McpSessionPrincipal caller,
        string toolName,
        JsonElement arguments,
        CancellationToken ct = default)
    {
        var args = arguments.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null ? JsonHelpers.EmptyObject : arguments;
        if (!KernelMcpToolNames.All.Contains(toolName))
            throw KernelException.NotFound($"Unknown kernel MCP tool '{toolName}'.");
        if (toolName is KernelMcpToolNames.SystemUpgradeCheck or KernelMcpToolNames.SystemUpgradeApply or KernelMcpToolNames.SystemUpgradeRollback)
        {
            // The service owns the policy guard for both dispatcher and direct calls.
            return await kernel.InvokeSystemUpgradeAsync(caller,
                toolName == KernelMcpToolNames.SystemUpgradeCheck ? "check" : toolName == KernelMcpToolNames.SystemUpgradeApply ? "apply" : "rollback", args, ct).ConfigureAwait(false);
        }
        var write = !KernelMcpCatalog.IsReadOnlyTool(toolName);
        ReadAnchor? implicitReportAnchor = null;
        int? approvedReportRevision = null;
        string expectedPolicyGeneration;
        if (toolName == KernelMcpToolNames.ReportCommit)
        {
            (expectedPolicyGeneration, implicitReportAnchor, approvedReportRevision) = await kernel.Actors.GetOrActivate(caller.TrackId)
                .GuardReportCommitAsync(caller, args, ct).ConfigureAwait(false);
        }
        else
        {
            expectedPolicyGeneration = await kernel.GuardMcpToolCallAsync(caller, "perga", toolName, args, ct, write)
                .ConfigureAwait(false);
        }
        var origin = KernelMcpCatalog.IsCompletionOnly(toolName)
            ? await kernel.Actors.GetOrActivate(caller.TrackId).CaptureWorkerCompletionOriginAsync(caller, expectedPolicyGeneration, ct).ConfigureAwait(false)
            : null;

        return await ExecuteAuthorizedAsync(kernel, caller, toolName, args, expectedPolicyGeneration, origin, implicitReportAnchor, approvedReportRevision, ct).ConfigureAwait(false);
    }

    private static async Task<JsonElement> ExecuteAuthorizedAsync(IPergaKernel kernel, McpSessionPrincipal caller,
        string toolName, JsonElement args, string expectedPolicyGeneration, WorkerCompletionOrigin? origin,
        ReadAnchor? implicitReportAnchor, int? approvedReportRevision, CancellationToken ct)
    {
        var authorization = new InteropPrincipal.Session(caller.TrackId, caller.SessionId, caller.IsLead, caller.BoundTaskId,
            0, caller.Token, caller.RuntimeBindingId) { AuthorizedPolicyGeneration = expectedPolicyGeneration };
        string TargetTrack() => OptionalNonBlankStringArg(args, ["trackId"]) ?? caller.TrackId;
        switch (toolName)
        {
            case KernelMcpToolNames.AreaList:
                RejectUnknownArgs(args, ToolSchema(toolName));
                return JsonHelpers.ToElement(await kernel.DiscoverAreasAsync(caller.TrackId, ct).ConfigureAwait(false));

            case KernelMcpToolNames.TrackList:
            {
                RejectUnknownArgs(args, ToolSchema(toolName));
                var area = OptionalNonBlankStringArg(args, ["area"]);
                var query = OptionalNonBlankStringArg(args, ["query"]);
                return JsonHelpers.ToElement(await kernel.DiscoverTracksAsync(
                    caller.TrackId, area, query, ParseIncludeClosed(args), ct).ConfigureAwait(false));
            }

            case KernelMcpToolNames.FileOpen:
            {
                RejectUnknownArgs(args, ToolSchema(toolName));
                var path = OptionalNonBlankStringArg(args, ["path"]) ?? throw KernelException.InvalidArgument("'path' is required.");
                var line = (int?)IntegerArg(args, "line", 1, int.MaxValue);
                var endLine = (int?)IntegerArg(args, "endLine", 1, int.MaxValue);
                if (endLine is not null && (line is null || endLine < line))
                    throw KernelException.InvalidArgument("'endLine' requires 'line' and must be greater than or equal to it.");
                var result = await kernel.Actors.GetOrActivate(caller.TrackId)
                    .RequestWorkspaceFileOpenAsync(authorization, path, line, endLine, ct).ConfigureAwait(false);
                return JsonHelpers.ToElement(result);
            }

            case KernelMcpToolNames.ReportRead:
            {
                RejectUnknownArgs(args, ToolSchema(toolName));
                var trackId = OptionalNonBlankStringArg(args, ["trackId"]);
                var options = KernelMcpReportSupport.ParseReadOptions(args);
                if (trackId is not null && trackId != caller.TrackId)
                {
                    var snapshot = await kernel.ReadReportSnapshotAsync(
                        trackId, options.SectionH1, options.BlockIds, includeValues: options.Format != "outline", ct)
                        .ConfigureAwait(false);
                    return KernelMcpReportSupport.FormatReportSnapshotResponse(trackId, snapshot, options);
                }

                return await kernel.Actors.GetOrActivate(caller.TrackId)
                    .ReadMcpReportAsync(authorization, options, ct).ConfigureAwait(false);
            }

            case KernelMcpToolNames.ReportPin:
            {
                RejectUnknownArgs(args, ToolSchema(toolName));
                var content = OptionalTypedStringArg(args, ["content"])
                    ?? throw KernelException.InvalidArgument("'content' must be a string.");
                var expected = (int?)IntegerArg(args, "expectedPinnedRev", 0, int.MaxValue);
                return JsonHelpers.ToElement(await kernel.SetReportPinnedAsync(caller.TrackId, new(content, expected),
                    ct, authorization).ConfigureAwait(false));
            }

            case KernelMcpToolNames.ReportCommit:
            {
                var commitReq = KernelMcpReportSupport.ParseReportCommitArgs(args, caller.TrackId);
                var includeDocument = KernelMcpReportSupport.ParseIncludeDocumentArg(args);
                var res = await kernel.Actors.GetOrActivate(caller.TrackId)
                    .CommitMcpReportAsync(caller.SessionId, commitReq with { Anchor = commitReq.Anchor ?? implicitReportAnchor },
                        includeDocument, ct, authorization, approvedReportRevision).ConfigureAwait(false);
                return KernelMcpReportSupport.FormatReportCommitResponse(res, includeDocument);
            }

            case KernelMcpToolNames.DataPatch:
            {
                if (!args.TryGetProperty("patch", out var patchEl) || patchEl.ValueKind != JsonValueKind.Object)
                {
                    throw KernelException.InvalidArgument("data_patch requires a JSON object 'patch' property.");
                }

                long? expectedDataRev = null;
                if (args.TryGetProperty("expectedDataRev", out var rev))
                {
                    if (rev.ValueKind != JsonValueKind.Number || !rev.TryGetInt64(out var value) || value < 0)
                        throw KernelException.InvalidArgument("expectedDataRev must be a non-negative integer.");
                    expectedDataRev = value;
                }
                var nextData = await kernel.PatchTrackDataAsync(
                    caller.TrackId,
                    patchEl,
                    source: $"session:{caller.SessionId}",
                    callerSessionId: caller.SessionId,
                    ct: ct, expectedDataRev: expectedDataRev, expectedPolicyGeneration: expectedPolicyGeneration, authorization: authorization).ConfigureAwait(false);
                return JsonHelpers.ToElement(nextData);
            }

            case KernelMcpToolNames.ComputeRead:
                return JsonHelpers.ToElement(await kernel.ReadTrackComputeAsync(caller.TrackId, ct, authorization).ConfigureAwait(false));

            case KernelMcpToolNames.MountList:
                RejectUnknownArgs(args, ToolSchema(toolName));
                return JsonHelpers.ToElement(await kernel.ReadTrackMountsAsync(caller.TrackId, ct, authorization).ConfigureAwait(false));

            case KernelMcpToolNames.MountSet:
            {
                var request = ParseToolArgs<TrackMountsRequest>(args, toolName);
                var mounts = request.Mounts?.Select(mount => mount?.ToSpec()!).ToArray()!;
                return JsonHelpers.ToElement(await kernel.SetTrackMountsAsync(caller.TrackId, mounts, authorization, ct).ConfigureAwait(false));
            }

            case KernelMcpToolNames.ComputeSet:
            {
                var request = ParseToolArgs<ComputeSetArgs>(args, toolName);
                var result = await kernel.SetTrackComputeAsync(caller.TrackId, request.Code, request.Clear,
                    request.ExpectedComputeRev, caller.SessionId, ct, authorization).ConfigureAwait(false);
                return JsonHelpers.ToElement(result);
            }

            case KernelMcpToolNames.TaskList:
            {
                RejectUnknownArgs(args, ToolSchema(toolName));
                var query = KernelMcpReadProjections.ParseTaskListArgs(args);
                var tasks = await kernel.ListTasksAsync(TargetTrack(), ct, authorization).ConfigureAwait(false);
                return KernelMcpReadProjections.ProjectTasks(tasks, query);
            }

            case KernelMcpToolNames.UserAsk:
            {
                if (!JsonHelpers.TryGetPropertyIgnoreCase(args, ["questions"], out var qElem) ||
                    qElem.ValueKind != JsonValueKind.Array)
                {
                    throw KernelException.InvalidArgument("Missing 'questions' array.");
                }

                var questions = JsonHelpers.Deserialize<List<AskQuestionDto>>(qElem) ?? [];
                return await kernel.AskUserAsync(caller.TrackId, caller.SessionId, questions, ct, authorization).ConfigureAwait(false);
            }

            case KernelMcpToolNames.MailList:
            {
                var unreadOnly = JsonHelpers.TryGetPropertyIgnoreCase(args, ["unreadOnly", "unread_only"], out var u) &&
                                 u.ValueKind == JsonValueKind.True;
                var mails = await kernel.ListMailsAsync(caller.TrackId, unreadOnly, ct).ConfigureAwait(false);
                return JsonHelpers.ToElement(mails);
            }

            case KernelMcpToolNames.MailRead:
            {
                var mailId = RequireStringArg(args, ["mailId", "mail_id", "id"]);
                var mail = await kernel.ReadMailAsync(caller.TrackId, mailId, ct, authorization).ConfigureAwait(false);
                return JsonHelpers.ToElement(mail);
            }

            case KernelMcpToolNames.TrackStatus:
            {
                RejectUnknownArgs(args, ToolSchema(toolName));
                var target = TargetTrack();
                var status = await kernel.GetTrackStatusAsync(target, ct, authorization).ConfigureAwait(false);
                return KernelMcpReadProjections.ProjectTrackStatus(status, compact: target != caller.TrackId);
            }

            case KernelMcpToolNames.ProviderList:
            {
                var query = ParseToolArgs<ProviderListArgs>(args, toolName);
                if (query.Provider is null && JsonHelpers.TryGetPropertyIgnoreCase(args, ["provider"], out _))
                    throw KernelException.InvalidArgument("'provider' must be a string.");
                return JsonHelpers.ToElement(await kernel.ListProvidersForTrackAsync(caller.TrackId, query.Provider,
                    query.Refresh, query.IncludeUnavailable, ct).ConfigureAwait(false));
            }

            case KernelMcpToolNames.SessionList:
            {
                var sessions = await kernel.ListSessionsAsync(TargetTrack(),
                    ParseToolArgs<SessionListFilter>(args, toolName), authorization, ct).ConfigureAwait(false);
                return JsonHelpers.ToElement(KernelMcpReadProjections.SlimSessionList(sessions));
            }

            case KernelMcpToolNames.SessionCreate:
            {
                var request = ParseToolArgs<CreateSessionRequest>(args, toolName);
                var created = await kernel.CreateSessionAsync(caller.TrackId, request,
                    OptionalTypedStringArg(args, ["requestKey"]) ?? Guid.NewGuid().ToString("N"),
                    authorization, ct).ConfigureAwait(false);
                return JsonHelpers.ToElement(created.Receipt);
            }

            case KernelMcpToolNames.SessionRead:
            {
                RejectUnknownArgs(args, ToolSchema(toolName));
                var query = new SessionReadQuery(IntegerArg(args, "afterId", 0, long.MaxValue) ?? 0,
                    IntegerArg(args, "beforeId", 0, long.MaxValue), (int)(IntegerArg(args, "limit", 1, 100) ?? 20),
                    !args.TryGetProperty("afterId", out _), OptionalTypedStringArg(args, ["activityTurnId"]),
                    IntegerArg(args, "afterSequence", 0, long.MaxValue), (int)(IntegerArg(args, "waitMs", 0, 10000) ?? 0),
                    KernelMcpReadProjections.ReadSessionKinds(args));
                var page = await kernel.GetSessionItemsAsync(RequireStringArg(args, ["sessionId"]),
                    query, authorization, ct).ConfigureAwait(false);
                return JsonHelpers.ToElement(KernelMcpReadProjections.SlimSessionRead(page));
            }

            case KernelMcpToolNames.SessionUpdate:
                return JsonHelpers.ToElement(await kernel.UpdateSessionAsync(RequireStringArg(args, ["sessionId"]),
                    ParseToolArgs<UpdateSessionRequest>(args, toolName),
                    authorization, ct).ConfigureAwait(false));

            case KernelMcpToolNames.SessionSend:
            {
                var request = ParseToolArgs<SendSessionMessageRequest>(args, toolName);
                var sessionId = OptionalNonBlankStringArg(args, ["sessionId"]);
                var trackId = OptionalNonBlankStringArg(args, ["trackId"]);
                if ((sessionId is null) == (trackId is null))
                    throw KernelException.InvalidArgument("Specify exactly one of sessionId and trackId.");
                var receipt = trackId is not null
                    ? await kernel.SendSessionMessageToTrackAsync(trackId, request, authorization, ct).ConfigureAwait(false)
                    : await kernel.SendSessionMessageAsync(sessionId!, request, authorization, ct).ConfigureAwait(false);
                return JsonHelpers.ToElement(receipt);
            }

            case KernelMcpToolNames.SessionWithdraw:
                RejectUnknownArgs(args, ToolSchema(toolName));
                await kernel.WithdrawSessionMessageAsync(RequireStringArg(args, ["sessionId"]), RequireStringArg(args, ["messageId"]),
                    authorization, ct).ConfigureAwait(false);
                return JsonHelpers.ToElement(new { ok = true });

            case KernelMcpToolNames.SessionControl:
                return JsonHelpers.ToElement(await kernel.ControlSessionAsync(RequireStringArg(args, ["sessionId"]),
                    ParseToolArgs<SessionControlRequest>(args, toolName),
                    authorization, ct).ConfigureAwait(false));

            case KernelMcpToolNames.SessionRespond:
                return JsonHelpers.ToElement(await kernel.RespondInteractionAsync(RequireStringArg(args, ["sessionId"]),
                    RequireStringArg(args, ["interactionId"]), ParseToolArgs<RespondInteractionRequest>(args, toolName), authorization, ct).ConfigureAwait(false));

            case KernelMcpToolNames.TerminalOpen:
            {
                var openReq = JsonHelpers.Deserialize<OpenTerminalRequest>(args) ?? new OpenTerminalRequest();
                var term = await kernel.OpenTerminalAsync(caller.TrackId, caller.SessionId, openReq, ct, authorization)
                    .ConfigureAwait(false);
                return JsonHelpers.ToElement(term);
            }

            case KernelMcpToolNames.TerminalRead:
            {
                var observeReq = ParseTermObserveArgs(args);
                var res = await kernel.ObserveTerminalAsync(caller.TrackId, observeReq, ct).ConfigureAwait(false);
                return JsonHelpers.ToElement(res);
            }

            case KernelMcpToolNames.TerminalInput:
            {
                var termId = RequireStringArg(args, ["terminalId", "terminal_id"]);
                var kindStr = RequireStringArg(args, ["kind"]);
                if (!Enum.TryParse<TermActionKind>(kindStr, ignoreCase: true, out var kind))
                {
                    throw KernelException.InvalidArgument($"Invalid terminal action kind '{kindStr}'.");
                }

                var payload = JsonHelpers.TryGetPropertyIgnoreCase(args, ["payload"], out var p)
                    ? p.Clone()
                    : JsonHelpers.EmptyObject;
                var res = await kernel.SendTerminalInputAsync(
                    caller.TrackId,
                    new TermActionRequest(termId, kind, payload),
                    ct, authorization).ConfigureAwait(false);
                return JsonHelpers.ToElement(res);
            }

            case KernelMcpToolNames.FlowRead:
            {
                RejectUnknownArgs(args, ToolSchema(toolName));
                var (format, includeArchived) = KernelMcpReadProjections.ParseFlowReadArgs(args);
                var snapshot = await kernel.GetTrackFlowAsync(TargetTrack(), ct, authorization).ConfigureAwait(false);
                return KernelMcpReadProjections.ProjectFlow(snapshot, format, includeArchived);
            }

            case KernelMcpToolNames.FlowControl:
            {
                RejectUnknownArgs(args, ToolSchema(toolName));
                return JsonHelpers.ToElement(await kernel.ControlTrackFlowNodeAsync(caller.TrackId,
                    RequireStringArg(args, ["nodeId"]), new(RequireStringArg(args, ["action"])), authorization, ct).ConfigureAwait(false));
            }

            case KernelMcpToolNames.FlowCommit:
            {
                RejectUnknownArgs(args, ToolSchema(toolName));
                var dryRun = false;
                if (args.TryGetProperty("dryRun", out var dryEl) && dryEl.ValueKind != JsonValueKind.Null)
                {
                    if (dryEl.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                        throw KernelException.InvalidArgument("'dryRun' must be a boolean.");
                    dryRun = dryEl.GetBoolean();
                }

                var expectedFlowRev = IntegerArg(args, "expectedFlowRev", 0, long.MaxValue);
                var content = OptionalTypedStringArg(args, ["content"]);
                JsonElement? ops = args.TryGetProperty("ops", out var opsEl) ? opsEl.Clone() : null;
                var res = await kernel.CommitTrackFlowAsync(caller.TrackId, dryRun, expectedFlowRev,
                    authorization, ct, content, ops)
                    .ConfigureAwait(false);
                return JsonHelpers.ToElement(new
                {
                    res.Ok,
                    res.DryRun,
                    res.FlowRev,
                    res.Plan,
                    res.Diagnostics,
                    Flow = new { res.Flow.Rev, res.Flow.FilePath, Nodes = KernelMcpReadProjections.SlimFlowNodes(res.Flow.Nodes) }
                });
            }

            case KernelMcpToolNames.TaskCancel:
            {
                var taskKey = RequireStringArg(args, ["taskKey", "task_key", "taskId"]);
                var reason = OptionalStringArg(args, ["reason"]);
                var res = await kernel.CancelTaskAsync(caller.TrackId, caller.SessionId, taskKey, reason, ct, authorization)
                    .ConfigureAwait(false);
                return JsonHelpers.ToElement(res);
            }

            case KernelMcpToolNames.MailSend:
            {
                RejectUnknownArgs(args, ToolSchema(toolName));
                var replyToMailId = RequireStringArg(args, ["replyToMailId"]);
                var summary = RequireStringArg(args, ["summary"]);
                var body = RequireStringArg(args, ["body"]);
                var res = await kernel.SendMailAsync(caller.TrackId, caller.SessionId, null, summary, body, ct, replyToMailId, authorization)
                    .ConfigureAwait(false);
                return JsonHelpers.ToElement(res);
            }

            case KernelMcpToolNames.TrackRename:
            {
                var title = RequireStringArg(args, ["title"]);
                var res = await kernel.RenameTrackAsync(caller.TrackId, caller.SessionId, title, ct, authorization)
                    .ConfigureAwait(false);
                return JsonHelpers.ToElement(res);
            }

            case KernelMcpToolNames.TemplateList:
                return JsonHelpers.ToElement(kernel.ListTemplates().Select(m => new { id = m.Id, title = m.Title,
                    description = m.Description, inputKeys = m.InputsSchema.EnumerateObject().Select(p => p.Name).ToArray(),
                    plugins = m.DefaultPlugins, hasFlow = m.Flow.GetArrayLength() > 0, hasHeaderView = m.HasHeaderView }));

            case KernelMcpToolNames.TemplateRead:
            {
                var id = TemplateStringArg(args, "templateId");
                var format = TemplateStringArg(args, "format");
                var file = TemplateStringArg(args, "file");
                return id == "__current__"
                    ? await kernel.InspectCurrentTemplateAsync(caller.TrackId, caller.SessionId, ct, format, file).ConfigureAwait(false)
                    : kernel.InspectTemplate(id, format, file);
            }

            case KernelMcpToolNames.TemplateUpdateInputs:
            {
                var result = await kernel.UpdateTemplateInputsAsync(caller.TrackId, caller.SessionId,
                    args.GetProperty("inputs"), expectedPolicyGeneration, ct, authorization).ConfigureAwait(false);
                var response = JsonSerializer.SerializeToNode(result.Track, JsonHelpers.SerializerOptions)!.AsObject();
                response["warnings"] = JsonSerializer.SerializeToNode(result.Warnings);
                return JsonSerializer.SerializeToElement(response, JsonHelpers.SerializerOptions);
            }

            case KernelMcpToolNames.TrackSet:
            {
                var templateId = TemplateStringArg(args, "templateId");
                var source = TemplateStringArg(args, "source");
                JsonElement? inputs = JsonHelpers.TryGetPropertyIgnoreCase(args, ["inputs"], out var value) ? value.Clone() : null;
                var result = await kernel.SetTrackTemplateWithOptionsAsync(caller.TrackId, caller.SessionId,
                    templateId, source, expectedPolicyGeneration, inputs,
                    args.TryGetProperty("dryRun", out var dry) && dry.GetBoolean(),
                    args.TryGetProperty("clear", out var clear) && clear.GetBoolean(), ct,
                    args.TryGetProperty("resetData", out var reset) && reset.GetBoolean(),
                    TemplateStringArg(args, "path"),
                    args.TryGetProperty("seedReport", out var seedReport) ? seedReport.GetBoolean() : null, authorization).ConfigureAwait(false);
                var response = JsonSerializer.SerializeToNode(result.Track, JsonHelpers.SerializerOptions)!.AsObject();
                if (result.DryRun) response.Remove("workspaceSpec");
                if (result.ReportAnchor is { } anchor)
                    response["reportAnchor"] = JsonSerializer.SerializeToNode(anchor, JsonHelpers.SerializerOptions);
                if (result.ReportSections is { } sections)
                    response["reportSections"] = JsonSerializer.SerializeToNode(sections, JsonHelpers.SerializerOptions);
                response["dryRun"] = result.DryRun;
                response["warnings"] = JsonSerializer.SerializeToNode(result.Warnings);
                response["plan"] = JsonSerializer.SerializeToNode(result.Plan, JsonHelpers.SerializerOptions);
                return JsonSerializer.SerializeToElement(response, JsonHelpers.SerializerOptions);
            }

            case KernelMcpToolNames.TrackClose:
            {
                RejectUnknownArgs(args, ToolSchema(toolName));
                var target = OptionalNonBlankStringArg(args, ["trackId"]);
                var res = target is null
                    ? await kernel.CloseTrackAsync(caller.TrackId, caller.SessionId, ct, authorization).ConfigureAwait(false)
                    : await kernel.CloseChildTrackAsync(target, authorization, ct).ConfigureAwait(false);
                return JsonHelpers.ToElement(res);
            }

            case KernelMcpToolNames.TaskDone:
            {
                JsonElement? workerResult = JsonHelpers.TryGetPropertyIgnoreCase(args, ["result", "workerResult", "worker_result"], out var wr)
                    ? wr.Clone()
                    : null;
                var outcome = FlowOutcome.Ok;
                if (JsonHelpers.TryGetPropertyIgnoreCase(args, ["outcome"], out var outcomeEl) &&
                    outcomeEl.ValueKind != JsonValueKind.Null)
                {
                    if (outcomeEl.ValueKind != JsonValueKind.String ||
                        !Perga.Kernel.Flow.FlowConstants.TryParseOutcome(outcomeEl.GetString(), out outcome))
                    {
                        throw KernelException.InvalidArgument("'outcome' must be one of: ok, attention, blocked.");
                    }
                }

                var summary = OptionalTypedStringArg(args, ["summary"]);
                var res = await kernel.CompleteTaskDoneAsync(caller.TrackId, caller.SessionId, workerResult, ct, origin, outcome, summary)
                    .ConfigureAwait(false);
                return JsonHelpers.ToElement(res);
            }

            case KernelMcpToolNames.TaskFail:
            {
                var reason = RequireStringArg(args, ["reason", "error"]);
                JsonElement? workerResult = JsonHelpers.TryGetPropertyIgnoreCase(args, ["result", "workerResult", "worker_result"], out var wr)
                    ? wr.Clone()
                    : null;
                var res = await kernel.CompleteTaskFailAsync(caller.TrackId, caller.SessionId, reason, workerResult, ct, origin)
                    .ConfigureAwait(false);
                return JsonHelpers.ToElement(res);
            }

            default:
                throw KernelException.NotFound($"Unknown kernel MCP tool '{toolName}'.");
        }
    }

    private sealed record ComputeSetArgs(string? Code = null, bool Clear = false, long? ExpectedComputeRev = null);

    private sealed record ProviderListArgs(string? Provider = null, bool Refresh = false, bool IncludeUnavailable = false);

    private static T ParseToolArgs<T>(JsonElement args, string toolName)
    {
        RejectUnknownArgs(args, ToolSchema(toolName));
        try { return JsonHelpers.Deserialize<T>(args) ?? throw KernelException.InvalidArgument("Tool arguments are required."); }
        catch (JsonException error) { throw KernelException.InvalidArgument(error.Message); }
    }

    private static long? IntegerArg(JsonElement args, string name, long min, long max)
    {
        if (!args.TryGetProperty(name, out var value)) return null;
        if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt64(out var number) || number < min || number > max)
            throw KernelException.InvalidArgument($"'{name}' must be an integer between {min} and {max}.");
        return number;
    }

    private static JsonElement ToolSchema(string toolName) =>
        KernelMcpCatalog.GetAllTools().Single(tool => tool.Name == toolName).InputSchema;

    private static void RejectUnknownArgs(JsonElement args, JsonElement schema)
    {
        if (args.ValueKind != JsonValueKind.Object)
            throw KernelException.InvalidArgument("Tool arguments must be a JSON object.");
        var properties = schema.GetProperty("properties").EnumerateObject().ToArray();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var prop in args.EnumerateObject())
        {
            if (!seen.Add(prop.Name))
                throw KernelException.InvalidArgument($"Duplicate argument '{prop.Name}'.");
            var allowed = properties.FirstOrDefault(p => string.Equals(prop.Name, p.Name, StringComparison.Ordinal));
            if (allowed.Value.ValueKind == JsonValueKind.Undefined)
                throw KernelException.InvalidArgument(
                    $"Unknown argument '{prop.Name}'. Allowed arguments: {string.Join(", ", properties.Select(p => p.Name))}.");
            if (prop.Value.ValueKind != JsonValueKind.Null &&
                allowed.Value.TryGetProperty("additionalProperties", out var additional) && additional.ValueKind == JsonValueKind.False)
                RejectUnknownArgs(prop.Value, allowed.Value);
        }
    }

    private static string? OptionalTypedStringArg(JsonElement args, ReadOnlySpan<string> keys)
    {
        if (!JsonHelpers.TryGetPropertyIgnoreCase(args, keys, out var elem) || elem.ValueKind == JsonValueKind.Null)
            return null;
        if (elem.ValueKind != JsonValueKind.String)
            throw KernelException.InvalidArgument($"'{keys[0]}' must be a string.");
        return elem.GetString();
    }

    private static bool ParseIncludeClosed(JsonElement args)
    {
        if (!JsonHelpers.TryGetPropertyIgnoreCase(args, ["includeClosed"], out var value))
            return false;
        if (value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw KernelException.InvalidArgument("Argument 'includeClosed' must be a boolean.");
        return value.GetBoolean();
    }

    private static string? OptionalNonBlankStringArg(JsonElement args, ReadOnlySpan<string> keys)
    {
        if (!JsonHelpers.TryGetPropertyIgnoreCase(args, keys, out var elem))
            return null;
        if (elem.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(elem.GetString()))
            throw KernelException.InvalidArgument($"Argument '{keys[0]}' must be a non-empty string.");
        return elem.GetString();
    }

    private static TermObserveRequest ParseTermObserveArgs(JsonElement args)
    {
        var termId = RequireStringArg(args, ["terminalId", "terminal_id"]);
        var scrollOffset = JsonHelpers.TryGetPropertyIgnoreCase(args, ["scrollOffset", "scroll_offset"], out var so) &&
                           so.ValueKind == JsonValueKind.Number && so.TryGetInt32(out var soVal)
            ? soVal
            : 0;
        var waitFor = TermWaitMode.None;
        if (OptionalStringArg(args, ["waitFor", "wait_for"]) is { } wf &&
            Enum.TryParse<TermWaitMode>(wf, ignoreCase: true, out var parsedWf))
        {
            waitFor = parsedWf;
        }

        var waitMs = JsonHelpers.TryGetPropertyIgnoreCase(args, ["waitMs", "wait_ms"], out var wm) &&
                     wm.ValueKind == JsonValueKind.Number && wm.TryGetInt32(out var wmVal)
            ? wmVal
            : 0;
        var settleMs = JsonHelpers.TryGetPropertyIgnoreCase(args, ["settleMs", "settle_ms"], out var sm) &&
                       sm.ValueKind == JsonValueKind.Number && sm.TryGetInt32(out var smVal)
            ? smVal
            : 150;

        return new TermObserveRequest(termId, scrollOffset, waitFor, waitMs, settleMs);
    }

    private static string? TemplateStringArg(JsonElement args, string key)
    {
        if (!JsonHelpers.TryGetPropertyIgnoreCase(args, [key], out var value))
            return null;
        if (value.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(value.GetString()))
            throw KernelException.InvalidArgument($"'{key}' must be a non-empty string.");
        return value.GetString();
    }

    private static string RequireStringArg(JsonElement obj, ReadOnlySpan<string> keys)
    {
        var val = OptionalStringArg(obj, keys);
        if (string.IsNullOrEmpty(val))
        {
            throw KernelException.InvalidArgument($"Required argument '{keys[0]}' was missing or empty.");
        }

        return val;
    }

    private static string? OptionalStringArg(JsonElement obj, ReadOnlySpan<string> keys)
    {
        if (JsonHelpers.TryGetPropertyIgnoreCase(obj, keys, out var elem) && elem.ValueKind == JsonValueKind.String)
        {
            return elem.GetString();
        }

        return null;
    }
}

using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.Kernel.Tests.Fakes;
using Perga.ReportDoc;

namespace Perga.Kernel.Tests;

public sealed class KernelMcpReportTests
{
    private static Task<JsonElement> Call(KernelTestContext ctx, McpSessionPrincipal caller, string tool, object args) =>
        KernelMcpDispatcher.ExecuteGuardedAsync(ctx.Kernel, caller, tool, TestJson.FromObject(args));

    private static McpSessionPrincipal ReadCaller(TrackAggregateSnapshot snapshot) =>
        new("token", snapshot.Track.Id, snapshot.Track.LeadSessionId!, true, null, null, []);

    [Fact]
    public void ToolSchemas_ExplicitlyDescribeNestedContracts()
    {
        var tools = KernelMcpCatalog.GetAllTools().ToDictionary(t => t.Name, StringComparer.Ordinal);

        var commitTool = tools[KernelMcpToolNames.ReportCommit];
        Assert.Equal(["ops"], commitTool.InputSchema.GetProperty("required").EnumerateArray().Select(key => key.GetString()));
        var commitProps = commitTool.InputSchema.GetProperty("properties");
        var anchor = commitProps.GetProperty("anchor");
        Assert.Equal("ReadAnchor from report_read or report_commit. Compact receipts keep whole-document scope only when the caller anchor was current.",
            anchor.GetProperty("description").GetString());
        var anchorProps = anchor.GetProperty("properties");
        Assert.True(anchorProps.TryGetProperty("docRev", out _));
        Assert.True(anchorProps.TryGetProperty("knownBlockRevs", out _));
        Assert.True(anchorProps.TryGetProperty("wholeDocumentRead", out _));
        var opSchemas = commitProps.GetProperty("ops").GetProperty("items").GetProperty("oneOf")
            .EnumerateArray().ToDictionary(DeclaredOpName, StringComparer.Ordinal);
        Assert.Equal(["replace_section", "edit_block", "upsert", "delete", "move"], opSchemas.Keys);
        var section = opSchemas["replace_section"];
        Assert.Equal(["op", "sectionH1"], RequiredFields(section));
        var sectionDescription = section.GetProperty("description").GetString();
        Assert.Contains("Provide markdown, newSectionH1, or both.", sectionDescription, StringComparison.Ordinal);
        Assert.Contains("Use at most one of beforeBlockId and afterBlockId.", sectionDescription, StringComparison.Ordinal);
        foreach (var field in new[] { "markdown", "newSectionH1", "beforeBlockId", "afterBlockId" })
            Assert.Equal("string", section.GetProperty("properties").GetProperty(field).GetProperty("type").GetString());
        Assert.Equal("New section body. Omit with newSectionH1 to rename while keeping blocks; pass blank markdown alone to delete an existing section.",
            section.GetProperty("properties").GetProperty("markdown").GetProperty("description").GetString());
        var edit = opSchemas["edit_block"];
        Assert.Equal(["op", "target", "replacement"], RequiredFields(edit));
        var editProps = edit.GetProperty("properties");
        Assert.Equal(1, editProps.GetProperty("target").GetProperty("minLength").GetInt32());
        Assert.Equal("string", editProps.GetProperty("replacement").GetProperty("type").GetString());
        Assert.False(editProps.GetProperty("replacement").TryGetProperty("minLength", out _));
        var upsert = opSchemas["upsert"];
        Assert.Equal(["op"], RequiredFields(upsert));
        Assert.Equal("string", upsert.GetProperty("properties").GetProperty("sectionH1").GetProperty("type").GetString());
        Assert.Equal("Omit to append on insert (or when moving to another existing section) and keep position on in-section updates.",
            upsert.GetProperty("properties").GetProperty("position").GetProperty("description").GetString());
        var includeDocument = commitProps.GetProperty("includeDocument");
        Assert.Equal("boolean", includeDocument.GetProperty("type").GetString());
        Assert.Equal("Defaults to false (compact receipt with docRev, summary, anchor, changes, diagnostics). Set true to include renderedMarkdown, blocks, and a whole-document anchor.",
            includeDocument.GetProperty("description").GetString());

        var readSchema = tools[KernelMcpToolNames.ReportRead].InputSchema;
        Assert.False(readSchema.GetProperty("additionalProperties").GetBoolean());
        var readProps = readSchema.GetProperty("properties");
        Assert.Equal("string", readProps.GetProperty("trackId").GetProperty("type").GetString());
        Assert.Equal(1, readProps.GetProperty("trackId").GetProperty("minLength").GetInt32());
        var readFormats = readProps.GetProperty("format").GetProperty("enum").EnumerateArray().Select(e => e.GetString()!).ToArray();
        Assert.Equal(["full", "blocks", "markdown", "outline"], readFormats);
        Assert.True(readProps.TryGetProperty("sectionH1", out _));
        Assert.True(readProps.TryGetProperty("blockIds", out _));
        Assert.True(readProps.TryGetProperty("includeContract", out _));

        var askItemProps = tools[KernelMcpToolNames.UserAsk].InputSchema
            .GetProperty("properties").GetProperty("questions")
            .GetProperty("items").GetProperty("properties");
        Assert.True(askItemProps.TryGetProperty("question", out _));
        Assert.True(askItemProps.TryGetProperty("options", out _));
        Assert.False(askItemProps.TryGetProperty("isMultiSelect", out _));

        var waitModes = tools[KernelMcpToolNames.TerminalRead].InputSchema
            .GetProperty("properties").GetProperty("waitFor").GetProperty("enum")
            .EnumerateArray().Select(e => e.GetString()!).ToArray();
        Assert.Equal(["none", "elapsed", "change", "text"], waitModes);

        var inputKinds = tools[KernelMcpToolNames.TerminalInput].InputSchema
            .GetProperty("properties").GetProperty("kind").GetProperty("enum")
            .EnumerateArray().Select(e => e.GetString()!).ToArray();
        Assert.Equal(["text", "keys", "paste", "submit"], inputKinds);
    }

    [Fact]
    public void ReportCommitDescription_DocumentsAnchorAndOperationFields()
    {
        var tool = Assert.Single(KernelMcpCatalog.GetAllTools(), tool => tool.Name == KernelMcpToolNames.ReportCommit);

        Assert.Contains("Cheatsheet:", tool.Description, StringComparison.Ordinal);
        Assert.Contains("anchor is optional.", tool.Description, StringComparison.Ordinal);
        Assert.Contains("""{ op: "replace_section", sectionH1, markdown?, newSectionH1?, beforeBlockId?, afterBlockId? }""", tool.Description, StringComparison.Ordinal);
        Assert.Contains("Omit markdown with newSectionH1 to rename while keeping blocks; pass blank markdown alone to delete. Use at most one placement ID outside the section.",
            tool.Description, StringComparison.Ordinal);
        Assert.Contains("""{ op: "edit_block", id?, target, replacement }""", tool.Description, StringComparison.Ordinal);
        Assert.Contains("""{ op: "upsert", id?, blockKind?: "prose"|"widget", markdown?, payload?, position?, sectionH1? }""", tool.Description, StringComparison.Ordinal);
        Assert.Contains("Omit position to append on insert or section move, or keep position on in-section update; omit blockKind, markdown and payload on update to preserve them.",
            tool.Description, StringComparison.Ordinal);
        Assert.Contains("""{ op: "delete", id }""", tool.Description, StringComparison.Ordinal);
        Assert.Contains("""{ op: "move", id, toIndex }""", tool.Description, StringComparison.Ordinal);
        Assert.Contains("summary, commitMessage, includeDocument", tool.Description, StringComparison.Ordinal);
        Assert.Contains("[Spec](docs/spec.md#L12-L20)", tool.Description, StringComparison.Ordinal);
        Assert.Contains("[README](README.md)", tool.Description, StringComparison.Ordinal);
        Assert.Contains("Track working directory", tool.Description, StringComparison.Ordinal);
        var inlineHint = Assert.Single(tool.Description.Split('\n'),
            line => line.StartsWith("- Inline editorial widgets", StringComparison.Ordinal));
        Assert.Contains("""upsert(blockKind:"widget", payload:{use,data})""", inlineHint, StringComparison.Ordinal);
        Assert.Contains("builtin:metrics ({items:[{label,value,", inlineHint, StringComparison.Ordinal);
        Assert.Contains("builtin:scale ({current?,points:[{value,", inlineHint, StringComparison.Ordinal);
        Assert.Contains("builtin:sankey ({nodes:[{id,label}],links:[{source,target,value}]})", inlineHint, StringComparison.Ordinal);
        Assert.Contains("builtin:table ({columns,rows}), builtin:list ({items})", inlineHint, StringComparison.Ordinal);
        Assert.Contains("report_read(includeContract:true)", inlineHint, StringComparison.Ordinal);
    }

    [Fact]
    public async Task InlineEditorialWidgetsAreAuthorableByDefaultAndInvalidCommitsLeaveReportIntact()
    {
        await using var ctx = new KernelTestContext();
        var (area, track) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(track.Track.LeadSessionId!);
        var peer = await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id));
        var local = await Read(new { includeContract = true });
        var remote = await Read(new { trackId = peer.Track.Id, includeContract = true });
        var contract = local.GetProperty("blockContract");
        Assert.Equal(contract.GetRawText(), remote.GetProperty("blockContract").GetRawText());
        var builtins = contract.GetProperty("kinds").GetProperty("widget").GetProperty("builtins");
        var metrics = builtins.GetProperty("builtin:metrics");
        var scale = builtins.GetProperty("builtin:scale");
        var sankey = builtins.GetProperty("builtin:sankey");
        Assert.Equal("val:incomeFlow", sankey.GetProperty("bindingExample").GetProperty("from").GetString());
        var table = builtins.GetProperty("builtin:table");
        Assert.Contains("meter", table.GetProperty("notes").GetString(), StringComparison.Ordinal);
        Assert.Contains("[label](perga://val/<path>?fmt=...&sign=...&tone=...)",
            contract.GetProperty("kinds").GetProperty("prose").GetProperty("notes").GetString(), StringComparison.Ordinal);

        const string inlineList = """{"use":"builtin:list","data":{"items":[]}}""";
        const string invalidScale = """{"use":"builtin:scale","data":{"points":[{"value":0},{"value":1,"emphasis":"yes"}]}}""";
        var rejected = await Assert.ThrowsAsync<KernelException>(() => Commit(invalidScale));
        Assert.Equal(KernelErrorCode.InvalidArgument, rejected.Code);
        Assert.Equal(0, (await Read(new { })).GetProperty("docRev").GetInt32());

        var commit = await Commit(metrics.GetProperty("example").GetRawText(), scale.GetProperty("example").GetRawText(),
            sankey.GetProperty("example").GetRawText(), table.GetProperty("bindingExample").GetRawText(), inlineList);
        Assert.Equal(1, commit.GetProperty("docRev").GetInt32());
        var bindingWarnings = commit.GetProperty("diagnostics");
        Assert.Equal(2, bindingWarnings.GetArrayLength());
        Assert.All(bindingWarnings.EnumerateArray(), warning =>
            Assert.Equal("unresolved_live_value", warning.GetProperty("code").GetString()));
        await Assert.ThrowsAsync<KernelException>(() => Commit(invalidScale));

        var cell = string.Concat(Enumerable.Repeat("😀", 1500));
        var oversizedTable = JsonSerializer.Serialize(new
        {
            use = "builtin:table",
            data = new
            {
                columns = new[] { new { key = "x", label = "X" } },
                rows = new[] { new { x = cell }, new { x = cell } }
            }
        });
        var budgetError = await Assert.ThrowsAsync<KernelException>(() => Commit(oversizedTable));
        Assert.Equal(KernelErrorCode.InvalidArgument, budgetError.Code);
        Assert.Contains("32768 UTF-8 bytes", budgetError.Message, StringComparison.Ordinal);

        var persisted = await Read(new { format = "blocks" });
        Assert.Equal(1, persisted.GetProperty("docRev").GetInt32());
        Assert.Equal(5, persisted.GetProperty("blocks").EnumerateArray().Count(block =>
            block.GetProperty("kind").GetString() == "widget"));
        Assert.True(JsonElement.DeepEquals(bindingWarnings, persisted.GetProperty("diagnostics")));

        Task<JsonElement> Read(object args) => Call(ctx, caller, KernelMcpToolNames.ReportRead, args);
        Task<JsonElement> Commit(params string[] payloads) => Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            ops = new[] { new { op = "replace_section", sectionH1 = "Editorial", markdown = string.Join("\n\n",
                payloads.Select(payload => $"```perga-block widget\n{payload}\n```")) } }
        });
    }

    private static string DeclaredOpName(JsonElement schema)
    {
        var op = schema.GetProperty("properties").GetProperty("op");
        return (op.TryGetProperty("const", out var name) ? name : op.GetProperty("enum")[0]).GetString()!;
    }

    private static IEnumerable<string?> RequiredFields(JsonElement schema) =>
        schema.GetProperty("required").EnumerateArray().Select(field => field.GetString());

    [Fact]
    public async Task ReportCommit_AcceptsInitialAnchorWithoutReadAndRejectsStaleReplacement()
    {
        await using var ctx = new KernelTestContext(reportEngine: new ReportDocEngine());
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(snap.Track.LeadSessionId!);
        var anchor = TestJson.Parse("""{"docRev":0,"knownBlockRevs":{},"wholeDocumentRead":true}""");

        var commit = await Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor,
            ops = new[] { new { op = "replace_section", sectionH1 = "Overview", markdown = "Initial plan." } }
        });
        Assert.Equal(1, commit.GetProperty("docRev").GetInt32());

        var conflict = await Assert.ThrowsAsync<ReportConflictException>(() => Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor,
            ops = new[] { new { op = "replace_section", sectionH1 = "Overview", markdown = "Stale plan." } }
        }));
        Assert.Equal("stale_doc_rev", conflict.Code);
        var report = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { });
        Assert.Equal(1, report.GetProperty("docRev").GetInt32());
        Assert.Contains("Initial plan.", report.GetProperty("renderedMarkdown").GetString(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task ReportCommit_ReturnsCompactReceiptByDefault_AndFullDocumentWhenRequested()
    {
        await using var ctx = new KernelTestContext();
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(snap.Track.LeadSessionId!);

        var initial = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { });
        var anchor0 = initial.GetProperty("anchor");

        var compact = await Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = anchor0,
            summary = "Compact test",
            ops = new object[]
            {
                new { op = "replace_section", sectionH1 = "Overview", markdown = "Updated overview prose." }
            }
        });

        Assert.Equal(1, compact.GetProperty("docRev").GetInt32());
        Assert.Equal("Compact test", compact.GetProperty("summary").GetString());
        Assert.True(compact.TryGetProperty("anchor", out var anchor1));
        Assert.True(compact.TryGetProperty("changes", out var changes));
        Assert.True(changes.GetArrayLength() >= 1);
        Assert.False(compact.TryGetProperty("tasks", out _));
        Assert.True(compact.TryGetProperty("diagnostics", out _));
        Assert.False(compact.TryGetProperty("renderedMarkdown", out _));
        Assert.False(compact.TryGetProperty("blocks", out _));
        Assert.True(anchor1.GetProperty("wholeDocumentRead").GetBoolean());
        Assert.Single(anchor1.GetProperty("knownBlockRevs").EnumerateObject());

        var outline = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { format = "outline" });
        var fromOutline = await Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = outline.GetProperty("anchor"),
            ops = new[] { new { op = "upsert", id = "details", sectionH1 = "Details", markdown = "Detailed section." } }
        });
        var outlineReceiptAnchor = fromOutline.GetProperty("anchor");
        Assert.False(outlineReceiptAnchor.GetProperty("wholeDocumentRead").GetBoolean());
        var knownFromOutline = Assert.Single(outlineReceiptAnchor.GetProperty("knownBlockRevs").EnumerateObject());
        Assert.Equal("details", knownFromOutline.Name);
        Assert.Equal(1, knownFromOutline.Value.GetInt32());

        var withDoc = await Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = outlineReceiptAnchor,
            includeDocument = true,
            ops = new[] { new { op = "edit_block", id = "details", target = "Detailed section.", replacement = "Revised details." } }
        });

        Assert.Equal(3, withDoc.GetProperty("docRev").GetInt32());
        Assert.Contains("Revised details.", withDoc.GetProperty("renderedMarkdown").GetString());
        Assert.Equal(2, withDoc.GetProperty("blocks").GetArrayLength());
        Assert.False(withDoc.TryGetProperty("tasks", out _));
        var fullAnchor = withDoc.GetProperty("anchor");
        Assert.True(fullAnchor.GetProperty("wholeDocumentRead").GetBoolean());
        Assert.Equal(2, fullAnchor.GetProperty("knownBlockRevs").EnumerateObject().Count());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task CompactReportCommitPreservesObservedRevisionsForScopedAndStaleWholeAnchors(bool wholeDocumentRead)
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var initial = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { });
        var seeded = await Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = initial.GetProperty("anchor"),
            ops = new[]
            {
                new { op = "upsert", id = "edited", sectionH1 = "Overview", markdown = "Edit me." },
                new { op = "upsert", id = "changed", sectionH1 = "Overview", markdown = "Original text." },
                new { op = "upsert", id = "removed", sectionH1 = "Overview", markdown = "Remove this concurrently." },
                new { op = "upsert", id = "deleted", sectionH1 = "Removal", markdown = "Delete this in the next commit." }
            }
        });
        var anchor = seeded.GetProperty("anchor");
        if (!wholeDocumentRead)
        {
            var scoped = await Call(ctx, caller, KernelMcpToolNames.ReportRead,
                new { blockIds = new[] { "edited", "changed", "removed", "deleted" }, format = "blocks" });
            anchor = scoped.GetProperty("anchor");
        }
        Assert.Equal(wholeDocumentRead, anchor.GetProperty("wholeDocumentRead").GetBoolean());

        await Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = seeded.GetProperty("anchor"),
            ops = new object[]
            {
                new { op = "edit_block", id = "changed", target = "Original", replacement = "Concurrent" },
                new { op = "delete", id = "removed" },
                new { op = "upsert", id = "unread", sectionH1 = "Overview", markdown = "Unseen addition." }
            }
        });
        var compact = await Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor,
            includeDocument = false,
            ops = new object[]
            {
                new { op = "edit_block", id = "edited", target = "Edit me.", replacement = "Edited." },
                new { op = "replace_section", sectionH1 = "Removal", markdown = "" },
                new { op = "upsert", id = "added", sectionH1 = "Overview", markdown = "My addition." }
            }
        });
        var receiptAnchor = compact.GetProperty("anchor");
        Assert.Equal(3, receiptAnchor.GetProperty("docRev").GetInt32());
        Assert.False(receiptAnchor.GetProperty("wholeDocumentRead").GetBoolean());
        var knownRevs = receiptAnchor.GetProperty("knownBlockRevs");
        Assert.Equal(3, knownRevs.EnumerateObject().Count());
        Assert.Equal(2, knownRevs.GetProperty("edited").GetInt32());
        Assert.Equal(1, knownRevs.GetProperty("changed").GetInt32());
        Assert.Equal(1, knownRevs.GetProperty("added").GetInt32());

        foreach (var (id, code) in new[] { ("unread", "unread_block"), ("changed", "stale_block_rev") })
        {
            var conflict = await Assert.ThrowsAsync<ReportConflictException>(() =>
                Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
                {
                    anchor = receiptAnchor,
                    ops = new[] { new { op = "delete", id } }
                }));
            Assert.Equal(code, conflict.Code);
        }
    }

    [Fact]
    public async Task SessionListAndReadOmitPromptsAndBoundTurnErrors()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);
        var human = new InteropPrincipal.Human();
        var systemPrompt = new string('s', 2_000);
        var (created, _) = await ctx.Kernel.CreateSessionAsync(snapshot.Track.Id, new(SystemPrompt: systemPrompt),
            "session-list-receipt", human, default);
        var session = created.Session;
        var prompt = new string('p', 8_000);
        var error = new string('e', 1_000);
        var turn = new SessionTurnDto("failed-turn", session.Id, 1, session.Epoch, "user",
            TestJson.FromObject(new { prompt }), "failed", null, error, 1, 2);
        await ctx.Store.RecordTurnAndItemsAsync(turn, [], null, default);

        var receipt = await Call(ctx, caller, KernelMcpToolNames.SessionList, new { });
        var summary = Assert.Single(receipt.EnumerateArray(),
            entry => entry.GetProperty("session").GetProperty("id").GetString() == session.Id);
        Assert.False(summary.GetProperty("session").TryGetProperty("systemPrompt", out _));
        var page = await Call(ctx, caller, KernelMcpToolNames.SessionRead, new { sessionId = session.Id });
        Assert.False(page.GetProperty("session").TryGetProperty("systemPrompt", out _));
        foreach (var projected in new[]
        {
            summary.GetProperty("lastTurn"),
            page.GetProperty("lastTurn"),
            Assert.Single(page.GetProperty("turns").EnumerateArray())
        })
        {
            Assert.Equal(turn.Id, projected.GetProperty("id").GetString());
            Assert.Empty(projected.GetProperty("input").EnumerateObject());
            Assert.Equal(error[..397] + "...", projected.GetProperty("errorText").GetString());
        }

        var full = Assert.Single(await ctx.Kernel.ListSessionsAsync(snapshot.Track.Id, new(), human, default),
            entry => entry.Session.Id == session.Id);
        Assert.Equal(systemPrompt, full.Session.SystemPrompt);
        Assert.Equal(prompt, full.LastTurn!.Input.GetProperty("prompt").GetString());
        Assert.Equal(error, full.LastTurn.ErrorText);
    }

    [Fact]
    public async Task ReportReadShowsActiveTasksAndCommitOmitsTasks()
    {
        await using var ctx = new KernelTestContext();
        var (_, snapshot) = await ctx.CreateDefaultTrackAsync();
        var trackId = snapshot.Track.Id;
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(trackId);
        var active = new TaskDto("active-task", trackId, "active", "active", 1, "agent", null,
            AccessMode.ReadOnly, false, [], "Active work", null, null, null, TaskRunStatus.Pending, null,
            SemanticVerdict.None, null, 1, 1);
        var archived = active with
        {
            Id = "archived-task", BlockId = "archived", TaskKey = "archived",
            Status = TaskRunStatus.Done, ArchivedAtMs = 2
        };
        await ctx.Store.UpsertTaskAsync(active, null, default);
        await ctx.Store.UpsertTaskAsync(archived, null, default);
        var caller = await ctx.OpenMcpCallerAsync(snapshot.Track.LeadSessionId!);

        var read = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { });
        var receipt = await Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = read.GetProperty("anchor"),
            ops = new[] { new { op = "replace_section", sectionH1 = "Overview", markdown = "Progress." } }
        });
        var task = Assert.Single(read.GetProperty("tasks").EnumerateArray());
        Assert.Equal(active.Id, task.GetProperty("id").GetString());
        Assert.False(receipt.TryGetProperty("tasks", out _));
        var tasks = await Call(ctx, caller, KernelMcpToolNames.TaskList, new { });
        Assert.Equal(active.Id, Assert.Single(tasks.EnumerateArray()).GetProperty("id").GetString());
        var all = await Call(ctx, caller, KernelMcpToolNames.TaskList, new { includeArchived = true });
        Assert.Equal(2, all.GetArrayLength());
        var history = Assert.Single(all.EnumerateArray(), task => task.GetProperty("id").GetString() == archived.Id);
        Assert.Equal(archived.ArchivedAtMs, history.GetProperty("archivedAtMs").GetInt64());
    }

    [Fact]
    public async Task ReportRead_SupportsFormats_ScopedAnchors_AndOnDemandContract()
    {
        await using var ctx = new KernelTestContext();
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(snap.Track.LeadSessionId!);

        var r0 = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { });
        var c1 = await Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = r0.GetProperty("anchor"),
            ops = new object[]
            {
                new { op = "replace_section", sectionH1 = "Overview", markdown = "Overview body." },
                new { op = "replace_section", sectionH1 = "Metrics", markdown = "Metrics body." }
            }
        });
        Assert.Equal(1, c1.GetProperty("docRev").GetInt32());

        // format=blocks omits renderedMarkdown
        var blocksOnly = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { format = "blocks" });
        Assert.False(blocksOnly.TryGetProperty("renderedMarkdown", out _));
        Assert.True(blocksOnly.GetProperty("blocks").GetArrayLength() >= 2);

        // format=markdown omits blocks
        var markdownOnly = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { format = "markdown" });
        Assert.True(markdownOnly.TryGetProperty("renderedMarkdown", out _));
        Assert.False(markdownOnly.TryGetProperty("blocks", out _));

        // format=outline returns sections and outlineBlocks without full prose, and a non-authorizing anchor
        var outline = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { format = "outline" });
        Assert.False(outline.TryGetProperty("renderedMarkdown", out _));
        Assert.False(outline.TryGetProperty("blocks", out _));
        var sections = outline.GetProperty("sections").EnumerateArray().Select(s => s.GetString()!).ToArray();
        Assert.Equal(["Overview", "Metrics"], sections);
        Assert.Equal(2, outline.GetProperty("outlineBlocks").GetArrayLength());
        Assert.False(outline.GetProperty("anchor").GetProperty("wholeDocumentRead").GetBoolean());
        Assert.Empty(outline.GetProperty("anchor").GetProperty("knownBlockRevs").EnumerateObject());

        // sectionH1 scoping returns a partial ReadAnchor that allows editing the read section but rejects blind edits elsewhere
        var scoped = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new
        {
            sectionH1 = "Metrics",
            format = "blocks",
            includeContract = true
        });
        var scopedBlocks = scoped.GetProperty("blocks");
        var metricsBlock = Assert.Single(scopedBlocks.EnumerateArray());
        var metricsBlockId = metricsBlock.GetProperty("id").GetString()!;
        Assert.Equal("Metrics", metricsBlock.GetProperty("sectionH1").GetString());

        var scopedAnchor = scoped.GetProperty("anchor");
        Assert.False(scopedAnchor.GetProperty("wholeDocumentRead").GetBoolean());
        Assert.Single(scopedAnchor.GetProperty("knownBlockRevs").EnumerateObject());

        var contract = scoped.GetProperty("blockContract");
        var examples = contract.GetProperty("ops").EnumerateObject()
            .ToDictionary(entry => entry.Value.GetProperty("op").GetString()!, entry => entry.Value, StringComparer.Ordinal);
        var commitTool = Assert.Single(KernelMcpCatalog.GetAllTools(), tool => tool.Name == KernelMcpToolNames.ReportCommit);
        var opSchemas = commitTool.InputSchema.GetProperty("properties").GetProperty("ops")
            .GetProperty("items").GetProperty("oneOf").EnumerateArray().ToArray();
        Assert.Equal(opSchemas.Select(DeclaredOpName), examples.Keys);
        foreach (var schema in opSchemas)
        {
            var name = DeclaredOpName(schema);
            var example = examples[name];
            Assert.Contains($"op: \"{name}\"", commitTool.Description, StringComparison.Ordinal);
            Assert.All(RequiredFields(schema), field => Assert.True(example.TryGetProperty(field!, out _)));
            Assert.All(example.EnumerateObject(), field => Assert.True(schema.GetProperty("properties").TryGetProperty(field.Name, out _)));
        }
        Assert.Equal("", examples["edit_block"].GetProperty("replacement").GetString());
        Assert.True(examples["replace_section"].TryGetProperty("newSectionH1", out _));
        Assert.True(examples["replace_section"].TryGetProperty("beforeBlockId", out _));
        Assert.True(examples["upsert"].TryGetProperty("sectionH1", out _));
        Assert.Equal(["prose", "widget"], contract.GetProperty("kinds").EnumerateObject().Select(property => property.Name));
        var widget = contract.GetProperty("kinds").GetProperty("widget");
        var builtins = widget.GetProperty("builtins");
        Assert.Equal(["builtin:flow", "builtin:metrics", "builtin:scale", "builtin:sankey", "builtin:table", "builtin:list"],
            builtins.EnumerateObject().Select(property => property.Name));
        var table = builtins.GetProperty("builtin:table").GetProperty("dataShape");
        Assert.Equal("cost", Assert.Single(table.GetProperty("columns").EnumerateArray()).GetProperty("key").GetString());
        Assert.Equal("$24", Assert.Single(table.GetProperty("rows").EnumerateArray()).GetProperty("cost").GetProperty("text").GetString());
        var iframe = widget.GetProperty("iframePostMessage");
        var theme = iframe.GetProperty("hostToWidget")[0].GetProperty("tokens");
        var cssTokens = iframe.GetProperty("cssThemeTokens");
        Assert.All(theme.EnumerateObject(), token => Assert.True(cssTokens.TryGetProperty(token.Name, out _)));
        Assert.Equal("--paper", cssTokens.GetProperty("paper").GetString());


        // format=markdown + sectionH1 with '# ' prefix renders only the scoped section
        var scopedMd = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new
        {
            sectionH1 = "# Metrics",
            format = "markdown"
        });
        Assert.Contains("Metrics body.", scopedMd.GetProperty("renderedMarkdown").GetString());
        Assert.DoesNotContain("Overview body.", scopedMd.GetProperty("renderedMarkdown").GetString());

        // Blind edit on unread section must be rejected by ReportConflictException
        await Assert.ThrowsAsync<ReportConflictException>(() => Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = scopedAnchor,
            ops = new object[]
            {
                new { op = "replace_section", sectionH1 = "Overview", markdown = "Blind overwrite" }
            }
        }));

        // Scoped edit on the read block succeeds
        var scopedCommit = await Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = scopedAnchor,
            ops = new object[]
            {
                new { op = "upsert", id = metricsBlockId, blockKind = "prose", markdown = "Metrics updated safely." }
            }
        });
        Assert.Equal(2, scopedCommit.GetProperty("docRev").GetInt32());

        // blockIds filtering returns only the requested block
        var byIds = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new
        {
            blockIds = new[] { metricsBlockId },
            format = "blocks"
        });
        var singleById = Assert.Single(byIds.GetProperty("blocks").EnumerateArray());
        Assert.Equal(metricsBlockId, singleById.GetProperty("id").GetString());
        Assert.Equal("Metrics updated safely.", singleById.GetProperty("markdown").GetString());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ReportRead_CurrentTrackIdPreservesTheSameResponseAsAnImplicitRead(bool widget)
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        ctx.Kernel.Templates.RegisterTemplate("""
            export default defineTemplate({
              id: 'same-track-views', title: 'Same Track views',
              compute: () => ({ overview: { items: [{ id: 'local', title: 'Local data' }] } })
            });
            """);
        var (_, snap) = await ctx.CreateDefaultTrackAsync(templateId: widget ? "same-track-views" : null);
        var caller = await ctx.OpenMcpCallerAsync(snap.Track.LeadSessionId!);
        var local = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { });
        const string widgetMarkdown = """
            ```perga-block widget
            {"use":"builtin:list","from":"val:overview"}
            ```
            """;
        await Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = local.GetProperty("anchor"),
            ops = new[]
            {
                new { op = "replace_section", sectionH1 = "Overview", markdown = "Local overview." },
                new { op = "replace_section", sectionH1 = "Details", markdown = widget ? widgetMarkdown : "Local details." }
            }
        });
        var populated = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { });
        Assert.Equal(widget, populated.TryGetProperty("computed", out _));
        var blockId = populated.GetProperty("blocks")[0].GetProperty("id").GetString();

        foreach (var options in new object[]
        {
            new { }, new { format = "outline" }, new { format = "blocks", includeContract = true },
            new { sectionH1 = "Details" }, new { blockIds = new[] { blockId } }
        })
        {
            var args = TestJson.FromObject(options).EnumerateObject().ToDictionary(p => p.Name, p => p.Value);
            var implicitRead = await Call(ctx, caller, KernelMcpToolNames.ReportRead, args);
            args["trackId"] = TestJson.FromObject(caller.TrackId);
            var explicitRead = await Call(ctx, caller, KernelMcpToolNames.ReportRead, args);
            Assert.Equal(implicitRead.GetRawText(), explicitRead.GetRawText());
            Assert.True(explicitRead.TryGetProperty("anchor", out _));
            Assert.True(explicitRead.TryGetProperty("tasks", out _));
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ReportRead_CrossTrackProjectsAnOpenOrClosedProseSnapshotWithoutActivatingIt(bool closed)
    {
        await using var ctx = new KernelTestContext();
        var (area, source) = await ctx.CreateDefaultTrackAsync();
        var target = await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "Peer"));
        var targetCaller = await ctx.OpenMcpCallerAsync(target.Track.LeadSessionId!);
        var local = await Call(ctx, targetCaller, KernelMcpToolNames.ReportRead, new { });
        var commit = await Call(ctx, targetCaller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = local.GetProperty("anchor"),
            ops = new[]
            {
                new { op = "replace_section", sectionH1 = "Overview", markdown = "Overview text." },
                new { op = "replace_section", sectionH1 = "Metrics", markdown = "Metrics text." }
            },
            summary = "Peer report",
            includeDocument = true
        });
        var trackId = target.Track.Id;
        var metricsId = commit.GetProperty("blocks")[1].GetProperty("id").GetString();
        if (closed)
            await ctx.Kernel.CloseTrackAsync(trackId, target.Track.LeadSessionId!);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId);
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(trackId);
        Assert.False(ctx.Kernel.Actors.IsTrackActiveInMemory(trackId));

        Task<JsonElement> Read(object arguments) => Call(ctx, ReadCaller(source), KernelMcpToolNames.ReportRead, arguments);

        var full = await Read(new { trackId });
        Assert.Equal(commit.GetProperty("docRev").GetInt32(), full.GetProperty("docRev").GetInt32());
        Assert.Equal("Peer report", full.GetProperty("summary").GetString());
        Assert.Equal(2, full.GetProperty("blocks").GetArrayLength());
        Assert.Contains("Overview text.", full.GetProperty("renderedMarkdown").GetString());

        var scoped = await Read(new { trackId, format = "blocks", sectionH1 = "# Metrics", includeContract = true });
        Assert.Equal(metricsId, Assert.Single(scoped.GetProperty("blocks").EnumerateArray()).GetProperty("id").GetString());
        Assert.True(scoped.GetProperty("blockContract").TryGetProperty("kinds", out _));
        Assert.False(scoped.TryGetProperty("renderedMarkdown", out _));

        var markdown = await Read(new { trackId, format = "markdown", blockIds = new[] { metricsId } });
        Assert.Contains("Metrics text.", markdown.GetProperty("renderedMarkdown").GetString());
        Assert.DoesNotContain("Overview text.", markdown.GetProperty("renderedMarkdown").GetString());
        Assert.False(markdown.TryGetProperty("blocks", out _));

        var outline = await Read(new { trackId, format = "outline" });
        Assert.Equal(["Overview", "Metrics"], outline.GetProperty("sections").EnumerateArray().Select(s => s.GetString()));
        Assert.Equal(2, outline.GetProperty("outlineBlocks").GetArrayLength());
        Assert.False(outline.TryGetProperty("renderedMarkdown", out _));
        Assert.False(outline.TryGetProperty("blocks", out _));

        foreach (var response in new[] { full, scoped, markdown, outline })
        {
            Assert.Equal(trackId, response.GetProperty("trackId").GetString());
            Assert.True(response.GetProperty("readOnly").GetBoolean());
            Assert.False(response.TryGetProperty("anchor", out _));
            Assert.False(response.TryGetProperty("tasks", out _));
            Assert.False(response.TryGetProperty("computed", out _));
        }
        Assert.False(ctx.Kernel.Actors.IsTrackActiveInMemory(trackId));
    }

    [Fact]
    public async Task ReportRead_ExposesOnlyBindingsInTheSelectedCrossTrackBlocks()
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        var (area, caller) = await ctx.CreateDefaultTrackAsync();
        ctx.Kernel.Templates.RegisterTemplate("""
            export default defineTemplate({
              id: 'cross-values', title: 'Cross-track values',
              data: { initial: { detail: { title: 'Visible from another Track', secret: 'hidden' } } },
              compute: (data, kernel) => ({
                overview: { items: [{ id: 'overview', title: data.detail.title }] },
                track: kernel.trackId,
                portfolio: { rows: [{ symbol: "one" }], total: 20, secret: "hidden" },
                shared: { template: true }
              })
            });
            """);
        var target = await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, TemplateId: "cross-values"));
        var trackId = target.Track.Id;
        await ctx.Kernel.PatchTrackDataAsync(caller.Track.Id,
            TestJson.Parse("""{"label":"Mounted label","secret":"hidden"}"""), "test");
        await ctx.Kernel.SetTrackMountsAsync(trackId, [new("market", caller.Track.Id)], new InteropPrincipal.Human());
        var targetCaller = await ctx.OpenMcpCallerAsync(target.Track.LeadSessionId!);
        var local = await Call(ctx, targetCaller, KernelMcpToolNames.ReportRead, new { });
        await Call(ctx, targetCaller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = local.GetProperty("anchor"),
            ops = new[]
            {
                new { op = "replace_section", sectionH1 = "Prose", markdown = """
                    [Title](perga://data/detail/title) · [Value](perga://val/shared/local?fmt=number)
                    `[Hidden](perga://data/detail/secret)`
                    ```txt
                    [Hidden](perga://val/local)
                    ```
                    """ },
                new { op = "replace_section", sectionH1 = "Widget", markdown = """
                    ```perga-block widget
                    {"use":"builtin:list","from":"val:overview"}
                    ```
                    """ },
                new { op = "replace_section", sectionH1 = "Details", markdown = """
                    ```perga-block widget
                    {"use":"builtin:table","from":"val:portfolio/rows","columns":[{"key":"symbol","label":"Symbol"},{"key":"title","label":"Title"},{"key":"local","label":"Local"}],"summary":{"symbol":{"from":"val:portfolio/total"},"title":{"from":"data:detail/title"},"local":{"from":"val:shared/local"}}}
                    ```
                    """ },
                new { op = "replace_section", sectionH1 = "Mounted", markdown = """
                    ```perga-block widget
                    {"use":"builtin:table","from":"val:portfolio/rows","columns":[{"key":"symbol","label":"Symbol"}],"summary":{"symbol":{"from":"ref:market/label"}}}
                    ```
                    """ },
                new { op = "replace_section", sectionH1 = "Flow", markdown = """
                    ```perga-block widget
                    {"use":"builtin:flow"}
                    ```
                    """ }
            }
        });
        await ctx.Kernel.SetTrackComputeAsync(trackId,
            code: "export default () => ({ shared: { local: true }, local: 3 });");
        await ctx.Kernel.CloseTrackAsync(trackId, target.Track.LeadSessionId!);
        await ctx.Kernel.WaitForTrackIdleAsync(trackId);
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(trackId);

        var outline = await Call(ctx, ReadCaller(caller), KernelMcpToolNames.ReportRead, new { trackId, format = "outline" });
        Assert.False(outline.TryGetProperty("data", out _));
        Assert.False(outline.TryGetProperty("computed", out _));
        Assert.False(outline.TryGetProperty("refs", out _));
        Assert.False(ctx.Kernel.Actors.IsTrackActiveInMemory(trackId));

        var full = await Call(ctx, ReadCaller(caller), KernelMcpToolNames.ReportRead, new { trackId });
        Assert.True(JsonElement.DeepEquals(TestJson.Parse("""{"detail":{"title":"Visible from another Track"}}"""),
            full.GetProperty("data")));
        var computed = full.GetProperty("computed");
        Assert.Equal("Visible from another Track", computed.GetProperty("overview")
            .GetProperty("items")[0].GetProperty("title").GetString());
        Assert.True(computed.GetProperty("shared").GetProperty("local").GetBoolean());
        Assert.False(computed.TryGetProperty("track", out _));
        Assert.False(computed.TryGetProperty("local", out _));
        Assert.False(computed.GetProperty("shared").TryGetProperty("template", out _));
        Assert.False(computed.GetProperty("portfolio").TryGetProperty("secret", out _));
        Assert.Equal(1, full.GetProperty("computeRev").GetInt64());

        var prose = await Call(ctx, ReadCaller(caller), KernelMcpToolNames.ReportRead, new { trackId, sectionH1 = "Prose" });
        Assert.False(prose.TryGetProperty("data", out _));
        Assert.False(prose.TryGetProperty("computed", out _));

        var scoped = await Call(ctx, ReadCaller(caller), KernelMcpToolNames.ReportRead, new { trackId, sectionH1 = "Details" });
        Assert.True(JsonElement.DeepEquals(full.GetProperty("data"), scoped.GetProperty("data")));
        Assert.True(JsonElement.DeepEquals(
            TestJson.Parse("""{"shared":{"local":true},"portfolio":{"rows":[{"symbol":"one"}],"total":20}}"""),
            scoped.GetProperty("computed")));
        Assert.False(scoped.TryGetProperty("refs", out _));

        var mounted = await Call(ctx, ReadCaller(caller), KernelMcpToolNames.ReportRead, new { trackId, sectionH1 = "Mounted" });
        Assert.True(JsonElement.DeepEquals(TestJson.Parse("""{"market":{"label":"Mounted label"}}"""), mounted.GetProperty("refs")));
        Assert.False(full.TryGetProperty("anchor", out _));
        Assert.False(full.TryGetProperty("tasks", out _));

        Assert.False(ctx.Kernel.Actors.IsTrackActiveInMemory(trackId));
    }

    [Fact]
    public async Task ReportRead_MissingTrackReturnsNotFoundWithoutActivatingIt()
    {
        await using var ctx = new KernelTestContext();
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        const string trackId = "trk_missing_report";
        var error = await Assert.ThrowsAsync<KernelException>(() =>
            Call(ctx, ReadCaller(snap), KernelMcpToolNames.ReportRead, new { trackId }));
        Assert.Equal(KernelErrorCode.NotFound, error.Code);
        Assert.Equal($"Track '{trackId}' not found.", error.Message);
        Assert.False(ctx.Kernel.Actors.IsTrackActiveInMemory(trackId));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task LocalReadOnlyToolsBypassBeforeWhileOpenWorldReadsAndWritesRemainGuarded(bool crashes)
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        var (area, snap) = await ctx.CreateDefaultTrackAsync();
        var peer = await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, Title: "Peer"));
        var caller = await ctx.OpenMcpCallerAsync(snap.Track.LeadSessionId!);
        var terminal = await ctx.Kernel.OpenTerminalAsync(snap.Track.Id, caller.SessionId, new OpenTerminalRequest(Title: "Test"));
        var hookBody = crashes ? "throw new Error('guarded tool');" : "return Deny('guarded tool');";
        await Call(ctx, caller, KernelMcpToolNames.TrackSet, new
        {
            source = $$"""
                export default defineTemplate({
                  id: 'read-policy', title: 'Read policy',
                  before: () => { {{hookBody}} }
                });
                """
        });

        var local = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { });
        Assert.True(local.TryGetProperty("anchor", out _));
        var peerReport = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { trackId = peer.Track.Id });
        Assert.Equal(peer.Track.Id, peerReport.GetProperty("trackId").GetString());
        foreach (var (tool, args) in new (string, object)[]
        {
            (KernelMcpToolNames.TaskList, new { }),
            (KernelMcpToolNames.TrackList, new { area = "*" }),
            (KernelMcpToolNames.AreaList, new { }),
            (KernelMcpToolNames.MailList, new { }),
            (KernelMcpToolNames.SessionList, new { }),
            (KernelMcpToolNames.SessionRead, new { sessionId = caller.SessionId }),
            (KernelMcpToolNames.TrackStatus, new { }),
            (KernelMcpToolNames.FlowRead, new { }),
            (KernelMcpToolNames.ProviderList, new { }),
            (KernelMcpToolNames.TemplateList, new { }),
            (KernelMcpToolNames.TemplateRead, new { templateId = "__current__" })
        })
            await Call(ctx, caller, tool, args);

        var alternateCase = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.InvokeKernelMcpToolAsync(
            caller, KernelMcpToolNames.ReportRead, TestJson.Parse("""{"TrackId":"trk_protected"}""")));
        Assert.Equal(KernelErrorCode.InvalidArgument, alternateCase.Code);

        foreach (var (tool, args) in new (string, object)[]
        {
            (KernelMcpToolNames.TerminalRead, new { terminalId = terminal.Id }),
            (KernelMcpToolNames.SystemUpgradeCheck, new { }),
            (KernelMcpToolNames.ReportCommit, new
            {
                anchor = local.GetProperty("anchor"),
                ops = new[] { new { op = "upsert", blockKind = "prose", markdown = "# Guarded" } }
            })
        })
        {
            var failure = await Record.ExceptionAsync(() => Call(ctx, caller, tool, args));
            if (crashes)
                Assert.IsType<InvalidOperationException>(failure);
            else
                Assert.Equal(KernelErrorCode.PolicyDenied, Assert.IsType<KernelException>(failure).Code);
            Assert.Contains("guarded tool", failure!.Message, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task ReportRead_CrossTrackProjectsWidgetStoredInMarkdown()
    {
        await using var ctx = new KernelTestContext(policyVm: new global::Perga.PolicyVm.PolicyVm());
        var (area, source) = await ctx.CreateDefaultTrackAsync();
        ctx.Kernel.Templates.RegisterTemplate("""
            export default defineTemplate({
              id: 'markdown-widget', title: 'Markdown widget',
              compute: () => ({ summary: { items: [] } })
            });
            """);
        var target = await ctx.Kernel.CreateTrackAsync(new CreateTrackRequest(area.Id, TemplateId: "markdown-widget"));
        var targetCaller = await ctx.OpenMcpCallerAsync(target.Track.LeadSessionId!);
        var local = await Call(ctx, targetCaller, KernelMcpToolNames.ReportRead, new { });
        await Call(ctx, targetCaller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = local.GetProperty("anchor"),
            ops = new[] { new { op = "upsert", id = "b_widget", blockKind = "widget", markdown = """{"use":"builtin:list","from":"val:summary"}""" } }
        });
        await ctx.Kernel.WaitForTrackIdleAsync(target.Track.Id);
        await ctx.Kernel.Actors.RemoveAndDisposeAsync(target.Track.Id);

        var response = await Call(ctx, ReadCaller(source), KernelMcpToolNames.ReportRead,
            new { trackId = target.Track.Id, blockIds = new[] { "b_widget" }, format = "blocks" });
        var view = Assert.Single(response.GetProperty("computed").EnumerateObject());
        Assert.Equal("summary", view.Name);
        Assert.Empty(view.Value.GetProperty("items").EnumerateArray());
        Assert.False(ctx.Kernel.Actors.IsTrackActiveInMemory(target.Track.Id));
    }

    [Theory]
    [InlineData("""{"trackId":" "}""")]
    [InlineData("""{"trackId":5}""")]
    [InlineData("""{"trackId":null}""")]
    [InlineData("""{"TrackId":"trk_other"}""")]
    [InlineData("""{"FORMAT":"outline"}""")]
    [InlineData("""{"track_id":"trk_other"}""")]
    [InlineData("""{"unknown":true}""")]
    [InlineData("""{"unknown":null}""")]
    [InlineData("""{"section":"Overview"}""")]
    [InlineData("""{"section_h1":"Overview"}""")]
    [InlineData("""{"block_ids":["b_1"]}""")]
    [InlineData("""{"include_contract":true}""")]
    [InlineData("[]")]
    public async Task ReportRead_RejectsInvalidOrUnknownArguments(string arguments)
    {
        await using var ctx = new KernelTestContext();
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        var error = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.InvokeKernelMcpToolAsync(
            ReadCaller(snap), KernelMcpToolNames.ReportRead, TestJson.Parse(arguments)));
        Assert.Equal(KernelErrorCode.InvalidArgument, error.Code);
    }

    [Theory]
    [InlineData("""{"trackId":true}""")]
    [InlineData("""{"trackId":" "}""")]
    public async Task ReportCommit_RejectsInvalidTrackIds(string arguments)
    {
        await using var ctx = new KernelTestContext();
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(snap.Track.LeadSessionId!);
        var error = await Assert.ThrowsAsync<KernelException>(() => ctx.Kernel.InvokeKernelMcpToolAsync(
            caller, KernelMcpToolNames.ReportCommit, TestJson.Parse(arguments)));
        Assert.Equal(KernelErrorCode.InvalidArgument, error.Code);
        Assert.Contains("only supports writing the caller's Track", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ReportTools_ReturnActionableErrorsForInvalidArguments()
    {
        await using var ctx = new KernelTestContext();
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(snap.Track.LeadSessionId!);

        var badFormat = await Assert.ThrowsAsync<KernelException>(() =>
            Call(ctx, caller, KernelMcpToolNames.ReportRead, new { format = "xml" }));
        Assert.Equal(KernelErrorCode.InvalidArgument, badFormat.Code);
        Assert.Contains("outline", badFormat.Message, StringComparison.Ordinal);

        var emptyBlockIds = await Assert.ThrowsAsync<KernelException>(() =>
            Call(ctx, caller, KernelMcpToolNames.ReportRead, new { blockIds = Array.Empty<string>() }));
        Assert.Equal(KernelErrorCode.InvalidArgument, emptyBlockIds.Code);

        var r0 = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { });
        var badIncludeDoc = await Assert.ThrowsAsync<KernelException>(() =>
            Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
            {
                anchor = r0.GetProperty("anchor"),
                includeDocument = "true",
                ops = new object[] { new { op = "replace_section", sectionH1 = "Overview", markdown = "Should not persist." } }
            }));
        Assert.Equal(KernelErrorCode.InvalidArgument, badIncludeDoc.Code);
        var afterFailedCommit = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { });
        Assert.Equal(0, afterFailedCommit.GetProperty("docRev").GetInt32());

        var badOp = await Assert.ThrowsAsync<KernelException>(() =>
            Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
            {
                anchor = new { docRev = 0, knownBlockRevs = new { }, wholeDocumentRead = true },
                ops = new object[] { new { op = "bogus_op" } }
            }));
        Assert.Equal(KernelErrorCode.InvalidArgument, badOp.Code);
        Assert.Contains("replace_section", badOp.Message, StringComparison.Ordinal);
        Assert.Contains("edit_block", badOp.Message, StringComparison.Ordinal);
        Assert.Contains("upsert", badOp.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ReportCommitTreatsExplicitNullOperationFieldsAsOmitted()
    {
        await using var ctx = new KernelTestContext();
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(snap.Track.LeadSessionId!);
        var read = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { });
        var receipt = await Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = read.GetProperty("anchor"),
            includeDocument = true,
            ops = TestJson.Parse("""
                [
                  {"op":"upsert","id":"note","sectionH1":"Notes","markdown":"Original body."},
                  {"op":"upsert","id":null,"position":null,"sectionH1":null,"blockKind":null,"markdown":"Appended body."},
                  {"op":"upsert","id":"note","markdown":null,"position":null},
                  {"op":"replace_section","sectionH1":"Tail","markdown":"Tail body.","newSectionH1":null,"beforeBlockId":null,"afterBlockId":null},
                  {"op":"replace_section","sectionH1":"Notes","markdown":null,"newSectionH1":"Renamed"}
                ]
                """)
        });

        var blocks = receipt.GetProperty("blocks").EnumerateArray().ToArray();
        Assert.Equal(["Renamed", "Renamed", "Tail"], blocks.Select(block => block.GetProperty("sectionH1").GetString()));
        Assert.Equal(["Original body.", "Appended body.", "Tail body."], blocks.Select(block => block.GetProperty("markdown").GetString()));
        Assert.Equal("note", blocks[0].GetProperty("id").GetString());
        Assert.StartsWith("b_", blocks[1].GetProperty("id").GetString(), StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("""{"op":"replace_section","sectionH1":"First\nSecond","markdown":"Body."}""",
        "'sectionH1' must be a single line.")]
    [InlineData("""{"op":"replace_section","sectionH1":"Notes","newSectionH1":"First\nSecond"}""",
        "'newSectionH1' must be a single line.")]
    [InlineData("""{"op":"replace_section","sectionH1":"Notes","markdown":"# Notes"}""",
        "Section body cannot be empty after the heading. Provide body content, or pass empty 'markdown' without a heading to delete the section.")]
    [InlineData("""{"op":"edit_block","id":"notes","target":"Missing text","replacement":""}""",
        "Target text was not found in block 'notes'.")]
    [InlineData("""{"op":"replace_section","sectionH1":"Other","markdown":"Body.","beforeBlockId":"notes","afterBlockId":"notes"}""",
        "Specify only one of 'beforeBlockId' and 'afterBlockId'.")]
    [InlineData("""{"op":"edit_block","id":"missing","target":"Body","replacement":""}""",
        "Block 'missing' does not exist.")]
    [InlineData("""{"op":"move","id":"notes","toIndex":-1}""",
        "MoveBlockOp.ToIndex cannot be negative.")]
    public async Task ReportCommitReturnsCleanInvalidArgumentForEngineValidationErrors(string op, string expectedMessage)
    {
        await using var ctx = new KernelTestContext();
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(snap.Track.LeadSessionId!);
        var read = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { });
        var seeded = await Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = read.GetProperty("anchor"),
            ops = new[] { new { op = "upsert", id = "notes", sectionH1 = "Notes", markdown = "Body." } }
        });
        var error = await Assert.ThrowsAsync<KernelException>(() => Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = seeded.GetProperty("anchor"),
            ops = new[] { TestJson.Parse(op) }
        }));

        Assert.Equal(KernelErrorCode.InvalidArgument, error.Code);
        Assert.Equal(expectedMessage, error.Message);
    }

    [Theory]
    [InlineData("""{"op":"edit_block","target":"Unique text.","replacement":"Updated."}""")]
    [InlineData("""{"op":"edit_block","id":null,"target":"Unique text.","replacement":"Updated."}""")]
    public async Task ReportCommitAcceptsOmittedOrNullEditBlockId(string op)
    {
        await using var ctx = new KernelTestContext();
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(snap.Track.LeadSessionId!);
        await Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            ops = new[]
            {
                new { op = "replace_section", sectionH1 = "Overview", markdown = "Keep this." },
                new { op = "replace_section", sectionH1 = "Notes", markdown = "Unique text." }
            }
        });

        var edited = await Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            ops = new[] { TestJson.Parse(op) },
            includeDocument = true
        });
        var blocks = edited.GetProperty("blocks");
        Assert.Equal("Keep this.", blocks[0].GetProperty("markdown").GetString());
        Assert.Equal("Updated.", blocks[1].GetProperty("markdown").GetString());
    }

    [Theory]
    [InlineData("""{"op":"edit_block","id":"notes","target":"old"}""", "replacement")]
    [InlineData("""{"op":"edit_block","id":"notes","target":"old","replacement":null}""", "replacement")]
    [InlineData("""{"op":"edit_block","id":"notes","target":"old","replacement":2}""", "replacement")]
    [InlineData("""{"op":"edit_block","id":"notes","replacement":""}""", "target")]
    [InlineData("""{"op":"edit_block","id":"notes","target":"","replacement":""}""", "target")]
    [InlineData("""{"op":"edit_block","id":" ","target":"old","replacement":""}""", "id")]
    [InlineData("""{"op":"edit_block","id":"","target":"old","replacement":""}""", "id")]
    [InlineData("""{"op":"edit_block","id":42,"target":"old","replacement":""}""", "id")]
    [InlineData("""{"op":"replace_section","sectionH1":"Notes","markdown":false}""", "markdown")]
    [InlineData("""{"op":"replace_section","sectionH1":"Notes","newSectionH1":" "}""", "newSectionH1")]
    [InlineData("""{"op":"replace_section","sectionH1":"Notes","markdown":"","beforeBlockId":0}""", "beforeBlockId")]
    [InlineData("""{"op":"replace_section","sectionH1":"Notes","markdown":"","afterBlockId":" "}""", "afterBlockId")]
    [InlineData("""{"op":"upsert","id":"notes","sectionH1":[]}""", "sectionH1")]
    [InlineData("""{"op":"upsert","id":"notes","sectionH1":" "}""", "sectionH1")]
    [InlineData("""{"op":"upsert","id":"notes","blockKind":"unknown"}""", "blockKind")]
    [InlineData("""{"op":"upsert","id":"notes","blockKind":false}""", "blockKind")]
    [InlineData("""{"op":"upsert","id":"notes","position":-1}""", "position")]
    [InlineData("""{"op":"upsert","id":"notes","position":1.5}""", "position")]
    [InlineData("""{"op":"upsert","id":"notes","position":"1"}""", "position")]
    public async Task ReportCommitRejectsMalformedOperationFields(string op, string field)
    {
        await using var ctx = new KernelTestContext();
        var (_, snap) = await ctx.CreateDefaultTrackAsync();
        var caller = await ctx.OpenMcpCallerAsync(snap.Track.LeadSessionId!);
        var read = await Call(ctx, caller, KernelMcpToolNames.ReportRead, new { });

        var error = await Assert.ThrowsAsync<KernelException>(() => Call(ctx, caller, KernelMcpToolNames.ReportCommit, new
        {
            anchor = read.GetProperty("anchor"),
            ops = new[] { TestJson.Parse(op) }
        }));

        Assert.Equal(KernelErrorCode.InvalidArgument, error.Code);
        Assert.Contains($"'{field}'", error.Message, StringComparison.Ordinal);
    }
}

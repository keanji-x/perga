using Perga.Contracts;
using Perga.Kernel.Flow;

namespace Perga.Kernel.Tests;

public sealed partial class TrackFlowTests
{
    [Fact]
    public void ParserAndSerializerRoundTripCompactAndMailActions()
    {
        const string json = """
            {
              "rev": 0,
              "nodes": [
                {
                  "id": "compact-child",
                  "title": "Compact child",
                  "do": {
                    "kind": "compact",
                    "trackId": "trk_child_1",
                    "minIdle": "10h",
                    "minContextUsageRatio": 0.7
                  }
                },
                {
                  "id": "send-mail",
                  "title": "Dispatch follow-up",
                  "when": { "after": ["compact-child"] },
                  "do": {
                    "kind": "mail",
                    "toTrackId": "trk_child_1",
                    "summary": "Continue task",
                    "body": "Please pick up phase 2."
                  }
                }
              ]
            }
            """;

        var (spec, errors) = TrackFlowParser.Parse(json);
        Assert.Empty(errors);
        Assert.NotNull(spec);
        Assert.Equal(2, spec!.Nodes.Count);
        Assert.Equal(new FlowDoSpecDto("compact", TrackId: "trk_child_1", MinIdle: "10h", MinContextUsageRatio: 0.7), spec.Nodes[0].Do);
        Assert.Equal(new FlowDoSpecDto("mail", ToTrackId: "trk_child_1", Summary: "Continue task", Body: "Please pick up phase 2."), spec.Nodes[1].Do);

        var canonical = TrackFlowSerializer.SerializeCanonical(spec);
        var (reparsed, reparseErrors) = TrackFlowParser.Parse(canonical);
        Assert.Empty(reparseErrors);
        Assert.Equal(spec.Nodes[0].Do, reparsed!.Nodes[0].Do);
        Assert.Equal(spec.Nodes[1].Do, reparsed.Nodes[1].Do);
    }

    [Fact]
    public void ParserAcceptsMinimalCompactActionWithoutThresholds()
    {
        var (spec, errors) = TrackFlowParser.Parse("""
            {"rev":0,"nodes":[{"id":"compact","do":{"kind":"compact","trackId":" trk_child_1 "}}]}
            """);
        Assert.Empty(errors);
        Assert.Equal(new FlowDoSpecDto("compact", TrackId: "trk_child_1"), Assert.Single(spec!.Nodes).Do);
    }

    [Theory]
    [InlineData("", "trackId")]
    [InlineData(""","trackId":"" """, "trackId")]
    [InlineData(""","trackId":"   " """, "trackId")]
    [InlineData(""","trackId":null """, "trackId")]
    [InlineData(""","trackId":123 """, "trackId")]
    [InlineData(""","trackId":"trk_1","minIdle":"" """, "minIdle")]
    [InlineData(""","trackId":"trk_1","minIdle":"0s" """, "minIdle")]
    [InlineData(""","trackId":"trk_1","minIdle":"never" """, "minIdle")]
    [InlineData(""","trackId":"trk_1","minIdle":"10w" """, "minIdle")]
    [InlineData(""","trackId":"trk_1","minIdle":" 10h " """, "minIdle")]
    [InlineData(""","trackId":"trk_1","minIdle":null """, "minIdle")]
    [InlineData(""","trackId":"trk_1","minContextUsageRatio":0 """, "minContextUsageRatio")]
    [InlineData(""","trackId":"trk_1","minContextUsageRatio":-0.5 """, "minContextUsageRatio")]
    [InlineData(""","trackId":"trk_1","minContextUsageRatio":1.01 """, "minContextUsageRatio")]
    [InlineData(""","trackId":"trk_1","minContextUsageRatio":70 """, "minContextUsageRatio")]
    [InlineData(""","trackId":"trk_1","minContextUsageRatio":"0.7" """, "minContextUsageRatio")]
    [InlineData(""","trackId":"trk_1","minContextUsageRatio":null """, "minContextUsageRatio")]
    public void ParserRejectsInvalidCompactOptions(string options, string field)
    {
        var (spec, errors) = TrackFlowParser.Parse($$"""
            {"rev":0,"nodes":[{"id":"compact","do":{"kind":"compact"{{options}}} }]}
            """);
        Assert.Null(spec);
        Assert.Contains(errors, error => error.Path == $"$.nodes[0].do.{field}");
    }

    [Theory]
    [InlineData("session")]
    [InlineData("prompt")]
    [InlineData("cmd")]
    [InlineData("toTrackId")]
    [InlineData("summary")]
    [InlineData("body")]
    [InlineData("unknown")]
    public void ParserRejectsFieldsOutsideCompactActionEvenWhenNull(string field)
    {
        var (spec, errors) = TrackFlowParser.Parse($$"""
            {"rev":0,"nodes":[{"id":"compact","do":{"kind":"compact","trackId":"trk_1","{{field}}":null} }]}
            """);
        Assert.Null(spec);
        Assert.Equal($"$.nodes[0].do.{field}", Assert.Single(errors).Path);
    }

    [Theory]
    [InlineData(""" "summary":"Hi","body":"Body" """, "toTrackId")]
    [InlineData(""" "toTrackId":" ","summary":"Hi","body":"Body" """, "toTrackId")]
    [InlineData(""" "toTrackId":"trk_1","summary":"","body":"Body" """, "summary")]
    [InlineData(""" "toTrackId":"trk_1","summary":"Hi","body":"  " """, "body")]
    [InlineData(""" "toTrackId":null,"summary":"Hi","body":"Body" """, "toTrackId")]
    [InlineData(""" "toTrackId":"trk_1","summary":42,"body":"Body" """, "summary")]
    public void ParserRejectsInvalidMailOptions(string options, string field)
    {
        var (spec, errors) = TrackFlowParser.Parse($$"""
            {"rev":0,"nodes":[{"id":"send","do":{"kind":"mail",{{options}}} }]}
            """);
        Assert.Null(spec);
        Assert.Contains(errors, error => error.Path == $"$.nodes[0].do.{field}");
    }

    [Theory]
    [InlineData("trackId")]
    [InlineData("minIdle")]
    [InlineData("minContextUsageRatio")]
    [InlineData("prompt")]
    [InlineData("session")]
    [InlineData("replyToMailId")]
    public void ParserRejectsFieldsOutsideMailActionEvenWhenNull(string field)
    {
        var (spec, errors) = TrackFlowParser.Parse($$"""
            {"rev":0,"nodes":[{"id":"send","do":{"kind":"mail","toTrackId":"trk_1","summary":"Hi","body":"Body","{{field}}":null} }]}
            """);
        Assert.Null(spec);
        Assert.Equal($"$.nodes[0].do.{field}", Assert.Single(errors).Path);
    }
}

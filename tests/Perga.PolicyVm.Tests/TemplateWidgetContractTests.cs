using System.Text.RegularExpressions;

namespace Perga.PolicyVm.Tests;

public sealed class TemplateWidgetContractTests
{
    private const string QuotedString = """(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')""";
    // Keep nested validator arguments together when reading the top-level field contract.
    private const string Parenthesized = """\((?>""" + QuotedString +
        """|[^()"']+|(?<depth>\()|(?<-depth>\)))*(?(depth)(?!))\)""";
    private const string TypeArguments = @"<(?>[^<>]+|(?<depth><)|(?<-depth>>))*(?(depth)(?!))>";

    private readonly record struct Field(string Name, bool Optional, bool Nullable);

    [Theory]
    [InlineData("Metrics", "report-editorial.ts", "builtinMetricsViewSchema", "BuiltinMetricsView")]
    [InlineData("Metric", "report-editorial.ts", "editorialMetricSchema", "EditorialMetric")]
    [InlineData("Scale", "report-editorial.ts", "builtinScaleViewSchema", "BuiltinScaleView")]
    [InlineData("ScaleCurrent", "report-editorial.ts", "editorialScaleCurrentSchema", "EditorialScaleCurrent")]
    [InlineData("ScalePoint", "report-editorial.ts", "editorialScalePointSchema", "EditorialScalePoint")]
    [InlineData("TableShape", "report-editorial.ts", "builtinTableViewSchema", "BuiltinTableView")]
    [InlineData("Column", "report-editorial.ts", "tableColumnSchema", "TableColumn")]
    [InlineData("Cell", "report-editorial.ts", "tableCellContentSchema", "TableCellContent")]
    [InlineData("List", "report-widget.ts", "builtinListViewSchema", "BuiltinListView")]
    [InlineData("ListItem", "report-editorial.ts", "editorialItemSchema", "EditorialListItem")]
    [InlineData("Check", "report-editorial.ts", "editorialCheckSchema", "EditorialCheck")]
    public void InlineWidgetFieldsMatchAcrossValidatorSchemaAndTemplate(string shape, string file, string schema, string type)
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (root is not null && !File.Exists(Path.Combine(root.FullName, "Perga.sln")))
            root = root.Parent;
        Assert.NotNull(root);

        var backend = File.ReadAllText(Path.Combine(root.FullName, "libs", "Perga.PolicyVm", "InlineWidgetDataValidator.cs"));
        var frontend = File.ReadAllText(Path.Combine(root.FullName, "fe", "core", "domain", file));
        var template = File.ReadAllText(Path.Combine(root.FullName, "templates", "perga-template.d.ts"));

        var backendBody = FindBody(backend,
            $@"(?m)^\s*private static readonly Func<JsonElement, bool> {shape} = Shape(?<body>{Parenthesized});", shape);
        var schemaBody = FindBody(frontend,
            $@"(?ms)^\s*(?:export )?const {schema} = (?:z\.preprocess\(rejectPrototypeField, )?z\.strictObject\(\{{(?<body>.*?)^\}}\)", schema);
        var typeBody = FindBody(template, $@"(?ms)^export interface {type} \{{(?<body>.*?)^\}}", type);

        var backendFields = ReadFields(backendBody[1..^1], shape,
            """\G\s*new\("(?<name>\w+)",\s*(?<validator>(?:[^(),"']|""" + QuotedString + "|" + Parenthesized +
            """)+?)(?:,\s*Required:\s*(?<required>true|false))?\)\s*(?:,|$)""",
            match => new Field(match.Groups["name"].Value, match.Groups["required"].Value != "true",
                Regex.IsMatch(match.Groups["validator"].Value, @"^Nullish\s*\(")));
        var schemaFields = ReadFields(schemaBody, schema, @"\G\s*(?<name>\w+):[ \t]+(?<value>[^\r\n]+),[ \t]*(?=\r?\n|$)",
            match =>
            {
                var chain = Regex.Replace(match.Groups["value"].Value, Parenthesized, "()");
                Assert.True(Regex.IsMatch(chain,
                    @"^(?:z\.(?:string|number|boolean|enum|array|preprocess)|codePointText|max2048CodePoints)\(\)(?:\.(?:min|max|finite|refine|optional|nullable|nullish|default)\(\))*$"),
                    $"Unsupported Zod field expression for {schema}.{match.Groups["name"].Value}.");
                var nullish = chain.Contains(".nullish()", StringComparison.Ordinal);
                return new Field(match.Groups["name"].Value,
                    nullish || chain.Contains(".optional()", StringComparison.Ordinal) || chain.Contains(".default()", StringComparison.Ordinal),
                    nullish || chain.Contains(".nullable()", StringComparison.Ordinal));
            });
        var typeFields = ReadFields(Regex.Replace(typeBody, @"(?ms)^[ \t]*/\*\*.*?\*/", ""), type,
            @"\G\s*(?<name>\w+)(?<optional>\?)?:[ \t]+(?<value>[^;\r\n]+);[ \t]*(?=\r?\n|$)",
            match =>
            {
                var union = Regex.Replace(match.Groups["value"].Value, TypeArguments, "");
                Assert.True(Regex.IsMatch(union, $@"^(?:\w+(?:\[\])*|{QuotedString})(?:\s*\|\s*(?:\w+(?:\[\])*|{QuotedString}))*$"),
                    $"Unsupported template field type for {type}.{match.Groups["name"].Value}.");
                return new Field(match.Groups["name"].Value, match.Groups["optional"].Success,
                    union.Split('|').Any(member => member.Trim() == "null"));
            });

        Assert.Equal(backendFields, schemaFields);
        Assert.Equal(schemaFields, typeFields);
    }

    private static string FindBody(string source, string pattern, string shape)
    {
        var matches = Regex.Matches(source, pattern);
        Assert.True(matches.Count == 1, $"Expected one definition of {shape}, found {matches.Count}.");
        return matches[0].Groups["body"].Value;
    }

    private static Field[] ReadFields(string body, string shape, string pattern, Func<Match, Field> readField)
    {
        var matches = Regex.Matches(body, pattern);
        Assert.True(matches.Count > 0, $"No fields found in {shape}.");
        var end = matches[^1].Index + matches[^1].Length;
        Assert.True(string.IsNullOrWhiteSpace(body[end..]), $"Cannot parse remaining fields in {shape}: {body[end..].Trim()}");

        var fields = matches.Select(readField).OrderBy(field => field.Name, StringComparer.Ordinal).ToArray();
        Assert.True(fields.Select(field => field.Name).Distinct(StringComparer.Ordinal).Count() == fields.Length,
            $"Duplicate field found in {shape}.");
        return fields;
    }
}

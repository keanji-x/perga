using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Perga.Host;
using Perga.Host.Http;
using Perga.Kernel;
using Perga.Host.Serialization;
using System.Text.Json.Nodes;

namespace Perga.Host.IntegrationTests;

public sealed class OpenApiExportTests
{
    [Fact]
    public async Task Published_document_matches_real_routes_and_is_deterministic_without_starting_host()
    {
        var root = FindRoot();
        var builder = PergaHttpEndpoints.CreateBuilder([], root);
        await using var app = builder.Build();
        app.MapPublishedHttpEndpoints();
        var first = OpenApiDocumentExporter.Export(app);
        Assert.Equal(first, OpenApiDocumentExporter.Export(app));
        Assert.Equal(await File.ReadAllTextAsync(Path.Combine(root, "fe/core/api/generated/openapi.json")), first);
        using var document = JsonDocument.Parse(first);
        var paths = document.RootElement.GetProperty("paths");
        Assert.True(paths.TryGetProperty("/api/v1/today/daily", out _));
        Assert.False(paths.TryGetProperty("/api/today/daily", out _));
        var schemas = document.RootElement.GetProperty("components").GetProperty("schemas");
        var turn = schemas.GetProperty("SessionTurnDto").GetProperty("properties");
        Assert.True(turn.TryGetProperty("hasForkAnchor", out _));
        Assert.True(turn.TryGetProperty("supersededByEpoch", out _));
        Assert.False(turn.TryGetProperty("forkAnchor", out _));
        var capabilities = schemas.GetProperty("SessionCapabilitiesDto").GetProperty("properties");
        Assert.True(capabilities.TryGetProperty("supportsRollback", out _));
        Assert.True(capabilities.TryGetProperty("rollbackFloorTurnIndex", out _));
        Assert.True(capabilities.TryGetProperty("rollbackStartsEmpty", out _));
        var sessionProperties = schemas.GetProperty("AgentSessionDto").GetProperty("properties");
        Assert.False(sessionProperties.TryGetProperty("rollbackFloorTurnIndex", out _));
        Assert.False(sessionProperties.TryGetProperty("rollbackStartsEmpty", out _));
        var area = schemas.GetProperty("AreaDto").GetProperty("properties");
        Assert.True(area.TryGetProperty("createdAtMs", out _));
        Assert.False(area.TryGetProperty("created_at", out _));
        var daily = schemas.GetProperty("DailyTrackDto").GetProperty("properties");
        Assert.True(daily.TryGetProperty("timeZone", out _));
        Assert.True(daily.TryGetProperty("trackId", out _));

        var flowNode = schemas.GetProperty("FlowNodeProjectionDto");
        Assert.True(flowNode.GetProperty("properties").TryGetProperty("timeout", out _));
        Assert.True(flowNode.GetProperty("properties").TryGetProperty("probeTimeout", out _));
        Assert.True(flowNode.GetProperty("properties").TryGetProperty("initialDelay", out _));
        Assert.DoesNotContain(flowNode.GetProperty("required").EnumerateArray(),
            name => name.GetString() is "timeout" or "probeTimeout" or "initialDelay");
        var control = paths.GetProperty("/api/v1/tracks/{trackId}/flow/nodes/{nodeId}/control").GetProperty("post");
        var request = control.GetProperty("requestBody");
        Assert.True(request.GetProperty("required").GetBoolean());
        Assert.Equal("#/components/schemas/FlowNodeControlRequest",
            request.GetProperty("content").GetProperty("application/json").GetProperty("schema").GetProperty("$ref").GetString());
        Assert.Equal("#/components/schemas/FlowNodeControlResultDto",
            control.GetProperty("responses").GetProperty("200").GetProperty("content").GetProperty("application/json")
                .GetProperty("schema").GetProperty("$ref").GetString());
        Assert.False(schemas.GetProperty("FlowNodeControlRequest").GetProperty("additionalProperties").GetBoolean());
    }

    [Fact]
    public async Task Published_mount_contract_uses_explicit_input_and_requires_source_in_responses()
    {
        var builder = PergaHttpEndpoints.CreateBuilder([], FindRoot());
        await using var app = builder.Build();
        app.MapPublishedHttpEndpoints();
        using var document = JsonDocument.Parse(OpenApiDocumentExporter.Export(app));
        var schemas = document.RootElement.GetProperty("components").GetProperty("schemas");
        var request = schemas.GetProperty("TrackMountsRequest");
        var itemRef = request.GetProperty("properties").GetProperty("mounts").GetProperty("items").GetProperty("$ref").GetString();
        Assert.Equal("#/components/schemas/TrackMountInputDto", itemRef);
        var input = schemas.GetProperty("TrackMountInputDto");
        Assert.DoesNotContain(input.GetProperty("required").EnumerateArray(), name => name.GetString() == "source");
        Assert.Equal(["data", "val"], input.GetProperty("properties").GetProperty("source").GetProperty("enum")
            .EnumerateArray().Select(value => value.GetString()));
        var response = schemas.GetProperty("TrackMountsResult");
        Assert.Equal("#/components/schemas/TrackMountSpecDto",
            response.GetProperty("properties").GetProperty("mounts").GetProperty("items").GetProperty("$ref").GetString());
        var output = schemas.GetProperty("TrackMountSpecDto");
        Assert.Contains(output.GetProperty("required").EnumerateArray(), name => name.GetString() == "source");
    }

    [Fact]
    public async Task Published_image_contract_constrains_attachment_fields_and_declares_multipart_requirements()
    {
        var builder = PergaHttpEndpoints.CreateBuilder([], FindRoot());
        await using var app = builder.Build();
        app.MapPublishedHttpEndpoints();
        using var document = JsonDocument.Parse(OpenApiDocumentExporter.Export(app));
        var schemas = document.RootElement.GetProperty("components").GetProperty("schemas");
        var attachment = schemas.GetProperty("MessageAttachmentDto");
        Assert.False(attachment.TryGetProperty("oneOf", out _));
        var fields = attachment.GetProperty("properties");
        Assert.Equal(@"^[0-9a-f]{64}\.(png|jpg|gif|webp)$", fields.GetProperty("id").GetProperty("pattern").GetString());
        Assert.Equal(["image/png", "image/jpeg", "image/gif", "image/webp"],
            fields.GetProperty("contentType").GetProperty("enum").EnumerateArray().Select(value => value.GetString()));
        Assert.Equal(1, fields.GetProperty("size").GetProperty("minimum").GetInt64());
        Assert.Equal(10 * 1024 * 1024, fields.GetProperty("size").GetProperty("maximum").GetInt64());
        Assert.Equal(@"^/api/v1/tracks/[A-Za-z0-9_-]+/media/[0-9a-f]{64}\.(png|jpg|gif|webp)$",
            fields.GetProperty("url").GetProperty("pattern").GetString());

        var paths = document.RootElement.GetProperty("paths");
        var send = paths.GetProperty("/api/v1/sessions/{sessionId}/messages").GetProperty("post");
        var content = send.GetProperty("requestBody").GetProperty("content");
        var multipart = content.GetProperty("multipart/form-data");
        Assert.Equal("Idempotency-Key", Assert.Single(multipart.GetProperty("x-required-headers").EnumerateArray()).GetString());
        var payload = multipart.GetProperty("schema").GetProperty("properties").GetProperty("payload");
        var payloadRef = payload.GetProperty("contentSchema").GetProperty("$ref").GetString();
        Assert.Equal("#/components/schemas/MultipartMessagePayload", payloadRef);
        var message = schemas.GetProperty("MultipartMessagePayload");
        var messageProperties = message.GetProperty("properties");
        Assert.False(message.GetProperty("additionalProperties").GetBoolean());
        Assert.False(messageProperties.TryGetProperty("messageId", out _));
        Assert.True(schemas.GetProperty("SendSessionMessageRequest").GetProperty("properties").TryGetProperty("messageId", out _));
        var key = Assert.Single(send.GetProperty("parameters").EnumerateArray(),
            parameter => parameter.GetProperty("name").GetString() == "Idempotency-Key");
        Assert.False(key.GetProperty("required").GetBoolean());

        var create = paths.GetProperty("/api/v1/tracks").GetProperty("post");
        var createContent = create.GetProperty("requestBody").GetProperty("content");
        var createMultipart = createContent.GetProperty("multipart/form-data");
        var createPayload = createMultipart.GetProperty("schema").GetProperty("properties").GetProperty("payload");
        Assert.Equal("#/components/schemas/CreateTrackRequest", createPayload.GetProperty("contentSchema").GetProperty("$ref").GetString());
        Assert.Equal("#/components/schemas/CreateTrackRequest",
            createContent.GetProperty("application/json").GetProperty("schema").GetProperty("$ref").GetString());
        Assert.Equal("Idempotency-Key", Assert.Single(createMultipart.GetProperty("x-required-headers").EnumerateArray()).GetString());
        var trackFields = schemas.GetProperty("CreateTrackRequest").GetProperty("properties");
        Assert.True(trackFields.TryGetProperty("prompt", out _));
        Assert.False(trackFields.TryGetProperty("images", out _));
    }

    [Fact]
    public async Task Missing_response_metadata_fails_closed()
    {
        var builder = WebApplication.CreateBuilder();
        await using var app = builder.Build();
        app.MapGet("/api/v1/untyped", () => Microsoft.AspNetCore.Http.Results.Ok(new { value = 1 }));
        Assert.Throws<InvalidOperationException>(() => OpenApiDocumentExporter.Export(app));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("failed")]
    [InlineData("unconnected")]
    public async Task Serialized_session_page_fixture_matches_current_Host_DTO(string? mcpStatus)
    {
        var path = Path.Combine(FindRoot(), "fe/core/api/fixtures/unified-host-payloads.json");
        var fixtures = JsonNode.Parse(await File.ReadAllTextAsync(path))!;
        var fixture = fixtures["page"]!;
        if (mcpStatus is not null)
            fixture["mcpHealth"] = fixtures["mcpHealth"]![mcpStatus]!.DeepClone();
        var dto = fixture.Deserialize<SessionItemsPageDto>(PergaJsonDefaults.ApiOptions)!;
        Assert.True(JsonNode.DeepEquals(fixture, JsonSerializer.SerializeToNode(dto, PergaJsonDefaults.ApiOptions)));
    }

    [Fact]
    public async Task Missing_mutation_body_contract_fails_closed()
    {
        var builder = WebApplication.CreateBuilder();
        await using var app = builder.Build();
        app.MapPost("/api/v1/untyped", () => Microsoft.AspNetCore.Http.TypedResults.Ok(new HealthStatus("ok", "test")));
        Assert.Throws<InvalidOperationException>(() => OpenApiDocumentExporter.Export(app));
    }

    [Fact]
    public async Task Colliding_schema_names_fail_closed()
    {
        var builder = WebApplication.CreateBuilder();
        await using var app = builder.Build();
        app.MapGet("/api/v1/first", () => Microsoft.AspNetCore.Http.TypedResults.Ok(new First.Duplicate("first")));
        app.MapGet("/api/v1/second", () => Microsoft.AspNetCore.Http.TypedResults.Ok(new Second.Duplicate("second")));
        Assert.Throws<InvalidOperationException>(() => OpenApiDocumentExporter.Export(app));
    }

    public static class First { public sealed record Duplicate(string Value); }
    public static class Second { public sealed record Duplicate(string Value); }

    [Fact]
    public async Task Published_routes_retain_upstream_auth_metadata_and_security()
    {
        var builder = PergaHttpEndpoints.CreateBuilder([], FindRoot());
        await using var app = builder.Build();
        app.MapPublishedHttpEndpoints();
        var endpoints = ((IEndpointRouteBuilder)app).DataSources.SelectMany(source => source.Endpoints).OfType<RouteEndpoint>();
        var count = 0;
        foreach (var endpoint in endpoints)
        {
            var path = endpoint.RoutePattern.RawText!;
            var anonymous = path is "/healthz" or "/api/v1/auth/login" or "/api/v1/auth/logout"
                or "/api/v1/auth/setup" or "/api/v1/auth/local" or "/auth/local";
            Assert.Equal(anonymous, endpoint.Metadata.GetMetadata<IAllowAnonymous>() is not null);
            if (anonymous) continue;
            var policy = path switch
            {
                "/api/v1/mail-links/{linkId}/messages" => "TrackMailLinkOnly",
                "/api/v1/system/info" => "UserOrManagement",
                "/api/v1/system/drain" or "/api/v1/system/reload" or "/api/v1/system/auth-status" => "SystemManagementOnly",
                _ => "UserSession"
            };
            Assert.Contains(endpoint.Metadata.GetOrderedMetadata<IAuthorizeData>(), data => data.Policy == policy);
            count++;
        }
        Assert.True(count > 50);
        using var document = JsonDocument.Parse(OpenApiDocumentExporter.Export(app));
        var paths = document.RootElement.GetProperty("paths");
        Assert.False(paths.TryGetProperty("/auth/local", out _));
        Assert.Equal(0, paths.GetProperty("/api/v1/auth/login").GetProperty("post").GetProperty("security").GetArrayLength());
        Assert.Equal("SessionIdentityDto", paths.GetProperty("/api/v1/auth/session").GetProperty("get")
            .GetProperty("responses").GetProperty("200").GetProperty("content").GetProperty("application/json")
            .GetProperty("schema").GetProperty("$ref").GetString()!.Split('/').Last());
        Assert.False(paths.GetProperty("/api/v1/auth/logout").GetProperty("post").TryGetProperty("requestBody", out _));
        var mailScheme = document.RootElement.GetProperty("components").GetProperty("securitySchemes").GetProperty("trackMailLinkBearer");
        Assert.Equal("bearer", mailScheme.GetProperty("scheme").GetString());
        var messages = paths.GetProperty("/api/v1/mail-links/{linkId}/messages");
        foreach (var method in new[] { "get", "post" })
            Assert.True(Assert.Single(messages.GetProperty(method).GetProperty("security").EnumerateArray())
                .TryGetProperty("trackMailLinkBearer", out _));
        Assert.True(messages.GetProperty("post").GetProperty("responses").TryGetProperty("202", out _));
        Assert.False(paths.GetProperty("/api/v1/tracks/{trackId}/mail-links").GetProperty("post").TryGetProperty("security", out _));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Unsupported_or_missing_authentication_schemes_fail_export(bool unknownScheme)
    {
        var builder = WebApplication.CreateBuilder();
        builder.Services.AddAuthorizationBuilder().AddPolicy("test-policy", policy =>
        {
            policy.RequireAuthenticatedUser();
            if (unknownScheme) policy.AddAuthenticationSchemes("undeclared");
        });
        await using var app = builder.Build();
        app.MapGet("/api/v1/test-policy", () => Microsoft.AspNetCore.Http.TypedResults.Ok("value"))
            .RequireAuthorization("test-policy");
        Assert.Throws<InvalidOperationException>(() => OpenApiDocumentExporter.Export(app));
    }

    private static string FindRoot()
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (directory is not null && !File.Exists(Path.Combine(directory.FullName, "Perga.sln"))) directory = directory.Parent;
        return directory?.FullName ?? throw new InvalidOperationException("Repository root not found.");
    }
}

using System.Net;
using System.Text.Json;

namespace Perga.TermClient.Tests;

public sealed class ContractSmokeTests
{
    [Fact]
    public void TermClientContracts_ConstructCleanly()
    {
        var req = new TermEnsureRequest("t_1", "/bin/bash", [], "/tmp", new Dictionary<string, string>());
        var observe = new TermObserveRequest("t_1");

        Assert.Equal((ushort)120, req.Cols);
        Assert.Equal((ushort)40, req.Rows);
        Assert.Equal(150, observe.SettleMs);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task DefaultShellRequestStillWorksWithAnOlderBridge(bool created)
    {
        using var http = new HttpClient(new LegacyBridge(created));
        await using var client = new TerminalBridgeClient(http, new Uri("http://localhost"));

        var result = await client.EnsureAsync(
            new TermEnsureRequest("t_1", null, [], Path.GetTempPath(), new Dictionary<string, string>()),
            CancellationToken.None);

        Assert.Equal(created, result.Created);
        Assert.Equal(created ? "/bin/bash" : null, result.Program);
    }

    private sealed class LegacyBridge(bool created) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request, CancellationToken cancellationToken)
        {
            using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(cancellationToken));
            var parameters = body.RootElement.GetProperty("params");
            Assert.Equal("/bin/bash", parameters.GetProperty("program").GetString());
            Assert.True(parameters.GetProperty("use_account_shell").GetBoolean());
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(JsonSerializer.Serialize(new
                {
                    jsonrpc = "2.0",
                    id = 1,
                    result = new { terminal_id = "t_1", pid = 123, created }
                }))
            };
        }
    }
}

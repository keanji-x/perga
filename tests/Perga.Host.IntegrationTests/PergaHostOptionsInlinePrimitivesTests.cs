using Microsoft.Extensions.Configuration;
using Perga.Host.Configuration;

namespace Perga.Host.IntegrationTests;

public sealed class PergaHostOptionsInlinePrimitivesTests
{
    [Theory]
    [InlineData(null, false)]
    [InlineData("0", false)]
    [InlineData("false", false)]
    [InlineData("1", true)]
    [InlineData("true", true)]
    [InlineData("TRUE", true)]
    public void ReadsE3EnvironmentConfiguration(string? value, bool expected)
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["PERGA_EXP_E3_INLINE_PRIMITIVES"] = value
            })
            .Build();
        Assert.Equal(expected, PergaHostOptions.BindFrom(config, AppContext.BaseDirectory).ExpInlinePrimitives);
    }

    [Fact]
    public void ExplicitPergaOptionTakesPrecedenceOverEnvironmentConfiguration()
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Perga:ExpInlinePrimitives"] = "false",
                ["PERGA_EXP_E3_INLINE_PRIMITIVES"] = "1"
            })
            .Build();
        Assert.False(PergaHostOptions.BindFrom(config, AppContext.BaseDirectory).ExpInlinePrimitives);
    }
}

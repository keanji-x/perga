const config = require('../../.dependency-cruiser.cjs');

module.exports = {
  ...config,
  options: {
    ...config.options,
    exclude: undefined,
    tsConfig: undefined,
    enhancedResolveOptions: { ...config.options?.enhancedResolveOptions, modules: ['fixture-packages', 'node_modules'] },
  },
};

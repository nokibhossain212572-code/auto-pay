const { AsyncLocalStorage } = require('node:async_hooks');

const runtimeContext = new AsyncLocalStorage();

function getEnv(name) {
  const env = runtimeContext.getStore();
  if (env && env[name] !== undefined) return env[name];

  return process.env[name];
}

module.exports = { runtimeContext, getEnv };

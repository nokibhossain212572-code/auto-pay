import { httpServerHandler } from 'cloudflare:node';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runtimeContext } = require('./runtime.js');
const app = require('./app.js');

app.listen(3000);

const handler = httpServerHandler({ port: 3000 });

export default {
  fetch(request, env, ctx) {
    return runtimeContext.run(env, () =>
      handler.fetch(request, env, ctx)
    );
  }
};

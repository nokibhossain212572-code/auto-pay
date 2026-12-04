import { httpServerHandler } from 'cloudflare:node';
import runtime from './runtime.js';
import app from './app.js';

const { runtimeContext } = runtime;

app.listen(3000);

const handler = httpServerHandler({ port: 3000 });

export default {
  fetch(request, env, ctx) {
    return runtimeContext.run(env, () =>
      handler.fetch(request, env, ctx)
    );
  }
};

import { httpServerHandler } from 'cloudflare:node';
import runtime from './runtime.js';
import app from './app.js';
import migrations from './migrations.js';

const { runtimeContext } = runtime;
const { ensureSchema } = migrations;

app.listen(3000);

const handler = httpServerHandler({ port: 3000 });

export default {
  fetch(request, env, ctx) {
    return runtimeContext.run(env, async () => {
      const url = new URL(request.url);
      if (url.pathname === '/api/auth/admin-token-login' && request.method === 'POST') {
        await ensureSchema();
        return handleAdminTokenLogin(request);
      }
      await ensureSchema();
      return handler.fetch(request, env, ctx);
    });
  }
};

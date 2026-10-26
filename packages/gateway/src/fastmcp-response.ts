import type { Hono } from 'hono';

/** FastMCP treats custom-route HTTP 404 as "unmatched" and never reads its body.
 * Use 502 for handled OpenAI errors so the body is forwarded and its GPU lease
 * completion callback runs. Keep the original status available to clients.
 */
export function registerFastMcpResponseHandling(app: Hono): void {
  app.use('/v1/*', async (c, next) => {
    await next();
    const handled = c.req.method === 'POST' && [
      '/v1/chat/completions', '/v1/responses', '/v1/audio/speech', '/v1/embeddings',
    ].includes(c.req.path);
    if (handled && c.res.status === 404) {
      const headers = new Headers(c.res.headers);
      headers.set('x-gateway-original-status', '404');
      c.res = new Response(c.res.body, { status: 502, statusText: 'Bad Gateway', headers });
    }
  });
}

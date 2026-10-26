/** Setup-only routes, registered only on a loopback gateway and behind its normal auth middleware. */
import { Hono } from 'hono';
import { z } from 'zod';
import type { GpuCoordinator } from '@local-model-gateway/core';

const filename = z.string().min(1).max(1024).regex(/^[A-Za-z0-9._/-]+$/).refine((name) =>
  !name.startsWith('/') && name.split('/').every((part) => part && part !== '.' && part !== '..'));
const createSchema = z.object({
  model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/),
  files: z.record(filename, z.string().regex(/^sha256:[0-9a-f]{64}$/))
    .refine((files) => Object.keys(files).length > 0 && Object.keys(files).length <= 1024),
  license: z.union([z.string().max(262144), z.array(z.string().max(262144)).min(1).max(16)]).optional(),
  parameters: z.object({ num_ctx: z.number().int().positive().max(1048576).optional() }).strict().optional(),
}).strict();

export function registerAdminRoutes(app: Hono, coordinator: GpuCoordinator): void {
  app.get('/admin/runtimes/:owner/ollama/create', (context) => {
    const status = coordinator.ollamaImportStatus(context.req.param('owner'));
    context.header('Cache-Control', 'no-store');
    return status ? context.json(status) : context.json({ error: { message: 'Unknown managed runtime' } }, 404);
  });
  app.post('/admin/runtimes/:owner/ollama/create', async (context) => {
    try {
      const body = createSchema.parse(await context.req.json());
      return coordinator.importOllamaModel(context.req.param('owner'), body, context.req.raw.signal);
    } catch (error) {
      return context.json({ error: { message: error instanceof Error ? error.message : 'Invalid import request' } }, 400);
    }
  });
}

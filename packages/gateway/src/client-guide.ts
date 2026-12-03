export const CLIENT_GUIDE_PATH = '/docs';
export const CLIENT_GUIDE_RESOURCE_URI = 'gateway://docs/client-guide';

export interface DiscoveryModel {
  id: string;
  kind: 'lora' | 'managed_runtime' | 'external_upstream' | 'managed_embedding';
  context_notes?: string | null;
  context_window?: number | null;
  max_concurrency?: number;
  recommended_prompt_budget?: number | null;
  runtime_alias?: string;
  supports_audio?: boolean;
  supports_reasoning: boolean | null;
  supports_streaming: boolean;
  upstream_model?: string;
}

export interface DiscoveryManifest {
  auth_required: boolean;
  dashboard_url: string;
  default_model: string;
  documentation_url: string;
  mcp_url: string;
  models: DiscoveryModel[];
  name: string;
  openai_base_url: string;
  setup_endpoints?: { ollama_create: string };
  status_url: string;
  version: string;
}

function modelTask(model: DiscoveryModel): string {
  if (model.kind === 'managed_embedding') return 'embeddings';
  return model.supports_audio ? 'chat, audio' : 'chat';
}

function yesNo(value: boolean | null): string {
  if (value === null) return 'unknown';
  return value ? 'yes' : 'no';
}

function modelTable(models: DiscoveryModel[]): string {
  return [
    '| Model | Use | Context tokens | Recommended prompt tokens | Concurrent requests | Streaming | Reasoning |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...models.map((model) => `| ${[
      `\`${model.id}\``,
      modelTask(model),
      model.context_window ?? 'not set',
      model.recommended_prompt_budget ?? 'not set',
      model.max_concurrency ?? 'not set',
      yesNo(model.supports_streaming),
      yesNo(model.supports_reasoning),
    ].join(' | ')} |`),
  ].join('\n');
}

export function clientGuide(manifest: DiscoveryManifest, maxQueueWaitMs: number): string {
  const gateway = new URL(manifest.openai_base_url);
  const chatModels = manifest.models.filter((model) => model.kind !== 'managed_embedding');
  const exampleModel = chatModels.find((model) => model.id === manifest.default_model)?.id
    ?? chatModels[0]?.id
    ?? 'MODEL';
  const embeddingModel = manifest.models.find((model) => model.kind === 'managed_embedding')?.id;
  const audioModel = manifest.models.find((model) => model.supports_audio)?.id;
  const authHeader = manifest.auth_required ? " \\\n  -H 'Authorization: Bearer <token>'" : '';
  const notes = manifest.models
    .filter((model) => model.context_notes)
    .map((model) => `- \`${model.id}\`: ${model.context_notes}`);
  const otherModelHint = [
    ...(embeddingModel ? [`Embeddings: \`POST ${manifest.openai_base_url}/embeddings\` with \`model\` (for example \`${embeddingModel}\`) and \`input\`.`] : []),
    ...(audioModel ? [`Audio: \`POST ${manifest.openai_base_url}/audio/speech\` with \`model\` (for example \`${audioModel}\`), \`input\` and \`instructions\`. It returns WAV data without streaming.`] : []),
  ];

  return `# Local Model Gateway client guide

Version ${manifest.version}. This page is generated from the running gateway, so its addresses and models are current.

All local GPU work goes through this gateway. Do not call model servers directly.

## Connect

| Setting | Value |
| --- | --- |
| OpenAI base URL | \`${manifest.openai_base_url}\` |
| OpenAI base URL from a container on this machine | \`http://host.docker.internal:${gateway.port || '80'}/v1\` |
| MCP URL (streamable HTTP) | \`${manifest.mcp_url}\` |
| Authentication | ${manifest.auth_required
    ? '`Authorization: Bearer <token>`, using the token configured on the gateway'
    : 'none; if a client insists on an API key, use any non-empty value such as `local-model-gateway`'} |
| Default model | \`${manifest.default_model}\` |
| Status | \`${manifest.status_url}\` |
| Dashboard | \`${manifest.dashboard_url}\` |
| Machine-readable manifest | \`${gateway.origin}/.well-known/local-model-gateway.json\` |
| This guide | \`${manifest.documentation_url}\` or MCP resource \`${CLIENT_GUIDE_RESOURCE_URI}\` |

The container address needs a container runtime that forwards it to this machine, as Docker Desktop and Colima do.

## Models

Read model names from \`GET ${manifest.openai_base_url}/models\` when your service starts. Do not keep a fixed list: an unknown name is refused.

${modelTable(manifest.models)}
${notes.length > 0 ? `\n${notes.join('\n')}\n` : ''}
The context covers the prompt and the answer together. Set your client's context limit from this table, because many clients guess a larger one from the model name.

## Send a request

\`\`\`bash
curl ${manifest.openai_base_url}/chat/completions \\
  -H 'Content-Type: application/json'${authHeader} \\
  -d '{"model":"${exampleModel}","messages":[{"role":"user","content":"Hello"}],"stream":true}'
\`\`\`

\`POST ${manifest.openai_base_url}/responses\` accepts Responses API requests for the same models.
${otherModelHint.map((hint) => `\n${hint}\n`).join('')}
## Queue and loading

- Models load on demand and unload when idle. The first answer after loading or switching models takes longer, so use a client timeout of several minutes.
- Requests for another local model wait for active work to finish before the gateway switches. Models configured as a pair stay loaded together and run at the same time; \`GET /status\` lists resident models in \`loaded_models\`.
- Closing the connection does not cancel the request; it keeps running to its end. To cancel it, find its work item id with the MCP tool \`runtime_status\` and call \`cancel_runtime_request\`. Set \`max_tokens\` so an abandoned request cannot run long.
- A chat or Responses request whose last user message is only a stop phrase, such as \`stop\`, \`cancel\` or \`never mind\`, cancels every queued and running OpenAI request for that model, including requests from other clients.

These optional request fields control admission for managed models:

| Field | Meaning |
| --- | --- |
| \`priority\` | \`0\` background, \`1\` normal, \`2\` interactive. Default \`2\`. Chat, Responses and embeddings. |
| \`max_queue_wait_ms\` | Longest wait in the queue, not counting model loading. Default \`${maxQueueWaitMs}\`. |
| \`avoid_runtime_switch\` | \`true\` refuses the request with 409 instead of unloading another model. Use it for background work. Chat, Responses and embeddings. |

## Errors

Errors are JSON in the OpenAI shape, with the explanation in \`error.message\`.

| Status | Meaning | Retry |
| --- | --- | --- |
| 400 | Invalid request, unknown chat model (\`model_not_found\`) or a prompt the model server rejects as too long | No, change the request |
| 401 | Missing or wrong gateway token | No |
| 409 | \`avoid_runtime_switch\` was set and another model is loaded | Later |
| 429 | LoRA job queue is full | Later |
| 502 | With header \`x-gateway-original-status: 404\`: the model is not served on this endpoint | No |
| 503 | Model could not start, was stopped, or its server failed | Later |
| 504 | Queue wait or model loading took too long | Later |

## MCP

Connect to \`${manifest.mcp_url}\` with streamable HTTP. \`list_runtime_models\` and \`runtime_status\` show what is available, \`recommend_local_profile\` picks a model for a prompt size, and \`generate_client_config\` returns client settings.
`;
}

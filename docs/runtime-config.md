# Runtime Config

`local-model-gateway.config.yaml` is the source of truth for local runtime setup.

Six gateway settings are copied into the gateway database on first start, and
later starts read them from there: `default_model`, `max_queue`,
`max_queue_wait_ms`, `history_ttl_days`, `model_source_dir` and
`backend_timeout_ms` (`timeout_ms` in the config file). Once the database
exists, editing these in the config file or environment has no effect. Change
them with the MCP `update_config` tool, then restart the gateway.

Managed runtimes are OpenAI-compatible local services controlled by a service
script. Each runtime needs:

- `base_url`
- `health_url`
- `service_script`
- `start_args`
- `stop_args`
- `max_concurrency`
- optional `supports_audio: true` for runtimes that implement non-streaming WAV
  output at `POST /v1/audio/speech`
- optional `load_progress_path` pointing to a small JSON or text file written by
  the runtime adapter during model load
- optional context and timeout metadata for client recommendations

An engine that already serves several installed chat models can expose additional
aliases under `chat_models` without creating another runtime owner:

```yaml
runtimes:
  existing-engine:
    # Existing base_url, health_url, service_script and resource settings...
    upstream_model: installed-default-model
    chat_models:
      alternate-chat: installed-alternate-model
```

These aliases use the owner's endpoint, start/stop lifecycle, serialized GPU
lease, context/capability metadata and idle timer. Chat completions, Responses
and MCP text jobs select the mapped upstream model without restarting a healthy
engine. Discovery includes `runtime_alias`; cancellation targets the requested
chat alias, not every request sharing the owner. Aliases must be unique across
managed runtime, chat and embedding names.

Registration does not verify weights or imply simultaneous residency. Keep
unfinished models out of `chat_models` (or keep a separate runtime disabled)
until their downloads and engine compatibility are verified. The engine must
limit model residency to the host's available memory. Mapping changes require
an idle gateway restart; they do not require restarting an already healthy
managed engine. A separate engine still needs its own managed runtime entry.

Two runtimes that fit in memory together can be paired with
`can_stay_loaded_with`. Loading one no longer unloads the other, and both serve
requests at the same time, each within its own `max_concurrency`. Requests
waiting for one runtime do not hold up requests for its partner:

```yaml
runtimes:
  primary-model:
    can_stay_loaded_with: [secondary-model]
  secondary-model:
    # Existing settings...
```

Listing the pair on either runtime is enough. Every name must be another
configured runtime alias. Loading a runtime still unloads every runtime it is not
paired with, and one-shot work still unloads everything. Each paired runtime
keeps its own idle timer. Pairing does not check memory: size caches and context
so both runtimes fit with headroom. `/status` reports every resident runtime in
`loaded_models`; `loaded_model` remains the first of them.

Background setup checks can submit managed `/v1/chat/completions` or
`/v1/responses` requests with `priority: 0` and `avoid_runtime_switch: true`.
The coordinator rechecks residency when admitting the request, so a foreground
runtime that became resident while it waited is not unloaded. A conflict returns
409; retry later. Defaults remain priority 2 with runtime switching allowed.
Admission fields (`priority`, `max_queue_wait_ms`, `avoid_runtime_switch`) are
removed before proxying upstream. This guard applies to managed runtime models,
including `chat_models` aliases; it is not an admission promise for external APIs
or the legacy LoRA job path.

### Setup-only Ollama imports

A loopback gateway can expose `GET` and `POST /admin/runtimes/:owner/ollama/create`
behind the same authentication middleware as its other protected endpoints. This
is a setup API, not an OpenAI endpoint. It is disabled unless the managed runtime
has an explicit `ollama_create_models` allowlist and `max_concurrency: 1`:

```yaml
ollama_create_models:
  - installed-variant:reviewed-tag
```

`GET` performs no admission, startup, health probe or inference. For a configured
owner it returns `enabled`, `runtime_alias`, `allowed_models`, `max_concurrency`,
`context_window`, `max_queue_wait_ms` (45000), `timeout_ms`, `blob_base_url` and
`create_path`. A disabled owner returns `enabled: false` and
`blob_base_url: null`; an unknown owner returns 404. Clients must validate this
preflight before uploading large assets. The allowlist does not publish the
unfinished model in `/v1/models`.

`POST` accepts only the following fields; `files` must contain safe relative
filenames and content SHA-256 digests already present in the engine's blob store:

```json
{
  "model": "installed-variant:reviewed-tag",
  "files": {"config.json": "sha256:<64 lowercase hexadecimal characters>"},
  "license": "Preserved model license text",
  "parameters": {"num_ctx": 32768}
}
```

`license` and `parameters` are optional; license may also be a list of strings.
The only accepted parameter is `num_ctx`, which cannot exceed the configured
owner context. The gateway forces streaming and derives `/api/create` from the
configured loopback endpoint. Client URLs, `from`, `quantize`, arbitrary
parameters and a client `stream` flag are rejected.

Import admission uses priority 0 and the same residency guard as background
embeddings. Another resident runtime causes 409 without stopping it. Queued work
has a 45-second admission deadline. The owner lease remains held for the complete
NDJSON response, so its other chat/embedding work cannot overlap the import.
Client cancellation and upstream errors release admission; a normal stream must
finish with an explicit `status: "success"`. An NDJSON `error` is a failure even
when HTTP status is 200. The configured runtime timeout bounds the import.

Blob transfer is a separate asset-copy step and holds no GPU lease. It may be
interrupted by normal runtime switching; resume by checking existing blob digests.
Do not substitute a direct `/api/create` call or an idle-status snapshot for the
leased setup operation. Register a chat alias only after import and compatibility
verification. No startup or download occurs merely because the allowlist exists.

`load_progress_path` is the source used for determinate runtime percentages.

When it is absent, the dashboard shows an indeterminate loading bar with elapsed
time instead of pretending elapsed timeout is real progress. The progress file
may contain a bare model-load number (`0.42` or `42`) or JSON telemetry such as:

```json
{
  "load_phase": "loading_tensors",
  "load_progress": 0.42,
  "prefill_progress": 0.51,
  "prefill_task_id": 87,
  "prefill_tokens_done": 6147,
  "prefill_tokens_total": 12013,
  "updated_at": "2026-05-20T03:00:00Z"
}
```

The macOS launchd example parses `llama-server` stderr and writes this file.
Model-load progress is best-effort runtime telemetry because `llama-server` does
not expose one official load-percent API. Prompt prefill progress is numeric
when `llama-server` emits `prompt processing progress` log lines.

External OpenAI-compatible APIs can be listed under `openai_upstreams`; they are
passive proxies and are not part of local GPU residency management.

The dashboard Music tab lists only managed runtimes with `supports_audio: true`.
The discovery manifest publishes the same capability. Audio requests sent to a
runtime without the flag are rejected before the runtime is loaded.

LoRA adapters that should be imported at startup can be listed under
`startup_models` as `alias: ./path/to/adapter.gguf`. The default quick-start
config leaves this empty so a clean install starts without workstation-specific
model files.

Runtime adapter examples live in [Runtime Adapters](runtime-adapters.md).
The macOS launchd example is the supported workstation path; Linux systemd and
Docker files are reference-only templates that require host-specific hardening.

# ComfyUI with suprov

suprov treats a ComfyUI server as a **local, private, free provider** whose "models" are workflow templates you
choose. Callers use the OpenAI images API (`/v1/images/generations`, `/v1/images/edits`) or the generic
`/v1/workflows/run` for anything else (video, multi-output graphs). Every call goes through the gate, so it is
logged, counted and capacity-checked like any other.

## Setup

1. Run ComfyUI (default `http://127.0.0.1:8188`). suprov discovers it on that port at start-up.
2. For an instance elsewhere on your LAN, add a key with its base URL (no secret is needed):

   ```bash
   suprov keys add comfyui --base-url http://192.168.1.20:8188
   ```

   The base URL is a per-key setting. Only keys you configure can point suprov at a private address; callers
   can never supply one (see [Security](#security)).
3. Put workflow templates in `~/.suprov/workflows/*.json` (or `workflowsDir` in `config.json`) and restart.
   Each template appears as `comfyui/<template>` in `GET /v1/models`, with its tags.

## Template format

A template is a ComfyUI **API-format** graph (in ComfyUI: *Workflow → Export (API)*) plus a parameter map that
says which node input each request parameter sets. The file name (without `.json`) is the template name unless
`name` is given. See [`docs/workflows/sdxl-txt2img.json`](workflows/sdxl-txt2img.json).

| Field | Meaning |
|---|---|
| `name` | Model name (`comfyui/<name>`). Lower-case letters, digits, `.`, `_`, `-`. |
| `description` | Shown in `/v1/models`. |
| `tags` | Capability tags from the controlled vocabulary, e.g. `text-in`, `image-out`, `image-in`, `img2img`, `video-out`, `inpainting`. Routing uses these: `auto:image` picks templates tagged `image-out`. |
| `params` | `{ "<param>": { "node": "<node id>", "field": "<input name>" } }`. |
| `defaults` | Values applied when the caller omits a parameter. |
| `providers` | Optional list of provider ids the template applies to (default: every workflow-capable provider). |
| `workflow` | The API-format graph. |

Recognised parameters for the images API: `prompt`, `negative_prompt`, `seed` (random when the template maps it
and the caller omits it), `steps`, `width`/`height` (from `size`), `batch_size` (from `n`), and `image` / `mask`
for edits (uploaded to ComfyUI's `/upload/image` first). `/v1/workflows/run` accepts any parameter the template
declares; **undeclared parameters are refused**, so callers cannot rewrite arbitrary nodes (e.g. a checkpoint
path).

Templates can also be declared inline in the provider YAML under `workflows:`.

## Calling

```bash
# Image through the OpenAI images API
curl -s localhost:8787/v1/images/generations -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"model":"comfyui/sdxl-txt2img","prompt":"a lighthouse at dusk","size":"1024x768","response_format":"url"}'

# Image-to-video (e.g. a Wan i2v template tagged image-in, video-out), asynchronous
curl -s localhost:8787/v1/workflows/run -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"model":"comfyui/wan-i2v","inputs":{"prompt":"waves rolling in"},"image":"data:image/png;base64,...","wait":false}'
# → 202 { "id": "wf_…", "status": "running" }
curl -s localhost:8787/v1/workflows/runs/wf_… -H "authorization: Bearer $TOKEN"
# → { "status": "succeeded", "artifacts": [{ "url": "http://…/artifacts/…?exp=…&sig=…", "mime": "video/mp4", "kind": "video" }] }
```

Images come back as `b64_json` by default, or as a short-lived URL served by suprov with `response_format: "url"`.
Workflow artifacts are always URLs. URLs are HMAC-signed and expire after `gate.artifactTtlSec` (default 1 hour);
the signature is the only credential, so treat them as secrets while they live. Only the caller who started a run
can read its status.

## How a run executes

1. Input images are sniffed (magic bytes) and uploaded to `/upload/image`.
2. The template is instantiated with the caller's parameters and submitted to `POST /prompt` with a fresh
   `client_id`.
3. suprov listens on `/ws?clientId=…` for `executing { node: null }` / `execution_success` (or
   `execution_error`). If the websocket is unavailable it polls `/history/{prompt_id}`.
4. Outputs listed in the history entry are fetched from `/view` and returned.

## Capacity

The `queue` probe reads `GET /queue` and turns `queue_running + queue_pending` into free slots against the
provider's `limits.concurrency` (default 1; set it in a YAML override in `~/.suprov/providers/comfyui.yaml`).
When the queue is full, the router skips ComfyUI and returns `503 no_capacity` (or falls through to another
image provider for `auto:image`) instead of piling more work onto the GPU. Snapshots older than a minute are
ignored.

## Security

- **No caller graphs by default.** ComfyUI custom nodes can execute arbitrary code, so `/v1/workflows/run`
  refuses a `workflow` body unless `gate.allowCustomWorkflows: true` is set in `config.json`. Only configured
  templates run.
- **Only declared parameters.** Template instantiation refuses parameters not in `params`.
- **No caller-chosen hosts.** The ComfyUI base URL comes only from your key configuration. URLs callers put in
  requests (e.g. chat image URLs) are refused when they resolve to private, loopback, link-local or metadata
  addresses (`gate.allowPrivateUrls` to override).
- **Uploads** are size-capped (`gate.maxUploadBytes`) and must sniff as a real image.

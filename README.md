# acpview

A read-only viewer for [ACP](https://agentclientprotocol.com) (Agent Client Protocol) agent sessions. Browse past sessions and follow idle ones live, with bounded memory and a real-time streaming UI.

## Sources

| Source | What it talks to |
| --- | --- |
| **Local maki** | Spawns a local stdio ACP agent (`maki acp`) through the sidecar bridge |
| **Remote open-terminal** | An [open-terminal](https://github.com/open-webui/open-terminal) instance exposing ACP agents (REST + WebSocket), reached through the sidecar proxy |

Both use the same framed wire protocol (`auth` / `input` / `ack` / `output` / `exit` with sequence numbers and cursor-based replay), so the client code is shared.

## Run

```sh
pnpm install
pnpm dev            # vite dev server on :5173, sidecar auto-started on :5199
```

Production:

```sh
pnpm build
pnpm start          # sidecar serves dist/ and the proxies on :5199
```

Docker:

```sh
OPENTERMINAL_API_TOKEN=... docker compose up -d --build
```

The image builds the SPA in a separate stage and runs the sidecar as a
non-root user; the API token is only supplied at runtime via the compose
environment (never baked into the image). Note that the "Local maki"
source requires the `LOCAL_ACP_COMMAND` executable to exist inside the
container, which the default image does not provide.

Configuration lives in `.env` (see `.env.example`):

```
OPENTERMINAL_URL=https://maki.noon-sangak.com
OPENTERMINAL_API_TOKEN=...
ACPVIEW_PORT=5199
LOCAL_ACP_COMMAND=maki acp
```

## Architecture

```
browser (SolidJS SPA)
   │  same-origin /ot/** and /local/acp
sidecar (server/index.mjs, no framework deps)
   ├─ REST proxy → open-terminal /agents API, injecting Bearer token + ownership headers
   ├─ WS proxy   → open-terminal /agents/sessions/{id}/connect (token injected, never sent to the browser)
   └─ local bridge → spawns `maki acp` (stdio) and speaks the same frame protocol over WS
```

Key frontend pieces:

- `src/lib/framed.ts` - framed WebSocket session: sequencing, acks, cursor replay, reconnect with backoff, fatal close-code detection.
- `src/lib/acp.ts` - minimal JSON-RPC client: `initialize`, `session/list`, `session/load`, `session/close`; auto-rejects `session/request_permission` / `elicitation/create` so the viewer never blocks an agent.
- `src/lib/backend.ts` - Local/Remote adapters; remote keeps one long-lived "probe" session and replays past sessions with `session/load` on demand.
- `src/lib/timeline.ts` - converts `session/update` notifications into display blocks (message/thought/tool/plan), merging streaming chunks.
- `src/lib/registry.ts` - central store with the memory-management policy.

## Memory management

Designed for "too many sessions":

- Session **metadata** (title, cwd, timestamps) is kept for every session and rendered in a virtualized sidebar (thousands of entries are fine).
- **Hydrated streams** (full event timelines) are capped with an LRU: at most 6 sessions keep their blocks; switching to a seventh evicts the least-recently-used one, freeing its blocks. Revisiting a session replays it again from the agent.
- Each stream's block list is a bounded ring (2500 blocks); long messages consolidate chunk fragments; oversized tool outputs and inputs are truncated.
- The DOM is virtualized in both the sidebar and the timeline (only the visible window is rendered).
- Chunk updates are coalesced per session into ~60 ms batches before touching the reactive store, so streaming stays cheap.

## Notes on live viewing

ACP sessions are single-peer: while an agent session is being driven by another client (an open-webui chat, an interactive `maki` session), the viewer cannot attach to it and shows an error banner instead. Idle sessions can be attached and followed live. Viewing is strictly read-only: no `session/prompt` is ever sent, so no tokens are billed for browsing.

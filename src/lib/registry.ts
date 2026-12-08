// Central client-side state: session index (light) + hydrated streams (heavy,
// bounded count via LRU eviction). Chunk updates are coalesced before hitting
// the reactive store so high-frequency streaming stays cheap.

import { batch } from "solid-js";
import { createStore, produce, reconcile } from "solid-js/store";
import {
  Backend,
  LocalBackend,
  RemoteBackend,
  setUpdateListener,
  setStatusListener,
  type SourceKind,
} from "./backend";
import { applyUpdateToDraft, type StreamDraft } from "./timeline";
import type { AgentUpdate, SessionInfo } from "./types";
import type { FramedStatus } from "./framed";

export interface StreamState extends StreamDraft {
  sid: string;
  status: "loading" | "live" | "error";
  error?: string;
}

interface RegistryState {
  source: SourceKind;
  sessions: SessionInfo[];
  streams: Record<string, StreamState>;
  selected: string | null;
  connStatus: FramedStatus;
  connDetail: string;
  listing: boolean;
  listError: string;
}

const [reg, setReg] = createStore<RegistryState>({
  source: "local",
  sessions: [],
  streams: {},
  selected: null,
  connStatus: "idle",
  connDetail: "",
  listing: false,
  listError: "",
});

let backend: Backend | null = null;
const lastUsed = new Map<string, number>();
const pendingUpdates = new Map<string, AgentUpdate[]>();
const flushTimers = new Map<string, number>();

const MAX_HYDRATED_STREAMS = 6;
const FLUSH_MS = 60;

// ---------------------------------------------------------------------------
// Update routing (set up once)
// ---------------------------------------------------------------------------
setUpdateListener((sid, update) => routeUpdate(sid, update));
setStatusListener((kind, status, detail) => {
  if (kind !== reg.source) return;
  batch(() => {
    setReg("connStatus", status as FramedStatus);
    setReg("connDetail", detail ?? "");
  });
});

function streamOf(sid: string): StreamState | undefined {
  return (reg.streams as Record<string, StreamState | undefined>)[sid];
}

function routeUpdate(sid: string, update: AgentUpdate) {
  if (!streamOf(sid)) return;
  lastUsed.set(sid, Date.now());
  let queue = pendingUpdates.get(sid);
  if (!queue) pendingUpdates.set(sid, (queue = []));
  queue.push(update);
  if (flushTimers.has(sid)) return;
  flushTimers.set(
    sid,
    window.setTimeout(() => {
      flushTimers.delete(sid);
      const q = pendingUpdates.get(sid) ?? [];
      pendingUpdates.delete(sid);
      if (!q.length || !streamOf(sid)) return;
      setReg(
        "streams",
        sid,
        produce((draft: StreamState) => {
          for (const u of q) applyUpdateToDraft(draft, u);
        }),
      );
    }, FLUSH_MS),
  );
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
export async function init() {
  window.addEventListener("pagehide", () => {
    // Release the open-terminal session so its agent process is not kept alive.
    if (reg.source === "remote") backend?.dispose();
  });
  await setSource(reg.source);
}

export function setSource(kind: SourceKind): Promise<void> {
  backend?.dispose();
  backend = null;
  // Drop all hydrated streams; they belong to the old connection.
  setReg(
    "streams",
    reconcile({}),
  );
  setReg("selected", null);
  setReg("connStatus", "idle");
  setReg("connDetail", "");
  setReg("source", kind);
  backend = kind === "local" ? new LocalBackend("~") : new RemoteBackend();
  return refreshSessions();
}

export async function refreshSessions() {
  if (!backend) return;
  setReg("listing", true);
  setReg("listError", "");
  try {
    const sessions = await backend.listSessions();
    sessions.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
    setReg("sessions", reconcile(sessions));
  } catch (err) {
    setReg("listError", err instanceof Error ? err.message : String(err));
  } finally {
    setReg("listing", false);
  }
}

export async function selectSession(sid: string) {
  const meta = reg.sessions.find((s) => s.sessionId === sid);
  if (!meta) return;
  batch(() => {
    setReg("selected", sid);
    setReg("connDetail", "");
  });
  lastUsed.set(sid, Date.now());
  evictStreams(sid);
  if (streamOf(sid)) return;

  setReg("streams", sid, {
    sid,
    blocks: [],
    trimmed: 0,
    eventCount: 0,
    status: "loading",
  });
  try {
    await backend!.load(sid, meta.cwd || "/");
    if (streamOf(sid)?.sid === sid) {
      setReg("streams", sid, "status", "live");
    }
  } catch (err: any) {
    if (streamOf(sid)?.sid === sid) {
      setReg("streams", sid, "status", "error");
      setReg("streams", sid, "error", err instanceof Error ? err.message : String(err));
    }
  }
}

function evictStreams(keepSid: string) {
  const loaded = Object.values(reg.streams);
  if (loaded.length < MAX_HYDRATED_STREAMS) return;
  const candidates = loaded
    .filter((s) => s.sid !== keepSid)
    .sort((a, b) => (lastUsed.get(a.sid) ?? 0) - (lastUsed.get(b.sid) ?? 0));
  const evictCount = loaded.length - MAX_HYDRATED_STREAMS + 1;
  const doomed = candidates.slice(0, evictCount);
  if (!doomed.length) return;
  setReg(
    "streams",
    produce((draft: Record<string, StreamState>) => {
      for (const s of doomed) {
        delete draft[s.sid];
        pendingUpdates.delete(s.sid);
        lastUsed.delete(s.sid);
      }
    }),
  );
}

export function state() {
  return reg;
}

export function currentBackend(): Backend | null {
  return backend;
}

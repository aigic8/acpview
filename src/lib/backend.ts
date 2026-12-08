// Backend adapters that hand out an AcpConn:
//  - local: sidecar bridge that spawns a stdio ACP agent (e.g. `maki acp`)
//  - remote: open-terminal instance (proxied via sidecar /ot, token injected there)

import { AcpConn } from "./acp";
import { FramedSession } from "./framed";
import type { AgentUpdate, SessionInfo } from "./types";

export type SourceKind = "local" | "remote";

const OT_BASE = "/ot";
const REMOTE_PROVIDER = "acp-maki";

// Registry subscribes to session/update notifications and connection status
// coming from any backend connection.
let updateListener: ((sessionId: string, update: AgentUpdate) => void) | null = null;
let statusListener: ((kind: SourceKind, status: string, detail?: string) => void) | null = null;
export function setUpdateListener(fn: typeof updateListener) {
  updateListener = fn;
}
export function setStatusListener(fn: typeof statusListener) {
  statusListener = fn;
}
function dispatchUpdate(sessionId: string, update: AgentUpdate) {
  updateListener?.(sessionId, update);
}
function dispatchStatus(kind: SourceKind, status: string, detail?: string) {
  statusListener?.(kind, status, detail);
}

function viewerId(): string {
  let v = localStorage.getItem("acpview.viewer-id");
  if (!v) {
    v = crypto.randomUUID();
    localStorage.setItem("acpview.viewer-id", v);
  }
  return v;
}

function remoteHeaders(): Record<string, string> {
  return { "x-user-id": "acpview", "x-session-id": viewerId() };
}

export abstract class Backend {
  abstract readonly kind: SourceKind;
  protected abstract create(): Promise<AcpConn>;
  protected conn: AcpConn | null = null;
  protected connecting: Promise<AcpConn> | null = null;

  /** Connection, initialized (initialize handshake done). */
  ensure(): Promise<AcpConn> {
    if (this.conn) return Promise.resolve(this.conn);
    this.connecting ??= this.create()
      .then(async (c: AcpConn) => {
        await c.ensure();
        this.conn = c;
        this.connecting = null;
        return c;
      })
      .catch((err: unknown) => {
        this.connecting = null;
        throw err;
      });
    return this.connecting!;
  }

  async listSessions(): Promise<SessionInfo[]> {
    const c = await this.ensure();
    try {
      return await c.listSessions();
    } catch {
      // Connection may have died (agent exited); rebuild once.
      if (this.conn === c) this.conn = null;
      const fresh = await this.ensure();
      return await fresh.listSessions();
    }
  }

  async load(sessionId: string, cwd: string) {
    const c = await this.ensure();
    return c.loadSession(sessionId, cwd);
  }

  abstract dispose(): void;
}

// ---------------------------------------------------------------------------
// Local: spawn `maki acp` (or whatever LOCAL_ACP_COMMAND is) via the sidecar.
// ---------------------------------------------------------------------------
export class LocalBackend extends Backend {
  readonly kind: SourceKind = "local" as const;
  private cwd: string;

  constructor(cwd: string) {
    super();
    this.cwd = cwd;
  }

  protected create(): Promise<AcpConn> {
    const url = `/local/acp?cwd=${encodeURIComponent(this.cwd)}`;
    const framed = new FramedSession(url, {
      token: "local",
      reconnect: true,
      onOutput: () => {},
    });
    return Promise.resolve(
      new AcpConn(framed, { onUpdate: dispatchUpdate, onStatus: (s, d) => dispatchStatus(this.kind, s, d) }),
    );
  }

  dispose() {
    this.conn?.dispose();
    this.conn = null;
  }
}

// ---------------------------------------------------------------------------
// Remote: open-terminal. One long-lived "probe" session per viewer; viewing a
// past session is a session/load on the same connection. On dispose we delete
// the open-terminal session, which also kills the spawned agent process.
// ---------------------------------------------------------------------------
export class RemoteBackend extends Backend {
  readonly kind: SourceKind = "remote" as const;
  private otSessionId: string | null = null;
  private disposed = false;

  protected async create(): Promise<AcpConn> {
    if (this.disposed) throw new Error("backend disposed");
    let connectUrl: string;
    if (this.otSessionId) {
      connectUrl = this.wsUrl(this.otSessionId);
    } else {
      const created = await fetch(`${OT_BASE}/agents/${REMOTE_PROVIDER}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...remoteHeaders() },
        body: JSON.stringify({ request_id: crypto.randomUUID() }),
      });
      if (!created.ok) {
        const detail = await created.text().catch(() => "");
        throw new Error(`failed to create remote session (${created.status}): ${detail.slice(0, 200)}`);
      }
      const body = (await created.json()) as { id: string };
      this.otSessionId = body.id;
      connectUrl = this.wsUrl(body.id);
    }
    const framed = new FramedSession(connectUrl, {
      token: "@sidecar", // replaced by the sidecar with the real API token
      reconnect: true,
      onOutput: () => {},
    });
    return new AcpConn(framed, {
      onUpdate: dispatchUpdate,
      onStatus: (s, d) => dispatchStatus(this.kind, s, d),
    });
  }

  private wsUrl(id: string) {
    return `${OT_BASE}/agents/sessions/${encodeURIComponent(id)}/connect`;
  }

  /** Ensure + list, tolerating a dead probe session (creates a new one). */
  async listSessions(): Promise<SessionInfo[]> {
    try {
      return await super.listSessions();
    } catch (err: any) {
      // Probe session may have been reaped; reset and retry once.
      if (err?.message?.includes("timed out") || err?.message?.includes("connection")) {
        this.resetProbe();
        return await super.listSessions();
      }
      throw err;
    }
  }

  private resetProbe() {
    this.conn?.dispose();
    this.conn = null;
    // leave otSessionId: reconnect may still work if the session is alive;
    // create() falls back to a fresh POST only when needed
  }

  dispose() {
    this.disposed = true;
    const id = this.otSessionId;
    this.conn?.dispose();
    this.conn = null;
    this.otSessionId = null;
    if (id) {
      fetch(`${OT_BASE}/agents/sessions/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: remoteHeaders(),
        keepalive: true,
      }).catch(() => {});
    }
  }
}

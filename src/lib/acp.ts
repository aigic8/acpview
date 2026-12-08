// Minimal ACP (Agent Client Protocol) JSON-RPC client over a FramedSession.
// Read-only usage: initialize, session/list, session/load, session/close.
// We never send session/prompt, so no costs are incurred by viewing.

import type {
  AgentUpdate,
  InitializeResult,
  JsonRpcMessage,
  SessionInfo,
  SessionNewResult,
} from "./types";
import { FramedSession, type FramedStatus } from "./framed";

export interface AcpHandlers {
  onUpdate?: (sessionId: string, update: AgentUpdate) => void;
  onStatus?: (status: FramedStatus, detail?: string) => void;
}

export class AcpConn {
  private framed: FramedSession;
  private handlers: AcpHandlers;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: number }>();
  private ready: Promise<void> | null = null;
  agentInfo: { name?: string; version?: string } | null = null;

  constructor(framed: FramedSession, handlers: AcpHandlers = {}) {
    this.framed = framed;
    this.handlers = handlers;
    framed.opts.onOutput = (line) => this.handleLine(line);
    const prevStatus = framed.opts.onStatus;
    framed.opts.onStatus = (s, d) => {
      prevStatus?.(s, d);
      if (s === "error" || s === "exit" || s === "closed") {
        for (const p of this.pending.values()) p.reject(new Error(d ?? "connection lost"));
        this.pending.clear();
        this.ready = null;
      }
      this.handlers.onStatus?.(s, d);
    };
  }

  /** Connect + initialize (idempotent). */
  ensure(): Promise<void> {
    if (!this.ready) {
      this.ready = (async () => {
        this.framed.connect();
        await this.waitForOpen();
        const res = await this.request<InitializeResult>("initialize", {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        });
        this.agentInfo = res.agentInfo ?? null;
      })();
      this.ready.catch(() => {});
    }
    return this.ready;
  }

  private waitForOpen(): Promise<void> {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const check = () => {
        if (this.framed.status === "open") return resolve();
        if (this.framed.status === "error" || this.framed.status === "exit" || this.framed.status === "closed") {
          return reject(new Error("connection failed"));
        }
        if (Date.now() - started > 15_000) return reject(new Error("connection timed out"));
        setTimeout(check, 50);
      };
      check();
    });
  }

  private handleLine(line: string) {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof msg.id !== "undefined" && typeof msg.method === "string") {
      // Server -> client request (e.g. session/request_permission).
      this.replyRequest(msg.id, msg.method, msg.params);
      return;
    }
    if (typeof msg.id !== "undefined" && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(Number(msg.id));
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(Number(msg.id));
        if (msg.error) p.reject(new Error(`${msg.error.message ?? "request failed"}`));
        else p.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method === "string" && msg.method === "session/update") {
      const params = msg.params as { sessionId?: string; update?: AgentUpdate } | undefined;
      if (params?.sessionId && params.update) {
        this.handlers.onUpdate?.(params.sessionId, params.update);
      }
    }
  }

  private replyRequest(id: string | number, method: string, _params: unknown) {
    // Viewer is passive: reject permission requests so the agent never hangs.
    if (method === "session/request_permission") {
      const params = _params as { options?: { optionId: string; kind?: string }[] } | undefined;
      const options = params?.options ?? [];
      const reject = options.find((o) => o.kind === "reject_once") ?? options[0];
      this.framed.sendInput(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: { outcome: { outcome: reject ? "selected" : "cancelled", optionId: reject?.optionId } },
        }) + "\n",
      );
      return;
    }
    if (method === "elicitation/create") {
      this.framed.sendInput(JSON.stringify({ jsonrpc: "2.0", id, result: { action: "cancel" } }) + "\n");
      return;
    }
    this.framed.sendInput(
      JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }) + "\n",
    );
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 120_000): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.framed.sendInput(JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} }) + "\n");
    });
  }

  listSessions(): Promise<SessionInfo[]> {
    return this.request<{ sessions: SessionInfo[] }>("session/list", {}).then((r) => r.sessions ?? []);
  }

  /** Load (replay) a persisted session. Resolves when replay has finished. */
  loadSession(sessionId: string, cwd: string): Promise<SessionNewResult> {
    return this.request<SessionNewResult>(
      "session/load",
      { sessionId, cwd, mcpServers: [] },
      180_000,
    );
  }

  closeSession(sessionId: string): Promise<void> {
    return this.request("session/close", { sessionId }, 15_000).then(() => undefined);
  }

  get status(): FramedStatus {
    return this.framed.status;
  }

  dispose() {
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
    this.framed.dispose();
  }
}

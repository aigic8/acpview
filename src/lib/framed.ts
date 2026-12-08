// Framed JSONL-over-WebSocket session used by both open-terminal
// (/agents/sessions/{id}/connect) and the local sidecar bridge (/local/acp).
//
// Frame types (one JSON object per WS message):
//   client -> server: {"type":"auth","token":string,"cursor":number}
//                     {"type":"input","sequence":n,"data":"<line>\n"}
//                     {"type":"ack","sequence":n}
//                     {"type":"eof"}
//   server -> client: {"type":"ack","sequence":n}
//                     {"type":"output","sequence":n,"data":"<line>\n"}
//                     {"type":"exit","code":n,"error":string|null}
//
// Output frames carry strictly increasing sequences starting at 1; we ack
// each one with our cursor so the server can replay missed lines after a
// reconnect (auth frame carries the cursor).

export type FramedStatus =
  | "idle"
  | "connecting"
  | "open"
  | "reconnecting"
  | "closed"
  | "exit"
  | "error";

export interface FramedOptions {
  token: string;
  onOutput: (line: string) => void;
  onExit?: (code: number | null, error: string | null) => void;
  onStatus?: (status: FramedStatus, detail?: string) => void;
  /** Auto-reconnect with cursor replay (unless the agent exited). */
  reconnect?: boolean;
}

// Close codes that mean "do not reconnect".
const FATAL_CODES = new Set([4400, 4401, 4409, 4004]);

export class FramedSession {
  private ws: WebSocket | undefined;
  private cursor = 0;
  private nextInputSeq = 1;
  private pendingInput = new Map<number, string>();
  private wantClose = false;
  private retries = 0;
  opts: FramedOptions;
  private url: string;
  private disposed = false;

  status: FramedStatus = "idle";
  exitInfo: { code: number | null; error: string | null } | null = null;

  constructor(url: string, opts: FramedOptions) {
    this.url = url;
    this.opts = opts;
  }

  connect() {
    if (this.disposed) return;
    this.setStatus(this.retries > 0 ? "reconnecting" : "connecting");
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onopen = () => {
      this.retries = 0;
      this.send({ type: "auth", token: this.opts.token, cursor: this.cursor });
      // Replay any input frames the server has not acked yet.
      for (const [seq, data] of this.pendingInput) {
        this.send({ type: "input", sequence: seq, data });
      }
      this.setStatus("open");
    };
    ws.onmessage = (ev) => {
      const frame = safeParse(String(ev.data));
      if (!frame) return;
      this.handleFrame(frame);
    };
    ws.onclose = (ev) => {
      this.ws = undefined;
      if (this.disposed || this.wantClose) {
        this.setStatus("closed");
        return;
      }
      if (this.exitInfo) {
        this.setStatus("exit");
        return;
      }
      const fatal = FATAL_CODES.has(ev.code);
      if (fatal || !this.opts.reconnect || this.retries >= 5) {
        this.setStatus("error", `connection closed (code ${ev.code}${ev.reason ? `: ${ev.reason}` : ""})`);
        return;
      }
      this.retries++;
      setTimeout(() => this.connect(), Math.min(1000 * this.retries, 4000));
    };
    ws.onerror = () => {
      // close event follows; nothing to do here
    };
  }

  private handleFrame(frame: any) {
    switch (frame.type) {
      case "ack": {
        this.pendingInput.delete(Number(frame.sequence));
        break;
      }
      case "output": {
        const seq = Number(frame.sequence);
        if (seq !== this.cursor + 1) {
          this.setStatus("error", `output gap: got ${seq}, expected ${this.cursor + 1}`);
          this.closeNow();
          return;
        }
        this.cursor = seq;
        this.send({ type: "ack", sequence: seq });
        if (typeof frame.data === "string" && frame.data.trim() !== "") {
          this.opts.onOutput(frame.data);
        }
        break;
      }
      case "exit": {
        this.exitInfo = { code: frame.code ?? null, error: frame.error ?? null };
        this.closeNow();
        this.opts.onExit?.(this.exitInfo.code, this.exitInfo.error);
        break;
      }
      default:
        break;
    }
  }

  /** Send one data line (should end with "\n"). Queued until acked. */
  sendInput(data: string) {
    const seq = this.nextInputSeq++;
    this.pendingInput.set(seq, data);
    this.send({ type: "input", sequence: seq, data });
    return seq;
  }

  sendEof() {
    this.send({ type: "eof" });
  }

  private send(obj: unknown) {
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  private setStatus(s: FramedStatus, detail?: string) {
    this.status = s;
    this.opts.onStatus?.(s, detail);
  }

  /** Close without waiting for remote close. */
  closeNow() {
    this.wantClose = true;
    this.ws?.close();
    this.ws = undefined;
  }

  dispose() {
    this.disposed = true;
    this.closeNow();
  }
}

function safeParse(s: string): any | null {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

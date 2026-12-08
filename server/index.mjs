#!/usr/bin/env node
// acpview sidecar.
// - Serves the built SPA from dist/ (production mode).
// - Proxies /ot/** to an open-terminal instance (REST + WebSocket),
//   injecting the API token so it never reaches the browser.
// - Bridges /local/acp to a local stdio ACP agent (e.g. `maki acp`)
//   using the same framed wire protocol as open-terminal.
import { homedir } from "node:os";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { readFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// --- minimal .env loader (does not override existing env) ---
try {
  for (const line of readFileSync(path.join(ROOT, ".env"), "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim();
  }
} catch {}

const PORT = Number(process.env.ACPVIEW_PORT ?? 5199);
const HOST = process.env.ACPVIEW_HOST ?? "127.0.0.1";
const OT_URL = (process.env.OPENTERMINAL_URL ?? "https://maki.noon-sangak.com").replace(/\/+$/, "");
const OT_TOKEN = process.env.OPENTERMINAL_API_TOKEN ?? "";
const LOCAL_ACP_COMMAND = process.env.LOCAL_ACP_COMMAND ?? "maki acp";
const MAX_LINE = 16 * 1024 * 1024; // matches open-terminal framing limit
const REPLAY_LINES = 8192; // local bridge replay window (output lines)

// ---------------------------------------------------------------------------
// REST proxy for open-terminal
// ---------------------------------------------------------------------------
const HOP_HEADERS = new Set([
  "host", "connection", "keep-alive", "transfer-encoding", "upgrade",
  "proxy-authenticate", "proxy-authorization", "te", "trailer",
]);
const REQ_STRIP = new Set([...HOP_HEADERS, "origin", "referer", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "accept-encoding", "content-length"]);
const RES_STRIP = new Set([...HOP_HEADERS, "set-cookie", "content-length", "content-encoding"]);

async function proxyRest(req, res, upstreamPath) {
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!REQ_STRIP.has(k) && v != null) headers[k] = v;
  }
  headers["authorization"] = `Bearer ${OT_TOKEN}`;
  const body = ["GET", "HEAD", "DELETE"].includes(req.method)
    ? undefined
    : await readBody(req);
  try {
    const upstream = await fetch(`${OT_URL}${upstreamPath}`, {
      method: req.method,
      headers,
      body,
      signal: AbortSignal.timeout(120_000),
    });
    const resHeaders = {};
    upstream.headers.forEach((v, k) => {
      if (!RES_STRIP.has(k)) resHeaders[k] = v;
    });
    res.writeHead(upstream.status, resHeaders);
    let fullBody = "";
    if (upstream.body) {
      const reader = upstream.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        fullBody += chunk.toString("utf8");
        res.write(chunk);
      }
    }
    res.end();
    // Track ownership headers for later WS upgrades to the created session.
    const mDel = upstreamPath.match(/^\/agents\/sessions\/([^/]+)$/);
    if (mDel && req.method === "DELETE" && upstream.ok) otOwnership.delete(decodeURIComponent(mDel[1]));
    const m = upstreamPath.match(/^\/agents\/[^/]+\/sessions$/);
    if (m && upstream.ok && req.method === "POST") {
      try {
        const created = JSON.parse(fullBody);
        if (created?.id) {
          otOwnership.set(created.id, {
            user: req.headers["x-user-id"] ?? "single",
            chat: req.headers["x-session-id"] ?? "",
          });
        }
      } catch {}
    }
  } catch (err) {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ detail: `upstream error: ${err.message}` }));
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// ---------------------------------------------------------------------------
// Static SPA serving
// ---------------------------------------------------------------------------
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml",
  ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".map": "application/json",
};

function serveStatic(req, res) {
  let p = new URL(req.url, "http://x").pathname;
  if (p === "/") p = "/index.html";
  const file = path.join(ROOT, "dist", path.normalize(p).replace(/^([/\\])+/, ""));
  if (!file.startsWith(path.join(ROOT, "dist")) || !existsSync(file) || !statSync(file).isFile()) {
    // SPA fallback
    const index = path.join(ROOT, "dist", "index.html");
    if (!existsSync(index)) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("dist/ not built. Run `pnpm build` first.");
      return;
    }
    res.writeHead(200, { "content-type": MIME[".html"] });
    res.end(readFileSync(index));
    return;
  }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" });
  res.end(readFileSync(file));
}

// open-terminal validates x-user-id / x-session-id ownership on the WebSocket
// upgrade too; browsers cannot set custom WS headers, so we remember them from
// the session creation request and replay them on the upgrade.
const otOwnership = new Map(); // open-terminal session id -> { user, chat }

const server = createServer((req, res) => {
  const pathname = new URL(req.url, "http://x").pathname;
  if (pathname.startsWith("/ot/") || pathname === "/ot") {
    if (!OT_URL || !OT_TOKEN) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "OPENTERMINAL_URL / OPENTERMINAL_API_TOKEN not configured in .env" }));
      return;
    }
    proxyRest(req, res, pathname === "/ot" ? "/" : pathname.slice(3));
    return;
  }
  if (pathname === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", remote: Boolean(OT_URL && OT_TOKEN), localCommand: LOCAL_ACP_COMMAND }));
    return;
  }
  serveStatic(req, res);
});

// ---------------------------------------------------------------------------
// WebSocket proxy: /ot/** -> open-terminal
// ---------------------------------------------------------------------------
function parseJson(msg) {
  try { return JSON.parse(msg.toString()); } catch { return null; }
}

function pipeFramed(client, upstream, { queue = [] } = {}) {
  let closed = false;
  const finish = (ws, code, reason) => {
    if (closed) return;
    closed = true;
    try { ws.close(code, reason); } catch { ws.terminate(); }
  };

  const forwardClientFrame = (data, isBinary) => {
    if (upstream.readyState !== WebSocket.OPEN) {
      queue.push({ data, isBinary });
      return;
    }
    upstream.send(data, { binary: isBinary });
  };

  client.on("message", forwardClientFrame);
  upstream.on("message", (data, isBinary) => {
    if (client.readyState !== WebSocket.OPEN) return;
    client.send(data, { binary: isBinary });
  });
  client.on("close", (code, reason) => finish(upstream, code, reason));
  upstream.on("close", (code, reason) => finish(client, code, reason));
  client.on("error", () => finish(upstream, 1011, "client error"));
  upstream.on("error", () => finish(client, 1011, "upstream error"));

  for (const { data, isBinary } of queue.splice(0)) {
    if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
    else queue.push({ data, isBinary });
  }
}

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_LINE });

server.on("upgrade", (req, socket, head) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname.startsWith("/ot/")) {
    if (!OT_URL || !OT_TOKEN) { socket.destroy(); return; }
    const sidFromPath = u.pathname.match(/\/agents\/sessions\/([^/]+)\/connect/)?.[1] ?? "";
    wss.handleUpgrade(req, socket, head, (client) => {
      // open-terminal requires the first frame to be auth, so we wait for it,
      // then connect upstream lazily with the token injected. Client frames
      // that race ahead of the upstream handshake are buffered.
      const queue = [];
      let upstream = null;
      client.on("message", (data, isBinary) => {
        const frame = parseJson(data);
        if (!upstream) {
          if (!frame || frame.type !== "auth") {
            try { client.close(4400, "auth frame expected"); } catch { client.terminate(); }
            return;
          }
          frame.token = OT_TOKEN;
          const upstreamUrl = `${OT_URL.replace(/^http/, "ws")}${req.url.slice(3)}`;
          const upstreamHeaders = {};
          for (const [k, v] of Object.entries(req.headers)) {
            const skip = HOP_HEADERS.has(k)
              || ["cookie", "sec-websocket-key", "sec-websocket-extensions", "sec-websocket-version", "sec-websocket-protocol", "authorization", "host"].includes(k);
            if (!skip && v) upstreamHeaders[k] = v;
          }
          upstreamHeaders["authorization"] = `Bearer ${OT_TOKEN}`;
          const owned = otOwnership.get(sidFromPath);
          if (owned) {
            upstreamHeaders["x-user-id"] = owned.user;
            upstreamHeaders["x-session-id"] = owned.chat;
          }
          upstream = new WebSocket(upstreamUrl, { headers: upstreamHeaders, maxPayload: MAX_LINE });
          upstream.on("open", () => {
            upstream.send(JSON.stringify(frame));
            pipeFramed(client, upstream, { queue });
          });
          upstream.on("error", (err) => {
            try { client.close(1011, `upstream error: ${err.message}`); } catch { client.terminate(); }
          });
          return;
        }
        if (upstream.readyState !== WebSocket.OPEN) queue.push({ data, isBinary });
        // once open, pipeFramed's own listener handles forwarding
      });
    });
    return;
  }
  if (u.pathname === "/local/acp") {
    wss.handleUpgrade(req, socket, head, (client) => localBridge(client, u.searchParams));
    return;
  }
  socket.destroy();
});

// ---------------------------------------------------------------------------
// Local stdio ACP agent bridge (same frame protocol as open-terminal)
// Frames: {type:"auth",token,cursor} {type:"input",sequence,data}
//         {type:"ack",sequence} {type:"output",sequence,data} {type:"exit",code,error}
// ---------------------------------------------------------------------------
function localBridge(client, params) {
  let agent = null;
  let inputSeq = 0;
  let outSeq = 0;
  const replay = []; // {sequence, data} output window
  const cwdParam = params.get("cwd") || "~";
  const cwd = cwdParam === "~" ? homedir() : cwdParam;
  let authed = false;
  let closed = false;

  const finish = () => {
    if (closed) return;
    closed = true;
    try { client.close(); } catch { client.terminate(); }
  };

  const spawnAgent = () => {
    const [cmd, ...args] = LOCAL_ACP_COMMAND.split(/\s+/);
    agent = spawn(cmd, args, { cwd, env: process.env, stdio: ["pipe", "pipe", "ignore"] });
    let buf = "";
    agent.stdout.setEncoding("utf8");
    agent.stdout.on("data", (chunk) => {
      buf += chunk;
      if (buf.length > MAX_LINE) { agent.kill(); return; }
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx + 1); // keep trailing newline like open-terminal
        buf = buf.slice(idx + 1);
        if (line.trim() === "") continue;
        const sequence = ++outSeq;
        replay.push({ sequence, data: line });
        while (replay.length > REPLAY_LINES) replay.shift();
        if (client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify({ type: "output", sequence, data: line }));
        }
      }
    });
    agent.on("close", (code) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify({ type: "exit", code, error: code === 0 ? null : "agent exited" }));
      }
      finish();
    });
    agent.on("error", (err) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify({ type: "exit", code: 1, error: `spawn failed: ${err.message}` }));
      }
      finish();
    });
  };

  client.on("message", (data) => {
    const frame = parseJson(data);
    if (!frame || typeof frame !== "object") return;
    if (frame.type === "auth") {
      if (authed) return;
      authed = true;
      spawnAgent();
      const cursor = Number(frame.cursor ?? 0);
      for (const entry of replay) {
        if (entry.sequence > cursor && client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify({ type: "output", sequence: entry.sequence, data: entry.data }));
        }
      }
      return;
    }
    if (frame.type === "input") {
      const sequence = Number(frame.sequence);
      if (!agent || agent.stdin.destroyed || sequence > inputSeq + 1) {
        client.send(JSON.stringify({ type: "ack", sequence }));
        return;
      }
      inputSeq = Math.max(inputSeq, sequence);
      agent.stdin.write(String(frame.data).replace(/\n+$/, "") + "\n");
      client.send(JSON.stringify({ type: "ack", sequence }));
      return;
    }
    if (frame.type === "eof" && agent) agent.stdin.end();
  });

  client.on("close", () => {
    if (agent) {
      agent.removeAllListeners("close");
      agent.on("close", finish);
      agent.kill("SIGTERM");
      setTimeout(() => { try { agent.kill("SIGKILL"); } catch {} }, 2000).unref();
    }
    finish();
  });
}

server.listen(PORT, HOST, () => {
  console.log(`[acpview] sidecar on http://${HOST}:${PORT}`);
  console.log(`[acpview] remote open-terminal: ${OT_URL ? OT_URL : "(not configured)"}`);
  console.log(`[acpview] local acp command: ${LOCAL_ACP_COMMAND}`);
});

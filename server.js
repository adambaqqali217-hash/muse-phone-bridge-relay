/**
 * Muse Phone Bridge — Relay (v1)
 *
 * A dumb pipe between exactly one phone and exactly one CLI.
 *
 *  - HTTP:  GET /health  ->  {"ok":true}   (never the token)
 *  - WS:    /  — first message must be {"type":"hello","role":...,"token":...}
 *           bad token        -> close 4401
 *           second same role -> close 4409
 *           good hello       -> {"type":"hello_ok","role":"<role>"}
 *  - Afterwards every JSON message is forwarded verbatim to the peer of the
 *    opposite role, EXCEPT heartbeats, which are consumed for liveness only.
 *  - A CLI command received while no phone is connected is answered with
 *    {"type":"error","code":"phone_offline"}.
 *
 * The token comes from the BRIDGE_TOKEN environment variable only — it is
 * never read from a file, never logged, and never sent to any client.
 *
 * Protocol: ../PROTOCOL.md
 */

'use strict';

const http = require('node:http');
const { WebSocketServer, WebSocket } = require('ws');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const PORT = Number.parseInt(process.env.PORT || '8080', 10);
const TOKEN = process.env.BRIDGE_TOKEN || '';

if (!TOKEN) {
  console.error('[relay] FATAL: BRIDGE_TOKEN is not set. Refusing to start.');
  process.exit(1);
}

// A peer that sends nothing (no message, no heartbeat) for this long is
// considered dead and its socket is closed so a fresh client can take the slot.
const STALE_AFTER_MS = 120_000;
const SWEEP_INTERVAL_MS = 30_000;

// Close codes (see PROTOCOL.md §1).
const CLOSE_BAD_TOKEN = 4401;
const CLOSE_ROLE_TAKEN = 4409;
const CLOSE_STALE = 4400;

// ---------------------------------------------------------------------------
// Logging (never log the token or message bodies that may contain it)
// ---------------------------------------------------------------------------

function log(level, msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [relay] [${level}] ${msg}`);
}

// ---------------------------------------------------------------------------
// Peer registry — at most one phone and one CLI
// ---------------------------------------------------------------------------

/** @type {Map<'phone'|'cli', { ws: WebSocket, lastSeen: number, addr: string }>} */
const peers = new Map();

function peerLabel(role, addr) {
  return `${role} (${addr})`;
}

function setPeer(role, ws, addr) {
  peers.set(role, { ws, lastSeen: Date.now(), addr });
  log('info', `${peerLabel(role, addr)} connected`);
}

function removePeer(role, ws) {
  const entry = peers.get(role);
  if (entry && entry.ws === ws) {
    peers.delete(role);
    log('info', `${peerLabel(role, entry.addr)} disconnected`);
  }
}

function otherRole(role) {
  return role === 'phone' ? 'cli' : 'phone';
}

// ---------------------------------------------------------------------------
// Message handling
// ---------------------------------------------------------------------------

/** Send a JSON object as a single text frame; never throws. */
function sendJson(ws, obj) {
  if (ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch (err) {
    log('error', `send failed: ${err.message}`);
    return false;
  }
}

/**
 * Handle one parsed message from an authenticated peer.
 * Returns nothing; forwards verbatim to the opposite role where applicable.
 */
function handleMessage(role, ws, msg) {
  const peer = peers.get(role);
  if (peer) peer.lastSeen = Date.now();

  if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) {
    log('warn', `ignoring non-object message from ${role}`);
    return;
  }

  // Heartbeats are liveness only — consumed here, never forwarded.
  if (msg.type === 'heartbeat') return;

  const other = peers.get(otherRole(role));

  // A CLI command with no phone connected gets a local answer, not silence.
  if (!other && role === 'cli' && msg.type === 'cmd') {
    log('info', `cli cmd "${msg.action || '?'}" answered phone_offline (no phone)`);
    sendJson(ws, { type: 'error', code: 'phone_offline' });
    return;
  }

  if (!other) {
    // Phone with no CLI, or a non-cmd message with no peer: drop silently.
    log('info', `dropping ${msg.type || '?'} from ${role} (no ${otherRole(role)} connected)`);
    return;
  }

  // Dumb pipe: forward the original text verbatim (no re-serialisation, so
  // field order and unknown fields survive untouched).
  if (other.ws.readyState === WebSocket.OPEN) {
    try {
      other.ws.send(msg._raw);
    } catch (err) {
      log('error', `forward to ${otherRole(role)} failed: ${err.message}`);
    }
  }
}

/**
 * Authenticate the first message of a new connection.
 * On success returns the role; on failure closes the socket and returns null.
 */
function authenticate(ws, raw, addr) {
  let msg;
  try {
    msg = JSON.parse(raw.toString('utf8'));
  } catch {
    log('warn', `first message from ${addr} is not valid JSON — closing 4401`);
    ws.close(CLOSE_BAD_TOKEN, 'first message must be a hello');
    return null;
  }

  if (!msg || typeof msg !== 'object' || msg.type !== 'hello') {
    log('warn', `first message from ${addr} is not a hello — closing 4401`);
    ws.close(CLOSE_BAD_TOKEN, 'first message must be a hello');
    return null;
  }

  // Constant-time-ish comparison; the token is never logged.
  const tokenOk =
    typeof msg.token === 'string' &&
    msg.token.length === TOKEN.length &&
    Buffer.from(msg.token).equals(Buffer.from(TOKEN));
  if (!tokenOk) {
    log('warn', `bad token from ${addr} (role=${msg.role || '?'}) — closing 4401`);
    ws.close(CLOSE_BAD_TOKEN, 'bad token');
    return null;
  }

  if (msg.role !== 'phone' && msg.role !== 'cli') {
    log('warn', `unknown role "${msg.role}" from ${addr} — closing 4401`);
    ws.close(CLOSE_BAD_TOKEN, 'unknown role');
    return null;
  }

  if (peers.has(msg.role)) {
    log('warn', `second ${msg.role} from ${addr} rejected — closing 4409`);
    ws.close(CLOSE_ROLE_TAKEN, `a ${msg.role} is already connected`);
    return null;
  }

  setPeer(msg.role, ws, addr);
  sendJson(ws, { type: 'hello_ok', role: msg.role });
  return msg.role;
}

// ---------------------------------------------------------------------------
// HTTP + WebSocket server
// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'not_found' }));
});

const wss = new WebSocketServer({ server, path: '/' });

wss.on('connection', (ws, req) => {
  const addr = req.socket.remoteAddress || 'unknown';
  let role = null; // null until the hello handshake succeeds
  let authed = false;

  ws.on('message', (raw) => {
    if (!authed) {
      role = authenticate(ws, raw, addr);
      if (role) authed = true;
      return;
    }

    // Keep the original text for verbatim forwarding; parse only to decide
    // routing (heartbeat vs. forward vs. phone_offline answer). A valid JSON
    // scalar/array is not a message — ignore it, never crash on it.
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      log('warn', `malformed JSON from ${role} — ignored`);
      return;
    }
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) {
      log('warn', `non-object JSON from ${role} — ignored`);
      return;
    }
    msg._raw = raw.toString('utf8');
    handleMessage(role, ws, msg);
  });

  ws.on('close', (code, reason) => {
    if (authed && role) {
      removePeer(role, ws);
    } else {
      log('info', `unauthenticated connection from ${addr} closed (${code})`);
    }
  });

  ws.on('error', (err) => {
    log('error', `socket error (${role || 'unauthenticated'}, ${addr}): ${err.message}`);
  });
});

// Sweep: drop peers silent for longer than STALE_AFTER_MS so their slot frees.
setInterval(() => {
  const now = Date.now();
  for (const [role, entry] of peers) {
    if (now - entry.lastSeen > STALE_AFTER_MS) {
      log('warn', `${peerLabel(role, entry.addr)} stale (${Math.round((now - entry.lastSeen) / 1000)}s silent) — closing`);
      try { entry.ws.close(CLOSE_STALE, 'stale connection'); } catch { /* already gone */ }
      peers.delete(role);
    }
  }
}, SWEEP_INTERVAL_MS).unref();

server.on('error', (err) => {
  log('error', `server error: ${err.message}`);
  process.exit(1);
});

server.listen(PORT, () => {
  log('info', `listening on port ${PORT} (health: GET /health, ws: /)`);
});

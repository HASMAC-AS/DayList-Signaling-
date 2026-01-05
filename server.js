/**
 * Minimal WebRTC signaling server (WebSocket-based).
 *
 * - Clients connect to:  ws(s)://HOST/ws?room=myRoom[&token=...]
 * - Server broadcasts any received JSON message to other peers in the same room,
 *   and automatically tags it with { from: <socketId> }.
 * - Global auth key (AUTH_KEY env var) blocks all access unless ?auth_key=... is set.
 * - Optional shared token (SIGNALING_TOKEN env var) can protect the WebSocket endpoint.
 *
 * Notes:
 * - This is "signaling only" — media flows peer-to-peer.
 * - Room membership is stored in-memory. If you scale to multiple instances,
 *   you'll need a shared backplane (Redis/pubsub) for cross-instance rooms.
 */

'use strict';

const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const WebSocket = require('ws');

const PORT = Number(process.env.PORT || 3000);
const SIGNALING_TOKEN = (process.env.SIGNALING_TOKEN || '').trim();
const AUTH_KEY = (process.env.AUTH_KEY || '').trim();
const MAX_PAYLOAD_BYTES = Number(process.env.MAX_PAYLOAD_BYTES || 256 * 1024); // 256 KiB
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS || 30_000);

/** @type {Map<string, Set<WebSocket>>} */
const rooms = new Map();

function safeRoom(input) {
  const room = (input || 'default').trim();
  // Allow common safe chars; collapse others to '-'
  const cleaned = room.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64);
  return cleaned || 'default';
}

function roomSet(room) {
  let set = rooms.get(room);
  if (!set) {
    set = new Set();
    rooms.set(room, set);
  }
  return set;
}

function removeFromRoom(ws) {
  const room = ws.__room;
  if (!room) return;
  const set = rooms.get(room);
  if (!set) return;
  set.delete(ws);
  if (set.size === 0) rooms.delete(room);
}

function peersInRoom(room) {
  const set = rooms.get(room);
  if (!set) return [];
  const out = [];
  for (const peer of set) {
    if (peer.readyState === WebSocket.OPEN && peer.__id) out.push(peer.__id);
  }
  return out;
}

function broadcast(room, data, exceptWs) {
  const set = rooms.get(room);
  if (!set) return;
  for (const peer of set) {
    if (peer === exceptWs) continue;
    if (peer.readyState !== WebSocket.OPEN) continue;
    try {
      peer.send(data);
    } catch (_) {
      // Ignore per-socket send errors; heartbeat will clean up.
    }
  }
}

function jsonSend(ws, obj) {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(obj));
}

function isAuthorized(urlObj) {
  if (!AUTH_KEY) return true;
  const key = (urlObj.searchParams.get('auth_key') || '').trim();
  return key && key === AUTH_KEY;
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (!isAuthorized(u)) {
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Unauthorized');
    return;
  }

  if (u.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      ts: new Date().toISOString(),
      rooms: rooms.size,
    }));
    return;
  }

  if (u.pathname === '/' || u.pathname === '/info') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(
      [
        'WebRTC Signaling Server (WebSocket)',
        '',
        'Connect:',
        '  ws(s)://HOST/ws?room=myRoom',
        '',
        'Auth key (required if AUTH_KEY is set):',
        '  ws(s)://HOST/ws?room=myRoom&auth_key=YOUR_AUTH_KEY',
        '',
        'Optional auth token:',
        '  ws(s)://HOST/ws?room=myRoom&token=YOUR_TOKEN',
        '',
        'Health:',
        '  GET /healthz',
        '',
      ].join('\n')
    );
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

const wss = new WebSocket.Server({
  noServer: true,
  maxPayload: MAX_PAYLOAD_BYTES,
});

wss.on('connection', (ws, request, urlObj) => {
  ws.__id = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
  ws.__room = safeRoom(urlObj.searchParams.get('room'));
  ws.__client = (urlObj.searchParams.get('client') || '').trim().slice(0, 64);
  ws.isAlive = true;

  // Add to room
  roomSet(ws.__room).add(ws);

  // Hello to new socket with peers
  jsonSend(ws, {
    type: 'welcome',
    id: ws.__id,
    room: ws.__room,
    peers: peersInRoom(ws.__room).filter(p => p !== ws.__id),
  });

  // Notify others
  broadcast(ws.__room, JSON.stringify({
    type: 'peer-joined',
    id: ws.__id,
    client: ws.__client || undefined,
    room: ws.__room,
  }), ws);

  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (buf, isBinary) => {
    // Accept JSON (preferred). If not JSON, forward as {type:'message', data:'...'}
    let msg;
    try {
      const txt = isBinary ? buf.toString('utf8') : buf.toString('utf8');
      msg = JSON.parse(txt);
    } catch (_) {
      msg = { type: 'message', data: isBinary ? buf.toString('base64') : buf.toString('utf8') };
    }

    // Basic shape
    if (typeof msg !== 'object' || msg === null) msg = { type: 'message', data: String(msg) };
    const out = Object.assign({}, msg, {
      from: ws.__id,
      room: ws.__room,
    });

    // Optional direct routing: { to: "<peerId>", ... }
    const to = typeof msg.to === 'string' ? msg.to : null;
    if (to) {
      const set = rooms.get(ws.__room);
      if (set) {
        for (const peer of set) {
          if (peer.readyState === WebSocket.OPEN && peer.__id === to) {
            peer.send(JSON.stringify(out));
            return;
          }
        }
      }
      // If target not found, tell sender (best-effort)
      jsonSend(ws, { type: 'error', code: 'PEER_NOT_FOUND', to, room: ws.__room });
      return;
    }

    // Broadcast to everyone else in room
    broadcast(ws.__room, JSON.stringify(out), ws);
  });

  ws.on('close', () => {
    removeFromRoom(ws);
    broadcast(ws.__room, JSON.stringify({
      type: 'peer-left',
      id: ws.__id,
      room: ws.__room,
    }), ws);
  });

  ws.on('error', () => {
    // Errors are expected on disconnects; cleanup happens on 'close'
  });
});

server.on('upgrade', (req, socket, head) => {
  try {
    const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (!isAuthorized(u)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    if (u.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    if (SIGNALING_TOKEN) {
      const token = (u.searchParams.get('token') || '').trim();
      if (!token || token !== SIGNALING_TOKEN) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, u);
    });
  } catch (e) {
    socket.destroy();
  }
});

// Heartbeat to clean up dead sockets
const interval = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      try { ws.terminate(); } catch (_) {}
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
}, HEARTBEAT_MS);

server.on('close', () => clearInterval(interval));

server.listen(PORT, () => {
  console.log(`[signaling] listening on :${PORT}`);
  console.log(`[signaling] ws endpoint: /ws?room=...`);
  console.log(`[signaling] token auth: ${SIGNALING_TOKEN ? 'ENABLED' : 'disabled'}`);
  console.log(`[signaling] auth_key gate: ${AUTH_KEY ? 'ENABLED' : 'disabled'}`);
});

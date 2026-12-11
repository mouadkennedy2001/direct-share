'use strict';
/**
 * Signaling + presence server (Node.js + Socket.io)
 * - Relays WebRTC SDP/ICE for P2P file transfer (files never touch the server)
 * - "Nearby" presence for AirDrop-like LAN discovery (same server = nearby)
 */
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_FILE_SIZE = Number(process.env.MAX_FILE_SIZE || 2 * 1024 * 1024 * 1024);
const MAX_PEERS = Math.max(2, Math.min(8, Number(process.env.MAX_PEERS || 2)));
const MAX_SDP_BYTES = 64 * 1024;
const MAX_ROOMS = Number(process.env.MAX_ROOMS || 1000);
const ROOM_TTL_MS = Number(process.env.ROOM_TTL_MS || 2 * 60 * 60 * 1000);
const ROOM_CODE_RE = /^[A-Za-z0-9-]{8,36}$/;
const NAME_RE = /^[\p{L}\p{N} _.\-]{1,32}$/u;
const IS_PROD = process.env.NODE_ENV === 'production';
const TRUST_PROXY = process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

const JOIN_WINDOW_MS = 5 * 60 * 1000;
const JOIN_MAX_FAILURES = 10;

function scryptAsync(password, salt, keylen) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, (err, derived) => (err ? reject(err) : resolve(derived)));
  });
}
async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = (await scryptAsync(password, salt, 64)).toString('hex');
  return { salt, hash };
}
async function verifyPassword(password, stored) {
  if (!stored) return true;
  const candidate = await scryptAsync(password || '', stored.salt, 64);
  const expected = Buffer.from(stored.hash, 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

/** @type {Map<string, {peers:Set<string>, password:{salt:string,hash:string}|null, encrypt:boolean, createdAt:number, meta?:any}>} */
const rooms = new Map();
/** @type {Map<string, {count:number, first:number}>} */
const joinFailures = new Map();
/** @type {Map<string, {id:string,name:string,platform:string,mode:string,ts:number}>} */
const presence = new Map();

function clientIp(socket) {
  if (TRUST_PROXY) {
    const xff = socket.handshake.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  }
  return socket.handshake.address || 'unknown';
}
function tooManyFailures(ip) {
  const rec = joinFailures.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.first > JOIN_WINDOW_MS) { joinFailures.delete(ip); return false; }
  return rec.count >= JOIN_MAX_FAILURES;
}
function noteFailure(ip) {
  const now = Date.now();
  const rec = joinFailures.get(ip);
  if (!rec || now - rec.first > JOIN_WINDOW_MS) joinFailures.set(ip, { count: 1, first: now });
  else rec.count++;
}
function clearFailures(ip) { joinFailures.delete(ip); }

function rateLimited(socket, bucket = 'window', max = 60) {
  const now = Date.now();
  socket.data[bucket] = (socket.data[bucket] || []).filter((t) => now - t < 1000);
  if (socket.data[bucket].length >= max) return true;
  socket.data[bucket].push(now);
  return false;
}

function validSignalPayload(p) {
  if (!p || typeof p !== 'object') return false;
  try { if (JSON.stringify(p).length > MAX_SDP_BYTES) return false; } catch { return false; }
  if (typeof p.type === 'string') {
    return (p.type === 'offer' || p.type === 'answer') && typeof p.sdp === 'string';
  }
  if (typeof p.candidate === 'string' && p.candidate.length <= 2048) {
    const midOk = p.sdpMid === null || p.sdpMid === undefined || typeof p.sdpMid === 'string';
    const idxOk = p.sdpMLineIndex === null || p.sdpMLineIndex === undefined ||
      (typeof p.sdpMLineIndex === 'number' && Number.isFinite(p.sdpMLineIndex));
    return midOk && idxOk;
  }
  return false;
}

function originAllowed(origin, host) {
  if (!origin) return true;
  if (ALLOWED_ORIGINS.length) return ALLOWED_ORIGINS.includes(origin);
  // Allow same-host and any LAN/local origin by default (AirDrop-like LAN use).
  try {
    const u = new URL(origin);
    if (host && u.host === host) return true;
    const h = u.hostname;
    if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true;
    if (/^(192.168.|10.|172.(1[6-9]|2d|3[0-1]).)/.test(h)) return true;
    // allow if server is bound publicly with no explicit allowlist (self-hosted)
    if (!IS_PROD) return true;
    return false;
  } catch { return false; }
}

function lanAddresses() {
  const out = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) out.push({ name, address: net.address });
    }
  }
  return out;
}

function publicPresence() {
  return Array.from(presence.values()).map((p) => ({ id: p.id, name: p.name, platform: p.platform, ts: p.ts }));
}

function broadcastPresence() {
  io.emit('presence:list', { peers: publicPresence() });
}

const app = express();
app.disable('x-powered-by');
if (TRUST_PROXY) app.set('trust proxy', 1);

const useHttps = !!(process.env.SSL_KEY && process.env.SSL_CERT);
let server;
if (useHttps) {
  const https = require('https');
  server = https.createServer({ key: fs.readFileSync(process.env.SSL_KEY), cert: fs.readFileSync(process.env.SSL_CERT) }, app);
  console.log('[https] TLS enabled');
} else {
  server = http.createServer(app);
}

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  if (IS_PROD) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src 'self' https://fonts.gstatic.com data:; connect-src 'self' ws: wss: http: https:; img-src 'self' blob: data:; " +
    "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'"
  );
  next();
});

app.get('/config.js', (req, res) => {
  const iceServers = [{ urls: process.env.STUN_URL || 'stun:stun.l.google.com:19302' }];
  if (process.env.TURN_URL) {
    iceServers.push({ urls: process.env.TURN_URL, username: process.env.TURN_USERNAME || '', credential: process.env.TURN_PASSWORD || '' });
  }
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http');
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  res.setHeader('Cache-Control', 'no-store');
  res.type('application/javascript').send(
    `window.__APP_CONFIG__ = ${JSON.stringify({ iceServers, maxFileSize: MAX_FILE_SIZE, maxPeers: MAX_PEERS, mode: IS_PROD ? 'online' : 'auto', lan: lanAddresses(), baseUrl: proto + '://' + host })};`
  );
});

app.get('/api/info', (req, res) => {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http');
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  res.json({ ok: true, name: 'direct-share', version: '2.0.0', mode: IS_PROD ? 'online' : 'lan', port: PORT, urls: lanAddresses().map((a) => `http://${a.address}:${PORT}`), baseUrl: proto + '://' + host });
});

app.get('/vendor/socket.io.js', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(path.join(__dirname, '..', 'node_modules', 'socket.io-client', 'dist', 'socket.io.js'));
});

app.use(express.static(path.join(__dirname, '..', 'public'), {
  index: 'index.html',
  dotfiles: 'ignore',
  setHeaders(res, filePath) {
    if (/\.(css|js|svg|woff2?|png|webmanifest)$/.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=3600');
    else if (/\.html$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
  },
}));

app.get('/health', (req, res) => res.json({ ok: true }));
app.use((req, res) => res.status(404).json({ ok: false, error: 'not_found' }));

const io = new Server(server, {
  cors: { origin: true }, // enforced by allowRequest below
  maxHttpBufferSize: 64 * 1024,
  pingInterval: 25000,
  pingTimeout: 20000,
  allowRequest: (req, cb) => {
    if (originAllowed(req.headers.origin, req.headers.host)) return cb(null, true);
    cb('origin_not_allowed', false);
  },
});

io.on('connection', (socket) => {
  socket.data.room = null;
  socket.data.pending = false;
  socket.data.name = null;
  const ip = clientIp(socket);
  const err = (code, message) => socket.emit('room:error', { code, message });

  // ----- Presence (AirDrop-like nearby) -----
  socket.on('presence:hello', (payload = {}) => {
    if (rateLimited(socket, 'presenceWindow', 10)) return;
    const name = String((payload && payload.name) || '').trim().slice(0, 32) || ('Device-' + socket.id.slice(0, 4));
    const safeName = NAME_RE.test(name) ? name : name.replace(/[^\p{L}\p{N} _.\-]/gu, '').slice(0, 32) || ('Device-' + socket.id.slice(0, 4));
    const platform = String((payload && payload.platform) || '').slice(0, 40);
    socket.data.name = safeName;
    presence.set(socket.id, { id: socket.id, name: safeName, platform, ts: Date.now() });
    socket.emit('presence:self', { id: socket.id, name: safeName });
    broadcastPresence();
  });

  socket.on('presence:list', () => {
    if (rateLimited(socket, 'plistWindow', 10)) return;
    socket.emit('presence:list', { peers: publicPresence() });
  });

  socket.on('presence:leave', () => {
    presence.delete(socket.id);
    socket.data.name = null;
    broadcastPresence();
  });

  // Ask a nearby peer to receive files: create an ephemeral room and invite them
  socket.on('presence:request', (payload = {}) => {
    if (rateLimited(socket, 'preqWindow', 10)) return;
    const targetId = String(payload.targetId || '');
    if (!targetId || targetId === socket.id) return;
    const target = io.sockets.sockets.get(targetId);
    if (!target) return socket.emit('presence:error', { code: 'notFound', message: 'Peer not found' });
    if (socket.data.room || target.data.room) return socket.emit('presence:error', { code: 'busy', message: 'Peer is busy' });
    const code = crypto.randomUUID();
    rooms.set(code, { peers: new Set([socket.id]), password: null, encrypt: true, createdAt: Date.now(), meta: { from: socket.id, to: targetId } });
    socket.data.room = code;
    socket.join(code);
    target.emit('presence:incoming', { from: { id: socket.id, name: socket.data.name || 'Peer' }, room: code });
    socket.emit('presence:pending', { to: { id: targetId, name: target.data.name || 'Peer' }, room: code });
  });

  socket.on('presence:accept', async (payload = {}) => {
    if (rateLimited(socket, 'paccWindow', 10)) return;
    const code = String(payload.room || '').trim();
    const room = rooms.get(code);
    if (!room) return socket.emit('presence:error', { code: 'notFound', message: 'Request expired' });
    if (room.meta && room.meta.to !== socket.id) return socket.emit('presence:error', { code: 'notForYou', message: 'Not for you' });
    if (socket.data.room) return socket.emit('presence:error', { code: 'busy', message: 'Already in room' });
    if (room.peers.size >= MAX_PEERS) return socket.emit('presence:error', { code: 'full', message: 'Room full' });
    room.peers.add(socket.id);
    socket.data.room = code;
    socket.join(code);
    socket.emit('room:joined', { code, peers: room.peers.size, encrypt: room.encrypt !== false });
    socket.to(code).emit('peer:joined', { peers: room.peers.size });
  });

  socket.on('presence:decline', (payload = {}) => {
    const code = String(payload.room || '').trim();
    const room = rooms.get(code);
    if (!room || (room.meta && room.meta.to !== socket.id)) return;
    socket.to(code).emit('presence:declined', { room });
    // clean up room creator
    for (const peerId of room.peers) {
      const peer = io.sockets.sockets.get(peerId);
      if (peer) { peer.leave(code); peer.data.room = null; }
    }
    rooms.delete(code);
  });

  // ----- Rooms (link/code mode) -----
  socket.on('room:create', async (payload = {}) => {
    if (!payload || typeof payload !== 'object') return err('invalidCode', 'Invalid request');
    if (socket.data.pending) return err('rateLimited', 'Please wait');
    if (rateLimited(socket, 'createWindow', 5)) return err('rateLimited', 'Too many requests');
    if (socket.data.room) return err('alreadyInRoom', 'Already in a room');
    if (rooms.size >= MAX_ROOMS) return err('serverBusy', 'Server busy');
    const raw = typeof payload.password === 'string' ? payload.password.slice(0, 256) : '';
    const encrypt = payload.encrypt !== false;
    socket.data.pending = true;
    try {
      const stored = raw ? await hashPassword(raw) : null;
      if (socket.data.room) return err('alreadyInRoom', 'Already in a room');
      if (rooms.size >= MAX_ROOMS) return err('serverBusy', 'Server busy');
      const code = crypto.randomUUID();
      rooms.set(code, { peers: new Set([socket.id]), password: stored, encrypt, createdAt: Date.now() });
      socket.data.room = code;
      socket.join(code);
      socket.emit('room:created', { code, url: `${code}`, encrypt });
    } catch {
      err('serverBusy', 'Could not create room');
    } finally { socket.data.pending = false; }
  });

  socket.on('room:join', async (payload = {}) => {
    if (!payload || typeof payload !== 'object') return err('invalidCode', 'Invalid request');
    if (rateLimited(socket, 'joinWindow', 10)) return err('rateLimited', 'Too many requests');
    if (socket.data.pending) return err('rateLimited', 'Please wait');
    if (socket.data.room) return err('alreadyInRoom', 'Already in a room');
    if (tooManyFailures(ip)) return err('tooManyAttempts', 'Too many attempts');
    const code = String(payload.code || '').trim();
    if (!ROOM_CODE_RE.test(code)) { noteFailure(ip); return err('invalidCode', 'Invalid room code'); }
    const room = rooms.get(code);
    if (!room) { noteFailure(ip); return err('notFound', 'Room not found'); }
    const password = typeof payload.password === 'string' ? payload.password.slice(0, 256) : '';
    socket.data.pending = true;
    try {
      if (!(await verifyPassword(password, room.password))) { noteFailure(ip); return err('wrongPassword', 'Wrong password'); }
      const current = rooms.get(code);
      if (!current) { noteFailure(ip); return err('notFound', 'Room not found'); }
      if (socket.data.room) return err('alreadyInRoom', 'Already in a room');
      if (current.peers.size >= MAX_PEERS) return err('full', 'Room is full');
      clearFailures(ip);
      current.peers.add(socket.id);
      socket.data.room = code;
      socket.join(code);
      socket.emit('room:joined', { code, peers: current.peers.size, encrypt: current.encrypt !== false });
      socket.to(code).emit('peer:joined', { peers: current.peers.size });
    } catch { err('serverBusy', 'Could not join'); }
    finally { socket.data.pending = false; }
  });

  const relay = (event) => (payload) => {
    if (rateLimited(socket, 'signalWindow', 120)) return;
    const code = socket.data.room;
    if (!code || !validSignalPayload(payload)) return;
    socket.to(code).emit(event, payload);
  };
  socket.on('signal:offer', relay('signal:offer'));
  socket.on('signal:answer', relay('signal:answer'));
  socket.on('signal:ice', relay('signal:ice'));

  const leave = () => {
    const code = socket.data.room;
    if (!code) return;
    const room = rooms.get(code);
    socket.data.room = null;
    if (room) {
      room.peers.delete(socket.id);
      if (room.peers.size === 0) rooms.delete(code);
      else socket.to(code).emit('peer:left', { peers: room.peers.size });
    }
    socket.leave(code);
  };
  socket.on('room:leave', leave);
  socket.on('disconnect', () => {
    leave();
    if (presence.has(socket.id)) { presence.delete(socket.id); broadcastPresence(); }
  });
});

const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.createdAt > ROOM_TTL_MS) {
      rooms.delete(code);
      io.to(code).emit('room:error', { code: 'notFound', message: 'Session expired' });
      io.in(code).socketsLeave(code);
    }
  }
  for (const [ip, rec] of joinFailures) {
    if (now - rec.first > JOIN_WINDOW_MS) joinFailures.delete(ip);
  }
  // stale presence
  for (const [id, p] of presence) {
    if (now - p.ts > 5 * 60 * 1000) presence.delete(id);
  }
}, 60 * 1000);
sweeper.unref();

function start(port = PORT, host = HOST) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      const actual = server.address().port;
      console.log(`Direct Share server: http://localhost:${actual}`);
      const addrs = lanAddresses();
      if (addrs.length) {
        console.log('LAN URLs (share with devices on same network):');
        addrs.forEach((a) => console.log(`  http://${a.address}:${actual}`));
      }
      console.log(`MAX_FILE_SIZE=${MAX_FILE_SIZE}  MAX_PEERS=${MAX_PEERS}  TURN=${process.env.TURN_URL ? 'on' : 'off (STUN only)'}`);
      resolve(actual);
    });
  });
}

function shutdown() { clearInterval(sweeper); io.close(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); }

if (require.main === module) {
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`\nPort ${PORT} is in use. Try: PORT=${PORT + 1} npm start\n`);
      process.exit(1);
    }
    throw e;
  });
  start().catch((e) => { console.error(e); process.exit(1); });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { app, server, rooms, presence, hashPassword, verifyPassword, validSignalPayload, originAllowed, lanAddresses, start, io };

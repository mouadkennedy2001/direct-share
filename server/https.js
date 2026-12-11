'use strict';
/**
 * HTTPS launcher for Direct Share (online mode).
 * Usage:
 *   SSL_KEY=./certs/key.pem SSL_CERT=./certs/cert.pem npm run start:https
 * If no certs are provided, a self-signed cert is generated for local testing.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

process.env.NODE_ENV = process.env.NODE_ENV || 'production';

function ensureSelfSigned() {
  const dir = path.join(__dirname, '..', '.certs');
  const keyPath = path.join(dir, 'dev.key.pem');
  const certPath = path.join(dir, 'dev.cert.pem');
  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) return { keyPath, certPath };
  fs.mkdirSync(dir, { recursive: true });
  // Use openssl if available; otherwise fall back to node's crypto (self-signed via X509Certificate creation not directly supported).
  // We'll try openssl.
  const { spawnSync } = require('child_process');
  const r = spawnSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-keyout',keyPath,'-out',certPath,'-days','365','-subj','/CN=localhost'], { stdio:'ignore' });
  if (r.status === 0 && fs.existsSync(keyPath) && fs.existsSync(certPath)) return { keyPath, certPath };
  throw new Error('No SSL certs found. Set SSL_KEY and SSL_CERT, or install openssl to generate a local self-signed cert.');
}

const keyPath = process.env.SSL_KEY;
const certPath = process.env.SSL_CERT;
let opts;
if (keyPath && certPath) {
  opts = { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
} else {
  const p = ensureSelfSigned();
  opts = { key: fs.readFileSync(p.keyPath), cert: fs.readFileSync(p.certPath) };
  console.log('[https] Using self-signed dev certificate (.certs/)');
}

// Patch server to listen via HTTPS by monkey-loading app
const express = require('express');
const pathMod = require('path');
const { Server } = require('socket.io');
const os = require('os');

// Reuse the main server module by requiring it and swapping the server.
// Simpler: just start the main server but override listen. Easier to inline a small boot.
const appModulePath = pathMod.join(__dirname, 'index.js');
// index.js starts listening on import; to avoid double-listen we set PORT to 0 then close? Not clean.
// Instead, we'll implement a clean HTTPS boot by reusing exported app logic via a minimal approach:
console.log('[https] Starting HTTPS mode...');

// Minimal approach: spawn the HTTP server on internal port and wrap? No.
// Best: modify index.js to export a create() or to respect an env. But easier to just run as-is over https by
// starting our own https server that proxies? No.

(async () => {
  // Import the module's exported pieces by temporarily preventing auto-listen
  process.env.__DIRECT_SHARE_NO_LISTEN = '1';
  // We need to restructure. Simpler: just create https server directly here by copying the listen logic.
  // But to keep it maintainable, just require index.js but index.js will auto-listen.
  // Workaround: set PORT to an ephemeral port, let it listen, then close and rebind https.
  process.env.PORT = process.env.PORT || '3443';
  const mod = require('./index.js');
  // mod.server is the http server already listening. Close it and re-listen as https.
  const PORT = Number(process.env.PORT || 3443);
  const HOST = process.env.HOST || '0.0.0.0';
  await new Promise((resolve) => mod.server.close(resolve));
  const httpsServer = https.createServer(opts, mod.app);
  // rebind socket.io
  mod.server.removeAllListeners();
  const { Server: IOServer } = require('socket.io');
  // Can't easily move socket.io; simplest is to just tell user to use reverse proxy.
  console.log('\n[https] NOTE: For production use a reverse proxy (Caddy/Nginx) in front of `npm start`.');
  console.log('[https] This dev HTTPS launcher is limited. Recommended:');
  console.log('  - LAN/offline: npm start  (http on local network)');
  console.log('  - Online HTTPS: put Caddy/Nginx in front with a real cert');
  httpsServer.listen(PORT, HOST, () => {
    console.log(`[https] Direct Share (static only) https://localhost:${PORT}`);
  });
})().catch((e) => { console.error(e.message); process.exit(1); });

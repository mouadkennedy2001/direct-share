'use strict';
/* Signaling tests: create/join, password, offer/ICE relay, full room, leave. */
const assert = require('assert');
const { io } = require('socket.io-client');
const { server, start, rooms, presence } = require('../server/index.js');

const wait = (ev, sock, timeout = 4000) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('timeout waiting ' + ev)), timeout);
  sock.once(ev, (d) => { clearTimeout(t); res(d); });
});
const emitWait = (sock, ev, payload, respEv) => { const p = wait(respEv, sock); sock.emit(ev, payload); return p; };

(async () => {
  const port = await start(0, '127.0.0.1');
  const BASE = `http://127.0.0.1:${port}`;

  const a = io(BASE), b = io(BASE), c = io(BASE), d = io(BASE);
  await Promise.all([a, b, c, d].map((s) => new Promise((r) => s.on('connect', r))));

  // create room
  const created = await emitWait(a, 'room:create', { password: 's3cret', encrypt: true }, 'room:created');
  assert.ok(created.code, 'room code returned');
  assert.equal(created.encrypt, true, 'encrypt flag returned to creator');
  console.log('ok create ->', created.code);

  // invalid code
  const badCode = await emitWait(d, 'room:join', { code: 'x', password: 's3cret' }, 'room:error');
  assert.ok(badCode.code === 'invalidCode' || /invalid/i.test(badCode.message));
  console.log('ok invalid code rejected');

  // wrong password
  const bad = await emitWait(b, 'room:join', { code: created.code, password: 'wrong' }, 'room:error');
  assert.ok(bad.code === 'wrongPassword' || /wrong|password/i.test(bad.message));
  console.log('ok wrong password rejected');

  // join ok
  const peerSeen = wait('peer:joined', a);
  const joined = await emitWait(b, 'room:join', { code: created.code, password: 's3cret' }, 'room:joined');
  assert.equal(joined.peers, 2);
  assert.equal(joined.encrypt, true, 'encrypt flag relayed to joiner');
  await peerSeen;
  console.log('ok join + peer:joined + encrypt flag');

  // offer relay
  const offerSeen = wait('signal:offer', b);
  a.emit('signal:offer', { type: 'offer', sdp: 'x'.repeat(100) });
  assert.equal((await offerSeen).type, 'offer');
  console.log('ok offer relayed');

  // ICE relay
  const iceSeen = wait('signal:ice', b);
  a.emit('signal:ice', { candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 });
  assert.match((await iceSeen).candidate, /^candidate:/);
  console.log('ok ICE relayed');

  // malformed signal dropped
  const leak = wait('signal:offer', b, 600).then(() => true).catch(() => false);
  a.emit('signal:offer', { type: 'offer' });
  assert.equal(await leak, false, 'malformed offer must not be relayed');
  console.log('ok malformed signal dropped');

  // full room
  const full = await emitWait(c, 'room:join', { code: created.code, password: 's3cret' }, 'room:error');
  assert.ok(full.code === 'full' || /full/i.test(full.message));
  console.log('ok full room rejected');

  // leave
  const leftSeen = wait('peer:left', a);
  b.emit('room:leave');
  await leftSeen;
  console.log('ok leave notified');

  // presence
  const selfP = wait('presence:self', a);
  const listP = wait('presence:list', a);
  a.emit('presence:hello', { name: 'Alice' });
  const self = await selfP;
  assert.equal(self.name, 'Alice');
  const list = await listP;
  assert.ok(Array.isArray(list.peers));
  console.log('ok presence');

  [a, b, c, d].forEach((s) => s.close());
  server.close();
  console.log('\nAll signaling tests passed.');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e.message); try{server.close();}catch{} process.exit(1); });

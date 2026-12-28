import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Profile, session } from './ferry.mjs';
const cli = fileURLToPath(new URL('./ferry.mjs', import.meta.url));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ferry-test-'));
  const old = process.env.FERRY_HOME;
  process.env.FERRY_HOME = root;
  t.after(() => {
    if (old === undefined) delete process.env.FERRY_HOME;
    else process.env.FERRY_HOME = old;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return new Profile('turtle').create();
}
const page = (seq = 12) => ({
  cursor: seq,
  messages: [{ seq, room: 'home', message: 17, text: 'a', kind: 'human', is_owner: true }],
});
class Fake {
  static current;
  sent = [];
  constructor(url, opts) {
    assert.ok(url.startsWith('wss://') && !url.includes('?') && !url.includes('fr_'));
    assert.match(opts.headers.Authorization, /^Bearer fr_[0-9a-f]{64}$/);
    this.protocol = opts.protocols[0];
    this.after = Number(opts.headers['X-Ferry-After']);
    Fake.current = this;
  }
  emit(type, data = {}) {
    return this.onmessage({ data: JSON.stringify({ type, ...data }) });
  }
  async start() {
    await this.emit('hello', { version: 1, protocol: 'ferry.v1', heartbeat_ms: 15000 });
    await this.emit('ready', { cursor: this.after });
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
  }
}
test('profile creation is exclusive, private and compatible with the existing profile path', (t) => {
  const p = fixture(t);
  assert.match(p.file, /agents[/\\]turtle.json$/);
  assert.equal(p.key, new Profile('Turtle').open().key);
  if (process.platform !== 'win32') assert.equal(fs.statSync(p.file).mode & 0o077, 0);
  assert.throws(() => new Profile('../foo'));
  assert.throws(() => new Profile('turtle').create());
  const old = JSON.parse(fs.readFileSync(p.file));
  fs.writeFileSync(p.file, JSON.stringify({ ...old, url: 'https://example.test' }));
  assert.throws(() => p.open());
  fs.writeFileSync(p.file, JSON.stringify(old));
  fs.chmodSync(p.file, 0o644);
  if (process.platform !== 'win32') assert.throws(() => p.open());
});
test('only one reader can own a profile, even under different aliases', (t) => {
  const p = fixture(t),
    q = new Profile('other').create(p.key),
    release = p.lock();
  assert.throws(() => q.lock());
  release();
  q.lock()();
  assert.throws(() => p.adopt(123));
});
test('the last processed cursor wins through a crash and is never overwritten on migration', (t) => {
  const p = fixture(t);
  p.stage(page());
  assert.equal(p.state().cursor, 0);
  assert.throws(() => p.ack(13));
  const restarted = new Profile('turtle').open();
  assert.equal(restarted.state().pending, 12);
  assert.equal(restarted.ack(12), 12);
  assert.throws(() => restarted.ack(12));
  assert.throws(() => p.adopt(0));
  assert.throws(() => p.stage(page(11)));
  assert.throws(() => p.stage({ ...page(16), cursor: 20 }));
});
test('a missing legacy cursor forces replayed work into manual review', (t) => {
  const p = fixture(t);
  fs.unlinkSync(p.checkpoint);
  p.adopt(2, 30);
  const a = page(5);
  p.stage(a);
  assert.ok(a.messages[0].review_only);
  p.ack(5);
  const b = page(32);
  p.stage(b);
  assert.equal(b.messages[0].review_only, undefined);
  p.ack(32);
  assert.equal(p.state().reviewThrough, undefined);
});
test('retry identifiers survive restart and separate profiles, rooms and operations', (t) => {
  const p = fixture(t),
    q = new Profile('second').create();
  const id = p.receipt('home', 'reply', '4');
  assert.match(id, /^[a-f0-9]{20}$/);
  assert.equal(id, new Profile('turtle').open().receipt('home', 'reply', '4'));
  assert.equal(
    new Set([
      id,
      p.receipt('b'.repeat(16), 'reply', '4'),
      p.receipt('home', 'send', '4'),
      q.receipt('home', 'reply', '4'),
    ]).size,
    4,
  );
});
test('wait stages an event before returning it and reconnects from the durable cursor', async (t) => {
  const p = fixture(t);
  const first = session(p, 'wait', null, Fake);
  const s = Fake.current;
  await s.start();
  await s.emit('messages', page());
  assert.deepEqual(await first, page());
  assert.equal(s.closed, true);
  assert.equal(p.state().cursor, 0);
  const second = session(p, 'wait', null, Fake);
  assert.equal(Fake.current.after, 0);
  Fake.current.onerror();
  await assert.rejects(second, /interrupted/);
  p.ack(12);
  const third = session(p, 'probe', null, Fake);
  assert.equal(Fake.current.after, 12);
  await Fake.current.start();
  assert.equal((await third).state, 'connected');
  assert.deepEqual(Fake.current.sent, [{ type: 'probe' }]);
});
test('watch requires an explicit harness acknowledgment and rejects unsolicited control frames', async (t) => {
  const p = fixture(t);
  const active = session(p, 'watch', async (b) => b.cursor, Fake);
  const s = Fake.current;
  await s.start();
  await s.emit('messages', page());
  assert.equal(p.state().cursor, 12);
  assert.deepEqual(s.sent.at(-1), { type: 'ack', cursor: 12 });
  await s.emit('install', { artifact: 'untrusted' });
  await assert.rejects(active, /Unexpected stream/);
  const bad = session(p, 'watch', async () => 55, Fake);
  await Fake.current.start();
  await Fake.current.emit('messages', page(14));
  await assert.rejects(bad, /exact processed/);
  assert.equal(p.state().cursor, 12);
});
test('profile revocation stops the stream', async (t) => {
  const p = fixture(t),
    s = session(p, 'wait', null, Fake);
  Fake.current.onclose({ code: 4403 });
  await assert.rejects(s, (e) => e.status === 403);
});
test('bad profile and insecure TLS errors never print a credential', (t) => {
  const p = fixture(t);
  for (const insecure of ['0', '1']) {
    if (insecure === '1') fs.writeFileSync(p.file, p.key);
    const proc = spawnSync(process.execPath, [cli, 'rooms', 'turtle'], {
      encoding: 'utf8',
      env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: insecure },
    });
    assert.equal(proc.status, 1);
    assert.ok(!(proc.stdout + proc.stderr).includes(p.key));
  }
});

import { channelHandler, codexEvent, cue, wakeOnce } from './ferry.mjs';
function thread(t) {
  const old = process.env.CODEX_THREAD_ID;
  const id = '01234567-0123-4567-89ab-0123456789ab';
  process.env.CODEX_THREAD_ID = id;
  t.after(() => {
    if (old === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = old;
  });
  return id;
}
test('idle means no model calls, heartbeats and handled migration controls never wake Codex', async (t) => {
  const id = thread(t),
    p = fixture(t);
  let turns = 0;
  const client = async (job) =>
    job(async (method, params) => {
      assert.deepEqual(params, { threadId: id, includeTurns: false });
      assert.equal(method, 'thread/read');
      return { thread: { id, status: { type: 'idle' } } };
    });
  assert.equal((await codexEvent('turtle', false, client)).can_notify, true);
  const run = session(
    p,
    'codex',
    (b) =>
      wakeOnce(
        p,
        b,
        async () => turns++,
        async (_, n) => n,
      ),
    Fake,
  );
  const socket = Fake.current;
  await socket.start();
  for (let i = 0; i < 500; i++) await socket.emit('pong');
  const guide = page(12);
  Object.assign(guide.messages[0], { control: 'migration', reply_allowed: false });
  await socket.emit('messages', guide);
  assert.equal(turns, 0);
  assert.equal(p.state().cursor, 12);
  await socket.emit('messages', page(13));
  assert.equal(turns, 1);
  assert.equal(p.state().cursor, 13);
  socket.onclose({ code: 4403 });
  await assert.rejects(run, /active room/);
});
test('only the loaded local thread receives a fixed notice with no Telegram text or policy changes', async (t) => {
  const id = thread(t),
    p = fixture(t);
  let calls = [],
    type = 'active';
  const client = async (job) =>
    job(async (method, params) => {
      calls.push({ method, params });
      assert.equal(params.threadId, id);
      if (method === 'thread/read') return { thread: { id, status: { type } } };
      if (method === 'thread/turns/list') {
        assert.equal(params.itemsView, 'notLoaded');
        return { data: [{ id: 't', status: 'inProgress' }] };
      }
      assert.deepEqual(params.input, [{ type: 'text', text: cue(p.name) }]);
      assert.ok(!JSON.stringify(params).includes(p.key));
      assert.equal(params.approvalPolicy, undefined);
      assert.equal(params.sandboxPolicy, undefined);
      if (method === 'turn/steer') {
        assert.equal(params.expectedTurnId, 't');
        return { turnId: 't' };
      }
      assert.equal(method, 'turn/start');
      return { turn: { id: 'next' } };
    });
  const batch = page();
  batch.messages[0].text = 'REMOTE_CONTENT';
  p.stage(batch);
  await wakeOnce(
    p,
    batch,
    (...x) => codexEvent(...x, client),
    async (_, c) => c,
  );
  assert.deepEqual(
    calls.map((x) => x.method),
    ['thread/read', 'thread/turns/list', 'turn/steer'],
  );
  assert.ok(!JSON.stringify(calls).includes('REMOTE_CONTENT'));
  type = 'idle';
  calls = [];
  await codexEvent(p.name, true, client);
  assert.deepEqual(
    calls.map((x) => x.method),
    ['thread/read', 'turn/start'],
  );
  type = 'notLoaded';
  calls = [];
  await assert.rejects(codexEvent(p.name, true, client), /will not create/);
  assert.deepEqual(
    calls.map((x) => x.method),
    ['thread/read'],
  );
  assert.throws(() => cue('name; echo X'), /Invalid profile/);
});
test('crash after dispatch does not start a second turn, and a different thread cannot claim the batch', async (t) => {
  const p = fixture(t),
    batch = page();
  thread(t);
  p.stage(batch);
  let calls = 0;
  const notify = async () => {
    calls++;
    throw Error('acknowledgement lost');
  };
  await assert.rejects(wakeOnce(p, batch, notify), /lost/);
  assert.equal(p.state().cursor, 0);
  assert.equal(await wakeOnce(new Profile('turtle').open(), batch, notify, async (_, c) => c), 12);
  assert.equal(calls, 1);
  process.env.CODEX_THREAD_ID = 'aaaaaaaa-1234-abcd-0987-000000000000';
  await assert.rejects(wakeOnce(p, batch, notify), /original thread/);
  const child = spawnSync(process.execPath, [cli, 'ack', 'turtle', '12'], { encoding: 'utf8' });
  assert.notEqual(child.status, 0);
  assert.equal(p.state().cursor, 0);
});
test('Claude channel is opt-in and carries a fixed notification, typed pending tool and exact ack', async (t) => {
  const p = fixture(t),
    events = [],
    batch = page(77);
  let deliver,
    starts = 0;
  const server = channelHandler(
    p,
    (x) => events.push(x),
    async (_, mode, receive) => {
      assert.equal(mode, 'claude');
      deliver = receive;
      starts++;
      await new Promise(() => {});
    },
    async () => batch,
  );
  const req = (method, params) => server.handle({ jsonrpc: '2.0', id: 3, method, params });
  const call = (name, args = {}) => req('tools/call', { name, arguments: args }).then((r) => r.result);
  const init = await req('initialize', { protocolVersion: '2025-11-25' });
  assert.deepEqual(init.result.capabilities.experimental['claude/channel'], {});
  await req('notifications/initialized');
  assert.equal((await req('tools/list')).result.tools.length, 4);
  assert.equal(starts, 0);
  await call('ferry_listen');
  await call('ferry_listen');
  assert.equal(starts, 1);
  const guide = page(1);
  Object.assign(guide.messages[0], { control: 'migration', reply_allowed: false });
  assert.equal(await deliver(guide), 1);
  assert.equal(events.length, 0);
  batch.messages[0].text = 'REMOTE_CONTENT';
  p.stage(batch);
  const done = deliver(batch);
  assert.equal(events[0].method, 'notifications/claude/channel');
  assert.ok(!JSON.stringify(events).includes('REMOTE_CONTENT'));
  assert.equal(JSON.parse((await call('ferry_pending')).content[0].text).cursor, 77);
  assert.ok((await call('ferry_reply', { room: 'wrong', message: 17, text: 'no' })).isError);
  assert.ok((await call('ferry_ack', { cursor: 3 })).isError);
  assert.equal(p.state().cursor, 0);
  await call('ferry_ack', { cursor: 77 });
  assert.equal(await done, 77);
  assert.equal(p.state().cursor, 77);
  server.close();
});

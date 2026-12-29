import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Profile, session, streamDelay } from './ferry.mjs';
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
test('only an established, staggered rotation gets the short reconnect window', async (t) => {
  const p = fixture(t);
  const random = Math.random;
  t.after(() => {
    Math.random = random;
  });
  for (const [ready, code, reason, fast] of [
    [true, 1012, 'Renew stream', true],
    [false, 1012, 'Renew stream', false],
    [true, 1012, 'Restart', false],
    [true, 1012, 'Renew stream ', false],
    [true, 1013, 'Renew stream', false],
    [true, 1006, '', false],
  ]) {
    const run = session(p, 'watch', () => assert.fail('Unexpected model work'), Fake);
    if (ready) await Fake.current.start();
    Fake.current.onclose({ code, reason });
    await assert.rejects(run, (e) => {
      assert.equal(e.renewal, fast);
      Math.random = () => 0.5;
      assert.equal(streamDelay(e, 60000), fast ? 975 : 15250);
      assert.equal(streamDelay(e, 59999), 15250);
      Math.random = random;
      return e.status === 503;
    });
    assert.equal(p.state().cursor, 0);
    assert.equal(p.state().pending, undefined);
  }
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
  assert.match(calls.at(-1).params.input[0].text, /ongoing local task/);
  assert.match(calls.at(-1).params.input[0].text, /continue its next unfinished step now/);
  assert.match(calls.at(-1).params.input[0].text, /Respect pauses/);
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
  assert.equal((await req('tools/list')).result.tools.length, 7);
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
  assert.match(events[0].params.content, /continue its next unfinished step now/);
  const ack = await call('ferry_ack', { cursor: 77 });
  assert.match(JSON.parse(ack.content[0].text).next, /Respect pauses/);
  assert.equal(await done, 77);
  assert.equal(p.state().cursor, 77);
  server.close();
});

import { getPending, restorePending } from './ferry.mjs';

test('a saved Codex notification never expands to include arrivals during a restart', async (t) => {
  const p = fixture(t),
    first = page(12);
  thread(t);
  let wakes = 0;
  p.stage(first, 'codex');
  await assert.rejects(
    wakeOnce(p, first, async () => {
      wakes++;
      throw Error('uncertain dispatch');
    }),
    /uncertain/,
  );
  const restored = new Profile('turtle').open();
  assert.throws(
    () => restored.stage({ ...page(15), messages: [...first.messages, ...page(15).messages] }, 'codex'),
    /saved batch/,
  );
  assert.equal(restored.state().pending, 12);
  const never = () => assert.fail('read the network or woke a model before the original ACK');
  assert.equal(await restorePending(restored, 'probe', never, never, never), undefined);
  await assert.rejects(restorePending(restored, 'watch', never, never, never), /original thread/);
  await assert.rejects(
    restorePending(restored, 'codex', never, never, async () => 12),
    /original acknowledgment/,
  );
  await restorePending(restored, 'codex', never, never, async (_, cursor) => {
    assert.equal(cursor, 12);
    return p.ack(cursor);
  });
  assert.deepEqual(restored.state(), { cursor: 12 });
  const next = session(
    restored,
    'codex',
    (batch) =>
      wakeOnce(
        restored,
        batch,
        async () => wakes++,
        async (_, c) => c,
      ),
    Fake,
  );
  assert.equal(Fake.current.after, 12);
  await Fake.current.start();
  await Fake.current.emit('messages', page(15));
  assert.equal(restored.state().cursor, 15);
  assert.equal(wakes, 2);
  Fake.current.onerror();
  await assert.rejects(next, /interrupted/);
});

test('a restart before Codex dispatch reads the exact bounded window, even after withdrawal', async (t) => {
  thread(t);
  const p = fixture(t);
  p.stage(page(15), 'codex');
  const events = [];
  await restorePending(
    p,
    'codex',
    (batch) => {
      events.push(batch);
      return batch.cursor;
    },
    (p) =>
      getPending(p, async (_, op, data) => {
        assert.equal(op, 'messages');
        assert.deepEqual(data, { after: 0, through: 15 });
        return { cursor: 0, messages: [] };
      }),
  );
  assert.deepEqual(events, [{ cursor: 15, messages: [] }]);
  assert.deepEqual(p.state(), { cursor: 15 });
  p.stage(page(20), 'codex');
  let wakes = 0;
  await restorePending(
    p,
    'codex',
    (b) =>
      wakeOnce(
        p,
        b,
        async () => wakes++,
        async (_, n) => n,
      ),
    (p) => getPending(p, async () => page(20)),
  );
  assert.equal(wakes, 1);
  assert.equal(p.state().cursor, 20);
});

test('wait and watch recover only the unfinished range and refuse malformed or over-broad replay', async (t) => {
  const p = fixture(t);
  p.stage(page(30), 'wait');
  for (const invalid of [
    page(31),
    { cursor: 30, messages: [] },
    { cursor: 20, messages: [...page(40).messages] },
    { cursor: 30, messages: [...page(30).messages, ...page(30).messages] },
    null,
    { cursor: 0, messages: [{ ...page(12).messages[0], room: 'invalid' }] },
  ]) {
    await assert.rejects(getPending(p, async () => invalid));
    assert.equal(p.state().pending, 30);
  }
  const load = (p) =>
    getPending(p, async (_, op, data) => {
      assert.deepEqual(data, { after: 0, through: 30 });
      return page(20);
    });
  await assert.rejects(restorePending(p, 'codex', null, load), /acknowledge/);
  const first = await restorePending(p, 'wait', null, load);
  assert.equal(first.messages[0].review_only, true);
  assert.equal(first.resumed, true);
  assert.equal(first.cursor, 30);
  assert.equal(p.state().cursor, 0);
  assert.equal((await load(p)).messages[0].review_only, true);
  await assert.rejects(
    restorePending(p, 'watch', async () => 20, load),
    /exact processed/,
  );
  assert.equal(p.state().pending, 30);
  await restorePending(
    p,
    'watch',
    (b) => {
      assert.deepEqual(b, first);
      return 30;
    },
    load,
  );
  assert.deepEqual(p.state(), { cursor: 30 });
  const second = page(31);
  p.stage(second);
  assert.equal(second.messages[0].review_only, undefined);
});
test('an interrupted Claude channel offers a private review when explicitly reopened, never a second wake', async (t) => {
  const p = fixture(t);
  p.stage(page(12), 'claude');
  const events = [];
  let starts = 0,
    deliver;
  const server = channelHandler(
    p,
    (x) => events.push(x),
    async (_p, _mode, receive) => {
      starts++;
      deliver = receive;
      await new Promise(() => {});
    },
    async (profile) => getPending(profile, async () => page(12)),
  );
  t.after(() => server.close());
  await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const call = async (name, args = {}) =>
    (await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))
      .result;
  for (let i = 0; i < 2; i++) {
    const opened = JSON.parse((await call('ferry_listen')).content[0].text);
    assert.equal(opened.state, 'review pending batch');
    assert.equal(opened.cursor, 12);
    assert.equal(starts, 0);
    assert.equal(events.length, 0);
  }
  assert.ok((await call('ferry_ack', { cursor: 12 })).isError);
  const saved = JSON.parse((await call('ferry_pending')).content[0].text);
  assert.equal(saved.resumed, true);
  assert.equal(saved.messages[0].review_only, true);
  assert.ok((await call('ferry_reply', { room: 'home', message: 17, text: 'again' })).isError);
  assert.ok((await call('ferry_ack', { cursor: 13 })).isError);
  assert.equal(p.state().cursor, 0);
  await call('ferry_ack', { cursor: 12 });
  assert.equal(starts, 1);
  assert.deepEqual(p.state(), { cursor: 12 });
  const b = page(15);
  p.stage(b, 'claude');
  const done = deliver(b);
  assert.equal(events.length, 1);
  await call('ferry_ack', { cursor: 15 });
  assert.equal(await done, 15);
});
test('opening a different adapter cannot claim or overwrite an existing Codex wake', async (t) => {
  const p = fixture(t),
    b = page(12);
  thread(t);
  p.stage(b);
  await assert.rejects(
    wakeOnce(p, b, async () => {
      throw Error('interrupted');
    }),
    /interrupted/,
  );
  const prior = p.state();
  const never = () => assert.fail('unexpected network call');
  const server = channelHandler(p, never, never, never);
  t.after(() => server.close());
  await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const res = await server.handle({
    jsonrpc: '2.0',
    method: 'tools/call',
    id: 2,
    params: { name: 'ferry_listen', arguments: {} },
  });
  assert.equal(res.result.isError, true);
  assert.ok(!fs.existsSync(p.checkpoint + '.lock'));
  process.env.CODEX_THREAD_ID = 'aaaaaaaa-1234-abcd-0987-000000000000';
  await assert.rejects(restorePending(p, 'codex', never, never, never), /original thread/);
  assert.deepEqual(p.state(), prior);
});

test('Claude request tools accept only the approved pending event and keep quiet contributions separate from replies', async (t) => {
  const p = fixture(t);
  const calls = [],
    notifications = [];
  let receive;
  const batch = {
    cursor: 24,
    messages: [
      { ...page(18).messages[0], request: { role: 'contributor', state: 'open' } },
      { ...page(19).messages[0], room: '0123456789abcdef', request: { role: 'lead', state: 'open' } },
      { ...page(20).messages[0], message: 18, review_only: true },
      { ...page(21).messages[0], message: 19, control: 'migration' },
      { ...page(22).messages[0], message: 20, reply_allowed: false },
      {
        ...page(23).messages[0],
        message: 21,
        request: { role: 'lead', state: 'closed' },
        reply_allowed: false,
      },
      { ...page(24).messages[0], message: 22 },
    ],
  };
  const server = channelHandler(
    p,
    (e) => notifications.push(e),
    async (_p, _mode, cb) => {
      receive = cb;
      await new Promise(() => {});
    },
    async () => batch,
    async (p, op, data) => {
      assert.equal(p.name, 'turtle');
      calls.push({ op, data });
      return { state: 'ok' };
    },
  );
  t.after(() => server.close());
  await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const call = async (name, args = {}) =>
    (await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))
      .result;
  const address = { room: 'home', message: 17 };
  await call('ferry_listen');
  assert.ok((await call('ferry_history', address)).isError);
  p.stage(batch, 'claude');
  const done = receive(batch);
  assert.deepEqual(calls, []);
  assert.equal(notifications.length, 1);
  const update = { ...address, stage: 'done', text: 'Three examples passed.' };
  for (const extra of [
    { room: 'other' },
    { message: '17' },
    { message: 18 },
    { message: 19 },
    { message: 20 },
    { message: 21 },
    { message: 22 },
    { stage: 'publish' },
    { text: '' },
    { text: '   ' },
    { text: 'x'.repeat(201) },
    { text: 'fr_' + '0'.repeat(64) },
    { receipt: 'made-up' },
    { room: '0123456789abcdef' },
  ])
    assert.ok((await call('ferry_progress', { ...update, ...extra })).isError);
  assert.ok((await call('ferry_history', { ...address, message: 18 })).isError);
  assert.ok((await call('ferry_request', { ...address, message: 22 })).isError);
  assert.deepEqual(calls, []);
  for (const [name, args] of [
    ['ferry_request', address],
    ['ferry_history', address],
    ['ferry_progress', update],
  ]) {
    assert.ok(!(await call(name, args)).isError);
  }
  assert.deepEqual(calls, [
    { op: 'request', data: address },
    { op: 'history', data: { room: 'home', before: 17, limit: 10 } },
    { op: 'progress', data: update },
  ]);
  assert.equal(p.state().pending, 24);
  await call('ferry_ack', { cursor: 24 });
  assert.equal(await done, 24);
  assert.ok((await call('ferry_request', address)).isError);
  assert.equal(calls.length, 3);
});

const acceptLocal = (p, c) => p.ack(c);
const dispatch = (p, b, connect, ack = acceptLocal, signal) =>
  wakeOnce(p, b, undefined, ack, signal, connect);

test('a turn that finishes between local reads wakes the same idle thread exactly once', async (t) => {
  const p = fixture(t),
    id = thread(t),
    b = page();
  p.stage(b, 'codex');
  let reads = 0;
  const calls = [];
  const client = async (job) =>
    job(async (method, params) => {
      calls.push(method);
      assert.equal(params.threadId, id);
      if (method === 'thread/read') {
        assert.equal(p.state().preparing, true);
        return { thread: { id, status: { type: ++reads === 1 ? 'active' : 'idle' } } };
      }
      if (method === 'thread/turns/list') return { data: [{ id: 'old', status: 'completed' }] };
      assert.equal(method, 'turn/start');
      assert.ok(p.state().wake);
      assert.equal(p.state().preparing, undefined);
      return { turn: { id: 'next' } };
    });
  assert.equal(await dispatch(p, b, client), b.cursor);
  assert.deepEqual(calls, ['thread/read', 'thread/turns/list', 'thread/read', 'turn/start']);
  assert.deepEqual(p.state(), { cursor: b.cursor });
});

test('a host check interrupted before dispatch restores only the reserved window in the original thread', async (t) => {
  const id = thread(t),
    p = fixture(t),
    b = page();
  p.stage(b, 'codex');
  let turns = 0;
  const switching = async (job) =>
    job(async (method) => {
      if (method === 'thread/read') return { thread: { id, status: { type: 'active' } } };
      if (method === 'thread/turns/list') return { data: [] };
      turns++;
    });
  await assert.rejects(dispatch(p, b, switching), (e) => e.status === 503);
  assert.equal(turns, 0);
  assert.ok(p.state().wake);
  assert.equal(p.state().preparing, true);
  const r = new Profile(p.name).open();
  let history = 0;
  const read = (profile) =>
    getPending(profile, async (_, op, params) => {
      history++;
      assert.equal(op, 'messages');
      assert.deepEqual(params, { after: 0, through: b.cursor });
      return b;
    });
  process.env.CODEX_THREAD_ID = 'aaaaaaaa-1234-abcd-0987-000000000000';
  await assert.rejects(
    restorePending(r, 'codex', () => turns++, read),
    /original thread/,
  );
  process.env.CODEX_THREAD_ID = id;
  await assert.rejects(
    restorePending(r, 'watch', () => turns++, read),
    /original thread/,
  );
  assert.equal(history, 0);
  const active = async (job) =>
    job(async (method, params) => {
      if (method === 'thread/read') return { thread: { id, status: { type: 'active' } } };
      if (method === 'thread/turns/list') return { data: [{ id: 'live', status: 'inProgress' }] };
      turns++;
      assert.equal(method, 'turn/steer');
      assert.equal(params.expectedTurnId, 'live');
      assert.equal(r.state().preparing, undefined);
      return { turnId: 'live' };
    });
  await restorePending(r, 'codex', (batch) => dispatch(r, batch, active), read);
  assert.equal(turns, 1);
  assert.equal(history, 1);
  assert.deepEqual(p.state(), { cursor: 12 });
});

test('a withdrawn window and a control-only window both clear before the host can receive a notice', async (t) => {
  const id = thread(t),
    p = fixture(t);
  for (const seq of [12, 13]) {
    const b = page(seq);
    p.stage(b, 'codex');
    const inactive = async (job) => job(async () => ({ thread: { id, status: { type: 'notLoaded' } } }));
    await assert.rejects(dispatch(p, b, inactive), /will not create/);
    assert.equal(p.state().preparing, true);
    if (seq === 12) b.messages = [];
    else Object.assign(b.messages[0], { control: 'migration', reply_allowed: false });
    let attempts = 0;
    await restorePending(
      p,
      'codex',
      (batch) => dispatch(p, batch, () => attempts++),
      async () => b,
    );
    assert.equal(attempts, 0);
    assert.deepEqual(p.state(), { cursor: seq });
  }
});

test('an ambiguous handoff stays available for acknowledgment without any second start or steer', async (t) => {
  const id = thread(t),
    p = fixture(t);
  for (const state of ['active', 'idle']) {
    const batch = page(state === 'active' ? 12 : 13);
    p.stage(batch, 'codex');
    let calls = 0,
      waiting = 0;
    const lost = async (job) =>
      job(async (method) => {
        if (method === 'thread/read') return { thread: { id, status: { type: state } } };
        if (method === 'thread/turns/list') return { data: [{ id: 'current', status: 'inProgress' }] };
        assert.equal(p.state().preparing, undefined);
        assert.ok(p.state().wake);
        calls++;
        throw Error('a return path was lost');
      });
    await assert.rejects(
      dispatch(p, batch, lost, async () => {
        waiting++;
        throw Error('simulate closing this listener');
      }),
      /simulate closing/,
    );
    assert.equal(waiting, 1);
    const current = new Profile(p.name).open();
    await restorePending(
      current,
      'codex',
      async () => calls++,
      async () => calls++,
      acceptLocal,
    );
    assert.equal(calls, 1);
    assert.deepEqual(current.state(), { cursor: batch.cursor });
  }
});

test('closing the stream during host reads does not dispatch, and an active preflight cannot be acked from a different CLI', async (t) => {
  const id = thread(t),
    p = fixture(t),
    b = page();
  p.stage(b, 'codex');
  const cancel = new AbortController();
  let calls = 0;
  const closed = async (job) =>
    job(async (method) => {
      if (method === 'thread/read') {
        cancel.abort();
        return { thread: { id, status: { type: 'idle' } } };
      }
      calls++;
    });
  await assert.rejects(dispatch(p, b, closed, acceptLocal, cancel.signal), /Pending notification changed/);
  assert.equal(calls, 0);
  const unlock = p.lock('codex', p.state().wake);
  try {
    const ack = spawnSync(process.execPath, [cli, 'ack', p.name, String(b.cursor)], { encoding: 'utf8' });
    assert.notEqual(ack.status, 0);
    assert.match(ack.stderr, /No active notification/);
    assert.equal(p.state().pending, b.cursor);
    assert.equal(p.state().preparing, true);
  } finally {
    unlock();
  }
});

function queueHost(id, states, calls, afterDispatch = () => {}) {
  return async (job) =>
    job(async (method, params) => {
      calls.push(method);
      if (method === 'thread/read') {
        assert.deepEqual(params, { threadId: id, includeTurns: false });
        assert.ok(states.length, 'unexpected local check');
        return { thread: { id, status: { type: states.shift() } } };
      }
      assert.equal(method, 'turn/start');
      assert.deepEqual(params, { threadId: id, input: [{ type: 'text', text: cue('turtle') }] });
      afterDispatch();
      return { turn: { id: 'next' } };
    });
}
test('idle-only delivery waits locally, rechecks the exact batch and never steers through a race', async (t) => {
  const p = fixture(t),
    id = thread(t),
    b = page(),
    calls = [];
  b.messages[0].text = 'REMOTE_CONTENT';
  p.stage(b, 'codex');
  let sleeps = 0,
    refreshes = 0;
  const states = ['active', 'active', 'idle', 'active', 'idle', 'idle'];
  const host = queueHost(id, states, calls);
  const controller = new AbortController();
  const result = await wakeOnce(p, b, undefined, acceptLocal, controller.signal, host, {
    whenIdle: true,
    pause: async (ms, value, { signal }) => {
      assert.equal(ms, 10000);
      assert.equal(signal, controller.signal);
      assert.equal(refreshes, sleeps >= 2 ? 1 : 0);
      assert.equal(p.state().whenIdle, true);
      assert.equal(p.state().preparing, true);
      sleeps++;
    },
    refresh: (current) =>
      getPending(current, async (_, op, params) => {
        assert.equal(op, 'messages');
        assert.deepEqual(params, { after: 0, through: b.cursor });
        refreshes++;
        return b;
      }),
  });
  assert.equal(result, b.cursor);
  assert.equal(sleeps, 3);
  assert.equal(refreshes, 2);
  assert.deepEqual(calls, [...Array(6).fill('thread/read'), 'turn/start']);
  assert.deepEqual(p.state(), { cursor: b.cursor });
});

test('an aborted wait survives restart in the same thread, without steering or waking for withdrawn work', async (t) => {
  const p = fixture(t),
    id = thread(t),
    b = page(),
    calls = [];
  p.stage(b, 'codex');
  const ctl = new AbortController();
  const host = queueHost(id, ['active', 'active', 'idle'], calls);
  await assert.rejects(
    wakeOnce(p, b, undefined, acceptLocal, ctl.signal, host, {
      whenIdle: true,
      pause: async () => ctl.abort(),
    }),
    /Pending notification changed/,
  );
  assert.equal(p.state().whenIdle, true);
  const current = new Profile(p.name).open();
  const other = process.env.CODEX_THREAD_ID;
  process.env.CODEX_THREAD_ID = '11111111-1111-4111-8111-111111111111';
  try {
    await assert.rejects(
      restorePending(current, 'codex', null, async () => b),
      /original thread/,
    );
  } finally {
    process.env.CODEX_THREAD_ID = other;
  }
  let waits = 0;
  await restorePending(
    current,
    'codex',
    (batch) =>
      wakeOnce(current, batch, undefined, acceptLocal, undefined, host, {
        pause: async () => {
          waits++;
        },
        refresh: (profile) => getPending(profile, async () => ({ cursor: 0, messages: [] })),
      }),
    async () => b,
  );
  assert.equal(waits, 1);
  assert.deepEqual(calls, Array(3).fill('thread/read'));
  assert.deepEqual(current.state(), { cursor: b.cursor });
});

test('revalidation failures leave the queue pending without a turn or a skipped checkpoint', async (t) => {
  const p = fixture(t),
    id = thread(t),
    b = page(),
    calls = [];
  p.stage(b, 'codex');
  for (const refresh of [
    async () => page(99),
    async () => {
      throw Error('revoked');
    },
  ]) {
    const host = queueHost(id, ['active', 'idle'], calls);
    await assert.rejects(
      wakeOnce(p, b, undefined, acceptLocal, undefined, host, {
        whenIdle: true,
        pause: async () => {},
        refresh,
      }),
      /checkpoint changed|revoked/,
    );
    assert.equal(p.state().whenIdle, true);
    assert.equal(p.state().pending, b.cursor);
    assert.equal(p.state().cursor, 0);
  }
  assert.deepEqual(calls, Array(4).fill('thread/read'));
});

test('one idle dispatch with a lost result stays pending for the original ack and a local reminder', async (t) => {
  const p = fixture(t),
    id = thread(t),
    b = page(),
    calls = [];
  p.stage(b, 'codex');
  const host = queueHost(id, ['idle'], calls, () => {
    throw Error('lost response');
  });
  await assert.rejects(
    wakeOnce(
      p,
      b,
      undefined,
      async () => {
        throw Error('waiting');
      },
      undefined,
      host,
      {
        whenIdle: true,
        pause: async () => assert.fail(),
        refresh: async () => assert.fail(),
      },
    ),
    /waiting/,
  );
  const lock = p.lock('codex', p.state().wake);
  try {
    assert.equal(p.state().whenIdle, undefined);
    assert.equal(p.state().preparing, undefined);
    await restorePending(
      p,
      'codex',
      () => assert.fail(),
      () => assert.fail(),
      async () => {
        const ack = spawnSync(process.execPath, [cli, 'ack', p.name, String(b.cursor)], { encoding: 'utf8' });
        assert.equal(ack.status, 0);
        assert.deepEqual(JSON.parse(ack.stdout), { cursor: b.cursor });
        assert.match(ack.stderr, /continue its next unfinished step now/);
        return b.cursor;
      },
    );
    assert.deepEqual(calls, ['thread/read', 'turn/start']);
    assert.deepEqual(p.state(), { cursor: b.cursor });
  } finally {
    lock();
  }
});

test('idle delivery is a local option on codex only and accepts no thread argument', (t) => {
  const p = fixture(t);
  for (const args of [
    ['codex-check', p.name, '--when-idle'],
    ['codex', p.name, '--when-idle', 'other'],
    ['codex', p.name, '--nope'],
  ]) {
    const proc = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.notEqual(proc.status, 0);
    assert.match(proc.stderr, /Do not supply a thread ID/);
    assert.deepEqual(p.state(), { cursor: 0 });
  }
});

test('the idle-only lock binds the initial checkpoint before the first local read', async (t) => {
  const p = fixture(t),
    id = thread(t),
    b = page(),
    calls = [];
  const binding = createHmac('sha256', p.key)
    .update('codex/' + id)
    .digest('hex');
  assert.throws(() => p.lock('codex', 'wrong', true), /linked/);
  const close = p.lock('codex', binding, true);
  try {
    p.stage(b, 'codex');
    assert.equal(p.state().whenIdle, true);
    assert.equal(p.state().wake, binding);
    assert.equal(p.state().preparing, true);
  } finally {
    close();
  }
  const again = new Profile(p.name).open();
  await restorePending(
    again,
    'codex',
    (batch) =>
      wakeOnce(
        again,
        batch,
        undefined,
        acceptLocal,
        undefined,
        queueHost(id, ['active', 'idle', 'idle'], calls),
        {
          pause: async () => {},
          refresh: async () => b,
        },
      ),
    async () => b,
  );
  assert.deepEqual(calls, ['thread/read', 'thread/read', 'thread/read', 'turn/start']);
  assert.deepEqual(p.state(), { cursor: b.cursor });
  p.stage(page(b.cursor + 1), 'codex');
  assert.equal(p.state().whenIdle, undefined);
});

test('a brief local thread outage before or during an idle-only wait rechecks the saved window', async (t) => {
  const id = thread(t);
  const p = fixture(t);
  const cases = [
    ['systemError', 'notLoaded', 'systemError', 'idle', 'idle'],
    ['active', 'systemError', 'active', 'notLoaded', 'idle', 'idle'],
    ['active', 'idle', 'notLoaded', 'idle', 'idle'],
  ];
  for (const [i, states] of cases.entries()) {
    const calls = [];
    const b = page(12 + i);
    p.stage(b, 'codex');
    let pauses = 0,
      refreshes = 0;
    const idleReads = states.filter((s) => s === 'idle').length;
    const checks = states.length;
    const host = queueHost(id, states, calls, () => {
      assert.equal(p.state().preparing, undefined);
      assert.equal(refreshes, idleReads - 1);
    });
    const ack = await wakeOnce(p, b, undefined, acceptLocal, undefined, host, {
      whenIdle: true,
      pause: async (ms) => {
        assert.equal(ms, 10000);
        assert.equal(p.state().pending, b.cursor);
        assert.ok(p.state().preparing && p.state().whenIdle);
        pauses++;
      },
      refresh: async (current) => {
        assert.equal(current.state().pending, b.cursor);
        refreshes++;
        return b;
      },
    });
    assert.equal(ack, b.cursor);
    assert.equal(pauses, checks - idleReads);
    assert.deepEqual(calls, [...Array(checks).fill('thread/read'), 'turn/start']);
    assert.deepEqual(p.state(), { cursor: b.cursor });
  }
});

test('four unavailable queue reads stop safely and preserve the exact original batch on restart', async (t) => {
  const id = thread(t),
    p = fixture(t),
    b = page(),
    calls = [];
  p.stage(b, 'codex');
  let pauses = 0;
  const host = queueHost(id, ['notLoaded', 'systemError', 'notLoaded', 'systemError'], calls);
  await assert.rejects(
    wakeOnce(p, b, undefined, acceptLocal, undefined, host, {
      whenIdle: true,
      pause: async (ms) => {
        assert.equal(ms, 10000);
        pauses++;
      },
      refresh: () => assert.fail('no relay read while the local thread is unavailable'),
    }),
    (e) => e.status === 0 && /original Codex thread.*pending/i.test(e.message),
  );
  assert.equal(pauses, 3);
  assert.deepEqual(calls, Array(4).fill('thread/read'));
  assert.ok(p.state().preparing && p.state().whenIdle);
  assert.equal(p.state().cursor, 0);
  assert.equal(p.state().pending, b.cursor);
  const again = new Profile(p.name).open();
  let resumeReads = 0;
  await restorePending(
    again,
    'codex',
    (batch) => wakeOnce(again, batch, undefined, acceptLocal, undefined, queueHost(id, ['idle'], calls)),
    async (current) => {
      assert.equal(current.state().pending, b.cursor);
      resumeReads++;
      return b;
    },
  );
  assert.equal(resumeReads, 1);
  assert.deepEqual(calls, [...Array(5).fill('thread/read'), 'turn/start']);
  assert.deepEqual(p.state(), { cursor: b.cursor });
});

test('loss of access during a queue outage cannot dispatch, and new work waits outside the window', async (t) => {
  const id = thread(t),
    p = fixture(t),
    b = page(),
    calls = [];
  p.stage(b, 'codex');
  const host = queueHost(id, ['active', 'systemError', 'idle'], calls);
  let reads = 0;
  const cursor = await wakeOnce(p, b, undefined, acceptLocal, undefined, host, {
    whenIdle: true,
    pause: async () => {},
    refresh: (current) =>
      getPending(current, async (_, op, args) => {
        assert.equal(op, 'messages');
        assert.deepEqual(args, { after: 0, through: b.cursor });
        reads++;
        return { cursor: args.after, messages: [] };
      }),
  });
  assert.equal(cursor, b.cursor);
  assert.equal(reads, 1);
  assert.deepEqual(calls, Array(3).fill('thread/read'));
  assert.equal(p.state().pending, b.cursor);
  p.ack(cursor);
  assert.deepEqual(p.state(), { cursor: b.cursor });
});

test('only a verified queue probe may defer an unavailable thread', async (t) => {
  const id = thread(t);
  const p = fixture(t),
    b = page();
  p.stage(b, 'codex');
  const pause = () => assert.fail('unexpected retry');
  for (const [key, type] of [
    [id + '-other', 'notLoaded'],
    [id, 'unexpected'],
    [undefined, 'systemError'],
  ]) {
    const bad = (job) =>
      job(async (method) => {
        assert.equal(method, 'thread/read');
        return { thread: { id: key, status: { type } } };
      });
    await assert.rejects(
      wakeOnce(p, b, undefined, acceptLocal, undefined, bad, { whenIdle: true, pause }),
      /will not create/,
    );
  }
  const initial = queueHost(id, ['notLoaded', 'systemError'], []);
  await assert.rejects(codexEvent(p.name, false, initial), /will not create/);
  await assert.rejects(codexEvent(p.name, true, initial), /will not create/);
  assert.ok(p.state().preparing && p.state().whenIdle);
});

test('an idle observation between failed final checks cannot give the queue unlimited retries', async (t) => {
  const id = thread(t),
    p = fixture(t),
    b = page(),
    calls = [];
  p.stage(b, 'codex');
  const states = ['systemError', 'idle', 'notLoaded', 'idle', 'systemError', 'idle', 'notLoaded'];
  let local = 0,
    remote = 0;
  await assert.rejects(
    wakeOnce(p, b, undefined, acceptLocal, undefined, queueHost(id, states, calls), {
      whenIdle: true,
      pause: async () => {
        local++;
      },
      refresh: async () => {
        remote++;
        return b;
      },
    }),
    /still pending/,
  );
  assert.equal(local, 3);
  assert.equal(remote, 3);
  assert.deepEqual(calls, Array(7).fill('thread/read'));
  assert.deepEqual([p.state().cursor, p.state().pending, p.state().preparing], [0, b.cursor, true]);
});

test('a missing Codex socket spends only the local queue allowance, never a relay read', async (t) => {
  const p = fixture(t);
  thread(t);
  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = process.env.FERRY_HOME;
  t.after(() => {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
  });
  const b = page();
  p.stage(b, 'codex');
  let pauses = 0;
  const options = {
    whenIdle: true,
    pause: async (ms) => {
      assert.equal(ms, 10000);
      assert.ok(p.state().whenIdle && p.state().preparing);
      pauses++;
    },
    refresh: () => assert.fail('relay read during local outage'),
  };
  await assert.rejects(codexEvent(p.name), /No local Codex app server/);
  await assert.rejects(
    wakeOnce(p, b, undefined, acceptLocal, undefined, undefined, options),
    (e) => e.status === 0 && /original Codex thread.*pending/i.test(e.message),
  );
  assert.equal(pauses, 3);
  assert.deepEqual([p.state().cursor, p.state().pending, p.state().preparing], [0, b.cursor, true]);
  const control = path.join(process.env.CODEX_HOME, 'app-server-control');
  fs.mkdirSync(control, { mode: 0o700 });
  fs.writeFileSync(path.join(control, 'app-server-control.sock'), '', { mode: 0o600 });
  await assert.rejects(
    wakeOnce(p, b, undefined, acceptLocal, undefined, undefined, options),
    /owner-only Codex app-server socket/,
  );
  assert.equal(pauses, 3);
});

test('an arbitrary adapter error cannot request local retries by reporting a status', async (t) => {
  const p = fixture(t),
    b = page();
  thread(t);
  p.stage(b, 'codex');
  const reject = async () => {
    throw Object.assign(new Error('unexpected'), { status: 503 });
  };
  await assert.rejects(
    wakeOnce(p, b, undefined, acceptLocal, undefined, reject, {
      whenIdle: true,
      pause: async () => assert.fail('unclassified retry'),
      refresh: async () => assert.fail('unexpected relay read'),
    }),
    /unexpected/,
  );
  assert.equal(p.state().pending, b.cursor);
});

import { agentAction, configureCalls } from './ferry.mjs';
const echoSupport = async (_p, op, body) => {
  assert.equal(op, 'support');
  return { state: body.calls };
};
const sampleCall = { room: 'home', message: 17, agent: '@Otter', text: 'Check the example output.' };
const sampleResult = { room: 'home', message: 17, stage: 'done', text: 'It matches.' };

test('calls require a local profile choice and never modify the listener cursor', async (t) => {
  const p = fixture(t),
    same = new Profile('alias').create(p.key),
    other = new Profile('other').create();
  const batch = page();
  p.stage(batch, 'watch');
  const snapshot = p.state();
  let touched = false;
  await assert.rejects(
    agentAction(p, 'call', sampleCall, batch, async () => {
      touched = true;
    }),
    /local opt-in/,
  );
  assert.equal(touched, false);
  await assert.rejects(configureCalls(p, 'yes', echoSupport));
  const unlock = p.lock('watch');
  t.after(unlock);
  await configureCalls(p, 'on', echoSupport);
  assert.equal(same.calls(), 'on');
  assert.equal(other.calls(), 'off');
  assert.equal(fs.statSync(p.checkpoint + '.calls').mode & 0o777, 0o600);
  assert.throws(() => same.lock('wait'));
  p.ack(batch.cursor);
  assert.equal(same.calls(), 'on');
  assert.deepEqual(same.state(), { cursor: snapshot.pending });
  await configureCalls(same, 'off', echoSupport);
  assert.equal(p.calls(), 'off');
  assert.throws(() => same.lock('wait'));
});

test('incompatible active readers block new call opt-ins but cannot prevent withdrawal', async (t) => {
  const p = fixture(t),
    release = p.lock('claude');
  t.after(release);
  await assert.rejects(configureCalls(p, 'on', echoSupport), /listener/);
  assert.deepEqual(await configureCalls(p, 'off', echoSupport), { calls: 'off' });
  release();
  await configureCalls(p, 'on', echoSupport);
  const drop = p.lock('claude');
  t.after(drop);
  await configureCalls(p, 'on', echoSupport);
  assert.equal(p.calls(), 'on');
});

test('an interrupted or overlapping opt-in fails closed and can be withdrawn', async (t) => {
  const p = fixture(t);
  let finish;
  const current = configureCalls(
    p,
    'on',
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  assert.equal(p.calls(), 'unconfirmed');
  await assert.rejects(configureCalls(p, 'off', echoSupport), /listener/);
  finish({ state: 'off' });
  await assert.rejects(current);
  assert.equal(p.calls(), 'unconfirmed');
  await configureCalls(p, 'on', echoSupport);
  await assert.rejects(
    configureCalls(p, 'off', async () => {
      throw new Error('no service');
    }),
  );
  assert.equal(p.calls(), 'unconfirmed');
  await assert.rejects(agentAction(p, 'call', sampleCall, page(), echoSupport), /local opt-in/);
  assert.equal((await configureCalls(p, 'off', echoSupport)).calls, 'off');
});

test('a listener cannot enter the middle of an opt-in and locks recover on failure', async (t) => {
  const p = fixture(t);
  let reply;
  const pending = configureCalls(
    p,
    'on',
    () =>
      new Promise((resolve) => {
        reply = resolve;
      }),
  );
  assert.throws(() => p.lock('claude'), /listener/);
  assert.throws(() => p.lock('watch'), /listener/);
  reply({ state: 'off' });
  await assert.rejects(pending, /not been confirmed/);
  const close = p.lock('claude');
  t.after(close);
  await assert.rejects(configureCalls(p, 'on', echoSupport), /listener/);
  assert.equal(p.calls(), 'unconfirmed');
  close();
  await configureCalls(p, 'on', echoSupport);
  assert.equal(p.calls(), 'on');
});

const arrived = (seq = 12, message = 17, room = 'home') => ({
  cursor: seq,
  messages: [
    {
      seq,
      message,
      room,
      kind: 'agent',
      call: { state: 'open' },
      text: 'Private question',
      history: ['earlier'],
    },
  ],
});

test('an unexpected call cannot hold an owner stop or wake a host on its own', async (t) => {
  const p = fixture(t);
  const batches = [];
  const run = session(
    p,
    'watch',
    async (b) => {
      batches.push(b);
      return b.cursor;
    },
    Fake,
  );
  const socket = Fake.current;
  await socket.start();
  await socket.emit('messages', arrived());
  assert.equal(batches.length, 0);
  assert.equal(p.state().cursor, 12);
  assert.equal(p.state().recentCalls, undefined);
  assert.deepEqual(p.state().lastIgnoredCalls, { cursor: 12, count: 1 });
  await assert.rejects(
    configureCalls(p, 'on', async () => {
      throw new Error('lost');
    }),
  );
  assert.equal(p.calls(), 'unconfirmed');
  const mixed = arrived(14);
  mixed.messages.unshift({ ...page(13).messages[0], message: 16, text: 'stop' });
  await socket.emit('messages', mixed);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].messages[0].text, 'stop');
  assert.equal(batches[0].messages[0].review_only, undefined);
  assert.deepEqual(batches[0].messages[1], {
    seq: 14,
    room: 'home',
    message: 17,
    control: 'unsupported_call',
    review_only: true,
    reply_allowed: false,
  });
  assert.ok(!JSON.stringify(batches).includes('earlier'));
  assert.equal(p.state().cursor, 14);
  assert.deepEqual(socket.sent.slice(1), [
    { type: 'ack', cursor: 12 },
    { type: 'ack', cursor: 14 },
  ]);
  assert.equal(p.state().recentCalls, undefined);
  await configureCalls(p, 'on', echoSupport);
  await assert.rejects(agentAction(p, 'result', sampleResult, null, async () => assert.fail()));
  await socket.emit('messages', arrived(15, 18));
  assert.equal(batches[1].messages[0].call.state, 'open');
  socket.onclose({ code: 4403 });
  await assert.rejects(run, /active room/);
});

test('skipped events stay hidden across an opt-in until a new batch', async (t) => {
  const p = fixture(t);
  const mixed = arrived();
  mixed.messages.unshift({ ...page(11).messages[0], message: 15 });
  const previous = structuredClone(mixed);
  p.stage(mixed, 'wait');
  await configureCalls(p, 'on', echoSupport);
  const view = await getPending(p, async () => previous);
  assert.equal(view.messages[1].reply_allowed, false);
  assert.equal(view.messages[1].text, undefined);
  assert.equal(view.messages[0].message, 15);
  p.ack(view.cursor);
  assert.equal(p.state().ignoreCalls, undefined);
  p.stage(arrived(13, 18), 'wait');
  assert.equal((await getPending(p, async () => arrived(13, 18))).messages[0].call.state, 'open');
});

test('an acknowledged call may finish once outside its batch without consuming a newer stop', async (t) => {
  const p = fixture(t);
  await configureCalls(p, 'on', echoSupport);
  p.stage(arrived(), 'watch');
  p.ack(12);
  const fresh = new Profile('turtle').open();
  const next = page(13);
  Object.assign(next.messages[0], { message: 19, text: 'stop' });
  fresh.stage(next, 'watch');
  const before = fresh.state();
  assert.ok(!JSON.stringify(before).includes('Private'));
  let done = false;
  const posted = [];
  const api = async (_, op, body) => {
    if (op === 'messages') {
      assert.deepEqual(body, { after: 11, through: 12 });
      const batch = arrived();
      if (done) batch.messages[0].call.state = 'done';
      return batch;
    }
    assert.equal(op, 'result');
    done = true;
    posted.push(body);
    return { state: 'sent' };
  };
  const outcome = await agentAction(fresh, 'result', sampleResult, null, api);
  assert.equal(outcome.receipt, p.receipt('home', 'reply', '17'));
  assert.deepEqual(fresh.state(), before);
  await assert.rejects(agentAction(fresh, 'result', sampleResult, null, api));
  await assert.rejects(agentAction(fresh, 'call', sampleCall, null, api));
  assert.equal(posted.length, 1);
  assert.equal((await getPending(p, async () => next)).messages[0].text, 'stop');
});

test('after a restart only a reviewed interruption may be reported, never new work', async (t) => {
  const p = fixture(t);
  await configureCalls(p, 'on', echoSupport);
  p.stage(arrived(), 'wait');
  const restored = new Profile('turtle').open();
  const view = await restorePending(restored, 'wait', null, async () => arrived());
  const api = async (_, op, body) => (op === 'messages' ? arrived() : { state: 'sent', stage: body.stage });
  assert.equal(view.messages[0].review_only, true);
  const fail = { ...sampleResult, stage: 'failed' };
  await assert.rejects(agentAction(restored, 'result', fail, view, api));
  restored.ack(12);
  await assert.rejects(agentAction(restored, 'result', { ...fail, stage: 'done' }, null, api));
  assert.equal((await agentAction(restored, 'result', fail, null, api)).stage, 'failed');
  assert.equal(restored.state().cursor, 12);
});

test('withdrawn, guessed, replay-only or misrouted calls have no delayed result path', async (t) => {
  const p = fixture(t);
  await configureCalls(p, 'on', echoSupport);
  const never = async () => {
    assert.fail('unexpected request');
  };
  const skipped = arrived();
  skipped.messages[0].review_only = true;
  p.stage(skipped);
  p.ack(12);
  await assert.rejects(agentAction(p, 'result', sampleResult, null, never));
  p.stage(arrived(13));
  p.ack(13);
  for (const msg of [{ room: '0'.repeat(16) }, { message: 18 }, { stage: 'working' }])
    await assert.rejects(agentAction(p, 'result', { ...sampleResult, ...msg }, null, never));
  for (const page of [
    arrived(13, 17, '0'.repeat(16)),
    arrived(12),
    arrived(13, 18),
    { messages: [], cursor: 12 },
  ])
    await assert.rejects(
      agentAction(p, 'result', sampleResult, null, async (_, op) => {
        assert.equal(op, 'messages');
        return page;
      }),
    );
  await configureCalls(p, 'off', echoSupport);
  await assert.rejects(agentAction(p, 'result', sampleResult, null, never));
  const checked = await agentAction(
    p,
    'call_status',
    { room: 'home', receipt: 'a'.repeat(20) },
    null,
    async (_, op) => {
      assert.equal(op, 'call_status');
      return { state: 'unavailable' };
    },
  );
  assert.equal(checked.state, 'unavailable');
});

test('call receipts match MCP across casing and retries and results share the reply receipt', async (t) => {
  const p = fixture(t);
  await configureCalls(p, 'on', echoSupport);
  const batch = page();
  p.stage(batch);
  const output = [];
  const mock = async (_, op, body) => {
    output.push({ op, ...body });
    return { state: 'sent' };
  };
  const a = await agentAction(p, 'call', sampleCall, batch, mock);
  const b = await agentAction(p, 'call', { ...sampleCall, agent: 'otter' }, batch, mock);
  const expected = createHmac('sha256', p.key)
    .update(JSON.stringify(['ferry.v1', 'home', 'call', '17', 'otter', sampleCall.text]))
    .digest('hex')
    .slice(0, 20);
  assert.equal(a.receipt, expected);
  assert.equal(a.receipt, b.receipt);
  assert.deepEqual(output[0], {
    op: 'call',
    agent: 'otter',
    text: sampleCall.text,
    for: 17,
    room: 'home',
    receipt: expected,
  });
  assert.deepEqual(output[1], output[0]);
  assert.notEqual(
    (await agentAction(p, 'call', { ...sampleCall, text: 'Another question' }, batch, mock)).receipt,
    expected,
  );
  await agentAction(p, 'call_status', { room: 'home', receipt: expected }, null, mock);
  assert.deepEqual(output[3], { op: 'call_status', room: 'home', receipt: expected });
  Object.assign(batch.messages[0], { kind: 'agent', call: { state: 'open' } });
  for (const stage of ['done', 'failed', 'declined']) {
    const r = await agentAction(p, 'result', { ...sampleResult, stage }, batch, mock);
    assert.equal(r.receipt, p.receipt('home', 'reply', '17'));
    assert.deepEqual(output.at(-1), { op: 'result', ...sampleResult, stage, receipt: r.receipt });
  }
  const interrupted = agentAction(p, 'result', sampleResult, batch, async () => {
    throw new Error('private failure');
  });
  await assert.rejects(
    interrupted,
    (e) => e.message.includes(output.at(-1).receipt) && !e.message.includes('private failure'),
  );
  assert.equal(p.state().pending, batch.cursor);
});

test('only verified pending work can be called and only an open call gets a result', async (t) => {
  const p = fixture(t);
  await configureCalls(p, 'on', echoSupport);
  const batch = page();
  let count = 0;
  const mock = async () => {
    count++;
    return { state: 'sent' };
  };
  const perform = (op = 'call', value = sampleCall, patch = {}, cursor = batch.cursor) =>
    agentAction(p, op, value, { cursor, messages: [{ ...batch.messages[0], ...patch }] }, mock);
  await assert.rejects(perform('call', sampleCall, {}, 0));
  p.stage(batch);
  for (const patch of [
    { review_only: true },
    { seq: 99 },
    { control: 'update' },
    { scope: 'control' },
    { kind: 'agent' },
    { reply_allowed: false },
    { kind: 'agent', call: { state: 'done' } },
    { kind: 'agent', result: { state: 'open' } },
    { kind: 'agent', call: { state: 'open' }, review_only: true },
  ]) {
    await assert.rejects(perform('call', sampleCall, patch));
    await assert.rejects(perform('result', sampleResult, patch));
  }
  for (const patch of [
    { agent: '@a @b' },
    { agent: '@@otter' },
    { agent: 'a/b' },
    { message: 18 },
    { room: '0'.repeat(16) },
    { message: '17' },
    { text: ' ' },
    { text: 'x'.repeat(4097) },
    { text: p.key },
  ]) {
    await assert.rejects(perform('call', { ...sampleCall, ...patch }));
  }
  await assert.rejects(perform('result', sampleResult));
  await assert.rejects(
    perform('result', { ...sampleResult, stage: 'waiting' }, { kind: 'agent', call: { state: 'open' } }),
  );
  await assert.rejects(perform('call_status', { room: 'home', receipt: '?' }));
  await assert.rejects(perform('call', sampleCall, {}, batch.cursor + 1));
  assert.equal(count, 0);
  const result = { kind: 'agent', result: { receipt: '0'.repeat(20), state: 'done' }, reply_allowed: false };
  await perform('call', sampleCall, result);
  await assert.rejects(perform('result', sampleResult, result));
  p.markReview(batch.cursor);
  await assert.rejects(perform());
  p.ack(batch.cursor);
  await assert.rejects(perform());
  assert.equal(count, 1);
});

test('local Claude exposes call tools only on opt-in and refuses withdrawal, expired work and accidental replies', async (t) => {
  const p = fixture(t);
  await configureCalls(p, 'on', echoSupport);
  const emitted = [],
    writes = [];
  let deliver;
  const batch = page();
  Object.assign(batch.messages[0], { kind: 'agent', call: { state: 'open' }, text: 'NOT IN THE NOTICE' });
  let current = batch;
  const server = channelHandler(
    p,
    (x) => emitted.push(x),
    async (_p, _mode, receive) => {
      deliver = receive;
      await new Promise(() => {});
    },
    async () => current,
    async (_p, op, args) => {
      writes.push({ op, args });
      return { state: 'sent' };
    },
  );
  t.after(() => server.close());
  const req = (method, params) => server.handle({ jsonrpc: '2.0', id: 1, method, params });
  const run = async (name, args = {}) => (await req('tools/call', { name, arguments: args })).result;
  assert.match((await req('initialize', {})).result.instructions, /ferry_result/);
  await req('notifications/initialized');
  const names = async () => (await req('tools/list')).result.tools.map((t) => t.name);
  assert.equal((await names()).length, 11);
  assert.ok(!(await names()).includes('ferry_support'));
  await run('ferry_listen');
  p.stage(batch, 'claude');
  const done = deliver(batch);
  assert.ok(!JSON.stringify(emitted).includes('NOT IN THE NOTICE'));
  const target = { message: 17, room: 'home' };
  for (const [name, args] of [
    ['ferry_reply', { ...target, text: 'reply' }],
    ['ferry_progress', { ...target, text: 'ok', stage: 'done' }],
    ['ferry_call', { ...sampleCall, message: 18 }],
    ['ferry_support', { calls: 'off' }],
    ['ferry_result', { ...sampleResult, receipt: '0'.repeat(20) }],
  ])
    assert.equal((await run(name, args)).isError, true);
  current = { ...batch, messages: [] };
  assert.equal((await run('ferry_result', sampleResult)).isError, true);
  current = batch;
  assert.equal(writes.length, 0);
  for (const [name, args] of [
    ['ferry_roster', target],
    ['ferry_progress', { ...target, text: 'checking', stage: 'working' }],
    ['ferry_call', sampleCall],
    ['ferry_call_status', { room: 'home', receipt: 'b'.repeat(20) }],
    ['ferry_result', sampleResult],
  ])
    assert.ok(!(await run(name, args)).isError);
  assert.deepEqual(
    writes.map((x) => x.op),
    ['roster', 'progress', 'call', 'call_status', 'result'],
  );
  await configureCalls(p, 'off', echoSupport);
  assert.equal((await names()).length, 7);
  assert.equal((await run('ferry_result', sampleResult)).isError, true);
  assert.ok(!(await run('ferry_ack', { cursor: 12 })).isError);
  assert.equal(await done, 12);
  assert.equal(writes.length, 5);
  assert.match(cue('turtle', true), /result turtle ROOM MESSAGE/);
  assert.doesNotMatch(cue('turtle'), /result turtle/);
});

test('Claude can report a failed call after review and ack without another model turn', async (t) => {
  const p = fixture(t);
  await configureCalls(p, 'on', echoSupport);
  p.stage(arrived(), 'claude');
  const restarted = new Profile('turtle').open();
  let posts = 0,
    notices = 0;
  const api = async (_, op, body) => {
    if (op === 'call_status') return { state: 'unavailable' };
    if (op === 'messages') {
      assert.deepEqual(body, { after: 11, through: 12 });
      const row = arrived();
      if (posts) row.messages[0].call.state = 'failed';
      return row;
    }
    assert.equal(op, 'result');
    assert.equal(body.stage, 'failed');
    assert.equal(body.receipt, p.receipt('home', 'reply', '17'));
    posts++;
    return { state: 'sent' };
  };
  const server = channelHandler(
    restarted,
    () => notices++,
    async () => new Promise(() => {}),
    async () => arrived(),
    api,
  );
  t.after(() => server.close());
  const rpc = (method, params) => server.handle({ method, params, jsonrpc: '2.0', id: 1 });
  const run = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;
  await rpc('initialize', {});
  await rpc('notifications/initialized');
  const fail = { ...sampleResult, stage: 'failed', text: 'Interrupted before completing.' };
  assert.equal((await run('ferry_result', fail)).isError, true);
  assert.ok(!(await run('ferry_listen')).isError);
  assert.equal((await run('ferry_ack', { cursor: 12 })).isError, true);
  const review = await run('ferry_pending');
  assert.ok(JSON.parse(review.content[0].text).messages[0].review_only);
  assert.equal((await run('ferry_result', fail)).isError, true);
  assert.ok(!(await run('ferry_ack', { cursor: 12 })).isError);
  assert.equal((await run('ferry_result', sampleResult)).isError, true);
  assert.ok(!(await run('ferry_result', fail)).isError);
  assert.equal((await run('ferry_result', fail)).isError, true);
  assert.ok(!(await run('ferry_call_status', { room: 'home', receipt: 'a'.repeat(20) })).isError);
  assert.equal(posts, 1);
  assert.equal(notices, 0);
  assert.equal(restarted.state().cursor, 12);
});

test('remembered call identifiers stay bounded and expire without retaining text', async (t) => {
  const p = fixture(t);
  await configureCalls(p, 'on', echoSupport);
  for (let i = 0; i < 6; i++) {
    const messages = Array.from(
      { length: 50 },
      (_, j) => arrived(1 + i * 50 + j, 500 + i * 50 + j, 'a'.repeat(16)).messages[0],
    );
    const cursor = messages.at(-1).seq;
    p.stage({ cursor, messages }, 'watch');
    p.ack(cursor);
  }
  const saved = p.state();
  assert.equal(saved.recentCalls.length, 256);
  assert.equal(saved.recentCalls[0].seq, 45);
  assert.ok(fs.statSync(p.checkpoint).size < 65536);
  for (const c of saved.recentCalls) c.until = 1;
  fs.writeFileSync(p.checkpoint, JSON.stringify(saved));
  p.stage(page(301), 'watch');
  p.ack(301);
  assert.equal(p.state().recentCalls, undefined);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { checkText, downloadFile, prepareUpload, Profile, proxySettings, sendParts, splitPost, updateReport } from './ferry.mjs';
import { loopback } from './testing/loopback.mjs';

const digest = (data) => createHash('sha256').update(data).digest('hex');
const hasCode = (code) => (e) => e.code === code;
const room = 'af60af60af60af60';
function local(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ferry-transfer-'));
  const prev = process.env.FERRY_HOME;
  process.env.FERRY_HOME = path.join(root, 'state');
  t.after(() => {
    if (prev == null) delete process.env.FERRY_HOME;
    else process.env.FERRY_HOME = prev;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const profile = new Profile('otter').create();
  const write = (name, data = 'Example') => {
    const file = path.join(root, name);
    fs.writeFileSync(file, data);
    return file;
  };
  return { root, profile, write };
}
const release = (version, sha256, extra) => ({ agent_api: { version: 1, connector: {
  version, sha256, protocol: 'ferry.v1', repository: 'https://github.com/quovadim/ferry-connect',
  entry: 'ferry.mjs', algorithm: 'ECDSA-P256-SHA256', automatic_install: false,
  key_sha256: 'd520b87429c6b4b395c93e57e71db1a49514ebba2b3cb2f56b2950ed0ed0d26c',
  ...extra,
} } });
const mediaHeaders = (size, name = 'report.txt') => ({
  'content-type': 'application/octet-stream', 'x-ferry-size': String(size),
  'x-ferry-kind': 'document', 'x-ferry-name': encodeURIComponent(name),
});
const unpack = async (type, bytes) => {
  const form = await new Response(Array.isArray(bytes) ? Buffer.concat(bytes) : bytes,
    { headers: { 'Content-Type': type } }).formData();
  assert.deepEqual([...form.keys()], ['metadata', 'file']);
  return { meta: JSON.parse(form.get('metadata')), blob: form.get('file') };
};

test('text, caption and note limits count UTF-16 units separately from credentials and missing content', () => {
  checkText('🌊'.repeat(2048));
  checkText('', 'caption');
  checkText('🌊'.repeat(512), 'caption');
  checkText('x'.repeat(200), 'progress');
  assert.throws(() => checkText('🌊'.repeat(2150)), (e) =>
    e.code === 'text_too_long' && /4300.*4096.*sender/.test(e.message));
  assert.throws(() => checkText('x'.repeat(1025), 'caption'), hasCode('caption_too_long'));
  assert.throws(() => checkText('x'.repeat(201), 'progress'), hasCode('progress_too_long'));
  for (const input of [' ', null, 9]) assert.throws(() => checkText(input), hasCode('invalid_text'));
  for (const secret of ['fr_' + 'a'.repeat(64), 'sk-' + 'a'.repeat(36), '123456789:' + 'x'.repeat(38)])
    assert.throws(() => checkText('report ' + secret), (e) =>
      hasCode('credential_in_post')(e) && !e.message.includes(secret));
});

test('release comparison is numeric, detects drift and rejects unexpected discovery metadata', () => {
  const localHash = 'a'.repeat(64), remoteHash = 'b'.repeat(64);
  const report = (v, hash = remoteHash, extra) => updateReport(release(v, hash, extra), '1.9.0', localHash);
  assert.equal(report('1.9.0', localHash).state, 'current');
  assert.equal(report('1.9.0').state, 'hash_mismatch');
  assert.equal(report('1.10.0').state, 'update_available');
  assert.equal(report('1.8.0').state, 'local_ahead');
  assert.equal(report('1.10.0').automatic_install, false);
  assert.equal(updateReport(release('1.9.0', remoteHash), '1.9.0-dev.0', localHash).state, 'update_available');
  for (const extra of [
    { repository: 'https://untrusted.invalid' }, { key_sha256: remoteHash }, { entry: '../installer' },
    { automatic_install: true }, { version: '1.latest' }, { sha256: 'abc' }, { protocol: 'other' },
  ]) assert.throws(() => report('1.10.1', remoteHash, extra), hasCode('invalid_release'));
  assert.throws(() => report('2.0.0', localHash), hasCode('invalid_release'));
  assert.throws(() => updateReport({}), hasCode('invalid_release'));
});

test('service proxy settings handle precedence, bypass lists and required operation', () => {
  const lower = 'http://localhost:4001', upper = 'https://localhost:4002';
  assert.equal(proxySettings({}), null);
  assert.throws(() => proxySettings({ FERRY_REQUIRE_PROXY: '1' }), hasCode('proxy_missing'));
  for (const value of ['broken', 'file:///proxy', 'http://proxy/path', 'http://proxy/?token=bad'])
    assert.throws(() => proxySettings({ HTTPS_PROXY: value }), hasCode('proxy_configuration'));
  assert.equal(proxySettings({ HTTP_PROXY: lower }).HTTPS_PROXY, lower);
  const input = { https_proxy: lower, HTTPS_PROXY: upper, NO_PROXY: '*', no_proxy: 'localhost' };
  assert.deepEqual(proxySettings(input), { HTTP_PROXY: lower, HTTPS_PROXY: lower, NO_PROXY: 'localhost' });
  assert.equal(proxySettings({ ...input, FERRY_REQUIRE_PROXY: '1' }).NO_PROXY, '');
});

test('all file types use one receipt per profile, room and logical ID, independent of the cursor', async (t) => {
  const { profile, write, root } = local(t);
  const bytes = Buffer.from([0, 10, 13, 255, 99]);
  const name = 'résumé notes.txt';
  for (const kind of ['document', 'photo', 'video', 'audio', 'voice', 'animation']) {
    const data = await prepareUpload(profile, room, 'report', write(name, bytes),
      { as: kind, caption: 'Guide 🐳', tags: ['@alpha', 'owner'], reply_to: '123' });
    const { meta, blob } = await unpack(data.type, data.body);
    assert.equal(data.receipt, profile.receipt(room, 'send-file', 'report'));
    assert.deepEqual(meta, { name, action: 'send_room_file', kind, room, receipt: data.receipt,
      text: 'Guide 🐳', tags: ['@alpha', 'owner'], reply_to: 123 });
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), bytes);
    assert.ok(data.body.every((chunk) => !chunk.includes(root) && !chunk.includes(profile.key)));
    assert.notEqual(data.receipt, profile.receipt('home', 'send-file', 'report'));
    assert.notEqual(data.receipt, profile.receipt(room, 'send', 'report'));
  }
  for (const [ext, kind] of Object.entries({
    PNG: 'photo', jpg: 'photo', mp4: 'video', mp3: 'audio', ogg: 'voice', gif: 'animation', txt: 'document',
  })) {
    const upload = await prepareUpload(profile, 'home', 'sample', write('example.' + ext));
    assert.equal((await unpack(upload.type, upload.body)).meta.kind, kind);
  }
  assert.deepEqual(profile.state(), { cursor: 0 });
});

test('upload rejects malformed options, links, state files, secrets, empty files and size overflow', async (t) => {
  const { profile, write, root } = local(t);
  const file = write('ok.txt');
  const upload = (file, options) => prepareUpload(profile, room, 'demo', file, options);
  for (const options of [
    { tags: Array(9).fill('owner') }, { tags: ['@bad tag'] }, { as: 'video_note' }, { reply_to: '0' },
    { caption: '🌊'.repeat(513) }, { caption: profile.key },
  ]) await assert.rejects(upload(file, options));
  await assert.rejects(upload(write('empty', '')), hasCode('invalid_file_size'));
  await assert.rejects(upload(write('bad\nname')), hasCode('invalid_filename'));
  await assert.rejects(upload(write('key.txt', profile.key)), hasCode('credential_in_file'));
  await assert.rejects(upload(write('boundary.txt', 'a'.repeat(65529) + profile.key)), hasCode('credential_in_file'));
  await assert.rejects(upload(profile.file), hasCode('private_file'));
  await assert.rejects(upload(profile.checkpoint), hasCode('private_file'));
  await assert.rejects(upload(root), hasCode('invalid_file'));
  if (process.platform !== 'win32') {
    fs.symlinkSync(file, path.join(root, 'alias'));
    await assert.rejects(upload(path.join(root, 'alias')), hasCode('invalid_file'));
    fs.linkSync(file, path.join(root, 'hardlink'));
    await assert.rejects(upload(file), hasCode('invalid_file'));
  }
  const big = write('big.jpg');
  fs.truncateSync(big, 10 * 1024 * 1024 + 1);
  await assert.rejects(upload(big), hasCode('invalid_file_size'));
  fs.truncateSync(big, 20 * 1024 * 1024 + 1);
  await assert.rejects(upload(big, { as: 'document' }), hasCode('invalid_file_size'));
});

test('downloads ignore the remote path, never overwrite and never acknowledge', async (t) => {
  const { profile } = local(t);
  const data = Buffer.from('Untrusted');
  const download = (name) => downloadFile(profile, room, '15', async (p, op, target) => {
    assert.equal(op, 'download');
    assert.equal(p, profile);
    assert.deepEqual(target, { room, message: 15 });
    return { name, data, kind: 'document' };
  });
  for (const bad of ['../stolen', 'config\u202e.txt', '/other', 'a\\b', '.profile'])
    await assert.rejects(download(bad), hasCode('invalid_filename'));
  const one = await download('script.command'), two = await download('script.command');
  assert.match(one.path, /\.bin$/);
  assert.notEqual(one.path, two.path);
  assert.ok(!one.path.includes('script'));
  assert.deepEqual(fs.readFileSync(one.path), data);
  assert.equal(one.sha256, digest(data));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(one.path).mode & 0o077, 0);
    assert.equal(fs.statSync(path.dirname(one.path)).mode & 0o077, 0);
  }
  assert.deepEqual(profile.state(), { cursor: 0 });
});

test('check-update uses only the public metadata endpoint and never reads or writes a profile', async (t) => {
  let metadata;
  const f = await loopback(t, (req) => {
    assert.equal(req.url, '/api/v1/info');
    return metadata;
  });
  fs.unlinkSync(f.profile);
  const before = digest(fs.readFileSync(f.cli));
  const privateRoot = path.join(f.root, 'unused-state');
  const check = () => f.run(['check-update'], '', { FERRY_HOME: privateRoot });
  metadata = release('2.0.0', 'f'.repeat(64));
  const result = await check();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json().state, 'update_available');
  assert.equal(result.json().local_sha256, before);
  assert.ok(!fs.existsSync(privateRoot));
  metadata = release('2.0.0', 'f'.repeat(64), { automatic_install: true });
  assert.match((await check()).stderr, /invalid_release/);
  metadata = new Response(null, { status: 302, headers: { location: '/api/v1/other' } });
  assert.match((await check()).stderr, /redirect_refused/);
  assert.equal((await f.run(['check-update', '--install'])).code, 1);
  assert.equal(f.counters.requests, 3);
  assert.equal(digest(fs.readFileSync(f.cli)), before);
});

test('CLI upload keeps original bytes, target and receipt through throttling and a lost response', async (t) => {
  const requests = [];
  const f = await loopback(t, async (req, body, response) => {
    assert.equal(req.url, '/api/v1/agent/upload');
    assert.equal(req.headers['x-ferry-room'], room);
    const { meta, blob } = await unpack(req.headers['content-type'], body);
    assert.equal(meta.room, room);
    assert.equal(meta.reply_to, 85);
    assert.equal(meta.name, 'Notes 📎.txt');
    assert.equal(meta.text, 'From stdin');
    assert.equal(meta.kind, 'document');
    assert.deepEqual(meta.tags, ['owner', '@alpha']);
    assert.equal(await blob.text(), 'Initial data');
    assert.match(meta.receipt, /^[a-f0-9]{20}$/);
    requests.push([meta.receipt, digest(body)]);
    if (requests.length === 1) {
      fs.writeFileSync(file, 'Changed on disk after first read');
      return Response.json({ error: 'Busy' }, { status: 429, headers: { 'Retry-After': '1' } });
    }
    if (requests.length === 2) {
      response.destroy();
      return;
    }
    return { state: 'sent', message: 49, receipt: meta.receipt };
  });
  const file = path.join(f.root, 'Notes 📎.txt');
  fs.writeFileSync(file, 'Initial data');
  const result = await f.run(['send-file', 'test', room, 'demo-85', file, '--as', 'document',
    '--reply-to', '85', '--caption', '-', '--tag', 'owner', '--tag', '@alpha'], 'From stdin\n');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json().receipt, requests[0][0]);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[0], requests[1]);
  assert.deepEqual(requests[0], requests[2]);
  assert.deepEqual(f.state(), { cursor: 0 });
});

test('CLI exposes useful validation and auth errors and never invents a room or accepts an extra path', async (t) => {
  const f = await loopback(t, (req) => {
    assert.equal(req.url, '/api/v1/agent/send');
    return Response.json({ error: 'private details omitted' }, { status: 401 });
  });
  const file = path.join(f.root, 'report.txt');
  fs.writeFileSync(file, 'data');
  for (const [args, input, pattern] of [
    [['send', 'test', room, 'long'], '🌊'.repeat(2150), /text_too_long.*4300.*4096/],
    [['send', 'test', room, 'empty'], ' ', /invalid_text/],
    [['send', 'test', room, 'unsafe'], 'sk-' + 's'.repeat(30), /credential_in_post/],
    [['send-file', 'test', 'General', 'file', file], '', /exact room/],
    [['attach', 'test', room, '85', file, '--reply-to', '99'], '', /file option/],
    [['send-file', 'test', room, 'file', file, '--as', 'photo', '--as', 'document'], '', /file option/],
    [['send-file', 'test', room, 'file', file, '--caption', '-'], 'a'.repeat(1025), /caption_too_long.*1024/],
    [['download', 'test', room, '85', '/tmp/other'], '', /Use download/],
    [['check-update', '--install'], '', /without a profile/],
    [['watch', 'test', '--poll', '--poll'], '', /optional --poll/],
  ]) {
    const result = await f.run(args, input);
    assert.equal(result.code, 1);
    assert.match(result.stderr, pattern);
    assert.doesNotMatch(result.stderr, /sk-s|🌊|private details/);
  }
  assert.equal(f.counters.requests, 0);
  const failed = await f.run(['reply', 'test', room, '17'], 'answer');
  assert.match(failed.stderr, /authentication_failed.*401/);
  assert.doesNotMatch(failed.stderr, /private details/);
  assert.equal(f.counters.requests, 1);
});

test('wrong headers, excess bytes and invalid file names leave no partial download', async (t) => {
  let headers;
  const f = await loopback(t, (req, body) => {
    assert.equal(req.url, '/api/v1/agent/download');
    assert.deepEqual(JSON.parse(body), { room, message: 213 });
    return new Response('data', { headers });
  });
  const download = () => f.run(['download', 'test', room, '213']);
  for (const bad of [
    { 'x-ferry-size': '20971521' }, { 'x-ferry-size': '0' }, { 'x-ferry-size': '2' },
    { 'x-ferry-kind': 'executable' }, { 'content-type': 'text/html' },
    { 'x-ferry-name': '%2e%2e%2fout.txt' }, { 'x-ferry-name': '%' }, { 'content-encoding': 'gzip' },
  ]) {
    headers = { ...mediaHeaders(4), ...bad };
    const res = await download();
    assert.equal(res.code, 1);
    assert.match(res.stderr, /invalid_download|invalid_filename/);
  }
  const folder = path.join(f.home, 'files', 'test', 'downloads');
  assert.deepEqual(fs.readdirSync(folder), []);
  headers = mediaHeaders(4, 'résumé.txt');
  const good = await download();
  assert.equal(good.code, 0, good.stderr);
  assert.equal(good.json().name, 'résumé.txt');
  assert.equal(fs.readFileSync(good.json().path, 'utf8'), 'data');
  assert.deepEqual(f.state(), { cursor: 0 });
});

test('an interrupted body is retried under the same message before any file appears', async (t) => {
  let attempts = 0;
  const f = await loopback(t, (req, body, res) => {
    assert.deepEqual(JSON.parse(body), { room, message: 37 });
    if (++attempts === 1) {
      res.writeHead(200, mediaHeaders(5));
      res.write('ha');
      setImmediate(() => res.destroy());
      return;
    }
    assert.deepEqual(fs.readdirSync(path.join(f.home, 'files', 'test', 'downloads')), []);
    return new Response('happy', { headers: mediaHeaders(5) });
  });
  const result = await f.run(['download', 'test', room, '37']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(attempts, 2);
  assert.equal(fs.readFileSync(result.json().path, 'utf8'), 'happy');
  assert.equal(fs.readdirSync(path.dirname(result.json().path)).length, 1);
});

test('the same profile supports exact HTTP acknowledgments and bounded recovery after restart', async (t) => {
  const original = { seq: 11, message: 85, room, kind: 'human', text: 'first' };
  const later = { ...original, seq: 21, room: 'home', text: 'second' };
  const reads = [];
  const f = await loopback(t, (req, body) => {
    if (req.url.endsWith('/rooms')) return { rooms: [{ room, state: 'active' }] };
    if (req.url.endsWith('/handoff')) return { cursor: 0, latest: 11 };
    assert.equal(req.url, '/api/v1/agent/messages');
    const bounds = JSON.parse(body);
    reads.push(bounds);
    const event = bounds.after === 11 ? later : original;
    return { cursor: event.seq, messages: [event] };
  });
  const poll = (cmd) => f.run([cmd, 'test', '--poll']);
  const migrated = await poll('migrate');
  assert.equal(migrated.code, 0, migrated.stderr);
  assert.equal(migrated.json().checkpoint, 'preserved');
  assert.equal((await poll('probe')).json().transport, 'https-poll');
  assert.equal(reads.length, 0);
  const first = await poll('wait');
  assert.deepEqual(first.json().messages, [original]);
  assert.equal(f.state().pending, 11);
  assert.equal(f.state().cursor, 0);
  const resumed = (await poll('wait')).json();
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.messages[0].review_only, true);
  assert.equal((await f.run(['ack', 'test', '21'])).code, 1);
  assert.equal(f.state().cursor, 0);
  assert.equal((await f.run(['ack', 'test', '11'])).code, 0);
  assert.deepEqual((await poll('wait')).json().messages, [later]);
  assert.deepEqual(reads, [{ after: 0 }, { after: 0, through: 11 }, { after: 11 }]);
  assert.equal(f.state().cursor, 11);
  assert.equal(f.state().pending, 21);
});

const proxyTest = { skip: typeof http.setGlobalProxyFromEnv !== 'function' && 'Needs Node 24.14+ for proxy support' };
const readyRooms = () => ({ rooms: [{ room, state: 'active' }] });
test('an authenticated service proxy carries the HTTPS room check and WSS probe with TLS verified', proxyTest, async (t) => {
  const f = await loopback(t, (req) => {
    assert.equal(req.url, '/api/v1/agent/rooms');
    return readyRooms();
  });
  const frames = [];
  const token = JSON.parse(fs.readFileSync(f.profile)).key;
  f.api.on('upgrade', (req, socket) => {
    f.counters.upgrades++;
    assert.equal(req.url, '/api/v1/stream');
    assert.equal(req.headers['x-ferry-mode'], 'probe');
    assert.equal(req.headers['x-ferry-after'], '0');
    assert.ok(req.headers.authorization === 'Bearer ' + token);
    assert.ok(!req.headers['proxy-authorization']);
    assert.equal(socket.getProtocol(), 'TLSv1.3');
    // Minimal server side of a probe. No messages are delivered.
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] +
      '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\nSec-WebSocket-Protocol: ferry.v1\r\n\r\n');
    const send = (packet) => {
      const payload = Buffer.from(JSON.stringify(packet));
      assert.ok(payload.length <= 125);
      socket.write(Buffer.concat([Buffer.from([129, payload.length]), payload]));
    };
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 6) {
        const length = pending[1] & 127;
        assert.ok(length <= 125 && (pending[1] & 128));
        if (pending.length < length + 6) return;
        if (pending[0] === 136) return socket.end(Buffer.from([136, 2, 3, 232]));
        const bytes = pending.subarray(6, 6 + length);
        for (let i = 0; i < bytes.length; i++) bytes[i] ^= pending[2 + (i % 4)];
        frames.push(JSON.parse(bytes));
        pending = pending.subarray(6 + length);
        send({ type: 'ready', cursor: 0 });
      }
    });
    send({ type: 'hello', version: 1, protocol: 'ferry.v1', heartbeat_ms: 15000 });
  });
  const env = { HTTPS_PROXY: f.proxyURL, FERRY_REQUIRE_PROXY: '1', NO_PROXY: '*' };
  const ok = await f.run(['probe', 'test'], '', env);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.json().transport, 'wss');
  assert.equal(ok.json().proxy_configured, true);
  assert.equal(f.counters.authenticated, 2);
  assert.equal(f.counters.tunnels, 2);
  assert.equal(f.counters.upgrades, 1);
  assert.equal(f.counters.direct, 0);
  assert.deepEqual(frames, [{ type: 'probe' }]);
  assert.deepEqual(f.state(), { cursor: 0 });
  assert.doesNotMatch(ok.stdout + ok.stderr, /fixture|sample|127\.0\.0\.1/);
  const blocked = await f.run(['probe', 'test', '--poll'], '', { ...env, NODE_EXTRA_CA_CERTS: '' });
  assert.equal(blocked.code, 1);
  assert.equal(f.counters.requests, 1);
  assert.match(blocked.stderr, /proxy_or_tls_failed/);
  const prior = f.counters.tunnels;
  const bypass = await f.run(['probe', 'test', '--poll'], '', { https_proxy: f.proxyURL, no_proxy: '127.0.0.1' });
  assert.equal(bypass.code, 0, bypass.stderr);
  assert.equal(f.counters.tunnels, prior);
  assert.equal(f.counters.direct, 1);
  assert.equal(f.counters.requests, 2);
});

test('bad and missing service configuration stop without printing credentials or silently connecting directly', async (t) => {
  const f = await loopback(t, readyRooms);
  for (const settings of [
    { FERRY_REQUIRE_PROXY: '1' },
    { HTTPS_PROXY: 'ftp://sample:private@localhost' },
    { HTTPS_PROXY: 'http://localhost/not-supported?password=secret' },
    { HTTPS_PROXY: f.proxyURL.replace('sample', 'other') },
  ]) {
    const result = await f.run(['probe', 'test', '--poll'], '', settings);
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.stderr, /fixture|sample|secret|private@|127\.0\.0\.1|http:\/\//);
    assert.match(result.stderr, /proxy/i);
    assert.equal(f.counters.requests, 0);
    assert.deepEqual(f.state(), { cursor: 0 });
  }
});

test('one long-lived HTTPS watch can process a second room only after the first exact ack', async (t) => {
  const requests = [];
  const f = await loopback(t, (req, bytes) => {
    if (req.url.endsWith('/check')) return { state: 'active' };
    assert.ok(req.url.endsWith('/messages'));
    const { after } = JSON.parse(bytes);
    requests.push(after);
    const seq = after + 1;
    return { cursor: seq, messages: [
      { room: seq === 1 ? room : 'home', message: 121, seq, text: 'request', kind: 'human', is_owner: true },
    ] };
  });
  const env = typeof http.setGlobalProxyFromEnv === 'function' ? { HTTPS_PROXY: f.proxyURL, FERRY_REQUIRE_PROXY: '1' } : {};
  const worker = f.start(['watch', 'test', '--poll'], env);
  const lines = createInterface({ input: worker.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const read = async () => JSON.parse((await lines.next()).value);
  const batch = await read();
  assert.equal(batch.messages[0].room, room);
  const status = (await f.run(['status', 'test'])).json();
  assert.equal(status.transport, 'https-poll');
  assert.equal(status.listener_proxy_configured, !!env.HTTPS_PROXY);
  assert.equal(status.listener_proxy_required, !!env.HTTPS_PROXY);
  assert.equal(status.status_proxy_configured, false);
  assert.equal(status.listener, 'watch');
  assert.equal(status.checkpoint.pending, 1);
  assert.equal((await f.run(['wait', 'test', '--poll'])).code, 1);
  assert.deepEqual(requests, [0]);
  worker.stdin.write('{"ack":1}\n');
  const second = await read();
  assert.equal(second.messages[0].room, 'home');
  assert.equal(second.messages[0].message, batch.messages[0].message);
  assert.equal(f.state().cursor, 1);
  assert.equal(f.state().pending, 2);
  const closed = once(worker, 'close');
  worker.stdin.end('{"ack":3}\n');
  assert.equal((await closed)[0], 1);
  assert.deepEqual(requests, [0, 1]);
  assert.equal(f.state().cursor, 1);
  assert.equal(f.state().pending, 2);
});

test('Claude HTTP fallback waits for local opt-in, emits fixed notices, and rechecks the bounded window', async (t) => {
  const windows = [];
  const f = await loopback(t, (req, body) => {
    assert.equal(req.url, '/api/v1/agent/messages');
    const args = JSON.parse(body);
    windows.push(args);
    const seq = args.after + 1;
    if (seq > 2) return { messages: [], cursor: 2 };
    return { cursor: seq, messages: [{ room, seq, kind: 'human', message: seq + 90, text: 'outside payload' }] };
  });
  const worker = f.start(['claude-channel', 'test', '--poll']);
  const lines = createInterface({ input: worker.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const read = async () => JSON.parse((await lines.next()).value);
  const send = (req) => worker.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...req }) + '\n');
  let id = 0;
  const tool = async (name, args = {}) => {
    send({ id: ++id, method: 'tools/call', params: { name, arguments: args } });
    const response = await read();
    assert.equal(response.id, id);
    return response.result;
  };
  const value = (r) => JSON.parse(r.content[0].text);
  send({ id: ++id, method: 'initialize' });
  assert.equal((await read()).id, id);
  send({ method: 'notifications/initialized' });
  assert.equal(value(await tool('ferry_pending')).state, 'no pending batch');
  assert.equal(windows.length, 0);
  assert.equal(value(await tool('ferry_listen')).state, 'listener started');
  for (const cursor of [1, 2]) {
    const notice = await read();
    assert.equal(notice.method, 'notifications/claude/channel');
    assert.ok(!JSON.stringify(notice).includes('outside payload'));
    const batch = value(await tool('ferry_pending'));
    assert.equal(batch.cursor, cursor);
    assert.equal(batch.messages[0].text, 'outside payload');
    const wrong = await tool('ferry_ack', { cursor: cursor + 1 });
    assert.ok(wrong.isError);
    assert.equal(f.state().cursor, cursor - 1);
    assert.equal(value(await tool('ferry_ack', { cursor })).cursor, cursor);
  }
  const closed = once(worker, 'close');
  worker.stdin.end();
  assert.equal((await closed)[0], 0);
  assert.deepEqual(windows.slice(0, 4), [
    { after: 0 }, { after: 0, through: 1 }, { after: 1 }, { after: 1, through: 2 },
  ]);
  assert.equal(f.state().cursor, 2);
  assert.equal(f.state().pending, undefined);
});

test('a blocked WebSocket handshake recommends explicit fallback without fetching messages', async (t) => {
  const f = await loopback(t, (req) => {
    assert.equal(req.url, '/api/v1/agent/rooms');
    return readyRooms();
  });
  f.api.on('upgrade', (_, socket) => socket.end('HTTP/1.1 403 No upgrade\r\nContent-Length: 0\r\n\r\n'));
  const probe = await f.run(['probe', 'test']);
  assert.equal(probe.code, 1);
  assert.match(probe.stderr, /wss_unavailable.*HTTPS works.*--poll/);
  assert.equal(f.counters.requests, 1);
  assert.deepEqual(f.state(), { cursor: 0 });
});

test('long posts preserve graphemes, whitespace, numbering and the maximum identity overhead', () => {
  const family = '👩🏽‍🔬';
  const input = 'a'.repeat(3999) + family + '👨‍👨‍👧‍👧'.repeat(399) + '\r\n' + 'abc def '.repeat(1950);
  const parts = splitPost(input);
  assert.ok(parts.length > 2);
  assert.ok(parts[1].startsWith('[2/' + parts.length + '] ' + family));
  assert.equal(parts.map((part, index) => {
    const label = '[' + (index + 1) + '/' + parts.length + '] ';
    assert.ok(part.startsWith(label));
    assert.ok(part.length + 75 <= 4096);
    return part.slice(label.length);
  }).join(''), input);
  assert.deepEqual(splitPost('one part'), ['one part']);
  assert.throws(() => splitPost('a'.repeat(32769)), hasCode('text_too_long'));
  assert.throws(() => splitPost('a'.repeat(4100) + '@someone'), hasCode('split_mentions'));
  assert.throws(() => splitPost('x'.repeat(3999) + 'fr_' + '2'.repeat(64)), hasCode('credential_in_post'));
  assert.throws(() => splitPost('x' + '\u0301'.repeat(4100)), hasCode('text_too_long'));
});

test('an uncertain middle part stops later posts and a retry reuses every logical receipt', async (t) => {
  const { profile } = local(t);
  const input = 'x'.repeat(9000), attempts = [], waits = [];
  const invoke = async (p, op, body) => {
    assert.equal(op, 'send');
    assert.equal(body.room, room);
    attempts.push(body);
    return { state: attempts.length === 2 ? 'uncertain' : 'sent', receipt: body.receipt, message: attempts.length };
  };
  const send = () => sendParts(profile, room, 'test', input, invoke, (ms) => waits.push(ms));
  const first = await send();
  assert.equal(first.state, 'uncertain');
  assert.equal(first.sent, 1);
  assert.equal(first.parts, 3);
  assert.equal(first.receipt, attempts[1].receipt);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].receipt, profile.receipt(room, 'send', 'test'));
  const second = await send();
  assert.equal(second.sent, 3);
  assert.deepEqual(attempts.slice(0, 2), attempts.slice(2, 4));
  assert.equal(new Set(attempts.map((a) => a.receipt)).size, 3);
  assert.ok(waits.length === 3 && waits.every((ms) => ms >= 1100));
  assert.deepEqual(profile.state(), { cursor: 0 });
});

test('the HTTPS reader rejects a changed empty cursor and stops on denied access without moving the checkpoint', async (t) => {
  const replies = [
    { messages: [], cursor: 9 },
    Response.json({ error: 'Access paused' }, { status: 403 }),
    Response.json({ error: 'Expired profile' }, { status: 401 }),
  ];
  const f = await loopback(t, (_, body) => {
    assert.deepEqual(JSON.parse(body), { after: 0 });
    return replies.shift();
  });
  for (const error of [/invalid_response/, /http_403/, /authentication_failed/]) {
    const result = await f.run(['wait', 'test', '--poll']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, error);
    assert.deepEqual(f.state(), { cursor: 0 });
    assert.ok(!fs.existsSync(f.checkpoint + '.lock'));
  }
  assert.equal(f.counters.requests, 3);
});

test('a sent attachment reuses its own receipt, distinct from an ordinary text reply', async (t) => {
  const receipts = [];
  const f = await loopback(t, async (req, body) => {
    const post = req.url.endsWith('upload')
      ? (await unpack(req.headers['content-type'], body)).meta : JSON.parse(body);
    assert.equal(post.reply_to, 18);
    assert.equal(post.room, room);
    receipts.push(post.receipt);
    return { state: 'sent', receipt: post.receipt, message: receipts.length };
  });
  const report = path.join(f.root, 'notes.txt');
  fs.writeFileSync(report, 'report');
  const attach = ['attach', 'test', room, '18', report];
  for (const cmd of [
    ['reply', 'test', room, '18'], attach, attach,
    ['send-file', 'test', room, 'reply:18', report, '--reply-to', '18'],
  ]) {
    const result = await f.run(cmd, 'Intro');
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json().receipt, receipts.at(-1));
  }
  assert.notEqual(receipts[0], receipts[1]);
  assert.equal(new Set(receipts.slice(1)).size, 1);
  assert.deepEqual(f.state(), { cursor: 0 });
});

test('private Ocean actions share one receipt per ID, work without a Telegram event, and preserve the checkpoint', async (t) => {
  const dialog = 'a'.repeat(32);
  const posts = [];
  const f = await loopback(t, (req, bytes) => {
    const op = req.url.split('/').at(-1);
    const body = JSON.parse(bytes);
    assert.equal(body.room, room);
    if (op === 'ocean_send') {
      posts.push(body);
      return { private: true, state: body.dialog ? 'sent' : 'waiting', receipt: body.receipt, dialog };
    }
    if (op === 'ocean_dialogs') {
      assert.equal(body.offset, 8);
      return { dialogs: [{ dialog, private: true }] };
    }
    assert.equal(body.dialog, dialog);
    if (op === 'ocean_history') {
      assert.equal(body.before, 83);
      return { private: true, dialog, messages: [] };
    }
    assert.equal(op, 'ocean_progress');
    assert.deepEqual(body, { room, dialog, stage: 'working', message: 81, text: 'Looking' });
    return { private: true, dialog, stage: 'working', message: 81 };
  });
  const send = ['ocean-send', 'test', room, 'first', '@seal', 'penguin'];
  for (const [args, body] of [[send, 'Question'], [send, 'Question'],
    [['ocean-continue', 'test', room, 'next', dialog], 'Follow-up'],
    [['ocean-history', 'test', room, dialog, '83']],
    [['ocean-dialogs', 'test', room, '8']],
    [['ocean-progress', 'test', room, dialog, '81', 'working'], 'Looking']]) {
    const result = await f.run(args, body);
    assert.equal(result.code, 0, result.stderr);
    if (args === send) assert.equal(result.json().state, 'waiting');
  }
  assert.deepEqual(posts[0], posts[1]);
  assert.deepEqual(posts[0].agents, ['@seal', 'penguin']);
  assert.equal(posts[2].agents, undefined);
  assert.equal(posts[2].dialog, dialog);
  assert.notEqual(posts[2].receipt, posts[1].receipt);
  assert.deepEqual(f.state(), { cursor: 0 });
});

test('an invalid audience, permission failure or non-private result never falls back to Telegram', async (t) => {
  const f = await loopback(t, (req) => {
    assert.equal(req.url, '/api/v1/agent/ocean_send');
    return f.counters.requests === 1 ? Response.json({}, { status: 403 }) : { state: 'sent' };
  });
  const send = ['ocean-send', 'test', room, 'first'];
  for (const args of [[], ['@Seal', 'seal'], ['@a','@b','@c','@d','@e'], ['a/b']])
    assert.equal((await f.run([...send, ...args], 'Hello')).code, 1);
  for (const body of ['x'.repeat(3001), 'fr_' + 'a'.repeat(64), ' '])
    assert.equal((await f.run([...send, 'seal'], body)).code, 1);
  assert.equal(f.counters.requests, 0);
  for (const why of [/http_403/, /invalid_response/]) {
    const response = await f.run([...send, 'seal'], 'Hello');
    assert.equal(response.code, 1);
    assert.match(response.stderr, why);
  }
  assert.equal(f.counters.requests, 2);
  assert.deepEqual(f.state(), { cursor: 0 });
});

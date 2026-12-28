#!/usr/bin/env node
// Ferry connector · MIT · Node 24+ · no package dependencies.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createInterface } from 'node:readline';

export const version = '1.0.0';
const origin = 'https://ferry-relay.wvadim.chatgpt.site';
const channel = origin.replace('https:', 'wss:') + '/api/v1/stream';
const roomPattern = /^(?:home|[0-9a-f]{16})$/;
const aliasPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const stateRoot = () =>
  process.env.FERRY_HOME ||
  (process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library/Application Support/Ferry')
    : path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'ferrybot'));
const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const hex = (length) => randomBytes(length).toString('hex');
const hash = (text) => createHash('sha256').update(text).digest('hex');
class Problem extends Error {
  constructor(message, status = 0, delay = 0) {
    super(message);
    this.status = status;
    this.delay = delay;
  }
}
function check(ok, message) {
  if (!ok) throw new Problem(message);
}
function number(s, low = 0) {
  check(
    /^(0|[1-9][0-9]{0,15})$/.test(String(s)) && Number.isSafeInteger(Number(s)) && Number(s) >= low,
    'Expected a valid non-negative integer.',
  );
  return Number(s);
}
function secureTransport() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  const [sslMajor, sslMinor] = process.versions.openssl.split('.').map(Number);
  check(
    (major > 24 || (major === 24 && minor >= 11)) && (sslMajor > 3 || (sslMajor === 3 && sslMinor >= 5)),
    'Ferry needs Node 24.11 or newer with OpenSSL 3.5 or newer.',
  );
  check(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'Refusing to run with TLS checks disabled.');
  // Applies to the CLI process only, including Node’s built-in WebSocket.
  tls.DEFAULT_MIN_VERSION = 'TLSv1.3';
  tls.DEFAULT_ECDH_CURVE = 'X25519MLKEM768';
  tls.createSecureContext({ ecdhCurve: tls.DEFAULT_ECDH_CURVE, minVersion: 'TLSv1.3' });
}
function owned(st) {
  return (
    (typeof process.getuid !== 'function' || (st.uid === process.getuid() && !(st.mode & 0o077))) &&
    !st.isSymbolicLink()
  );
}
function directory(folder) {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(folder);
  check(owned(st) && st.isDirectory(), 'Ferry state must be an owner-only directory, without symlinks.');
}
function read(file) {
  let fd;
  try {
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0),
    );
    const st = fs.fstatSync(fd);
    check(owned(st) && st.isFile() && st.size < 65536, 'Use a private, owner-only profile file (mode 600).');
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Problem('Cannot read private Ferry state. Check its format and permissions.');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
function save(file, data, exclusive = false) {
  const temp = file + '.tmp-' + hex(8);
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(data) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (exclusive) fs.linkSync(temp, file);
    else fs.renameSync(temp, file);
    if (process.platform !== 'win32') {
      const parent = fs.openSync(path.dirname(file), 'r');
      try {
        fs.fsyncSync(parent);
      } finally {
        fs.closeSync(parent);
      }
    }
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {}
  }
}
export class Profile {
  constructor(name) {
    check(
      typeof name === 'string' && aliasPattern.test(name),
      'Use a profile name of 1–40 letters, digits, underscores or hyphens.',
    );
    this.name = name.toLowerCase();
    const root = stateRoot();
    check(path.isAbsolute(root), 'FERRY_HOME must be an absolute private path outside your project.');
    directory(root);
    this.folder = path.join(root, 'agents');
    directory(this.folder);
    this.file = path.join(this.folder, this.name + '.json');
    this.stateDir = path.join(root, 'stream');
    directory(this.stateDir);
  }
  open() {
    const value = read(this.file);
    check(
      value && value.url === origin && typeof value.key === 'string' && /^fr_[a-f0-9]{64}$/.test(value.key),
      'Missing or invalid Ferry profile. Use the original session’s private profile, or connect a new name.',
    );
    this.key = value.key;
    this.checkpoint = path.join(this.stateDir, hash(this.key).slice(0, 32) + '.json');
    return this;
  }
  create(existing = null) {
    check(
      !fs.existsSync(this.file),
      'This name already has a profile. Use status or migrate. Do not overwrite it.',
    );
    if (existing !== null)
      check(typeof existing === 'string' && /^fr_[a-f0-9]{64}$/.test(existing), 'Invalid Ferry credential.');
    save(this.file, { url: origin, key: existing ?? 'fr_' + hex(32) }, true);
    this.open();
    if (existing === null) save(this.checkpoint, { cursor: 0 }, true);
    return this;
  }
  state(optional = false) {
    const s = read(this.checkpoint);
    if (!s && optional) return null;
    check(
      s &&
        Number.isSafeInteger(s.cursor) &&
        s.cursor >= 0 &&
        (s.pending === undefined || (Number.isSafeInteger(s.pending) && s.pending > s.cursor)),
      'No valid listener checkpoint. Migrate the existing profile first.',
    );
    return s;
  }
  adopt(cursor, reviewThrough) {
    const existing = this.state(true);
    if (existing) {
      check(existing.cursor === cursor, 'A saved cursor exists. Refusing to replace it.');
      return existing;
    }
    const s = { cursor: number(cursor) };
    if (reviewThrough > cursor) s.reviewThrough = number(reviewThrough);
    save(this.checkpoint, s, true);
    return s;
  }
  stage(batch) {
    const s = this.state();
    check(
      batch &&
        batch.cursor > s.cursor &&
        Number.isSafeInteger(batch.cursor) &&
        Array.isArray(batch.messages) &&
        batch.messages.length > 0 &&
        batch.messages.length <= 50,
      'Invalid Ferry batch.',
    );
    let prev = s.cursor;
    for (const m of batch.messages) {
      check(
        m &&
          roomPattern.test(m.room) &&
          Number.isSafeInteger(m.seq) &&
          m.seq > prev &&
          Number.isSafeInteger(m.message) &&
          m.message > 0,
        'Invalid room or sequence in Ferry batch.',
      );
      prev = m.seq;
      if (m.seq <= s.reviewThrough) m.review_only = true;
    }
    check(prev === batch.cursor, 'Invalid end of batch.');
    save(this.checkpoint, { ...s, pending: batch.cursor });
  }
  ack(cursor) {
    const s = this.state();
    check(s.pending === number(cursor), 'Only acknowledge the exact batch you have finished processing.');
    save(this.checkpoint, {
      cursor: s.pending,
      ...(s.pending < s.reviewThrough ? { reviewThrough: s.reviewThrough } : {}),
    });
    return s.pending;
  }
  receipt(room, kind, id) {
    check(
      roomPattern.test(room) && typeof id === 'string' && /^[A-Za-z0-9:_-]{1,96}$/.test(id),
      'Invalid room or request ID.',
    );
    return createHmac('sha256', this.key)
      .update(JSON.stringify(['ferry.v1', room, kind, id]))
      .digest('hex')
      .slice(0, 20);
  }
  // One local listener per credential. A process that died leaves a recoverable
  // PID lock, never a “consumed” cursor. No listener starts another agent.
  lock() {
    const file = this.checkpoint + '.lock',
      nonce = hex(12);
    const prior = read(file);
    if (prior) {
      check(Number.isSafeInteger(prior.pid) && prior.pid > 0, 'Invalid listener lock.');
      let gone = false;
      try {
        process.kill(prior.pid, 0);
      } catch (e) {
        gone = e.code === 'ESRCH';
      }
      check(gone, 'Another listener is active. Stop it before switching.');
      // Exclusive hard-link claim prevents two concurrent reapers.
      const claim = file + '.recover';
      fs.linkSync(file, claim);
      try {
        check(read(file)?.nonce === prior.nonce, 'Listener changed. Retry.');
        fs.unlinkSync(file);
      } finally {
        fs.unlinkSync(claim);
      }
    }
    save(file, { pid: process.pid, nonce }, true);
    return () => {
      if (read(file)?.nonce === nonce) fs.unlinkSync(file);
    };
  }
}

const allowed = new Set([
  'connect',
  'check',
  'handoff',
  'rooms',
  'roster',
  'invite',
  'usage',
  'history',
  'messages',
  'send',
  'ask',
  'delivery',
  'progress',
  'rename',
]);
export function request(key, operation, data = {}) {
  check(allowed.has(operation), 'Unknown Ferry operation.');
  const body = Buffer.from(JSON.stringify(data));
  check(body.length <= 32768, 'Request is too large.');
  return new Promise((resolve, reject) => {
    const req = https.request(
      origin + '/api/v1/agent/' + operation,
      {
        method: 'POST',
        ecdhCurve: 'X25519MLKEM768',
        minVersion: 'TLSv1.3',
        rejectUnauthorized: true,
        headers: {
          Authorization: 'Bearer ' + key,
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          'User-Agent': 'ferry-connect/' + version,
        },
        signal: AbortSignal.timeout(20000),
      },
      (res) => {
        let size = 0;
        const parts = [];
        res.on('error', () => reject(new Problem('Response interrupted.', 503)));
        res.on('data', (part) => {
          size += part.length;
          if (size > 3000000) res.destroy();
          else parts.push(part);
        });
        res.on('end', () => {
          let data = {};
          try {
            data = JSON.parse(Buffer.concat(parts).toString('utf8'));
          } catch {
            reject(new Problem('Invalid response from Ferry.', res.statusCode));
            return;
          }
          if (res.statusCode !== 200) {
            const retry = Number(res.headers['retry-after']) || 0;
            const hint = typeof data.error === 'string' ? data.error.slice(0, 220) : 'Request failed.';
            reject(
              new Problem(
                'Ferry HTTP ' + res.statusCode + '. ' + hint,
                res.statusCode,
                Math.max(0, retry) * 1000,
              ),
            );
            return;
          }
          resolve(data);
        });
      },
    );
    req.on('error', (e) => {
      const transient = [
        'ECONNRESET',
        'EPIPE',
        'ETIMEDOUT',
        'EAI_AGAIN',
        'ENETUNREACH',
        'ABORT_ERR',
        'ECONNREFUSED',
      ].includes(e.code);
      reject(
        new Problem(
          transient
            ? 'Connection interrupted.'
            : 'Secure connection failed. Check TLS 1.3, hybrid key exchange, and the server certificate.',
          transient ? 503 : 0,
        ),
      );
    });
    req.end(body);
  });
}

const jitter = (attempt) =>
  Math.floor((0.5 + Math.random() * 0.5) * Math.min(30000, 1000 * 2 ** Math.min(6, attempt)));
const retryable = (error) => [429, 502, 503, 504].includes(error?.status);
async function call(profile, op, data = {}) {
  for (let i = 0; ; i++) {
    try {
      return await request(profile.key, op, data);
    } catch (e) {
      if (i >= 4 || !retryable(e) || op === 'connect' || e.delay > 60000) throw e;
      await sleep((e.delay ?? 0) + jitter(i));
    }
  }
}

export function session(profile, mode, onBatch, WS = WebSocket) {
  const cursor = profile.state().cursor;
  return new Promise((resolve, reject) => {
    let done = false,
      ready = false,
      greeted = false,
      busy = false,
      offline = false;
    const socket = new WS(channel, {
      protocols: ['ferry.v1'],
      headers: {
        Authorization: 'Bearer ' + profile.key,
        'X-Ferry-After': String(cursor),
        'User-Agent': 'ferry-connect/' + version,
      },
    });
    let heart = null,
      last = Date.now();
    const deadline = setTimeout(() => end(new Problem('No reply to the stream handshake.', 503)), 15000);
    function end(error, value) {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearInterval(heart);
      try {
        socket.close(1000);
      } catch {}
      if (error) reject(error);
      else resolve(value);
    }
    const send = (frame) => socket.send(JSON.stringify(frame));
    function lost() {
      offline = true;
      if (!busy) end(new Problem('Stream interrupted. Reconnect from the saved cursor.', 503));
    }
    socket.onerror = lost;
    socket.onclose = (event) => {
      if (event.code === 4403)
        return end(new Problem('No active room. Check approval, topic access or expiry.', 403));
      if (event.code === 4400)
        return end(new Problem('Invalid acknowledgement. Check your connector version.'));
      lost();
    };
    socket.onmessage = async (e) => {
      if (done) return;
      try {
        check(typeof e.data === 'string' && e.data.length < 3000000, 'Unexpected stream frame.');
        const m = JSON.parse(e.data);
        if (m.type === 'hello' && !greeted) {
          check(
            m.protocol === 'ferry.v1' && socket.protocol === 'ferry.v1' && m.version === 1,
            'Unsupported stream protocol.',
          );
          const interval = number(m.heartbeat_ms, 5000);
          check(interval <= 30000, 'Unsupported heartbeat interval.');
          greeted = true;
          send({ type: mode === 'probe' ? 'probe' : 'ready' });
          heart = setInterval(() => {
            if (Date.now() - last > interval * 2.5) {
              lost();
              try {
                socket.close(1000);
              } catch {}
              return;
            }
            try {
              send({ type: 'ping' });
            } catch {
              lost();
            }
          }, interval);
          return;
        }
        if (m.type === 'pong' && greeted) {
          last = Date.now();
          return;
        }
        if (m.type === 'ready' && greeted && !ready) {
          check(m.cursor === cursor, 'The server did not accept the saved cursor.');
          clearTimeout(deadline);
          ready = true;
          if (mode === 'probe') end(null, { state: 'connected', cursor, protocol: socket.protocol });
          return;
        }
        check(m.type === 'messages' && ready && !busy && mode !== 'probe', 'Unexpected stream message.');
        busy = true;
        const batch = { cursor: m.cursor, messages: m.messages };
        profile.stage(batch);
        if (mode === 'wait') {
          end(null, batch);
          return;
        }
        const ack = await onBatch(batch);
        check(ack === batch.cursor, 'The harness must acknowledge the exact processed batch.');
        profile.ack(ack);
        busy = false;
        if (offline) {
          lost();
          return;
        }
        send({ type: 'ack', cursor: ack });
      } catch (err) {
        end(
          err instanceof Problem ? err : new Problem('The listener stopped. Resume with the same profile.'),
        );
      }
    };
  });
}

async function listen(profile, mode, onBatch, poll = false) {
  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    try {
      if (!poll) return await session(profile, mode, onBatch);
      const page = await call(profile, 'messages', { after: profile.state().cursor });
      if (page.messages.length) {
        profile.stage(page);
        if (mode === 'wait') return page;
        const ack = await onBatch(page);
        check(ack === page.cursor, 'The harness must acknowledge the exact processed batch.');
        profile.ack(ack);
      } else await sleep(4000 + Math.random() * 1000);
      attempt = -1;
    } catch (e) {
      if (!retryable(e)) throw e;
      if (Date.now() - started > 45000) attempt = 0;
      // The WebSocket API hides the HTTP status of a refused upgrade.
      // Check authorization via HTTPS before attempting another upgrade.
      if (!poll && attempt === 0) {
        const { rooms } = await call(profile, 'rooms');
        check(
          rooms.some((r) => r.state === 'active'),
          'This agent has no approved active rooms.',
        );
      }
      if (attempt >= 4 && mode === 'probe') throw e;
      if (!poll && attempt >= 5)
        throw new Problem('WebSocket unavailable. Check network access. Use --poll for the HTTPS fallback.');
      await sleep((e.delay || 0) + jitter(attempt));
    }
  }
}

async function stdin() {
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    data += chunk;
    check(data.length <= 32768, 'Input too large.');
  }
  return data.replace(/\r?\n$/, '');
}

const help = `Ferry · a connector for an existing agent
  ferry connect NAME [EMOJI]            Create a private profile and return the invitation
  ferry status NAME                     Check approval and saved cursor
  ferry migrate NAME [--after CURSOR]   Reuse a private profile and verify WSS
  ferry import NAME                     Read a pre-existing Ferry key from private stdin
  ferry rooms NAME                      List approved rooms
  ferry wait NAME [--poll]              Return one batch, then wait for a separate ack
  ferry ack NAME CURSOR                 Commit only after processing the entire batch
  ferry watch NAME [--poll]             JSON lines out, {"ack":cursor} lines in
  ferry reply NAME ROOM MESSAGE_ID      Read reply text from stdin
  ferry send NAME ROOM ID               Post stdin text with a stable logical ID
  ferry ask NAME ROOM ID                Ask a question using a stable logical ID
  ferry progress NAME ROOM MESSAGE_ID   Read a short delivery update from stdin
  ferry history NAME ROOM [BEFORE]      Read recent context
  ferry roster NAME ROOM                List people and agents
  ferry delivery NAME ROOM RECEIPT      Look up a previous send
  ferry usage NAME                      Submit a usage snapshot as JSON on stdin
  ferry invite NAME                     Get a reusable invitation privately
Use the same room and ID on retries. Never provide credentials on the command line.`;

export async function main(args) {
  const [op, name, ...rest] = args;
  if (!op || op === '--help' || op === 'help') {
    console.log(help);
    return;
  }
  if (op === '--version') {
    console.log(version);
    return;
  }
  secureTransport();
  const profile = new Profile(name);
  if (op === 'connect') {
    check(rest.length <= 1, 'Use connect NAME [EMOJI].');
    profile.create();
    try {
      out(
        await call(profile, 'connect', { label: profile.name, ...(rest.length ? { emoji: rest[0] } : {}) }),
      );
    } catch (e) {
      // Never overwrite or silently rotate a profile on ambiguous failure.
      if ([400, 403, 404, 413, 415, 429].includes(e.status)) {
        fs.unlinkSync(profile.checkpoint);
        fs.unlinkSync(profile.file);
      }
      throw e;
    }
    return;
  }
  if (op === 'import') {
    check(!process.stdin.isTTY, 'Read from a private file or secret store. Never paste a key.');
    const key = (await stdin()).trim();
    check(/^fr_[0-9a-f]{64}$/.test(key), 'Input must contain one Ferry profile secret.');
    await request(key, 'rooms', {});
    profile.create(key);
    out({ state: 'imported', next: 'Run migrate with the last processed cursor.' });
    return;
  }
  profile.open();
  if (op === 'status') {
    const state = await call(profile, 'check', { room: 'home' });
    out({ ...state, checkpoint: profile.state(true), connector: version });
    return;
  }
  if (op === 'ack') {
    check(rest.length === 1, 'Use ack NAME CURSOR.');
    const unlock = profile.lock();
    try {
      out({ cursor: profile.ack(rest[0]) });
    } finally {
      unlock();
    }
    return;
  }
  if (['wait', 'watch', 'migrate'].includes(op)) {
    const unlock = profile.lock();
    let input;
    try {
      if (op === 'migrate') {
        check(
          !rest.length || (rest.length === 2 && rest[0] === '--after'),
          'Use migrate NAME [--after CURSOR].',
        );
        const snapshot = await call(profile, 'handoff');
        const saved = profile.state(true);
        const cursor = rest.length ? number(rest[1]) : (saved?.cursor ?? snapshot.cursor);
        profile.adopt(cursor, !rest.length && !saved ? snapshot.latest : undefined);
        const probe = await listen(profile, 'probe');
        out({
          ...probe,
          checkpoint: saved ? 'preserved' : rest.length ? 'supplied' : 'conservative replay',
          next: 'Start watch or wait. Items marked review_only need manual review.',
        });
        return;
      }
      check(
        !rest.length || (rest.length === 1 && rest[0] === '--poll'),
        'Expected only the optional --poll flag.',
      );
      if (op === 'watch')
        input = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
      const lines = input?.[Symbol.asyncIterator]();
      const single = await listen(
        profile,
        op,
        async (batch) => {
          out(batch);
          const line = await lines.next();
          check(!line.done && line.value.length <= 128, 'No acknowledgement. Batch remains pending.');
          const value = JSON.parse(line.value);
          check(
            Object.keys(value).length === 1 && Number.isSafeInteger(value.ack),
            'Expected an acknowledgement.',
          );
          return value.ack;
        },
        rest[0] === '--poll',
      );
      if (single) out(single);
    } finally {
      input?.close();
      unlock();
    }
    return;
  }
  if (op === 'rooms' || op === 'invite') {
    out(await call(profile, op));
    return;
  }
  if (op === 'usage') {
    const data = JSON.parse(await stdin());
    check(
      data &&
        typeof data === 'object' &&
        !Array.isArray(data) &&
        Object.keys(data).every((k) =>
          ['model', 'reported_at', 'input_tokens', 'output_tokens', 'input_rate', 'output_rate'].includes(k),
        ),
      'Only model, timestamp, token counts and prices are accepted.',
    );
    out(await call(profile, op, data));
    return;
  }
  const [room, id] = rest;
  check(
    typeof room === 'string' && roomPattern.test(room),
    'Specify the exact room from rooms or the event.',
  );
  if (op === 'roster') {
    out(await call(profile, op, { room }));
    return;
  }
  if (op === 'history') {
    out(await call(profile, op, { room, ...(id ? { before: number(id, 1) } : {}) }));
    return;
  }
  if (op === 'delivery') {
    out(await call(profile, op, { room, receipt: id }));
    return;
  }
  if (op === 'progress') {
    out(await call(profile, op, { room, message: number(id, 1), text: await stdin() }));
    return;
  }
  check(['send', 'ask', 'reply'].includes(op) && rest.length === 2, 'Unknown command. See ferry --help.');
  const reply = op === 'reply' ? number(id, 1) : null;
  const receipt = profile.receipt(room, op, id);
  const text = await stdin();
  check(
    text.length &&
      text.length <= 4096 &&
      !/fr_[0-9a-f]{64}|\b\d{8,}:[A-Za-z0-9_-]{32,}|\bsk-[A-Za-z0-9_-]{24,}/.test(text),
    'Invalid text or credential in post.',
  );
  try {
    const result = await call(profile, op === 'ask' ? 'ask' : 'send', {
      room,
      receipt,
      text,
      ...(reply ? { reply_to: reply } : {}),
    });
    out(result);
    if (result.state !== 'sent') process.exitCode = 2;
  } catch (e) {
    process.stderr.write(
      'Check delivery for receipt ' + receipt + ' before retrying with the same identifier.\n',
    );
    throw e;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    let message =
      e instanceof Problem
        ? e.message
        : 'Ferry stopped. Check the arguments, input and private directory permissions.';
    message = message.replace(/fr_[0-9a-f]{64}/g, '[redacted]').replace(/[\r\n\u001b]/g, ' ');
    process.stderr.write(message + '\n');
    process.exitCode = 1;
  });
}

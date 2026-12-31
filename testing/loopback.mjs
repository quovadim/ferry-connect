// CLI-only transport tests. The disposable executable points exclusively to
// loopback, even if the proxy is bypassed, and has its own private profile.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const listen = async (server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};

export async function loopback(t, handler, token = 'fr_' + randomBytes(32).toString('hex')) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ferry-local-'));
  const home = path.join(root, 'state');
  const processes = new Set(), sockets = new Set(), errors = [];
  const counters = { requests: 0, tunnels: 0, upgrades: 0, authenticated: 0, direct: 0 };
  const tunnelPorts = new Set();
  let api, proxy;
  t.after(() => {
    for (const child of processes) child.kill();
    for (const sock of sockets) sock.destroy();
    api?.close();
    proxy?.close();
    fs.rmSync(root, { recursive: true, force: true });
    if (errors.length) throw errors[0];
  });
  const track = (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => s.destroy());
  };
  const cert = path.join(root, 'cert.pem');
  fs.writeFileSync(path.join(root, 'test.cnf'), [
    '[req]', 'distinguished_name=dn', 'prompt=no', 'x509_extensions=ext',
    '[dn]', 'CN=localhost', '[ext]', 'subjectAltName=IP:127.0.0.1,DNS:localhost', '',
  ].join('\n'));
  const openssl = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', 'test.cnf',
    '-keyout', 'key.pem', '-out', 'cert.pem',
  ], { cwd: root });
  assert.equal(openssl.status, 0, 'Loopback tests require an openssl executable on PATH.');
  api = https.createServer({
    key: fs.readFileSync(path.join(root, 'key.pem')), cert: fs.readFileSync(cert),
    minVersion: 'TLSv1.3', ecdhCurve: 'X25519MLKEM768',
  }, async (req, res) => {
    try {
      counters.requests++;
      assert.equal(req.socket.getProtocol(), 'TLSv1.3');
      assert.ok(!req.headers['proxy-authorization']);
      if (req.url === '/api/v1/info') {
        assert.equal(req.method, 'GET');
        assert.ok(!req.headers.authorization);
      } else {
        assert.equal(req.method, 'POST');
        assert.ok(req.headers.authorization === 'Bearer ' + token);
      }
      const parts = [];
      for await (const bytes of req) parts.push(bytes);
      const body = Buffer.concat(parts);
      if (req.method === 'POST') assert.equal(Number(req.headers['content-length']), body.length);
      const response = await handler(req, body, res);
      if (response === undefined) return;
      const out = response instanceof Response ? response : Response.json(response);
      res.writeHead(out.status, Object.fromEntries(out.headers));
      res.end(Buffer.from(await out.arrayBuffer()));
    } catch (e) {
      errors.push(e);
      res.writeHead(500).end('{}');
    }
  });
  api.on('connection', track);
  api.on('secureConnection', (s) => {
    if (!tunnelPorts.has(s.remotePort)) counters.direct++;
  });
  const port = await listen(api);
  const host = '127.0.0.1:' + port;
  const origin = 'https://' + host;
  proxy = http.createServer((_, res) => res.writeHead(405).end());
  proxy.on('connection', track);
  proxy.on('connect', (req, client, head) => {
    counters.tunnels++;
    if (req.url !== host || req.headers.authorization) {
      errors.push(new Error('Unexpected proxy target or misplaced relay authorization'));
      return client.destroy();
    }
    const auth = 'Basic ' + Buffer.from('fixture:sample').toString('base64');
    if (req.headers['proxy-authorization'] === auth) counters.authenticated++;
    else if (req.headers['proxy-authorization']) return client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
    const remote = net.connect(port, '127.0.0.1', () => {
      const sourcePort = remote.localPort;
      tunnelPorts.add(sourcePort);
      remote.on('close', () => tunnelPorts.delete(sourcePort));
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) remote.write(head);
      client.pipe(remote).pipe(client);
    });
    track(remote);
    remote.on('error', () => client.destroy());
    client.on('error', () => remote.destroy());
  });
  const proxyPort = await listen(proxy);
  const proxyURL = 'http://fixture:sample@127.0.0.1:' + proxyPort;
  const cli = path.join(root, 'ferry.mjs');
  const source = fs.readFileSync(new URL('../ferry.mjs', import.meta.url), 'utf8');
  const copy = source.replace(/^const origin = '[^']+';/m, "const origin = '" + origin + "';");
  assert.notEqual(source, copy);
  fs.writeFileSync(cli, copy, { mode: 0o600 });
  for (const dir of [home, path.join(home, 'agents'), path.join(home, 'stream')])
    fs.mkdirSync(dir, { mode: 0o700 });
  const checkpoint = path.join(home, 'stream', sha(token).slice(0, 32) + '.json');
  const profile = path.join(home, 'agents', 'test.json');
  fs.writeFileSync(profile, JSON.stringify({ url: origin, key: token }), { mode: 0o600 });
  fs.writeFileSync(checkpoint, JSON.stringify({ cursor: 0 }), { mode: 0o600 });
  const state = () => JSON.parse(fs.readFileSync(checkpoint, 'utf8'));
  const start = (args, env = {}) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: root, stdio: ['pipe', 'pipe', 'pipe'], timeout: 20000,
      env: { FERRY_HOME: home, NODE_EXTRA_CA_CERTS: cert, ...env },
    });
    child.stdin.on('error', () => {});
    processes.add(child);
    child.on('close', () => processes.delete(child));
    return child;
  };
  const run = async (args, input = '', env = {}) => {
    const child = start(args, env);
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (s) => { stdout += s; });
    child.stderr.setEncoding('utf8').on('data', (s) => { stderr += s; });
    child.stdin.end(input);
    const [code, signal] = await once(child, 'close');
    if (errors.length) throw errors[0];
    assert.ok(!stdout.includes(token) && !stderr.includes(token), 'Leaked profile secret');
    assert.equal(signal, null, 'CLI exceeded its deadline');
    return { code, stdout, stderr, json: () => JSON.parse(stdout) };
  };
  return { root, home, profile, api, cli, start, run, checkpoint, state, proxyURL, counters };
}

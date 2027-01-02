import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('.', import.meta.url).pathname;
const plugin = join(root, 'plugins/ferry');
const scripts = join(plugin, 'skills/connect/scripts');
const json = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));

test('the extensions carry the exact signed connector and its version', () => {
  const main = readFileSync(join(root, 'ferry.mjs'));
  assert.ok(main.equals(readFileSync(join(scripts, 'ferry.mjs'))), 'Copy the released ferry.mjs into the plugin');
  const version = execFileSync(process.execPath, [join(root, 'ferry.mjs'), '--version'], { encoding: 'utf8' });
  for (const kind of ['.claude-plugin', '.codex-plugin'])
    assert.ok(version.includes(json('plugins/ferry/' + kind + '/plugin.json').version));
});
test('both catalogs point at one plugin without hooks or servers', () => {
  const claude = json('.claude-plugin/marketplace.json').plugins[0];
  const codex = json('.agents/plugins/marketplace.json').plugins[0];
  assert.deepEqual([claude.name, claude.source], ['ferry', './plugins/ferry']);
  assert.deepEqual([codex.name, codex.source.path], ['ferry', './plugins/ferry']);
  const files = readdirSync(plugin, { recursive: true, withFileTypes: true }).filter((f) => !f.isDirectory());
  assert.ok(files.every((f) => f.isFile()));
  assert.deepEqual(files.map((f) => f.name).sort(), ['LICENSE', 'SKILL.md', 'ferry', 'ferry.mjs', 'plugin.json', 'plugin.json']);
});
test('the launcher finds a suitable Node, passes arguments through and explains when there is none', () => {
  const run = (env, ...args) =>
    spawnSync('/bin/sh', [join(scripts, 'ferry'), ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', ...env } });
  const good = run({ FERRY_NODE: process.execPath }, '--version');
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /\d+\.\d+\.\d+/);
  const dir = mkdtempSync(join(tmpdir(), 'ferry-old-node-'));
  try {
    const old = join(dir, 'node');
    writeFileSync(old, '#!/bin/sh\nexit 1\n');
    chmodSync(old, 0o755);
    const result = run({ FERRY_NODE: old, PATH: dir + ':/usr/bin:/bin' }, '--version');
    if (result.status !== 0) {
      assert.equal(result.status, 127);
      assert.match(result.stderr, /Node\.js 24\.11/);
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
test('the skill only names commands that the connector has', () => {
  const skill = readFileSync(join(plugin, 'skills/connect/SKILL.md'), 'utf8');
  const source = readFileSync(join(root, 'ferry.mjs'), 'utf8');
  const used = new Set([...skill.matchAll(/`FERRY ([a-z-]+)/g)].map((m) => m[1]).filter((c) => !c.startsWith('-')));
  assert.ok(used.size >= 10);
  for (const command of used) assert.match(source, new RegExp('ferry ' + command + '\\b'), command);
});

// Exercise the real Pi CLI and npm with an empty profile and a loopback-only registry.
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'pi npm 安装-'));
const agent = join(root, 'agent');
const cli = resolve(cwd, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const pkg = json(join(cwd, 'package.json'));
const registry = new Map();
const server = createServer((req, res) => {
  const path = decodeURIComponent(req.url.split('?')[0]).slice(1);
  const data = registry.get(path);
  if (!data) {
    res.writeHead(404);
    res.end('{}');
    return;
  }
  res.setHeader('Content-Type', Buffer.isBuffer(data) ? 'application/octet-stream' : 'application/json');
  res.end(data);
});
try {
  mkdirSync(join(agent, 'extensions'), { recursive: true });
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  for (const dir of [cwd, ...Object.keys(pkg.dependencies).map((k) => join(cwd, 'node_modules', k))]) {
    const p = json(join(dir, 'package.json'));
    const pack = spawnSync(
      process.execPath,
      [
        process.env.npm_execpath,
        'pack',
        '--offline',
        '--ignore-scripts',
        '--json',
        '--pack-destination',
        root,
      ],
      { cwd: dir, encoding: 'utf8' }
    );
    assert.equal(pack.status, 0, pack.stderr);
    const meta = Object.values(JSON.parse(pack.stdout))[0];
    if (dir === cwd) {
      assert.equal(meta.name, '@diamondrill/pi-layered-memory');
      assert.ok(!p.private && p.keywords.includes('pi-package'));
      assert.equal(p.pi.image, './assets/preview.png');
      assert.ok(meta.files.some((x) => './' + x.path === p.pi.image));
      assert.ok(
        meta.files.every((x) =>
          /^(src\/|prompts\/|assets\/preview\.png$|LICENSE(?:-Codex)?$|README(?:\.zh-CN)?\.md$|package\.json$|config\.example\.jsonc$|THIRD_PARTY\.md$)/.test(
            x.path
          )
        ),
        'unexpected file in package'
      );
    }
    const tar = p.name + '/-/' + meta.filename;
    const version = { ...p, dist: { tarball: url + tar, integrity: meta.integrity, shasum: meta.shasum } };
    registry.set(tar, readFileSync(join(root, meta.filename)));
    registry.set(
      p.name,
      JSON.stringify({ name: p.name, 'dist-tags': { latest: p.version }, versions: { [p.version]: version } })
    );
  }
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    USERPROFILE: root,
    PI_CODING_AGENT_DIR: agent,
    PI_SKIP_VERSION_CHECK: '1',
    npm_config_registry: url,
    npm_config_cache: join(root, 'cache'),
    npm_config_fetch_retries: '0',
    npm_config_ignore_scripts: 'true',
    npm_config_userconfig: join(root, 'empty.npmrc'),
  };
  for (const key of ['SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA'])
    if (process.env[key]) env[key] = process.env[key];
  const pi = async (...args) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: root, env, timeout: 45000 });
    child.stdin.end();
    let log = '';
    for (const pipe of [child.stdout, child.stderr]) pipe.on('data', (b) => (log += b));
    const code = await new Promise((ok, fail) => child.on('error', fail).on('close', ok));
    assert.equal(code, 0, log);
    return log;
  };
  writeFileSync(
    join(agent, 'extensions', 'observe.ts'),
    `import {writeFileSync} from 'node:fs'
 export default function(pi){pi.on('session_start',()=>writeFileSync(process.env.PI_CODING_AGENT_DIR+'/observed',JSON.stringify(pi.getAllTools().map(t=>t.name).sort())))}`
  );
  const spec = 'npm:' + pkg.name;
  console.log('pi install ' + spec);
  await pi('install', spec);
  const installed = join(agent, 'npm', 'node_modules');
  assert.equal(json(join(installed, pkg.name, 'package.json')).version, pkg.version);
  assert.ok(!existsSync(join(installed, '@earendil-works')));
  env.PI_OFFLINE = '1';
  async function tools() {
    const result = join(agent, 'observed');
    rmSync(result, { force: true });
    await pi('--mode', 'rpc', '--no-session');
    return json(result).filter((t) => t.startsWith('memory_') || t === 'session_read');
  }
  assert.deepEqual(await tools(), ['memory_note', 'memory_read', 'memory_search', 'session_read']);
  await pi('remove', spec);
  assert.deepEqual(await tools(), []);
  console.log('PASS: installed, loaded four tools and removed in isolated Pi');
} finally {
  server.close();
  server.closeAllConnections();
  rmSync(root, { recursive: true, force: true });
}

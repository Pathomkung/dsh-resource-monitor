import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { apply } from './index.js';

// Load the client data functions without mounting a view or opening a connection.
let client;
globalThis.window = { __ModuleLoader__: { load({ factory }) { client = factory(() => ({})); } } };
await import('./client.js');
delete globalThis.window;

test('machine menu stays 4px above its own trigger, not the viewport origin', async () => {
  const source = await readFile(new URL('./client.js', import.meta.url), 'utf8');
  const rule = name => source.split(`.dsrm .${name} {`)[1]?.split('}')[0] || '';
  assert.match(rule('picker'), /position:\s*relative/);
  assert.match(rule('machine-menu'), /position:\s*absolute/);
  assert.match(rule('machine-menu'), /left:\s*0;/);
  assert.match(rule('machine-menu'), /bottom:\s*calc\(100% \+ 4px\)/);
  assert.ok(!source.includes('::picker(select)'));
});

test('owner-only GET returns live system counters without a background timer', async () => {
  let route;
  apply({ connection: { fetch: { register(r) { route = r; } } } });
  assert.equal(route.path, '/api/resource-monitor.snapshot');
  assert.deepEqual(route.methods, ['GET']);
  const response = await route.fetch();
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const a = await response.json();
  await delay(200);
  const b = await (await route.fetch()).json();
  assert.ok(b.total > a.total && b.idle >= a.idle && b.idle <= b.total);
  assert.ok(b.memory > 0 && b.available >= 0 && b.available <= b.memory);
  assert.ok(b.capacity > 0 && b.used >= 0 && b.used <= b.capacity);
  assert.ok(b.disks.some(d => d.drive === b.drive && d.capacity === b.capacity && d.used === b.used));
  assert.equal(new Set(b.disks.map(d => d.drive)).size, b.disks.length);
  assert.ok(Array.isArray(b.gpuRows));
  assert.match(b.drive, /^(?:[a-z]:|\/)$/i);
  const point = client.measure(b, a);
  assert.ok(point.cpu >= 0 && point.cpu <= 100);
  assert.ok(point.ram >= 0 && point.ram <= 100);
});

test('Remote SSH uses only a saved profile ID and a fixed command, not credentials', async () => {
  const id = 'test; profile';
  const result = value => Response.json({ ok: true, value: { ok: true, ...value } });
  const profiles = await client.profiles(async (url, init) => {
    assert.equal(url, '/remote-ssh/api/listProfiles');
    assert.equal(init.headers['x-requested-with'], 'XMLHttpRequest');
    return result({ profiles: [{ id, name: 'Server', keyPath: 'private' }, null, { id: '' }] });
  });
  assert.deepEqual(profiles, [{ id, name: 'Server' }]);
  const raw = await client.sample(id, async (url, init) => {
    assert.equal(url, '/remote-ssh/api/remoteExec');
    const body = JSON.parse(init.body);
    assert.equal(body.profileId, id);
    assert.ok(!body.command.includes(id));
    assert.match(body.command, /\/proc\/stat/);
    return result({ stdout: 'banner\r\ndsh-cpu 100 60\r\ndsh-ram 2048 512\r\ndsh-disk 1000 450\r\n' });
  });
  assert.equal(raw.memory, 2048 * 1024);
  assert.equal(raw.used, 450 * 1024);
  const p = client.measure(raw, { total: 80, idle: 45 });
  assert.equal(p.cpu, 25);
  assert.equal(p.ram, 75);
  assert.equal(p.disk, 45);
  assert.deepEqual(p.disks.map(d => d.drive), ['/']);
  assert.deepEqual(p.gpus, []);
  assert.equal(client.measure(raw).cpu, null);
  assert.equal(client.measure(raw, { total: 999, idle: 888 }).cpu, null);
  assert.throws(() => client.measure({ ...raw, available: raw.memory + 1 }));
  await assert.rejects(client.sample(id, async () => result({ stdout: 'invalid' })));
  await assert.rejects(client.sample(id, async () => Response.json({ ok: false })));
});

test('disk pages start on the system drive, skip unreadable volumes and keep selection by name', () => {
  const raw = { total: 100, idle: 30, memory: 8, available: 4, drive: 'C:', capacity: 100, used: 60 };
  const data = [
    { drive: 'F:', capacity: 200, used: 150 }, { drive: 'D:', capacity: 20, used: 0 },
    { drive: 'C:', capacity: 100, used: 60 }, { drive: 'G:', capacity: 0, used: 0 },
    { drive: 'H:', capacity: 100, used: 110 }, { drive: 'F:', capacity: 200, used: 150 },
  ];
  const { disks } = client.measure({ ...raw, disks: data });
  assert.deepEqual(disks.map(d => [d.drive, d.percent]), [['C:', 60], ['D:', 0], ['F:', 75]]);
  assert.equal(client.diskIndex(disks, 'F:'), 2);
  assert.equal(client.diskIndex(disks.filter(d => d.drive !== 'D:'), 'F:'), 1);
  assert.equal(client.diskIndex(disks, 'E:'), 0);
  assert.deepEqual(client.measure(raw).disks.map(d => d.drive), ['C:']);
});

test('disk group uses native radio dots only for multiple drives, with directional motion opt-in', async () => {
  const source = await readFile(new URL('./client.js', import.meta.url), 'utf8');
  assert.match(source, /disks\.length > 1 && h\('div', \{ className: 'disk-dots'/);
  assert.match(source, /type: 'radio', name: group, checked: i === index/);
  assert.match(source, /translateX\(\$\{-100 \* index\}%\)/);
  assert.match(source, /@media \(prefers-reduced-motion: no-preference\)\s*\{\s*\.dsrm \.disk-rail \{ transition:transform/);
  assert.match(source, /\.disk-page \.storage span \{ display:block; grid-column:1 \/ -1;/);
});

test('SSH uses a single fixed probe for local filesystems and keeps spaces in mount names', async () => {
  const raw = await client.sample('saved', async (url, init) => {
    const { command } = JSON.parse(init.body);
    assert.match(command, /df -Plk/);
    const stdout = 'dsh-cpu 100 60\ndsh-ram 2048 512\ndsh-disk 200 180 /mnt/My Files\r\ndsh-disk 100 45 /\ndsh-disk 0 0 /empty\n';
    return Response.json({ ok: true, value: { ok: true, stdout } });
  });
  const { disks } = client.measure(raw);
  assert.deepEqual(disks.map(d => [d.drive, d.used, d.percent]), [['/', 45 * 1024, 45], ['/mnt/My Files', 180 * 1024, 90]]);
});

test('GPU load and dedicated VRAM survive zero, missing counters and multiple cards', () => {
  const raw = { total: 100, idle: 30, memory: 8, available: 4 };
  const { gpus } = client.measure({ ...raw, gpuRows: [
    '0, 0, 0, 6141, NVIDIA GeForce RTX 4050 Laptop GPU',
    '1, 94, 1536, 8192, NVIDIA A100',
    '2, [N/A], 1024, 2048, NVIDIA T4',
    '3, 52, [Not Supported], [Not Supported], NVIDIA T4',
    '4, 125, 500, 0, Invalid', '5, , , 8192, Invalid', 'error',
  ] });
  assert.equal(gpus.length, 4);
  assert.deepEqual(gpus[0], { index: 0, name: 'NVIDIA GeForce RTX 4050 Laptop GPU', load: 0, used: 0, total: 6141, vram: 0 });
  assert.equal(gpus[1].load, 94);
  assert.equal(gpus[1].vram, 18.75);
  assert.equal(gpus[2].load, null);
  assert.equal(gpus[2].vram, 50);
  assert.equal(gpus[3].vram, null);
  assert.deepEqual(client.measure(raw).gpus, []);
  assert.deepEqual(client.measure({ ...raw, gpuRows: ['0, N/A, 2049, 2048, Invalid'] }).gpus, []);
  const lost = client.append([{ time: 100, gpus }], { time: 200, gpus: [] }).at(-1);
  assert.equal(lost.gpus[1].name, 'NVIDIA A100');
  assert.equal(lost.gpus[1].load, null);
  assert.equal(lost.gpus[1].vram, null);
  assert.equal(gpus[1].load, 94);
});

test('SSH reads GPU and VRAM from the selected machine in the existing bounded probe', async () => {
  const raw = await client.sample('saved', async (url, init) => {
    assert.equal(url, '/remote-ssh/api/remoteExec');
    const { command } = JSON.parse(init.body);
    assert.match(command, /timeout .*nvidia-smi --query-gpu=index,utilization\.gpu,memory\.used,memory\.total,name/);
    const stdout = 'dsh-cpu 100 60\r\ndsh-ram 2048 512\r\ndsh-gpu 0, 82, 12288, 16384, NVIDIA T4\r\n';
    return Response.json({ ok: true, value: { ok: true, stdout } });
  });
  const p = client.measure(raw);
  assert.equal(p.gpus[0].load, 82);
  assert.equal(p.gpus[0].vram, 75);
  assert.equal(p.disk, null);
});

test('GPU trend follows the device index across reordered and missing samples', () => {
  const history = [
    { time: 10000, gpus: [{ index: 1, load: 10 }] },
    { time: 20000, gpus: [{ index: 0, load: 90 }, { index: 1, load: 60 }] },
    { time: 30000, gpus: [] },
    { time: 40000, gpus: [{ index: 1, load: 0 }] },
  ];
  assert.equal(client.gpuLine(history, 1), 'M120,90 L160,40 M240,100');
  assert.equal(client.gpuLine(history, 0), 'M160,10');
});

test('chart uses actual timestamps, keeps gaps and drops expired readings', () => {
  const points = [{time: 1, cpu: 33}, {time: 30000, cpu: 20}, {time: 50000, cpu: null}, {time: 70000, cpu: 10}];
  const history = client.append(points, {time: 90000, cpu: 50});
  assert.equal(history.length, 4);
  assert.equal(client.line(history, 'cpu'), 'M0,80 M160,90 L240,50');
  assert.equal(client.line([], 'ram'), '');
  const raw = { total: 100, idle: 30, memory: 8, available: 4 };
  const resumed = client.measure(raw);
  const recent = { time: resumed.time - 5000, ram: 60 };
  assert.equal(client.line(client.append([recent], resumed), 'ram'), 'M220,40 M240,50');
  assert.equal(resumed.disk, null);
});

test('registers one additive footer slot with Thai and English UI strings', () => {
  let entry, locales;
  client.apply({
    effect: run => run(),
    locale: { register(ns, dict) { locales = dict; } },
    slots: { inject(key, run) { assert.equal(key, 'sidebar.footer.action'); run(); },
      register(options, view) { entry = options; assert.equal(typeof view, 'function'); } },
  });
  assert.equal(entry.name, 'sidebar.footer.action');
  assert.equal(entry.id, 'resource-monitor');
  assert.ok(locales.th.loadingProfiles && locales.th.loadingProfiles !== locales.th.noProfiles);
  assert.deepEqual(Object.keys(locales.th).sort(), Object.keys(locales.en).sort());
});

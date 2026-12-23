import { execFile } from 'node:child_process';
import { readFile, statfs } from 'node:fs/promises';
import { cpus, freemem, totalmem } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

export const inject = ['connection'];

const run = promisify(execFile);
const windows = process.platform === 'win32';
const system32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const smi = windows ? join(system32, 'nvidia-smi.exe') : '/usr/bin/nvidia-smi';
const drive = windows ? (process.env.SystemDrive || 'C:').toUpperCase() : '/';

// Discover local volumes occasionally; read their usage on every snapshot.
let volumes = [drive], nextScan = 0;
async function diskRows() {
  if (Date.now() >= nextScan) {
    nextScan = Date.now() + 15000;
    const names = new Set([drive]);
    if (windows) {
      const listing = await run(join(system32, 'mountvol.exe'), [], { windowsHide: true, timeout: 1500 }).catch(() => null);
      for (const m of listing?.stdout.matchAll(/^[ \t]*([A-Z]:)\\[ \t]*\r?$/gim) ?? []) names.add(m[1].toUpperCase());
    } else if (process.platform === 'linux') {
      const mounts = await readFile('/proc/self/mounts', 'utf8').catch(() => '');
      for (const line of mounts.split('\n')) {
        const [device, path] = line.split(' ');
        if (device.startsWith('/dev/') && !device.startsWith('/dev/loop') && path?.startsWith('/')) {
          names.add(path.replace(/\\040/g, ' ').replace(/\\134/g, '\\'));
        }
      }
    }
    volumes = [...names];
  }
  const disks = await Promise.all(volumes.map(async name => {
    const fs = await statfs(windows ? name + '/' : name).catch(() => null);
    if (!fs?.blocks) return null;
    return { drive: name, capacity: fs.blocks * fs.bsize, used: (fs.blocks - fs.bfree) * fs.bsize };
  }));
  return disks.filter(Boolean);
}

// Share one bounded driver query across open windows. No polling when the panel is closed.
let gpuQuery, nextQuery = 0;
function gpuRows() {
  if (Date.now() >= nextQuery) {
    nextQuery = Infinity;
    gpuQuery = run(smi, ['--query-gpu=index,utilization.gpu,memory.used,memory.total,name', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 3500, killSignal: 'SIGKILL', maxBuffer: 8192 })
      .then(({ stdout }) => { nextQuery = Date.now() + 1900; return stdout.trim().split(/\r?\n/).filter(Boolean); })
      .catch(() => { nextQuery = Date.now() + 30000; return []; });
  }
  return gpuQuery;
}

async function snapshot() {
  let total = 0, idle = 0;
  for (const { times } of cpus()) {
    total += times.user + times.nice + times.sys + times.idle + times.irq;
    idle += times.idle;
  }
  const [disks, rows] = await Promise.all([diskRows(), gpuRows()]);
  const system = disks.find(d => d.drive === drive);
  return Response.json({
    total, idle, memory: totalmem(), available: freemem(), drive, disks, gpuRows: rows,
    capacity: system?.capacity ?? null, used: system?.used ?? null,
  }, { headers: { 'Cache-Control': 'no-store' } });
}

export function apply(ctx) {
  // Exact connection routes are owner-only and disposed with the caller's context.
  ctx.connection.fetch.register({
    path: '/api/resource-monitor.snapshot', methods: ['GET'], requestBody: 'buffered', fetch: snapshot,
  });
}

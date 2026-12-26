import os from 'node:os';
import fs from 'node:fs';
import http from 'node:http';
import dns from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { config } from './config.js';
import { parseNmapXml } from './logic.js';

const run = promisify(execFile);

// ───────────────────────── Internet ─────────────────────────

async function ping(host, count = 3) {
  try {
    const { stdout } = await run('ping', ['-c', String(count), '-W', '2', host], { timeout: 15_000 });
    const loss = Number((stdout.match(/(\d+(?:\.\d+)?)% packet loss/) || [])[1] ?? 100);
    const avg = Number((stdout.match(/=\s*[\d.]+\/([\d.]+)\/[\d.]+/) || [])[1]);
    return { ok: loss < 100, loss, avg: Number.isFinite(avg) ? avg : null };
  } catch (err) {
    const out = String(err.stdout || '');
    const avg = Number((out.match(/=\s*[\d.]+\/([\d.]+)\/[\d.]+/) || [])[1]);
    const loss = Number((out.match(/(\d+(?:\.\d+)?)% packet loss/) || [])[1] ?? 100);
    return { ok: loss < 100, loss, avg: Number.isFinite(avg) ? avg : null };
  }
}

export async function getGateway() {
  try {
    const { stdout } = await run('ip', ['route', 'show', 'default'], { timeout: 5_000 });
    return (stdout.match(/default via (\S+)/) || [])[1] || null;
  } catch {
    return null;
  }
}

export async function checkInternet() {
  const gateway = await getGateway();
  const results = await Promise.all(config.internet.pingTargets.map((h) => ping(h)));
  let dnsOk = false;
  try {
    const r = await dns.resolve4('google.com');
    dnsOk = r.length > 0;
  } catch {
    dnsOk = false;
  }
  const pingOk = results.some((r) => r.ok);
  const lat = results.filter((r) => r.avg != null).map((r) => r.avg);
  const loss = results.length ? Math.round(results.reduce((a, r) => a + r.loss, 0) / results.length) : 100;
  let gatewayOk = null;
  if (!pingOk && gateway) gatewayOk = (await ping(gateway, 2)).ok;
  return {
    ok: pingOk || dnsOk,
    latencyMs: lat.length ? Math.round(Math.min(...lat) * 10) / 10 : null,
    lossPct: loss,
    dnsOk,
    gateway,
    gatewayOk,
  };
}

// ───────────────────────── Teste de velocidade (Cloudflare, grátis) ─────────────────────────

async function measureDownload(seconds, streams = 4) {
  const ctrl = new AbortController();
  const start = performance.now();
  let bytes = 0;
  const timer = setTimeout(() => ctrl.abort(), seconds * 1000);
  await Promise.allSettled(
    Array.from({ length: streams }, async () => {
      while (!ctrl.signal.aborted) {
        const res = await fetch('https://speed.cloudflare.com/__down?bytes=25000000', { signal: ctrl.signal });
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.length;
        }
      }
    })
  );
  clearTimeout(timer);
  const secs = (performance.now() - start) / 1000;
  return (bytes * 8) / secs / 1e6;
}

async function measureUpload(seconds, streams = 3) {
  const ctrl = new AbortController();
  const start = performance.now();
  let bytes = 0;
  const chunk = Buffer.alloc(2_000_000, 97);
  const timer = setTimeout(() => ctrl.abort(), seconds * 1000);
  await Promise.allSettled(
    Array.from({ length: streams }, async () => {
      while (!ctrl.signal.aborted) {
        await fetch('https://speed.cloudflare.com/__up', { method: 'POST', body: chunk, signal: ctrl.signal });
        bytes += chunk.length;
      }
    })
  );
  clearTimeout(timer);
  const secs = (performance.now() - start) / 1000;
  return (bytes * 8) / secs / 1e6;
}

export async function runSpeedTest() {
  const seconds = Math.max(4, config.speed.seconds);
  const lat = await ping('1.1.1.1', 4);
  const downMbps = await measureDownload(seconds);
  const upMbps = await measureUpload(Math.max(4, Math.round(seconds / 2)));
  const r1 = (n) => Math.round(n * 10) / 10;
  return {
    t: new Date().toISOString(),
    downMbps: r1(downMbps),
    upMbps: r1(upMbps),
    latencyMs: lat.avg != null ? r1(lat.avg) : null,
  };
}

// ───────────────────────── Rede local ─────────────────────────

function isPrivate(ip) {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
}

export function detectSubnet() {
  if (config.lan.subnet) return config.lan.subnet;
  const nets = os.networkInterfaces();
  const candidates = [];
  for (const [name, list] of Object.entries(nets)) {
    if (/^(docker|br-|veth|virbr|lo|tailscale|zt)/i.test(name)) continue;
    for (const n of list || []) {
      if (n.family !== 'IPv4' || n.internal || !isPrivate(n.address)) continue;
      candidates.push({ name, ...n });
    }
  }
  candidates.sort((a, b) => Number(b.address.startsWith('192.168.')) - Number(a.address.startsWith('192.168.')));
  const c = candidates[0];
  if (!c) return null;
  // Usa /24 do IP (suficiente para redes domésticas); mude LAN_SUBNET se a sua for maior.
  const p = c.address.split('.');
  return `${p[0]}.${p[1]}.${p[2]}.0/24`;
}

export async function scanLan() {
  const subnet = detectSubnet();
  if (!subnet) throw new Error('Não encontrei a sub-rede. Defina LAN_SUBNET (ex.: 192.168.1.0/24).');
  const { stdout } = await run('nmap', ['-sn', '-PR', '-T4', '--host-timeout', '8s', '-oX', '-', subnet], {
    timeout: 180_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { subnet, devices: parseNmapXml(stdout) };
}

// ───────────────────────── Saúde do servidor ─────────────────────────

function readTemp() {
  try {
    const base = '/sys/class/thermal';
    const temps = [];
    for (const d of fs.readdirSync(base)) {
      if (!d.startsWith('thermal_zone')) continue;
      const v = Number(fs.readFileSync(`${base}/${d}/temp`, 'utf8'));
      if (Number.isFinite(v) && v > 0) temps.push(v / 1000);
    }
    return temps.length ? Math.round(Math.max(...temps)) : null;
  } catch {
    return null;
  }
}

async function readDisk() {
  for (const p of [config.health.diskPath, '/']) {
    try {
      const { stdout } = await run('df', ['-Pk', p], { timeout: 5_000 });
      const line = stdout.trim().split('\n').pop().split(/\s+/);
      const total = Number(line[1]) * 1024;
      const used = Number(line[2]) * 1024;
      if (total > 0) {
        return { diskUsedPct: Math.round((used / total) * 100), diskTotalGb: Math.round(total / 1e9) };
      }
    } catch {
      /* tenta o próximo */
    }
  }
  return {};
}

function dockerGet(pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: '/var/run/docker.sock', path: pathname, method: 'GET', timeout: 5000 }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
}

export async function readDocker() {
  if (!config.health.dockerMonitor || !fs.existsSync('/var/run/docker.sock')) return null;
  try {
    const list = await dockerGet('/containers/json?all=true');
    return list.map((c) => ({
      name: String(c.Names?.[0] || c.Id).replace(/^\//, ''),
      running: c.State === 'running',
      state: c.State,
    }));
  } catch {
    return null;
  }
}

export async function readHealth() {
  const total = os.totalmem();
  const free = os.freemem();
  return {
    cpus: os.cpus().length,
    load1: Math.round(os.loadavg()[0] * 100) / 100,
    memUsedPct: Math.round(((total - free) / total) * 100),
    memTotalGb: Math.round((total / 1e9) * 10) / 10,
    tempC: readTemp(),
    uptimeH: Math.round((os.uptime() / 3600) * 10) / 10,
    ...(await readDisk()),
  };
}

// ───────────────────────── Home Assistant ─────────────────────────

const SAFETY_CLASSES = new Set(['smoke', 'gas', 'moisture', 'carbon_monoxide', 'safety', 'tamper']);

export async function readHomeAssistant() {
  const { url, token } = config.ha;
  if (!url || !token) return null;
  try {
    const res = await fetch(`${url}/api/states`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { online: false, error: `HTTP ${res.status}` };
    const states = await res.json();
    return { online: true, states };
  } catch (err) {
    return { online: false, error: err.message };
  }
}

export function pickHaInsights(states) {
  const batteries = [];
  const safety = [];
  const watched = {};
  for (const s of states) {
    const a = s.attributes || {};
    const name = a.friendly_name || s.entity_id;
    if (a.device_class === 'battery' && s.entity_id.startsWith('sensor.')) {
      const v = Number(s.state);
      if (Number.isFinite(v)) batteries.push({ id: s.entity_id, name, pct: v });
    }
    if (s.entity_id.startsWith('binary_sensor.') && SAFETY_CLASSES.has(a.device_class) && s.state === 'on') {
      safety.push({ id: s.entity_id, name, cls: a.device_class });
    }
    if (config.ha.watch.includes(s.entity_id)) {
      watched[s.entity_id] = { name, state: s.state, unit: a.unit_of_measurement || '' };
    }
  }
  return { batteries, safety, watched };
}

// Lógica pura do agente (sem rede / sem disco) — fácil de testar.

export function normalizeMac(mac) {
  return String(mac || '')
    .toUpperCase()
    .replace(/[^0-9A-F]/g, '')
    .slice(0, 12);
}

export function prettyMac(macKey) {
  return normalizeMac(macKey).replace(/(.{2})(?=.)/g, '$1:');
}

/** Celulares modernos usam MAC "privado" (bit de administração local ligado). */
export function isRandomizedMac(mac) {
  const k = normalizeMac(mac);
  if (k.length < 2) return false;
  const secondNibble = parseInt(k[1], 16);
  return (secondNibble & 0x2) === 0x2;
}

export function deviceKey(d) {
  const mac = normalizeMac(d.mac);
  return mac ? mac : `IP${d.ip}`;
}

export function displayName(d) {
  return d.name || d.hostname || d.vendor || (d.mac ? prettyMac(d.mac) : d.ip) || 'Dispositivo';
}

/** Interpreta a saída XML do `nmap -sn -oX -`. */
export function parseNmapXml(xml) {
  const devices = [];
  const hostRe = /<host[ >][\s\S]*?<\/host>/g;
  const hosts = String(xml || '').match(hostRe) || [];
  for (const h of hosts) {
    if (!/<status state="up"/.test(h)) continue;
    const ip = (h.match(/<address addr="([^"]+)" addrtype="ipv4"/) || [])[1];
    const macMatch = h.match(/<address addr="([^"]+)" addrtype="mac"(?: vendor="([^"]*)")?/);
    const hostname = (h.match(/<hostname name="([^"]+)"/) || [])[1];
    if (!ip) continue;
    devices.push({
      ip,
      mac: macMatch ? normalizeMac(macMatch[1]) : '',
      vendor: macMatch && macMatch[2] ? decodeXml(macMatch[2]) : '',
      hostname: hostname ? decodeXml(hostname) : '',
    });
  }
  return devices;
}

function decodeXml(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/**
 * Compara a varredura atual com o que já conhecemos.
 * - 1ª varredura (baseline): tudo vira "conhecido" sem alarde.
 * - Depois: MAC nunca visto => evento new_device; conhecido que sumiu por N varreduras => offline; voltou => online.
 */
export function diffDevices(prevDevices, scanned, opts, nowISO) {
  const { baselineDone, offlineAfterMisses = 3 } = opts;
  const devices = { ...prevDevices };
  const events = [];
  const seen = new Set();

  for (const s of scanned) {
    const key = deviceKey(s);
    seen.add(key);
    const prev = devices[key];
    if (!prev) {
      const isKnown = !baselineDone;
      devices[key] = {
        key,
        mac: s.mac,
        ip: s.ip,
        hostname: s.hostname,
        vendor: s.vendor,
        name: '',
        status: isKnown ? 'known' : 'new', // known | new | suspicious
        firstSeen: nowISO,
        lastSeen: nowISO,
        online: true,
        misses: 0,
      };
      if (!isKnown) events.push({ type: 'new_device', key, device: devices[key] });
    } else {
      const wasOnline = prev.online;
      devices[key] = {
        ...prev,
        ip: s.ip || prev.ip,
        hostname: s.hostname || prev.hostname,
        vendor: s.vendor || prev.vendor,
        lastSeen: nowISO,
        online: true,
        misses: 0,
      };
      if (!wasOnline) {
        if (prev.status === 'suspicious') {
          events.push({ type: 'suspicious_back', key, device: devices[key] });
        } else if (prev.status === 'known') {
          events.push({ type: 'device_online', key, device: devices[key] });
        }
      }
    }
  }

  for (const key of Object.keys(devices)) {
    if (seen.has(key)) continue;
    const d = devices[key];
    if (!d.online) continue;
    const misses = (d.misses || 0) + 1;
    if (misses >= offlineAfterMisses) {
      devices[key] = { ...d, online: false, misses };
      if (d.status === 'known') events.push({ type: 'device_offline', key, device: devices[key] });
    } else {
      devices[key] = { ...d, misses };
    }
  }

  return { devices, events };
}

/** Avalia a amostra de internet. Retorna novo estado + eventos. */
export function evaluateInternet(state, sample, cfg, nowMs) {
  const next = { ...state };
  const events = [];
  const failuresToDeclare = cfg.outageAfterFailures ?? 2;

  if (!sample.ok) {
    next.failures = (state.failures || 0) + 1;
    if (!state.down && next.failures >= failuresToDeclare) {
      next.down = true;
      next.downSince = nowMs;
      next.cause = sample.gatewayOk === false ? 'local' : 'provider';
      events.push({ type: 'internet_down', cause: next.cause });
    }
  } else {
    next.failures = 0;
    if (state.down) {
      next.down = false;
      events.push({ type: 'internet_up', downMs: nowMs - (state.downSince || nowMs), cause: state.cause });
      next.downSince = null;
    }
    // Latência alta sustentada
    const high = sample.latencyMs != null && sample.latencyMs > (cfg.highLatencyMs ?? 200);
    next.highLatencyStreak = high ? (state.highLatencyStreak || 0) + 1 : 0;
    if (next.highLatencyStreak === (cfg.highLatencyStreak ?? 5)) {
      events.push({ type: 'high_latency', latencyMs: sample.latencyMs });
    }
  }
  return { state: next, events };
}

export function median(nums) {
  const a = nums.filter((n) => Number.isFinite(n)).sort((x, y) => x - y);
  if (!a.length) return 0;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** Avisa se a velocidade caiu abaixo do mínimo ou muito abaixo da sua média habitual. */
export function evaluateSpeed(result, history, cfg) {
  const events = [];
  const base = median(history.slice(-10).map((h) => h.downMbps));
  const minDown = cfg.minDownMbps || 0;
  const dropRatio = cfg.dropRatio ?? 0.5;
  if (minDown > 0 && result.downMbps < minDown) {
    events.push({ type: 'slow_speed', reason: 'min', downMbps: result.downMbps, baseline: base, minDown });
  } else if (history.length >= 5 && base > 0 && result.downMbps < base * dropRatio) {
    events.push({ type: 'slow_speed', reason: 'drop', downMbps: result.downMbps, baseline: base });
  }
  return events;
}

/** Saúde do servidor (Umbrel). */
export function evaluateHealth(h, cfg, alerted) {
  const events = [];
  const next = { ...alerted };
  const check = (id, bad, payload) => {
    if (bad && !alerted[id]) {
      next[id] = true;
      events.push({ type: 'health_alert', id, ...payload });
    } else if (!bad && alerted[id]) {
      next[id] = false;
      events.push({ type: 'health_ok', id, ...payload });
    }
  };
  if (h.diskUsedPct != null) check('disk', h.diskUsedPct >= (cfg.diskPct ?? 90), { label: 'Disco', value: `${h.diskUsedPct}%` });
  if (h.memUsedPct != null) check('mem', h.memUsedPct >= (cfg.memPct ?? 92), { label: 'Memória RAM', value: `${h.memUsedPct}%` });
  if (h.tempC != null) check('temp', h.tempC >= (cfg.tempC ?? 80), { label: 'Temperatura', value: `${h.tempC}°C` });
  if (h.load1 != null && h.cpus) check('load', h.load1 / h.cpus >= (cfg.loadPerCpu ?? 2), { label: 'Carga do processador', value: h.load1.toFixed(1) });
  return { events, alerted: next };
}

export function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h}h ${rm}min` : `${h}h`;
}

/** "23:00-07:00" => está em horário de silêncio? (hora local do fuso informado) */
export function isQuietHours(spec, date = new Date(), timeZone = 'America/Sao_Paulo') {
  const m = String(spec || '').match(/^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/);
  if (!m) return false;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(date);
  const hh = Number(parts.find((p) => p.type === 'hour').value) % 24;
  const mm = Number(parts.find((p) => p.type === 'minute').value);
  const now = hh * 60 + mm;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  return start <= end ? now >= start && now < end : now >= start || now < end;
}

export function uptimePct(samples) {
  if (!samples.length) return null;
  const ok = samples.filter((s) => s.ok).length;
  return Math.round((ok / samples.length) * 1000) / 10;
}

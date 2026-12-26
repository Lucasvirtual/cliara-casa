import { config } from './config.js';
import { state, loadState, saveStateSoon, pushFeed } from './state.js';
import {
  deviceKey,
  diffDevices,
  displayName,
  evaluateHealth,
  evaluateInternet,
  evaluateSpeed,
  formatDuration,
  isRandomizedMac,
  normalizeMac,
  prettyMac,
  uptimePct,
} from './logic.js';
import {
  checkInternet,
  detectSubnet,
  pickHaInsights,
  readDocker,
  readHealth,
  readHomeAssistant,
  runSpeedTest,
  scanLan,
} from './probes.js';
import { answerCallback, esc, notify, sendTyping, startPolling, telegramReady } from './telegram.js';
import { chatWithCliara, pushToCliara } from './cliara.js';

const VERSION = '1.0.0';
const DAY = 24 * 3600 * 1000;
let busy = { lan: false, speed: false };

const fmtTime = (iso) =>
  new Date(iso).toLocaleString('pt-BR', { timeZone: config.tz, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

// ───────────────────────── Internet ─────────────────────────

async function internetTick() {
  const sample = await checkInternet();
  const now = Date.now();
  state.samples.push({ t: now, ok: sample.ok, latencyMs: sample.latencyMs });
  state.samples = state.samples.filter((s) => now - s.t < DAY);
  state.internet.lastSample = sample;

  const { state: next, events } = evaluateInternet(state.internet, sample, config.internet, now);
  const keep = state.internet.lastSample;
  state.internet = { ...next, lastSample: keep };

  for (const ev of events) {
    if (ev.type === 'internet_down') {
      const causa =
        ev.cause === 'local'
          ? 'O roteador não responde — pode estar desligado/travado ou sem energia.'
          : 'O roteador responde, mas não há internet — provável problema na operadora.';
      pushFeed('critical', 'Internet caiu');
      await notify(`🔴 <b>Internet fora do ar</b>\n${causa}\nVou avisar assim que voltar.`, { critical: true });
    } else if (ev.type === 'internet_up') {
      pushFeed('ok', `Internet voltou (ficou ${formatDuration(ev.downMs)} fora)`);
      await notify(`🟢 <b>Internet voltou!</b>\nFicou fora por ${formatDuration(ev.downMs)}.`, { critical: true });
      void speedTick(true); // mede a velocidade após a volta
    } else if (ev.type === 'high_latency') {
      pushFeed('warn', `Internet lenta (latência ${ev.latencyMs} ms)`);
      await notify(`🟡 <b>Internet instável</b>\nLatência alta há alguns minutos: ${ev.latencyMs} ms.`);
    }
  }
  saveStateSoon();
}

async function speedTick(force = false) {
  if (busy.speed) return;
  if (!config.speed.enabled && !force) return;
  if (state.internet.down) return;
  busy.speed = true;
  try {
    const result = await runSpeedTest();
    const events = evaluateSpeed(result, state.speedHistory, config.speed);
    state.speedHistory.push(result);
    if (state.speedHistory.length > 200) state.speedHistory = state.speedHistory.slice(-200);
    state.lastSpeedAt = Date.now();
    pushFeed('info', `Velocidade: ↓${result.downMbps} ↑${result.upMbps} Mbps`);
    for (const ev of events) {
      const base = ev.reason === 'min' ? `abaixo do mínimo de ${ev.minDown} Mbps` : `bem abaixo da sua média (~${Math.round(ev.baseline)} Mbps)`;
      pushFeed('warn', `Velocidade baixa: ${result.downMbps} Mbps`);
      await notify(`🐢 <b>Internet lenta</b>\nDownload: <b>${result.downMbps} Mbps</b> — ${base}.\nUpload: ${result.upMbps} Mbps • Latência: ${result.latencyMs ?? '?'} ms`);
    }
    saveStateSoon();
    return result;
  } catch (err) {
    console.error('[speed]', err.message);
  } finally {
    busy.speed = false;
  }
}

// ───────────────────────── Rede local ─────────────────────────

function deviceLine(d) {
  const tag = isRandomizedMac(d.mac) ? ' (MAC privado de celular)' : '';
  return `• <b>${esc(displayName(d))}</b>\n   IP ${esc(d.ip)} • ${esc(d.mac ? prettyMac(d.mac) : 'sem MAC')}${d.vendor ? ' • ' + esc(d.vendor) : ''}${tag}`;
}

async function announceNewDevice(d) {
  const key = d.key;
  pushFeed('warn', `Novo dispositivo: ${displayName(d)} (${d.ip})`);
  await notify(
    `🚨 <b>Novo dispositivo na sua rede</b>\n${deviceLine(d)}\n\nÉ seu? Se não reconhece, pode ser um intruso.`,
    {
      critical: true,
      keyboard: [[
        { text: '✅ É meu', callback_data: `k:${key}`.slice(0, 64) },
        { text: '🚫 Não reconheço', callback_data: `s:${key}`.slice(0, 64) },
      ]],
    }
  );
}

async function lanTick() {
  if (!config.lan.enabled || busy.lan) return;
  busy.lan = true;
  try {
    const { devices: scanned } = await scanLan();
    const nowISO = new Date().toISOString();
    const wasBaseline = state.baselineDone;
    const { devices, events } = diffDevices(state.devices, scanned, { baselineDone: wasBaseline, offlineAfterMisses: config.lan.offlineAfterMisses }, nowISO);
    state.devices = devices;

    if (!wasBaseline && scanned.length > 0) {
      state.baselineDone = true;
      pushFeed('info', `Rede mapeada: ${scanned.length} dispositivos marcados como conhecidos`);
      await notify(
        `🏠 <b>Mapeei sua rede!</b>\nEncontrei <b>${scanned.length}</b> dispositivos e marquei todos como conhecidos.\nDaqui pra frente aviso sobre qualquer novidade.\nUse /dispositivos para ver e /nome para dar apelidos.`,
        { critical: true }
      );
    }

    for (const ev of events) {
      if (ev.type === 'new_device') await announceNewDevice(ev.device);
      else if (ev.type === 'suspicious_back') {
        pushFeed('critical', `Dispositivo suspeito voltou: ${displayName(ev.device)}`);
        await notify(`🚨 <b>Dispositivo marcado como suspeito voltou à rede</b>\n${deviceLine(ev.device)}`, { critical: true });
      } else if (config.lan.notifyOnlineOffline && ev.type === 'device_online') {
        await notify(`📶 <b>${esc(displayName(ev.device))}</b> conectou (${esc(ev.device.ip)})`);
      } else if (config.lan.notifyOnlineOffline && ev.type === 'device_offline') {
        await notify(`📴 <b>${esc(displayName(ev.device))}</b> saiu da rede`);
      }
    }
    saveStateSoon();
  } catch (err) {
    console.error('[lan]', err.message);
    if (!state.lanErrorShown) {
      state.lanErrorShown = true;
      await notify(`⚠️ Não consegui varrer a rede: ${esc(err.message)}`);
    }
  } finally {
    busy.lan = false;
  }
}

// ───────────────────────── Servidor / Docker / Home Assistant ─────────────────────────

async function healthTick() {
  try {
    state.health = await readHealth();
    const { events, alerted } = evaluateHealth(state.health, config.health, state.healthAlerted);
    state.healthAlerted = alerted;
    for (const ev of events) {
      if (ev.type === 'health_alert') {
        pushFeed('warn', `${ev.label} alto: ${ev.value}`);
        await notify(`🖥️ <b>Servidor: ${esc(ev.label)} alto</b> (${esc(ev.value)})`);
      } else {
        pushFeed('ok', `${ev.label} normalizou`);
        await notify(`✅ Servidor: ${esc(ev.label)} voltou ao normal.`);
      }
    }

    const containers = await readDocker();
    if (containers) {
      state.dockerList = containers;
      for (const c of containers) {
        if (c.running) {
          state.docker.seen[c.name] = true;
          if (state.docker.alerted[c.name]) {
            state.docker.alerted[c.name] = false;
            pushFeed('ok', `App ${c.name} voltou a rodar`);
            await notify(`✅ App <b>${esc(c.name)}</b> voltou a rodar no servidor.`);
          }
        } else if (state.docker.seen[c.name] && !state.docker.alerted[c.name]) {
          state.docker.alerted[c.name] = true;
          pushFeed('warn', `App parou: ${c.name}`);
          await notify(`⚠️ <b>App parou no servidor:</b> ${esc(c.name)} (${esc(c.state)})`);
        }
      }
    }
    saveStateSoon();
  } catch (err) {
    console.error('[health]', err.message);
  }
}

async function haTick() {
  const ha = await readHomeAssistant();
  if (!ha) return;
  const prevOnline = state.ha.online;
  state.ha.online = ha.online;
  if (prevOnline === true && !ha.online) {
    pushFeed('critical', 'Home Assistant ficou offline');
    await notify(`🔴 <b>Home Assistant offline</b>\n${esc(ha.error || '')}`, { critical: true });
  } else if (prevOnline === false && ha.online) {
    pushFeed('ok', 'Home Assistant voltou');
    await notify('🟢 <b>Home Assistant voltou</b> a responder.');
  }
  if (!ha.online) return saveStateSoon();

  const { batteries, safety, watched } = pickHaInsights(ha.states);
  state.ha.batteriesLow = batteries.filter((b) => b.pct <= config.ha.batteryPct);
  state.ha.safety = safety;
  state.ha.watched = watched;

  for (const b of batteries) {
    const low = b.pct <= config.ha.batteryPct;
    if (low && !state.ha.batteryAlerted[b.id]) {
      state.ha.batteryAlerted[b.id] = true;
      pushFeed('warn', `Bateria baixa: ${b.name} (${b.pct}%)`);
      await notify(`🔋 <b>Bateria baixa</b>: ${esc(b.name)} está com ${b.pct}%.`);
    } else if (!low && b.pct > config.ha.batteryPct + 10) state.ha.batteryAlerted[b.id] = false;
  }

  const activeSafety = new Set(safety.map((s) => s.id));
  for (const s of safety) {
    if (!state.ha.safetyAlerted[s.id]) {
      state.ha.safetyAlerted[s.id] = true;
      pushFeed('critical', `ALERTA ${s.cls}: ${s.name}`);
      await notify(`🚨 <b>ALERTA DE SEGURANÇA</b> (${esc(s.cls)})\n${esc(s.name)} foi acionado!`, { critical: true });
    }
  }
  for (const id of Object.keys(state.ha.safetyAlerted)) if (!activeSafety.has(id)) delete state.ha.safetyAlerted[id];

  for (const [id, w] of Object.entries(watched)) {
    const prev = state.ha.lastStates[id];
    if (prev !== undefined && prev !== w.state) {
      pushFeed('info', `${w.name}: ${prev} → ${w.state}`);
      await notify(`🏠 <b>${esc(w.name)}</b>: ${esc(prev)} → <b>${esc(w.state)}</b> ${esc(w.unit)}`);
    }
    state.ha.lastStates[id] = w.state;
  }
  saveStateSoon();
}

// ───────────────────────── Status e resumos ─────────────────────────

function buildStatus() {
  const devs = Object.values(state.devices);
  const i = state.internet;
  const last = state.speedHistory[state.speedHistory.length - 1] || null;
  const down = (state.dockerList || []).filter((c) => !c.running && state.docker.seen[c.name]);
  return {
    agentVersion: VERSION,
    updatedAt: new Date().toISOString(),
    internet: {
      online: !i.down,
      downSince: i.down && i.downSince ? new Date(i.downSince).toISOString() : null,
      cause: i.down ? i.cause : null,
      latencyMs: i.lastSample?.latencyMs ?? null,
      lossPct: i.lastSample?.lossPct ?? null,
      uptime24h: uptimePct(state.samples),
      lastSpeed: last,
      speedHistory: state.speedHistory.slice(-24).map((s) => ({ t: s.t, downMbps: s.downMbps, upMbps: s.upMbps })),
    },
    devices: devs.map((d) => ({
      key: d.key,
      name: displayName(d),
      mac: d.mac ? prettyMac(d.mac) : '',
      ip: d.ip,
      vendor: d.vendor || '',
      status: d.status,
      online: d.online,
      randomMac: isRandomizedMac(d.mac),
      firstSeen: d.firstSeen,
      lastSeen: d.lastSeen,
    })),
    server: {
      ...state.health,
      containersTotal: (state.dockerList || []).length,
      containersDown: down.map((c) => c.name),
    },
    homeAssistant: {
      configured: Boolean(config.ha.url && config.ha.token),
      online: state.ha.online,
      batteriesLow: state.ha.batteriesLow || [],
      safetyAlerts: state.ha.safety || [],
    },
    events: state.events.slice(0, 30),
  };
}

function internetText() {
  const s = buildStatus().internet;
  const lines = [s.online ? '🟢 <b>Internet online</b>' : `🔴 <b>Internet fora do ar</b> desde ${fmtTime(s.downSince)}`];
  if (s.latencyMs != null) lines.push(`Latência: ${s.latencyMs} ms • Perda: ${s.lossPct ?? 0}%`);
  if (s.uptime24h != null) lines.push(`Disponibilidade 24h: ${s.uptime24h}%`);
  if (s.lastSpeed) lines.push(`Última velocidade (${fmtTime(s.lastSpeed.t)}): ↓${s.lastSpeed.downMbps} • ↑${s.lastSpeed.upMbps} Mbps`);
  return lines.join('\n');
}

function devicesText() {
  const devs = Object.values(state.devices);
  const online = devs.filter((d) => d.online);
  const fresh = devs.filter((d) => d.status !== 'known');
  const lines = [`📡 <b>${online.length} online</b> de ${devs.length} conhecidos`];
  if (fresh.length) lines.push(`⚠️ ${fresh.length} aguardando sua decisão`);
  lines.push('');
  for (const d of online.slice(0, 40)) {
    const flag = d.status === 'new' ? '🆕 ' : d.status === 'suspicious' ? '🚫 ' : '';
    lines.push(`${flag}${esc(displayName(d))} — ${esc(d.ip)}`);
  }
  if (online.length > 40) lines.push(`… e mais ${online.length - 40}`);
  lines.push('\nPara dar nome: <code>/nome 1A2B Celular do João</code> (final do MAC ou IP).');
  return lines.join('\n');
}

function serverText() {
  const h = state.health || {};
  const lines = ['🖥️ <b>Servidor (Umbrel)</b>'];
  if (h.cpus) lines.push(`CPU: carga ${h.load1} (${h.cpus} núcleos)`);
  if (h.memUsedPct != null) lines.push(`Memória: ${h.memUsedPct}% de ${h.memTotalGb} GB`);
  if (h.diskUsedPct != null) lines.push(`Disco: ${h.diskUsedPct}% de ${h.diskTotalGb} GB`);
  if (h.tempC != null) lines.push(`Temperatura: ${h.tempC}°C`);
  if (h.uptimeH != null) lines.push(`Ligado há ${h.uptimeH}h`);
  const down = (state.dockerList || []).filter((c) => !c.running && state.docker.seen[c.name]);
  if (state.dockerList) lines.push(`Apps: ${state.dockerList.length - down.length}/${state.dockerList.length} rodando${down.length ? ' • parados: ' + esc(down.map((d) => d.name).join(', ')) : ''}`);
  if (config.ha.url) lines.push(`Home Assistant: ${state.ha.online ? '🟢 online' : '🔴 offline'}`);
  return lines.join('\n');
}

function fullSummary(title) {
  return `${title}\n\n${internetText()}\n\n${devicesText().split('\n\nPara dar nome')[0]}\n\n${serverText()}`;
}

let lastSummaryAt = '';
async function summaryTick() {
  const now = new Intl.DateTimeFormat('en-GB', { timeZone: config.tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
  const day = new Date().toLocaleDateString('en-CA', { timeZone: config.tz });
  if (now === config.dailySummaryTime && lastSummaryAt !== day) {
    lastSummaryAt = day;
    state.lastSummaryDay = day;
    const newOnes = Object.values(state.devices).filter((d) => d.status === 'new').length;
    await notify(`${fullSummary('☀️ <b>Resumo diário da casa</b>')}${newOnes ? `\n\n🆕 ${newOnes} dispositivo(s) novo(s) ainda sem classificação.` : ''}`);
  }
}

// ───────────────────────── Comandos do Telegram ─────────────────────────

function findDevice(q) {
  const q2 = q.trim();
  const mac = q2.includes('.') ? '' : normalizeMac(q2);
  return Object.values(state.devices).find(
    (d) => d.ip === q2 || (mac.length >= 3 && d.mac && normalizeMac(d.mac).endsWith(mac))
  );
}

async function onCommand(text) {
  const [cmdRaw, ...rest] = text.split(/\s+/);
  const cmd = cmdRaw.toLowerCase().replace(/@.*$/, '');
  const arg = rest.join(' ');

  if (cmd === '/start' || cmd === '/ajuda' || cmd === '/help') {
    return notify(
      '🏠 <b>Cliara Casa</b>\n\n' +
        '/casa — resumo geral\n/internet — estado da internet\n/velocidade — medir agora\n' +
        '/dispositivos — quem está na rede\n/rede — varrer a rede agora\n/servidor — saúde do Umbrel\n' +
        '/nome <i>final-do-MAC ou IP</i> <i>Nome</i> — apelidar aparelho\n/novos — pendentes de decisão',
      { critical: true }
    );
  }
  if (cmd === '/casa') return notify(fullSummary('🏠 <b>Resumo da casa</b>'), { critical: true });
  if (cmd === '/internet') return notify(internetText(), { critical: true });
  if (cmd === '/servidor') return notify(serverText(), { critical: true });
  if (cmd === '/dispositivos') return notify(devicesText(), { critical: true });
  if (cmd === '/novos') {
    const fresh = Object.values(state.devices).filter((d) => d.status !== 'known');
    if (!fresh.length) return notify('✅ Nenhum dispositivo pendente.', { critical: true });
    for (const d of fresh) await announceNewDevice(d);
    return;
  }
  if (cmd === '/rede') {
    await notify('🔎 Varrendo a rede…', { critical: true });
    await lanTick();
    return notify(devicesText(), { critical: true });
  }
  if (cmd === '/velocidade') {
    await notify('⏱️ Medindo a velocidade (uns 20s)…', { critical: true });
    const r = await speedTick(true);
    return notify(r ? `🚀 <b>Velocidade</b>\n↓ ${r.downMbps} Mbps • ↑ ${r.upMbps} Mbps • ${r.latencyMs ?? '?'} ms` : 'Não consegui medir agora.', { critical: true });
  }
  if (cmd === '/nome') {
    const m = arg.match(/^(\S+)\s+(.+)$/);
    const d = m && findDevice(m[1]);
    if (!d) return notify('Use: <code>/nome 1A2B Celular do João</code> (final do MAC ou IP). Veja a lista em /dispositivos.', { critical: true });
    state.devices[d.key] = { ...d, name: m[2].slice(0, 40), status: 'known' };
    saveStateSoon();
    return notify(`✅ Agora esse aparelho se chama <b>${esc(m[2])}</b>.`, { critical: true });
  }

  // Mensagens em texto livre (sem /) — conversa direto com a IA (Gemini) da Cliara!
  if (!text.startsWith('/') && config.cliara.url && config.cliara.token) {
    await sendTyping();
    const aiReply = await chatWithCliara(text, config.telegram.chatId);
    if (aiReply) {
      return notify(esc(aiReply), { critical: true });
    }
  }

  // Fallback local caso o Cliara na nuvem não esteja configurado ou esteja offline
  const lower = text.toLowerCase();
  if (/velocidade|speed|mbps|lenta/.test(lower)) {
    await notify('⏱️ Medindo a velocidade agora (uns 20s)…', { critical: true });
    const r = await speedTick(true);
    return notify(r ? `🚀 <b>Velocidade</b>\n↓ ${r.downMbps} Mbps • ↑ ${r.upMbps} Mbps • ${r.latencyMs ?? '?'} ms` : 'Não consegui medir agora.', { critical: true });
  }
  if (/internet|ping|conex|online/.test(lower)) return notify(internetText(), { critical: true });
  if (/quem|rede|wifi|wi-fi|dispositiv|aparelh|intrus|conectad/.test(lower)) return notify(devicesText(), { critical: true });
  if (/servidor|umbrel|disco|ram|temp|home assistant|docker/.test(lower)) return notify(serverText(), { critical: true });
  if (/casa|resumo|status|tudo|como est/.test(lower)) return notify(fullSummary('🏠 <b>Resumo da casa</b>'), { critical: true });

  return notify(
    '👋 Oi! Sou a <b>Cliara</b>.\n\n' +
      'Você pode conversar normalmente comigo aqui (texto livre vai direto pra IA Gemini) ou usar comandos rápidos da casa:\n' +
      '/casa • /internet • /velocidade • /dispositivos • /servidor • /novos',
    { critical: true }
  );
}

async function onCallback(data, id) {
  const [kind, key] = [data.slice(0, 1), data.slice(2)];
  const d = state.devices[key];
  if (!d) return answerCallback(id, 'Dispositivo não encontrado.');
  if (kind === 'k') {
    state.devices[key] = { ...d, status: 'known' };
    await answerCallback(id, 'Marcado como seu ✅');
    pushFeed('ok', `${displayName(d)} marcado como conhecido`);
    await notify(`✅ <b>${esc(displayName(d))}</b> marcado como conhecido. Dica: dê um nome com <code>/nome ${esc(normalizeMac(d.mac).slice(-4) || d.ip)} Nome</code>`, { critical: true });
  } else if (kind === 's') {
    state.devices[key] = { ...d, status: 'suspicious' };
    await answerCallback(id, 'Marcado como suspeito 🚫');
    pushFeed('critical', `${displayName(d)} marcado como suspeito`);
    await notify(`🚫 <b>${esc(displayName(d))}</b> marcado como suspeito. Vou avisar sempre que ele voltar.\nPara bloquear de verdade, entre no painel do seu roteador e bloqueie o MAC <code>${esc(prettyMac(d.mac))}</code> (ou troque a senha do Wi-Fi).`, { critical: true });
  }
  saveStateSoon();
}

// ───────────────────────── Início ─────────────────────────

function every(sec, fn, name, immediate = true) {
  const wrapped = async () => {
    try {
      await fn();
    } catch (err) {
      console.error(`[${name}]`, err.message);
    }
  };
  if (immediate) void wrapped();
  setInterval(wrapped, sec * 1000);
}

async function main() {
  loadState();
  console.log(`🏠 Cliara Casa v${VERSION} iniciando…`);
  console.log(`   Telegram: ${telegramReady() ? 'ok' : 'NÃO configurado (defina TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID)'}`);
  console.log(`   Sub-rede: ${detectSubnet() || 'não detectada'} • Cliara: ${config.cliara.url || 'desligado'} • Home Assistant: ${config.ha.url || 'desligado'}`);

  if (!state.startedBefore) {
    state.startedBefore = true;
    await notify('🏠 <b>Cliara Casa ligada!</b>\nVou monitorar internet, rede, servidor e Home Assistant e te aviso aqui. Mande /ajuda para ver os comandos.', { critical: true });
  } else {
    pushFeed('info', 'Agente reiniciado');
  }

  await startPolling({ onCommand, onCallback });

  every(config.internet.checkEverySec, internetTick, 'internet');
  every(config.lan.everySec, lanTick, 'lan');
  every(config.health.everySec, healthTick, 'health');
  if (config.ha.url && config.ha.token) every(config.ha.everySec, haTick, 'ha');
  if (config.speed.enabled) {
    setTimeout(() => void speedTick(), 45_000);
    every(config.speed.everyMin * 60, () => speedTick(), 'speed', false);
  }
  every(30, summaryTick, 'summary', false);
  if (config.cliara.url && config.cliara.token) {
    every(config.cliara.pushEverySec, () => pushToCliara(buildStatus()), 'cliara', false);
    setTimeout(() => void pushToCliara(buildStatus()), 20_000);
  }

  const stop = () => {
    saveStateSoon();
    setTimeout(() => process.exit(0), 700);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((err) => {
  console.error('Erro fatal:', err);
  process.exit(1);
});

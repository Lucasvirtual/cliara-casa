import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const FILE = path.join(config.dataDir, 'state.json');

const DEFAULT = () => ({
  baselineDone: false,
  devices: {},
  internet: { down: false, failures: 0, downSince: null, cause: null, highLatencyStreak: 0 },
  samples: [], // {t, ok, latencyMs} últimas 24h
  speedHistory: [], // {t, downMbps, upMbps, latencyMs}
  health: {},
  healthAlerted: {},
  docker: { seen: {}, alerted: {} },
  ha: { online: null, batteryAlerted: {}, lastStates: {}, safetyAlerted: {} },
  events: [], // feed: {t, level, text}
  lastSummaryDay: '',
});

export let state = DEFAULT();

export function loadState() {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    if (fs.existsSync(FILE)) {
      state = { ...DEFAULT(), ...JSON.parse(fs.readFileSync(FILE, 'utf8')) };
    }
  } catch (err) {
    console.error('[state] não consegui ler o estado, começando do zero:', err.message);
    state = DEFAULT();
  }
}

let saveTimer = null;
export function saveStateSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(config.dataDir, { recursive: true });
      const tmp = `${FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, FILE);
    } catch (err) {
      console.error('[state] erro ao salvar:', err.message);
    }
  }, 500);
}

export function pushFeed(level, text) {
  state.events.unshift({ t: new Date().toISOString(), level, text });
  if (state.events.length > 60) state.events.length = 60;
  saveStateSoon();
}

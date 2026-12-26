const env = process.env;
const num = (v, d) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|sim|yes|on)$/i.test(String(v)));

export const config = {
  tz: env.TZ || 'America/Sao_Paulo',
  dataDir: env.DATA_DIR || '/data',

  telegram: {
    token: (env.TELEGRAM_BOT_TOKEN || '').trim(),
    chatId: (env.TELEGRAM_CHAT_ID || '').trim(),
    commands: bool(env.TELEGRAM_COMMANDS, true), // responde /casa, /internet...
  },

  cliara: {
    url: (env.CLIARA_URL || '').trim().replace(/\/+$/, ''),
    token: (env.HOME_AGENT_TOKEN || '').trim(),
    pushEverySec: num(env.CLIARA_PUSH_SEC, 300),
  },

  internet: {
    checkEverySec: num(env.INTERNET_CHECK_SEC, 60),
    pingTargets: (env.PING_TARGETS || '1.1.1.1,8.8.8.8').split(',').map((s) => s.trim()).filter(Boolean),
    outageAfterFailures: num(env.OUTAGE_AFTER_FAILURES, 2),
    highLatencyMs: num(env.HIGH_LATENCY_MS, 200),
    highLatencyStreak: num(env.HIGH_LATENCY_STREAK, 5),
  },

  speed: {
    enabled: bool(env.SPEEDTEST_ENABLED, true),
    everyMin: num(env.SPEEDTEST_EVERY_MIN, 180),
    seconds: num(env.SPEEDTEST_SECONDS, 8),
    minDownMbps: num(env.MIN_DOWN_MBPS, 0), // 0 = só avisa quedas fortes vs. sua média
    dropRatio: num(env.SPEED_DROP_RATIO, 0.5),
  },

  lan: {
    enabled: bool(env.LAN_SCAN_ENABLED, true),
    subnet: (env.LAN_SUBNET || '').trim(), // ex.: 192.168.1.0/24 (vazio = detecta sozinho)
    everySec: num(env.LAN_SCAN_SEC, 120),
    offlineAfterMisses: num(env.DEVICE_OFFLINE_AFTER_SCANS, 4),
    notifyOnlineOffline: bool(env.NOTIFY_KNOWN_ONLINE_OFFLINE, false),
  },

  health: {
    everySec: num(env.HEALTH_CHECK_SEC, 300),
    diskPath: env.DISK_PATH || '/host',
    diskPct: num(env.ALERT_DISK_PCT, 90),
    memPct: num(env.ALERT_MEM_PCT, 92),
    tempC: num(env.ALERT_TEMP_C, 80),
    loadPerCpu: num(env.ALERT_LOAD_PER_CPU, 2),
    dockerMonitor: bool(env.DOCKER_MONITOR, true),
  },

  ha: {
    url: (() => {
      const u = (env.HA_URL || '').trim().replace(/\/+$/, '');
      return u && !/^https?:\/\//i.test(u) ? `http://${u}` : u;
    })(),
    token: (env.HA_TOKEN || '').trim(),
    everySec: num(env.HA_CHECK_SEC, 60),
    watch: (env.HA_WATCH_ENTITIES || '').split(',').map((s) => s.trim()).filter(Boolean),
    batteryPct: num(env.HA_BATTERY_ALERT_PCT, 15),
  },

  quietHours: (env.QUIET_HOURS || '23:00-07:00').trim(),
  dailySummaryTime: (env.DAILY_SUMMARY_TIME || '08:00').trim(),
};

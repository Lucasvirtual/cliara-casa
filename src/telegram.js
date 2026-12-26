import { config } from './config.js';
import { isQuietHours } from './logic.js';

const API = () => `https://api.telegram.org/bot${config.telegram.token}`;

export const telegramReady = () => Boolean(config.telegram.token && config.telegram.chatId);

export const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function call(method, body) {
  const res = await fetch(`${API()}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(40_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!json.ok) throw new Error(`Telegram ${method}: ${json.description || res.status}`);
  return json.result;
}

/**
 * Envia mensagem. `critical` = sempre com som; senão fica silenciosa no horário de silêncio.
 */
export async function notify(html, { critical = false, keyboard = null } = {}) {
  if (!telegramReady()) {
    console.log('[telegram off]', html.replace(/<[^>]+>/g, ''));
    return;
  }
  const silent = !critical && isQuietHours(config.quietHours, new Date(), config.tz);
  try {
    await call('sendMessage', {
      chat_id: config.telegram.chatId,
      text: html.slice(0, 4000),
      parse_mode: 'HTML',
      disable_notification: silent,
      disable_web_page_preview: true,
      ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    });
  } catch (err) {
    console.error('[telegram] falha ao enviar:', err.message);
  }
}

export async function answerCallback(id, text) {
  try {
    await call('answerCallbackQuery', { callback_query_id: id, text });
  } catch {
    /* ignore */
  }
}

export async function sendTyping() {
  if (!telegramReady()) return;
  try {
    await call('sendChatAction', { chat_id: config.telegram.chatId, action: 'typing' });
  } catch {
    /* ignore */
  }
}

/** Long polling. `handlers.onCommand(text)` e `handlers.onCallback(data, id)`. */
export async function startPolling(handlers) {
  if (!telegramReady() || !config.telegram.commands) return;
  try {
    await call('deleteWebhook', { drop_pending_updates: false });
  } catch {
    /* ignore */
  }
  let offset = 0;
  const loop = async () => {
    for (;;) {
      try {
        const updates = await call('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] });
        for (const u of updates) {
          offset = u.update_id + 1;
          const msg = u.message;
          const cb = u.callback_query;
          if (msg && msg.text) {
            if (String(msg.chat?.id) === config.telegram.chatId) {
              await handlers.onCommand(msg.text.trim()).catch((e) => console.error('[cmd]', e.message));
            } else {
              console.warn(`[telegram] mensagem ignorada do chatId=${msg.chat?.id} (configurado=${config.telegram.chatId})`);
            }
          } else if (cb && String(cb.message?.chat?.id) === config.telegram.chatId) {
            await handlers.onCallback(cb.data || '', cb.id).catch((e) => console.error('[cb]', e.message));
          }
        }
      } catch (err) {
        console.error('[telegram] polling:', err.message);
        await new Promise((r) => setTimeout(r, 15_000));
      }
    }
  };
  void loop();
}

import { config } from './config.js';

/** Envia o retrato atual da casa para o Cliara (opcional). */
export async function pushToCliara(status) {
  const { url, token } = config.cliara;
  if (!url || !token) return false;
  try {
    const res = await fetch(`${url}/api/home/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(status),
      signal: AbortSignal.timeout(60_000), // Render grátis pode demorar ~1 min para acordar
    });
    if (!res.ok) console.error(`[cliara] HTTP ${res.status}`);
    return res.ok;
  } catch (err) {
    console.error('[cliara] não consegui enviar:', err.message);
    return false;
  }
}

/** Encaminha mensagens livres do Telegram direto para a IA (Gemini) do Cliara. */
export async function chatWithCliara(message, chatId) {
  const { url, token } = config.cliara;
  if (!url || !token) return null;
  try {
    const res = await fetch(`${url}/api/home/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message, chatId }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      console.error(`[cliara-chat] HTTP ${res.status}`);
      return null;
    }
    const json = await res.json();
    return typeof json.reply === 'string' && json.reply.trim() ? json.reply.trim() : null;
  } catch (err) {
    console.error('[cliara-chat] erro:', err.message);
    return null;
  }
}

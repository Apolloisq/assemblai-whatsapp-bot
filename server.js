import 'dotenv/config';
import express from 'express';
import pino from 'pino';
import QRCode from 'qrcode';
import qrcode from 'qrcode-terminal';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';

const PORT = Number(process.env.PORT) || 3000;
const SESSION_DIR = process.env.SESSION_DIR || 'auth_info_baileys';
const LOG_LEVEL = process.env.LOG_LEVEL || 'info';
const GROQ_API_KEY = process.env.GROQ_API_KEY?.trim() || '';
const GROQ_MODEL = process.env.GROQ_MODEL?.trim() || 'openai/gpt-oss-20b';
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const BOT_ENDPOINT_URL = process.env.BOT_ENDPOINT_URL?.trim() || '';
const BOT_ENDPOINT_TOKEN = process.env.BOT_ENDPOINT_TOKEN?.trim() || '';
const BOT_ENDPOINT_TIMEOUT_MS = Number(process.env.BOT_ENDPOINT_TIMEOUT_MS) || 15000;
const QR_TOKEN = process.env.QR_TOKEN?.trim() || '';
const RECONNECT_DELAY_MS = 3000;

let latestQr = '';
let waConnectionState = 'connecting';

// Normas anti-ban: límites de frecuencia y pausa natural de escritura
const CHAT_COOLDOWN_MS = 3500;
const MAX_REPLIES_PER_MIN = 12;
const MIN_TYPING_DELAY_MS = 900;
const MAX_TYPING_DELAY_MS = 1800;
const lastReplyByJid = new Map();
const chatHistoryByJid = new Map();
let globalReplyTimestamps = [];

const logger = pino({ level: LOG_LEVEL });
const baileysLogger = logger.child({ module: 'baileys' }, { level: 'warn' });

const SYSTEM_PROMPT = `Eres el Bot de WhatsApp oficial de AssemblAI. Respondes en español de forma amable, clara y natural.

NORMAS ESTRICTAS ANTI-BAN DE WHATSAPP:
1. Responde SOLO a lo que la persona te escribe; nunca envíes spam, promociones, cadenas ni enlaces sospechosos.
2. Mantén tus respuestas breves y fáciles de leer en celular (máximo 4 a 6 líneas o viñetas puntuales).
3. Nunca pidas contraseñas, códigos OTP ni datos bancarios.
4. Usa únicamente los datos reales registrados abajo; si algo no figura, dilo con honestidad sin inventar cifras.

OBRA PRINCIPAL ACTIVA — "Casa Patio" (casa pequeña de una planta):
- Tipo: Vivienda nueva | Ubicación: Cuenca, Ecuador | Área: 240 m²
- Alcance: Vivienda de una planta con patio central y acabados básicos.
- Inicio previsto: 2026-11-23 | Cuadrilla: 8 personas | Jornada: 8 h/día | Tarifa mano de obra: $35 USD/día | Presupuesto referencial: $48,600 USD
- Actividades:
  • Cimentación y estructura: 100 / 240 m² (42%) · rend. 30 m²/día
  • Mampostería: 38 / 185 m² (21%) · rend. 24 m²/día
  • Instalaciones y acabados: 0 / 240 m² (0%) · rend. 18 m²/día
- Materiales en inventario:
  • Cemento: 126 / 180 sacos ($8.50 c/u)
  • Bloque: 1,470 / 2,200 unid. ($0.72 c/u)
  • Acero corrugado: 510 / 680 kg ($1.28 c/kg)
  • Arena: 12 / 18 m³ ($22 c/m³)
  • Tubería PVC: 90 / 90 m ($3.40 c/m)
- Últimos partes diarios:
  • 2026-11-24 Cimentación y estructura: 30 m² · Costo $420 · Replanteo y armado del primer tramo.
  • 2026-11-25 Cimentación y estructura: 34 m² · Costo $185 · Hormigonado del segundo tramo y revisión de niveles.
  • 2026-11-26 Cimentación y estructura: 36 m² · Costo $310 · Avance en estructura; pendiente confirmar entrega de material.
  • 2026-11-27 Mampostería: 38 m² · Costo $96 · Muros del ala norte; falta recibir bloque para el área del patio.

OBRA SECUNDARIA DE REFERENCIA — "Edificio pequeño":
- Tipo: Edificio residencial (4 niveles con locales en planta baja) | Ubicación: Loja, Ecuador | Área: 680 m² | Presupuesto: $286,000 USD | Cuadrilla: 14 personas
- Actividades: Excavación 180/180 m³ (100%), Cimentación 48/92 m³ (52%), Estructura por niveles 90/680 m² (13%), Mampostería 0/1250 m², Instalaciones 0/680 m².

Si el usuario te saluda ("hola", "buenas", etc.), salúdalo cordialmente como asistente de AssemblAI y pregúntale qué desea consultar sobre la obra Casa Patio (casa pequeña).`;

function canReplySafely(remoteJid) {
  const now = Date.now();
  globalReplyTimestamps = globalReplyTimestamps.filter((ts) => now - ts < 60000);
  if (globalReplyTimestamps.length >= MAX_REPLIES_PER_MIN) {
    logger.warn({ remoteJid }, 'Rate limit global alcanzado (anti-ban)');
    return false;
  }
  const lastAt = lastReplyByJid.get(remoteJid) || 0;
  if (now - lastAt < CHAT_COOLDOWN_MS) {
    logger.debug({ remoteJid }, 'Cooldown por chat activo (anti-ban)');
    return false;
  }
  lastReplyByJid.set(remoteJid, now);
  globalReplyTimestamps.push(now);
  return true;
}

async function sendSafeReply(sock, remoteJid, text, quotedMsg) {
  if (!canReplySafely(remoteJid)) return;
  const cleanText = String(text || '').trim().slice(0, 1200);
  if (!cleanText) return;

  try {
    await sock.sendPresenceUpdate('composing', remoteJid);
    const delay =
      MIN_TYPING_DELAY_MS +
      Math.floor(Math.random() * (MAX_TYPING_DELAY_MS - MIN_TYPING_DELAY_MS));
    await new Promise((resolve) => setTimeout(resolve, delay));
    await sock.sendMessage(remoteJid, { text: cleanText }, { quoted: quotedMsg });
    await sock.sendPresenceUpdate('paused', remoteJid);
  } catch (err) {
    logger.error({ err, remoteJid }, 'Error enviando respuesta segura');
  }
}

/**
 * Extrae el texto legible de un mensaje entrante de Baileys.
 * @param {import('@whiskeysockets/baileys').WAMessage} msg
 * @returns {string}
 */
function extractMessageText(msg) {
  const content = msg.message;
  if (!content) return '';

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    ''
  ).trim();
}

/**
 * Envía el mensaje entrante al endpoint web configurado y devuelve el texto de respuesta si existe.
 */
async function forwardToWebEndpoint(payload) {
  const headers = { 'Content-Type': 'application/json' };
  if (BOT_ENDPOINT_TOKEN) {
    headers.Authorization = `Bearer ${BOT_ENDPOINT_TOKEN}`;
  }

  const response = await fetch(BOT_ENDPOINT_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(BOT_ENDPOINT_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Endpoint respondió con estado ${response.status}`);
  }

  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return null;
  }

  const data = await response.json();
  const reply = data?.reply ?? data?.text ?? data?.message;
  return typeof reply === 'string' && reply.trim() ? reply.trim() : null;
}

/**
 * Consulta la API de Groq manteniendo un historial corto por chat.
 */
async function askGroq(remoteJid, userText) {
  const history = chatHistoryByJid.get(remoteJid) || [];
  const nextHistory = [...history, { role: 'user', content: userText }].slice(-8);

  const response = await fetch(GROQ_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model: GROQ_MODEL,
      temperature: 0.4,
      max_tokens: 600,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...nextHistory],
    }),
    signal: AbortSignal.timeout(BOT_ENDPOINT_TIMEOUT_MS),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Groq HTTP ${response.status}: ${errText.slice(0, 200)}`);
  }

  const data = await response.json();
  const reply = data?.choices?.[0]?.message?.content?.trim();
  if (!reply) return null;

  chatHistoryByJid.set(
    remoteJid,
    [...nextHistory, { role: 'assistant', content: reply }].slice(-8)
  );
  return reply;
}

function localFallbackReply(text) {
  const low = text.toLowerCase().trim();
  if (/^(hola|buenas|hey|que tal|qué tal|hi|hello)\b/.test(low)) {
    return '👋 ¡Hola! Soy el asistente de AssemblAI. Estoy conectado a la obra "Casa Patio" (Cuenca, 240 m²). ¿Qué deseas consultar?';
  }
  if (/material|stock|cemento|bloque|acero|arena|pvc/.test(low)) {
    return '🧱 Stock en Casa Patio:\n• Cemento: 126/180 sacos\n• Bloque: 1,470/2,200 unid.\n• Acero: 510/680 kg\n• Arena: 12/18 m³';
  }
  if (/parte|bitacora|bitácora|ultimo|último|ayer|costo/.test(low)) {
    return '📋 Último parte (2026-11-27):\n• Mampostería: 38 m² ($96)\n• Nota: Muros del ala norte. Falta recibir bloque para el área del patio.';
  }
  return '📊 Casa Patio (Cuenca, 240 m²):\n• Cimentación y estructura: 100/240 m² (42%)\n• Mampostería: 38/185 m² (21%)\n• Instalaciones y acabados: 0/240 m²';
}

/**
 * Punto de extensión para conectar la lógica personalizada del bot.
 */
async function handleIncomingMessage(sock, msg, text) {
  const remoteJid = msg.key.remoteJid;
  if (!remoteJid || !text) return;

  logger.info({ from: remoteJid, text }, 'Mensaje entrante recibido');

  if (BOT_ENDPOINT_URL) {
    const reply = await forwardToWebEndpoint({
      from: remoteJid,
      pushName: msg.pushName || '',
      text,
      messageId: msg.key.id || '',
      timestamp: Number(msg.messageTimestamp) || Math.floor(Date.now() / 1000),
    });
    if (reply) {
      await sendSafeReply(sock, remoteJid, reply, msg);
    }
    return;
  }

  if (GROQ_API_KEY) {
    try {
      const reply = await askGroq(remoteJid, text);
      if (reply) {
        await sendSafeReply(sock, remoteJid, reply, msg);
        return;
      }
    } catch (err) {
      logger.error({ err, from: remoteJid }, 'Error consultando Groq; usando respaldo local');
    }
    await sendSafeReply(sock, remoteJid, localFallbackReply(text), msg);
    return;
  }

  if (text.toLowerCase() === '!ping') {
    await sendSafeReply(sock, remoteJid, 'pong', msg);
  }
}

/**
 * Inicia y mantiene la conexión de WhatsApp con Baileys.
 */
async function startWhatsAppBot() {
  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: baileysLogger,
    browser: Browsers.ubuntu('Chrome'),
    printQRInTerminal: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      latestQr = qr;
      waConnectionState = 'qr_ready';
      logger.info('Escanea el código QR con WhatsApp para vincular el bot:');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      latestQr = '';
      waConnectionState = 'open';
      logger.info('Conexión con WhatsApp establecida correctamente.');
      return;
    }

    if (connection === 'close') {
      latestQr = '';
      waConnectionState = 'reconnecting';
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;

      if (isLoggedOut) {
        logger.warn(
          { statusCode },
          'Sesión cerrada manualmente. Elimina la carpeta de sesión para volver a vincular.'
        );
        return;
      }

      logger.warn(
        { statusCode },
        `Conexión cerrada. Reintentando en ${RECONNECT_DELAY_MS / 1000}s...`
      );
      setTimeout(() => {
        startWhatsAppBot().catch((err) => {
          logger.error({ err }, 'Error al intentar reconectar con WhatsApp');
        });
      }, RECONNECT_DELAY_MS);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      const jid = msg.key.remoteJid;
      // Anti-ban: ignorar mensajes propios, estados y grupos (@g.us)
      if (msg.key.fromMe || !jid || jid === 'status@broadcast' || jid.endsWith('@g.us')) {
        continue;
      }

      const text = extractMessageText(msg);
      if (!text) continue;

      try {
        await handleIncomingMessage(sock, msg, text);
      } catch (err) {
        logger.error(
          { err, from: msg.key.remoteJid },
          'Error procesando mensaje entrante'
        );
      }
    }
  });
}

/**
 * Levanta el servidor HTTP con Express para health checks y keep-alive 24/7.
 */
function startHttpServer() {
  const app = express();

  app.get('/ping', (_req, res) => {
    res.status(200).json({ status: 'ok', alive: true });
  });

  app.get('/qr', async (req, res) => {
    if (!QR_TOKEN || req.query.token !== QR_TOKEN) {
      return res.status(403).send('Acceso denegado. Usa el enlace con token.');
    }
    if (waConnectionState === 'open') {
      return res.status(200).send(
        '<!doctype html><html lang="es"><body style="font-family:sans-serif;display:grid;place-items:center;min-height:100vh;background:#f5f5f0"><h2>✅ WhatsApp ya está vinculado y activo.</h2></body></html>'
      );
    }
    if (!latestQr) {
      return res.status(200).send(
        '<!doctype html><html lang="es"><head><meta http-equiv="refresh" content="3"></head><body style="font-family:sans-serif;display:grid;place-items:center;min-height:100vh;background:#f5f5f0"><p>Generando código QR de WhatsApp... recargando.</p></body></html>'
      );
    }
    const svg = await QRCode.toString(latestQr, { type: 'svg', margin: 2, width: 320 });
    res.status(200).send(
      `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta http-equiv="refresh" content="15"><title>Vincular WhatsApp Bot</title></head><body style="font-family:sans-serif;display:grid;place-items:center;min-height:100vh;background:#f5f5f0;margin:0"><div style="background:#fff;padding:24px 28px;border-radius:16px;box-shadow:0 12px 32px rgba(0,0,0,.1);text-align:center"><h2 style="margin:0 0 8px">Escanea con WhatsApp</h2><p style="margin:0 0 16px;color:#555;font-size:14px">Dispositivos vinculados → Vincular un dispositivo</p>${svg}<p style="margin:12px 0 0;color:#777;font-size:12px">Se actualiza automáticamente cada 15s</p></div></body></html>`
    );
  });

  app.listen(PORT, () => {
    logger.info(`Servidor HTTP escuchando en el puerto ${PORT}`);
  });
}

startHttpServer();
startWhatsAppBot().catch((err) => {
  logger.fatal({ err }, 'Error fatal al iniciar el bot de WhatsApp');
  process.exit(1);
});

import 'dotenv/config';
import express from 'express';
import pino from 'pino';
import QRCode from 'qrcode';
import qrcode from 'qrcode-terminal';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';

const PORT = Number(process.env.PORT) || 3000;
const SESSION_DIR = process.env.SESSION_DIR || 'auth_info_baileys';
const LOG_LEVEL = process.env.LOG_LEVEL || 'info';
const GROQ_API_KEY = process.env.GROQ_API_KEY?.trim() || '';
const GROQ_TRANSCRIPTION_API_KEY =
  process.env.GROQ_TRANSCRIPTION_API_KEY?.trim() || GROQ_API_KEY;
const GROQ_MODEL = process.env.GROQ_MODEL?.trim() || 'openai/gpt-oss-20b';
const GROQ_WHISPER_MODEL =
  process.env.GROQ_WHISPER_MODEL?.trim() || 'whisper-large-v3-turbo';
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_TRANSCRIPTION_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const SUPABASE_URL = process.env.SUPABASE_URL?.trim() || '';
const SUPABASE_KEY = process.env.SUPABASE_KEY?.trim() || '';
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
const pendingAudioByJid = new Map();
let globalReplyTimestamps = [];

const logger = pino({ level: LOG_LEVEL });
const baileysLogger = logger.child({ module: 'baileys' }, { level: 'warn' });

const BASE_SYSTEM_PROMPT = `Eres el Bot de WhatsApp oficial de AssemblAI (HAI). Respondes en español de forma amable, clara y natural.

NORMAS ESTRICTAS ANTI-BAN DE WHATSAPP:
1. Responde SOLO a lo que la persona te escribe; nunca envíes spam, promociones, cadenas ni enlaces sospechosos.
2. Mantén tus respuestas breves y fáciles de leer en celular (máximo 4 a 6 líneas o viñetas puntuales).
3. Nunca pidas contraseñas, códigos OTP ni datos bancarios.
4. No uses asteriscos dobles (**texto**); usa texto limpio o un solo asterisco (*texto*) si necesitas resaltar algo.
5. Usa únicamente los datos reales registrados abajo; si algo no figura, dilo con honestidad sin inventar cifras.

OBRAS DE EJEMPLO DEL PROTOTIPO:
1) "Casa Patio" (casa pequeña de 1 planta · Cuenca, Ecuador · 240 m² · Cuadrilla 8 · Presupuesto $48,600 USD):
   - Actividades: Cimentación y estructura 100/240 m² (42%), Mampostería 38/185 m² (21%), Instalaciones y acabados 0/240 m² (0%).
   - Materiales: Cemento 126/180 sacos ($8.50), Bloque 1470/2200 unid. ($0.72), Acero corrugado 510/680 kg ($1.28), Arena 12/18 m³ ($22), Tubería PVC 90/90 m ($3.40).
   - Último parte (2026-11-27): Mampostería 38 m² ($96) — Muros del ala norte; falta recibir bloque para el patio.
2) "Casa en la playa" (Salinas, Ecuador · 140 m² · Cuadrilla 7 · Presupuesto $62,500 USD):
   - Actividades: Excavación y cimentación 12/38 m³ (32%), Estructura de hormigón 36/140 m² (26%), Mampostería exterior 0/210 m², Instalaciones y acabados 0/140 m².
   - Materiales: Hormigón premezclado 34/42 m³ ($112), Cemento 201/240 sacos ($8.80), Acero 780/950 kg ($1.35), Arena lavada 21/25 m³ ($24).
3) "Casa de 2 pisos" (Quito, Ecuador · 260 m² · Cuadrilla 10 · Presupuesto $98,500 USD):
   - Actividades: Cimentación 58/58 m³ (100%), Columnas y losas 86/260 m² (33%), Mampostería por pisos 112/440 m² (25%), Instalaciones 0/260 m², Acabados 0/260 m².
4) "Edificio pequeño" (4 niveles · Loja, Ecuador · 680 m² · Cuadrilla 14 · Presupuesto $286,000 USD):
   - Actividades: Excavación 180/180 m³ (100%), Cimentación 48/92 m³ (52%), Estructura por niveles 90/680 m² (13%), Mampostería 0/1250 m², Instalaciones 0/680 m².

Si el usuario saluda ("hola", "buenas"), preséntate como asistente de AssemblAI y pregúntale qué obra de ejemplo o nueva desea consultar.`;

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

function unwrapMessageContent(rawContent) {
  let content = rawContent;
  while (content) {
    if (content.ephemeralMessage?.message) {
      content = content.ephemeralMessage.message;
    } else if (content.viewOnceMessage?.message) {
      content = content.viewOnceMessage.message;
    } else if (content.viewOnceMessageV2?.message) {
      content = content.viewOnceMessageV2.message;
    } else {
      break;
    }
  }
  return content || null;
}

function extractMessageText(msg) {
  const content = unwrapMessageContent(msg.message);
  if (!content) return '';

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.buttonsResponseMessage?.selectedDisplayText ||
    content.listResponseMessage?.title ||
    ''
  ).trim();
}

/**
 * Descarga un mensaje de audio de WhatsApp y lo transcribe con Groq Whisper.
 */
async function transcribeAudioMessage(sock, msg, audioMsg) {
  const audioBuffer = await downloadMediaMessage(
    msg,
    'buffer',
    {},
    { logger: baileysLogger, reuploadRequest: sock.updateMediaMessage }
  );

  const mime = audioMsg?.mimetype || 'audio/ogg';
  const ext = mime.includes('mp4') || mime.includes('m4a') ? 'm4a' : 'ogg';
  const form = new FormData();
  form.append('file', new Blob([audioBuffer], { type: mime }), `audio.${ext}`);
  form.append('model', GROQ_WHISPER_MODEL);
  form.append('language', 'es');

  const response = await fetch(GROQ_TRANSCRIPTION_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${GROQ_TRANSCRIPTION_API_KEY}` },
    body: form,
    signal: AbortSignal.timeout(25000),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Groq Whisper HTTP ${response.status}: ${errText.slice(0, 200)}`);
  }

  const data = await response.json();
  return (data?.text || '').trim();
}

/**
 * Consulta obras nuevas guardadas en Supabase para incluirlas en el contexto del bot.
 */
async function fetchSupabaseProjectsContext() {
  if (!SUPABASE_URL || !SUPABASE_KEY) return '';
  try {
    const url =
      `${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/projects` +
      `?select=name,type,location,area,area_unit,budget,currency,is_sample,project_activities(name,qty,unit,done),project_materials(name,qty,unit,stock)` +
      `&is_sample=eq.false&order=created_at.desc&limit=5`;
    const res = await fetch(url, {
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
      },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return '';
    const rows = await res.json();
    if (!Array.isArray(rows) || !rows.length) return '';

    const summary = rows
      .map((p) => {
        const acts = (p.project_activities || [])
          .slice(0, 4)
          .map((a) => `${a.name} ${a.done || 0}/${a.qty} ${a.unit || ''}`)
          .join(', ');
        const mats = (p.project_materials || [])
          .slice(0, 4)
          .map((m) => `${m.name} ${m.stock || 0}/${m.qty} ${m.unit || ''}`)
          .join(', ');
        return `- "${p.name}" (${p.type || 'Obra'} · ${p.location || 'Sin ubicación'} · ${p.area || 0} ${p.area_unit || 'm²'} · Presupuesto $${p.budget || 0} ${p.currency || 'USD'})\n  Actividades: ${acts || 'Sin actividades'}\n  Materiales: ${mats || 'Sin materiales'}`;
      })
      .join('\n');

    return `\n\nOBRAS NUEVAS REGISTRADAS EN SUPABASE:\n${summary}`;
  } catch (err) {
    logger.warn({ err }, 'No se pudo consultar Supabase para contexto');
    return '';
  }
}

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

async function askGroq(remoteJid, userText) {
  const history = chatHistoryByJid.get(remoteJid) || [];
  const nextHistory = [...history, { role: 'user', content: userText }].slice(-8);
  const dynamicProjects = await fetchSupabaseProjectsContext();
  const fullSystemPrompt = BASE_SYSTEM_PROMPT + dynamicProjects;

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
      messages: [{ role: 'system', content: fullSystemPrompt }, ...nextHistory],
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
    return '👋 ¡Hola! Soy el asistente de AssemblAI. Tengo cargadas las obras de ejemplo (Casa Patio, Casa en la playa, Casa de 2 pisos y Edificio pequeño). ¿Cuál deseas revisar?';
  }
  if (/material|stock|cemento|bloque|acero|arena|pvc/.test(low)) {
    return '🧱 Stock en Casa Patio (ejemplo):\n• Cemento: 126/180 sacos\n• Bloque: 1,470/2,200 unid.\n• Acero: 510/680 kg\n• Arena: 12/18 m³';
  }
  return '📊 Casa Patio (Cuenca, 240 m²):\n• Cimentación y estructura: 100/240 m² (42%)\n• Mampostería: 38/185 m² (21%)\n• Instalaciones y acabados: 0/240 m²';
}

async function processUserQuery(sock, msg, remoteJid, text) {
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

async function handleIncomingMessage(sock, msg) {
  const remoteJid = msg.key.remoteJid;
  if (!remoteJid) return;

  const content = unwrapMessageContent(msg.message);
  const audioMsg = content?.audioMessage;

  // 1. Si llega un audio / nota de voz, transcribir con Groq Whisper y pedir confirmación
  if (audioMsg) {
    if (!GROQ_TRANSCRIPTION_API_KEY) {
      await sendSafeReply(
        sock,
        remoteJid,
        '⚠️ No hay clave de transcripción de audio configurada todavía. Por favor escribe tu mensaje.',
        msg
      );
      return;
    }
    try {
      const transcript = await transcribeAudioMessage(sock, msg, audioMsg);
      if (!transcript) {
        await sendSafeReply(
          sock,
          remoteJid,
          '🎙️ No pude entender el audio con claridad. ¿Puedes escribirlo o enviarlo de nuevo?',
          msg
        );
        return;
      }
      pendingAudioByJid.set(remoteJid, transcript);
      await sendSafeReply(
        sock,
        remoteJid,
        `🎙️ Escuché esto:\n"${transcript}"\n\n¿Quisiste decir esto?\n1️⃣ *Sí* — Responder con esto\n2️⃣ *No* — Editar escribiendo`,
        msg
      );
    } catch (err) {
      logger.error({ err, from: remoteJid }, 'Error transcribiendo audio');
      await sendSafeReply(
        sock,
        remoteJid,
        '⚠️ No pude transcribir ese audio en este momento. Puedes escribir tu consulta directamente.',
        msg
      );
    }
    return;
  }

  const text = extractMessageText(msg);
  if (!text) return;

  logger.info({ from: remoteJid, text }, 'Mensaje entrante recibido');

  // 2. Verificar si hay una transcripción pendiente de confirmar (Sí / No)
  const pendingTranscript = pendingAudioByJid.get(remoteJid);
  if (pendingTranscript) {
    const norm = text.toLowerCase().trim();
    if (/^(1|si|sí|yes|ok|correcto|confirmo|confirmar)\b/.test(norm)) {
      pendingAudioByJid.delete(remoteJid);
      await processUserQuery(sock, msg, remoteJid, pendingTranscript);
      return;
    }
    if (/^(2|no|nel|incorrecto|editar|corregir)\b/.test(norm)) {
      pendingAudioByJid.delete(remoteJid);
      await sendSafeReply(
        sock,
        remoteJid,
        '✏️ Si no quisiste decir esto, puedes editarlo escribiendo tu mensaje.',
        msg
      );
      return;
    }
    // Si escribió directamente un texto nuevo, lo toma como su mensaje editado
    pendingAudioByJid.delete(remoteJid);
  }

  await processUserQuery(sock, msg, remoteJid, text);
}

const WA_WEB_VERSION_FALLBACK = [2, 3000, 1056616254];

async function getLatestWaVersion() {
  try {
    const waWeb = await fetchLatestWaWebVersion({});
    if (waWeb?.isLatest && Array.isArray(waWeb?.version) && waWeb.version.length === 3) {
      return waWeb.version;
    }
    logger.warn({ waWeb }, 'fetchLatestWaWebVersion no devolvió isLatest=true; usando fallback');
  } catch (error) {
    logger.warn({ error: error.message }, 'fetchLatestWaWebVersion falló; usando fallback');
  }
  return WA_WEB_VERSION_FALLBACK;
}

async function startWhatsAppBot() {
  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
  const version = await getLatestWaVersion();
  logger.info({ version }, 'Iniciando socket de WhatsApp');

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

      try {
        await handleIncomingMessage(sock, msg);
      } catch (err) {
        logger.error(
          { err, from: msg.key.remoteJid },
          'Error procesando mensaje entrante'
        );
      }
    }
  });
}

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

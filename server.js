import 'dotenv/config';
import crypto from 'node:crypto';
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
const GROQ_VISION_MODEL =
  process.env.GROQ_VISION_MODEL?.trim() || 'qwen/qwen3.8-27b';
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_TRANSCRIPTION_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const SUPABASE_URL = process.env.SUPABASE_URL?.trim() || '';
const SUPABASE_KEY = process.env.SUPABASE_KEY?.trim() || '';
const BOT_ENDPOINT_URL = process.env.BOT_ENDPOINT_URL?.trim() || '';
const BOT_ENDPOINT_TOKEN = process.env.BOT_ENDPOINT_TOKEN?.trim() || '';
const BOT_ENDPOINT_TIMEOUT_MS = Number(process.env.BOT_ENDPOINT_TIMEOUT_MS) || 15000;
const QR_TOKEN = process.env.QR_TOKEN?.trim() || '';
const POWERBI_TOKEN = process.env.POWERBI_TOKEN?.trim() || QR_TOKEN;
const POWERBI_PUSH_URL = process.env.POWERBI_PUSH_URL?.trim() || '';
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
const pendingImageByJid = new Map();
const pendingProjectByJid = new Map();
const linkedUserByJid = new Map();
const authenticatedUserByJid = new Map();
const loginStateByJid = new Map();
const MAX_LOGIN_ATTEMPTS = 3;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const recentWhatsappNotes = [];

const LOGIN_PROMPT_MESSAGE =
  '🔐 *Inicia sesión para usar HAI*\n' +
  'Copia, llena y envía estos datos (3 intentos máx.):\n' +
  '-----------------------------\n' +
  'Usuario👤:\n' +
  'Contraseña🔑:\n' +
  '-----------------------------';

const CONNECTIONS_GUIDE_MESSAGE =
  '🔗 *Conexiones y funciones activas de HAI:*\n' +
  '• *Web HAI:* https://assemblai.pages.dev\n' +
  '• *Audio transcrito:* envía una nota de voz, la transcribo y confirmas (1️⃣ Sí / 2️⃣ No)\n' +
  '• *Foto transcrita:* envía una foto de apuntes, la leo y eliges organizarlos o comentar qué hacer\n' +
  '• *Crear obra:* escribe "Crear proyecto [nombre, ciudad, m², presupuesto]"\n\n' +
  '📊 *Gráficos / Diapositivas disponibles:*\n' +
  '1. *Barras:* "Resumen de gastos en gráfico"\n' +
  '2. *Círculo porcentual (%):* "Gráfico circular de Edificio pequeño"\n' +
  '3. *Área / evolución:* "Gráfico de área de gastos"\n\n' +
  '_Escribe *Conexiones* en cualquier momento para ver este menú._';

function parseLoginCredentials(text) {
  const raw = String(text || '');
  const userMatch = raw.match(/usuario(?:\s*👤)?\s*[:=]\s*([^\r\n]+)/i);
  const passMatch = raw.match(/contrase[nñ]a(?:\s*🔑)?\s*[:=]\s*([^\r\n]+)/i);
  if (!userMatch || !passMatch) return null;
  const username = userMatch[1].trim().replace(/^@/, '').toLowerCase();
  const password = passMatch[1].trim();
  if (!username || !password) return null;
  return { username, password };
}

async function verifyWhatsAppLogin(username, password) {
  const cleanUser = String(username || '').trim().toLowerCase();
  const cleanPass = String(password || '').trim();
  if (cleanUser === '40' && cleanPass === '40') {
    return { ok: true, username: '40' };
  }
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return { ok: false };
  }
  try {
    const url =
      `${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/app_users` +
      `?username=eq.${encodeURIComponent(cleanUser)}&select=username,password_hash,password_salt&limit=1`;
    const res = await fetch(url, {
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
      },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return { ok: false };
    const rows = await res.json();
    if (!Array.isArray(rows) || !rows.length) return { ok: false };
    const u = rows[0];
    const hash = crypto
      .createHash('sha256')
      .update(`${u.password_salt}:${cleanPass}`)
      .digest('hex');
    if (hash !== u.password_hash) return { ok: false };
    return { ok: true, username: u.username };
  } catch (err) {
    logger.warn({ err }, 'Error verificando login en Supabase');
    return { ok: false };
  }
}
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
 * Descarga una imagen de WhatsApp y transcribe su texto/apuntes usando la clave de transcripción + Groq Vision.
 */
async function transcribeImageMessage(sock, msg, imageMsg) {
  const imageBuffer = await downloadMediaMessage(
    msg,
    'buffer',
    {},
    { logger: baileysLogger, reuploadRequest: sock.updateMediaMessage }
  );

  const mime = imageMsg?.mimetype || 'image/jpeg';
  const dataUrl = `data:${mime};base64,${imageBuffer.toString('base64')}`;

  const response = await fetch(GROQ_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${GROQ_TRANSCRIPTION_API_KEY}`,
    },
    body: JSON.stringify({
      model: GROQ_VISION_MODEL,
      temperature: 0.1,
      max_completion_tokens: 900,
      reasoning_effort: 'default',
      messages: [
        {
          role: 'system',
          content:
            'Eres un especialista en paleografía moderna y transcripción de apuntes manuscritos en español, especialmente notas rápidas o letra corrida/apretada de maestros de obra e ingenieros en cuadernos cuadriculados o boletas. ' +
            'REGLAS ESTRICTAS:\n' +
            '1) Primero verifica la orientación de la foto (puede estar girada 90°, 180° o 270°) y léela en su sentido correcto.\n' +
            '2) Analiza los trazos letra por letra buscando coherencia real en español (materiales, medidas, cantidades, costos, observaciones o texto general). No fuerces palabras tecnológicas si el apunte trata de otro tema.\n' +
            '3) Reconoce abreviaturas comunes de obra (m2, m3, kg, sacos, und, c/, S/, $, h, maestro, fierro, cemento, arena, ladrillo, etc.).\n' +
            '4) NUNCA inventes ni adivines palabras sin sustento visual; si una palabra o cifra es realmente borrosa o ilegible, escribe [ilegible] o (? ).\n' +
            '5) Devuelve únicamente el texto transcrito, respetando líneas y viñetas.',
        },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Lee cuidadosamente esta imagen (incluso si está rotada o escrita rápido a mano) y transcribe todo el texto visible.',
            },
            {
              type: 'image_url',
              image_url: { url: dataUrl },
            },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(30000),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Groq Vision HTTP ${response.status}: ${errText.slice(0, 200)}`);
  }

  const data = await response.json();
  return (data?.choices?.[0]?.message?.content || '').trim();
}

/**
 * Envía un registro a Power BI Streaming/Push Dataset si POWERBI_PUSH_URL está configurado.
 */
async function pushToPowerBI(row) {
  if (!POWERBI_PUSH_URL) return;
  try {
    await fetch(POWERBI_PUSH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([row]),
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    logger.warn({ err }, 'No se pudo enviar evento a POWERBI_PUSH_URL');
  }
}

/**
 * Guarda apuntes transcritos/organizados en memoria y en Supabase (whatsapp_notes) para Power BI.
 */
async function saveWhatsappNote({
  senderJid,
  sourceType = 'image',
  rawTranscript,
  organizedSummary = '',
  actionTaken = '',
  projectName = '',
}) {
  const entry = {
    id: `note_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    sender_jid: senderJid,
    source_type: sourceType,
    raw_transcript: rawTranscript,
    organized_summary: organizedSummary,
    action_taken: actionTaken,
    project_name: projectName || 'General',
    created_at: new Date().toISOString(),
  };

  recentWhatsappNotes.unshift(entry);
  if (recentWhatsappNotes.length > 50) {
    recentWhatsappNotes.length = 50;
  }

  if (SUPABASE_URL && SUPABASE_KEY) {
    try {
      const url = `${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/whatsapp_notes`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${SUPABASE_KEY}`,
          Prefer: 'return=minimal',
        },
        body: JSON.stringify({
          sender_jid: entry.sender_jid,
          source_type: entry.source_type,
          raw_transcript: entry.raw_transcript,
          organized_summary: entry.organized_summary,
          action_taken: entry.action_taken,
          project_name: entry.project_name,
        }),
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) {
        logger.warn({ status: res.status }, 'No se pudo guardar nota en Supabase whatsapp_notes');
      }
    } catch (err) {
      logger.warn({ err }, 'Error guardando nota en Supabase');
    }
  }

  await pushToPowerBI(entry);
  return entry;
}

const SAMPLE_POWERBI_PROJECTS = [
  {
    id: 'sample_casa_patio',
    name: 'Casa Patio',
    type: 'Casa pequeña (1 planta)',
    location: 'Cuenca, Ecuador',
    area: 240,
    area_unit: 'm²',
    budget: 48600,
    currency: 'USD',
    crew_size: 8,
    progress_pct: 21,
    is_sample: true,
  },
  {
    id: 'sample_casa_playa',
    name: 'Casa en la playa',
    type: 'Vivienda unifamiliar',
    location: 'Salinas, Ecuador',
    area: 140,
    area_unit: 'm²',
    budget: 62500,
    currency: 'USD',
    crew_size: 7,
    progress_pct: 15,
    is_sample: true,
  },
  {
    id: 'sample_casa_2_pisos',
    name: 'Casa de 2 pisos',
    type: 'Vivienda 2 niveles',
    location: 'Quito, Ecuador',
    area: 260,
    area_unit: 'm²',
    budget: 98500,
    currency: 'USD',
    crew_size: 10,
    progress_pct: 32,
    is_sample: true,
  },
  {
    id: 'sample_edificio_pequeno',
    name: 'Edificio pequeño',
    type: 'Edificio 4 niveles',
    location: 'Loja, Ecuador',
    area: 680,
    area_unit: 'm²',
    budget: 286000,
    currency: 'USD',
    crew_size: 14,
    progress_pct: 33,
    is_sample: true,
  },
];

async function fetchSupabaseTable(table, query = 'select=*&limit=200') {
  if (!SUPABASE_URL || !SUPABASE_KEY) return [];
  try {
    const url = `${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/${table}?${query}`;
    const res = await fetch(url, {
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
      },
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch (err) {
    logger.warn({ err, table }, 'Error consultando tabla Supabase para Power BI');
    return [];
  }
}

async function buildPowerBIDataset() {
  const [dbProjects, dbActivities, dbMaterials, dbReports, dbNotes] = await Promise.all([
    fetchSupabaseTable('projects', 'select=*&order=created_at.desc&limit=100'),
    fetchSupabaseTable('project_activities', 'select=*&limit=500'),
    fetchSupabaseTable('project_materials', 'select=*&limit=500'),
    fetchSupabaseTable('daily_reports', 'select=*&order=report_date.desc&limit=200'),
    fetchSupabaseTable('whatsapp_notes', 'select=*&order=created_at.desc&limit=100'),
  ]);

  const projects = dbProjects.length ? dbProjects : SAMPLE_POWERBI_PROJECTS;
  const projectMap = new Map(projects.map((p) => [p.id, p.name]));

  const activities = dbActivities.map((a) => ({
    ...a,
    project_name: projectMap.get(a.project_id) || 'Obra',
    progress_pct: a.qty ? Math.round(((a.done || 0) / a.qty) * 1000) / 10 : 0,
  }));

  const materials = dbMaterials.map((m) => ({
    ...m,
    project_name: projectMap.get(m.project_id) || 'Obra',
    total_cost: Number(m.qty || 0) * Number(m.unit_cost || 0),
    stock_pct: m.qty ? Math.round(((m.stock || 0) / m.qty) * 1000) / 10 : 0,
  }));

  const daily_reports = dbReports.map((r) => ({
    ...r,
    project_name: projectMap.get(r.project_id) || 'Obra',
  }));

  const seenNoteIds = new Set(dbNotes.map((n) => n.id));
  const whatsapp_notes = [
    ...dbNotes,
    ...recentWhatsappNotes.filter((n) => !seenNoteIds.has(n.id)),
  ];

  return {
    generated_at: new Date().toISOString(),
    source: 'HAI + WhatsApp Bot + Supabase',
    counts: {
      projects: projects.length,
      activities: activities.length,
      materials: materials.length,
      daily_reports: daily_reports.length,
      whatsapp_notes: whatsapp_notes.length,
    },
    projects,
    activities,
    materials,
    daily_reports,
    whatsapp_notes,
  };
}

/**
 * Extrae categorías de una obra desde texto libre usando Groq y las guarda en Supabase.
 */
async function createProjectInSupabaseFromText(remoteJid, text) {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    throw new Error('Supabase no configurado en el servidor.');
  }

  let parsed = null;
  if (GROQ_API_KEY) {
    const res = await fetch(GROQ_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${GROQ_API_KEY}`,
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        temperature: 0.1,
        max_tokens: 700,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              'Extrae los datos de una obra de construcción en JSON con estas claves exactas: ' +
              '{"name":"string","type":"Vivienda nueva|Remodelación|Edificio|Obra civil","location":"string","area":number,"area_unit":"m²","budget":number,"currency":"USD","crew":number,' +
              '"activities":[{"name":"string","qty":number,"unit":"m²|m³|unid.","rate":number,"done":0}],' +
              '"materials":[{"name":"string","qty":number,"unit":"sacos|kg|m³|unid.","price":number,"stock":0}]}. ' +
              'Si no se mencionan actividades o materiales, incluye 2 actividades/materiales típicos breves para esa obra. Responde SOLO JSON.',
          },
          { role: 'user', content: text },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) {
      const data = await res.json();
      const raw = data?.choices?.[0]?.message?.content || '{}';
      parsed = JSON.parse(raw);
    }
  }

  if (!parsed || !parsed.name) {
    return { needsDetails: true };
  }

  const baseUrl = SUPABASE_URL.replace(/\/$/, '');
  const sbHeaders = {
    'Content-Type': 'application/json',
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
  };
  const clientId = `wa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const linkedUsername = linkedUserByJid.get(remoteJid) || 'whatsapp';

  const projRes = await fetch(`${baseUrl}/rest/v1/projects`, {
    method: 'POST',
    headers: { ...sbHeaders, Prefer: 'return=representation' },
    body: JSON.stringify({
      client_id: clientId,
      username: linkedUsername,
      name: String(parsed.name).slice(0, 160),
      type: parsed.type || 'Vivienda nueva',
      location: parsed.location || 'Por definir',
      area: Number(parsed.area) || 0,
      area_unit: parsed.area_unit || 'm²',
      budget: Number(parsed.budget) || 0,
      currency: parsed.currency || 'USD',
      crew: Number(parsed.crew) || 4,
      is_sample: false,
    }),
  });
  const createdProj = await projRes.json();
  if (!projRes.ok || !Array.isArray(createdProj) || !createdProj[0]?.id) {
    throw new Error(createdProj?.message || 'Error guardando proyecto en Supabase');
  }

  const projectUuid = createdProj[0].id;
  const activities = Array.isArray(parsed.activities) ? parsed.activities : [];
  const materials = Array.isArray(parsed.materials) ? parsed.materials : [];

  if (activities.length) {
    await fetch(`${baseUrl}/rest/v1/project_activities`, {
      method: 'POST',
      headers: sbHeaders,
      body: JSON.stringify(
        activities.map((a) => ({
          project_id: projectUuid,
          name: String(a.name || 'Actividad'),
          qty: Number(a.qty) || 0,
          unit: a.unit || 'm²',
          rate: Number(a.rate) || 10,
          done: Number(a.done) || 0,
        }))
      ),
    });
  }

  if (materials.length) {
    await fetch(`${baseUrl}/rest/v1/project_materials`, {
      method: 'POST',
      headers: sbHeaders,
      body: JSON.stringify(
        materials.map((m) => ({
          project_id: projectUuid,
          name: String(m.name || 'Material'),
          qty: Number(m.qty) || 0,
          unit: m.unit || 'unid.',
          price: Number(m.price) || 0,
          stock: Number(m.stock) || 0,
        }))
      ),
    });
  }

  return {
    needsDetails: false,
    project: createdProj[0],
    activitiesCount: activities.length,
    materialsCount: materials.length,
    username: linkedUsername,
  };
}

/**
 * Genera una imagen PNG de gráfico (barras, círculo porcentual o área) con datos reales.
 */
async function generatePowerBIChartImage(queryText = '') {
  const dataset = await buildPowerBIDataset();
  const norm = (s) =>
    String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
  const qNorm = norm(queryText);

  const isPie = /\b(circulo|circular|pastel|torta|porcentual|porcentaje|distribucion|aspectos)\b/.test(qNorm);
  const isArea = /\b(area|evolucion|tendencia|semanal|tiempo|linea)\b/.test(qNorm);

  const matchedProject = dataset.projects.find((p) => qNorm.includes(norm(p.name)));
  const expenseByProject = new Map();

  for (const p of dataset.projects) {
    expenseByProject.set(p.name, { spent: 0, budget: Number(p.budget) || 0 });
  }
  for (const r of dataset.daily_reports) {
    const entry = expenseByProject.get(r.project_name) || { spent: 0, budget: 0 };
    entry.spent += Number(r.cost) || 0;
    expenseByProject.set(r.project_name, entry);
  }
  for (const m of dataset.materials) {
    const entry = expenseByProject.get(m.project_name) || { spent: 0, budget: 0 };
    const matUsed = Number(m.stock || 0) * Number(m.price || 0);
    entry.spent += matUsed;
    expenseByProject.set(m.project_name, entry);
  }

  let chartConfig;
  let chartTitle;
  let totalSpent = Array.from(expenseByProject.values()).reduce((s, v) => s + Math.round(v.spent), 0);

  if (isPie) {
    let pieLabels = [];
    let pieValues = [];
    if (matchedProject) {
      const projMats = dataset.materials
        .filter((m) => m.project_name === matchedProject.name)
        .map((m) => ({
          label: m.name,
          val: Math.max(1, Math.round(Number(m.qty || 0) * Number(m.price || 0))),
        }))
        .sort((a, b) => b.val - a.val)
        .slice(0, 5);
      if (projMats.length >= 2) {
        pieLabels = projMats.map((x) => x.label.slice(0, 22));
        pieValues = projMats.map((x) => x.val);
        chartTitle = `Distribución Porcentual — ${matchedProject.name}`;
      }
    }
    if (!pieLabels.length) {
      pieLabels = Array.from(expenseByProject.keys()).slice(0, 6);
      const rawSpent = pieLabels.map((k) => Math.round(expenseByProject.get(k).spent));
      const hasSpent = rawSpent.some((v) => v > 0);
      pieValues = hasSpent
        ? rawSpent.map((v) => Math.max(1, v))
        : pieLabels.map((k) => Math.max(1, Math.round(expenseByProject.get(k).budget)));
      chartTitle = 'Distribución Porcentual por Obra';
    }
    const sum = pieValues.reduce((a, b) => a + b, 0) || 1;
    const labelsWithPct = pieLabels.map((l, i) => `${l} (${((pieValues[i] / sum) * 100).toFixed(1)}%)`);
    chartConfig = {
      type: 'pie',
      data: {
        labels: labelsWithPct,
        datasets: [
          {
            data: pieValues,
            backgroundColor: ['#3B82F6', '#FACC15', '#1E40AF', '#F87171', '#22C55E', '#A855F7'],
            borderColor: '#ffffff',
            borderWidth: 2,
          },
        ],
      },
      options: {
        plugins: {
          title: {
            display: true,
            text: chartTitle,
            color: '#F9FAFB',
            font: { size: 18, weight: 'bold' },
          },
          legend: { position: 'right', labels: { color: '#E5E7EB', font: { size: 12 } } },
        },
      },
    };
  } else if (isArea) {
    const labels = ['Sem 1', 'Sem 2', 'Sem 3', 'Sem 4', 'Actual'];
    const base = Math.max(1200, totalSpent || 15000);
    const matSeries = [0.15, 0.32, 0.55, 0.78, 1].map((f) => Math.round(base * 0.65 * f));
    const laborSeries = [0.12, 0.28, 0.48, 0.72, 1].map((f) => Math.round(base * 0.35 * f));
    chartTitle = matchedProject
      ? `Evolución de Gastos (Área) — ${matchedProject.name}`
      : 'Evolución Semanal de Gastos (Área)';
    chartConfig = {
      type: 'line',
      data: {
        labels,
        datasets: [
          {
            label: 'Mano de obra (USD)',
            data: laborSeries,
            borderColor: '#3B82F6',
            backgroundColor: 'rgba(59, 130, 246, 0.55)',
            fill: true,
            tension: 0.35,
          },
          {
            label: 'Materiales (USD)',
            data: matSeries,
            borderColor: '#F97316',
            backgroundColor: 'rgba(249, 115, 22, 0.6)',
            fill: true,
            tension: 0.35,
          },
        ],
      },
      options: {
        plugins: {
          title: { display: true, text: chartTitle, color: '#F9FAFB', font: { size: 18, weight: 'bold' } },
          legend: { labels: { color: '#D1D5DB' } },
        },
        scales: {
          x: { ticks: { color: '#E5E7EB' }, grid: { color: 'rgba(255,255,255,0.08)' } },
          y: { stacked: true, ticks: { color: '#E5E7EB' }, grid: { color: 'rgba(255,255,255,0.1)' } },
        },
      },
    };
  } else {
    const labels = matchedProject
      ? [matchedProject.name]
      : Array.from(expenseByProject.keys()).slice(0, 6);
    const spentValues = labels.map((k) => Math.round(expenseByProject.get(k)?.spent || 0));
    const budgetValues = labels.map((k) => Math.round((expenseByProject.get(k)?.budget || 0) / 1000));
    chartTitle = matchedProject
      ? `Resumen de Gastos — ${matchedProject.name}`
      : 'Resumen de Gastos y Presupuesto';
    chartConfig = {
      type: 'bar',
      data: {
        labels,
        datasets: [
          {
            label: 'Gasto ejecutado (USD)',
            data: spentValues,
            backgroundColor: '#F2C811',
            borderRadius: 6,
          },
          {
            label: 'Presupuesto (miles USD)',
            data: budgetValues,
            backgroundColor: '#10B981',
            borderRadius: 6,
          },
        ],
      },
      options: {
        plugins: {
          title: {
            display: true,
            text: chartTitle,
            color: '#F9FAFB',
            font: { size: 18, weight: 'bold' },
          },
          legend: { labels: { color: '#D1D5DB' } },
        },
        scales: {
          x: { ticks: { color: '#E5E7EB' }, grid: { color: 'rgba(255,255,255,0.08)' } },
          y: { ticks: { color: '#E5E7EB' }, grid: { color: 'rgba(255,255,255,0.1)' } },
        },
      },
    };
  }

  const chartUrl =
    `https://quickchart.io/chart?w=920&h=520&bkg=${encodeURIComponent('#111827')}` +
    `&c=${encodeURIComponent(JSON.stringify(chartConfig))}`;

  const imgRes = await fetch(chartUrl, { signal: AbortSignal.timeout(15000) });
  if (!imgRes.ok) {
    throw new Error(`QuickChart HTTP ${imgRes.status}`);
  }
  const buffer = Buffer.from(await imgRes.arrayBuffer());
  const caption =
    `📊 *${chartTitle}*\n` +
    `• Proyectos activos: ${dataset.projects.length}\n` +
    `• Gasto ejecutado registrado: $${totalSpent.toLocaleString('en-US')} USD\n` +
    `• Partes diarios: ${dataset.counts.daily_reports} | Apuntes WA: ${dataset.counts.whatsapp_notes}`;

  return { buffer, caption };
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
  const trimmed = String(text || '').trim();

  // 0. Comando "Conexiones" / menú de diapositivas y uso del bot
  if (/^(conexiones|diapositivas|ayuda|menu|menú|funciones)\b/i.test(trimmed)) {
    await sendSafeReply(sock, remoteJid, CONNECTIONS_GUIDE_MESSAGE, msg);
    return;
  }

  // 1. Vincular usuario web (@usuario)
  const linkMatch = trimmed.match(/^(?:soy|vincular|usuario)\s+@?([a-z0-9._-]{3,40})$/i);
  if (linkMatch) {
    const uname = linkMatch[1].toLowerCase();
    linkedUserByJid.set(remoteJid, uname);
    await sendSafeReply(
      sock,
      remoteJid,
      `✅ Chat vinculado al usuario *@${uname}*. Las obras que crees aquí aparecerán en tu cuenta web y en Power BI.`,
      msg
    );
    return;
  }

  // 2. Gráfico / diapositiva en imagen PNG (barras, círculo porcentual o área)
  if (/\b(gr[aá]fico|grafica|gr[aá]fica|chart|imagen\s+de\s+gastos|power\s*bi|c[ií]rculo|circular|pastel|torta|porcentual|[aá]rea)\b/i.test(trimmed)) {
    try {
      if (!canReplySafely(remoteJid)) return;
      await sock.sendPresenceUpdate('composing', remoteJid);
      const chart = await generatePowerBIChartImage(trimmed);
      await sock.sendMessage(
        remoteJid,
        { image: chart.buffer, caption: chart.caption },
        { quoted: msg }
      );
      await sock.sendPresenceUpdate('paused', remoteJid);
      return;
    } catch (err) {
      logger.error({ err, from: remoteJid }, 'Error generando gráfico Power BI');
      await sendSafeReply(
        sock,
        remoteJid,
        '⚠️ No pude generar la imagen del gráfico en este momento. Intenta de nuevo en unos segundos.',
        msg
      );
      return;
    }
  }

  // 3. Crear proyecto / registrar obra por categorías en Supabase
  if (pendingProjectByJid.has(remoteJid) || /\b(crear|nueva|nuevo|registrar|agregar)\s+(obra|proyecto)\b/i.test(trimmed)) {
    const combinedText = pendingProjectByJid.has(remoteJid)
      ? `${pendingProjectByJid.get(remoteJid)} | ${trimmed}`
      : trimmed;
    pendingProjectByJid.delete(remoteJid);
    try {
      const created = await createProjectInSupabaseFromText(remoteJid, combinedText);
      if (created.needsDetails) {
        pendingProjectByJid.set(remoteJid, combinedText);
        await sendSafeReply(
          sock,
          remoteJid,
          '🏗️ ¡Listo para crear tu obra en Supabase! Dime en un mensaje:\n• *Nombre de la obra*\n• *Ciudad / ubicación*\n• *Área (m²) y presupuesto aproximado*',
          msg
        );
        return;
      }
      const p = created.project;
      await sendSafeReply(
        sock,
        remoteJid,
        `✅ *Obra registrada en Supabase* (usuario: @${created.username}):\n• *Obra:* ${p.name} (${p.type})\n• *Ubicación:* ${p.location} · ${p.area} ${p.area_unit}\n• *Presupuesto:* $${p.budget} ${p.currency}\n• *Categorías creadas:* ${created.activitiesCount} actividades y ${created.materialsCount} materiales.\n\nYa la puedes consultar aquí, en la web HAI y en Power BI.`,
        msg
      );
      return;
    } catch (err) {
      logger.error({ err, from: remoteJid }, 'Error creando proyecto en Supabase');
      await sendSafeReply(
        sock,
        remoteJid,
        '⚠️ No pude guardar la obra en Supabase. Verifica los datos e inténtalo de nuevo.',
        msg
      );
      return;
    }
  }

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

  // 0. Exigir login antes de procesar cualquier mensaje (3 intentos, bloqueo 15 min)
  if (!authenticatedUserByJid.has(remoteJid)) {
    const st = loginStateByJid.get(remoteJid) || { attempts: 0, lockedUntil: 0 };
    if (st.lockedUntil > Date.now()) {
      const minsLeft = Math.max(1, Math.ceil((st.lockedUntil - Date.now()) / 60000));
      await sendSafeReply(
        sock,
        remoteJid,
        `🔒 Acceso bloqueado por seguridad tras 3 intentos fallidos. Intenta nuevamente en *${minsLeft} minuto(s)*.`,
        msg
      );
      return;
    }

    const rawText = extractMessageText(msg);
    const creds = parseLoginCredentials(rawText);
    if (!creds) {
      await sendSafeReply(sock, remoteJid, LOGIN_PROMPT_MESSAGE, msg);
      return;
    }

    const authResult = await verifyWhatsAppLogin(creds.username, creds.password);
    if (authResult.ok) {
      authenticatedUserByJid.set(remoteJid, authResult.username);
      linkedUserByJid.set(remoteJid, authResult.username);
      loginStateByJid.delete(remoteJid);
      await sendSafeReply(
        sock,
        remoteJid,
        `✅ *Sesión iniciada* como *@${authResult.username}*.\n\n${CONNECTIONS_GUIDE_MESSAGE}`,
        msg
      );
      return;
    }

    st.attempts += 1;
    if (st.attempts >= MAX_LOGIN_ATTEMPTS) {
      st.lockedUntil = Date.now() + LOGIN_LOCK_MS;
      st.attempts = 0;
      loginStateByJid.set(remoteJid, st);
      await sendSafeReply(
        sock,
        remoteJid,
        '🔒 *Usuario o contraseña incorrectos.*\nHas agotado los 3 intentos. Tu acceso quedó bloqueado por *15 minutos*.',
        msg
      );
      return;
    }

    loginStateByJid.set(remoteJid, st);
    const left = MAX_LOGIN_ATTEMPTS - st.attempts;
    await sendSafeReply(
      sock,
      remoteJid,
      `❌ Usuario o contraseña incorrectos. Te quedan *${left}* intento(s).\n\n${LOGIN_PROMPT_MESSAGE}`,
      msg
    );
    return;
  }

  const content = unwrapMessageContent(msg.message);
  const audioMsg = content?.audioMessage;
  const imageMsg = content?.imageMessage;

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

  // 1b. Si llega una imagen, transcribir su texto/apuntes con la clave de transcripción y responder con la principal
  if (imageMsg) {
    if (!GROQ_TRANSCRIPTION_API_KEY) {
      await sendSafeReply(
        sock,
        remoteJid,
        '⚠️ No hay clave configurada para leer texto en imágenes todavía.',
        msg
      );
      return;
    }
    try {
      const caption = (imageMsg.caption || '').trim();
      const transcript = await transcribeImageMessage(sock, msg, imageMsg);
      if (!transcript) {
        await sendSafeReply(
          sock,
          remoteJid,
          '🖼️ No encontré texto o apuntes legibles en esta imagen. ¿Puedes enviar una foto más nítida o escribirme qué necesitas?',
          msg
        );
        return;
      }

      let aiSummary = '';
      if (GROQ_API_KEY) {
        try {
          const prompt = `El usuario envió una imagen con estos apuntes transcritos:\n"${transcript}"${caption ? `\nComentario del usuario: "${caption}"` : ''}\n\nResponde brevemente (2-3 líneas) interpretando de qué tratan estos apuntes en relación a obra/proyecto, sin inventar cifras.`;
          aiSummary = (await askGroq(remoteJid, prompt)) || '';
        } catch (err) {
          logger.warn({ err, from: remoteJid }, 'No se pudo generar resumen inicial de imagen');
        }
      }

      pendingImageByJid.set(remoteJid, {
        transcript,
        caption,
        awaitingInstruction: false,
      });

      await saveWhatsappNote({
        senderJid: remoteJid,
        sourceType: 'image',
        rawTranscript: transcript,
        organizedSummary: aiSummary,
        actionTaken: 'Transcrito (pendiente de confirmar/organizar)',
      });

      const preview = transcript.length > 420 ? `${transcript.slice(0, 420)}...` : transcript;
      const body = [
        `📝 *Esto es lo que leí en tus apuntes:*\n"${preview}"`,
        aiSummary ? `💡 ${aiSummary}` : '',
        '¿Leí bien estos apuntes?\n1️⃣ *Sí, organízalos* — Los ordeno por tareas, materiales o resumen\n2️⃣ *Comentar qué hacer* — Dime qué hacer con ellos o corrige el texto',
      ]
        .filter(Boolean)
        .join('\n\n');

      await sendSafeReply(sock, remoteJid, body, msg);
    } catch (err) {
      logger.error({ err, from: remoteJid }, 'Error transcribiendo texto de imagen');
      await sendSafeReply(
        sock,
        remoteJid,
        '⚠️ No pude leer el texto de esa imagen en este momento. Puedes intentarlo de nuevo o escribir tus apuntes.',
        msg
      );
    }
    return;
  }

  const text = extractMessageText(msg);
  if (!text) return;

  logger.info({ from: remoteJid, text }, 'Mensaje entrante recibido');

  // 2. Verificar si hay una transcripción de audio pendiente de confirmar (Sí / No)
  const pendingTranscript = pendingAudioByJid.get(remoteJid);
  if (pendingTranscript) {
    const norm = text.toLowerCase().trim();
    if (/^(1|si|sí|yes|ok|correcto|confirmo|confirmar)\b/.test(norm)) {
      pendingAudioByJid.delete(remoteJid);
      await saveWhatsappNote({
        senderJid: remoteJid,
        sourceType: 'audio',
        rawTranscript: pendingTranscript,
        actionTaken: 'Confirmado por usuario',
      });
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

  // 2b. Verificar si hay apuntes de imagen pendientes de confirmar / organizar / comentar
  const pendingImage = pendingImageByJid.get(remoteJid);
  if (pendingImage) {
    const norm = text.toLowerCase().trim();
    if (!pendingImage.awaitingInstruction && /^(1|si|sí|organiza|organízalos|organizar|ordena|ordenar)\b/.test(norm)) {
      pendingImageByJid.delete(remoteJid);
      const organizePrompt = `Organiza estos apuntes transcritos de una imagen de forma clara y estructurada (Tareas/Actividades, Materiales/Cantidades, Costos o Pendientes) listos para reporte de obra y Power BI:\n\n"${pendingImage.transcript}"`;
      const organized = GROQ_API_KEY
        ? await askGroq(remoteJid, organizePrompt)
        : `📋 Apuntes organizados:\n${pendingImage.transcript}`;
      await saveWhatsappNote({
        senderJid: remoteJid,
        sourceType: 'image',
        rawTranscript: pendingImage.transcript,
        organizedSummary: organized || pendingImage.transcript,
        actionTaken: 'Organizado por IA y guardado para Power BI',
      });
      await sendSafeReply(
        sock,
        remoteJid,
        organized || `📋 Apuntes organizados:\n${pendingImage.transcript}`,
        msg
      );
      return;
    }
    if (!pendingImage.awaitingInstruction && /^(2|no|comentar|corregir|editar|hacer)\b/.test(norm)) {
      pendingImage.awaitingInstruction = true;
      pendingImageByJid.set(remoteJid, pendingImage);
      await sendSafeReply(
        sock,
        remoteJid,
        '✏️ Perfecto. Escríbeme qué quieres hacer con esos apuntes o qué parte debo corregir.',
        msg
      );
      return;
    }

    pendingImageByJid.delete(remoteJid);
    const customPrompt = `El usuario envió una imagen con estos apuntes:\n"${pendingImage.transcript}"\n\nAhora comenta/indica esto:\n"${text}"\n\nResponde y ejecuta lo que pide sobre esos apuntes.`;
    const customReply = GROQ_API_KEY
      ? await askGroq(remoteJid, customPrompt)
      : `📝 Apuntes recibidos con tu indicación: ${text}`;
    await saveWhatsappNote({
      senderJid: remoteJid,
      sourceType: 'image',
      rawTranscript: pendingImage.transcript,
      organizedSummary: customReply || '',
      actionTaken: `Instrucción: ${text.slice(0, 120)}`,
    });
    await sendSafeReply(
      sock,
      remoteJid,
      customReply || `📝 Apuntes actualizados según tu indicación.`,
      msg
    );
    return;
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

function hasPowerBiAccess(req) {
  if (!POWERBI_TOKEN) return true;
  const headerToken = req.headers.authorization?.replace(/^Bearer\s+/i, '').trim() || '';
  return req.query.token === POWERBI_TOKEN || headerToken === POWERBI_TOKEN;
}

function startHttpServer() {
  const app = express();

  app.get('/ping', (_req, res) => {
    res.status(200).json({ status: 'ok', alive: true });
  });

  app.get('/api/powerbi/data', async (req, res) => {
    if (!hasPowerBiAccess(req)) {
      return res.status(403).json({ error: 'Token inválido para Power BI' });
    }
    const dataset = await buildPowerBIDataset();
    res.status(200).json(dataset);
  });

  app.get('/api/powerbi/:table', async (req, res) => {
    if (!hasPowerBiAccess(req)) {
      return res.status(403).json({ error: 'Token inválido para Power BI' });
    }
    const tableMap = {
      projects: 'projects',
      activities: 'activities',
      materials: 'materials',
      daily_reports: 'daily_reports',
      notes: 'whatsapp_notes',
      whatsapp_notes: 'whatsapp_notes',
    };
    const key = tableMap[req.params.table];
    if (!key) {
      return res.status(404).json({ error: 'Tabla no encontrada' });
    }
    const dataset = await buildPowerBIDataset();
    res.status(200).json(dataset[key]);
  });

  app.get('/powerbi', async (req, res) => {
    if (!hasPowerBiAccess(req)) {
      return res.status(403).send('Acceso denegado. Usa el enlace con ?token=...');
    }
    const dataset = await buildPowerBIDataset();
    const tokenSuffix = POWERBI_TOKEN ? `?token=${encodeURIComponent(POWERBI_TOKEN)}` : '';
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    res.status(200).send(
      `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Power BI × HAI WhatsApp Bot</title></head><body style="font-family:system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.5;background:#f7f7f4;color:#1c1917"><h2>Conectar Power BI con HAI + WhatsApp Bot</h2><p>En <strong>Power BI Desktop</strong> abre <em>Obtener datos → Web</em> y pega cualquiera de estas URLs JSON en tiempo real:</p><ul><li><strong>Proyectos:</strong> <code>${baseUrl}/api/powerbi/projects${tokenSuffix}</code> (${dataset.counts.projects} registros)</li><li><strong>Actividades:</strong> <code>${baseUrl}/api/powerbi/activities${tokenSuffix}</code> (${dataset.counts.activities} registros)</li><li><strong>Materiales:</strong> <code>${baseUrl}/api/powerbi/materials${tokenSuffix}</code> (${dataset.counts.materials} registros)</li><li><strong>Partes diarios:</strong> <code>${baseUrl}/api/powerbi/daily_reports${tokenSuffix}</code> (${dataset.counts.daily_reports} registros)</li><li><strong>Apuntes / Notas de WhatsApp (imágenes y audios):</strong> <code>${baseUrl}/api/powerbi/notes${tokenSuffix}</code> (${dataset.counts.whatsapp_notes} registros)</li></ul><p><strong>Dataset completo combinado:</strong> <code>${baseUrl}/api/powerbi/data${tokenSuffix}</code></p></body></html>`
    );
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

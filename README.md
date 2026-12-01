# HAI — WhatsApp Bot 24/7 (`assemblai-whatsapp-bot`)

Conector conversacional de WhatsApp 24/7 para **HAI** (Planificación y Seguimiento de Obras AEC), desarrollado para el hackathon **ConstruThon (AECODE)** con **Node.js**, **@whiskeysockets/baileys**, **Express**, **Groq** y **Supabase**, desplegado en **Render** y monitoreado con **UptimeRobot**.

> **Aviso de privacidad y origen de datos (Art. 2.7 y 7.5):** Las obras de ejemplo (`Casa Patio`, `Casa en la playa`, `Casa de 2 pisos`, `Edificio pequeño`) utilizan **datos ficticios/sintéticos** de demostración. Para el módulo de **gastos comparativos** en la plataforma web, se utilizan planos de referencia aportados y autorizados por un integrante del equipo (sin exponer información confidencial, credenciales ni datos personales sensibles de clientes).

---

## Avances implementados

1. **Asistente de obra con Groq (`openai/gpt-oss-20b`):** Responde consultas sobre avance, materiales, presupuesto y partes diarios usando las 4 obras de ejemplo y los proyectos nuevos guardados en **Supabase**.
2. **Transcripción de notas de voz con confirmación humana:**
   - Descarga notas de voz (incluyendo mensajes temporales/`viewOnce`) y las transcribe con **Groq Whisper** (`whisper-large-v3-turbo`).
   - Antes de consultar a la IA, pregunta **`¿Quisiste decir esto?`** con opciones **`1️⃣ Sí`** / **`2️⃣ No`** (o permite corregir escribiendo directamente), evitando errores de interpretación y uso excesivo/automático de IA.
3. **Protección anti-ban en WhatsApp:** Cooldown por chat, límite de mensajes por minuto, indicador de escritura (`composing`), descarte de grupos/estados y respuestas concisas.
4. **Endpoints de operación y monitoreo:**
   - `GET /ping`: Responde `200 OK` (`{ "status": "ok", "alive": true }`) para mantener el servicio activo con **UptimeRobot** cada 5 minutos.
   - `GET /qr?token=<QR_TOKEN>`: Renderiza el código QR en SVG para vincular **WhatsApp > Dispositivos vinculados** desde el navegador.
5. **Herramientas de IA empleadas en el desarrollo (Art. 7):** **Antigravity** y **Codex**.

---

## Estructura del proyecto

- `server.js`: Servidor Express (`/ping`, `/qr`), sesión de Baileys (`fetchLatestWaWebVersion` con fallback actual), transcripción Groq Whisper, confirmación `Sí`/`No`, consulta a Supabase y anti-ban.
- `package.json`: Dependencias y script `"start": "node server.js"`.
- `render.yaml`: Configuración para desplegar como Web Service en Render.
- `.env.example`: Plantilla de variables de entorno (sin secretos reales).
- `.gitignore`: Excluye `node_modules/`, `.env` y `auth_info_baileys/`.

---

## Variables de entorno (`.env` / Render)

| Variable | Uso |
|---|---|
| `PORT` | Puerto HTTP (Render asigna `PORT` automáticamente; `3000` por defecto) |
| `SESSION_DIR` | Carpeta de sesión multi-archivo de Baileys (`auth_info_baileys`) |
| `LOG_LEVEL` | Nivel de logs de Pino (`info` por defecto) |
| `GROQ_API_KEY` | API Key de Groq para respuestas de obra |
| `GROQ_MODEL` | Modelo de chat (`openai/gpt-oss-20b` por defecto) |
| `GROQ_TRANSCRIPTION_API_KEY` | API Key de Groq para transcripción de audios (opcional; usa `GROQ_API_KEY` si está vacía) |
| `GROQ_WHISPER_MODEL` | Modelo Whisper (`whisper-large-v3-turbo` por defecto) |
| `SUPABASE_URL` | URL del proyecto Supabase para leer obras nuevas creadas desde la web |
| `SUPABASE_KEY` | Clave API de Supabase |
| `QR_TOKEN` | Token privado para acceder a `GET /qr?token=...` |
| `BOT_ENDPOINT_URL` | Endpoint web externo opcional si se delega la respuesta |

---

## Configuración local

1. Instala las dependencias:
   ```bash
   npm install
   ```
2. Crea tu archivo `.env` a partir de `.env.example`:
   ```bash
   cp .env.example .env
   ```
3. Inicia el bot:
   ```bash
   npm start
   ```
4. Escanea el QR desde **WhatsApp > Dispositivos vinculados** (en consola o en `/qr?token=<QR_TOKEN>`).

> **Nota sobre persistencia en Render (Plan Free):** El sistema de archivos del plan gratuito en Render es efímero. Tras cada redeploy o reinicio, vuelve a escanear el QR en `/qr?token=<QR_TOKEN>`.

# WhatsApp Bot 24/7 (Baileys + Express)

Estructura base para un bot de WhatsApp 24/7 construido con **Node.js**, **@whiskeysockets/baileys**, **Express**, **qrcode-terminal** y **Pino**, listo para desplegar en **Render** y mantenerse activo mediante **UptimeRobot**.

## Estructura del proyecto

- `server.js`: Punto de entrada principal (levanta el servidor Express y la sesión de Baileys).
- `package.json`: Dependencias y script `"start": "node server.js"`.
- `render.yaml`: Configuración lista para crear un Web Service en Render.
- `.env.example`: Plantilla de variables de entorno.
- `.gitignore`: Excluye `node_modules/`, `.env` y la carpeta de sesión local de Baileys (`auth_info_baileys/`).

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
4. Escanea el código QR que aparece en la consola desde **WhatsApp > Dispositivos vinculados**.

La sesión se guardará localmente en la carpeta indicada por `SESSION_DIR` (`auth_info_baileys/` por defecto) usando `useMultiFileAuthState`. Si la conexión se cae, el bot intentará reconectarse automáticamente, excepto cuando la sesión se cierre manualmente (`DisconnectReason.loggedOut`).

## Conexión a tu endpoint web

En `server.js`, `handleIncomingMessage(sock, msg, text)` ya viene preparada para reenviar cada mensaje entrante a tu endpoint web cuando defines `BOT_ENDPOINT_URL` en `.env` (o en las variables de entorno de Render):

- **Petición saliente:** `POST` a `BOT_ENDPOINT_URL` con `Content-Type: application/json` (y `Authorization: Bearer <BOT_ENDPOINT_TOKEN>` si `BOT_ENDPOINT_TOKEN` está configurado):
  ```json
  {
    "from": "51999999999@s.whatsapp.net",
    "pushName": "Nombre",
    "text": "Hola",
    "messageId": "BAE5...",
    "timestamp": 1732920000
  }
  ```
- **Respuesta esperada:** Si tu endpoint responde JSON con `reply`, `text` o `message` (string no vacío), el bot enviará ese texto automáticamente al remitente en WhatsApp.
- Si `BOT_ENDPOINT_URL` está vacío, el bot responde únicamente al comando de prueba `!ping` (`pong`).

## Keep-Alive 24/7 con UptimeRobot (Endpoint `/ping`)

El servidor Express expone el endpoint:

- **Método y ruta:** `GET /ping`
- **Respuesta esperada:** HTTP `200 OK`
  ```json
  { "status": "ok", "alive": true }
  ```

### Cómo configurarlo en UptimeRobot

En el plan gratuito de Render, el servicio entra en reposo tras ~15 minutos sin tráfico HTTP entrante. Para mantenerlo despierto 24/7:

1. Crea una cuenta en [UptimeRobot](https://uptimerobot.com/).
2. Haz clic en **Add New Monitor**.
3. Configura el monitor con estos valores:
   - **Monitor Type:** `HTTP(s)`
   - **Friendly Name:** `WhatsApp Bot 24/7`
   - **URL (or IP):** `https://<tu-servicio>.onrender.com/ping`
   - **Monitoring Interval:** `5 minutes` (cada 5 minutos)
4. Guarda el monitor. UptimeRobot enviará una petición `GET /ping` cada 5 minutos y mantendrá el servidor activo.

## Despliegue en Render

El archivo `render.yaml` ya incluye la configuración lista para conectar el repositorio como **Web Service** en Render:

- **Build Command:** `npm install`
- **Start Command:** `npm start`
- **Health Check Path:** `/ping`

> **Nota sobre persistencia en Render:** El sistema de archivos del plan gratuito en Render es efímero. Si el servicio se reinicia o redespliega, deberás volver a escanear el QR desde los logs de Render o adjuntar un disco persistente (Persistent Disk) montado en la ruta de `SESSION_DIR`.

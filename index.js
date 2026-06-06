const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  isJidGroup,
} = require("@whiskeysockets/baileys");
const { Boom } = require("@hapi/boom");
const qrcode = require("qrcode-terminal");
const path = require("path");
const pino = require("pino");

const CAFE_NAME = process.env.CAFE_NAME || "Tasta Café";
const ADMIN_NUMERO_BASE = process.env.ADMIN_NUMERO || "977421242";
const LINK_APP = "https://tasta-cafe.web.app";
const AUTH_FOLDER = process.env.AUTH_FOLDER || "./auth_info";

const MENSAJE_BIENVENIDA =
  `Bienvenido a ${CAFE_NAME}. 😊☕\n\n` +
  `Para continuar tu pedido ingresa al siguiente link, donde podrás solicitar nuestras bebidas, postres, sándwiches, cafés en bolsa y chocolates nativos:\n\n` +
  `👉 ${LINK_APP}`;

const MENSAJE_VERIFICACION = `✅ Verificaremos su pago y alistaremos su pedido. ☕`;

// Clientes con pedido ya verificado
const pedidosVerificados = new Set();

// Cooldown para bienvenida (evita spam)
const ultimaRespuesta = new Map();
const COOLDOWN_MS = 60 * 1000;

function esAdmin(jid) {
  return jid.replace("@s.whatsapp.net", "").endsWith(ADMIN_NUMERO_BASE);
}

function respuestaPostventa(texto) {
  const t = texto.toLowerCase();

  if (["estado", "pedido", "courier", "donde", "dónde", "llegó", "llego",
    "enviaron", "despacho", "van", "vienen", "tracking"].some(p => t.includes(p))) {
    return `📦 Verificaremos el estado de su pedido con el courier y le avisamos a la brevedad. 🙏`;
  }

  if (["cuanto", "cuánto", "tiempo", "demora", "tarda", "tardará", "tardara",
    "cuando", "cuándo", "llega", "hora", "minutos"].some(p => t.includes(p))) {
    return `⏱️ El tiempo estimado de entrega es de *30 a 45 minutos* desde la confirmación del pedido. ☕`;
  }

  if (["modific", "cambiar", "cambio", "agregar", "quitar", "añadir",
    "cancel", "anular", "correg"].some(p => t.includes(p))) {
    return `Lo sentimos, una vez verificado el pago *ya no es posible realizar cambios* en el pedido. 🙏`;
  }

  return null;
}

async function iniciarBot() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER);
  const { version } = await fetchLatestBaileysVersion();

  console.log(`\n☕ Iniciando bot de ${CAFE_NAME}...`);
  console.log(`📦 Baileys v${version.join(".")}\n`);

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: "silent" }),
  });

  // Guardar credenciales cuando cambian
  sock.ev.on("creds.update", saveCreds);

  // QR para vincular WhatsApp
  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log("\n📱 Escanea este QR con tu WhatsApp:");
      console.log("(WhatsApp → ⋮ → Dispositivos vinculados → Vincular dispositivo)\n");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      console.log(`\n✅ Bot conectado y listo`);
      console.log(`🔗 App de pedidos: ${LINK_APP}\n`);
    }

    if (connection === "close") {
      const codigo = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const reconectar = codigo !== DisconnectReason.loggedOut;
      console.log(`⚠️ Conexión cerrada (código ${codigo}). ${reconectar ? "Reconectando..." : "Sesión cerrada."}`);
      if (reconectar) {
        setTimeout(iniciarBot, 3000);
      } else {
        console.log("❌ Sesión cerrada. Borra la carpeta auth_info y reinicia para escanear el QR de nuevo.");
        process.exit(1);
      }
    }
  });

  // Procesar mensajes entrantes
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      if (!msg.message) continue;
      if (msg.key.fromMe) continue;
      if (isJidGroup(msg.key.remoteJid)) continue;

      const jid = msg.key.remoteJid;
      const texto =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        "";

      console.log(`[${new Date().toLocaleTimeString()}] 📩 ${jid}: ${texto.substring(0, 80) || "[media]"}`);

      try {
        const responder = (texto) =>
          sock.sendMessage(jid, { text: texto }, { quoted: msg });

        // ── ADMIN ──────────────────────────────────────────────────
        if (esAdmin(jid)) {
          const t = texto.toLowerCase().trim();
          if (t === "estado" || t === "status") {
            await responder(
              `🤖 *Bot ${CAFE_NAME} activo*\n\n` +
              `🔗 App: ${LINK_APP}\n` +
              `✅ Todo funcionando correctamente`
            );
          } else {
            await responder(`✅ Bot activo. Escribe *estado* para ver el estado del sistema.`);
          }
          continue;
        }

        // ── PEDIDO DESDE LA APP ────────────────────────────────────
        const esPedidoApp =
          texto.includes("NUEVO PEDIDO") ||
          (texto.includes("TOTAL:") && texto.includes("Delivery")) ||
          (texto.includes("Productos:") && texto.includes("Subtotal:"));

        if (esPedidoApp) {
          await responder(MENSAJE_VERIFICACION);
          pedidosVerificados.add(jid);
          console.log(`[${new Date().toLocaleTimeString()}] 📤 Verificación enviada\n`);
          continue;
        }

        // ── CLIENTE CON PEDIDO VERIFICADO → preguntas puntuales ───
        if (pedidosVerificados.has(jid)) {
          const respuesta = respuestaPostventa(texto);
          if (respuesta) {
            await responder(respuesta);
            console.log(`[${new Date().toLocaleTimeString()}] 📤 Respuesta postventa\n`);
          } else {
            console.log(`[${new Date().toLocaleTimeString()}] 🔇 Sin respuesta (pedido verificado)\n`);
          }
          continue;
        }

        // ── CLIENTE NUEVO → link de la app ─────────────────────────
        const ahora = Date.now();
        if ((ahora - (ultimaRespuesta.get(jid) || 0)) > COOLDOWN_MS) {
          await responder(MENSAJE_BIENVENIDA);
          ultimaRespuesta.set(jid, ahora);
          console.log(`[${new Date().toLocaleTimeString()}] 📤 Bienvenida enviada\n`);
        }

      } catch (err) {
        console.error("Error procesando mensaje:", err.message);
      }
    }
  });
}

iniciarBot();

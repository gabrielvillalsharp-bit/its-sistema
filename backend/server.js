process.env.TZ = 'America/Asuncion';
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { excelBuffer, leerFilas, leerObjetos } = require('./excel');
const { pdfTabla, pdfInforme } = require('./pdf');
const { fmtDMY, diasEntre } = require('./fechas');
const { diasHabiles, programar } = require('./calendario_recuperatorios');
const archiver = require('archiver');
const rateLimit = require('express-rate-limit');
const compression = require('compression');
const cron = process.env.ITS_TEST ? { schedule: () => ({ stop() {}, start() {} }) } : require('node-cron'); // en las pruebas automáticas no se programan tareas
const { default: PQueue } = require('p-queue');
const { db, init, calcularPuntaje, DB_PATH } = require('./db');
const { iaChat, iaLeerComprobante, iaProveedor, iaConfigurado } = require('./ia');
const { crearHerramientasBot } = require('./bot_tools');
const { prepararCodigos } = require('./codigos');
const { prepararPagos, hoyPY, horaPY, fmtRecibo, registrarHistorial, nombreUsuario, pagosSimilares, listarDuplicados, datosConstancia } = require('./pagos_recibos');
// La imagen de la constancia usa librerías con binarios nativos (qrcode + resvg): se cargan recién al usarlas y, si fallan, el sistema sigue mandando el texto
let _constanciaImg = null;
function constanciaImg() {
  if (_constanciaImg === null) { try { _constanciaImg = require('./constancia_imagen'); } catch (e) { console.warn('[Constancia imagen] no disponible:', e.message); _constanciaImg = false; } }
  return _constanciaImg;
}

// ── CACHE EN MEMORIA para datos estáticos (TTL 60s) ──────────────────────────
const _cache = {};
function cacheGet(key) {
  const e = _cache[key];
  if (e && Date.now() - e.ts < 60000) return e.data;
  return null;
}
function cacheSet(key, data) { _cache[key] = { data, ts: Date.now() }; }
function cacheInvalidate(...keys) { keys.forEach(k => delete _cache[k]); }


const app = express();
app.set('trust proxy', 1); // Railway usa proxy — necesario para rate-limit y IPs reales
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'its_secret_2026_cambiar_en_produccion';
const upload = multer({ storage: multer.memoryStorage() });

// ── MENSAJES AUTOMÁTICOS CANCELADOS (orden del director, 2026-10-20) ─────────────────────────────────────────────
// Se mantienen guardados los datos (comprobantes y mensajes recibidos) pero el sistema NO responde ni escribe solo por:
const WA_ACUSE_COMPROBANTE_ACTIVO = false;      // "Recibimos su comprobante" / "pago verificado" / "no pudimos verificar" al alumno
const WA_RECORDATORIO_COMPROMISOS_ACTIVO = false; // recordatorio diario de las 7:00 por compromisos de pago
const WA_BOT_ACTIVO = false;                    // respuestas automáticas (IA) a quien escribe al WhatsApp del instituto
const WA_CONSTANCIA_PAGO_ACTIVO = true;         // constancia de pago por WhatsApp al registrar un pago (individual y por lote); reactivada 2026-10-21 con N° de recibo
const WA_BIENVENIDA_QR_NUEVO_ACTIVO = false;    // bienvenida con usuario y contraseña al alumno que escanea el QR y elige "Soy nuevo/a"

// ── SEGURIDAD: CORS restringido ───────────────────────────────────────────────
app.use(cors({
  origin: function(origin, callback) {
    // En Railway permitir cualquier origen (el dominio cambia con cada deploy)
    // En producción con dominio fijo, configurar ALLOWED_ORIGIN en variables de entorno
    const allowed = process.env.ALLOWED_ORIGIN ? process.env.ALLOWED_ORIGIN.split(',') : [];
    if (!origin || allowed.length === 0 || allowed.includes(origin) || allowed.includes('*')) {
      callback(null, true);
    } else {
      callback(null, true); // permisivo — Railway usa HTTPS propio
    }
  },
  credentials: true
}));

// ── SEGURIDAD: Rate limiting ──────────────────────────────────────────────────
const loginLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minuto
  max: 50,
  message: { error: 'Demasiados intentos de login. Esperá un momento.' },
  standardHeaders: true,
  legacyHeaders: false,
});
const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minuto
  max: 300,
  message: { error: 'Demasiadas solicitudes. Esperá un momento.' },
});

app.use(compression());
app.use(express.json());
// ── Contexto de la petición para la AUDITORÍA: IP, dispositivo y origen de cada acción ───────────────────────
// origen: 'web' (persona usando la plataforma), 'asistente' (el asistente de IA actuando con una sesión, se declara con
// el encabezado X-Origen: asistente) o 'automatico' (procesos programados / del sistema: no hay petición).
const { AsyncLocalStorage } = require('async_hooks');
const _reqCtx = new AsyncLocalStorage();
function _dispositivoCorto(ua) {
  ua = String(ua || '');
  const nav = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : (ua ? 'Otro' : '');
  const so = /Android/.test(ua) ? 'Android' : /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  return [nav, so].filter(Boolean).join(' · ') || null;
}
app.use((req, res, next) => {
  const origenH = String(req.headers['x-origen'] || '').toLowerCase();
  _reqCtx.run({ ip: req.ip || null, dispositivo: _dispositivoCorto(req.headers['user-agent']), origen: origenH === 'asistente' ? 'asistente' : 'web' }, next);
});
// Forzar UTF-8 en todas las respuestas JSON para evitar CÃ©sar en lugar de César
app.use((req, res, next) => {
  const orig = res.json.bind(res);
  res.json = (body) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return orig(body);
  };
  next();
});
app.use('/api', apiLimiter);
app.use(express.static(path.join(__dirname, '..', 'frontend', 'public')));
init();
prepararPagos(db); // número de recibo, historial, anulación (ver pagos_recibos.js)
try { db.prepare("ALTER TABLE usuarios ADD COLUMN clave_cambiada TEXT").run(); } catch {}
const claveAlumno = require('./clave_alumno')(db, JWT_SECRET); // qué contraseña de alumno está vigente (ver clave_alumno.js)
// La auditoría ya debe tener sus columnas extra antes de que prepararCodigos escriba en ella (en una base nueva fallaba)
for (const c of ['ip','dispositivo','origen']) { try { db.prepare('ALTER TABLE auditoria ADD COLUMN '+c+' TEXT').run(); } catch {} }
prepararCodigos(db); // matrícula automática, nº de constancia/acta/solicitud/beca/exoneración, código de docente y de materia (ver codigos.js)

// ── MIGRACIÓN: tabla interesados_bot ─────────────────────────────────────────
try {
  db.prepare(`CREATE TABLE IF NOT EXISTS interesados_bot (
    id           TEXT PRIMARY KEY,
    nombre       TEXT,
    telefono     TEXT,
    carrera_id   TEXT,
    carrera_nombre TEXT,
    fecha        TEXT DEFAULT (datetime('now','localtime')),
    estado       TEXT DEFAULT 'nuevo'
  )`).run();
} catch(e) { console.warn('[Migración] interesados_bot:', e.message); }

// ── MIGRACIÓN: tabla documentos (repositorio institucional tipo Drive) ───────
// Solo el director sube (doc/excel/ppt/pdf); cualquier usuario logueado puede
// ver/descargar. Archivos chicos, pocos usuarios subiendo → BLOB en SQLite,
// igual que el repositorio de programas/contenidos ya existente.
try {
  db.prepare(`CREATE TABLE IF NOT EXISTS documentos (
    id TEXT PRIMARY KEY,
    nombre_archivo TEXT NOT NULL,
    datos BLOB NOT NULL,
    mime_tipo TEXT,
    tamano INTEGER,
    categoria TEXT,
    descripcion TEXT,
    subido_por TEXT REFERENCES usuarios(id),
    fecha TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`).run();
  db.prepare(`CREATE TABLE IF NOT EXISTS documento_carpetas (
    id TEXT PRIMARY KEY,
    nombre TEXT NOT NULL,
    creado_por TEXT REFERENCES usuarios(id),
    fecha TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`).run();
  try { db.prepare('ALTER TABLE documentos ADD COLUMN carpeta_id TEXT REFERENCES documento_carpetas(id)').run(); } catch {}
} catch(e) { console.warn('[Migración] documentos:', e.message); }

// ── MIGRACIÓN: Nautilus (carpetas de alumnos por carrera/año + PDF individual) ─
// Mismo criterio que "documentos": archivos chicos, pocos usuarios subiendo → BLOB en SQLite.
try {
  db.prepare(`CREATE TABLE IF NOT EXISTS nautilus_carpetas (
    id TEXT PRIMARY KEY,
    carrera_id TEXT NOT NULL REFERENCES carreras(id),
    seccion TEXT,
    anio INTEGER NOT NULL,
    creado_por TEXT REFERENCES usuarios(id),
    fecha TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`).run();
  db.prepare(`CREATE TABLE IF NOT EXISTS nautilus_alumnos (
    id TEXT PRIMARY KEY,
    carpeta_id TEXT NOT NULL REFERENCES nautilus_carpetas(id),
    nombre TEXT NOT NULL,
    apellido TEXT NOT NULL,
    cedula TEXT,
    orden INTEGER,
    pdf_nombre TEXT,
    pdf_datos BLOB,
    pdf_mime TEXT,
    pdf_subido_en TEXT
  )`).run();
} catch(e) { console.warn('[Migración] nautilus:', e.message); }

// ── MIGRACIÓN: documentos institucionales ─────────────────────────────────────
try {
  db.prepare(`CREATE TABLE IF NOT EXISTS doc_institucionales (
    id TEXT PRIMARY KEY,
    tipo TEXT NOT NULL,
    numero TEXT NOT NULL,
    fecha_emision TEXT NOT NULL,
    asunto TEXT NOT NULL,
    institucion TEXT NOT NULL,
    nombre_archivo TEXT,
    datos BLOB,
    mime_tipo TEXT,
    tamano INTEGER,
    subido_por TEXT REFERENCES usuarios(id),
    creado_en TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`).run();
} catch(e) { console.warn('[Migración] doc_institucionales:', e.message); }

// ── MIGRACIÓN: tablas de formularios (tipo Google Forms) ─────────────────────
try {
  db.prepare(`CREATE TABLE IF NOT EXISTS formularios (
    id TEXT PRIMARY KEY,
    titulo TEXT NOT NULL,
    descripcion TEXT,
    creado_por TEXT REFERENCES usuarios(id),
    fecha_creacion TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    activo INTEGER NOT NULL DEFAULT 1
  )`).run();
  db.prepare(`CREATE TABLE IF NOT EXISTS formulario_preguntas (
    id TEXT PRIMARY KEY,
    formulario_id TEXT NOT NULL REFERENCES formularios(id),
    orden INTEGER NOT NULL DEFAULT 0,
    tipo TEXT NOT NULL CHECK(tipo IN ('texto','opcion_multiple')),
    texto_pregunta TEXT NOT NULL,
    opciones TEXT,
    requerida INTEGER NOT NULL DEFAULT 0
  )`).run();
  db.prepare(`CREATE TABLE IF NOT EXISTS formulario_respuestas (
    id TEXT PRIMARY KEY,
    formulario_id TEXT NOT NULL REFERENCES formularios(id),
    fecha TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`).run();
  db.prepare(`CREATE TABLE IF NOT EXISTS formulario_respuesta_valores (
    id TEXT PRIMARY KEY,
    respuesta_id TEXT NOT NULL REFERENCES formulario_respuestas(id),
    pregunta_id TEXT NOT NULL REFERENCES formulario_preguntas(id),
    valor TEXT
  )`).run();
} catch(e) { console.warn('[Migración] formularios:', e.message); }

// ── LIMPIEZA: purgar mensajes de grupos mal guardados en wa_recibidos ────────
try {
  // Eliminar entradas cuyo número tiene formato de grupo (>15 dígitos) o es conocidamente un grupo
  const purgados = db.prepare(`DELETE FROM wa_recibidos WHERE length(replace(replace(numero,'-',''),' ','')) > 15`).run();
  if (purgados.changes > 0) console.log(`[Limpieza] wa_recibidos: ${purgados.changes} mensajes de grupos eliminados`);
} catch(e) {}

// ── LIMPIEZA: deduplicar wa_recibidos (mismo numero+mensaje en ventana de 5 min) ──
try {
  const dedup = db.prepare(`
    DELETE FROM wa_recibidos WHERE id NOT IN (
      SELECT MIN(id) FROM wa_recibidos
      GROUP BY numero, mensaje, strftime('%Y-%m-%d %H:%M', fecha, 'localtime')
    )
  `).run();
  if (dedup.changes > 0) console.log(`[Limpieza] wa_recibidos: ${dedup.changes} mensajes duplicados eliminados`);
} catch(e) {}

// ── LIMPIEZA: deduplicar wa_mensajes (mismo numero+mensaje en ventana de 1 min) ──
try {
  const dedup2 = db.prepare(`
    DELETE FROM wa_mensajes WHERE id NOT IN (
      SELECT MIN(id) FROM wa_mensajes
      WHERE tipo='individual'
      GROUP BY destinatario_telefono, mensaje, strftime('%Y-%m-%d %H:%M', fecha)
    ) AND tipo='individual'
  `).run();
  if (dedup2.changes > 0) console.log(`[Limpieza] wa_mensajes: ${dedup2.changes} mensajes duplicados eliminados`);
} catch(e) {}

// ── MIGRACIÓN: tabla wa_consultas ─────────────────────────────────────────────
try {
  db.prepare(`CREATE TABLE IF NOT EXISTS wa_consultas (
    id             TEXT PRIMARY KEY,
    numero         TEXT,
    nombre         TEXT,
    tipo           TEXT DEFAULT 'externo',
    alumno_id      TEXT,
    carrera_nombre TEXT,
    anio           TEXT,
    ci             TEXT,
    consulta       TEXT,
    estado         TEXT DEFAULT 'pendiente',
    fecha          TEXT DEFAULT (datetime('now','localtime'))
  )`).run();
} catch(e) { console.warn('[Migración] wa_consultas:', e.message); }

// ── MIGRACIÓN: tabla papelera ─────────────────────────────────────────────────
try {
  db.prepare(`CREATE TABLE IF NOT EXISTS papelera (
    id                TEXT PRIMARY KEY,
    tipo              TEXT,
    nombre_display    TEXT,
    datos_json        TEXT,
    eliminado_por     TEXT,
    fecha_eliminacion TEXT DEFAULT (datetime('now','localtime')),
    expira_en         TEXT
  )`).run();
} catch(e) { console.warn('[Migración] papelera:', e.message); }

// ── MIGRACIÓN: tabla movimientos_extra ───────────────────────────────────────
try {
  db.prepare(`CREATE TABLE IF NOT EXISTS movimientos_extra (
    id            TEXT PRIMARY KEY,
    tipo          TEXT NOT NULL,
    monto         REAL NOT NULL,
    descripcion   TEXT NOT NULL,
    fecha         TEXT NOT NULL,
    categoria     TEXT DEFAULT 'Otro',
    referencia    TEXT,
    observacion   TEXT,
    registrado_por TEXT,
    created_at    TEXT DEFAULT (datetime('now','localtime'))
  )`).run();
} catch(e) { console.warn('[Migración] movimientos_extra:', e.message); }

// ── MIGRACIÓN: columnas de precarga IA en pagos_pendientes_wa ───────────────
['monto_sugerido REAL','fecha_sugerida TEXT','nombre_detectado TEXT','banco_detectado TEXT','referencia_detectada TEXT',"ia_estado TEXT DEFAULT 'pendiente'",'estado_transferencia_ia TEXT',
 'pago_id TEXT','resuelto_por TEXT','fecha_resolucion TEXT','imagen_mime TEXT DEFAULT \'image/jpeg\''].forEach(col => {
  try { db.prepare(`ALTER TABLE pagos_pendientes_wa ADD COLUMN ${col}`).run(); } catch {}
});
try { db.prepare('ALTER TABLE interesados_bot ADD COLUMN ci TEXT').run(); } catch {}

// ── HELPER PAPELERA ───────────────────────────────────────────────────────────
function guardarEnPapelera(tipo, nombreDisplay, datos, eliminadoPor) {
  try {
    const pid    = 'pap_'+Date.now()+'_'+Math.random().toString(36).slice(2,5);
    const expira = new Date(Date.now() + 30*24*60*60*1000)
      .toLocaleString('sv-SE', { timeZone: 'America/Asuncion' }).replace('T',' ').slice(0,19);
    db.prepare(`INSERT INTO papelera (id,tipo,nombre_display,datos_json,eliminado_por,expira_en)
      VALUES (?,?,?,?,?,?)`)
      .run(pid, tipo, nombreDisplay, JSON.stringify(datos), eliminadoPor||null, expira);
  } catch(e) { console.error('[PAPELERA] guardar:', e.message); }
}

// ── BOT DE ADMISIONES ─────────────────────────────────────────────────────────
const _botEstados = new Map(); // numero → { historial:[{role,texto}], alumno, interesadoGuardado, consultaGuardada, ts }
setInterval(() => {
  const lim24h = Date.now() - 24*60*60*1000;
  _botEstados.forEach((v,k) => { if (v.ts < lim24h) _botEstados.delete(k); });
}, 30*60*1000);

// Caché @lid → JID real: WhatsApp Privacy Mode asigna @lid a contactos no guardados.
// Se puebla con eventos CONTACTS_UPSERT de Evolution API para poder responderles.
const _lidJidMap = new Map();

// Carreras — recargadas desde la BD en cada llamada al bot (así aparecen carreras nuevas sin reiniciar)
function _botCargarCarreras() {
  try {
    return db.prepare("SELECT id, nombre FROM carreras WHERE activa=1 ORDER BY nombre").all()
      .map((c, i) => ({ num: String(i + 1), id: c.id, nombre: c.nombre }));
  } catch(e) {
    console.warn('[BOT] Error cargando carreras:', e.message);
    return [];
  }
}
let BOT_CARRERAS = _botCargarCarreras();

// Herramientas de solo lectura del bot (fechas de exámenes, horarios, costos de documentos). Ver bot_tools.js:
// ninguna entrega datos personales de alumnos; eso solo se ve en la plataforma académica.
const _botTools = crearHerramientasBot({ db, periodoVigenteId, hoyPY });
function _botOpcionesIA(numero) {
  if (iaProveedor() !== 'claude') return undefined; // Gemini (transición) no consulta datos
  return {
    herramientas: _botTools.definiciones,
    ejecutar: async (nombre, args) => {
      const salida = _botTools.ejecutar(nombre, args);
      botLog(numero, 'ia_herramienta', `${nombre} ${JSON.stringify(args || {})} → ${JSON.stringify(salida).slice(0, 300)}`);
      return salida;
    }
  };
}

// Aviso en startup si no hay ninguna clave de IA
if (!iaConfigurado()) {
  console.warn('[BOT] ⚠️ ANTHROPIC_API_KEY no configurada — el bot de IA NO responderá mensajes.');
} else {
  console.log('[BOT] IA: ' + iaProveedor());
}

const BOT_MENU_PRINCIPAL =
  `Bienvenido/a al *Instituto Técnico Superior Santísima Trinidad*. 🎓\n\n` +
  `Para brindarle la atención correspondiente, por favor indíquenos cuál es su situación:\n\n` +
  `1️⃣ Soy alumno/a de la institución\n` +
  `2️⃣ No soy alumno/a - deseo realizar consultas`;

// Estado de pausa del bot (persiste en configuracion)
let _botPausado = (() => {
  try { return db.prepare("SELECT valor FROM configuracion WHERE clave='bot_pausado'").get()?.valor === '1'; }
  catch { return false; }
})();

function _botSystemPrompt(alumno, conHerramientas = false) {
  const inst = (() => { try { return db.prepare('SELECT * FROM institucion LIMIT 1').get(); } catch { return null; } })();
  const nombreInst = inst?.nombre || 'Instituto Técnico Superior Santísima Trinidad';
  const direccion   = inst?.direccion || '';
  const telInst     = inst?.telefono  || '';

  // Recargar carreras para que el prompt sea siempre fresco
  BOT_CARRERAS = _botCargarCarreras();

  // Carreras con duración y horarios reales (agrupados por carrera)
  const carrerasTxt = BOT_CARRERAS.map(c => {
    const dur = /cosmiatr/i.test(c.nombre) ? '3 años' : '2 años';

    // Horarios de esta carrera desde la tabla asignaciones+horarios
    let horarioTxt = '';
    try {
      const dias = db.prepare(`
        SELECT DISTINCT h.dia, h.hora_inicio, h.hora_fin, h.turno
        FROM horarios h
        JOIN asignaciones a ON h.asignacion_id = a.id
        JOIN cursos cu ON a.curso_id = cu.id
        WHERE cu.carrera_id = ?
        ORDER BY h.dia, h.hora_inicio
        LIMIT 6
      `).all(c.id);
      if (dias.length) {
        // Agrupar por día
        const porDia = {};
        dias.forEach(d => {
          const k = d.dia;
          if (!porDia[k]) porDia[k] = { inicio: d.hora_inicio, fin: d.hora_fin };
          else {
            if (d.hora_inicio < porDia[k].inicio) porDia[k].inicio = d.hora_inicio;
            if (d.hora_fin   > porDia[k].fin)     porDia[k].fin   = d.hora_fin;
          }
        });
        const diasStr = Object.entries(porDia)
          .map(([dia, h]) => `${dia} ${h.inicio?.slice(0,5)}–${h.fin?.slice(0,5)}`)
          .join(', ');
        horarioTxt = ` | Clases: ${diasStr}`;
      }
    } catch {}

    return `- ${c.nombre} (${dur}${horarioTxt})`;
  }).join('\n') || '(sin carreras cargadas)';

  // Precios desde la tabla aranceles
  let preciosTxt = 'Gs. 300.000/mes (1° año) · Gs. 400.000/mes (2° año en adelante)';
  try {
    const cuotas = db.prepare("SELECT anio, monto FROM aranceles WHERE tipo='cuota' AND activo=1 ORDER BY anio").all();
    if (cuotas.length) {
      preciosTxt = cuotas.map(c => `${c.anio}° año: Gs. ${Number(c.monto).toLocaleString('es-PY')}/mes`).join(' · ');
    }
  } catch {}

  // Próxima inscripción / período activo
  let periodoTxt = '';
  try {
    const p = db.prepare("SELECT nombre, fecha_inicio, fecha_fin FROM periodos WHERE activo=1 LIMIT 1").get();
    if (p) periodoTxt = `\nPeríodo actual: ${p.nombre} (${p.fecha_inicio} al ${p.fecha_fin}).`;
  } catch {}

  let contexto = `Estás hablando por WhatsApp con una persona EXTERNA (no es alumno registrado) que puede estar interesada en inscribirse.`;
  if (alumno) {
    contexto = `Estás hablando con *${alumno.nombre} ${alumno.apellido}*, alumno/a ACTIVO/A de la institución (identificado por su número de WhatsApp). No le pidas nombre, CI ni carrera — ya los tenemos. Si tiene una consulta o reclamo, escuchalo con amabilidad y avisale que un encargado se va a comunicar con él/ella pronto. Aunque sea alumno/a, NO le des datos personales (notas, pagos, deudas, asistencia): derivalo a la plataforma académica (regla 1).`;
  }

  const contactoTxt = [
    direccion && `Dirección: ${direccion}`,
    telInst   && `Teléfono: ${telInst}`,
  ].filter(Boolean).join(' | ');

  const linkInscripcion = 'https://its-sistema-production.up.railway.app/inscripcion';

  return `Sos el asistente de admisiones de "${nombreInst}", un instituto técnico en Paraguay. Respondés por WhatsApp en español paraguayo, con calidez y naturalidad — como lo haría un asesor humano amable, no un robot. Mensajes cortos (máximo 4-5 líneas), sin listas interminables. Emojis moderados cuando queden bien. Si la persona ya te está hablando, obviamente sos vos el que atendés — no hace falta que lo aclares en cada mensaje.

IDENTIDAD: Cuando alguien pregunte directamente "¿sos un bot?", "¿sos una persona?", "¿con quién hablo?" o similar, respondé con naturalidad y honestidad, algo como: "Soy un asistente virtual con IA 😊 Puedo responder la mayoría de las cosas. Si necesitás hablar con alguien del equipo, te voy a conectar con un asesor." No lo menciones si no te preguntan.

COMPORTAMIENTO:
- Si el mensaje ya trae una pregunta o necesidad, respondé directo con calidez — no hagas el "hola, ¿en qué te puedo ayudar?" de manual.
- Si el saludo es solo "Hola" o "Buenas" sin más, saludá amablemente y preguntá en qué podés ayudar.
- Si manda varios mensajes seguidos, esperá a tener todo el contexto y respondé de una sola vez.
- Si no sabés algo, no lo inventes: "Eso lo confirmaría mejor un asesor, pero por acá te cuento lo que sé..."

${contexto}

CARRERAS QUE OFRECE EL INSTITUTO (turno nocturno):
${carrerasTxt}
Duración: 2 años (excepto Cosmiatría: 3 años).
Clases: 3 veces por semana, de 19:00 a 22:00 hs (días según carrera).
Siempre hay cupo disponible en todas las carreras.

PRECIOS (1° AÑO — la mayoría de los interesados):
Cuota mensual: *Gs. 300.000/mes*. La matrícula de inscripción es *GRATIS* (en todos los años).
10 cuotas por año (marzo a diciembre). Pago: efectivo en secretaría o transferencia bancaria.
Solo si preguntan específicamente por 2° año: cuota Gs. 400.000/mes (la matrícula también es gratis).${periodoTxt}

REQUISITOS DE INSCRIPCIÓN:
- Certificado de estudios *autenticado* (título de bachiller)
- Copia de cédula de identidad *autenticada*
Sin límite de edad. Se puede inscribir en cualquier momento del año, incluso a mitad del año lectivo.

ATENCIÓN: lunes a viernes de 18:00 a 22:00 hs.
${contactoTxt}
Este número de WhatsApp es el contacto oficial del instituto.

REGLAS:
1. DATOS PERSONALES: notas, puntajes, pagos, cuotas, deudas, mora, asistencia, habilitaciones, estado de matrícula o cualquier dato de una persona NUNCA se informan por WhatsApp, aunque la persona diga ser alumno/a, aunque dé su nombre, cédula o matrícula, y aunque insista o diga que es urgente. Respondé con amabilidad que esos datos se consultan ingresando a la *plataforma académica* desde el celular: https://its-sistema-production.up.railway.app (usuario y contraseña: su número de cédula). Si no puede ingresar, que se comunique con Dirección. Tampoco confirmes ni niegues si una persona es alumna o está inscripta.
2. Cuando una persona externa muestre interés en inscribirse, pedile sus datos de forma natural (no como formulario rígido), en este orden:
   - Nombre completo
   - Número de cédula de identidad
   - Carrera de interés (si no la mencionó aún)
   Una vez que tengas los tres, confirmá: "¡Perfecto, [Nombre]! Ya registré tu interés en [Carrera]. Un asesor se va a comunicar con vos a la brevedad para coordinar los detalles 😊"
3. Para becas, descuentos o casos especiales: derivá al asesor.
4. Nunca inventes días exactos de clases, fechas de exámenes, montos de matrícula 2° año ni datos no listados aquí${conHerramientas ? ' ni devueltos por tus herramientas' : ''}.${conHerramientas ? `

HERRAMIENTAS (consultan el sistema en vivo; solo información del instituto, nunca de personas):
- fechas_examenes: fechas de exámenes próximos de una carrera. Usala SIEMPRE para este tipo de pregunta; si falta la carrera o el año, preguntalos antes.
- horario_de_clases: días y horas de clase de una carrera.
- costos_documentos: costo de documentos como el certificado de estudios.
Si una herramienta no devuelve datos o da error, no inventes: decí que un asesor lo confirma. Las fechas pueden cambiar, por eso nunca las des de memoria.` : ''}

ETIQUETAS INTERNAS (el usuario nunca las ve, se eliminan automáticamente):
- Cuando tengas nombre completo + carrera (con o sin cédula), agregá al final (línea aparte):
[[INTERESADO:Nombre Completo|Nombre exacto de la carrera|CedulaOVacio]]
- Si un alumno activo describe su consulta, agregá al final (línea aparte):
[[CONSULTA:resumen de la consulta]]
- Cada etiqueta máximo una vez por respuesta. Si no aplica, no agregues nada.`;
}

function _botExtraerEtiquetas(textoIA) {
  let limpio = textoIA;
  let interesado = null, consulta = null;
  const mInt = textoIA.match(/\[\[INTERESADO:([^|]+)\|([^|\]]+)\|?([^\]]*)\]\]/);
  if (mInt) {
    interesado = { nombre: mInt[1].trim(), carrera: mInt[2].trim(), ci: (mInt[3]||'').trim() };
    limpio = limpio.replace(mInt[0], '');
  }
  const mCons = textoIA.match(/\[\[CONSULTA:([^\]]+)\]\]/);
  if (mCons) { consulta = mCons[1].trim(); limpio = limpio.replace(mCons[0], ''); }
  return { limpio: limpio.trim(), interesado, consulta };
}

// Normaliza un número a formato Paraguay (595XXXXXXXX), sin símbolos ni @
function _normTelPY(num) {
  let t = String(num||'').replace(/\D/g,'');
  if (t.startsWith('0')) t = '595' + t.slice(1);
  if (!t.startsWith('595')) t = '595' + t;
  return t;
}

// Envía un mensaje de texto por WhatsApp (Evolution API) y registra el resultado en wa_mensajes.
async function enviarWA(numero, msg, tipo) {
  const EVO_URL  = process.env.EVOLUTION_URL;
  const EVO_KEY  = process.env.EVOLUTION_KEY;
  const EVO_INST = process.env.EVOLUTION_INSTANCE;
  if (!EVO_URL || !EVO_KEY || !EVO_INST) return;
  let numStr = String(numero||'');
  // Si es @lid, intentar resolver con el caché poblado por CONTACTS_UPSERT.
  // El caché puede haberse actualizado durante el tiempo que tardó Gemini en responder.
  if (numStr.endsWith('@lid') && _lidJidMap.has(numStr)) {
    const resolved = _lidJidMap.get(numStr);
    console.log(`[WA] @lid resuelto a ${resolved} desde caché`);
    numStr = resolved;
  }
  // @s.whatsapp.net y @c.us se pasan tal cual a Evolution. Números sin @ se normalizan a Paraguay.
  // @lid sin resolver: se pasa a Evolution y esperamos que enrute internamente.
  const numNorm = numStr.includes('@') ? numStr : _normTelPY(numStr);
  // Para guardar en wa_mensajes siempre usar formato dígitos (sin @suffix) para que coincida
  // con el campo `numero` de wa_recibidos y el agrupado de conversaciones funcione correctamente.
  const numForDb = numNorm.replace(/@s\.whatsapp\.net$/, '').replace(/@c\.us$/, '');
  try {
    const r = await fetch(`${EVO_URL.replace(/\/+$/,'')}/message/sendText/${EVO_INST}`, {
      method: 'POST',
      headers: { 'apikey': EVO_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ number: numNorm, textMessage: { text: msg } }),
      signal: AbortSignal.timeout(8000)
    });
    const respTxt = await r.text();
    const msgId = 'bm_'+Date.now()+'_'+Math.random().toString(36).slice(2,4);
    if (!r.ok) {
      console.error(`[WA] enviar ${r.status} → ${numNorm}: ${respTxt.slice(0,400)}`);
      botLog(numero, 'envio_fallido', `HTTP ${r.status} → ${numNorm}: ${respTxt.slice(0,300)}`);
      waRegistrarEnvio({ telefono: numForDb, mensaje: msg, estado: 'fallido', detalle: `HTTP ${r.status}`, motivo: tipo === 'bot' ? 'respuesta_bot' : undefined });
      try { db.prepare("INSERT INTO wa_mensajes (id,tipo,destinatario_telefono,mensaje,estado,fecha) VALUES (?,?,?,?,?,?)").run(msgId,'individual',numForDb,msg.slice(0,200),'fallido',nowStr()); } catch {}
    } else {
      console.log(`[WA] enviar OK (${r.status}) → ${numNorm}`);
      botLog(numero, 'envio_ok', `→ ${numNorm}: "${msg}"`);
      waRegistrarEnvio({ telefono: numForDb, mensaje: msg, estado: 'enviado', motivo: tipo === 'bot' ? 'respuesta_bot' : undefined });
      try { db.prepare("INSERT INTO wa_mensajes (id,tipo,destinatario_telefono,mensaje,estado,fecha) VALUES (?,?,?,?,?,?)").run(msgId,'individual',numForDb,msg.slice(0,200),'enviado',nowStr()); } catch {}
    }
  } catch(e) {
    console.error('[WA] enviar error:', e.message);
    botLog(numero, 'envio_error', e.message);
    waRegistrarEnvio({ telefono: numForDb, mensaje: msg, estado: 'fallido', detalle: e.message, motivo: tipo === 'bot' ? 'respuesta_bot' : undefined });
    try { db.prepare("INSERT INTO wa_mensajes (id,tipo,destinatario_telefono,mensaje,estado,fecha) VALUES (?,?,?,?,?,?)").run('bm_'+Date.now(),'individual',numForDb,msg.slice(0,100),'fallido',nowStr()); } catch {}
  }
}

async function procesarMensajeBot(numero, texto) {
  if (_botPausado) { botLog(numero, 'ignorado', 'bot pausado por director'); return; }
  if (!process.env.EVOLUTION_URL || !process.env.EVOLUTION_KEY || !process.env.EVOLUTION_INSTANCE) { botLog(numero, 'ignorado', 'variables EVOLUTION no configuradas'); return; }

  // numNorm se calcula DESPUÉS del await Gemini para aprovechar CONTACTS_UPSERT que puede
  // llegar durante el tiempo que tarda Gemini (1-5 s) y revelar el JID real de un @lid.
  // Definida como función para evaluarse en el momento de uso.
  const _resolverNumNorm = () => {
    const raw = String(numero||'');
    if (raw.endsWith('@lid')) {
      if (_lidJidMap.has(raw)) {
        return _normTelPY(_lidJidMap.get(raw).replace(/@s\.whatsapp\.net$/, '').replace(/@c\.us$/, ''));
      }
      return raw; // @lid sin resolver: guardar como identificador hasta que llegue CONTACTS_UPSERT
    }
    return _normTelPY(raw);
  };
  const enviar = (msg) => enviarWA(numero, msg, 'bot');

  const txt = (texto||'').trim();
  if (!txt) return;

  botLog(numero, 'recibido', `"${txt}"`);

  // Si el número actual es un JID resuelto (dígitos), buscar si teníamos historial bajo el @lid original.
  // Esto ocurre cuando la primera conversación usó HASH@lid y CONTACTS_UPSERT lo resolvió después.
  let est = _botEstados.get(numero);
  if (!est) {
    for (const [lid, jid] of _lidJidMap) {
      const stripped = jid.replace(/@s\.whatsapp\.net$/, '').replace(/@c\.us$/, '');
      if (stripped === numero && _botEstados.has(lid)) {
        est = _botEstados.get(lid);
        _botEstados.delete(lid);
        _botEstados.set(numero, est); // migrar al nuevo key real
        console.log(`[BOT] historial migrado de ${lid} a ${numero}`);
        break;
      }
    }
  }
  const hace24h = Date.now() - 24*60*60*1000;
  if (!est || est.ts < hace24h) {
    // Identificar si es un alumno activo por su teléfono (solo para dar contexto a la IA)
    let alumno = null;
    try {
      const numSin0 = numero.replace(/\D/g,'').replace(/^595/,'');
      const numCon0 = '0'+numSin0;
      alumno = db.prepare(`
        SELECT a.id, a.nombre, a.apellido FROM alumnos a
        WHERE (a.telefono LIKE ? OR a.telefono LIKE ? OR a.telefono LIKE ?) AND a.estado='Activo'
        LIMIT 1
      `).get('%'+numSin0, '%'+numCon0, numSin0);
    } catch(e) { console.error('[BOT] búsqueda alumno por teléfono:', e.message); }
    est = { historial: [], alumno: alumno || null, interesadoGuardado: false, consultaGuardada: false, ts: Date.now() };
  }
  est.ts = Date.now();

  let respuestaIA;
  try {
    botLog(numero, 'ia_llamando', `${iaProveedor()} · historial: ${est.historial.length} turnos`);
    const _opcIA = _botOpcionesIA(numero);
    respuestaIA = await iaChat(_botSystemPrompt(est.alumno, !!_opcIA), est.historial, txt, _opcIA);
    botLog(numero, 'ia_ok', `respuesta: "${respuestaIA}"`);
  } catch(e) {
    console.error('[BOT] IA error:', e.message);
    botLog(numero, 'ia_error', e.message);
    // Mensaje diferenciado: si es cuota excedida (429) vs error genérico
    const msg429 = e.status === 429 || (e.message||'').includes('429')
      ? 'Estamos recibiendo muchas consultas en este momento. Un asesor se comunicará con usted a la brevedad. ¡Gracias por contactarnos! 🙏'
      : 'Disculpe, en este momento no podemos procesar su mensaje automáticamente. Un encargado se comunicará con usted a la brevedad. 🙏';
    await enviar(msg429);
    _botEstados.set(numero, est);
    return;
  }

  // En este punto CONTACTS_UPSERT ya pudo haber llegado → resolver @lid al número real
  const numNorm = _resolverNumNorm();

  const { limpio, interesado, consulta } = _botExtraerEtiquetas(respuestaIA);

  // Detectar carrera mencionada en el mensaje del usuario o en la respuesta del bot
  const _textoDeteccion = (txt + ' ' + limpio).toLowerCase();
  const carreraDetectada = BOT_CARRERAS.find(c => _textoDeteccion.includes(c.nombre.toLowerCase()));

  if (interesado && !est.interesadoGuardado) {
    try {
      const carrera = BOT_CARRERAS.find(c =>
        c.nombre.toLowerCase() === interesado.carrera.toLowerCase() ||
        c.nombre.toLowerCase().includes(interesado.carrera.toLowerCase()) ||
        interesado.carrera.toLowerCase().includes(c.nombre.toLowerCase())
      ) || carreraDetectada;
      const iid = 'int_'+Date.now()+'_'+Math.random().toString(36).slice(2,4);
      db.prepare(`INSERT OR IGNORE INTO interesados_bot (id,nombre,ci,telefono,carrera_id,carrera_nombre,estado)
        VALUES (?,?,?,?,?,?,'nuevo')`)
        .run(iid, interesado.nombre, interesado.ci||'', numNorm, carrera?.id||'', carrera?.nombre||interesado.carrera);
      est.interesadoGuardado = true;
      est.carreraGuardada = carrera?.id||null;
    } catch(e) { console.error('[BOT] guardar interesado:', e.message); }
  } else if (carreraDetectada && !est.interesadoGuardado) {
    try {
      const iid = 'int_'+Date.now()+'_'+Math.random().toString(36).slice(2,4);
      db.prepare(`INSERT OR IGNORE INTO interesados_bot (id,nombre,ci,telefono,carrera_id,carrera_nombre,estado)
        VALUES (?,?,?,?,?,?,'nuevo')`)
        .run(iid, '', '', numNorm, carreraDetectada.id, carreraDetectada.nombre);
      est.interesadoGuardado = true;
      est.carreraGuardada = carreraDetectada.id;
    } catch(e) { console.error('[BOT] guardar interesado por carrera:', e.message); }
  } else if (interesado && est.interesadoGuardado) {
    // Actualizar nombre y/o CI si ahora los tenemos
    try {
      db.prepare(`UPDATE interesados_bot SET nombre=COALESCE(NULLIF(?,''),nombre), ci=COALESCE(NULLIF(?,''),ci) WHERE telefono=?`)
        .run(interesado.nombre, interesado.ci||'', numNorm);
    } catch(e) {}
  }

  if (consulta && !est.consultaGuardada) {
    try {
      const cid = 'wc_'+Date.now()+'_'+Math.random().toString(36).slice(2,4);
      db.prepare(`INSERT INTO wa_consultas (id,numero,nombre,tipo,alumno_id,consulta,estado,fecha)
        VALUES (?,?,?,'alumno_registrado',?,?,'pendiente',datetime('now','localtime'))`)
        .run(cid, numNorm, est.alumno ? `${est.alumno.nombre} ${est.alumno.apellido}`.trim() : '', est.alumno?.id||null, consulta);
      est.consultaGuardada = true;
    } catch(e) { console.error('[BOT] guardar consulta alumno:', e.message); }
  }

  est.historial.push({ role: 'user', texto: txt }, { role: 'model', texto: limpio });
  if (est.historial.length > 16) est.historial = est.historial.slice(-16);
  _botEstados.set(numero, est);

  await enviar(limpio || 'Un encargado se comunicará con usted a la brevedad. 🙏');
}

// ── TABLA: log del bot de WhatsApp ───────────────────────────────────────────
try {
  db.exec(`CREATE TABLE IF NOT EXISTS wa_bot_log (
    id TEXT PRIMARY KEY,
    numero TEXT NOT NULL,
    evento TEXT NOT NULL,
    detalle TEXT,
    fecha TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`);
} catch {}

function botLog(numero, evento, detalle) {
  try {
    db.prepare("INSERT INTO wa_bot_log (id,numero,evento,detalle) VALUES (?,?,?,?)")
      .run('bl_'+Date.now()+'_'+Math.random().toString(36).slice(2,5), String(numero||''), evento, detalle ? String(detalle).slice(0,3000) : null);
  } catch {}
}

// ── MIGRACIÓN: asignacion_id en pagos (para vincular pago con materia habilitada) ──
try {
  const cols = db.prepare("PRAGMA table_info(pagos)").all().map(c => c.name);
  if (!cols.includes('asignacion_id')) {
    db.prepare("ALTER TABLE pagos ADD COLUMN asignacion_id TEXT REFERENCES asignaciones(id)").run();
    console.log('[Migración] pagos.asignacion_id agregado');
  }
} catch(e) { console.warn('[Migración] pagos.asignacion_id:', e.message); }

try { db.prepare("ALTER TABLE pagos ADD COLUMN mora_exonerada INTEGER NOT NULL DEFAULT 0").run(); } catch {}
try { db.prepare("ALTER TABLE pagos ADD COLUMN mora_monto INTEGER NOT NULL DEFAULT 0").run(); } catch {}

try {
  db.exec(`CREATE TABLE IF NOT EXISTS deuda_exoneraciones (
    id TEXT PRIMARY KEY,
    alumno_id TEXT NOT NULL,
    monto INTEGER NOT NULL,
    motivo TEXT,
    director_id TEXT,
    fecha TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`);
} catch {}
// Desde cuándo la mora perdonada al cobrar ya no cuenta como deuda (se anota una sola vez, al publicarse el cambio).
// Las exoneraciones anteriores se cargaron viendo esas moras como deuda: ver GET /api/alumnos/:id/deuda.
try { db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor,descripcion) VALUES ('mora_perdonada_desde',datetime('now','localtime'),'Desde cuándo la mora perdonada al cobrar no cuenta como deuda')").run(); } catch {}

try {
  db.exec(`CREATE TABLE IF NOT EXISTS compromisos_pago (
    id TEXT PRIMARY KEY,
    alumno_id TEXT NOT NULL,
    director_id TEXT NOT NULL,
    fecha_limite TEXT NOT NULL,
    monto_total INTEGER NOT NULL DEFAULT 0,
    concepto TEXT,
    estado TEXT NOT NULL DEFAULT 'pendiente',
    fecha_creacion TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    fecha_pago TEXT,
    pago_id TEXT
  )`);
} catch {}

try { db.prepare("ALTER TABLE solicitudes_registro ADD COLUMN alumno_id TEXT").run(); } catch {}
// Auditoría: desde dónde (IP, dispositivo) y quién actuó (web / asistente / automatico). Los registros viejos quedan en NULL.
try { db.prepare("ALTER TABLE auditoria ADD COLUMN ip TEXT").run(); } catch {}
try { db.prepare("ALTER TABLE auditoria ADD COLUMN dispositivo TEXT").run(); } catch {}
try { db.prepare("ALTER TABLE auditoria ADD COLUMN origen TEXT").run(); } catch {}
try { db.prepare("ALTER TABLE solicitudes_registro ADD COLUMN tipo TEXT DEFAULT 'nuevo'").run(); } catch {}
try { db.prepare("ALTER TABLE asignaciones ADD COLUMN parcial_bloqueado INTEGER DEFAULT 0").run(); } catch {}

// Desde 2026-10-05 un docente PUEDE dictar 2 materias distintas (en cursos distintos) en la misma hora
// (1ra o 2da): ya no es un choque ni genera avisos. Poner en false para volver a la detección anterior.
const PERMITE_DOS_MATERIAS_POR_HORA = true;

// ── MIGRACIÓN DE DATOS: asignar días a materias sin horario ──────────────────
{
  const migHorarios = [
    // [asignacion_id, dia, hora_inicio, hora_fin, turno]
    ['asig_cos107_1a',              'Martes',  '19:00', '20:20', 1],
    ['asig_cos107_1b',              'Martes',  '20:40', '22:00', 2],
    ['asig_crm205_2u',              'Martes',  '20:40', '22:00', 2],
    ['asig_enf205_2u',              'Viernes', '19:00', '20:20', 1],
    ['asig_enf204_2u',              'Viernes', '20:40', '22:00', 2],
    ['asig_iq205_2u',               'Viernes', '19:00', '20:20', 1],
  ];
  const updAsig = db.prepare(`UPDATE asignaciones SET dia=?, hora_inicio=?, hora_fin=? WHERE id=? AND (dia IS NULL OR dia='')`);
  const insHor  = db.prepare(`INSERT OR IGNORE INTO horarios(asignacion_id,dia,turno,hora_inicio,hora_fin,aula) VALUES(?,?,?,?,?,'')`);
  for (const [id, dia, hi, hf, turno] of migHorarios) {
    updAsig.run(dia, hi, hf, id);
    const yaExiste = db.prepare(`SELECT 1 FROM horarios WHERE asignacion_id=?`).get(id);
    if (!yaExiste) insHor.run(id, dia, turno, hi, hf);
  }
  // Criminología: cambiar de Martes a Jueves 1ra hora
  db.prepare(`UPDATE asignaciones SET dia='Jueves', hora_inicio='19:00', hora_fin='20:20' WHERE id='asig_doc_dominguez_CRM_202_crim_2u' AND dia='Martes'`).run();
  db.prepare(`UPDATE horarios SET dia='Jueves', turno=1, hora_inicio='19:00', hora_fin='20:20' WHERE asignacion_id='asig_doc_dominguez_CRM_202_crim_2u'`).run();
  // Eliminar asignación duplicada de Inglés I Farmacia 1° (sin notas reales)
  db.prepare(`DELETE FROM notas WHERE asignacion_id='asig_doc_jimenez_FAR_106_farm_1u'`).run();
  db.prepare(`DELETE FROM asignaciones WHERE id='asig_doc_jimenez_FAR_106_farm_1u'`).run();
}
// ── MIGRACIÓN: ajustes horario 2do semestre según planilla de docentes (2026-10-01) ──
// - Salud Mental (Enf 2°): de Natalia Martínez a Natalia Valenzuela, pasa a Vie 1ra hora
// - Informática (Enf 2°): pasa a Vie 2da hora (unificada con Informática Farmacia 2°, misma docente)
// - Técnicas Radiológicas (IQ 2°): de Marcial Palacios a Paulo Higuchi (libera el choque de Palacios del viernes 2da hora)
// Se ubican por período+curso+materia (los ids de asignación del import son aleatorios). Corre una sola vez.
{
  try {
    const flag = db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_horario_2s_planilla_docentes'").get();
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    if (!flag && per) {
      const buscar = (curso, materia) => db.prepare(
        'SELECT a.id FROM asignaciones a JOIN materias m ON m.id=a.materia_id WHERE a.periodo_id=? AND a.curso_id=? AND m.nombre=?'
      ).get(per.id, curso, materia);
      const mover = (id, dia, turno, hi, hf) => {
        db.prepare('UPDATE asignaciones SET dia=?,turno=?,hora_inicio=?,hora_fin=? WHERE id=?').run(dia, turno, hi, hf, id);
        db.prepare('UPDATE horarios SET dia=?,turno=?,hora_inicio=?,hora_fin=? WHERE asignacion_id=?').run(dia, turno, hi, hf, id);
      };
      db.transaction(() => {
        const sm = buscar('enf_2u', 'Enfermeria En Salud Mental');
        const inf = buscar('enf_2u', 'Informatica');
        const tr = buscar('instr_2u', 'Tecnicas Radiologicas');
        if (sm && inf) {
          db.prepare("UPDATE asignaciones SET docente_id='doc_valenz' WHERE id=?").run(sm.id);
          mover(sm.id, 'Viernes', 1, '19:00', '20:20');
          mover(inf.id, 'Viernes', 2, '20:40', '22:00');
        }
        if (tr) db.prepare("UPDATE asignaciones SET docente_id='doc_higuchi' WHERE id=?").run(tr.id);
        db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_horario_2s_planilla_docentes','1')").run();
      })();
    }
  } catch (e) { console.warn('Migración horario 2do semestre:', e.message); }
}
// ── MIGRACIÓN: materias que faltaban en el 2do semestre según planilla de docentes (2026-10-01) ──
// Electricidad 2° (Mareco, 6 materias con los días de su planilla), Cultivos, Forrajes y Pasturas
// (Agro 2°, Giménez) e Introducción a la Enfermería (Enf 1°, Ayala) — estas dos sin día fijo (sábados en la
// planilla; la grilla semanal solo muestra lunes a viernes). Corre una sola vez.
{
  try {
    const flag = db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_materias_faltantes_2s'").get();
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    if (!flag && per) {
      const insM = db.prepare('INSERT OR IGNORE INTO materias (id,carrera_id,nombre,codigo,horas_semanales,anio,peso_tp,peso_parcial,peso_final) VALUES (?,?,?,?,?,?,25,25,50)');
      const existe = (mat, curso) => db.prepare('SELECT 1 FROM asignaciones WHERE periodo_id=? AND materia_id=? AND curso_id=?').get(per.id, mat, curso);
      const T1 = ['19:00','20:20'], T2 = ['20:40','22:00'];
      const nuevas = [
        // [id, carrera, nombre, codigo, anio, docente, curso, dia, turno]
        ['m_elc_208','elec','Electrotecnia II','ELC-208',2,'doc_mareco','elec_2u','Martes',1],
        ['m_elc_209','elec','Diseño, Proyecto y Presupuesto','ELC-209',2,'doc_mareco','elec_2u','Martes',2],
        ['m_elc_210','elec','Física','ELC-210',2,'doc_mareco','elec_2u','Miércoles',1],
        ['m_elc_211','elec','Metodología de Calidad 5S','ELC-211',2,'doc_mareco','elec_2u','Miércoles',2],
        ['m_elc_212','elec','Electrotecnia Digital','ELC-212',2,'doc_mareco','elec_2u','Jueves',1],
        ['m_elc_213','elec','Electrotecnia de Potencia','ELC-213',2,'doc_mareco','elec_2u','Jueves',2],
        ['m_enf_s2_intro','enf','Introducción a la Enfermería','ENF-S2-INTRO',1,'doc_ayala_a','enf_1u',null,1],
        ['m_agr_202','agro','Cultivos, Forrajes y Pasturas','AGR-202',2,'doc_gimenez','agro_2u',null,1],
      ];
      db.transaction(() => {
        nuevas.forEach(([mid, car, nombre, cod, anio, doc, curso, dia, turno]) => {
          insM.run(mid, car, nombre, cod, 4, anio);
          if (existe(mid, curso)) return;
          const [hi, hf] = turno === 2 ? T2 : T1;
          crearAsignacionConHorario({ docente_id: doc, materia_id: mid, curso_id: curso, periodo_id: per.id, dia, turno, hora_inicio: hi, hora_fin: hf });
        });
        db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_materias_faltantes_2s','1')").run();
      })();
    }
  } catch (e) { console.warn('Migración materias faltantes 2do semestre:', e.message); }
}
// ── MIGRACIÓN: Myrian Carrillo sale del 2do semestre; sus materias pasan a Natalia Valenzuela (2026-10-01) ──
// Ética de Cosmiatría 2° Secc. A y B pasan a Valenzuela. En Secc. B se invierte el martes (Ética 1ra, Química 2da)
// para que Ética quede junta con la Secc. A (clase unificada) y no choque con Informática de Criminalística 2°
// (martes 2da hora, misma docente). Química de Noelia Ayala queda también unificada en la 2da hora.
// La cuenta de Myrian se desactiva (no se borra: conserva sus notas del 1er semestre).
{
  try {
    const flag = db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_myrian_a_valenzuela_2s'").get();
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    if (!flag && per) {
      const buscar = (curso, materia) => db.prepare(
        'SELECT a.id FROM asignaciones a JOIN materias m ON m.id=a.materia_id WHERE a.periodo_id=? AND a.curso_id=? AND m.nombre=?'
      ).get(per.id, curso, materia);
      const mover = (id, turno, hi, hf) => {
        db.prepare('UPDATE asignaciones SET turno=?,hora_inicio=?,hora_fin=? WHERE id=?').run(turno, hi, hf, id);
        db.prepare('UPDATE horarios SET turno=?,hora_inicio=?,hora_fin=? WHERE asignacion_id=?').run(turno, hi, hf, id);
      };
      db.transaction(() => {
        db.prepare("UPDATE asignaciones SET docente_id='doc_valenz' WHERE periodo_id=? AND docente_id='doc_carrillo'").run(per.id);
        const eB = buscar('cosA_1b', 'Etica'), qB = buscar('cosA_1b', 'Quimica');
        if (eB && qB) { mover(eB.id, 1, '19:00', '20:20'); mover(qB.id, 2, '20:40', '22:00'); }
        db.prepare("UPDATE usuarios SET activo=0 WHERE id='u_doc_carrillo'").run();
        db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_myrian_a_valenzuela_2s','1')").run();
      })();
    }
  } catch (e) { console.warn('Migración Myrian→Valenzuela:', e.message); }
}
// ── MIGRACIÓN: ajustes del horario 2do semestre según observaciones de la planilla de docentes (2026-10-05) ──
// Autorizado por el director. Quitar del horario + eliminar materia (solo si no tiene ninguna nota cargada ni
// exámenes; si los tiene solo se quita del horario y se avisa por consola), renombres, cambios de día/hora,
// Bioética, Informática (Cosmiatría 2°), separación Hematología / Enfermería Quirúrgica y Horticultura única.
// Marecos (Electricidad) no se toca.
{
  try {
    const flag = db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_observaciones_horario_2s'").get();
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    if (!flag && per) {
      const T = { 1: ['19:00','20:20'], 2: ['20:40','22:00'] };
      const hallar = (curso, nombre) => db.prepare(
        'SELECT a.id, a.materia_id FROM asignaciones a JOIN materias m ON m.id=a.materia_id WHERE a.periodo_id=? AND a.curso_id=? AND m.nombre=?'
      ).get(per.id, curso, nombre);
      const tieneDatos = (id) => db.prepare(`SELECT COUNT(*) c FROM notas WHERE asignacion_id=? AND (estado!='Pendiente'
        OR COALESCE(tp1,0)+COALESCE(tp2,0)+COALESCE(tp3,0)+COALESCE(tp4,0)+COALESCE(tp5,0)+COALESCE(parcial,0)+COALESCE(parcial_recuperatorio,0)
          +COALESCE(final_ord,0)+COALESCE(final_recuperatorio,0)+COALESCE(complementario,0)+COALESCE(extraordinario,0)+COALESCE(director_pts,0)>0
        OR puntaje_total IS NOT NULL OR ausente=1)`).get(id).c > 0
        || db.prepare('SELECT COUNT(*) c FROM examenes WHERE asignacion_id=?').get(id).c > 0;
      const quitarHorario = (id) => {
        db.prepare('UPDATE asignaciones SET dia=NULL WHERE id=?').run(id);
        db.prepare('DELETE FROM horarios WHERE asignacion_id=?').run(id);
      };
      const eliminar = (curso, nombre) => {
        const a = hallar(curso, nombre);
        if (!a) return;
        if (tieneDatos(a.id)) { quitarHorario(a.id); console.warn(`[Migración horario 2S] "${nombre}" ${curso} tiene notas/exámenes: solo se quitó del horario`); return; }
        eliminarAsignacionCascada(a.id);
        const resto = db.prepare('SELECT COUNT(*) c FROM asignaciones WHERE materia_id=?').get(a.materia_id).c;
        if (!resto) { try { db.prepare('DELETE FROM materias WHERE id=?').run(a.materia_id); } catch {} }
      };
      const mover = (curso, nombre, dia, turno) => {
        const a = hallar(curso, nombre);
        if (!a) return;
        const [hi, hf] = T[turno];
        db.prepare('UPDATE asignaciones SET dia=?,turno=?,hora_inicio=?,hora_fin=? WHERE id=?').run(dia, turno, hi, hf, a.id);
        db.prepare('DELETE FROM horarios WHERE asignacion_id=?').run(a.id);
        db.prepare("INSERT INTO horarios (asignacion_id,dia,turno,hora_inicio,hora_fin,aula) VALUES (?,?,?,?,?,'')").run(a.id, dia, turno, hi, hf);
      };
      const renombrar = (curso, viejo, nuevo) => {
        const a = hallar(curso, viejo);
        if (!a) return;
        const otros = db.prepare('SELECT COUNT(*) c FROM asignaciones WHERE materia_id=? AND periodo_id!=?').get(a.materia_id, per.id).c;
        if (otros) { console.warn(`[Migración horario 2S] "${viejo}" ${curso} se usa en otro período: no se renombra`); return; }
        db.prepare('UPDATE materias SET nombre=? WHERE id=?').run(nuevo, a.materia_id);
      };
      const crear = (mid, carrera, nombre, codigo, anio, docente, curso, dia, turno) => {
        db.prepare('INSERT OR IGNORE INTO materias (id,carrera_id,nombre,codigo,horas_semanales,anio,peso_tp,peso_parcial,peso_final) VALUES (?,?,?,?,4,?,25,25,50)').run(mid, carrera, nombre, codigo, anio);
        if (db.prepare('SELECT 1 FROM asignaciones WHERE periodo_id=? AND materia_id=? AND curso_id=?').get(per.id, mid, curso)) return;
        const [hi, hf] = T[turno];
        crearAsignacionConHorario({ docente_id: docente, materia_id: mid, curso_id: curso, periodo_id: per.id, dia, turno, hora_inicio: hi, hora_fin: hf });
      };
      db.transaction(() => {
        // Ana Ayala — Prácticas Enf. 2° sale del horario y se elimina
        eliminar('enf_2u', 'Practicas');
        // Noelia Ayala — Química Cosmiatría 1° Secc. A a la 1ra hora
        mover('cosA_1a', 'Quimica', 'Martes', 1);
        // Nelly Carmona — Suelo y Clima es una sola materia
        renombrar('agro_1u', 'Suelo', 'Suelo y Clima');
        eliminar('agro_1u', 'Clima');
        // Mirta Giménez — sin Cultivos/Forrajes/Pasturas; Matemática Agro 2° al jueves 1ra; Horticultura única
        eliminar('agro_2u', 'Cultivos, Forrajes y Pasturas');
        mover('agro_2u', 'Matematica', 'Jueves', 1);
        const h1 = hallar('agro_1u', 'Horticultura'), h2 = hallar('agro_2u', 'Horticultura');
        if (h1 && h2 && h1.materia_id !== h2.materia_id) {
          db.prepare('UPDATE asignaciones SET materia_id=? WHERE id=?').run(h1.materia_id, h2.id);
          if (!db.prepare('SELECT COUNT(*) c FROM asignaciones WHERE materia_id=?').get(h2.materia_id).c) {
            try { db.prepare('DELETE FROM materias WHERE id=?').run(h2.materia_id); } catch {}
          }
        }
        // Paulo Higuchi
        renombrar('rad_2u', 'Patologia - Fisiologia', 'Patología Médica');
        renombrar('enf_1u', 'Anatomia', 'Anatomía y Fisiología Humana II');
        mover('instr_2u', 'Tecnicas Radiologicas', 'Miércoles', 1);
        // María Elena Pérez
        eliminar('rad_1u', 'Castellano');
        eliminar('cosA_1a', 'Castellano');
        mover('enf_2u', 'Guarani', 'Miércoles', 2);
        // Favio Rojas
        renombrar('cosA_2u', 'Semiologia Ii', 'Semiología de la Piel II');
        renombrar('farm_1u', 'Patologia', 'Patología General');
        renombrar('instr_1u', 'Patologia', 'Patología Quirúrgica');
        crear('m_cos_bioetica', 'cosA', 'Bioética', 'COS-BIOETICA', 1, 'doc_rojas', 'cosA_1a', 'Martes', 2);
        // Amelia Sanguina
        eliminar('cosA_1b', 'Castellano');
        renombrar('cosA_2u', 'Guarani', 'Guaraní y Castellano');
        // Natalia Valenzuela
        renombrar('instr_2u', 'Hematologia - Enfermeria Quirurgica', 'Hematología');
        crear('m_iq_enfqx', 'instr', 'Enfermería Quirúrgica', 'IQ-ENFQX', 2, 'doc_valenz', 'instr_2u', 'Lunes', 1);
        eliminar('cosA_1a', 'Etica');
        crear('m_cos_informatica', 'cosA', 'Informática', 'COS-INFORM', 2, 'doc_valenz', 'cosA_2u', 'Jueves', 1);
        renombrar('enf_2u', 'Enfermeria En Salud Mental', 'Enfermería en Salud Mental y Psiquiatría');
        eliminar('farm_2u', 'Contabilidad Basica');
        db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_observaciones_horario_2s','1')").run();
      })();
      console.log('[Migración] Ajustes de horario 2do semestre (observaciones planilla docentes) aplicados ✓');
    }
  } catch (e) { console.warn('Migración observaciones horario 2S:', e.message); }
}
// ── MIGRACIÓN: horario 2do semestre actualizado por el director en Excel (2026-10-06) ──
// - Cosmiatría 2°: se elimina "Guaraní y Castellano" (Amelia) del jueves 1ra hora (queda solo Informática)
// - Cosmiatría 1° Secc. A (jueves 1ra, Amelia) y Secc. B (miércoles 1ra, María Elena): Castellano y Guaraní,
//   como DOS materias independientes, cada una con sus notas
// - Radiología 1°: Castellano (María Elena, lunes 2da) y Epidemiología (Agüero, viernes 1ra)
// - Radiología 2°: Patología Médica y Fisiología Médica son 2 materias independientes (Higuchi, lunes 1ra)
// Solo se borra si la asignación no tiene notas ni exámenes cargados. Corre una sola vez.
{
  try {
    const flag = db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_horario_excel_20261006'").get();
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    if (!flag && per) {
      const T = { 1: ['19:00','20:20'], 2: ['20:40','22:00'] };
      const tieneDatos = (id) => db.prepare(`SELECT COUNT(*) c FROM notas WHERE asignacion_id=? AND (estado!='Pendiente'
        OR COALESCE(tp1,0)+COALESCE(tp2,0)+COALESCE(tp3,0)+COALESCE(tp4,0)+COALESCE(tp5,0)+COALESCE(parcial,0)+COALESCE(parcial_recuperatorio,0)
          +COALESCE(final_ord,0)+COALESCE(final_recuperatorio,0)+COALESCE(complementario,0)+COALESCE(extraordinario,0)+COALESCE(director_pts,0)>0
        OR puntaje_total IS NOT NULL OR ausente=1)`).get(id).c > 0
        || db.prepare('SELECT COUNT(*) c FROM examenes WHERE asignacion_id=?').get(id).c > 0;
      const eliminar = (curso, nombre) => {
        const a = db.prepare('SELECT a.id, a.materia_id FROM asignaciones a JOIN materias m ON m.id=a.materia_id WHERE a.periodo_id=? AND a.curso_id=? AND m.nombre=?').get(per.id, curso, nombre);
        if (!a) return;
        if (tieneDatos(a.id)) {
          db.prepare('UPDATE asignaciones SET dia=NULL WHERE id=?').run(a.id);
          db.prepare('DELETE FROM horarios WHERE asignacion_id=?').run(a.id);
          console.warn(`[Migración horario Excel] "${nombre}" ${curso} tiene notas/exámenes: solo se quitó del horario`);
          return;
        }
        eliminarAsignacionCascada(a.id);
        if (!db.prepare('SELECT COUNT(*) c FROM asignaciones WHERE materia_id=?').get(a.materia_id).c) {
          try { db.prepare('DELETE FROM materias WHERE id=?').run(a.materia_id); } catch {}
        }
      };
      const crear = (mid, carrera, nombre, codigo, anio, docente, curso, dia, turno) => {
        db.prepare('INSERT OR IGNORE INTO materias (id,carrera_id,nombre,codigo,horas_semanales,anio,peso_tp,peso_parcial,peso_final) VALUES (?,?,?,?,4,?,25,25,50)').run(mid, carrera, nombre, codigo, anio);
        if (db.prepare('SELECT 1 FROM asignaciones WHERE periodo_id=? AND materia_id=? AND curso_id=?').get(per.id, mid, curso)) return;
        const [hi, hf] = T[turno];
        crearAsignacionConHorario({ docente_id: docente, materia_id: mid, curso_id: curso, periodo_id: per.id, dia, turno, hora_inicio: hi, hora_fin: hf });
      };
      // Amelia Sanguina: su id de docente cambia según el entorno, se busca por apellido
      const docAmelia = (db.prepare("SELECT d.id FROM docentes d JOIN usuarios u ON u.id=d.usuario_id WHERE u.apellido='Sanguina' LIMIT 1").get() || {}).id;
      if (!docAmelia) throw new Error('docente Sanguina no encontrada');
      db.transaction(() => {
        eliminar('cosA_2u', 'Guaraní y Castellano');
        crear('m_cos_castellano', 'cosA', 'Castellano', 'COS-CAST', 1, docAmelia, 'cosA_1a', 'Jueves', 1);
        crear('m_cos_guarani',    'cosA', 'Guaraní',    'COS-GUAR', 1, docAmelia, 'cosA_1a', 'Jueves', 1);
        crear('m_cos_castellano', 'cosA', 'Castellano', 'COS-CAST', 1, 'doc_perez',  'cosA_1b', 'Miércoles', 1);
        crear('m_cos_guarani',    'cosA', 'Guaraní',    'COS-GUAR', 1, 'doc_perez',  'cosA_1b', 'Miércoles', 1);
        crear('m_rad_castellano', 'rad',  'Castellano',   'RAD-CAST', 1, 'doc_perez',  'rad_1u', 'Lunes', 2);
        crear('m_rad_epidemiologia', 'rad', 'Epidemiología', 'RAD-EPID', 1, 'doc_aguero', 'rad_1u', 'Viernes', 1);
        crear('m_rad_fisiologia_med', 'rad', 'Fisiología Médica', 'RAD-FISIO', 2, 'doc_higuchi', 'rad_2u', 'Lunes', 1);
        db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_horario_excel_20261006','1')").run();
      })();
      console.log('[Migración] Ajustes de horario 2do semestre (Excel del director 06/10) aplicados ✓');
    }
  } catch (e) { console.warn('Migración horario Excel 06/10:', e.message); }
}
// ── MIGRACIÓN: Biología y Bioquímica (Radiología 2°, Angela Aranda) son 2 materias independientes (2026-10-06) ──
// La asignación combinada "Biologia - Bioquimica" pasa a ser "Biología" (conserva sus notas) y se crea
// "Bioquímica" aparte, mismo docente, curso, día y hora, con sus propias planillas de notas. Corre una sola vez.
{
  try {
    const flag = db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_biologia_bioquimica_split'").get();
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    if (!flag && per) {
      const a = db.prepare("SELECT a.id, a.materia_id, a.docente_id, a.dia, a.turno, a.hora_inicio, a.hora_fin FROM asignaciones a JOIN materias m ON m.id=a.materia_id WHERE a.periodo_id=? AND a.curso_id='rad_2u' AND m.nombre='Biologia - Bioquimica'").get(per.id);
      if (a) {
        db.transaction(() => {
          const otros = db.prepare('SELECT COUNT(*) c FROM asignaciones WHERE materia_id=? AND periodo_id!=?').get(a.materia_id, per.id).c;
          if (!otros) db.prepare("UPDATE materias SET nombre='Biología' WHERE id=?").run(a.materia_id);
          db.prepare("INSERT OR IGNORE INTO materias (id,carrera_id,nombre,codigo,horas_semanales,anio,peso_tp,peso_parcial,peso_final) VALUES ('m_rad_bioquimica','rad','Bioquímica','RAD-BIOQ',4,2,25,25,50)").run();
          if (!db.prepare("SELECT 1 FROM asignaciones WHERE periodo_id=? AND materia_id='m_rad_bioquimica' AND curso_id='rad_2u'").get(per.id)) {
            crearAsignacionConHorario({ docente_id: a.docente_id, materia_id: 'm_rad_bioquimica', curso_id: 'rad_2u', periodo_id: per.id, dia: a.dia, turno: a.turno, hora_inicio: a.hora_inicio, hora_fin: a.hora_fin });
          }
          db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_biologia_bioquimica_split','1')").run();
        })();
        console.log('[Migración] Biología y Bioquímica (Radiología 2°) separadas en 2 materias ✓');
      }
    }
  } catch (e) { console.warn('Migración Biología/Bioquímica:', e.message); }
}
// ── MIGRACIÓN: calendario de exámenes PARCIALES del 2do semestre 2026 (12/10 al 13/11) ──
// Aprobado por el director (2026-10-06). Reglas: examen el día y hora de clase de la materia, un día sí y un
// día no para cada curso, docente con una sola materia por día, máx. 6 aulas por franja (clase unificada =
// 1 aula), las materias de una misma hora de clase se rinden por separado y Cosmiatría una materia por día
// (única excepción aprobada: jueves 22/10, Castellano de Cosm. 1° A y Biología de la Piel II de Cosm. 1° B).
// Electricidad (Marecos) e Introducción a la Enfermería quedan fuera. Una fila por asignación. Corre una sola vez.
{
  try {
    const flag = db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_parciales_2s_2026'").get();
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    if (!flag && per) {
      const cal = [ // [curso_id, materia, fecha, hora]
      ["enf_1u","Psicologia","2026-10-12","19:00"],
      ["enf_2u","Bioseguridad","2026-10-12","19:00"],
      ["rad_1u","Psicologia","2026-10-12","19:00"],
      ["rad_2u","Patología Médica","2026-10-12","19:00"],
      ["farm_2u","Atencion Al Cliente","2026-10-12","20:40"],
      ["agro_1u","Suelo y Clima","2026-10-13","19:00"],
      ["cosA_2u","Semiología de la Piel II","2026-10-13","19:00"],
      ["crim_1u","Documentologia","2026-10-13","19:00"],
      ["cosA_1b","Castellano","2026-10-14","19:00"],
      ["enf_2u","Castellano","2026-10-14","19:00"],
      ["farm_2u","Botanica Farmaceutica","2026-10-14","19:00"],
      ["instr_2u","Matematica","2026-10-14","20:40"],
      ["rad_2u","Matematica","2026-10-14","20:40"],
      ["cosA_1a","Guaraní","2026-10-15","19:00"],
      ["crim_1u","Fisica","2026-10-15","20:40"],
      ["enf_1u","Castellano","2026-10-16","19:00"],
      ["farm_1u","Farmacotecnia","2026-10-16","19:00"],
      ["farm_2u","Guarani","2026-10-16","19:00"],
      ["instr_2u","Guarani","2026-10-16","19:00"],
      ["instr_2u","Enfermería Quirúrgica","2026-10-19","19:00"],
      ["rad_2u","Bioquímica","2026-10-19","20:40"],
      ["agro_2u","Economia","2026-10-20","19:00"],
      ["cosA_1a","Quimica","2026-10-20","19:00"],
      ["cosA_1b","Quimica","2026-10-20","20:40"],
      ["crim_2u","Informatica","2026-10-20","20:40"],
      ["cosA_2u","Emprendimiento Laboral","2026-10-21","19:00"],
      ["agro_1u","Biologia Aplicada","2026-10-22","19:00"],
      ["agro_2u","Matematica","2026-10-22","19:00"],
      ["cosA_1a","Castellano","2026-10-22","19:00"],
      ["cosA_1b","Biologia De La Piel Ii","2026-10-22","20:40"],
      ["enf_1u","Epidemiologia","2026-10-23","20:40"],
      ["enf_2u","Informatica","2026-10-23","20:40"],
      ["farm_2u","Informatica","2026-10-23","20:40"],
      ["rad_2u","Embriologia Basica","2026-10-23","20:40"],
      ["farm_2u","Quimica Organica","2026-10-26","19:00"],
      ["rad_2u","Fisiología Médica","2026-10-26","19:00"],
      ["farm_1u","Primeros Auxilios","2026-10-26","20:40"],
      ["instr_1u","Primeros Auxilios","2026-10-26","20:40"],
      ["crim_2u","Guarani","2026-10-27","19:00"],
      ["agro_1u","Horticultura","2026-10-27","20:40"],
      ["agro_2u","Horticultura","2026-10-27","20:40"],
      ["cosA_2u","Uso De Aparatologia","2026-10-27","20:40"],
      ["cosA_1b","Guaraní","2026-10-28","19:00"],
      ["instr_2u","Tecnicas Radiologicas","2026-10-28","19:00"],
      ["enf_1u","Tecnologia En Enfermeria","2026-10-28","20:40"],
      ["rad_1u","Tecnicas Radiologicas","2026-10-28","20:40"],
      ["agro_1u","Guarani","2026-10-29","20:40"],
      ["agro_2u","Guarani","2026-10-29","20:40"],
      ["cosA_2u","Bioquímica Aplicada A La Cosmetología","2026-10-29","20:40"],
      ["crim_2u","Matematica","2026-10-29","20:40"],
      ["rad_1u","Practicas Radiologicas","2026-10-30","20:40"],
      ["farm_2u","Marketing","2026-11-02","20:40"],
      ["instr_2u","Ingles","2026-11-02","20:40"],
      ["agro_2u","Emprendedurismo","2026-11-03","19:00"],
      ["cosA_1b","Etica","2026-11-03","19:00"],
      ["agro_1u","Matematica","2026-11-04","19:00"],
      ["cosA_1a","Biologia De La Piel Ii","2026-11-04","19:00"],
      ["crim_1u","Sociologia","2026-11-04","19:00"],
      ["enf_2u","Guarani","2026-11-04","20:40"],
      ["agro_2u","Produccion De Aves","2026-11-05","19:00"],
      ["cosA_2u","Informática","2026-11-05","19:00"],
      ["crim_2u","Metodologia","2026-11-05","19:00"],
      ["enf_2u","Enfermería en Salud Mental y Psiquiatría","2026-11-06","19:00"],
      ["farm_2u","Castellano","2026-11-06","19:00"],
      ["instr_2u","Castellano","2026-11-06","19:00"],
      ["rad_1u","Epidemiología","2026-11-06","19:00"],
      ["rad_2u","Castellano","2026-11-06","19:00"],
      ["instr_1u","Patología Quirúrgica","2026-11-06","20:40"],
      ["farm_1u","Castellano","2026-11-09","19:00"],
      ["instr_1u","Castellano","2026-11-09","19:00"],
      ["instr_2u","Hematología","2026-11-09","19:00"],
      ["enf_1u","Anatomía y Fisiología Humana II","2026-11-09","20:40"],
      ["rad_1u","Castellano","2026-11-09","20:40"],
      ["rad_2u","Biología","2026-11-09","20:40"],
      ["cosA_1a","Bioética","2026-11-10","20:40"],
      ["crim_1u","Medicina Legal","2026-11-10","20:40"],
      ["agro_1u","Produccion Bovina","2026-11-11","19:00"],
      ["agro_2u","Produccion Bovina","2026-11-11","19:00"],
      ["crim_2u","Practicas","2026-11-11","19:00"],
      ["farm_1u","Ingles","2026-11-11","20:40"],
      ["instr_1u","Ingles","2026-11-11","20:40"],
      ["cosA_1b","Tecnicas Cosmeticas","2026-11-12","19:00"],
      ["crim_1u","Genetica Forense","2026-11-12","19:00"],
      ["cosA_1a","Tecnicas Cosmeticas","2026-11-12","20:40"],
      ["instr_1u","Fundamentos En Instrumentacion Qx","2026-11-13","19:00"],
      ["farm_1u","Patología General","2026-11-13","20:40"],
      ];
      const buscar = db.prepare('SELECT a.id FROM asignaciones a JOIN materias m ON m.id=a.materia_id WHERE a.periodo_id=? AND a.curso_id=? AND m.nombre=?');
      const yaTiene = db.prepare("SELECT 1 FROM examenes WHERE asignacion_id=? AND tipo='Parcial'");
      const ins = db.prepare("INSERT OR IGNORE INTO examenes (id,asignacion_id,tipo,fecha,hora,aula,periodo_id,observacion,puntos_max) VALUES (?,?,'Parcial',?,?,NULL,?,NULL,20)");
      let creados = 0; const faltan = [];
      db.transaction(() => {
        cal.forEach(([curso, mat, fecha, hora], i) => {
          const a = buscar.get(per.id, curso, mat);
          if (!a) { faltan.push(curso + ' / ' + mat); return; }
          if (yaTiene.get(a.id)) return;
          ins.run('ep2_' + String(i + 1).padStart(3, '0'), a.id, fecha, hora, per.id);
          creados++;
        });
        db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_parciales_2s_2026','1')").run();
      })();
      console.log(`[Migración] Parciales 2do semestre: ${creados} exámenes cargados ✓`);
      if (faltan.length) console.warn('[Migración] Parciales 2do semestre — sin asignación para:', faltan.join('; '));
    }
  } catch (e) { console.warn('Migración parciales 2do semestre:', e.message); }
}
// ── MIGRACIÓN: calendario de Parciales Recuperatorios — 2do Semestre 2026 (2026-10-19) ──────────────────────────
// 85 exámenes tipo 'Recuperatorio' (una fila por asignación, 20 pts). Cada materia rinde en su mismo día de clase y turno
// (19:00 / 20:40). Semana 1 (02–06/11): las que ya habrán rendido el parcial ordinario sin choque. Semana 3 (16–20/11): las
// que tienen el parcial ordinario pendiente o suspendido, o rinden otro parcial esa misma noche, y su clase unificada.
// Electricidad e Introducción a la Enfermería quedan fuera. Corre una sola vez; no pisa recuperatorios ya cargados.
{
  try {
    const flag = db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_recuperatorios_2s_2026'").get();
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    if (!flag && per) {
      const cal = [ // [curso_id, materia, fecha, hora]
      ["enf_1u","Psicologia","2026-11-02","19:00"],
      ["enf_2u","Bioseguridad","2026-11-02","19:00"],
      ["farm_1u","Castellano","2026-11-02","19:00"],
      ["instr_1u","Castellano","2026-11-02","19:00"],
      ["instr_2u","Hematología","2026-11-02","19:00"],
      ["instr_2u","Enfermería Quirúrgica","2026-11-02","19:00"],
      ["rad_1u","Psicologia","2026-11-02","19:00"],
      ["enf_1u","Anatomía y Fisiología Humana II","2026-11-02","20:40"],
      ["farm_1u","Primeros Auxilios","2026-11-02","20:40"],
      ["instr_1u","Primeros Auxilios","2026-11-02","20:40"],
      ["instr_2u","Ingles","2026-11-02","20:40"],
      ["rad_1u","Castellano","2026-11-02","20:40"],
      ["rad_1u","Anatomía y Fisiología Humana II","2026-11-02","20:40"],
      ["agro_1u","Suelo y Clima","2026-11-03","19:00"],
      ["cosA_1a","Quimica","2026-11-03","19:00"],
      ["cosA_2u","Semiología de la Piel II","2026-11-03","19:00"],
      ["crim_1u","Documentologia","2026-11-03","19:00"],
      ["crim_2u","Guarani","2026-11-03","19:00"],
      ["cosA_2u","Uso De Aparatologia","2026-11-03","20:40"],
      ["crim_1u","Medicina Legal","2026-11-03","20:40"],
      ["crim_2u","Informatica","2026-11-03","20:40"],
      ["cosA_1b","Guaraní","2026-11-04","19:00"],
      ["cosA_2u","Emprendimiento Laboral","2026-11-04","19:00"],
      ["crim_1u","Sociologia","2026-11-04","19:00"],
      ["crim_2u","Practicas","2026-11-04","19:00"],
      ["enf_1u","Tecnologia En Enfermeria","2026-11-04","20:40"],
      ["enf_2u","Guarani","2026-11-04","20:40"],
      ["instr_2u","Matematica","2026-11-04","20:40"],
      ["rad_1u","Tecnicas Radiologicas","2026-11-04","20:40"],
      ["rad_2u","Matematica","2026-11-04","20:40"],
      ["agro_1u","Biologia Aplicada","2026-11-05","19:00"],
      ["cosA_1a","Castellano","2026-11-05","19:00"],
      ["cosA_1a","Guaraní","2026-11-05","19:00"],
      ["cosA_2u","Informática","2026-11-05","19:00"],
      ["crim_1u","Genetica Forense","2026-11-05","19:00"],
      ["crim_2u","Metodologia","2026-11-05","19:00"],
      ["cosA_2u","Bioquímica Aplicada A La Cosmetología","2026-11-05","20:40"],
      ["crim_1u","Fisica","2026-11-05","20:40"],
      ["crim_2u","Matematica","2026-11-05","20:40"],
      ["rad_2u","Prácticas Radiológicas","2026-11-05","20:40"],
      ["enf_1u","Castellano","2026-11-06","19:00"],
      ["enf_2u","Enfermería en Salud Mental y Psiquiatría","2026-11-06","19:00"],
      ["farm_1u","Farmacotecnia","2026-11-06","19:00"],
      ["farm_2u","Castellano","2026-11-06","19:00"],
      ["farm_2u","Guarani","2026-11-06","19:00"],
      ["instr_1u","Fundamentos En Instrumentacion Qx","2026-11-06","19:00"],
      ["instr_2u","Castellano","2026-11-06","19:00"],
      ["instr_2u","Guarani","2026-11-06","19:00"],
      ["rad_2u","Castellano","2026-11-06","19:00"],
      ["enf_1u","Epidemiologia","2026-11-06","20:40"],
      ["enf_2u","Informatica","2026-11-06","20:40"],
      ["farm_1u","Patología General","2026-11-06","20:40"],
      ["farm_2u","Informatica","2026-11-06","20:40"],
      ["instr_1u","Patología Quirúrgica","2026-11-06","20:40"],
      ["rad_1u","Practicas Radiologicas","2026-11-06","20:40"],
      ["rad_2u","Embriologia Basica","2026-11-06","20:40"],
      ["farm_2u","Quimica Organica","2026-11-16","19:00"],
      ["rad_2u","Patología Médica","2026-11-16","19:00"],
      ["farm_2u","Marketing","2026-11-16","20:40"],
      ["farm_2u","Atencion Al Cliente","2026-11-16","20:40"],
      ["rad_2u","Biología","2026-11-16","20:40"],
      ["agro_2u","Economia","2026-11-17","19:00"],
      ["agro_2u","Emprendedurismo","2026-11-17","19:00"],
      ["cosA_1b","Etica","2026-11-17","19:00"],
      ["agro_1u","Horticultura","2026-11-17","20:40"],
      ["agro_2u","Horticultura","2026-11-17","20:40"],
      ["cosA_1a","Bioética","2026-11-17","20:40"],
      ["cosA_1b","Quimica","2026-11-17","20:40"],
      ["agro_1u","Matematica","2026-11-18","19:00"],
      ["agro_1u","Produccion Bovina","2026-11-18","19:00"],
      ["agro_2u","Produccion Bovina","2026-11-18","19:00"],
      ["cosA_1a","Biologia De La Piel Ii","2026-11-18","19:00"],
      ["cosA_1b","Castellano","2026-11-18","19:00"],
      ["enf_2u","Castellano","2026-11-18","19:00"],
      ["farm_2u","Botanica Farmaceutica","2026-11-18","19:00"],
      ["instr_2u","Tecnicas Radiologicas","2026-11-18","19:00"],
      ["farm_1u","Ingles","2026-11-18","20:40"],
      ["instr_1u","Ingles","2026-11-18","20:40"],
      ["agro_2u","Matematica","2026-11-19","19:00"],
      ["agro_2u","Produccion De Aves","2026-11-19","19:00"],
      ["cosA_1b","Tecnicas Cosmeticas","2026-11-19","19:00"],
      ["agro_1u","Guarani","2026-11-19","20:40"],
      ["agro_2u","Guarani","2026-11-19","20:40"],
      ["cosA_1a","Tecnicas Cosmeticas","2026-11-19","20:40"],
      ["cosA_1b","Biologia De La Piel Ii","2026-11-19","20:40"],
      ];
      const buscar = db.prepare('SELECT a.id FROM asignaciones a JOIN materias m ON m.id=a.materia_id WHERE a.periodo_id=? AND a.curso_id=? AND m.nombre=?');
      const yaTiene = db.prepare("SELECT 1 FROM examenes WHERE asignacion_id=? AND tipo='Recuperatorio'");
      const ins = db.prepare("INSERT OR IGNORE INTO examenes (id,asignacion_id,tipo,fecha,hora,aula,periodo_id,observacion,puntos_max) VALUES (?,?,'Recuperatorio',?,?,NULL,?,NULL,20)");
      let creados = 0; const faltan = [];
      db.transaction(() => {
        cal.forEach(([curso, mat, fecha, hora], i) => {
          const a = buscar.get(per.id, curso, mat);
          if (!a) { faltan.push(curso + ' / ' + mat); return; }
          if (yaTiene.get(a.id)) return;
          ins.run('er2_' + String(i + 1).padStart(3, '0'), a.id, fecha, hora, per.id);
          creados++;
        });
        db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_recuperatorios_2s_2026','1')").run();
      })();
      console.log(`[Migración] Recuperatorios 2do semestre: ${creados} exámenes cargados ✓`);
      if (faltan.length) console.warn('[Migración] Recuperatorios 2do semestre — sin asignación para:', faltan.join('; '));
    }
  } catch (e) { console.warn('Migración recuperatorios 2do semestre:', e.message); }
}
// ── MIGRACIÓN: recuperatorios con mismo curso o mismo docente a la misma hora → la 2ª materia pasa a la semana siguiente (2026-10-19) ──
// Regla pedida por el director: el día fijado se rinde UNA materia y la otra se rinde el mismo día de la semana siguiente.
// 9 grupos de examen (10 filas; las clases unificadas se mueven juntas). Verificado: sin cruces restantes y sin caer en
// un día con parcial ordinario del mismo curso. Solo cambia la fecha de filas 'Recuperatorio' er2_* ya cargadas. Una sola vez.
try {
  if (!db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_recuperatorios_desfase_2s_2026'").get()) {
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    if (per) {
      const mover = [ // [curso_id, materia, nueva_fecha, hora]
      ["instr_2u","Enfermería Quirúrgica","2026-11-09","19:00"],
      ["rad_1u","Castellano","2026-11-09","20:40"],
      ["cosA_1a","Guaraní","2026-11-19","19:00"],
      ["farm_2u","Guarani","2026-11-13","19:00"],
      ["instr_2u","Guarani","2026-11-13","19:00"],
      ["instr_1u","Patología Quirúrgica","2026-11-13","20:40"],
      ["farm_2u","Marketing","2026-11-23","20:40"],
      ["agro_2u","Emprendedurismo","2026-11-24","19:00"],
      ["agro_1u","Matematica","2026-11-25","19:00"],
      ["agro_2u","Produccion De Aves","2026-11-26","19:00"],
      ];
      const buscar = db.prepare('SELECT a.id FROM asignaciones a JOIN materias m ON m.id=a.materia_id WHERE a.periodo_id=? AND a.curso_id=? AND m.nombre=?');
      const upd = db.prepare("UPDATE examenes SET fecha=?, hora=? WHERE asignacion_id=? AND tipo='Recuperatorio' AND id LIKE 'er2_%'");
      let movidos = 0; const faltan = [];
      db.transaction(() => {
        mover.forEach(([curso, mat, fecha, hora]) => {
          const a = buscar.get(per.id, curso, mat);
          if (!a) { faltan.push(curso + ' / ' + mat); return; }
          movidos += upd.run(fecha, hora, a.id).changes;
        });
        db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_recuperatorios_desfase_2s_2026','1')").run();
      })();
      console.log(`[Migración] Recuperatorios desfasados a la semana siguiente: ${movidos} exámenes ✓`);
      if (faltan.length) console.warn('[Migración] Recuperatorios desfase — sin asignación para:', faltan.join('; '));
    }
  }
} catch (e) { console.warn('Migración recuperatorios desfase:', e.message); }
// ── MIGRACIÓN: Finales Recuperatorios del 2do Semestre 2026 — del 04 al 15/01/2027 (2026-12-02, pedido del director) ──────
// Días hábiles SEGUIDOS (ya no «un día sí, un día no»); ningún alumno rinde 2 exámenes el mismo día. Usa el mismo generador del
// botón «Generar Recuperatorios Finales» (calcularRecuperatoriosFinales) y crea cada examen con su aviso al docente.
// Solo crea lo que falta: no pisa ni duplica finales recuperatorios ya cargados. Si algún examen no entra en el rango (p. ej. un
// alumno con más exámenes que días) NO se da por terminada: se reintenta en el próximo arranque y completa lo que falte apenas
// se corrijan los datos. Deja de intentarlo desde el 04/01/2027 (cuando ya empiezan los exámenes).
{
  try {
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    const flag = db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_recup_finales_2s_2026'").get();
    if (per && !flag && hoyPY() < '2027-01-04') {
      const r = calcularRecuperatoriosFinales(per.id, '2027-01-04', '2027-01-15');
      if (r.error) throw new Error(r.error);
      const { creados, errores } = crearRecuperatoriosFinales(r.resultado);
      console.log(`[Migración] Finales recuperatorios 2do semestre (04–15/01/2027): ${creados} exámenes creados en ${r.dias_utilizados} días ✓`);
      if (errores.length) console.warn('[Migración] Finales recuperatorios — no se crearon:', errores.join('; '));
      if (r.sin_fecha.length) {
        console.warn(`[Migración] Finales recuperatorios — ${r.sin_fecha.length} sin fecha (se reintenta en el próximo arranque):`,
          r.sin_fecha.map(s => `${s.carrera} ${s.anio}° ${s.materia}: ${s.motivo}`).join(' | '));
      } else {
        db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_recup_finales_2s_2026','1')").run();
      }
    }
  } catch (e) { console.warn('Migración finales recuperatorios 2do semestre:', e.message); }
}
// ── MIGRACIÓN: quita el aviso "Exámenes del miércoles 14/10 suspendidos" (2026-10-19) ──────────────────────────
// A pedido del director. Se desactiva igual que el botón de eliminar aviso (activo=0). NO toca la configuración
// fechas_examen_suspendidas: esos 6 exámenes siguen ocultos para docentes y alumnos hasta que se reprogramen.
try {
  if (!db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_quitar_aviso_susp_1410'").get()) {
    const r = db.prepare("UPDATE avisos SET activo=0 WHERE activo=1 AND titulo LIKE '%Exámenes del miércoles 14/10 suspendidos%'").run();
    db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_quitar_aviso_susp_1410','1')").run();
    if (r.changes) console.log(`[Migración] Aviso de exámenes suspendidos 14/10 eliminado (${r.changes}) ✓`);
  }
} catch (e) { console.warn('[Migración] quitar aviso suspendidos:', e.message); }
// ── MIGRACIÓN: calendario de EXÁMENES FINALES ORDINARIOS — 2do Semestre 2026 (2026-11-17) ──────────────────────
// 86 exámenes tipo 'final_ord' (una fila por asignación, 100 pts) del 03 al 22/12 (el 03/12 solo Bioquímica Aplicada de Cosmiatría 2.°); el 08/12 es feriado y no se toma ningún examen.
// Todos a las 19:00, máx. 7 aulas por día (clase unificada = 1 aula). Mismas exclusiones que los parciales (Electricidad e Introducción
// a la Enfermería). Calendario definido con el director el 17/11 con sus cambios y excepciones: varios exámenes se toman FUERA de su día de
// clase (hay que confirmarlos con el docente), Patología Quirúrgica (Instrumentación Quirúrgica 1°) y Patología General (Farmacia 1°) se
// rinden unificadas el 18/12, Informática (Cosmiatría 2.°) con Hematología (Instrumentación Quirúrgica 2.°) el 07/12 y Matemática de Agropecuaria 1.°
// con la de Radiología 2.° e Instrumentación Quirúrgica 2.° el 09/12 (misma fecha y hora: comparten aula), y se crea la materia Bioquímica de Radiología 2.° año (docente Angela
// Aranda, sin día de clase asignado todavía) con su examen del 21/12. Detalle en Calendario_Finales_2do_Semestre_2026.pdf.
// Solo corre una vez, solo si la asignación sigue teniendo el mismo día y turno de clase, y no pisa finales ya cargados.
// REVERTIR: la auditoría CARGA_FINALES_2S guarda las instrucciones exactas (detalle.revertir).
{
  try {
    const flag = db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_finales_2s_2026'").get();
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    if (!flag && per) {
      const cal = [ // [curso_id, materia, fecha, hora, dia de clase, turno de clase]
        ["cosA_2u","Bioquímica Aplicada A La Cosmetología","2026-12-03","19:00","Jueves",2],
        ["cosA_1a","Biologia De La Piel Ii","2026-12-04","19:00","Miércoles",1],
        ["cosA_1b","Castellano","2026-12-04","19:00","Miércoles",1],
        ["crim_1u","Sociologia","2026-12-04","19:00","Miércoles",1],
        ["crim_2u","Practicas","2026-12-04","19:00","Miércoles",1],
        ["enf_2u","Castellano","2026-12-04","19:00","Miércoles",1],
        ["farm_2u","Castellano","2026-12-04","19:00","Viernes",1],
        ["instr_2u","Castellano","2026-12-04","19:00","Viernes",1],
        ["rad_2u","Castellano","2026-12-04","19:00","Viernes",1],
        ["agro_1u","Produccion Bovina","2026-12-07","19:00","Miércoles",1],
        ["agro_2u","Produccion Bovina","2026-12-07","19:00","Miércoles",1],
        ["cosA_2u","Informática","2026-12-07","19:00","Jueves",1],
        ["enf_1u","Psicologia","2026-12-07","19:00","Lunes",1],
        ["enf_2u","Bioseguridad","2026-12-07","19:00","Lunes",1],
        ["farm_1u","Castellano","2026-12-07","19:00","Lunes",1],
        ["farm_2u","Marketing","2026-12-07","19:00","Lunes",2],
        ["instr_1u","Castellano","2026-12-07","19:00","Lunes",1],
        ["instr_2u","Hematología","2026-12-07","19:00","Lunes",1],
        ["rad_1u","Psicologia","2026-12-07","19:00","Lunes",1],
        ["rad_2u","Biología","2026-12-07","19:00","Lunes",2],
        ["agro_1u","Matematica","2026-12-09","19:00","Miércoles",1],
        ["cosA_1a","Castellano","2026-12-09","19:00","Jueves",1],
        ["cosA_1b","Guaraní","2026-12-09","19:00","Miércoles",1],
        ["cosA_2u","Emprendimiento Laboral","2026-12-09","19:00","Miércoles",1],
        ["instr_2u","Matematica","2026-12-09","19:00","Miércoles",2],
        ["rad_2u","Matematica","2026-12-09","19:00","Miércoles",2],
        ["agro_1u","Biologia Aplicada","2026-12-10","19:00","Jueves",1],
        ["agro_2u","Matematica","2026-12-10","19:00","Jueves",1],
        ["cosA_1a","Guaraní","2026-12-10","19:00","Jueves",1],
        ["cosA_1b","Tecnicas Cosmeticas","2026-12-10","19:00","Jueves",1],
        ["crim_1u","Genetica Forense","2026-12-10","19:00","Jueves",1],
        ["crim_2u","Metodologia","2026-12-10","19:00","Jueves",1],
        ["enf_1u","Anatomía y Fisiología Humana II","2026-12-11","19:00","Lunes",2],
        ["enf_2u","Informatica","2026-12-11","19:00","Viernes",2],
        ["farm_1u","Farmacotecnia","2026-12-11","19:00","Viernes",1],
        ["farm_2u","Informatica","2026-12-11","19:00","Viernes",2],
        ["instr_1u","Fundamentos En Instrumentacion Qx","2026-12-11","19:00","Viernes",1],
        ["instr_2u","Ingles","2026-12-11","19:00","Lunes",2],
        ["rad_1u","Anatomía y Fisiología Humana II","2026-12-11","19:00","Lunes",2],
        ["rad_2u","Embriologia Basica","2026-12-11","19:00","Viernes",2],
        ["agro_2u","Economia","2026-12-14","19:00","Martes",1],
        ["cosA_2u","Semiología de la Piel II","2026-12-14","19:00","Martes",1],
        ["farm_1u","Primeros Auxilios","2026-12-14","19:00","Lunes",2],
        ["farm_2u","Quimica Organica","2026-12-14","19:00","Lunes",1],
        ["instr_1u","Primeros Auxilios","2026-12-14","19:00","Lunes",2],
        ["instr_2u","Enfermería Quirúrgica","2026-12-14","19:00","Lunes",1],
        ["rad_1u","Castellano","2026-12-14","19:00","Lunes",2],
        ["rad_2u","Patología Médica","2026-12-14","19:00","Lunes",1],
        ["agro_1u","Suelo y Clima","2026-12-15","19:00","Martes",1],
        ["agro_2u","Emprendedurismo","2026-12-15","19:00","Martes",1],
        ["cosA_1a","Quimica","2026-12-15","19:00","Martes",1],
        ["cosA_1b","Etica","2026-12-15","19:00","Martes",1],
        ["crim_1u","Medicina Legal","2026-12-15","19:00","Martes",2],
        ["crim_2u","Guarani","2026-12-15","19:00","Martes",1],
        ["cosA_2u","Uso De Aparatologia","2026-12-16","19:00","Martes",2],
        ["enf_1u","Tecnologia En Enfermeria","2026-12-16","19:00","Miércoles",2],
        ["enf_2u","Guarani","2026-12-16","19:00","Miércoles",2],
        ["farm_1u","Ingles","2026-12-16","19:00","Miércoles",2],
        ["farm_2u","Botanica Farmaceutica","2026-12-16","19:00","Miércoles",1],
        ["instr_1u","Ingles","2026-12-16","19:00","Miércoles",2],
        ["instr_2u","Tecnicas Radiologicas","2026-12-16","19:00","Miércoles",1],
        ["rad_1u","Tecnicas Radiologicas","2026-12-16","19:00","Miércoles",2],
        ["agro_1u","Guarani","2026-12-17","19:00","Jueves",2],
        ["agro_2u","Guarani","2026-12-17","19:00","Jueves",2],
        ["cosA_1a","Tecnicas Cosmeticas","2026-12-17","19:00","Jueves",2],
        ["cosA_1b","Biologia De La Piel Ii","2026-12-17","19:00","Jueves",2],
        ["crim_1u","Fisica","2026-12-17","19:00","Jueves",2],
        ["crim_2u","Matematica","2026-12-17","19:00","Jueves",2],
        ["rad_2u","Prácticas Radiológicas","2026-12-17","19:00","Jueves",2],
        ["agro_2u","Produccion De Aves","2026-12-18","19:00","Jueves",1],
        ["enf_1u","Epidemiologia","2026-12-18","19:00","Viernes",2],
        ["enf_2u","Enfermería en Salud Mental y Psiquiatría","2026-12-18","19:00","Viernes",1],
        ["farm_1u","Patología General","2026-12-18","19:00","Viernes",2],
        ["farm_2u","Guarani","2026-12-18","19:00","Viernes",1],
        ["instr_1u","Patología Quirúrgica","2026-12-18","19:00","Viernes",2],
        ["instr_2u","Guarani","2026-12-18","19:00","Viernes",1],
        ["enf_1u","Castellano","2026-12-21","19:00","Viernes",1],
        ["farm_2u","Atencion Al Cliente","2026-12-21","19:00","Lunes",2],
        ["rad_1u","Practicas Radiologicas","2026-12-21","19:00","Viernes",2],
        ["agro_1u","Horticultura","2026-12-22","19:00","Martes",2],
        ["agro_2u","Horticultura","2026-12-22","19:00","Martes",2],
        ["cosA_1a","Bioética","2026-12-22","19:00","Martes",2],
        ["cosA_1b","Quimica","2026-12-22","19:00","Martes",2],
        ["crim_1u","Documentologia","2026-12-22","19:00","Martes",1],
        ["crim_2u","Informatica","2026-12-22","19:00","Martes",2],
      ];
      // Materia nueva pedida por el director: Bioquímica (Radiología 2.° año, Angela Aranda). Se crea solo si todavía no existe.
      // Queda sin día ni hora de clase (el director no los indicó): se completan después desde Horarios.
      const nueva = { carrera: 'rad', curso: 'rad_2u', materia: 'Bioquímica', codigo: 'RAD-115', docente: 'doc_aranda', fecha: '2026-12-21', hora: '19:00' };
      const buscar = db.prepare('SELECT a.id, a.dia, a.turno FROM asignaciones a JOIN materias m ON m.id=a.materia_id WHERE a.periodo_id=? AND a.curso_id=? AND m.nombre=?');
      const yaTiene = db.prepare("SELECT 1 FROM examenes WHERE asignacion_id=? AND tipo='final_ord'");
      const ins = db.prepare("INSERT OR IGNORE INTO examenes (id,asignacion_id,tipo,fecha,hora,aula,periodo_id,observacion,puntos_max) VALUES (?,?,'final_ord',?,?,NULL,?,NULL,100)");
      let creados = 0; const faltan = [], cambiaron = []; const nuevaInfo = {};
      db.transaction(() => {
        cal.forEach(([curso, mat, fecha, hora, dia, turno], i) => {
          const a = buscar.get(per.id, curso, mat);
          if (!a) { faltan.push(curso + ' / ' + mat); return; }
          if (a.dia !== dia || Number(a.turno) !== turno) { cambiaron.push(curso + ' / ' + mat); return; } // el horario de clase cambió: no se carga
          if (yaTiene.get(a.id)) return;
          ins.run('ef2_' + String(i + 1).padStart(3, '0'), a.id, fecha, hora, per.id);
          creados++;
        });
        // materia nueva + su asignación (sin horario) + notas vacías para los alumnos activos del curso + su examen
        const docOk = db.prepare('SELECT 1 FROM docentes WHERE id=?').get(nueva.docente);
        const cursoOk = db.prepare('SELECT 1 FROM cursos WHERE id=?').get(nueva.curso);
        if (docOk && cursoOk) {
          let m = db.prepare('SELECT id FROM materias WHERE carrera_id=? AND nombre=?').get(nueva.carrera, nueva.materia);
          if (!m) {
            const mid = 'm_' + Date.now() + '_bq';
            db.prepare('INSERT INTO materias (id,carrera_id,nombre,codigo,horas_semanales,anio,peso_tp,peso_parcial,peso_final,dia,turno,curso_id,docente_id,periodo_id,tipo) VALUES (?,?,?,?,4,2,25,25,50,NULL,NULL,?,?,?,?)')
              .run(mid, nueva.carrera, nueva.materia, nueva.codigo, nueva.curso, nueva.docente, per.id, 'regular');
            m = { id: mid }; nuevaInfo.materia_creada = mid;
          }
          let a = db.prepare('SELECT id FROM asignaciones WHERE periodo_id=? AND curso_id=? AND materia_id=?').get(per.id, nueva.curso, m.id);
          if (!a) {
            const aid = 'asig_' + Date.now() + '_bq';
            db.prepare('INSERT INTO asignaciones (id,docente_id,materia_id,curso_id,periodo_id,dia,turno,hora_inicio,hora_fin,aula) VALUES (?,?,?,?,?,NULL,1,?,?,NULL)')
              .run(aid, nueva.docente, m.id, nueva.curso, per.id, '19:00', '20:20');
            const als = db.prepare("SELECT id FROM alumnos WHERE curso_id=? AND estado='Activo'").all(nueva.curso);
            als.forEach((al, k) => db.prepare('INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)').run('n_' + Date.now() + '_' + k + '_bq', al.id, aid, 'Pendiente'));
            a = { id: aid }; nuevaInfo.asignacion_creada = aid; nuevaInfo.notas_creadas = als.length;
          }
          if (!yaTiene.get(a.id)) { ins.run('ef2_' + String(cal.length + 1).padStart(3, '0'), a.id, nueva.fecha, nueva.hora, per.id); creados++; }
        } else faltan.push(nueva.curso + ' / ' + nueva.materia + ' (el docente o el curso no existe)');
        db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_finales_2s_2026','1')").run();
        const revertir = ["DELETE FROM examenes WHERE id LIKE 'ef2_%' AND tipo='final_ord'"];
        if (nuevaInfo.asignacion_creada) revertir.push("DELETE FROM notas WHERE asignacion_id='" + nuevaInfo.asignacion_creada + "'", "DELETE FROM asignaciones WHERE id='" + nuevaInfo.asignacion_creada + "'");
        if (nuevaInfo.materia_creada) revertir.push("DELETE FROM materias WHERE id='" + nuevaInfo.materia_creada + "'");
        db.prepare("INSERT INTO auditoria (id,usuario_id,accion,tabla,registro_id,detalle,fecha,origen) VALUES (?,?,?,?,?,?,datetime('now','localtime'),'automatico')")
          .run('aud_ef2_' + Date.now(), 'sistema', 'CARGA_FINALES_2S', 'examenes', 'ef2_*', JSON.stringify({ creados, sin_asignacion: faltan, horario_cambiado: cambiaron, materia_nueva: nuevaInfo, revertir }));
      })();
      console.log(`[Migración] Finales 2do semestre: ${creados} exámenes cargados (03–22/12) ✓`);
      if (nuevaInfo.materia_creada || nuevaInfo.asignacion_creada) console.log('[Migración] Finales 2do semestre — materia nueva Bioquímica (Radiología 2°):', JSON.stringify(nuevaInfo));
      if (faltan.length) console.warn('[Migración] Finales 2do semestre — sin asignación para:', faltan.join('; '));
      if (cambiaron.length) console.warn('[Migración] Finales 2do semestre — cambió el día/turno de clase, no se cargó:', cambiaron.join('; '));
    }
  } catch (e) { console.warn('Migración finales 2do semestre:', e.message); }
}
// ── MIGRACIÓN: matrícula gratuita y Cosmiatría de 3 años (2026-11-09, pedido del director) ───────────────────────
// La matrícula es GRATIS: el arancel 'matricula' figuraba en Gs. 500.000 (valor incorrecto) y pasa a 0. Cosmiatría dura 3 años (6 semestres,
// antes 4); los semestres del 3.er año se crean el año que viene. Los pagos de matrícula ya registrados NO se tocan.
// REVERTIR: el monto y los semestres anteriores quedan en la auditoría (accion MATRICULA_GRATIS_COSM3).
try {
  if (!db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_matricula_gratis_cosm3_20261109'").get()) {
    const antesAr = db.prepare("SELECT id, monto FROM aranceles WHERE tipo='matricula'").all();
    const antesCar = db.prepare("SELECT id, semestres FROM carreras WHERE id IN ('cosA','cc_cosA')").all();
    db.transaction(() => {
      db.prepare("UPDATE aranceles SET monto=0, fecha_actualizacion=datetime('now','localtime') WHERE tipo='matricula'").run();
      db.prepare("UPDATE carreras SET semestres=6 WHERE id IN ('cosA','cc_cosA')").run();
      db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_matricula_gratis_cosm3_20261109','1')").run();
      db.prepare("INSERT INTO auditoria (id,usuario_id,accion,tabla,registro_id,detalle,fecha,origen) VALUES (?,?,?,?,?,?,datetime('now','localtime'),'automatico')")
        .run('aud_matgrat_' + Date.now(), 'sistema', 'MATRICULA_GRATIS_COSM3', 'aranceles', 'matricula', JSON.stringify({ aranceles_antes: antesAr, carreras_antes: antesCar }));
    })();
    console.log('[Migración] Matrícula gratis (arancel en 0) y Cosmiatría a 3 años ✓');
  }
} catch (e) { console.warn('[Migración] matrícula gratis / Cosmiatría 3 años:', e.message); }
// ── MIGRACIÓN: Cosmiatría 1°B — se invierten los recuperatorios de Guaraní y Castellano (2026-10-21, pedido del director) ──
// Guaraní pasa del miércoles 04/11 al miércoles 18/11 y Castellano (clase unificada con Enfermería 2°) del 18/11 al 04/11, ambos 19:00.
// Solo actúa si las fechas actuales son las esperadas (si el director ya las cambió a mano, no toca nada). Una sola vez.
try {
  if (!db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_cosm1b_invertir_rec_20261021'").get()) {
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    if (per) {
      const buscar = db.prepare("SELECT e.id, e.fecha FROM examenes e JOIN asignaciones a ON a.id=e.asignacion_id JOIN materias m ON m.id=a.materia_id WHERE a.periodo_id=? AND a.curso_id=? AND m.nombre=? AND e.tipo='Recuperatorio'");
      const upd = db.prepare("UPDATE examenes SET fecha=?, hora='19:00' WHERE id=?");
      // [curso, materia, fecha_actual_esperada, fecha_nueva]
      const cambios = [
        ['cosA_1b', 'Guaraní', '2026-11-04', '2026-11-18'],
        ['cosA_1b', 'Castellano', '2026-11-18', '2026-11-04'],
        ['enf_2u', 'Castellano', '2026-11-18', '2026-11-04'],
      ];
      const filas = cambios.map(([c, m, antes, nueva]) => ({ c, m, antes, nueva, ex: buscar.get(per.id, c, m) || buscar.get(per.id, c, m.normalize('NFD').replace(/[\u0300-\u036f]/g, '')) }));
      const todoEsperado = filas.every(x => x.ex && x.ex.fecha === x.antes);
      if (todoEsperado) {
        db.transaction(() => { filas.forEach(x => upd.run(x.nueva, x.ex.id)); })();
        console.log('[Migración] Cosmiatría 1°B: Guaraní → 18/11 y Castellano (con Enfermería 2°) → 04/11 ✓');
      } else {
        console.warn('[Migración] Cosmiatría 1°B: las fechas actuales no son las esperadas, no se cambió nada:', filas.map(x => `${x.c} ${x.m}=${x.ex ? x.ex.fecha : 'sin examen'}`).join('; '));
      }
      db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_cosm1b_invertir_rec_20261021','1')").run();
    }
  }
} catch (e) { console.warn('[Migración] Cosmiatría 1°B invertir:', e.message); }
// ── MIGRACIÓN: limpieza de peso de la base (2026-10-21, orden del director) ──────────────────────────────────────
// La base pesaba ~500 MB. Borra las copias exactas repetidas del Drive (misma carpeta) y los adjuntos de exámenes del 1er semestre,
// y compacta (VACUUM). Corre UNA vez, antes del respaldo de arranque, así la copia de respaldo ya sale chica. Archivo de seguridad
// de los adjuntos: ITS_SETUP/Archivo_examenes_1er_semestre (PC del director) + its_2026-10-19.db. Ver backend/limpieza_peso.js.
try {
  if (!db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_limpieza_peso_20261019'").get()) {
    const { limpiarPeso } = require('./limpieza_peso');
    const st = limpiarPeso(db);
    db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor,descripcion) VALUES ('mig_limpieza_peso_20261019',?,'Migración: limpieza de peso de la base (duplicados de Drive y adjuntos 1er semestre)')").run(JSON.stringify(st));
  }
} catch (e) { console.warn('[Migración] limpieza peso:', e.message); }
// ── MIGRACIÓN: recordatorios de examen a docentes — solo 24h y 12h antes (2026-10-06) ──
// A pedido del director: se desactivan 48h/6h/4h/3h. OJO: WA_AUTO_PAUSADO sigue en true (restricción de Meta,
// 2026-07-20), así que mientras esa bandera no se cambie NO sale ningún recordatorio automático, ni siquiera 24h/12h.
try {
  if (!db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_wa_reglas_24_12_20261006'").get()) {
    const setRegla = db.prepare("INSERT OR REPLACE INTO configuracion (clave,valor,descripcion) VALUES (?,?,?)");
    ['24h', '12h'].forEach(k => setRegla.run(`wa_regla_${k}_activa`, '1', `Regla WA ${k}`));
    ['48h', '6h', '4h', '3h'].forEach(k => setRegla.run(`wa_regla_${k}_activa`, '0', `Regla WA ${k}`));
    setRegla.run('mig_wa_reglas_24_12_20261006', '1', 'Migración: recordatorios de examen solo 24h y 12h');
    console.log('[Migración] Recordatorios de examen: solo 24h y 12h activos ✓');
  }
} catch (e) { console.warn('[Migración] Reglas WA 24h/12h:', e.message); }

// ── MIGRACIÓN: completar planillas de notas faltantes del 2do semestre (2026-10-06) ──
// Alumnos activos que se sumaron a un curso DESPUÉS de crearse sus asignaciones no tenían fila de notas en alguna
// materia del 2do semestre y no la veían en "Mis calificaciones". Se crea la fila "Pendiente" que falte.
try {
  if (!db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_notas_faltantes_2s_20261006'").get()) {
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    if (per) {
      const faltan = db.prepare(`SELECT al.id alumno_id, a.id asignacion_id FROM alumnos al
        JOIN asignaciones a ON a.curso_id=al.curso_id AND a.periodo_id=?
        WHERE al.estado='Activo' AND NOT EXISTS (SELECT 1 FROM notas n WHERE n.alumno_id=al.id AND n.asignacion_id=a.id)`).all(per.id);
      const insN = db.prepare("INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,'Pendiente')");
      db.transaction(() => {
        faltan.forEach((f, i) => insN.run('n_bf_' + Date.now() + '_' + i, f.alumno_id, f.asignacion_id));
        db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_notas_faltantes_2s_20261006','1')").run();
      })();
      console.log(`[Migración] Planillas de notas del 2do semestre completadas: ${faltan.length} filas ✓`);
    }
  }
} catch (e) { console.warn('[Migración] Notas faltantes 2S:', e.message); }
// ── MIGRACIÓN: Radiología 1° — sale Epidemiología (Agüero), entra Anatomía y Fisiología Humana II (Higuchi) ──
// La materia es la misma clase que Enfermería 1° (lunes 2da hora): se comparte como clase unificada (1 aula).
// Además se reacomodan las fechas de parciales afectadas (ver CAL). Pedido del director 2026-10-06. Corre una sola vez.
{
  try {
    const flag = db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_rad1_anatomia_20261006'").get();
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    if (!flag && per) {
      const buscar = db.prepare('SELECT a.id, a.materia_id, a.docente_id FROM asignaciones a JOIN materias m ON m.id=a.materia_id WHERE a.periodo_id=? AND a.curso_id=? AND m.nombre=?');
      const enf = buscar.get(per.id, 'enf_1u', 'Anatomía y Fisiología Humana II');
      if (enf) {
        const CAL = [ // [curso_id, materia, fecha, hora] — parciales que cambian de fecha / nuevos
          ['rad_1u', 'Castellano', '2026-11-02', '20:40'],                       // antes 09/11 (chocaba con Anatomía el mismo día)
          ['rad_1u', 'Anatomía y Fisiología Humana II', '2026-11-09', '20:40'],  // unificada con Enfermería 1° (misma fecha y hora)
        ];
        db.transaction(() => {
          const epi = buscar.get(per.id, 'rad_1u', 'Epidemiología');
          if (epi) {
            db.prepare("DELETE FROM examenes WHERE asignacion_id=? AND tipo='Parcial' AND id LIKE 'ep2_%'").run(epi.id);
            const conNotas = db.prepare(`SELECT COUNT(*) c FROM notas WHERE asignacion_id=? AND (estado!='Pendiente' OR puntaje_total IS NOT NULL OR ausente=1
              OR COALESCE(tp1,0)+COALESCE(tp2,0)+COALESCE(tp3,0)+COALESCE(tp4,0)+COALESCE(tp5,0)+COALESCE(parcial,0)+COALESCE(director_pts,0)>0)`).get(epi.id).c;
            if (conNotas) { console.warn('[Migración Rad 1°] Epidemiología tiene notas cargadas: no se elimina'); }
            else {
              eliminarAsignacionCascada(epi.id);
              if (!db.prepare('SELECT COUNT(*) c FROM asignaciones WHERE materia_id=?').get(epi.materia_id).c) { try { db.prepare('DELETE FROM materias WHERE id=?').run(epi.materia_id); } catch {} }
            }
          }
          db.prepare("INSERT OR IGNORE INTO materias (id,carrera_id,nombre,codigo,horas_semanales,anio,peso_tp,peso_parcial,peso_final) VALUES ('m_rad_ayf','rad','Anatomía y Fisiología Humana II','RAD-AYF',4,1,25,25,50)").run();
          if (!buscar.get(per.id, 'rad_1u', 'Anatomía y Fisiología Humana II')) {
            crearAsignacionConHorario({ docente_id: enf.docente_id, materia_id: 'm_rad_ayf', curso_id: 'rad_1u', periodo_id: per.id, dia: 'Lunes', turno: 2, hora_inicio: '20:40', hora_fin: '22:00' });
          }
          const updEx = db.prepare("UPDATE examenes SET fecha=?, hora=? WHERE asignacion_id=? AND tipo='Parcial'");
          const insEx = db.prepare("INSERT OR IGNORE INTO examenes (id,asignacion_id,tipo,fecha,hora,aula,periodo_id,observacion,puntos_max) VALUES (?,?,'Parcial',?,?,NULL,?,NULL,20)");
          CAL.forEach(([curso, mat, fecha, hora], i) => {
            const a = buscar.get(per.id, curso, mat);
            if (!a) { console.warn(`[Migración Rad 1°] sin asignación: ${curso} / ${mat}`); return; }
            if (db.prepare("SELECT 1 FROM examenes WHERE asignacion_id=? AND tipo='Parcial'").get(a.id)) updEx.run(fecha, hora, a.id);
            else insEx.run('ep2_r1_' + String(i + 1).padStart(2, '0'), a.id, fecha, hora, per.id);
          });
          db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_rad1_anatomia_20261006','1')").run();
        })();
        console.log('[Migración] Radiología 1°: Anatomía y Fisiología Humana II (compartida con Enfermería 1°) en lugar de Epidemiología ✓');
      }
    }
  } catch (e) { console.warn('Migración Rad 1° Anatomía:', e.message); }
}
// ── MIGRACIÓN: compactación del calendario de parciales 2do semestre (2026-10-06) ──
// A pedido del director: menos días de espera entre exámenes de un mismo curso, con las mismas reglas.
// Se mueven solo las fechas de los parciales cargados por la migración mig_parciales_2s_2026 (ids ep2_*).
// Agropecuaria, Cosmiatría 1° A, Enfermería 1° y Radiología 1° no se tocan. Corre una sola vez.
{
  try {
    const flag = db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_parciales_compactos_20261006'").get();
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    if (!flag && per) {
      const CAL = [ // [curso_id, materia, fecha, hora]
          ["farm_1u","Castellano","2026-10-12","19:00"],
          ["farm_2u","Quimica Organica","2026-10-12","19:00"],
          ["instr_1u","Castellano","2026-10-12","19:00"],
          ["instr_2u","Enfermería Quirúrgica","2026-10-12","19:00"],
          ["rad_2u","Fisiología Médica","2026-10-12","19:00"],
          ["cosA_2u","Uso De Aparatologia","2026-10-13","20:40"],
          ["crim_1u","Medicina Legal","2026-10-13","20:40"],
          ["crim_2u","Guarani","2026-10-13","19:00"],
          ["farm_1u","Ingles","2026-10-14","20:40"],
          ["instr_1u","Ingles","2026-10-14","20:40"],
          ["instr_2u","Tecnicas Radiologicas","2026-10-14","19:00"],
          ["cosA_2u","Bioquímica Aplicada A La Cosmetología","2026-10-15","20:40"],
          ["crim_2u","Matematica","2026-10-15","20:40"],
          ["enf_2u","Enfermería en Salud Mental y Psiquiatría","2026-10-16","19:00"],
          ["farm_2u","Castellano","2026-10-16","19:00"],
          ["instr_1u","Patología Quirúrgica","2026-10-16","20:40"],
          ["instr_2u","Castellano","2026-10-16","19:00"],
          ["rad_2u","Castellano","2026-10-16","19:00"],
          ["farm_1u","Primeros Auxilios","2026-10-19","20:40"],
          ["farm_2u","Atencion Al Cliente","2026-10-19","20:40"],
          ["instr_1u","Primeros Auxilios","2026-10-19","20:40"],
          ["instr_2u","Ingles","2026-10-19","20:40"],
          ["rad_2u","Biología","2026-10-19","20:40"],
          ["crim_1u","Documentologia","2026-10-20","19:00"],
          ["enf_2u","Guarani","2026-10-21","20:40"],
          ["instr_2u","Matematica","2026-10-21","20:40"],
          ["rad_2u","Matematica","2026-10-21","20:40"],
          ["crim_1u","Genetica Forense","2026-10-22","19:00"],
          ["crim_2u","Metodologia","2026-10-22","19:00"],
          ["farm_1u","Patología General","2026-10-23","20:40"],
          ["instr_1u","Fundamentos En Instrumentacion Qx","2026-10-23","19:00"],
          ["farm_2u","Marketing","2026-10-26","20:40"],
          ["instr_2u","Hematología","2026-10-26","19:00"],
          ["rad_2u","Bioquímica","2026-10-26","20:40"],
          ["cosA_2u","Semiología de la Piel II","2026-10-27","19:00"],
          ["crim_1u","Sociologia","2026-10-28","19:00"],
          ["crim_2u","Practicas","2026-10-28","19:00"],
          ["cosA_2u","Informática","2026-10-29","19:00"],
          ["farm_2u","Guarani","2026-10-30","19:00"],
          ["instr_2u","Guarani","2026-10-30","19:00"],
          ["rad_2u","Patología Médica","2026-11-02","19:00"],
          ["cosA_1b","Biologia De La Piel Ii","2026-11-05","20:40"],
      ];
      const buscar = db.prepare('SELECT a.id FROM asignaciones a JOIN materias m ON m.id=a.materia_id WHERE a.periodo_id=? AND a.curso_id=? AND m.nombre=?');
      const upd = db.prepare("UPDATE examenes SET fecha=?, hora=? WHERE asignacion_id=? AND tipo='Parcial' AND id LIKE 'ep2_%'");
      let movidos = 0; const faltan = [];
      db.transaction(() => {
        CAL.forEach(([curso, mat, fecha, hora]) => {
          const a = buscar.get(per.id, curso, mat);
          if (!a) { faltan.push(curso + ' / ' + mat); return; }
          movidos += upd.run(fecha, hora, a.id).changes;
        });
        db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_parciales_compactos_20261006','1')").run();
      })();
      console.log(`[Migración] Calendario de parciales compactado: ${movidos} exámenes reprogramados ✓`);
      if (faltan.length) console.warn('[Migración] Compactación parciales — sin asignación para:', faltan.join('; '));
    }
  } catch (e) { console.warn('Migración compactación parciales:', e.message); }
}
// ── MIGRACIÓN: Radiología 2° — cambios pedidos por el director (2026-10-07) ──
// - Se eliminan "Fisiología Médica" (Higuchi) y "Bioquímica" (Aranda) con sus parciales
// - Biología (Aranda) rinde el lunes 12/10
// - Se agrega "Prácticas Radiológicas" (Marcial Palacios), jueves 2da hora, con su parcial
// Solo se borra si la asignación no tiene notas cargadas. Corre una sola vez.
{
  try {
    const flag = db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_rad2_cambios_20261007'").get();
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    if (!flag && per) {
      const buscar = db.prepare('SELECT a.id, a.materia_id FROM asignaciones a JOIN materias m ON m.id=a.materia_id WHERE a.periodo_id=? AND a.curso_id=? AND m.nombre=?');
      const sinNotas = (id) => db.prepare(`SELECT COUNT(*) c FROM notas WHERE asignacion_id=? AND (estado!='Pendiente' OR puntaje_total IS NOT NULL OR ausente=1
        OR COALESCE(tp1,0)+COALESCE(tp2,0)+COALESCE(tp3,0)+COALESCE(tp4,0)+COALESCE(tp5,0)+COALESCE(parcial,0)+COALESCE(director_pts,0)>0)`).get(id).c === 0;
      const eliminar = (curso, nombre) => {
        const a = buscar.get(per.id, curso, nombre);
        if (!a) return;
        db.prepare("DELETE FROM examenes WHERE asignacion_id=? AND tipo='Parcial' AND id LIKE 'ep2_%'").run(a.id);
        if (!sinNotas(a.id)) { console.warn(`[Migración Rad 2°] "${nombre}" tiene notas cargadas: no se elimina`); return; }
        eliminarAsignacionCascada(a.id);
        if (!db.prepare('SELECT COUNT(*) c FROM asignaciones WHERE materia_id=?').get(a.materia_id).c) { try { db.prepare('DELETE FROM materias WHERE id=?').run(a.materia_id); } catch {} }
      };
      const pal = db.prepare("SELECT d.id FROM docentes d JOIN usuarios u ON u.id=d.usuario_id WHERE u.apellido='Palacios' LIMIT 1").get();
      if (!pal) throw new Error('docente Palacios no encontrado');
      const CAL = [ // [curso_id, materia, fecha, hora] — parciales que cambian de fecha / nuevos
        ['rad_2u', 'Biología', '2026-10-12', '20:40'],                   // primer examen de Rad. 2° (antes 19/10)
        ['rad_2u', 'Prácticas Radiológicas', '2026-10-29', '20:40'],     // materia nueva (Palacios, jueves 2da hora)
        ['farm_2u', 'Quimica Organica', '2026-11-02', '19:00'],          // antes 12/10: Aranda no puede tener 2 materias el mismo día (Biología)
      ];
      db.transaction(() => {
        eliminar('rad_2u', 'Fisiología Médica');
        eliminar('rad_2u', 'Bioquímica');
        db.prepare("INSERT OR IGNORE INTO materias (id,carrera_id,nombre,codigo,horas_semanales,anio,peso_tp,peso_parcial,peso_final) VALUES ('m_rad2_practicas','rad','Prácticas Radiológicas','RAD-PRAC2',4,2,25,25,50)").run();
        if (!buscar.get(per.id, 'rad_2u', 'Prácticas Radiológicas')) {
          crearAsignacionConHorario({ docente_id: pal.id, materia_id: 'm_rad2_practicas', curso_id: 'rad_2u', periodo_id: per.id, dia: 'Jueves', turno: 2, hora_inicio: '20:40', hora_fin: '22:00' });
        }
        const updEx = db.prepare("UPDATE examenes SET fecha=?, hora=? WHERE asignacion_id=? AND tipo='Parcial'");
        const insEx = db.prepare("INSERT OR IGNORE INTO examenes (id,asignacion_id,tipo,fecha,hora,aula,periodo_id,observacion,puntos_max) VALUES (?,?,'Parcial',?,?,NULL,?,NULL,20)");
        CAL.forEach(([curso, mat, fecha, hora], i) => {
          const a = buscar.get(per.id, curso, mat);
          if (!a) { console.warn(`[Migración Rad 2°] sin asignación: ${curso} / ${mat}`); return; }
          if (db.prepare("SELECT 1 FROM examenes WHERE asignacion_id=? AND tipo='Parcial'").get(a.id)) updEx.run(fecha, hora, a.id);
          else insEx.run('ep2_r2_' + String(i + 1).padStart(2, '0'), a.id, fecha, hora, per.id);
        });
        db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_rad2_cambios_20261007','1')").run();
      })();
      console.log('[Migración] Radiología 2°: sin Fisiología Médica ni Bioquímica; con Prácticas Radiológicas (Palacios) ✓');
    }
  } catch (e) { console.warn('Migración Rad 2° cambios:', e.message); }
}
// ── MIGRACIÓN: Radiología 1° — parciales más seguidos (2026-10-12) ──
// Pedido del director: Radiología 1° rendía el 12/10 y recién el 28/10. Cada examen va su día y hora de clase;
// Anatomía II es clase unificada con Enfermería 1° (se mueven los dos). Corre una sola vez.
{
  try {
    const flag = db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_rad1_compacto_20261012'").get();
    const per = db.prepare("SELECT id FROM periodos WHERE anio=2026 AND semestre=2").get();
    if (!flag && per) {
      const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
      const CAL = [ // [curso_id, materia, fecha, hora]
        ['rad_1u', 'Practicas Radiologicas', '2026-10-30', '20:40'], // 16/10 → 30/10 (movido en prod el 19/10; así una base nueva queda igual)
        ['rad_1u', 'Castellano', '2026-10-19', '20:40'],
        ['rad_1u', 'Tecnicas Radiologicas', '2026-10-21', '20:40'],
        ['rad_1u', 'Anatomía y Fisiología Humana II', '2026-10-26', '20:40'],
        ['enf_1u', 'Anatomía y Fisiología Humana II', '2026-10-26', '20:40'], // unificada con Rad. 1°
      ];
      const asigs = db.prepare('SELECT a.id, a.curso_id, m.nombre FROM asignaciones a JOIN materias m ON m.id=a.materia_id WHERE a.periodo_id=?').all(per.id);
      const upd = db.prepare("UPDATE examenes SET fecha=?, hora=? WHERE asignacion_id=? AND tipo='Parcial'");
      let movidos = 0; const faltan = [];
      db.transaction(() => {
        CAL.forEach(([curso, mat, fecha, hora]) => {
          const a = asigs.find(x => x.curso_id === curso && norm(x.nombre) === norm(mat));
          if (!a) { faltan.push(curso + ' / ' + mat); return; }
          movidos += upd.run(fecha, hora, a.id).changes;
        });
        db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_rad1_compacto_20261012','1')").run();
      })();
      console.log(`[Migración] Radiología 1° compactada: ${movidos} parciales reprogramados ✓`);
      if (faltan.length) console.warn('[Migración] Rad 1° compacto — sin asignación para:', faltan.join('; '));
    }
  } catch (e) { console.warn('Migración Rad 1° compacto:', e.message); }
}
// ── MIGRACIÓN: planillas de notas faltantes (2026-10-15) ──
// Alumnos dados de alta por QR / aprobación después de crearse el 2do semestre no recibieron sus planillas de notas del
// semestre en curso (solo se creaban para el período activo) y entraban con notas y asistencia en blanco. Se crean las que
// falten para todos los alumnos activos con curso. Idempotente; corre una sola vez.
try {
  if (!db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_notas_faltantes_20261015'").get()) {
    let creadas = 0;
    db.transaction(() => {
      db.prepare("SELECT id, curso_id FROM alumnos WHERE estado='Activo' AND curso_id IS NOT NULL").all()
        .forEach(a => { creadas += crearNotasPendientes(a.id, a.curso_id); });
      db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_notas_faltantes_20261015','1')").run();
    })();
    console.log(`[Migración] Planillas de notas faltantes completadas: ${creadas} filas ✓`);
  }
} catch (e) { console.warn('[Migración] Notas faltantes 20261015:', e.message); }
// ── MIGRACIÓN: exámenes finales ordinarios julio 2026 ────────────────────────
{
  const insEx = db.prepare(`INSERT OR IGNORE INTO examenes(id,asignacion_id,tipo,fecha,hora,aula,periodo_id,puntos_max)
    VALUES(?,?,?,?,?,NULL,?,100)`);
  const exams = [
    ['ex_ford_asig_doc_gimenez_CON_104_cont_1u','asig_doc_gimenez_CON_104_cont_1u','final_ord','2026-07-10','20:40',1],
    ['ex_ford_asig_doc_sharp_CON_105_cont_1u','asig_doc_sharp_CON_105_cont_1u','final_ord','2026-07-17','19:00',1],
    ['ex_ford_asig_doc_rojas_ENF_102_enf_1u','asig_doc_rojas_ENF_102_enf_1u','final_ord','2026-07-10','20:40',1],
    ['ex_ford_asig_doc_rojas_RAD_102_rad_1u','asig_doc_rojas_RAD_102_rad_1u','final_ord','2026-07-10','20:40',1],
    ['ex_ford_asig_doc_carrillo_ENF_105_enf_1u','asig_doc_carrillo_ENF_105_enf_1u','final_ord','2026-07-17','19:00',1],
    ['ex_ford_asig_doc_carrillo_RAD_105_rad_1u','asig_doc_carrillo_RAD_105_rad_1u','final_ord','2026-07-17','19:00',1],
    ['ex_ford_asig_doc_aguero_FAR_103_farm_1u','asig_doc_aguero_FAR_103_farm_1u','final_ord','2026-07-10','19:00',1],
    ['ex_ford_asig_doc_aguero_IQ_103_instr_1u','asig_doc_aguero_IQ_103_instr_1u','final_ord','2026-07-10','19:00',1],
    ['ex_ford_asig_doc_carrillo_FAR_105_farm_1u','asig_doc_carrillo_FAR_105_farm_1u','final_ord','2026-07-17','20:40',1],
    ['ex_ford_asig_doc_carrillo_IQ_105_instr_1u','asig_doc_carrillo_IQ_105_instr_1u','final_ord','2026-07-17','20:40',1],
    ['ex_ford_asig_doc_ayala_n_FAR_201_farm_2u','asig_doc_ayala_n_FAR_201_farm_2u','final_ord','2026-07-10','19:00',1],
    ['ex_ford_asig_doc_aguero_FAR_202_farm_2u','asig_doc_aguero_FAR_202_farm_2u','final_ord','2026-07-17','20:40',1],
    ['ex_ford_asig_doc_natalia_IQ_203_instr_2u','asig_doc_natalia_IQ_203_instr_2u','final_ord','2026-07-10','20:40',1],
    ['ex_ford_asig_doc_palacios_RAD_203_rad_2u','asig_doc_palacios_RAD_203_rad_2u','final_ord','2026-07-10','20:40',1],
    ['ex_ford_asig_doc_natalia_RAD_204_rad_2u','asig_doc_natalia_RAD_204_rad_2u','final_ord','2026-07-17','19:00',1],
    ['ex_ford_asig_iq205_2u','asig_iq205_2u','final_ord','2026-07-17','19:00',1],
    ['ex_ford_asig_enf204_2u','asig_enf204_2u','final_ord','2026-07-10','20:40',1],
    ['ex_ford_asig_enf205_2u','asig_enf205_2u','final_ord','2026-07-17','19:00',1],
    ['ex_ford_asig_doc_carmona_AGR_102_agro_1u','asig_doc_carmona_AGR_102_agro_1u','final_ord','2026-07-07','19:00',1],
    ['ex_ford_asig_doc_alum_AGR_103_agro_1u','asig_doc_alum_AGR_103_agro_1u','final_ord','2026-07-14','20:40',1],
    ['ex_ford_asig_doc_alum_CRM_103_crim_1u','asig_doc_alum_CRM_103_crim_1u','final_ord','2026-07-14','20:40',1],
    ['ex_ford_asig_doc_gimenez_AGR_201_agro_2u','asig_doc_gimenez_AGR_201_agro_2u','final_ord','2026-07-07','19:00',1],
    ['ex_ford_asig_doc_gimenez_AGR_202_agro_2u','asig_doc_gimenez_AGR_202_agro_2u','final_ord','2026-07-14','20:40',1],
    ['ex_ford_asig_doc_ayala_n_COS_102_cosA_1a','asig_doc_ayala_n_COS_102_cosA_1a','final_ord','2026-07-07','20:40',1],
    ['ex_ford_asig_doc_carballo_COS_103_cosA_1a','asig_doc_carballo_COS_103_cosA_1a','final_ord','2026-07-14','19:00',1],
    ['ex_ford_asig_cos107_1a','asig_cos107_1a','final_ord','2026-07-21','19:00',1],
    ['ex_ford_asig_doc_higuchi_COS_101_cosA_1b','asig_doc_higuchi_COS_101_cosA_1b','final_ord','2026-07-07','19:00',1],
    ['ex_ford_asig_doc_carballo_COS_103_cosA_1b','asig_doc_carballo_COS_103_cosA_1b','final_ord','2026-07-14','20:40',1],
    ['ex_ford_asig_cos107_1b','asig_cos107_1b','final_ord','2026-07-21','20:40',1],
    ['ex_ford_asig_doc_ayala_n_COS_202_cosA_2u','asig_doc_ayala_n_COS_202_cosA_2u','final_ord','2026-07-07','19:00',1],
    ['ex_ford_asig_doc_rojas_COS_203_cosA_2u','asig_doc_rojas_COS_203_cosA_2u','final_ord','2026-07-14','20:40',1],
    ['ex_ford_asig_doc_ocampos_CRM_101_crim_1u','asig_doc_ocampos_CRM_101_crim_1u','final_ord','2026-07-07','19:00',1],
    ['ex_ford_asig_doc_dominguez_CRM_203_crim_2u','asig_doc_dominguez_CRM_203_crim_2u','final_ord','2026-07-07','19:00',1],
    ['ex_ford_asig_doc_mareco_ELC_201_elec_2u','asig_doc_mareco_ELC_201_elec_2u','final_ord','2026-07-07','19:00',1],
    ['ex_ford_asig_doc_mareco_ELC_202_elec_2u','asig_doc_mareco_ELC_202_elec_2u','final_ord','2026-07-14','20:40',1],
    ['ex_ford_asig_crm205_2u','asig_crm205_2u','final_ord','2026-07-14','20:40',1],
    ['ex_ford_asig_doc_gimenez_AGR_104_agro_1u','asig_doc_gimenez_AGR_104_agro_1u','final_ord','2026-07-09','19:00',1],
    ['ex_ford_asig_doc_gimenez_AGR_105_agro_1u','asig_doc_gimenez_AGR_105_agro_1u','final_ord','2026-07-16','20:40',1],
    ['ex_ford_asig_doc_gimenez_AGR_204_agro_2u','asig_doc_gimenez_AGR_204_agro_2u','final_ord','2026-07-16','20:40',1],
    ['ex_ford_asig_doc_carmona_AGR_203_agro_2u','asig_doc_carmona_AGR_203_agro_2u','final_ord','2026-07-09','19:00',1],
    ['ex_ford_asig_doc_higuchi_COS_101_cosA_1a','asig_doc_higuchi_COS_101_cosA_1a','final_ord','2026-07-09','19:00',1],
    ['ex_ford_asig_doc_rojas_COS_105_cosA_1a','asig_doc_rojas_COS_105_cosA_1a','final_ord','2026-07-16','20:40',1],
    ['ex_ford_asig_doc_valenz_COS_105_cosA_1b','asig_doc_valenz_COS_105_cosA_1b','final_ord','2026-07-09','19:00',1],
    ['ex_ford_asig_doc_espinola_COS_106_cosA_1b','asig_doc_espinola_COS_106_cosA_1b','final_ord','2026-07-16','20:40',1],
    ['ex_ford_asig_doc_carballo_COS_204_cosA_2u','asig_doc_carballo_COS_204_cosA_2u','final_ord','2026-07-09','20:40',1],
    ['ex_ford_asig_doc_carballo_COS_205_cosA_2u','asig_doc_carballo_COS_205_cosA_2u','final_ord','2026-07-16','19:00',1],
    ['ex_ford_asig_doc_dominguez_CRM_104_crim_1u','asig_doc_dominguez_CRM_104_crim_1u','final_ord','2026-07-09','19:00',1],
    ['ex_ford_asig_doc_dominguez_CRM_202_crim_2u','asig_doc_dominguez_CRM_202_crim_2u','final_ord','2026-07-09','19:00',1],
    ['ex_ford_asig_doc_sharp_CRM_105_crim_1u','asig_doc_sharp_CRM_105_crim_1u','final_ord','2026-07-16','20:40',1],
    ['ex_ford_asig_doc_dominguez_CRM_201_crim_2u','asig_doc_dominguez_CRM_201_crim_2u','final_ord','2026-07-16','20:40',1],
    ['ex_ford_asig_doc_mareco_ELC_204_elec_2u','asig_doc_mareco_ELC_204_elec_2u','final_ord','2026-07-09','19:00',1],
    ['ex_ford_asig_doc_mareco_ELC_205_elec_2u','asig_doc_mareco_ELC_205_elec_2u','final_ord','2026-07-16','20:40',1],
    ['ex_ford_asig_doc_jimenez_AGR_101_agro_1u','asig_doc_jimenez_AGR_101_agro_1u','final_ord','2026-07-22','19:00',1],
    ['ex_ford_asig_doc_jimenez_AGR_205_agro_2u','asig_doc_jimenez_AGR_205_agro_2u','final_ord','2026-07-22','19:00',1],
    ['ex_ford_asig_doc_jimenez_ELC_203_elec_2u','asig_doc_jimenez_ELC_203_elec_2u','final_ord','2026-07-22','19:00',1],
    ['ex_ford_asig_doc_perez_CON_102_cont_1u','asig_doc_perez_CON_102_cont_1u','final_ord','2026-07-22','19:00',1],
    ['ex_ford_asig_doc_perez_CRM_102_crim_1u','asig_doc_perez_CRM_102_crim_1u','final_ord','2026-07-22','19:00',1],
    ['ex_ford_asig_doc_gimenez_CON_103_cont_1u','asig_doc_gimenez_CON_103_cont_1u','final_ord','2026-07-08','20:40',1],
    ['ex_ford_asig_doc_espinola_COS_104_cosA_1a','asig_doc_espinola_COS_104_cosA_1a','final_ord','2026-07-22','19:00',1],
    ['ex_ford_asig_doc_torales_COS_201_cosA_2u','asig_doc_torales_COS_201_cosA_2u','final_ord','2026-07-22','19:00',1],
    ['ex_ford_asig_doc_aranda_CRM_204_crim_2u','asig_doc_aranda_CRM_204_crim_2u','final_ord','2026-07-22','19:00',1],
    ['ex_ford_asig_doc_romero_ENF_103_enf_1u','asig_doc_romero_ENF_103_enf_1u','final_ord','2026-07-08','20:40',1],
    ['ex_ford_asig_doc_romero_RAD_103_rad_1u','asig_doc_romero_RAD_103_rad_1u','final_ord','2026-07-08','20:40',1],
    ['ex_ford_asig_doc_carrillo_ENF_203_enf_2u','asig_doc_carrillo_ENF_203_enf_2u','final_ord','2026-07-08','20:40',1],
    ['ex_ford_asig_doc_carrillo_FAR_205_farm_2u','asig_doc_carrillo_FAR_205_farm_2u','final_ord','2026-07-08','20:40',1],
    ['ex_ford_asig_doc_villar_FAR_102_farm_1u','asig_doc_villar_FAR_102_farm_1u','final_ord','2026-07-08','20:40',1],
    ['ex_ford_asig_doc_villar_IQ_102_instr_1u','asig_doc_villar_IQ_102_instr_1u','final_ord','2026-07-08','20:40',1],
    ['ex_ford_asig_doc_gonzalez_IQ_204_instr_2u','asig_doc_gonzalez_IQ_204_instr_2u','final_ord','2026-07-08','20:40',1],
    ['ex_ford_asig_doc_aranda_RAD_201_rad_2u','asig_doc_aranda_RAD_201_rad_2u','final_ord','2026-07-08','20:40',1],
    ['ex_ford_asig_cos102_cosA_1b','asig_cos102_cosA_1b','final_ord','2026-07-22','19:00',1],
    ['ex_ford_asig_doc_jimenez_CON_101_cont_1u','asig_doc_jimenez_CON_101_cont_1u','final_ord','2026-07-13','19:00',1],
    ['ex_ford_asig_doc_jimenez_FAR_203_farm_2u','asig_doc_jimenez_FAR_203_farm_2u','final_ord','2026-07-13','19:00',1],
    ['ex_ford_asig_doc_higuchi_ENF_101_enf_1u','asig_doc_higuchi_ENF_101_enf_1u','final_ord','2026-07-13','20:40',1],
    ['ex_ford_asig_doc_higuchi_RAD_101_rad_1u','asig_doc_higuchi_RAD_101_rad_1u','final_ord','2026-07-13','20:40',1],
    ['ex_ford_asig_doc_ayala_a_ENF_104_enf_1u','asig_doc_ayala_a_ENF_104_enf_1u','final_ord','2026-07-20','19:00',1],
    ['ex_ford_asig_doc_ayala_a_RAD_104_rad_1u','asig_doc_ayala_a_RAD_104_rad_1u','final_ord','2026-07-20','19:00',1],
    ['ex_ford_asig_doc_romero_ENF_201_enf_2u','asig_doc_romero_ENF_201_enf_2u','final_ord','2026-07-13','19:00',1],
    ['ex_ford_asig_doc_ayala_a_ENF_202_enf_2u','asig_doc_ayala_a_ENF_202_enf_2u','final_ord','2026-07-20','20:40',1],
    ['ex_ford_asig_doc_rojas_FAR_101_farm_1u','asig_doc_rojas_FAR_101_farm_1u','final_ord','2026-07-13','20:40',1],
    ['ex_ford_asig_doc_rojas_IQ_101_instr_1u','asig_doc_rojas_IQ_101_instr_1u','final_ord','2026-07-13','20:40',1],
    ['ex_ford_asig_doc_aranda_FAR_104_farm_1u','asig_doc_aranda_FAR_104_farm_1u','final_ord','2026-07-20','19:00',1],
    ['ex_ford_asig_doc_aranda_IQ_104_instr_1u','asig_doc_aranda_IQ_104_instr_1u','final_ord','2026-07-20','19:00',1],
    ['ex_ford_asig_doc_aranda_FAR_204_farm_2u','asig_doc_aranda_FAR_204_farm_2u','final_ord','2026-07-20','20:40',1],
    ['ex_ford_asig_doc_alum_IQ_201_instr_2u','asig_doc_alum_IQ_201_instr_2u','final_ord','2026-07-13','20:40',1],
    ['ex_ford_asig_doc_rojas_IQ_202_instr_2u','asig_doc_rojas_IQ_202_instr_2u','final_ord','2026-07-20','19:00',1],
    ['ex_ford_asig_doc_higuchi_RAD_202_rad_2u','asig_doc_higuchi_RAD_202_rad_2u','final_ord','2026-07-13','19:00',1],
    ['ex_ford_asig_doc_palacios_RAD_205_rad_2u','asig_doc_palacios_RAD_205_rad_2u','final_ord','2026-07-20','20:40',1],
  ];
  const ins = db.transaction(() => { for (const e of exams) insEx.run(...e); });
  ins();
}
// ── MIGRACIÓN: normalizar tipos de examen al estilo técnico ─────────────────
{
  db.prepare(`UPDATE examenes SET tipo='final_ord'           WHERE tipo='Final'`).run();
  db.prepare(`UPDATE examenes SET tipo='final_recuperatorio' WHERE tipo='Final Recuperatorio'`).run();
  db.prepare(`UPDATE examenes SET tipo='complementario'      WHERE tipo='Complementario'`).run();
  db.prepare(`UPDATE examenes SET tipo='extraordinario'      WHERE tipo='Extraordinario'`).run();
}
// ────────────────────────────────────────────────────────────────────────────

// Tablas auxiliares del bot (si no existen se crean aquí)
try {
  db.prepare(`CREATE TABLE IF NOT EXISTS wa_consultas (
    id TEXT PRIMARY KEY, numero TEXT, nombre TEXT, tipo TEXT,
    alumno_id TEXT, carrera_nombre TEXT, anio TEXT, ci TEXT,
    consulta TEXT, estado TEXT DEFAULT 'pendiente', fecha TEXT
  )`).run();
} catch(e) { console.warn('[Migración] wa_consultas:', e.message); }
try {
  db.prepare(`CREATE TABLE IF NOT EXISTS interesados_bot (
    id TEXT PRIMARY KEY, nombre TEXT, telefono TEXT,
    carrera_id TEXT, carrera_nombre TEXT, estado TEXT DEFAULT 'nuevo', fecha TEXT DEFAULT (datetime('now','localtime'))
  )`).run();
} catch(e) { console.warn('[Migración] interesados_bot:', e.message); }

// ── MIGRACIÓN: ampliar CHECK constraint de aranceles.tipo ────────────────────
try {
  const arancelSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='aranceles'").get()?.sql || '';
  const tiposNuevos = ['parcial_recuperatorio','final_ordinario','final_recuperatorio','complementario'];
  const necesitaMigracion = tiposNuevos.some(t => !arancelSql.includes(t));
  if (necesitaMigracion) {
    db.exec(`
      PRAGMA foreign_keys=OFF;
      CREATE TABLE IF NOT EXISTS aranceles_new (
        id TEXT PRIMARY KEY,
        concepto TEXT NOT NULL,
        monto INTEGER NOT NULL DEFAULT 0,
        tipo TEXT NOT NULL DEFAULT 'cuota' CHECK(tipo IN (
          'matricula','cuota','parcial','parcial_recuperatorio',
          'final','final_ordinario','final_recuperatorio',
          'complementario','extraordinario','certificado','otro'
        )),
        carrera_id TEXT REFERENCES carreras(id),
        descripcion TEXT,
        anio INTEGER,
        activo INTEGER NOT NULL DEFAULT 1,
        fecha_actualizacion TEXT DEFAULT (date('now'))
      );
      INSERT OR IGNORE INTO aranceles_new SELECT
        id, concepto, monto, tipo, carrera_id, descripcion, anio,
        COALESCE(activo,1), COALESCE(fecha_actualizacion, date('now'))
      FROM aranceles;
      DROP TABLE aranceles;
      ALTER TABLE aranceles_new RENAME TO aranceles;
      PRAGMA foreign_keys=ON;
    `);
    console.log('[Migración] aranceles.tipo CHECK constraint ampliado ✓');
  }
} catch(e) { console.warn('[Migración] aranceles constraint:', e.message); }

// ── MIGRACIÓN: ampliar CHECK constraint de avisos.destinatario (agrega 'director') ──
// Necesario para que el watchdog de WhatsApp pueda avisar solo al director sin que el
// aviso también le aparezca a todos los docentes/alumnos.
try {
  const avisosSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='avisos'").get()?.sql || '';
  if (avisosSql && !avisosSql.includes("'director'")) {
    db.exec(`
      PRAGMA foreign_keys=OFF;
      CREATE TABLE IF NOT EXISTS avisos_new (
        id TEXT PRIMARY KEY,
        titulo TEXT NOT NULL,
        contenido TEXT NOT NULL,
        tipo TEXT NOT NULL DEFAULT 'info' CHECK(tipo IN ('info','urgente','examen','administrativo')),
        fijado INTEGER NOT NULL DEFAULT 0,
        activo INTEGER NOT NULL DEFAULT 1,
        destinatario TEXT NOT NULL DEFAULT 'todos' CHECK(destinatario IN ('todos','docentes','alumnos','director')),
        usuario_id TEXT NOT NULL REFERENCES usuarios(id),
        fecha_creacion TEXT NOT NULL DEFAULT (datetime('now')),
        sede_id TEXT DEFAULT 'pjc'
      );
      INSERT OR IGNORE INTO avisos_new SELECT
        id, titulo, contenido, tipo, fijado, activo, destinatario, usuario_id,
        fecha_creacion, COALESCE(sede_id,'pjc')
      FROM avisos;
      DROP TABLE avisos;
      ALTER TABLE avisos_new RENAME TO avisos;
      PRAGMA foreign_keys=ON;
    `);
    console.log('[Migración] avisos.destinatario CHECK constraint ampliado (+ director) ✓');
  }
} catch(e) { console.warn('[Migración] avisos constraint:', e.message); }

// ── MIGRACIÓN DE DATOS: avisos de "Conflicto de horario detectado" que llegaron
// a todos por error ── Bug: se insertaban sin destinatario, cayendo en el default
// 'todos' → le aparecían a alumnos y docentes en vez de solo al director. El
// código ya se corrigió para usar destinatario='director'; esto repara los que
// ya se habían creado antes del fix.
try {
  const rConf = db.prepare("UPDATE avisos SET destinatario='director' WHERE titulo='⚠ Conflicto de horario detectado' AND destinatario!='director'").run();
  if (rConf.changes) console.log(`[Migración] ${rConf.changes} aviso(s) de conflicto de horario corregidos a destinatario='director' ✓`);
} catch(e) { console.warn('[Migración] avisos conflicto horario:', e.message); }

// ── MIGRACIÓN: borra los avisos fijados de "Conflicto de horario detectado" generados al importar el
// 2do semestre (2026-10-01). Una sola vez; los que se generen después por cambios manuales siguen apareciendo.
try {
  if (!db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_borrar_avisos_conflicto_2s'").get()) {
    const r = db.prepare("DELETE FROM avisos WHERE titulo='⚠ Conflicto de horario detectado'").run();
    db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_borrar_avisos_conflicto_2s','1')").run();
    if (r.changes) console.log(`[Migración] ${r.changes} aviso(s) de conflicto de horario eliminados ✓`);
  }
} catch(e) { console.warn('[Migración] borrar avisos conflicto:', e.message); }

// ── MIGRACIÓN DE DATOS: restaura notas perdidas por bug de cache vacio en updN ──
// Ver commit 5e1d7c1: guardar una nota sin haber cargado antes la grilla completa
// mandaba la fila entera con campos ausentes como '', que el backend guardaba como
// NULL, borrando valores reales ya cargados. Detectados 90 casos via auditoria
// (comparando el valor antes/despues de cada UPDATE_NOTA); esta migracion solo
// restaura los 49 que SIGUEN vacios ahora mismo -- si un docente ya volvio a
// cargar el valor a mano mientras tanto, se detecta (campo ya no esta en NULL)
// y se saltea sin tocarlo. Nunca resta puntos ni pisa un valor existente.
try {
  const yaAplicada = db.prepare("SELECT valor FROM configuracion WHERE clave='migracion_restaurar_notas_2026_07'").get();
  if (!yaAplicada) {
    const { calcularPuntaje } = require('./db');
    const restauraciones = [
      { alumno_id: 'a_1778458688838_x6f', asignacion_id: 'asig_doc_sharp_CON_105_cont_1u', campo: 'parcial', valor: 0 },
      { alumno_id: 'a_1778458688838_x6f', asignacion_id: 'asig_doc_sharp_CON_105_cont_1u', campo: 'tp1', valor: 5 },
      { alumno_id: 'a_1778459610968_zkn', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', campo: 'parcial', valor: 0 },
      { alumno_id: 'a_1778460585799_94w', asignacion_id: 'asig_doc_aguero_IQ_103_instr_1u', campo: 'tp4', valor: 5 },
      { alumno_id: 'a_1778446683571_30r', asignacion_id: 'asig_doc_jimenez_FAR_203_farm_2u', campo: 'tp4', valor: 4 },
      { alumno_id: 'a_1778446682734_lce', asignacion_id: 'asig_doc_jimenez_FAR_203_farm_2u', campo: 'tp4', valor: 4 },
      { alumno_id: 'a_1778617100280_pbz', asignacion_id: 'asig_doc_valenz_COS_105_cosA_1b', campo: 'tp2', valor: 0 },
      { alumno_id: 'a_1778617162855_1wq', asignacion_id: 'asig_doc_valenz_COS_105_cosA_1b', campo: 'tp2', valor: 0 },
      { alumno_id: 'a_1778446814694_0lm', asignacion_id: 'asig_doc_aranda_RAD_201_rad_2u', campo: 'tp1', valor: 15 },
      { alumno_id: 'a_1778446814694_0lm', asignacion_id: 'asig_doc_aranda_RAD_201_rad_2u', campo: 'tp1', valor: 1 },
      { alumno_id: 'a_1778460586676_y35', asignacion_id: 'asig_doc_aranda_IQ_104_instr_1u', campo: 'tp1', valor: 16 },
      { alumno_id: 'a_1779838845888', asignacion_id: 'asig_doc_perez_CRM_102_crim_1u', campo: 'tp2', valor: 0 },
      { alumno_id: 'a_1778458752721_kbn', asignacion_id: 'asig_doc_perez_CRM_102_crim_1u', campo: 'parcial', valor: 9 },
      { alumno_id: 'a_1778458752063_gz5', asignacion_id: 'asig_doc_perez_CRM_102_crim_1u', campo: 'parcial', valor: 5 },
      { alumno_id: 'a_1778617162791_8yy', asignacion_id: 'asig_cos102_cosA_1b', campo: 'parcial', valor: 20 },
      { alumno_id: 'a_1778617161775_gsp', asignacion_id: 'asig_doc_espinola_COS_106_cosA_1b', campo: 'parcial', valor: 8 },
      { alumno_id: 'a_imp_81_09qy', asignacion_id: 'asig_doc_carballo_COS_103_cosA_1a', campo: 'parcial', valor: 16 },
      { alumno_id: 'a_imp_35_k46t', asignacion_id: 'asig_doc_carballo_COS_103_cosA_1a', campo: 'parcial', valor: 20 },
      { alumno_id: 'a_1778443281108_u8o', asignacion_id: 'asig_doc_carballo_COS_204_cosA_2u', campo: 'tp1', valor: 1 },
      { alumno_id: 'a_1778617162536_foq', asignacion_id: 'asig_cos102_cosA_1b', campo: 'parcial', valor: 19 },
      { alumno_id: 'a_1778443281792_aby', asignacion_id: 'asig_doc_carballo_COS_205_cosA_2u', campo: 'tp3', valor: 5 },
      { alumno_id: 'a_1778446682809_8s2', asignacion_id: 'asig_doc_carrillo_FAR_205_farm_2u', campo: 'parcial', valor: 20 },
      { alumno_id: 'a_1779323444008', asignacion_id: 'asig_doc_higuchi_COS_101_cosA_1a', campo: 'parcial', valor: 20 },
      { alumno_id: 'a_1778446787609_p2q', asignacion_id: 'asig_doc_natalia_IQ_203_instr_2u', campo: 'parcial', valor: 15 },
      { alumno_id: 'a_1778458751006_376', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 0 },
      { alumno_id: 'a_1781566133474', asignacion_id: 'asig_doc_gimenez_CON_103_cont_1u', campo: 'parcial', valor: 17 },
      { alumno_id: 'a_1778458752853_ue0', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 13 },
      { alumno_id: 'a_1779834471242', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 15 },
      { alumno_id: 'a_1778458751141_6ue', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 20 },
      { alumno_id: 'a_1778458752653_17v', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 19 },
      { alumno_id: 'a_1778458752589_4o1', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 16 },
      { alumno_id: 'a_1779834464558', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 16 },
      { alumno_id: 'a_1778458752261_jo3', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 17 },
      { alumno_id: 'a_1778458751996_dyy', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 20 },
      { alumno_id: 'a_1778458751071_249', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 19 },
      { alumno_id: 'a_1778458751204_apl', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 18 },
      { alumno_id: 'a_1779834475495', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 13 },
      { alumno_id: 'a_1778458751271_356', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 11 },
      { alumno_id: 'a_1778458751602_gg6', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 19 },
      { alumno_id: 'a_1778458752131_ro1', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 17 },
      { alumno_id: 'a_1780526717517', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 12 },
      { alumno_id: 'a_1778458751800_y7v', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 10 },
      { alumno_id: 'a_1778458752721_kbn', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 18 },
      { alumno_id: 'a_1778458751341_g61', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 15 },
      { alumno_id: 'a_1778458752457_bhp', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 14 },
      { alumno_id: 'a_1778458752063_gz5', asignacion_id: 'asig_doc_ocampos_CRM_101_crim_1u', campo: 'parcial', valor: 15 },
      { alumno_id: 'a_imp_136_t2sp', asignacion_id: 'asig_doc_higuchi_COS_101_cosA_1b', campo: 'parcial', valor: 20 },
      { alumno_id: 'a_1778617162663_s5h', asignacion_id: 'asig_doc_higuchi_COS_101_cosA_1b', campo: 'parcial', valor: 15 },
      { alumno_id: 'a_1778443281792_aby', asignacion_id: 'asig_doc_carballo_COS_205_cosA_2u', campo: 'parcial', valor: 19 },
    ];
    const camposValidos = new Set(['tp1','tp2','tp3','tp4','tp5','parcial','parcial_recuperatorio','final_ord','final_recuperatorio','complementario','extraordinario','director_pts']);
    let aplicados = 0, salteados = 0;
    const tx = db.transaction(() => {
      for (const r of restauraciones) {
        if (!camposValidos.has(r.campo)) continue;
        const actual = db.prepare(`SELECT ${r.campo} as v FROM notas WHERE alumno_id=? AND asignacion_id=?`).get(r.alumno_id, r.asignacion_id);
        if (!actual || actual.v !== null) { salteados++; continue; } // ya tiene valor (docente lo recargo) -> no tocar
        db.prepare(`UPDATE notas SET ${r.campo}=? WHERE alumno_id=? AND asignacion_id=?`).run(r.valor, r.alumno_id, r.asignacion_id);
        const fila = db.prepare('SELECT tp1,tp2,tp3,tp4,tp5,parcial,parcial_recuperatorio,final_ord,final_recuperatorio,complementario,extraordinario,director_pts FROM notas WHERE alumno_id=? AND asignacion_id=?').get(r.alumno_id, r.asignacion_id);
        const calc = calcularPuntaje(fila.tp1,fila.tp2,fila.tp3,fila.tp4,fila.tp5,fila.parcial,fila.parcial_recuperatorio,fila.final_ord,fila.final_recuperatorio,fila.complementario,fila.extraordinario,fila.director_pts);
        db.prepare('UPDATE notas SET tp_total=?,puntaje_total=?,nota_final=?,estado=?,parcial_efectivo=?,final_efectivo=? WHERE alumno_id=? AND asignacion_id=?')
          .run(calc.tp_total, calc.puntaje, calc.nota, calc.estado, calc.parcial_ef, calc.final_ef, r.alumno_id, r.asignacion_id);
        audit('sistema_migracion', 'RESTAURAR_NOTA_PERDIDA', 'notas', r.alumno_id + '_' + r.asignacion_id, { campo: r.campo, valor_restaurado: r.valor });
        aplicados++;
      }
    });
    tx();
    db.prepare("INSERT INTO configuracion (clave,valor,descripcion) VALUES (?,?,?)")
      .run('migracion_restaurar_notas_2026_07', '1', `Restauro ${aplicados} notas, salteo ${salteados} ya recargadas por docentes`);
    console.log(`[Migración] Restauradas ${aplicados} notas perdidas por bug de cache vacio (${salteados} ya recargadas manualmente, sin tocar) ✓`);
  }
} catch(e) { console.warn('[Migración] restaurar notas perdidas:', e.message); }

// ── MIGRACIÓN: Restaurar "parcial" perdido por bug de payload de docente ─────
// Causa raíz DISTINTA a la de arriba: el frontend nunca manda el campo "parcial"
// en el payload de un docente (a propósito, para que no lo edite libremente), pero
// el backend interpretaba "campo ausente" como "vaciar ese campo" -- así que CADA
// guardado de un docente de CUALQUIER otro campo (tp1, final, etc.) borraba el
// parcial ya cargado. Encontrado al investigar el reporte de Blanca Villar
// ("cargué las parciales el 26/05 y ya no aparecen"), y confirmado que afectaba a
// 6 docentes / 8 asignaciones en total (incluye el caso reportado de Natalia
// Martínez). El backend ya está corregido (ver el PUT de notas: ahora conserva el
// valor existente si el campo no vino en el request). Esto solo restaura los 66
// valores que TODAVÍA están vacíos hoy -- si un docente ya lo recargó a mano
// mientras tanto, se detecta (campo ya no está en NULL) y se saltea sin tocarlo.
try {
  const yaAplicada2 = db.prepare("SELECT valor FROM configuracion WHERE clave='migracion_restaurar_parcial_2026_07_2'").get();
  if (!yaAplicada2) {
    const { calcularPuntaje } = require('./db');
    const restauracionesParcial = [
      { alumno_id: 'a_1778446786868_gtd', asignacion_id: 'asig_doc_natalia_IQ_203_instr_2u', valor: 19 },
      { alumno_id: 'a_1778446787001_nei', asignacion_id: 'asig_doc_natalia_IQ_203_instr_2u', valor: 14 },
      { alumno_id: 'a_1778446787067_5jp', asignacion_id: 'asig_doc_natalia_IQ_203_instr_2u', valor: 20 },
      { alumno_id: 'a_1778446787137_7de', asignacion_id: 'asig_doc_natalia_IQ_203_instr_2u', valor: 15 },
      { alumno_id: 'a_1778446787270_pts', asignacion_id: 'asig_doc_natalia_IQ_203_instr_2u', valor: 19 },
      { alumno_id: 'a_1778446787342_g7b', asignacion_id: 'asig_doc_natalia_IQ_203_instr_2u', valor: 20 },
      { alumno_id: 'a_1778446787544_uhz', asignacion_id: 'asig_doc_natalia_IQ_203_instr_2u', valor: 20 },
      { alumno_id: 'a_1778446787940_ycb', asignacion_id: 'asig_doc_natalia_IQ_203_instr_2u', valor: 14 },
      { alumno_id: 'a_1778446788139_4aq', asignacion_id: 'asig_doc_natalia_IQ_203_instr_2u', valor: 19 },
      { alumno_id: 'a_1778446788208_zoj', asignacion_id: 'asig_doc_natalia_IQ_203_instr_2u', valor: 17 },
      { alumno_id: 'a_1778446813292_nyz', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 19 },
      { alumno_id: 'a_1778446813360_jr6', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 16 },
      { alumno_id: 'a_1778446813428_qlv', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 20 },
      { alumno_id: 'a_1778446813565_mwp', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 11 },
      { alumno_id: 'a_1778446813631_1tj', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 20 },
      { alumno_id: 'a_1778446813833_scy', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 15 },
      { alumno_id: 'a_1778446813964_cw8', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 18 },
      { alumno_id: 'a_1778446814101_6ht', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 18 },
      { alumno_id: 'a_1778446814167_1hw', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 18 },
      { alumno_id: 'a_1778446814629_fnv', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 19 },
      { alumno_id: 'a_1778446814694_0lm', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 14 },
      { alumno_id: 'a_1778446814761_ep1', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 11 },
      { alumno_id: 'a_1778446814828_0ue', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 18 },
      { alumno_id: 'a_1778459609780_f4n', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778459609911_gb5', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778459609978_dgo', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778459610107_f7p', asignacion_id: 'asig_doc_rojas_FAR_101_farm_1u', valor: 20 },
      { alumno_id: 'a_1778459610107_f7p', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778459610176_xqt', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778459610243_gpv', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778459610308_ndi', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778459610440_yhs', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778459610569_77v', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778459610638_ar1', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778459610702_bv1', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778459610767_k6h', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778459610902_8kr', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778459611039_cqc', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778459611103_bu3', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778460281546_j83', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778460281546_zyf', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778460585663_l25', asignacion_id: 'asig_doc_villar_IQ_102_instr_1u', valor: 20 },
      { alumno_id: 'a_1778460585730_0vm', asignacion_id: 'asig_doc_villar_IQ_102_instr_1u', valor: 20 },
      { alumno_id: 'a_1778460586341_6fl', asignacion_id: 'asig_doc_villar_IQ_102_instr_1u', valor: 20 },
      { alumno_id: 'a_1778460586407_3nh', asignacion_id: 'asig_doc_villar_IQ_102_instr_1u', valor: 20 },
      { alumno_id: 'a_1778460586474_5fg', asignacion_id: 'asig_doc_villar_IQ_102_instr_1u', valor: 20 },
      { alumno_id: 'a_1778460586541_yoq', asignacion_id: 'asig_doc_villar_IQ_102_instr_1u', valor: 20 },
      { alumno_id: 'a_1778460586676_y35', asignacion_id: 'asig_doc_villar_IQ_102_instr_1u', valor: 20 },
      { alumno_id: 'a_1778460586741_r9h', asignacion_id: 'asig_doc_villar_IQ_102_instr_1u', valor: 20 },
      { alumno_id: 'a_1778460586804_8ei', asignacion_id: 'asig_doc_villar_IQ_102_instr_1u', valor: 20 },
      { alumno_id: 'a_1778460587001_w8d', asignacion_id: 'asig_doc_villar_IQ_102_instr_1u', valor: 20 },
      { alumno_id: 'a_1778460587261_jna', asignacion_id: 'asig_doc_villar_IQ_102_instr_1u', valor: 20 },
      { alumno_id: 'a_1778460587331_50a', asignacion_id: 'asig_doc_villar_IQ_102_instr_1u', valor: 20 },
      { alumno_id: 'a_1778460587396_kh0', asignacion_id: 'asig_doc_villar_IQ_102_instr_1u', valor: 20 },
      { alumno_id: 'a_1778617162473_ger', asignacion_id: 'asig_cos102_cosA_1b', valor: 18 },
      { alumno_id: 'a_1778460585465_8vz', asignacion_id: 'asig_doc_higuchi_COS_101_cosA_1b', valor: 19 },
      { alumno_id: 'a_1779150367342', asignacion_id: 'asig_doc_villar_IQ_102_instr_1u', valor: 20 },
      { alumno_id: 'a_1779150423136', asignacion_id: 'asig_doc_rojas_FAR_101_farm_1u', valor: 20 },
      { alumno_id: 'a_1779150423136', asignacion_id: 'asig_doc_villar_FAR_102_farm_1u', valor: 20 },
      { alumno_id: 'a_1778896860362', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 14 },
      { alumno_id: 'a_1778896866597', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 17 },
      { alumno_id: 'a_1778896864098', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 20 },
      { alumno_id: 'a_1778461784690_obp', asignacion_id: 'asig_doc_natalia_RAD_204_rad_2u', valor: 17 },
      { alumno_id: 'a_1778446788277_97x', asignacion_id: 'asig_doc_villar_IQ_102_instr_1u', valor: 20 },
      { alumno_id: 'a_1779920496517', asignacion_id: 'asig_doc_villar_IQ_102_instr_1u', valor: 20 },
      { alumno_id: 'a_1781566133474', asignacion_id: 'asig_doc_gimenez_CON_104_cont_1u', valor: 20 },
    ];
    let aplicados2 = 0, salteados2 = 0;
    const tx2 = db.transaction(() => {
      for (const r of restauracionesParcial) {
        const actual = db.prepare('SELECT parcial FROM notas WHERE alumno_id=? AND asignacion_id=?').get(r.alumno_id, r.asignacion_id);
        if (!actual || actual.parcial !== null) { salteados2++; continue; } // ya tiene valor -> no tocar
        db.prepare('UPDATE notas SET parcial=? WHERE alumno_id=? AND asignacion_id=?').run(r.valor, r.alumno_id, r.asignacion_id);
        const fila = db.prepare('SELECT tp1,tp2,tp3,tp4,tp5,parcial,parcial_recuperatorio,final_ord,final_recuperatorio,complementario,extraordinario,director_pts FROM notas WHERE alumno_id=? AND asignacion_id=?').get(r.alumno_id, r.asignacion_id);
        const calc = calcularPuntaje(fila.tp1,fila.tp2,fila.tp3,fila.tp4,fila.tp5,fila.parcial,fila.parcial_recuperatorio,fila.final_ord,fila.final_recuperatorio,fila.complementario,fila.extraordinario,fila.director_pts);
        db.prepare('UPDATE notas SET tp_total=?,puntaje_total=?,nota_final=?,estado=?,parcial_efectivo=?,final_efectivo=? WHERE alumno_id=? AND asignacion_id=?')
          .run(calc.tp_total, calc.puntaje, calc.nota, calc.estado, calc.parcial_ef, calc.final_ef, r.alumno_id, r.asignacion_id);
        audit('sistema_migracion', 'RESTAURAR_NOTA_PERDIDA', 'notas', r.alumno_id + '_' + r.asignacion_id, { campo: 'parcial', valor_restaurado: r.valor, causa: 'bug_payload_docente_omite_parcial' });
        aplicados2++;
      }
    });
    tx2();
    db.prepare("INSERT INTO configuracion (clave,valor,descripcion) VALUES (?,?,?)")
      .run('migracion_restaurar_parcial_2026_07_2', '1', `Restauro ${aplicados2} parciales, salteo ${salteados2} ya recargados por docentes`);
    console.log(`[Migración] Restaurados ${aplicados2} parciales perdidos por bug de payload de docente (${salteados2} ya recargados manualmente, sin tocar) ✓`);
  }
} catch(e) { console.warn('[Migración] restaurar parcial perdido:', e.message); }

// Restaurar final_ord=50 de Garcia Piris, Orlando Ramon (Anatomía y Fisiología Humana)
// detectado en audit log 2026-07-21 18:41:21, confirmado NULL en snapshot 2026-08-05
try {
  if (!db.prepare("SELECT valor FROM configuracion WHERE clave='restaura_final_ord_garcia_piris_2026_07_21'").get()) {
    const r = db.prepare("UPDATE notas SET final_ord=50 WHERE alumno_id='a_1778459611039_cqc' AND asignacion_id='asig_doc_rojas_FAR_101_farm_1u' AND final_ord IS NULL").run();
    db.prepare("INSERT INTO configuracion (clave,valor,descripcion) VALUES (?,?,?)").run('restaura_final_ord_garcia_piris_2026_07_21','1',`Restauro final_ord=50 de Garcia Piris Orlando Ramon (${r.changes} fila)`);
    if (r.changes) console.log('[Migración] Restaurado final_ord=50 Garcia Piris, Orlando Ramon ✓');
  }
} catch(e) { console.warn('[Migración] restaurar Garcia Piris:', e.message); }

// Restaurar notas perdidas detectadas en audit log 2026-07-30
try {
  const yaAplicada3 = db.prepare("SELECT valor FROM configuracion WHERE clave='migracion_restaurar_notas_audit_2026_07_30'").get();
  if (!yaAplicada3) {
    const restauraciones = [
      // Introducción a la Criminalística
      { alumno_id:'a_1780531203780',       asig_id:'asig_doc_dominguez_CRM_104_crim_1u', campo:'tp1', valor:1  },
      { alumno_id:'a_1778458751472_vp3',   asig_id:'asig_doc_dominguez_CRM_104_crim_1u', campo:'tp2', valor:1  },
      { alumno_id:'a_1778458751737_qrf',   asig_id:'asig_doc_dominguez_CRM_104_crim_1u', campo:'tp1', valor:10 },
      { alumno_id:'a_1778458751737_qrf',   asig_id:'asig_doc_dominguez_CRM_104_crim_1u', campo:'tp2', valor:10 },
      { alumno_id:'a_1778458752523_ast',   asig_id:'asig_doc_dominguez_CRM_104_crim_1u', campo:'tp1', valor:10 },
      { alumno_id:'a_1778458752523_ast',   asig_id:'asig_doc_dominguez_CRM_104_crim_1u', campo:'tp2', valor:10 },
      // Accidentología Vial
      { alumno_id:'a_1780357719071',       asig_id:'asig_doc_dominguez_CRM_201_crim_2u', campo:'tp2', valor:5  },
      { alumno_id:'a_1780357719071',       asig_id:'asig_doc_dominguez_CRM_201_crim_2u', campo:'tp3', valor:5  },
      { alumno_id:'a_1780357719071',       asig_id:'asig_doc_dominguez_CRM_201_crim_2u', campo:'tp4', valor:5  },
      { alumno_id:'a_1778443319662_d9r',   asig_id:'asig_doc_dominguez_CRM_201_crim_2u', campo:'tp1', valor:5  },
      { alumno_id:'a_1778443319662_d9r',   asig_id:'asig_doc_dominguez_CRM_201_crim_2u', campo:'tp2', valor:5  },
      { alumno_id:'a_1778443319662_d9r',   asig_id:'asig_doc_dominguez_CRM_201_crim_2u', campo:'tp3', valor:5  },
      { alumno_id:'a_1778443319798_vzc',   asig_id:'asig_doc_dominguez_CRM_201_crim_2u', campo:'tp1', valor:5  },
      { alumno_id:'a_1778443319798_vzc',   asig_id:'asig_doc_dominguez_CRM_201_crim_2u', campo:'tp2', valor:5  },
      { alumno_id:'a_1778443319798_vzc',   asig_id:'asig_doc_dominguez_CRM_201_crim_2u', campo:'tp3', valor:5  },
      { alumno_id:'a_1780357683909',       asig_id:'asig_doc_dominguez_CRM_201_crim_2u', campo:'tp1', valor:5  },
      { alumno_id:'a_1780357683909',       asig_id:'asig_doc_dominguez_CRM_201_crim_2u', campo:'tp2', valor:5  },
      { alumno_id:'a_1780357683909',       asig_id:'asig_doc_dominguez_CRM_201_crim_2u', campo:'tp3', valor:5  },
      { alumno_id:'a_1780357683909',       asig_id:'asig_doc_dominguez_CRM_201_crim_2u', campo:'tp4', valor:5  },
      // Biología de la Piel
      { alumno_id:'a_imp_121_wfdu',        asig_id:'asig_cos102_cosA_1b',                campo:'final_ord', valor:31 },
      { alumno_id:'a_1778617162473_ger',   asig_id:'asig_cos102_cosA_1b',                campo:'parcial',   valor:18 },
      // Lengua Extranjera – Inglés
      { alumno_id:'a_1778446682734_lce',   asig_id:'asig_doc_jimenez_FAR_203_farm_2u',   campo:'tp4', valor:4  },
      { alumno_id:'a_1778446683571_30r',   asig_id:'asig_doc_jimenez_FAR_203_farm_2u',   campo:'tp4', valor:4  },
      // Dermatología Básica
      { alumno_id:'a_1778617161902_jwx',   asig_id:'asig_cos107_1b',                     campo:'parcial',   valor:18 },
      // Anatomía y Fisiología Humana
      { alumno_id:'a_1778460587396_kh0',   asig_id:'asig_doc_rojas_IQ_101_instr_1u',     campo:'final_ord', valor:50 },
    ];
    const stmt = db.prepare("UPDATE notas SET {campo}=? WHERE alumno_id=? AND asignacion_id=? AND {campo} IS NULL");
    let aplicados3 = 0, salteados3 = 0;
    const tx3 = db.transaction(() => {
      for (const r of restauraciones) {
        const sql = `UPDATE notas SET ${r.campo}=? WHERE alumno_id=? AND asignacion_id=? AND ${r.campo} IS NULL`;
        const res = db.prepare(sql).run(r.valor, r.alumno_id, r.asig_id);
        if (res.changes > 0) aplicados3++; else salteados3++;
      }
    });
    tx3();
    db.prepare("INSERT INTO configuracion (clave,valor,descripcion) VALUES (?,?,?)")
      .run('migracion_restaurar_notas_audit_2026_07_30', '1', `Restauro ${aplicados3} notas perdidas del audit log 2026-07-30 (${salteados3} ya tenian valor o no encontradas)`);
    console.log(`[Migración] Restauradas ${aplicados3} notas perdidas detectadas en audit log 2026-07-30 (${salteados3} sin cambio) ✓`);
  }
} catch(e) { console.warn('[Migración] restaurar notas audit 2026-07-30:', e.message); }

// ── MIGRACIÓN DE DATOS: Cambio de fecha examen Técnicas Faciales ─────────────
// Cosmiatría 1er año Sección B (Raqueline Carballo) — 12/05/2026 → 19/05/2026
try {
  const exFacial = db.prepare(`
    SELECT e.id FROM examenes e
    JOIN asignaciones a ON e.asignacion_id = a.id
    JOIN materias m ON a.materia_id = m.id
    JOIN cursos cu ON a.curso_id = cu.id
    JOIN carreras ca ON cu.carrera_id = ca.id
    WHERE e.fecha = '2026-05-12'
      AND cu.division = 'B'
      AND cu.anio = 1
      AND (m.nombre LIKE '%acial%' OR m.nombre LIKE '%ecnica%facial%' OR m.nombre LIKE '%aciales%')
      AND (ca.nombre LIKE '%osmiat%' OR ca.nombre LIKE '%osmet%')
    LIMIT 1
  `).get();
  if (exFacial) {
    db.prepare("UPDATE examenes SET fecha='2026-05-19' WHERE id=? AND fecha='2026-05-12'").run(exFacial.id);
    console.log('[Migración] Examen Técnicas Faciales Cosm. 1° B: fecha actualizada a 2026-05-19');
  }
} catch(e) { console.warn('[Migración] Técnicas Faciales:', e.message); }

// ── MIGRACIÓN: Corrección de nombres de materias (sede Pedro Juan Caballero) ──
// Castellano/Inglés eran nombres inconsistentes con otras carreras del mismo contenido
try {
  const renombresMaterias = [
    ['m_con_102', 'Castellano', 'Comunicación Escrita y Oral y Lengua Guaraní'],
    ['m_agr_101', 'Inglés', 'Lengua Extranjera – Inglés'],
    ['m_agr_205', 'Inglés', 'Lengua Extranjera – Inglés'],
    ['m_con_101', 'Inglés', 'Lengua Extranjera – Inglés'],
    ['m_elc_203', 'Inglés', 'Lengua Extranjera – Inglés'],
  ];
  const updMat = db.prepare('UPDATE materias SET nombre=? WHERE id=? AND nombre=?');
  renombresMaterias.forEach(([id, antes, despues]) => updMat.run(despues, id, antes));
  console.log('[Migración] Nombres de materias corregidos (Castellano/Inglés) ✓');
} catch(e) { console.warn('[Migración] Renombre materias:', e.message); }

// ── MIGRACIÓN: Reprogramación final de exámenes (v4 — resuelve choques de aula) ──
// Al unificar el horario a las 19:00, 5 materias quedaban con el mismo docente
// examinando 2 materias distintas el mismo día; se posponen a otra fecha (nunca
// se adelantan) respetando siempre el día de clase real de cada materia. La
// profesora Ana Ayala pidió explícitamente rendir Salud Pública el 08/07
// (rompe su día de clase real -lunes- pero ese día sobran aulas). Química
// Cosmética y Biología de la Piel (misma docente, mismo día 07/07) no se pueden
// mover -el examen es inminente-, así que Biología de la Piel queda a las 20:40
// en vez de 19:00 (única excepción a la regla general, por choque de docente).
try {
  const fechaHoraFinalExamenes = [
  ['ex_ford_asig_doc_gimenez_CON_104_cont_1u', '2026-07-10', '19:00'],
  ['ex_ford_asig_doc_sharp_CON_105_cont_1u', '2026-07-17', '19:00'],
  ['ex_ford_asig_doc_rojas_ENF_102_enf_1u', '2026-07-10', '19:00'],
  ['ex_ford_asig_doc_rojas_RAD_102_rad_1u', '2026-07-10', '19:00'],
  ['ex_ford_asig_doc_carrillo_ENF_105_enf_1u', '2026-07-17', '19:00'],
  ['ex_ford_asig_doc_carrillo_RAD_105_rad_1u', '2026-07-17', '19:00'],
  ['ex_ford_asig_doc_aguero_FAR_103_farm_1u', '2026-07-10', '19:00'],
  ['ex_ford_asig_doc_aguero_IQ_103_instr_1u', '2026-07-10', '19:00'],
  ['ex_ford_asig_doc_carrillo_FAR_105_farm_1u', '2026-07-17', '19:00'],
  ['ex_ford_asig_doc_carrillo_IQ_105_instr_1u', '2026-07-17', '19:00'],
  ['ex_ford_asig_doc_ayala_n_FAR_201_farm_2u', '2026-07-10', '19:00'],
  ['ex_ford_asig_doc_aguero_FAR_202_farm_2u', '2026-07-17', '19:00'],
  ['ex_ford_asig_doc_natalia_IQ_203_instr_2u', '2026-07-10', '19:00'],
  ['ex_ford_asig_doc_palacios_RAD_203_rad_2u', '2026-07-10', '19:00'],
  ['ex_ford_asig_doc_natalia_RAD_204_rad_2u', '2026-07-17', '19:00'],
  ['ex_ford_asig_iq205_2u', '2026-07-17', '19:00'],
  ['ex_ford_asig_enf204_2u', '2026-07-24', '19:00'],
  ['ex_ford_asig_enf205_2u', '2026-07-17', '19:00'],
  ['ex_ford_asig_doc_carmona_AGR_102_agro_1u', '2026-07-07', '19:00'],
  ['ex_ford_asig_doc_alum_AGR_103_agro_1u', '2026-07-14', '19:00'],
  ['ex_ford_asig_doc_alum_CRM_103_crim_1u', '2026-07-14', '19:00'],
  ['ex_ford_asig_doc_gimenez_AGR_201_agro_2u', '2026-07-07', '19:00'],
  ['ex_ford_asig_doc_gimenez_AGR_202_agro_2u', '2026-07-14', '19:00'],
  ['ex_ford_asig_doc_ayala_n_COS_102_cosA_1a', '2026-07-07', '20:40'],
  ['ex_ford_asig_doc_carballo_COS_103_cosA_1a', '2026-07-14', '19:00'],
  ['ex_ford_asig_cos107_1a', '2026-07-21', '19:00'],
  ['ex_ford_asig_doc_higuchi_COS_101_cosA_1b', '2026-07-07', '19:00'],
  ['ex_ford_asig_doc_carballo_COS_103_cosA_1b', '2026-07-14', '19:00'],
  ['ex_ford_asig_cos107_1b', '2026-07-21', '19:00'],
  ['ex_ford_asig_doc_ayala_n_COS_202_cosA_2u', '2026-07-07', '19:00'],
  ['ex_ford_asig_doc_rojas_COS_203_cosA_2u', '2026-07-14', '19:00'],
  ['ex_ford_asig_doc_ocampos_CRM_101_crim_1u', '2026-07-07', '19:00'],
  ['ex_ford_asig_doc_dominguez_CRM_203_crim_2u', '2026-07-07', '19:00'],
  ['ex_ford_asig_doc_mareco_ELC_201_elec_2u', '2026-07-07', '19:00'],
  ['ex_ford_asig_doc_mareco_ELC_202_elec_2u', '2026-07-14', '19:00'],
  ['ex_ford_asig_crm205_2u', '2026-07-14', '19:00'],
  ['ex_ford_asig_doc_gimenez_AGR_104_agro_1u', '2026-07-09', '19:00'],
  ['ex_ford_asig_doc_gimenez_AGR_105_agro_1u', '2026-07-16', '19:00'],
  ['ex_ford_asig_doc_gimenez_AGR_204_agro_2u', '2026-07-16', '19:00'],
  ['ex_ford_asig_doc_carmona_AGR_203_agro_2u', '2026-07-09', '19:00'],
  ['ex_ford_asig_doc_higuchi_COS_101_cosA_1a', '2026-07-09', '19:00'],
  ['ex_ford_asig_doc_rojas_COS_105_cosA_1a', '2026-07-16', '19:00'],
  ['ex_ford_asig_doc_valenz_COS_105_cosA_1b', '2026-07-09', '19:00'],
  ['ex_ford_asig_doc_espinola_COS_106_cosA_1b', '2026-07-16', '19:00'],
  ['ex_ford_asig_doc_carballo_COS_204_cosA_2u', '2026-07-09', '19:00'],
  ['ex_ford_asig_doc_carballo_COS_205_cosA_2u', '2026-07-16', '19:00'],
  ['ex_ford_asig_doc_dominguez_CRM_104_crim_1u', '2026-07-09', '19:00'],
  ['ex_ford_asig_doc_dominguez_CRM_202_crim_2u', '2026-07-23', '19:00'],
  ['ex_ford_asig_doc_sharp_CRM_105_crim_1u', '2026-07-16', '19:00'],
  ['ex_ford_asig_doc_dominguez_CRM_201_crim_2u', '2026-07-16', '19:00'],
  ['ex_ford_asig_doc_mareco_ELC_204_elec_2u', '2026-07-09', '19:00'],
  ['ex_ford_asig_doc_mareco_ELC_205_elec_2u', '2026-07-16', '19:00'],
  ['ex_ford_asig_doc_jimenez_AGR_101_agro_1u', '2026-07-22', '19:00'],
  ['ex_ford_asig_doc_jimenez_AGR_205_agro_2u', '2026-07-22', '19:00'],
  ['ex_ford_asig_doc_jimenez_ELC_203_elec_2u', '2026-07-22', '19:00'],
  ['ex_ford_asig_doc_perez_CON_102_cont_1u', '2026-07-22', '19:00'],
  ['ex_ford_asig_doc_perez_CRM_102_crim_1u', '2026-07-22', '19:00'],
  ['ex_ford_asig_doc_gimenez_CON_103_cont_1u', '2026-07-08', '19:00'],
  ['ex_ford_asig_doc_espinola_COS_104_cosA_1a', '2026-07-22', '19:00'],
  ['ex_ford_asig_doc_torales_COS_201_cosA_2u', '2026-07-22', '19:00'],
  ['ex_ford_asig_doc_aranda_CRM_204_crim_2u', '2026-07-22', '19:00'],
  ['ex_ford_asig_doc_romero_ENF_103_enf_1u', '2026-07-08', '19:00'],
  ['ex_ford_asig_doc_romero_RAD_103_rad_1u', '2026-07-08', '19:00'],
  ['ex_ford_asig_doc_carrillo_ENF_203_enf_2u', '2026-07-08', '19:00'],
  ['ex_ford_asig_doc_carrillo_FAR_205_farm_2u', '2026-07-08', '19:00'],
  ['ex_ford_asig_doc_villar_FAR_102_farm_1u', '2026-07-08', '19:00'],
  ['ex_ford_asig_doc_villar_IQ_102_instr_1u', '2026-07-08', '19:00'],
  ['ex_ford_asig_doc_gonzalez_IQ_204_instr_2u', '2026-07-08', '19:00'],
  ['ex_ford_asig_doc_aranda_RAD_201_rad_2u', '2026-07-08', '19:00'],
  ['ex_ford_asig_cos102_cosA_1b', '2026-07-22', '19:00'],
  ['ex_ford_asig_doc_jimenez_CON_101_cont_1u', '2026-07-13', '19:00'],
  ['ex_ford_asig_doc_jimenez_FAR_203_farm_2u', '2026-07-13', '19:00'],
  ['ex_ford_asig_doc_higuchi_ENF_101_enf_1u', '2026-07-13', '19:00'],
  ['ex_ford_asig_doc_higuchi_RAD_101_rad_1u', '2026-07-13', '19:00'],
  ['ex_ford_asig_doc_ayala_a_ENF_104_enf_1u', '2026-07-08', '19:00'],
  ['ex_ford_asig_doc_ayala_a_RAD_104_rad_1u', '2026-07-08', '19:00'],
  ['ex_ford_asig_doc_romero_ENF_201_enf_2u', '2026-07-13', '19:00'],
  ['ex_ford_asig_doc_ayala_a_ENF_202_enf_2u', '2026-07-20', '19:00'],
  ['ex_ford_asig_doc_rojas_FAR_101_farm_1u', '2026-07-13', '19:00'],
  ['ex_ford_asig_doc_rojas_IQ_101_instr_1u', '2026-07-13', '19:00'],
  ['ex_ford_asig_doc_aranda_FAR_104_farm_1u', '2026-07-20', '19:00'],
  ['ex_ford_asig_doc_aranda_IQ_104_instr_1u', '2026-07-20', '19:00'],
  ['ex_ford_asig_doc_aranda_FAR_204_farm_2u', '2026-07-27', '19:00'],
  ['ex_ford_asig_doc_alum_IQ_201_instr_2u', '2026-07-13', '19:00'],
  ['ex_ford_asig_doc_rojas_IQ_202_instr_2u', '2026-07-20', '19:00'],
  ['ex_ford_asig_doc_higuchi_RAD_202_rad_2u', '2026-07-20', '19:00'],
  ['ex_ford_asig_doc_palacios_RAD_205_rad_2u', '2026-07-20', '19:00'],
  ];
  const updEx = db.prepare('UPDATE examenes SET fecha=?, hora=? WHERE id=?');
  let n = 0;
  fechaHoraFinalExamenes.forEach(([id, fecha, hora]) => { const r = updEx.run(fecha, hora, id); if (r.changes) n++; });
  console.log('[Migración] ' + n + ' exámenes finales con fecha/hora definitiva aplicada (v4) ✓');
} catch(e) { console.warn('[Migración] Reprogramación final examenes v4:', e.message); }

// ── MIGRACIÓN: Fusionar 2 duplicados detectados en planilla Event Registration ──
// Nataly Gabriela Areco Escobar y Rosana Sequeira Ferreira tenían 2 fichas cada
// una (mismo curso, misma fecha de ingreso, CI casi idéntica o vacía en un lado).
// A diferencia de fusiones anteriores, acá SÍ había notas con valores distintos
// cargadas en ambas fichas para la misma materia (dos docentes cargando notas
// sin saber que existía la otra ficha) — se conserva el puntaje MÁS ALTO de
// las dos en cada materia en conflicto, y se mueven todos los pagos sin perder
// ninguno.
try {
  function unificarMayorPuntaje(conservar_id, eliminar_id, etiqueta) {
    const conservar = db.prepare('SELECT * FROM alumnos WHERE id=?').get(conservar_id);
    const eliminar = db.prepare('SELECT * FROM alumnos WHERE id=?').get(eliminar_id);
    if (!conservar || !eliminar) return;
    db.pragma('foreign_keys = OFF');
    const campos = ['tp1','tp2','tp3','tp4','tp5','tp_total','parcial','parcial_recuperatorio','parcial_efectivo','final_ord','final_recuperatorio','complementario','extraordinario','final_efectivo','puntaje_total','nota_final','estado','director_pts'];
    const tx = db.transaction(() => {
      db.prepare('SELECT id FROM pagos WHERE alumno_id=?').all(eliminar_id).forEach(p => {
        db.prepare('UPDATE pagos SET alumno_id=? WHERE id=?').run(conservar_id, p.id);
      });
      db.prepare('SELECT * FROM notas WHERE alumno_id=?').all(eliminar_id).forEach(ne => {
        const exist = db.prepare('SELECT * FROM notas WHERE alumno_id=? AND asignacion_id=?').get(conservar_id, ne.asignacion_id);
        if (!exist) {
          db.prepare('UPDATE notas SET alumno_id=? WHERE id=?').run(conservar_id, ne.id);
        } else {
          const pExist = exist.puntaje_total ?? -Infinity;
          const pNe = ne.puntaje_total ?? -Infinity;
          if (pNe > pExist) {
            const sets = campos.map(c => c+'=?').join(',');
            const vals = campos.map(c => ne[c]);
            db.prepare('UPDATE notas SET '+sets+' WHERE id=?').run(...vals, exist.id);
          }
          db.prepare('DELETE FROM notas WHERE id=?').run(ne.id);
        }
      });
      db.prepare('SELECT id, asignacion_id, fecha FROM asistencia WHERE alumno_id=?').all(eliminar_id).forEach(as => {
        const existeAsist = db.prepare('SELECT id FROM asistencia WHERE alumno_id=? AND asignacion_id=? AND fecha=?').get(conservar_id, as.asignacion_id, as.fecha);
        if (existeAsist) db.prepare('DELETE FROM asistencia WHERE id=?').run(as.id);
        else db.prepare('UPDATE asistencia SET alumno_id=? WHERE id=?').run(conservar_id, as.id);
      });
      db.prepare('UPDATE becas SET alumno_id=? WHERE alumno_id=?').run(conservar_id, eliminar_id);
      db.prepare('UPDATE habilitaciones_examen SET alumno_id=? WHERE alumno_id=?').run(conservar_id, eliminar_id);
      db.prepare('UPDATE constancias SET alumno_id=? WHERE alumno_id=?').run(conservar_id, eliminar_id);
      db.prepare('UPDATE qr_cambios SET alumno_id=? WHERE alumno_id=?').run(conservar_id, eliminar_id);
      ['telefono','ci','matricula'].forEach(c => {
        if ((!conservar[c] || conservar[c]==='') && eliminar[c]) db.prepare('UPDATE alumnos SET '+c+'=? WHERE id=?').run(eliminar[c], conservar_id);
      });
      const pid = 'pap_'+Date.now()+'_dup_'+Math.random().toString(36).slice(2,6);
      const expira = new Date(Date.now()+30*24*60*60*1000).toISOString().slice(0,19).replace('T',' ');
      db.prepare('INSERT OR IGNORE INTO papelera (id,tipo,nombre_display,datos_json,eliminado_por,expira_en) VALUES (?,?,?,?,?,?)')
        .run(pid, 'alumno_duplicado', `${eliminar.apellido||''}, ${eliminar.nombre||''} (duplicado unificado — ${etiqueta})`,
          JSON.stringify({ alumno: eliminar, motivo: 'unificacion_duplicados_migracion', conservar_id }), null, expira);
      db.prepare('DELETE FROM alumnos WHERE id=?').run(eliminar_id);
      if (eliminar.usuario_id && eliminar.usuario_id !== conservar.usuario_id) {
        db.prepare('DELETE FROM usuarios WHERE id=?').run(eliminar.usuario_id);
      }
    });
    tx();
    db.pragma('foreign_keys = ON');
    console.log(`[Migración] Duplicado unificado (${etiqueta}), notas en conflicto resueltas con el puntaje mas alto ✓`);
  }
  unificarMayorPuntaje('a_1778617099895_3cr', 'a_imp_59_ygee', 'Nataly Gabriela Areco Escobar');
  unificarMayorPuntaje('a_1778617162473_ger', 'a_1778617162536_ojn', 'Rosana Sequeira Ferreira');
} catch(e) { console.warn('[Migración] Unificar duplicados Event Registration:', e.message); }

// ── MIGRACIÓN: Bonus +5 puntos por participación en Desfile Estudiantil ──────
// El director otorgó 5 puntos (director_pts) a cada alumno que participó en
// el desfile, en TODAS las materias que cursa en el período activo. Lista de
// 74 alumnos verificada por nombre contra la planilla de registro (81 filas
// originales, con 7 duplicados de la misma persona colapsados a 1 cada uno).
// Se suma (no pisa) sobre cualquier director_pts previo, y se recalcula
// puntaje/nota/estado con la misma fórmula que usa el endpoint de notas.
// Guardado en `configuracion` para que no se vuelva a aplicar en cada reinicio.
try {
  const YA_APLICADO = db.prepare("SELECT valor FROM configuracion WHERE clave='bonus_desfile_2026_aplicado'").get();
  if (!YA_APLICADO) {
    const alumnosDesfile2026 = ["a_1778452927866_dr9","a_1778617099579_vew","a_1778617099706_lb1","a_1778617099390_kln","a_1780610085297","a_1778617098735_1k6","a_1779148835323","a_imp_56_l7qi","a_1778617161902_jwx","a_1780612058269","a_1778617098869_eho","a_1778617162409_v40","a_1778617099326_rvq","a_1779323444008","a_1778617100150_flp","a_imp_101_dwt4","a_imp_40_61j1","a_imp_30_q9bq","a_1778617098935_nnu","a_1778617099643_ify","a_1779323522518","a_imp_6_ic4m","a_1779297344722","a_1778443280611_4x2","a_1778443279925_42i","a_1778617100086_3kn","a_1778443319200_ed8","a_1778443319404_825","a_1779837025015","a_1778443319866_dld","a_1778443319937_kl7","a_1779837002464","a_1778443320280_ode","a_1778443321283_p1l","a_1778459547038_4iw","a_1778459545141_1n5","a_1778459546562_gnv","a_1778458751407_fhf","a_1778459545744_ovb","a_1779147457946","a_1778459546018_c0z","a_1778459547372_oy6","a_1778459547439_cm9","a_1778459545679_ye8","a_1778443398040_c39","a_1778443398178_ydt","a_1778443397972_9bd","a_1778443398244_sgv","a_1778443398314_b0s","a_1778443399141_nkq","a_1778443398798_3us","a_1778459610702_bv1","a_1778459610569_77v","a_1778459610176_xqt","a_1778459610308_ndi","a_1778459610902_8kr","a_1778446682387_d7v","a_1778446683502_h9r","a_1778446682454_f98","a_1778446682809_8s2","a_1778446682957_vju","a_1778446683370_dih","a_1778446682597_i4a","a_1778460586804_8ei","a_1778460585730_0vm","a_1778460586937_vzp","a_1778446814629_fnv","a_1778446813964_cw8","a_1778461784690_obp","a_1778446814694_0lm","a_1778446814500_j3e","a_1778617098803_hhs","a_1778443398453_o40","a_1778443320424_ijy"];
    const { calcularPuntaje } = require('./db');
    const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
    if (periodo) {
      const updNota = db.prepare('UPDATE notas SET director_pts=?, tp_total=?, puntaje_total=?, nota_final=?, estado=?, parcial_efectivo=?, final_efectivo=? WHERE id=?');
      let alumnosAfectados = 0, notasAfectadas = 0;
      alumnosDesfile2026.forEach(aid => {
        const notas = db.prepare('SELECT n.* FROM notas n JOIN asignaciones a ON n.asignacion_id=a.id WHERE n.alumno_id=? AND a.periodo_id=?').all(aid, periodo.id);
        if (!notas.length) return;
        alumnosAfectados++;
        notas.forEach(n => {
          const nuevoDir = (n.director_pts||0) + 5;
          const r = calcularPuntaje(n.tp1,n.tp2,n.tp3,n.tp4,n.tp5,n.parcial,n.parcial_recuperatorio,n.final_ord,n.final_recuperatorio,n.complementario,n.extraordinario,nuevoDir);
          updNota.run(nuevoDir, r.tp_total, r.puntaje, r.nota, r.estado, r.parcial_ef, r.final_ef, n.id);
          notasAfectadas++;
        });
      });
      db.prepare("INSERT INTO configuracion (clave,valor,descripcion) VALUES ('bonus_desfile_2026_aplicado','1','Bonus +5pts Desfile Estudiantil 2026 ya aplicado')").run();
      console.log(`[Migración] Bonus Desfile Estudiantil: +5pts aplicado a ${alumnosAfectados} alumnos (${notasAfectadas} notas) ✓`);
    }
  }
} catch(e) { console.warn('[Migración] Bonus Desfile Estudiantil:', e.message); }

// ── MIGRACIÓN: Bonus +5 puntos — nuevos registros Desfile Estudiantil (planilla 2) ──
// Segunda planilla "Nuevos_Alumnos_Desfile.xlsx" (20 filas, ninguna duplicada dentro
// de la propia planilla). Cruce por nombre contra snapshot fresco de producción:
// coincidencia exacta o por solapamiento de palabras + carrera/año consistente para
// las 20. Igual que el bonus anterior: se suma (no pisa) sobre cualquier director_pts
// previo -- varios de estos alumnos ya tenían +5 del bonus anterior y quedan en 10 -- ,
// se aplica a TODAS las materias que cursa en el período activo, y se recalcula
// puntaje/nota/estado con la misma fórmula que usa el endpoint de notas.
try {
  const YA_APLICADO = db.prepare("SELECT valor FROM configuracion WHERE clave='bonus_desfile_2026_nuevos_aplicado'").get();
  if (!YA_APLICADO) {
    const alumnosDesfileNuevos2026 = ["a_1778443319486_ejq","a_imp_103_0klo","a_1778443282335_g10","a_1778458751341_g61","a_1778458751204_apl","a_1778545299094","a_1779834475495","a_1778458751141_6ue","a_1778458752457_bhp","a_1778458752853_ue0","a_1778458751602_gg6","a_1779834471242","a_1778458752721_kbn","a_1778458752523_ast","a_1778458751006_376","a_1778458752261_jo3","a_1779834464558","a_1778458752131_ro1","a_1778458751800_y7v","a_1778458752653_17v"];
    const { calcularPuntaje } = require('./db');
    const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
    if (periodo) {
      const updNota = db.prepare('UPDATE notas SET director_pts=?, tp_total=?, puntaje_total=?, nota_final=?, estado=?, parcial_efectivo=?, final_efectivo=? WHERE id=?');
      let alumnosAfectados = 0, notasAfectadas = 0;
      alumnosDesfileNuevos2026.forEach(aid => {
        const notas = db.prepare('SELECT n.* FROM notas n JOIN asignaciones a ON n.asignacion_id=a.id WHERE n.alumno_id=? AND a.periodo_id=?').all(aid, periodo.id);
        if (!notas.length) return;
        alumnosAfectados++;
        notas.forEach(n => {
          const nuevoDir = (n.director_pts||0) + 5;
          const r = calcularPuntaje(n.tp1,n.tp2,n.tp3,n.tp4,n.tp5,n.parcial,n.parcial_recuperatorio,n.final_ord,n.final_recuperatorio,n.complementario,n.extraordinario,nuevoDir);
          updNota.run(nuevoDir, r.tp_total, r.puntaje, r.nota, r.estado, r.parcial_ef, r.final_ef, n.id);
          notasAfectadas++;
        });
      });
      db.prepare("INSERT INTO configuracion (clave,valor,descripcion) VALUES ('bonus_desfile_2026_nuevos_aplicado','1','Bonus +5pts Desfile Estudiantil (planilla nuevos registros) ya aplicado')").run();
      console.log(`[Migración] Bonus Desfile Estudiantil (nuevos): +5pts aplicado a ${alumnosAfectados} alumnos (${notasAfectadas} notas) ✓`);
    }
  }
} catch(e) { console.warn('[Migración] Bonus Desfile Estudiantil (nuevos):', e.message); }

// ── MIGRACIÓN: Bonus +5 puntos por participación en Event Registration ───────
// Segunda planilla de participación (277 registros originales, 78 ya marcados
// duplicados por la propia planilla). Cruce por nombre contra la base real:
// 144 coincidencias exactas, 48 resueltas por nombre parecido (descartado 1
// falso positivo), 2 fusionadas como duplicados reales de la misma alumna
// (con conflicto de notas, resuelto con el puntaje mas alto de las dos), y 3
// sin resolver (se excluyen del bonus, a pedido del director). Total: 190
// alumnos unicos. Se suma +5 (no pisa) sobre cualquier director_pts previo,
// con tope duro de 10 (45 de estos alumnos ya tenian +5 del Desfile Estudiantil
// y quedan exactamente en 10). Guardado en `configuracion` para no reaplicarse.
try {
  const YA_APLICADO2 = db.prepare("SELECT valor FROM configuracion WHERE clave='bonus_event_registration_2026_aplicado'").get();
  if (!YA_APLICADO2) {
    const alumnosEventReg2026 = ["a_1778452926661_9xy","a_1778452926795_z3w","a_1778452927866_dr9","a_1778452926931_2aj","a_1778443223309_f35","a_1778452927734_p6r","a_1778443222745_o3m","a_1778443222962_y9s","a_1779406623599","a_1778458689045_4kr","a_1778458688300_76g","a_1778458688577_zar","a_1778443279992_n67","a_imp_0_a4l6","a_imp_2_nqpz","a_imp_93_gjw1","a_1778617162219_wwp","a_1778617162728_962","a_imp_6_ic4m","a_1778617162663_s5h","a_1778617100086_3kn","a_1778617099579_vew","a_1778617161839_00i","a_imp_65_xcbc","a_1778443280195_291","a_1778617098735_1k6","a_1778617162791_8yy","a_imp_9_twnl","a_imp_12_c9rl","a_1779148835323","a_1778628627552","a_imp_18_0yrl","a_imp_20_wtsk","a_1778460585465_8vz","a_1778617162283_w4f","a_imp_62_fbgf","a_imp_121_wfdu","a_1780612058269","a_1778617098594_gkd","a_1778617099326_rvq","a_1778617162918_ha9","a_1778617100150_flp","a_imp_30_q9bq","a_1779297439905","a_1778617098935_nnu","a_1778617099643_ify","a_imp_48_yhxs","a_1778443281726_7uc","a_imp_37_ruxu","a_1778617099133_d07","a_imp_53_8f5f","a_1778617161775_gsp","a_1779149063617","a_1778443280544_tp1","a_1778443280748_b0q","a_1781047343332","a_1778443282198_ay0","a_1778443281379_7ti","a_1778458752721_kbn","a_1778443320730_85x","a_1779834464558","a_1778443319591_2q3","a_1778458752261_jo3","a_1778458751341_g61","a_1778443319937_kl7","a_1778458751602_gg6","a_1778443320003_gfv","a_1778458752653_17v","a_1778443320932_hxw","a_1778443321420_a8c","a_1778458752457_bhp","a_1778458752063_gz5","a_1778458752131_ro1","a_1778545299094","a_1778443319338_2c4","a_1778443319486_ejq","a_1778443319866_dld","a_1779837002464","a_1778443320143_lvk","a_1778443320280_ode","a_1778459547239_e8h","a_1778459545076_ffw","a_1778459548244_t3f","a_1778459546562_gnv","a_1780447201734","a_1778459548176_wdf","a_1778459545679_ye8","a_1778443397972_9bd","a_1778459545744_ovb","a_1778459547707_gi5","a_1778459548110_607","a_1778459546632_xuz","a_1778459545882_e8q","a_1778459546358_fne","a_1778459546290_bzt","a_1780447195052","a_1778459547372_oy6","a_1778459610308_ndi","a_1778459547439_cm9","a_1778459610504_mrv","a_1778459547774_3w0","a_1778443399074_6u4","a_1778458688773_bnp","a_1778459547505_av5","a_1778443398178_ydt","a_1778443398314_b0s","a_1778443398798_3us","a_1778459611103_bu3","a_1778459609780_f4n","a_1778459609911_gb5","a_1778459609978_dgo","a_1778459610638_ar1","a_1778459610702_bv1","a_1778460281546_j83","a_1778459610569_77v","a_1778459610243_gpv","a_1778459610902_8kr","a_1778446682597_i4a","a_1778446788139_4aq","a_1778460587396_kh0","a_1778446787067_5jp","a_1778460586804_8ei","a_1778446788006_ass","a_1778460586407_3nh","a_1778446787342_g7b","a_1779150367342","a_1778446787940_ycb","a_1778446787001_nei","a_1778446788208_zoj","a_1778459544942_x25","a_1778446813360_jr6","a_1778446813565_mwp","a_1778461784625_m8j","a_1778446814694_0lm","a_1778446813833_scy","a_1778461784690_obp","a_1778896860362","a_1779840722704","a_1778446814167_1hw","a_1778446814500_j3e","a_1778446814828_0ue","a_1778896866597","a_1778630286039","a_1778617099959_ycf","a_1778617099706_lb1","a_1778443280680_a6r","a_imp_110_7wyz","a_1778617162346_ikw","a_imp_56_l7qi","a_imp_15_r4nw","a_1778617161902_jwx","a_imp_26_fu8e","a_imp_101_dwt4","a_imp_40_61j1","a_imp_35_k46t","a_imp_136_t2sp","a_imp_129_jxb5","a_1778617162536_foq","a_1778443281243_8en","a_1778617161518_mid","a_1778628770151","a_1778443280337_0bh","a_1779297405103","a_1778458751141_6ue","a_1779837025015","a_1779400841764","a_1778443320576_eke","a_1778459547038_4iw","a_1778459545009_rra","a_1778443397698_x6c","a_1780447993090","a_1778459546018_c0z","a_1778443397769_pbs","a_1780358785664","a_1778443399007_13q","a_1778459610440_yhs","a_1778459610176_xqt","a_1778459611039_cqc","a_1778446787137_7de","a_1778460586474_5fg","a_1778460586937_vzp","a_1778446787544_uhz","a_1778446813631_1tj","a_1778896864098","a_1778461784287_1id","a_1778461783548_vpu","a_1778446813964_cw8","a_1778446814761_ep1","a_1778617099895_3cr","a_1778617162473_ger"];
    const { calcularPuntaje } = require('./db');
    const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
    if (periodo) {
      const updNota = db.prepare('UPDATE notas SET director_pts=?, tp_total=?, puntaje_total=?, nota_final=?, estado=?, parcial_efectivo=?, final_efectivo=? WHERE id=?');
      let alumnosAfectados2 = 0, notasAfectadas2 = 0;
      alumnosEventReg2026.forEach(aid => {
        const notas = db.prepare('SELECT n.* FROM notas n JOIN asignaciones a ON n.asignacion_id=a.id WHERE n.alumno_id=? AND a.periodo_id=?').all(aid, periodo.id);
        if (!notas.length) return;
        alumnosAfectados2++;
        notas.forEach(n => {
          let nuevoDir = (n.director_pts||0) + 5;
          if (nuevoDir > 10) nuevoDir = 10;
          const r = calcularPuntaje(n.tp1,n.tp2,n.tp3,n.tp4,n.tp5,n.parcial,n.parcial_recuperatorio,n.final_ord,n.final_recuperatorio,n.complementario,n.extraordinario,nuevoDir);
          updNota.run(nuevoDir, r.tp_total, r.puntaje, r.nota, r.estado, r.parcial_ef, r.final_ef, n.id);
          notasAfectadas2++;
        });
      });
      db.prepare("INSERT INTO configuracion (clave,valor,descripcion) VALUES ('bonus_event_registration_2026_aplicado','1','Bonus +5pts Event Registration 2026 ya aplicado')").run();
      console.log(`[Migración] Bonus Event Registration: +5pts aplicado a ${alumnosAfectados2} alumnos (${notasAfectadas2} notas) ✓`);
    }
  }
} catch(e) { console.warn('[Migración] Bonus Event Registration:', e.message); }

// ── MIGRACIÓN: Bonus general +2 puntos de dirección para todos los alumnos ───
// Pedido del director: a todo alumno Activo que aún no tenga el tope de 10
// director_pts en una materia (del período activo), sumarle +2 (no pisa el
// valor previo — varios ya tienen 5 o 10 de los bonus de Desfile/Event
// Registration y sencillamente no reciben más si ya están en 10). Tope duro
// en 10. Se aplica a todas las materias que cursa cada alumno en el período
// activo. Guardado en `configuracion` para no reaplicarse en cada reinicio.
try {
  const YA_APLICADO3 = db.prepare("SELECT valor FROM configuracion WHERE clave='bonus_dir_pts_general_2_2026_07_aplicado'").get();
  if (!YA_APLICADO3) {
    const { calcularPuntaje } = require('./db');
    const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
    if (periodo) {
      const notasPendientes = db.prepare(`
        SELECT n.* FROM notas n
        JOIN asignaciones a ON n.asignacion_id = a.id
        JOIN alumnos al ON n.alumno_id = al.id
        WHERE a.periodo_id = ? AND al.estado = 'Activo' AND COALESCE(n.director_pts,0) < 10
      `).all(periodo.id);
      const updNota = db.prepare('UPDATE notas SET director_pts=?, tp_total=?, puntaje_total=?, nota_final=?, estado=?, parcial_efectivo=?, final_efectivo=? WHERE id=?');
      const alumnosAfectados3 = new Set();
      notasPendientes.forEach(n => {
        let nuevoDir = (n.director_pts||0) + 2;
        if (nuevoDir > 10) nuevoDir = 10;
        const r = calcularPuntaje(n.tp1,n.tp2,n.tp3,n.tp4,n.tp5,n.parcial,n.parcial_recuperatorio,n.final_ord,n.final_recuperatorio,n.complementario,n.extraordinario,nuevoDir);
        updNota.run(nuevoDir, r.tp_total, r.puntaje, r.nota, r.estado, r.parcial_ef, r.final_ef, n.id);
        alumnosAfectados3.add(n.alumno_id);
      });
      db.prepare("INSERT INTO configuracion (clave,valor,descripcion) VALUES ('bonus_dir_pts_general_2_2026_07_aplicado','1','Bonus general +2pts dirección (todos los alumnos activos bajo el tope de 10) ya aplicado')").run();
      console.log(`[Migración] Bonus general +2pts dirección: aplicado a ${alumnosAfectados3.size} alumnos (${notasPendientes.length} notas) ✓`);
    }
  }
} catch(e) { console.warn('[Migración] Bonus general +2pts dirección:', e.message); }

// ── MIGRACIÓN: Bonus +5 puntos — Andreia Micheli Ozuna Sanches (Instrumentación Quirúrgica 2°) ──
// Pedido puntual del director. Se busca por nombre (normalizado, sin acentos)
// dentro de la carrera Instrumentación Quirúrgica ('instr'), curso 2° año, para
// no depender de un id hardcodeado. Se suma (no pisa) sobre cualquier
// director_pts previo, tope duro en 10, aplicado a todas las materias que
// cursa en el período activo.
try {
  const YA_APLICADO4 = db.prepare("SELECT valor FROM configuracion WHERE clave='bonus_dir_pts_ozuna_sanches_5_2026_07_aplicado'").get();
  if (!YA_APLICADO4) {
    const norm = s => (s||'').toString().normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase().trim();
    const objetivoTokens = norm('Andreia Micheli Ozuna Sanches').split(/\s+/).filter(Boolean);
    const candidatas = db.prepare(`
      SELECT al.id, al.nombre, al.apellido FROM alumnos al
      JOIN cursos cu ON al.curso_id = cu.id
      WHERE al.carrera_id='instr' AND cu.anio=2
    `).all();
    const match = candidatas.find(al => {
      const tokensAl = norm(`${al.nombre||''} ${al.apellido||''}`).split(/\s+/).filter(Boolean);
      return objetivoTokens.every(t => tokensAl.includes(t));
    });
    if (match) {
      const { calcularPuntaje } = require('./db');
      const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
      if (periodo) {
        const notas = db.prepare('SELECT n.* FROM notas n JOIN asignaciones a ON n.asignacion_id=a.id WHERE n.alumno_id=? AND a.periodo_id=?').all(match.id, periodo.id);
        const updNota = db.prepare('UPDATE notas SET director_pts=?, tp_total=?, puntaje_total=?, nota_final=?, estado=?, parcial_efectivo=?, final_efectivo=? WHERE id=?');
        notas.forEach(n => {
          let nuevoDir = (n.director_pts||0) + 5;
          if (nuevoDir > 10) nuevoDir = 10;
          const r = calcularPuntaje(n.tp1,n.tp2,n.tp3,n.tp4,n.tp5,n.parcial,n.parcial_recuperatorio,n.final_ord,n.final_recuperatorio,n.complementario,n.extraordinario,nuevoDir);
          updNota.run(nuevoDir, r.tp_total, r.puntaje, r.nota, r.estado, r.parcial_ef, r.final_ef, n.id);
        });
        db.prepare("INSERT INTO configuracion (clave,valor,descripcion) VALUES ('bonus_dir_pts_ozuna_sanches_5_2026_07_aplicado','1','Bonus +5pts dirección — Andreia Micheli Ozuna Sanches (Instrumentación Quirúrgica 2°) ya aplicado')").run();
        console.log(`[Migración] Bonus +5pts dirección: aplicado a ${match.apellido}, ${match.nombre} (${notas.length} notas) ✓`);
      }
    } else {
      console.warn('[Migración] Bonus +5pts Ozuna Sanches: no se encontró alumna con ese nombre en Instrumentación Quirúrgica 2° año — revisar manualmente');
    }
  }
} catch(e) { console.warn('[Migración] Bonus +5pts Ozuna Sanches:', e.message); }

// ── MIGRACIÓN: Corregir escala de notas (tabla de referencia) ────────────────
// La tabla `escala_notas` (solo de referencia/visualización — el cálculo real
// de la nota ya usa estos cortes en calcularPuntaje(), ver db.js) tenía valores
// por defecto desactualizados (60-69.99=2, 70-79.99=3, etc.) que no coincidían
// con la lógica real. El director confirmó la escala correcta: 1=0-69
// Reprobado, 2=70-77, 3=78-85, 4=86-93, 5=94-100.
try {
  const YA_APLICADA_ESC = db.prepare("SELECT valor FROM configuracion WHERE clave='escala_notas_corregida_2026_07'").get();
  if (!YA_APLICADA_ESC) {
    const updEsc = db.prepare('UPDATE escala_notas SET puntaje_min=?, puntaje_max=? WHERE nota=?');
    updEsc.run(0,  69.99, 1);
    updEsc.run(70, 77.99, 2);
    updEsc.run(78, 85.99, 3);
    updEsc.run(86, 93.99, 4);
    updEsc.run(94, 100,   5);
    db.prepare("INSERT INTO configuracion (clave,valor,descripcion) VALUES ('escala_notas_corregida_2026_07','1','Escala de notas corregida para coincidir con calcularPuntaje(): 1=0-69, 2=70-77, 3=78-85, 4=86-93, 5=94-100')").run();
    console.log('[Migración] Escala de notas corregida (1:0-69 / 2:70-77 / 3:78-85 / 4:86-93 / 5:94-100) ✓');
  }
} catch(e) { console.warn('[Migración] Escala de notas:', e.message); }

// ── MIGRACIÓN: Restaurar nota perdida — Dermatología Básica (bug #3, oninput) ──
// Detectado por el aviso "Posible pérdida de nota" del 2026-07-17 20:42:46 —
// el docente Carballo tenía cargado final_ord=4 y quedó vacío. Confirmado
// contra snapshot que sigue en NULL en producción (no se autocorrigió como los
// demás casos del mismo día). Se restaura solo si sigue en NULL (no pisa un
// valor real distinto que el docente haya cargado después).
try {
  const YA_APLICADA_REST1 = db.prepare("SELECT valor FROM configuracion WHERE clave='restaura_nota_dermato_azrt_2026_07_17'").get();
  if (!YA_APLICADA_REST1) {
    const { calcularPuntaje } = require('./db');
    const n = db.prepare("SELECT * FROM notas WHERE alumno_id='a_imp_22_azrt' AND asignacion_id='asig_cos107_1b'").get();
    if (n && n.final_ord === null) {
      const r = calcularPuntaje(n.tp1,n.tp2,n.tp3,n.tp4,n.tp5,n.parcial,n.parcial_recuperatorio,4,n.final_recuperatorio,n.complementario,n.extraordinario,n.director_pts);
      db.prepare('UPDATE notas SET final_ord=?, tp_total=?, puntaje_total=?, nota_final=?, estado=?, parcial_efectivo=?, final_efectivo=? WHERE id=?')
        .run(4, r.tp_total, r.puntaje, r.nota, r.estado, r.parcial_ef, r.final_ef, n.id);
      console.log('[Migración] Restaurada nota perdida — Dermatología Básica (final_ord=4) ✓');
    }
    db.prepare("INSERT INTO configuracion (clave,valor,descripcion) VALUES ('restaura_nota_dermato_azrt_2026_07_17','1','Restauración puntual final_ord=4 perdido el 2026-07-17')").run();
  }
} catch(e) { console.warn('[Migración] Restaurar nota Dermatología:', e.message); }

// ── MIGRACIÓN: Restaurar 10 "parcial" perdidos por el bug #2 (barrido incompleto) ──
// El primer barrido (commit 85dac0b, 66 casos) no cubrió estos 10: reconstruidos
// cruzando TODO el historial de auditoría (UPDATE_NOTA) contra el estado actual —
// se toma el último valor real de "parcial" que existía justo antes de un guardado
// que lo omitió (el patrón exacto del bug #2), y se confirma que sigue en NULL
// ahora mismo (si alguien lo volvió a cargar con un valor real después, no se toca).
// 6 de los 10 son de Anatomía y Fisiología Humana (Enfermería 1°, docente Higuchi) —
// coincide con el reporte de alumnos de esa materia el 2026-07-17.
try {
  const YA_APLICADA_REST2 = db.prepare("SELECT valor FROM configuracion WHERE clave='restaura_parcial_barrido2_2026_07_17'").get();
  if (!YA_APLICADA_REST2) {
    const { calcularPuntaje } = require('./db');
    const casos = [
      ['a_imp_121_wfdu', 'asig_doc_higuchi_COS_101_cosA_1b', 10],
      ['a_1778617162473_ger', 'asig_doc_higuchi_COS_101_cosA_1b', 17],
      ['a_imp_12_c9rl', 'asig_doc_higuchi_COS_101_cosA_1b', 20],
      ['a_1778443281792_aby', 'asig_doc_carballo_COS_205_cosA_2u', 19],
      ['a_1778458688773_bnp', 'asig_doc_higuchi_ENF_101_enf_1u', 13],
      ['a_1778459545141_1n5', 'asig_doc_higuchi_ENF_101_enf_1u', 20],
      ['a_1778459545406_7nv', 'asig_doc_higuchi_ENF_101_enf_1u', 10],
      ['a_1778459545608_tac', 'asig_doc_higuchi_ENF_101_enf_1u', 9],
      ['a_1778459545744_ovb', 'asig_doc_higuchi_ENF_101_enf_1u', 16],
      ['a_1778459545076_ffw', 'asig_doc_higuchi_ENF_101_enf_1u', 19],
    ];
    const updNota = db.prepare('UPDATE notas SET parcial=?, tp_total=?, puntaje_total=?, nota_final=?, estado=?, parcial_efectivo=?, final_efectivo=? WHERE id=?');
    let restaurados = 0;
    casos.forEach(([alumnoId, asigId, valor]) => {
      const n = db.prepare('SELECT * FROM notas WHERE alumno_id=? AND asignacion_id=?').get(alumnoId, asigId);
      if (n && n.parcial === null) {
        const r = calcularPuntaje(n.tp1,n.tp2,n.tp3,n.tp4,n.tp5,valor,n.parcial_recuperatorio,n.final_ord,n.final_recuperatorio,n.complementario,n.extraordinario,n.director_pts);
        updNota.run(valor, r.tp_total, r.puntaje, r.nota, r.estado, r.parcial_ef, r.final_ef, n.id);
        restaurados++;
      }
    });
    db.prepare("INSERT INTO configuracion (clave,valor,descripcion) VALUES ('restaura_parcial_barrido2_2026_07_17','1','Segundo barrido: 10 valores de parcial perdidos por bug #2 que el primer barrido no cubrió')").run();
    console.log(`[Migración] Segundo barrido bug #2: ${restaurados}/10 valores de parcial restaurados ✓`);
  }
} catch(e) { console.warn('[Migración] Segundo barrido bug #2:', e.message); }

// ── MIGRACIÓN: Restaurar 2 final_ord perdidos — Anatomía y Fisiología Humana ──
// Detectados por los avisos "Posible pérdida de nota" del 2026-07-20 21:55.
// Confirmado contra snapshot que ambos siguen en NULL (los otros dos avisos del
// mismo lote — Romero Cortaza y Arroquia Martinez Rosa — ya se autocorrigieron
// solos, no necesitan restauración). La materia real es la de Farmacia
// (asig_doc_rojas_FAR_101_farm_1u) — hay varias asignaciones distintas con el
// mismo nombre "Anatomía y Fisiología Humana" en otras carreras.
try {
  const YA_APLICADA_REST3 = db.prepare("SELECT valor FROM configuracion WHERE clave='restaura_final_ord_anatomia_farm_2026_07_20'").get();
  if (!YA_APLICADA_REST3) {
    const { calcularPuntaje } = require('./db');
    const casos = [
      ['a_1779150423136',    'asig_doc_rojas_FAR_101_farm_1u', 50],
      ['a_1778459610107_f7p','asig_doc_rojas_FAR_101_farm_1u', 50],
    ];
    const updNota = db.prepare('UPDATE notas SET final_ord=?, tp_total=?, puntaje_total=?, nota_final=?, estado=?, parcial_efectivo=?, final_efectivo=? WHERE id=?');
    let restaurados3 = 0;
    casos.forEach(([alumnoId, asigId, valor]) => {
      const n = db.prepare('SELECT * FROM notas WHERE alumno_id=? AND asignacion_id=?').get(alumnoId, asigId);
      if (n && n.final_ord === null) {
        const r = calcularPuntaje(n.tp1,n.tp2,n.tp3,n.tp4,n.tp5,n.parcial,n.parcial_recuperatorio,valor,n.final_recuperatorio,n.complementario,n.extraordinario,n.director_pts);
        updNota.run(valor, r.tp_total, r.puntaje, r.nota, r.estado, r.parcial_ef, r.final_ef, n.id);
        restaurados3++;
      }
    });
    db.prepare("INSERT INTO configuracion (clave,valor,descripcion) VALUES ('restaura_final_ord_anatomia_farm_2026_07_20','1','Restaura 2 final_ord=50 perdidos en Anatomía y Fisiología Humana (Farmacia, Rojas)')").run();
    console.log(`[Migración] Restaurados ${restaurados3}/2 final_ord — Anatomía y Fisiología Humana (Farmacia) ✓`);
  }
} catch(e) { console.warn('[Migración] Restaurar final_ord Anatomía Farmacia:', e.message); }

// ── MIGRACIÓN: Mover examen de Primeros Auxilios (Micheli Romero) al 15/07 ────
// Pedido puntual del director. Respeta el día de clase real (miércoles).
try {
  const upd = db.prepare("UPDATE examenes SET fecha='2026-07-15' WHERE id=?");
  let n = 0;
  ['ex_ford_asig_doc_romero_ENF_103_enf_1u','ex_ford_asig_doc_romero_RAD_103_rad_1u'].forEach(id => { const r = upd.run(id); if (r.changes) n++; });
  if (n) console.log(`[Migración] Primeros Auxilios (Romero) movido al 15/07 ✓ (${n} registros)`);
} catch(e) { console.warn('[Migración] Mover Primeros Auxilios Romero:', e.message); }

// ── MIGRACIÓN: Limpiar avisos de "Chequeo de integridad" ya generados ─────────
// El chequeo nocturno de integridad dejó de crear avisos visibles en el inicio
// (pedido del director, pantalla muy cargada — sigue registrado en auditoría).
// Esto borra los avisos de ese tipo que ya se habían generado en noches previas
// y que seguían apareciendo en Inicio y en Avisos aunque el código ya no los cree.
try {
  const r = db.prepare("DELETE FROM avisos WHERE id LIKE 'av_integ_%' OR titulo LIKE '🔍 Chequeo de integridad%'").run();
  if (r.changes) console.log(`[Migración] ${r.changes} aviso(s) de chequeo de integridad eliminado(s) ✓`);
} catch(e) { console.warn('[Migración] Limpiar avisos de integridad:', e.message); }

// ── MIGRACIÓN: Mover examen de Física Radiológica (Paulo Higuchi) al 15/07 ────
// Pedido puntual del director, EXCEPCIÓN explícita a la regla de día-de-clase:
// la materia se cursa los lunes, pero el 13/07 (lunes más cercano) Higuchi ya
// tenía 2 exámenes a las 19:00 (Anatomía y Fisiología Humana, Enfermería y
// Radiología) y el director prefirió el miércoles 15/07 antes que esperar al
// lunes 27/07. Verificado sin choque de aula/docente a esa hora (los únicos
// otros exámenes del 15/07 19:00 son de Romero, materia y año distintos).
try {
  const r = db.prepare("UPDATE examenes SET fecha='2026-07-15' WHERE id='ex_ford_asig_doc_higuchi_RAD_202_rad_2u'").run();
  if (r.changes) console.log('[Migración] Física Radiológica (Higuchi) movido al 15/07 — excepción día de clase ✓');
} catch(e) { console.warn('[Migración] Mover Física Radiológica Higuchi:', e.message); }

// ── MIGRACIÓN (CORREGIDA): Fusionar ficha duplicada de Sindy Recalde Pereira ──
// Diagnóstico real: existen DOS fichas de la misma alumna.
//   a_1778458688706_zbr (CON-2026-007, CI 6690171) — la ficha "vieja": tiene las
//     5 habilitaciones de Parcial Recuperatorio y los 9 pagos, pero estaba marcada
//     Inactivo y sus notas están vacías (nunca se cargó nada ahí).
//   a_1781566133474 (CON-2026-014, sin CI) — ficha duplicada creada después:
//     Activa, y es la que los docentes vienen usando de hecho (tiene notas reales
//     cargadas y asistencia), pero no tiene ninguna habilitación ni pago.
// Un intento anterior de este mismo fix reactivó por error la ficha vieja (vacía),
// lo que la hizo aparecer como una segunda fila en blanco junto a la ficha real
// — de ahí el reporte de "se borraron las notas" (no se borró nada, era la ficha
// vieja duplicada que se volvió visible). Este fix mueve habilitaciones y pagos
// a la ficha activa real y vuelve a ocultar la duplicada.
try {
  const oldId = 'a_1778458688706_zbr';
  const newId = 'a_1781566133474';
  const oldEx = db.prepare('SELECT id FROM alumnos WHERE id=?').get(oldId);
  const newEx = db.prepare('SELECT id FROM alumnos WHERE id=?').get(newId);
  if (oldEx && newEx) {
    const hMoved = db.prepare('UPDATE habilitaciones_examen SET alumno_id=? WHERE alumno_id=?').run(newId, oldId).changes;
    const pMoved = db.prepare('UPDATE pagos SET alumno_id=? WHERE alumno_id=?').run(newId, oldId).changes;
    db.prepare("UPDATE alumnos SET ci=? WHERE id=? AND (ci IS NULL OR ci='')").run('6690171', newId);
    db.prepare("UPDATE alumnos SET estado='Inactivo' WHERE id=?").run(oldId);
    console.log(`[Migración] Fusión ficha duplicada Sindy Recalde Pereira: ${hMoved} habilitaciones + ${pMoved} pagos movidos a la ficha activa ✓`);
  }
} catch(e) { console.warn('[Migración] Fusión duplicado Sindy:', e.message); }

// ── MIGRACIÓN: Unificar duplicados detectados en "Limpieza > Duplicados" ─────
// Casos SIN conflicto de datos (mismo curso, o sin notas/materias solapadas):
//   Roman Barreto, Luz Dahiana (RAD-2026-037 vs ALU-2026-002, mismo pago cargado 2 veces)
//   Fretes, Mabel Ibarra (IQ-2026-050 con pago vs RAD-2026-031 vacía, CI con 1 dígito faltante)
//   Mancuello Villalba, Lidia Rosa (COS-2026-036 vs COS-2026-109, CI con typo de 1 dígito,
//     mismo curso, notas en materias distintas sin solapar — no hay pérdida de datos)
// Usa la misma lógica que POST /api/alumnos/unificar (mueve pagos/notas/asistencia/becas/
// habilitaciones/constancias, fusiona campos vacíos, y guarda la eliminada en papelera 10 días
// por si hay que revertir). Casos con conflicto real de datos (notas distintas en la misma
// materia, o carreras/cursos distintos con datos en ambas) NO se tocan — quedan para que el
// director decida manualmente desde el panel.
try {
  function unificarAlumnos(conservar_id, eliminar_id, etiqueta) {
    const conservar = db.prepare('SELECT * FROM alumnos WHERE id=?').get(conservar_id);
    const eliminar = db.prepare('SELECT * FROM alumnos WHERE id=?').get(eliminar_id);
    if (!conservar || !eliminar) return;
    db.pragma('foreign_keys = OFF');
    const unif = db.transaction(() => {
      db.prepare('SELECT id FROM pagos WHERE alumno_id=?').all(eliminar_id).forEach(p => {
        db.prepare('UPDATE pagos SET alumno_id=? WHERE id=?').run(conservar_id, p.id);
      });
      db.prepare('SELECT * FROM notas WHERE alumno_id=?').all(eliminar_id).forEach(ne => {
        const exist = db.prepare('SELECT * FROM notas WHERE alumno_id=? AND asignacion_id=?').get(conservar_id, ne.asignacion_id);
        if (!exist) {
          db.prepare('UPDATE notas SET alumno_id=? WHERE id=?').run(conservar_id, ne.id);
        } else {
          const campos = ['tp1','tp2','tp3','tp4','tp5','tp_total','parcial','parcial_recuperatorio','parcial_efectivo','final_ord','final_recuperatorio','complementario','extraordinario','final_efectivo','puntaje_total','nota_final','director_pts'];
          const sets = campos.filter(c => (exist[c]==null||exist[c]==='') && ne[c]!=null && ne[c]!=='').map(c => `${c}=${ne[c]}`);
          if (sets.length) db.prepare(`UPDATE notas SET ${sets.join(',')} WHERE id=?`).run(exist.id);
          db.prepare('DELETE FROM notas WHERE id=?').run(ne.id);
        }
      });
      db.prepare('SELECT id, asignacion_id, fecha FROM asistencia WHERE alumno_id=?').all(eliminar_id).forEach(as => {
        const existeAsist = db.prepare('SELECT id FROM asistencia WHERE alumno_id=? AND asignacion_id=? AND fecha=?').get(conservar_id, as.asignacion_id, as.fecha);
        if (existeAsist) db.prepare('DELETE FROM asistencia WHERE id=?').run(as.id);
        else db.prepare('UPDATE asistencia SET alumno_id=? WHERE id=?').run(conservar_id, as.id);
      });
      db.prepare('UPDATE becas SET alumno_id=? WHERE alumno_id=?').run(conservar_id, eliminar_id);
      db.prepare('UPDATE habilitaciones_examen SET alumno_id=? WHERE alumno_id=?').run(conservar_id, eliminar_id);
      db.prepare('UPDATE constancias SET alumno_id=? WHERE alumno_id=?').run(conservar_id, eliminar_id);
      db.prepare('UPDATE qr_cambios SET alumno_id=? WHERE alumno_id=?').run(conservar_id, eliminar_id);
      ['telefono','ci','matricula'].forEach(c => {
        if ((!conservar[c] || conservar[c]==='') && eliminar[c]) db.prepare(`UPDATE alumnos SET ${c}=? WHERE id=?`).run(eliminar[c], conservar_id);
      });
      const pid = 'pap_'+Date.now()+'_dup_'+Math.random().toString(36).slice(2,6);
      const expira = new Date(Date.now()+30*24*60*60*1000).toISOString().slice(0,19).replace('T',' ');
      db.prepare('INSERT OR IGNORE INTO papelera (id,tipo,nombre_display,datos_json,eliminado_por,expira_en) VALUES (?,?,?,?,?,?)')
        .run(pid, 'alumno_duplicado', `${eliminar.apellido||''}, ${eliminar.nombre||''} (duplicado unificado — ${etiqueta})`,
          JSON.stringify({ alumno: eliminar, motivo: 'unificacion_duplicados_migracion', conservar_id }), null, expira);
      db.prepare('DELETE FROM alumnos WHERE id=?').run(eliminar_id);
      if (eliminar.usuario_id && eliminar.usuario_id !== conservar.usuario_id) {
        db.prepare('DELETE FROM usuarios WHERE id=?').run(eliminar.usuario_id);
      }
    });
    unif();
    db.pragma('foreign_keys = ON');
    console.log(`[Migración] Duplicado unificado (${etiqueta}): conservado ${conservar_id}, eliminado ${eliminar_id} ✓`);
  }
  unificarAlumnos('a_1778461783884_hi9', 'a_1778628769891', 'Roman Barreto, Luz Dahiana');
  unificarAlumnos('a_1778460587065_ofo', 'a_1778461783463_wz3', 'Fretes, Mabel Ibarra');
  unificarAlumnos('a_1778443282198_ay0', 'a_1781047048561', 'Mancuello Villalba, Lidia Rosa');
} catch(e) { console.warn('[Migración] Unificar duplicados:', e.message); }

// ── MIGRACIÓN: Unificar duplicados restantes (decisión del director) ─────────
//   Cano Mora, Camili Mariel: conservar RAD-2026-041 (4 materias con nota vs 3,
//     y ya tiene la nota más alta de "Salud Pública" (19 vs 10) — la fusión no
//     sobreescribe valores existentes, así que el 19 queda intacto).
//   Vergara Vega, Helen Diana: conservar la ficha de Cosmiatría (6 materias con
//     nota); se mueven también los 3 pagos que estaban en la ficha de
//     Instrumentación Quirúrgica.
//   Martinez Ribas, Rene Matias: conservar Farmacia 1° (5 materias con nota vs 0);
//     se mueven también los pagos de la ficha de Farmacia 2°.
try {
  function unificarAlumnos2(conservar_id, eliminar_id, etiqueta) {
    const conservar = db.prepare('SELECT * FROM alumnos WHERE id=?').get(conservar_id);
    const eliminar = db.prepare('SELECT * FROM alumnos WHERE id=?').get(eliminar_id);
    if (!conservar || !eliminar) return;
    db.pragma('foreign_keys = OFF');
    const unif = db.transaction(() => {
      db.prepare('SELECT id FROM pagos WHERE alumno_id=?').all(eliminar_id).forEach(p => {
        db.prepare('UPDATE pagos SET alumno_id=? WHERE id=?').run(conservar_id, p.id);
      });
      db.prepare('SELECT * FROM notas WHERE alumno_id=?').all(eliminar_id).forEach(ne => {
        const exist = db.prepare('SELECT * FROM notas WHERE alumno_id=? AND asignacion_id=?').get(conservar_id, ne.asignacion_id);
        if (!exist) {
          db.prepare('UPDATE notas SET alumno_id=? WHERE id=?').run(conservar_id, ne.id);
        } else {
          const campos = ['tp1','tp2','tp3','tp4','tp5','tp_total','parcial','parcial_recuperatorio','parcial_efectivo','final_ord','final_recuperatorio','complementario','extraordinario','final_efectivo','puntaje_total','nota_final','director_pts'];
          const sets = campos.filter(c => (exist[c]==null||exist[c]==='') && ne[c]!=null && ne[c]!=='').map(c => `${c}=${ne[c]}`);
          if (sets.length) db.prepare(`UPDATE notas SET ${sets.join(',')} WHERE id=?`).run(exist.id);
          db.prepare('DELETE FROM notas WHERE id=?').run(ne.id);
        }
      });
      db.prepare('SELECT id, asignacion_id, fecha FROM asistencia WHERE alumno_id=?').all(eliminar_id).forEach(as => {
        const existeAsist = db.prepare('SELECT id FROM asistencia WHERE alumno_id=? AND asignacion_id=? AND fecha=?').get(conservar_id, as.asignacion_id, as.fecha);
        if (existeAsist) db.prepare('DELETE FROM asistencia WHERE id=?').run(as.id);
        else db.prepare('UPDATE asistencia SET alumno_id=? WHERE id=?').run(conservar_id, as.id);
      });
      db.prepare('UPDATE becas SET alumno_id=? WHERE alumno_id=?').run(conservar_id, eliminar_id);
      db.prepare('UPDATE habilitaciones_examen SET alumno_id=? WHERE alumno_id=?').run(conservar_id, eliminar_id);
      db.prepare('UPDATE constancias SET alumno_id=? WHERE alumno_id=?').run(conservar_id, eliminar_id);
      db.prepare('UPDATE qr_cambios SET alumno_id=? WHERE alumno_id=?').run(conservar_id, eliminar_id);
      ['telefono','ci','matricula'].forEach(c => {
        if ((!conservar[c] || conservar[c]==='') && eliminar[c]) db.prepare(`UPDATE alumnos SET ${c}=? WHERE id=?`).run(eliminar[c], conservar_id);
      });
      const pid = 'pap_'+Date.now()+'_dup_'+Math.random().toString(36).slice(2,6);
      const expira = new Date(Date.now()+30*24*60*60*1000).toISOString().slice(0,19).replace('T',' ');
      db.prepare('INSERT OR IGNORE INTO papelera (id,tipo,nombre_display,datos_json,eliminado_por,expira_en) VALUES (?,?,?,?,?,?)')
        .run(pid, 'alumno_duplicado', `${eliminar.apellido||''}, ${eliminar.nombre||''} (duplicado unificado — ${etiqueta})`,
          JSON.stringify({ alumno: eliminar, motivo: 'unificacion_duplicados_migracion', conservar_id }), null, expira);
      db.prepare('DELETE FROM alumnos WHERE id=?').run(eliminar_id);
      if (eliminar.usuario_id && eliminar.usuario_id !== conservar.usuario_id) {
        db.prepare('DELETE FROM usuarios WHERE id=?').run(eliminar.usuario_id);
      }
    });
    unif();
    db.pragma('foreign_keys = ON');
    console.log(`[Migración] Duplicado unificado (${etiqueta}): conservado ${conservar_id}, eliminado ${eliminar_id} ✓`);
  }
  unificarAlumnos2('a_1778461784149_tmq', 'a_1780357984195', 'Cano Mora, Camili Mariel');
  unificarAlumnos2('a_1778628627552', 'a_1778460585399_9nh', 'Vergara Vega, Helen Diana (conservada en Cosmiatría)');
  unificarAlumnos2('a_1778460281546_zyf', 'a_1778446683848_4as', 'Martinez Ribas, Rene Matias (conservado en Farmacia 1°)');
} catch(e) { console.warn('[Migración] Unificar duplicados (decisión director):', e.message); }

// ── MIGRACIÓN: Nuevas materias Electricidad Industrial — Instalación y Seguridad ──
try {
  const insMateria = db.prepare(`INSERT OR IGNORE INTO materias
    (id, carrera_id, nombre, codigo, horas_semanales, anio, peso_tp, peso_parcial, peso_final, docente_id)
    VALUES (?, 'elec', ?, ?, 4, 2, 25, 25, 50, 'doc_mareco')`);
  insMateria.run('m_elc_206', 'Instalación Eléctrica', 'ELC-206');
  insMateria.run('m_elc_207', 'Seguridad Eléctrica',   'ELC-207');
  console.log('[Migración] Materias Instalación y Seguridad Eléctrica creadas ✓');
} catch(e) { console.warn('[Migración] Materias Electricidad nuevas:', e.message); }

// ── MIGRACIÓN: sistema de sedes ───────────────────────────────────────────────
try {
  db.exec(`CREATE TABLE IF NOT EXISTS sedes (
    id TEXT PRIMARY KEY,
    nombre TEXT NOT NULL,
    ciudad TEXT,
    activa INTEGER DEFAULT 1
  )`);
  db.prepare("INSERT OR IGNORE INTO sedes VALUES ('pjc','Pedro Juan Caballero','Pedro Juan Caballero',1)").run();
  db.prepare("INSERT OR IGNORE INTO sedes VALUES ('cc','Cerro Corá','Cerro Corá',1)").run();
} catch(e) { console.warn('[Migración] sedes tabla:', e.message); }

try { db.prepare("ALTER TABLE carreras ADD COLUMN sede_id TEXT DEFAULT 'pjc'").run(); } catch {}
try { db.prepare("UPDATE carreras SET sede_id='pjc' WHERE sede_id IS NULL").run(); } catch {}
try { db.prepare("ALTER TABLE docentes ADD COLUMN sede_id TEXT DEFAULT 'pjc'").run(); } catch {}
try { db.prepare('ALTER TABLE docentes ADD COLUMN wa_recordatorios_activo INTEGER NOT NULL DEFAULT 1').run(); } catch {}
try { db.prepare("UPDATE docentes SET sede_id='pjc' WHERE sede_id IS NULL").run(); } catch {}
try { db.prepare("ALTER TABLE avisos ADD COLUMN sede_id TEXT DEFAULT 'pjc'").run(); } catch {}
try { db.prepare("UPDATE avisos SET sede_id='pjc' WHERE sede_id IS NULL").run(); } catch {}
// ── Avisos académicos vs. del sistema (pedido del director, para mejor organización) ──
// 'academico': exámenes, notas, reemplazos, comunicados — todo lo que ya existía.
// 'sistema': solo los avisos técnicos/infraestructura (hoy, únicamente el watchdog de
// WhatsApp — conexión caída/restablecida). Clasificación retroactiva por prefijo de id.
try { db.prepare("ALTER TABLE avisos ADD COLUMN categoria TEXT NOT NULL DEFAULT 'academico'").run(); } catch {}
try { db.prepare("UPDATE avisos SET categoria='sistema' WHERE id LIKE 'av\\_wa\\_%' ESCAPE '\\'").run(); } catch {}
try { db.prepare("ALTER TABLE solicitudes_registro ADD COLUMN sede_id TEXT DEFAULT 'pjc'").run(); } catch {}
try { db.prepare("UPDATE solicitudes_registro SET sede_id='pjc' WHERE sede_id IS NULL").run(); } catch {}

try {
  const carrerasPJC = db.prepare("SELECT * FROM carreras WHERE sede_id='pjc'").all();
  const copiarCC = db.transaction(() => {
    for (const c of carrerasPJC) {
      const ccId = 'cc_' + c.id;
      if (!db.prepare("SELECT id FROM carreras WHERE id=?").get(ccId)) {
        db.prepare("INSERT INTO carreras (id,nombre,codigo,turno,semestres,activa,sede_id) VALUES (?,?,?,?,?,1,'cc')")
          .run(ccId, c.nombre, c.codigo, c.turno, c.semestres);
        const mats = db.prepare("SELECT * FROM materias WHERE carrera_id=?").all(c.id);
        for (const m of mats) {
          db.prepare("INSERT OR IGNORE INTO materias (id,carrera_id,nombre,codigo,horas_semanales,anio,peso_tp,peso_parcial,peso_final) VALUES (?,?,?,?,?,?,?,?,?)")
            .run('cc_'+m.id, ccId, m.nombre, m.codigo, m.horas_semanales, m.anio, m.peso_tp||25, m.peso_parcial||25, m.peso_final||50);
        }
      }
    }
  });
  copiarCC();
  console.log('[Sedes] ✔ Estructura Cerro Corá lista (carreras + materias vacías)');
} catch(e) { console.warn('[Sedes] Error copiando carreras CC:', e.message); }

// Backup a GitHub — SOLO por el cron de las 23:00 (ver más abajo), cada 48hs.
// Antes también se disparaba 15s después de cada arranque del servidor, lo cual
// subía la base entera (~200MB, ~266MB en base64) en CADA deploy — con varios
// deploys por día durante desarrollo activo, eso solo multiplicaba el tráfico de
// red facturado por Railway sin aportar ningún resguardo real adicional.
const { cloudBackupDrive } = require('./cloud-backup');


// ── HORA DEL SISTEMA (con offset manual) ─────────────────────────────────────
let _timeOffsetMs = 0;
try {
  const row = db.prepare("SELECT valor FROM configuracion WHERE clave='time_offset_ms'").get();
  if (row) _timeOffsetMs = parseInt(row.valor, 10) || 0;
} catch {}
function nowSys() { return new Date(Date.now() + _timeOffsetMs); }
function nowStr() { return nowSys().toISOString().replace('T',' ').slice(0,19); }
function nowDate() { return nowSys().toISOString().split('T')[0]; }

// ── TEXTO QUE VIENE DE AFUERA (formularios públicos, WhatsApp, lo que lee la IA de una imagen) ───────────────────
// Se limpia ANTES de guardarlo para que nunca pueda llevar código a las pantallas del panel (el panel arma muchas listas con
// innerHTML). Las pantallas que muestran estos datos además los escapan al dibujarlos (escH en index.html): son dos capas.
// Nombres: solo letras (con tildes), espacios, punto y guion; la comilla simple se vuelve ’ (D'Elía → D’Elía).
function limpiarNombre(s, max = 80) {
  return String(s == null ? '' : s).normalize('NFC').replace(/['`´]/g, '’').replace(/[^\p{L}\p{M}\s.’-]/gu, '')
    .replace(/\s+/g, ' ').trim().slice(0, max);
}
function limpiarTelefono(s) { return String(s == null ? '' : s).replace(/[^\d+()\-\s.]/g, '').replace(/\s+/g, ' ').trim().slice(0, 30); }
// Texto libre (mensajes, respuestas, datos leídos por la IA): se conserva casi todo, pero los símbolos que arman código HTML o
// rompen un atributo se cambian por otros parecidos (< → ‹, > → ›, " → ”, ' → ’, & → ＆, ` → ´, \ → ／).
function neutralizarHTML(s, max = 4000) {
  return String(s == null ? '' : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/</g, '‹').replace(/>/g, '›').replace(/"/g, '”').replace(/'/g, '’').replace(/&/g, '＆').replace(/`/g, '´').replace(/\\/g, '／')
    .slice(0, max);
}
// Datos de una persona que llegan por un formulario público: nombre, apellido, teléfono y cédula limpios; ids solo con letras/números
function limpiarPersona(b) {
  const o = { ...(b || {}) };
  if ('nombre' in o) o.nombre = limpiarNombre(o.nombre);
  if ('apellido' in o) o.apellido = limpiarNombre(o.apellido);
  if ('telefono' in o) o.telefono = limpiarTelefono(o.telefono);
  if ('ci' in o) o.ci = String(o.ci == null ? '' : o.ci).replace(/\D/g, '').slice(0, 15);
  for (const k of ['tipo', 'alumno_id', 'carrera_id', 'curso_id', 'division']) if (k in o && o[k] != null) o[k] = String(o[k]).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 60);
  if ('anio' in o && o.anio != null) o.anio = String(o.anio).replace(/\D/g, '').slice(0, 2);
  return o;
}

// ── AUDITORÍA ─────────────────────────────────────────────────────────────────
function audit(usuario_id, accion, tabla, registro_id, detalle = null) {
  try {
    const ctx = _reqCtx.getStore();
    db.prepare('INSERT INTO auditoria (id,usuario_id,accion,tabla,registro_id,detalle,fecha,ip,dispositivo,origen) VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      'aud_'+Date.now()+'_'+Math.random().toString(36).slice(2,5),
      usuario_id, accion, tabla, String(registro_id||''), detalle ? JSON.stringify(detalle) : null, nowStr(),
      ctx ? ctx.ip : null, ctx ? ctx.dispositivo : null, ctx ? ctx.origen : 'automatico'
    );
  } catch(e) { console.error('Audit error:', e.message); }
}

// ── AUTH ──────────────────────────────────────────────────────────────────────
function auth(roles = []) {
  return (req, res, next) => {
    // Aceptar token por header Authorization O por query param ?token= (para descargas directas)
    const token = req.headers.authorization?.split(' ')[1] || req.query.token;
    if (!token) return res.status(401).json({ error: 'Sin autorización' });
    try {
      const u = jwt.verify(token, JWT_SECRET);
      if (roles.length && !roles.includes(u.rol)) return res.status(403).json({ error: 'Acceso denegado' });
      req.user = u;
      next();
    } catch { res.status(401).json({ error: 'Token inválido' }); }
  };
}
const ADM = ['director'];
const ADM_SEC = ['director'];

// ── DESCARGA DE BASE DE DATOS (solo director) ─────────────────────────────────
app.get('/api/admin/descargar-db', auth(ADM), (req, res) => {
  const { DB_PATH } = require('./db');
  const fs = require('fs');
  if (!fs.existsSync(DB_PATH)) return res.status(404).json({ error: 'DB no encontrada' });
  const fecha = new Date().toISOString().slice(0,10);
  res.setHeader('Content-Disposition', `attachment; filename="its_${fecha}.db"`);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.sendFile(DB_PATH);
});

// ── ENDPOINT DE EMERGENCIA: resetear la contraseña del director ───────────────────────────────────────
// Antes estaba abierto: cualquiera que abriera /api/setup dejaba la contraseña del director en una clave conocida.
// Ahora hace falta la clave de la variable de entorno SETUP_KEY (mínimo 16 caracteres), y la contraseña nueva es
// aleatoria (se muestra una sola vez en la respuesta). Sin SETUP_KEY configurada el endpoint no existe (404).
// La clave va como ?k=... o en el header x-setup-key. Cada intento, bueno o malo, queda en auditoría.
// (Si el director no existe, db.js ya lo crea al arrancar; acá solo se recrea por si se borró con el sistema andando.)
app.get('/api/setup', loginLimiter, (req, res) => {
  const crypto = require('crypto');
  const clave = String(process.env.SETUP_KEY || '');
  if (clave.length < 16) return res.status(404).json({ error: 'No disponible' });
  const dada = String(req.headers['x-setup-key'] || (typeof req.query.k === 'string' ? req.query.k : ''));
  const hash = (s) => crypto.createHash('sha256').update(s).digest(); // mismo largo siempre: no filtra el largo de la clave
  if (!crypto.timingSafeEqual(hash(dada), hash(clave))) {
    audit('desconocido', 'SETUP_FAIL', 'usuarios', 'u_director', { motivo: 'clave_incorrecta' });
    return res.status(403).json({ error: 'Clave incorrecta' });
  }
  try {
    const nueva = crypto.randomBytes(9).toString('base64url'); // 12 caracteres
    const passwordHash = bcrypt.hashSync(nueva, 10);
    const existe = db.prepare("SELECT id FROM usuarios WHERE email='director@its.edu.py'").get();
    if (!existe) {
      db.prepare('INSERT INTO usuarios (id,nombre,apellido,email,password_hash,rol,activo) VALUES (?,?,?,?,?,?,1)')
        .run('u_director','Director','Sistema','director@its.edu.py',passwordHash,'director');
    } else {
      db.prepare("UPDATE usuarios SET password_hash=?, activo=1 WHERE email='director@its.edu.py'").run(passwordHash);
    }
    audit('sistema', existe ? 'SETUP_RESET_DIRECTOR' : 'SETUP_CREAR_DIRECTOR', 'usuarios', 'u_director', null);
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true, email: 'director@its.edu.py', password: nueva,
      mensaje: `${existe ? 'Contraseña del director reseteada' : 'Director creado'}. Email: director@its.edu.py / Pass: ${nueva} — cambiala apenas entres.`
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/login', loginLimiter, (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email y contraseña requeridos' });
  // Buscar por email, por CI, o por email generado desde CI (ci@its.edu.py)
  const ciEmail = `${email}@its.edu.py`;
  const u = db.prepare('SELECT * FROM usuarios WHERE (email=? OR ci=? OR email=?) AND activo=1').get(email, email, ciEmail);
  // Intentos fallidos: se guarda el usuario escrito (NUNCA la contraseña), la IP y el dispositivo (ver audit()).
  if (!u) { audit('desconocido', 'LOGIN_FAIL', 'usuarios', '', { email: String(email).slice(0, 80), motivo: 'usuario_inexistente' }); return res.status(401).json({ error: 'Credenciales incorrectas' }); }

  let autenticado = bcrypt.compareSync(password, u.password_hash);

  // Alumnos: aceptar tanto la CI completa como los últimos 3 dígitos.
  // Si el alumno ingresa cualquiera de las dos y el hash no coincide
  // (passwords viejos), se autentica igual y el hash se actualiza a CI completa.
  // Si la contraseña se cambió (clave_cambiada), vale solo la nueva: el atajo la pisaría.
  if (!autenticado && u.rol === 'alumno' && u.ci && !u.clave_cambiada) {
    const ciLimpia = String(u.ci).replace(/[^0-9]/g, '');
    const ultimos3 = ciLimpia.slice(-3);
    if (password === ciLimpia || password === ultimos3) {
      db.prepare('UPDATE usuarios SET password_hash=? WHERE id=?').run(bcrypt.hashSync(ciLimpia, 10), u.id);
      autenticado = true;
    }
  }

  if (!autenticado) {
    audit(u.id, 'LOGIN_FAIL', 'usuarios', u.id, { email: String(email).slice(0, 80), motivo: 'contrasena_incorrecta' });
    // Alerta al director: 5 o más fallos seguidos sobre la misma cuenta en 15 minutos (una sola alerta por ventana).
    try {
      const desde = new Date(nowSys().getTime() - 15 * 60000).toISOString().replace('T', ' ').slice(0, 19);
      const fallos = db.prepare("SELECT COUNT(*) n FROM auditoria WHERE accion='LOGIN_FAIL' AND usuario_id=? AND fecha>=?").get(u.id, desde).n;
      if (fallos >= 5 && fallos % 5 === 0) {
        _avisarDirectorWA('🔐 Intentos fallidos de ingreso', `Cuenta: <strong>${u.apellido||''}, ${u.nombre||''}</strong> (${u.rol}) — ${fallos} intentos fallidos en los últimos 15 minutos. Ver detalle (IP y dispositivo) en Auditoría → LOGIN_FAIL.`, true);
      }
    } catch (e) { console.warn('[LOGIN_FAIL] alerta:', e.message); }
    return res.status(401).json({ error: 'Credenciales incorrectas' });
  }
  let docenteId = null, alumnoId = null;
  if (u.rol === 'docente') {
    const doc = db.prepare('SELECT id FROM docentes WHERE usuario_id=?').get(u.id);
    docenteId = doc?.id || null;
  }
  if (u.rol === 'alumno') alumnoId = db.prepare('SELECT id FROM alumnos WHERE usuario_id=?').get(u.id)?.id;
  const sede = u.rol === 'director' ? 'pjc' : (u.rol === 'docente' ? (db.prepare('SELECT sede_id FROM docentes WHERE usuario_id=?').get(u.id)?.sede_id || 'pjc') : 'pjc');
  const token = jwt.sign({ id: u.id, nombre: u.nombre, apellido: u.apellido, rol: u.rol, email: u.email, docenteId, alumnoId, sede }, JWT_SECRET, { expiresIn: '8h' });
  audit(u.id, 'LOGIN', 'usuarios', u.id, { email: u.email });
  res.json({ token, user: { id: u.id, nombre: u.nombre, apellido: u.apellido, rol: u.rol, email: u.email, docenteId, alumnoId, sede } });
});

// ── SEDES ─────────────────────────────────────────────────────────────────────
app.get('/api/sedes', auth(ADM), (req, res) => {
  res.json(db.prepare("SELECT * FROM sedes WHERE activa=1 ORDER BY nombre").all());
});
app.post('/api/cambiar-sede', auth(ADM), (req, res) => {
  const { sede_id } = req.body;
  const sede = db.prepare("SELECT * FROM sedes WHERE id=? AND activa=1").get(sede_id);
  if (!sede) return res.status(400).json({ error: 'Sede no válida' });
  const u = req.user;
  const token = jwt.sign({ id: u.id, nombre: u.nombre, apellido: u.apellido, rol: u.rol, email: u.email, docenteId: u.docenteId, alumnoId: u.alumnoId, sede: sede_id }, JWT_SECRET, { expiresIn: '8h' });
  res.json({ token, sede });
});

// ── USUARIOS ──────────────────────────────────────────────────────────────────
app.get('/api/usuarios/directores', auth(['director']), (req, res) => {
  res.json(db.prepare("SELECT id,nombre,apellido,email,ci,activo,rol FROM usuarios WHERE rol IN ('director','docente','alumno') ORDER BY rol,nombre").all());
});
app.post('/api/usuarios/directores', auth(['director']), (req, res) => {
  const { nombre, apellido, email, password, ci, rol } = req.body;
  if (!nombre || !email || !password) return res.status(400).json({ error: 'Completar nombre, email y contraseña' });
  const existe = db.prepare('SELECT id FROM usuarios WHERE email=?').get(email);
  if (existe) return res.status(400).json({ error: 'Ya existe un usuario con ese email' });
  const id = 'u_' + Date.now();
  db.prepare('INSERT INTO usuarios (id,nombre,apellido,email,ci,password_hash,rol) VALUES (?,?,?,?,?,?,?)').run(id, nombre, apellido||'', email, ci||'', bcrypt.hashSync(password, 10), rol||'director');
  res.json({ id });
});
app.put('/api/usuarios/directores/:id', auth(['director']), (req, res) => {
  const { nombre, apellido, email, ci, rol, activo } = req.body;
  db.prepare('UPDATE usuarios SET nombre=?,apellido=?,email=?,ci=?,rol=?,activo=? WHERE id=?').run(nombre, apellido||'', email, ci||'', rol||'director', activo?1:0, req.params.id);
  res.json({ ok: true });
});
app.put('/api/docentes/vincular', auth(ADM), (req, res) => {
  const { docente_id, usuario_id } = req.body;
  db.prepare('UPDATE docentes SET usuario_id=? WHERE id=?').run(usuario_id, docente_id);
  res.json({ ok: true });
});
app.put('/api/usuarios/directores/:id/password', auth(['director']), (req, res) => {
  const { password } = req.body;
  if (!password || password.length < 4) return res.status(400).json({ error: 'Contraseña muy corta' });
  db.prepare('UPDATE usuarios SET password_hash=? WHERE id=?').run(bcrypt.hashSync(password, 10), req.params.id);
  claveAlumno.anotar(req.params.id, password);
  res.json({ ok: true });
});
app.delete('/api/usuarios/directores/:id', auth(['director']), (req, res) => {
  if (req.params.id === req.user.id) return res.status(400).json({ error: 'No podés eliminar tu propia cuenta' });
  db.prepare('DELETE FROM usuarios WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// ── MI PERFIL ─────────────────────────────────────────────────────────────────
app.get('/api/mi-perfil', auth(), (req, res) => {
  const u = db.prepare('SELECT id,nombre,apellido,email,ci,rol FROM usuarios WHERE id=?').get(req.user.id);
  if (u?.rol === 'docente') {
    const d = db.prepare('SELECT id,telefono,titulo,especialidad FROM docentes WHERE usuario_id=?').get(req.user.id);
    return res.json({ ...u, telefono: d?.telefono||null, docente_id: d?.id||null, titulo: d?.titulo||null });
  }
  res.json(u);
});
app.put('/api/mi-perfil/telefono', auth(['docente']), (req, res) => {
  const { telefono } = req.body;
  db.prepare('UPDATE docentes SET telefono=? WHERE usuario_id=?').run(telefono||null, req.user.id);
  res.json({ ok: true });
});
app.put('/api/mi-perfil/password', auth(), (req, res) => {
  const { actual, nueva } = req.body;
  const u = db.prepare('SELECT password_hash FROM usuarios WHERE id=?').get(req.user.id);
  if (!bcrypt.compareSync(actual, u.password_hash)) return res.status(400).json({ error: 'Contraseña actual incorrecta' });
  if (!nueva || nueva.length < 4) return res.status(400).json({ error: 'La nueva contraseña es muy corta' });
  db.prepare('UPDATE usuarios SET password_hash=? WHERE id=?').run(bcrypt.hashSync(nueva, 10), req.user.id);
  claveAlumno.anotar(req.user.id, nueva);
  res.json({ ok: true });
});

// ── ESCALA ────────────────────────────────────────────────────────────────────
app.get('/api/escala', auth(), (req, res) => res.json(db.prepare('SELECT * FROM escala_notas ORDER BY nota').all()));
app.put('/api/escala', auth(ADM), (req, res) => {
  const { escala } = req.body;
  const upd = db.prepare('UPDATE escala_notas SET nota=?,puntaje_min=?,puntaje_max=?,descripcion=? WHERE id=?');
  db.transaction(() => escala.forEach(e => upd.run(e.nota, e.puntaje_min, e.puntaje_max, e.descripcion, e.id)))();
  res.json({ ok: true });
});

// ── INSTITUCIÓN ───────────────────────────────────────────────────────────────
// Endpoint público: solo devuelve el logo (para la pantalla de login)
app.get('/api/logo', (req, res) => {
  const inst = db.prepare('SELECT logo_base64 FROM institucion WHERE id=1').get();
  res.json({ logo: inst?.logo_base64 || null });
});
app.get('/api/institucion', auth(), (req, res) => {
  const cached = cacheGet('institucion');
  if (cached) return res.json(cached);
  const data = db.prepare('SELECT * FROM institucion WHERE id=1').get();
  cacheSet('institucion', data);
  res.json(data);
});
app.put('/api/institucion', auth(ADM), (req, res) => {
  const { nombre, telefono, email, direccion, mision } = req.body;
  db.prepare('UPDATE institucion SET nombre=?,telefono=?,email=?,direccion=?,mision=? WHERE id=1').run(nombre,telefono||'',email||'',direccion||'',mision||'');
  cacheInvalidate('institucion');
  res.json({ ok: true });
});
app.post('/api/institucion/logo', auth(ADM), upload.single('logo'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No se recibió archivo' });
  const b64 = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
  db.prepare('UPDATE institucion SET logo_base64=? WHERE id=1').run(b64);
  cacheInvalidate('institucion');
  res.json({ ok: true, logo_base64: b64 });
});

// ── PERÍODOS ──────────────────────────────────────────────────────────────────
app.get('/api/periodos', auth(), (req, res) => {
  const cached = cacheGet('periodos');
  if (cached) return res.json(cached);
  const data = db.prepare('SELECT * FROM periodos ORDER BY anio DESC').all();
  cacheSet('periodos', data);
  res.json(data);
});
app.post('/api/periodos', auth(ADM), (req, res) => {
  const { nombre, anio, semestre, fecha_inicio, fecha_fin } = req.body;
  const id = db.prepare('INSERT INTO periodos (nombre,anio,semestre,fecha_inicio,fecha_fin) VALUES (?,?,?,?,?)').run(nombre,anio,semestre,fecha_inicio,fecha_fin).lastInsertRowid;
  cacheInvalidate('periodos');
  res.json({ id });
});
app.put('/api/periodos/:id/activar', auth(ADM), (req, res) => {
  db.prepare('UPDATE periodos SET activo=0').run();
  db.prepare('UPDATE periodos SET activo=1 WHERE id=?').run(req.params.id);
  cacheInvalidate('periodos');
  res.json({ ok: true });
});
app.delete('/api/periodos/:id', auth(ADM), (req, res) => {
  db.prepare('DELETE FROM periodos WHERE id=?').run(req.params.id);
  cacheInvalidate('periodos');
  res.json({ ok: true });
});

// ── CARRERAS ──────────────────────────────────────────────────────────────────
app.get('/api/carreras', auth(), (req, res) => {
  const sede = req.user.sede || 'pjc';
  const cacheKey = 'carreras_' + sede;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json(cached);
  const rows = db.prepare(`
    SELECT c.*,
      COUNT(DISTINCT CASE WHEN a.estado='Activo' THEN a.id END) as total_alumnos,
      COUNT(DISTINCT m.id) as total_materias
    FROM carreras c
    LEFT JOIN alumnos a ON c.id=a.carrera_id
    LEFT JOIN materias m ON c.id=m.carrera_id
    WHERE c.sede_id=?
    GROUP BY c.id ORDER BY c.nombre`).all(sede);
  const cursosPorCarrera = db.prepare('SELECT cu.* FROM cursos cu JOIN carreras ca ON cu.carrera_id=ca.id WHERE ca.sede_id=? ORDER BY cu.carrera_id,cu.anio,cu.division').all(sede);
  rows.forEach(c => { c.cursos = cursosPorCarrera.filter(cu => cu.carrera_id === c.id); });
  cacheSet(cacheKey, rows);
  res.json(rows);
});
app.post('/api/carreras', auth(ADM), (req, res) => {
  const { nombre, codigo, turno, semestres } = req.body;
  const sede = req.user.sede || 'pjc';
  const prefix = sede === 'pjc' ? '' : sede + '_';
  const id = prefix + codigo.toLowerCase().replace(/\s/g,'_') + '_' + Date.now()%1000;
  db.prepare('INSERT INTO carreras (id,nombre,codigo,turno,semestres,activa,sede_id) VALUES (?,?,?,?,?,1,?)').run(id,nombre,codigo,turno,semestres||4,sede);
  cacheInvalidate('carreras_pjc','carreras_cc','cursos_pjc','cursos_cc');
  res.json({ id });
});
app.put('/api/carreras/:id', auth(ADM), (req, res) => {
  const { nombre, codigo, turno, semestres, activa } = req.body;
  db.prepare('UPDATE carreras SET nombre=?,codigo=?,turno=?,semestres=?,activa=? WHERE id=?').run(nombre,codigo,turno,semestres,activa?1:0,req.params.id);
  cacheInvalidate('carreras_pjc','carreras_cc','cursos_pjc','cursos_cc');
  res.json({ ok: true });
});
app.delete('/api/carreras/:id', auth(ADM), (req, res) => {
  db.prepare('DELETE FROM carreras WHERE id=?').run(req.params.id);
  cacheInvalidate('carreras_pjc','carreras_cc','cursos_pjc','cursos_cc');
  res.json({ ok: true });
});

// ── CURSOS ────────────────────────────────────────────────────────────────────
app.get('/api/cursos', auth(), (req, res) => {
  const sede = req.user.sede || 'pjc';
  const { carrera_id } = req.query;
  if (carrera_id) {
    const q = `SELECT cu.*,ca.nombre as carrera_nombre,ca.codigo as carrera_codigo,
      (SELECT COUNT(*) FROM alumnos WHERE curso_id=cu.id AND estado='Activo') as total_alumnos
      FROM cursos cu JOIN carreras ca ON cu.carrera_id=ca.id
      WHERE cu.carrera_id=? AND ca.sede_id=? ORDER BY ca.nombre,cu.anio,cu.division`;
    return res.json(db.prepare(q).all(carrera_id, sede));
  }
  const cacheKey = 'cursos_' + sede;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json(cached);
  const q = `SELECT cu.*,ca.nombre as carrera_nombre,ca.codigo as carrera_codigo,
    (SELECT COUNT(*) FROM alumnos WHERE curso_id=cu.id AND estado='Activo') as total_alumnos
    FROM cursos cu JOIN carreras ca ON cu.carrera_id=ca.id
    WHERE ca.sede_id=? ORDER BY ca.nombre,cu.anio,cu.division`;
  const data = db.prepare(q).all(sede);
  cacheSet(cacheKey, data);
  res.json(data);
});
app.post('/api/cursos', auth(ADM), (req, res) => {
  const { carrera_id, anio, division, turno } = req.body;
  const id = `${carrera_id}_${anio}${(division||'u').toLowerCase()}`;
  db.prepare('INSERT OR IGNORE INTO cursos (id,carrera_id,anio,division,turno) VALUES (?,?,?,?,?)').run(id,carrera_id,anio,division||'U',turno||'');
  cacheInvalidate('carreras_pjc','carreras_cc','cursos_pjc','cursos_cc');
  res.json({ id });
});
app.delete('/api/cursos/:id', auth(ADM), (req, res) => {
  db.prepare('DELETE FROM cursos WHERE id=?').run(req.params.id);
  cacheInvalidate('carreras_pjc','carreras_cc','cursos_pjc','cursos_cc');
  res.json({ ok: true });
});

// ── MATERIAS ──────────────────────────────────────────────────────────────────
app.get('/api/materias', auth(), (req, res) => {
  const sede = req.user.sede || 'pjc';
  const { carrera_id, periodo_id, tipo } = req.query;
  let where = 'WHERE c.sede_id=?'; const params = [sede];
  if (carrera_id) { where += ' AND m.carrera_id=?'; params.push(carrera_id); }
  if (periodo_id) { where += ' AND m.periodo_id=?'; params.push(periodo_id); }
  if (tipo)       { where += ' AND m.tipo=?';       params.push(tipo); }
  const q = `SELECT m.*,c.nombre as carrera_nombre,cu.division as curso_division,cu.anio as curso_anio_cu,p.nombre as periodo_nombre
    FROM materias m JOIN carreras c ON m.carrera_id=c.id LEFT JOIN cursos cu ON m.curso_id=cu.id LEFT JOIN periodos p ON m.periodo_id=p.id
    ${where} ORDER BY c.nombre,m.anio,cu.division,m.nombre`;
  res.json(db.prepare(q).all(...params));
});
app.post('/api/materias', auth(ADM), (req, res) => {
  const { carrera_id, nombre, codigo, horas_semanales, anio, peso_tp, peso_parcial, peso_final, dia, turno, curso_id, docente_id, periodo_id, tipo } = req.body;
  if (!periodo_id) return res.status(400).json({ error: 'periodo_id requerido — toda materia debe indicar a qué período académico pertenece' });
  const pt = parseInt(peso_tp)||25, pp = parseInt(peso_parcial)||25, pf = parseInt(peso_final)||50;
  const id = 'm_' + Date.now();
  db.prepare('INSERT INTO materias (id,carrera_id,nombre,codigo,horas_semanales,anio,peso_tp,peso_parcial,peso_final,dia,turno,curso_id,docente_id,periodo_id,tipo) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,carrera_id,nombre,codigo||'',horas_semanales||4,anio||1,pt,pp,pf,dia||null,turno||null,curso_id||null,docente_id||null,periodo_id,tipo==='pasantia'?'pasantia':'regular');
  res.json({ id });
});
app.put('/api/materias/:id', auth(ADM), (req, res) => {
  const { nombre, codigo, horas_semanales, anio, peso_tp, peso_parcial, peso_final, dia, turno, curso_id, docente_id, carrera_id, periodo_id, tipo } = req.body;
  const pt = parseInt(peso_tp)||25, pp = parseInt(peso_parcial)||25, pf = parseInt(peso_final)||50;
  const actual = db.prepare('SELECT periodo_id, tipo FROM materias WHERE id=?').get(req.params.id);
  const periodoFinal = periodo_id !== undefined ? (periodo_id || null) : (actual ? actual.periodo_id : null);
  const tipoFinal = tipo !== undefined ? (tipo==='pasantia'?'pasantia':'regular') : (actual ? actual.tipo : 'regular');
  db.prepare('UPDATE materias SET nombre=?,codigo=?,horas_semanales=?,anio=?,peso_tp=?,peso_parcial=?,peso_final=?,dia=?,turno=?,curso_id=?,docente_id=?,periodo_id=?,tipo=? WHERE id=?').run(nombre,codigo,horas_semanales,anio,pt,pp,pf,dia||null,turno||null,curso_id||null,docente_id||null,periodoFinal,tipoFinal,req.params.id);
  // Propagar cambio de docente a todas las asignaciones de esta materia
  if (docente_id) {
    db.prepare('UPDATE asignaciones SET docente_id=? WHERE materia_id=?').run(docente_id, req.params.id);
  }
  res.json({ ok: true });
});
app.patch('/api/materias/:id/nombre', auth(ADM), (req, res) => {
  const { nombre } = req.body;
  if (!nombre) return res.status(400).json({ error: 'Nombre requerido' });
  db.prepare('UPDATE materias SET nombre=? WHERE id=?').run(nombre, req.params.id);
  res.json({ ok: true });
});
app.delete('/api/materias/:id', auth(ADM), (req, res) => {
  db.transaction(() => {
    const asigs = db.prepare('SELECT id FROM asignaciones WHERE materia_id=?').all(req.params.id);
    asigs.forEach(a => eliminarAsignacionCascada(a.id));
    db.prepare('DELETE FROM materias WHERE id=?').run(req.params.id);
  })();
  res.json({ ok: true });
});

// ── IMPORTAR MATERIAS DESDE EXCEL (horario tipo "Turno/Columna1/Nivel/Día/Franja/Horario/Materia/Docente") ──
function _normTxt(s) {
  return String(s||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/\s+/g,' ').trim();
}
const _DIAS_CANON = { lunes:'Lunes', martes:'Martes', miercoles:'Miércoles', jueves:'Jueves', viernes:'Viernes', sabado:'Sábado', domingo:'Domingo' };
function _capitalizar(s) {
  return String(s||'').trim().toLowerCase().replace(/(^|\s)([a-záéíóúñ])/g, (m,p1,p2) => p1+p2.toUpperCase());
}
// Analiza el Excel y devuelve una previsualización — no escribe nada en la BD.
app.post('/api/materias/importar-excel', auth(ADM), upload.single('archivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Sin archivo' });
    const rows = await leerFilas(req.file.buffer);
    if (!rows.length) return res.status(400).json({ error: 'El archivo está vacío' });

    // Título (para sugerir carrera) — buscamos en las primeras filas la fila de encabezados real
    const tituloRaw = String(rows[0]?.[0] || '');
    let headerIdx = -1, cols = {};
    for (let i = 0; i < Math.min(rows.length, 5); i++) {
      const row = rows[i].map(c => _normTxt(c));
      const iMat = row.findIndex(c => c === 'materia');
      const iDoc = row.findIndex(c => c === 'docente');
      if (iMat >= 0 && iDoc >= 0) {
        headerIdx = i;
        cols.materia = iMat; cols.docente = iDoc;
        // 'c' ya pasó por _normTxt (NFD + quitar diacríticos), así que "Año" queda
        // como "ano" (la ñ se descompone en n + tilde combinante, que se elimina) —
        // comparar contra el literal "año" con ñ nunca iba a matchear.
        cols.anio = row.findIndex(c => c.startsWith('columna') || c === 'ano' || c === 'anio');
        cols.dia = row.findIndex(c => c === 'dia');
        cols.franja = row.findIndex(c => c === 'franja');
        cols.horario = row.findIndex(c => c === 'horario');
        break;
      }
    }
    if (headerIdx < 0) return res.status(400).json({ error: 'No se encontraron las columnas Materia/Docente en el archivo' });

    // Sugerir carrera comparando el título contra las carreras existentes
    const carreras = db.prepare('SELECT id, nombre FROM carreras').all();
    const tituloNorm = _normTxt(tituloRaw);
    const carreraSugerida = carreras.find(c => tituloNorm.includes(_normTxt(c.nombre).split(' ')[0])) || null;

    // Docentes existentes para matchear por nombre
    const docentesDb = db.prepare(`SELECT u.id as usuario_id, u.nombre, u.apellido, d.id as docente_id FROM usuarios u JOIN docentes d ON u.id=d.usuario_id WHERE u.rol='docente'`).all();
    const matchDocente = (nombreExcel) => {
      const norm = _normTxt(nombreExcel);
      if (!norm) return null;
      let m = docentesDb.find(d => _normTxt(`${d.nombre} ${d.apellido}`) === norm || _normTxt(`${d.apellido} ${d.nombre}`) === norm);
      if (m) return m;
      const tokensExcel = norm.split(' ').filter(Boolean);
      m = docentesDb.find(d => {
        const tokensDb = _normTxt(`${d.nombre} ${d.apellido}`).split(' ').filter(Boolean);
        return tokensExcel.every(t => tokensDb.includes(t));
      });
      return m || null;
    };

    const vistos = new Map(); // dedup por nombre+año
    const docentesNoEncontrados = new Set();
    for (let i = headerIdx + 1; i < rows.length; i++) {
      const row = rows[i];
      const nombreMateria = String(row[cols.materia]||'').trim();
      if (!nombreMateria) continue;
      const anioTxt = String(row[cols.anio]||'');
      const anio = parseInt(anioTxt) || 1;
      const diaTxt = String(row[cols.dia]||'').trim();
      const diaCanon = _DIAS_CANON[_normTxt(diaTxt)] || _capitalizar(diaTxt) || null;
      const franjaTxt = String(row[cols.franja]||'');
      const turno = /2/.test(franjaTxt) ? 2 : 1;
      const horarioTxt = String(row[cols.horario]||'');
      const [hora_inicio, hora_fin] = horarioTxt.split('-').map(s => s.trim());
      const docenteExcel = String(row[cols.docente]||'').trim();
      const docMatch = matchDocente(docenteExcel);
      if (docenteExcel && !docMatch) docentesNoEncontrados.add(docenteExcel);

      // "Castellano y Guaraní" en una celda = dos materias distintas dictadas en el
      // mismo horario/docente, no una sola con nombre compuesto — se separan acá.
      const nombresIndividuales = nombreMateria.split(/\s+y\s+/i).map(s => s.trim()).filter(Boolean);
      nombresIndividuales.forEach(nombreParte => {
        const key = _normTxt(nombreParte) + '|' + anio;
        if (vistos.has(key)) return; // misma materia ya vista (p.ej. varias filas del mismo bloque)
        vistos.set(key, {
          nombre: _capitalizar(nombreParte),
          anio,
          dia: diaCanon,
          turno,
          hora_inicio: hora_inicio || '19:00',
          hora_fin: hora_fin || '20:20',
          docente_nombre_excel: docenteExcel,
          docente_id: docMatch?.docente_id || null,
          docente_nombre_match: docMatch ? `${docMatch.apellido}, ${docMatch.nombre}` : null,
        });
      });
    }

    res.json({
      carrera_sugerida: carreraSugerida,
      materias: [...vistos.values()],
      docentes_no_encontrados: [...docentesNoEncontrados],
    });
  } catch(e) { res.status(400).json({ error: 'No se pudo leer el archivo: ' + e.message }); }
});

// Crea (si corresponde) los docentes nuevos, las materias y sus asignaciones con horario ya ubicado.
app.post('/api/materias/importar-confirmar', auth(ADM), (req, res) => {
  const { carrera_id, periodo_id, materias } = req.body;
  if (!carrera_id || !periodo_id) return res.status(400).json({ error: 'carrera_id y periodo_id requeridos' });
  if (!Array.isArray(materias) || !materias.length) return res.status(400).json({ error: 'Sin materias para importar' });
  const PREFIJOS_CODIGO = { enf:'ENF', rad:'RAD', instr:'IQ', farm:'FAR', cosA:'COS', agro:'AGR', crim:'CRM', cont:'CONT', elec:'ELEC' };
  try {
    const docentesCreados = new Map(); // "nombre|apellido" normalizado -> docente_id, evita duplicar si se repite en varias filas
    const resultado = { materias_creadas: 0, docentes_creados: 0, conflictos: [] };
    const prefijo = PREFIJOS_CODIGO[carrera_id] || String(carrera_id).replace(/[^a-zA-Z]/g,'').slice(0,4).toUpperCase();
    const codigosExistentes = new Set(db.prepare('SELECT codigo FROM materias WHERE carrera_id=?').all(carrera_id).map(r => r.codigo));
    let siguienteNum = 101;
    const generarCodigo = () => {
      let codigo = `${prefijo}-${siguienteNum}`;
      while (codigosExistentes.has(codigo)) { siguienteNum++; codigo = `${prefijo}-${siguienteNum}`; }
      codigosExistentes.add(codigo); siguienteNum++;
      return codigo;
    };
    db.transaction(() => {
      materias.forEach(mat => {
        let docenteId = mat.docente_id || null;
        if (!docenteId && mat.docente_nuevo?.nombre) {
          const key = _normTxt(mat.docente_nuevo.nombre) + '|' + _normTxt(mat.docente_nuevo.apellido||'');
          if (docentesCreados.has(key)) {
            docenteId = docentesCreados.get(key);
          } else {
            const sede = req.user.sede || 'pjc';
            const uid = 'u_'+Date.now()+'_'+Math.random().toString(36).slice(2,6);
            const did = 'd_'+Date.now()+'_'+Math.random().toString(36).slice(2,6);
            db.prepare('INSERT INTO usuarios (id,nombre,apellido,password_hash,rol) VALUES (?,?,?,?,?)').run(uid, mat.docente_nuevo.nombre, mat.docente_nuevo.apellido||'', bcrypt.hashSync('docente123',10), 'docente');
            db.prepare('INSERT INTO docentes (id,usuario_id,sede_id) VALUES (?,?,?)').run(did, uid, sede);
            docenteId = did;
            docentesCreados.set(key, did);
            resultado.docentes_creados++;
          }
        }
        if (!docenteId) return; // sin docente no se puede crear la asignación — se omite

        const curso = mat.curso_id
          ? db.prepare('SELECT id FROM cursos WHERE id=? AND carrera_id=?').get(mat.curso_id, carrera_id)
          : db.prepare('SELECT id FROM cursos WHERE carrera_id=? AND anio=? AND division=?').get(carrera_id, mat.anio, mat.division||'U');
        if (!curso) return; // sección inexistente — se omite, el director puede crear la materia manualmente después

        // Evitar duplicar si esta materia ya fue importada antes (mismo nombre+sección+período)
        const yaExiste = db.prepare('SELECT id FROM materias WHERE carrera_id=? AND curso_id=? AND periodo_id=? AND lower(nombre)=lower(?)').get(carrera_id, curso.id, periodo_id, mat.nombre);
        if (yaExiste) { resultado.omitidas = (resultado.omitidas||0) + 1; return; }

        const matId = 'm_'+Date.now()+'_'+Math.random().toString(36).slice(2,6);
        db.prepare('INSERT INTO materias (id,carrera_id,nombre,codigo,horas_semanales,anio,peso_tp,peso_parcial,peso_final,curso_id,docente_id,periodo_id,tipo) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(matId, carrera_id, mat.nombre, mat.codigo||generarCodigo(), 4, mat.anio, 25, 25, 50, curso.id, docenteId, periodo_id, 'regular');
        resultado.materias_creadas++;

        const { conflicto } = crearAsignacionConHorario({
          docente_id: docenteId, materia_id: matId, curso_id: curso.id, periodo_id,
          dia: mat.dia||null, turno: mat.turno||1, hora_inicio: mat.hora_inicio, hora_fin: mat.hora_fin,
        });
        if (conflicto) resultado.conflictos.push({ materia: mat.nombre, con: `${conflicto.nombre} ${conflicto.apellido} — ${conflicto.mat}` });
      });
    })();
    audit(req.user.id, 'IMPORTAR_MATERIAS_EXCEL', 'materias', carrera_id, resultado);
    res.json({ ok: true, ...resultado });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

// ── DOCENTES ──────────────────────────────────────────────────────────────────
app.get('/api/docentes', auth(), (req, res) => {
  const sede = req.user.sede || 'pjc';
  res.json(db.prepare(`SELECT u.id,u.nombre,u.apellido,u.ci,u.email,u.activo,
    d.id as docente_id,d.codigo,d.especialidad,d.titulo,d.telefono,d.sede_id,
    COALESCE(d.wa_recordatorios_activo,1) as wa_recordatorios_activo
    FROM usuarios u JOIN docentes d ON u.id=d.usuario_id WHERE u.rol='docente' AND d.sede_id=? ORDER BY u.apellido`).all(sede));
});
app.put('/api/docentes/:docente_id/wa-recordatorios', auth(ADM), (req, res) => {
  const { activo } = req.body;
  const r = db.prepare('UPDATE docentes SET wa_recordatorios_activo=? WHERE id=?').run(activo ? 1 : 0, req.params.docente_id);
  if (!r.changes) return res.status(404).json({ error: 'Docente no encontrado' });
  audit(req.user.id, 'WA_RECORDATORIOS_TOGGLE', 'docentes', req.params.docente_id, { activo: !!activo });
  res.json({ ok: true });
});
// Usuario institucional de un docente: nombre + apellido (sin tildes ni espacios) + @its.edu.py. Si ya existe, se
// le agregan los últimos 3 dígitos de la cédula. Pedido del director (2026-10-16): no se necesita un correo personal.
// Usuario institucional de un ALUMNO (pedido del director, 2026-10-29): primer nombre + apellido(s), sin tildes ni espacios, para
// que sea fácil de recordar: "Nestor Alejandro" + "Barrios Ferreira" → nestorbarriosferreira@its.edu.py (antes era la inicial +
// apellido: nbarriosferreira). Si otra persona ya tiene ese correo se agregan los últimos 3 dígitos de la CI
// (nestorbarriosferreira.337@its.edu.py). Es para usuarios NUEVOS: los que ya existen conservan el suyo.
// formato 'inicial' = el criterio anterior, solo para los lugares que regeneran el correo de un usuario que ya tenía.
function baseEmailAlumno(nombre, apellido, formato) {
  const n = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const primero = n(String(nombre || '').trim().split(/\s+/)[0]);
  return (formato === 'inicial' ? primero.slice(0, 1) : primero) + n(apellido);
}
function emailAlumnoGenerado(nombre, apellido, ci, excluirUid, formato) {
  const ciD = String(ci || '').replace(/\D/g, '');
  const base = baseEmailAlumno(nombre, apellido, formato) || ('alumno' + (ciD.slice(-4) || (Date.now() % 10000)));
  const ocupado = e => !!(ciD
    ? db.prepare("SELECT 1 FROM usuarios WHERE email=? AND id!=? AND COALESCE(ci,'')!=?").get(e, excluirUid || '', ciD)
    : db.prepare('SELECT 1 FROM usuarios WHERE email=? AND id!=?').get(e, excluirUid || ''));
  let email = base + '@its.edu.py';
  if (ocupado(email)) email = base + '.' + (ciD.slice(-3) || String(Date.now() % 1000)) + '@its.edu.py';
  return email;
}
// Al cambiar el nombre de un alumno el usuario conserva SU formato: el nuevo (nombre+apellido) o el de antes (inicial+apellido).
// Devuelve el correo que le corresponde, o null si el nombre no cambió (no se toca nada).
function emailTrasRenombrar(uid, viejoNombre, viejoApellido, nuevoNombre, nuevoApellido, ci) {
  const mismo = (a, b) => String(a || '').trim() === String(b || '').trim();
  if (mismo(viejoNombre, nuevoNombre) && mismo(viejoApellido, nuevoApellido)) return null;
  const actual = db.prepare('SELECT email FROM usuarios WHERE id=?').get(uid)?.email || '';
  const baseNueva = baseEmailAlumno(viejoNombre, viejoApellido, 'nombre');
  const formato = baseNueva && actual.split('@')[0].startsWith(baseNueva) ? 'nombre' : 'inicial';
  return emailAlumnoGenerado(nuevoNombre, nuevoApellido, ci, uid, formato);
}

function emailDocenteGenerado(nombre, apellido, ci, excluirUid) {
  const norm = s => String(s||'').normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase().replace(/[^a-z0-9]/g,'');
  const base = norm(nombre) + norm(apellido);
  if (!base) return null;
  let email = base + '@its.edu.py';
  if (db.prepare('SELECT 1 FROM usuarios WHERE email=? AND id!=?').get(email, excluirUid || '')) {
    const suf = String(ci||'').replace(/\D/g,'').slice(-3) || String(Date.now()%1000);
    email = base + suf + '@its.edu.py';
  }
  return email;
}
app.post('/api/docentes', auth(ADM), (req, res) => {
  try {
    const { nombre, apellido, ci, email, password, especialidad, titulo, telefono } = req.body;
    const sede = req.user.sede || 'pjc';
    const uid = 'u_'+Date.now()+'_'+Math.random().toString(36).slice(2,6), did = 'd_'+Date.now()+'_'+Math.random().toString(36).slice(2,6);
    const ciDoc = ci && ci.trim() && ci.trim() !== '0.000.000' ? ci.trim() : null;
    // Sin correo cargado: se genera nombreapellido@its.edu.py (nunca '' porque chocaría por UNIQUE).
    const emailDoc = email && email.trim() ? email.trim() : emailDocenteGenerado(nombre, apellido, ciDoc, uid);
    // Contraseña: la indicada; si no, su número de cédula (solo dígitos); en último caso la de siempre.
    const passDoc = password || (ciDoc ? ciDoc.replace(/\D/g,'') : '') || '123456';
    db.prepare('INSERT INTO usuarios (id,nombre,apellido,ci,email,password_hash,rol) VALUES (?,?,?,?,?,?,?)').run(uid,nombre,apellido,ciDoc,emailDoc,bcrypt.hashSync(passDoc,10),'docente');
    db.prepare('INSERT INTO docentes (id,usuario_id,especialidad,titulo,telefono,sede_id) VALUES (?,?,?,?,?,?)').run(did,uid,especialidad,titulo,telefono,sede);
    res.json({ id: uid, docente_id: did });
  } catch(e) {
    const dup = /UNIQUE constraint failed: usuarios\.(ci|email)/.exec(e.message);
    if (dup) return res.status(400).json({ error: `Ya existe otro usuario con ese ${dup[1]==='ci'?'C.I.':'email'}` });
    res.status(500).json({ error: 'Error al crear docente: ' + e.message });
  }
});
app.put('/api/docentes/:uid', auth(ADM), (req, res) => {
  try {
    const { nombre, apellido, ci, email, especialidad, titulo, telefono } = req.body;
    const uid = req.params.uid;
    // Actualizar nombre/apellido/email — NUNCA tocar ci en esta query para evitar UNIQUE conflict
    // Email vacío se guarda NULL (no '') para no chocar por UNIQUE contra otro docente sin email.
    // Sin correo: se conserva el que ya tenía o se genera nombreapellido@its.edu.py.
    const emailActualDoc = db.prepare('SELECT email FROM usuarios WHERE id=?').get(uid)?.email || null;
    const emailDoc = email && String(email).trim() ? String(email).trim() : (emailActualDoc || emailDocenteGenerado(nombre, apellido, ci, uid));
    db.prepare('UPDATE usuarios SET nombre=?,apellido=?,email=? WHERE id=?').run(nombre, apellido||'', emailDoc, uid);
    // Actualizar CI solo si viene un valor explícito distinto al actual
    const ciNueva = ci && String(ci).trim() && String(ci).trim() !== '0.000.000' ? String(ci).trim() : null;
    if (ciNueva) {
      const ciActual = db.prepare('SELECT ci FROM usuarios WHERE id=?').get(uid)?.ci;
      if (ciNueva !== ciActual) {
        const dup = db.prepare('SELECT id FROM usuarios WHERE ci=? AND id!=?').get(ciNueva, uid);
        if (dup) return res.status(400).json({ error: 'Ya existe otro usuario con esa C.I.' });
        db.prepare('UPDATE usuarios SET ci=? WHERE id=?').run(ciNueva, uid);
      }
    }
    db.prepare('UPDATE docentes SET especialidad=?,titulo=?,telefono=? WHERE usuario_id=?').run(especialidad||null, titulo||null, telefono||null, uid);
    res.json({ ok: true });
  } catch(e) {
    console.error('[PUT /api/docentes/:uid] error:', e.message, '| body:', JSON.stringify(req.body), '| uid:', req.params.uid);
    res.status(500).json({ error: 'Error al actualizar docente: ' + e.message });
  }
});
app.put('/api/docentes/:uid/password', auth(ADM), (req, res) => {
  db.prepare('UPDATE usuarios SET password_hash=? WHERE id=?').run(bcrypt.hashSync(req.body.password,10),req.params.uid);
  res.json({ ok: true });
});
app.delete('/api/docentes/:uid', auth(ADM), (req, res) => {
  try {
    const docente = db.prepare('SELECT * FROM docentes WHERE usuario_id=?').get(req.params.uid);
    const usuario = db.prepare('SELECT * FROM usuarios WHERE id=?').get(req.params.uid);
    if (docente || usuario) {
      const nombre = usuario ? `${usuario.nombre||''} ${usuario.apellido||''}`.trim() : req.params.uid;
      guardarEnPapelera('docente', nombre, { docente, usuario }, req.user?.id);
    }
    db.prepare('DELETE FROM docentes WHERE usuario_id=?').run(req.params.uid);
    db.prepare('DELETE FROM usuarios WHERE id=?').run(req.params.uid);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── ALUMNOS ───────────────────────────────────────────────────────────────────
app.get('/api/alumnos', auth(), (req, res) => {
  const { ci, carrera_id, curso_id, busqueda } = req.query;
  const sede = req.user.sede || 'pjc';
  if (req.user.rol === 'alumno' && !ci) return res.status(403).json({ error: 'Sin acceso' });
  // Los alumnos Inactivos/Retirados no salen en las listas (tampoco para el director) salvo que se pidan: ?estado=todos o ?estado=Inactivo
  const estadoPedido = req.user.rol==='director' ? String(req.query.estado||'') : '';
  let where = (req.user.rol==='director' && estadoPedido==='todos') ? 'WHERE (c.sede_id=? OR al.carrera_id IS NULL)' : "WHERE al.estado NOT IN ('Inactivo','Retirado') AND (c.sede_id=? OR al.carrera_id IS NULL)";
  const params = [sede];
  if (estadoPedido && estadoPedido!=='todos') { where = 'WHERE al.estado=? AND (c.sede_id=? OR al.carrera_id IS NULL)'; params.unshift(estadoPedido); }
  if (ci)         { where += ' AND (al.ci LIKE ? OR u.ci LIKE ?)'; params.push('%'+ci+'%','%'+ci+'%'); }
  if (carrera_id === 'SIN_ASIGNAR') { where += ' AND al.carrera_id IS NULL'; }
  else if (carrera_id) { where += ' AND al.carrera_id=?'; params.push(carrera_id); }
  if (curso_id)   { where += ' AND al.curso_id=?';   params.push(curso_id); }
  if (busqueda) {
    const b = '%'+busqueda+'%';
    where += ' AND (al.nombre LIKE ? OR al.apellido LIKE ? OR al.ci LIKE ? OR u.nombre LIKE ? OR u.apellido LIKE ? OR u.ci LIKE ?)';
    params.push(b,b,b,b,b,b);
  }
  res.json(db.prepare(`
    SELECT al.*,
      c.nombre as carrera_nombre, c.codigo as carrera_codigo,
      cu.anio as curso_anio, cu.division as curso_division,
      COALESCE(al.nombre,u.nombre) as display_nombre,
      COALESCE(al.apellido,u.apellido) as display_apellido,
      COALESCE(al.ci,u.ci) as display_ci,
      u.email
    FROM alumnos al
    LEFT JOIN carreras c ON al.carrera_id=c.id
    LEFT JOIN cursos cu ON al.curso_id=cu.id
    LEFT JOIN usuarios u ON al.usuario_id=u.id
    ${where} ORDER BY COALESCE(al.apellido,u.apellido) LIMIT 2000`).all(...params));
});

// ── BUSCAR CONFLICTO ANTES DE CREAR ALUMNO ─────────────────────────────────
app.get('/api/alumnos/buscar-conflicto', auth(ADM), (req, res) => {
  const { ci, nombre, apellido } = req.query;
  const normStr = s => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,'');
  const ciRaw = String(ci||'').replace(/[^0-9]/g,'');
  const resultados = [];

  const fullSelect = `SELECT al.id, al.matricula, al.estado, al.carrera_id, al.curso_id,
    COALESCE(al.nombre,u.nombre,'') as nombre, COALESCE(al.apellido,u.apellido,'') as apellido,
    COALESCE(al.ci,u.ci,'') as ci, u.email,
    c.nombre as carrera_nombre, cu.anio as curso_anio, cu.division as curso_division
    FROM alumnos al
    LEFT JOIN usuarios u ON al.usuario_id=u.id
    LEFT JOIN carreras c ON al.carrera_id=c.id
    LEFT JOIN cursos cu ON al.curso_id=cu.id`;

  // 1. Por CI exacto (busca en ambas tablas, incluye todos los estados)
  if (ciRaw) {
    const porCI = db.prepare(`${fullSelect} WHERE al.ci=? OR u.ci=? LIMIT 5`).all(ciRaw, ciRaw);
    for (const r of porCI) if (!resultados.find(x=>x.id===r.id)) resultados.push({ ...r, match_por:'ci' });
  }

  // 2. Por apellido en memoria — trae todos los activos y filtra
  if (apellido && apellido.length >= 2) {
    const aNorm = normStr(apellido);
    const nNorm = nombre ? normStr(nombre) : null;
    const todos = db.prepare(`${fullSelect} WHERE al.estado NOT IN ('Inactivo','Retirado','Egresado') LIMIT 600`).all();
    for (const r of todos) {
      if (resultados.find(x=>x.id===r.id)) continue;
      const rApNorm = normStr(r.apellido);
      // Apellido: coincidencia amplia (contiene)
      if (!rApNorm.includes(aNorm) && !aNorm.includes(rApNorm)) continue;
      // Nombre: si se proveyó, también debe coincidir
      if (nNorm) {
        const rNomNorm = normStr(r.nombre);
        if (!rNomNorm.includes(nNorm) && !nNorm.includes(rNomNorm)) continue;
      }
      resultados.push({ ...r, match_por:'nombre' });
    }
  }

  res.json({ conflictos: resultados, total: resultados.length });
});

app.post('/api/alumnos', auth(ADM), (req, res) => {
  const { nombre, apellido, ci, telefono, carrera_id, curso_id, fecha_ingreso, estado, email } = req.body;
  const id = 'a_' + Date.now();
  const ciRaw = String(ci||'').replace(/[^0-9]/g,'');
  const norm = s => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,'');
  const carr = carrera_id ? db.prepare('SELECT codigo FROM carreras WHERE id=?').get(carrera_id) : null;
  const yr = nowSys().getFullYear();
  const prefix = `${carr?.codigo||'ALU'}-${yr}-`;
  // Para alumnos sin carrera usar IS NULL para encontrar sus matrículas existentes
  const existingMats = carrera_id
    ? db.prepare('SELECT matricula FROM alumnos WHERE carrera_id=? AND matricula LIKE ?').all(carrera_id, prefix+'%')
    : db.prepare('SELECT matricula FROM alumnos WHERE carrera_id IS NULL AND matricula LIKE ?').all(prefix+'%');
  const maxNum = existingMats.reduce((mx, r) => { const n = parseInt((r.matricula||'').slice(prefix.length))||0; return Math.max(mx,n); }, 0);
  const matricula = `${prefix}${String(maxNum+1).padStart(3,'0')}`;
  let emailAuto = email || emailAlumnoGenerado(nombre, apellido, ciRaw, 'u_' + id);
  const uid = 'u_'+id;
  try {
    db.transaction(() => {
      let userId = null;
      if (ciRaw) {
        // Si ya existe un usuario con esa CI, reusar su cuenta
        const usuExiste = db.prepare('SELECT id FROM usuarios WHERE ci=?').get(ciRaw);
        if (usuExiste) {
          userId = usuExiste.id;
          // Asegurar que el email sea el generado si no tiene uno aún
          db.prepare("UPDATE usuarios SET nombre=?,apellido=?,email=COALESCE(NULLIF(email,''),?),activo=1 WHERE id=?").run(nombre,apellido,emailAuto,usuExiste.id);
        } else {
          const passHash = bcrypt.hashSync(ciRaw, 10);
          db.prepare('INSERT INTO usuarios (id,nombre,apellido,ci,email,password_hash,rol,activo) VALUES (?,?,?,?,?,?,?,1)').run(uid,nombre,apellido,ciRaw,emailAuto,passHash,'alumno');
          userId = uid;
        }
      } else {
        // Sin CI: crear cuenta con contraseña temporal "123456"
        const emailExiste = db.prepare('SELECT id FROM usuarios WHERE email=?').get(emailAuto);
        if (emailExiste) {
          userId = emailExiste.id;
        } else {
          const passHash = bcrypt.hashSync('123456', 10);
          db.prepare('INSERT INTO usuarios (id,nombre,apellido,ci,email,password_hash,rol,activo) VALUES (?,?,?,?,?,?,?,1)').run(uid,nombre,apellido,null,emailAuto,passHash,'alumno');
          userId = uid;
        }
      }
      db.prepare('INSERT INTO alumnos (id,usuario_id,matricula,carrera_id,curso_id,fecha_ingreso,estado,ci,nombre,apellido,telefono) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id,userId,matricula,carrera_id||null,curso_id||null,fecha_ingreso||nowDate(),estado||'Activo',ciRaw||null,nombre,apellido,telefono||null);
      // Crear registros de notas para cada asignación del curso CON periodo_id
      if (curso_id) {
        const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
        const asigs = db.prepare('SELECT id FROM asignaciones WHERE curso_id=? AND periodo_id=?').all(curso_id, periodo?.id||null);
        asigs.forEach(asig => {
          try { db.prepare('INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)').run('n_'+Date.now()+'_'+Math.random().toString(36).slice(2,5),id,asig.id,'Pendiente'); } catch {}
        });
      }
    })();
    audit(req.user.id,'CREATE','alumnos',id,{nombre,apellido,carrera_id});
    const credencial = { email: emailAuto, password: ciRaw || '123456' };
    res.json({ id, matricula, credencial });
  } catch(e) { res.status(500).json({ error: 'Error al crear alumno: '+e.message }); }
});
// Cambia el estado de VARIOS alumnos a la vez (Activo ⇄ Inactivo). Cada cambio queda en la auditoría con el estado anterior y el
// motivo, para poder revertirlo. Solo toca a los que están en el estado contrario; no toca usuarios, notas ni pagos.
app.post('/api/alumnos/estado-lote', auth(ADM), (req, res) => {
  try {
    const { ids, estado, motivo } = req.body || {};
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids requeridos' });
    if (!['Activo', 'Inactivo'].includes(estado)) return res.status(400).json({ error: 'estado debe ser Activo o Inactivo' });
    const previo = estado === 'Inactivo' ? 'Activo' : 'Inactivo';
    const sel = db.prepare('SELECT id, nombre, apellido, ci, estado FROM alumnos WHERE id=?');
    const upd = db.prepare('UPDATE alumnos SET estado=? WHERE id=?');
    let cambiados = 0; const omitidos = [];
    db.transaction(() => {
      for (const id of ids) {
        const al = sel.get(id);
        if (!al) { omitidos.push({ id, motivo: 'no existe' }); continue; }
        if (al.estado !== previo) { omitidos.push({ id, motivo: 'estaba ' + al.estado }); continue; }
        upd.run(estado, id); cambiados++;
        audit(req.user.id, 'ESTADO_ALUMNO_LOTE', 'alumnos', id, { alumno: `${al.apellido || ''}, ${al.nombre || ''}`, ci: al.ci, anterior: al.estado, nuevo: estado, motivo: String(motivo || '').slice(0, 200) });
      }
    })();
    res.json({ ok: true, cambiados, omitidos: omitidos.length, detalle_omitidos: omitidos.slice(0, 10) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// ── ALUMNOS FALTANTES ────────────────────────────────────────────────────────
app.get('/api/alumnos-faltantes', auth(ADM), (req, res) => {
  const rows = db.prepare(`
    SELECT af.*, c.nombre as carrera_nombre
    FROM alumnos_faltantes af
    LEFT JOIN carreras c ON af.carrera_id = c.id
    ORDER BY af.fecha_registro DESC
  `).all();
  res.json(rows);
});
app.post('/api/alumnos-faltantes', auth(ADM), (req, res) => {
  const { nombre, apellido, carrera_id, ci } = req.body;
  if (!nombre || !apellido || !carrera_id) return res.status(400).json({ error: 'nombre, apellido y carrera son requeridos' });
  const id = 'af_' + Date.now();
  const ciLimpio = ci ? String(ci).replace(/[^0-9]/g, '') : null;
  db.prepare('INSERT INTO alumnos_faltantes (id,nombre,apellido,carrera_id,ci,registrado_por) VALUES (?,?,?,?,?,?)').run(id, nombre.trim(), apellido.trim(), carrera_id, ciLimpio || null, req.user.id);
  res.json({ id, ok: true });
});
app.delete('/api/alumnos-faltantes/:id', auth(ADM), (req, res) => {
  db.prepare('DELETE FROM alumnos_faltantes WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// Si la matrícula del alumno es de OTRA carrera (p. ej. AGR-2026-049 en alguien que pasó a Cosmiatría), se reemplaza por la
// siguiente de su carrera actual (COS-2026-…). La matrícula anterior queda en la auditoría. Se apoya en el trigger de codigos.js,
// que asigna la matrícula cuando está vacía. Devuelve { anterior, nueva } o null si no correspondía cambiarla.
function reasignarMatriculaPorCarrera(alumnoId, usuarioId, motivo) {
  const al = db.prepare('SELECT id, matricula, carrera_id FROM alumnos WHERE id=?').get(alumnoId);
  if (!al || !al.carrera_id || !al.matricula || !String(al.matricula).trim()) return null;
  const cod = db.prepare('SELECT codigo FROM carreras WHERE id=?').get(al.carrera_id)?.codigo;
  if (!cod || String(al.matricula).split('-')[0] === cod) return null;   // ya corresponde a su carrera
  db.transaction(() => {
    db.prepare('UPDATE alumnos SET matricula=NULL WHERE id=?').run(alumnoId);
    db.prepare('UPDATE alumnos SET carrera_id=carrera_id WHERE id=?').run(alumnoId);   // dispara el trigger que asigna la siguiente matrícula de la carrera
    const nueva = db.prepare('SELECT matricula FROM alumnos WHERE id=?').get(alumnoId)?.matricula;
    if (!nueva) db.prepare('UPDATE alumnos SET matricula=? WHERE id=?').run(al.matricula, alumnoId);   // por las dudas: nunca dejar al alumno sin matrícula
  })();
  const nueva = db.prepare('SELECT matricula FROM alumnos WHERE id=?').get(alumnoId)?.matricula || null;
  if (!nueva || nueva === al.matricula) return null;
  audit(usuarioId, 'MATRICULA_CAMBIADA', 'alumnos', alumnoId, { antes: al.matricula, despues: nueva, motivo });
  return { anterior: al.matricula, nueva };
}
// Cuando un alumno pasa a OTRA carrera se actualiza todo lo que depende de la carrera (2026-10-26):
//  · el curso/sección tiene que ser de la carrera nueva (si no lo es, se deja sin curso hasta asignarle uno)
//  · la matrícula pasa a ser la de la carrera nueva (la anterior queda en la auditoría)
//  · se quitan las planillas de notas VACÍAS de la carrera anterior y se crean las de la nueva
//  · lo que ya tiene datos (notas cargadas, asistencia, habilitaciones, pagos) se conserva como historial
//  · se avisa si figura en una carpeta de Nautilus de la carrera anterior (son documentos subidos a mano: no se mueven solos)
// `antes` = { carrera_id, curso_id } que tenía antes del cambio. Devuelve el resumen o null si no cambió de carrera.
function aplicarCambioDeCarrera(alumnoId, usuarioId, antes) {
  const al = db.prepare('SELECT id, ci, matricula, carrera_id, curso_id FROM alumnos WHERE id=?').get(alumnoId);
  if (!al || !al.carrera_id || al.carrera_id === (antes && antes.carrera_id)) return null;
  const resumen = { carrera_anterior: antes.carrera_id || null, carrera_nueva: al.carrera_id };
  if (al.curso_id) {
    const cu = db.prepare('SELECT carrera_id FROM cursos WHERE id=?').get(al.curso_id);
    if (!cu || cu.carrera_id !== al.carrera_id) {
      db.prepare('UPDATE alumnos SET curso_id=NULL WHERE id=?').run(alumnoId);
      resumen.curso_quitado = al.curso_id; al.curso_id = null;
    }
  }
  resumen.matricula = reasignarMatriculaPorCarrera(alumnoId, usuarioId, 'cambio de carrera');
  const quitadas = quitarPlanillasVacias(alumnoId, "COALESCE(curso_id,'') != ?", [al.curso_id || '']);
  resumen.notas_vacias_quitadas = quitadas.length;
  resumen.asignaciones_quitadas = quitadas;
  resumen.notas_creadas = al.curso_id ? crearNotasPendientes(alumnoId, al.curso_id) : 0;
  try {
    const ced = String(al.ci || '').replace(/\D/g, '');
    if (ced) resumen.nautilus_en_carrera_anterior = db.prepare(`SELECT COUNT(*) n FROM nautilus_alumnos na JOIN nautilus_carpetas nc ON nc.id=na.carpeta_id
      WHERE REPLACE(REPLACE(na.cedula,'.',''),' ','')=? AND nc.carrera_id=?`).get(ced, antes.carrera_id).n;
  } catch {}
  audit(usuarioId, 'CAMBIO_CARRERA', 'alumnos', alumnoId, resumen);
  return resumen;
}
// Quita las planillas de notas VACÍAS de un alumno en las asignaciones que cumplan `filtroAsignaciones` (SQL sobre `asignaciones`, con `params`).
// Vacía = Pendiente, sin ninguna nota ni puntos de dirección, sin marca de Ausente, sin asistencia y sin habilitaciones de examen.
// Lo que tiene algo se conserva. Devuelve la lista de `asignacion_id` de las planillas quitadas (para dejarla en la auditoría);
// con `soloContar` no borra nada y devuelve las que quitaría.
function quitarPlanillasVacias(alumnoId, filtroAsignaciones, params, soloContar = false) {
  const cols = db.prepare("SELECT name FROM pragma_table_info('notas')").all().map(c => c.name);
  const vacias = ['tp1', 'tp2', 'tp3', 'tp4', 'tp5', 'tp_total', 'parcial', 'parcial_recuperatorio', 'parcial_efectivo', 'final_ord', 'final_recuperatorio', 'complementario', 'final_efectivo', 'extraordinario', 'puntaje_total', 'nota_final'].filter(c => cols.includes(c)).map(c => `${c} IS NULL`);
  if (cols.includes('director_pts')) vacias.push('(director_pts IS NULL OR director_pts=0)');
  if (cols.includes('ausente')) vacias.push('(ausente IS NULL OR ausente=0)');
  const filas = db.prepare(`SELECT id, asignacion_id FROM notas WHERE alumno_id=? AND estado='Pendiente' AND ${vacias.join(' AND ')}
    AND NOT EXISTS (SELECT 1 FROM asistencia s WHERE s.alumno_id=notas.alumno_id AND s.asignacion_id=notas.asignacion_id)
    AND NOT EXISTS (SELECT 1 FROM habilitaciones_examen h WHERE h.alumno_id=notas.alumno_id AND h.asignacion_id=notas.asignacion_id)
    AND asignacion_id IN (SELECT id FROM asignaciones WHERE ${filtroAsignaciones})`).all(alumnoId, ...params);
  if (!soloContar) { const borrar = db.prepare('DELETE FROM notas WHERE id=?'); filas.forEach(f => borrar.run(f.id)); }
  return filas.map(f => f.asignacion_id);
}
// Cuando un alumno cambia de curso DENTRO de la misma carrera (p. ej. de 1.° B a 2.°) se quitan las planillas vacías del curso que deja.
// Antes quedaban: el alumno seguía figurando en las materias del curso anterior (exámenes, listas, calendario de recuperatorios) y el cambio
// no dejaba rastro en la auditoría (caso real: una alumna de 2.° con la ficha en 1.° B llegó a figurar en 11 exámenes para 10 días).
// Solo toca el curso que deja, no los demás. Queda en la auditoría como CAMBIO_CURSO. `cursoAnteriorId` = curso que tenía antes del cambio.
// Devuelve el resumen o null si no cambió de curso. (El cambio de carrera lo resuelve aplicarCambioDeCarrera.)
function aplicarCambioDeCurso(alumnoId, usuarioId, cursoAnteriorId) {
  const al = db.prepare('SELECT carrera_id, curso_id FROM alumnos WHERE id=?').get(alumnoId);
  if (!al || !al.curso_id || !cursoAnteriorId || al.curso_id === cursoAnteriorId) return null;
  const resumen = { curso_anterior: cursoAnteriorId, curso_nuevo: al.curso_id };
  const cu = db.prepare('SELECT carrera_id FROM cursos WHERE id=?').get(al.curso_id);
  if (!cu || cu.carrera_id !== al.carrera_id) {
    // El curso nuevo no es de la carrera del alumno: la ficha quedó inconsistente. No se borra nada (no se sabe cuál es el dato correcto), solo queda el rastro.
    resumen.notas_vacias_quitadas = 0;
    resumen.omitido = 'el curso nuevo no pertenece a la carrera del alumno';
  } else {
    const quitadas = quitarPlanillasVacias(alumnoId, 'curso_id=?', [cursoAnteriorId]);
    resumen.notas_vacias_quitadas = quitadas.length;
    resumen.asignaciones_quitadas = quitadas;
  }
  audit(usuarioId, 'CAMBIO_CURSO', 'alumnos', alumnoId, resumen);
  return resumen;
}
// Después de cambiar la carrera y/o el curso de un alumno, por cualquier camino (ficha, «mover», importaciones de Excel): limpia lo que
// dependía de la ubicación anterior. `antes` = { carrera_id, curso_id } que tenía antes. Devuelve { cambioCarrera, cambioCurso } (null si no hubo).
function aplicarCambioDeUbicacion(alumnoId, usuarioId, antes) {
  const al = db.prepare('SELECT carrera_id, curso_id FROM alumnos WHERE id=?').get(alumnoId);
  if (!al) return { cambioCarrera: null, cambioCurso: null };
  const cambioCarrera = (al.carrera_id && al.carrera_id !== antes.carrera_id) ? aplicarCambioDeCarrera(alumnoId, usuarioId, antes) : null;
  const cambioCurso = (!cambioCarrera && al.curso_id && antes.curso_id && al.curso_id !== antes.curso_id) ? aplicarCambioDeCurso(alumnoId, usuarioId, antes.curso_id) : null;
  return { cambioCarrera, cambioCurso };
}
app.put('/api/alumnos/:id', auth(ADM), (req, res) => {
  const { nombre, apellido, ci, telefono, direccion, estado, carrera_id, curso_id, usuario_id } = req.body;
  if (usuario_id !== undefined) {
    // Solo actualizar el usuario_id (vinculación)
    db.prepare('UPDATE alumnos SET usuario_id=? WHERE id=?').run(usuario_id, req.params.id);
    return res.json({ ok: true });
  }
  // Obtener valores actuales para no pisar campos con undefined
  const actual = db.prepare('SELECT * FROM alumnos WHERE id=?').get(req.params.id);
  if (!actual) return res.status(404).json({ error: 'Alumno no encontrado' });
  db.prepare('UPDATE alumnos SET nombre=?,apellido=?,ci=?,telefono=?,direccion=?,estado=?,carrera_id=?,curso_id=? WHERE id=?').run(
    nombre     !== undefined ? nombre     : actual.nombre,
    apellido   !== undefined ? apellido   : actual.apellido,
    ci         !== undefined ? ci         : actual.ci,
    telefono   !== undefined ? telefono   : actual.telefono,
    direccion  !== undefined ? direccion  : actual.direccion,
    estado     !== undefined ? estado     : actual.estado,
    carrera_id !== undefined ? carrera_id : actual.carrera_id,
    curso_id   !== undefined ? (curso_id||null) : actual.curso_id,
    req.params.id
  );
  // Si pasó a otra carrera: matrícula, curso y planillas de la carrera nueva (aplicarCambioDeCarrera). Si cambió de curso dentro de la misma
  // carrera: se quitan las planillas vacías del curso que deja (aplicarCambioDeCurso).
  const { cambioCarrera, cambioCurso } = aplicarCambioDeUbicacion(req.params.id, req.user.id, { carrera_id: actual.carrera_id, curso_id: actual.curso_id });
  // Al asignar o cambiar el curso, crear las planillas de notas que falten (período activo y semestre en curso).
  // Antes no se creaban: el alumno quedaba con materias sin planilla y con notas/asistencia en blanco.
  const cursoFinalAl = db.prepare('SELECT curso_id FROM alumnos WHERE id=?').get(req.params.id)?.curso_id || null;
  if (cursoFinalAl) crearNotasPendientes(req.params.id, cursoFinalAl);
  // Si cambió nombre o apellido, sincronizar en usuarios (nombre, apellido y email)
  if (actual.usuario_id && (nombre !== undefined || apellido !== undefined)) {
    const norm = s => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,'');
    const nuevoNombre   = nombre   !== undefined ? nombre   : actual.nombre;
    const nuevoApellido = apellido !== undefined ? apellido : actual.apellido;
    if (nombre   !== undefined) db.prepare('UPDATE usuarios SET nombre=?   WHERE id=?').run(nombre,   actual.usuario_id);
    if (apellido !== undefined) db.prepare('UPDATE usuarios SET apellido=? WHERE id=?').run(apellido, actual.usuario_id);
    const ciRaw = String(ci !== undefined ? ci : actual.ci || '').replace(/[^0-9]/g,'');
    const nuevoEmail = emailTrasRenombrar(actual.usuario_id, actual.nombre, actual.apellido, nuevoNombre, nuevoApellido, ciRaw);
    if (nuevoEmail) db.prepare('UPDATE usuarios SET email=? WHERE id=?').run(nuevoEmail, actual.usuario_id);
  }
  res.json({ ok: true, cambio_carrera: cambioCarrera, cambio_curso: cambioCurso, matricula_cambio: cambioCarrera ? cambioCarrera.matricula : null });
});
// ── CREAR/ACTUALIZAR ACCESOS MASIVOS ─────────────────────────────────────────
app.post('/api/alumnos/crear-accesos', auth(ADM), (req, res) => {
  const sinAcceso = db.prepare(`
    SELECT al.id, COALESCE(al.nombre,u2.nombre) as nombre,
      COALESCE(al.apellido,u2.apellido) as apellido,
      COALESCE(al.ci,u2.ci) as ci, al.usuario_id
    FROM alumnos al
    LEFT JOIN usuarios u2 ON al.usuario_id=u2.id
    WHERE al.estado NOT IN ('Inactivo','Retirado')`).all();
  const norm = s => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,'');
  let creados=0, actualizados=0, errores=[];
  sinAcceso.forEach(al => {
    const ciRaw = String(al.ci||'').replace(/[^0-9]/g,'');
    if (!ciRaw) return;
    try {
      // Usuario nuevo: formato fácil. Usuario existente: si ya sigue el formato nuevo o el anterior se respeta (no se cambia nadie de usuario
      // por correr esto); solo los que tienen un correo raro se pasan al formato fácil.
      let emailFinal;
      if (al.usuario_id) {
        const act = db.prepare('SELECT email FROM usuarios WHERE id=?').get(al.usuario_id)?.email || '';
        const loc = act.split('@')[0];
        const sigue = [baseEmailAlumno(al.nombre, al.apellido, 'nombre'), baseEmailAlumno(al.nombre, al.apellido, 'inicial')].some(b => b && loc.startsWith(b));
        emailFinal = sigue ? act : emailAlumnoGenerado(al.nombre, al.apellido, ciRaw, al.usuario_id);
      } else emailFinal = emailAlumnoGenerado(al.nombre, al.apellido, ciRaw, '');
      if (!al.usuario_id) {
        // Crear usuario nuevo
        const uid = 'u_a_'+Date.now()+'_'+Math.random().toString(36).slice(2,4);
        db.prepare('INSERT OR IGNORE INTO usuarios (id,nombre,apellido,ci,email,password_hash,rol,activo) VALUES (?,?,?,?,?,?,?,1)')
          .run(uid, al.nombre, al.apellido, ciRaw, emailFinal, bcrypt.hashSync(ciRaw||'123456', 10), 'alumno');
        db.prepare('UPDATE alumnos SET usuario_id=? WHERE id=?').run(uid, al.id);
        creados++;
      } else {
        // Actualizar contraseña al CI actual (por si cambió), salvo que la contraseña se haya cambiado a propósito
        if (db.prepare('SELECT clave_cambiada FROM usuarios WHERE id=?').get(al.usuario_id)?.clave_cambiada) {
          db.prepare('UPDATE usuarios SET email=?,ci=? WHERE id=?').run(emailFinal, ciRaw, al.usuario_id);
        } else {
          db.prepare('UPDATE usuarios SET email=?,password_hash=?,ci=? WHERE id=?')
            .run(emailFinal, bcrypt.hashSync(ciRaw||'123456', 10), ciRaw, al.usuario_id);
        }
        actualizados++;
      }
    } catch(e) { errores.push(al.nombre+': '+e.message); }
  });
  res.json({ creados, actualizados, errores: errores.slice(0,5) });
});

// ── ALUMNOS SIN ACCESO (sin usuario/contraseña) — cruza con envío de bienvenida QR y auditoría ──
app.get('/api/alumnos/sin-acceso', auth(ADM), (req, res) => {
  const sinAcceso = db.prepare(`
    SELECT al.id, al.nombre, al.apellido, al.ci, al.telefono, al.matricula, al.estado,
      c.nombre as carrera_nombre, cu.anio as curso_anio, cu.division as curso_division
    FROM alumnos al
    LEFT JOIN carreras c ON al.carrera_id=c.id
    LEFT JOIN cursos cu ON al.curso_id=cu.id
    WHERE al.usuario_id IS NULL
    ORDER BY al.apellido, al.nombre`).all();
  const norm = s => (s||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9]/g,'');
  const resultado = sinAcceso.map(al => {
    const nombreCompleto = norm(al.nombre)+norm(al.apellido);
    // Cruce con WhatsApp de bienvenida: ¿ya se le mandó el QR con credenciales alguna vez?
    const wa = db.prepare(`SELECT estado, fecha FROM wa_mensajes WHERE tipo='bienvenida' AND
        (destinatario_telefono=? OR replace(replace(lower(destinatario_nombre),' ',''),'.','')=?)
        ORDER BY fecha DESC LIMIT 1`).get(al.telefono||'', nombreCompleto);
    // Cruce con auditoría: última acción relacionada a este alumno (alta, solicitud, etc.)
    const aud = db.prepare(`SELECT accion, fecha FROM auditoria WHERE registro_id=? OR registro_id LIKE ?
        ORDER BY fecha DESC LIMIT 1`).get(al.id, al.id+'\_%');
    return {
      ...al,
      wa_bienvenida_enviada: wa ? { estado: wa.estado, fecha: wa.fecha } : null,
      ultima_auditoria: aud ? { accion: aud.accion, fecha: aud.fecha } : null,
    };
  });
  res.json(resultado);
});

// ── Buscar UN alumno puntual (por nombre/apellido/CI) y ver si tiene acceso ────
// Complementa a /api/alumnos/sin-acceso: esa lista se arma automáticamente, pero
// el director puede necesitar confirmar el estado de un alumno específico que no
// esté seguro si aparece ahí (por eso busca en TODA la tabla alumnos, sin filtrar
// por sede/carrera/estado como hace el resto del sistema, y sin tocar `usuarios`).
app.get('/api/alumnos/buscar-acceso', auth(ADM), (req, res) => {
  const q = (req.query.q || '').trim();
  if (q.length < 2) return res.json([]);
  const like = '%' + q + '%';
  const rows = db.prepare(`
    SELECT al.id, al.nombre, al.apellido, al.ci, al.telefono, al.matricula, al.estado,
      al.usuario_id, u.email as usuario_email, u.activo as usuario_activo,
      c.nombre as carrera_nombre, cu.anio as curso_anio, cu.division as curso_division
    FROM alumnos al
    LEFT JOIN carreras c ON al.carrera_id=c.id
    LEFT JOIN cursos cu ON al.curso_id=cu.id
    LEFT JOIN usuarios u ON al.usuario_id=u.id
    WHERE al.nombre LIKE ? OR al.apellido LIKE ? OR al.ci LIKE ?
    ORDER BY al.apellido, al.nombre LIMIT 30`).all(like, like, like);
  res.json(rows.map(al => ({ ...al, tiene_acceso: !!al.usuario_id })));
});

// ── Crear acceso (usuario/contraseña) para UN alumno puntual ──────────────────
app.post('/api/alumnos/:id/crear-acceso', auth(ADM), (req, res) => {
  const al = db.prepare('SELECT * FROM alumnos WHERE id=?').get(req.params.id);
  if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
  if (al.usuario_id) return res.status(400).json({ error: 'Este alumno ya tiene usuario' });
  const ciRaw = String(al.ci||'').replace(/[^0-9]/g,'');
  if (!ciRaw) return res.status(400).json({ error: 'El alumno no tiene CI cargado — no se puede crear la contraseña inicial' });
  const norm = s => (s||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9]/g,'');
  let email = emailAlumnoGenerado(al.nombre, al.apellido, ciRaw, '');
  const uid = 'u_a_'+Date.now()+'_'+Math.random().toString(36).slice(2,4);
  try {
    db.prepare('INSERT INTO usuarios (id,nombre,apellido,ci,email,password_hash,rol,activo) VALUES (?,?,?,?,?,?,?,1)')
      .run(uid, al.nombre, al.apellido, ciRaw, email, bcrypt.hashSync(ciRaw, 10), 'alumno');
    db.prepare('UPDATE alumnos SET usuario_id=? WHERE id=?').run(uid, al.id);
    audit(req.user.id, 'CREAR_ACCESO', 'usuarios', uid, { alumno_id: al.id, nombre: al.nombre+' '+al.apellido, email });
    if (al.telefono) enviarBienvenidaQR(al.telefono, (al.nombre+' '+al.apellido).trim(), email, ciRaw);
    res.json({ ok: true, email, ci: ciRaw, wa_enviado: !!al.telefono });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Pasa el usuario de UN alumno ya existente al formato fácil (primer nombre + apellido). El usuario anterior deja de servir:
// la respuesta lo trae para avisarle al alumno. Queda en la auditoría.
app.post('/api/alumnos/:id/usuario-facil', auth(ADM), (req, res) => {
  const al = db.prepare('SELECT id, nombre, apellido, ci, usuario_id FROM alumnos WHERE id=?').get(req.params.id);
  if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
  if (!al.usuario_id) return res.status(400).json({ error: 'El alumno no tiene usuario' });
  const u = db.prepare('SELECT email FROM usuarios WHERE id=?').get(al.usuario_id);
  const nuevo = emailAlumnoGenerado(al.nombre, al.apellido, al.ci, al.usuario_id);
  if (u && u.email === nuevo) return res.json({ ok: true, sin_cambios: true, usuario: nuevo });
  db.prepare('UPDATE usuarios SET email=? WHERE id=?').run(nuevo, al.usuario_id);
  audit(req.user.id, 'USUARIO_FACIL', 'usuarios', al.usuario_id, { alumno_id: al.id, anterior: u ? u.email : null, nuevo });
  res.json({ ok: true, anterior: u ? u.email : null, usuario: nuevo });
});

// ── PREVISUALIZAR cuántos alumnos tiene un grupo (ANTES de :id para evitar conflicto de rutas) ──
app.get('/api/alumnos/grupo/count', auth(ADM), (req, res) => {
  try {
    const { carrera_id, curso_id } = req.query;
    if (!carrera_id) return res.status(400).json({ error: 'Debe especificar carrera_id' });
    let row;
    if (curso_id) {
      row = db.prepare('SELECT COUNT(*) as n FROM alumnos WHERE carrera_id=? AND curso_id=?').get(carrera_id, curso_id);
    } else {
      row = db.prepare('SELECT COUNT(*) as n FROM alumnos WHERE carrera_id=?').get(carrera_id);
    }
    res.json({ count: row.n });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── ELIMINAR GRUPO COMPLETO (ANTES de :id para evitar conflicto de rutas) ──
app.delete('/api/alumnos/grupo', auth(ADM), (req, res) => {
  try {
    const { carrera_id, curso_id } = req.query;
    if (!carrera_id) return res.status(400).json({ error: 'Debe especificar carrera_id' });
    let alumnos;
    if (curso_id) {
      alumnos = db.prepare('SELECT id,usuario_id FROM alumnos WHERE carrera_id=? AND curso_id=?').all(carrera_id, curso_id);
    } else {
      alumnos = db.prepare('SELECT id,usuario_id FROM alumnos WHERE carrera_id=?').all(carrera_id);
    }
    if (!alumnos.length) return res.json({ ok: true, eliminados: 0 });
    db.transaction(() => {
      alumnos.forEach(a => {
        db.prepare('DELETE FROM notas WHERE alumno_id=?').run(a.id);
        db.prepare('DELETE FROM asistencia WHERE alumno_id=?').run(a.id);
        db.prepare('DELETE FROM pagos WHERE alumno_id=?').run(a.id);
        db.prepare('DELETE FROM constancias WHERE alumno_id=?').run(a.id);
        db.prepare('DELETE FROM becas WHERE alumno_id=?').run(a.id);
        db.prepare('DELETE FROM habilitaciones_examen WHERE alumno_id=?').run(a.id);
        db.prepare('DELETE FROM deudas_cuotas WHERE alumno_id=?').run(a.id);
        db.prepare('DELETE FROM solicitudes_egreso WHERE alumno_id=?').run(a.id);
        db.prepare('DELETE FROM alumnos WHERE id=?').run(a.id);
        if (a.usuario_id) db.prepare("DELETE FROM usuarios WHERE id=? AND rol='alumno'").run(a.usuario_id);
      });
    })();
    audit(req.user.id,'DELETE','alumnos_grupo',carrera_id,{ curso_id, eliminados: alumnos.length });
    res.json({ ok: true, eliminados: alumnos.length });
  } catch(e) { res.status(500).json({ error: 'Error al eliminar grupo: '+e.message }); }
});

// Eliminación completa desde Pagos (incluye solicitudes y cuenta de usuario)
app.delete('/api/alumnos/:id/completo', auth(ADM), (req, res) => {
  try {
    const a = db.prepare('SELECT * FROM alumnos WHERE id=?').get(req.params.id);
    if (!a) return res.status(404).json({ error: 'Alumno no encontrado' });
    // Snapshot para papelera ANTES de eliminar
    const usuario    = a.usuario_id ? db.prepare('SELECT * FROM usuarios WHERE id=?').get(a.usuario_id) : null;
    const notas      = db.prepare('SELECT * FROM notas WHERE alumno_id=?').all(a.id);
    const pagos      = db.prepare('SELECT * FROM pagos WHERE alumno_id=?').all(a.id);
    const asistencia = db.prepare('SELECT * FROM asistencia WHERE alumno_id=?').all(a.id);
    const becas      = db.prepare('SELECT * FROM becas WHERE alumno_id=?').all(a.id);
    const habilitaciones = db.prepare('SELECT * FROM habilitaciones_examen WHERE alumno_id=?').all(a.id);
    guardarEnPapelera('alumno_completo',
      `${a.nombre||''} ${a.apellido||''}`.trim() + (a.ci ? ` (CI: ${a.ci})` : ''),
      { alumno: a, usuario, notas, pagos, asistencia, becas, habilitaciones },
      req.user?.id
    );
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        const tablas = db.prepare(`
          SELECT m.name FROM sqlite_master m
          WHERE m.type='table'
            AND m.sql LIKE '%alumno_id%'
            AND m.name NOT IN ('alumnos')
        `).all().map(r => r.name);
        tablas.forEach(t => {
          try { db.prepare(`DELETE FROM ${t} WHERE alumno_id=?`).run(a.id); } catch {}
        });
        if (a.usuario_id) {
          try { db.prepare('DELETE FROM solicitudes_alumno WHERE registrado_por=?').run(a.usuario_id); } catch {}
        }
        db.prepare('DELETE FROM alumnos WHERE id=?').run(a.id);
        if (a.usuario_id) db.prepare("DELETE FROM usuarios WHERE id=? AND rol='alumno'").run(a.usuario_id);
      })();
    } finally {
      db.pragma('foreign_keys = ON');
    }
    audit(req.user.id,'DELETE_COMPLETO','alumnos',a.id,{ nombre: a.nombre, apellido: a.apellido, ci: a.ci });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Error al eliminar: '+e.message }); }
});

app.delete('/api/alumnos/:id', auth(ADM), (req, res) => {
  try {
    const a = db.prepare('SELECT * FROM alumnos WHERE id=?').get(req.params.id);
    if (!a) return res.status(404).json({ error: 'Alumno no encontrado' });
    // Snapshot para papelera ANTES de eliminar
    const usuario    = a.usuario_id ? db.prepare('SELECT * FROM usuarios WHERE id=?').get(a.usuario_id) : null;
    const notas      = db.prepare('SELECT * FROM notas WHERE alumno_id=?').all(a.id);
    const pagos      = db.prepare('SELECT * FROM pagos WHERE alumno_id=?').all(a.id);
    const asistencia = db.prepare('SELECT * FROM asistencia WHERE alumno_id=?').all(a.id);
    const becas      = db.prepare('SELECT * FROM becas WHERE alumno_id=?').all(a.id);
    const habilitaciones = db.prepare('SELECT * FROM habilitaciones_examen WHERE alumno_id=?').all(a.id);
    guardarEnPapelera('alumno',
      `${a.nombre||''} ${a.apellido||''}`.trim() + (a.ci ? ` (CI: ${a.ci})` : ''),
      { alumno: a, usuario, notas, pagos, asistencia, becas, habilitaciones },
      req.user?.id
    );
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        const tablas = db.prepare(`
          SELECT m.name FROM sqlite_master m
          WHERE m.type='table' AND m.sql LIKE '%alumno_id%' AND m.name NOT IN ('alumnos')
        `).all().map(r => r.name);
        tablas.forEach(t => { try { db.prepare(`DELETE FROM ${t} WHERE alumno_id=?`).run(a.id); } catch {} });
        if (a.usuario_id) {
          try { db.prepare('DELETE FROM solicitudes_alumno WHERE registrado_por=?').run(a.usuario_id); } catch {}
        }
        db.prepare('DELETE FROM alumnos WHERE id=?').run(a.id);
        if (a.usuario_id) db.prepare("DELETE FROM usuarios WHERE id=? AND rol='alumno'").run(a.usuario_id);
      })();
    } finally {
      db.pragma('foreign_keys = ON');
    }
    audit(req.user.id,'DELETE','alumnos',a.id,{});
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Error al eliminar: '+e.message }); }
});

app.post('/api/alumnos/importar', auth(ADM), upload.single('archivo'), async (req, res) => {
  try {
    const rows = await leerFilas(req.file.buffer);

    // Detectar fila de encabezados buscando "NOMBRE COMPLETO" o "nombre"
    let headerRow = -1, nameCol = -1, ciCol = -1;
    for (let i = 0; i < Math.min(15, rows.length); i++) {
      const r = rows[i];
      for (let j = 0; j < r.length; j++) {
        const v = String(r[j] || '').toUpperCase().trim();
        if (v.includes('NOMBRE COMPLETO') || v === 'NOMBRE') { nameCol = j; headerRow = i; }
        if (v.includes('CÉDULA') || v.includes('CEDULA') || v === 'CI') { ciCol = j; headerRow = i; }
      }
      if (nameCol >= 0 && ciCol >= 0) break;
    }

    // Fallback a estructura nombre/apellido/ci separados
    let modoSeparado = false;
    let apellidoCol = -1;
    if (nameCol < 0) {
      for (let i = 0; i < Math.min(15, rows.length); i++) {
        const r = rows[i];
        for (let j = 0; j < r.length; j++) {
          const v = String(r[j] || '').toLowerCase().trim();
          if (v === 'nombre') { nameCol = j; headerRow = i; }
          if (v === 'apellido') { apellidoCol = j; headerRow = i; }
          if (v === 'ci' || v === 'cédula' || v === 'cedula') { ciCol = j; headerRow = i; }
        }
        if (nameCol >= 0 && ciCol >= 0) break;
      }
      if (apellidoCol >= 0) modoSeparado = true;
    }

    if (headerRow < 0 || ciCol < 0) return res.status(400).json({ error: 'No se encontraron las columnas NOMBRE COMPLETO y N° CÉDULA. Verificar el formato del archivo.' });

    const { carrera_id, curso_id } = req.body;
    if (!carrera_id) return res.status(400).json({ error: 'Seleccionar carrera antes de importar' });
    const carr = db.prepare('SELECT id,codigo,nombre FROM carreras WHERE id=?').get(carrera_id);
    if (!carr) return res.status(400).json({ error: 'Carrera no encontrada' });

    const results = { ok: 0, actualizados: 0, errores: [], sinCedula: [], carrera: carr.nombre, curso: curso_id || '' };
    const dataRows = rows.slice(headerRow + 1);

    db.transaction(() => {
      dataRows.forEach((row, idx) => {
        const ciRaw = String(row[ciCol] || '').trim().replace(/[^0-9]/g, '');
        let nombreCompleto = String(row[nameCol] || '').trim();
        if (!nombreCompleto) return; // fila vacía → saltar

        // Si es modo separado, construir nombre completo
        if (modoSeparado && apellidoCol >= 0) {
          const ap = String(row[apellidoCol] || '').trim();
          nombreCompleto = (ap ? ap + ' ' : '') + nombreCompleto;
        }

        // Parsear nombre
        const partes = nombreCompleto.split(/\s+/).filter(Boolean);
        let nombre = nombreCompleto, apellido = '';
        if (partes.length >= 3) {
          nombre = partes.slice(0, Math.ceil(partes.length / 2)).join(' ');
          apellido = partes.slice(Math.ceil(partes.length / 2)).join(' ');
        } else if (partes.length === 2) {
          nombre = partes[0]; apellido = partes[1];
        }

        // Sin CI válida → importar igual pero sin usuario y marcar como Pendiente
        if (!ciRaw || ciRaw.length < 5) {
          try {
            const _yr1 = nowSys().getFullYear(); const _pfx1 = `${carr.codigo}-${_yr1}-`;
            const _mats1 = db.prepare('SELECT matricula FROM alumnos WHERE carrera_id=? AND matricula LIKE ?').all(carrera_id, _pfx1+'%');
            const _max1 = _mats1.reduce((mx,r)=>{const n=parseInt((r.matricula||'').slice(_pfx1.length))||0;return Math.max(mx,n);},0);
            const matricula = `${_pfx1}${String(_max1+1).padStart(3,'0')}`;
            const aid = 'a_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5);
            db.prepare('INSERT INTO alumnos (id,usuario_id,matricula,carrera_id,curso_id,fecha_ingreso,estado,ci,nombre,apellido) VALUES (?,?,?,?,?,?,?,?,?,?)').run(aid, null, matricula, carrera_id, curso_id||null, nowDate(), 'Activo', null, nombre, apellido);
            if (curso_id) {
              const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
              const asigs = db.prepare('SELECT id FROM asignaciones WHERE curso_id=? AND periodo_id=?').all(curso_id, periodo?.id||null);
              asigs.forEach(asig => { try { db.prepare('INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)').run('n_'+Date.now()+'_'+Math.random().toString(36).slice(2,5), aid, asig.id, 'Pendiente'); } catch {} });
            }
            results.sinCedula.push(`${apellido ? apellido+', '+nombre : nombre} (fila ${idx + 2})`);
            results.ok++;
          } catch(e) { results.errores.push(`Fila ${idx + 2} (sin CI): ${e.message}`); }
          return;
        }

        try {
          const existente = db.prepare('SELECT id,carrera_id,curso_id,usuario_id FROM alumnos WHERE ci=?').get(ciRaw);
          const norm = s => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,'');
          let emailAuto = emailAlumnoGenerado(nombre, apellido, ciRaw, '');

          if (existente) {
            db.prepare('UPDATE alumnos SET carrera_id=?,curso_id=?,nombre=?,apellido=? WHERE ci=?').run(carrera_id, curso_id||null, nombre, apellido, ciRaw);
            // Si la importación lo cambió de carrera o de curso: se quitan las planillas vacías de donde estaba y queda en la auditoría
            aplicarCambioDeUbicacion(existente.id, req.user.id, { carrera_id: existente.carrera_id, curso_id: existente.curso_id });
            // Crear notas faltantes para el curso asignado
            if (curso_id) {
              const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
              const asigs = db.prepare('SELECT id FROM asignaciones WHERE curso_id=?'+(periodo?.id ? ' AND periodo_id=?' : '')).all(curso_id, ...(periodo?.id ? [periodo.id] : []));
              asigs.forEach(asig => {
                try { db.prepare('INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)').run('n_'+Date.now()+'_'+Math.random().toString(36).slice(2,5), existente.id, asig.id, 'Pendiente'); } catch {}
              });
            }
            // Actualizar/crear usuario si no tiene
            if (!existente.usuario_id) {
              const uid2='u_e_'+Date.now()+'_'+Math.random().toString(36).slice(2,4);
              try{
                db.prepare('INSERT INTO usuarios (id,nombre,apellido,ci,email,password_hash,rol,activo) VALUES (?,?,?,?,?,?,?,1)').run(uid2,nombre,apellido,ciRaw,emailAuto,bcrypt.hashSync(ciRaw||'123456',10),'alumno');
                db.prepare('UPDATE alumnos SET usuario_id=? WHERE ci=?').run(uid2,ciRaw);
              }catch{}
            }
            results.actualizados++;
          } else {
            const _yr2 = nowSys().getFullYear(); const _pfx2 = `${carr.codigo}-${_yr2}-`;
            const _mats2 = db.prepare('SELECT matricula FROM alumnos WHERE carrera_id=? AND matricula LIKE ?').all(carrera_id, _pfx2+'%');
            const _max2 = _mats2.reduce((mx,r)=>{const n=parseInt((r.matricula||'').slice(_pfx2.length))||0;return Math.max(mx,n);},0);
            const matricula = `${_pfx2}${String(_max2+1).padStart(3,'0')}`;
            const aid = 'a_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5);
            // Usuario: nombre.apellido@its.edu.py · Contraseña: CI completo
            let uid = null;
            const usuExiste = db.prepare('SELECT id FROM usuarios WHERE ci=?').get(ciRaw);
            if (!usuExiste) {
              uid = 'u_e_' + Date.now() + '_' + Math.random().toString(36).slice(2, 4);
              try {
                db.prepare('INSERT INTO usuarios (id,nombre,apellido,ci,email,password_hash,rol,activo) VALUES (?,?,?,?,?,?,?,1)').run(uid, nombre, apellido, ciRaw, emailAuto, bcrypt.hashSync(ciRaw||'123456', 10), 'alumno');
              } catch { uid = null; }
            } else { uid = usuExiste.id; }
            db.prepare('INSERT INTO alumnos (id,usuario_id,matricula,carrera_id,curso_id,fecha_ingreso,estado,ci,nombre,apellido) VALUES (?,?,?,?,?,?,?,?,?,?)').run(aid, uid, matricula, carrera_id, curso_id||null, nowDate(), 'Activo', ciRaw, nombre, apellido);
            // Crear registros de notas para cada asignación del curso CON periodo_id
            if (curso_id) {
              const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
              const asigs = db.prepare('SELECT id FROM asignaciones WHERE curso_id=? AND periodo_id=?').all(curso_id, periodo?.id||null);
              asigs.forEach(asig => {
                try {
                  db.prepare('INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)').run('n_'+Date.now()+'_'+Math.random().toString(36).slice(2,5), aid, asig.id, 'Pendiente');
                } catch {}
              });
            }
            results.ok++;
          }
        } catch(e) { results.errores.push(`Fila ${idx + 2}: ${e.message}`); }
      });
    })();

    audit(req.user.id, 'IMPORTAR', 'alumnos', 'bulk', { ok: results.ok, actualizados: results.actualizados, carrera: carr.nombre });
    res.json(results);
  } catch(e) { res.status(400).json({ error: 'Error procesando archivo: ' + e.message }); }
});
// Crear/actualizar accesos para todos los alumnos sin usuario
app.post('/api/alumnos/crear-accesos', auth(ADM), (req, res) => {
  const alSinUsuario = db.prepare("SELECT * FROM alumnos WHERE usuario_id IS NULL AND ci IS NOT NULL AND ci!=''").all();
  const norm = s => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,'');
  let creados=0, errores=[];
  alSinUsuario.forEach(al => {
    const ciRaw = String(al.ci||'').replace(/[^0-9]/g,'');
    if(!ciRaw) return;
    let email = emailAlumnoGenerado(al.nombre, al.apellido, ciRaw, '');
    const uid='u_acc_'+Date.now()+'_'+Math.random().toString(36).slice(2,4);
    try{
      db.prepare('INSERT OR IGNORE INTO usuarios (id,nombre,apellido,ci,email,password_hash,rol,activo) VALUES (?,?,?,?,?,?,?,1)')
        .run(uid,al.nombre,al.apellido,ciRaw,email,bcrypt.hashSync(ciRaw||'123456',10),'alumno');
      db.prepare('UPDATE alumnos SET usuario_id=? WHERE id=?').run(uid,al.id);
      creados++;
    }catch(e){errores.push(al.nombre+': '+e.message);}
  });
  audit(req.user.id,'CREAR_ACCESOS','usuarios','bulk',{creados});
  res.json({creados,errores:errores.slice(0,10),mensaje:`Se crearon ${creados} accesos nuevos`});
});

app.get('/api/alumnos/plantilla', auth(ADM), async (req, res) => {
  const buf = await excelBuffer([{ nombre: 'Alumnos', filas: [
    { nombre:'Ana',apellido:'García',ci:'3.456.789',telefono:'0981-111-001',carrera:'CRM',anio:1,division:'A' },
    { nombre:'Luis',apellido:'Pérez',ci:'4.567.890',telefono:'0982-222-002',carrera:'FAR',anio:1,division:'B' },
  ] }]);
  res.setHeader('Content-Disposition','attachment; filename="plantilla_alumnos_ITS.xlsx"');
  res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
});

// ── ASIGNACIONES ──────────────────────────────────────────────────────────────
// Verificar conflicto de horario para un docente. Un conflicto real es el MISMO
// docente en OTRO curso (otra cohorte de alumnos) al mismo día/turno — no puede
// estar en dos lugares a la vez. Dos materias distintas para el MISMO curso en
// el mismo día/turno (con el mismo docente o con docentes distintos) NO es un
// conflicto: es una clase combinada, patrón normal en esta institución.
app.get('/api/asignaciones/conflicto', auth(ADM), (req, res) => {
  const { docente_id, dia, turno, curso_id, exclude_id } = req.query;
  if (PERMITE_DOS_MATERIAS_POR_HORA || !docente_id || !dia || !turno) return res.json({ tiene_conflicto: false });
  let q = `SELECT a.id, m.nombre as materia FROM asignaciones a JOIN materias m ON a.materia_id=m.id
    WHERE a.docente_id=? AND a.dia=? AND a.turno=?`;
  const params = [docente_id, dia, parseInt(turno)];
  if (curso_id)   { q += ' AND a.curso_id!=?'; params.push(curso_id); }
  if (exclude_id) { q += ' AND a.id!=?';       params.push(exclude_id); }
  q += ' LIMIT 1';
  const conflicto = db.prepare(q).get(...params);
  res.json({ tiene_conflicto: !!conflicto, materia: conflicto?.materia || null });
});

// Semestre en curso = período más reciente (año, semestre) que ya empezó. NO es el período "activo" del
// sistema (ese sigue siendo el Año Lectivo, del que cuelgan matrículas y cuotas). Los docentes solo ven
// las materias de este período, no las de semestres anteriores.
function periodoVigenteId() {
  const r = db.prepare("SELECT id FROM periodos WHERE fecha_inicio<=date('now') ORDER BY anio DESC, semestre DESC, fecha_inicio DESC LIMIT 1").get();
  return r ? r.id : null;
}
// Planillas de notas ("Pendiente") de un alumno para las materias de su curso, en el período ACTIVO y en el semestre EN CURSO.
// Antes las altas por QR/aprobación solo cubrían el período activo (Año Lectivo): el alumno nuevo entraba y veía notas y
// asistencia en blanco en el 2do semestre. Idempotente: solo crea las filas que faltan.
function crearNotasPendientes(alumnoId, cursoId) {
  if (!alumnoId || !cursoId) return 0;
  const pids = new Set();
  const act = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
  if (act) pids.add(act.id);
  const vig = periodoVigenteId();
  if (vig) pids.add(vig);
  let creadas = 0;
  const falta = db.prepare('SELECT 1 FROM notas WHERE alumno_id=? AND asignacion_id=?');
  const ins = db.prepare("INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,'Pendiente')");
  pids.forEach(pid => {
    db.prepare('SELECT id FROM asignaciones WHERE curso_id=? AND periodo_id=?').all(cursoId, pid).forEach((asig, i) => {
      if (falta.get(alumnoId, asig.id)) return;
      try { creadas += ins.run('n_np_' + Date.now() + '_' + i + '_' + Math.random().toString(36).slice(2, 6), alumnoId, asig.id).changes; } catch {}
    });
  });
  return creadas;
}
app.get('/api/asignaciones', auth(), (req, res) => {
  const { docente_id, curso_id, materia_id } = req.query;
  let { periodo_id } = req.query;
  if (req.user.rol === 'docente') periodo_id = periodoVigenteId() || periodo_id;
  const sede = req.user.sede || 'pjc';
  let where = 'WHERE ca.sede_id=?'; const params = [sede];
  if (docente_id) { where += ' AND a.docente_id=?'; params.push(docente_id); }
  if (curso_id)   { where += ' AND a.curso_id=?';   params.push(curso_id); }
  if (periodo_id) { where += ' AND a.periodo_id=?'; params.push(periodo_id); }
  if (materia_id) { where += ' AND a.materia_id=?'; params.push(materia_id); }
  res.json(db.prepare(`
    SELECT a.*,
      m.nombre as materia_nombre,m.codigo as materia_codigo,m.anio as materia_anio,m.tipo as materia_tipo,
      m.peso_tp,m.peso_parcial,m.peso_final,
      cu.anio as curso_anio,cu.division as curso_division,
      ca.id as carrera_id,
      ca.nombre as carrera_nombre,
      u.nombre as docente_nombre,u.apellido as docente_apellido,
      p.nombre as periodo_nombre,
      (SELECT COUNT(*) FROM alumnos WHERE curso_id=a.curso_id AND estado='Activo') as total_alumnos,
      (SELECT COUNT(*) FROM notas n WHERE n.asignacion_id=a.id AND n.puntaje_total IS NOT NULL) as notas_cargadas
    FROM asignaciones a
    JOIN materias m ON a.materia_id=m.id
    JOIN cursos cu ON a.curso_id=cu.id
    JOIN carreras ca ON cu.carrera_id=ca.id
    JOIN docentes d ON a.docente_id=d.id
    JOIN usuarios u ON d.usuario_id=u.id
    JOIN periodos p ON a.periodo_id=p.id
    ${where} ORDER BY ca.nombre,cu.anio,cu.division,m.nombre`).all(...params));
});
// Crea una asignación con su horario, notas vacías y detección de conflicto de
// docente. Compartida entre el alta manual (POST /api/asignaciones) y el
// importador de materias por Excel — misma lógica, un solo lugar.
function crearAsignacionConHorario({ docente_id, materia_id, curso_id, periodo_id, dia, turno, hora_inicio, hora_fin, aula }) {
  const id = 'asig_'+Date.now()+'_'+Math.random().toString(36).slice(2,6);
  db.prepare('INSERT INTO asignaciones (id,docente_id,materia_id,curso_id,periodo_id,dia,turno,hora_inicio,hora_fin,aula) VALUES (?,?,?,?,?,?,?,?,?,?)').run(id,docente_id,materia_id,curso_id,periodo_id,dia||null,turno||1,hora_inicio||'19:00',hora_fin||'20:20',aula||null);

  // Crear espacio de notas vacías para todos los alumnos activos del curso
  const alumnos = db.prepare("SELECT id FROM alumnos WHERE curso_id=? AND estado='Activo'").all(curso_id);
  alumnos.forEach(al => {
    try {
      db.prepare('INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)').run('n_'+Date.now()+'_'+Math.random().toString(36).slice(2,5), al.id, id, 'Pendiente');
    } catch {}
  });

  let conflictoDetectado = null;
  // Registrar en horarios si tiene día asignado
  if (dia) {
    // Detectar conflicto REAL: el MISMO docente ya dando OTRA MATERIA en OTRO
    // curso al mismo día/turno — no puede estar en dos lugares a la vez.
    // Si es la MISMA materia repetida en otro curso/carrera es una clase
    // unificada intencional (el docente dicta lo mismo a dos cohortes juntas
    // en el mismo horario), no un choque — se excluye explícitamente.
    const nombreMateriaActual = db.prepare('SELECT nombre FROM materias WHERE id=?').get(materia_id)?.nombre || '';
    // Comparar CURSO CONTRA CURSO (no "existe alguna fila con otra materia" en
    // general): si el OTRO curso también dicta esta misma materia a esa hora,
    // es clase unificada aunque ese curso tenga además otra materia combinada
    // con un tercer curso que no coincide — eso no debe contaminar este par.
    const otrasFilas = db.prepare(`
      SELECT a.curso_id, u.nombre, u.apellido, m.nombre as mat FROM asignaciones a
      JOIN docentes d ON a.docente_id=d.id JOIN usuarios u ON d.usuario_id=u.id
      JOIN materias m ON a.materia_id=m.id
      WHERE a.docente_id=? AND a.curso_id!=? AND a.dia=? AND a.turno=? AND a.id!=? AND a.periodo_id=?`)
      .all(docente_id, curso_id, dia, turno||1, id, periodo_id);
    const materiasPorCurso = new Map();
    otrasFilas.forEach(r => { if (!materiasPorCurso.has(r.curso_id)) materiasPorCurso.set(r.curso_id, new Set()); materiasPorCurso.get(r.curso_id).add(r.mat); });
    let conflicto = null;
    for (const [cId, matSet] of materiasPorCurso) {
      if (!matSet.has(nombreMateriaActual)) { conflicto = otrasFilas.find(r => r.curso_id === cId); break; }
    }
    if (conflicto && !PERMITE_DOS_MATERIAS_POR_HORA) {
      conflictoDetectado = conflicto;
      const avisoId = 'av_conf_'+Date.now()+'_'+Math.random().toString(36).slice(2,6);
      const director = db.prepare("SELECT id FROM usuarios WHERE rol='director' AND activo=1 LIMIT 1").get();
      if (director) {
        try {
          // destinatario='director' (no el default 'todos') — este aviso es interno
          // de gestión de horarios, no debe llegarle a alumnos ni docentes.
          db.prepare('INSERT INTO avisos (id,titulo,contenido,tipo,fijado,destinatario,usuario_id) VALUES (?,?,?,?,?,?,?)').run(
            avisoId,
            `⚠ Conflicto de horario detectado`,
            `Se creó una asignación en ${dia} turno ${turno||1} donde ${conflicto.nombre} ${conflicto.apellido} ya tiene "${conflicto.mat}" en otro curso al mismo horario. Revisar asignaciones.`,
            'urgente', 1, 'director', director.id
          );
        } catch {}
      }
    }
    db.prepare('INSERT OR IGNORE INTO horarios (asignacion_id,dia,turno,hora_inicio,hora_fin,aula) VALUES (?,?,?,?,?,?)').run(id, dia, turno||1, hora_inicio||'19:00', hora_fin||'20:20', aula||null);
  }
  return { id, conflicto: conflictoDetectado };
}
app.post('/api/asignaciones', auth(ADM), (req, res) => {
  const { docente_id, materia_id, curso_id, periodo_id, dia, turno, hora_inicio, hora_fin, aula } = req.body;
  try {
    let out;
    db.transaction(() => {
      out = crearAsignacionConHorario({ docente_id, materia_id, curso_id, periodo_id, dia, turno, hora_inicio, hora_fin, aula });
    })();
    res.json({ id: out.id, notas_creadas: true });
  } catch(e) { res.status(400).json({ error: 'Esta asignación ya existe o hubo un error: '+e.message }); }
});
app.put('/api/asignaciones/:id', auth(ADM), (req, res) => {
  const { dia, turno, hora_inicio, hora_fin, aula, docente_id } = req.body;
  if (docente_id) db.prepare('UPDATE asignaciones SET docente_id=? WHERE id=?').run(docente_id, req.params.id);
  db.prepare('UPDATE asignaciones SET dia=?,turno=?,hora_inicio=?,hora_fin=?,aula=? WHERE id=?').run(dia||null,turno||1,hora_inicio||'19:00',hora_fin||'20:20',aula||null,req.params.id);
  let conflicto = null;
  if (dia) {
    // Mismo chequeo de conflicto real que al crear: el docente ya dando OTRA
    // MATERIA en OTRO curso al mismo día/turno (ver crearAsignacionConHorario).
    // Misma materia repetida en otro curso = clase unificada, no conflicto.
    const asig = db.prepare('SELECT a.docente_id, a.curso_id, a.periodo_id, m.nombre as materia_nombre FROM asignaciones a JOIN materias m ON a.materia_id=m.id WHERE a.id=?').get(req.params.id);
    if (asig) {
      // Curso contra curso (ver crearAsignacionConHorario) — un tercer curso con
      // otra materia combinada no debe invalidar un par que sí coincide.
      const otrasFilas = db.prepare(`
        SELECT a.curso_id, u.nombre, u.apellido, m.nombre as mat FROM asignaciones a
        JOIN docentes d ON a.docente_id=d.id JOIN usuarios u ON d.usuario_id=u.id
        JOIN materias m ON a.materia_id=m.id
        WHERE a.docente_id=? AND a.curso_id!=? AND a.dia=? AND a.turno=? AND a.id!=? AND a.periodo_id=?`)
        .all(asig.docente_id, asig.curso_id, dia, turno||1, req.params.id, asig.periodo_id);
      const materiasPorCurso = new Map();
      otrasFilas.forEach(r => { if (!materiasPorCurso.has(r.curso_id)) materiasPorCurso.set(r.curso_id, new Set()); materiasPorCurso.get(r.curso_id).add(r.mat); });
      let conf = null;
      for (const [cId, matSet] of materiasPorCurso) {
        if (!matSet.has(asig.materia_nombre)) { conf = otrasFilas.find(r => r.curso_id === cId); break; }
      }
      if (conf && !PERMITE_DOS_MATERIAS_POR_HORA) {
        conflicto = conf;
        const director = db.prepare("SELECT id FROM usuarios WHERE rol='director' AND activo=1 LIMIT 1").get();
        if (director) {
          try {
            // destinatario='director' — ver nota en crearAsignacionConHorario
            db.prepare('INSERT INTO avisos (id,titulo,contenido,tipo,fijado,destinatario,usuario_id) VALUES (?,?,?,?,?,?,?)').run(
              'av_conf_'+Date.now()+'_'+Math.random().toString(36).slice(2,6),
              `⚠ Conflicto de horario detectado`,
              `Se movió una asignación a ${dia} turno ${turno||1} donde ${conf.nombre} ${conf.apellido} ya tiene "${conf.mat}" en otro curso al mismo horario. Revisar asignaciones.`,
              'urgente', 1, 'director', director.id
            );
          } catch {}
        }
      }
    }
    // horarios.asignacion_id no tiene UNIQUE — chequear existencia antes de insertar para no duplicar
    const yaExiste = db.prepare('SELECT id FROM horarios WHERE asignacion_id=?').get(req.params.id);
    if (yaExiste) {
      db.prepare('UPDATE horarios SET dia=?,turno=?,hora_inicio=?,hora_fin=?,aula=? WHERE asignacion_id=?').run(dia,turno||1,hora_inicio||'19:00',hora_fin||'20:20',aula||null,req.params.id);
    } else {
      db.prepare('INSERT INTO horarios (asignacion_id,dia,turno,hora_inicio,hora_fin,aula) VALUES (?,?,?,?,?,?)').run(req.params.id, dia, turno||1, hora_inicio||'19:00', hora_fin||'20:20', aula||null);
    }
  } else {
    // día vacío explícito → quitar del horario visual (horarios.dia es NOT NULL, no se puede solo vaciar)
    // No borra la asignación ni las notas, solo su ubicación en el calendario.
    db.prepare('DELETE FROM horarios WHERE asignacion_id=?').run(req.params.id);
  }
  res.json({ ok: true, conflicto: conflicto ? `${conflicto.nombre} ${conflicto.apellido} — ${conflicto.mat}` : null });
});
app.put('/api/asignaciones/:id/docente', auth(ADM), (req, res) => {
  const { docente_id } = req.body;
  if (!docente_id) return res.status(400).json({ error: 'docente_id requerido' });
  db.prepare('UPDATE asignaciones SET docente_id=? WHERE id=?').run(docente_id, req.params.id);
  res.json({ ok: true });
});
// Borra una asignación y todo lo que depende de ella (notas, horarios, exámenes, etc).
// Se usa tanto desde DELETE /api/asignaciones/:id como desde DELETE /api/materias/:id
// (una materia con asignaciones no puede borrarse directo, viola la FK).
function eliminarAsignacionCascada(id) {
  db.prepare('DELETE FROM notas WHERE asignacion_id=?').run(id);
  db.prepare('DELETE FROM asistencia WHERE asignacion_id=?').run(id);
  db.prepare('DELETE FROM horarios WHERE asignacion_id=?').run(id);
  db.prepare('DELETE FROM honorarios WHERE asignacion_id=?').run(id);
  db.prepare('DELETE FROM actas_examen WHERE asignacion_id=?').run(id);
  db.prepare('DELETE FROM habilitaciones_examen WHERE asignacion_id=?').run(id);
  db.prepare('DELETE FROM pasantias WHERE asignacion_id=?').run(id);
  const exams = db.prepare('SELECT id FROM examenes WHERE asignacion_id=?').all(id);
  exams.forEach(e => {
    db.prepare('DELETE FROM wa_recordatorios_examen WHERE examen_id=?').run(e.id);
    db.prepare('DELETE FROM notif_wa_enviadas WHERE examen_id=?').run(e.id);
  });
  db.prepare('DELETE FROM examenes WHERE asignacion_id=?').run(id);
  db.prepare('DELETE FROM asignaciones WHERE id=?').run(id);
}
app.delete('/api/asignaciones/:id', auth(ADM), (req, res) => {
  db.transaction(() => eliminarAsignacionCascada(req.params.id))();
  res.json({ ok: true });
});

// Asignaciones por docente — para vista director con estado de carga
app.get('/api/asignaciones/docente/:docente_id', auth(ADM), (req, res) => {
  res.json(db.prepare(`
    SELECT a.id,m.nombre as materia_nombre,m.codigo as materia_codigo,
      ca.nombre as carrera_nombre,cu.anio as curso_anio,cu.division as curso_division,
      p.nombre as periodo_nombre,
      (SELECT COUNT(*) FROM alumnos WHERE curso_id=a.curso_id AND estado='Activo') as total_alumnos,
      (SELECT COUNT(*) FROM notas n WHERE n.asignacion_id=a.id AND n.puntaje_total IS NOT NULL) as notas_cargadas,
      (SELECT COUNT(*) FROM notas n WHERE n.asignacion_id=a.id AND n.parcial IS NOT NULL) as parciales_cargados,
      (SELECT COUNT(*) FROM notas n WHERE n.asignacion_id=a.id AND n.final_ord IS NOT NULL) as finales_cargados
    FROM asignaciones a
    JOIN materias m ON a.materia_id=m.id
    JOIN cursos cu ON a.curso_id=cu.id
    JOIN carreras ca ON cu.carrera_id=ca.id
    JOIN periodos p ON a.periodo_id=p.id
    WHERE a.docente_id=? ORDER BY ca.nombre,cu.anio,m.nombre`).all(req.params.docente_id));
});

// ── NOTAS ─────────────────────────────────────────────────────────────────────
app.get('/api/notas/asignacion/:asig_id', auth(), (req, res) => {
  const asig = db.prepare('SELECT a.*,m.nombre as materia_nombre FROM asignaciones a JOIN materias m ON a.materia_id=m.id WHERE a.id=?').get(req.params.asig_id);
  if (!asig) return res.status(404).json({ error: 'Asignación no encontrada' });

  // Obtener carrera_id del curso para el fallback
  const curso = asig.curso_id ? db.prepare('SELECT carrera_id FROM cursos WHERE id=?').get(asig.curso_id) : null;
  const carrera_id = curso?.carrera_id || null;

  // Query unificada: incluye alumnos con curso_id exacto + alumnos con misma carrera sin curso asignado
  const alumnos = db.prepare(`
    SELECT al.id, al.matricula, al.curso_id as al_curso_id, al.estado as estado_alumno,
      COALESCE(al.ci,u.ci) as alumno_ci,
      COALESCE(al.nombre,u.nombre) as alumno_nombre,
      COALESCE(al.apellido,u.apellido) as alumno_apellido,
      n.id as nota_id,
      n.tp1,n.tp2,n.tp3,n.tp4,n.tp5,n.tp_total,
      n.parcial,n.parcial_recuperatorio,n.parcial_efectivo,
      n.final_ord,n.final_recuperatorio,n.complementario,n.final_efectivo,
      n.extraordinario,n.ausente,n.director_pts,
      n.puntaje_total,n.nota_final,n.estado as nota_estado,
      CASE WHEN al.habilitado_pago_pendiente=1 OR EXISTS(
        SELECT 1 FROM habilitaciones_examen h
        WHERE h.alumno_id=al.id AND h.asignacion_id=? AND h.habilitado=1
          AND (h.habilitado_recuperatorio=1 OR h.tipo_examen='parcial_recuperatorio')
      ) THEN 1 ELSE 0 END as hab_recuperatorio
    FROM alumnos al
    LEFT JOIN usuarios u ON al.usuario_id=u.id
    LEFT JOIN notas n ON n.alumno_id=al.id AND n.asignacion_id=?
    WHERE al.estado='Activo'  -- Inactivos y Retirados no salen en la planilla (sus notas se conservan y vuelven al reactivarlos)
      AND (
        al.curso_id=?
        OR (? IS NOT NULL AND al.carrera_id=? AND al.curso_id IS NULL)
      )
    ORDER BY COALESCE(al.apellido,u.apellido)`).all(req.params.asig_id, req.params.asig_id, asig.curso_id, carrera_id, carrera_id);

  // Auto-asignar curso_id y crear registros de notas para alumnos que no los tienen
  alumnos.forEach(al => {
    try {
      if (!al.al_curso_id && asig.curso_id) {
        db.prepare('UPDATE alumnos SET curso_id=? WHERE id=?').run(asig.curso_id, al.id);
      }
      if (!al.nota_id) {
        db.prepare('INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)').run(
          'n_'+Date.now()+'_'+Math.random().toString(36).slice(2,5), al.id, req.params.asig_id, 'Pendiente');
      }
    } catch {}
  });

  res.json({ alumnos, parcial_bloqueado: asig.parcial_bloqueado ? 1 : 0 });
});

// ── AVISO AUTOMÁTICO a un alumno INACTIVO cuando un docente le carga puntaje ─────────────────────
// Desde el 4/12/2026: si el alumno está Inactivo (mora) y tiene teléfono, se le avisa por WhatsApp que está atrasado,
// que no ve sus notas y que no podrá rendir los finales hasta regularizar en Secretaría. Máximo 1 aviso cada 14 días
// por alumno (no se repite por cada nota que cargue el docente) y siempre queda en wa_mensajes + auditoría.
const AVISO_INACTIVO_PUNTAJE_DESDE = process.env.AVISO_INACTIVO_DESDE || '2026-12-04';
const AVISO_INACTIVO_PUNTAJE_DIAS = 14;
async function avisarInactivoPorPuntaje(alumnoId, porUserId) {
  try {
    if (hoyPY() < AVISO_INACTIVO_PUNTAJE_DESDE) return;
    const al = db.prepare("SELECT id, COALESCE(nombre,'') as nombre, COALESCE(apellido,'') as apellido, telefono, estado FROM alumnos WHERE id=?").get(alumnoId);
    if (!al || al.estado !== 'Inactivo' || !al.telefono) return;
    const clave = 'aviso_inactivo_puntaje_' + alumnoId;
    const previo = db.prepare('SELECT valor FROM configuracion WHERE clave=?').get(clave)?.valor;
    if (previo && (Date.now() - new Date(previo + 'T00:00:00').getTime()) < AVISO_INACTIVO_PUNTAJE_DIAS * 86400000) return;
    // se marca ANTES de enviar: si el docente guarda varias notas seguidas no se manda dos veces
    db.prepare('INSERT OR REPLACE INTO configuracion (clave,valor,descripcion) VALUES (?,?,?)').run(clave, hoyPY(), 'Último aviso automático a alumno inactivo con puntaje cargado');
    const { meses_deuda, cuotas_faltantes } = calcularMesesDeuda(alumnoId);
    const mora = meses_deuda ? `${meses_deuda} cuota${meses_deuda > 1 ? 's' : ''} (${cuotas_faltantes.join(', ')})` : 'sus cuotas';
    const msg = `Estimado/a ${al.nombre || 'alumno/a'}: le saludamos del Instituto Técnico Superior Santísima Trinidad. Le informamos que se encuentra atrasado/a en el pago de ${mora}. Por esa razón no puede ver sus notas y no podrá rendir los exámenes finales. Le solicitamos pasar por Secretaría para regularizar su situación. ¡Muchas gracias!`;
    const r = await sendWhatsApp(al.telefono, msg, { motivo: 'aviso_inactivo_puntaje', por: porUserId });
    const wid = 'wam_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5);
    db.prepare(`INSERT INTO wa_mensajes (id,tipo,destinatario_tipo,destinatario_id,destinatario_nombre,destinatario_telefono,mensaje,estado,enviado_por)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(wid, 'aviso', 'alumno', alumnoId, (al.apellido + ', ' + al.nombre).trim(), al.telefono, msg, r.ok ? 'enviado' : 'fallido', porUserId || 'sistema_auto');
    audit(porUserId || 'sistema', 'AVISO_INACTIVO_PUNTAJE', 'alumnos', alumnoId, { ok: !!r.ok, meses_deuda });
    if (!r.ok) db.prepare('DELETE FROM configuracion WHERE clave=?').run(clave); // si falló, se reintenta con la próxima nota
  } catch (e) { console.warn('[AVISO_INACTIVO_PUNTAJE] error:', e.message); }
}

app.put('/api/notas/:alumno_id/:asig_id', auth(['director','docente']), (req, res) => {
  try {
    const asig = db.prepare('SELECT docente_id FROM asignaciones WHERE id=?').get(req.params.asig_id);
    // Docente solo puede editar notas de sus materias
    if (req.user.rol === 'docente') {
      const doc = db.prepare('SELECT id FROM docentes WHERE usuario_id=?').get(req.user.id);
      if (!doc || doc.id !== asig?.docente_id) return res.status(403).json({ error: 'Solo podés cargar notas de tus propias materias' });
    }
    // Verificar si el campo que se intenta modificar pertenece a un acta cerrada
    if (req.user.rol === 'docente') {
      const body = req.body;
      const tipoMap = {
        parcial:'Parcial', parcial_recuperatorio:'Recuperatorio',
        final_ord:'Final', final_recuperatorio:'Final Recuperatorio',
        complementario:'Complementario', extraordinario:'Extraordinario'
      };
      for (const [campo, tipo] of Object.entries(tipoMap)) {
        if (body[campo] !== undefined && body[campo] !== '' && body[campo] !== null) {
          const actaCerrada = db.prepare("SELECT id FROM actas_examen WHERE asignacion_id=? AND tipo_examen=? AND estado='cerrada'").get(req.params.asig_id, tipo);
          if (actaCerrada) return res.status(403).json({ error: `El acta de ${tipo} ya fue cerrada. Solo el director puede desbloquearla para modificaciones.` });
        }
      }
    }
    // Docente no puede modificar el parcial ordinario si la asignación lo tiene bloqueado manualmente
    if (req.user.rol === 'docente') {
      const vParcial = req.body.parcial;
      if (vParcial !== undefined && vParcial !== '' && vParcial !== null) {
        const asigInfo = db.prepare('SELECT parcial_bloqueado FROM asignaciones WHERE id=?').get(req.params.asig_id);
        if (asigInfo?.parcial_bloqueado) {
          return res.status(403).json({ error: 'El parcial ordinario está bloqueado para esta materia. Solo el director puede desbloquearlo.' });
        }
      }
    }
    const campos = ['tp1','tp2','tp3','tp4','tp5','parcial','parcial_recuperatorio','final_ord','final_recuperatorio','complementario','extraordinario','ausente','director_pts'];
    // Validar que todos los valores sean enteros (sin comas ni decimales)
    for (const c of campos) {
      const v = req.body[c];
      if (v === '' || v === undefined || v === null) continue;
      const n = Number(String(v).replace(',', '.'));
      if (!isNaN(n) && !Number.isInteger(n)) {
        return res.status(400).json({ error: `La nota "${c}" tiene valor decimal (${v}). Solo se permiten números enteros.` });
      }
    }
    // Traer el estado actual ANTES de calcular vals: si un campo no vino en este
    // guardado (ej. "parcial" se omite a propósito para docentes), hay que conservar
    // su valor existente en vez de tratarlo como vacío -- de lo contrario cada guardado
    // de CUALQUIER otro campo borra silenciosamente los campos ausentes del payload
    // (esto pasó de verdad: guardar "final_ord" como docente borraba el "parcial" ya
    // cargado, porque el payload del docente nunca incluye ese campo).
    const antes = db.prepare(`SELECT ${campos.join(',')} FROM notas WHERE alumno_id=? AND asignacion_id=?`).get(req.params.alumno_id, req.params.asig_id) || {};
    const { mergeCamposNota } = require('./db');
    const vals = mergeCamposNota(campos, antes, req.body);
    // Validar que la suma de TPs (tp1+tp2+tp3+tp4) no supere 20 puntos
    const tpSum = [vals[0],vals[1],vals[2],vals[3]].reduce((s,v)=>s+(v??0),0);
    if (tpSum > 20) {
      return res.status(400).json({ error: `La suma de TPs (${tpSum}pts) supera el máximo permitido de 20 puntos. Corrija los valores.` });
    }
    // NOTA: el docente ya no queda bloqueado por falta de pago del alumno (cuotas o
    // arancel de examen) -- la grilla de carga de notas está siempre desbloqueada.
    // La habilitación por pago sigue existiendo igual que antes (habilitaciones_examen,
    // compromisos_pago, etc.) pero ahora solo controla si el ALUMNO puede VER su nota
    // (ver GET /api/notas/alumno/:alumno_id), no si el docente puede cargarla.
    const { calcularPuntaje } = require('./db');
    // vals[0..10] = tp1..extraordinario, vals[12] = director_pts
    const nota = calcularPuntaje(...vals.slice(0,11), vals[12]);
    const campos_q = campos.map(c=>`${c}=?`).join(',');
    const extra = ',tp_total=?,puntaje_total=?,nota_final=?,estado=?,parcial_efectivo=?,final_efectivo=?';
    db.prepare(`UPDATE notas SET ${campos_q}${extra} WHERE alumno_id=? AND asignacion_id=?`).run(...vals, nota.tp_total, nota.puntaje, nota.nota, nota.estado, nota.parcial_ef, nota.final_ef, req.params.alumno_id, req.params.asig_id);
    audit(req.user.id,'UPDATE_NOTA','notas',`${req.params.alumno_id}_${req.params.asig_id}`,{antes,campos:req.body});
    // Detección en tiempo real de posible pérdida de nota. REGLA DEL DIRECTOR (30/11/2026): solo cuenta cuando una
    // nota que tenía puntaje (mayor que 0) se guarda en 0. Dejar el campo vacío (corregir, mover la nota de columna)
    // ya NO alerta: antes mandaba un aviso y un WhatsApp por CADA campo vaciado (hasta 98 en un solo día, casi todos
    // falsas alarmas). El cambio completo igual queda en la Auditoría (UPDATE_NOTA, con "antes" y lo guardado), así que
    // siempre se puede revisar. Cuando salta: registro aparte en Auditoría (POSIBLE_PERDIDA_NOTA), aviso no-banner para
    // el director (queda en Avisos, no interrumpe Inicio) y WhatsApp al profesor Gabriel Sharp, pedido explícito del
    // director para no depender de que alguien revise la auditoría a mano.
    const aNumero = v => (v === '' || v === null || v === undefined) ? NaN : Number(v);
    const perdidos = campos.filter(c => {
      if (c === 'ausente') return false; // marca de asistencia al examen, no es una nota
      if (!(c in req.body)) return false; // campo ni siquiera formaba parte de este guardado (ej. "parcial" para un docente) -- no es perdida
      return aNumero(antes[c]) > 0 && aNumero(req.body[c]) === 0;
    });
    if (perdidos.length) {
      audit(req.user.id,'POSIBLE_PERDIDA_NOTA','notas',`${req.params.alumno_id}_${req.params.asig_id}`,
        { campos_perdidos: perdidos, valores_perdidos: Object.fromEntries(perdidos.map(c=>[c,antes[c]])) });
      try {
        const al = db.prepare('SELECT nombre,apellido FROM alumnos WHERE id=?').get(req.params.alumno_id);
        const asigInfo = db.prepare('SELECT m.nombre as materia FROM asignaciones a JOIN materias m ON a.materia_id=m.id WHERE a.id=?').get(req.params.asig_id);
        const detalle = perdidos.map(c => `${c}: tenía ${antes[c]}, quedó en 0`).join('; ');
        const alumnoTxt = al ? `${al.apellido}, ${al.nombre}` : req.params.alumno_id;
        const materiaTxt = asigInfo?.materia || req.params.asig_id;
        const director = db.prepare("SELECT id FROM usuarios WHERE rol='director' AND activo=1 LIMIT 1").get();
        if (director) {
          db.prepare('INSERT INTO avisos (id,titulo,contenido,tipo,fijado,destinatario,usuario_id) VALUES (?,?,?,?,?,?,?)')
            .run('av_perdnota_' + Date.now(), '⚠️ Posible pérdida de nota', `Alumno: <strong>${alumnoTxt}</strong> — Materia: <strong>${materiaTxt}</strong><br>${detalle}`, 'info', 0, 'director', director.id);
        }
        const docSharp = db.prepare("SELECT telefono FROM docentes WHERE id='doc_sharp'").get();
        if (docSharp?.telefono) {
          const msg = `⚠️ Posible pérdida de nota detectada\nAlumno: ${alumnoTxt}\nMateria: ${materiaTxt}\n${detalle}`;
          sendWhatsApp(docSharp.telefono, msg).catch(()=>{});
        }
      } catch(e) { console.warn('[POSIBLE_PERDIDA_NOTA] Error al avisar:', e.message); }
    }
    if (req.user.rol === 'docente') avisarInactivoPorPuntaje(req.params.alumno_id, req.user.id).catch(() => {});
    res.json({ puntaje: nota.puntaje, nota: nota.nota, estado: nota.estado, tp_total: nota.tp_total, parcial_efectivo: nota.parcial_ef, final_efectivo: nota.final_ef });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── MORA: cantidad de meses de mensualidad (cuota) vencidos y no pagados ──────
// Cuota 1=marzo ... Cuota 10=diciembre, Cuota 11=enero, Cuota 12=febrero (año
// escolar paraguayo). La cuota de CADA mes vence el día 10 de ese mismo mes:
// hasta el 10 inclusive hay margen para pagarla, desde el 11 ya bloquea si sigue
// impaga. Ej.: la cuota de julio vence el 10 de julio — recién bloquea desde el
// 11 de julio si para esa fecha no se pagó.
const MES_A_CUOTA_NUM = { 3:1, 4:2, 5:3, 6:4, 7:5, 8:6, 9:7, 10:8, 11:9, 12:10, 1:11, 2:12 };
function cuotaLimiteVencida() {
  const hoy = pyNow();
  const cuotaMesActual = MES_A_CUOTA_NUM[hoy.getMonth() + 1] || 1;
  // Del 1 al 10 del mes: todavía no se exige la cuota de este mes (margen normal).
  // Del 11 en adelante: la cuota de este mes ya entra a la cuenta de vencidas.
  const limite = hoy.getDate() > 10 ? cuotaMesActual : cuotaMesActual - 1;
  return Math.max(0, limite);
}
function tieneBecaTotal(alumno_id) {
  const hoy = nowDate();
  return !!db.prepare(
    `SELECT 1 FROM becas WHERE alumno_id=? AND tipo='Beca Total' AND activa=1
       AND fecha_inicio<=? AND (fecha_fin IS NULL OR fecha_fin>=?) LIMIT 1`
  ).get(alumno_id, hoy, hoy);
}
function calcularMesesDeuda(alumno_id) {
  // Beca Total: exonerada de la mensualidad — nunca "debe" cuotas, aunque no las
  // pague. Sigue sujeta al arancel de examen (regla aparte, sin cambios).
  if (tieneBecaTotal(alumno_id)) return { meses_deuda: 0, cuotas_faltantes: [], becado_total: true };
  const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
  if (!periodo) return { meses_deuda: 0, cuotas_faltantes: [] };
  const cuotaLimite = cuotaLimiteVencida();
  // Solo exigir cuotas desde el mes de ingreso del alumno: un alumno que ingresó
  // en mayo no puede deber la cuota de marzo. Sin esto, cualquier alumno inscripto
  // después de marzo queda bloqueado aunque esté al día desde su primer mes.
  const al = db.prepare('SELECT fecha_ingreso FROM alumnos WHERE id=?').get(alumno_id);
  // Pedido del director (2026-10-12): Marzo y Abril (cuotas 1 y 2) ya no se exigen para ver las notas;
  // se exige desde Mayo (cuota 3) en adelante.
  const CUOTA_INICIO_EXIGIDA = 3;
  let cuotaInicio = CUOTA_INICIO_EXIGIDA;
  if (al?.fecha_ingreso) {
    const mesIngreso = new Date(al.fecha_ingreso + 'T00:00:00').getMonth() + 1;
    // Semestre 1 (mar–jul): desde CUOTA_INICIO_EXIGIDA. Semestre 2 (ago–dic): desde cuota 6.
    // No importa el mes exacto dentro del semestre — siempre desde el inicio del semestre.
    cuotaInicio = mesIngreso >= 8 ? 6 : CUOTA_INICIO_EXIGIDA;
  }
  const cuotasVencidas = Array.from({ length: cuotaLimite }, (_, i) => 'Cuota ' + (i + 1))
    .filter(c => parseInt(c.split(' ')[1]) >= cuotaInicio);
  const conceptosPagados = db.prepare(
    `SELECT concepto FROM pagos WHERE alumno_id=? AND periodo_id=? AND estado='Pagado'`
  ).all(alumno_id, periodo.id).map(p => p.concepto);
  const cuotas_faltantes = cuotasVencidas.filter(c => !conceptosPagados.includes(c));
  return { meses_deuda: cuotas_faltantes.length, cuotas_faltantes };
}
const UMBRAL_BLOQUEO_NOTAS = 1; // meses de mensualidad adeudados para ocultar puntajes al alumno
const MSG_MORA_NOTAS = 'Estimado/a alumno/a: para poder acceder a su proceso y a los puntajes de sus materias debe ponerse al día con sus cuotas mensuales. Diríjase a Dirección para regularizar su situación.';
const LIBERAR_NOTAS_HORAS = 48; // la liberación manual del director vence sola a las 48hs
function notasLiberadasHasta(alumno_id) {
  return db.prepare('SELECT notas_liberadas_hasta FROM alumnos WHERE id=?').get(alumno_id)?.notas_liberadas_hasta || null;
}
function notasLiberadas(alumno_id) {
  const hasta = notasLiberadasHasta(alumno_id);
  return !!hasta && new Date(hasta.replace(' ', 'T') + 'Z') > nowSys();
}

// ── VERIFICAR ESTADO DE MORA — para mostrar el aviso antes de cargar notas ────
app.get('/api/alumnos/:id/estado-mora', auth(), (req, res) => {
  if (req.user.rol === 'alumno' && req.user.alumnoId !== req.params.id) return res.status(403).json({ error: 'Sin acceso' });
  const { meses_deuda, cuotas_faltantes } = calcularMesesDeuda(req.params.id);
  const liberado = notasLiberadas(req.params.id);
  res.json({
    meses_deuda, cuotas_faltantes, liberado,
    liberado_hasta: liberado ? notasLiberadasHasta(req.params.id) : null,
    bloqueado: !liberado && meses_deuda >= UMBRAL_BLOQUEO_NOTAS,
    mensaje: MSG_MORA_NOTAS,
  });
});

// ── LIBERAR (por 48hs) / RE-BLOQUEAR manualmente el acceso a notas de UN alumno (solo director) ──
app.put('/api/alumnos/:id/liberar-notas', auth(ADM), (req, res) => {
  const al = db.prepare('SELECT id FROM alumnos WHERE id=?').get(req.params.id);
  if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
  const liberar = !!req.body.liberar;
  const hastaStr = liberar ? new Date(nowSys().getTime() + LIBERAR_NOTAS_HORAS * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) : null;
  db.prepare('UPDATE alumnos SET notas_liberadas_hasta=? WHERE id=?').run(hastaStr, req.params.id);
  audit(req.user.id, liberar ? 'LIBERAR_NOTAS' : 'BLOQUEAR_NOTAS', 'alumnos', req.params.id, { liberar, hasta: hastaStr });
  res.json({ ok: true, liberado: liberar, liberado_hasta: hastaStr });
});

app.get('/api/notas/alumno/:alumno_id', auth(), (req, res) => {
  // Si el propio alumno tiene mensualidades sin pagar (y el director no liberó el
  // acceso manualmente), NO se bloquea toda la pantalla — solo se oculta la nota
  // final/calificación de cada materia (TP y Parcial siguen visibles). Se resuelve
  // más abajo, junto con el ocultamiento ya existente por arancel de examen impago.
  const alumnoEnMoraMensualidad = req.user.rol === 'alumno' && !notasLiberadas(req.params.alumno_id)
    && calcularMesesDeuda(req.params.alumno_id).meses_deuda >= UMBRAL_BLOQUEO_NOTAS;
  const rows = db.prepare(`
    SELECT a.id as asignacion_id, m.nombre as materia_nombre, m.peso_tp, m.peso_parcial, m.peso_final,
      p.id as periodo_id, p.nombre as periodo_nombre, p.activo as periodo_activo, p.anio as periodo_anio, p.semestre as periodo_semestre, p.fecha_inicio as periodo_inicio,
      ca.nombre as carrera_nombre, cu.anio as curso_anio,
      n.tp1, n.tp2, n.tp3, n.tp4, n.tp5, n.tp_total, n.parcial, n.parcial_recuperatorio,
      n.final_ord, n.final_recuperatorio, n.complementario, n.extraordinario, n.ausente,
      n.puntaje_total, n.nota_final, n.estado, n.parcial_efectivo, n.final_efectivo, n.director_pts
    FROM alumnos al
    JOIN cursos cu ON al.curso_id = cu.id
    JOIN carreras ca ON cu.carrera_id = ca.id
    JOIN asignaciones a ON a.curso_id = al.curso_id
    JOIN materias m ON a.materia_id = m.id
    JOIN periodos p ON a.periodo_id = p.id
    LEFT JOIN notas n ON n.asignacion_id = a.id AND n.alumno_id = al.id
    WHERE al.id = ? ORDER BY m.nombre`).all(req.params.alumno_id);

  // Ocultar el puntaje del examen final si el alumno está en mora de cuotas y no pagó
  // el arancel de ESA materia específica (misma regla que /api/alumnos/habilitaciones-bulk:
  // cuotas 1-5 al día = habilitado para todo; en mora = requiere habilitación por asignación).
  const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
  let cuotasAlDia = true;
  if (periodo) {
    const cuotasRequeridas = ['Cuota 1', 'Cuota 2', 'Cuota 3', 'Cuota 4', 'Cuota 5'];
    const conceptos = db.prepare(`SELECT concepto FROM pagos WHERE alumno_id=? AND periodo_id=? AND estado='Pagado'`)
      .all(req.params.alumno_id, periodo.id).map(p => p.concepto);
    cuotasAlDia = cuotasRequeridas.every(c => conceptos.includes(c));
  }
  const FINAL_CAMPOS = ['final_ord', 'final_recuperatorio', 'complementario', 'extraordinario'];
  let habSet = null;
  if (!cuotasAlDia) {
    habSet = new Set(
      db.prepare(`SELECT asignacion_id, tipo_examen FROM habilitaciones_examen WHERE alumno_id=? AND habilitado=1`)
        .all(req.params.alumno_id).map(h => h.asignacion_id + '|' + h.tipo_examen)
    );
  }
  const out = rows.map(r => {
    let row = r;
    if (!cuotasAlDia) {
      const campoConValor = FINAL_CAMPOS.find(c => row[c] !== null && row[c] !== undefined);
      if (campoConValor && !habSet.has(row.asignacion_id + '|' + campoConValor)) {
        row = { ...row, final_ord: null, final_recuperatorio: null, complementario: null, extraordinario: null,
          puntaje_total: null, nota_final: null, estado: 'Pendiente de pago', pago_final_pendiente: true };
      }
    }
    // Mora de mensualidad (1+ meses): oculta la nota final igual, con mensaje propio,
    // salvo que ya esté oculta por el motivo de arriba (arancel de examen impago).
    if (alumnoEnMoraMensualidad && !row.pago_final_pendiente) {
      const campoConValor = FINAL_CAMPOS.find(c => row[c] !== null && row[c] !== undefined);
      if (campoConValor) {
        row = { ...row, final_ord: null, final_recuperatorio: null, complementario: null, extraordinario: null,
          puntaje_total: null, nota_final: null, estado: 'Pendiente de pago', mora_mensualidad_pendiente: true };
      }
    }
    // Recuperatorio de parcial: el docente ya puede cargarlo sin habilitación, pero el
    // alumno solo lo ve si pagó el arancel del recuperatorio (misma condición que antes
    // bloqueaba al docente, ahora se aplica del lado de la visualización).
    if (row.parcial_recuperatorio !== null && row.parcial_recuperatorio !== undefined) {
      const habRec = db.prepare(`SELECT 1 FROM habilitaciones_examen WHERE alumno_id=? AND asignacion_id=? AND habilitado=1 AND (habilitado_recuperatorio=1 OR tipo_examen='parcial_recuperatorio') LIMIT 1`).get(req.params.alumno_id, row.asignacion_id);
      if (!habRec) {
        row = { ...row, parcial_recuperatorio: null, parcial_efectivo: null, puntaje_total: null, nota_final: null, estado: 'Pendiente de pago', pago_recuperatorio_pendiente: true };
      }
    }
    return row;
  });
  res.json(out);
});

// Acta de calificaciones por asignación (para imprimir)
app.get('/api/notas/acta/:asig_id', auth(), (req, res) => {
  const asig = db.prepare(`
    SELECT a.*,m.nombre as materia_nombre,m.codigo as materia_codigo,m.peso_tp,m.peso_parcial,m.peso_final,
      ca.nombre as carrera_nombre,cu.anio as curso_anio,cu.division as curso_division,
      u.nombre as docente_nombre,u.apellido as docente_apellido,u2.titulo as docente_titulo,
      p.nombre as periodo_nombre,p.anio as periodo_anio
    FROM asignaciones a
    JOIN materias m ON a.materia_id=m.id
    JOIN cursos cu ON a.curso_id=cu.id
    JOIN carreras ca ON cu.carrera_id=ca.id
    JOIN docentes u2 ON a.docente_id=u2.id
    JOIN usuarios u ON u2.usuario_id=u.id
    JOIN periodos p ON a.periodo_id=p.id
    WHERE a.id=?`).get(req.params.asig_id);
  if (!asig) return res.status(404).json({ error: 'No encontrado' });
  const carrera_id_acta = asig.curso_id ? db.prepare('SELECT carrera_id FROM cursos WHERE id=?').get(asig.curso_id)?.carrera_id : null;
  const alumnos = db.prepare(`
    SELECT al.matricula,
      COALESCE(al.ci,u.ci) as ci,
      COALESCE(al.nombre,u.nombre) as nombre,
      COALESCE(al.apellido,u.apellido) as apellido,
      n.tp1,n.tp2,n.tp3,n.tp4,n.tp5,n.tp_total,
      n.parcial,n.parcial_recuperatorio,n.parcial_efectivo,
      n.final_ord,n.final_recuperatorio,n.complementario,n.final_efectivo,
      n.extraordinario,n.ausente,n.puntaje_total,n.nota_final,n.estado
    FROM alumnos al
    LEFT JOIN usuarios u ON al.usuario_id=u.id
    LEFT JOIN notas n ON n.alumno_id=al.id AND n.asignacion_id=?
    WHERE al.estado='Activo'
      AND (al.curso_id=? OR (? IS NOT NULL AND al.carrera_id=? AND al.curso_id IS NULL))
    ORDER BY COALESCE(al.apellido,u.apellido)`).all(req.params.asig_id, asig.curso_id, carrera_id_acta, carrera_id_acta);
  res.json({ asig, alumnos, inst: db.prepare('SELECT * FROM institucion WHERE id=1').get() });
});

// ── ACTAS DE EXAMEN ───────────────────────────────────────────────────────────
// Listar actas (director ve todas, docente ve las suyas)
app.get('/api/actas-examen', auth(['director','docente']), (req, res) => {
  try {
    const doc = req.user.rol === 'docente' ? db.prepare('SELECT id FROM docentes WHERE usuario_id=?').get(req.user.id) : null;
    let q = `SELECT ae.*,
      m.nombre as materia_nombre, ca.nombre as carrera_nombre,
      cu.anio as curso_anio, cu.division as curso_division,
      u.nombre as docente_nombre, u.apellido as docente_apellido,
      p.nombre as periodo_nombre
      FROM actas_examen ae
      JOIN asignaciones a ON ae.asignacion_id=a.id
      JOIN materias m ON a.materia_id=m.id
      JOIN cursos cu ON a.curso_id=cu.id
      JOIN carreras ca ON cu.carrera_id=ca.id
      JOIN docentes d ON ae.docente_id=d.id
      JOIN usuarios u ON d.usuario_id=u.id
      JOIN periodos p ON a.periodo_id=p.id`;
    const params = [];
    if (doc) { q += ' WHERE ae.docente_id=?'; params.push(doc.id); }
    q += ' ORDER BY ae.fecha_cierre DESC';
    res.json(db.prepare(q).all(...params));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Verificar si ya existe acta cerrada para (asignacion, tipo)
app.get('/api/actas-examen/check', auth(['director','docente']), (req, res) => {
  try {
    const { asignacion_id, tipo_examen } = req.query;
    const acta = db.prepare("SELECT id,estado FROM actas_examen WHERE asignacion_id=? AND tipo_examen=?").get(asignacion_id, tipo_examen);
    res.json({ acta: acta || null });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Crear y cerrar acta de examen
app.post('/api/actas-examen', auth(['director','docente']), (req, res) => {
  try {
    const { asignacion_id, tipo_examen, alumnos_faltantes, observacion } = req.body;
    if (!asignacion_id || !tipo_examen) return res.status(400).json({ error: 'Faltan datos' });
    const asig = db.prepare('SELECT periodo_id, docente_id FROM asignaciones WHERE id=?').get(asignacion_id);
    if (!asig) return res.status(404).json({ error: 'Asignación no encontrada' });
    // El acta siempre queda a nombre del docente titular de la asignación,
    // sea quien sea (docente o director) quien la cierre.
    const docId = asig.docente_id;
    // Verificar que no exista ya
    const existe = db.prepare("SELECT id FROM actas_examen WHERE asignacion_id=? AND tipo_examen=?").get(asignacion_id, tipo_examen);
    if (existe) return res.status(409).json({ error: 'Ya existe un acta cerrada para este examen. Solo el director puede desbloquearla.' });
    const id = 'acta_' + Date.now();
    db.prepare(`INSERT INTO actas_examen (id,asignacion_id,tipo_examen,docente_id,estado,alumnos_faltantes,observacion,periodo_id,fecha_cierre)
      VALUES (?,?,?,?,?,?,?,?,datetime('now'))`)
      .run(id, asignacion_id, tipo_examen, docId, 'cerrada',
        alumnos_faltantes ? JSON.stringify(alumnos_faltantes) : null, observacion || null, asig?.periodo_id || null);
    audit(req.user.id, 'CERRAR_ACTA', 'actas_examen', id, { asignacion_id, tipo_examen });
    res.json({ id, ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Director desbloquea acta
app.put('/api/actas-examen/:id/desbloquear', auth(ADM), (req, res) => {
  try {
    const { motivo } = req.body;
    if (!motivo) return res.status(400).json({ error: 'Se requiere motivo para desbloquear' });
    db.prepare("UPDATE actas_examen SET estado='desbloqueada', desbloqueada_por=?, motivo_desbloqueo=?, fecha_desbloqueo=datetime('now') WHERE id=?")
      .run(req.user.id, motivo, req.params.id);
    audit(req.user.id, 'DESBLOQUEAR_ACTA', 'actas_examen', req.params.id, { motivo });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Director bloquea/desbloquea parcial ordinario de una asignación
app.put('/api/asignaciones/:id/parcial-bloqueo', auth(ADM), (req, res) => {
  const { bloquear } = req.body; // true = bloquear, false = desbloquear
  const asig = db.prepare('SELECT id, parcial_bloqueado FROM asignaciones WHERE id=?').get(req.params.id);
  if (!asig) return res.status(404).json({ error: 'Asignación no encontrada' });
  const nuevoEstado = bloquear ? 1 : 0;
  db.prepare('UPDATE asignaciones SET parcial_bloqueado=? WHERE id=?').run(nuevoEstado, req.params.id);
  audit(req.user.id, nuevoEstado ? 'BLOQUEAR_PARCIAL' : 'DESBLOQUEAR_PARCIAL', 'asignaciones', req.params.id, {});
  res.json({ ok: true, parcial_bloqueado: nuevoEstado });
});

// ── ASISTENCIA ────────────────────────────────────────────────────────────────
app.get('/api/asistencia/asignacion/:asig_id', auth(), (req, res) => {
  res.json(db.prepare(`
    SELECT as2.*,COALESCE(al.nombre,u.nombre) as alumno_nombre,COALESCE(al.apellido,u.apellido) as alumno_apellido
    FROM asistencia as2 JOIN alumnos al ON as2.alumno_id=al.id LEFT JOIN usuarios u ON al.usuario_id=u.id
    WHERE as2.asignacion_id=? ORDER BY as2.fecha,COALESCE(al.apellido,u.apellido)`).all(req.params.asig_id));
});
// Modificar un registro individual de asistencia
app.put('/api/asistencia/:id', auth(['director','docente']), (req, res) => {
  const { estado, observacion } = req.body;
  db.prepare('UPDATE asistencia SET estado=?,observacion=? WHERE id=?').run(estado, observacion||null, req.params.id);
  res.json({ ok: true });
});
// Eliminar un registro individual de asistencia
app.delete('/api/asistencia/:id', auth(['director','docente']), (req, res) => {
  db.prepare('DELETE FROM asistencia WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});
// Consulta de asistencia por alumno — resumen consolidado
// Detalle de asistencia del alumno (lista de fechas)
// Detalle de asistencia del alumno (lista de fechas)
app.get('/api/asistencia/detalle-alumno/:alumno_id', auth(), (req, res) => {
  if (req.user.rol === 'alumno') {
    const al = db.prepare('SELECT id FROM alumnos WHERE usuario_id=?').get(req.user.id);
    if (!al || al.id !== req.params.alumno_id) return res.status(403).json({ error: 'Sin acceso' });
  }
  const rows = db.prepare(`
    SELECT a.fecha, a.estado, a.observacion,
      m.nombre as materia, ca.nombre as carrera, cu.anio
    FROM asistencia a
    JOIN asignaciones asig ON a.asignacion_id=asig.id
    JOIN materias m ON asig.materia_id=m.id
    JOIN cursos cu ON asig.curso_id=cu.id
    JOIN carreras ca ON cu.carrera_id=ca.id
    WHERE a.alumno_id=?
    ORDER BY a.fecha DESC, m.nombre`).all(req.params.alumno_id);
  res.json(rows);
});

app.get('/api/asistencia/resumen-alumno/:alumno_id', auth(), (req, res) => {
  const al = db.prepare('SELECT id,usuario_id,curso_id FROM alumnos WHERE id=?').get(req.params.alumno_id);
  if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
  if (req.user.rol === 'alumno' && al.usuario_id !== req.user.id) return res.status(403).json({ error: 'Sin acceso' });

  const mes = req.query.mes || null; // formato 'YYYY-MM'

  // Resumen por materia (filtrado por mes si se indica)
  const mesFilter = mes ? ' AND strftime(\'%Y-%m\', a.fecha) = ?' : '';
  const mesParam  = mes ? [req.params.alumno_id, mes] : [req.params.alumno_id];
  const registros = db.prepare(`
    SELECT a.estado, m.nombre as materia, COUNT(*) as total
    FROM asistencia a
    JOIN asignaciones asig ON a.asignacion_id=asig.id
    JOIN materias m ON asig.materia_id=m.id
    WHERE a.alumno_id=?${mesFilter}
    GROUP BY a.asignacion_id, a.estado
    ORDER BY m.nombre`).all(...mesParam);

  const todasMaterias = al.curso_id ? db.prepare(`
    SELECT DISTINCT m.nombre as materia
    FROM asignaciones asig JOIN materias m ON asig.materia_id=m.id
    WHERE asig.curso_id=? ORDER BY m.nombre`).all(al.curso_id) : [];

  const porMateria = {};
  todasMaterias.forEach(m => { porMateria[m.materia] = { materia: m.materia, P: 0, A: 0, T: 0, J: 0 }; });
  registros.forEach(r => {
    if (!porMateria[r.materia]) porMateria[r.materia] = { materia: r.materia, P: 0, A: 0, T: 0, J: 0 };
    porMateria[r.materia][r.estado] = (porMateria[r.materia][r.estado] || 0) + r.total;
  });
  const resumen = Object.values(porMateria).map(m => ({
    ...m, total: m.P+m.A+m.T+m.J,
    pct: m.P+m.A+m.T+m.J > 0 ? Math.round(m.P/(m.P+m.A+m.T+m.J)*100) : 0
  }));

  // Meses disponibles (para mostrar tabs)
  const meses = db.prepare(`
    SELECT strftime('%Y-%m', a.fecha) as mes, COUNT(*) as clases,
      SUM(CASE WHEN a.estado='P' THEN 1 ELSE 0 END) as presentes,
      SUM(CASE WHEN a.estado='A' THEN 1 ELSE 0 END) as ausentes,
      SUM(CASE WHEN a.estado='J' THEN 1 ELSE 0 END) as justificados
    FROM asistencia a
    WHERE a.alumno_id=?
    GROUP BY mes ORDER BY mes DESC`).all(req.params.alumno_id)
    .map(m => ({ ...m, pct: m.clases > 0 ? Math.round(m.presentes/m.clases*100) : 0 }));

  res.json({ resumen, meses });
});
app.post('/api/asistencia/bulk', auth(['director','docente']), (req, res) => {
  const { asignacion_id, fecha, registros } = req.body;
  if (!asignacion_id || !fecha || !registros?.length) return res.status(400).json({ error: 'Datos incompletos' });

  // Verificar feriado
  const feriado = db.prepare("SELECT id FROM feriados WHERE fecha=? AND activo=1").get(fecha);
  if (feriado) return res.status(400).json({ error: 'No se puede registrar asistencia en un día feriado' });

  // Verificar que el docente solo registre en sus propias materias (o sea director)
  const asig = db.prepare('SELECT * FROM asignaciones WHERE id=?').get(asignacion_id);
  if (!asig) return res.status(404).json({ error: 'Asignación no encontrada' });

  if (req.user.rol === 'docente') {
    const doc = db.prepare('SELECT id FROM docentes WHERE usuario_id=?').get(req.user.id);
    if (!doc || doc.id !== asig.docente_id) {
      return res.status(403).json({ error: 'Solo podés registrar asistencia en tus propias materias. Usá la función de Reemplazo si estás supliendo a un colega.' });
    }
  }

  db.transaction(() => {
    registros.forEach(r => {
      db.prepare('INSERT OR REPLACE INTO asistencia (id,alumno_id,asignacion_id,fecha,estado,observacion) VALUES (?,?,?,?,?,?)')
        .run('as_'+Date.now()+'_'+Math.random().toString(36).slice(2,4), r.alumno_id, asignacion_id, fecha, r.estado, r.observacion||null);
    });

    // ── GENERAR HONORARIO AUTOMÁTICAMENTE ────────────────────────────────────
    // Solo se genera si hay al menos 1 alumno presente
    const hayPresentes = registros.some(r => r.estado === 'P');
    if (hayPresentes && asig.docente_id) {
      const turno = asig.turno || 1;
      const horId = 'hon_'+Date.now()+'_'+Math.random().toString(36).slice(2,5);
      // Evitar duplicado para el mismo docente/asignación/fecha
      const existe = db.prepare("SELECT id FROM honorarios WHERE docente_id=? AND asignacion_id=? AND fecha=? AND tipo='clase'").get(asig.docente_id, asignacion_id, fecha);
      if (!existe) {
        db.prepare('INSERT INTO honorarios (id,docente_id,asignacion_id,fecha,turno,monto,estado,tipo) VALUES (?,?,?,?,?,?,?,?)')
          .run(horId, asig.docente_id, asignacion_id, fecha, turno, 80000, 'generado', 'clase');
      }
    }
  })();
  // Obtener info de la asignación para auditoría detallada
  try {
    const asigInfo = db.prepare(`
      SELECT m.nombre as materia, ca.nombre as carrera, cu.anio, cu.division,
             u.nombre as doc_nombre, u.apellido as doc_apellido
      FROM asignaciones a
      JOIN materias m ON a.materia_id=m.id
      JOIN cursos cu ON a.curso_id=cu.id
      JOIN carreras ca ON cu.carrera_id=ca.id
      JOIN docentes d ON a.docente_id=d.id
      JOIN usuarios u ON d.usuario_id=u.id
      WHERE a.id=?`).get(asignacion_id);
    const presentes = registros.filter(r=>r.estado==='P').length;
    const ausentes  = registros.filter(r=>r.estado==='A').length;
    audit(req.user.id, 'UPDATE_ASISTENCIA', 'asistencia', asignacion_id, {
      fecha, total: registros.length, presentes, ausentes,
      materia: asigInfo?.materia,
      carrera: asigInfo?.carrera,
      anio: asigInfo?.anio ? asigInfo.anio+'° año' : null,
      seccion: asigInfo?.division && asigInfo.division!=='U' ? 'Sección '+asigInfo.division : 'Única',
      docente: asigInfo ? `${asigInfo.doc_nombre} ${asigInfo.doc_apellido}` : null
    });
  } catch { audit(req.user.id, 'UPDATE_ASISTENCIA', 'asistencia', asignacion_id, { fecha, total: registros.length }); }
  res.json({ ok: true });
});
app.get('/api/honorarios', auth(ADM), (req, res) => {
  const { docente_id, mes, anio, estado } = req.query;
  const sede = req.user.sede || 'pjc';
  let where = 'WHERE d.sede_id=?'; const params = [sede];
  if (docente_id)    { where += ' AND h.docente_id=?';  params.push(docente_id); }
  if (estado) { where += ' AND h.estado=?';       params.push(estado); }
  if (anio && mes) {
    const desde = `${anio}-${String(mes).padStart(2,'0')}-01`;
    const hasta = `${anio}-${String(mes).padStart(2,'0')}-${new Date(parseInt(anio),parseInt(mes),0).getDate()}`;
    where += ' AND h.fecha>=? AND h.fecha<=?'; params.push(desde, hasta);
  } else if (anio) {
    where += ' AND strftime("%Y",h.fecha)=?'; params.push(String(anio));
  }
  res.json(db.prepare(`
    SELECT h.*,
      u.nombre as docente_nombre, u.apellido as docente_apellido,
      m.nombre as materia_nombre, ca.nombre as carrera_nombre,
      cu.anio as curso_anio, cu.division as curso_division,
      a.turno as asig_turno, a.hora_inicio, a.hora_fin
    FROM honorarios h
    JOIN docentes d ON h.docente_id=d.id
    JOIN usuarios u ON d.usuario_id=u.id
    LEFT JOIN asignaciones a ON h.asignacion_id=a.id
    LEFT JOIN materias m ON a.materia_id=m.id
    LEFT JOIN cursos cu ON a.curso_id=cu.id
    LEFT JOIN carreras ca ON cu.carrera_id=ca.id
    ${where} ORDER BY h.fecha DESC, h.turno`).all(...params));
});

app.put('/api/honorarios/:id', auth(ADM), (req, res) => {
  const { estado, observacion } = req.body;
  db.prepare('UPDATE honorarios SET estado=?,observacion=? WHERE id=?').run(estado, observacion||null, req.params.id);
  res.json({ ok: true });
});

// ── REEMPLAZOS ────────────────────────────────────────────────────────────────
app.get('/api/reemplazos', auth(['director','docente']), (req, res) => {
  const { estado } = req.query;
  let dId = null;
  if (req.user.rol === 'docente') {
    const doc = db.prepare('SELECT id FROM docentes WHERE usuario_id=?').get(req.user.id);
    dId = doc?.id;
  }
  let where = 'WHERE 1=1'; const params = [];
  if (dId) { where += ' AND (r.docente_titular_id=? OR r.docente_reemplazante_id=?)'; params.push(dId,dId); }
  if (estado) { where += ' AND r.estado=?'; params.push(estado); }
  res.json(db.prepare(`
    SELECT r.*,
      ut.nombre as titular_nombre, ut.apellido as titular_apellido,
      ur.nombre as reemplazante_nombre, ur.apellido as reemplazante_apellido,
      m.nombre as materia_nombre, ca.nombre as carrera_nombre,
      cu.anio as curso_anio, a.turno as asig_turno,
      ub.nombre as registrado_nombre, ub.apellido as registrado_apellido
    FROM reemplazos r
    JOIN docentes dt ON r.docente_titular_id=dt.id JOIN usuarios ut ON dt.usuario_id=ut.id
    JOIN docentes dr ON r.docente_reemplazante_id=dr.id JOIN usuarios ur ON dr.usuario_id=ur.id
    JOIN asignaciones a ON r.asignacion_id=a.id
    JOIN materias m ON a.materia_id=m.id
    JOIN cursos cu ON a.curso_id=cu.id
    JOIN carreras ca ON cu.carrera_id=ca.id
    JOIN usuarios ub ON r.registrado_por=ub.id
    ${where} ORDER BY r.fecha DESC`).all(...params));
});

app.post('/api/reemplazos', auth(['director','docente']), (req, res) => {
  const { asignacion_id, docente_reemplazante_id, fecha, motivo } = req.body;
  if (!asignacion_id || !docente_reemplazante_id || !fecha) return res.status(400).json({ error: 'Datos incompletos' });
  const asig = db.prepare('SELECT * FROM asignaciones WHERE id=?').get(asignacion_id);
  if (!asig) return res.status(404).json({ error: 'Asignación no encontrada' });
  // Verificar que quien registra es el director o el titular
  if (req.user.rol === 'docente') {
    const doc = db.prepare('SELECT id FROM docentes WHERE usuario_id=?').get(req.user.id);
    if (!doc || doc.id !== asig.docente_id) return res.status(403).json({ error: 'La materia seleccionada no coincide con la carrera o no está asignada a este docente' });
  }
  // El reemplazante no puede ser el mismo titular
  if (docente_reemplazante_id === asig.docente_id) return res.status(400).json({ error: 'El reemplazante no puede ser el mismo docente titular' });
  const id = 'rep_'+Date.now();
  db.prepare('INSERT INTO reemplazos (id,asignacion_id,docente_titular_id,docente_reemplazante_id,fecha,turno,motivo,estado,registrado_por) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, asignacion_id, asig.docente_id, docente_reemplazante_id, fecha, asig.turno||1, motivo||null, 'pendiente', req.user.id);
  // Notificar mediante aviso automático
  try {
    const docReemplazante = db.prepare('SELECT u.nombre,u.apellido FROM docentes d JOIN usuarios u ON d.usuario_id=u.id WHERE d.id=?').get(docente_reemplazante_id);
    const mat = db.prepare('SELECT m.nombre FROM materias m JOIN asignaciones a ON a.materia_id=m.id WHERE a.id=?').get(asignacion_id);
    db.prepare("INSERT INTO avisos (id,titulo,contenido,tipo,fijado,destinatario,usuario_id) VALUES (?,?,?,?,?,?,?)").run(
      'av_rep_'+Date.now(),
      '🔄 Reemplazo pendiente de aprobación',
      `Se registró un reemplazo para la fecha ${fecha}. Reemplazante: ${docReemplazante?.nombre||''} ${docReemplazante?.apellido||''}. Materia: ${mat?.nombre||''}. Pendiente de aprobación del Director.`,
      'urgente', 1, 'docentes', req.user.id
    );
  } catch {}
  res.json({ id, estado: 'pendiente' });
});

app.put('/api/reemplazos/:id/aprobar', auth(ADM), (req, res) => {
  const rep = db.prepare('SELECT * FROM reemplazos WHERE id=?').get(req.params.id);
  if (!rep) return res.status(404).json({ error: 'Reemplazo no encontrado' });
  const { accion } = req.body; // 'aprobar' o 'rechazar'
  if (accion === 'aprobar') {
    db.transaction(() => {
      db.prepare("UPDATE reemplazos SET estado='aprobado',aprobado_por=?,fecha_aprobacion=date('now') WHERE id=?").run(req.user.id, rep.id);
      // Generar honorario para el reemplazante
      const horId = 'hon_rep_'+Date.now();
      db.prepare('INSERT OR IGNORE INTO honorarios (id,docente_id,asignacion_id,fecha,turno,monto,estado,tipo,reemplazo_id) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(horId, rep.docente_reemplazante_id, rep.asignacion_id, rep.fecha, rep.turno, 80000, 'generado', 'reemplazo', rep.id);
      // Anular honorario del titular si existía
      db.prepare("UPDATE honorarios SET estado='anulado',observacion='Reemplazado' WHERE docente_id=? AND asignacion_id=? AND fecha=? AND tipo='clase'")
        .run(rep.docente_titular_id, rep.asignacion_id, rep.fecha);
      // Aviso de aprobación al reemplazante
      try {
        const docRep = db.prepare('SELECT u.nombre,u.apellido,d.usuario_id FROM docentes d JOIN usuarios u ON d.usuario_id=u.id WHERE d.id=?').get(rep.docente_reemplazante_id);
        db.prepare("INSERT INTO avisos (id,titulo,contenido,tipo,fijado,destinatario,usuario_id) VALUES (?,?,?,?,?,?,?)").run(
          'av_aprep_'+Date.now(),'✅ Reemplazo aprobado',
          `Tu reemplazo del ${rep.fecha} fue aprobado por el Director. Se acreditaron Gs. 80.000 en tu perfil de honorarios.`,
          'info',0,'docentes',req.user.id);
      } catch {}
    })();
  } else {
    db.prepare("UPDATE reemplazos SET estado='rechazado',aprobado_por=?,fecha_aprobacion=date('now') WHERE id=?").run(req.user.id, rep.id);
  }
  res.json({ ok: true });
});

// ── FERIADOS ──────────────────────────────────────────────────────────────────
app.get('/api/feriados', auth(), (req, res) => {
  res.json(db.prepare("SELECT * FROM feriados WHERE activo=1 ORDER BY fecha").all());
});
app.post('/api/feriados', auth(ADM), (req, res) => {
  const { fecha, nombre, tipo } = req.body;
  if (!fecha || !nombre) return res.status(400).json({ error: 'Fecha y nombre requeridos' });
  const id = 'fer_'+Date.now();
  db.prepare('INSERT OR IGNORE INTO feriados (id,fecha,nombre,tipo) VALUES (?,?,?,?)').run(id, fecha, nombre, tipo||'institucional');
  // Detectar exámenes programados en esa fecha
  const examenes_conflicto = db.prepare(`
    SELECT e.id, e.tipo, e.fecha, e.hora, e.aula,
      m.nombre as materia, ca.nombre as carrera, cu.anio as anio_curso,
      u.nombre as docente_nombre, u.apellido as docente_apellido
    FROM examenes e
    JOIN asignaciones a ON e.asignacion_id=a.id
    JOIN materias m ON a.materia_id=m.id
    JOIN cursos cu ON a.curso_id=cu.id
    JOIN carreras ca ON cu.carrera_id=ca.id
    JOIN docentes d ON a.docente_id=d.id
    JOIN usuarios u ON d.usuario_id=u.id
    WHERE e.fecha=?
    ORDER BY e.hora
  `).all(fecha);
  res.json({ id, examenes_conflicto });
});
app.post('/api/feriados/:id/reprogramar-examenes', auth(ADM), (req, res) => {
  const cambios = req.body; // [{examen_id, nueva_fecha}]
  if (!Array.isArray(cambios) || !cambios.length) return res.status(400).json({ error: 'Se requiere array [{examen_id, nueva_fecha}]' });
  const stmt = db.prepare('UPDATE examenes SET fecha=? WHERE id=?');
  const tx = db.transaction(() => {
    cambios.forEach(c => {
      if (c.examen_id && c.nueva_fecha) {
        stmt.run(c.nueva_fecha, c.examen_id);
        audit(req.user.id, 'REPROGRAMAR_EXAMEN', 'examenes', c.examen_id, { nueva_fecha: c.nueva_fecha, motivo: 'feriado_'+req.params.id });
      }
    });
  });
  tx();
  res.json({ ok: true, actualizados: cambios.length });
});
app.delete('/api/feriados/:id', auth(ADM), (req, res) => {
  db.prepare('UPDATE feriados SET activo=0 WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// ── RESUMEN HONORARIOS POR DOCENTE/MES ────────────────────────────────────────
// Anular asistencia de una fecha completa
app.delete('/api/asistencia/anular', auth(ADM), (req, res) => {
  const { asignacion_id, fecha } = req.body;
  if (!asignacion_id || !fecha) return res.status(400).json({ error: 'asignacion_id y fecha requeridos' });
  if (req.user.rol === 'docente') {
    const asig = db.prepare('SELECT a.id FROM asignaciones a JOIN docentes d ON a.docente_id=d.id WHERE a.id=? AND d.usuario_id=?').get(asignacion_id, req.user.id);
    if (!asig) return res.status(403).json({ error: 'Solo podés anular asistencia de tus materias' });
  }
  const del = db.prepare('DELETE FROM asistencia WHERE asignacion_id=? AND fecha=?').run(asignacion_id, fecha);
  db.prepare("UPDATE honorarios SET estado='anulado' WHERE asignacion_id=? AND fecha=? AND tipo='clase'").run(asignacion_id, fecha);
  audit(req.user.id, 'ANULAR_ASISTENCIA', 'asistencia', asignacion_id, { fecha, eliminados: del.changes });
  res.json({ ok: true, eliminados: del.changes });
});

app.get('/api/honorarios/resumen', auth(ADM), (req, res) => {
  const { docente_id, mes, anio } = req.query;
  if (!docente_id || !mes || !anio) return res.status(400).json({ error: 'docente_id, mes y anio requeridos' });
  const desde = `${anio}-${String(mes).padStart(2,'0')}-01`;
  const hasta = `${anio}-${String(mes).padStart(2,'0')}-${new Date(parseInt(anio),parseInt(mes),0).getDate()}`;

  // Feriados del mes
  const feriadosRows = db.prepare("SELECT fecha, nombre FROM feriados WHERE fecha>=? AND fecha<=? AND activo=1").all(desde, hasta);
  const feriados = new Set(feriadosRows.map(f=>f.fecha));
  const feriadoMap = {};
  feriadosRows.forEach(f => feriadoMap[f.fecha] = f.nombre);

  // Días donde el docente fue reemplazado (titular ausente → no cobra)
  const diasReemplazado = new Set(db.prepare(`
    SELECT DISTINCT r.fecha FROM reemplazos r
    WHERE r.docente_titular_id=? AND r.fecha>=? AND r.fecha<=? AND r.estado='aprobado'
  `).all(docente_id, desde, hasta).map(r=>r.fecha));

  // Días hábiles del mes (L-V, sin feriados)
  const diasHabiles = [];
  const cur = new Date(desde+'T12:00:00');
  const finDate = new Date(hasta+'T12:00:00');
  while (cur <= finDate) {
    const d = cur.getDay();
    if (d >= 1 && d <= 5 && !feriados.has(cur.toISOString().split('T')[0])) diasHabiles.push(cur.toISOString().split('T')[0]);
    cur.setDate(cur.getDate()+1);
  }

  // Honorarios generados (clases + reemplazos realizados), excluyendo anulados
  const hons = db.prepare(`
    SELECT h.*, m.nombre as materia_nombre, ca.nombre as carrera_nombre, cu.anio as curso_anio,
      COALESCE(a.turno, h.turno) as turno, a.hora_inicio, a.hora_fin
    FROM honorarios h
    LEFT JOIN asignaciones a ON h.asignacion_id=a.id
    LEFT JOIN materias m ON a.materia_id=m.id
    LEFT JOIN cursos cu ON a.curso_id=cu.id
    LEFT JOIN carreras ca ON cu.carrera_id=ca.id
    WHERE h.docente_id=? AND h.fecha>=? AND h.fecha<=? AND h.estado!='anulado'
    ORDER BY h.fecha, h.turno`).all(docente_id, desde, hasta);

  // Asignaciones del docente
  const asigs = db.prepare(`
    SELECT a.*, m.nombre as materia, m.dia, ca.nombre as carrera, cu.anio as anio_curso
    FROM asignaciones a
    JOIN materias m ON a.materia_id=m.id
    JOIN cursos cu ON a.curso_id=cu.id
    JOIN carreras ca ON cu.carrera_id=ca.id
    WHERE a.docente_id=?`).all(docente_id);

  // Reemplazos que involucran al docente ese mes
  const reemplazos = db.prepare(`
    SELECT r.*, m.nombre as materia, ca.nombre as carrera, cu.anio as anio_curso,
      ut.nombre as titular_nombre, ut.apellido as titular_apellido,
      ur.nombre as rep_nombre, ur.apellido as rep_apellido
    FROM reemplazos r
    JOIN asignaciones a ON r.asignacion_id=a.id
    JOIN materias m ON a.materia_id=m.id
    JOIN cursos cu ON a.curso_id=cu.id
    JOIN carreras ca ON cu.carrera_id=ca.id
    JOIN docentes dt ON r.docente_titular_id=dt.id JOIN usuarios ut ON dt.usuario_id=ut.id
    JOIN docentes dr ON r.docente_reemplazante_id=dr.id JOIN usuarios ur ON dr.usuario_id=ur.id
    WHERE (r.docente_titular_id=? OR r.docente_reemplazante_id=?) AND r.fecha>=? AND r.fecha<=? AND r.estado='aprobado'
  `).all(docente_id, docente_id, desde, hasta);

  const docInfo = db.prepare('SELECT u.nombre,u.apellido,d.titulo FROM docentes d JOIN usuarios u ON d.usuario_id=u.id WHERE d.id=?').get(docente_id);
  const totalGanado = hons.reduce((s,h)=>s+h.monto, 0);

  // Calcular clases esperadas del mes (días hábiles × asignaciones activas, excluyendo feriados y reemplazos)
  const diasNum = {Lunes:1,Martes:2,'Miércoles':3,Jueves:4,Viernes:5};
  let clasesEsperadas = 0;
  let clasesReemplazadas = 0;
  let clasesFeriado = 0;
  asigs.forEach(a => {
    const numDia = diasNum[a.dia] || 0;
    if (!numDia) return;
    diasHabiles.forEach(fecha => {
      const f = new Date(fecha+'T12:00:00');
      if (f.getDay() === numDia) {
        clasesEsperadas++;
        if (diasReemplazado.has(fecha)) clasesReemplazadas++;
      }
    });
    // Contar feriados en días de clase
    feriados.forEach(fFecha => {
      const fF = new Date(fFecha+'T12:00:00');
      if (fF.getDay() === numDia) clasesFeriado++;
    });
  });

  res.json({
    docente: docInfo, diasHabiles, honorarios: hons, asignaciones: asigs,
    reemplazos, totalGanado, desde, hasta, mes, anio, feriadoMap,
    resumen: { clasesEsperadas, clasesReemplazadas, clasesFeriado, clasesEfectivas: clasesEsperadas - clasesReemplazadas }
  });
});

// ── EXÁMENES ──────────────────────────────────────────────────────────────────
// Fechas con exámenes suspendidos (configuracion.fechas_examen_suspendidas, CSV). Docentes y alumnos no ven los
// exámenes de esas fechas; Dirección sí, para poder reprogramarlos. No se borra nada.
function fechasExamenSuspendidas() {
  return (db.prepare("SELECT valor FROM configuracion WHERE clave='fechas_examen_suspendidas'").get()?.valor || '')
    .split(',').map(s => s.trim()).filter(Boolean);
}
function filtroExamenesSuspendidos(req, where, params) {
  if (req.user.rol !== 'docente' && req.user.rol !== 'alumno') return where;
  const susp = fechasExamenSuspendidas();
  if (!susp.length) return where;
  params.push(...susp);
  return where + ` AND e.fecha NOT IN (${susp.map(() => '?').join(',')})`;
}
app.get('/api/examenes', auth(), (req, res) => {
  const { periodo_id, carrera_id, tipo, desde, hasta } = req.query;
  const sede = req.user.sede || 'pjc';
  let where = 'WHERE ca.sede_id=?'; const params = [sede];
  if (periodo_id) { where += ' AND e.periodo_id=?'; params.push(periodo_id); }
  if (carrera_id) { where += ' AND ca.id=?'; params.push(carrera_id); }
  if (tipo) { where += ' AND e.tipo=?'; params.push(tipo); }
  if (desde) { where += ' AND e.fecha>=?'; params.push(desde); }
  if (hasta) { where += ' AND e.fecha<=?'; params.push(hasta); }
  if (req.user.rol === 'docente') {
    const doc = db.prepare('SELECT id FROM docentes WHERE usuario_id=?').get(req.user.id);
    if (doc) { where += ' AND a.docente_id=?'; params.push(doc.id); }
    // El docente SÍ ve los Parciales Recuperatorios (tipo 'Recuperatorio'); los finales recuperatorios siguen ocultos para él.
    where += " AND e.tipo NOT IN ('final_recuperatorio','Final Recuperatorio')";
  }
  if (req.user.rol === 'alumno') {
    const al = db.prepare('SELECT carrera_id, curso_id FROM alumnos WHERE usuario_id=?').get(req.user.id);
    // Sin carrera o sin curso asignado NO se filtra "por nada": antes veía los exámenes de TODAS las carreras
    if (!al?.carrera_id || !al?.curso_id) return res.json([]);
    where += ' AND ca.id=? AND cu.id=?'; params.push(al.carrera_id, al.curso_id);
    // Solo el semestre en curso (no los exámenes del semestre anterior)
    const pvAl = periodoVigenteId();
    if (pvAl) { where += ' AND e.periodo_id=?'; params.push(pvAl); }
  }
  where = filtroExamenesSuspendidos(req, where, params);
  try {
    res.json(db.prepare(`
      SELECT e.id, e.asignacion_id, e.tipo, e.fecha, e.hora, e.aula, e.periodo_id, e.acta_nro,
        e.observacion, e.puntos_max, e.archivo_nombre, e.archivo_tipo,
        (e.archivo_data IS NOT NULL) as tiene_archivo,
        m.nombre as materia_nombre, m.codigo as materia_codigo,
        ca.id as carrera_id, ca.nombre as carrera_nombre,
        cu.id as curso_id, cu.anio as curso_anio, cu.division as curso_division,
        d.id as docente_id,
        u.nombre as docente_nombre, u.apellido as docente_apellido,
        p.nombre as periodo_nombre,
        a.id as asignacion_id, a.turno as asig_turno,
        COALESCE(nc.cnt, 0)  as notas_cargadas,
        COALESCE(ac.cnt, 0)  as total_alumnos
      FROM examenes e
      LEFT JOIN asignaciones a  ON e.asignacion_id=a.id
      LEFT JOIN materias m      ON a.materia_id=m.id
      LEFT JOIN cursos cu       ON a.curso_id=cu.id
      LEFT JOIN carreras ca     ON cu.carrera_id=ca.id
      LEFT JOIN docentes d      ON a.docente_id=d.id
      LEFT JOIN usuarios u      ON d.usuario_id=u.id
      LEFT JOIN periodos p      ON e.periodo_id=p.id
      LEFT JOIN (SELECT asignacion_id, COUNT(*) as cnt FROM notas GROUP BY asignacion_id) nc
             ON nc.asignacion_id=a.id
      LEFT JOIN (SELECT curso_id, COUNT(*) as cnt FROM alumnos WHERE estado='Activo' GROUP BY curso_id) ac
             ON ac.curso_id=cu.id
      ${where} ORDER BY e.fecha ASC, e.hora, ca.nombre`).all(...params));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── EXÁMENES PENDIENTES DE CARGA DE PUNTAJES ──────────────────────────────────
// Mapeo tipo de examen → columna en tabla notas
const EXAMEN_NOTA_COL = {
  'Parcial':             'parcial',
  'Recuperatorio':       'parcial_recuperatorio',
  'Final':               'final_ord',      // legado
  'Final Recuperatorio': 'final_recuperatorio', // legado
  'Complementario':      'complementario', // legado
  'Extraordinario':      'extraordinario', // legado
  'final_ord':           'final_ord',
  'final_recuperatorio': 'final_recuperatorio',
  'complementario':      'complementario',
  'extraordinario':      'extraordinario',
};

app.get('/api/examenes/pendientes-notas', auth(['director','docente']), (req, res) => {
  const hoy = new Date().toISOString().split('T')[0];
  const sede = req.user.sede || 'pjc';
  const fechaLimite = new Date();
  fechaLimite.setDate(fechaLimite.getDate() - 8);
  const flStr = fechaLimite.toISOString().split('T')[0];

  let docente_id = null;
  if (req.user.rol === 'docente') {
    const doc = db.prepare('SELECT id FROM docentes WHERE usuario_id=?').get(req.user.id);
    docente_id = doc?.id;
    if (!docente_id) return res.json([]);
  }

  let sql = `
    SELECT e.id, e.tipo, e.fecha, e.asignacion_id, e.hora,
      m.nombre as materia_nombre, m.id as materia_id,
      ca.nombre as carrera_nombre, ca.id as carrera_id,
      cu.anio as curso_anio, cu.division as curso_division, cu.id as curso_id,
      u.nombre as docente_nombre, u.apellido as docente_apellido,
      d.id as docente_id, d.titulo as docente_titulo
    FROM examenes e
    JOIN asignaciones a ON e.asignacion_id=a.id
    JOIN materias m ON a.materia_id=m.id
    JOIN cursos cu ON a.curso_id=cu.id
    JOIN carreras ca ON cu.carrera_id=ca.id
    JOIN docentes d ON a.docente_id=d.id
    JOIN usuarios u ON d.usuario_id=u.id
    WHERE e.fecha <= ? AND ca.sede_id=?`;
  const params = [flStr, sede];
  if (docente_id) { sql += ' AND a.docente_id=?'; params.push(docente_id); }
  // Exámenes de fechas suspendidas no se rindieron: no cuentan como "puntajes sin cargar"
  const suspPend = fechasExamenSuspendidas();
  if (suspPend.length) { sql += ` AND e.fecha NOT IN (${suspPend.map(() => '?').join(',')})`; params.push(...suspPend); }
  sql += ' ORDER BY ca.nombre, cu.anio, m.nombre, e.fecha';

  const exams = db.prepare(sql).all(...params);
  const pendientes = [];

  for (const ex of exams) {
    const col = EXAMEN_NOTA_COL[ex.tipo];
    if (!col) continue;
    const total = db.prepare(`SELECT COUNT(*) as n FROM alumnos WHERE curso_id=? AND estado='Activo'`).get(ex.curso_id)?.n || 0;
    // Pendiente solo si no se cargó ninguna nota (cargados === 0)
    const cargados = db.prepare(`SELECT COUNT(*) as n FROM notas n2 WHERE n2.asignacion_id=? AND n2.${col} IS NOT NULL`).get(ex.asignacion_id)?.n || 0;
    if (cargados === 0) {
      const dias = Math.floor((new Date(hoy) - new Date(ex.fecha)) / (1000*60*60*24));
      pendientes.push({ ...ex, col_nota: col, total_alumnos: total, cargados: 0, dias_vencido: dias });
    }
  }
  res.json(pendientes);
});

app.post('/api/examenes', auth(ADM), (req, res) => {
  const { asignacion_id, asignaciones_unif, tipo, fecha, hora, aula, periodo_id, observacion, puntos_max } = req.body;
  if (!asignacion_id) return res.status(400).json({ error: 'Asignación requerida' });
  if (!fecha) return res.status(400).json({ error: 'Fecha requerida' });

  // Verificar duplicado: mismo tipo ya programado para esta asignación (independientemente de fecha)
  const yaExiste = db.prepare('SELECT id, fecha FROM examenes WHERE asignacion_id=? AND tipo=?').get(asignacion_id, tipo);
  if (yaExiste) return res.status(409).json({ error: `Ya existe un examen de tipo "${tipo}" programado para esta materia (fecha: ${yaExiste.fecha}). No se puede volver a programar.`, duplicado: true, examen_id: yaExiste.id });

  // Verificar conflicto de docente (mismo docente, misma fecha, mismo turno, distinta materia)
  const asig = db.prepare('SELECT a.docente_id, a.turno FROM asignaciones a WHERE a.id=?').get(asignacion_id);
  const conflictoDocente = asig ? db.prepare(`
    SELECT e.id, m.nombre as materia FROM examenes e
    JOIN asignaciones a2 ON e.asignacion_id=a2.id
    JOIN materias m ON a2.materia_id=m.id
    WHERE a2.docente_id=? AND e.fecha=? AND a2.turno=? AND e.asignacion_id!=?`
  ).get(asig.docente_id, fecha, asig.turno, asignacion_id) : null;

  try {
    const id = 'ex_' + Date.now();
    const ptsDefault = tipo==='Parcial'||tipo==='Recuperatorio' ? 20 : tipo==='Extraordinario'||tipo==='extraordinario' ? 100 : 50;
    db.prepare('INSERT INTO examenes (id,asignacion_id,tipo,fecha,hora,aula,periodo_id,observacion,puntos_max) VALUES (?,?,?,?,?,?,?,?,?)').run(id, asignacion_id, tipo, fecha, hora||null, aula||null, periodo_id||null, observacion||null, puntos_max||ptsDefault);

    // Procesar unificaciones: crear el mismo examen para otras asignaciones
    const unif_creados = [];
    if (Array.isArray(asignaciones_unif) && asignaciones_unif.length > 0) {
      asignaciones_unif.forEach((asig2_id, idx) => {
        if (typeof asig2_id !== 'string' || asig2_id === asignacion_id) return;
        // Verificar si ya tiene un examen del mismo tipo (sin importar fecha)
        const yaEx2 = db.prepare('SELECT id FROM examenes WHERE asignacion_id=? AND tipo=?').get(asig2_id, tipo);
        if (!yaEx2) {
          // ID único garantizado usando timestamp + índice
          const id2 = 'ex_' + (Date.now() + idx + 1) + '_u' + idx;
          db.prepare('INSERT INTO examenes (id,asignacion_id,tipo,fecha,hora,aula,periodo_id,observacion,puntos_max) VALUES (?,?,?,?,?,?,?,?,?)').run(id2, asig2_id, tipo, fecha, hora||null, aula||null, periodo_id||null, observacion||null, puntos_max||25);
          unif_creados.push(id2);
        }
      });
    }
    audit(req.user.id, 'CREATE', 'examenes', id, { tipo, fecha, asignacion_id, unificados: unif_creados.length });

    // Generar aviso automático para el docente
    try {
      const info = db.prepare(`
        SELECT d.id as docente_id, u.nombre, u.apellido, m.nombre as materia, ca.nombre as carrera, cu.anio
        FROM asignaciones a
        JOIN docentes d ON a.docente_id=d.id JOIN usuarios u ON d.usuario_id=u.id
        JOIN materias m ON a.materia_id=m.id
        JOIN cursos cu ON a.curso_id=cu.id JOIN carreras ca ON cu.carrera_id=ca.id
        WHERE a.id=?`).get(asignacion_id);
      if (info) {
        const tipoLabel = { parcial:'Parcial', parcial_recuperatorio:'Parcial Recuperatorio', final_ord:'Final Ordinario', final_recuperatorio:'Final Recuperatorio', complementario:'Complementario', extraordinario:'Extraordinario' }[tipo] || tipo;
        const avId = 'av_' + (Date.now() + 1);
        db.prepare('INSERT INTO avisos (id,titulo,contenido,tipo,fijado,destinatario,usuario_id) VALUES (?,?,?,?,?,?,?)').run(
          avId,
          `📋 Examen programado: ${tipoLabel} — ${info.materia}`,
          `Se ha programado el examen de <strong>${tipoLabel}</strong> para la materia <strong>${info.materia}</strong> (${info.carrera} ${info.anio}°) el día <strong>${fecha}</strong>${hora ? ' a las ' + hora : ''}${aula ? ' en aula ' + aula : ''}. Por favor, verificá los detalles en la sección Exámenes.`,
          'info', 0, 'docentes', req.user.id
        );
      }
    } catch(avErr) { console.error('Error creando aviso de examen:', avErr.message); }

    res.json({ id, unif_creados, advertencia: conflictoDocente ? `El docente ya tiene examen "${conflictoDocente.materia}" ese día/turno` : null });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/examenes/:id', auth(ADM), (req, res) => {
  const { asignacion_id, tipo, fecha, hora, aula, periodo_id, observacion, puntos_max } = req.body;
  try {
    db.prepare('UPDATE examenes SET asignacion_id=?,tipo=?,fecha=?,hora=?,aula=?,periodo_id=?,observacion=?,puntos_max=? WHERE id=?').run(asignacion_id,tipo,fecha,hora||null,aula||null,periodo_id,observacion||null,puntos_max||50,req.params.id);
    audit(req.user.id,'UPDATE','examenes',req.params.id,{tipo,fecha});
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/examenes/:id', auth(ADM), (req, res) => {
  try {
    const ex = db.prepare(`
      SELECT e.*, m.nombre as materia_nombre, c.anio, c.division,
             ca.nombre as carrera_nombre
      FROM examenes e
      LEFT JOIN asignaciones a ON e.asignacion_id=a.id
      LEFT JOIN materias m ON a.materia_id=m.id
      LEFT JOIN cursos c ON a.curso_id=c.id
      LEFT JOIN carreras ca ON c.carrera_id=ca.id
      WHERE e.id=?`).get(req.params.id);
    if (ex) {
      const nombre = `${ex.tipo||'Examen'} — ${ex.materia_nombre||ex.asignacion_id} (${ex.fecha||'sin fecha'})`;
      guardarEnPapelera('examen', nombre, ex, req.user?.id);
    }
    db.prepare('DELETE FROM examenes WHERE id=?').run(req.params.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── RECUPERATORIOS PARCIALES — Preview automático ────────────────────────────
app.get('/api/examenes/preview-recuperatorios-parciales', auth(ADM), (req, res) => {
  try {
    console.log('[RECUP-PREVIEW] Iniciando generación...');
    const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
    if (!periodo) return res.status(400).json({ error: 'No hay período activo' });

    // Normalización consistente con el resto del sistema
    const normDia = s => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim();
    const DIA_DOW = { lunes:1, martes:2, miercoles:3, jueves:4, viernes:5, sabado:6 };

    // Todas las asignaciones del período con día asignado
    const asigs = db.prepare(`
      SELECT a.id, a.docente_id, a.curso_id, a.turno, a.dia,
        m.nombre as materia_nombre,
        cu.anio as curso_anio, cu.division as curso_division,
        ca.nombre as carrera_nombre,
        u.nombre as doc_nombre, u.apellido as doc_apellido
      FROM asignaciones a
      JOIN materias m  ON a.materia_id=m.id
      JOIN cursos  cu  ON a.curso_id=cu.id
      JOIN carreras ca ON cu.carrera_id=ca.id
      JOIN docentes d  ON a.docente_id=d.id
      JOIN usuarios u  ON d.usuario_id=u.id
      WHERE a.periodo_id=? AND a.dia IS NOT NULL AND a.dia!=''
    `).all(periodo.id);

    // Asignaciones que YA tienen Recuperatorio programado
    const yaRecup = new Set(
      db.prepare("SELECT asignacion_id FROM examenes WHERE tipo='Recuperatorio'")
        .all().map(r => r.asignacion_id)
    );

    // Alumnos activos por curso
    const alumnosCurso = {};
    [...new Set(asigs.map(a => a.curso_id))].forEach(cid => {
      alumnosCurso[cid] = db.prepare(
        "SELECT id FROM alumnos WHERE curso_id=? AND estado='Activo'"
      ).all(cid).map(r => r.id);
    });

    // Fechas disponibles dentro de 3 semanas desde el 10/06/2026
    const INICIO = new Date('2026-06-10T00:00:00');
    const FIN    = new Date('2026-07-01T00:00:00');
    const getFechas = (diaStr) => {
      const dow = DIA_DOW[normDia(diaStr)];
      if (dow === undefined) return [];
      const fechas = [];
      const d = new Date(INICIO);
      while (d <= FIN) {
        if (d.getDay() === dow) fechas.push(d.toISOString().slice(0,10));
        d.setDate(d.getDate()+1);
      }
      return fechas;
    };

    // Agrupar unificados: mismo docente + mismo día + mismo turno
    const grupos = {};
    asigs.forEach(a => {
      if (yaRecup.has(a.id)) return;
      const key = `${a.docente_id}|${normDia(a.dia)}|${a.turno}`;
      if (!grupos[key]) grupos[key] = [];
      grupos[key].push(a);
    });

    // Estado de programación
    const alumnoFechas   = {}; // alumno_id  → Set<date>
    const docenteTurnos  = {}; // docente_id → { date → Set<turno> }

    const resultado = [];
    const sinFecha  = [];

    // Ordenar: grupos con más alumnos primero (más restringidos)
    Object.values(grupos)
      .sort((a, b) => {
        const nA = [...new Set(a.flatMap(g => alumnosCurso[g.curso_id]||[]))].length;
        const nB = [...new Set(b.flatMap(g => alumnosCurso[g.curso_id]||[]))].length;
        return nB - nA;
      })
      .forEach(grupo => {
        const a0      = grupo[0];
        const opciones = getFechas(a0.dia);
        const alumnosG = [...new Set(grupo.flatMap(a => alumnosCurso[a.curso_id]||[]))];
        const docId    = a0.docente_id;
        const turno    = a0.turno;

        let fechaOk = null;
        let motivo  = null;

        for (const fecha of opciones) {
          if (alumnosG.some(alId => alumnoFechas[alId]?.has(fecha))) {
            motivo = `Conflicto de alumno el ${fecha}`; continue;
          }
          const turnosDoc = docenteTurnos[docId]?.[fecha] || new Set();
          if (turnosDoc.has(turno))    { motivo = `Docente ya tiene ese turno el ${fecha}`; continue; }
          if (turnosDoc.size >= 2)     { motivo = `Docente ya tiene 2 exámenes el ${fecha}`; continue; }
          fechaOk = fecha; break;
        }

        if (fechaOk) {
          alumnosG.forEach(alId => {
            if (!alumnoFechas[alId]) alumnoFechas[alId] = new Set();
            alumnoFechas[alId].add(fechaOk);
          });
          if (!docenteTurnos[docId]) docenteTurnos[docId] = {};
          if (!docenteTurnos[docId][fechaOk]) docenteTurnos[docId][fechaOk] = new Set();
          docenteTurnos[docId][fechaOk].add(turno);

          const hora = turno === 2 ? '20:40' : '19:00';
          grupo.forEach(a => resultado.push({
            asignacion_id: a.id,
            materia:  a.materia_nombre,
            carrera:  a.carrera_nombre,
            anio:     a.curso_anio,
            division: a.curso_division,
            docente:  `${a.doc_apellido||''}, ${a.doc_nombre||''}`,
            dia:      a.dia,
            turno:    a.turno,
            fecha:    fechaOk,
            hora,
            unificado: grupo.length > 1,
            unif_ids:  grupo.map(g => g.id)
          }));
        } else {
          grupo.forEach(a => sinFecha.push({
            asignacion_id: a.id,
            materia:  a.materia_nombre,
            carrera:  a.carrera_nombre,
            anio:     a.curso_anio,
            dia:      a.dia,
            motivo:   motivo || 'Sin fechas disponibles en el período',
            opciones
          }));
        }
      });

    resultado.sort((a,b) => a.fecha.localeCompare(b.fecha) || a.carrera.localeCompare(b.carrera));

    // Guardar en memoria para confirmación
    req.app.locals._prevRecupParcial = resultado;

    console.log(`[RECUP-PREVIEW] OK — ${resultado.length} asignados, ${sinFecha.length} sin fecha`);
    res.json({ resultado, sinFecha, periodo_inicio:'2026-06-10', periodo_fin:'2026-07-01' });
  } catch(e) {
    console.error('[RECUP-PREVIEW] Error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/examenes/crear-recuperatorios-parciales', auth(ADM), (req, res) => {
  try {
    const pendientes = req.app.locals._prevRecupParcial;
    if (!pendientes?.length) return res.status(400).json({ error: 'No hay preview generado. Usá el botón "Generar" primero.' });

    const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
    let creados = 0;
    const errores = [];
    const docentesAvisados = new Set(); // evitar avisos duplicados por docente+fecha

    const fmtFecha = f => {
      const [y,m,d] = (f||'').split('-');
      return `${d}/${m}/${y}`;
    };

    pendientes.forEach((p, i) => {
      const ya = db.prepare("SELECT id FROM examenes WHERE asignacion_id=? AND tipo='Recuperatorio'").get(p.asignacion_id);
      if (ya) { errores.push(`${p.materia}: ya existe`); return; }

      const id = 'ex_' + (Date.now() + i) + '_rp';
      db.prepare('INSERT INTO examenes (id,asignacion_id,tipo,fecha,hora,periodo_id,puntos_max) VALUES (?,?,?,?,?,?,?)')
        .run(id, p.asignacion_id, 'Recuperatorio', p.fecha, p.hora||null, periodo?.id||null, 20);
      creados++;

      // Aviso solo al docente de esa materia (usa su usuario_id para que solo él lo vea)
      try {
        const docKey = `${p.asignacion_id}|${p.fecha}`;
        if (!docentesAvisados.has(docKey)) {
          docentesAvisados.add(docKey);
          const info = db.prepare(`
            SELECT u.id as doc_uid, u.nombre, u.apellido, ca.nombre as carrera, cu.anio
            FROM asignaciones a
            JOIN docentes d  ON a.docente_id=d.id
            JOIN usuarios u  ON d.usuario_id=u.id
            JOIN cursos cu   ON a.curso_id=cu.id
            JOIN carreras ca ON cu.carrera_id=ca.id
            WHERE a.id=?`).get(p.asignacion_id);
          if (info) {
            const avId = 'av_rp_' + (Date.now() + i);
            db.prepare('INSERT INTO avisos (id,titulo,contenido,tipo,fijado,destinatario,usuario_id) VALUES (?,?,?,?,?,?,?)').run(
              avId,
              `📋 Recuperatorio Parcial — ${p.materia}`,
              `Se programó el Recuperatorio Parcial de <strong>${p.materia}</strong> (${info.carrera} ${info.anio}°) para el <strong>${fmtFecha(p.fecha)}</strong> a las <strong>${p.hora}</strong>.`,
              'info', 0, 'docentes', info.doc_uid
            );
          }
        }
      } catch(avErr) { console.error('Aviso docente error:', avErr.message); }
    });

    audit(req.user.id, 'CREAR_RECUPERATORIOS_PARCIALES', 'examenes', 'bulk', { creados, errores: errores.length });
    req.app.locals._prevRecupParcial = null;
    res.json({ ok: true, creados, errores });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── RECUPERATORIOS FINALES — cálculo, creación y endpoints ───────────────────
// Excepción al cronograma normal: se ignora el día de clase de cada materia. Los exámenes van en días hábiles
// SEGUIDOS (lunes a viernes) dentro de un rango pedido por el director (?fecha_inicio=…&fecha_fin=…, 'YYYY-MM-DD'),
// sin la regla de "un día sí, un día no". Único límite por alumno: no rinde 2 exámenes el mismo día. Un docente
// tampoco tiene 2 a la misma hora el mismo día (la clase unificada es un solo examen). Lo que no entre en el rango
// vuelve en `sin_fecha`: jamás se corre fuera de él. El cálculo está en backend/calendario_recuperatorios.js.
// Solo se programan las materias del período que tienen Final Ordinario cargado: las que todavía no lo tienen (según el
// respaldo del 26/11: las 6 materias de la carrera Electricidad 2.°, que aún no se cargaron, y la materia Introducción a la
// Enfermería de Enfermería 1.°) salen en `sin_final_ordinario`. Período: ?periodo_id=; si no, el semestre en curso.
// La fecha se publica para todos los alumnos Activos del curso; el pago/habilitación sigue siendo requisito aparte
// para que el docente pueda cargar la nota de cada alumno.
// Lo usan el botón «Generar Recuperatorios Finales» (vista previa + confirmar) y la migración mig_recup_finales_2s_2026.

// Calcula el calendario SIN escribir nada. Devuelve { error } o el resumen que muestra la vista previa.
function calcularRecuperatoriosFinales(periodoId, fechaInicio, fechaFin) {
  const periodo = periodoId ? db.prepare('SELECT id, nombre FROM periodos WHERE id=?').get(periodoId) : null;
  if (!periodo) return { error: 'No hay período' };
  const dias = diasHabiles(fechaInicio, fechaFin);
  if (!dias.length) return { error: 'Indicá fecha_inicio y fecha_fin (con al menos un día de lunes a viernes)' };

  const yaRecup = new Set(
    db.prepare("SELECT asignacion_id FROM examenes WHERE tipo='final_recuperatorio'").all().map(r => r.asignacion_id)
  );

  const asigs = db.prepare(`
    SELECT a.id as asignacion_id, a.docente_id, a.curso_id, a.dia, a.turno,
      m.nombre as materia_nombre,
      cu.anio as curso_anio, cu.division as curso_division,
      ca.nombre as carrera_nombre,
      u.nombre as doc_nombre, u.apellido as doc_apellido,
      EXISTS (SELECT 1 FROM examenes e WHERE e.asignacion_id=a.id AND e.tipo IN ('final_ord','final_ordinario')) as tiene_final
    FROM asignaciones a
    JOIN materias m  ON a.materia_id  = m.id
    JOIN cursos cu   ON a.curso_id    = cu.id
    JOIN carreras ca ON cu.carrera_id = ca.id
    JOIN docentes d  ON a.docente_id  = d.id
    JOIN usuarios u  ON d.usuario_id  = u.id
    WHERE a.periodo_id = ?
  `).all(periodo.id);

  // Alumnos Activos del curso + los que tienen planilla de notas en la materia (por si cursan en otro curso)
  const activosPorCurso = {};
  const alumnosDe = a => {
    if (!activosPorCurso[a.curso_id]) {
      activosPorCurso[a.curso_id] = db.prepare("SELECT id, nombre, apellido FROM alumnos WHERE curso_id=? AND estado='Activo'").all(a.curso_id);
    }
    const m = new Map(activosPorCurso[a.curso_id].map(x => [x.id, x]));
    db.prepare("SELECT al.id, al.nombre, al.apellido FROM notas n JOIN alumnos al ON al.id=n.alumno_id WHERE n.asignacion_id=? AND al.estado='Activo'")
      .all(a.asignacion_id).forEach(x => m.set(x.id, x));
    return [...m.values()];
  };

  // Clase unificada = mismo docente + misma materia + mismo día y turno de clase en varios cursos → un solo examen
  const norm = s => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
  const grupos = {};
  const yaProgramadas = new Set();
  const sinFinal = [];
  asigs.forEach(a => {
    if (yaRecup.has(a.asignacion_id)) { yaProgramadas.add(a.asignacion_id); return; }
    if (!a.tiene_final) { sinFinal.push(`${a.carrera_nombre} ${a.curso_anio}° — ${a.materia_nombre}`); return; }
    const alumnos = alumnosDe(a);
    if (!alumnos.length) return; // curso sin alumnos activos — nada que programar
    const key = `${a.docente_id}|${norm(a.materia_nombre)}|${norm(a.dia)}|${a.turno || ''}`;
    if (!grupos[key]) grupos[key] = { id: key, docente_id: a.docente_id, hora: a.turno === 2 ? '20:40' : '19:00', items: [], alumnos: new Map() };
    grupos[key].items.push({ a, alumnos });
    alumnos.forEach(al => grupos[key].alumnos.set(al.id, al));
  });

  const lista = Object.values(grupos);
  // Recuperatorios finales que YA existen en el rango (de una generación anterior): lo nuevo no puede chocar con ellos
  const previos = db.prepare(`SELECT e.asignacion_id, e.fecha, e.hora, a.docente_id, a.curso_id FROM examenes e JOIN asignaciones a ON a.id=e.asignacion_id
    WHERE e.tipo='final_recuperatorio' AND a.periodo_id=? AND e.fecha BETWEEN ? AND ?`).all(periodo.id, fechaInicio, fechaFin)
    .map(p => ({ fecha: p.fecha, hora: p.hora, docente_id: p.docente_id, alumnos: alumnosDe({ asignacion_id: p.asignacion_id, curso_id: p.curso_id }).map(x => x.id) }));
  const { asignados, sinFecha } = programar({
    grupos: lista.map(g => ({ id: g.id, docente_id: g.docente_id, hora: g.hora, alumnos: [...g.alumnos.keys()] })),
    dias,
    previos
  });
  const fechaDeGrupo = new Map(asignados.map(x => [x.id, x.fecha]));
  const sinFechaDe = new Map(sinFecha.map(x => [x.id, x]));
  // Si el problema es un alumno con más exámenes que días en el rango, se lo nombra para que el director lo resuelva
  const motivoDe = g => {
    const x = sinFechaDe.get(g.id);
    if (x?.causa === 'alumno') {
      const al = g.alumnos.get(x.alumno_id);
      return `${al ? `${al.apellido || ''}, ${al.nombre || ''}`.trim() : 'Un alumno'} tiene ${x.examenes_alumno} exámenes y el rango solo tiene ${dias.length} días hábiles`;
    }
    return x?.motivo;
  };

  const resultado = [];
  const sin_fecha = [];
  const todosAlumnos = new Set();
  lista.forEach(g => {
    const fecha = fechaDeGrupo.get(g.id);
    g.items.forEach(({ a, alumnos }) => {
      const base = {
        asignacion_id: a.asignacion_id,
        materia: a.materia_nombre,
        carrera: a.carrera_nombre,
        anio: a.curso_anio,
        division: a.curso_division,
        docente: `${a.doc_apellido || ''}, ${a.doc_nombre || ''}`
      };
      if (!fecha) { sin_fecha.push({ ...base, motivo: motivoDe(g) }); return; }
      alumnos.forEach(al => todosAlumnos.add(al.id));
      resultado.push({
        ...base,
        fecha,
        hora: g.hora,
        unificado: g.items.length > 1,
        alumnos: alumnos.map(al => ({ id: al.id, nombre: `${al.apellido || ''}, ${al.nombre || ''}` })),
        cantidad_alumnos: alumnos.length,
        dia_indice: dias.indexOf(fecha) + 1
      });
    });
  });
  resultado.sort((a, b) => a.fecha.localeCompare(b.fecha) || a.hora.localeCompare(b.hora) || a.carrera.localeCompare(b.carrera));

  return {
    resultado,
    sin_fecha,
    sin_final_ordinario: sinFinal,
    periodo: periodo.nombre,
    fecha_inicio: fechaInicio,
    fecha_fin: fechaFin,
    dias_habiles: dias.length,
    dias_utilizados: new Set(resultado.map(r => r.fecha)).size,
    total_examenes: resultado.length,
    total_alumnos: todosAlumnos.size,
    ya_programadas: yaProgramadas.size
  };
}

// Crea los exámenes calculados (uno por asignación) y deja un aviso al docente de cada materia. No duplica los ya creados.
function crearRecuperatoriosFinales(pendientes) {
  let creados = 0;
  const errores = [];
  pendientes.forEach((p, i) => {
    const asig = db.prepare('SELECT periodo_id FROM asignaciones WHERE id=?').get(p.asignacion_id);
    if (!asig) { errores.push(`${p.materia}: la materia ya no existe`); return; }
    const ya = db.prepare("SELECT id FROM examenes WHERE asignacion_id=? AND tipo='final_recuperatorio'").get(p.asignacion_id);
    if (ya) { errores.push(`${p.materia}: ya existe`); return; }

    // El período sale de la propia materia (no del "período activo"): si no, el examen queda en otro semestre y el alumno no lo ve
    const id = 'ex_' + (Date.now() + i) + '_frp';
    db.prepare('INSERT INTO examenes (id,asignacion_id,tipo,fecha,hora,periodo_id,puntos_max) VALUES (?,?,?,?,?,?,?)')
      .run(id, p.asignacion_id, 'final_recuperatorio', p.fecha, p.hora || null, asig.periodo_id || null, 50);
    creados++;

    try {
      const info = db.prepare(`
        SELECT u.id as doc_uid FROM asignaciones a
        JOIN docentes d ON a.docente_id=d.id JOIN usuarios u ON d.usuario_id=u.id
        WHERE a.id=?`).get(p.asignacion_id);
      if (info) {
        const avId = 'av_frp_' + (Date.now() + i);
        db.prepare('INSERT INTO avisos (id,titulo,contenido,tipo,fijado,destinatario,usuario_id) VALUES (?,?,?,?,?,?,?)').run(
          avId,
          `📋 Final Recuperatorio — ${p.materia}`,
          `Se programó el Final Recuperatorio de <strong>${p.materia}</strong> (${p.carrera} ${p.anio}°) para el <strong>${fmtDMY(p.fecha)}</strong> a las <strong>${p.hora}</strong>. Alumnos: ${p.cantidad_alumnos} (recordá que solo pueden rendir los que hayan pagado y estén habilitados).`,
          'info', 0, 'docentes', info.doc_uid
        );
      }
    } catch(avErr) { console.error('Aviso docente final recuperatorio error:', avErr.message); }
  });
  return { creados, errores };
}

app.get('/api/examenes/preview-recuperatorios-finales', auth(ADM), (req, res) => {
  try {
    const periodoId = req.query.periodo_id ? parseInt(req.query.periodo_id, 10) : (periodoVigenteId() || db.prepare('SELECT id FROM periodos WHERE activo=1').get()?.id);
    const r = calcularRecuperatoriosFinales(periodoId, String(req.query.fecha_inicio || '').slice(0, 10), String(req.query.fecha_fin || '').slice(0, 10));
    if (r.error) return res.status(400).json({ error: r.error });
    req.app.locals._prevRecupFinal = r.resultado;
    res.json(r);
  } catch(e) {
    console.error('[RECUP-FINAL-PREVIEW] Error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/examenes/crear-recuperatorios-finales', auth(ADM), (req, res) => {
  try {
    const pendientes = req.app.locals._prevRecupFinal;
    if (!pendientes?.length) return res.status(400).json({ error: 'No hay preview generado. Usá "Generar" primero.' });

    const { creados, errores } = crearRecuperatoriosFinales(pendientes);

    audit(req.user.id, 'CREAR_RECUPERATORIOS_FINALES', 'examenes', 'bulk', { creados, errores: errores.length });
    req.app.locals._prevRecupFinal = null;
    res.json({ ok: true, creados, errores });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Limpiar todos los exámenes de un tipo (para reset del cronograma)
app.delete('/api/examenes/bulk/tipo', auth(ADM), (req, res) => {
  const { tipo } = req.body;
  if (!tipo) return res.status(400).json({ error: 'Indicar tipo' });
  const n = db.prepare('DELETE FROM examenes WHERE tipo=?').run(tipo);
  audit(req.user.id, 'DELETE_BULK', 'examenes', tipo, { eliminados: n.changes });
  res.json({ ok: true, eliminados: n.changes });
});

// Exámenes del día / semana para el calendario
app.get('/api/examenes/calendario', auth(), (req, res) => {
  const { desde, hasta, docente_id } = req.query;
  let where = 'WHERE 1=1'; const params = [];
  if (desde) { where += ' AND e.fecha>=?'; params.push(desde); }
  if (hasta) { where += ' AND e.fecha<=?'; params.push(hasta); }
  if (docente_id) { where += ' AND a.docente_id=?'; params.push(docente_id); }
  // Alumno: solo ve exámenes de su carrera Y su propio año/curso
  if (req.user.rol === 'alumno') {
    const al = db.prepare('SELECT carrera_id, curso_id FROM alumnos WHERE usuario_id=?').get(req.user.id);
    // Sin carrera o sin curso asignado NO se filtra "por nada": antes veía los exámenes de TODAS las carreras
    if (!al?.carrera_id || !al?.curso_id) return res.json([]);
    where += ' AND ca.id=? AND cu.id=?'; params.push(al.carrera_id, al.curso_id);
    // Solo el semestre en curso (no los exámenes del semestre anterior)
    const pvAl = periodoVigenteId();
    if (pvAl) { where += ' AND e.periodo_id=?'; params.push(pvAl); }
  }
  // Docente: forzar filtro por sus propias asignaciones (seguridad server-side)
  if (req.user.rol === 'docente' && !docente_id) {
    const doc = db.prepare('SELECT id FROM docentes WHERE usuario_id=?').get(req.user.id);
    if (doc) { where += ' AND a.docente_id=?'; params.push(doc.id); }
    // El docente SÍ ve los Parciales Recuperatorios (tipo 'Recuperatorio'); los finales recuperatorios siguen ocultos para él.
    where += " AND e.tipo NOT IN ('final_recuperatorio','Final Recuperatorio')";
  }
  where = filtroExamenesSuspendidos(req, where, params);
  res.json(db.prepare(`
    SELECT e.*,
      m.nombre as materia_nombre,
      ca.nombre as carrera_nombre,
      cu.anio as curso_anio, cu.division as curso_division,
      u.nombre as docente_nombre, u.apellido as docente_apellido,
      d.id as docente_id,
      a.id as asignacion_id,
      a.turno as asig_turno,
      COALESCE(ac.cnt, 0) as total_alumnos
    FROM examenes e
    LEFT JOIN asignaciones a  ON e.asignacion_id=a.id
    LEFT JOIN materias m      ON a.materia_id=m.id
    LEFT JOIN cursos cu       ON a.curso_id=cu.id
    LEFT JOIN carreras ca     ON cu.carrera_id=ca.id
    LEFT JOIN docentes d      ON a.docente_id=d.id
    LEFT JOIN usuarios u      ON d.usuario_id=u.id
    LEFT JOIN (SELECT curso_id, COUNT(*) as cnt FROM alumnos WHERE estado='Activo' GROUP BY curso_id) ac ON ac.curso_id=cu.id
    ${where} ORDER BY e.fecha, e.hora`).all(...params));
});

// ── AVISOS ────────────────────────────────────────────────────────────────────
app.get('/api/avisos', auth(), (req, res) => {
  const rol = req.user.rol;
  const uid = req.user.id;
  const sede = req.user.sede || 'pjc';
  let whereDestino = `AND av.sede_id=?`;
  const params = [sede];
  if (rol === 'alumno') {
    whereDestino += " AND (av.destinatario='todos' OR av.destinatario='alumnos')";
  } else if (rol === 'docente') {
    whereDestino += ` AND (av.usuario_id='${uid}' OR (u.rol='director' AND av.destinatario IN ('todos','docentes')))`;
  } else if (rol === 'director') {
    whereDestino += ` AND (av.destinatario != 'docentes' OR av.usuario_id='${uid}')`;
  }
  res.json(db.prepare(`SELECT av.*,u.nombre as autor_nombre,u.apellido as autor_apellido,u.rol as autor_rol
    FROM avisos av JOIN usuarios u ON av.usuario_id=u.id
    WHERE av.activo=1 ${whereDestino} ORDER BY av.fijado DESC,av.fecha_creacion DESC LIMIT 100`).all(...params));
});
app.post('/api/avisos', auth(['director','docente']), (req, res) => {
  const { titulo, contenido, tipo, fijado, destinatario, categoria } = req.body;
  const sede = req.user.sede || 'pjc';
  const destMap = {
    'todos':'todos', 'docentes':'docentes', 'alumnos':'alumnos',
    'mis-alumnos':'alumnos', 'director':'todos', 'director-secretaria':'todos'
  };
  const destDB = destMap[destinatario] || 'todos';
  const catDB = categoria === 'sistema' ? 'sistema' : 'academico';
  const id = 'av_' + Date.now();
  db.prepare('INSERT INTO avisos (id,titulo,contenido,tipo,fijado,destinatario,usuario_id,sede_id,categoria) VALUES (?,?,?,?,?,?,?,?,?)').run(id,titulo,contenido,tipo||'info',fijado?1:0,destDB,req.user.id,sede,catDB);
  audit(req.user.id,'AVISO','avisos',id,{titulo,destinatario,destDB,categoria:catDB});
  res.json({ id });
});
app.put('/api/avisos/:id', auth(ADM), (req, res) => {
  const { titulo, contenido, tipo, fijado, activo, destinatario } = req.body;
  db.prepare('UPDATE avisos SET titulo=?,contenido=?,tipo=?,fijado=?,activo=?,destinatario=? WHERE id=?').run(titulo,contenido,tipo||'info',fijado?1:0,activo?1:0,destinatario||'todos',req.params.id);
  res.json({ ok: true });
});
app.delete('/api/avisos/:id', auth(ADM), (req, res) => {
  db.prepare('UPDATE avisos SET activo=0 WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});
// Borrar múltiples avisos a la vez (para "limpiar leídos")
app.delete('/api/avisos', auth(ADM), (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids requeridos' });
  const placeholders = ids.map(() => '?').join(',');
  const r = db.prepare(`UPDATE avisos SET activo=0 WHERE id IN (${placeholders})`).run(...ids);
  res.json({ ok: true, eliminados: r.changes });
});

// ── PAGOS ─────────────────────────────────────────────────────────────────────
app.get('/api/pagos', auth(ADM), (req, res) => {
  const { alumno_id, carrera_id, curso_id } = req.query;
  const sede = req.user.sede || 'pjc';
  let where = 'WHERE c.sede_id=?'; const params = [sede];
  if (alumno_id)  { where += ' AND p.alumno_id=?';    params.push(alumno_id); }
  if (carrera_id) { where += ' AND al.carrera_id=?';  params.push(carrera_id); }
  if (curso_id)   { where += ' AND al.curso_id=?';    params.push(curso_id); }
  res.json(db.prepare(`
    SELECT p.*,
      COALESCE(al.nombre,u.nombre) as nombre,
      COALESCE(al.apellido,u.apellido) as apellido,
      COALESCE(al.ci,u.ci) as ci,
      c.nombre as carrera,
      cu.anio as curso_anio,
      cu.division as curso_division
    FROM pagos p
    JOIN alumnos al ON p.alumno_id=al.id
    LEFT JOIN usuarios u ON al.usuario_id=u.id
    JOIN carreras c ON al.carrera_id=c.id
    LEFT JOIN cursos cu ON al.curso_id=cu.id
    ${where} ORDER BY p.fecha_pago DESC LIMIT 500`).all(...params));
});
// Resumen kanban: totales por alumno (matrícula, cuotas pagadas, total Gs.)
app.get('/api/pagos/resumen-kanban', auth(ADM), (req, res) => {
  const { carrera_id, curso_id, busqueda } = req.query;
  const params = [];
  let where = 'WHERE 1=1';
  if (carrera_id === 'SIN_ASIGNAR') { where += ' AND al.carrera_id IS NULL'; }
  else if (carrera_id) { where += ' AND al.carrera_id=?'; params.push(carrera_id); }
  if (curso_id) { where += ' AND al.curso_id=?'; params.push(curso_id); }
  if (busqueda) {
    const b = '%' + busqueda + '%';
    where += ' AND (al.nombre LIKE ? OR al.apellido LIKE ? OR al.ci LIKE ?)';
    params.push(b, b, b);
  }
  const filas = db.prepare(`
    SELECT
      al.id                                                                          AS alumno_id,
      COALESCE(SUM(p.monto), 0)                                                     AS total_pagado,
      MAX(CASE WHEN p.concepto LIKE 'Matrícula%' OR p.concepto='Matricula' THEN 1 ELSE 0 END) AS tiene_matricula,
      COUNT(CASE WHEN p.concepto LIKE 'Cuota %' THEN 1 ELSE NULL END)              AS cuotas_pagadas,
      COUNT(p.id)                                                                   AS total_pagos
    FROM alumnos al
    LEFT JOIN pagos p ON p.alumno_id = al.id AND p.estado='Pagado'
    ${where}
    GROUP BY al.id
  `).all(...params);
  const map = {};
  filas.forEach(f => { map[f.alumno_id] = f; });
  res.json(map);
});
app.get('/api/pagos/stats', auth(ADM), (req, res) => {
  const total   = db.prepare(`SELECT COUNT(*) as n FROM alumnos WHERE estado='Activo'`).get().n;
  const conMat  = db.prepare(`SELECT COUNT(DISTINCT al.id) as n FROM alumnos al JOIN pagos p ON p.alumno_id=al.id WHERE al.estado='Activo' AND p.estado='Pagado' AND (p.concepto LIKE 'Matr%' OR p.concepto='Matricula')`).get().n;
  const mora    = db.prepare(`SELECT COUNT(*) as n FROM alumnos WHERE estado='Activo' AND habilitado_pago_pendiente=1`).get().n;
  res.json({ total, conMat, sinMat: total - conMat, mora });
});

// Perfil financiero de un alumno (consulta para rol alumno)
app.get('/api/pagos/alumno/:alumno_id', auth(), (req, res) => {
  const al = db.prepare('SELECT a.*, c.nombre as carrera_nombre, cu.anio as curso_anio FROM alumnos a LEFT JOIN carreras c ON a.carrera_id=c.id LEFT JOIN cursos cu ON a.curso_id=cu.id WHERE a.id=?').get(req.params.alumno_id);
  // Alumno solo puede ver su propio perfil
  if (req.user.rol === 'alumno' && al?.usuario_id !== req.user.id) return res.status(403).json({ error: 'Sin acceso' });
  const pagosTodos = db.prepare(`SELECT p.*,c.nombre as carrera,m.nombre as materia_nombre,
    (SELECT TRIM(COALESCE(u.nombre,'')||' '||COALESCE(u.apellido,'')) FROM usuarios u WHERE u.id=p.registrado_por) as registrado_por_nombre,
    (SELECT TRIM(COALESCE(u.nombre,'')||' '||COALESCE(u.apellido,'')) FROM usuarios u WHERE u.id=p.anulado_por) as anulado_por_nombre
    FROM pagos p JOIN alumnos al ON p.alumno_id=al.id LEFT JOIN carreras c ON al.carrera_id=c.id LEFT JOIN asignaciones asig ON p.asignacion_id=asig.id LEFT JOIN materias m ON asig.materia_id=m.id WHERE p.alumno_id=? ORDER BY p.fecha_pago DESC, p.nro_recibo_num DESC`).all(req.params.alumno_id);
  const pagos = req.user.rol === 'alumno' ? pagosTodos.filter(p => p.estado !== 'Anulado') : pagosTodos; // el alumno no ve recibos anulados
  const totalPagado = pagos.filter(p => p.estado !== 'Anulado').reduce((s,p)=>s+p.monto,0);
  res.json({ pagos, totalPagado, alumno: al });
});
app.post('/api/pagos/lote', auth(ADM), (req, res) => {
  const { alumno_id, periodo_id, concepto, monto_unitario, asignacion_ids, fecha_pago, medio_pago, comprobante } = req.body;
  if (!Array.isArray(asignacion_ids) || asignacion_ids.length === 0)
    return res.status(400).json({ error: 'Seleccioná al menos una materia' });
  const ARANCEL_TIPO_MAP = {
    'Examen Parcial Recuperatorio': 'parcial_recuperatorio',
    'Examen Final Ordinario':       'final_ord',
    'Examen Final Recuperatorio':   'final_recuperatorio',
    'Examen Final Complementario':  'complementario',
    'Examen Final Extraordinario':  'extraordinario',
  };
  const tipoExamen = ARANCEL_TIPO_MAP[concepto];
  if (!tipoExamen) return res.status(400).json({ error: 'Concepto no válido para pago por lote' });
  try {
    const alNom = db.prepare('SELECT nombre, apellido FROM alumnos WHERE id=?').get(alumno_id);
    const fechaHoy = hoyPY();
    const esRecup = tipoExamen === 'parcial_recuperatorio' ? 1 : 0;
    const montoUnit = parseFloat(monto_unitario) || 0;
    let registros = 0;
    const idsHabilitados = [];
    const recibosLote = [];
    const pagosLoteIds = [];
    const insertLote = db.transaction(() => {
      asignacion_ids.forEach((asig_id, i) => {
        const dup = db.prepare('SELECT id FROM habilitaciones_examen WHERE alumno_id=? AND asignacion_id=? AND tipo_examen=?').get(alumno_id, asig_id, tipoExamen);
        if (dup) return;
        const pid = 'pg_' + (Date.now() + i) + '_' + i;
        db.prepare('INSERT INTO pagos (id,alumno_id,periodo_id,concepto,monto,fecha_pago,estado,comprobante,medio_pago,asignacion_id,mora_exonerada,mora_monto) VALUES (?,?,?,?,?,?,?,?,?,?,0,0)')
          .run(pid, alumno_id, periodo_id, concepto, montoUnit, fecha_pago || fechaHoy, 'Pagado', comprobante || null, medio_pago || 'Efectivo', asig_id);
        db.prepare('UPDATE pagos SET registrado_por=? WHERE id=?').run(req.user.id, pid);
        recibosLote.push(db.prepare('SELECT nro_recibo FROM pagos WHERE id=?').get(pid)?.nro_recibo);
        pagosLoteIds.push(pid);
        const habId = 'hab_' + (Date.now() + i) + '_' + i;
        db.prepare('INSERT OR IGNORE INTO habilitaciones_examen (id,alumno_id,asignacion_id,tipo_examen,habilitado,habilitado_por,fecha,motivo,habilitado_recuperatorio) VALUES (?,?,?,?,1,?,?,?,?)')
          .run(habId, alumno_id, asig_id, tipoExamen, req.user.id, fechaHoy, `Habilitado por pago de ${concepto} (lote)`, esRecup);
        audit(req.user.id, 'PAGO_LOTE', 'pagos', pid, { alumno_id, alumno: alNom ? `${alNom.apellido}, ${alNom.nombre}` : alumno_id, concepto, monto: montoUnit, asignacion_id: asig_id });
        registros++;
        idsHabilitados.push(asig_id);
      });
    });
    insertLote();

    // Enviar UNA constancia por WhatsApp consolidando todas las materias del lote —
    // antes este endpoint (usado cuando se habilita mas de una materia a la vez, el
    // caso mas comun) nunca avisaba nada al alumno, a diferencia del pago individual.
    if (registros > 0) {
      const alFull = db.prepare('SELECT nombre, apellido, telefono FROM alumnos WHERE id=?').get(alumno_id);
      if (alFull?.telefono) {
        const phs = idsHabilitados.map(() => '?').join(',');
        const materias = db.prepare(`SELECT m.nombre FROM asignaciones a JOIN materias m ON a.materia_id=m.id WHERE a.id IN (${phs})`).all(...idsHabilitados);
        const listaMaterias = materias.map(m => m.nombre).join(', ');
        const APP_URL = process.env.APP_URL || 'https://its-sistema-production.up.railway.app/';
        const fechaFmt = (fecha_pago || fechaHoy).split('-').reverse().join('/');
        const montoTotalFmt = 'Gs. ' + Number(montoUnit * registros).toLocaleString('es-PY');
        const nombreCompleto = `${alFull.nombre || ''} ${alFull.apellido || ''}`.trim();
        const waMsg = getWASistemaTpl('constancia_pago')
          .replace(/\{nombre\}/g, nombreCompleto)
          .replace(/\{concepto\}/g, concepto)
          .replace(/\{materia\}/g, `\n• Materias habilitadas (${registros}): ${listaMaterias}`)
          .replace(/\{monto\}/g, montoTotalFmt)
          .replace(/\{fecha\}/g, fechaFmt)
          .replace(/\{recibo\}/g, recibosLote.join(', '))
          .replace(/\{url\}/g, APP_URL);
        const loteTpl = getWASistemaTpl('constancia_pago');
        const waMsgLote = reciboEnConstancia(waMsg, loteTpl, recibosLote.join(', '), recibosLote.length > 1);
        if (WA_CONSTANCIA_PAGO_ACTIVO) enviarConstanciaPago(alFull.telefono, pagosLoteIds, waMsgLote, { motivo: 'constancia_pago' }).catch(() => {});
      }
    }

    res.json({ ok: true, registros, recibos: recibosLote });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Registra un pago y, si corresponde (concepto de examen con arancel + asignacion_id),
// crea automáticamente la habilitación de esa materia puntual y envía la constancia por
// WhatsApp. Compartida entre el registro manual de pagos (POST /api/pagos) y la aprobación
// de comprobantes recibidos por WhatsApp (POST /api/pagos/pendientes-wa/:id/aprobar) —
// antes ese segundo flujo duplicaba solo el INSERT en "pagos" sin esta lógica, así que un
// pago de arancel aprobado desde un comprobante de WhatsApp NUNCA generaba la habilitación
// ni aparecía para el docente, aunque el alumno sí hubiera pagado.
function registrarPagoConHabilitacion(usuarioId, datos) {
  const { alumno_id, periodo_id, concepto, monto, fecha_pago, comprobante, descuento, beca, medio_pago, asignacion_id, mora_exonerada } = datos;
  const esCuotaMensual = /^cuota\s+\d+/i.test(concepto || '');
  // Mora solo si el vencimiento de ESA cuota ya pasó (día 10 del mes correspondiente)
  // Cuota 1=Marzo(3), Cuota 2=Abril(4), ..., Cuota N → mes N+2
  const cuotaNum = esCuotaMensual ? parseInt((concepto||'').match(/\d+/)?.[0]||'0') : 0;
  const cuotaMes = cuotaNum + 2; // mes del año (1-12) al que corresponde la cuota
  const hoy = new Date();
  const mesActual = hoy.getMonth() + 1;
  const diaActual = hoy.getDate();
  const vencioMora = esCuotaMensual && (cuotaMes < mesActual || (cuotaMes === mesActual && diaActual >= 11));
  const moraMonto = vencioMora ? 50000 : 0;
  // Mapa: concepto exacto → tipo_examen (solo para los 5 exámenes con arancel)
  const ARANCEL_TIPO_MAP = {
    'Examen Parcial Recuperatorio': 'parcial_recuperatorio',
    'Examen Final Ordinario':       'final_ord',
    'Examen Final Recuperatorio':   'final_recuperatorio',
    'Examen Final Complementario':  'complementario',
    'Examen Final Extraordinario':  'extraordinario',
  };
  const tipoExamen = ARANCEL_TIPO_MAP[concepto] || null;
  // Validar duplicado: mismo alumno + asignacion + tipo_examen
  if (tipoExamen && asignacion_id) {
    const dup = db.prepare('SELECT id FROM habilitaciones_examen WHERE alumno_id=? AND asignacion_id=? AND tipo_examen=?').get(alumno_id, asignacion_id, tipoExamen);
    if (dup) { const e = new Error(`El alumno ya tiene habilitación registrada para ${concepto} en esta materia. No se puede pagar dos veces el mismo examen en la misma materia.`); e.status = 400; throw e; }
  }
  const id = 'pg_'+Date.now()+'_'+Math.random().toString(36).slice(2,5);
  const similaresPrevios = pagosSimilares(db, alumno_id, concepto, asignacion_id||null); // posibles duplicados (antes de insertar)
  // Buscar el arancel correspondiente al concepto para validar el monto
  const al = db.prepare('SELECT carrera_id FROM alumnos WHERE id=?').get(alumno_id);
  const tipoMap = {
    'matricula': ['matrícula','matricula'],
    'cuota': ['cuota'],
    'parcial': ['parcial ordinario','parcial recuperatorio','examen parcial'],
    'final': ['final ordinario','final recuperatorio','final complementario','complementario','examen final'],
    'extraordinario': ['extraordinario'],
    'certificado': ['certificado']
  };
  let arancelEsperado = null;
  if (al) {
    const concepto_lower = (concepto||'').toLowerCase();
    for (const [tipo, keywords] of Object.entries(tipoMap)) {
      if (keywords.some(k => concepto_lower.includes(k))) {
        arancelEsperado = db.prepare(
          "SELECT monto FROM aranceles WHERE tipo=? AND activo=1 AND (carrera_id=? OR carrera_id IS NULL) ORDER BY carrera_id DESC LIMIT 1"
        ).get(tipo, al.carrera_id);
        break;
      }
    }
  }
  const montoPagado = parseFloat(monto)||0;
  const montoEsperado = arancelEsperado ? arancelEsperado.monto : null;
  const montoPendiente = montoEsperado && montoPagado < montoEsperado ? montoEsperado - montoPagado : 0;
  db.prepare('INSERT INTO pagos (id,alumno_id,periodo_id,concepto,monto,fecha_pago,estado,comprobante,descuento,beca,medio_pago,asignacion_id,mora_exonerada,mora_monto) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,alumno_id,periodo_id||null,concepto,montoPagado,fecha_pago||hoyPY(),'Pagado',comprobante||null,descuento||0,beca||null,medio_pago||'Efectivo',asignacion_id||null,mora_exonerada?1:0,moraMonto);
  // Registro único: el N° de recibo lo asigna la base (trigger); acá se anota quién lo registró
  db.prepare('UPDATE pagos SET registrado_por=? WHERE id=?').run(usuarioId||null, id);
  const nroRecibo = db.prepare('SELECT nro_recibo FROM pagos WHERE id=?').get(id)?.nro_recibo || null;
  const alNom = db.prepare('SELECT nombre, apellido FROM alumnos WHERE id=?').get(alumno_id);
  audit(usuarioId,'PAGO','pagos',id,{alumno_id, alumno: alNom?`${alNom.apellido}, ${alNom.nombre}`:alumno_id, concepto, monto:montoPagado, medio_pago, mora_exonerada:mora_exonerada?1:0, mora_monto:moraMonto});

  // Auto-crear habilitación por pago de examen con arancel (para la materia específica)
  let habilitadoExamen = false;
  if (tipoExamen && asignacion_id) {
    const fechaHoy = hoyPY();
    const habId = 'hab_' + Date.now() + '_' + alumno_id;
    const esRecup = tipoExamen === 'parcial_recuperatorio' ? 1 : 0;
    db.prepare('INSERT OR IGNORE INTO habilitaciones_examen (id,alumno_id,asignacion_id,tipo_examen,habilitado,habilitado_por,fecha,motivo,habilitado_recuperatorio) VALUES (?,?,?,?,1,?,?,?,?)')
      .run(habId, alumno_id, asignacion_id, tipoExamen, usuarioId, fechaHoy, 'Habilitado por pago de '+concepto, esRecup);
    habilitadoExamen = true;
    audit(usuarioId, 'HABILITAR_PAGO_EXAMEN', 'habilitaciones_examen', alumno_id, { concepto, tipo_examen: tipoExamen, asignacion_id });
  }

  // Enviar constancia de pago por WhatsApp
  const alFull = db.prepare('SELECT a.nombre, a.apellido, a.telefono FROM alumnos a WHERE a.id=?').get(alumno_id);
  if (alFull?.telefono) {
    const APP_URL = process.env.APP_URL || 'https://its-sistema-production.up.railway.app/';
    const fechaFmt = (fecha_pago||hoyPY()).split('-').reverse().join('/');
    const montoFmt = 'Gs. '+Number(montoPagado).toLocaleString('es-PY');
    const nombreCompleto = `${alFull.nombre} ${alFull.apellido}`.trim();
    // Reemplazar "Cuota N" por nombre del mes completo
    const MESES_CUOTA = ['','Marzo','Abril','Mayo','Junio','Julio','Agosto','Setiembre','Octubre','Noviembre','Diciembre'];
    const conceptoDisplay = concepto.replace(/^Cuota (\d+)$/i, (_, n) => {
      const mes = MESES_CUOTA[parseInt(n)];
      return mes ? `Cuota ${n} — ${mes}` : concepto;
    });
    let lineaMateria = '';
    if (asignacion_id) {
      const asig = db.prepare('SELECT m.nombre as materia_nombre FROM asignaciones a JOIN materias m ON a.materia_id=m.id WHERE a.id=?').get(asignacion_id);
      if (asig?.materia_nombre) lineaMateria = `\n• Materia: ${asig.materia_nombre}`;
      // Agregar fecha del examen si existe programado
      if (tipoExamen) {
        const tipoExDB = {
          parcial_recuperatorio: 'Recuperatorio',
          final_ord:             'Final',
          final_recuperatorio:   'Final Recuperatorio',
          complementario:        'Complementario',
          extraordinario:        'Extraordinario'
        }[tipoExamen];
        if (tipoExDB) {
          const examen = db.prepare("SELECT fecha FROM examenes WHERE asignacion_id=? AND tipo=? LIMIT 1").get(asignacion_id, tipoExDB);
          if (examen?.fecha) {
            const [ey,em,ed] = examen.fecha.split('-');
            lineaMateria += `\n• Fecha del examen: ${ed}/${em}/${ey}`;
          }
        }
      }
    }
    const pagoTpl = getWASistemaTpl('constancia_pago');
    const waMsg = pagoTpl
      .replace(/\{nombre\}/g, nombreCompleto)
      .replace(/\{concepto\}/g, conceptoDisplay)
      .replace(/\{materia\}/g, lineaMateria)
      .replace(/\{monto\}/g, montoFmt)
      .replace(/\{fecha\}/g, fechaFmt)
      .replace(/\{recibo\}/g, nroRecibo || '')
      .replace(/\{url\}/g, APP_URL);
    // La constancia siempre lleva el N° de recibo (si la plantilla no tiene {recibo}, se agrega al final)
    const waMsgFinal = reciboEnConstancia(waMsg, pagoTpl, nroRecibo);
    if (WA_CONSTANCIA_PAGO_ACTIVO) enviarConstanciaPago(alFull.telefono, [id], waMsgFinal, { motivo: 'constancia_pago' }).catch(()=>{});
  }

  return { ok: true, id, nro_recibo: nroRecibo, advertencia_duplicado: similaresPrevios.length ? { mensaje: `Ya existe un pago de "${concepto}" para este alumno (${similaresPrevios.map(x => x.nro_recibo || x.id).join(', ')}). Revisá si es un duplicado.`, pagos: similaresPrevios } : null, monto_esperado: montoEsperado, monto_pagado: montoPagado, monto_pendiente: montoPendiente, habilitado_examen: habilitadoExamen, tipo_examen: tipoExamen };
}
app.post('/api/pagos', auth(ADM), (req, res) => {
  try {
    const result = registrarPagoConHabilitacion(req.user.id, req.body);
    res.json(result);
  } catch(e) { res.status(e.status||500).json({ error: e.message }); }
});
// ── PAGOS PENDIENTES POR WHATSAPP (comprobantes de transferencia) ────────────
app.get('/api/pagos/pendientes-wa', auth(ADM), (req, res) => {
  const rows = db.prepare(`
    SELECT p.*, a.nombre as alumno_nombre, a.apellido as alumno_apellido
    FROM pagos_pendientes_wa p LEFT JOIN alumnos a ON p.alumno_id=a.id
    WHERE p.estado='Pendiente' ORDER BY p.fecha DESC
  `).all();
  res.json(rows);
});
// Pre-carga con IA: lee monto/fecha del comprobante (el director SIEMPRE debe verificar contra su cuenta bancaria)
app.post('/api/pagos/pendientes-wa/:id/leer-ia', auth(ADM), async (req, res) => {
  try {
    const pend = db.prepare("SELECT imagen_data, imagen_mime FROM pagos_pendientes_wa WHERE id=?").get(req.params.id);
    if (!pend) return res.status(404).json({ error: 'No encontrado' });
    const datos = await iaLeerComprobante(pend.imagen_data, pend.imagen_mime);
    res.json(datos);
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/pagos/leer-comprobante', auth(ADM), upload.single('archivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Falta el archivo' });
    const base64 = req.file.buffer.toString('base64');
    const datos = await iaLeerComprobante(base64, req.file.mimetype);
    res.json(datos);
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/pagos/pendientes-wa/:id/aprobar', auth(ADM), (req, res) => {
  const { alumno_id, periodo_id, concepto, monto, medio_pago, descuento, fecha_pago, asignacion_id } = req.body;
  if (!alumno_id || !concepto || monto === undefined) return res.status(400).json({ error: 'alumno_id, concepto y monto son obligatorios' });
  try {
    const pend = db.prepare("SELECT * FROM pagos_pendientes_wa WHERE id=? AND estado='Pendiente'").get(req.params.id);
    if (!pend) return res.status(404).json({ error: 'No encontrado o ya resuelto' });

    // Misma logica que el registro manual de pagos: si el concepto es un examen con arancel
    // y se indico la materia (asignacion_id), habilita automaticamente esa materia puntual.
    const result = registrarPagoConHabilitacion(req.user.id, {
      alumno_id, periodo_id, concepto, monto, fecha_pago,
      comprobante: 'Transferencia (comprobante WhatsApp)',
      descuento, medio_pago: medio_pago||'Transferencia', asignacion_id
    });

    db.prepare("UPDATE pagos_pendientes_wa SET estado='Aprobado', pago_id=?, resuelto_por=?, fecha_resolucion=? WHERE id=?")
      .run(result.id, req.user.id, nowStr(), req.params.id);

    audit(req.user.id, 'APROBAR_PAGO_WA', 'pagos_pendientes_wa', req.params.id, { alumno_id, concepto, monto: parseFloat(monto)||0, asignacion_id: asignacion_id||null });

    // Si quien mandó el comprobante por WA usa un número distinto al registrado en la
    // ficha del alumno, avisarle igual ahí (la constancia detallada ya se envió al
    // teléfono de la ficha desde registrarPagoConHabilitacion).
    const alTel = db.prepare('SELECT telefono FROM alumnos WHERE id=?').get(alumno_id)?.telefono;
    if (pend.numero && normalizarTelefono(pend.numero) !== normalizarTelefono(alTel||'')) {
      const montoFmt = 'Gs. '+Number(parseFloat(monto)||0).toLocaleString('es-PY');
      if (WA_ACUSE_COMPROBANTE_ACTIVO) enviarWA(pend.numero, `¡Buenas noticias! ✅ Su pago de *${concepto}* por *${montoFmt}* fue verificado y registrado correctamente. Gracias por su transferencia.`, 'pago_aprobado').catch(()=>{});
    }

    res.json({ ok: true, id: result.id, nro_recibo: result.nro_recibo, habilitado_examen: result.habilitado_examen, tipo_examen: result.tipo_examen });
  } catch(e) { res.status(e.status||500).json({ error: e.message }); }
});
app.post('/api/pagos/pendientes-wa/:id/rechazar', auth(ADM), (req, res) => {
  const { motivo } = req.body;
  try {
    const pend = db.prepare("SELECT * FROM pagos_pendientes_wa WHERE id=? AND estado='Pendiente'").get(req.params.id);
    if (!pend) return res.status(404).json({ error: 'No encontrado o ya resuelto' });

    db.prepare("UPDATE pagos_pendientes_wa SET estado='Rechazado', resuelto_por=?, fecha_resolucion=? WHERE id=?")
      .run(req.user.id, nowStr(), req.params.id);
    audit(req.user.id, 'RECHAZAR_PAGO_WA', 'pagos_pendientes_wa', req.params.id, { motivo });

    if (WA_ACUSE_COMPROBANTE_ACTIVO) enviarWA(pend.numero, `No pudimos verificar su comprobante de transferencia. 🙏${motivo ? '\nMotivo: '+motivo : ''}\n\nPor favor, comuníquese con el Instituto o envíe nuevamente una imagen clara del comprobante.`, 'pago_rechazado').catch(()=>{});

    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/pagos/:id', auth(ADM), (req, res) => {
  try {
    const { concepto, monto, fecha_pago, medio_pago, comprobante } = req.body;
    const p = db.prepare('SELECT * FROM pagos WHERE id=?').get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Pago no encontrado' });
    if (p.estado === 'Anulado') return res.status(400).json({ error: `El recibo ${p.nro_recibo || ''} está anulado y no se puede editar.` });
    const nuevo = { concepto: concepto || p.concepto, monto: parseFloat(monto) || p.monto, fecha_pago: fecha_pago || p.fecha_pago, medio_pago: medio_pago || p.medio_pago, comprobante: comprobante || null };
    db.transaction(() => {
      db.prepare('UPDATE pagos SET concepto=?,monto=?,fecha_pago=?,medio_pago=?,comprobante=? WHERE id=?')
        .run(nuevo.concepto, nuevo.monto, nuevo.fecha_pago, nuevo.medio_pago, nuevo.comprobante, req.params.id);
      // Historial: cada campo que cambió queda con su valor anterior y el nuevo, quién y cuándo
      for (const c of ['concepto', 'monto', 'fecha_pago', 'medio_pago', 'comprobante']) {
        if (String(p[c] ?? '') !== String(nuevo[c] ?? '')) registrarHistorial(db, { pago_id: p.id, nro_recibo: p.nro_recibo, usuario_id: req.user.id, accion: 'editado', campo: c, antes: p[c], despues: nuevo[c] });
      }
    })();
    audit(req.user.id,'EDIT','pagos',req.params.id,{recibo:p.nro_recibo,antes:{concepto:p.concepto,monto:p.monto,fecha_pago:p.fecha_pago},despues:{concepto:nuevo.concepto,monto:nuevo.monto,fecha_pago:nuevo.fecha_pago}});
    res.json({ ok: true, nro_recibo: p.nro_recibo });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Si la plantilla de la constancia no trae {recibo}, el N° de recibo se agrega al detalle (debajo de la fecha) o, si no hay detalle, al final
function reciboEnConstancia(msg, tpl, nro, plural) {
  if (!nro || tpl.includes('{recibo}')) return msg;
  const etiqueta = plural ? 'Recibos N°' : 'Recibo N°';
  return /• Fecha:[^\n]*/.test(msg) ? msg.replace(/• Fecha:[^\n]*/, m => `${m}\n• ${etiqueta}: ${nro}`) : msg + `\n\n🧾 *${etiqueta}:* ${nro}`;
}
// Reenvía la constancia de un pago YA registrado (con su N° de recibo y su fecha real), sin crear un pago nuevo. Solo director.
app.post('/api/pagos/:id/reenviar-constancia', auth(ADM), async (req, res) => {
  try {
    const p = db.prepare('SELECT * FROM pagos WHERE id=?').get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Pago no encontrado' });
    if (p.estado === 'Anulado') return res.status(400).json({ error: `El recibo ${p.nro_recibo || ''} está anulado.` });
    const al = db.prepare('SELECT nombre, apellido, telefono FROM alumnos WHERE id=?').get(p.alumno_id);
    const destino = String((req.body && req.body.telefono) || '').trim() || al?.telefono; // opcional: otro número (para que el director pruebe con el suyo)
    const esPrueba = !!(req.body && String(req.body.telefono || '').trim());
    if (!destino) return res.status(400).json({ error: 'El alumno no tiene teléfono registrado' });
    const APP_URL = process.env.APP_URL || 'https://its-sistema-production.up.railway.app/';
    const MESES_CUOTA = ['','Marzo','Abril','Mayo','Junio','Julio','Agosto','Setiembre','Octubre','Noviembre','Diciembre'];
    const conceptoDisplay = String(p.concepto || '').replace(/^Cuota (\d+)$/i, (_, n) => MESES_CUOTA[parseInt(n)] ? `Cuota ${n} — ${MESES_CUOTA[parseInt(n)]}` : p.concepto);
    let lineaMateria = '';
    if (p.asignacion_id) {
      const asig = db.prepare('SELECT m.nombre as materia_nombre FROM asignaciones a JOIN materias m ON a.materia_id=m.id WHERE a.id=?').get(p.asignacion_id);
      if (asig?.materia_nombre) lineaMateria = `\n• Materia: ${asig.materia_nombre}`;
    }
    const pagoTpl = getWASistemaTpl('constancia_pago');
    const waMsg = pagoTpl
      .replace(/\{nombre\}/g, `${al.nombre} ${al.apellido}`.trim())
      .replace(/\{concepto\}/g, conceptoDisplay)
      .replace(/\{materia\}/g, lineaMateria)
      .replace(/\{monto\}/g, 'Gs. ' + Number(p.monto || 0).toLocaleString('es-PY'))
      .replace(/\{fecha\}/g, String(p.fecha_pago || '').split('-').reverse().join('/'))
      .replace(/\{recibo\}/g, p.nro_recibo || '')
      .replace(/\{url\}/g, APP_URL);
    const waMsgFinal = reciboEnConstancia(waMsg, pagoTpl, p.nro_recibo);
    const r = await enviarConstanciaPago(destino, [p.id], waMsgFinal, { motivo: esPrueba ? 'constancia_pago_prueba' : 'constancia_pago_reenvio', por: req.user.id });
    audit(req.user.id, 'REENVIAR_CONSTANCIA', 'pagos', p.id, { recibo: p.nro_recibo, enviado: !!r.ok, modo: r.modo, prueba: esPrueba });
    res.json({ ok: !!r.ok, nro_recibo: p.nro_recibo, modo: r.modo, estado: r.ok ? 'enviado' : (r.sinConfirmar ? 'sin_confirmar' : 'fallido'), error: r.ok ? undefined : r.error });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Vista previa de la constancia (imagen PNG) de un pago, para el director
app.get('/api/pagos/:id/constancia.png', auth(ADM), (req, res) => {
  try {
    const lib = constanciaImg();
    if (!lib) return res.status(503).json({ error: 'La imagen de constancia no está disponible en este servidor' });
    const p = db.prepare('SELECT id FROM pagos WHERE id=?').get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Pago no encontrado' });
    const d = datosConstancia(db, [p.id]);
    res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }).send(Buffer.from(lib.generarConstanciaPNG(d)));
  } catch(e) { res.status(500).json({ error: e.message }); }
});


// Buscar un pago por su N° de recibo (acepta "R-000123", "R123" o "123"): datos, quién lo registró y todo su historial
app.get('/api/pagos/recibo/:nro', auth(ADM), (req, res) => {
  try {
    const crudo = String(req.params.nro || '').trim().toUpperCase();
    const num = parseInt(crudo.replace(/\D/g, ''), 10);
    if (!num) return res.status(400).json({ error: 'Número de recibo inválido' });
    const nro = fmtRecibo(num);
    const p = db.prepare('SELECT * FROM pagos WHERE nro_recibo=?').get(nro);
    const hist = db.prepare('SELECT * FROM pagos_historial WHERE nro_recibo=? ORDER BY fecha, rowid').all(nro);
    if (!p && !hist.length) return res.status(404).json({ error: `No existe el recibo ${nro}` });
    const al = p ? db.prepare('SELECT id,nombre,apellido,ci,telefono FROM alumnos WHERE id=?').get(p.alumno_id) : null;
    res.json({ nro_recibo: nro, pago: p || null, alumno: al || null, registrado_por_nombre: p ? nombreUsuario(db, p.registrado_por) : null,
      anulado_por_nombre: p ? nombreUsuario(db, p.anulado_por) : null, historial: hist, eliminado: !p });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
// Posibles duplicados (mismo alumno + concepto [+ materia] pagado más de una vez) para que el director los revise
app.get('/api/pagos/duplicados', auth(ADM), (req, res) => {
  try { const grupos = listarDuplicados(db); res.json({ total: grupos.length, probables: grupos.filter(g => g.probable).length, grupos }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/pagos/duplicados/revisar', auth(ADM), (req, res) => {
  try {
    const { clave, nota } = req.body || {};
    if (!clave) return res.status(400).json({ error: 'clave requerida' });
    db.prepare('INSERT OR REPLACE INTO pagos_dup_revisados (clave,revisado_por,fecha,nota) VALUES (?,?,?,?)').run(clave, req.user.id, horaPY(), nota || null);
    audit(req.user.id, 'PAGO_DUPLICADO_REVISADO', 'pagos', clave, { nota: nota || null });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
// ANULAR (ya no se borra): el pago queda con su número, el motivo, quién y cuándo. Solo el director.
app.delete('/api/pagos/:id', auth(ADM), (req, res) => {
  try {
    const motivo = String((req.body && req.body.motivo) || req.query.motivo || '').trim();
    if (motivo.length < 5) return res.status(400).json({ error: 'Indicá el motivo de la anulación (mínimo 5 caracteres).' });
    const p = db.prepare('SELECT * FROM pagos WHERE id=?').get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Pago no encontrado' });
    if (p.estado === 'Anulado') return res.status(400).json({ error: `El recibo ${p.nro_recibo || ''} ya está anulado.` });
    db.transaction(() => {
      db.prepare("UPDATE pagos SET estado='Anulado', anulado_por=?, anulado_en=?, anulado_motivo=? WHERE id=?").run(req.user.id, horaPY(), motivo, p.id);
      registrarHistorial(db, { pago_id: p.id, nro_recibo: p.nro_recibo, usuario_id: req.user.id, accion: 'anulado', campo: 'estado', antes: p.estado, despues: 'Anulado', motivo });
    })();
    // Si el pago era de un examen con arancel vinculado a una materia, se quita la habilitación creada por ese pago
    if (p.asignacion_id && p.alumno_id) {
      const ARANCEL_TIPO_MAP = {
        'Examen Parcial Recuperatorio': 'parcial_recuperatorio',
        'Examen Final Ordinario':       'final_ord',
        'Examen Final Recuperatorio':   'final_recuperatorio',
        'Examen Final Complementario':  'complementario',
        'Examen Final Extraordinario':  'extraordinario',
      };
      const tipoExamen = ARANCEL_TIPO_MAP[p.concepto] || null;
      if (tipoExamen) {
        db.prepare("DELETE FROM habilitaciones_examen WHERE alumno_id=? AND asignacion_id=? AND tipo_examen=? AND motivo LIKE 'Habilitado por pago de%'")
          .run(p.alumno_id, p.asignacion_id, tipoExamen);
      }
    }
    audit(req.user.id,'ANULAR_PAGO','pagos',p.id,{recibo:p.nro_recibo,concepto:p.concepto,monto:p.monto,motivo});
    res.json({ ok: true, nro_recibo: p.nro_recibo });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── RESUMEN FINANCIERO MENSUAL ───────────────────────────────────────────────
app.get('/api/finanzas/resumen', auth(ADM), (req, res) => {
  try {
    const { mes, anio, carrera_id, medio_pago } = req.query;
    const hoy = nowSys();
    const m = parseInt(mes) || (hoy.getMonth() + 1);
    const a = parseInt(anio) || hoy.getFullYear();
    const desde = `${a}-${String(m).padStart(2,'0')}-01`;
    const hasta = `${a}-${String(m).padStart(2,'0')}-${new Date(a, m, 0).getDate()}`;

    // ── INGRESOS: pagos del mes ──────────────────────────────────────────────
    let pagosWhere = "WHERE p.estado='Pagado' AND p.fecha_pago>=? AND p.fecha_pago<=?";
    const pagosParams = [desde, hasta];
    if (carrera_id) { pagosWhere += ' AND al.carrera_id=?'; pagosParams.push(carrera_id); }
    if (medio_pago) { pagosWhere += ' AND p.medio_pago=?'; pagosParams.push(medio_pago); }

    const pagos = db.prepare(`
      SELECT p.id, p.fecha_pago as fecha, p.concepto, p.monto, p.medio_pago,
        al.nombre as alumno_nombre, al.apellido as alumno_apellido,
        c.nombre as carrera_nombre
      FROM pagos p
      LEFT JOIN alumnos al ON p.alumno_id = al.id
      LEFT JOIN carreras c ON al.carrera_id = c.id
      ${pagosWhere}
      ORDER BY p.fecha_pago DESC
    `).all(...pagosParams);

    const totalIngresos = pagos.reduce((s, p) => s + (p.monto || 0), 0);

    // ── EGRESOS: honorarios del mes ──────────────────────────────────────────
    const honorarios = db.prepare(`
      SELECT h.id, h.fecha, h.monto, h.tipo, h.estado,
        u.nombre as docente_nombre, u.apellido as docente_apellido,
        m.nombre as materia_nombre, ca.nombre as carrera_nombre
      FROM honorarios h
      LEFT JOIN docentes d ON h.docente_id = d.id
      LEFT JOIN usuarios u ON d.usuario_id = u.id
      LEFT JOIN asignaciones a ON h.asignacion_id = a.id
      LEFT JOIN materias m ON a.materia_id = m.id
      LEFT JOIN cursos cu ON a.curso_id = cu.id
      LEFT JOIN carreras ca ON cu.carrera_id = ca.id
      WHERE h.fecha>=? AND h.fecha<=? AND h.estado!='anulado'
      ORDER BY h.fecha DESC
    `).all(desde, hasta);

    const totalEgresos = honorarios.reduce((s, h) => s + (h.monto || 0), 0);

    // ── HONORARIOS ACUMULADOS: clases reales donde el docente pasó asistencia ──
    // Cuenta fechas DISTINTAS de asistencia por asignación en el mes consultado
    const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
    let estimadoHonorarios = 0;
    let clasesEstimadas = [];
    if (periodo) {
      const filas = db.prepare(`
        SELECT a.id as asig_id,
          u.nombre as docente_nombre, u.apellido as docente_apellido,
          m.nombre as materia_nombre,
          COUNT(DISTINCT at2.fecha) as clases,
          COALESCE(ar.monto, 80000) as monto_por_clase
        FROM asignaciones a
        LEFT JOIN docentes d ON a.docente_id = d.id
        LEFT JOIN usuarios u ON d.usuario_id = u.id
        LEFT JOIN materias m ON a.materia_id = m.id
        LEFT JOIN aranceles ar ON ar.tipo='honorario' AND ar.activo=1
        LEFT JOIN asistencia at2 ON at2.asignacion_id = a.id
          AND at2.fecha >= ? AND at2.fecha <= ?
        WHERE a.periodo_id=?
        GROUP BY a.id
        HAVING clases > 0
      `).all(desde, hasta, periodo.id);

      filas.forEach(fila => {
        const monto = fila.clases * (fila.monto_por_clase || 80000);
        estimadoHonorarios += monto;
        clasesEstimadas.push({
          docente: `${fila.docente_apellido||''}, ${fila.docente_nombre||''}`,
          materia: fila.materia_nombre,
          dia: '—',
          clases: fila.clases,
          monto_por_clase: fila.monto_por_clase || 80000,
          total: monto
        });
      });
    }

    // ── MEDIOS DE PAGO disponibles ───────────────────────────────────────────
    const medios = db.prepare("SELECT DISTINCT medio_pago FROM pagos WHERE medio_pago IS NOT NULL ORDER BY medio_pago").all().map(r => r.medio_pago);

    // ── MOVIMIENTOS EXTRA del mes ─────────────────────────────────────────────
    const movExtras = db.prepare(`
      SELECT * FROM movimientos_extra
      WHERE fecha >= ? AND fecha <= ?
      ORDER BY fecha DESC
    `).all(desde, hasta);
    const totalIngresosExtra = movExtras.filter(r=>r.tipo==='ingreso').reduce((s,r)=>s+(r.monto||0),0);
    const totalEgresosExtra  = movExtras.filter(r=>r.tipo==='egreso').reduce((s,r)=>s+(r.monto||0),0);
    const totalIngresosTotal = totalIngresos + totalIngresosExtra;
    const totalEgresosTotal  = totalEgresos  + totalEgresosExtra;

    res.json({
      mes: m, anio: a, desde, hasta,
      ingresos: { total: totalIngresosTotal, detalle: pagos },
      egresos: { total: totalEgresosTotal, detalle: honorarios },
      estimado_honorarios: { total: estimadoHonorarios, detalle: clasesEstimadas },
      movimientos_extra: movExtras,
      ingresos_extra: totalIngresosExtra,
      egresos_extra: totalEgresosExtra,
      balance: totalIngresosTotal - totalEgresosTotal,
      balance_estimado: totalIngresosTotal - estimadoHonorarios,
      alerta_egresos: totalEgresosTotal > totalIngresosTotal * 0.8,
      medios_disponibles: medios
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── MOVIMIENTOS EXTRA (ingresos/costos adicionales) ──────────────────────────
app.get('/api/movimientos-extra', auth(ADM), (req, res) => {
  try {
    const { desde, hasta, tipo } = req.query;
    let where = '1=1';
    const params = [];
    if (desde) { where += ' AND fecha >= ?'; params.push(desde); }
    if (hasta) { where += ' AND fecha <= ?'; params.push(hasta); }
    if (tipo)  { where += ' AND tipo = ?';   params.push(tipo);  }
    res.json(db.prepare(`SELECT * FROM movimientos_extra WHERE ${where} ORDER BY fecha DESC, created_at DESC`).all(...params));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/movimientos-extra', auth(ADM), (req, res) => {
  try {
    const { tipo, monto, descripcion, fecha, categoria, referencia, observacion } = req.body;
    if (!tipo || !['ingreso','egreso'].includes(tipo)) return res.status(400).json({ error: 'tipo inválido' });
    if (!monto || isNaN(monto) || monto <= 0) return res.status(400).json({ error: 'monto inválido' });
    if (!descripcion?.trim()) return res.status(400).json({ error: 'descripcion requerida' });
    if (!fecha) return res.status(400).json({ error: 'fecha requerida' });
    const id = 'mx_'+Date.now()+'_'+Math.random().toString(36).slice(2,5);
    db.prepare(`INSERT INTO movimientos_extra (id,tipo,monto,descripcion,fecha,categoria,referencia,observacion,registrado_por)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(id, tipo, parseFloat(monto), descripcion.trim(), fecha, categoria||'Otro', referencia||null, observacion||null, req.user?.id||null);
    audit(req.user?.id, 'crear_movimiento_extra', 'movimientos_extra', id, `${tipo}: Gs. ${monto} — ${descripcion}`);
    res.json({ ok: true, id });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/movimientos-extra/:id', auth(ADM), (req, res) => {
  try {
    db.prepare('DELETE FROM movimientos_extra WHERE id=?').run(req.params.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Deudores — alumnos sin pago de matrícula o cuotas en el período activo
app.get('/api/pagos/deudores', auth(ADM), (req, res) => {
  const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
  if (!periodo) return res.json([]);
  const { concepto } = req.query;
  const conc = concepto || 'Matrícula';
  res.json(db.prepare(`
    SELECT al.id,COALESCE(al.nombre,u.nombre) as nombre,COALESCE(al.apellido,u.apellido) as apellido,
      COALESCE(al.ci,u.ci) as ci,al.telefono,c.nombre as carrera_nombre
    FROM alumnos al
    JOIN carreras c ON al.carrera_id=c.id
    LEFT JOIN usuarios u ON al.usuario_id=u.id
    WHERE al.estado='Activo'
      AND al.id NOT IN (
        SELECT alumno_id FROM pagos WHERE periodo_id=? AND concepto LIKE ? AND estado='Pagado'
      )
    ORDER BY COALESCE(al.apellido,u.apellido)`).all(periodo.id, `%${conc}%`));
});

// Becas y descuentos
app.get('/api/becas', auth(['director','docente']), (req, res) => {
  const { alumno_id } = req.query;
  let where = ''; const params = [];
  if (alumno_id) { where = ' WHERE b.alumno_id=?'; params.push(alumno_id); }
  res.json(db.prepare(`
    SELECT b.*,(SELECT TRIM(COALESCE(x.nombre,'')||' '||COALESCE(x.apellido,'')) FROM usuarios x WHERE x.id=b.autorizado_por) as autorizado_por_nombre,COALESCE(al.nombre,u.nombre) as alumno_nombre,COALESCE(al.apellido,u.apellido) as alumno_apellido,
      COALESCE(al.ci,u.ci) as alumno_ci,
      c.nombre as carrera_nombre, cu.anio as curso_anio
    FROM becas b
    JOIN alumnos al ON b.alumno_id=al.id
    LEFT JOIN usuarios u ON al.usuario_id=u.id
    LEFT JOIN carreras c ON al.carrera_id=c.id
    LEFT JOIN cursos cu ON al.curso_id=cu.id
    ${where} ORDER BY b.fecha_inicio DESC`).all(...params));
});
app.post('/api/becas', auth(ADM), (req, res) => {
  const { alumno_id, tipo, porcentaje, monto_fijo, descripcion, fecha_inicio, fecha_fin } = req.body;
  const id = 'bc_' + Date.now();
  db.prepare('INSERT INTO becas (id,alumno_id,tipo,porcentaje,monto_fijo,descripcion,fecha_inicio,fecha_fin,activa) VALUES (?,?,?,?,?,?,?,?,1)').run(id,alumno_id,tipo,porcentaje||null,monto_fijo||null,descripcion,fecha_inicio,fecha_fin||null);
  // El número de beca (BEC-2026-0001) lo asigna la base; acá se anota quién la autorizó y cuándo
  db.prepare('UPDATE becas SET autorizado_por=?, autorizado_en=? WHERE id=?').run(req.user.id, horaPY(), id);
  const numeroBeca = db.prepare('SELECT numero FROM becas WHERE id=?').get(id)?.numero || null;
  audit(req.user.id, 'BECA', 'becas', id, { numero: numeroBeca, alumno_id, tipo, porcentaje: porcentaje || null, monto_fijo: monto_fijo || null });
  res.json({ id, numero: numeroBeca });
});
app.put('/api/becas/:id', auth(ADM), (req, res) => {
  const { tipo, porcentaje, monto_fijo, descripcion, fecha_inicio, fecha_fin, activa } = req.body;
  db.prepare('UPDATE becas SET tipo=?,porcentaje=?,monto_fijo=?,descripcion=?,fecha_inicio=?,fecha_fin=?,activa=? WHERE id=?').run(tipo,porcentaje||null,monto_fijo||null,descripcion,fecha_inicio,fecha_fin||null,activa?1:0,req.params.id);
  res.json({ ok: true });
});
app.delete('/api/becas/:id', auth(ADM), (req, res) => {
  const b = db.prepare('SELECT * FROM becas WHERE id=?').get(req.params.id);
  db.prepare('DELETE FROM becas WHERE id=?').run(req.params.id);
  if (b) audit(req.user.id, 'BECA_ELIMINADA', 'becas', b.id, { numero: b.numero, alumno_id: b.alumno_id, tipo: b.tipo, porcentaje: b.porcentaje, monto_fijo: b.monto_fijo }); // queda la huella de qué beca se quitó y quién
  res.json({ ok: true });
});

// ── DASHBOARD ─────────────────────────────────────────────────────────────────
app.get('/api/dashboard', auth(), (req, res) => {
  const hoy = nowDate();
  const sede = req.user.sede || 'pjc';
  const data = db.transaction(() => {
    const periodo = db.prepare('SELECT id,nombre FROM periodos WHERE activo=1').get();
    return {
      total_alumnos:  db.prepare("SELECT COUNT(*) as n FROM alumnos al LEFT JOIN carreras c ON al.carrera_id=c.id WHERE al.estado='Activo' AND (c.sede_id=? OR al.carrera_id IS NULL)").get(sede).n,
      total_docentes: db.prepare("SELECT COUNT(*) as n FROM usuarios u JOIN docentes d ON u.id=d.usuario_id WHERE u.rol='docente' AND u.activo=1 AND d.sede_id=?").get(sede).n,
      total_pagos_mes: db.prepare("SELECT COUNT(*) as n FROM pagos p JOIN alumnos al ON p.alumno_id=al.id LEFT JOIN carreras c ON al.carrera_id=c.id WHERE strftime('%Y-%m',p.fecha_pago)=strftime('%Y-%m','now') AND p.estado='Pagado' AND (c.sede_id=? OR al.carrera_id IS NULL)").get(sede).n,
      total_carreras: db.prepare("SELECT COUNT(*) as n FROM carreras WHERE activa=1 AND sede_id=?").get(sede).n,
      total_cursos:   db.prepare("SELECT COUNT(*) as n FROM cursos cu JOIN carreras ca ON cu.carrera_id=ca.id WHERE cu.activo=1 AND ca.sede_id=?").get(sede).n,
      periodo_activo: periodo?.nombre || 'Sin período activo',
      aprobados:      db.prepare("SELECT COUNT(*) as n FROM notas n JOIN alumnos al ON n.alumno_id=al.id LEFT JOIN carreras c ON al.carrera_id=c.id WHERE n.estado='Aprobado' AND (c.sede_id=? OR al.carrera_id IS NULL)").get(sede).n,
      reprobados:     db.prepare("SELECT COUNT(*) as n FROM notas n JOIN alumnos al ON n.alumno_id=al.id LEFT JOIN carreras c ON al.carrera_id=c.id WHERE n.estado='Reprobado' AND (c.sede_id=? OR al.carrera_id IS NULL)").get(sede).n,
      examenes_hoy:   periodo ? db.prepare("SELECT COUNT(*) as n FROM examenes e JOIN asignaciones a ON e.asignacion_id=a.id JOIN cursos cu ON a.curso_id=cu.id JOIN carreras ca ON cu.carrera_id=ca.id WHERE e.fecha=? AND e.periodo_id=? AND ca.sede_id=?").get(hoy, periodo.id, sede).n : 0,
      deudores:       periodo ? db.prepare("SELECT COUNT(*) as n FROM alumnos al LEFT JOIN carreras c ON al.carrera_id=c.id WHERE al.estado='Activo' AND (c.sede_id=? OR al.carrera_id IS NULL) AND al.id NOT IN (SELECT alumno_id FROM pagos WHERE periodo_id=? AND concepto LIKE '%Matrícula%')").get(sede, periodo.id).n : 0,
      por_carrera:    db.prepare("SELECT c.nombre,COUNT(a.id) as total FROM carreras c LEFT JOIN alumnos a ON c.id=a.carrera_id AND a.estado='Activo' WHERE c.activa=1 AND c.sede_id=? GROUP BY c.id ORDER BY total DESC").all(sede),
      avisos:         db.prepare("SELECT id,titulo,contenido,tipo,fijado,fecha_creacion,categoria,destinatario FROM avisos WHERE activo=1 AND sede_id=? ORDER BY fijado DESC,fecha_creacion DESC LIMIT 5").all(sede),
      proximos_examenes: periodo ? db.prepare(`
        SELECT e.fecha,e.hora,e.tipo,m.nombre as materia,ca.nombre as carrera,cu.anio,cu.division
        FROM examenes e JOIN asignaciones a ON e.asignacion_id=a.id
        JOIN materias m ON a.materia_id=m.id JOIN cursos cu ON a.curso_id=cu.id
        JOIN carreras ca ON cu.carrera_id=ca.id
        WHERE e.fecha>=? AND e.periodo_id=? AND ca.sede_id=? ORDER BY e.fecha,e.hora LIMIT 5`).all(hoy, periodo.id, sede) : []
    };
  })();
  res.json(data);
});

// ── EXPORT EXCEL GENÉRICO ─────────────────────────────────────────────────────
app.get('/api/export/:tabla', auth(ADM), async (req, res) => {
  const tablas = {
    alumnos: `SELECT COALESCE(al.apellido,u.apellido) as Apellido,COALESCE(al.nombre,u.nombre) as Nombre,
      COALESCE(al.ci,u.ci) as CI,al.matricula as Matricula,c.nombre as Carrera,
      cu.anio as Año,cu.division as Division,al.estado as Estado,al.telefono as Telefono,al.fecha_ingreso as Ingreso
      FROM alumnos al JOIN carreras c ON al.carrera_id=c.id
      LEFT JOIN cursos cu ON al.curso_id=cu.id LEFT JOIN usuarios u ON al.usuario_id=u.id
      ORDER BY c.nombre,COALESCE(al.apellido,u.apellido)`,
    docentes: `SELECT u.apellido as Apellido,u.nombre as Nombre,d.titulo as Titulo,
      d.especialidad as Especialidad,u.email as Email,u.ci as CI,d.telefono as Telefono
      FROM docentes d JOIN usuarios u ON d.usuario_id=u.id ORDER BY u.apellido`,
    pagos: `SELECT COALESCE(al.apellido,u.apellido) as Apellido,COALESCE(al.nombre,u.nombre) as Nombre,
      c.nombre as Carrera,p.concepto as Concepto,p.monto as Monto,p.fecha_pago as Fecha,
      p.estado as Estado,p.comprobante as Comprobante
      FROM pagos p JOIN alumnos al ON p.alumno_id=al.id JOIN carreras c ON al.carrera_id=c.id
      LEFT JOIN usuarios u ON al.usuario_id=u.id ORDER BY p.fecha_pago DESC`,
    notas: `SELECT COALESCE(al.apellido,u.apellido) as Apellido,COALESCE(al.nombre,u.nombre) as Nombre,
      ca.nombre as Carrera,m.nombre as Materia,
      n.tp1 as TP1,n.tp2 as TP2,n.tp3 as TP3,n.tp4 as TP4,n.tp5 as TP5,n.tp_total as TotalTPs,
      n.parcial as Parcial,n.parcial_recuperatorio as ParcialRecup,
      n.final_ord as FinalOrd,n.final_recuperatorio as FinalRecup,n.complementario as Complementario,
      n.extraordinario as Extraordinario,
      n.puntaje_total as Puntaje,n.nota_final as Nota,n.estado as Estado
      FROM notas n JOIN alumnos al ON n.alumno_id=al.id JOIN asignaciones a ON n.asignacion_id=a.id
      JOIN materias m ON a.materia_id=m.id JOIN cursos cu ON a.curso_id=cu.id JOIN carreras ca ON cu.carrera_id=ca.id
      LEFT JOIN usuarios u ON al.usuario_id=u.id ORDER BY ca.nombre,m.nombre,COALESCE(al.apellido,u.apellido)`,
    deudores: `SELECT COALESCE(al.apellido,u.apellido) as Apellido,COALESCE(al.nombre,u.nombre) as Nombre,
      COALESCE(al.ci,u.ci) as CI,al.telefono as Telefono,c.nombre as Carrera
      FROM alumnos al JOIN carreras c ON al.carrera_id=c.id LEFT JOIN usuarios u ON al.usuario_id=u.id
      WHERE al.estado='Activo' AND al.id NOT IN (SELECT alumno_id FROM pagos WHERE periodo_id=(SELECT id FROM periodos WHERE activo=1) AND concepto LIKE '%Matrícula%' AND estado='Pagado')
      ORDER BY c.nombre,COALESCE(al.apellido,u.apellido)`,
  };
  const sql = tablas[req.params.tabla];
  if (!sql) return res.status(404).json({ error: 'Tabla no disponible' });
  try {
    const rows = db.prepare(sql).all();
    const buf = await excelBuffer([{ nombre: req.params.tabla, filas: rows }]);
    res.setHeader('Content-Disposition', `attachment; filename="ITS_${req.params.tabla}_${nowDate()}.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Plantilla Excel para importar exámenes
// Calendario de exámenes en PDF, generado en el servidor. Filtros opcionales: periodo_id, desde, hasta, tipo, carrera_id.
app.get('/api/examenes/calendario.pdf', auth(ADM), async (req, res) => {
  try {
    const { periodo_id, desde, hasta, tipo, carrera_id } = req.query;
    const sede = req.user.sede || 'pjc';
    let where = 'WHERE ca.sede_id=?'; const params = [sede];
    if (periodo_id) { where += ' AND e.periodo_id=?'; params.push(periodo_id); }
    if (desde) { where += ' AND e.fecha>=?'; params.push(desde); }
    if (hasta) { where += ' AND e.fecha<=?'; params.push(hasta); }
    if (tipo) { where += ' AND e.tipo=?'; params.push(tipo); }
    if (carrera_id) { where += ' AND ca.id=?'; params.push(carrera_id); }
    const rows = db.prepare(`
      SELECT e.fecha, e.hora, e.tipo, m.nombre as materia, ca.nombre as carrera, cu.anio, cu.division,
        COALESCE(u.apellido,'') as dape, COALESCE(u.nombre,'') as dnom
      FROM examenes e
      JOIN asignaciones a ON e.asignacion_id=a.id JOIN materias m ON a.materia_id=m.id
      JOIN cursos cu ON a.curso_id=cu.id JOIN carreras ca ON cu.carrera_id=ca.id
      LEFT JOIN docentes d ON a.docente_id=d.id LEFT JOIN usuarios u ON d.usuario_id=u.id
      ${where} ORDER BY e.fecha, e.hora, ca.nombre, cu.anio`).all(...params);
    const DIAS = ['Domingo','Lunes','Martes','Miércoles','Jueves','Viernes','Sábado'];
    const filas = rows.map(r => [
      DIAS[new Date(r.fecha + 'T12:00:00Z').getUTCDay()], fmtDMY(r.fecha), r.hora || '',
      r.carrera + ' ' + r.anio + '°' + (r.division && r.division !== 'U' ? ' ' + r.division : ''),
      r.materia, (r.dape + ' ' + r.dnom).trim(),
    ]);
    const buf = await pdfTabla({
      titulo: 'Calendario de exámenes',
      subtitulo: 'Instituto Técnico Superior Santísima Trinidad · ' + filas.length + ' exámenes' + (desde || hasta ? ' · ' + (desde ? fmtDMY(desde) : '…') + ' al ' + (hasta ? fmtDMY(hasta) : '…') : ''),
      columnas: [{ t: 'Día', w: 62 }, { t: 'Fecha', w: 62 }, { t: 'Hora', w: 42 }, { t: 'Carrera / curso', w: 190 }, { t: 'Materia', w: 240 }, { t: 'Docente', w: 160 }],
      filas, pie: 'Generado el ' + fmtDMY(nowDate()),
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="calendario_examenes.pdf"');
    res.send(buf);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/examenes/plantilla', auth(ADM), async (req, res) => {
  const asigs = db.prepare(`
    SELECT a.id as asignacion_id, m.nombre as materia, m.codigo,
      ca.nombre as carrera, cu.anio, cu.division
    FROM asignaciones a
    JOIN materias m ON a.materia_id=m.id
    JOIN cursos cu ON a.curso_id=cu.id
    JOIN carreras ca ON cu.carrera_id=ca.id
    ORDER BY ca.nombre, cu.anio, m.nombre LIMIT 5`).all();
  const rows = asigs.map(a => ({
    asignacion_id: a.asignacion_id,
    materia: a.materia,
    carrera: a.carrera,
    anio: a.anio,
    division: a.division,
    tipo: 'Parcial',
    fecha: nowDate(),
    hora: '19:00',
    observacion: ''
  }));
  if (!rows.length) rows.push({ asignacion_id:'PEGAR_ID_ASIGNACION', materia:'Ejemplo', carrera:'', anio:1, division:'U', tipo:'Parcial', fecha:'2026-05-10', hora:'19:00', observacion:'' });
  const buf = await excelBuffer([{ nombre: 'Examenes', filas: rows }]);
  res.setHeader('Content-Disposition','attachment; filename="plantilla_examenes_ITS.xlsx"');
  res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
});

// Obtener un examen por ID — debe ir DESPUÉS de todas las rutas estáticas /api/examenes/algo
app.get('/api/examenes/:id', auth(), (req, res) => {
  try {
    const e = db.prepare(`
      SELECT e.id, e.asignacion_id, e.tipo, e.fecha, e.hora, e.aula, e.periodo_id, e.acta_nro,
        e.observacion, e.puntos_max, e.archivo_nombre, e.archivo_tipo,
        (e.archivo_data IS NOT NULL) as tiene_archivo,
        m.nombre as materia_nombre, m.codigo as materia_codigo,
        ca.id as carrera_id, ca.nombre as carrera_nombre,
        cu.id as curso_id, cu.anio as curso_anio, cu.division as curso_division,
        d.id as docente_id,
        u.nombre as docente_nombre, u.apellido as docente_apellido,
        p.nombre as periodo_nombre,
        a.id as asignacion_id, a.turno as asig_turno,
        COALESCE(nc.cnt, 0) as notas_cargadas,
        COALESCE(ac.cnt, 0) as total_alumnos
      FROM examenes e
      LEFT JOIN asignaciones a  ON e.asignacion_id=a.id
      LEFT JOIN materias m      ON a.materia_id=m.id
      LEFT JOIN cursos cu       ON a.curso_id=cu.id
      LEFT JOIN carreras ca     ON cu.carrera_id=ca.id
      LEFT JOIN docentes d      ON a.docente_id=d.id
      LEFT JOIN usuarios u      ON d.usuario_id=u.id
      LEFT JOIN periodos p      ON e.periodo_id=p.id
      LEFT JOIN (SELECT asignacion_id, COUNT(*) as cnt FROM notas GROUP BY asignacion_id) nc
             ON nc.asignacion_id=a.id
      LEFT JOIN (SELECT curso_id, COUNT(*) as cnt FROM alumnos WHERE estado='Activo' GROUP BY curso_id) ac
             ON ac.curso_id=cu.id
      WHERE e.id=?`).get(req.params.id);
    if (!e) return res.status(404).json({ error: 'Examen no encontrado' });
    if (req.user.rol === 'docente') {
      const doc = db.prepare('SELECT id FROM docentes WHERE usuario_id=?').get(req.user.id);
      if (doc && e.docente_id !== doc.id) return res.status(403).json({ error: 'Sin acceso' });
    }
    if (req.user.rol === 'alumno') {
      const al = db.prepare('SELECT carrera_id, curso_id FROM alumnos WHERE usuario_id=?').get(req.user.id);
      if ((al?.carrera_id && e.carrera_id !== al.carrera_id) || (al?.curso_id && e.curso_id !== al.curso_id))
        return res.status(403).json({ error: 'Sin acceso' });
    }
    res.json(e);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Importar exámenes desde Excel — devuelve preview para confirmar
app.post('/api/examenes/importar', auth(ADM), upload.single('archivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No se recibió archivo' });
    const rows = await leerObjetos(req.file.buffer);
    const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
    const preview = [], pendientes = [];
    const TIPOS_OK = ['Parcial','Recuperatorio','Final','Final Recuperatorio','Complementario','Extraordinario'];

    // Para detectar unificaciones: agrupar por fecha+tipo+docente+turno
    const grupoUnif = {}; // key → [asig_ids]

    rows.forEach((row, i) => {
      let asig_id = String(row.asignacion_id||'').trim();
      const tipo = String(row.tipo||'Parcial').trim();
      const fecha = String(row.fecha||row.Fecha||'').trim();
      const hora_col = String(row.hora||row.Hora||'').trim();
      const aula_col = String(row.aula||row.Aula||'').trim();
      const obs_col  = String(row.observacion||row.Observacion||'').trim();

      // Buscar asignación por docente+materia+carrera+año si no hay asig_id
      if (!asig_id) {
        const docNombre = String(row.profesor||row.docente||row.Docente||'').trim();
        const matNombre = String(row.materia||row.materia_nombre||row.Materia||'').trim();
        const carrNombre = String(row.carrera||row.Carrera||'').trim();
        const anioVal   = String(row.anio||row.año||row.Año||'').trim();
        const secVal    = String(row.seccion||row.sección||row.division||'').trim();
        const turnoVal  = String(row.turno||'').trim();
        if (matNombre) {
          const q = db.prepare(`
            SELECT a.id FROM asignaciones a
            JOIN materias m  ON a.materia_id=m.id
            JOIN cursos cu   ON a.curso_id=cu.id
            JOIN carreras ca ON cu.carrera_id=ca.id
            JOIN docentes d  ON a.docente_id=d.id
            JOIN usuarios u  ON d.usuario_id=u.id
            WHERE m.nombre LIKE ?
            ${carrNombre ? `AND ca.nombre LIKE '%${carrNombre.replace(/'/g,"''")}%'` : ''}
            ${anioVal    ? `AND cu.anio=${parseInt(anioVal)||0}` : ''}
            ${secVal     ? `AND cu.division LIKE '%${secVal.replace(/'/g,"''")}%'` : ''}
            ${docNombre  ? `AND (u.apellido LIKE '%${docNombre.replace(/'/g,"''")}%' OR u.nombre LIKE '%${docNombre.replace(/'/g,"''")}%')` : ''}
            ${turnoVal   ? `AND a.turno=${parseInt(turnoVal)||0}` : ''}
            LIMIT 1`).get('%'+matNombre+'%');
          if (q) asig_id = q.id;
        }
      }

      if (!fecha) { preview.push({...row, error:`Fila ${i+2}: fecha obligatoria`}); return; }
      if (!TIPOS_OK.includes(tipo)) { preview.push({...row, error:`Tipo "${tipo}" inválido`}); return; }
      if (!asig_id) { preview.push({...row, error:`Fila ${i+2}: asignación no encontrada`, materia_nombre:row.materia, carrera:row.carrera, tipo, fecha}); return; }

      const asig = db.prepare(`
        SELECT a.*, m.nombre as materia_nombre, ca.nombre as carrera_nombre,
          cu.anio, cu.division, a.turno,
          d.id as docente_id, u.nombre as doc_nombre, u.apellido as doc_apellido
        FROM asignaciones a
        JOIN materias m  ON a.materia_id=m.id
        JOIN cursos cu   ON a.curso_id=cu.id
        JOIN carreras ca ON cu.carrera_id=ca.id
        JOIN docentes d  ON a.docente_id=d.id
        JOIN usuarios u  ON d.usuario_id=u.id
        WHERE a.id=?`).get(asig_id);

      if (!asig) { preview.push({...row, error:`Fila ${i+2}: asignación no encontrada`, tipo, fecha}); return; }

      // Detectar duplicado exacto (misma asignación+tipo+fecha ya existe en BD)
      const yaExiste = db.prepare('SELECT id FROM examenes WHERE asignacion_id=? AND tipo=? AND fecha=?').get(asig_id, tipo, fecha);
      // Detectar conflicto de docente (mismo docente, fecha, turno, distinta asig)
      const conflictoDoc = db.prepare(`
        SELECT e.id, m2.nombre as materia FROM examenes e
        JOIN asignaciones a2 ON e.asignacion_id=a2.id
        JOIN materias m2 ON a2.materia_id=m2.id
        WHERE a2.docente_id=? AND e.fecha=? AND a2.turno=? AND e.asignacion_id!=?
      `).get(asig.docente_id, fecha, asig.turno, asig_id);

      // Detectar unificación: mismo docente+fecha+turno dentro del MISMO archivo
      const unifKey = `${asig.docente_id}|${fecha}|${asig.turno}|${tipo}`;
      if (!grupoUnif[unifKey]) grupoUnif[unifKey] = [];
      grupoUnif[unifKey].push(asig_id);

      const pMax = tipo === 'Extraordinario' ? 100 : (tipo === 'Parcial'||tipo === 'Recuperatorio') ? 25 : 50;
      const id = 'ex_imp_' + Date.now() + '_' + Math.random().toString(36).slice(2,5);

      pendientes.push({
        id, asig_id, tipo, fecha,
        hora: hora_col||null, aula: aula_col||null,
        periodo_id: periodo?.id||null, observacion: obs_col||null, puntos_max: parseInt(row.puntos_max)||pMax,
        ya_existe: !!yaExiste, unif_key: unifKey
      });
      preview.push({
        id, materia_nombre: asig.materia_nombre, carrera: asig.carrera_nombre,
        anio: asig.anio, seccion: asig.division, turno: asig.turno,
        tipo, fecha, hora: hora_col||null,
        docente: (asig.doc_apellido||'')+', '+(asig.doc_nombre||''),
        duplicado: yaExiste ? `Ya existe este examen en la BD` : null,
        conflicto: conflictoDoc ? `Docente ya tiene "${conflictoDoc.materia}" ese día/turno` : null,
      });
    });

    // Marcar unificaciones detectadas en el preview
    Object.entries(grupoUnif).forEach(([key, asig_ids]) => {
      if (asig_ids.length > 1) {
        preview.forEach(p => {
          const pend = pendientes.find(x => x.id === p.id);
          if (pend?.unif_key === key) {
            p.unificada = `Unificada con ${asig_ids.length - 1} materia(s) más`;
          }
        });
      }
    });

    req.app.locals._importPendiente = pendientes;
    res.json({ preview, ids: pendientes.map(p=>p.id) });
  } catch(e) { res.status(400).json({ error:'Error procesando archivo: '+e.message }); }
});

app.post('/api/examenes/confirmar-importar', auth(ADM), (req, res) => {
  try {
    const pendientes = req.app.locals._importPendiente || [];
    if (!pendientes.length) return res.status(400).json({ error: 'No hay importación pendiente' });
    const { ids } = req.body;
    const aImportar = ids ? pendientes.filter(p => ids.includes(p.id)) : pendientes;
    let importados = 0, omitidos = 0;
    aImportar.forEach(p => {
      if (p.ya_existe) { omitidos++; return; } // no duplicar
      try {
        db.prepare('INSERT OR IGNORE INTO examenes (id,asignacion_id,tipo,fecha,hora,aula,periodo_id,observacion,puntos_max) VALUES (?,?,?,?,?,?,?,?,?)').run(p.id, p.asig_id, p.tipo, p.fecha, p.hora, p.aula, p.periodo_id, p.observacion, p.puntos_max||25);
        importados++;
      } catch { omitidos++; }
    });
    req.app.locals._importPendiente = [];
    audit(req.user.id, 'IMPORTAR', 'examenes', 'bulk', { importados, omitidos });
    res.json({ ok: true, importados, omitidos });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── HORARIOS ──────────────────────────────────────────────────────────────────
app.get('/api/horarios', auth(), (req, res) => {
  const { asignacion_id, dia, docente_id, docente_usuario_id, carrera_id } = req.query;
  let { curso_id, periodo_id } = req.query;
  // Un docente solo ve el horario del semestre en curso (ver periodoVigenteId)
  if (req.user.rol === 'docente') periodo_id = periodoVigenteId() || periodo_id;
  // Un alumno solo ve el semestre en curso (alumno solo ve el semestre en curso: antes veía también el horario del 1er semestre)
  if (req.user.rol === 'alumno') periodo_id = periodoVigenteId() || periodo_id;
  // Un alumno solo puede ver el horario de su propio curso, sin importar qué
  // curso_id pida por query — se resuelve server-side, no confiamos en el cliente.
  if (req.user.rol === 'alumno') {
    const al = db.prepare('SELECT curso_id FROM alumnos WHERE id=?').get(req.user.alumnoId);
    curso_id = al ? al.curso_id : '__ninguno__';
  }
  let where = 'WHERE 1=1'; const params = [];
  if (asignacion_id)      { where += ' AND h.asignacion_id=?'; params.push(asignacion_id); }
  if (dia)                { where += ' AND h.dia=?';           params.push(dia); }
  if (docente_id)         { where += ' AND a.docente_id=?';    params.push(docente_id); }
  if (docente_usuario_id) { where += ' AND u.id=?';            params.push(docente_usuario_id); }
  if (periodo_id)         { where += ' AND a.periodo_id=?';    params.push(periodo_id); }
  if (carrera_id)         { where += ' AND ca.id=?';           params.push(carrera_id); }
  if (curso_id)           { where += ' AND a.curso_id=?';      params.push(curso_id); }
  res.json(db.prepare(`
    SELECT h.*,
      a.docente_id, a.periodo_id, a.curso_id, a.materia_id,
      m.nombre as materia_nombre, m.dia as materia_dia, m.turno as materia_turno,
      ca.id as carrera_id, ca.nombre as carrera_nombre,
      cu.anio as curso_anio, cu.division as curso_division,
      u.nombre as docente_nombre, u.apellido as docente_apellido, u.id as docente_usuario_id,
      d.titulo as docente_titulo
    FROM horarios h
    LEFT JOIN asignaciones a ON h.asignacion_id=a.id
    LEFT JOIN materias m ON a.materia_id=m.id
    LEFT JOIN cursos cu ON a.curso_id=cu.id
    LEFT JOIN carreras ca ON cu.carrera_id=ca.id
    LEFT JOIN docentes d ON a.docente_id=d.id
    LEFT JOIN usuarios u ON d.usuario_id=u.id
    ${where} ORDER BY h.dia, h.turno, ca.nombre`).all(...params));
});

// ── NOTAS FILTRADAS POR CARRERA/CURSO ─────────────────────────────────────────
app.get('/api/notas/carrera/:carrera_id/curso/:curso_id', auth(), (req, res) => {
  const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
  if (!periodo) return res.json([]);
  const asigs = db.prepare(`
    SELECT a.id,m.nombre as materia_nombre
    FROM asignaciones a
    JOIN materias m ON a.materia_id=m.id
    WHERE a.curso_id=? AND a.periodo_id=?
    ORDER BY m.nombre`).all(req.params.curso_id, periodo.id);
  const alumnos = db.prepare(`
    SELECT al.id, COALESCE(al.nombre,u.nombre) as nombre, COALESCE(al.apellido,u.apellido) as apellido,
      COALESCE(al.ci,u.ci) as ci, al.matricula
    FROM alumnos al LEFT JOIN usuarios u ON al.usuario_id=u.id
    WHERE al.curso_id=? AND al.estado='Activo'
    ORDER BY COALESCE(al.apellido,u.apellido)`).all(req.params.curso_id);
  const notasMap = {};
  asigs.forEach(asig => {
    const notas = db.prepare('SELECT * FROM notas WHERE asignacion_id=?').all(asig.id);
    notas.forEach(n => {
      if (!notasMap[n.alumno_id]) notasMap[n.alumno_id] = {};
      notasMap[n.alumno_id][asig.id] = n;
    });
  });
  res.json({ asignaciones: asigs, alumnos, notas: notasMap });
});

// ── REPORTE: finales habilitados (por pago o por la Dirección) SIN nota (pedido del director, 2026-10-29) ──
// Para rendir un final hay que abonar su arancel o que la Dirección habilite al alumno. Este reporte lista, por carrera /
// semestre (período) / año, a los alumnos que están habilitados en una materia para CUALQUIER final (ordinario, recuperatorio,
// complementario o extraordinario) y no tienen nota en NINGÚN final de ella. Quien ya tiene nota en algún final no aparece;
// quien no pagó ni fue habilitado tampoco (no rindió). Si en una materia TODOS los habilitados están sin nota, se marca:
// el final no se cargó.
const _FINALES = { ord: 'Final ordinario', rec: 'Final recuperatorio', comp: 'Final complementario', ext: 'Final extraordinario' };
function _tipoFinal(texto) {
  const t = String(texto || '').toLowerCase();
  if (t.includes('recuperatorio')) return t.includes('parcial') ? null : 'rec';
  if (t.includes('complementario')) return 'comp';
  if (t.includes('extraordinario')) return 'ext';
  if (t.includes('final')) return 'ord';
  return null;
}
function datosSinFinal({ carrera_id, periodo_id, anio, examen }) {
  const per = db.prepare('SELECT * FROM periodos WHERE id=?').get(periodo_id);
  if (!per) return null;
  const solo = ['ord', 'rec', 'comp', 'ext'].includes(examen) ? examen : '';
  let where = 'WHERE a.periodo_id=?'; const params = [per.id];
  if (carrera_id) { where += ' AND ca.id=?'; params.push(carrera_id); }
  if (anio) { where += ' AND cu.anio=?'; params.push(parseInt(anio)); }
  const asigs = db.prepare(`
    SELECT a.id, a.curso_id, ca.id as carrera_id, ca.nombre as carrera, cu.anio, cu.division, m.nombre as materia,
      u.nombre as docente_nombre, u.apellido as docente_apellido
    FROM asignaciones a
    JOIN materias m ON a.materia_id=m.id
    JOIN cursos cu ON a.curso_id=cu.id
    JOIN carreras ca ON cu.carrera_id=ca.id
    LEFT JOIN docentes d ON a.docente_id=d.id
    LEFT JOIN usuarios u ON d.usuario_id=u.id
    ${where} ORDER BY ca.nombre, cu.anio, cu.division, m.nombre`).all(...params);
  const pagosDe = db.prepare(`SELECT p.alumno_id, p.concepto, p.fecha_pago, p.nro_recibo FROM pagos p
    WHERE p.asignacion_id=? AND COALESCE(p.estado,'')!='Anulado' AND lower(p.concepto) LIKE '%final%'
    ORDER BY p.fecha_pago, p.rowid`);
  const habsDe = db.prepare(`SELECT alumno_id, tipo_examen, motivo, fecha FROM habilitaciones_examen
    WHERE asignacion_id=? AND habilitado=1 AND tipo_examen IN ('final','final_ord','final_ordinario','final_recuperatorio','complementario','extraordinario')
    ORDER BY fecha, rowid`);
  const notasDe = db.prepare('SELECT alumno_id, parcial, parcial_recuperatorio, puntaje_total, final_ord, final_recuperatorio, complementario, extraordinario, ausente, estado FROM notas WHERE asignacion_id=?');
  const alumnoDe = db.prepare(`SELECT al.id, COALESCE(al.apellido,u.apellido) as apellido, COALESCE(al.nombre,u.nombre) as nombre,
    COALESCE(al.ci,u.ci) as ci, al.matricula, al.telefono FROM alumnos al LEFT JOIN usuarios u ON al.usuario_id=u.id WHERE al.id=? AND al.estado='Activo'`);
  const campoNota = { ord: 'final_ord', rec: 'final_recuperatorio', comp: 'complementario', ext: 'extraordinario' };
  const grupos = []; const unicos = new Set(); let registros = 0;
  for (const a of asigs) {
    const mapa = {}; notasDe.all(a.id).forEach(n => { mapa[n.alumno_id] = n; });
    const hab = {};   // alumno -> { ord|rec|comp|ext: { via:'pago'|'direccion', fecha, recibo } }
    pagosDe.all(a.id).forEach(p => {   // 1.º los pagos (traen fecha y N.º de recibo)
      const k = _tipoFinal(p.concepto); if (!k) return;
      const x = hab[p.alumno_id] = hab[p.alumno_id] || {};
      if (!x[k] || x[k].via !== 'pago') x[k] = { via: 'pago', fecha: p.fecha_pago, recibo: p.nro_recibo || null };
    });
    habsDe.all(a.id).forEach(h => {    // 2.º las habilitaciones: "por pago de..." o por la Dirección (sin pago)
      const k = _tipoFinal(h.tipo_examen === 'final' ? 'final ordinario' : String(h.tipo_examen).replace(/_/g, ' ')); if (!k) return;
      const x = hab[h.alumno_id] = hab[h.alumno_id] || {};
      if (!x[k]) x[k] = { via: /pago de/i.test(h.motivo || '') ? 'pago' : 'direccion', fecha: h.fecha, recibo: null };
    });
    let habilitados = 0; const sin = [];
    for (const alumnoId of Object.keys(hab)) {
      const al = alumnoDe.get(alumnoId); if (!al) continue;
      habilitados++;
      const n = mapa[alumnoId] || null, hb = hab[alumnoId];
      // quien tiene nota en CUALQUIER final no aparece
      if (n && (n.final_ord !== null || n.final_recuperatorio !== null || n.complementario !== null || n.extraordinario !== null)) continue;
      if (!(solo ? hb[solo] : Object.keys(hb).length)) continue;
      const ex = k => hb[k] ? { habilitado: true, via: hb[k].via, fecha: hb[k].fecha, recibo: hb[k].recibo, nota: n ? n[campoNota[k]] : null } : { habilitado: false };
      sin.push({ id: al.id, apellido: al.apellido, nombre: al.nombre, ci: al.ci, matricula: al.matricula, telefono: al.telefono,
        ord: ex('ord'), rec: ex('rec'), comp: ex('comp'), ext: ex('ext'),
        parcial: n ? n.parcial : null, parcial_recuperatorio: n ? n.parcial_recuperatorio : null, puntaje_total: n ? n.puntaje_total : null,
        ausente: n ? n.ausente : null, estado: n ? n.estado : 'Sin planilla' });
      unicos.add(al.id);
    }
    sin.sort((x, y) => String(x.apellido || '').localeCompare(String(y.apellido || ''), 'es') || String(x.nombre || '').localeCompare(String(y.nombre || ''), 'es'));
    registros += sin.length;
    grupos.push({ asignacion_id: a.id, carrera_id: a.carrera_id, carrera: a.carrera, anio: a.anio, seccion: a.division, materia: a.materia,
      docente: `${a.docente_nombre || ''} ${a.docente_apellido || ''}`.trim(), habilitados, sin_nota: sin.length, con_nota: habilitados - sin.length,
      nadie_con_nota: habilitados > 0 && sin.length === habilitados, alumnos: sin });
  }
  return {
    periodo: { id: per.id, nombre: per.nombre, semestre: per.semestre, anio: per.anio, inicio: per.fecha_inicio, en_curso: periodoVigenteId() === per.id },
    filtro: { examen: solo || 'todos' },
    totales: { materias: grupos.length, materias_con_pendientes: grupos.filter(g => g.sin_nota > 0).length, registros, alumnos: unicos.size,
      habilitados: grupos.reduce((t, g) => t + g.habilitados, 0) },
    grupos
  };
}
function periodoSinFinalPorDefecto() {
  // por defecto, el semestre anterior al que está en curso (ya terminó); si no hay anterior, el vigente
  const vig = periodoVigenteId();
  const ant = vig ? db.prepare('SELECT id FROM periodos WHERE fecha_inicio < (SELECT fecha_inicio FROM periodos WHERE id=?) ORDER BY fecha_inicio DESC LIMIT 1').get(vig) : null;
  return (ant && ant.id) || vig;
}
const _sinFinalParams = q => ({ carrera_id: q.carrera_id || '', periodo_id: q.periodo_id || periodoSinFinalPorDefecto(), anio: q.anio || '', examen: q.examen || '' });
app.get('/api/reportes/sin-final', auth(ADM), (req, res) => {
  try {
    const d = datosSinFinal(_sinFinalParams(req.query));
    if (!d) return res.status(404).json({ error: 'Período no encontrado' });
    res.json(d);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/reportes/sin-final.xlsx', auth(ADM), async (req, res) => {
  try {
    const d = datosSinFinal(_sinFinalParams(req.query));
    if (!d) return res.status(404).json({ error: 'Período no encontrado' });
    const secc = x => (x && x !== 'U') ? x : 'Única';
    const fmt = f => f ? String(f).split('-').reverse().join('/') : '';
    const est = e => !e.habilitado ? '—' : (e.nota === null || e.nota === undefined) ? (e.via === 'pago' ? 'Pagó · SIN NOTA' : 'Habilitado por Dirección · SIN NOTA') : 'Nota: ' + e.nota;
    const resumen = d.grupos.map(g => ({ Carrera: g.carrera, 'Año': g.anio + '°', 'Sección': secc(g.seccion), Materia: g.materia, Docente: g.docente,
      'Habilitados para un final': g.habilitados, 'Con nota': g.con_nota, 'Habilitados y SIN nota': g.sin_nota, 'Observación': g.nadie_con_nota ? 'Nadie tiene nota: el final no se cargó' : '' }));
    const filas = [];
    d.grupos.forEach(g => g.alumnos.forEach(al => filas.push({ Carrera: g.carrera, 'Año': g.anio + '°', 'Sección': secc(g.seccion), Materia: g.materia, Docente: g.docente,
      Apellido: al.apellido, Nombre: al.nombre, 'C.I.': al.ci, 'Matrícula': al.matricula, 'Teléfono': al.telefono || '',
      'Final ordinario': est(al.ord), 'Fecha ordinario': al.ord.habilitado ? fmt(al.ord.fecha) : '', 'Recibo ordinario': al.ord.recibo || '',
      'Final recuperatorio': est(al.rec), 'Fecha recuperatorio': al.rec.habilitado ? fmt(al.rec.fecha) : '', 'Recibo recuperatorio': al.rec.recibo || '',
      'Complementario': est(al.comp), 'Extraordinario': est(al.ext),
      Parcial: al.parcial, 'Puntaje total': al.puntaje_total, Ausente: al.ausente ? 'Sí' : '' })));
    const buf = await excelBuffer([
      { nombre: 'Habilitados y sin nota', filas, anchos: [26, 7, 9, 38, 28, 22, 24, 11, 14, 14, 26, 12, 14, 26, 12, 14, 16, 16, 8, 10, 8] },
      { nombre: 'Resumen por materia', filas: resumen, anchos: [26, 7, 9, 38, 28, 14, 10, 14, 34] },
    ]);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="finales_sin_nota_${d.periodo.semestre || ''}sem_${d.periodo.anio || ''}.xlsx"`);
    res.send(buf);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── CIERRE Y PROMOCIÓN SEMESTRAL ──────────────────────────────────────────────
// Regla: nota_final >= 2 → aprobada. nota_final === 1 → reprobada pero NO bloquea
// la promoción (queda pendiente de extraordinario en diciembre). nota_final === null
// (materia sin final cargado) → SÍ bloquea la promoción (calificaciones incompletas).
function clasificarAlumnoPromocion(alumnoId, cursoId, periodoOrigenId) {
  const notas = db.prepare(`
    SELECT n.*, m.nombre as materia_nombre, m.codigo as materia_codigo, a.id as asignacion_id
    FROM notas n
    JOIN asignaciones a ON n.asignacion_id=a.id
    JOIN materias m ON a.materia_id=m.id
    WHERE n.alumno_id=? AND a.curso_id=? AND a.periodo_id=?
    ORDER BY m.nombre
  `).all(alumnoId, cursoId, periodoOrigenId);
  const sinNota = notas.filter(n => n.nota_final === null);
  const conUno = notas.filter(n => n.nota_final === 1);
  let estado;
  if (!notas.length || sinNota.length) estado = 'No Habilitado';
  else if (conUno.length) estado = 'Promovido con Extraordinario Pendiente';
  else estado = 'Promovido';
  return { notas, sinNota, conUno, estado };
}

app.get('/api/promocion/analisis', auth(ADM), (req, res) => {
  const { carrera_id, periodo_origen_id } = req.query;
  if (!carrera_id || !periodo_origen_id) return res.status(400).json({ error: 'carrera_id y periodo_origen_id requeridos' });
  const alumnos = db.prepare(`
    SELECT al.id, al.matricula, al.curso_id, COALESCE(al.nombre,u.nombre) as nombre, COALESCE(al.apellido,u.apellido) as apellido,
      cu.anio as curso_anio, cu.division as curso_division
    FROM alumnos al
    LEFT JOIN usuarios u ON al.usuario_id=u.id
    JOIN cursos cu ON al.curso_id=cu.id
    WHERE al.carrera_id=? AND al.estado='Activo'
    ORDER BY cu.anio, cu.division, COALESCE(al.apellido,u.apellido)
  `).all(carrera_id);
  const promosExistentes = db.prepare('SELECT * FROM promocion_semestral WHERE periodo_origen_id=?').all(periodo_origen_id);
  const promoMap = {}; promosExistentes.forEach(p => promoMap[p.alumno_id] = p);

  const resultado = alumnos.map(al => {
    const { notas, sinNota, conUno, estado } = clasificarAlumnoPromocion(al.id, al.curso_id, periodo_origen_id);
    return {
      alumno_id: al.id, matricula: al.matricula, nombre: al.nombre, apellido: al.apellido,
      curso_anio: al.curso_anio, curso_division: al.curso_division,
      materias: notas.map(n => ({ materia_nombre: n.materia_nombre, materia_codigo: n.materia_codigo, nota_final: n.nota_final, estado: n.estado })),
      materias_sin_nota: sinNota.map(n => n.materia_nombre),
      materias_pendiente_extraordinario: conUno.map(n => n.materia_nombre),
      estado_calculado: estado,
      ya_promovido: promoMap[al.id] || null
    };
  });
  res.json(resultado);
});

// Confirma la promoción de UN alumno (clasifica, registra, crea extraordinarios y
// vincula al período destino si corresponde). Reutilizado por el confirm manual
// (alumnos seleccionados) y por "promover todo el semestre" (todos de una vez).
function confirmarPromocionAlumno(alumnoId, periodo_origen_id, periodo_destino_id, usuarioId) {
  const al = db.prepare('SELECT id, curso_id FROM alumnos WHERE id=?').get(alumnoId);
  if (!al) return null;
  const { conUno, estado } = clasificarAlumnoPromocion(alumnoId, al.curso_id, periodo_origen_id);

  const existente = db.prepare('SELECT id FROM promocion_semestral WHERE alumno_id=? AND periodo_origen_id=?').get(alumnoId, periodo_origen_id);
  if (existente) {
    db.prepare(`UPDATE promocion_semestral SET estado=?,periodo_destino_id=?,fecha_promocion=datetime('now'),promovido_por=? WHERE id=?`)
      .run(estado, periodo_destino_id || null, usuarioId, existente.id);
  } else {
    db.prepare(`INSERT INTO promocion_semestral (id,alumno_id,periodo_origen_id,periodo_destino_id,estado,promovido_por) VALUES (?,?,?,?,?,?)`)
      .run('promo_' + alumnoId.replace(/[^a-z0-9]/gi, '') + '_' + periodo_origen_id, alumnoId, periodo_origen_id, periodo_destino_id || null, estado, usuarioId);
  }

  if (estado !== 'No Habilitado') {
    conUno.forEach(n => {
      const exId = 'extr_' + alumnoId.replace(/[^a-z0-9]/gi, '') + '_' + n.asignacion_id.replace(/[^a-z0-9]/gi, '');
      db.prepare(`INSERT OR IGNORE INTO extraordinarios_pendientes (id,alumno_id,asignacion_id,nota_original,periodo_origen_id) VALUES (?,?,?,?,?)`)
        .run(exId, alumnoId, n.asignacion_id, n.nota_final, periodo_origen_id);
    });
    // Vincular al alumno con las materias del período destino si aún no lo está
    // (para semestres futuros; el 2do Semestre 2026 ya se vinculó en bloque vía seed)
    if (periodo_destino_id) {
      const asigsDestino = db.prepare('SELECT id FROM asignaciones WHERE curso_id=? AND periodo_id=?').all(al.curso_id, periodo_destino_id);
      asigsDestino.forEach(asig => {
        const notaId = 'n_promo_' + alumnoId.replace(/[^a-z0-9]/gi, '') + '_' + asig.id.replace(/[^a-z0-9]/gi, '');
        db.prepare('INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)').run(notaId, alumnoId, asig.id, 'Pendiente');
      });
    }
  }
  return { alumno_id: alumnoId, estado };
}
app.post('/api/promocion/confirmar', auth(ADM), (req, res) => {
  const { alumno_ids, periodo_origen_id, periodo_destino_id } = req.body;
  if (!Array.isArray(alumno_ids) || !alumno_ids.length || !periodo_origen_id) {
    return res.status(400).json({ error: 'alumno_ids y periodo_origen_id requeridos' });
  }
  const resultados = [];
  db.transaction(() => {
    alumno_ids.forEach(alumnoId => {
      const r = confirmarPromocionAlumno(alumnoId, periodo_origen_id, periodo_destino_id, req.user.id);
      if (r) resultados.push(r);
    });
  })();
  audit(req.user.id, 'PROMOCION_SEMESTRAL', 'promocion_semestral', periodo_origen_id, { cantidad: resultados.length, resultados });
  res.json({ ok: true, resultados });
});
// Promueve TODO el semestre de una vez: todos los alumnos activos (de una carrera
// puntual, o de todas si no se manda carrera_id) en un solo paso, sin tener que
// tildar alumno por alumno. Misma lógica de clasificación y el mismo resguardo de
// siempre: un "No Habilitado" queda marcado para revisión, nunca se lo vincula a
// materias nuevas ni se le fuerza una promoción real.
app.post('/api/promocion/confirmar-todo', auth(ADM), (req, res) => {
  const { periodo_origen_id, periodo_destino_id, carrera_id } = req.body;
  if (!periodo_origen_id) return res.status(400).json({ error: 'periodo_origen_id requerido' });
  let where = "WHERE al.estado='Activo'"; const params = [];
  if (carrera_id) { where += ' AND al.carrera_id=?'; params.push(carrera_id); }
  const alumnos = db.prepare(`SELECT al.id FROM alumnos al ${where}`).all(...params);
  const resultados = [];
  db.transaction(() => {
    alumnos.forEach(al => {
      const r = confirmarPromocionAlumno(al.id, periodo_origen_id, periodo_destino_id, req.user.id);
      if (r) resultados.push(r);
    });
  })();
  const resumen = resultados.reduce((acc, r) => { acc[r.estado] = (acc[r.estado] || 0) + 1; return acc; }, {});
  audit(req.user.id, 'PROMOCION_SEMESTRAL_MASIVA', 'promocion_semestral', periodo_origen_id, { carrera_id: carrera_id || 'todas', cantidad: resultados.length, resumen });
  res.json({ ok: true, total: resultados.length, resumen });
});

// ── EXTRAORDINARIOS PENDIENTES (materias con nota 1, a rendir en diciembre) ──
app.get('/api/extraordinarios/mis-pendientes', auth(), (req, res) => {
  const alumno = req.user.rol === 'alumno'
    ? db.prepare('SELECT id FROM alumnos WHERE usuario_id=?').get(req.user.id)
    : null;
  const alumnoId = alumno ? alumno.id : req.query.alumno_id;
  if (!alumnoId) return res.json([]);
  const pend = db.prepare(`
    SELECT e.*, m.nombre as materia_nombre, m.codigo as materia_codigo, ca.nombre as carrera_nombre, p.nombre as periodo_nombre
    FROM extraordinarios_pendientes e
    JOIN asignaciones a ON e.asignacion_id=a.id
    JOIN materias m ON a.materia_id=m.id
    JOIN cursos cu ON a.curso_id=cu.id
    JOIN carreras ca ON cu.carrera_id=ca.id
    JOIN periodos p ON e.periodo_origen_id=p.id
    WHERE e.alumno_id=? AND e.estado='Pendiente'
    ORDER BY m.nombre
  `).all(alumnoId);
  res.json(pend);
});
app.get('/api/extraordinarios', auth(ADM), (req, res) => {
  const { carrera_id, estado } = req.query;
  let where = 'WHERE 1=1'; const params = [];
  if (carrera_id) { where += ' AND ca.id=?'; params.push(carrera_id); }
  if (estado)     { where += ' AND e.estado=?'; params.push(estado); }
  res.json(db.prepare(`
    SELECT e.*, m.nombre as materia_nombre, m.codigo as materia_codigo,
      ca.id as carrera_id, ca.nombre as carrera_nombre,
      COALESCE(al.nombre,u.nombre) as alumno_nombre, COALESCE(al.apellido,u.apellido) as alumno_apellido, al.matricula
    FROM extraordinarios_pendientes e
    JOIN asignaciones a ON e.asignacion_id=a.id
    JOIN materias m ON a.materia_id=m.id
    JOIN cursos cu ON a.curso_id=cu.id
    JOIN carreras ca ON cu.carrera_id=ca.id
    JOIN alumnos al ON e.alumno_id=al.id
    LEFT JOIN usuarios u ON al.usuario_id=u.id
    ${where} ORDER BY ca.nombre, alumno_apellido`).all(...params));
});
app.put('/api/extraordinarios/:id', auth(ADM), (req, res) => {
  const { nota_extraordinario } = req.body;
  const n = parseFloat(nota_extraordinario);
  if (isNaN(n)) return res.status(400).json({ error: 'nota_extraordinario requerida' });
  const estado = n >= 2 ? 'Aprobado' : 'Reprobado';
  db.prepare(`UPDATE extraordinarios_pendientes SET nota_extraordinario=?,estado=?,fecha_rendicion=date('now') WHERE id=?`)
    .run(n, estado, req.params.id);
  audit(req.user.id, 'RESOLVER_EXTRAORDINARIO', 'extraordinarios_pendientes', req.params.id, { nota_extraordinario: n, estado });
  res.json({ ok: true, estado });
});

// ── PASANTÍAS (materias con tipo='pasantia') ──────────────────────────────────
// Listado de alumnos de una asignación de pasantía, con su empresa/fechas y nota
app.get('/api/pasantias/asignacion/:asignacion_id', auth(), (req, res) => {
  const asig = db.prepare(`
    SELECT a.*, m.nombre as materia_nombre, m.tipo, cu.anio as curso_anio, cu.division as curso_division, ca.nombre as carrera_nombre
    FROM asignaciones a JOIN materias m ON a.materia_id=m.id JOIN cursos cu ON a.curso_id=cu.id JOIN carreras ca ON cu.carrera_id=ca.id
    WHERE a.id=?`).get(req.params.asignacion_id);
  if (!asig) return res.status(404).json({ error: 'Asignación no encontrada' });
  if (req.user.rol === 'docente' && asig.docente_id !== req.user.docenteId) return res.status(403).json({ error: 'Sin acceso' });
  const alumnos = db.prepare(`
    SELECT al.id, al.matricula, COALESCE(al.nombre,u.nombre) as nombre, COALESCE(al.apellido,u.apellido) as apellido
    FROM alumnos al LEFT JOIN usuarios u ON al.usuario_id=u.id
    WHERE al.curso_id=? AND al.estado='Activo'
    ORDER BY COALESCE(al.apellido,u.apellido)`).all(asig.curso_id);
  const pasMap = {}; db.prepare('SELECT * FROM pasantias WHERE asignacion_id=?').all(req.params.asignacion_id).forEach(p => pasMap[p.alumno_id] = p);
  const notaMap = {}; db.prepare('SELECT * FROM notas WHERE asignacion_id=?').all(req.params.asignacion_id).forEach(n => notaMap[n.alumno_id] = n);
  res.json({
    asignacion: asig,
    alumnos: alumnos.map(al => ({
      alumno_id: al.id, matricula: al.matricula, nombre: al.nombre, apellido: al.apellido,
      empresa: pasMap[al.id]?.empresa || null,
      fecha_inicio: pasMap[al.id]?.fecha_inicio || null,
      fecha_fin: pasMap[al.id]?.fecha_fin || null,
      nota_final: notaMap[al.id]?.nota_final ?? null,
      estado_nota: notaMap[al.id]?.estado || 'Pendiente',
    }))
  });
});
app.put('/api/pasantias', auth(), (req, res) => {
  const { alumno_id, asignacion_id, empresa, fecha_inicio, fecha_fin } = req.body;
  if (!alumno_id || !asignacion_id) return res.status(400).json({ error: 'alumno_id y asignacion_id requeridos' });
  const asig = db.prepare('SELECT docente_id FROM asignaciones WHERE id=?').get(asignacion_id);
  if (!asig) return res.status(404).json({ error: 'Asignación no encontrada' });
  if (req.user.rol === 'docente' && asig.docente_id !== req.user.docenteId) return res.status(403).json({ error: 'Sin acceso a esta asignación' });
  if (req.user.rol !== 'docente' && req.user.rol !== 'director') return res.status(403).json({ error: 'Sin acceso' });
  const existente = db.prepare('SELECT id FROM pasantias WHERE alumno_id=? AND asignacion_id=?').get(alumno_id, asignacion_id);
  if (existente) {
    db.prepare(`UPDATE pasantias SET empresa=?,fecha_inicio=?,fecha_fin=?,fecha_actualizacion=datetime('now') WHERE id=?`)
      .run(empresa||null, fecha_inicio||null, fecha_fin||null, existente.id);
  } else {
    db.prepare(`INSERT INTO pasantias (id,alumno_id,asignacion_id,empresa,fecha_inicio,fecha_fin) VALUES (?,?,?,?,?,?)`)
      .run('pas_'+alumno_id.replace(/[^a-z0-9]/gi,'')+'_'+asignacion_id.replace(/[^a-z0-9]/gi,''), alumno_id, asignacion_id, empresa||null, fecha_inicio||null, fecha_fin||null);
  }
  res.json({ ok: true });
});
// Pasantía(s) del propio alumno logueado (o de un alumno puntual si lo pide un director/docente)
app.get('/api/pasantias/mi-pasantia', auth(), (req, res) => {
  const alumno = req.user.rol === 'alumno' ? db.prepare('SELECT id, curso_id FROM alumnos WHERE usuario_id=?').get(req.user.id) : null;
  let alumnoId, cursoId;
  if (alumno) { alumnoId = alumno.id; cursoId = alumno.curso_id; }
  else {
    alumnoId = req.query.alumno_id;
    const al = alumnoId ? db.prepare('SELECT curso_id FROM alumnos WHERE id=?').get(alumnoId) : null;
    cursoId = al ? al.curso_id : null;
  }
  if (!alumnoId || !cursoId) return res.json([]);
  res.json(db.prepare(`
    SELECT a.id as asignacion_id, m.nombre as materia_nombre,
      u.nombre as docente_nombre, u.apellido as docente_apellido, d.titulo as docente_titulo,
      p.empresa, p.fecha_inicio, p.fecha_fin,
      n.nota_final, n.estado as estado_nota
    FROM asignaciones a
    JOIN materias m ON a.materia_id=m.id
    JOIN docentes d ON a.docente_id=d.id JOIN usuarios u ON d.usuario_id=u.id
    LEFT JOIN pasantias p ON p.asignacion_id=a.id AND p.alumno_id=?
    LEFT JOIN notas n ON n.asignacion_id=a.id AND n.alumno_id=?
    WHERE a.curso_id=? AND m.tipo='pasantia'`).all(alumnoId, alumnoId, cursoId));
});

// ── GENERACIÓN AUTOMÁTICA DE ASISTENCIAS (desde horarios, desde fecha_inicio) ─
app.post('/api/asistencia/generar', auth(ADM), (req, res) => {
  const { fecha_inicio, fecha_fin } = req.body;
  if (!fecha_inicio) return res.status(400).json({ error: 'fecha_inicio requerida' });
  const horarios = db.prepare('SELECT * FROM horarios WHERE asignacion_id IS NOT NULL').all();
  if (!horarios.length) return res.status(400).json({ error: 'No hay horarios configurados' });

  // Pre-cargar mapa curso_id → [alumno_ids] para evitar N+1 dentro del bucle
  const alumnosPorCurso = {};
  const asigCursoMap = {};
  horarios.forEach(h => {
    const asig = db.prepare('SELECT curso_id FROM asignaciones WHERE id=?').get(h.asignacion_id);
    if (asig) asigCursoMap[h.asignacion_id] = asig.curso_id;
  });
  const cursoIds = [...new Set(Object.values(asigCursoMap))];
  cursoIds.forEach(cid => {
    alumnosPorCurso[cid] = db.prepare("SELECT id FROM alumnos WHERE curso_id=? AND estado='Activo'").all(cid).map(a => a.id);
  });

  const inicio = new Date(fecha_inicio + 'T12:00:00');
  const fin = fecha_fin ? new Date(fecha_fin + 'T12:00:00') : new Date(inicio.getFullYear(), 11, 31, 12);
  const diaNames = ['','Lunes','Martes','Miércoles','Jueves','Viernes'];
  let totalGeneradas = 0;
  const insAs = db.prepare('INSERT OR IGNORE INTO asistencia (id,alumno_id,asignacion_id,fecha,estado) VALUES (?,?,?,?,?)');

  db.transaction(() => {
    const cur = new Date(inicio);
    while (cur <= fin) {
      const diaN = cur.getDay();
      if (diaN >= 1 && diaN <= 5) {
        const diaName = diaNames[diaN];
        const fechaStr = cur.toISOString().split('T')[0];
        horarios.filter(h => h.dia === diaName).forEach(h => {
          const cursoId = asigCursoMap[h.asignacion_id];
          const alumnos = cursoId ? (alumnosPorCurso[cursoId] || []) : [];
          alumnos.forEach(alId => {
            insAs.run('as_' + fechaStr + '_' + h.asignacion_id + '_' + alId, alId, h.asignacion_id, fechaStr, 'P');
            totalGeneradas++;
          });
        });
      }
      cur.setDate(cur.getDate() + 1);
    }
  })();
  res.json({ ok: true, generadas: totalGeneradas });
});

// ── PROMOCIÓN DE ALUMNOS A NUEVO PERIODO ──────────────────────────────────────
// ── HABILITACIÓN ESPECIAL DE ALUMNO (ignorar bloqueo de mora) ─────────────────
app.put('/api/alumnos/:id/habilitar-recuperatorio', auth(ADM), (req, res) => {
  const { asignacion_id } = req.body;
  const hab = db.prepare('SELECT * FROM habilitaciones_examen WHERE alumno_id=? AND asignacion_id=?').get(req.params.id, asignacion_id);
  const fechaHoy = nowDate();
  if (hab) {
    db.prepare('UPDATE habilitaciones_examen SET habilitado_recuperatorio=1,habilitado_por=?,fecha=? WHERE alumno_id=? AND asignacion_id=?').run(req.user.id, fechaHoy, req.params.id, asignacion_id);
  } else {
    db.prepare('INSERT OR IGNORE INTO habilitaciones_examen (alumno_id,asignacion_id,habilitado,habilitado_por,fecha,habilitado_recuperatorio) VALUES (?,?,1,?,?,1)').run(req.params.id, asignacion_id, req.user.id, fechaHoy);
  }
  audit(req.user.id,'HABILITAR_RECUPERATORIO','habilitaciones_examen',req.params.id,{asignacion_id});
  res.json({ ok: true });
});

app.put('/api/alumnos/:id/habilitar-pago', auth(ADM), (req, res) => {
  const { habilitado, asignacion_id, tipo_examen, motivo } = req.body;
  const fechaHoy = nowDate();
  const TIPOS = ['parcial','parcial_recuperatorio','final','final_ord','final_recuperatorio','complementario','extraordinario'];
  const tipoDb = TIPOS.includes(tipo_examen) ? tipo_examen : 'final';
  const hab = asignacion_id
    ? db.prepare('SELECT * FROM habilitaciones_examen WHERE alumno_id=? AND asignacion_id=? AND tipo_examen=?').get(req.params.id, asignacion_id, tipoDb)
    : db.prepare('SELECT * FROM habilitaciones_examen WHERE alumno_id=? AND tipo_examen=?').get(req.params.id, tipoDb);
  if (hab) {
    db.prepare('UPDATE habilitaciones_examen SET habilitado=?,habilitado_por=?,fecha=?,motivo=? WHERE id=?').run(habilitado?1:0, req.user.id, fechaHoy, motivo||'Habilitado por Dirección', hab.id);
  } else {
    const id = 'hab_'+Date.now();
    try {
      db.prepare('INSERT INTO habilitaciones_examen (id,alumno_id,asignacion_id,tipo_examen,habilitado,habilitado_por,fecha,motivo) VALUES (?,?,?,?,?,?,?,?)').run(id,req.params.id,asignacion_id||null,tipoDb,habilitado?1:0,req.user.id,fechaHoy,motivo||'Habilitado por Dirección');
    } catch {
      db.prepare('INSERT INTO habilitaciones_examen (id,alumno_id,tipo_examen,habilitado,habilitado_por,fecha) VALUES (?,?,?,?,?,?)').run(id,req.params.id,tipoDb,habilitado?1:0,req.user.id,fechaHoy);
    }
  }
  // Sincronizar flag rápido en alumnos para que habilitaciones-bulk lo detecte
  db.prepare('UPDATE alumnos SET habilitado_pago_pendiente=? WHERE id=?').run(habilitado?1:0, req.params.id);
  audit(req.user.id,'HABILITAR_ALUMNO','habilitaciones_examen',req.params.id,{habilitado,tipo_examen:tipoDb,motivo,asignacion_id});
  res.json({ ok: true });
});

// ── VERIFICAR ESTADO DE HABILITACIÓN PARA EXAMEN ─────────────────────────────
app.get('/api/alumnos/:id/habilitacion', auth(), (req, res) => {
  const al = db.prepare('SELECT id,nombre,apellido,habilitado_pago_pendiente FROM alumnos WHERE id=?').get(req.params.id);
  if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });

  // Habilitación especial del director — sobreescribe todo
  if (al.habilitado_pago_pendiente) {
    return res.json({ habilitado: true, razon: 'habilitacion_especial', cuotas_faltantes: [] });
  }

  const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
  if (!periodo) return res.json({ habilitado: true, razon: 'sin_periodo_activo', cuotas_faltantes: [] });

  // Regla exacta: cuotas 1, 2, 3, 4 y 5 deben estar pagadas
  // Cuota 1 = marzo, Cuota 2 = abril, Cuota 3 = mayo, Cuota 4 = junio, Cuota 5 = julio
  const cuotasRequeridas = ['Cuota 1', 'Cuota 2', 'Cuota 3', 'Cuota 4', 'Cuota 5'];
  const pagosPeriodo = db.prepare(`
    SELECT concepto FROM pagos
    WHERE alumno_id=? AND periodo_id=? AND estado='Pagado'`).all(req.params.id, periodo.id);

  const conceptosPagados = pagosPeriodo.map(p => p.concepto);

  // Verificar cada cuota requerida — comparación EXACTA para evitar que
  // 'Cuota 10'.includes('Cuota 1') dé falsos positivos
  const cuotasFaltantes = cuotasRequeridas.filter(cuota =>
    !conceptosPagados.some(c => c === cuota)
  );

  if (cuotasFaltantes.length === 0) {
    return res.json({ habilitado: true, razon: 'pago_al_dia', cuotas_faltantes: [] });
  }

  // Sin ninguna cuota ni matrícula → mora total
  return res.json({
    habilitado: false,
    razon: 'mora_de_pago',
    alumno: `${al.apellido}, ${al.nombre}`,
    cuotas_faltantes: cuotasFaltantes,
    detalle: `Faltan: ${cuotasFaltantes.join(', ')}`
  });
});

// ── MOVER ALUMNO A OTRA CARRERA/SECCIÓN ──────────────────────────────────────
app.put('/api/alumnos/:id/asignar', auth(ADM), (req, res) => {
  const { carrera_id, curso_id } = req.body;
  const al = db.prepare('SELECT id,nombre,apellido,carrera_id,curso_id FROM alumnos WHERE id=?').get(req.params.id);
  if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
  const anterior = { carrera_id: al.carrera_id, curso_id: al.curso_id };
  db.prepare('UPDATE alumnos SET carrera_id=?,curso_id=? WHERE id=?').run(carrera_id||null, curso_id||null, al.id);
  // Si hay nueva sección, crear registros de notas pendientes
  if (curso_id) {
    const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
    if (periodo) {
      const asigs = db.prepare('SELECT id FROM asignaciones WHERE curso_id=? AND periodo_id=?').all(curso_id, periodo.id);
      const stmtNota = db.prepare('INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)');
      asigs.forEach(asig => {
        try { stmtNota.run('n_'+Date.now()+'_'+Math.random().toString(36).slice(2,5), al.id, asig.id, 'Pendiente'); } catch {}
      });
    }
  }
  // Otra carrera: aplicarCambioDeCarrera. Otro curso de la misma carrera: se quitan las planillas vacías del curso que deja (aplicarCambioDeCurso)
  const { cambioCarrera, cambioCurso } = aplicarCambioDeUbicacion(al.id, req.user.id, anterior);
  const nuevaCarr = carrera_id ? db.prepare('SELECT nombre FROM carreras WHERE id=?').get(carrera_id) : null;
  const nuevoCurso = curso_id ? db.prepare('SELECT anio,division FROM cursos WHERE id=?').get(curso_id) : null;
  audit(req.user.id, 'ASIGNAR', 'alumnos', req.params.id, {
    alumno: `${al.apellido||''}, ${al.nombre||''}`,
    anterior,
    carrera_nombre: nuevaCarr?.nombre || null,
    curso_desc: nuevoCurso ? `${nuevoCurso.anio}°${nuevoCurso.division && nuevoCurso.division!=='U'?' '+nuevoCurso.division:''}` : null
  });
  res.json({ ok: true, cambio_carrera: cambioCarrera, cambio_curso: cambioCurso, matricula_cambio: cambioCarrera ? cambioCarrera.matricula : null });
});
// Para un alumno que YA fue pasado de carrera antes de existir esta regla: aplica lo que dependía de la carrera (matrícula, planillas vacías).
// Body: { carrera_anterior_id }. Solo director.
app.post('/api/alumnos/:id/aplicar-cambio-carrera', auth(ADM), (req, res) => {
  const ant = String((req.body && req.body.carrera_anterior_id) || '').trim();
  if (!ant || !db.prepare('SELECT 1 FROM carreras WHERE id=?').get(ant)) return res.status(400).json({ error: 'carrera_anterior_id inválido' });
  if (!db.prepare('SELECT 1 FROM alumnos WHERE id=?').get(req.params.id)) return res.status(404).json({ error: 'Alumno no encontrado' });
  const r = aplicarCambioDeCarrera(req.params.id, req.user.id, { carrera_id: ant, curso_id: null });
  if (!r) return res.status(400).json({ error: 'El alumno ya está en esa carrera (o no tiene carrera)' });
  res.json({ ok: true, cambio_carrera: r });
});

// ── REGULARIZAR ALUMNOS ──────────────────────────────────────────────────────
// Datos que quedaron de ANTES de que el sistema limpiara los cambios de carrera y de curso (casos reales, 2026). Solo Activos e Inactivos:
// retirados y egresados quedan como historial. GET = vista previa (no cambia nada). POST = aplica; cada cambio queda en la auditoría.
//  · matrícula de OTRA carrera → la siguiente de su carrera actual (la anterior queda en la auditoría, igual que en un cambio de carrera)
//  · planillas VACÍAS de otra carrera → se quitan (misma regla que aplicarCambioDeCarrera; lo que tiene datos se conserva)
//  · planillas vacías en otro curso de la MISMA carrera → solo se listan: no se sabe cuál de los dos cursos es el correcto. Se resuelve
//    corrigiendo el curso en la ficha del alumno (aplicarCambioDeCurso quita las vacías del curso que deja)
//  · activos sin curso → solo se listan (hay que decidir a qué carrera y curso van)
function regularizarAlumnos(aplicar, usuarioId) {
  const alumnos = db.prepare(`SELECT al.id, al.nombre, al.apellido, al.ci, al.estado, al.matricula, al.carrera_id, al.curso_id, ca.nombre carrera, ca.codigo
    FROM alumnos al LEFT JOIN carreras ca ON ca.id=al.carrera_id WHERE al.estado IN ('Activo','Inactivo') ORDER BY al.apellido, al.nombre`).all();
  const out = { aplicado: !!aplicar, matriculas: [], planillas_otra_carrera: [], revisar_curso: [], sin_curso: [] };
  const base = (a) => ({ alumno_id: a.id, alumno: `${a.apellido || ''}, ${a.nombre || ''}`.trim(), estado: a.estado, carrera: a.carrera || null });
  const otraCarrera = 'curso_id IN (SELECT id FROM cursos WHERE carrera_id != ?)';
  db.transaction(() => {
    alumnos.forEach(a => {
      if (a.carrera_id && a.matricula && String(a.matricula).trim() && a.codigo && String(a.matricula).split('-')[0] !== a.codigo) {
        const fila = { ...base(a), matricula_actual: a.matricula, matricula_nueva: null };
        if (aplicar) fila.matricula_nueva = reasignarMatriculaPorCarrera(a.id, usuarioId, 'regularización de datos')?.nueva || null;
        out.matriculas.push(fila);
      }
      if (a.carrera_id) {
        const candidatas = quitarPlanillasVacias(a.id, otraCarrera, [a.carrera_id], true);
        if (candidatas.length) {
          if (aplicar) {
            const quitadas = quitarPlanillasVacias(a.id, otraCarrera, [a.carrera_id]);
            audit(usuarioId, 'REGULARIZACION_PLANILLAS', 'alumnos', a.id, { carrera: a.carrera_id, planillas_vacias_quitadas: quitadas.length, asignaciones_quitadas: quitadas });
          }
          out.planillas_otra_carrera.push({ ...base(a), planillas_vacias: candidatas.length });
        }
      }
      if (a.curso_id && a.carrera_id) {
        db.prepare(`SELECT DISTINCT x.curso_id FROM notas n JOIN asignaciones x ON x.id=n.asignacion_id JOIN cursos cu ON cu.id=x.curso_id
          WHERE n.alumno_id=? AND x.curso_id != ? AND cu.carrera_id=?`).all(a.id, a.curso_id, a.carrera_id).forEach(({ curso_id }) => {
          const vacias = quitarPlanillasVacias(a.id, 'curso_id=?', [curso_id], true);
          if (vacias.length) out.revisar_curso.push({ ...base(a), curso_ficha: a.curso_id, curso_planillas: curso_id, planillas_vacias: vacias.length });
        });
      }
      if (a.estado === 'Activo' && !a.curso_id) out.sin_curso.push({ ...base(a), ci: a.ci || null });
    });
  })();
  return out;
}
app.get('/api/admin/regularizar-alumnos', auth(ADM), (req, res) => {
  try { res.json(regularizarAlumnos(false, req.user.id)); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/admin/regularizar-alumnos', auth(ADM), (req, res) => {
  try {
    const r = regularizarAlumnos(true, req.user.id);
    if (r.matriculas.length || r.planillas_otra_carrera.length) audit(req.user.id, 'REGULARIZACION_ALUMNOS', 'alumnos', 'lote', { matriculas: r.matriculas.length, planillas_otra_carrera: r.planillas_otra_carrera.length, revisar_curso: r.revisar_curso.length, sin_curso: r.sin_curso.length });
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PREVISUALIZAR SIN ASIGNAR ─────────────────────────────────────────────────
app.post('/api/pagos/previsualizar-sin-asignar', auth(ADM), upload.single('archivo'), async (req, res) => {
  try {
    const rawRows = await leerFilas(req.file.buffer);
    if (!rawRows.length) return res.status(400).json({ error: 'Archivo vacío' });
    function norm(s){ return String(s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim(); }
    let headerRowIdx = -1;
    for (let i = 0; i < Math.min(rawRows.length, 6); i++) {
      if (rawRows[i].some(c => /cedula|c\.i\.|^ci$/i.test(norm(c)))) { headerRowIdx = i; break; }
    }
    if (headerRowIdx < 0) return res.status(400).json({ error: 'No se encontró columna "Cédula" o "CI"' });
    const headers = rawRows[headerRowIdx].map(h => norm(h));
    const origHeaders = rawRows[headerRowIdx].map(h => String(h||'').trim());
    const dataRows = rawRows.slice(headerRowIdx + 1);
    const ciIdx = headers.findIndex(h => /cedula|c\.i\.|^ci$/.test(h));
    const nombreIdx = headers.findIndex(h => /\bnombre\b|alumno/i.test(h));
    const apellidoIdx = headers.findIndex(h => /apellido/i.test(h));
    const pagoStart = Math.max(ciIdx, nombreIdx, apellidoIdx) + 1;
    const pagoIdxs = headers.reduce((acc, h, idx) => { if (idx >= pagoStart) acc.push({ idx, h: origHeaders[idx] }); return acc; }, []);
    const mesMap = {
      marzo:'Cuota 1',abril:'Cuota 2',mayo:'Cuota 3',junio:'Cuota 4',
      julio:'Cuota 5',agosto:'Cuota 6',septiembre:'Cuota 7',setiembre:'Cuota 7',
      octubre:'Cuota 8',noviembre:'Cuota 9',diciembre:'Cuota 10',
      enero:'Cuota 11',febrero:'Cuota 12',
      'cuota 1':'Cuota 1','cuota 2':'Cuota 2','cuota 3':'Cuota 3','cuota 4':'Cuota 4',
      'cuota 5':'Cuota 5','cuota 6':'Cuota 6','cuota 7':'Cuota 7','cuota 8':'Cuota 8',
      'cuota 9':'Cuota 9','cuota 10':'Cuota 10','cuota 11':'Cuota 11','cuota 12':'Cuota 12',
    };
    const stmtCI = db.prepare(`SELECT al.id,COALESCE(al.nombre,u.nombre) as nom,COALESCE(al.apellido,u.apellido) as ape,c.nombre as carrera_nombre,cu.anio as curso_anio,cu.division as curso_div FROM alumnos al LEFT JOIN usuarios u ON al.usuario_id=u.id LEFT JOIN carreras c ON al.carrera_id=c.id LEFT JOIN cursos cu ON al.curso_id=cu.id WHERE COALESCE(al.ci,u.ci)=?`);
    const stmtNom = db.prepare(`SELECT al.id,COALESCE(al.nombre,u.nombre) as nom,COALESCE(al.apellido,u.apellido) as ape,c.nombre as carrera_nombre,cu.anio as curso_anio,cu.division as curso_div FROM alumnos al LEFT JOIN usuarios u ON al.usuario_id=u.id LEFT JOIN carreras c ON al.carrera_id=c.id LEFT JOIN cursos cu ON al.curso_id=cu.id WHERE LOWER(TRIM(COALESCE(al.nombre,u.nombre)||' '||COALESCE(al.apellido,u.apellido)))=? OR LOWER(TRIM(COALESCE(al.apellido,u.apellido)||' '||COALESCE(al.nombre,u.nombre)))=? LIMIT 1`);
    const stmtPagosAl = db.prepare(`SELECT concepto, monto, fecha_pago, estado FROM pagos WHERE alumno_id=? ORDER BY fecha_pago`);
    const filas = [];
    dataRows.forEach(row => {
      const ciRaw = ciIdx >= 0 ? row[ciIdx] : '';
      const ci = typeof ciRaw === 'number' ? String(Math.round(ciRaw)) : String(ciRaw||'').replace(/[^0-9]/g,'');
      if (!ci || ci.length < 5) return;
      const nombreRaw = nombreIdx >= 0 ? String(row[nombreIdx]||'').trim() : '';
      const apellidoRaw = apellidoIdx >= 0 ? String(row[apellidoIdx]||'').trim() : '';
      let nombre = nombreRaw, apellido = apellidoRaw;
      if (!apellido && nombreRaw) { const p=nombreRaw.split(/\s+/).filter(Boolean); if(p.length>=2){nombre=p[0];apellido=p.slice(1).join(' ');} }
      let existente = stmtCI.get(ci);
      let matchTipo = existente ? 'ci' : null;
      if (!existente && (nombre||apellido)) {
        const q = norm(nombre+' '+apellido);
        const q2 = norm(apellido+' '+nombre);
        existente = stmtNom.get(q, q2);
        if (existente) matchTipo = 'nombre';
      }
      const pagos = pagoIdxs.map(({ idx, h }) => {
        const v = row[idx];
        let monto = typeof v==='number' ? Math.round(v) : Math.round(parseFloat(String(v||'').replace(/[^0-9,\.]/g,'').replace(',','.'))||0);
        const normH = norm(h);
        const concepto = mesMap[normH] || (normH.includes('matricula')?'Matrícula':h.charAt(0).toUpperCase()+h.slice(1));
        return { col: h, concepto, monto: monto||0 };
      });
      // Para alumnos existentes, traer sus pagos actuales del sistema
      let pagosActuales = [];
      if (existente) {
        pagosActuales = stmtPagosAl.all(existente.id).map(p => ({ concepto: p.concepto, monto: p.monto, fecha: p.fecha_pago, estado: p.estado }));
      }
      filas.push({ ci, nombre, apellido, esNuevo: !existente, matchTipo,
        existente: existente ? { id:existente.id, nombre:existente.nom, apellido:existente.ape, carrera_nombre:existente.carrera_nombre||null, curso_anio:existente.curso_anio||null, curso_div:existente.curso_div||null, pagosActuales } : null,
        pagos });
    });
    res.json({ filas, columnas: pagoIdxs.map(p => p.h) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── IMPORTAR PAGOS SIN ASIGNAR CARRERA/SECCIÓN ───────────────────────────────
app.post('/api/pagos/importar-sin-asignar', auth(ADM), upload.single('archivo'), async (req, res) => {
  try {
    const rawRows = await leerFilas(req.file.buffer);
    if (!rawRows.length) return res.status(400).json({ error: 'Archivo vacío' });

    // Detectar fila de encabezados
    function norm(s){ return String(s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim(); }
    let headerRowIdx = -1;
    for (let i = 0; i < Math.min(rawRows.length, 6); i++) {
      const row = rawRows[i];
      if (row.some(c => /cedula|c\.i\.|^ci$/i.test(norm(c)))) { headerRowIdx = i; break; }
    }
    if (headerRowIdx < 0) return res.status(400).json({ error: 'No se encontró fila de encabezados (necesita columna "Cédula" o "CI")' });

    const headers   = rawRows[headerRowIdx].map(h => norm(h));
    const dataRows  = rawRows.slice(headerRowIdx + 1);
    const ciIdx     = headers.findIndex(h => /cedula|c\.i\.|^ci$/.test(h));
    const nombreIdx = headers.findIndex(h => /nombre|alumno/i.test(h));
    const apellidoIdx = headers.findIndex(h => /apellido/i.test(h));

    // Columnas de pago
    const pagoStart = Math.max(ciIdx, nombreIdx, apellidoIdx) + 1;
    const pagoIdxs  = headers.reduce((acc, h, idx) => { if (idx >= pagoStart) acc.push({ idx, h }); return acc; }, []);

    const mesMap = {
      marzo:'Cuota 1',  abril:'Cuota 2',  mayo:'Cuota 3',   junio:'Cuota 4',
      julio:'Cuota 5',  agosto:'Cuota 6', septiembre:'Cuota 7', setiembre:'Cuota 7',
      octubre:'Cuota 8',noviembre:'Cuota 9',diciembre:'Cuota 10',
      enero:'Cuota 11', febrero:'Cuota 12',
      'cuota 1':'Cuota 1','cuota 2':'Cuota 2','cuota 3':'Cuota 3','cuota 4':'Cuota 4',
      'cuota 5':'Cuota 5','cuota 6':'Cuota 6','cuota 7':'Cuota 7','cuota 8':'Cuota 8',
      'cuota 9':'Cuota 9','cuota 10':'Cuota 10','cuota 11':'Cuota 11','cuota 12':'Cuota 12',
    };

    function normId(s){ return String(s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,''); }

    // Decisiones por CI: 'sin_asignar' = quitar carrera | 'mantener' = no tocar carrera
    let decisiones = {};
    try { decisiones = JSON.parse(req.body.decisiones || '{}'); } catch {}
    // Normalizar claves
    const decisionesNorm = {};
    Object.entries(decisiones).forEach(([ci, dec]) => { decisionesNorm[ci.replace(/[^0-9]/g,'')] = dec; });

    const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
    const stmtBuscarCI   = db.prepare('SELECT id FROM alumnos WHERE ci=?');
    const stmtUsuExiste  = db.prepare('SELECT id FROM usuarios WHERE ci=?');
    const stmtCheckEmail = db.prepare("SELECT id FROM usuarios WHERE email=? AND COALESCE(ci,'')!=?");
    const stmtInsertUsu  = db.prepare('INSERT INTO usuarios (id,nombre,apellido,ci,email,password_hash,rol,activo) VALUES (?,?,?,?,?,?,?,1)');
    const stmtInsertAl   = db.prepare('INSERT INTO alumnos (id,usuario_id,matricula,carrera_id,curso_id,fecha_ingreso,estado,ci,nombre,apellido) VALUES (?,?,?,?,?,?,?,?,?,?)');
    const stmtCheckPago  = db.prepare("SELECT id FROM pagos WHERE alumno_id=? AND concepto=? AND periodo_id=? AND estado='Pagado'");
    const stmtInsertPago = db.prepare('INSERT INTO pagos (id,alumno_id,periodo_id,concepto,monto,fecha_pago,estado,medio_pago) VALUES (?,?,?,?,?,?,?,?)');
    const stmtSinAsignar = db.prepare('UPDATE alumnos SET carrera_id=NULL, curso_id=NULL WHERE id=?');

    const results = { ok: 0, errores: [], alumnos_creados: 0, columnas: pagoIdxs.map(p => p.h) };
    const hoy = nowDate();
    let seq = 0; // contador para IDs únicos

    const auditDetalle = { alumnos_nuevos: [], pagos_registrados: [], movidos_sin_asignar: [], errores_ci: [] };

    db.transaction(() => {
      dataRows.forEach(row => {
        const ciRaw = ciIdx >= 0 ? row[ciIdx] : '';
        const ci = typeof ciRaw === 'number' ? String(Math.round(ciRaw)) : String(ciRaw||'').replace(/[^0-9]/g,'');
        if (!ci || ci.length < 5) return;

        const nombreRaw = nombreIdx >= 0 ? String(row[nombreIdx]||'').trim() : '';
        const apellidoRaw = apellidoIdx >= 0 ? String(row[apellidoIdx]||'').trim() : '';
        let nombre = nombreRaw, apellido = apellidoRaw;
        if (!apellido && nombreRaw) {
          const partes = nombreRaw.split(/\s+/).filter(Boolean);
          if (partes.length >= 2) { nombre = partes[0]; apellido = partes.slice(1).join(' '); }
        }

        try {
          let al = stmtBuscarCI.get(ci);
          if (!al) {
            // Crear alumno NUEVO sin carrera ni curso
            let emailAuto = emailAlumnoGenerado(nombre, apellido, ci, '');
            const aid = `a_imp_${seq++}_${Math.random().toString(36).slice(2,6)}`;
            let uid = null;
            const usuExiste = stmtUsuExiste.get(ci);
            if (!usuExiste) {
              uid = `u_imp_${seq++}_${Math.random().toString(36).slice(2,5)}`;
              try { stmtInsertUsu.run(uid, nombre, apellido, ci, emailAuto, bcrypt.hashSync(ci,10), 'alumno'); } catch { uid = null; }
            } else { uid = usuExiste.id; }
            stmtInsertAl.run(aid, uid, null, null, null, hoy, 'Activo', ci, nombre, apellido);
            al = { id: aid };
            results.alumnos_creados++;
            auditDetalle.alumnos_nuevos.push({ ci, nombre: `${apellido}, ${nombre}`, alumno_id: aid });
          } else {
            // Alumno existente: aplicar decisión de carrera si corresponde
            if (decisionesNorm[ci] === 'sin_asignar') {
              stmtSinAsignar.run(al.id);
              auditDetalle.movidos_sin_asignar.push({ ci, alumno_id: al.id });
            }
          }

          // Registrar pagos (solo los que no existen aún)
          const periodoId = periodo?.id || null;
          pagoIdxs.forEach(({ idx, h }) => {
            const cellVal = row[idx];
            let monto = typeof cellVal === 'number' ? Math.round(cellVal)
              : Math.round(parseFloat(String(cellVal||'').replace(/[^0-9,\.]/g,'').replace(',','.'))||0);
            if (!monto || monto <= 0) return;
            const normH = norm(h);
            const concepto = mesMap[normH] || (normH.includes('matricula') ? 'Matrícula' : h.charAt(0).toUpperCase()+h.slice(1));
            if (stmtCheckPago.get(al.id, concepto, periodoId)) return;
            const pgId = `pg_imp_${seq++}_${Math.random().toString(36).slice(2,5)}`;
            stmtInsertPago.run(pgId, al.id, periodoId, concepto, monto, hoy, 'Pagado', 'Importado');
            results.ok++;
            auditDetalle.pagos_registrados.push({ ci, concepto, monto, alumno_id: al.id });
          });
        } catch(e) {
          results.errores.push(`CI ${ci}: ${e.message}`);
          auditDetalle.errores_ci.push(`CI ${ci}: ${e.message}`);
        }
      });
    })();

    // Registrar en auditoría
    audit(req.user.id, 'IMPORTAR_SIN_ASIGNAR', 'pagos', 'importacion', {
      archivo: req.file?.originalname || 'planilla',
      pagos_registrados: results.ok,
      alumnos_creados: results.alumnos_creados,
      movidos_sin_asignar: auditDetalle.movidos_sin_asignar.length,
      errores: results.errores.length,
      detalle_alumnos_nuevos: auditDetalle.alumnos_nuevos,
      detalle_movidos: auditDetalle.movidos_sin_asignar,
      detalle_pagos: auditDetalle.pagos_registrados,
      detalle_errores: auditDetalle.errores_ci.slice(0, 10)
    });

    res.json(results);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── IMPORTACIÓN MASIVA DE PAGOS DESDE EXCEL ───────────────────────────────────
app.post('/api/pagos/importar', auth(ADM), upload.single('archivo'), async (req, res) => {
  try {
    const rows = await leerObjetos(req.file.buffer);
    const results = { ok: 0, conflictos: [], errores: [] };
    const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();

    rows.forEach((row, i) => {
      try {
        const ci = String(row['Cédula de Identidad'] || row['CI'] || row['ci'] || row['cedula'] || '').trim().replace(/[^0-9]/g,'');
        const nombre = String(row['Nombre'] || row['nombre'] || row['Apellido y Nombre'] || '').trim();
        const concepto = String(row['Concepto'] || row['concepto'] || 'Cuota').trim();
        const monto = parseFloat(row['Monto'] || row['monto'] || 0);
        const fecha = String(row['Fecha'] || row['fecha'] || nowDate()).trim();
        if (!ci || ci.length < 5) return;

        const al = db.prepare('SELECT id,nombre,apellido,carrera_id FROM alumnos WHERE ci=?').get(ci);
        if (!al) { results.errores.push(`Fila ${i+2}: CI ${ci} no encontrada`); return; }

        const carr = db.prepare('SELECT nombre FROM carreras WHERE id=?').get(al.carrera_id);
        const pagoExistente = db.prepare("SELECT id FROM pagos WHERE alumno_id=? AND concepto=? AND periodo_id=? AND estado='Pagado'").get(al.id, concepto, periodo?.id||null);

        if (pagoExistente) {
          results.conflictos.push({
            fila: i+2, alumno_id: al.id,
            nombre: `${al.apellido}, ${al.nombre}`,
            ci, concepto, monto, fecha,
            carrera: carr?.nombre || '',
            pago_id: pagoExistente.id
          });
        } else {
          db.prepare('INSERT INTO pagos (id,alumno_id,periodo_id,concepto,monto,fecha_pago,estado,medio_pago) VALUES (?,?,?,?,?,?,?,?)').run('pg_'+Date.now()+'_'+Math.random().toString(36).slice(2,4), al.id, periodo?.id||null, concepto, monto, fecha, 'Pagado', 'Transferencia');
          results.ok++;
        }
      } catch(e) { results.errores.push(`Fila ${i+2}: ${e.message}`); }
    });
    audit(req.user.id, 'IMPORTAR_PAGOS', 'pagos', 'importacion', {
      archivo: req.file?.originalname || 'planilla',
      pagos_registrados: results.ok,
      conflictos: results.conflictos.length,
      errores: results.errores.length
    });
    res.json(results);
  } catch(e) { res.status(400).json({ error: 'Error procesando archivo: '+e.message }); }
});

// ── HELPER COMPARTIDO: parsear planilla Excel → JSON (sin guardar en DB) ─────
async function parsearPlanillaXLSX(buffer) {
  const rawRows = await leerFilas(buffer);
  if (!rawRows.length) throw new Error('Sin datos en el archivo');

  const norm = h => String(h).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/^["']|["']$/g,'').trim();
  // Año escolar paraguayo: Cuota 1 = Marzo, Cuota 2 = Abril, ..., Cuota 10 = Diciembre
  // Cuota 11 = Enero, Cuota 12 = Febrero (meses restantes inicio/fin de año)
  const mesMap = {
    marzo:'Cuota 1',  abril:'Cuota 2',      mayo:'Cuota 3',      junio:'Cuota 4',
    julio:'Cuota 5',  agosto:'Cuota 6',      septiembre:'Cuota 7',setiembre:'Cuota 7',
    octubre:'Cuota 8',noviembre:'Cuota 9',   diciembre:'Cuota 10',
    enero:'Cuota 11', febrero:'Cuota 12',
    'cuota 1':'Cuota 1','cuota 2':'Cuota 2','cuota 3':'Cuota 3','cuota 4':'Cuota 4',
    'cuota 5':'Cuota 5','cuota 6':'Cuota 6','cuota 7':'Cuota 7','cuota 8':'Cuota 8',
    'cuota 9':'Cuota 9','cuota 10':'Cuota 10','cuota 11':'Cuota 11','cuota 12':'Cuota 12',
  };

  // Fila de cabeceras: buscar la primera fila que tenga "cedula" o "ci"
  let headerRowIdx = -1, headers = [];
  for (let i = 0; i < Math.min(10, rawRows.length); i++) {
    if (rawRows[i].some(c => /cedula|c\.i\.|^ci$/.test(norm(String(c))))) {
      headerRowIdx = i;
      headers = rawRows[i].map(c => (c === '' || c == null) ? '' : String(c));
      break;
    }
  }
  if (headerRowIdx < 0) throw new Error('No se encontró columna "Cédula" o "CI" en el archivo');

  const dataRows  = rawRows.slice(headerRowIdx + 1);
  const ciIdx     = headers.findIndex(h => /cedula|c\.i\.|^ci$/.test(norm(h)));
  const nombreIdx = headers.findIndex(h => /nombre|alumno/i.test(norm(h)));
  const matIdx    = headers.findIndex(h => /matricula/i.test(norm(h)));
  const pagoStart = matIdx >= 0 ? matIdx : (ciIdx >= 0 ? ciIdx + 1 : 2);
  const pagoIdxs  = headers.reduce((acc, h, idx) => { if (idx >= pagoStart) acc.push({ idx, h: h.trim() }); return acc; }, []);

  // Concepto detectado para cada columna de pago
  const conceptos = pagoIdxs.map(({ h }) => {
    const hN = norm(h);
    if (/matricula/.test(hN)) return 'Matrícula';
    return mesMap[hN] || h.trim();
  });

  // Cache de alumnos sin CI para búsqueda por nombre
  const normNombre = s => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\s+/g,' ').trim();
  const alumnosSinCI = db.prepare("SELECT id, COALESCE(nombre,'') as nombre, COALESCE(apellido,'') as apellido FROM alumnos WHERE ci IS NULL OR ci=''").all();

  const filas = [];
  dataRows.forEach(row => {
    const ciRaw = ciIdx >= 0 ? row[ciIdx] : '';
    const ci = typeof ciRaw === 'number' ? String(Math.round(ciRaw)) : String(ciRaw||'').replace(/[^0-9]/g,'');

    const nombreCompleto = nombreIdx >= 0 ? String(row[nombreIdx]||'').trim() : '';
    const partes = nombreCompleto.split(/\s+/).filter(Boolean);
    let nombre = nombreCompleto, apellido = '';
    if (partes.length >= 3) { nombre = partes.slice(0,Math.ceil(partes.length/2)).join(' '); apellido = partes.slice(Math.ceil(partes.length/2)).join(' '); }
    else if (partes.length === 2) { nombre = partes[0]; apellido = partes[1]; }

    // Saltar filas completamente vacías (sin CI ni nombre)
    if ((!ci || ci.length < 5) && !nombreCompleto) return;

    // Montos: mapeo ESTRICTO por índice de columna — nunca por valor
    const montos = pagoIdxs.map(({ idx }) => {
      const cv = row[idx];
      if (typeof cv === 'number') return cv > 0 ? cv : 0;
      const s = String(cv||'').trim();
      if (!s) return 0;
      const m = parseFloat(s.replace(/[^0-9.]/g,'').replace(/\./g,''));
      return (!isNaN(m) && m > 0) ? m : 0;
    });

    // Buscar alumno:
    // 1) Si la fila TIENE CI → buscar SOLO por CI exacta. Si no coincide = alumno nuevo (no caer al nombre).
    // 2) Si la fila NO tiene CI → buscar SOLO por nombre+apellido exacto contra alumnos sin CI en el sistema.
    let existente = null;
    let alumno_id = null;
    let match_tipo = null;
    const tieneCI = ci && ci.length >= 5;
    if (tieneCI) {
      existente = db.prepare('SELECT a.id, a.ci as ci_sistema, a.nombre as nombre_sistema, a.apellido as apellido_sistema, a.carrera_id, c.nombre as carrera_nombre FROM alumnos a LEFT JOIN carreras c ON a.carrera_id=c.id WHERE a.ci=?').get(ci);
      if (existente) {
        alumno_id = existente.id;
        // Verificar si el nombre también coincide exactamente
        const normSis = normNombre((existente.nombre_sistema||'') + ' ' + (existente.apellido_sistema||''));
        const normSisInv = normNombre((existente.apellido_sistema||'') + ' ' + (existente.nombre_sistema||''));
        const normPlan = normNombre(nombreCompleto);
        const nombreCoincide = nombreCompleto && (normSis === normPlan || normSisInv === normPlan);
        match_tipo = nombreCoincide ? 'ci_nombre' : 'ci';
      }
      // SI tiene CI pero no coincide con nadie → es alumno nuevo, NO buscar por nombre
    } else if (nombreCompleto) {
      // Solo buscar por nombre cuando la fila no tiene CI
      const normTarget = normNombre(nombreCompleto);
      const match = alumnosSinCI.find(al => {
        const nombreAp = normNombre((al.nombre||'') + ' ' + (al.apellido||''));
        const apNombre = normNombre((al.apellido||'') + ' ' + (al.nombre||''));
        return nombreAp === normTarget || apNombre === normTarget;
      });
      if (match) {
        alumno_id = match.id;
        existente = db.prepare('SELECT a.id, a.ci as ci_sistema, a.nombre as nombre_sistema, a.apellido as apellido_sistema, a.carrera_id, c.nombre as carrera_nombre FROM alumnos a LEFT JOIN carreras c ON a.carrera_id=c.id WHERE a.id=?').get(match.id) || match;
        match_tipo = 'nombre';
      }
    }

    let carrera_anterior = null;
    let tiene_pagos = false;
    let nombre_sistema = null;
    if (existente) {
      const pc = db.prepare('SELECT COUNT(*) as n FROM pagos WHERE alumno_id=?').get(existente.id);
      tiene_pagos = pc.n > 0;
      if (existente.carrera_id) carrera_anterior = { id: existente.carrera_id, nombre: existente.carrera_nombre || existente.carrera_id };
      nombre_sistema = ((existente.nombre_sistema||'') + ' ' + (existente.apellido_sistema||'')).trim() || null;
    }

    filas.push({ ci, nombre, apellido, nombreCompleto, alumno_existente: !!existente, alumno_id: alumno_id||null, montos, carrera_anterior: carrera_anterior||null, tiene_pagos, match_tipo, nombre_sistema });
  });

  return { columnas: pagoIdxs.map(p => p.h), conceptos, filas };
}

// ── PASO 1: PREVISUALIZAR planilla (parse sin guardar, para revisión manual) ─
app.post('/api/pagos/previsualizar-planilla', auth(ADM), upload.single('archivo'), async (req, res) => {
  try {
    const { carrera_id, curso_id } = req.body;
    const parsed = await parsearPlanillaXLSX(req.file.buffer);
    res.json({ carrera_id, curso_id, ...parsed });
  } catch(e) { res.status(400).json({ error: 'Error al leer planilla: '+e.message }); }
});

// ── PASO 2: CONFIRMAR importación (recibe JSON revisado por usuario, guarda en DB) ─
app.post('/api/pagos/importar-planilla-confirmada', auth(ADM), (req, res) => {
  try {
    const { carrera_id, curso_id, conceptos, filas } = req.body;
    if (!Array.isArray(conceptos) || !Array.isArray(filas)) return res.status(400).json({ error: 'Datos inválidos' });

    const normId = s => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,'');
    const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
    const carr = carrera_id ? db.prepare('SELECT id,codigo,nombre FROM carreras WHERE id=?').get(carrera_id) : null;

    const stmtCI      = db.prepare('SELECT id,carrera_id,curso_id,usuario_id FROM alumnos WHERE ci=?');
    const stmtChkMail = db.prepare('SELECT id FROM usuarios WHERE email=? AND COALESCE(ci,\'\')!=?');
    const stmtUsuEx   = db.prepare('SELECT id FROM usuarios WHERE ci=?');
    const stmtInsUsu  = db.prepare('INSERT INTO usuarios (id,nombre,apellido,ci,email,password_hash,rol,activo) VALUES (?,?,?,?,?,?,?,1)');
    const stmtCnt     = db.prepare('SELECT COUNT(*) as n FROM alumnos WHERE carrera_id=?');
    const stmtInsAl   = db.prepare('INSERT INTO alumnos (id,usuario_id,matricula,carrera_id,curso_id,fecha_ingreso,estado,ci,nombre,apellido) VALUES (?,?,?,?,?,?,?,?,?,?)');
    const stmtUpdAl   = db.prepare('UPDATE alumnos SET carrera_id=?,curso_id=? WHERE id=?');
    const stmtAsigs   = db.prepare('SELECT id FROM asignaciones WHERE curso_id=? AND periodo_id=?');
    const stmtInsNota = db.prepare('INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)');
    const stmtChkPago = db.prepare("SELECT id FROM pagos WHERE alumno_id=? AND concepto=? AND periodo_id=? AND estado='Pagado'");
    const stmtInsPago = db.prepare('INSERT INTO pagos (id,alumno_id,periodo_id,concepto,monto,fecha_pago,estado,medio_pago) VALUES (?,?,?,?,?,?,?,?)');

    const results = { ok: 0, errores: [], alumnos_creados: 0, alumnos_actualizados: 0, credenciales: [] };

    const stmtByID = db.prepare('SELECT id,carrera_id,curso_id,usuario_id FROM alumnos WHERE id=?');
    db.transaction(() => {
      filas.forEach(({ ci, nombre, apellido, nombreCompleto, montos, alumno_id, reasignar }) => {
        // Saltar solo filas completamente vacías (sin nombre ni alumno_id)
        if (!nombreCompleto && !nombre && !alumno_id) return;
        const ciValida = ci && ci.length >= 5;
        try {
          let al = alumno_id ? stmtByID.get(alumno_id) : null;
          if (!al && ciValida) al = stmtCI.get(ci);

          if (!al && carrera_id) {
            const _yrI1 = nowSys().getFullYear(); const _pfxI1 = carr ? `${carr.codigo}-${_yrI1}-` : null;
            const _matsI1 = _pfxI1 ? db.prepare('SELECT matricula FROM alumnos WHERE carrera_id=? AND matricula LIKE ?').all(carrera_id, _pfxI1+'%') : [];
            const _maxI1 = _matsI1.reduce((mx,r)=>{const n=parseInt((r.matricula||'').slice((_pfxI1||'').length))||0;return Math.max(mx,n);},0);
            const matricula = carr ? `${_pfxI1}${String(_maxI1+1).padStart(3,'0')}` : null;
            const aid = 'a_'+Date.now()+'_'+Math.random().toString(36).slice(2,5);
            let uid = null;
            if (ciValida) {
              // Con CI: crear cuenta de usuario
              let emailAuto = emailAlumnoGenerado(nombre, apellido, ci, '');
              const usuEx = stmtUsuEx.get(ci);
              if (!usuEx) {
                uid = 'u_e_'+Date.now()+'_'+Math.random().toString(36).slice(2,4);
                try { stmtInsUsu.run(uid, nombre, apellido, ci, emailAuto, bcrypt.hashSync(ci,10), 'alumno'); } catch { uid = null; }
              } else { uid = usuEx.id; }
              stmtInsAl.run(aid, uid, matricula, carrera_id, curso_id||null, nowDate(), 'Activo', ci, nombre, apellido);
              results.credenciales.push({ nombre: nombreCompleto||`${nombre} ${apellido}`, usuario: emailAuto, password: ci });
            } else {
              // Sin CI: estado Activo (CI nula es el indicador de que falta la cédula)
              stmtInsAl.run(aid, null, matricula, carrera_id, curso_id||null, nowDate(), 'Activo', null, nombre, apellido);
            }
            if (curso_id) stmtAsigs.all(curso_id, periodo?.id||null).forEach(a => { try { stmtInsNota.run('n_'+Date.now()+'_'+Math.random().toString(36).slice(2,5), aid, a.id, 'Pendiente'); } catch {} });
            al = { id: aid };
            results.alumnos_creados++;
          } else if (al && carrera_id) {
            // Respetar la elección del admin: reasignar=true → mover, reasignar=false → mantener
            if (reasignar !== false) {
              const cN = curso_id || al.curso_id;
              if (al.carrera_id !== carrera_id || al.curso_id !== cN) {
                stmtUpdAl.run(carrera_id, cN, al.id);
                // Se quitan las planillas vacías de donde estaba y queda en la auditoría (carrera o curso)
                aplicarCambioDeUbicacion(al.id, req.user.id, { carrera_id: al.carrera_id, curso_id: al.curso_id });
                if (cN && cN !== al.curso_id) stmtAsigs.all(cN, periodo?.id||null).forEach(a => { try { stmtInsNota.run('n_'+Date.now()+'_'+Math.random().toString(36).slice(2,5), al.id, a.id, 'Pendiente'); } catch {} });
                results.alumnos_actualizados++;
              }
            }
            // reasignar=false → solo importar pagos, sin cambiar carrera
          }

          if (!al) return;
          (montos||[]).forEach((monto, j) => {
            const m = parseFloat(monto)||0;
            if (m <= 0) return;
            const concepto = conceptos[j];
            if (!concepto) return;
            if (stmtChkPago.get(al.id, concepto, periodo?.id||null)) return;
            stmtInsPago.run('pg_'+Date.now()+'_'+Math.random().toString(36).slice(2,4), al.id, periodo?.id||null, concepto, m, nowDate(), 'Pagado', 'Transferencia');
            results.ok++;
          });
        } catch(e) { results.errores.push(`CI ${ci}: ${e.message}`); }
      });
    })();

    audit(req.user.id,'CREATE','pagos_importacion',carrera_id||'?',{ ok: results.ok, creados: results.alumnos_creados });
    res.json(results);
  } catch(e) { res.status(400).json({ error: 'Error al importar: '+e.message }); }
});

// ── IMPORTACIÓN PLANILLA DE PAGOS (formato: Nombre | CI | Matrícula | mes1 | mes2...) ─
app.post('/api/pagos/importar-planilla', auth(ADM), upload.single('archivo'), async (req, res) => {
  try {
    const { carrera_id, curso_id } = req.body;

    const rawRows = await leerFilas(req.file.buffer);
    if (!rawRows.length) return res.status(400).json({ error: 'Sin datos en el archivo' });

    const norm = h => String(h).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/^["']|["']$/g,'').trim();
    const normId = s => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,'');

    // Encontrar fila de cabeceras buscando "cedula"/"ci" en las primeras 10 filas
    // Con raw:true, las celdas de texto siguen siendo strings; convertir todo a string para búsqueda
    let headerRowIdx = -1, headers = [];
    for (let i = 0; i < Math.min(10, rawRows.length); i++) {
      const row = rawRows[i];
      if (row.some(cell => /cedula|c\.i\.|^ci$/.test(norm(String(cell))))) {
        headerRowIdx = i;
        // Convertir a string preservando texto (números en cabecera → string)
        headers = row.map(c => (c === '' || c === null || c === undefined) ? '' : String(c));
        break;
      }
    }
    if (headerRowIdx < 0) return res.status(400).json({ error: 'No se encontró fila de encabezados (debe tener columna "Cédula" o "CI")' });

    const dataRows = rawRows.slice(headerRowIdx + 1);
    const ciIdx        = headers.findIndex(h => /cedula|c\.i\.|^ci$/.test(norm(h)));
    const nombreIdx    = headers.findIndex(h => /nombre|alumno/i.test(norm(h)));
    const matriculaIdx = headers.findIndex(h => /matricula/i.test(norm(h)));

    // Columnas de pago: desde Matrícula en adelante (o desde CI+1 si no hay Matrícula)
    const pagoStart = matriculaIdx >= 0 ? matriculaIdx : (ciIdx >= 0 ? ciIdx + 1 : 2);
    const pagoIdxs = headers.reduce((acc, h, idx) => { if (idx >= pagoStart) acc.push({ idx, h }); return acc; }, []);

    const mesMap = {
      marzo:'Cuota 1',  abril:'Cuota 2',      mayo:'Cuota 3',      junio:'Cuota 4',
      julio:'Cuota 5',  agosto:'Cuota 6',      septiembre:'Cuota 7',setiembre:'Cuota 7',
      octubre:'Cuota 8',noviembre:'Cuota 9',   diciembre:'Cuota 10',
      enero:'Cuota 11', febrero:'Cuota 12',
      'cuota 1':'Cuota 1','cuota 2':'Cuota 2','cuota 3':'Cuota 3','cuota 4':'Cuota 4',
      'cuota 5':'Cuota 5','cuota 6':'Cuota 6','cuota 7':'Cuota 7','cuota 8':'Cuota 8',
      'cuota 9':'Cuota 9','cuota 10':'Cuota 10','cuota 11':'Cuota 11','cuota 12':'Cuota 12',
    };

    const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
    const carr = carrera_id ? db.prepare('SELECT id,codigo,nombre FROM carreras WHERE id=?').get(carrera_id) : null;

    // Pre-compilar statements (error rápido si falta alguna columna)
    const stmtBuscarCI   = db.prepare('SELECT id,carrera_id,curso_id,usuario_id FROM alumnos WHERE ci=?');
    const stmtBuscarNom  = db.prepare("SELECT id,carrera_id,curso_id,usuario_id FROM alumnos WHERE LOWER(COALESCE(nombre,'')||' '||COALESCE(apellido,'')) LIKE ? OR LOWER(COALESCE(apellido,'')||' '||COALESCE(nombre,'')) LIKE ?");
    const stmtCheckEmail = db.prepare('SELECT id FROM usuarios WHERE email=? AND COALESCE(ci,\'\')!=?');
    const stmtUsuExiste  = db.prepare('SELECT id FROM usuarios WHERE ci=?');
    const stmtInsertUsu  = db.prepare('INSERT INTO usuarios (id,nombre,apellido,ci,email,password_hash,rol,activo) VALUES (?,?,?,?,?,?,?,1)');
    const stmtCntAlumnos = db.prepare('SELECT COUNT(*) as n FROM alumnos WHERE carrera_id=?');
    const stmtInsertAl   = db.prepare('INSERT INTO alumnos (id,usuario_id,matricula,carrera_id,curso_id,fecha_ingreso,estado,ci,nombre,apellido) VALUES (?,?,?,?,?,?,?,?,?,?)');
    const stmtUpdateAl   = db.prepare('UPDATE alumnos SET carrera_id=?,curso_id=? WHERE id=?');
    const stmtAsigs      = db.prepare('SELECT id FROM asignaciones WHERE curso_id=? AND periodo_id=?');
    const stmtInsertNota = db.prepare('INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)');
    const stmtCheckPago  = db.prepare("SELECT id FROM pagos WHERE alumno_id=? AND concepto=? AND periodo_id=? AND estado='Pagado'");
    const stmtInsertPago = db.prepare('INSERT INTO pagos (id,alumno_id,periodo_id,concepto,monto,fecha_pago,estado,medio_pago) VALUES (?,?,?,?,?,?,?,?)');

    const results = { ok: 0, conflictos: [], errores: [], sin_alumno: [], alumnos_creados: 0, alumnos_actualizados: 0, credenciales: [], columnas: pagoIdxs.map(p => p.h) };

    db.transaction(() => {
      dataRows.forEach((row, i) => {
        // raw:true → CI puede ser número o string; normalizar a string limpio
        const ciRaw = ciIdx >= 0 ? row[ciIdx] : '';
        const ci = typeof ciRaw === 'number' ? String(Math.round(ciRaw)) : String(ciRaw||'').replace(/[^0-9]/g,'');
        if (!ci || ci.length < 5) return;

        // Parsear nombre completo → nombre + apellido
        const nombreCompleto = nombreIdx >= 0 ? String(row[nombreIdx]||'').trim() : '';
        const partes = nombreCompleto.split(/\s+/).filter(Boolean);
        let nombre = nombreCompleto, apellido = '';
        if (partes.length >= 3) {
          nombre = partes.slice(0, Math.ceil(partes.length / 2)).join(' ');
          apellido = partes.slice(Math.ceil(partes.length / 2)).join(' ');
        } else if (partes.length === 2) { nombre = partes[0]; apellido = partes[1]; }

        try {
          let al = stmtBuscarCI.get(ci);

          if (!al && carrera_id) {
            // ── CREAR alumno nuevo ──
            // Usuario: nombre + primeras 3 letras del apellido (ej: alexandro.fig)
            let emailAuto = emailAlumnoGenerado(nombre, apellido, ci, '');

            const _yrI2 = nowSys().getFullYear(); const _pfxI2 = carr ? `${carr.codigo}-${_yrI2}-` : null;
            const _matsI2 = _pfxI2 ? db.prepare('SELECT matricula FROM alumnos WHERE carrera_id=? AND matricula LIKE ?').all(carrera_id, _pfxI2+'%') : [];
            const _maxI2 = _matsI2.reduce((mx,r)=>{const n=parseInt((r.matricula||'').slice((_pfxI2||'').length))||0;return Math.max(mx,n);},0);
            const matricula = carr ? `${_pfxI2}${String(_maxI2+1).padStart(3,'0')}` : null;
            const aid = 'a_'+Date.now()+'_'+Math.random().toString(36).slice(2,5);

            let uid = null;
            const usuExiste = stmtUsuExiste.get(ci);
            if (!usuExiste) {
              uid = 'u_e_'+Date.now()+'_'+Math.random().toString(36).slice(2,4);
              try { stmtInsertUsu.run(uid, nombre, apellido, ci, emailAuto, bcrypt.hashSync(ci,10), 'alumno'); }
              catch { uid = null; }
            } else { uid = usuExiste.id; }

            stmtInsertAl.run(aid, uid, matricula, carrera_id, curso_id||null, nowDate(), 'Activo', ci, nombre, apellido);

            if (curso_id) {
              stmtAsigs.all(curso_id, periodo?.id||null).forEach(asig => {
                try { stmtInsertNota.run('n_'+Date.now()+'_'+Math.random().toString(36).slice(2,5), aid, asig.id, 'Pendiente'); } catch {}
              });
            }
            // Guardar credenciales para mostrar al director
            results.credenciales.push({ nombre: nombreCompleto, usuario: emailAuto, password: ci });
            al = { id: aid };
            results.alumnos_creados++;

          } else if (al && carrera_id) {
            // ── ACTUALIZAR curso si cambió ──
            const cursoNuevo = curso_id || al.curso_id;
            if (al.carrera_id !== carrera_id || al.curso_id !== cursoNuevo) {
              stmtUpdateAl.run(carrera_id, cursoNuevo, al.id);
              // Se quitan las planillas vacías de donde estaba y queda en la auditoría (carrera o curso)
              aplicarCambioDeUbicacion(al.id, req.user.id, { carrera_id: al.carrera_id, curso_id: al.curso_id });
              if (cursoNuevo && cursoNuevo !== al.curso_id) {
                stmtAsigs.all(cursoNuevo, periodo?.id||null).forEach(asig => {
                  try { stmtInsertNota.run('n_'+Date.now()+'_'+Math.random().toString(36).slice(2,5), al.id, asig.id, 'Pendiente'); } catch {}
                });
              }
              results.alumnos_actualizados++;
            }
          }

          // Si no existe y no hay carrera, buscar por nombre
          if (!al && nombreCompleto.length > 3) {
            al = stmtBuscarNom.get('%'+nombreCompleto.toLowerCase()+'%','%'+nombreCompleto.toLowerCase()+'%');
          }

          if (!al) { results.sin_alumno.push(`CI ${ci} — ${nombreCompleto||'sin nombre'}`); return; }

          // ── REGISTRAR PAGOS ──
          // Mapeo ESTRICTO por posición de columna (idx), nunca por valor ni fila
          pagoIdxs.forEach(({ idx, h }) => {
            const cellVal = row[idx];
            let monto;
            if (typeof cellVal === 'number') {
              // Celda numérica real (raw:true) → usar directamente
              monto = cellVal;
            } else {
              // Celda texto: "225.000Gs.", "350,000", etc. → limpiar separadores
              const s = String(cellVal||'').trim();
              if (!s) return;
              // Remover todo excepto dígitos y puntos, luego remover puntos (sep. de miles en Guaraní)
              const cleaned = s.replace(/[^0-9.]/g,'').replace(/\./g,'');
              monto = parseFloat(cleaned);
            }
            if (!monto || isNaN(monto) || monto <= 0) return;

            const hN = norm(h);
            let concepto;
            if (/matricula/.test(hN)) concepto = 'Matrícula';
            else concepto = mesMap[hN] || h.replace(/^["']|["']$/g,'').trim();

            const existing = stmtCheckPago.get(al.id, concepto, periodo?.id||null);
            if (existing) { results.conflictos.push({ ci, concepto, monto, pago_id: existing.id }); return; }

            stmtInsertPago.run('pg_'+Date.now()+'_'+Math.random().toString(36).slice(2,4), al.id, periodo?.id||null, concepto, monto, nowDate(), 'Pagado', 'Transferencia');
            results.ok++;
          });
        } catch(e) { results.errores.push(`CI ${ci}: ${e.message}`); }
      });
    })();

    res.json(results);
  } catch(e) { res.status(400).json({ error: 'Error procesando planilla: '+e.message }); }
});

// Confirmar reemplazo de pago en conflicto
app.put('/api/pagos/:id/reemplazar', auth(ADM), (req, res) => {
  const { concepto, monto, fecha_pago, medio_pago } = req.body;
  const antes = db.prepare('SELECT * FROM pagos WHERE id=?').get(req.params.id);
  if (!antes) return res.status(404).json({ error: 'Pago no encontrado' });
  if (antes.estado === 'Anulado') return res.status(400).json({ error: `El recibo ${antes.nro_recibo || ''} está anulado y no se puede reemplazar.` });
  db.transaction(() => {
    db.prepare('UPDATE pagos SET concepto=?,monto=?,fecha_pago=?,medio_pago=?,estado=? WHERE id=?').run(concepto,monto,fecha_pago,medio_pago||'Transferencia','Pagado',req.params.id);
    for (const [c, nv] of [['concepto', concepto], ['monto', monto], ['fecha_pago', fecha_pago], ['medio_pago', medio_pago || 'Transferencia']]) {
      if (String(antes[c] ?? '') !== String(nv ?? '')) registrarHistorial(db, { pago_id: antes.id, nro_recibo: antes.nro_recibo, usuario_id: req.user.id, accion: 'editado', campo: c, antes: antes[c], despues: nv, motivo: 'Reemplazo desde importación' });
    }
  })();
  res.json({ ok: true, nro_recibo: antes.nro_recibo });
});

// ── PROPAGACIÓN AUTOMÁTICA: nuevo alumno al curso → registrar en notas/asistencia
app.post('/api/alumnos/:id/sincronizar', auth(ADM), (req, res) => {
  const al = db.prepare('SELECT * FROM alumnos WHERE id=?').get(req.params.id);
  if (!al || !al.curso_id) return res.json({ ok: true, notas: 0 });
  const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
  if (!periodo) return res.json({ ok: true, notas: 0 });
  const asigs = db.prepare('SELECT id FROM asignaciones WHERE curso_id=? AND periodo_id=?').all(al.curso_id, periodo.id);
  let cnt = 0;
  db.transaction(() => {
    asigs.forEach(a => {
      try {
        db.prepare('INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)').run('n_'+Date.now()+'_'+Math.random().toString(36).slice(2,5), al.id, a.id, 'Pendiente');
        cnt++;
      } catch {}
    });
  })();
  res.json({ ok: true, notas_creadas: cnt });
});

// ── SINCRONIZACIÓN MASIVA: crear registros de notas faltantes para todos los alumnos activos
app.post('/api/alumnos/sincronizar-todos', auth(ADM), (req, res) => {
  const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
  if (!periodo) return res.json({ ok: true, sincronizados: 0, mensaje: 'Sin período activo' });
  
  const alumnos = db.prepare("SELECT id, curso_id FROM alumnos WHERE estado='Activo' AND curso_id IS NOT NULL").all();
  let totalCreados = 0;
  
  db.transaction(() => {
    alumnos.forEach(al => {
      const asigs = db.prepare('SELECT id FROM asignaciones WHERE curso_id=? AND periodo_id=?').all(al.curso_id, periodo.id);
      asigs.forEach(asig => {
        const existe = db.prepare('SELECT id FROM notas WHERE alumno_id=? AND asignacion_id=?').get(al.id, asig.id);
        if (!existe) {
          try {
            db.prepare('INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)').run('n_'+Date.now()+'_'+Math.random().toString(36).slice(2,5), al.id, asig.id, 'Pendiente');
            totalCreados++;
          } catch {}
        }
      });
    });
  })();
  
  audit(req.user.id, 'SINCRONIZAR_TODOS', 'alumnos', 'bulk', { registros_creados: totalCreados });
  res.json({ ok: true, sincronizados: totalCreados, alumnos_procesados: alumnos.length });
});

// ── CALENDARIO 2026: generar desde 01-mayo hasta 31-julio ─────────────────────
app.post('/api/asistencia/generar-2026', auth(ADM), (req, res) => {
  req.body = { ...req.body, fecha_inicio: '2026-05-01', fecha_fin: '2026-07-31' };
  // Reutilizar la lógica del endpoint generar
  const horarios = db.prepare('SELECT * FROM horarios WHERE asignacion_id IS NOT NULL').all();
  if (!horarios.length) return res.status(400).json({ error: 'No hay horarios configurados' });
  const asigCursoMap = {};
  const alumnosPorCurso = {};
  horarios.forEach(h => {
    const asig = db.prepare('SELECT curso_id FROM asignaciones WHERE id=?').get(h.asignacion_id);
    if (asig) asigCursoMap[h.asignacion_id] = asig.curso_id;
  });
  [...new Set(Object.values(asigCursoMap))].forEach(cid => {
    alumnosPorCurso[cid] = db.prepare("SELECT id FROM alumnos WHERE curso_id=? AND estado='Activo'").all(cid).map(a=>a.id);
  });
  const inicio = new Date('2026-05-01T12:00:00');
  const fin = new Date('2026-07-31T12:00:00');
  const diaNames = ['','Lunes','Martes','Miércoles','Jueves','Viernes'];
  let totalGeneradas = 0;
  const insAs = db.prepare('INSERT OR IGNORE INTO asistencia (id,alumno_id,asignacion_id,fecha,estado) VALUES (?,?,?,?,?)');
  db.transaction(() => {
    const cur = new Date(inicio);
    while (cur <= fin) {
      const diaN = cur.getDay();
      if (diaN >= 1 && diaN <= 5) {
        const diaName = diaNames[diaN];
        const fechaStr = cur.toISOString().split('T')[0];
        horarios.filter(h=>h.dia===diaName).forEach(h=>{
          const cursoId = asigCursoMap[h.asignacion_id];
          const alumnos = cursoId ? (alumnosPorCurso[cursoId]||[]) : [];
          alumnos.forEach(alId=>{
            insAs.run('as_'+fechaStr+'_'+h.asignacion_id+'_'+alId, alId, h.asignacion_id, fechaStr, 'P');
            totalGeneradas++;
          });
        });
      }
      cur.setDate(cur.getDate()+1);
    }
  })();
  res.json({ ok: true, generadas: totalGeneradas, desde: '2026-05-01', hasta: '2026-07-31' });
});

// ── ASISTENCIA POR ALUMNO (para vista personal del alumno) ─────────────────────
app.get('/api/asistencia/alumno/:alumno_id', auth(), (req, res) => {
  const al = db.prepare('SELECT id,usuario_id FROM alumnos WHERE id=?').get(req.params.alumno_id);
  if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
  if (req.user.rol === 'alumno' && al.usuario_id !== req.user.id) return res.status(403).json({ error: 'Sin acceso' });
  res.json(db.prepare(`
    SELECT a.*, m.nombre as materia_nombre
    FROM asistencia a
    JOIN asignaciones asig ON a.asignacion_id=asig.id
    JOIN materias m ON asig.materia_id=m.id
    WHERE a.alumno_id=?
    ORDER BY a.fecha DESC LIMIT 500`).all(req.params.alumno_id));
});
// ── RESUMEN MENSUAL DE ASISTENCIA ─────────────────────────────────────────────
app.get('/api/asistencia/resumen', auth(['director','docente']), (req, res) => {
  const { asignacion_id, anio, mes } = req.query;
  if (!asignacion_id || !anio || !mes) return res.status(400).json({ error: 'asignacion_id, anio y mes son requeridos' });
  const desde = `${anio}-${String(mes).padStart(2,'0')}-01`;
  const hasta = `${anio}-${String(mes).padStart(2,'0')}-${new Date(parseInt(anio), parseInt(mes), 0).getDate()}`;
  const registros = db.prepare(`
    SELECT a.fecha, a.estado, a.alumno_id,
      COALESCE(al.nombre, u.nombre) as nombre,
      COALESCE(al.apellido, u.apellido) as apellido
    FROM asistencia a
    JOIN alumnos al ON a.alumno_id=al.id
    LEFT JOIN usuarios u ON al.usuario_id=u.id
    WHERE a.asignacion_id=? AND a.fecha>=? AND a.fecha<=?
    ORDER BY COALESCE(al.apellido,u.apellido), a.fecha`).all(asignacion_id, desde, hasta);
  // Construir estructura: alumno → fecha → estado
  const alumnos = {};
  const fechas = new Set();
  registros.forEach(r => {
    fechas.add(r.fecha);
    if (!alumnos[r.alumno_id]) alumnos[r.alumno_id] = { nombre: r.nombre, apellido: r.apellido, dias: {} };
    alumnos[r.alumno_id].dias[r.fecha] = r.estado;
  });
  const fechasArr = [...fechas].sort();
  res.json({ alumnos: Object.entries(alumnos).map(([id,a])=>({id,...a})), fechas: fechasArr, desde, hasta });
});

// ── ELIMINAR REGISTROS DE ASISTENCIA POR RANGO ────────────────────────────────
app.delete('/api/asistencia/rango', auth(ADM), (req, res) => {
  const { desde, hasta } = req.body;
  if (!desde || !hasta) return res.status(400).json({ error: 'desde y hasta son requeridos' });
  const result = db.prepare('DELETE FROM asistencia WHERE fecha>=? AND fecha<=?').run(desde, hasta);
  res.json({ ok: true, eliminados: result.changes });
});

// ── ARANCELES (costos) ────────────────────────────────────────────────────────
app.get('/api/aranceles', auth(), (req, res) => {
  const { tipo, carrera_id } = req.query;
  let where = 'WHERE a.activo=1'; const params = [];
  if (tipo) { where += ' AND a.tipo=?'; params.push(tipo); }
  if (carrera_id) { where += ' AND (a.carrera_id=? OR a.carrera_id IS NULL)'; params.push(carrera_id); }
  res.json(db.prepare(`SELECT a.*,c.nombre as carrera_nombre FROM aranceles a
    LEFT JOIN carreras c ON a.carrera_id=c.id ${where} ORDER BY a.tipo,a.concepto`).all(...params));
});
app.post('/api/aranceles', auth(ADM), (req, res) => {
  const { concepto, monto, tipo, carrera_id, descripcion, anio } = req.body;
  const id = 'ar_'+Date.now();
  db.prepare('INSERT INTO aranceles (id,concepto,monto,tipo,carrera_id,descripcion,anio) VALUES (?,?,?,?,?,?,?)').run(id,concepto,monto||0,tipo||'cuota',carrera_id||null,descripcion||null,anio||null);
  res.json({ id });
});
app.put('/api/aranceles/:id', auth(ADM), (req, res) => {
  const { concepto, monto, tipo, carrera_id, descripcion, activo, anio } = req.body;
  db.prepare("UPDATE aranceles SET concepto=?,monto=?,tipo=?,carrera_id=?,descripcion=?,activo=?,anio=?,fecha_actualizacion=date('now') WHERE id=?").run(concepto,monto||0,tipo||'cuota',carrera_id||null,descripcion||null,activo?1:0,anio||null,req.params.id);
  res.json({ ok: true });
});
app.delete('/api/aranceles/:id', auth(ADM), (req, res) => {
  db.prepare('UPDATE aranceles SET activo=0 WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// ── HABILITACIÓN DE EXAMEN (por alumno/tipo) ──────────────────────────────────
app.post('/api/habilitaciones', auth(ADM), (req, res) => {
  const { alumno_id, tipo_examen, asignacion_id, habilitado, motivo } = req.body;
  const id = 'hab_'+Date.now();
  // Upsert: si ya existe, actualizar
  const existente = db.prepare('SELECT id FROM habilitaciones_examen WHERE alumno_id=? AND tipo_examen=? AND (asignacion_id=? OR asignacion_id IS NULL)').get(alumno_id, tipo_examen, asignacion_id||null);
  if (existente) {
    db.prepare("UPDATE habilitaciones_examen SET habilitado=?,habilitado_por=?,motivo=?,fecha=date('now') WHERE id=?").run(habilitado?1:0, req.user.id, motivo||null, existente.id);
    return res.json({ id: existente.id, updated: true });
  }
  db.prepare('INSERT INTO habilitaciones_examen (id,alumno_id,tipo_examen,asignacion_id,habilitado,habilitado_por,motivo) VALUES (?,?,?,?,?,?,?)').run(id,alumno_id,tipo_examen,asignacion_id||null,habilitado?1:0,req.user.id,motivo||null);
  res.json({ id });
});
app.get('/api/habilitaciones/:alumno_id', auth(), (req, res) => {
  res.json(db.prepare(`
    SELECT h.*, m.nombre as materia_nombre
    FROM habilitaciones_examen h
    LEFT JOIN asignaciones a ON h.asignacion_id = a.id
    LEFT JOIN materias m ON a.materia_id = m.id
    WHERE h.alumno_id=?`).all(req.params.alumno_id));
});
app.delete('/api/habilitaciones/:id', auth(['director']), (req, res) => {
  try {
    const h = db.prepare('SELECT * FROM habilitaciones_examen WHERE id=?').get(req.params.id);
    if (!h) return res.status(404).json({ error: 'Habilitación no encontrada' });
    db.prepare('DELETE FROM habilitaciones_examen WHERE id=?').run(req.params.id);
    audit(req.user.id, 'DELETE_HABILITACION', 'habilitaciones_examen', req.params.id, { alumno_id: h.alumno_id, tipo_examen: h.tipo_examen, asignacion_id: h.asignacion_id });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── RE-SEED DOCENTES (para Railway donde la BD ya existía) ────────────────────
app.post('/api/admin/reseed-docentes', auth(ADM), (req, res) => {
  try {
    const { seedDatos } = require('./db');
    // Crear usuarios para docentes que no tienen usuario vinculado
    const docsSinUser = db.prepare("SELECT d.id,d.especialidad,d.titulo,u2.nombre,u2.apellido,u2.email FROM docentes d JOIN usuarios u2 ON d.usuario_id=u2.id WHERE d.usuario_id IS NULL OR d.usuario_id=''").all();
    // Alternativa: buscar docentes cuyo usuario no existe
    const allDocs = db.prepare('SELECT * FROM docentes').all();
    const insU = db.prepare('INSERT OR IGNORE INTO usuarios (id,nombre,apellido,email,password_hash,rol) VALUES (?,?,?,?,?,?)');
    const passDoc = bcrypt.hashSync('docente123', 10);
    let created = 0;
    allDocs.forEach(d => {
      const uid = 'u_' + d.id;
      const userExists = db.prepare('SELECT id FROM usuarios WHERE id=?').get(uid);
      if (!userExists) {
        // Nombre legible para el docente: nombre.apellido@its.edu.py
        const nombre = (d.nombre||d.especialidad||'Docente').toLowerCase().replace(/\s+/g,'').slice(0,15);
        const emailDoc = `${d.id}@its.edu.py`;
        insU.run(uid, d.especialidad||'Docente', '', emailDoc, passDoc, 'docente');
        db.prepare('UPDATE docentes SET usuario_id=? WHERE id=?').run(uid, d.id);
        created++;
      }
    });
    res.json({ ok: true, created, total: allDocs.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── ACTIVIDADES DEL CALENDARIO ACADÉMICO ─────────────────────────────────────
app.get('/api/actividades', auth(), (req, res) => {
  const { desde, hasta, carrera_id } = req.query;
  let where = 'WHERE a.activo=1'; const params = [];
  if (desde) { where += ' AND a.fecha>=?'; params.push(desde); }
  if (hasta) { where += ' AND a.fecha<=?'; params.push(hasta); }
  if (carrera_id) { where += ' AND (a.carrera_id=? OR a.carrera_id IS NULL)'; params.push(carrera_id); }
  res.json(db.prepare(`
    SELECT a.*,
      c.nombre as carrera_nombre,
      m.nombre as materia_nombre,
      u.nombre as autor_nombre, u.apellido as autor_apellido
    FROM actividades a
    LEFT JOIN carreras c ON a.carrera_id=c.id
    LEFT JOIN materias m ON a.materia_id=m.id
    JOIN usuarios u ON a.usuario_id=u.id
    ${where} ORDER BY a.fecha DESC`).all(...params));
});
app.post('/api/actividades', auth(ADM), (req, res) => {
  const { titulo, descripcion, fecha, tipo, carrera_id, materia_id } = req.body;
  if (!titulo || !fecha) return res.status(400).json({ error: 'Título y fecha son obligatorios' });
  const id = 'act_' + Date.now();
  db.prepare('INSERT INTO actividades (id,titulo,descripcion,fecha,tipo,carrera_id,materia_id,usuario_id) VALUES (?,?,?,?,?,?,?,?)').run(id, titulo, descripcion||null, fecha, tipo||'otros', carrera_id||null, materia_id||null, req.user.id);
  res.json({ id });
});
app.put('/api/actividades/:id', auth(ADM), (req, res) => {
  const { titulo, descripcion, fecha, tipo, carrera_id, materia_id } = req.body;
  db.prepare('UPDATE actividades SET titulo=?,descripcion=?,fecha=?,tipo=?,carrera_id=?,materia_id=? WHERE id=?').run(titulo,descripcion||null,fecha,tipo||'otros',carrera_id||null,materia_id||null,req.params.id);
  res.json({ ok: true });
});
app.delete('/api/actividades/:id', auth(ADM), (req, res) => {
  db.prepare('UPDATE actividades SET activo=0 WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// ── HABILITACIONES EN BULK (evita N+1 en loadNotas) ──────────────────────────
app.post('/api/alumnos/habilitaciones-bulk', auth(['director','docente']), (req, res) => {
  const { alumno_ids, asignacion_id } = req.body;
  if (!Array.isArray(alumno_ids) || !alumno_ids.length) return res.json({});
  const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
  if (!periodo) {
    const result = {};
    alumno_ids.forEach(id => { result[id] = { habilitado: true, razon: 'sin_periodo_activo', tipos_habilitados: [], cuotas_faltantes: [] }; });
    return res.json(result);
  }
  const cuotasRequeridas = ['Cuota 1', 'Cuota 2', 'Cuota 3', 'Cuota 4', 'Cuota 5'];
  const placeholders = alumno_ids.map(() => '?').join(',');
  const pagos = db.prepare(`SELECT alumno_id, concepto FROM pagos WHERE alumno_id IN (${placeholders}) AND periodo_id=? AND estado='Pagado'`).all(...alumno_ids, periodo.id);
  const alumnos = db.prepare(`SELECT id,nombre,apellido,habilitado_pago_pendiente FROM alumnos WHERE id IN (${placeholders})`).all(...alumno_ids);
  // Recopilar tipos habilitados por alumno
  const habEspeciales = {};
  if (asignacion_id) {
    // Modo por-asignación: verificar habilitaciones específicas para esta materia (todos los alumnos)
    db.prepare(`SELECT alumno_id, tipo_examen FROM habilitaciones_examen WHERE alumno_id IN (${placeholders}) AND asignacion_id=? AND habilitado=1`)
      .all(...alumno_ids, asignacion_id)
      .forEach(h => {
        if (!habEspeciales[h.alumno_id]) habEspeciales[h.alumno_id] = [];
        if (h.tipo_examen && !habEspeciales[h.alumno_id].includes(h.tipo_examen)) habEspeciales[h.alumno_id].push(h.tipo_examen);
      });
    // Incluir habilitado_recuperatorio de esta asignación
    db.prepare(`SELECT alumno_id FROM habilitaciones_examen WHERE alumno_id IN (${placeholders}) AND asignacion_id=? AND habilitado_recuperatorio=1`)
      .all(...alumno_ids, asignacion_id)
      .forEach(h => {
        if (!habEspeciales[h.alumno_id]) habEspeciales[h.alumno_id] = [];
        if (!habEspeciales[h.alumno_id].includes('parcial_recuperatorio')) habEspeciales[h.alumno_id].push('parcial_recuperatorio');
      });
    // FIX: la habilitación especial global del director (habilitado_pago_pendiente) también
    // debe desbloquear en modo por-asignación — antes solo se aplicaba en modo global, así que
    // un alumno habilitado por esta vía quedaba con la casilla bloqueada en la grilla de notas.
    const TIPOS_TODOS_EX = ['parcial','parcial_recuperatorio','final_ord','final_recuperatorio','complementario','extraordinario'];
    alumnos.filter(al => al.habilitado_pago_pendiente).forEach(al => {
      if (!habEspeciales[al.id]) habEspeciales[al.id] = [];
      TIPOS_TODOS_EX.forEach(t => { if (!habEspeciales[al.id].includes(t)) habEspeciales[al.id].push(t); });
    });
  } else {
    // Modo global: habilitaciones especiales solo para alumnos con flag de mora
    const habWithFlag = alumnos.filter(al => al.habilitado_pago_pendiente).map(al => al.id);
    if (habWithFlag.length) {
      const habPh = habWithFlag.map(() => '?').join(',');
      db.prepare(`SELECT alumno_id, tipo_examen FROM habilitaciones_examen WHERE alumno_id IN (${habPh}) AND habilitado=1 ORDER BY fecha DESC`).all(...habWithFlag)
        .forEach(h => {
          if (!habEspeciales[h.alumno_id]) habEspeciales[h.alumno_id] = [];
          if (!habEspeciales[h.alumno_id].includes(h.tipo_examen)) habEspeciales[h.alumno_id].push(h.tipo_examen);
        });
      db.prepare(`SELECT alumno_id FROM habilitaciones_examen WHERE alumno_id IN (${habPh}) AND habilitado_recuperatorio=1`).all(...habWithFlag)
        .forEach(h => {
          if (!habEspeciales[h.alumno_id]) habEspeciales[h.alumno_id] = [];
          if (!habEspeciales[h.alumno_id].includes('parcial_recuperatorio')) habEspeciales[h.alumno_id].push('parcial_recuperatorio');
        });
    }
  }
  const pagosPorAlumno = {};
  pagos.forEach(p => {
    if (!pagosPorAlumno[p.alumno_id]) pagosPorAlumno[p.alumno_id] = [];
    pagosPorAlumno[p.alumno_id].push(p.concepto);
  });
  const recuperatorioMap = {};
  db.prepare(`SELECT DISTINCT alumno_id FROM habilitaciones_examen WHERE alumno_id IN (${placeholders}) AND habilitado_recuperatorio=1`).all(...alumno_ids)
    .forEach(h => { recuperatorioMap[h.alumno_id] = true; });
  const result = {};
  alumnos.forEach(al => {
    const conceptos = pagosPorAlumno[al.id] || [];
    const faltantes = cuotasRequeridas.filter(c => !conceptos.some(p => p === c));
    const tiposHab = habEspeciales[al.id] || [];
    if (faltantes.length === 0) {
      // Cuotas al día: no bloqueado, pero tipos_habilitados refleja lo pagado por esta asignacion
      result[al.id] = { habilitado: true, razon: 'pago_al_dia', tipos_habilitados: asignacion_id ? tiposHab : [], cuotas_faltantes: [], habilitado_recuperatorio: !!recuperatorioMap[al.id] };
      return;
    }
    result[al.id] = {
      habilitado: asignacion_id ? tiposHab.length > 0 : false,
      razon: tiposHab.length ? 'habilitacion_especial' : 'mora_de_pago',
      tipos_habilitados: tiposHab,
      cuotas_faltantes: faltantes,
      habilitado_recuperatorio: !!recuperatorioMap[al.id],
      alumno: `${al.apellido}, ${al.nombre}`
    };
  });
  res.json(result);
});

// ── BACKUP DE BASE DE DATOS ───────────────────────────────────────────────────
// ── BACKUP AUTOMÁTICO CADA 48 HORAS ──────────────────────────────────────────
// Guardar backups DENTRO del volumen Railway para que persistan entre deploys
const BACKUP_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH
  ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'backups')
  : path.join(__dirname, '../backups');
if (!fs.existsSync(BACKUP_DIR)) { try { fs.mkdirSync(BACKUP_DIR, { recursive: true }); } catch {} }

// Backup cada 48hs (no diario): se guarda la fecha del último backup exitoso en
// `configuracion` y el cron (que sigue corriendo todos los días a las 23:00) se
// fija con eso si ya pasaron 48hs o no, en vez de depender de que el cron mismo
// corra cada dos días — más robusto ante reinicios del servidor.
function yaPasaron48hsDesdeUltimoBackup() {
  const row = db.prepare("SELECT valor FROM configuracion WHERE clave='ultimo_backup_automatico'").get();
  if (!row?.valor) return true;
  const ultimo = new Date(row.valor).getTime();
  return (Date.now() - ultimo) >= 48 * 60 * 60 * 1000;
}
async function hacerBackupAutomatico() {
  try {
    const fecha = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const destino = path.join(BACKUP_DIR, `ITS_auto_${fecha}.db`);
    // VACUUM antes de copiar: compacta la BD y recupera espacio de BLOBs borrados
    try { db.prepare('VACUUM').run(); } catch {}
    fs.copyFileSync(DB_PATH, destino);
    // Mantener solo el último backup en el Volume — cada copia pesa ~430 MB
    const archivos = fs.readdirSync(BACKUP_DIR)
      .filter(f => f.startsWith('ITS_auto_'))
      .sort().reverse();
    archivos.slice(1).forEach(f => {
      try { fs.unlinkSync(path.join(BACKUP_DIR, f)); } catch {}
    });
    console.log(`✅ Backup local: ${destino}`);
    // Subir también a GitHub (capa externa de seguridad)
    await cloudBackupDrive(DB_PATH);
    db.prepare("INSERT OR REPLACE INTO configuracion (clave,valor,descripcion) VALUES ('ultimo_backup_automatico',?,'Fecha del último backup automático (cada 48hs)')").run(new Date().toISOString());
    return destino;
  } catch(e) {
    console.error('Error en backup automático:', e.message);
    return null;
  }
}

// El cron corre todos los días a las 23:00, pero el backup real (con la subida a
// GitHub) solo se ejecuta si ya pasaron 48hs desde el último — reduce a la mitad
// el tráfico de red que generaba el backup diario.
cron.schedule('0 23 * * *', () => {
  if (!yaPasaron48hsDesdeUltimoBackup()) {
    console.log('[BACKUP] Todavía no pasaron 48hs desde el último — se salta hoy.');
    return;
  }
  console.log('[BACKUP] Ejecutando backup (cada 48hs) 23:00 PY...');
  hacerBackupAutomatico();
}, { timezone: 'America/Asuncion' });

// ── CRON: Checkpoint WAL cada 6 horas ────────────────────────────────────────
// El WAL de SQLite puede crecer a cientos de MB si no se consolida. Con WAL mode
// el checkpoint automático ocurre a los 1000 frames pero en Railway con writes
// frecuentes puede acumularse mucho antes de que SQLite lo dispare solo.
cron.schedule('0 */6 * * *', () => {
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
    console.log('[WAL] Checkpoint ejecutado');
  } catch(e) { console.error('[WAL] Error checkpoint:', e.message); }
}, { timezone: 'America/Asuncion' });

// ── CRON: Purga papelera expirada (diario 03:00) ─────────────────────────────
cron.schedule('0 3 * * *', () => {
  try {
    const r = db.prepare("DELETE FROM papelera WHERE expira_en <= datetime('now','localtime')").run();
    if (r.changes > 0) console.log(`[PAPELERA] Purgados ${r.changes} registros expirados`);
  } catch(e) { console.error('[PAPELERA PURGE]', e.message); }
}, { timezone: 'America/Asuncion' });

// ── CRON: Chequeo nocturno de integridad de datos (diario 02:30, antes de la purga) ──
// Detecta anomalías que en el pasado causaron reportes de "el alumno desapareció con
// sus notas y pagos" sin que nadie se enterara hasta semanas después: registros
// huérfanos (apuntan a un alumno/asignación que ya no existe), alumnos activos que no
// pueden iniciar sesión, y alumnos en Papelera a punto de purgarse para siempre.
// Avisa al director en el sistema, igual que el watchdog de WhatsApp.
cron.schedule('30 2 * * *', () => {
  try {
    const problemas = [];

    const sinUsuario = db.prepare(`
      SELECT nombre, apellido FROM alumnos
      WHERE estado='Activo' AND (usuario_id IS NULL OR NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=alumnos.usuario_id))
    `).all();
    if (sinUsuario.length) problemas.push(`👤 <strong>${sinUsuario.length} alumno(s) activo(s) sin usuario vinculado</strong> (no pueden iniciar sesión): ${sinUsuario.slice(0,5).map(a=>a.apellido+', '+a.nombre).join('; ')}${sinUsuario.length>5?'…':''}`);

    const pagosHuerfanos = db.prepare(`SELECT COUNT(*) n FROM pagos p WHERE NOT EXISTS (SELECT 1 FROM alumnos a WHERE a.id=p.alumno_id)`).get().n;
    if (pagosHuerfanos) problemas.push(`💳 <strong>${pagosHuerfanos} pago(s) huérfano(s)</strong> (apuntan a un alumno que ya no existe en el sistema)`);

    const notasHuerfanas = db.prepare(`SELECT COUNT(*) n FROM notas nt WHERE NOT EXISTS (SELECT 1 FROM alumnos a WHERE a.id=nt.alumno_id)`).get().n;
    if (notasHuerfanas) problemas.push(`✏️ <strong>${notasHuerfanas} nota(s) huérfana(s)</strong> (alumno inexistente)`);

    const habsHuerfanasAlumno = db.prepare(`SELECT COUNT(*) n FROM habilitaciones_examen h WHERE NOT EXISTS (SELECT 1 FROM alumnos a WHERE a.id=h.alumno_id)`).get().n;
    if (habsHuerfanasAlumno) problemas.push(`🔓 <strong>${habsHuerfanasAlumno} habilitación(es) huérfana(s)</strong> (alumno inexistente)`);

    const habsAsigHuerfana = db.prepare(`SELECT COUNT(*) n FROM habilitaciones_examen h WHERE h.asignacion_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM asignaciones a WHERE a.id=h.asignacion_id)`).get().n;
    if (habsAsigHuerfana) problemas.push(`🔗 <strong>${habsAsigHuerfana} habilitación(es) con materia eliminada</strong> (la materia/asignación ya no existe)`);

    const porVencer = db.prepare(`SELECT nombre_display FROM papelera WHERE tipo IN ('alumno','alumno_completo') AND expira_en <= datetime('now','+3 days')`).all();
    if (porVencer.length) problemas.push(`🗑️ <strong>${porVencer.length} alumno(s) en Papelera se eliminan definitivamente en menos de 3 días</strong>: ${porVencer.slice(0,5).map(p=>p.nombre_display).join('; ')}${porVencer.length>5?'…':''}. Restaurá desde Limpieza → Papelera si fue un error.`);

    const sinCarreraCurso = db.prepare(`SELECT COUNT(*) n FROM alumnos WHERE estado='Activo' AND (carrera_id IS NULL OR curso_id IS NULL)`).get().n;
    if (sinCarreraCurso) problemas.push(`🎓 <strong>${sinCarreraCurso} alumno(s) activo(s) sin carrera o curso asignado</strong>`);

    if (problemas.length) {
      const director = db.prepare("SELECT id FROM usuarios WHERE rol='director' AND activo=1 LIMIT 1").get();
      const contenido = 'El chequeo nocturno de integridad de datos encontró lo siguiente:<br><ul style="margin:6px 0 0;padding-left:18px">'
        + problemas.map(p => `<li style="margin-bottom:4px">${p}</li>`).join('') + '</ul>';
      // Ya no se crea un aviso visible en la pantalla de inicio (pedido del director,
      // la pantalla estaba muy cargada). Queda registrado en auditoría para consulta.
      audit(director?director.id:null, 'CHEQUEO_INTEGRIDAD', 'sistema', null, { problemas, contenido });
      console.log(`[Integridad] ${problemas.length} problema(s) detectado(s), registrado en auditoría`);
    } else {
      console.log('[Integridad] Sin problemas detectados');
    }
  } catch(e) { console.error('[Integridad] Error:', e.message); }
}, { timezone: 'America/Asuncion' });

console.log('⏰ Backup programado: todos los días a las 23:00 (hora Paraguay) → Volume + GitHub');

// Backup inmediato al iniciar (5s de gracia para que la DB esté lista).
// No en las pruebas automáticas (ITS_TEST): copiaban la base de prueba a backups/ y la rotación de 1 sola copia ITS_auto_* borraba el respaldo real.
if (!process.env.ITS_TEST) setTimeout(() => hacerBackupAutomatico(), 5000);

// ── DIAGNÓSTICO Y LIMPIEZA DE DISCO ─────────────────────────────────────────
app.get('/api/admin/disco', auth(ADM), (req, res) => {
  try {
    const sizeOf = p => { try { return fs.statSync(p).size; } catch { return 0; } };
    const dbSize = sizeOf(DB_PATH);

    // Backups en el Volume
    let backups = [];
    try {
      backups = fs.readdirSync(BACKUP_DIR)
        .filter(f => f.endsWith('.db'))
        .map(f => ({ nombre: f, bytes: sizeOf(path.join(BACKUP_DIR, f)) }))
        .sort((a, b) => b.nombre.localeCompare(a.nombre));
    } catch {}
    const backupTotal = backups.reduce((s, b) => s + b.bytes, 0);

    // BLOBs de archivos en la BD (exámenes adjuntos)
    const blobInfo = db.prepare(`
      SELECT COUNT(*) as cantidad,
             COALESCE(SUM(LENGTH(archivo_data)),0) as bytes_total
      FROM examenes WHERE archivo_data IS NOT NULL`).get();

    // Auditoría: registros más viejos
    const audCount = db.prepare('SELECT COUNT(*) as n FROM auditoria').get();
    const audOld   = db.prepare("SELECT MIN(fecha) as mas_vieja FROM auditoria").get();

    // Memoria del proceso Node.js
    const mem = process.memoryUsage();
    const uptimeSeg = Math.floor(process.uptime());
    const horas = Math.floor(uptimeSeg / 3600);
    const minutos = Math.floor((uptimeSeg % 3600) / 60);
    const segundos = uptimeSeg % 60;

    // Conteo de registros principales
    const totalAlumnos = db.prepare('SELECT COUNT(*) as n FROM alumnos').get().n;
    const totalDocentes = db.prepare("SELECT COUNT(*) as n FROM usuarios WHERE rol='docente'").get().n;
    const totalExamenes = db.prepare('SELECT COUNT(*) as n FROM examenes').get().n;

    res.json({
      db_bytes: dbSize,
      db_mb: (dbSize / 1048576).toFixed(2),
      backups_en_volume: backups,
      backups_total_mb: (backupTotal / 1048576).toFixed(2),
      archivos_adjuntos: {
        cantidad: blobInfo.cantidad,
        bytes: blobInfo.bytes_total,
        mb: (blobInfo.bytes_total / 1048576).toFixed(2)
      },
      auditoria: {
        total_registros: audCount.n,
        mas_vieja: audOld.mas_vieja
      },
      total_estimado_mb: ((dbSize + backupTotal) / 1048576).toFixed(2),
      memoria: {
        rss_mb: (mem.rss / 1048576).toFixed(1),
        heap_usado_mb: (mem.heapUsed / 1048576).toFixed(1),
        heap_total_mb: (mem.heapTotal / 1048576).toFixed(1),
        externo_mb: (mem.external / 1048576).toFixed(1)
      },
      uptime: { horas, minutos, segundos, texto: `${horas}h ${minutos}m ${segundos}s` },
      registros: { alumnos: totalAlumnos, docentes: totalDocentes, examenes: totalExamenes }
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Limpiar disco: borrar backups viejos PRIMERO (no necesita espacio libre), luego VACUUM
app.post('/api/admin/disco/limpiar', auth(ADM), (req, res) => {
  const log = [];
  try {
    // 1. Borrar backups viejos PRIMERO — libera espacio sin necesitar espacio extra
    let liberadoBytes = 0;
    try {
      const archs = fs.readdirSync(BACKUP_DIR)
        .filter(f => f.startsWith('ITS_auto_'))
        .sort().reverse();
      const aEliminar = archs.slice(3);
      aEliminar.forEach(f => {
        try {
          const filePath = path.join(BACKUP_DIR, f);
          const size = fs.statSync(filePath).size;
          fs.unlinkSync(filePath);
          liberadoBytes += size;
          log.push(`🗑 Backup eliminado: ${f} (${(size/1048576).toFixed(1)} MB)`);
        } catch {}
      });
      if (!aEliminar.length) log.push('ℹ Solo hay ≤3 backups locales, nada que eliminar');
      else log.push(`✅ Espacio liberado por backups: ${(liberadoBytes/1048576).toFixed(1)} MB`);
    } catch(e) { log.push('⚠ Error limpiando backups: ' + e.message); }

    // 2. VACUUM de SQLite — ahora hay espacio disponible
    try {
      db.prepare('VACUUM').run();
      log.push('✅ VACUUM ejecutado — base de datos compactada');
    } catch(e) {
      log.push(`⚠ VACUUM no pudo ejecutarse: ${e.message} (el espacio liberado ya fue aplicado)`);
    }

    // Nota: archivos adjuntos de exámenes NUNCA se eliminan automáticamente.
    audit(req.user.id, 'LIMPIAR_DISCO', 'sistema', 'disco', { log });
    res.json({ ok: true, log });
  } catch(e) { res.status(500).json({ error: e.message, log }); }
});

app.get('/api/admin/backup', auth(ADM), (req, res) => {
  const fecha = nowDate();
  const dbPath = DB_PATH || path.join(__dirname, '..', 'data', 'its.db');
  res.setHeader('Content-Disposition', `attachment; filename="ITS_backup_${fecha}.db"`);
  res.setHeader('Content-Type', 'application/octet-stream');
  audit(req.user.id, 'BACKUP', 'sistema', 'backup', { fecha });
  res.sendFile(dbPath);
});

// Probar backup a GitHub manualmente desde el panel
app.post('/api/admin/backup/github-test', auth(ADM), async (req, res) => {
  const token  = process.env.GITHUB_BACKUP_TOKEN;
  const repo   = process.env.GITHUB_BACKUP_REPO;
  if (!token || !repo) {
    return res.json({ ok: false, error: 'Variables GITHUB_BACKUP_TOKEN o GITHUB_BACKUP_REPO no configuradas en Railway' });
  }
  try {
    const fecha    = new Date().toISOString().slice(0,16).replace('T','_').replace(':','-');
    const nombre   = `its_test_${fecha}.db`;
    const contenido = fs.readFileSync(DB_PATH).toString('base64');
    const url = `https://api.github.com/repos/${repo}/contents/backups/${nombre}`;
    const resp = await fetch(url, {
      method: 'PUT',
      headers: { Authorization: `token ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: `Test backup manual ${fecha}`, content: contenido })
    });
    if (resp.ok) {
      const data = await resp.json();
      audit(req.user.id, 'BACKUP', 'sistema', 'github-test', { repo, archivo: nombre });
      res.json({ ok: true, repo, archivo: nombre, url: data.content?.html_url || `https://github.com/${repo}` });
    } else {
      const err = await resp.json().catch(() => ({}));
      res.json({ ok: false, error: `GitHub respondió ${resp.status}: ${err.message || 'error desconocido'}` });
    }
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// ── AUDITORÍA ─────────────────────────────────────────────────────────────────
// ── AUDITORÍA COMPLETA ────────────────────────────────────────────────────────
// ── REGISTRO DE HABILITADOS ────────────────────────────────────────────────────
app.get('/api/admin/habilitados', auth(ADM), (req, res) => {
  const { carrera_id, anio, tipo_examen, division, asignacion_id } = req.query;
  let where = "WHERE h.habilitado=1";
  const params = [];
  if (tipo_examen)   { where += ' AND h.tipo_examen=?'; params.push(tipo_examen); }
  if (carrera_id)    { where += ' AND COALESCE(ca.id, al_ca.id, al_carr.id)=?'; params.push(carrera_id); }
  if (anio)          { where += ' AND COALESCE(cu.anio, al_cu.anio)=?'; params.push(parseInt(anio)); }
  if (division)      { where += ' AND COALESCE(cu.division, al_cu.division)=?'; params.push(division); }
  if (asignacion_id) { where += ' AND h.asignacion_id=?'; params.push(asignacion_id); }
  try {
    // fecha_examen = la fecha cargada en el sistema para ese examen (el acta la propone y el director puede cambiarla).
    // El Parcial Recuperatorio se habilita como 'parcial_recuperatorio' pero el examen se guarda como 'Recuperatorio'.
    const rows = db.prepare(`
      SELECT h.id, h.tipo_examen, h.fecha, h.motivo, h.asignacion_id, h.alumno_id,
        al.nombre as alumno_nombre, al.apellido as alumno_apellido, al.ci as alumno_ci,
        COALESCE(ca.nombre, al_ca.nombre, al_carr.nombre) as carrera_nombre,
        COALESCE(cu.anio, al_cu.anio) as anio,
        COALESCE(cu.division, al_cu.division) as division,
        m.nombre as materia_nombre,
        asig.periodo_id as periodo_id, pe.nombre as periodo_nombre,
        udoc.nombre as docente_nombre, udoc.apellido as docente_apellido,
        (SELECT e.fecha FROM examenes e WHERE e.asignacion_id=h.asignacion_id AND (
            e.tipo=h.tipo_examen
            OR (h.tipo_examen='parcial_recuperatorio' AND e.tipo='Recuperatorio')
            OR (h.tipo_examen='parcial' AND e.tipo='Parcial')
            OR (h.tipo_examen='final_ord' AND e.tipo IN ('final_ordinario','Final'))
            OR (h.tipo_examen='final_recuperatorio' AND e.tipo='Final Recuperatorio')
            OR (h.tipo_examen='complementario' AND e.tipo='Complementario')
            OR (h.tipo_examen='extraordinario' AND e.tipo='Extraordinario'))
          ORDER BY e.fecha DESC LIMIT 1) as fecha_examen,
        uh.nombre as habilitado_por_nombre, uh.apellido as habilitado_por_apellido
      FROM habilitaciones_examen h
      LEFT JOIN alumnos al ON h.alumno_id=al.id
      LEFT JOIN asignaciones asig ON h.asignacion_id=asig.id
      LEFT JOIN periodos pe ON asig.periodo_id=pe.id
      LEFT JOIN docentes doc ON asig.docente_id=doc.id
      LEFT JOIN usuarios udoc ON doc.usuario_id=udoc.id
      LEFT JOIN materias m ON asig.materia_id=m.id
      LEFT JOIN cursos cu ON asig.curso_id=cu.id
      LEFT JOIN carreras ca ON cu.carrera_id=ca.id
      LEFT JOIN cursos al_cu ON al.curso_id=al_cu.id
      LEFT JOIN carreras al_ca ON al_cu.carrera_id=al_ca.id
      LEFT JOIN carreras al_carr ON al.carrera_id=al_carr.id
      LEFT JOIN usuarios uh ON h.habilitado_por=uh.id
      ${where}
      ORDER BY h.fecha DESC`).all(...params);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── HABILITADOS SIN NOTA CARGADA: pagó/se habilitó para rendir, pero el docente ──
// todavía no cargó la nota de ese examen puntual. Pedido del director para la
// sección Gestión de Alumnos → tarjeta "Pagó, falta nota", agrupada por
// carrera → año → materia. h.tipo_examen coincide 1:1 con el nombre de la
// columna en `notas` (final_ord, final_recuperatorio, parcial_recuperatorio,
// complementario, extraordinario), así que se puede leer directo con COALESCE.
function habilitadosSinNotaLista() {
    const rows = db.prepare(`
      SELECT h.id as hab_id, h.tipo_examen, h.fecha as fecha_habilitacion, h.asignacion_id,
        al.id as alumno_id, al.nombre as alumno_nombre, al.apellido as alumno_apellido, al.ci as alumno_ci, al.estado as alumno_estado,
        ca.id as carrera_id, ca.nombre as carrera_nombre,
        cu.anio as anio, cu.division as division,
        m.nombre as materia_nombre,
        ud.nombre as doc_nombre, ud.apellido as doc_apellido,
        e.fecha as fecha_examen, e.hora as hora_examen,
        n.parcial, n.parcial_recuperatorio, n.final_ord, n.final_recuperatorio, n.complementario, n.extraordinario
      FROM habilitaciones_examen h
      JOIN alumnos al   ON h.alumno_id=al.id
      JOIN asignaciones a ON h.asignacion_id=a.id
      JOIN materias m   ON a.materia_id=m.id
      JOIN cursos cu    ON a.curso_id=cu.id
      JOIN carreras ca  ON cu.carrera_id=ca.id
      LEFT JOIN docentes d ON a.docente_id=d.id
      LEFT JOIN usuarios ud ON d.usuario_id=ud.id
      LEFT JOIN notas n ON n.alumno_id=h.alumno_id AND n.asignacion_id=h.asignacion_id
      -- una sola fila por habilitación. El Parcial Recuperatorio se habilita como 'parcial_recuperatorio'
      -- pero su examen se guarda como 'Recuperatorio'
      LEFT JOIN examenes e ON e.id=(SELECT x.id FROM examenes x WHERE x.asignacion_id=h.asignacion_id
        AND (x.tipo=h.tipo_examen OR (h.tipo_examen='parcial_recuperatorio' AND x.tipo='Recuperatorio'))
        ORDER BY x.fecha DESC LIMIT 1)
      WHERE h.habilitado=1 AND al.estado IN ('Activo','Inactivo')
      ORDER BY ca.nombre, cu.anio, m.nombre, al.apellido
    `).all();
    const pendientes = rows
      .filter(r => r[r.tipo_examen] === null || r[r.tipo_examen] === undefined)
      .map(r => ({
        hab_id: r.hab_id, alumno_id: r.alumno_id,
        alumno_nombre: `${r.alumno_apellido||''}, ${r.alumno_nombre||''}`, alumno_ci: r.alumno_ci, estado_alumno: r.alumno_estado,
        carrera_id: r.carrera_id, carrera_nombre: r.carrera_nombre,
        anio: r.anio, division: r.division,
        materia_nombre: r.materia_nombre, asignacion_id: r.asignacion_id,
        docente_nombre: r.doc_apellido ? `${r.doc_apellido}, ${r.doc_nombre||''}` : null,
        tipo_examen: r.tipo_examen, fecha_habilitacion: r.fecha_habilitacion,
        fecha_examen: r.fecha_examen, hora_examen: r.hora_examen,
      }));
    return pendientes;
}
app.get('/api/admin/habilitados-sin-nota', auth(ADM), (req, res) => {
  try { res.json(habilitadosSinNotaLista()); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// PDF con el detalle de qué nota le falta a cada habilitado cuyo examen YA se rindió (lo mismo que ve el director en pantalla).
// Filtros opcionales: fecha (un día puntual), carrera_id, orden=asc|desc (por fecha de examen).
app.get('/api/admin/habilitados-sin-nota.pdf', auth(ADM), async (req, res) => {
  try {
    const { fecha, carrera_id, orden, estado, anio } = req.query;
    const hoy = hoyPY();
    const TIPO = { parcial: 'Parcial', parcial_recuperatorio: 'Parcial Recuperatorio', final_ord: 'Final Ordinario', final_recuperatorio: 'Final Recuperatorio', complementario: 'Final Complementario', extraordinario: 'Final Extraordinario' };
    let l = habilitadosSinNotaLista().filter(r => r.fecha_examen && String(r.fecha_examen).slice(0, 10) < hoy);
    if (fecha) l = l.filter(r => String(r.fecha_examen).slice(0, 10) === fecha);
    if (carrera_id) l = l.filter(r => r.carrera_id === carrera_id);
    if (estado === 'Activo' || estado === 'Inactivo') l = l.filter(r => r.estado_alumno === estado);
    if (anio) l = l.filter(r => String(r.anio) === String(anio));
    const dir = orden === 'desc' ? -1 : 1;
    l.sort((a, b) => (a.carrera_nombre || '').localeCompare(b.carrera_nombre || '') || (a.anio - b.anio) || String(a.division || '').localeCompare(String(b.division || ''))
      || (a.materia_nombre || '').localeCompare(b.materia_nombre || '') || dir * String(a.fecha_examen).localeCompare(String(b.fecha_examen))
      || (a.alumno_nombre || '').localeCompare(b.alumno_nombre || ''));
    // carrera → curso (año + sección) → materia
    const carreras = [];
    l.forEach(r => {
      let car = carreras.find(c => c.id === r.carrera_id);
      if (!car) { car = { id: r.carrera_id, nombre: r.carrera_nombre, cursos: [] }; carreras.push(car); }
      const nomCurso = r.anio + '.° año' + (r.division && r.division !== 'U' ? ' · Sección ' + r.division : '');
      let cur = car.cursos.find(c => c.nombre === nomCurso);
      if (!cur) { cur = { nombre: nomCurso, materias: [] }; car.cursos.push(cur); }
      let mat = cur.materias.find(m => m.id === r.asignacion_id);
      if (!mat) { mat = { id: r.asignacion_id, nombre: r.materia_nombre, docente: r.docente_nombre, filas: [] }; cur.materias.push(mat); }
      const f = String(r.fecha_examen).slice(0, 10);
      mat.filas.push([
        r.alumno_nombre + (r.estado_alumno === 'Inactivo' ? ' (INACTIVO)' : ''), r.alumno_ci || '', 'Falta la nota del ' + (TIPO[r.tipo_examen] || r.tipo_examen),
        fmtDMY(f) + (r.hora_examen ? ' ' + r.hora_examen : ''), diasEntre(f, hoy) + ' días',
      ]);
    });
    const resumenFilas = carreras.map(c => {
      const n = c.cursos.reduce((a, cu) => a + cu.materias.reduce((x, m) => x + m.filas.length, 0), 0);
      const alumnos = new Set(l.filter(r => r.carrera_id === c.id).map(r => r.alumno_id)).size;
      return [c.nombre, n, alumnos];
    });
    if (resumenFilas.length) resumenFilas.push(['TOTAL', l.length, new Set(l.map(r => r.alumno_id)).size]);
    const porDoc = {};
    l.forEach(r => {
      const k = r.docente_nombre || 'Sin docente asignado';
      const d = porDoc[k] || (porDoc[k] = { mats: new Set(), n: 0, carr: new Set() });
      d.mats.add(r.asignacion_id); d.n++; d.carr.add(r.carrera_nombre);
    });
    const resumenDocentes = Object.entries(porDoc).sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))
      .map(([nom, d]) => [nom, d.mats.size, d.n, [...d.carr].join(', ')]);
    const buf = await pdfInforme({
      titulo: 'Habilitados con el examen rendido y sin nota',
      subtitulo: 'Situación al ' + fmtDMY(hoy) + (fecha ? ' · exámenes del ' + fmtDMY(fecha) : '') + (anio ? ' · solo ' + anio + '.° año' : ' · todos los años') + (estado === 'Activo' ? ' · solo alumnos activos' : estado === 'Inactivo' ? ' · solo alumnos inactivos' : ' · alumnos activos e inactivos') +
        '. Alumnos habilitados (pagaron o habilitó Dirección) cuyo examen ya se rindió y el docente todavía no cargó la nota.',
      resumen2: { titulo: 'Docentes con notas sin cargar', columnas: [{ t: 'Docente', w: 190 }, { t: 'Materias', w: 60 }, { t: 'Notas pendientes', w: 90 }, { t: 'Carrera(s)', w: 220 }], filas: resumenDocentes },
      resumen: { titulo: 'Resumen por carrera', columnas: [{ t: 'Carrera', w: 220 }, { t: 'Notas pendientes', w: 90 }, { t: 'Alumnos', w: 70 }], filas: resumenFilas },
      carreras,
      columnas: [{ t: 'Alumno', w: 190 }, { t: 'C.I.', w: 70 }, { t: 'NOTA QUE FALTA', w: 190, estilo: { negrita: true, color: '#b91c1c' } }, { t: 'Examen rendido', w: 100 }, { t: 'Atraso', w: 60, estilo: { negrita: true } }],
      pie: 'Generado el ' + fmtDMY(hoy),
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="habilitados_sin_nota.pdf"');
    res.send(buf);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── HABILITADOS DE MIS MATERIAS (para el docente, ej. desde el celular) ──────
// IMPORTANTE: usar LEFT JOIN (no JOIN) con asignaciones. Habilitaciones viejas o
// creadas como excepción "global" (sin materia específica, asignacion_id NULL o
// apuntando a una asignación que ya no existe) deben seguir siendo visibles para
// el docente que le da clase a ese alumno — antes un JOIN estricto las hacía
// desaparecer silenciosamente aunque el panel del director sí las mostraba.
app.get('/api/docente/habilitados', auth(['docente']), (req, res) => {
  if (!req.user.docenteId) return res.json([]);
  try {
    const rows = db.prepare(`
      SELECT h.id, h.tipo_examen, h.fecha, h.motivo, h.asignacion_id, h.alumno_id,
        asig.periodo_id as periodo_id, pe.nombre as periodo_nombre,
        -- la fecha del final recuperatorio no se muestra al docente (igual que en su lista de exámenes)
        (SELECT e.fecha FROM examenes e WHERE e.asignacion_id=h.asignacion_id AND (
            (h.tipo_examen IN ('final_ord','complementario','extraordinario') AND e.tipo=h.tipo_examen)
            OR (h.tipo_examen='parcial_recuperatorio' AND e.tipo='Recuperatorio'))
          ORDER BY e.fecha DESC LIMIT 1) as fecha_examen,
        al.nombre as alumno_nombre, al.apellido as alumno_apellido, al.ci as alumno_ci,
        COALESCE(ca.nombre, al_ca.nombre, al_carr.nombre) as carrera_nombre,
        COALESCE(cu.anio, al_cu.anio) as anio,
        COALESCE(cu.division, al_cu.division) as division,
        m.nombre as materia_nombre
      FROM habilitaciones_examen h
      LEFT JOIN asignaciones asig ON h.asignacion_id=asig.id
      LEFT JOIN periodos pe ON asig.periodo_id=pe.id
      LEFT JOIN alumnos al ON h.alumno_id=al.id
      LEFT JOIN materias m ON asig.materia_id=m.id
      LEFT JOIN cursos cu ON asig.curso_id=cu.id
      LEFT JOIN carreras ca ON cu.carrera_id=ca.id
      LEFT JOIN cursos al_cu ON al.curso_id=al_cu.id
      LEFT JOIN carreras al_ca ON al_cu.carrera_id=al_ca.id
      LEFT JOIN carreras al_carr ON al.carrera_id=al_carr.id
      WHERE h.habilitado=1 AND al.estado='Activo' AND (
        asig.docente_id=?
        OR (
          h.asignacion_id IS NULL
          AND EXISTS (SELECT 1 FROM asignaciones a2 WHERE a2.curso_id=al.curso_id AND a2.docente_id=?)
        )
      )
      ORDER BY h.fecha DESC`).all(req.user.docenteId, req.user.docenteId);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── ASIGNACIONES ACTIVAS DEL ALUMNO (para selector de materia en pagos/habilitaciones) ──
// Materias del alumno sobre las que se cobra un examen con arancel (parcial recuperatorio, finales, extraordinario):
// las del semestre en curso (hoy el 2.º) Y las del período activo (1.er semestre), cada una con su semestre.
// Antes solo se miraba el período "activo" (Año Lectivo): los recuperatorios del 2.º semestre cuelgan de materias de OTRO
// período y no aparecían para pagar. Orden: semestre en curso primero. Trae también la fecha de recuperatorio / final ya
// programada para mostrarla junto a la materia.
app.get('/api/alumnos/:id/asignaciones-activas', auth(ADM), (req, res) => {
  try {
    const al = db.prepare('SELECT curso_id FROM alumnos WHERE id=?').get(req.params.id);
    if (!al?.curso_id) return res.json([]);
    const act = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
    const vigId = periodoVigenteId();
    const ids = [...new Set([vigId, act && act.id].filter(Boolean))];
    if (!ids.length) return res.json([]);
    const tieneVig = !!vigId && !!db.prepare('SELECT 1 FROM asignaciones WHERE curso_id=? AND periodo_id=? LIMIT 1').get(al.curso_id, vigId);
    const actualId = tieneVig ? vigId : (act ? act.id : ids[0]);
    const asigs = db.prepare(`
      SELECT a.id, m.nombre as materia_nombre, cu.anio, cu.division,
        u.nombre as docente_nombre, u.apellido as docente_apellido,
        a.periodo_id, pe.nombre as periodo_nombre, pe.semestre, pe.fecha_inicio as periodo_inicio,
        (a.periodo_id=?) as es_actual,
        (SELECT MIN(e.fecha) FROM examenes e WHERE e.asignacion_id=a.id AND e.tipo='Recuperatorio') as rec_fecha,
        (SELECT MIN(e.fecha) FROM examenes e WHERE e.asignacion_id=a.id AND e.tipo IN ('Final','final_ord')) as final_fecha
      FROM asignaciones a
      JOIN materias m ON a.materia_id = m.id
      JOIN cursos cu ON a.curso_id = cu.id
      JOIN periodos pe ON a.periodo_id = pe.id
      LEFT JOIN usuarios u ON a.docente_id = u.id
      WHERE a.curso_id = ? AND a.periodo_id IN (${ids.map(() => '?').join(',')})
      ORDER BY es_actual DESC, m.nombre`).all(actualId, al.curso_id, ...ids);
    res.json(asigs);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/auditoria', auth(ADM), (req, res) => {
  const { tabla, accion, usuario_id, rol, desde, hasta, limite } = req.query;
  let where = 'WHERE 1=1'; const params = [];
  if (tabla)      { where += ' AND a.tabla=?';       params.push(tabla); }
  if (accion)     { where += ' AND (a.accion=? OR a.accion LIKE ?)'; params.push(accion, accion+'%'); }
  if (usuario_id) { where += ' AND a.usuario_id=?';  params.push(usuario_id); }
  if (rol)        { where += ' AND u.rol=?';         params.push(rol); }
  if (desde)      { where += ' AND a.fecha>=?';      params.push(desde); }
  if (hasta)      { where += " AND a.fecha<=?";      params.push(hasta+' 23:59:59'); }
  const lim = Math.min(parseInt(limite)||1000, 9999);
  const rows = db.prepare(`
    SELECT a.*, u.nombre as user_nombre, u.apellido as user_apellido, u.rol
    FROM auditoria a
    LEFT JOIN usuarios u ON a.usuario_id=u.id
    ${where} ORDER BY a.fecha DESC LIMIT ?`).all(...params, lim);
  // Estadísticas para el panel
  const stats = db.prepare(`
    SELECT accion, COUNT(*) as total FROM auditoria
    WHERE fecha>=date('now','-30 days') GROUP BY accion ORDER BY total DESC`).all();
  const usuarios_activos = db.prepare(`
    SELECT a.usuario_id, u.nombre, u.apellido, u.rol, COUNT(*) as acciones
    FROM auditoria a JOIN usuarios u ON a.usuario_id=u.id
    WHERE a.fecha>=date('now','-7 days') GROUP BY a.usuario_id ORDER BY acciones DESC LIMIT 10`).all();
  res.json({ registros: rows, stats, usuarios_activos, total: rows.length });
});

app.get('/api/admin/hora-sistema', auth(ADM), (req, res) => {
  const ahora = new Date();
  const ajustada = nowSys();
  res.json({
    iso: ahora.toISOString(),
    local: ahora.toLocaleString('es-PY', { timeZone: 'America/Asuncion' }),
    utc: ahora.toUTCString(),
    tz_env: process.env.TZ || '(no configurada)',
    offset_min: ahora.getTimezoneOffset(),
    server_now: ahora.toString(),
    time_offset_ms: _timeOffsetMs,
    hora_sistema: ajustada.toLocaleString('es-PY', { timeZone: 'America/Asuncion' }),
    hora_sistema_iso: ajustada.toISOString(),
  });
});

app.post('/api/admin/hora-manual', auth(ADM), (req, res) => {
  const { fecha, hora } = req.body; // "2026-05-21" y "21:52"
  if (!fecha || !hora) return res.status(400).json({ error: 'Requiere fecha y hora' });
  // Construir la fecha deseada en la zona horaria del servidor (America/Asuncion)
  // Como el servidor ya tiene TZ=America/Asuncion, new Date(fecha+'T'+hora+':00') es hora local
  const deseada = new Date(`${fecha}T${hora}:00`);
  if (isNaN(deseada.getTime())) return res.status(400).json({ error: 'Fecha u hora inválida' });
  const offset = deseada.getTime() - Date.now();
  _timeOffsetMs = offset;
  try {
    db.prepare("INSERT OR REPLACE INTO configuracion (clave, valor, descripcion) VALUES ('time_offset_ms', ?, 'Offset manual de hora del sistema en milisegundos')").run(String(offset));
  } catch(e) { console.error('Error guardando offset:', e.message); }
  audit(req.user.id, 'SET_HORA_MANUAL', 'sistema', 'hora', { fecha, hora, offset_ms: offset });
  res.json({ ok: true, hora_sistema: nowSys().toLocaleString('es-PY', { timeZone: 'America/Asuncion' }), offset_ms: offset });
});

app.post('/api/admin/hora-reset', auth(ADM), (req, res) => {
  _timeOffsetMs = 0;
  try { db.prepare("DELETE FROM configuracion WHERE clave='time_offset_ms'").run(); } catch {}
  audit(req.user.id, 'RESET_HORA', 'sistema', 'hora', { msg: 'Offset reiniciado a 0' });
  res.json({ ok: true, msg: 'Hora del servidor restaurada (sin offset)' });
});

// GET /api/actividad-reciente — feed de actividad para el director
app.get('/api/actividad-reciente', auth(ADM), (req, res) => {
  const rows = db.prepare(`
    SELECT a.id, a.accion, a.tabla, a.registro_id, a.detalle, a.fecha,
      u.nombre as user_nombre, u.apellido as user_apellido, u.rol as user_rol
    FROM auditoria a
    LEFT JOIN usuarios u ON a.usuario_id=u.id
    WHERE a.accion NOT IN ('LOGIN','LOGIN_FAIL','LOGIN_OK')
    ORDER BY a.fecha DESC LIMIT 40
  `).all();
  res.json(rows);
});

app.delete('/api/admin/auditoria', auth(ADM), (req, res) => {
  // Permite limpiar auditoría anterior a N días (mínimo 30)
  const { dias } = req.body;
  const d = Math.max(parseInt(dias)||90, 30);
  const result = db.prepare(`DELETE FROM auditoria WHERE fecha<date('now','-${d} days')`).run();
  audit(req.user.id, 'PURGE_AUDIT', 'auditoria', null, { dias: d, eliminados: result.changes });
  res.json({ ok: true, eliminados: result.changes });
});

// ── REPARAR NOTAS FALTANTES (alumnos con curso pero sin notas) ───────────────
app.post('/api/admin/reparar-notas', auth(ADM), (req, res) => {
  const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
  if (!periodo) return res.status(400).json({ error: 'No hay periodo activo' });

  const alumnos = db.prepare(`
    SELECT al.id, al.curso_id,
      COALESCE(al.nombre,u.nombre) as nombre,
      COALESCE(al.apellido,u.apellido) as apellido
    FROM alumnos al
    LEFT JOIN usuarios u ON al.usuario_id=u.id
    WHERE al.curso_id IS NOT NULL AND al.estado='Activo'
  `).all();

  let reparados = 0, notasCreadas = 0;
  db.transaction(() => {
    alumnos.forEach(al => {
      const asigs = db.prepare('SELECT id FROM asignaciones WHERE curso_id=? AND periodo_id=?').all(al.curso_id, periodo.id);
      let creoPara = 0;
      asigs.forEach((asig, i) => {
        const existe = db.prepare('SELECT id FROM notas WHERE alumno_id=? AND asignacion_id=?').get(al.id, asig.id);
        if (!existe) {
          try {
            db.prepare('INSERT INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)')
              .run('n_rep_'+Date.now()+'_'+i+'_'+Math.random().toString(36).slice(2,5), al.id, asig.id, 'Pendiente');
            creoPara++;
            notasCreadas++;
          } catch(e) {}
        }
      });
      if (creoPara > 0) reparados++;
    });
  })();

  audit(req.user.id, 'REPARAR_NOTAS', 'notas', 'bulk', { alumnos_reparados: reparados, notas_creadas: notasCreadas });
  res.json({ ok: true, alumnos_reparados: reparados, notas_creadas: notasCreadas });
});

// ── ENDPOINT TEMPORAL ────────────────────────────────────────────────────────
app.post('/api/admin/dbq', auth(ADM), (req, res) => {
  try {
    const { sql, params } = req.body;
    if (!sql) return res.status(400).json({ error: 'sql requerido' });
    const stmt = db.prepare(sql);
    const result = sql.trim().toUpperCase().startsWith('SELECT')
      ? stmt.all(...(params||[]))
      : stmt.run(...(params||[]));
    res.json({ ok: true, result });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/admin/sendwa', auth(ADM), async (req, res) => {
  try {
    const { phone, message } = req.body;
    if (!phone || !message) return res.status(400).json({ error: 'phone y message requeridos' });
    const result = await sendWhatsApp(phone, message);
    res.json({ ok: true, result });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/admin/wa-status', auth(ADM), async (req, res) => {
  try {
    const EVO_URL = process.env.EVOLUTION_URL;
    const EVO_KEY = process.env.EVOLUTION_KEY;
    const EVO_INSTANCE = process.env.EVOLUTION_INSTANCE;
    if (!EVO_URL || !EVO_KEY || !EVO_INSTANCE) return res.json({ error: 'Variables no configuradas', EVO_URL, EVO_INSTANCE });
    const r = await fetch(`${EVO_URL.replace(/\/+$/,'')}/instance/connectionState/${EVO_INSTANCE}`, { headers: { apikey: EVO_KEY } });
    const d = await r.json();
    res.json({ ok: true, status: d, EVO_URL, EVO_INSTANCE });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
// ── FIN ENDPOINT TEMPORAL ─────────────────────────────────────────────────────

// ── DIAGNÓSTICO COMPLETO DEL SISTEMA ────────────────────────────────────────

app.get('/api/admin/diagnostico', auth(ADM), (req, res) => {
  const problemas = [];
  const push = (obj) => problemas.push({ historial:[], accion_disponible:'informativo', nombre:'', apellido:'', ci:'', ...obj });
  const audTrail = (id) => db.prepare("SELECT a.fecha,a.accion,u.nombre as user_nombre,u.apellido as user_apellido,a.detalle FROM auditoria a LEFT JOIN usuarios u ON a.usuario_id=u.id WHERE a.registro_id=? ORDER BY a.fecha ASC").all(id);
  const asigInfo = (id) => db.prepare("SELECT a.*,m.nombre as materia_nombre,ca.nombre as carrera_nombre,cu.anio as curso_anio,cu.division as curso_division,u.nombre as docente_nombre,u.apellido as docente_apellido FROM asignaciones a JOIN materias m ON a.materia_id=m.id JOIN cursos cu ON a.curso_id=cu.id JOIN carreras ca ON cu.carrera_id=ca.id LEFT JOIN docentes d ON a.docente_id=d.id LEFT JOIN usuarios u ON d.usuario_id=u.id WHERE a.id=?").get(id);
  const alumnoInfo = (ci) => ci ? db.prepare("SELECT al.*,c.nombre as carrera_nombre,cu.anio as curso_anio,cu.division as curso_division FROM alumnos al LEFT JOIN usuarios u ON al.usuario_id=u.id LEFT JOIN carreras c ON al.carrera_id=c.id LEFT JOIN cursos cu ON al.curso_id=cu.id WHERE al.ci=? OR u.ci=? LIMIT 1").get(ci,ci) : null;

  // ── BLOQUE 1: SOLICITUDES DE INCORPORACIÓN ─────────────────────────────────
  const solsAprobadas = db.prepare("SELECT * FROM solicitudes_alumno WHERE estado='aprobado'").all();
  for (const sol of solsAprobadas) {
    const ciRaw = String(sol.ci||'').replace(/[^0-9]/g,'');
    const alumno = alumnoInfo(ciRaw);
    const asig = asigInfo(sol.asignacion_id);
    const docente = db.prepare("SELECT u.nombre,u.apellido FROM usuarios u JOIN docentes d ON d.usuario_id=u.id WHERE d.id=?").get(sol.docente_id);
    const hist = audTrail(sol.id);
    const base = { sol_id:sol.id, nombre:sol.nombre, apellido:sol.apellido, ci:sol.ci, asignacion_id:sol.asignacion_id, materia:asig?.materia_nombre||'?', carrera_asig:asig?.carrera_nombre||'?', curso_asig_anio:asig?.curso_anio, curso_asig_division:asig?.curso_division, docente_solicitante:docente?(docente.nombre+' '+docente.apellido):sol.docente_id, fecha_solicitud:sol.fecha, historial:hist };
    if (!alumno) {
      push({ ...base, tipo:'alumno_faltante', gravedad:'critico', mensaje:'Solicitud aprobada pero el alumno NO fue creado en el sistema', accion_disponible:'revertir_y_reaprobar' });
    } else {
      const nota = db.prepare('SELECT * FROM notas WHERE alumno_id=? AND asignacion_id=?').get(alumno.id, sol.asignacion_id);
      const añoDistinto = alumno.curso_anio && asig?.curso_anio && alumno.curso_anio !== asig.curso_anio;
      const extra = { alumno_id:alumno.id, matricula:alumno.matricula, carrera_alumno:alumno.carrera_nombre, curso_alumno_anio:alumno.curso_anio, curso_alumno_division:alumno.curso_division, pagos:db.prepare("SELECT concepto,monto,fecha_pago,estado FROM pagos WHERE alumno_id=? LIMIT 6").all(alumno.id) };
      if (!nota) push({ ...base, ...extra, tipo:'nota_faltante', gravedad:añoDistinto?'advertencia':'critico', mensaje:añoDistinto?`Alumno en ${alumno.curso_anio}° año vinculado a materia de ${asig.curso_anio}° año — falta nota`:'Alumno creado pero falta registro de nota en la materia', accion_disponible:'crear_nota' });
      else if (añoDistinto) push({ ...base, ...extra, tipo:'anio_incorrecto', gravedad:'advertencia', mensaje:`Alumno en ${alumno.curso_anio}° año inscripto en materia de ${asig.curso_anio}° año`, accion_disponible:'informativo' });
    }
  }

  // ── BLOQUE 2: DUPLICADOS ────────────────────────────────────────────────────
  // CI duplicados en usuarios
  const ciDupUsu = db.prepare("SELECT ci, COUNT(*) as n, GROUP_CONCAT(id) as ids, GROUP_CONCAT(nombre||' '||apellido) as nombres FROM usuarios WHERE ci IS NOT NULL AND ci!='' GROUP BY ci HAVING n>1").all();
  for (const d of ciDupUsu) push({ tipo:'ci_duplicado_usuario', gravedad:'critico', mensaje:`CI ${d.ci} aparece ${d.n} veces en usuarios`, ci:d.ci, nombre:d.nombres, extra_ids:d.ids, accion_disponible:'informativo' });

  // CI duplicados en alumnos
  const ciDupAlu = db.prepare("SELECT al.ci, COUNT(*) as n, GROUP_CONCAT(al.id) as ids, GROUP_CONCAT(COALESCE(al.nombre,u.nombre,'')||' '||COALESCE(al.apellido,u.apellido,'')) as nombres, GROUP_CONCAT(al.matricula) as matriculas, GROUP_CONCAT(al.carrera_id) as carreras FROM alumnos al LEFT JOIN usuarios u ON al.usuario_id=u.id WHERE al.ci IS NOT NULL AND al.ci!='' AND al.estado='Activo' GROUP BY al.ci HAVING n>1").all();
  for (const d of ciDupAlu) {
    const ids = (d.ids||'').split(',');
    const noms = (d.nombres||'').split(',');
    const mats = (d.matriculas||'').split(',');
    // Build per-alumno detail for deactivation choices
    const duplicados_detalle = ids.map((id,i)=>({ id:id.trim(), nombre:(noms[i]||'').trim(), matricula:(mats[i]||'').trim() }));
    push({ tipo:'ci_duplicado_alumno', gravedad:'critico', mensaje:`CI ${d.ci} aparece ${d.n} veces en alumnos activos — ${mats}`, ci:d.ci, nombre:d.nombres, matricula:d.matriculas, extra_ids:d.ids, duplicados_detalle, accion_disponible:'desactivar_duplicado' });
  }

  // Email duplicados en usuarios
  const emailDup = db.prepare("SELECT email, COUNT(*) as n, GROUP_CONCAT(nombre||' '||apellido) as nombres FROM usuarios WHERE email IS NOT NULL GROUP BY email HAVING n>1").all();
  for (const d of emailDup) push({ tipo:'email_duplicado', gravedad:'advertencia', mensaje:`Email ${d.email} asignado a ${d.n} usuarios`, nombre:d.nombres, accion_disponible:'informativo' });

  // Matrículas duplicadas
  const matDup = db.prepare("SELECT matricula, COUNT(*) as n, GROUP_CONCAT(id) as ids, GROUP_CONCAT(COALESCE(nombre,'')||' '||COALESCE(apellido,'')) as nombres FROM alumnos WHERE matricula IS NOT NULL AND estado='Activo' GROUP BY matricula HAVING n>1").all();
  for (const d of matDup) push({ tipo:'matricula_duplicada', gravedad:'critico', mensaje:`Matrícula ${d.matricula} asignada a ${d.n} alumnos`, nombre:d.nombres, extra_ids:d.ids, accion_disponible:'informativo' });

  // ── BLOQUE 3: DATOS VACÍOS / INCOMPLETOS ──────────────────────────────────
  // Alumnos sin CI
  const sinCI = db.prepare("SELECT al.id,COALESCE(al.nombre,u.nombre) as nombre,COALESCE(al.apellido,u.apellido) as apellido,al.matricula,c.nombre as carrera_nombre FROM alumnos al LEFT JOIN usuarios u ON al.usuario_id=u.id LEFT JOIN carreras c ON al.carrera_id=c.id WHERE (al.ci IS NULL OR al.ci='') AND (u.ci IS NULL OR u.ci='') AND al.estado='Activo' LIMIT 20").all();
  for (const a of sinCI) push({ tipo:'alumno_sin_ci', gravedad:'advertencia', nombre:a.nombre||'', apellido:a.apellido||'', matricula:a.matricula, carrera_alumno:a.carrera_nombre, alumno_id:a.id, mensaje:'Alumno activo sin número de CI registrado', accion_disponible:'informativo' });

  // Alumnos sin carrera asignada
  const sinCarrera = db.prepare("SELECT al.id,COALESCE(al.nombre,u.nombre) as nombre,COALESCE(al.apellido,u.apellido) as apellido,al.ci,al.matricula FROM alumnos al LEFT JOIN usuarios u ON al.usuario_id=u.id WHERE al.carrera_id IS NULL AND al.estado='Activo' LIMIT 20").all();
  for (const a of sinCarrera) push({ tipo:'alumno_sin_carrera', gravedad:'advertencia', nombre:a.nombre||'', apellido:a.apellido||'', ci:a.ci||'', matricula:a.matricula, alumno_id:a.id, mensaje:'Alumno activo sin carrera asignada', accion_disponible:'informativo' });

  // Alumnos sin curso asignado
  const sinCurso = db.prepare("SELECT al.id,COALESCE(al.nombre,u.nombre) as nombre,COALESCE(al.apellido,u.apellido) as apellido,al.ci,al.matricula,c.nombre as carrera_nombre FROM alumnos al LEFT JOIN usuarios u ON al.usuario_id=u.id LEFT JOIN carreras c ON al.carrera_id=c.id WHERE al.curso_id IS NULL AND al.estado='Activo' LIMIT 20").all();
  for (const a of sinCurso) push({ tipo:'alumno_sin_curso', gravedad:'advertencia', nombre:a.nombre||'', apellido:a.apellido||'', ci:a.ci||'', matricula:a.matricula, carrera_alumno:a.carrera_nombre, alumno_id:a.id, mensaje:'Alumno activo sin año/curso asignado', accion_disponible:'informativo' });

  // Alumnos sin usuario vinculado
  const sinUsuario = db.prepare("SELECT al.id,al.nombre,al.apellido,al.ci,al.matricula,c.nombre as carrera_nombre,cu.anio FROM alumnos al LEFT JOIN usuarios u ON al.usuario_id=u.id LEFT JOIN carreras c ON al.carrera_id=c.id LEFT JOIN cursos cu ON al.curso_id=cu.id WHERE u.id IS NULL AND al.estado='Activo' LIMIT 20").all();
  for (const a of sinUsuario) push({ tipo:'usuario_faltante', gravedad:'critico', nombre:a.nombre||'', apellido:a.apellido||'', ci:a.ci||'', matricula:a.matricula, carrera_alumno:a.carrera_nombre, curso_alumno_anio:a.anio, alumno_id:a.id, mensaje:'Alumno activo sin cuenta de usuario (no puede ingresar al sistema)', accion_disponible:'crear_cuenta' });

  // Docentes sin usuario vinculado
  const docentesSinUsu = db.prepare("SELECT d.id,d.especialidad FROM docentes d LEFT JOIN usuarios u ON d.usuario_id=u.id WHERE u.id IS NULL LIMIT 10").all();
  for (const d of docentesSinUsu) push({ tipo:'docente_sin_usuario', gravedad:'critico', nombre:'Docente '+d.id, mensaje:'Docente registrado sin cuenta de usuario vinculada', accion_disponible:'informativo' });

  // Asignaciones sin docente
  const asigSinDoc = db.prepare("SELECT a.id,m.nombre as materia,ca.nombre as carrera,cu.anio FROM asignaciones a JOIN materias m ON a.materia_id=m.id JOIN cursos cu ON a.curso_id=cu.id JOIN carreras ca ON cu.carrera_id=ca.id WHERE a.docente_id IS NULL LIMIT 10").all();
  for (const a of asigSinDoc) push({ tipo:'asignacion_sin_docente', gravedad:'advertencia', materia:a.materia, carrera_asig:a.carrera, curso_asig_anio:a.anio, mensaje:`Asignación de ${a.materia} (${a.carrera} ${a.anio}°) sin docente asignado`, accion_disponible:'informativo' });

  // ── BLOQUE 4: INTEGRIDAD DE NOTAS ─────────────────────────────────────────
  // Notas con alumno_id que no existe en alumnos
  const notasHuerfanas = db.prepare("SELECT n.id,n.alumno_id,n.asignacion_id FROM notas n LEFT JOIN alumnos al ON n.alumno_id=al.id WHERE al.id IS NULL LIMIT 20").all();
  for (const n of notasHuerfanas) push({ tipo:'nota_huerfana', gravedad:'critico', mensaje:`Nota ${n.id} referencia a alumno_id inexistente (${n.alumno_id})`, accion_disponible:'informativo' });

  // Notas con asignacion_id que no existe
  const notasAsigInval = db.prepare("SELECT n.id,n.alumno_id,n.asignacion_id FROM notas n LEFT JOIN asignaciones a ON n.asignacion_id=a.id WHERE a.id IS NULL LIMIT 20").all();
  for (const n of notasAsigInval) push({ tipo:'nota_asig_invalida', gravedad:'critico', mensaje:`Nota ${n.id} referencia a asignacion_id inexistente (${n.asignacion_id})`, accion_disponible:'informativo' });

  // alumno_sin_notas: movido a Gestión de Alumnos (bloque 4 — sin asignar)

  // ── BLOQUE 5: PAGOS ────────────────────────────────────────────────────────
  // Pagos con alumno_id que no existe
  const pagosSinAlumno = db.prepare("SELECT p.id,p.alumno_id,p.concepto,p.monto,p.fecha_pago FROM pagos p LEFT JOIN alumnos al ON p.alumno_id=al.id WHERE al.id IS NULL LIMIT 10").all();
  for (const p of pagosSinAlumno) push({ tipo:'pago_sin_alumno', gravedad:'critico', mensaje:`Pago ${p.concepto} (${p.fecha_pago}) referencia alumno_id inexistente`, accion_disponible:'informativo' });

  // ── BLOQUE 6: ASISTENCIA ───────────────────────────────────────────────────
  // Asistencia con alumno inexistente
  const asistSinAlumno = db.prepare("SELECT COUNT(*) as n FROM asistencia a LEFT JOIN alumnos al ON a.alumno_id=al.id WHERE al.id IS NULL").get();
  if (asistSinAlumno?.n > 0) push({ tipo:'asistencia_huerfana', gravedad:'advertencia', mensaje:`${asistSinAlumno.n} registro(s) de asistencia con alumno_id inexistente`, accion_disponible:'informativo' });

  // ── BLOQUE 7: USUARIOS Y ACCESO ────────────────────────────────────────────
  // Usuarios inactivos con accesos recientes (últimos 7 días)
  const inactivosActivos = db.prepare("SELECT u.id,u.nombre,u.apellido,u.ci,u.rol,MAX(a.fecha) as ultimo_acceso FROM usuarios u JOIN auditoria a ON a.usuario_id=u.id WHERE u.activo=0 AND a.fecha>=datetime('now','-7 days') GROUP BY u.id LIMIT 10").all();
  for (const u of inactivosActivos) push({ tipo:'usuario_inactivo_activo', gravedad:'advertencia', nombre:u.nombre, apellido:u.apellido, ci:u.ci, mensaje:`Usuario INACTIVO con actividad reciente (${u.ultimo_acceso?.slice(0,16)})`, accion_disponible:'informativo' });

  // Múltiples sesiones del mismo usuario en ventana corta (posible uso compartido)
  const sesionesMultiples = db.prepare("SELECT u.nombre,u.apellido,u.ci,COUNT(*) as logins,MIN(a.fecha) as desde,MAX(a.fecha) as hasta FROM auditoria a JOIN usuarios u ON a.usuario_id=u.id WHERE a.accion='LOGIN' AND a.fecha>=datetime('now','-1 days') GROUP BY a.usuario_id HAVING logins>=5").all();
  for (const s of sesionesMultiples) push({ tipo:'logins_excesivos', gravedad:'info', nombre:s.nombre, apellido:s.apellido, ci:s.ci, mensaje:`${s.logins} inicios de sesión en las últimas 24h (${s.desde?.slice(0,16)} → ${s.hasta?.slice(0,16)})`, accion_disponible:'informativo' });

  // ── BLOQUE 8: EXÁMENES ─────────────────────────────────────────────────────
  // Exámenes sin asignación válida
  const examSinAsig = db.prepare("SELECT e.id,e.tipo,e.fecha FROM examenes e LEFT JOIN asignaciones a ON e.asignacion_id=a.id WHERE a.id IS NULL LIMIT 10").all();
  for (const e of examSinAsig) push({ tipo:'examen_sin_asignacion', gravedad:'advertencia', mensaje:`Examen de tipo "${e.tipo}" (${e.fecha}) sin asignación válida`, accion_disponible:'informativo' });

  // ── BLOQUE 9: PERÍODO ACTIVO ───────────────────────────────────────────────
  const periodos = db.prepare("SELECT * FROM periodos WHERE activo=1").all();
  if (periodos.length===0) push({ tipo:'sin_periodo_activo', gravedad:'critico', mensaje:'No hay período lectivo activo — el sistema no puede registrar notas ni pagos correctamente', accion_disponible:'informativo' });
  if (periodos.length>1)  push({ tipo:'multiples_periodos_activos', gravedad:'critico', mensaje:`Hay ${periodos.length} períodos marcados como activos simultáneamente`, accion_disponible:'informativo' });

  // ── BLOQUE 10: ERRORES RECIENTES ───────────────────────────────────────────
  const erroresRecientes = db.prepare("SELECT * FROM auditoria WHERE accion='ERROR' AND fecha>=datetime('now','-48 hours') ORDER BY fecha DESC LIMIT 15").all();
  for (const err of erroresRecientes) {
    let det={};try{det=JSON.parse(err.detalle||'{}');}catch{}
    push({ tipo:'error_sistema', gravedad:'info', mensaje:`[${err.fecha?.slice(0,16)}] ${err.tabla||'?'} — ${det.error||det.mensaje||'Error sin descripción'}`, fecha:err.fecha, detalle_raw:err.detalle });
  }

  const resumen = {
    total:problemas.length,
    criticos:problemas.filter(p=>p.gravedad==='critico').length,
    advertencias:problemas.filter(p=>p.gravedad==='advertencia').length,
    info:problemas.filter(p=>p.gravedad==='info').length,
    ok:problemas.filter(p=>['critico','advertencia'].includes(p.gravedad)).length===0,
    // Estadísticas generales del sistema
    stats: {
      total_alumnos: db.prepare("SELECT COUNT(*) as n FROM alumnos WHERE estado='Activo'").get()?.n||0,
      total_docentes: db.prepare("SELECT COUNT(*) as n FROM docentes").get()?.n||0,
      total_notas: db.prepare("SELECT COUNT(*) as n FROM notas").get()?.n||0,
      total_pagos: db.prepare("SELECT COUNT(*) as n FROM pagos WHERE estado='Pagado'").get()?.n||0,
      solicitudes_pendientes: db.prepare("SELECT COUNT(*) as n FROM solicitudes_alumno WHERE estado='pendiente'").get()?.n||0,
      errores_hoy: db.prepare("SELECT COUNT(*) as n FROM auditoria WHERE accion='ERROR' AND fecha>=date('now')").get()?.n||0,
      periodo_activo: db.prepare("SELECT nombre,anio FROM periodos WHERE activo=1").get()||null,
    }
  };
  res.json({ resumen, problemas });
});

// ── REPARAR SOLICITUDES APROBADAS ──────────────────────────────────────────
app.post('/api/admin/reparar-solicitudes', auth(ADM), (req, res) => {
  const { sol_id, accion } = req.body; // accion: 'crear_nota'
  const sol = db.prepare('SELECT * FROM solicitudes_alumno WHERE id=?').get(sol_id);
  if (!sol) return res.status(404).json({ error: 'Solicitud no encontrada' });
  if (sol.estado !== 'aprobado') return res.status(400).json({ error: 'Solicitud no está aprobada' });
  const asig = db.prepare('SELECT * FROM asignaciones WHERE id=?').get(sol.asignacion_id);
  if (!asig) return res.status(400).json({ error: 'Asignación no encontrada' });
  const ciRaw = String(sol.ci||'').replace(/[^0-9]/g,'');
  const alumno = ciRaw ? db.prepare("SELECT al.* FROM alumnos al LEFT JOIN usuarios u ON al.usuario_id=u.id WHERE al.ci=? OR u.ci=? LIMIT 1").get(ciRaw,ciRaw) : null;
  if (!alumno) return res.status(400).json({ error: 'Alumno no encontrado en el sistema. Revertir y re-aprobar la solicitud.' });
  if (accion === 'crear_nota') {
    const existe = db.prepare('SELECT id FROM notas WHERE alumno_id=? AND asignacion_id=?').get(alumno.id, asig.id);
    if (existe) return res.json({ ok:true, mensaje:'La nota ya existía', nota_id:existe.id });
    const nid = 'n_rep_'+Date.now();
    db.prepare("INSERT INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)").run(nid, alumno.id, asig.id, 'Pendiente');
    audit(req.user.id,'REPARAR','notas',nid,{ sol_id, alumno_id:alumno.id, asignacion_id:asig.id, ci:sol.ci, nombre:sol.nombre+' '+sol.apellido });
    return res.json({ ok:true, mensaje:'Nota creada correctamente', nota_id:nid, alumno_id:alumno.id });
  }
  if (accion === 'revertir') {
    db.prepare("UPDATE solicitudes_alumno SET estado='pendiente' WHERE id=?").run(sol_id);
    audit(req.user.id,'REPARAR','solicitudes_alumno',sol_id,{ accion:'revertir_a_pendiente', motivo:'corrección manual' });
    return res.json({ ok:true, mensaje:'Solicitud revertida a pendiente. Ya puede re-aprobarla.' });
  }
  res.status(400).json({ error: 'Acción no reconocida' });
});

// ── REPARAR ALUMNO SIN USUARIO ─────────────────────────────────────────────────
app.post('/api/admin/reparar-alumno', auth(ADM), (req, res) => {
  const { alumno_id, accion } = req.body;
  if (!alumno_id) return res.status(400).json({ error: 'alumno_id requerido' });
  const alumno = db.prepare('SELECT * FROM alumnos WHERE id=?').get(alumno_id);
  if (!alumno) return res.status(404).json({ error: 'Alumno no encontrado' });
  if (accion === 'desactivar') {
    if (alumno.estado === 'Inactivo') return res.json({ ok:true, mensaje:'El alumno ya estaba inactivo' });
    db.prepare("UPDATE alumnos SET estado='Inactivo' WHERE id=?").run(alumno_id);
    audit(req.user.id,'REPARAR','alumnos',alumno_id,{ accion:'desactivar_duplicado', alumno_id, ci:alumno.ci, matricula:alumno.matricula, nombre:(alumno.nombre||'')+(alumno.apellido?' '+alumno.apellido:'') });
    return res.json({ ok:true, mensaje:`Alumno ${alumno.matricula||alumno_id} marcado como Inactivo (duplicado desactivado)`, alumno_id });
  }
  if (accion === 'crear_cuenta') {
    // Verificar que realmente no tiene usuario
    const yaTieneUsu = alumno.usuario_id ? db.prepare('SELECT id FROM usuarios WHERE id=?').get(alumno.usuario_id) : null;
    if (yaTieneUsu) return res.json({ ok:true, mensaje:'El alumno ya tiene cuenta de usuario', usuario_id:yaTieneUsu.id });
    const normStr = (s) => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,'');
    const nNorm = normStr(alumno.nombre);
    const aNorm = normStr(alumno.apellido);
    const ciRaw = String(alumno.ci||'').replace(/[^0-9]/g,'');
    // Check by CI or name
    let finalUid = null;
    if (ciRaw) {
      const exCi = db.prepare('SELECT id FROM usuarios WHERE ci=?').get(ciRaw);
      if (exCi) finalUid = exCi.id;
    }
    if (!finalUid && nNorm && aNorm) {
      const exNombre = db.prepare("SELECT id FROM usuarios WHERE lower(nombre)=? AND lower(apellido)=? LIMIT 1").get(nNorm, aNorm);
      if (exNombre) finalUid = exNombre.id;
    }
    if (!finalUid) {
      // Crear nuevo usuario
      let emailBase = emailAlumnoGenerado(alumno.nombre, alumno.apellido, ciRaw, '');
      const bcrypt = require('bcryptjs');
      const pwHash = bcrypt.hashSync('alumno123', 10);
      finalUid = 'u_a_rep_'+Date.now();
      db.prepare("INSERT INTO usuarios (id,nombre,apellido,email,password_hash,rol,ci,activo) VALUES (?,?,?,?,?,'alumno',?,1)")
        .run(finalUid, alumno.nombre||'', alumno.apellido||'', emailBase, pwHash, ciRaw||null);
    }
    // Vincular alumno → usuario
    db.prepare('UPDATE alumnos SET usuario_id=? WHERE id=?').run(finalUid, alumno_id);
    const usu = db.prepare('SELECT email FROM usuarios WHERE id=?').get(finalUid);
    audit(req.user.id,'REPARAR','alumnos',alumno_id,{ accion:'crear_cuenta_usuario', alumno_id, usuario_id:finalUid, ci:alumno.ci, nombre:alumno.nombre+' '+alumno.apellido, email:usu?.email });
    return res.json({ ok:true, mensaje:`Cuenta creada y vinculada — email: ${usu?.email||finalUid}`, usuario_id:finalUid, email:usu?.email });
  }
  res.status(400).json({ error: 'Acción no reconocida' });
});

// ── ACTA DE EXAMEN (datos para impresión) ─────────────────────────────────────
app.get('/api/examenes/:id/acta', auth(['director','docente']), (req, res) => {
  const ex = db.prepare(`
    SELECT e.*, m.nombre as materia_nombre, ca.nombre as carrera_nombre,
      cu.anio as curso_anio, cu.division as curso_division,
      u.nombre as docente_nombre, u.apellido as docente_apellido,
      p.nombre as periodo_nombre
    FROM examenes e
    LEFT JOIN asignaciones a ON e.asignacion_id=a.id
    LEFT JOIN materias m ON a.materia_id=m.id
    LEFT JOIN cursos cu ON a.curso_id=cu.id
    LEFT JOIN carreras ca ON cu.carrera_id=ca.id
    LEFT JOIN docentes d ON a.docente_id=d.id
    LEFT JOIN usuarios u ON d.usuario_id=u.id
    LEFT JOIN periodos p ON e.periodo_id=p.id
    WHERE e.id=?`).get(req.params.id);
  if (!ex) return res.status(404).json({ error: 'Examen no encontrado' });

  // Tipos de examen FINAL (aplica filtro de habilitación)
  const esFinal = ['Final','Final Recuperatorio','Complementario','Extraordinario'].includes(ex.tipo);

  const asigInfoAct = ex.asignacion_id ? db.prepare('SELECT curso_id FROM asignaciones WHERE id=?').get(ex.asignacion_id) : null;
  const carrera_id_act = asigInfoAct?.curso_id ? db.prepare('SELECT carrera_id FROM cursos WHERE id=?').get(asigInfoAct.curso_id)?.carrera_id : null;

  const todosAlumnos = ex.asignacion_id ? db.prepare(`
    SELECT al.id, al.matricula, al.habilitado_pago_pendiente,
      COALESCE(al.ci,u2.ci) as ci,
      COALESCE(al.nombre,u2.nombre) as nombre, COALESCE(al.apellido,u2.apellido) as apellido,
      n.puntaje_total, n.nota_final, n.estado, n.ausente,
      CASE ?
        WHEN 'Parcial' THEN n.parcial
        WHEN 'Recuperatorio' THEN n.parcial_recuperatorio
        WHEN 'Final' THEN n.final_ord
        WHEN 'Final Recuperatorio' THEN n.final_recuperatorio
        WHEN 'Complementario' THEN n.complementario
        WHEN 'Extraordinario' THEN n.extraordinario
        ELSE n.puntaje_total
      END as puntaje_examen
    FROM alumnos al
    LEFT JOIN usuarios u2 ON al.usuario_id=u2.id
    LEFT JOIN notas n ON n.alumno_id=al.id AND n.asignacion_id=?
    WHERE al.estado='Activo'
      AND (al.curso_id=(SELECT curso_id FROM asignaciones WHERE id=?)
           OR (? IS NOT NULL AND al.carrera_id=? AND al.curso_id IS NULL))
    ORDER BY COALESCE(al.apellido,u2.apellido)`).all(ex.tipo, ex.asignacion_id, ex.asignacion_id, carrera_id_act, carrera_id_act) : [];

  let alumnos = todosAlumnos;
  let excluidos = 0;

  if (esFinal) {
    // Para finales: solo incluir alumnos habilitados
    const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
    const cuotasReq = ['Cuota 1','Cuota 2','Cuota 3','Cuota 4','Cuota 5'];
    const filtrados = [];
    for (const al of todosAlumnos) {
      if (al.habilitado_pago_pendiente) { filtrados.push(al); continue; }
      if (periodo) {
        const pagos = db.prepare("SELECT concepto FROM pagos WHERE alumno_id=? AND periodo_id=? AND estado='Pagado'").all(al.id, periodo.id);
        const conceptos = pagos.map(p=>p.concepto);
        const faltantes = cuotasReq.filter(c=>!conceptos.some(p=>p===c||p.includes(c)));
        if (faltantes.length === 0) filtrados.push(al);
        else excluidos++;
      } else {
        filtrados.push(al); // Sin período activo: no bloquear
      }
    }
    alumnos = filtrados;
  }

  const inst = db.prepare('SELECT * FROM institucion WHERE id=1').get() || {};
  res.json({ examen: ex, alumnos, institucion: inst, excluidos, esFinal });
});

// ── ACTA DE TPS (trabajos prácticos) ─────────────────────────────────────────
app.get('/api/asignaciones/:id/acta-tp', auth(['director','docente']), (req, res) => {
  const asig = db.prepare(`
    SELECT a.*, m.nombre as materia_nombre, ca.nombre as carrera_nombre,
      cu.anio as curso_anio, cu.division as curso_division,
      u.nombre as docente_nombre, u.apellido as docente_apellido,
      p.nombre as periodo_nombre
    FROM asignaciones a
    JOIN materias m ON a.materia_id=m.id
    JOIN cursos cu ON a.curso_id=cu.id
    JOIN carreras ca ON cu.carrera_id=ca.id
    LEFT JOIN docentes d ON a.docente_id=d.id
    LEFT JOIN usuarios u ON d.usuario_id=u.id
    JOIN periodos p ON a.periodo_id=p.id
    WHERE a.id=?`).get(req.params.id);
  if (!asig) return res.status(404).json({ error: 'Asignación no encontrada' });
  const carrera_id_tp = asig.curso_id ? db.prepare('SELECT carrera_id FROM cursos WHERE id=?').get(asig.curso_id)?.carrera_id : null;
  const alumnos = db.prepare(`
    SELECT al.matricula, COALESCE(al.ci,u2.ci) as ci,
      COALESCE(al.nombre,u2.nombre) as nombre, COALESCE(al.apellido,u2.apellido) as apellido,
      n.tp1, n.tp2, n.tp3, n.tp4, n.tp5, n.tp_total
    FROM alumnos al
    LEFT JOIN usuarios u2 ON al.usuario_id=u2.id
    LEFT JOIN notas n ON n.alumno_id=al.id AND n.asignacion_id=?
    WHERE al.estado='Activo'
      AND (al.curso_id=? OR (? IS NOT NULL AND al.carrera_id=? AND al.curso_id IS NULL))
    ORDER BY COALESCE(al.apellido,u2.apellido)`).all(req.params.id, asig.curso_id, carrera_id_tp, carrera_id_tp);
  const inst = db.prepare('SELECT * FROM institucion WHERE id=1').get() || {};
  res.json({ asignacion: asig, alumnos, institucion: inst });
});

// ── HELPERS: Variables de examen ──────────────────────────────────────────────
function examenVars(ex) {
  const curso = `${ex.anio||''}°${ex.division && ex.division!=='U' ? ' Sec.'+ex.division : ''}`;
  return {
    docente:  `${ex.doc_apellido||''} ${ex.doc_nombre||''}`.trim(),
    materia:  ex.materia || '',
    carrera:  ex.carrera || '',
    curso,
    tipo:     ex.tipo || '',
    fecha:    ex.fecha ? new Date(ex.fecha+'T12:00:00').toLocaleDateString('es-PY',{weekday:'long',day:'numeric',month:'long'}) : '',
    hora:     ex.hora || 'A confirmar',
    aula:     ex.aula || 'A confirmar',
  };
}

// ── WHATSAPP — Evolution API ──────────────────────────────────────────────────
function normalizarTelefono(tel) {
  let t = String(tel || '').replace(/\D/g, '');
  if (!t || t.length < 7) return null;
  if (t.startsWith('0')) t = '595' + t.slice(1);
  if (!t.startsWith('595')) t = '595' + t;
  return t;
}
// ── ANTI-SPAM: límite diario y variación de texto ────────────────────────────
const WA_LIMITE_DIARIO = 150; // máximo mensajes por día (50 alumnos + 20 docentes + margen)

function waMensajesHoy() {
  const hoy = new Date().toISOString().split('T')[0]; // 'YYYY-MM-DD'
  // SQLite guarda CURRENT_TIMESTAMP como 'YYYY-MM-DD HH:MM:SS' (espacio, no T)
  // Usar DATE(fecha) para comparar independientemente del formato
  const r = db.prepare("SELECT COUNT(*) as n FROM wa_mensajes WHERE estado='enviado' AND DATE(fecha)=?")
    .get(hoy);
  return r?.n || 0;
}

// Variaciones de apertura y cierre para que cada mensaje sea ligeramente distinto
const WA_APERTURAS = ['', '', '', '¡Hola! ', 'Buen día. ', ''];
const WA_CIERRES   = ['', '\n\n_Atentamente, ITS._', '', '\n\n_Sistema ITS._', '', '\n\n_Saludos._'];

function waVariarTexto(mensaje) {
  const ap = WA_APERTURAS[Math.floor(Math.random() * WA_APERTURAS.length)];
  const ci = WA_CIERRES[Math.floor(Math.random() * WA_CIERRES.length)];
  return ap + mensaje + ci;
}

// Twilio (API oficial de WhatsApp Business) — reemplaza a Evolution API, que quedó
// restringida por Meta para envío automatizado (ver memoria del proyecto, 2026-07-20).
// Si TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN/TWILIO_WHATSAPP_FROM están configurados se
// usa Twilio; si no, cae al camino viejo de Evolution API (por si hace falta volver
// atrás momentáneamente). TWILIO_WHATSAPP_FROM va con el prefijo completo, ej:
// 'whatsapp:+14155238886' (sandbox) o 'whatsapp:+595XXXXXXXXX' (número de producción).
async function _sendWhatsAppTwilio(numero, texto, sid, token, from) {
  try {
    const url = `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`;
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const body = new URLSearchParams({ From: from, To: `whatsapp:+${numero}`, Body: texto });
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok) {
      console.log(`[WA-Twilio] ✅ Enviado a ${numero} → sid:${data.sid}`);
      return { ok: true, numero };
    }
    console.warn(`[WA-Twilio] Falló: ${resp.status} → ${JSON.stringify(data).slice(0, 300)}`);
    return { ok: false, error: `Twilio: ${data.message || resp.status}`, numero };
  } catch(e) {
    console.error('[WA-Twilio] Error fetch:', e.message);
    return { ok: false, error: e.message, numero };
  }
}

// ── REGISTRO DETALLADO DE ENVÍOS DE WHATSAPP (2026-10-20) ─────────────────────────────────────────────────────────
// Cada mensaje que el sistema manda queda anotado aquí: cuándo (hora de Paraguay), a quién (nombre y teléfono), por qué motivo,
// el TEXTO EXACTO enviado, quién lo disparó y si salió o no. Es el registro que revisa el director (WhatsApp → 📒 Registro).
db.exec(`
  CREATE TABLE IF NOT EXISTS wa_registro_envios (
    id TEXT PRIMARY KEY,
    fecha TEXT NOT NULL,
    telefono TEXT NOT NULL,
    destinatario_nombre TEXT,
    destinatario_tipo TEXT,
    destinatario_id TEXT,
    motivo TEXT,
    disparado_por TEXT,
    mensaje TEXT NOT NULL,
    estado TEXT NOT NULL,
    detalle TEXT,
    canal TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_wa_reg_fecha ON wa_registro_envios(fecha);
  CREATE INDEX IF NOT EXISTS idx_wa_reg_tel ON wa_registro_envios(telefono);
`);
const WA_MOTIVOS = {
  aviso_carga_examen_docente: 'Aviso de carga de examen (docente, 24 h antes)',
  recordatorio_examen: 'Recordatorio de examen',
  bienvenida_usuario_y_clave: 'Bienvenida con usuario y contraseña',
  credenciales_reenviadas: 'Reenvío de usuario y contraseña',
  constancia_pago: 'Constancia de pago',
  comprobante_transferencia: 'Comprobante de transferencia',
  recordatorio_compromiso_pago: 'Recordatorio de compromiso de pago',
  alerta_perdida_nota: 'Alerta de posible pérdida de nota',
  aviso_puntajes: 'Aviso de puntajes sin cargar',
  mensaje_manual: 'Mensaje manual del director',
  mensaje_masivo: 'Mensaje masivo a docentes',
  mensaje_programado: 'Mensaje programado',
  respuesta_manual_chat: 'Respuesta manual desde el chat',
  respuesta_bot: 'Respuesta automática del bot',
  otro: 'Otro'
};
function waClasificarMotivo(m) {
  const t = String(m || '');
  if (/Carga de Examen Pendiente/i.test(t)) return 'aviso_carga_examen_docente';
  if (/Bienvenid[oa]\/a/i.test(t)) return 'bienvenida_usuario_y_clave';
  if (/compromiso de pago/i.test(t)) return 'recordatorio_compromiso_pago';
  if (/comprobante/i.test(t)) return 'comprobante_transferencia';
  if (/constancia|pago.*registrad|abon[oó]/i.test(t)) return 'constancia_pago';
  if (/p[eé]rdida de nota/i.test(t)) return 'alerta_perdida_nota';
  if (/puntajes? .*(sin cargar|pendiente)/i.test(t)) return 'aviso_puntajes';
  if (/recordatorio|examen/i.test(t)) return 'recordatorio_examen';
  return 'otro';
}
function waHoraParaguay() {
  return new Date().toLocaleString('sv-SE', { timeZone: 'America/Asuncion' }); // "YYYY-MM-DD HH:MM:SS"
}
function waRegistrarEnvio({ telefono, mensaje, estado, detalle, motivo, por, canal }) {
  try {
    const tel = String(telefono || '').replace(/[^0-9]/g, '');
    const ult = tel.slice(-9);
    let dest = null, tipo = null, did = null;
    if (ult.length >= 7) {
      const al = db.prepare(`SELECT id, nombre, apellido FROM alumnos WHERE replace(replace(replace(replace(telefono,' ',''),'-',''),'+',''),'.','') LIKE ? ORDER BY (estado='Activo') DESC LIMIT 1`).get('%' + ult);
      if (al) { dest = `${al.apellido || ''}, ${al.nombre || ''}`.trim(); tipo = 'alumno'; did = al.id; }
      else {
        const dc = db.prepare(`SELECT d.id, u.nombre, u.apellido FROM docentes d JOIN usuarios u ON u.id=d.usuario_id WHERE replace(replace(replace(replace(d.telefono,' ',''),'-',''),'+',''),'.','') LIKE ? LIMIT 1`).get('%' + ult);
        if (dc) { dest = `${dc.apellido || ''}, ${dc.nombre || ''}`.trim(); tipo = 'docente'; did = dc.id; }
      }
    }
    let quien = 'Sistema (automático)';
    if (por) {
      const u = db.prepare('SELECT nombre, apellido, rol FROM usuarios WHERE id=?').get(por);
      quien = u ? `${u.nombre || ''} ${u.apellido || ''}`.trim() + (u.rol ? ` (${u.rol})` : '') : String(por);
    }
    const mot = (motivo && WA_MOTIVOS[motivo]) ? motivo : waClasificarMotivo(mensaje);
    db.prepare(`INSERT INTO wa_registro_envios (id,fecha,telefono,destinatario_nombre,destinatario_tipo,destinatario_id,motivo,disparado_por,mensaje,estado,detalle,canal)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run('wr_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6), waHoraParaguay(), tel || String(telefono || ''), dest, tipo, did, mot, quien, String(mensaje || ''), estado, detalle ? String(detalle).slice(0, 300) : null, canal || 'whatsapp');
  } catch (e) { console.error('[WA-REGISTRO]', e.message); }
}
// Motivo de un mensaje del registro anterior: primero por su texto; si no se reconoce, por el tipo con que se guardó
function waMotivoViejo(w) {
  const porTexto = waClasificarMotivo(w.mensaje);
  if (porTexto !== 'otro') return porTexto;
  if (w.wtipo === 'bienvenida') return 'bienvenida_usuario_y_clave';
  if (w.wtipo === 'masivo') return 'mensaje_masivo';
  if (w.wtipo === 'programado') return 'mensaje_programado';
  if (w.wtipo === 'individual' && w.enviado_por && w.enviado_por !== 'sistema_auto') return 'mensaje_manual';
  return 'otro';
}
// Una sola vez: pasa al registro nuevo los mensajes anotados antes (tabla wa_mensajes), para tener todo el historial junto.
try {
  if (!db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_wa_registro_backfill_20261020'").get()) {
    const viejos = db.prepare(`SELECT w.id, w.fecha, w.destinatario_telefono tel, w.destinatario_nombre nom, w.destinatario_tipo tdest, w.destinatario_id did, w.mensaje, w.estado, w.enviado_por, w.tipo wtipo,
      u.nombre un, u.apellido ua FROM wa_mensajes w LEFT JOIN usuarios u ON u.id=w.enviado_por WHERE w.destinatario_telefono IS NOT NULL ORDER BY w.fecha`).all();
    const ins = db.prepare(`INSERT OR IGNORE INTO wa_registro_envios (id,fecha,telefono,destinatario_nombre,destinatario_tipo,destinatario_id,motivo,disparado_por,mensaje,estado,detalle,canal)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
    db.transaction(() => {
      for (const w of viejos) {
        // wa_mensajes guarda la hora en UTC: se pasa a hora de Paraguay (UTC-3) para que todo el registro use la misma hora
        let f = w.fecha || '';
        try { const d = new Date(String(f).replace(' ', 'T') + 'Z'); if (!isNaN(d)) f = d.toLocaleString('sv-SE', { timeZone: 'America/Asuncion' }); } catch {}
        const quien = w.enviado_por === 'sistema_auto' || !w.enviado_por ? 'Sistema (automático)' : (w.un ? `${w.un} ${w.ua || ''}`.trim() : String(w.enviado_por));
        ins.run('wh_' + w.id, f, String(w.tel || '').replace(/[^0-9]/g, ''), w.nom || null, w.tdest || null, w.did || null, waMotivoViejo(w), quien, w.mensaje || '', w.estado || 'enviado', 'Registro anterior al 20/10/2026', 'whatsapp');
      }
    })();
    db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('mig_wa_registro_backfill_20261020','1')").run();
    console.log(`[Migración] Registro de envíos WhatsApp: ${viejos.length} mensajes anteriores incorporados ✓`);
  }
} catch (e) { console.warn('[Migración] registro envíos backfill:', e.message); }
async function _sendWhatsAppInterno(phone, message) {
  const numero = normalizarTelefono(phone);
  if (!numero) {
    console.warn('[WA] Teléfono inválido:', phone);
    return { ok: false, error: `Teléfono inválido: "${phone}"` };
  }
  // Límite diario anti-spam
  const enviados = waMensajesHoy();
  if (enviados >= WA_LIMITE_DIARIO) {
    console.warn(`[WA] Límite diario alcanzado (${enviados}/${WA_LIMITE_DIARIO}). Mensaje no enviado.`);
    return { ok: false, error: `Límite diario de ${WA_LIMITE_DIARIO} mensajes alcanzado` };
  }
  const mensajeVariado = waVariarTexto(message);

  // WA_PROVIDER fuerza cuál usar sin tener que borrar/reponer credenciales en Railway
  // cada vez que se quiere probar el otro camino. Valores: 'twilio' | 'evolution'.
  // Si no está seteada, se usa Twilio por defecto en cuanto sus variables existen.
  const WA_PROVIDER = (process.env.WA_PROVIDER || '').toLowerCase();
  const TW_SID  = process.env.TWILIO_ACCOUNT_SID;
  const TW_TOK  = process.env.TWILIO_AUTH_TOKEN;
  const TW_FROM = process.env.TWILIO_WHATSAPP_FROM;
  if (WA_PROVIDER !== 'evolution' && TW_SID && TW_TOK && TW_FROM) {
    console.log(`[WA-Twilio] Enviando a ${numero} (${enviados+1}/${WA_LIMITE_DIARIO} hoy)`);
    return { ...(await _sendWhatsAppTwilio(numero, mensajeVariado, TW_SID, TW_TOK, TW_FROM)), _texto: mensajeVariado, _canal: 'twilio' };
  }

  // ── Camino viejo: Evolution API (fallback si Twilio no está configurado) ──────
  const EVO_URL      = process.env.EVOLUTION_URL;
  const EVO_KEY      = process.env.EVOLUTION_KEY;
  const EVO_INSTANCE = process.env.EVOLUTION_INSTANCE;
  if (!EVO_URL || !EVO_KEY || !EVO_INSTANCE) {
    console.warn('[WA] Ni Twilio ni Evolution API están configurados');
    return { ok: false, error: 'WhatsApp no configurado (faltan variables de entorno)' };
  }
  const headers = { 'Content-Type': 'application/json', 'apikey': EVO_KEY };
  const baseUrl = EVO_URL.replace(/\/+$/, '');
  const url = `${baseUrl}/message/sendText/${EVO_INSTANCE}`;
  console.log(`[WA] Enviando a ${numero} (${enviados+1}/${WA_LIMITE_DIARIO} hoy)`);
  const payloads = [
    { number: numero, textMessage: { text: mensajeVariado } },
    { number: numero, text: mensajeVariado },
    { number: numero, options: { delay: 1200, presence: 'composing' }, textMessage: { text: mensajeVariado } },
  ];
  let lastErr = '';
  for (const body of payloads) {
    try {
      const resp = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
      const rawText = await resp.text();
      let data = {};
      try { data = JSON.parse(rawText); } catch {}
      if (resp.ok) {
        console.log(`[WA] ✅ Enviado a ${numero} → key:${data?.key?.id||'ok'}`);
        return { ok: true, numero, _texto: mensajeVariado, _canal: 'evolution' };
      }
      lastErr = `HTTP ${resp.status}: ${rawText.slice(0, 250)}`;
      console.warn(`[WA] Falló payload ${JSON.stringify(Object.keys(body))}: ${resp.status} → ${rawText.slice(0, 300)}`);
      // Solo un error de formato (400/422) justifica probar el siguiente formato; con otro error el mensaje pudo haber salido
      if (resp.status !== 400 && resp.status !== 422) break;
    } catch(e) {
      lastErr = e.message;
      console.error('[WA] Error fetch:', e.message);
      const agotado = e.name === 'TimeoutError' || e.name === 'AbortError';
      return { ok: false, error: agotado ? 'Tiempo de espera agotado: el mensaje pudo haberse enviado igual (revisar el chat)' : `Evolution API: ${lastErr}`, numero, sinConfirmar: agotado, _texto: mensajeVariado, _canal: 'evolution' };
    }
  }
  return { ok: false, error: `Evolution API: ${lastErr}`, numero, _texto: mensajeVariado, _canal: 'evolution' };
}
// Envío con registro detallado. meta = { motivo, por }  (por = id de usuario si lo disparó una persona)
// Cola de envíos: de a un mensaje por vez y con una pausa mínima entre uno y otro. Protege el número frente a ráfagas
// (Meta lo restringió en julio) sin importar desde qué parte del sistema se pida el envío.
const WA_INTERVALO_MS = parseInt(process.env.WA_INTERVALO_MS || '2500', 10);
const waCola = new PQueue({ concurrency: 1, interval: WA_INTERVALO_MS, intervalCap: 1 });
async function sendWhatsApp(phone, message, meta = {}) {
  const r = await waCola.add(() => _sendWhatsAppInterno(phone, message));
  waRegistrarEnvio({
    telefono: r.numero || phone, mensaje: meta.registro || r._texto || message, // meta.registro: copia sin datos sensibles
    estado: r.ok ? 'enviado' : (r.sinConfirmar ? 'sin_confirmar' : 'fallido'),
    detalle: r.ok ? null : r.error, motivo: meta.motivo, por: meta.por, canal: r._canal
  });
  return r;
}
// Envía una IMAGEN (PNG) con texto al pie por Evolution API. Misma regla que el texto: solo un error de formato (400/422)
// justifica probar el otro formato; un tiempo agotado queda "sin confirmar" (la imagen pudo salir igual).
async function _enviarImagenWhatsApp(phone, png, caption, nombreArchivo) {
  const numero = normalizarTelefono(phone);
  if (!numero) return { ok: false, error: `Teléfono inválido: "${phone}"` };
  const enviados = waMensajesHoy();
  if (enviados >= WA_LIMITE_DIARIO) return { ok: false, error: `Límite diario de ${WA_LIMITE_DIARIO} mensajes alcanzado` };
  const textoPie = waVariarTexto(caption);
  const EVO_URL = process.env.EVOLUTION_URL, EVO_KEY = process.env.EVOLUTION_KEY, EVO_INSTANCE = process.env.EVOLUTION_INSTANCE;
  const usaTwilio = (process.env.WA_PROVIDER || '').toLowerCase() !== 'evolution' && process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_WHATSAPP_FROM;
  if (usaTwilio || !EVO_URL || !EVO_KEY || !EVO_INSTANCE) return { ok: false, error: 'Envío de imágenes disponible solo con Evolution API', numero, _texto: textoPie, _canal: 'evolution' };
  const url = `${EVO_URL.replace(/\/+$/, '')}/message/sendMedia/${EVO_INSTANCE}`;
  const headers = { 'Content-Type': 'application/json', 'apikey': EVO_KEY };
  const media = png.toString('base64');
  const payloads = [
    { number: numero, mediaMessage: { mediatype: 'image', fileName: nombreArchivo, caption: textoPie, media } },
    { number: numero, mediatype: 'image', mimetype: 'image/png', fileName: nombreArchivo, caption: textoPie, media },
  ];
  let lastErr = '';
  console.log(`[WA] Enviando imagen a ${numero} (${enviados + 1}/${WA_LIMITE_DIARIO} hoy)`);
  for (const body of payloads) {
    try {
      const resp = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(45000) });
      const rawText = await resp.text();
      if (resp.ok) { console.log(`[WA] ✅ Imagen enviada a ${numero}`); return { ok: true, numero, _texto: textoPie, _canal: 'evolution' }; }
      lastErr = `HTTP ${resp.status}: ${rawText.slice(0, 250)}`;
      console.warn(`[WA] Falló envío de imagen (${Object.keys(body).join(',')}): ${resp.status} → ${rawText.slice(0, 300)}`);
      if (resp.status !== 400 && resp.status !== 422) break;
    } catch (e) {
      const agotado = e.name === 'TimeoutError' || e.name === 'AbortError';
      return { ok: false, error: agotado ? 'Tiempo de espera agotado: la imagen pudo haberse enviado igual (revisar el chat)' : `Evolution API: ${e.message}`, numero, sinConfirmar: agotado, _texto: textoPie, _canal: 'evolution' };
    }
  }
  return { ok: false, error: `Evolution API: ${lastErr}`, numero, _texto: textoPie, _canal: 'evolution' };
}
async function sendWhatsAppImagen(phone, png, caption, meta = {}) {
  const r = await waCola.add(() => _enviarImagenWhatsApp(phone, png, caption, meta.archivo || 'constancia.png'));
  waRegistrarEnvio({
    telefono: r.numero || phone, mensaje: `[Imagen: ${meta.archivo || 'constancia.png'}] ${r._texto || caption}`,
    estado: r.ok ? 'enviado' : (r.sinConfirmar ? 'sin_confirmar' : 'fallido'),
    detalle: r.ok ? null : r.error, motivo: meta.motivo, por: meta.por, canal: r._canal
  });
  return r;
}
// Constancia de pago: imagen prolija con todos los datos y un QR de verificación. Si no se puede dibujar o Evolution la rechaza
// (error definitivo), se manda el texto de siempre; si el envío quedó "sin confirmar" NO se manda el texto, para no duplicar.
async function enviarConstanciaPago(telefono, pagoIds, textoRespaldo, meta = {}) {
  let png = null, d = null;
  try {
    const lib = constanciaImg();
    if (lib) { d = datosConstancia(db, pagoIds); if (d) png = lib.generarConstanciaPNG(d); }
  } catch (e) { console.error('[Constancia imagen] error al dibujar:', e.message); png = null; }
  if (png) {
    const nombre = (d.alumno.split(', ')[1] || d.alumno).split(' ')[0];
    const multiple = d.recibos.length > 1;
    const caption = `*Constancia de pago* — Recibo${multiple ? 's' : ''} N° ${multiple ? d.recibos.join(', ') : d.recibo}\n\nHola, *${nombre}*. Te confirmamos que recibimos tu pago de *${d.concepto}* por *Gs. ${Math.round(d.monto).toLocaleString('es-PY')}*.\n\n🧾 Conservá este comprobante: con el N° de recibo podés verificar tu pago en la administración del instituto.\n\n— *Administración · ITS Santísima Trinidad*`;
    const r = await sendWhatsAppImagen(telefono, png, caption, { ...meta, archivo: `Constancia-${d.recibos[0]}.png` });
    if (r.ok || r.sinConfirmar) return { ...r, modo: 'imagen' };
    console.warn('[Constancia imagen] no se pudo enviar la imagen; se manda el texto:', r.error);
  }
  return { ...(await sendWhatsApp(telefono, textoRespaldo, meta)), modo: 'texto' };
}
// ── HELPER: mensaje de bienvenida QR ──────────────────────────────────────────
async function enviarBienvenidaQR(telefono, nombre, email, ci) {
  if (!telefono) return;
  const APP_URL = process.env.APP_URL || 'https://its-sistema-production.up.railway.app/';
  const tpl = getWASistemaTpl('bienvenida_qr');
  // El teléfono puede venir de un formulario público: una contraseña cambiada nunca sale por acá
  const clave = claveAlumno.paraMensaje(db.prepare('SELECT id FROM usuarios WHERE email=?').get(email||'')?.id, ci, false);
  const msg = tpl
    .replace(/\{nombre\}/g, nombre||'')
    .replace(/\{email\}/g, email||'')
    .replace(/\{ci\}/g, () => clave.texto)
    .replace(/\{url\}/g, APP_URL);
  try {
    const { ok } = await sendWhatsApp(telefono, msg);
    const wid = 'wam_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5);
    db.prepare(`INSERT INTO wa_mensajes (id,tipo,destinatario_tipo,destinatario_nombre,destinatario_telefono,mensaje,estado,enviado_por) VALUES (?,?,?,?,?,?,?,?)`)
      .run(wid, 'bienvenida', 'alumno', nombre||'', telefono, msg, ok ? 'enviado' : 'fallido', 'sistema_auto');
    // Pausa 10–20 segundos para evitar detección de ráfaga por Meta
    await new Promise(r => setTimeout(r, 10000 + Math.random() * 10000));
  } catch(e) { console.error('[WA] enviarBienvenidaQR error:', e.message); }
}
// ── HELPER: hora actual en Paraguay (DST-aware) ───────────────────────────────
function pyNow() {
  const s = new Date().toLocaleString('en-US', { timeZone: 'America/Asuncion' });
  return new Date(s);
}
// ── HELPER: verificar horario permitido (08:00 – 20:00 Paraguay, lunes a viernes) ─────────
function enHoraPermitida() {
  const py = pyNow();
  const h   = py.getHours();
  const dia = py.getDay(); // 0=domingo, 6=sábado
  if (dia === 0 || dia === 6) return false; // prohibido sábado y domingo
  return h >= 8 && h < 20;                 // sólo 08:00–19:59
}

function buildWaMsg(tplKey, vars) {
  const key = tplKey.replace('wa_tpl_', '');
  const tpl = db.prepare('SELECT valor FROM configuracion WHERE clave=?').get(tplKey)?.valor
    || WA_TPL_DEFAULTS[key]
    || '📋 *ITS Santísima Trinidad*\nRecordatorio: {tipo} de *{materia}*\n{carrera} {curso}\n📅 {fecha} 🕐 {hora}';
  return tpl
    .replace(/\{docente\}/g,    vars.docente    || '')
    .replace(/\{materia\}/g,    vars.materia    || '')
    .replace(/\{tipo\}/g,       vars.tipo       || '')
    .replace(/\{carrera\}/g,    vars.carrera    || '')
    .replace(/\{curso\}/g,      vars.curso      || '')
    .replace(/\{fecha\}/g,      vars.fecha      || '')
    .replace(/\{hora\}/g,       vars.hora       || '')
    .replace(/\{aula\}/g,       vars.aula       || '')
    .replace(/\{horas_rest\}/g, vars.horas_rest || '');
}

// ── HELPER: query de exámenes sin archivo ─────────────────────────────────────
const qExamenes = `
  SELECT e.id, e.tipo, e.fecha, e.hora, e.aula,
    m.nombre as materia, ca.nombre as carrera,
    cu.anio, cu.division,
    u.nombre as doc_nombre, u.apellido as doc_apellido,
    d.id as docente_id, d.telefono as doc_telefono
  FROM examenes e
  LEFT JOIN asignaciones a ON e.asignacion_id=a.id
  LEFT JOIN materias m ON a.materia_id=m.id
  LEFT JOIN cursos cu ON a.curso_id=cu.id
  LEFT JOIN carreras ca ON cu.carrera_id=ca.id
  LEFT JOIN docentes d ON a.docente_id=d.id
  LEFT JOIN usuarios u ON d.usuario_id=u.id
  WHERE e.fecha=?
    AND (e.archivo_nombre IS NULL OR e.archivo_nombre='')
    AND (d.wa_recordatorios_activo IS NULL OR d.wa_recordatorios_activo=1)`;

async function procesarIntervalos(intervalos, usarHora = false) {
  const hoy = new Date();
  let total = 0;
  for (const { horas, label } of intervalos) {
    const reglaRow = db.prepare("SELECT valor FROM configuracion WHERE clave=?").get(`wa_regla_${label}_activa`);
    if (reglaRow?.valor === '0') { console.log(`[WA] Regla ${label} desactivada — omitida`); continue; }
    const target = new Date(hoy.getTime() + horas * 60 * 60 * 1000);
    const fechaTarget = target.toISOString().split('T')[0];
    const examenes = db.prepare(qExamenes).all(fechaTarget);
    for (const ex of examenes) {
      // Para intervalos cortos verificar ventana de ±30 min con la hora del examen
      if (usarHora) {
        const horaEx = ex.hora || '19:00';
        const [hh, mm] = horaEx.split(':').map(Number);
        const exDateTime = new Date(`${fechaTarget}T${String(hh).padStart(2,'0')}:${String(mm).padStart(2,'0')}:00`);
        const diffMin = (exDateTime.getTime() - hoy.getTime()) / 60000;
        const limInf = horas * 60 - 30;
        const limSup = horas * 60 + 30;
        if (diffMin < limInf || diffMin > limSup) continue;
      }
      const yaEnviado = db.prepare('SELECT 1 FROM notif_wa_enviadas WHERE examen_id=? AND intervalo=?').get(ex.id, label);
      if (yaEnviado) continue;
      if (!ex.doc_telefono) continue;
      const vars = examenVars(ex);
      const msg  = buildWaMsg(`wa_tpl_${label}`, vars);
      const {ok} = await sendWhatsApp(ex.doc_telefono, msg);
      const dest = `${ex.doc_apellido||''} ${ex.doc_nombre||''}`.trim();
      const wid  = 'wam_'+Date.now()+'_'+Math.random().toString(36).slice(2,6);
      db.prepare(`INSERT INTO wa_mensajes (id,tipo,destinatario_tipo,destinatario_id,destinatario_nombre,destinatario_telefono,mensaje,estado,enviado_por) VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(wid, 'programado', 'docente', ex.docente_id||'', dest, ex.doc_telefono, msg, ok?'enviado':'fallido', 'sistema_auto');
      if (ok) {
        db.prepare('INSERT OR IGNORE INTO notif_wa_enviadas (examen_id,intervalo) VALUES (?,?)').run(ex.id, label);
        audit('sistema', 'NOTIFICACION_WA', 'examenes', ex.id, { intervalo: label, tel: ex.doc_telefono });
        total++;
      }
      // Delay anti-spam entre notificaciones automáticas
      await new Promise(r => setTimeout(r, 3000 + Math.random() * 3000));
    }
  }
  return total;
}

// ⏸ Pausado el 2026-07-20 — el número quedó restringido por WhatsApp/Meta para
// envío automatizado (mensajes se "envían" con key válida pero no se entregan;
// confirmado que el envío manual desde el mismo número sí funciona normal).
// Cambiar a false para reactivar todos los crons automáticos de WA a docentes,
// pero solo después de resolver la restricción (ver memoria del proyecto).
const WA_AUTO_PAUSADO = true;

// ── MIGRACIÓN: activar recordatorios de examen (48h/24h/12h/6h/4h/3h) y ──────
// desactivar los avisos de "archivo sin cargar" (aviso24/urgente) y "puntajes
// sin cargar" — Gabriel pidió solo los recordatorios de examen por ahora.
try {
  const yaAplicada = db.prepare("SELECT valor FROM configuracion WHERE clave='migracion_wa_reglas_examen_2026_07'").get();
  if (!yaAplicada) {
    const setRegla = db.prepare("INSERT OR REPLACE INTO configuracion (clave,valor,descripcion) VALUES (?,?,?)");
    ['48h','24h','12h','6h','4h','3h'].forEach(k => setRegla.run(`wa_regla_${k}_activa`, '1', `Regla WA ${k}`));
    ['aviso24','urgente','puntajes'].forEach(k => setRegla.run(`wa_regla_${k}_activa`, '0', `Regla WA ${k}`));
    setRegla.run('migracion_wa_reglas_examen_2026_07', '1', 'Migración: activar recordatorios de examen, desactivar avisos de carga/puntajes');
    console.log('[Migración] Reglas WA de examen activadas (48h/24h/12h/6h/4h/3h); avisos de carga/puntajes desactivados');
  }
} catch(e) { console.warn('[Migración] Reglas WA examen:', e.message); }

// ── CRON: Recordatorios 48h / 24h — corre a las 8:00 AM lunes a viernes ─────
cron.schedule('0 8 * * 1-5', async () => {
  if (WA_AUTO_PAUSADO) return; // ⏸ PAUSADO
  if (!enHoraPermitida()) return;
  try {
    const total = await procesarIntervalos([
      { horas: 48, label: '48h' },
      { horas: 24, label: '24h' },
    ]);
    console.log(`✓ Cron WA 48h/24h: ${total} mensajes enviados`);
  } catch(e) { console.error('Cron 48/24h error:', e.message); }
}, { timezone: 'America/Asuncion' });

// ── CRON: Recordatorios 12h / 6h / 4h / 3h — corre cada hora ─────────────────
// Usa ventana ±30 min sobre la hora del examen para no perder ninguno.
// La tabla notif_wa_enviadas previene duplicados aunque el cron corra varias veces.
cron.schedule('0 * * * 1-5', async () => {
  if (WA_AUTO_PAUSADO) return; // ⏸ PAUSADO
  if (!enHoraPermitida()) return;
  try {
    const total = await procesarIntervalos([
      { horas: 12, label: '12h' },
      { horas: 6,  label: '6h'  },
      { horas: 4,  label: '4h'  },
      { horas: 3,  label: '3h'  },
    ], true);
    if (total > 0) console.log(`✓ Cron WA 12h/6h/4h/3h: ${total} mensajes enviados`);
  } catch(e) { console.error('Cron 12/6/4/3h error:', e.message); }
}, { timezone: 'America/Asuncion' });


// ── CRON: Aviso 24h — carga de examen pendiente (7:00 AM diario) ─────────────
// Busca exámenes de MAÑANA sin archivo cargado, excluye doc_mareco, envía aviso.
const stmtExamSinArch = db.prepare(`
  SELECT e.id, e.fecha, e.hora, e.tipo as tipo_examen,
    m.nombre as materia_nombre,
    cu.anio as curso_anio, cu.division as curso_division,
    ca.nombre as carrera_nombre,
    d.id as docente_id, d.telefono,
    u.nombre as doc_nombre, u.apellido as doc_apellido
  FROM examenes e
  JOIN asignaciones a ON e.asignacion_id = a.id
  JOIN materias m ON a.materia_id = m.id
  JOIN cursos cu ON a.curso_id = cu.id
  JOIN carreras ca ON cu.carrera_id = ca.id
  JOIN docentes d ON a.docente_id = d.id
  JOIN usuarios u ON d.usuario_id = u.id
  WHERE e.fecha = ?
    AND (e.archivo_nombre IS NULL OR trim(e.archivo_nombre) = '')
    AND d.id != 'doc_mareco'
    AND u.activo = 1
    AND d.telefono IS NOT NULL AND trim(d.telefono) != ''
    AND (d.wa_recordatorios_activo IS NULL OR d.wa_recordatorios_activo = 1)
`);

// A pedido del director (2026-10-12): este aviso sale a las 10:00 (lun–vie), un día hábil antes del examen,
// solo a docentes que todavía no cargaron el archivo. Es independiente de WA_AUTO_PAUSADO: el resto de los
// automáticos sigue pausado; este se controla con WA_AVISO_CARGA_ACTIVO y la regla wa_regla_aviso24_activa.
// Los exámenes del lunes se avisan el viernes (no se envía en fin de semana).
const WA_AVISO_CARGA_ACTIVO = true;
try {
  if (!db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_aviso24_10am_20261012'").get()) {
    db.prepare("INSERT OR REPLACE INTO configuracion (clave,valor,descripcion) VALUES ('wa_regla_aviso24_activa','1','Regla WA aviso24')").run();
    db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor,descripcion) VALUES ('mig_aviso24_10am_20261012','1','Aviso de carga de examen 24h, 10:00')").run();
  }
  // Miércoles 14/10/2026: exámenes suspendidos por Dirección (a reprogramar) → sin avisos de carga ese día
  db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor,descripcion) VALUES ('fechas_examen_suspendidas','2026-10-14','Fechas (CSV) con exámenes suspendidos: sin aviso de carga')").run();
} catch(e) { console.warn('[Migración] aviso24:', e.message); }
// 2026-10-20, a pedido del director: de los recordatorios de examen queda SOLO el de 24 horas antes (el aviso de carga de las 10:00,
// que se registra como tipo '24h'). Los de 48h/12h/6h/4h/3h, el urgente y el de puntajes quedan desactivados.
try {
  if (!db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_wa_solo_24h_20261020'").get()) {
    const setRegla = db.prepare("INSERT OR REPLACE INTO configuracion (clave,valor,descripcion) VALUES (?,?,?)");
    ['48h','12h','6h','4h','3h','urgente','puntajes'].forEach(k => setRegla.run(`wa_regla_${k}_activa`, '0', `Regla WA ${k}`));
    ['24h','aviso24'].forEach(k => setRegla.run(`wa_regla_${k}_activa`, '1', `Regla WA ${k}`));
    setRegla.run('mig_wa_solo_24h_20261020', '1', 'Migración: de los recordatorios solo queda el de 24 horas');
    console.log('[Migración] Recordatorios de examen: solo 24 horas antes ✓');
  }
} catch(e) { console.warn('[Migración] solo 24h:', e.message); }
cron.schedule('0 10 * * 1-5', async () => {
  if (!WA_AVISO_CARGA_ACTIVO) return;
  if (!enHoraPermitida()) return;
  const reglaAviso = db.prepare("SELECT valor FROM configuracion WHERE clave='wa_regla_aviso24_activa'").get();
  if (reglaAviso?.valor === '0') return;
  try {
    // Próximo día hábil en hora Paraguay (DST-aware): viernes → lunes, resto → mañana
    const pyHoy = pyNow();
    const viernes = pyHoy.getDay() === 5;
    const manana = new Date(pyHoy.getTime() + (viernes ? 3 : 1) * 24 * 60 * 60 * 1000);
    const fechaManana = `${manana.getFullYear()}-${String(manana.getMonth()+1).padStart(2,'0')}-${String(manana.getDate()).padStart(2,'0')}`;
    const etiquetaDia = viernes ? `el lunes ${String(manana.getDate()).padStart(2,'0')}/${String(manana.getMonth()+1).padStart(2,'0')}` : 'mañana';
    // Fechas con exámenes suspendidos (CSV en configuracion): no se avisa de exámenes que no se rinden ese día
    const suspendidas = (db.prepare("SELECT valor FROM configuracion WHERE clave='fechas_examen_suspendidas'").get()?.valor || '').split(',').map(s => s.trim()).filter(Boolean);
    if (suspendidas.includes(fechaManana)) { console.log(`[CRON 10AM] ${fechaManana} con exámenes suspendidos — no se envían avisos`); return; }
    const examenes = stmtExamSinArch.all(fechaManana);
    let enviados = 0;
    for (const ex of examenes) {
      // Evitar duplicado: solo un aviso '24h' por examen (un envío fallido no cuenta como enviado)
      const ya = db.prepare(`SELECT id FROM wa_recordatorios_examen WHERE examen_id=? AND tipo='24h' AND estado='enviado'`).get(ex.id);
      if (ya) continue;
      const curso = `${ex.curso_anio}° ${ex.curso_division === 'U' ? '' : ex.curso_division}`.trim();
      const vars24 = {
        docente:    `${ex.doc_apellido||''} ${ex.doc_nombre||''}`.trim(),
        materia:    ex.materia_nombre || '',
        tipo:       ex.tipo_examen    || '',
        carrera:    ex.carrera_nombre || '',
        curso,
        fecha:      '',
        hora:       ex.hora || 'a confirmar',
        aula:       '',
        horas_rest: '',
      };
      const msg = buildWaMsg('wa_tpl_aviso24', vars24).replace(/\*mañana\*/g, `*${etiquetaDia}*`);
      const {ok} = await sendWhatsApp(ex.telefono, msg);
      const rid = 'war_'+Date.now()+'_'+Math.random().toString(36).slice(2,4);
      db.prepare(`INSERT INTO wa_recordatorios_examen (id,examen_id,docente_id,tipo,estado) VALUES (?,?,?,?,?)`).run(rid, ex.id, ex.docente_id, '24h', ok?'enviado':'fallido');
      const wid = 'wam_'+Date.now()+'_'+Math.random().toString(36).slice(2,4);
      db.prepare(`INSERT INTO wa_mensajes (id,tipo,destinatario_tipo,destinatario_id,destinatario_nombre,destinatario_telefono,mensaje,estado,enviado_por) VALUES (?,?,?,?,?,?,?,?,?)`).run(wid,'programado','docente',ex.docente_id,`${ex.doc_apellido}, ${ex.doc_nombre}`,ex.telefono,msg,ok?'enviado':'fallido','sistema_auto');
      if (ok) enviados++;
      await new Promise(r => setTimeout(r, 3000 + Math.random() * 3000));
    }
    if (enviados > 0) console.log(`[CRON 7AM] Avisos carga examen: ${enviados} enviados`);
  } catch(e) { console.error('[CRON 7AM] Error:', e.message); }
}, { timezone: 'America/Asuncion' });

// ── CRON: Recordatorio horario — carga pendiente ≤7h antes del examen ─────────
// Corre cada hora. Si el examen es hoy, en ≤7h, sin archivo → manda recordatorio.
// Sigue enviando hora a hora hasta que el docente cargue el archivo.
// Watchdog WhatsApp: reconecta automáticamente si se cae, y avisa al director en el
// sistema (no por WhatsApp, porque justamente eso es lo que puede estar caído) — antes
// esto era completamente silencioso (solo un console.log) y nadie se enteraba de una
// caída hasta que un mensaje fallaba o alguien entraba a revisar el panel a mano.
let _waWatchdogDownSince = null;
function _avisarDirectorWA(titulo, contenido, urgente) {
  try {
    const director = db.prepare("SELECT id FROM usuarios WHERE rol='director' AND activo=1 LIMIT 1").get();
    if (!director) return;
    const id = 'av_wa_' + Date.now();
    db.prepare('INSERT INTO avisos (id,titulo,contenido,tipo,fijado,destinatario,usuario_id,categoria) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, titulo, contenido, urgente ? 'urgente' : 'info', urgente ? 1 : 0, 'director', director.id, 'sistema');
  } catch(e) { console.error('[WA] Watchdog: error creando aviso:', e.message); }
}
cron.schedule('*/15 * * * *', async () => {
  const EVO_URL = process.env.EVOLUTION_URL;
  const EVO_KEY = process.env.EVOLUTION_KEY;
  const EVO_INSTANCE = process.env.EVOLUTION_INSTANCE;
  if (!EVO_URL || !EVO_KEY || !EVO_INSTANCE) return;
  try {
    const r = await fetch(`${EVO_URL}/instance/connectionState/${EVO_INSTANCE}`, { headers: { apikey: EVO_KEY } });
    const d = await r.json().catch(() => ({}));
    const state = d?.instance?.state || d?.state || '';
    const caido = !!state && state !== 'open';
    if (caido) {
      console.log('[WA] Watchdog: estado', state, '— reconectando...');
      await fetch(`${EVO_URL}/instance/connect/${EVO_INSTANCE}`, { method: 'GET', headers: { apikey: EVO_KEY } });
      const ahora = Date.now();
      // Avisar UNA sola vez por caída (no repetir cada 2h) — el estado en vivo lo
      // muestra el indicador fijo con borde animado en la barra superior mientras
      // dure la desconexión, así no se acumulan avisos repetidos en la bandeja.
      if (!_waWatchdogDownSince) {
        _waWatchdogDownSince = ahora;
        _avisarDirectorWA(
          '⚠️ WhatsApp desconectado',
          `El sistema detectó que la conexión de WhatsApp está caída (estado: "${state}"). Se intentó reconectar automáticamente. Si sigue sin funcionar, entrá al panel de WhatsApp y volvé a escanear el código QR.`,
          true
        );
      }
    } else if (_waWatchdogDownSince) {
      // Se recuperó sola tras haber estado caída
      const minCaido = Math.round((Date.now() - _waWatchdogDownSince) / 60000);
      _avisarDirectorWA('✅ WhatsApp reconectado', `La conexión de WhatsApp se restableció automáticamente (estuvo caída ~${minCaido} min).`, false);
      _waWatchdogDownSince = null;
    }
  } catch(e) { /* silencioso */ }
});

// ── Estado en vivo del watchdog (liviano, no golpea la API de Evolution) ─────
// Lo usa el indicador fijo con borde animado en la barra superior — se puede
// consultar cada 60s sin generar carga externa, a diferencia de /whatsapp/estado.
app.get('/api/whatsapp/watchdog-estado', auth(ADM), (req, res) => {
  res.json({
    caido: !!_waWatchdogDownSince,
    desde: _waWatchdogDownSince ? new Date(_waWatchdogDownSince).toISOString() : null,
  });
});

cron.schedule('0 * * * *', async () => {
  if (WA_AUTO_PAUSADO) return; // ⏸ PAUSADO
  if (!enHoraPermitida()) return;
  const reglaUrg = db.prepare("SELECT valor FROM configuracion WHERE clave='wa_regla_urgente_activa'").get();
  if (reglaUrg?.valor === '0') return;
  try {
    const ahora = new Date();
    // Hora actual en Paraguay (DST-aware)
    const py = pyNow();
    const yy = py.getFullYear();
    const mo = String(py.getMonth()+1).padStart(2,'0');
    const dd = String(py.getDate()).padStart(2,'0');
    const hoy = `${yy}-${mo}-${dd}`;
    const examenes = stmtExamSinArch.all(hoy);
    let enviados = 0;
    for (const ex of examenes) {
      if (!ex.hora) continue;
      const [hh, mm] = ex.hora.split(':').map(Number);
      // Diferencia en horas usando minutos Paraguay puros
      const examMin = hh * 60 + (mm || 0);
      const nowMin  = py.getHours() * 60 + py.getMinutes();
      const diffH   = (examMin - nowMin) / 60;
      if (diffH <= 0 || diffH > 3) continue; // Solo si faltan ≤3 h y no pasó
      // Evitar enviar más de una vez por hora para el mismo examen
      const hace70min = new Date(ahora.getTime() - 70 * 60 * 1000).toISOString().replace('T',' ').slice(0,19);
      const yaEnviadoHora = db.prepare(`SELECT id FROM wa_recordatorios_examen WHERE examen_id=? AND tipo='horario' AND fecha>=?`).get(ex.id, hace70min);
      if (yaEnviadoHora) continue;
      const hRest = Math.ceil(diffH);
      const curso = `${ex.curso_anio}° ${ex.curso_division === 'U' ? '' : ex.curso_division}`.trim();
      const vars = {
        docente:    `${ex.doc_apellido||''} ${ex.doc_nombre||''}`.trim(),
        materia:    ex.materia_nombre || '',
        tipo:       ex.tipo_examen    || '',
        carrera:    ex.carrera_nombre || '',
        curso,
        fecha:      ex.fecha ? new Date(ex.fecha+'T12:00:00').toLocaleDateString('es-PY',{weekday:'long',day:'numeric',month:'long'}) : '',
        hora:       ex.hora  || '',
        aula:       '',
        horas_rest: `${hRest} hora${hRest !== 1 ? 's' : ''}`,
      };
      const msg = buildWaMsg('wa_tpl_urgente', vars);
      const {ok} = await sendWhatsApp(ex.telefono, msg);
      const rid = 'war_'+Date.now()+'_'+Math.random().toString(36).slice(2,4);
      db.prepare(`INSERT INTO wa_recordatorios_examen (id,examen_id,docente_id,tipo,estado) VALUES (?,?,?,?,?)`).run(rid, ex.id, ex.docente_id, 'horario', ok?'enviado':'fallido');
      const wid = 'wam_'+Date.now()+'_'+Math.random().toString(36).slice(2,4);
      db.prepare(`INSERT INTO wa_mensajes (id,tipo,destinatario_tipo,destinatario_id,destinatario_nombre,destinatario_telefono,mensaje,estado,enviado_por) VALUES (?,?,?,?,?,?,?,?,?)`).run(wid,'programado','docente',ex.docente_id,`${ex.doc_apellido}, ${ex.doc_nombre}`,ex.telefono,msg,ok?'enviado':'fallido','sistema_auto');
      if (ok) enviados++;
      await new Promise(r => setTimeout(r, 3000 + Math.random() * 3000));
    }
    if (enviados > 0) console.log(`[CRON HORARIO] Recordatorios carga: ${enviados} enviados`);
  } catch(e) { console.error('[CRON HORARIO] Error:', e.message); }
}, { timezone: 'America/Asuncion' });

// ── Función compartida: enviar avisos de puntajes pendientes ──────────────────
async function enviarAvisosPuntajesPendientes(forzar = false) {
  const py  = pyNow();
  const hoy = `${py.getFullYear()}-${String(py.getMonth()+1).padStart(2,'0')}-${String(py.getDate()).padStart(2,'0')}`;
  const limite = new Date(py.getTime() - 8 * 24 * 60 * 60 * 1000);
  const flStr  = `${limite.getFullYear()}-${String(limite.getMonth()+1).padStart(2,'0')}-${String(limite.getDate()).padStart(2,'0')}`;

  const exams = db.prepare(`
    SELECT e.id, e.tipo, e.fecha, e.asignacion_id,
      m.nombre  AS materia_nombre,
      ca.nombre AS carrera_nombre,
      cu.anio   AS curso_anio, cu.division AS curso_division, cu.id AS curso_id,
      u.nombre  AS doc_nombre, u.apellido AS doc_apellido,
      d.id      AS docente_id, d.telefono
    FROM examenes e
    JOIN asignaciones a ON e.asignacion_id = a.id
    JOIN materias m     ON a.materia_id    = m.id
    JOIN cursos cu      ON a.curso_id      = cu.id
    JOIN carreras ca    ON cu.carrera_id   = ca.id
    JOIN docentes d     ON a.docente_id    = d.id
    JOIN usuarios u     ON d.usuario_id    = u.id
    WHERE e.fecha <= ?
      AND u.activo = 1
      AND d.id != 'doc_mareco'
      AND d.telefono IS NOT NULL AND trim(d.telefono) != ''
      AND (d.wa_recordatorios_activo IS NULL OR d.wa_recordatorios_activo = 1)
    ORDER BY d.id, ca.nombre, cu.anio, m.nombre
  `).all(flStr);

  const porDocente = {};
  for (const ex of exams) {
    const col = EXAMEN_NOTA_COL[ex.tipo];
    if (!col) continue;
    const cargados = db.prepare(`SELECT COUNT(*) as n FROM notas n2 WHERE n2.asignacion_id=? AND n2.${col} IS NOT NULL`).get(ex.asignacion_id)?.n || 0;
    if (cargados > 0) continue;
    if (!porDocente[ex.docente_id]) porDocente[ex.docente_id] = { info: ex, materias: [] };
    const dias = Math.floor((new Date(hoy) - new Date(ex.fecha)) / (1000 * 60 * 60 * 24));
    const curso = `${ex.curso_anio}° ${ex.curso_division === 'U' ? '' : ex.curso_division}`.trim();
    porDocente[ex.docente_id].materias.push({ materia: ex.materia_nombre, tipo: ex.tipo, carrera: ex.carrera_nombre, curso, dias, examen_id: ex.id });
  }

  let enviados = 0; let omitidos = 0;
  for (const [docente_id, { info, materias }] of Object.entries(porDocente)) {
    if (!forzar) {
      const yaHoy = db.prepare(`SELECT id FROM wa_recordatorios_examen WHERE docente_id=? AND tipo='puntajes' AND substr(fecha,1,10)=?`).get(docente_id, hoy);
      if (yaHoy) { omitidos++; continue; }
    }
    const docNombre = `${info.doc_apellido || ''} ${info.doc_nombre || ''}`.trim();
    const listaMaterias = materias.map((m, i) =>
      `${i + 1}. *${m.materia}* (${m.tipo}) — ${m.carrera} ${m.curso} _(hace ${m.dias} días)_`
    ).join('\n');
    let msg;
    if (materias.length === 1) {
      const m = materias[0];
      msg = `⚠️ *Aviso Institucional — Carga de Puntajes Pendiente*\n\nProf. ${docNombre}:\n\nEl *${m.tipo}* de *${m.materia}* (${m.carrera} — ${m.curso}) se realizó hace *${m.dias} días* y a la fecha *no figura ningún puntaje registrado* en el sistema.\n\nLa institución requiere que los puntajes sean cargados con la mayor brevedad posible. Los alumnos no pueden acceder a sus calificaciones hasta que esto sea completado.\n\n*Ingrese al portal institucional y regularice la situación a la brevedad.*\n\n_Dirección Académica — ITS Santísima Trinidad._`;
    } else {
      msg = `⚠️ *Aviso Institucional — Carga de Puntajes Pendiente*\n\nProf. ${docNombre}:\n\nSe registran *${materias.length} materias* con puntajes sin cargar en el sistema:\n\n${listaMaterias}\n\nLa institución requiere que todos los puntajes sean cargados con la mayor brevedad posible. Los alumnos no pueden acceder a sus calificaciones hasta que esto sea completado.\n\n*Ingrese al portal institucional y regularice la situación a la brevedad.*\n\n_Dirección Académica — ITS Santísima Trinidad._`;
    }
    const { ok } = await sendWhatsApp(info.telefono, msg);
    for (const m of materias) {
      const rid = 'war_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5);
      db.prepare(`INSERT INTO wa_recordatorios_examen (id,examen_id,docente_id,tipo,estado) VALUES (?,?,?,?,?)`).run(rid, m.examen_id, docente_id, 'puntajes', ok ? 'enviado' : 'fallido');
    }
    const wid = 'wam_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5);
    db.prepare(`INSERT INTO wa_mensajes (id,tipo,destinatario_tipo,destinatario_id,destinatario_nombre,destinatario_telefono,mensaje,estado,enviado_por) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(wid, 'programado', 'docente', docente_id, `${info.doc_apellido}, ${info.doc_nombre}`, info.telefono, msg, ok ? 'enviado' : 'fallido', 'sistema_auto');
    if (ok) enviados++;
    await new Promise(r => setTimeout(r, 3000 + Math.random() * 3000));
  }
  return { enviados, omitidos, total: Object.keys(porDocente).length };
}

// ── CRON: Aviso diario — puntajes sin cargar ≥8 días (9:00 AM lun-vie) ───────
cron.schedule('0 9 * * 1-5', async () => {
  if (WA_AUTO_PAUSADO) return; // ⏸ PAUSADO
  if (!enHoraPermitida()) return;
  const regla = db.prepare("SELECT valor FROM configuracion WHERE clave='wa_regla_puntajes_activa'").get();
  if (regla?.valor === '0') return;
  try {
    const r = await enviarAvisosPuntajesPendientes();
    console.log(`[CRON 9AM PUNTAJES] Enviados: ${r.enviados}, omitidos: ${r.omitidos}`);
  } catch (e) { console.error('[CRON 9AM PUNTAJES] Error:', e.message); }
}, { timezone: 'America/Asuncion' });

// ── Endpoint: disparar avisos puntajes manualmente ────────────────────────────
app.post('/api/whatsapp/avisos-puntajes', auth(ADM), async (req, res) => {
  try {
    const result = await enviarAvisosPuntajesPendientes();
    res.json({ ok: true, ...result });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── WHATSAPP: envío manual para un examen ─────────────────────────────────────
app.post('/api/examenes/:id/whatsapp', auth(ADM), async (req, res) => {
  const ex = db.prepare(`
    SELECT e.id, e.tipo, e.fecha, e.hora, e.aula,
      m.nombre as materia, ca.nombre as carrera,
      cu.anio, cu.division,
      u.nombre as doc_nombre, u.apellido as doc_apellido,
      d.telefono as doc_telefono
    FROM examenes e
    LEFT JOIN asignaciones a ON e.asignacion_id=a.id
    LEFT JOIN materias m ON a.materia_id=m.id
    LEFT JOIN cursos cu ON a.curso_id=cu.id
    LEFT JOIN carreras ca ON cu.carrera_id=ca.id
    LEFT JOIN docentes d ON a.docente_id=d.id
    LEFT JOIN usuarios u ON d.usuario_id=u.id
    WHERE e.id=?`).get(req.params.id);
  if (!ex) return res.status(404).json({ error: 'Examen no encontrado' });
  if (!ex.doc_telefono) return res.status(400).json({ error: 'El docente no tiene teléfono registrado' });
  const vars = examenVars(ex);
  const msg  = buildWaMsg('wa_tpl_24h', vars);
  const {ok} = await sendWhatsApp(ex.doc_telefono, msg);
  if (!ok) return res.status(500).json({ error: 'No se pudo enviar. WhatsApp no está conectado — vinculá el dispositivo en la sección WhatsApp.' });
  audit(req.user.id, 'WHATSAPP_MANUAL', 'examenes', ex.id, { tel: ex.doc_telefono });
  res.json({ ok: true, tel: normalizarTelefono(ex.doc_telefono) });
});

// ── WHATSAPP: reglas automáticas (listar / editar / activar-desactivar) ────────
const WA_REGLAS_DEF = [
  { key:'72h',     label:'72 horas antes (desactivado)',  cron:'—',                  tipo:'recordatorio', defaultActiva:false, vars:'{docente} {materia} {tipo} {carrera} {curso} {fecha} {hora}' },
  { key:'48h',     label:'48 horas antes del examen',   cron:'8:00 AM — lun a vie', tipo:'recordatorio', defaultActiva:true,  vars:'{docente} {materia} {tipo} {carrera} {curso} {fecha} {hora}' },
  { key:'36h',     label:'36 horas antes (desactivado)',  cron:'—',                  tipo:'recordatorio', defaultActiva:false, vars:'{docente} {materia} {tipo} {carrera} {curso} {fecha} {hora}' },
  { key:'24h',     label:'24 horas antes del examen',   cron:'8:00 AM — lun a vie', tipo:'recordatorio', defaultActiva:true,  vars:'{docente} {materia} {tipo} {carrera} {curso} {fecha} {hora}' },
  { key:'12h',     label:'12 horas antes del examen',   cron:'Cada hora (±30 min)', tipo:'recordatorio', defaultActiva:true,  vars:'{docente} {materia} {tipo} {carrera} {curso} {hora}' },
  { key:'6h',      label:'6 horas antes del examen',    cron:'Cada hora (±30 min)', tipo:'recordatorio', defaultActiva:true,  vars:'{docente} {materia} {tipo} {carrera} {curso} {hora}' },
  { key:'4h',      label:'4 horas antes del examen',    cron:'Cada hora (±30 min)', tipo:'recordatorio', defaultActiva:true,  vars:'{docente} {materia} {tipo} {carrera} {curso} {hora}' },
  { key:'3h',      label:'3 horas antes del examen',    cron:'Cada hora (±30 min)', tipo:'recordatorio', defaultActiva:true,  vars:'{docente} {materia} {tipo} {carrera} {curso} {hora}' },
  { key:'aviso24',   label:'Aviso: archivo pendiente 24h',  cron:'10:00 AM — lun a vie', tipo:'carga',        defaultActiva:true,  vars:'{docente} {materia} {tipo} {carrera} {curso} {hora}' },
  { key:'urgente',   label:'Urgente: sin archivo ≤7h',      cron:'Cada hora',           tipo:'carga',        defaultActiva:true,  vars:'{docente} {materia} {tipo} {carrera} {curso} {hora} {horas_rest}' },
  { key:'puntajes',  label:'Aviso: puntajes sin cargar ≥8d',cron:'9:00 AM — lun a vie', tipo:'notas',        defaultActiva:true,  vars:'{docente} {materia} {tipo} {carrera} {curso} {fecha} {dias}' },
];
const WA_TPL_DEFAULTS = {
  '72h':    '📋 *ITS Santísima Trinidad*\n\nEstimado/a Prof. {docente}, le recordamos que tiene *{tipo}* de *{materia}* programado el *{fecha}* a las *{hora}* ({carrera} {curso}).\n\nAún no registramos el archivo del examen en el sistema. Le pedimos que lo cargue desde el portal institucional.\n\n¡Muchas gracias!\n_Administración — ITS Santísima Trinidad._',
  '48h':    '📋 *ITS Santísima Trinidad*\n\nEstimado/a Prof. {docente}, le recordamos que tiene *{tipo}* de *{materia}* programado el *{fecha}* a las *{hora}* ({carrera} {curso}).\n\n¡Muchas gracias!\n_Administración — ITS Santísima Trinidad._',
  '36h':    '📋 *ITS Santísima Trinidad*\n\nEstimado/a Prof. {docente}, le recordamos que tiene *{tipo}* de *{materia}* programado el *{fecha}* a las *{hora}* ({carrera} {curso}).\n\nAún no registramos el archivo del examen en el sistema. Le pedimos que lo cargue desde el portal institucional.\n\n¡Muchas gracias!\n_Administración — ITS Santísima Trinidad._',
  '24h':    '📋 *ITS Santísima Trinidad*\n\nEstimado/a Prof. {docente}, le recordamos que tiene *{tipo}* de *{materia}* programado el *{fecha}* a las *{hora}* ({carrera} {curso}).\n\nAún no registramos el archivo del examen en el sistema. Le pedimos que lo cargue a la brevedad desde el portal institucional.\n\n¡Muchas gracias!\n_Administración — ITS Santísima Trinidad._',
  '12h':    '📋 *ITS Santísima Trinidad*\n\nEstimado/a Prof. {docente}, le recordamos que tiene *{tipo}* de *{materia}* programado el *{fecha}* a las *{hora}* ({carrera} {curso}).\n\nAún no registramos el archivo del examen en el sistema. Le pedimos que lo cargue lo antes posible desde el portal institucional.\n\n¡Muchas gracias!\n_Administración — ITS Santísima Trinidad._',
  '6h':     '📋 *ITS Santísima Trinidad*\n\nEstimado/a Prof. {docente}, le recordamos que tiene *{tipo}* de *{materia}* programado el *{fecha}* a las *{hora}* ({carrera} {curso}).\n\nAún no registramos el archivo del examen en el sistema. Le pedimos que lo cargue a la brevedad desde el portal institucional.\n\n¡Muchas gracias!\n_Administración — ITS Santísima Trinidad._',
  '4h':     '📋 *ITS Santísima Trinidad*\n\nEstimado/a Prof. {docente}, le recordamos que tiene *{tipo}* de *{materia}* programado el *{fecha}* a las *{hora}* ({carrera} {curso}).\n\nAún no registramos el archivo del examen en el sistema. Le pedimos que lo cargue a la brevedad desde el portal institucional.\n\n¡Muchas gracias!\n_Administración — ITS Santísima Trinidad._',
  '3h':     '📋 *ITS Santísima Trinidad*\n\nEstimado/a Prof. {docente}, le recordamos que tiene *{tipo}* de *{materia}* programado el *{fecha}* a las *{hora}* ({carrera} {curso}).\n\nAún no registramos el archivo del examen en el sistema. Le pedimos que lo cargue a la brevedad desde el portal institucional.\n\n¡Muchas gracias por su comprensión!\n_Administración — ITS Santísima Trinidad._',
  'aviso24':'📋 *Aviso Institucional — Carga de Examen Pendiente*\n\nEstimado/a Prof. {docente}, le informamos que *mañana* tiene examen programado:\n\n📚 *{materia}* ({tipo})\n🎓 {carrera} — {curso}\n🕐 Hora: {hora}\n\nLa institución solicita la carga del archivo del examen con *24 horas de anticipación*.\n\nPor favor, *cargue el archivo lo más pronto posible* ingresando al sistema.\n\n¡Muchas gracias!\n\n_Mensaje automático — Sistema de Gestión ITS._',
  'urgente':  '⏰ *Recordatorio Urgente — Archivo de Examen Sin Cargar*\n\nEstimado/a Prof. {docente}:\n\nSu examen de *{materia}* ({tipo}) está programado en *{horas_rest}* y aún no se registra el archivo.\n\n🎓 {carrera} — {curso}\n🕐 Hora programada: {hora}\n\nPor favor, *cargue el archivo lo más pronto posible*.\n\n¡Muchas gracias!\n\n_Mensaje automático — Sistema de Gestión ITS._',
  'puntajes': '📊 *Aviso — Puntajes Sin Cargar*\n\nEstimado/a Prof. {docente}, le informamos que el *{tipo}* de *{materia}* ({carrera} — {curso}) fue evaluado hace *{dias} días* y aún *no se registró ningún puntaje* en el sistema.\n\nLos alumnos están a la espera de visualizar sus resultados a través del sistema académico institucional.\n\nPor favor, ingrese al portal y cargue los puntajes a la brevedad para que los estudiantes puedan acceder a sus calificaciones.\n\n¡Muchas gracias por su colaboración!\n\n_Mensaje automático — Sistema de Gestión ITS Santísima Trinidad._',
};
// ── PLANTILLAS DEL SISTEMA (bienvenida QR, constancia pago) ───────────────
const WA_SISTEMA_DEFAULTS = {
  bienvenida_qr: `🎓 *Instituto Técnico Superior Santísima Trinidad*\n\n¡Bienvenido/a, *{nombre}*! 🙌\n\nNos alegra tenerte como alumno/a y que seas parte de esta nueva etapa de evolución digital de nuestra institución. Esta innovación fue pensada para tu comodidad, para que puedas acceder a tu información académica en cualquier momento y desde cualquier lugar.\n\nA partir de ahora podés consultar tus notas, asistencia y estado de cuenta cuando lo necesites.\n\n📋 *Tus datos de acceso:*\n• Usuario: {email}\n• Contraseña: {ci}\n\n🔗 *Acceder al sistema:*\n{url}\n\n💡 _Te recomendamos guardar este mensaje para futuras consultas._\n\n— *Dirección Académica · ITS Santísima Trinidad*`,
  constancia_pago: `🎓 *Instituto Técnico Superior Santísima Trinidad*\n\n📄 *Constancia de Pago*\n\nHola, *{nombre}*. Te confirmamos que recibimos tu pago exitosamente.\n\n💳 *Detalle:*\n• Concepto: {concepto}{materia}\n• Monto: {monto}\n• Fecha: {fecha}\n\n✅ Tu pago quedó registrado en el sistema. Podés verificarlo ingresando a tu cuenta.\n\n🔗 {url}\n\n— *Administración · ITS Santísima Trinidad*`,
  // Reenvío de datos de acceso a un alumno ya registrado (opción "Ya soy alumno/a" del QR público)
  credenciales_reenvio: `🎓 *Instituto Técnico Superior Santísima Trinidad*\n\nHola, *{nombre}*. Como lo pediste desde el registro del instituto, te enviamos de nuevo tus datos de acceso:\n\n📋 *Tus datos de acceso:*\n• Usuario: {email}\n• Contraseña: {ci}\n\n🔗 *Acceder al sistema:*\n{url}\n\n💡 _Si no fuiste vos quien los pidió, avisá en la Secretaría._\n\n— *Dirección Académica · ITS Santísima Trinidad*`,
};
function getWASistemaTpl(clave) {
  const row = db.prepare("SELECT valor FROM configuracion WHERE clave=?").get('wa_sis_'+clave);
  return row?.valor || WA_SISTEMA_DEFAULTS[clave] || '';
}
app.get('/api/whatsapp/reglas', auth(ADM), (req, res) => {
  const reglas = WA_REGLAS_DEF.map(r => {
    const actRow = db.prepare("SELECT valor FROM configuracion WHERE clave=?").get(`wa_regla_${r.key}_activa`);
    const tplRow = db.prepare("SELECT valor FROM configuracion WHERE clave=?").get(`wa_tpl_${r.key}`);
    return { ...r, activa: actRow ? actRow.valor !== '0' : (r.defaultActiva !== false), template: tplRow?.valor || WA_TPL_DEFAULTS[r.key] || '' };
  });
  res.json(reglas);
});
app.post('/api/whatsapp/reglas/:key', auth(ADM), (req, res) => {
  const { key } = req.params;
  const { activa, template } = req.body;
  if (!WA_REGLAS_DEF.find(r => r.key === key)) return res.status(400).json({ error: 'Regla inválida' });
  if (activa !== undefined)
    db.prepare("INSERT OR REPLACE INTO configuracion (clave,valor,descripcion) VALUES (?,?,?)").run(`wa_regla_${key}_activa`, activa ? '1' : '0', `Regla WA ${key}`);
  if (template !== undefined)
    db.prepare("INSERT OR REPLACE INTO configuracion (clave,valor,descripcion) VALUES (?,?,?)").run(`wa_tpl_${key}`, template, `Plantilla WA ${key}`);
  audit(req.user.id, 'EDIT_WA_REGLA', 'configuracion', key, { activa, tpl_len: template?.length });
  res.json({ ok: true });
});
// ── WHATSAPP: plantillas legacy ────────────────────────────────────────────────
app.get('/api/whatsapp/plantillas', auth(ADM), (req, res) => {
  const claves = ['wa_tpl_72h','wa_tpl_48h','wa_tpl_24h','wa_tpl_12h','wa_tpl_6h','wa_tpl_3h'];
  const rows = claves.map(c => db.prepare('SELECT clave,valor,descripcion FROM configuracion WHERE clave=?').get(c)).filter(Boolean);
  res.json(rows);
});
app.put('/api/whatsapp/plantillas/:clave', auth(ADM), (req, res) => {
  const { valor } = req.body;
  if (!valor) return res.status(400).json({ error: 'Falta el texto de la plantilla' });
  db.prepare('UPDATE configuracion SET valor=? WHERE clave=?').run(valor, req.params.clave);
  res.json({ ok: true });
});
// ── WHATSAPP: plantillas del sistema (bienvenida QR, constancia pago) ──────
app.get('/api/whatsapp/plantillas-sistema', auth(ADM), (req, res) => {
  const claves = ['bienvenida_qr','constancia_pago'];
  const result = claves.map(c => ({
    clave: c,
    valor: getWASistemaTpl(c),
    default: WA_SISTEMA_DEFAULTS[c] || '',
  }));
  res.json(result);
});
app.put('/api/whatsapp/plantillas-sistema/:clave', auth(ADM), (req, res) => {
  const { clave } = req.params;
  const { valor } = req.body;
  if (!['bienvenida_qr','constancia_pago'].includes(clave)) return res.status(400).json({ error: 'Plantilla inválida' });
  if (!valor) return res.status(400).json({ error: 'Falta el texto' });
  if (valor === '__default__') {
    db.prepare("DELETE FROM configuracion WHERE clave=?").run('wa_sis_'+clave);
  } else {
    db.prepare("INSERT OR REPLACE INTO configuracion (clave,valor,descripcion) VALUES (?,?,?)").run('wa_sis_'+clave, valor, 'Plantilla sistema WA '+clave);
  }
  audit(req.user.id,'EDIT_WA_PLANTILLA','configuracion',clave,{len:valor.length});
  res.json({ ok: true });
});

// ── DIAGNÓSTICO Y RECONFIGURACIÓN DEL WEBHOOK ────────────────────────────────
app.get('/api/whatsapp/webhook-diagnostico', auth(ADM), async (req, res) => {
  const EVO_URL  = process.env.EVOLUTION_URL;
  const EVO_KEY  = process.env.EVOLUTION_KEY;
  const EVO_INST = process.env.EVOLUTION_INSTANCE;
  const APP_URL  = process.env.APP_URL || 'https://its-sistema-production.up.railway.app';
  const webhookUrl = waWebhookUrl(APP_URL);
  const _clave = waWebhookClave();
  const ocultar = v => { try { return _clave ? JSON.parse(JSON.stringify(v).split(_clave).join('***')) : v; } catch(e) { return v; } };

  const resultado = { webhookUrl: ocultar(webhookUrl), claveWebhook: { exigida: waWebhookExigida(), sinClaveRecibidos: _waSinClave }, configEnv: { EVO_URL: !!EVO_URL, EVO_KEY: !!EVO_KEY, EVO_INST: !!EVO_INST, APP_URL } };

  if (!EVO_URL || !EVO_KEY || !EVO_INST) {
    return res.json({ ...resultado, error: 'Variables de entorno faltantes' });
  }

  // 1. Ver config actual del webhook en Evolution API
  try {
    const r = await fetch(`${EVO_URL.replace(/\/+$/,'')}/webhook/find/${EVO_INST}`, {
      headers: { apikey: EVO_KEY }, signal: AbortSignal.timeout(6000)
    });
    resultado.webhookActual = ocultar(await r.json());
  } catch(e) { resultado.webhookActual = { error: e.message }; }

  // 2. Reconfigurar webhook (si se pasa ?reconfigurar=1)
  if (req.query.reconfigurar === '1') {
    const body = { url: webhookUrl, webhook_by_events: false, webhook_base64: true, events: ['MESSAGES_UPSERT','MESSAGES_UPDATE','MESSAGES_DELETE','SEND_MESSAGE','CONNECTION_UPDATE','CONTACTS_UPSERT'] };
    // Intentar con POST primero, luego PUT si falla
    for (const method of ['POST','PUT']) {
      try {
        const r2 = await fetch(`${EVO_URL.replace(/\/+$/,'')}/webhook/set/${EVO_INST}`, {
          method,
          headers: { apikey: EVO_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(6000)
        });
        const txt = await r2.text();
        let json; try { json = JSON.parse(txt); } catch { json = { raw: txt }; }
        resultado.reconfiguracion = { method, status: r2.status, ok: r2.ok, response: ocultar(json) };
        if (r2.ok) { resultado.claveWebhook.confirmadaEnEvolution = await waConfirmarClaveEnEvolution(EVO_URL, EVO_KEY, EVO_INST); resultado.claveWebhook.exigida = waWebhookExigida(); break; } // si salió bien, no hace falta intentar el otro método
      } catch(e) { resultado.reconfiguracion = { method, error: e.message }; }
    }
  }

  // 3. Últimos mensajes recibidos en wa_recibidos
  resultado.ultimosRecibidos = db.prepare('SELECT numero,nombre_contacto,mensaje,fecha FROM wa_recibidos ORDER BY fecha DESC LIMIT 5').all();
  resultado.totalRecibidos   = db.prepare('SELECT COUNT(*) as n FROM wa_recibidos').get().n;

  res.json(resultado);
});

// Endpoint de prueba: simula recibir un mensaje (para testear el bot sin WhatsApp)
// Si numero contiene @ se usa tal cual como remoteJid; si no, se le agrega @s.whatsapp.net
app.post('/api/whatsapp/webhook-test', auth(ADM), (req, res) => {
  const { numero, texto, nombre } = req.body;
  if (!numero || !texto) return res.status(400).json({ error: 'numero y texto requeridos' });
  const remoteJid = numero.includes('@') ? numero : `${numero}@s.whatsapp.net`;
  const fakeReq = { body: { event: 'messages.upsert', data: { key: { remoteJid, fromMe: false }, message: { conversation: texto }, pushName: nombre||'Test' } } };
  const fakeRes = { json: ()=>{} };
  manejarWebhookWA(fakeReq, fakeRes);
  res.json({ ok: true, mensaje: `Procesado: "${texto}" de ${remoteJid}` });
});

// Endpoint: ver últimos mensajes enviados por el bot
app.get('/api/whatsapp/mensajes-bot', auth(ADM), (req, res) => {
  const msgs = db.prepare('SELECT * FROM wa_mensajes ORDER BY fecha DESC LIMIT 20').all();
  res.json(msgs);
});
// Endpoint: log del bot (flujo completo de procesamiento)
app.get('/api/whatsapp/bot-log', auth(ADM), (req, res) => {
  const { numero, limit: lim = 300 } = req.query;
  if (numero) {
    // Buscar en múltiples formatos: con 595, sin 595, con 0, @lid parcial
    const n = String(numero).replace(/\D/g,'');
    const sin595 = n.replace(/^595/,'');
    const con595 = '595' + sin595;
    const con0   = '0'   + sin595;
    const rows = db.prepare(`
      SELECT * FROM wa_bot_log
      WHERE numero LIKE ? OR numero LIKE ? OR numero LIKE ? OR numero LIKE ?
      ORDER BY fecha DESC LIMIT ?
    `).all('%'+n+'%', '%'+sin595+'%', '%'+con595+'%', '%'+con0+'%', parseInt(lim)||300);
    return res.json(rows);
  }
  const rows = db.prepare('SELECT * FROM wa_bot_log ORDER BY fecha DESC LIMIT ?').all(parseInt(lim)||300);
  res.json(rows);
});
app.get('/api/whatsapp/analisis-errores', auth(ADM), (req, res) => {
  const MSG_ERR = '%no podemos procesar%';
  const afectados = db.prepare(`
    SELECT destinatario_telefono as numero, destinatario_nombre as nombre,
           MIN(fecha) as primer_error, MAX(fecha) as ultimo_error, COUNT(*) as errores
    FROM wa_mensajes WHERE mensaje LIKE ? GROUP BY destinatario_telefono ORDER BY ultimo_error DESC
  `).all(MSG_ERR);
  const mensajesAfectados = db.prepare(`SELECT COUNT(*) as n FROM wa_mensajes WHERE mensaje LIKE ?`).get(MSG_ERR).n;

  // Para cada número afectado, buscar sus mensajes en el bot log (recibidos + errores)
  for (const a of afectados) {
    a.log = db.prepare(`
      SELECT evento, detalle, fecha FROM wa_bot_log
      WHERE numero=? ORDER BY fecha ASC
    `).all(a.numero);
    // Verificar si volvió a escribir DESPUÉS del último error
    const msgDespues = db.prepare(`
      SELECT detalle, fecha FROM wa_bot_log
      WHERE numero=? AND evento='recibido' AND fecha > ?
      ORDER BY fecha ASC LIMIT 5
    `).all(a.numero, a.ultimo_error);
    a.volvio_a_escribir = msgDespues.length > 0;
    a.mensajes_post_error = msgDespues;
  }
  res.json({ afectados, mensajesAfectados });
});
app.delete('/api/whatsapp/bot-log', auth(ADM), (req, res) => {
  db.prepare('DELETE FROM wa_bot_log').run();
  res.json({ ok: true });
});
app.post('/api/whatsapp/enviar-test', auth(ADM), async (req, res) => {
  const { numero, texto } = req.body;
  if (!numero || !texto) return res.status(400).json({ error: 'numero y texto requeridos' });
  try {
    await enviarWA(numero, texto, 'bot');
    const ultimo = db.prepare("SELECT * FROM wa_mensajes ORDER BY fecha DESC LIMIT 1").get();
    res.json({ ok: true, ultimo });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Estado del bot
app.get('/api/whatsapp/bot/estado', auth(ADM), (req, res) => {
  const hace24h = new Date(Date.now() - 24*60*60*1000).toISOString().replace('T',' ').slice(0,19);
  const recibidos24h   = db.prepare("SELECT COUNT(*) as n FROM wa_recibidos WHERE fecha >= ?").get(hace24h)?.n || 0;
  const respondidos24h = db.prepare("SELECT COUNT(DISTINCT destinatario_telefono) as n FROM wa_mensajes WHERE estado='enviado' AND fecha >= ?").get(hace24h)?.n || 0;
  const fallidos24h    = db.prepare("SELECT COUNT(*) as n FROM wa_mensajes WHERE estado='fallido' AND fecha >= ?").get(hace24h)?.n || 0;
  const ultimoError    = db.prepare("SELECT detalle, fecha FROM wa_bot_log WHERE evento IN ('ia_error','gemini_error','envio_fallido','envio_error') ORDER BY fecha DESC LIMIT 1").get();
  res.json({
    pausado: _botPausado,
    iaConfigurado: iaConfigurado(),
    iaProveedor: iaProveedor(),
    geminiConfigurado: iaConfigurado(), // nombre viejo, lo lee el panel hasta que se actualice
    evolutionConfigurado: !!(process.env.EVOLUTION_URL && process.env.EVOLUTION_KEY && process.env.EVOLUTION_INSTANCE),
    recibidos24h, respondidos24h, fallidos24h,
    ultimoError: ultimoError || null
  });
});

// Limpiar registros de bot (bot_log y wa_mensajes/recibidos antiguos)
app.delete('/api/whatsapp/limpiar', auth(ADM), (req, res) => {
  const { dias = 30 } = req.query;
  const corte = new Date(Date.now() - parseInt(dias)*24*60*60*1000).toISOString().replace('T',' ').slice(0,19);
  try {
    const log    = db.prepare("DELETE FROM wa_bot_log WHERE fecha < ?").run(corte);
    const msgs   = db.prepare("DELETE FROM wa_mensajes WHERE fecha < ? AND tipo='individual'").run(corte);
    const recib  = db.prepare("DELETE FROM wa_recibidos WHERE fecha < ?").run(corte);
    audit(req.user.id,'WA_LIMPIAR','sistema','limpiar',{dias,log:log.changes,msgs:msgs.changes,recib:recib.changes});
    res.json({ ok: true, log: log.changes, msgs: msgs.changes, recib: recib.changes });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/whatsapp/bot/pausar', auth(ADM), (req, res) => {
  _botPausado = true;
  try { db.prepare("INSERT OR REPLACE INTO configuracion (clave,valor,descripcion) VALUES ('bot_pausado','1','Bot de WhatsApp pausado')").run(); } catch {}
  audit(req.user.id, 'BOT_PAUSAR', 'sistema', 'bot', {});
  res.json({ ok: true, pausado: true });
});
app.post('/api/whatsapp/bot/reanudar', auth(ADM), (req, res) => {
  _botPausado = false;
  try { db.prepare("INSERT OR REPLACE INTO configuracion (clave,valor,descripcion) VALUES ('bot_pausado','0','Bot de WhatsApp pausado')").run(); } catch {}
  audit(req.user.id, 'BOT_REANUDAR', 'sistema', 'bot', {});
  res.json({ ok: true, pausado: false });
});

// Endpoint: test directo de la IA (verifica que la API key funciona)
app.post('/api/whatsapp/bot/test-completo', auth(ADM), async (req, res) => {
  if (!iaConfigurado()) return res.json({ ok: false, error: 'ANTHROPIC_API_KEY no configurada' });
  const sp = _botSystemPrompt(null, !!_botOpcionesIA('test'));
  // Conversación 1: interesado nuevo — flujo completo de admisiones
  const conv1 = [
    { id: 'saludo',        msg: 'Buen día, quería saber información sobre las carreras que tienen' },
    { id: 'carrera',       msg: 'Me interesa Cosmiatra, cuánto sale por mes y qué documentos necesito?' },
    { id: 'horarios',      msg: 'Y en qué horarios son las clases? puedo inscribirme ahora o tengo que esperar?' },
    { id: 'nombre_link',   msg: 'Soy María López, me pueden mandar el link para inscribirme?' },
    { id: 'matricula',     msg: 'La matrícula tiene costo extra o está incluida en la cuota?' },
  ];
  // Conversación 2: nueva conversación independiente — otros escenarios
  const conv2 = [
    { id: 'es_bot',        msg: 'Sos una persona real o un bot?' },
    { id: 'precio_2anio',  msg: 'Cuánto cuesta el 2do año de Enfermería?' },
    { id: 'duracion',      msg: 'Cuántos años dura la carrera de Técnico en Contabilidad?' },
    { id: 'msg_corto',     msg: 'hola' },
    { id: 'alumno_activo', msg: 'Buen día, soy alumno del instituto y no puedo entrar a la plataforma, mi CI es 4567890' },
  ];
  const casos = [...conv1, ...conv2];
  const SEPARADORES = { saludo: 'conv1', es_bot: 'conv2' };
  const resultados = [];
  let historial = [];
  for (const c of casos) {
    if (SEPARADORES[c.id]) historial = []; // nueva conversación independiente
    const t0 = Date.now();
    try {
      const resp = await iaChat(sp, historial, c.msg, _botOpcionesIA('test'));
      const ms = Date.now() - t0;
      const { limpio, interesado } = _botExtraerEtiquetas(resp);
      resultados.push({
        id: c.id, msg: c.msg, respuesta: limpio, ms, ok: true,
        largo: limpio.length,
        conv: SEPARADORES[c.id] || null,
        interesado_detectado: !!interesado
      });
      historial.push({ role: 'user', texto: c.msg }, { role: 'model', texto: limpio });
      if (historial.length > 16) historial = historial.slice(-16);
    } catch(e) {
      resultados.push({ id: c.id, msg: c.msg, error: e.message, ms: Date.now()-t0, ok: false, conv: SEPARADORES[c.id]||null });
    }
  }
  res.json({ ok: resultados.filter(r=>!r.ok).length === 0, resultados });
});
app.post('/api/whatsapp/bot/test-gemini', auth(ADM), async (req, res) => {
  if (!iaConfigurado()) return res.json({ ok: false, error: 'ANTHROPIC_API_KEY no está configurada en las variables de entorno de Railway.' });
  try {
    const respuesta = await iaChat(
      'Eres un asistente de prueba. Respondé siempre con exactamente: "✅ IA (' + iaProveedor() + ') funcionando correctamente."',
      [],
      'ping'
    );
    res.json({ ok: true, respuesta });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// Endpoint: test de envío directo del bot (mismo código que enviar() interno)
app.post('/api/whatsapp/bot-send-test', auth(ADM), async (req, res) => {
  const { numero, mensaje } = req.body;
  const EVO_URL  = process.env.EVOLUTION_URL;
  const EVO_KEY  = process.env.EVOLUTION_KEY;
  const EVO_INST = process.env.EVOLUTION_INSTANCE;
  if (!EVO_URL || !EVO_KEY || !EVO_INST) return res.json({ ok: false, error: 'Faltan variables EVOLUTION_URL / EVOLUTION_KEY / EVOLUTION_INSTANCE' });
  if (!numero || !mensaje) return res.status(400).json({ error: 'numero y mensaje requeridos' });
  const numNormalizado = normalizarTelefono(numero) || numero;
  try {
    const r = await fetch(`${EVO_URL.replace(/\/+$/,'')}/message/sendText/${EVO_INST}`, {
      method: 'POST',
      headers: { 'apikey': EVO_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ number: numNormalizado, textMessage: { text: mensaje } }),
      signal: AbortSignal.timeout(8000)
    });
    const txt = await r.text();
    let json; try { json = JSON.parse(txt); } catch { json = { raw: txt }; }
    res.json({ ok: r.ok, status: r.status, response: json, numero_original: numero, numero_usado: numNormalizado, instancia: EVO_INST });
  } catch(e) {
    res.json({ ok: false, error: e.message, numero_usado: numero, instancia: EVO_INST });
  }
});

// ── WHATSAPP GESTIÓN: estado de conexión ──────────────────────────────────────
app.get('/api/whatsapp/estado', auth(ADM), async (req, res) => {
  const EVO_URL = process.env.EVOLUTION_URL;
  const EVO_KEY = process.env.EVOLUTION_KEY;
  const EVO_INSTANCE = process.env.EVOLUTION_INSTANCE;
  if (!EVO_URL || !EVO_KEY || !EVO_INSTANCE) return res.json({ configurado: false, estado: 'no_configurado' });
  try {
    const r = await fetch(`${EVO_URL}/instance/connectionState/${EVO_INSTANCE}`, { headers: { apikey: EVO_KEY } });
    const d = await r.json().catch(()=>({}));
    const enviados_hoy = waMensajesHoy();
    res.json({
      configurado: true,
      estado: d?.instance?.state || d?.state || 'desconocido',
      raw: d,
      enviados_hoy,
      limite_diario: WA_LIMITE_DIARIO,
    });
  } catch(e) { res.json({ configurado: true, estado: 'error', mensaje: e.message }); }
});

// ── WHATSAPP: listar grupos disponibles ───────────────────────────────────────
app.get('/api/whatsapp/grupos', auth(ADM), async (req, res) => {
  const EVO_URL = process.env.EVOLUTION_URL;
  const EVO_KEY = process.env.EVOLUTION_KEY;
  const EVO_INSTANCE = process.env.EVOLUTION_INSTANCE;
  if (!EVO_URL || !EVO_KEY || !EVO_INSTANCE) return res.status(500).json({ error: 'Evolution API no configurada' });
  try {
    const r = await fetch(`${EVO_URL}/group/fetchAllGroups/${EVO_INSTANCE}?getParticipants=false`, { headers: { apikey: EVO_KEY } });
    const data = await r.json().catch(()=>[]);
    res.json({ raw: data, http_status: r.status });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── WHATSAPP DIAGNÓSTICO: prueba de envío con detalle de error ────────────────
app.post('/api/whatsapp/test-envio', auth(ADM), async (req, res) => {
  const { telefono } = req.body;
  const EVO_URL      = process.env.EVOLUTION_URL;
  const EVO_KEY      = process.env.EVOLUTION_KEY;
  const EVO_INSTANCE = process.env.EVOLUTION_INSTANCE;
  const numero = normalizarTelefono(telefono || '0991000000');
  const info = { EVO_URL: EVO_URL||'(no configurado)', EVO_INSTANCE: EVO_INSTANCE||'(no configurado)', numero_normalizado: numero };
  try {
    const resp = await fetch(`${EVO_URL}/message/sendText/${EVO_INSTANCE}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': EVO_KEY },
      body: JSON.stringify({ number: numero, textMessage: { text: '✅ Prueba de conexión ITS' } }),
    });
    const data = await resp.json().catch(()=>({}));
    res.json({ ...info, http_status: resp.status, ok: resp.ok, response: data });
  } catch(e) {
    res.json({ ...info, error: e.message });
  }
});

// ── WHATSAPP GESTIÓN: reset completo (borrar y recrear instancia) ─────────────
app.post('/api/whatsapp/reset', auth(ADM), async (req, res) => {
  const EVO_URL = process.env.EVOLUTION_URL;
  const EVO_KEY = process.env.EVOLUTION_KEY;
  const EVO_INSTANCE = process.env.EVOLUTION_INSTANCE;
  if (!EVO_URL || !EVO_KEY || !EVO_INSTANCE) return res.status(400).json({ error: 'Evolution API no configurada' });
  const base = EVO_URL.replace(/\/+$/, '');
  const h = { 'Content-Type': 'application/json', apikey: EVO_KEY };
  try {
    // 1. Borrar instancia existente
    await fetch(`${base}/instance/delete/${EVO_INSTANCE}`, { method: 'DELETE', headers: h }).catch(()=>{});
    await new Promise(r => setTimeout(r, 2000));
    // 2. Crear instancia nueva con el mismo nombre
    const createResp = await fetch(`${base}/instance/create`, {
      method: 'POST', headers: h,
      body: JSON.stringify({ instanceName: EVO_INSTANCE, qrcode: true, integration: 'WHATSAPP-BAILEYS' })
    });
    const createData = await createResp.json().catch(()=>({}));
    console.log('[WA] Instancia recreada:', JSON.stringify(createData).slice(0,200));
    await new Promise(r => setTimeout(r, 2000));
    // 3. Obtener QR
    const qrResp = await fetch(`${base}/instance/connect/${EVO_INSTANCE}`, { headers: h });
    const qrData = await qrResp.json().catch(()=>({}));
    const ext  = _evoExtractQR(qrData);
    const qr   = ext.qr || _evoStr(createData?.qrcode?.base64);
    const code = ext.code || _evoStr(createData?.qrcode?.code);
    console.log('[WA] Reset completo — QR disponible:', !!qr);
    res.json({ ok: true, qr, code, raw: qrData });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── WHATSAPP GESTIÓN: desconectar (logout forzado) ───────────────────────────
app.post('/api/whatsapp/desconectar', auth(ADM), async (req, res) => {
  const EVO_URL = process.env.EVOLUTION_URL;
  const EVO_KEY = process.env.EVOLUTION_KEY;
  const EVO_INSTANCE = process.env.EVOLUTION_INSTANCE;
  if (!EVO_URL || !EVO_KEY || !EVO_INSTANCE) return res.status(400).json({ error: 'Evolution API no configurada' });
  const base = EVO_URL.replace(/\/+$/, '');
  const h = { apikey: EVO_KEY };
  try {
    await fetch(`${base}/instance/logout/${EVO_INSTANCE}`, { method: 'DELETE', headers: h }).catch(()=>{});
    await fetch(`${base}/instance/logout/${EVO_INSTANCE}`, { method: 'POST',   headers: h }).catch(()=>{});
    console.log('[WA] Desconexión forzada por director');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Helper: extraer QR de la respuesta de Evolution API (varios formatos)
// Evolution a veces devuelve `code` como objeto/número (p. ej. en respuestas de error): solo se aceptan strings.
function _evoStr(v) {
  if (typeof v === 'string') return v || null;
  if (v && typeof v === 'object' && typeof v.code === 'string') return v.code || null;
  return null;
}
function _evoExtractQR(d) {
  const qr   = _evoStr(d?.base64) || _evoStr(d?.qrcode?.base64) || _evoStr(d?.qr?.base64) || null;
  const code = _evoStr(d?.code)   || _evoStr(d?.qrcode?.code)   || _evoStr(d?.qr?.code)   || null;
  return { qr, code };
}

// ── WHATSAPP GESTIÓN: reconectar + obtener QR ────────────────────────────────
app.post('/api/whatsapp/reconectar', auth(ADM), async (req, res) => {
  const EVO_URL = process.env.EVOLUTION_URL;
  const EVO_KEY = process.env.EVOLUTION_KEY;
  const EVO_INSTANCE = process.env.EVOLUTION_INSTANCE;
  if (!EVO_URL || !EVO_KEY || !EVO_INSTANCE) return res.status(400).json({ error: 'Evolution API no configurada' });
  const base = EVO_URL.replace(/\/+$/, '');
  const h = { apikey: EVO_KEY };
  try {
    // 1. Verificar estado actual
    const stR = await fetch(`${base}/instance/connectionState/${EVO_INSTANCE}`, { headers: h }).catch(()=>null);
    const stD = stR ? await stR.json().catch(()=>({})) : {};
    const state = stD?.instance?.state || stD?.state || '';
    console.log('[WA] Estado actual:', state);

    // 2. Solo hacer logout si no está ya desconectado
    if (state === 'open' || state === 'connecting') {
      await fetch(`${base}/instance/logout/${EVO_INSTANCE}`, { method: 'DELETE', headers: h }).catch(()=>{});
      await new Promise(r => setTimeout(r, 1500));
    }

    // 3. Llamar connect para generar QR
    const connR = await fetch(`${base}/instance/connect/${EVO_INSTANCE}`, { headers: h });
    const connD = await connR.json().catch(()=>({}));
    console.log('[WA] Connect response keys:', Object.keys(connD).join(','));
    let { qr, code } = _evoExtractQR(connD);

    // 4. Si no hay QR todavía, reintentar hasta 4 veces con delay
    if (!qr && !code) {
      for (let i = 0; i < 4; i++) {
        await new Promise(r => setTimeout(r, 2500));
        const retR = await fetch(`${base}/instance/connect/${EVO_INSTANCE}`, { headers: h }).catch(()=>null);
        const retD = retR ? await retR.json().catch(()=>({})) : {};
        const extracted = _evoExtractQR(retD);
        console.log(`[WA] Reintento ${i+1} — QR: ${!!extracted.qr} keys: ${Object.keys(retD).join(',')}`);
        if (extracted.qr || extracted.code) { qr = extracted.qr; code = extracted.code; break; }
      }
    }

    console.log('[WA] Reconexión — QR disponible:', !!qr, 'code:', !!code);
    res.json({ ok: true, qr, code });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/whatsapp/qr', auth(ADM), async (req, res) => {
  const EVO_URL = process.env.EVOLUTION_URL;
  const EVO_KEY = process.env.EVOLUTION_KEY;
  const EVO_INSTANCE = process.env.EVOLUTION_INSTANCE;
  if (!EVO_URL || !EVO_KEY || !EVO_INSTANCE) return res.status(400).json({ error: 'Evolution API no configurada' });
  try {
    const r = await fetch(`${EVO_URL.replace(/\/+$/,'')}/instance/connect/${EVO_INSTANCE}`, { headers: { apikey: EVO_KEY } });
    const d = await r.json().catch(()=>({}));
    const { qr, code } = _evoExtractQR(d);
    // También exponer el estado actual
    const stR = await fetch(`${EVO_URL.replace(/\/+$/,'')}/instance/connectionState/${EVO_INSTANCE}`, { headers: { apikey: EVO_KEY } }).catch(()=>null);
    const stD = stR ? await stR.json().catch(()=>({})) : {};
    const state = stD?.instance?.state || stD?.state || '';
    res.json({ qr, code, state, raw: d });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── WHATSAPP GESTIÓN: envío individual ───────────────────────────────────────
// Busca alumnos INACTIVOS por nombre/apellido o cédula (ignora puntos/espacios/tildes) y verifica en el sistema
// por qué están inactivos: cuotas adeudadas (mora) y, si existe, el motivo registrado al inactivarlos.
app.get('/api/whatsapp/inactivo-por-ci', auth(ADM), (req, res) => {
  const q = String(req.query.q || req.query.ci || '').trim();
  if (q.length < 3) return res.status(400).json({ error: 'Escribí el nombre o la cédula del alumno' });
  const norm = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const esCi = /^[0-9.\-\s]+$/.test(q);
  const qCi = q.replace(/[^0-9]/g, ''), palabras = norm(q).split(' ').filter(Boolean);
  const todos = db.prepare(`
    SELECT a.id, COALESCE(a.nombre,u.nombre) as nombre, COALESCE(a.apellido,u.apellido) as apellido,
      COALESCE(a.ci,u.ci) as ci, a.telefono, a.estado, ca.nombre as carrera_nombre, cu.anio, cu.division
    FROM alumnos a LEFT JOIN usuarios u ON a.usuario_id=u.id
    LEFT JOIN cursos cu ON a.curso_id=cu.id LEFT JOIN carreras ca ON cu.carrera_id=ca.id`).all();
  const coincide = todos.filter(f => {
    if (esCi) return String(f.ci || '').replace(/[^0-9]/g, '') === qCi;
    const nom = norm((f.apellido || '') + ' ' + (f.nombre || ''));
    return palabras.every(w => nom.includes(w));
  });
  if (!coincide.length) return res.status(404).json({ error: 'No se encontró ningún alumno con ese nombre o cédula' });
  const inactivos = coincide.filter(f => f.estado === 'Inactivo');
  if (!inactivos.length) {
    const f = coincide[0];
    return res.status(409).json({ error: `${f.apellido}, ${f.nombre} no está inactivo (estado: ${f.estado})` });
  }
  const qAud = db.prepare("SELECT detalle, fecha FROM auditoria WHERE registro_id=? AND detalle LIKE '%Inactivo%' ORDER BY fecha DESC LIMIT 1");
  res.json(inactivos.slice(0, 15).map(al => {
    const { meses_deuda, cuotas_faltantes } = calcularMesesDeuda(al.id);
    let motivo_registrado = null;
    try {
      const r = qAud.get(al.id);
      if (r) { const d = JSON.parse(r.detalle || '{}'); motivo_registrado = d.motivo || null; }
    } catch {}
    return { ...al, meses_deuda, cuotas_faltantes, motivo_registrado };
  }));
});

// Alumnos INACTIVOS a los que algún docente ya les cargó puntaje (candidatos al aviso del 4/12)
app.get('/api/whatsapp/inactivos-con-puntaje', auth(ADM), (req, res) => {
  try {
    const filas = db.prepare(`
      SELECT a.id, COALESCE(a.nombre,u.nombre) as nombre, COALESCE(a.apellido,u.apellido) as apellido,
        COALESCE(a.ci,u.ci) as ci, a.telefono, ca.nombre as carrera_nombre, cu.anio,
        COUNT(DISTINCT n.asignacion_id) as materias_con_puntaje
      FROM alumnos a LEFT JOIN usuarios u ON a.usuario_id=u.id
      LEFT JOIN cursos cu ON a.curso_id=cu.id LEFT JOIN carreras ca ON cu.carrera_id=ca.id
      JOIN notas n ON n.alumno_id=a.id
      WHERE a.estado='Inactivo'
        AND COALESCE(n.tp1,n.tp2,n.tp3,n.tp4,n.tp5,n.parcial,n.parcial_recuperatorio,n.final_ord,n.final_recuperatorio,n.complementario,n.extraordinario) IS NOT NULL
      GROUP BY a.id ORDER BY ca.nombre, apellido, nombre`).all();
    res.json(filas.map(f => { const { meses_deuda, cuotas_faltantes } = calcularMesesDeuda(f.id); return { ...f, meses_deuda, cuotas_faltantes }; }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/whatsapp/enviar', auth(ADM), async (req, res) => {
  const { telefono, mensaje, destinatario_tipo, destinatario_id, destinatario_nombre } = req.body;
  if (!telefono || !mensaje) return res.status(400).json({ error: 'Teléfono y mensaje requeridos' });
  const waRes = await sendWhatsApp(telefono, mensaje, { motivo: 'mensaje_manual', por: req.user.id });
  const ok = waRes.ok;
  const id = 'wam_'+Date.now()+'_'+Math.random().toString(36).slice(2,5);
  db.prepare(`INSERT INTO wa_mensajes (id,tipo,destinatario_tipo,destinatario_id,destinatario_nombre,destinatario_telefono,mensaje,estado,enviado_por)
    VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(id,'individual',['docente','alumno','custom'].includes(destinatario_tipo)?destinatario_tipo:'custom',destinatario_id||null,destinatario_nombre||null,telefono,mensaje,ok?'enviado':'fallido',req.user.id);
  audit(req.user.id,'WA_INDIVIDUAL','wa_mensajes',id,{ tel: telefono, ok });
  if (!ok) return res.status(500).json({ error: waRes.error || 'No se pudo enviar. Verificá la conexión WhatsApp.' });
  res.json({ ok: true, id });
});

// ── WHATSAPP GESTIÓN: reenviar usuario y contraseña a un alumno ──────────────
// Reutiliza la plantilla "bienvenida_qr" (editable por el director) para que un
// alumno reciba de nuevo su usuario (email) y contraseña por WhatsApp con un
// solo click, sin tener que ir a buscar los datos manualmente en la ficha. Se
// informa la contraseña vigente: el CI, o la nueva si se cambió (clave_alumno.js).
app.post('/api/whatsapp/enviar-credenciales/:alumno_id', auth(ADM), async (req, res) => {
  try {
    const al = db.prepare(`
      SELECT a.nombre, a.apellido, a.ci, a.telefono, a.usuario_id, u.email
      FROM alumnos a LEFT JOIN usuarios u ON a.usuario_id=u.id
      WHERE a.id=?`).get(req.params.alumno_id);
    if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
    if (!al.telefono) return res.status(400).json({ error: 'El alumno no tiene teléfono registrado en su ficha' });
    if (!al.email) return res.status(400).json({ error: 'El alumno no tiene un usuario del sistema vinculado' });
    const APP_URL = process.env.APP_URL || 'https://its-sistema-production.up.railway.app/';
    const nombreCompleto = `${al.nombre||''} ${al.apellido||''}`.trim();
    const clave = claveAlumno.paraMensaje(al.usuario_id, al.ci, true);
    const armar = c => getWASistemaTpl('bienvenida_qr')
      .replace(/\{nombre\}/g, nombreCompleto)
      .replace(/\{email\}/g, al.email||'')
      .replace(/\{ci\}/g, () => c)
      .replace(/\{url\}/g, APP_URL);
    const msgRegistro = armar(clave.paraRegistro);
    const waRes = await sendWhatsApp(al.telefono, armar(clave.texto), { motivo: 'credenciales_reenviadas', por: req.user.id, registro: msgRegistro });
    const id = 'wam_'+Date.now()+'_'+Math.random().toString(36).slice(2,5);
    db.prepare(`INSERT INTO wa_mensajes (id,tipo,destinatario_tipo,destinatario_id,destinatario_nombre,destinatario_telefono,mensaje,estado,enviado_por)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(id,'individual','alumno',req.params.alumno_id,nombreCompleto,al.telefono,msgRegistro,waRes.ok?'enviado':'fallido',req.user.id);
    audit(req.user.id,'WA_ENVIAR_CREDENCIALES','alumnos',req.params.alumno_id,{ telefono: al.telefono, ok: waRes.ok });
    if (!waRes.ok) return res.status(500).json({ error: waRes.error || 'No se pudo enviar. Verificá la conexión WhatsApp.' });
    res.json({ ok: true, id });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── WHATSAPP GESTIÓN: envío masivo ────────────────────────────────────────────
app.post('/api/whatsapp/masivo', auth(ADM), async (req, res) => {
  const { mensaje, filtro } = req.body; // filtro: 'todos'|'con_telefono'
  if (!mensaje) return res.status(400).json({ error: 'Mensaje requerido' });
  res.json({ ok: true, estado: 'procesando' }); // responder inmediatamente
  setImmediate(async () => {
    const docentes = db.prepare(`SELECT d.id,d.telefono,u.nombre,u.apellido FROM docentes d
      JOIN usuarios u ON d.usuario_id=u.id WHERE u.activo=1
      AND d.telefono IS NOT NULL AND d.telefono!=''`).all();
    let enviados=0, fallidos=0;
    for (const doc of docentes) {
      const {ok} = await sendWhatsApp(doc.telefono, mensaje, { motivo: 'mensaje_masivo', por: req.user.id });
      const id = 'wam_'+Date.now()+'_'+Math.random().toString(36).slice(2,5);
      db.prepare(`INSERT INTO wa_mensajes (id,tipo,destinatario_tipo,destinatario_id,destinatario_nombre,destinatario_telefono,mensaje,estado,enviado_por)
        VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(id,'masivo','docente',doc.id,`${doc.apellido}, ${doc.nombre}`,doc.telefono,mensaje,ok?'enviado':'fallido',req.user.id);
      if (ok) enviados++; else fallidos++;
      // Delay anti-spam: 4-7 segundos aleatorios entre mensajes
      await new Promise(r => setTimeout(r, 4000 + Math.random() * 3000));
    }
    audit(req.user.id,'WA_MASIVO','wa_mensajes','masivo',{ enviados, fallidos, total: docentes.length });
  });
});

// ── WHATSAPP GESTIÓN: historial ───────────────────────────────────────────────
app.get('/api/whatsapp/historial', auth(ADM), (req, res) => {
  const { tipo, estado, desde, hasta, limit: lim } = req.query;
  let where = 'WHERE 1=1'; const p = [];
  if (tipo)   { where += ' AND tipo=?';   p.push(tipo);   }
  if (estado) { where += ' AND estado=?'; p.push(estado); }
  if (desde)  { where += ' AND fecha>=?'; p.push(desde);  }
  if (hasta)  { where += ' AND fecha<=?'; p.push(hasta+'T23:59:59'); }
  const rows = db.prepare(`SELECT w.*,u.nombre as enviado_nombre,u.apellido as enviado_apellido
    FROM wa_mensajes w LEFT JOIN usuarios u ON w.enviado_por=u.id
    ${where} ORDER BY w.fecha DESC LIMIT ${parseInt(lim)||200}`).all(...p);
  const resumen = db.prepare(`SELECT tipo,estado,COUNT(*) as total FROM wa_mensajes GROUP BY tipo,estado`).all();
  res.json({ mensajes: rows, resumen });
});

// ── WHATSAPP: REGISTRO DETALLADO DE ENVÍOS (director) ──────────────────────────────────────────────────────────────
app.get('/api/whatsapp/registro', auth(ADM), (req, res) => {
  try {
    const { desde, hasta, q, motivo, estado, limit: lim } = req.query;
    let where = 'WHERE 1=1'; const p = [];
    if (desde)  { where += ' AND fecha >= ?'; p.push(desde + ' 00:00:00'); }
    if (hasta)  { where += ' AND fecha <= ?'; p.push(hasta + ' 23:59:59'); }
    if (motivo) { where += ' AND motivo = ?'; p.push(motivo); }
    if (estado) { where += ' AND estado = ?'; p.push(estado); }
    if (q) { const like = '%' + String(q).trim() + '%'; where += ' AND (destinatario_nombre LIKE ? OR telefono LIKE ? OR mensaje LIKE ? OR disparado_por LIKE ?)'; p.push(like, like, like, like); }
    const limite = Math.min(parseInt(lim) || 500, 5000);
    const filas = db.prepare(`SELECT * FROM wa_registro_envios ${where} ORDER BY fecha DESC, id DESC LIMIT ${limite}`).all(...p);
    const total = db.prepare(`SELECT COUNT(*) n FROM wa_registro_envios ${where}`).get(...p).n;
    const porEstado = db.prepare(`SELECT estado, COUNT(*) n FROM wa_registro_envios ${where} GROUP BY estado`).all(...p);
    const porMotivo = db.prepare(`SELECT motivo, COUNT(*) n FROM wa_registro_envios ${where} GROUP BY motivo ORDER BY n DESC`).all(...p);
    res.json({ total, mostrados: filas.length, filas, porEstado, porMotivo, motivos: WA_MOTIVOS });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── WHATSAPP GESTIÓN: programados (crear / listar / cancelar) ─────────────────
app.get('/api/whatsapp/programados', auth(ADM), (req, res) => {
  res.json(db.prepare(`SELECT wp.*,u.nombre as creado_nombre,u.apellido as creado_apellido
    FROM wa_programados wp LEFT JOIN usuarios u ON wp.creado_por=u.id
    ORDER BY wp.fecha_envio ASC`).all());
});
app.post('/api/whatsapp/programar', auth(ADM), (req, res) => {
  const { titulo, destinatario_tipo, destinatario_id, destinatario_nombre, destinatario_telefono, mensaje, fecha_envio } = req.body;
  if (!mensaje || !fecha_envio) return res.status(400).json({ error: 'Mensaje y fecha requeridos' });
  if (destinatario_tipo === 'individual' && !destinatario_telefono) return res.status(400).json({ error: 'Teléfono requerido para envío individual' });
  const id = 'wap_'+Date.now()+'_'+Math.random().toString(36).slice(2,5);
  db.prepare(`INSERT INTO wa_programados (id,titulo,destinatario_tipo,destinatario_id,destinatario_nombre,destinatario_telefono,mensaje,fecha_envio,estado,creado_por)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(id, titulo||null, destinatario_tipo||'masivo', destinatario_id||null, destinatario_nombre||null, destinatario_telefono||null, mensaje, fecha_envio, 'pendiente', req.user.id);
  res.json({ id });
});
app.delete('/api/whatsapp/programados/:id', auth(ADM), (req, res) => {
  db.prepare("UPDATE wa_programados SET estado='cancelado' WHERE id=? AND estado='pendiente'").run(req.params.id);
  res.json({ ok: true });
});

// ── WHATSAPP: webhook para recibir mensajes (ambas rutas) ────────────────────
// Analiza automáticamente un comprobante recién recibido y precarga los datos (el director igual debe verificar).
async function analizarComprobanteWA(ppid, imgB64, mime) {
  let datos;
  try {
    datos = await iaLeerComprobante(imgB64, mime);
  } catch(e) {
    db.prepare("UPDATE pagos_pendientes_wa SET ia_estado='error' WHERE id=?").run(ppid);
    return;
  }
  // Intentar resolver alumno por nombre detectado, si todavía no se identificó por teléfono
  let alumnoIdPorNombre = null;
  if (datos.nombre_remitente) {
    const norm = s => (s||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^a-z\s]/g,'').trim();
    const objetivo = norm(datos.nombre_remitente);
    if (objetivo.length >= 4) {
      const candidatos = db.prepare("SELECT id, nombre, apellido FROM alumnos WHERE estado='Activo'").all();
      const match = candidatos.find(a => {
        const completo = norm(`${a.nombre} ${a.apellido}`);
        const inverso  = norm(`${a.apellido} ${a.nombre}`);
        return completo === objetivo || inverso === objetivo || objetivo.includes(completo) || completo.includes(objetivo);
      });
      if (match) alumnoIdPorNombre = match.id;
    }
  }
  db.prepare(`UPDATE pagos_pendientes_wa SET
    monto_sugerido=?, fecha_sugerida=?, nombre_detectado=?, banco_detectado=?, referencia_detectada=?,
    ia_estado=?, estado_transferencia_ia=?, alumno_id=COALESCE(alumno_id,?)
    WHERE id=?`)
    // Lo que la IA lee de la imagen es texto de afuera (alguien puede escribir código en la foto): se neutraliza antes de guardarlo
    .run(datos.monto||null, datos.fecha ? neutralizarHTML(datos.fecha, 40) : null, datos.nombre_remitente ? neutralizarHTML(datos.nombre_remitente, 120) : null,
      datos.banco ? neutralizarHTML(datos.banco, 80) : null, datos.referencia ? neutralizarHTML(datos.referencia, 80) : null,
      datos.es_comprobante===false?'no_es_comprobante':'ok', datos.estado_transferencia ? neutralizarHTML(datos.estado_transferencia, 60) : null, alumnoIdPorNombre, ppid);
}

// ── WHATSAPP: clave secreta del webhook ──────────────────────────────────────────────────────────────────────────
// Evolution avisa de cada mensaje que llega haciendo POST a /webhook/whatsapp?k=<clave>. Antes cualquiera en internet podía
// mandar mensajes o comprobantes falsos a esa dirección (y gastar la IA que lee comprobantes). Ahora hace falta la clave.
// - La clave se genera sola la primera vez y queda guardada en la base (se puede fijar con la variable WA_WEBHOOK_KEY).
// - Al arrancar, el sistema le registra a Evolution la URL con la clave y VERIFICA que Evolution la tiene guardada.
// - Recién entonces ('wa_webhook_exigir'='1') rechaza lo que llega sin clave. Antes de eso solo avisa en el log, para no cortar mensajes.
function waWebhookClave() {
  if (process.env.WA_WEBHOOK_KEY) return String(process.env.WA_WEBHOOK_KEY);
  try {
    let k = db.prepare("SELECT valor FROM configuracion WHERE clave='wa_webhook_clave'").get()?.valor;
    if (!k) {
      db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor) VALUES ('wa_webhook_clave',?)").run(require('crypto').randomBytes(24).toString('hex'));
      k = db.prepare("SELECT valor FROM configuracion WHERE clave='wa_webhook_clave'").get()?.valor;
    }
    return k || null;
  } catch(e) { console.warn('[WEBHOOK WA] clave:', e.message); return null; }
}
function waWebhookExigida() {
  try { return db.prepare("SELECT valor FROM configuracion WHERE clave='wa_webhook_exigir'").get()?.valor === '1'; } catch(e) { return false; }
}
function waWebhookUrl(appUrl) {
  const k = waWebhookClave();
  return `${String(appUrl).replace(/\/+$/,'')}/webhook/whatsapp` + (k ? `?k=${k}` : '');
}
function waClaveValida(req) {
  const k = waWebhookClave();
  const dada = req.query && req.query.k;
  if (!k || typeof dada !== 'string') return false;
  const a = Buffer.from(dada), b = Buffer.from(k);
  return a.length === b.length && require('crypto').timingSafeEqual(a, b);
}
// Le pregunta a Evolution qué URL tiene guardada; si ya trae la clave, activa el rechazo de lo que llegue sin ella.
async function waConfirmarClaveEnEvolution(EVO_URL, EVO_KEY, EVO_INST) {
  try {
    const k = waWebhookClave();
    if (!k) return false;
    const r = await fetch(`${EVO_URL.replace(/\/+$/,'')}/webhook/find/${EVO_INST}`, { headers: { apikey: EVO_KEY }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return false;
    const d = await r.json().catch(() => null);
    if (!d || !JSON.stringify(d).includes(`/webhook/whatsapp?k=${k}`)) return false;
    db.prepare("INSERT OR REPLACE INTO configuracion (clave,valor) VALUES ('wa_webhook_exigir','1')").run();
    return true;
  } catch(e) { console.warn('[WEBHOOK WA] confirmar clave:', e.message); return false; }
}
let _waSinClave = 0;
function verificarClaveWebhookWA(req, res, next) {
  if (waClaveValida(req)) return next();
  _waSinClave++;
  const exigida = waWebhookExigida();
  if (_waSinClave === 1 || _waSinClave % 100 === 0) console.warn(`[WEBHOOK WA] llegó sin clave válida (${_waSinClave} en total) desde ${req.ip} — ${exigida ? 'RECHAZADO' : 'aceptado: la clave todavía no está confirmada en Evolution'}`);
  if (!exigida) return next();
  return res.status(401).json({ error: 'No autorizado' });
}

function manejarWebhookWA(req, res) {
  res.json({ ok: true }); // responder rápido
  try {
    const body = req.body;
    if (!body) return;
    const eventos = Array.isArray(body) ? body : [body];
    for (const ev of eventos) {
      const event = (ev.event || ev.type || '').toLowerCase();

      // Evento de contactos: Evolution API envía @lid → JID real cuando conoce un contacto nuevo.
      // Cacheamos el mapeo para poder responder a contactos no guardados (números desconocidos).
      if (event.includes('contact')) {
        const cData = ev.data || ev;
        const contacts = Array.isArray(cData) ? cData : (Array.isArray(cData?.contacts) ? cData.contacts : [cData]);
        for (const c of contacts) {
          const jid = c.id || c.jid || c.remoteJid;
          const lid = c.lid || c.lidJid;
          if (jid && lid && String(lid).endsWith('@lid') && (String(jid).endsWith('@s.whatsapp.net') || String(jid).endsWith('@c.us'))) {
            const lidStr = String(lid);
            const jidStr = String(jid);
            _lidJidMap.set(lidStr, jidStr);
            // Actualizar registros que usaron el @lid como número temporal mientras no conocíamos el JID real.
            // Esto garantiza que interesados_bot.telefono tenga el número real para poder contactarlos.
            try {
              const realNum = _normTelPY(jidStr.replace(/@s\.whatsapp\.net$/, '').replace(/@c\.us$/, ''));
              db.prepare("UPDATE interesados_bot SET telefono=? WHERE telefono=?").run(realNum, lidStr);
              db.prepare("UPDATE wa_recibidos SET numero=? WHERE numero=?").run(realNum, lidStr);
              db.prepare("UPDATE wa_mensajes SET destinatario_telefono=? WHERE destinatario_telefono=?").run(realNum, lidStr);
            } catch(e) { console.error('[CONTACTS_UPSERT] actualizar BD:', e.message); }
          }
        }
        continue;
      }

      if (!event.includes('message')) continue;
      const data = ev.data || ev;
      // Soportar tanto data.key directo como data.messages[0]
      const msgObj = (data.key && data.message) ? data : data?.messages?.[0] || null;
      if (!msgObj) continue;
      const key = msgObj.key || {};
      if (key.fromMe) continue;
      let remoteJid = key.remoteJid || '';
      // Ignorar grupos, broadcast, newsletter, status
      if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid.includes('@broadcast') || remoteJid.includes('@newsletter')) continue;
      // Mensajes @lid: identidad de privacidad de WhatsApp (el ID no es un número de teléfono).
      // 1) Caché poblado por CONTACTS_UPSERT. 2) Campos alternativos del payload.
      if (remoteJid.endsWith('@lid')) {
        const isRealJid = s => s && (s.endsWith('@s.whatsapp.net') || s.endsWith('@c.us'));
        const lidOriginal = remoteJid;
        // Primero: caché de contactos (poblado por eventos CONTACTS_UPSERT)
        const cached = _lidJidMap.get(lidOriginal);
        if (cached) {
          remoteJid = cached;
        } else {
          // Segundo: buscar en campos del payload actual
          const candidates = [
            key.remoteJidAlt, msgObj.remoteJidAlt, data.remoteJidAlt,
            ev.sender, data.sender, msgObj.sender,
            key.participant, msgObj.key?.participant,
            data.participant, data.chatId,
          ];
          const real = candidates.find(isRealJid);
          if (real) {
            remoteJid = real;
            _lidJidMap.set(lidOriginal, real); // guardar en caché
          } else {
            console.warn('[WEBHOOK @lid] Sin JID alternativo. Campos:', JSON.stringify({
              lid: lidOriginal, sender: ev.sender||data.sender,
              participant: key.participant, dataParticipant: data.participant,
            }));
          }
        }
      }
      const numero = remoteJid.endsWith('@lid') ? remoteJid : remoteJid.replace(/@s\.whatsapp\.net$/, '').replace(/@c\.us$/, '');
      if (!numero) continue;
      const msg = msgObj.message || {};
      // Texto y nombre de quien escribe: vienen de afuera, se neutralizan antes de guardarlos (ver neutralizarHTML)
      const texto = neutralizarHTML(msg.conversation || msg.extendedTextMessage?.text || msg.imageMessage?.caption || '');
      const nombre = neutralizarHTML(msgObj.pushName || data.pushName || '', 80);

      // Imagen recibida (posible comprobante de transferencia) → guardar como pago pendiente
      if (msg.imageMessage) {
        let imgB64 = msgObj.base64 || msg.base64 || data.base64 || null;
        // La imagen y su tipo vienen de afuera: solo se aceptan base64 válido y un tipo con forma image/xxx (van dentro de un atributo del panel)
        if (imgB64 && !/^[A-Za-z0-9+\/=\s]+$/.test(String(imgB64))) imgB64 = null;
        if (imgB64) {
          try {
            const numSin0 = numero.replace(/\D/g,'').replace(/^595/,'');
            const alumno = db.prepare(`
              SELECT id FROM alumnos WHERE (telefono LIKE ? OR telefono LIKE ?) AND estado='Activo' LIMIT 1
            `).get('%'+numSin0, '%0'+numSin0);
            const ppid = 'ppw_'+Date.now()+'_'+Math.random().toString(36).slice(2,5);
            const mimeRaw = String(msg.imageMessage.mimetype || '');
            const mime = /^image\/[A-Za-z0-9.+-]{1,20}$/.test(mimeRaw) ? mimeRaw : 'image/jpeg';
            db.prepare(`INSERT INTO pagos_pendientes_wa (id,numero,nombre_contacto,alumno_id,imagen_data,imagen_mime,mensaje_texto)
              VALUES (?,?,?,?,?,?,?)`)
              .run(ppid, numero, nombre, alumno?.id||null, imgB64, mime, texto.trim()||null);
            if (WA_ACUSE_COMPROBANTE_ACTIVO) enviarWA(numero, 'Recibimos su comprobante de transferencia. ✅ Será revisado por el Instituto y le confirmaremos en breve. ¡Gracias!')
              .catch(e=>console.error('[WEBHOOK WA] ack comprobante:', e.message));
            // Análisis automático con IA (no bloquea la respuesta del webhook)
            analizarComprobanteWA(ppid, imgB64, mime).catch(e=>console.error('[WEBHOOK WA] análisis IA:', e.message));
          } catch(e) { console.error('[WEBHOOK WA] guardar comprobante:', e.message); }
        }
      }

      if (!texto.trim()) continue;
      // Guardar en wa_recibidos
      try {
        const wrid = 'war_'+Date.now()+'_'+Math.random().toString(36).slice(2,5);
        db.prepare('INSERT INTO wa_recibidos (id,numero,nombre_contacto,mensaje,fecha,leido) VALUES (?,?,?,?,?,0)')
          .run(wrid, numero, nombre, texto.trim(), nowStr());
      } catch(e) {}
      // Procesar bot (async, no esperar)
      if (WA_BOT_ACTIVO) procesarMensajeBot(numero, texto.trim()).catch(e=>console.error('[BOT]', e.message));
    }
  } catch(e) { console.error('[WEBHOOK WA]', e.message); }
}
app.post('/api/whatsapp/webhook', verificarClaveWebhookWA, manejarWebhookWA);
app.post('/webhook/whatsapp', verificarClaveWebhookWA, manejarWebhookWA);

// ── WHATSAPP: mensajes recibidos ──────────────────────────────────────────────
app.get('/api/whatsapp/recibidos', auth(ADM), (req, res) => {
  const { fecha } = req.query; // filtro por fecha YYYY-MM-DD (compara con prefijo UTC)
  let rows, noLeidos;
  if (fecha) {
    // Buscar en formato UTC (nowStr) y formato localtime (datetime('now','localtime'))
    rows = db.prepare(`SELECT * FROM wa_recibidos WHERE fecha LIKE ? OR fecha LIKE ? ORDER BY fecha DESC LIMIT 500`)
      .all(fecha+'%', (fecha+'T')+'%');
    noLeidos = db.prepare(`SELECT COUNT(*) as n FROM wa_recibidos WHERE leido=0 AND (fecha LIKE ? OR fecha LIKE ?)`).get(fecha+'%',(fecha+'T')+'%').n;
  } else {
    rows = db.prepare('SELECT * FROM wa_recibidos ORDER BY fecha DESC LIMIT 200').all();
    noLeidos = db.prepare('SELECT COUNT(*) as n FROM wa_recibidos WHERE leido=0').get().n;
  }
  // Enriquecer con info de si recibieron respuesta del bot en el mismo día
  const numerosRespondidos = new Set(
    db.prepare(`SELECT DISTINCT destinatario_telefono FROM wa_mensajes WHERE estado='enviado'${fecha?` AND fecha LIKE '${fecha}%'`:''}`).all()
      .map(r => (r.destinatario_telefono||'').replace(/^595/,''))
  );
  const mensajes = rows.map(m => ({
    ...m,
    respondido: numerosRespondidos.has((m.numero||'').replace(/^595/,''))
  }));
  res.json({ mensajes, no_leidos: noLeidos });
});
app.put('/api/whatsapp/recibidos/leer-todos', auth(ADM), (req, res) => {
  db.prepare('UPDATE wa_recibidos SET leido=1').run();
  res.json({ ok: true });
});

app.get('/api/whatsapp/conversaciones', auth(ADM), (req, res) => {
  const { numero: numFiltro, desde, hasta, limite = 60 } = req.query;
  const lim = Math.min(parseInt(limite) || 60, 500);

  let envWhere = `tipo='individual' AND destinatario_telefono IS NOT NULL`;
  let recWhere = `1=1`;
  const params = [];
  const params2 = [];

  if (numFiltro) {
    envWhere += ` AND destinatario_telefono LIKE ?`;
    recWhere += ` AND numero LIKE ?`;
    params.push('%' + numFiltro + '%');
    params2.push('%' + numFiltro + '%');
  }
  if (desde) {
    envWhere += ` AND fecha >= ?`;
    recWhere += ` AND fecha >= ?`;
    params.push(desde);
    params2.push(desde);
  }
  if (hasta) {
    envWhere += ` AND fecha <= ?`;
    recWhere += ` AND fecha <= ?`;
    params.push(hasta + ' 23:59:59');
    params2.push(hasta + ' 23:59:59');
  }

  const enviados = db.prepare(`
    SELECT 'enviado' as direccion, destinatario_telefono as numero,
           destinatario_nombre as nombre_contacto, mensaje, fecha, estado
    FROM wa_mensajes WHERE ${envWhere}
    ORDER BY fecha DESC LIMIT 2000
  `).all(...params);
  const recibidos = db.prepare(`
    SELECT 'recibido' as direccion, numero, nombre_contacto, mensaje, fecha, '' as estado
    FROM wa_recibidos WHERE ${recWhere}
    ORDER BY fecha DESC LIMIT 2000
  `).all(...params2);

  const todos = [...enviados, ...recibidos].sort((a,b)=> a.fecha < b.fecha ? -1 : 1);
  const grupos = {};
  for (const m of todos) {
    let key = (m.numero||'').trim();
    key = key.replace(/@s\.whatsapp\.net$/, '').replace(/@c\.us$/, '');
    if (key.endsWith('@lid') && _lidJidMap.has(key)) {
      const jid = _lidJidMap.get(key);
      key = jid.replace(/@s\.whatsapp\.net$/, '').replace(/@c\.us$/, '');
    }
    if (!key) continue;
    if (!grupos[key]) grupos[key] = { numero: key, nombre: m.nombre_contacto||null, mensajes: [], total: 0 };
    if (!grupos[key].nombre && m.nombre_contacto) grupos[key].nombre = m.nombre_contacto;
    grupos[key].total++;
    grupos[key].mensajes.push(m);
  }
  // Retornar solo últimos `lim` mensajes por conversación, pero informar el total real
  const lista = Object.values(grupos)
    .map(g => ({
      numero: g.numero,
      nombre: g.nombre,
      total: g.total,
      mensajes: g.mensajes.slice(-lim),
      ultimo: g.mensajes[g.mensajes.length-1]?.fecha||''
    }))
    .sort((a,b)=> a.ultimo < b.ultimo ? 1 : -1);
  res.json(lista);
});

// ── WHATSAPP CHAT: todos los mensajes de un número específico ─────────────────
app.get('/api/whatsapp/conversaciones/:numero/mensajes', auth(ADM), (req, res) => {
  const num = decodeURIComponent(req.params.numero);
  const numVariantes = [num, num + '@s.whatsapp.net', num + '@c.us'];
  const placeholders = numVariantes.map(() => '?').join(',');
  const enviados = db.prepare(`
    SELECT 'enviado' as direccion, destinatario_telefono as numero,
           destinatario_nombre as nombre_contacto, mensaje, fecha, estado
    FROM wa_mensajes
    WHERE tipo='individual' AND destinatario_telefono IN (${placeholders})
    ORDER BY fecha ASC
  `).all(...numVariantes);
  const recibidos = db.prepare(`
    SELECT 'recibido' as direccion, numero, nombre_contacto, mensaje, fecha, '' as estado
    FROM wa_recibidos
    WHERE numero IN (${placeholders})
    ORDER BY fecha ASC
  `).all(...numVariantes);
  const mensajes = [...enviados, ...recibidos].sort((a,b)=> a.fecha < b.fecha ? -1 : 1);
  res.json({ mensajes, total: mensajes.length });
});

// ── WHATSAPP CHAT: helper enriquecer número ───────────────────────────────────
function wacEnriquecerNumero(rawNum) {
  const numSin0 = rawNum.replace(/^595/,'').replace(/^0/,'');
  const alumno = db.prepare(`
    SELECT a.nombre, a.apellido, c.nombre as carrera_nombre
    FROM alumnos a LEFT JOIN carreras c ON a.carrera_id=c.id
    WHERE (a.telefono LIKE ? OR a.telefono LIKE ? OR a.telefono LIKE ?)
      AND a.estado='Activo' LIMIT 1
  `).get('%'+numSin0, '%0'+numSin0, rawNum);
  const pendientes = db.prepare("SELECT COUNT(*) as n FROM wa_consultas WHERE numero LIKE ? AND estado='pendiente'").get('%'+numSin0)?.n || 0;
  return { alumno: alumno||null, consultas_pendientes: pendientes };
}

// ── WHATSAPP CHAT: lista de conversaciones ────────────────────────────────────
app.get('/api/whatsapp/chats', auth(ADM), async (req, res) => {
  const EVO_URL = process.env.EVOLUTION_URL;
  const EVO_KEY = process.env.EVOLUTION_KEY;
  const EVO_INST = process.env.EVOLUTION_INSTANCE;

  let chats = [];

  // 1) Intentar obtener chats desde Evolution API
  if (EVO_URL && EVO_KEY && EVO_INST) {
    try {
      const r = await fetch(`${EVO_URL.replace(/\/+$/,'')}/chat/findChats/${EVO_INST}`, {
        headers: { apikey: EVO_KEY }, signal: AbortSignal.timeout(6000)
      });
      let raw = await r.json();
      let evoChats = Array.isArray(raw) ? raw : (raw?.chats || raw?.data || []);
      evoChats = evoChats.filter(c => {
        const id = (c.id || c.remoteJid || '');
        return id.includes('@s.whatsapp.net') && !id.includes('-');
      });
      chats = evoChats.map(c => {
        const rawNum = (c.id || c.remoteJid || '').split('@')[0];
        const extra  = wacEnriquecerNumero(rawNum);
        const lastTs = c.updatedAt || c.lastMsgTimestamp || c.lastMessageTimestamp || 0;
        const lastMsg = c.lastMessage?.message?.conversation
                     || c.lastMessage?.message?.extendedTextMessage?.text || '';
        return { numero: rawNum, nombre: c.name||c.pushName||null, lastMsg, _ts: lastTs, ...extra };
      });
    } catch(e) { /* fallback a DB */ }
  }

  // 2) Fallback: construir lista desde wa_recibidos + wa_mensajes enviados
  if (chats.length === 0) {
    const recibidos = db.prepare(`
      SELECT numero, nombre_contacto as nombre, mensaje as lastMsg,
             MAX(fecha) as ultima_fecha
      FROM wa_recibidos GROUP BY numero ORDER BY ultima_fecha DESC LIMIT 100
    `).all();
    const enviados = db.prepare(`
      SELECT destinatario_telefono as numero, NULL as nombre, mensaje as lastMsg,
             MAX(fecha) as ultima_fecha
      FROM wa_mensajes WHERE destinatario_telefono IS NOT NULL
      GROUP BY destinatario_telefono ORDER BY ultima_fecha DESC LIMIT 100
    `).all();
    // Merge: números únicos ordenados por última actividad
    const map = new Map();
    [...recibidos, ...enviados].forEach(r => {
      const existing = map.get(r.numero);
      if (!existing || r.ultima_fecha > existing.ultima_fecha) map.set(r.numero, r);
    });
    chats = [...map.values()].sort((a,b) => b.ultima_fecha > a.ultima_fecha ? 1 : -1).map(r => {
      const extra = wacEnriquecerNumero(r.numero);
      return { numero: r.numero, nombre: r.nombre||null, lastMsg: r.lastMsg||'', _ts: r.ultima_fecha, ...extra };
    });
  }

  // 3) Enriquecer con conteo de mensajes no leídos por número
  try {
    const noLeidos = db.prepare(`
      SELECT numero, COUNT(*) as n FROM wa_recibidos WHERE leido=0 GROUP BY numero
    `).all();
    const unreadMap = {};
    noLeidos.forEach(r => { unreadMap[r.numero] = r.n; });
    // También intentar con número sin 595 (por si hay variación en cómo se guardó)
    chats = chats.map(c => {
      const numSin = String(c.numero||'').replace(/^595/,'');
      const unread = (unreadMap[c.numero] || 0) + (unreadMap['0'+numSin] || 0) + (unreadMap[numSin] || 0);
      return { ...c, unread: unread > 0 ? unread : 0 };
    });
  } catch(e) { /* no afecta el resto */ }

  res.json(chats);
});

// ── WHATSAPP CHAT: marcar conversación como leída ─────────────────────────────
app.post('/api/whatsapp/chats/:numero/marcar-leido', auth(ADM), (req, res) => {
  const numero = req.params.numero;
  // El número puede estar guardado con o sin 595, con o sin 0 inicial
  const numSin = String(numero).replace(/^595/,'');
  const variantes = [numero, numSin, '0'+numSin, '595'+numSin].filter(Boolean);
  try {
    const placeholders = variantes.map(()=>'?').join(',');
    const r = db.prepare(`UPDATE wa_recibidos SET leido=1 WHERE numero IN (${placeholders}) AND leido=0`).run(...variantes);
    res.json({ ok: true, actualizados: r.changes });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── WHATSAPP CHAT: mensajes de una conversación ───────────────────────────────
app.get('/api/whatsapp/chats/:numero/mensajes', auth(ADM), async (req, res) => {
  const EVO_URL = process.env.EVOLUTION_URL;
  const EVO_KEY = process.env.EVOLUTION_KEY;
  const EVO_INST = process.env.EVOLUTION_INSTANCE;
  const numero   = req.params.numero;
  const numSin0  = numero.replace(/^595/,'').replace(/^0/,'');

  let msgs = [];

  // 1) Intentar Evolution API
  if (EVO_URL && EVO_KEY && EVO_INST) {
    try {
      const jid = `${numero}@s.whatsapp.net`;
      const r = await fetch(`${EVO_URL.replace(/\/+$/,'')}/chat/findMessages/${EVO_INST}`, {
        method: 'POST',
        headers: { apikey: EVO_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ where: { key: { remoteJid: jid } }, limit: 60 }),
        signal: AbortSignal.timeout(6000)
      });
      const data = await r.json();
      let raw = [];
      if (Array.isArray(data))                        raw = data;
      else if (Array.isArray(data?.messages))          raw = data.messages;
      else if (Array.isArray(data?.messages?.records)) raw = data.messages.records;
      else if (Array.isArray(data?.records))           raw = data.records;
      // Filtrar estrictamente por remoteJid del número pedido (la API a veces devuelve todo)
      msgs = raw.filter(m => {
        const rjid = m?.key?.remoteJid || '';
        return rjid === jid || rjid.startsWith(numero+'@');
      });
    } catch(e) { /* fallback */ }
  }

  // 2) Fallback: construir mensajes desde wa_recibidos + wa_mensajes
  if (msgs.length === 0) {
    // Buscar coincidencia exacta primero; si no, por sufijo del número sin 0
    const recibidos = db.prepare(`
      SELECT id, numero, mensaje, fecha, 0 as fromMe, nombre_contacto as pushName
      FROM wa_recibidos
      WHERE numero = ? OR numero = ? OR numero = ?
      ORDER BY fecha ASC LIMIT 60
    `).all(numero, '0'+numSin0, numSin0);
    const enviados = db.prepare(`
      SELECT id, destinatario_telefono as numero, mensaje, fecha, 1 as fromMe, NULL as pushName
      FROM wa_mensajes
      WHERE destinatario_telefono = ? OR destinatario_telefono = ? OR destinatario_telefono = ?
      ORDER BY fecha ASC LIMIT 60
    `).all(numero, '0'+numSin0, numSin0);
    // Combinar y ordenar cronológicamente
    msgs = [...recibidos, ...enviados]
      .sort((a,b) => a.fecha > b.fecha ? 1 : -1)
      .map(m => ({
        key: { fromMe: !!m.fromMe, remoteJid: numero+'@s.whatsapp.net' },
        message: { conversation: m.mensaje },
        messageTimestamp: Math.floor(new Date(m.fecha).getTime()/1000),
        pushName: m.pushName
      }));
  } else {
    msgs.sort((a,b) => ((a.messageTimestamp||0) - (b.messageTimestamp||0)));
  }

  // Datos del alumno y consultas
  const alumno = db.prepare(`
    SELECT a.nombre, a.apellido, a.ci, c.nombre as carrera_nombre, a.telefono
    FROM alumnos a LEFT JOIN carreras c ON a.carrera_id=c.id
    WHERE (a.telefono LIKE ? OR a.telefono LIKE ?) AND a.estado='Activo' LIMIT 1
  `).get('%'+numSin0, '%0'+numSin0);
  const consultas = db.prepare("SELECT * FROM wa_consultas WHERE numero LIKE ? ORDER BY fecha DESC LIMIT 10").all('%'+numSin0);

  res.json({ mensajes: msgs, alumno, consultas });
});

// ── WHATSAPP CHAT: enviar mensaje desde el chat interno ───────────────────────
app.post('/api/whatsapp/chats/:numero/enviar', auth(ADM), async (req, res) => {
  const { mensaje } = req.body;
  if (!mensaje?.trim()) return res.status(400).json({ error: 'Mensaje vacío' });
  try {
    const result = await sendWhatsApp(req.params.numero, mensaje.trim(), { motivo: 'respuesta_manual_chat', por: req.user.id });
    if (!result.ok) return res.status(500).json({ error: result.error || 'Error al enviar' });
    // Guardar en historial local
    try {
      db.prepare(`INSERT INTO wa_mensajes (id,tipo,destinatario_telefono,mensaje,estado,fecha)
        VALUES (?,?,?,?,?,?)`)
        .run('wam_'+Date.now(),'manual',req.params.numero,mensaje.trim(),'enviado',nowStr());
    } catch {}
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── CRON: mensajes programados (corre cada minuto) ────────────────────────────
cron.schedule('* * * * *', async () => {
  if (WA_AUTO_PAUSADO) return; // ⏸ PAUSADO
  if (!enHoraPermitida()) return; // prohibido sábado, domingo y fuera de 07:00–22:00
  try {
    const ahora = new Date().toISOString().replace('T',' ').slice(0,16);
    const pendientes = db.prepare("SELECT * FROM wa_programados WHERE estado='pendiente' AND substr(fecha_envio,1,16)<=?").all(ahora);
    for (const prog of pendientes) {
      if (prog.destinatario_tipo === 'masivo') {
        const docentes = db.prepare(`SELECT d.id,d.telefono,u.nombre,u.apellido FROM docentes d
          JOIN usuarios u ON d.usuario_id=u.id WHERE u.activo=1
          AND d.telefono IS NOT NULL AND d.telefono!=''`).all();
        let env=0;
        for (const doc of docentes) {
          const {ok} = await sendWhatsApp(doc.telefono, prog.mensaje);
          if (ok) {
            env++;
            db.prepare(`INSERT INTO wa_mensajes (id,tipo,destinatario_tipo,destinatario_id,destinatario_nombre,destinatario_telefono,mensaje,estado,enviado_por)
              VALUES (?,?,?,?,?,?,?,?,?)`)
              .run('wam_'+Date.now()+'_'+Math.random().toString(36).slice(2,5),'programado','docente',doc.id,`${doc.apellido}, ${doc.nombre}`,doc.telefono,prog.mensaje,'enviado',prog.creado_por);
          }
          await new Promise(r => setTimeout(r, 4000 + Math.random() * 3000));
        }
        db.prepare("UPDATE wa_programados SET estado='enviado' WHERE id=?").run(prog.id);
        console.log(`[Programado WA] masivo ${prog.id}: ${env}/${docentes.length} enviados`);
      } else {
        const {ok} = await sendWhatsApp(prog.destinatario_telefono, prog.mensaje, { motivo: 'mensaje_programado' });
        db.prepare("UPDATE wa_programados SET estado=? WHERE id=?").run(ok?'enviado':'cancelado', prog.id);
        if (ok) {
          db.prepare(`INSERT INTO wa_mensajes (id,tipo,destinatario_tipo,destinatario_id,destinatario_nombre,destinatario_telefono,mensaje,estado,enviado_por)
            VALUES (?,?,?,?,?,?,?,?,?)`)
            .run('wam_'+Date.now()+'_'+Math.random().toString(36).slice(2,5),'programado',prog.destinatario_tipo||'custom',prog.destinatario_id||null,prog.destinatario_nombre||null,prog.destinatario_telefono,prog.mensaje,'enviado',prog.creado_por);
        }
      }
    }
  } catch(e) { console.error('[Cron WA programados]', e.message); }
});

// ── CRON: COMPROMISOS DE PAGO ─────────────────────────────────────────────────
// Diariamente a las 7:00 AM: vence compromisos expirados y envía recordatorios WA
cron.schedule('0 7 * * *', async () => {
  try {
    const hoy = new Date().toISOString().slice(0, 10);
    // Vencer compromisos expirados
    db.prepare("UPDATE compromisos_pago SET estado='vencido' WHERE estado='pendiente' AND fecha_limite<?").run(hoy);
    // Recordatorios 3 días antes
    const en3dias = new Date(); en3dias.setDate(en3dias.getDate() + 3);
    const fecha3 = en3dias.toISOString().slice(0, 10);
    // Recordatorios 1 día antes
    const en1dia = new Date(); en1dia.setDate(en1dia.getDate() + 1);
    const fecha1 = en1dia.toISOString().slice(0, 10);
    const pendientes = db.prepare(`
      SELECT cp.*, a.nombre, a.apellido, a.telefono
      FROM compromisos_pago cp JOIN alumnos a ON cp.alumno_id=a.id
      WHERE cp.estado='pendiente' AND (cp.fecha_limite=? OR cp.fecha_limite=?)
    `).all(fecha3, fecha1);
    for (const comp of pendientes) {
      if (!comp.telefono) continue;
      const diasRestantes = comp.fecha_limite === fecha3 ? 3 : 1;
      const msg = `Estimado/a *${comp.apellido}, ${comp.nombre}*:\n\nLe recordamos que tiene un *compromiso de pago* pendiente con el Instituto por *Gs. ${Number(comp.monto_total).toLocaleString()}*.\n\nFecha límite: *${comp.fecha_limite}* (${diasRestantes === 1 ? 'mañana' : 'en 3 días'}).\n\nPor favor acérquese a secretaría para regularizar su situación. Si ya realizó el pago, puede ignorar este mensaje.`;
      if (WA_RECORDATORIO_COMPROMISOS_ACTIVO) await sendWhatsApp(comp.telefono, msg, { motivo: 'recordatorio_compromiso_pago' }).catch(() => {});
    }
    console.log(`[Cron Compromisos] Procesados ${pendientes.length} recordatorios`);
  } catch(e) { console.error('[Cron Compromisos]', e.message); }
});

// ── BOLETÍN DE CALIFICACIONES ─────────────────────────────────────────────────
app.get('/api/alumnos/:id/boletin', auth(['director']), (req, res) => {
  // ?periodo_id=<id> → notas de ESE semestre; ?periodo_id=todos → todos los semestres; sin parámetro → período activo
  // (como siempre: lo usan el boletín impreso y las constancias). El Registro de notas manda el semestre que eligió el director.
  const pq = String(req.query.periodo_id || '');
  const todosPer = pq === 'todos';
  const pidSel = /^\d+$/.test(pq) ? Number(pq) : null;
  const al = db.prepare(`
    SELECT a.*, COALESCE(a.nombre,u.nombre) as disp_nombre, COALESCE(a.apellido,u.apellido) as disp_apellido,
      COALESCE(a.ci,u.ci) as disp_ci, c.nombre as carrera_nombre,
      cu.anio as curso_anio, cu.division as curso_division, p.nombre as periodo_nombre
    FROM alumnos a LEFT JOIN usuarios u ON a.usuario_id=u.id
    LEFT JOIN carreras c ON a.carrera_id=c.id
    LEFT JOIN cursos cu ON a.curso_id=cu.id
    LEFT JOIN periodos p ON ${pidSel ? 'p.id=?' : 'p.activo=1'}
    WHERE a.id=?`).get(...(pidSel ? [pidSel] : []), req.params.id);
  if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
  const notas = db.prepare(`
    SELECT n.*, m.nombre as materia_nombre, m.codigo as materia_codigo, p.nombre as periodo_nombre, p.semestre as periodo_semestre,
      COALESCE(ud.nombre,'') as doc_nombre, COALESCE(ud.apellido,'') as doc_apellido
    FROM notas n
    JOIN asignaciones asig ON n.asignacion_id=asig.id
    JOIN materias m ON asig.materia_id=m.id
    JOIN periodos p ON asig.periodo_id=p.id
    LEFT JOIN docentes d ON asig.docente_id=d.id
    LEFT JOIN usuarios ud ON d.usuario_id=ud.id
    WHERE n.alumno_id=? AND ${todosPer ? '1=1' : (pidSel ? 'p.id=?' : 'p.activo=1')}
    ORDER BY p.anio, p.semestre, m.nombre`).all(req.params.id, ...((pidSel && !todosPer) ? [pidSel] : []));
  const inst = db.prepare('SELECT * FROM institucion WHERE id=1').get() || {};
  res.json({ alumno: al, notas, institucion: inst });
});

// Cargar puntos de dirección en TODAS las materias del alumno de una sola vez
// (desde el buscador de "Registro de notas"). Misma regla de siempre: suma sobre
// el valor existente, nunca lo pisa, y respeta el tope de 10 puntos por materia.
app.post('/api/alumnos/:id/director-pts-bulk', auth(['director']), (req, res) => {
  try {
    const puntos = Number(req.body.puntos);
    if (!Number.isFinite(puntos) || puntos === 0) return res.status(400).json({ error: 'Puntos inválido' });
    const al = db.prepare('SELECT id, curso_id, carrera_id FROM alumnos WHERE id=?').get(req.params.id);
    if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });

    // Semestre al que van los puntos: el que manda la pantalla (periodo_id) o, si no viene, el período activo como antes.
    const pidB = Number(req.body.periodo_id) || null;
    const asigs = db.prepare(`
      SELECT a.id FROM asignaciones a
      JOIN periodos p ON a.periodo_id=p.id
      WHERE ${pidB ? 'p.id=?' : 'p.activo=1'} AND (
        a.curso_id=?
        OR (? IS NOT NULL AND ? IS NULL AND a.curso_id IN (SELECT id FROM cursos WHERE carrera_id=?))
      )`).all(...(pidB ? [pidB] : []), al.curso_id, al.carrera_id, al.curso_id, al.carrera_id);

    const { calcularPuntaje } = require('./db');
    let actualizadas = 0;
    const tx = db.transaction(() => {
      for (const { id: asigId } of asigs) {
        db.prepare('INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)')
          .run('n_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5), al.id, asigId, 'Pendiente');
        const fila = db.prepare('SELECT tp1,tp2,tp3,tp4,tp5,parcial,parcial_recuperatorio,final_ord,final_recuperatorio,complementario,extraordinario,director_pts FROM notas WHERE alumno_id=? AND asignacion_id=?').get(al.id, asigId);
        const antes = fila.director_pts;
        const nuevo = Math.max(0, Math.min(10, (antes || 0) + puntos));
        if (nuevo === antes) continue; // ya está en el tope o no cambia -- no tocar
        db.prepare('UPDATE notas SET director_pts=? WHERE alumno_id=? AND asignacion_id=?').run(nuevo, al.id, asigId);
        const calc = calcularPuntaje(fila.tp1, fila.tp2, fila.tp3, fila.tp4, fila.tp5, fila.parcial, fila.parcial_recuperatorio, fila.final_ord, fila.final_recuperatorio, fila.complementario, fila.extraordinario, nuevo);
        db.prepare('UPDATE notas SET tp_total=?,puntaje_total=?,nota_final=?,estado=?,parcial_efectivo=?,final_efectivo=? WHERE alumno_id=? AND asignacion_id=?')
          .run(calc.tp_total, calc.puntaje, calc.nota, calc.estado, calc.parcial_ef, calc.final_ef, al.id, asigId);
        audit(req.user.id, 'UPDATE_NOTA', 'notas', `${al.id}_${asigId}`, { antes: { director_pts: antes }, campos: { director_pts: nuevo }, origen: 'director_pts_bulk' });
        actualizadas++;
      }
    });
    tx();
    res.json({ ok: true, materias_actualizadas: actualizadas, materias_totales: asigs.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Verificar si existe pago de constancia
app.get('/api/constancias/pago/:alumno_id', auth(ADM), (req, res) => {
  const pago = db.prepare("SELECT id FROM pagos WHERE alumno_id=? AND concepto='Constancia de estudios' AND estado='Pagado' ORDER BY fecha_pago DESC LIMIT 1").get(req.params.alumno_id);
  const arancel = db.prepare("SELECT monto FROM aranceles WHERE concepto LIKE '%constancia%' AND activo=1 LIMIT 1").get();
  res.json({ pagado: !!pago, pago_id: pago?.id||null, arancel: arancel?.monto||30000 });
});

// ── CONSTANCIA DE ESTUDIOS ────────────────────────────────────────────────────
app.get('/api/alumnos/:id/constancia', auth(['director']), (req, res) => {
  const al = db.prepare(`
    SELECT a.*, COALESCE(a.nombre,u.nombre) as disp_nombre, COALESCE(a.apellido,u.apellido) as disp_apellido,
      COALESCE(a.ci,u.ci) as disp_ci, c.nombre as carrera_nombre,
      cu.anio as curso_anio, p.nombre as periodo_nombre, p.anio as periodo_anio
    FROM alumnos a LEFT JOIN usuarios u ON a.usuario_id=u.id
    LEFT JOIN carreras c ON a.carrera_id=c.id
    LEFT JOIN cursos cu ON a.curso_id=cu.id
    LEFT JOIN periodos p ON p.activo=1
    WHERE a.id=?`).get(req.params.id);
  if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
  const inst = db.prepare('SELECT * FROM institucion WHERE id=1').get() || {};
  // Registrar emisión
  const cid = 'const_'+Date.now();
  const fechaHoy = nowDate();
  db.prepare('INSERT INTO constancias (id,alumno_id,tipo,fecha,emitido_por) VALUES (?,?,?,?,?)').run(cid, req.params.id, 'estudios', fechaHoy, req.user.id);
  const numeroConst = db.prepare('SELECT numero FROM constancias WHERE id=?').get(cid)?.numero || null; // N° correlativo asignado por la base (CE-2026-0001)
  audit(req.user.id,'CONSTANCIA','constancias',cid,{alumno_id:req.params.id, numero:numeroConst});
  res.json({ alumno: al, institucion: inst, constancia_id: cid, numero: numeroConst, fecha: fechaHoy });
});

// ── HELPERS DE CUOTAS ────────────────────────────────────────────────────────
function cuotaBaseAlumno(al, cuotaNum) {
  const anio = Number(al.curso_anio) || 1;
  if (anio === 1) return 300000;
  if (anio >= 3) return 400000;
  // 2do año: excepción Cosmiatría — cuotas 1-5 (Marzo-Julio) = 300k, 6-10 (Agosto-Dic) = 400k
  const esCosmiatria = /cosmiatr/i.test(al.carrera_nombre || '');
  if (esCosmiatria) return cuotaNum <= 5 ? 300000 : 400000;
  return 400000;
}

// Estado de las 10 cuotas del alumno (pagadas, pendientes, deuda)
function calcCuotasEstado(al) {
  const pagos = db.prepare("SELECT concepto,monto,mora_monto,mora_exonerada,fecha_pago FROM pagos WHERE alumno_id=? AND estado='Pagado' ORDER BY fecha_pago ASC").all(al.id);
  const cuotas = [];
  for (let n = 1; n <= 10; n++) {
    const base = cuotaBaseAlumno(al, n);
    const concepto = `Cuota ${n}`;
    const mes = n + 2; // Cuota 1 = Marzo (mes 3), etc.
    const pagoCuota = pagos.filter(p => p.concepto === concepto);
    const totalPagado = pagoCuota.reduce((s, p) => s + Number(p.monto || 0), 0);
    const mora = pagoCuota.reduce((s, p) => s + Number(p.mora_monto || 0), 0);
    // Mora perdonada al cobrar («Mora exonerada» en la pantalla de pago): no se le exige
    const moraPerdonada = pagoCuota.some(p => p.mora_exonerada) ? mora : 0;
    const esperado = base + mora - moraPerdonada;
    const diferencia = Math.max(0, esperado - totalPagado);
    const diferenciaConMora = Math.max(0, base + mora - totalPagado);
    const pagada = totalPagado >= base;
    cuotas.push({ n, concepto, mes, base, mora, moraPerdonada, esperado, totalPagado, diferencia, diferenciaConMora, pagada, fecha: pagoCuota[0]?.fecha_pago || null });
  }
  return cuotas;
}

// ── DEUDA ACUMULADA POR CUOTAS INCOMPLETAS ────────────────────────────────────
app.get('/api/alumnos/:id/deuda', auth(), (req, res) => {
  try {
    const al = db.prepare(`SELECT a.*, c.nombre as carrera_nombre, cu.anio as curso_anio FROM alumnos a LEFT JOIN carreras c ON a.carrera_id=c.id LEFT JOIN cursos cu ON a.curso_id=cu.id WHERE a.id=?`).get(req.params.id);
    if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
    if (req.user.rol === 'alumno') {
      const alCheck = db.prepare('SELECT id FROM alumnos WHERE usuario_id=?').get(req.user.id);
      if (!alCheck || alCheck.id !== req.params.id) return res.status(403).json({ error: 'Sin acceso' });
    }
    const exoneraciones = db.prepare("SELECT * FROM deuda_exoneraciones WHERE alumno_id=? ORDER BY fecha DESC").all(req.params.id);
    const sumar = (lista, campo) => lista.reduce((s, x) => s + Number(x[campo] || 0), 0);
    const totalExonerado = sumar(exoneraciones, 'monto');
    // Lo exonerado se aplica a las cuotas con saldo, de la más antigua a la más nueva: así el alumno ve cuál quedó
    // cubierta. Una cuota con pendiente 0 cuenta como pagada.
    // Las exoneraciones anteriores a respetar la mora perdonada se cargaron viendo esa mora como deuda: la siguen
    // cubriendo (si no, quedarían como saldo a favor y taparían faltantes futuros).
    const desde = db.prepare("SELECT valor FROM configuracion WHERE clave='mora_perdonada_desde'").get()?.valor || '';
    let viejas = sumar(exoneraciones.filter(e => String(e.fecha) < desde), 'monto');
    const nuevas = totalExonerado - viejas;
    // Una fila por cuota con algún pago: si se pagó en dos partes, se suman (igual que en el resto del sistema).
    const detalle = calcCuotasEstado(al).filter(c => c.totalPagado > 0).map(c => {
      const contaba = String(c.fecha).slice(0, 10) <= desde.slice(0, 10) ? c.diferenciaConMora : c.diferencia;
      const exonerado = Math.min(viejas, contaba);
      viejas -= exonerado;
      return { n: c.n, concepto: c.concepto, base: c.base, esperado: c.esperado, pagado: c.totalPagado, fecha: c.fecha, exonerado, pendiente: Math.min(contaba - exonerado, c.diferencia) };
    });
    // Las nuevas (y lo que sobre de las anteriores) solo cubren lo que de verdad se debe
    let resto = viejas + nuevas;
    for (const d of detalle) {
      const cubre = Math.min(resto, d.pendiente);
      resto -= cubre;
      d.exonerado += cubre;
      d.pendiente -= cubre;
      d.diferencia = d.exonerado + d.pendiente;
      d.esperado = Math.max(d.esperado, d.pagado + d.diferencia);
    }
    const deudaBruta = sumar(detalle, 'diferencia');
    const deudaNeta = sumar(detalle, 'pendiente');
    res.json({ deudaBruta, totalExonerado, deudaNeta, detalle, exoneraciones });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/alumnos/:id/exonerar-deuda', auth(ADM), (req, res) => {
  try {
    const { monto, motivo } = req.body;
    const montoNum = Number(monto || 0);
    if (!montoNum || montoNum <= 0) return res.status(400).json({ error: 'Monto inválido' });
    const al = db.prepare('SELECT id, nombre, apellido FROM alumnos WHERE id=?').get(req.params.id);
    if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
    const id = 'de_' + Date.now();
    db.prepare('INSERT INTO deuda_exoneraciones (id,alumno_id,monto,motivo,director_id) VALUES (?,?,?,?,?)').run(id, req.params.id, montoNum, motivo || null, req.user.id);
    audit(req.user.id, 'EXONERACION_DEUDA', 'deuda_exoneraciones', id, { alumno_id: req.params.id, alumno: `${al.apellido}, ${al.nombre}`, monto: montoNum, motivo });
    res.json({ ok: true, id });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/alumnos/:id/exonerar-deuda/:exonId', auth(ADM), (req, res) => {
  try {
    const ex = db.prepare('SELECT * FROM deuda_exoneraciones WHERE id=? AND alumno_id=?').get(req.params.exonId, req.params.id);
    if (!ex) return res.status(404).json({ error: 'Exoneración no encontrada' });
    db.prepare('DELETE FROM deuda_exoneraciones WHERE id=?').run(req.params.exonId);
    audit(req.user.id, 'DELETE_EXONERACION_DEUDA', 'deuda_exoneraciones', req.params.exonId, { alumno_id: req.params.id, monto: ex.monto });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── ESTADO DE LAS 10 CUOTAS ────────────────────────────────────────────────────
app.get('/api/alumnos/:id/cuotas-estado', auth(), (req, res) => {
  try {
    const al = db.prepare(`SELECT a.*, c.nombre as carrera_nombre, cu.anio as curso_anio FROM alumnos a LEFT JOIN carreras c ON a.carrera_id=c.id LEFT JOIN cursos cu ON a.curso_id=cu.id WHERE a.id=?`).get(req.params.id);
    if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
    if (req.user.rol === 'alumno') {
      const alCheck = db.prepare('SELECT id FROM alumnos WHERE usuario_id=?').get(req.user.id);
      if (!alCheck || alCheck.id !== req.params.id) return res.status(403).json({ error: 'Sin acceso' });
    }
    const cuotas = calcCuotasEstado(al);
    const todasPagadas = cuotas.every(c => c.pagada);
    const compromiso = db.prepare("SELECT * FROM compromisos_pago WHERE alumno_id=? ORDER BY fecha_creacion DESC LIMIT 1").get(req.params.id);
    res.json({ cuotas, todasPagadas, compromiso: compromiso || null });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── COMPROMISOS DE PAGO ────────────────────────────────────────────────────────
app.get('/api/alumnos/:id/compromiso-pago', auth(), (req, res) => {
  try {
    if (req.user.rol === 'alumno') {
      const alCheck = db.prepare('SELECT id FROM alumnos WHERE usuario_id=?').get(req.user.id);
      if (!alCheck || alCheck.id !== req.params.id) return res.status(403).json({ error: 'Sin acceso' });
    }
    const compromisos = db.prepare("SELECT cp.*, u.nombre as director_nombre, u.apellido as director_apellido FROM compromisos_pago cp LEFT JOIN usuarios u ON cp.director_id=u.id WHERE cp.alumno_id=? ORDER BY cp.fecha_creacion DESC").all(req.params.id);
    res.json(compromisos);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/alumnos/:id/compromiso-pago', auth(ADM), (req, res) => {
  try {
    const { fecha_limite, monto_total, concepto } = req.body;
    if (!fecha_limite) return res.status(400).json({ error: 'Fecha límite requerida' });
    const al = db.prepare('SELECT id, nombre, apellido FROM alumnos WHERE id=?').get(req.params.id);
    if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
    // Cancelar compromiso pendiente previo
    db.prepare("UPDATE compromisos_pago SET estado='cancelado' WHERE alumno_id=? AND estado='pendiente'").run(req.params.id);
    const id = 'cp_' + Date.now();
    db.prepare('INSERT INTO compromisos_pago (id,alumno_id,director_id,fecha_limite,monto_total,concepto,estado) VALUES (?,?,?,?,?,?,?)').run(
      id, req.params.id, req.user.id, fecha_limite, Number(monto_total || 0), concepto || 'Cuotas pendientes', 'pendiente'
    );
    audit(req.user.id, 'COMPROMISO_PAGO', 'compromisos_pago', id, { alumno_id: req.params.id, alumno: `${al.apellido}, ${al.nombre}`, fecha_limite, monto_total });
    res.json({ ok: true, id });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/alumnos/:id/compromiso-pago/:compId', auth(ADM), (req, res) => {
  try {
    const comp = db.prepare('SELECT * FROM compromisos_pago WHERE id=? AND alumno_id=?').get(req.params.compId, req.params.id);
    if (!comp) return res.status(404).json({ error: 'Compromiso no encontrado' });
    db.prepare('DELETE FROM compromisos_pago WHERE id=?').run(req.params.compId);
    audit(req.user.id, 'DELETE_COMPROMISO_PAGO', 'compromisos_pago', req.params.compId, { alumno_id: req.params.id });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── ESTADO DE CUENTA CON DEUDAS ACUMULADAS ────────────────────────────────────
app.get('/api/alumnos/:id/estado-cuenta', auth(['director','alumno']), (req, res) => {
  // Alumno solo puede ver el suyo
  if (req.user.rol === 'alumno') {
    const alCheck = db.prepare('SELECT id FROM alumnos WHERE usuario_id=?').get(req.user.id);
    if (!alCheck || alCheck.id !== req.params.id) return res.status(403).json({ error: 'Sin acceso' });
  }
  const al = db.prepare(`
    SELECT a.*, COALESCE(a.nombre,u.nombre) as disp_nombre, COALESCE(a.apellido,u.apellido) as disp_apellido,
      COALESCE(a.ci,u.ci) as disp_ci, c.nombre as carrera_nombre, cu.anio as curso_anio
    FROM alumnos a LEFT JOIN usuarios u ON a.usuario_id=u.id
    LEFT JOIN carreras c ON a.carrera_id=c.id LEFT JOIN cursos cu ON a.curso_id=cu.id
    WHERE a.id=?`).get(req.params.id);
  if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
  const periodo = db.prepare('SELECT * FROM periodos WHERE activo=1').get();
  const pagos = db.prepare(`
    SELECT * FROM pagos WHERE alumno_id=? AND estado!='Anulado' ${periodo?'AND periodo_id=?':''} ORDER BY fecha_pago DESC`).all(...(periodo?[req.params.id,periodo.id]:[req.params.id]));
  const aranceles = db.prepare(`SELECT * FROM aranceles WHERE activo=1`).all();
  // Calcular deudas por cuota
  const cuotasOblig = ['Matrícula','Cuota 1','Cuota 2','Cuota 3','Cuota 4','Cuota 5'];
  const resumenCuotas = cuotasOblig.map(nombre => {
    const arancel = aranceles.find(a => a.concepto?.includes(nombre) || nombre.includes(a.tipo||''));
    const montoEsperado = arancel?.monto || 0;
    // Comparación exacta para cuotas (evita que 'Cuota 10'.includes('Cuota 1') dé falso positivo)
    // Para Matrícula, aceptar también 'Matrícula 2025', 'Matrícula 2026', etc.
    const pagado = pagos.filter(p => {
      if(nombre==='Matrícula') return /^Matr[ií]cula/.test(p.concepto||'');
      return p.concepto===nombre;
    }).reduce((s,p)=>s+Number(p.monto||0),0);
    const deuda = Math.max(0, montoEsperado - pagado);
    return { concepto: nombre, monto_esperado: montoEsperado, pagado, deuda, estado: pagado>=montoEsperado&&montoEsperado>0?'pagado':pagado>0?'parcial':'pendiente' };
  });
  // Agregar constancias como ítem adicional si hay pagos
  const pagosConst = pagos.filter(p=>p.concepto==='Constancia de estudios');
  if(pagosConst.length) resumenCuotas.push({ concepto:'Constancias de estudios', monto_esperado:0, pagado:pagosConst.reduce((s,p)=>s+Number(p.monto||0),0), deuda:0, estado:'pagado' });
  const totalPagado = pagos.reduce((s,p)=>s+Number(p.monto||0),0);
  const totalDeuda = resumenCuotas.reduce((s,c)=>s+c.deuda,0);
  const inst = db.prepare('SELECT * FROM institucion WHERE id=1').get() || {};
  res.json({ alumno: al, pagos, resumenCuotas, totalPagado, totalDeuda, periodo, institucion: inst });
});

// ── DASHBOARD ANALÍTICO ───────────────────────────────────────────────────────
app.get('/api/dashboard/analitico', auth(ADM), (req, res) => {
  const { carrera_id, periodo_id } = req.query;
  const periodo = periodo_id
    ? db.prepare('SELECT * FROM periodos WHERE id=?').get(periodo_id)
    : db.prepare('SELECT * FROM periodos WHERE activo=1').get();
  const periodos = db.prepare('SELECT * FROM periodos ORDER BY anio DESC, id DESC').all();
  const carreras = db.prepare('SELECT * FROM carreras ORDER BY nombre').all();
  // Filtros
  let filtCurso = ''; const fp = [];
  if (carrera_id) { filtCurso = ' AND cu.carrera_id=?'; fp.push(carrera_id); }
  if (periodo?.id) { filtCurso += ' AND asig.periodo_id=?'; fp.push(periodo.id); }
  // Aprobados/reprobados por carrera
  const notasPorCarrera = db.prepare(`
    SELECT ca.nombre as carrera, ca.id as carrera_id,
      COUNT(DISTINCT n.alumno_id) as total,
      SUM(CASE WHEN n.estado='Aprobado' THEN 1 ELSE 0 END) as aprobados,
      SUM(CASE WHEN n.estado='Reprobado' THEN 1 ELSE 0 END) as reprobados,
      SUM(CASE WHEN n.estado='Pendiente' OR n.estado IS NULL THEN 1 ELSE 0 END) as pendientes,
      ROUND(AVG(CASE WHEN n.nota_final IS NOT NULL THEN n.nota_final END),2) as promedio
    FROM notas n
    JOIN asignaciones asig ON n.asignacion_id=asig.id
    JOIN cursos cu ON asig.curso_id=cu.id
    JOIN carreras ca ON cu.carrera_id=ca.id
    WHERE 1=1 ${filtCurso}
    GROUP BY ca.id ORDER BY ca.nombre`).all(...fp);
  // Asistencia promedio por docente
  const asistDocente = db.prepare(`
    SELECT u.nombre||' '||u.apellido as docente, d.id as docente_id,
      COUNT(*) as total_registros,
      SUM(CASE WHEN a.estado='P' THEN 1 ELSE 0 END) as presentes,
      ROUND(SUM(CASE WHEN a.estado='P' THEN 1.0 ELSE 0 END)*100/COUNT(*),1) as pct_asistencia
    FROM asistencia a
    JOIN asignaciones asig ON a.asignacion_id=asig.id
    JOIN docentes d ON asig.docente_id=d.id
    JOIN usuarios u ON d.usuario_id=u.id
    WHERE 1=1 ${carrera_id?' AND cu.carrera_id=?':''} ${periodo?.id?' AND asig.periodo_id=?':''}
    GROUP BY d.id ORDER BY pct_asistencia DESC LIMIT 15`).all(...fp);
  // Ingresos mensuales
  const ingresosMes = db.prepare(`
    SELECT strftime('%Y-%m',fecha_pago) as mes,
      SUM(monto) as total, COUNT(*) as cantidad
    FROM pagos WHERE estado='Pagado'
    GROUP BY mes ORDER BY mes DESC LIMIT 12`).all().reverse();
  // Alumnos en riesgo (asistencia < 75%)
  const enRiesgo = db.prepare(`
    SELECT al.id, COALESCE(al.apellido,u.nombre) as apellido, COALESCE(al.nombre,u.nombre) as nombre,
      ca.nombre as carrera, cu.anio,
      COUNT(*) as total_clases,
      SUM(CASE WHEN a.estado='P' THEN 1 ELSE 0 END) as presentes,
      ROUND(SUM(CASE WHEN a.estado='P' THEN 1.0 ELSE 0 END)*100/COUNT(*),1) as pct
    FROM asistencia a
    JOIN asignaciones asig ON a.asignacion_id=asig.id
    JOIN alumnos al ON a.alumno_id=al.id
    LEFT JOIN usuarios u ON al.usuario_id=u.id
    JOIN cursos cu ON asig.curso_id=cu.id
    JOIN carreras ca ON cu.carrera_id=ca.id
    WHERE al.estado='Activo' ${carrera_id?' AND ca.id=?':''} ${periodo?.id?' AND asig.periodo_id=?':''}
    GROUP BY al.id HAVING pct < 75 AND total_clases >= 5
    ORDER BY pct ASC LIMIT 20`).all(...fp);
  // Pagos pendientes por mes (deudores)
  const deudoresPorCarrera = db.prepare(`
    SELECT ca.nombre as carrera, COUNT(DISTINCT al.id) as sin_pago
    FROM alumnos al
    JOIN carreras ca ON al.carrera_id=ca.id
    WHERE al.estado='Activo' ${carrera_id?' AND ca.id=?':''}
    AND al.id NOT IN (
      SELECT DISTINCT alumno_id FROM pagos WHERE estado='Pagado' ${periodo?.id?' AND periodo_id=?':''}
    )
    GROUP BY ca.id ORDER BY sin_pago DESC`).all(...(carrera_id?[carrera_id,...(periodo?.id?[periodo.id]:[])]:periodo?.id?[periodo.id]:[]));
  // Exámenes por tipo en el período
  const exsPorTipo = db.prepare(`
    SELECT e.tipo, COUNT(*) as total
    FROM examenes e
    ${periodo?.id?'WHERE e.periodo_id=?':'WHERE 1=1'}
    GROUP BY e.tipo ORDER BY total DESC`).all(...(periodo?.id?[periodo.id]:[]));
  // Honorarios mensuales
  const honorariosMes = db.prepare(`
    SELECT strftime('%Y-%m',fecha) as mes, SUM(monto) as total, COUNT(*) as clases
    FROM honorarios WHERE estado!='anulado'
    GROUP BY mes ORDER BY mes DESC LIMIT 6`).all().reverse();
  res.json({ notasPorCarrera, asistDocente, ingresosMes, enRiesgo, deudoresPorCarrera, exsPorTipo, honorariosMes, periodos, carreras, periodo_activo: periodo?.nombre });
});

// ── CELULAR DOCENTE ───────────────────────────────────────────────────────────
app.put('/api/docentes/:uid/celular', auth(ADM), (req, res) => {
  db.prepare('UPDATE docentes SET celular=? WHERE id=?').run(req.body.celular||null, req.params.uid);
  res.json({ ok: true });
});

// ── CONSTANCIA: registrar en pagos ───────────────────────────────────────────
app.post('/api/constancias/registrar-pago', auth(ADM), (req, res) => {
  const { alumno_id, monto, comprobante } = req.body;
  const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
  const pid = 'pg_const_'+Date.now();
  const fechaHoy = nowDate();
  db.prepare('INSERT INTO pagos (id,alumno_id,periodo_id,concepto,monto,fecha_pago,estado,comprobante,medio_pago) VALUES (?,?,?,?,?,?,?,?,?)').run(pid,alumno_id,periodo?.id||1,'Constancia de estudios',monto||0,fechaHoy,'Pagado',comprobante||null,'Efectivo');
  audit(req.user.id,'PAGO','pagos',pid,{concepto:'Constancia de estudios',alumno_id});
  res.json({ ok: true, pago_id: pid });
});
// Importar asignaciones para 2do semestre desde Excel
app.post('/api/periodos/importar-asignaciones', auth(ADM), upload.single('archivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Sin archivo' });
    const { periodo_id } = req.body;
    if (!periodo_id) return res.status(400).json({ error: 'periodo_id requerido' });
    const rows = await leerObjetos(req.file.buffer);
    let creadas = 0, errores = [];
    rows.forEach((row, i) => {
      try {
        const docente_id = String(row.docente_id||'').trim();
        const materia_id = String(row.materia_id||'').trim();
        const curso_id = String(row.curso_id||'').trim();
        if (!docente_id||!materia_id||!curso_id) { errores.push(`Fila ${i+2}: faltan docente_id, materia_id o curso_id`); return; }
        const existe = db.prepare('SELECT id FROM asignaciones WHERE docente_id=? AND materia_id=? AND curso_id=? AND periodo_id=?').get(docente_id,materia_id,curso_id,parseInt(periodo_id));
        if (!existe) {
          db.prepare('INSERT INTO asignaciones (id,docente_id,materia_id,curso_id,periodo_id,turno,hora_inicio,hora_fin) VALUES (?,?,?,?,?,?,?,?)').run('asig_'+Date.now()+'_'+Math.random().toString(36).slice(2,4),docente_id,materia_id,curso_id,parseInt(periodo_id),row.turno||1,row.hora_inicio||'19:00',row.hora_fin||'20:20');
          creadas++;
        }
      } catch(e) { errores.push(`Fila ${i+2}: ${e.message}`); }
    });
    audit(req.user.id,'IMPORTAR','asignaciones','2do_semestre',{creadas,periodo_id});
    res.json({ ok: true, creadas, errores });
  } catch(e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/solicitudes-alumno', auth(ADM), (req, res) => {
  const sede = req.user.sede || 'pjc';
  res.json(db.prepare(`SELECT s.*, u.nombre as docente_nombre, u.apellido as docente_apellido,
    m.nombre as materia, ca.nombre as carrera
    FROM solicitudes_alumno s
    LEFT JOIN docentes d ON s.docente_id=d.id LEFT JOIN usuarios u ON d.usuario_id=u.id
    LEFT JOIN asignaciones a ON s.asignacion_id=a.id LEFT JOIN materias m ON a.materia_id=m.id
    LEFT JOIN cursos cu ON a.curso_id=cu.id LEFT JOIN carreras ca ON cu.carrera_id=ca.id
    WHERE (ca.sede_id=? OR ca.id IS NULL)
    ORDER BY s.fecha DESC`).all(sede));
});
// ── VERIFICAR alumno antes de solicitar ─────────────────────────────────────
app.post('/api/solicitudes-alumno/verificar', auth(['director','docente']), (req, res) => {
  try {
    const { nombre, apellido, ci, asignacion_id } = req.body;
    if (!nombre || !asignacion_id) return res.status(400).json({ error: 'Faltan datos' });
    const norm = s => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,'');
    const ciRaw = String(ci||'').replace(/[^0-9]/g,'');

    // 1. ¿Ya hay solicitud pendiente para este alumno en esta asignación?
    let solPend = null;
    if (ciRaw) {
      solPend = db.prepare(`SELECT id FROM solicitudes_alumno WHERE asignacion_id=? AND estado='pendiente' AND ci=?`).get(asignacion_id, ciRaw);
    }
    if (!solPend) {
      solPend = db.prepare(`SELECT id FROM solicitudes_alumno WHERE asignacion_id=? AND estado='pendiente' AND lower(nombre)=? AND lower(apellido)=?`).get(asignacion_id, norm(nombre), norm(apellido));
    }
    if (solPend) {
      return res.json({ status: 'pendiente', mensaje: 'Ya existe una solicitud pendiente para este alumno en esta materia.' });
    }

    // 2. Buscar alumno en DB por CI o nombre+apellido
    const qAlumno = `SELECT a.id, COALESCE(a.nombre,u.nombre) as nombre, COALESCE(a.apellido,u.apellido) as apellido,
      COALESCE(a.ci,u.ci) as ci, a.matricula, ca.nombre as carrera_nombre, cu.anio, cu.division,
      a.carrera_id, a.curso_id, a.estado
      FROM alumnos a LEFT JOIN usuarios u ON a.usuario_id=u.id
      LEFT JOIN cursos cu ON a.curso_id=cu.id LEFT JOIN carreras ca ON cu.carrera_id=ca.id`;
    let alumno = ciRaw ? db.prepare(qAlumno+` WHERE COALESCE(a.ci,u.ci)=?`).get(ciRaw) : null;
    if (!alumno) {
      alumno = db.prepare(qAlumno+` WHERE lower(COALESCE(a.nombre,u.nombre))=? AND lower(COALESCE(a.apellido,u.apellido))=? LIMIT 1`).get(norm(nombre), norm(apellido));
    }

    if (!alumno) {
      return res.json({ status: 'no_existe', mensaje: 'El alumno no existe en la base de datos del sistema.' });
    }

    // 3. Alumno existe — ¿misma carrera que la asignación?
    const asig = db.prepare(`SELECT a.*, cu.carrera_id FROM asignaciones a JOIN cursos cu ON a.curso_id=cu.id WHERE a.id=?`).get(asignacion_id);
    if (alumno.carrera_id && asig?.carrera_id && alumno.carrera_id === asig.carrera_id) {
      return res.json({ status: 'existe_misma_carrera', alumno, mensaje: 'Alumno encontrado en el sistema.' });
    } else {
      return res.json({ status: 'existe_otra_carrera', alumno, mensaje: 'Alumno encontrado pero registrado en otra carrera.' });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/solicitudes-alumno', auth(['director','docente']), (req, res) => {
  const { nombre, apellido, ci } = limpiarPersona(req.body); // nombre/apellido/cédula limpios (los muestra el panel del director)
  const { asignacion_id, observacion } = req.body;
  if (!nombre || !asignacion_id) return res.status(400).json({ error: 'Nombre y asignación requeridos' });
  const doc = db.prepare('SELECT id FROM docentes WHERE usuario_id=?').get(req.user.id);
  const docId = doc?.id || req.body.docente_id;
  if (!docId) return res.status(400).json({ error: 'No se pudo identificar al docente' });
  const id = 'sal_'+Date.now();
  db.prepare('INSERT INTO solicitudes_alumno (id,nombre,apellido,ci,asignacion_id,docente_id,registrado_por,observacion) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, nombre, apellido||'', ci||'', asignacion_id, docId, req.user.id, observacion||null);
  audit(req.user.id,'SOLICITUD_ALUMNO','solicitudes_alumno',id,{nombre,ci});
  res.json({ id, estado: 'pendiente' });
});
app.put('/api/solicitudes-alumno/:id/resolver', auth(ADM), (req, res) => {
  const { accion } = req.body;
  const sol = db.prepare('SELECT * FROM solicitudes_alumno WHERE id=?').get(req.params.id);
  if (!sol) return res.status(404).json({ error: 'Solicitud no encontrada' });
  try {
    if (accion === 'aprobar') {
      const asig = db.prepare('SELECT * FROM asignaciones WHERE id=?').get(sol.asignacion_id);
      if (!asig) return res.status(400).json({ error: 'La asignación referenciada no existe' });
      const curso = db.prepare('SELECT carrera_id FROM cursos WHERE id=?').get(asig.curso_id);
      const carreraId = curso?.carrera_id || null;
      const carr = db.prepare('SELECT codigo FROM carreras WHERE id=?').get(carreraId);
      const _yr = nowSys().getFullYear();
      const _pfx = (carr?.codigo||'ALU')+'-'+_yr+'-';
      const _mats = db.prepare('SELECT matricula FROM alumnos WHERE carrera_id=? AND matricula LIKE ?').all(carreraId||'', _pfx+'%');
      const _max = _mats.reduce((mx,r)=>{ const n=parseInt((r.matricula||'').slice(_pfx.length))||0; return Math.max(mx,n); },0);
      const matricula = _pfx+String(_max+1).padStart(3,'0');
      const ciRaw = String(sol.ci||'').replace(/[^0-9]/g,'');
      const norm = s => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,'');
      const fechaHoy = nowDate();
      db.transaction(() => {
        const normNombre = norm(sol.nombre||'');
        const normApellido = norm(sol.apellido||'');
        let finalUid;
        const existPorCi = ciRaw ? db.prepare('SELECT id FROM usuarios WHERE ci=?').get(ciRaw) : null;
        const existPorNombre = !existPorCi ? db.prepare("SELECT id FROM usuarios WHERE lower(nombre)=? AND lower(apellido)=? LIMIT 1").get(normNombre, normApellido) : null;
        if (existPorCi) {
          finalUid = existPorCi.id;
        } else if (existPorNombre) {
          finalUid = existPorNombre.id;
        } else {
          let emailFinal = emailAlumnoGenerado(sol.nombre, sol.apellido, ciRaw, '');
          finalUid = 'u_a_'+Date.now();
          db.prepare('INSERT INTO usuarios (id,nombre,apellido,ci,email,password_hash,rol,activo) VALUES (?,?,?,?,?,?,?,1)').run(finalUid,sol.nombre,sol.apellido,ciRaw,emailFinal,require('bcryptjs').hashSync(ciRaw||'123456',10),'alumno');
        }
        const yaAlumno = db.prepare('SELECT id FROM alumnos WHERE usuario_id=?').get(finalUid);
        const aid = yaAlumno ? yaAlumno.id : 'a_'+Date.now();
        if (!yaAlumno) {
          db.prepare('INSERT INTO alumnos (id,usuario_id,matricula,carrera_id,curso_id,fecha_ingreso,estado,ci,nombre,apellido) VALUES (?,?,?,?,?,?,?,?,?,?)').run(aid,finalUid,matricula,carreraId,asig.curso_id,fechaHoy,'Activo',ciRaw,sol.nombre,sol.apellido);
        }
        db.prepare('INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)').run('n_'+Date.now(),aid,asig.id,'Pendiente');
        db.prepare("UPDATE solicitudes_alumno SET estado='aprobado' WHERE id=?").run(req.params.id);
      })();
    } else {
      db.prepare("UPDATE solicitudes_alumno SET estado='rechazado' WHERE id=?").run(req.params.id);
    }
    audit(req.user.id,'RESOLVER_ALUMNO','solicitudes_alumno',req.params.id,{accion});
    res.json({ ok: true });
  } catch(e) {
    console.error('Error resolviendo solicitud alumno:', e.message);
    res.status(500).json({ error: e.message });
  }
});
// ── GESTIÓN DE ALUMNOS — Informes de docentes ─────────────────────────────────
app.post('/api/gestion-alumnos/informe', auth(['director','docente']), (req, res) => {
  try {
    const { alumno_id, asignacion_id, observacion } = req.body;
    if (!alumno_id || !asignacion_id) return res.status(400).json({ error: 'Faltan datos' });
    const doc = db.prepare('SELECT id FROM docentes WHERE usuario_id=?').get(req.user.id);
    const docId = doc?.id || req.body.docente_id;
    if (!docId) return res.status(400).json({ error: 'No se pudo identificar al docente' });
    const id = 'inf_' + Date.now();
    db.prepare('INSERT INTO informes_asistencia (id,alumno_id,asignacion_id,docente_id,observacion) VALUES (?,?,?,?,?)')
      .run(id, alumno_id, asignacion_id, docId, observacion || null);
    audit(req.user.id, 'INFORME_NO_VIENE', 'informes_asistencia', id, { alumno_id });
    res.json({ id, ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/gestion-alumnos/informes', auth(ADM), (req, res) => {
  try {
    const informes = db.prepare(`
      SELECT i.*,
        COALESCE(al.nombre, u_al.nombre) as alumno_nombre,
        COALESCE(al.apellido, u_al.apellido) as alumno_apellido,
        COALESCE(al.ci, u_al.ci) as alumno_ci,
        al.estado as alumno_estado,
        m.nombre as materia,
        ca.nombre as carrera, ca.id as carrera_id,
        cu.anio, cu.division,
        u_doc.nombre as docente_nombre, u_doc.apellido as docente_apellido
      FROM informes_asistencia i
      JOIN alumnos al ON i.alumno_id = al.id
      LEFT JOIN usuarios u_al ON al.usuario_id = u_al.id
      JOIN asignaciones a ON i.asignacion_id = a.id
      JOIN materias m ON a.materia_id = m.id
      JOIN cursos cu ON a.curso_id = cu.id
      JOIN carreras ca ON cu.carrera_id = ca.id
      JOIN docentes d ON i.docente_id = d.id
      JOIN usuarios u_doc ON d.usuario_id = u_doc.id
      ORDER BY i.fecha DESC
    `).all();
    res.json(informes);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/gestion-alumnos/informe/:id', auth(ADM), (req, res) => {
  try {
    const { estado } = req.body;
    db.prepare('UPDATE informes_asistencia SET estado=? WHERE id=?').run(estado, req.params.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/gestion-alumnos/ausencias-consecutivas', auth(ADM), (req, res) => {
  try {
    const { carrera_id, anio, division } = req.query;
    let q = `
      SELECT al.id, COALESCE(al.nombre, u.nombre) as nombre,
        COALESCE(al.apellido, u.apellido) as apellido,
        COALESCE(al.ci, u.ci) as ci,
        ca.nombre as carrera, ca.id as carrera_id,
        cu.anio, cu.division, cu.id as curso_id,
        m.nombre as materia, a.id as asignacion_id
      FROM alumnos al
      LEFT JOIN usuarios u ON al.usuario_id = u.id
      JOIN cursos cu ON al.curso_id = cu.id
      JOIN carreras ca ON cu.carrera_id = ca.id
      JOIN notas n ON n.alumno_id = al.id
      JOIN asignaciones a ON n.asignacion_id = a.id
      JOIN materias m ON a.materia_id = m.id
      WHERE al.estado = 'Activo'
    `;
    const params = [];
    if (carrera_id) { q += ' AND ca.id=?'; params.push(carrera_id); }
    if (anio) { q += ' AND cu.anio=?'; params.push(Number(anio)); }
    if (division) { q += ' AND cu.division=?'; params.push(division); }
    const combis = db.prepare(q).all(...params);
    const resultados = [];
    for (const c of combis) {
      const registros = db.prepare(
        `SELECT estado, fecha FROM asistencia WHERE alumno_id=? AND asignacion_id=? ORDER BY fecha DESC LIMIT 20`
      ).all(c.id, c.asignacion_id);
      if (registros.length < 5) continue;
      let consecutivas = 0;
      for (const r of registros) {
        if (r.estado === 'A') consecutivas++;
        else break;
      }
      if (consecutivas >= 5) {
        const ultimaPresente = registros.find(r => r.estado !== 'A');
        resultados.push({
          alumno_id: c.id,
          nombre: c.nombre,
          apellido: c.apellido,
          ci: c.ci,
          materia: c.materia,
          asignacion_id: c.asignacion_id,
          carrera: c.carrera,
          carrera_id: c.carrera_id,
          anio: c.anio,
          division: c.division,
          ausencias_consecutivas: consecutivas,
          ultima_asistencia: ultimaPresente?.fecha || null
        });
      }
    }
    res.json(resultados);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/gestion-alumnos/sin-asignar', auth(ADM), (req, res) => {
  try {
    const periodo = db.prepare("SELECT id FROM periodos WHERE activo=1").get();
    if (!periodo) return res.json([]);
    const alumnos = db.prepare(`
      SELECT
        al.id, al.matricula, al.fecha_ingreso,
        COALESCE(al.nombre, u.nombre)     AS nombre,
        COALESCE(al.apellido, u.apellido) AS apellido,
        COALESCE(al.ci, u.ci)             AS ci,
        u.email,
        ca.nombre AS carrera, ca.id AS carrera_id,
        cu.anio,   cu.division
      FROM alumnos al
      LEFT JOIN usuarios u  ON al.usuario_id = u.id
      LEFT JOIN cursos cu   ON al.curso_id   = cu.id
      LEFT JOIN carreras ca ON cu.carrera_id  = ca.id
      WHERE al.estado = 'Activo'
        AND al.id NOT IN (
          SELECT DISTINCT n.alumno_id
          FROM notas n
          JOIN asignaciones a ON n.asignacion_id = a.id
          WHERE a.periodo_id = ?
        )
      ORDER BY ca.nombre, cu.anio, al.apellido NULLS LAST, al.nombre
    `).all(periodo.id);
    res.json(alumnos);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/gestion-alumnos/inactivos', auth(ADM), (req, res) => {
  try {
    const alumnos = db.prepare(`
      SELECT
        al.id, al.matricula, al.estado, al.fecha_ingreso,
        COALESCE(al.nombre, u.nombre)     AS nombre,
        COALESCE(al.apellido, u.apellido) AS apellido,
        COALESCE(al.ci, u.ci)             AS ci,
        u.email,
        COALESCE(ca_cu.nombre, ca_al.nombre) AS carrera,
        COALESCE(ca_cu.id,    ca_al.id)      AS carrera_id,
        cu.anio,
        cu.division,
        (SELECT COUNT(*) FROM pagos p WHERE p.alumno_id = al.id AND p.estado='Pagado')          AS total_pagos,
        (SELECT MAX(p.fecha_pago) FROM pagos p WHERE p.alumno_id = al.id AND p.estado='Pagado') AS ultimo_pago,
        (SELECT COUNT(*) FROM asistencia ast WHERE ast.alumno_id = al.id AND ast.estado = 'A') AS total_ausencias,
        (SELECT COUNT(*) FROM asistencia ast WHERE ast.alumno_id = al.id) AS total_clases,
        (SELECT MAX(ast.fecha) FROM asistencia ast WHERE ast.alumno_id = al.id) AS ultima_clase
      FROM alumnos al
      LEFT JOIN usuarios u    ON al.usuario_id  = u.id
      LEFT JOIN cursos cu     ON al.curso_id     = cu.id
      LEFT JOIN carreras ca_cu ON cu.carrera_id  = ca_cu.id
      LEFT JOIN carreras ca_al ON al.carrera_id  = ca_al.id
      WHERE al.estado IN ('Inactivo','Retirado')
      ORDER BY al.estado, COALESCE(ca_cu.nombre, ca_al.nombre), cu.anio, al.apellido NULLS LAST, al.nombre
    `).all();
    res.json(alumnos);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── ALUMNOS DE ÚLTIMO AÑO (egresan este año), activos e inactivos, con materias sin nota o reprobadas ───────
// Último año = el año más alto de cursos que tiene su carrera. Mira las notas de su curso en TODOS los
// semestres. Falta nota = nota_final NULL (materia sin cerrar); reprobada = nota_final 1 (queda extraordinario).
app.get('/api/alumnos/ultimo-anio-pendientes', auth(ADM), (req, res) => {
  try {
    const maxAnio = {};
    db.prepare('SELECT carrera_id, MAX(anio) m FROM cursos GROUP BY carrera_id').all().forEach(r => { maxAnio[r.carrera_id] = r.m; });
    // la duración oficial (carreras.semestres / 2) manda sobre los cursos creados: ej. Cosmiatría = 3 años aunque aún no exista el curso 3°
    db.prepare('SELECT id, semestres FROM carreras').all().forEach(r => { if (r.semestres >= 2) maxAnio[r.id] = Math.ceil(r.semestres / 2); });
    const alumnos = db.prepare(`
      SELECT a.id, COALESCE(a.nombre,u.nombre) as nombre, COALESCE(a.apellido,u.apellido) as apellido,
        COALESCE(a.ci,u.ci) as ci, a.telefono, a.estado, ca.id as carrera_id, ca.nombre as carrera_nombre,
        cu.id as curso_id, cu.anio, cu.division
      FROM alumnos a LEFT JOIN usuarios u ON a.usuario_id=u.id
      JOIN cursos cu ON a.curso_id=cu.id JOIN carreras ca ON cu.carrera_id=ca.id
      WHERE a.estado IN ('Activo','Inactivo') ORDER BY ca.nombre, apellido, nombre`).all()
      .filter(a => a.anio === maxAnio[a.carrera_id]);
    const qNotas = db.prepare(`
      SELECT m.nombre as materia, n.nota_final, n.estado, p.semestre, p.nombre as periodo
      FROM notas n JOIN asignaciones asg ON n.asignacion_id=asg.id
      JOIN materias m ON asg.materia_id=m.id JOIN periodos p ON asg.periodo_id=p.id
      WHERE n.alumno_id=? AND asg.curso_id=? ORDER BY p.semestre, m.nombre`);
    const out = alumnos.map(a => {
      const notas = qNotas.all(a.id, a.curso_id);
      const sin_nota = notas.filter(n => n.nota_final === null).map(n => ({ materia: n.materia, semestre: n.semestre }));
      const reprobadas = notas.filter(n => n.nota_final === 1).map(n => ({ materia: n.materia, semestre: n.semestre }));
      const { meses_deuda } = calcularMesesDeuda(a.id);
      return { ...a, total_materias: notas.length, aprobadas: notas.filter(n => n.nota_final >= 2).length,
        sin_nota, reprobadas, meses_deuda };
    });
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/alumnos/candidatos-egreso', auth(ADM), (req, res) => {
  const periodo = db.prepare('SELECT * FROM periodos WHERE activo=1').get();
  const alumnos = db.prepare(`
    SELECT a.id, COALESCE(a.nombre,u.nombre) as nombre, COALESCE(a.apellido,u.apellido) as apellido,
      COALESCE(a.ci,u.ci) as ci, ca.nombre as carrera_nombre, cu.anio, cu.id as curso_id, a.estado
    FROM alumnos a LEFT JOIN usuarios u ON a.usuario_id=u.id
    JOIN cursos cu ON a.curso_id=cu.id JOIN carreras ca ON cu.carrera_id=ca.id
    WHERE a.estado='Activo' ORDER BY ca.nombre, cu.anio, apellido`).all();

  const resultado = alumnos.map(al => {
    const notas = periodo ? db.prepare("SELECT estado FROM notas n JOIN asignaciones asig ON n.asignacion_id=asig.id WHERE n.alumno_id=? AND asig.periodo_id=?").all(al.id, periodo.id) : [];
    const aprobadas = notas.filter(n=>n.estado==='Aprobado').length;
    const reprobadas = notas.filter(n=>n.estado==='Reprobado').length;
    const cuotasReq = ['Cuota 1','Cuota 2','Cuota 3','Cuota 4','Cuota 5'];
    const pagos = periodo ? db.prepare("SELECT concepto FROM pagos WHERE alumno_id=? AND periodo_id=? AND estado='Pagado'").all(al.id, periodo.id) : [];
    const pagosFalt = cuotasReq.filter(c=>!pagos.some(p=>p.concepto===c||p.concepto.includes(c)));
    const solicitud = db.prepare("SELECT * FROM solicitudes_egreso WHERE alumno_id=? ORDER BY fecha_solicitud DESC LIMIT 1").get(al.id);
    return { ...al, total_materias: notas.length, aprobadas, reprobadas, pagos_pendientes: pagosFalt, puede_egresar: reprobadas===0&&notas.length>0&&pagosFalt.length===0, solicitud };
  });
  res.json(resultado);
});

app.post('/api/alumnos/:id/solicitar-egreso', auth(ADM), (req, res) => {
  const al = db.prepare('SELECT * FROM alumnos WHERE id=?').get(req.params.id);
  if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
  const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
  const notas = periodo ? db.prepare("SELECT estado FROM notas n JOIN asignaciones a ON n.asignacion_id=a.id WHERE n.alumno_id=? AND a.periodo_id=?").all(al.id,periodo.id) : [];
  const aprobadas = notas.filter(n=>n.estado==='Aprobado').length;
  const cuotasReq = ['Cuota 1','Cuota 2','Cuota 3','Cuota 4','Cuota 5'];
  const pagos = periodo ? db.prepare("SELECT concepto FROM pagos WHERE alumno_id=? AND periodo_id=? AND estado='Pagado'").all(al.id,periodo.id) : [];
  const pagosOk = cuotasReq.every(c=>pagos.some(p=>p.concepto===c||p.concepto.includes(c)));
  const id = 'egr_'+Date.now();
  db.prepare('INSERT INTO solicitudes_egreso (id,alumno_id,estado,materias_aprobadas,materias_total,pagos_completos) VALUES (?,?,?,?,?,?)').run(id,al.id,'pendiente',aprobadas,notas.length,pagosOk?1:0);
  audit(req.user.id,'SOLICITUD_EGRESO','solicitudes_egreso',id,{alumno_id:al.id});
  res.json({ id, estado: 'pendiente' });
});

app.put('/api/alumnos/:id/resolver-egreso', auth(ADM), (req, res) => {
  const { accion, observacion } = req.body;
  const solicitud = db.prepare("SELECT * FROM solicitudes_egreso WHERE alumno_id=? AND estado='pendiente' ORDER BY fecha_solicitud DESC LIMIT 1").get(req.params.id);
  if (!solicitud) return res.status(404).json({ error: 'Sin solicitud pendiente' });
  const fechaHoy = nowDate();
  db.prepare("UPDATE solicitudes_egreso SET estado=?,aprobado_por=?,fecha_resolucion=?,observacion=? WHERE id=?").run(accion==='aprobar'?'aprobado':'rechazado',req.user.id,fechaHoy,observacion||null,solicitud.id);
  if (accion === 'aprobar') {
    db.prepare("UPDATE alumnos SET estado='Egresado' WHERE id=?").run(req.params.id);
    audit(req.user.id,'EGRESO','alumnos',req.params.id,{accion:'aprobado'});
  }
  res.json({ ok: true, estado: accion==='aprobar'?'aprobado':'rechazado' });
});

app.get('/api/alumnos/:id/acta-egreso', auth(ADM), (req, res) => {
  const al = db.prepare(`SELECT a.*, COALESCE(a.nombre,u.nombre) as disp_nombre, COALESCE(a.apellido,u.apellido) as disp_apellido, COALESCE(a.ci,u.ci) as disp_ci, ca.nombre as carrera_nombre, cu.anio as curso_anio FROM alumnos a LEFT JOIN usuarios u ON a.usuario_id=u.id LEFT JOIN carreras ca ON a.carrera_id=ca.id LEFT JOIN cursos cu ON a.curso_id=cu.id WHERE a.id=?`).get(req.params.id);
  if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
  const solicitud = db.prepare("SELECT * FROM solicitudes_egreso WHERE alumno_id=? AND estado='aprobado' ORDER BY fecha_resolucion DESC LIMIT 1").get(req.params.id);
  if (!solicitud) return res.status(400).json({ error: 'El alumno no tiene solicitud de egreso aprobada por el Director' });
  const notas = db.prepare(`SELECT m.nombre as materia, n.puntaje_total, n.nota_final, n.estado FROM notas n JOIN asignaciones a ON n.asignacion_id=a.id JOIN materias m ON a.materia_id=m.id WHERE n.alumno_id=? AND n.estado='Aprobado' ORDER BY m.nombre`).all(req.params.id);
  const inst = db.prepare('SELECT * FROM institucion WHERE id=1').get() || {};
  res.json({ alumno: al, solicitud, notas, institucion: inst, fecha: solicitud.fecha_resolucion||nowDate() });
});

// ── EXAMENES: adjuntar archivo PDF/Word ───────────────────────────────────────
app.post('/api/examenes/:id/archivo', auth(['director','docente']), upload.single('archivo'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No se recibió archivo' });
  const ok = ['application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document','application/pdf'];
  if (!ok.includes(req.file.mimetype)) return res.status(400).json({ error: 'Solo se permiten archivos Word (.doc, .docx) o PDF' });
  if (req.file.size > 10*1024*1024) return res.status(400).json({ error: 'El archivo no puede superar 10 MB' });
  try {
    db.prepare('UPDATE examenes SET archivo_nombre=?, archivo_data=?, archivo_tipo=? WHERE id=?').run(req.file.originalname, req.file.buffer, req.file.mimetype, req.params.id);
    audit(req.user.id,'UPLOAD_EXAMEN','examenes',req.params.id,{archivo:req.file.originalname});
    // ── Notificación automática al director ──────────────────────────────────
    if (req.user.rol === 'docente') {
      try {
        const ex = db.prepare(`SELECT e.tipo, e.fecha, e.hora, m.nombre as materia_nombre,
          ca.nombre as carrera_nombre, cu.anio as curso_anio, cu.division as curso_division
          FROM examenes e
          JOIN asignaciones a ON e.asignacion_id=a.id
          JOIN materias m ON a.materia_id=m.id
          JOIN carreras ca ON a.carrera_id=ca.id
          JOIN cursos cu ON a.curso_id=cu.id
          WHERE e.id=?`).get(req.params.id);
        const u = db.prepare('SELECT nombre, apellido FROM usuarios WHERE id=?').get(req.user.id);
        const nombre_doc = u ? `${u.apellido || ''} ${u.nombre || ''}`.trim() : 'Docente';
        const fecha_fmt = ex ? ex.fecha : '';
        const titulo = `📎 Archivo adjunto en examen — ${ex ? ex.materia_nombre : ''}`;
        const contenido = `El/La Prof. ${nombre_doc} adjuntó el archivo "${req.file.originalname}" al examen de ${ex ? ex.tipo : 'examen'} de ${ex ? ex.materia_nombre : ''} (${ex ? ex.carrera_nombre : ''} ${ex ? ex.curso_anio : ''}° año${ex && ex.curso_division ? ' Sec. '+ex.curso_division : ''}) programado para el ${fecha_fmt}. Ingrese al módulo de Exámenes para visualizarlo e imprimirlo.`;
        const aviso_id = 'av_' + Date.now();
        db.prepare('INSERT INTO avisos (id,titulo,contenido,tipo,fijado,destinatario,usuario_id) VALUES (?,?,?,?,?,?,?)').run(aviso_id, titulo, contenido, 'info', 0, 'todos', req.user.id);
      } catch(ae) { console.error('[AVISO-AUTO]', ae.message); }
    }
    res.json({ ok: true, nombre: req.file.originalname });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/examenes/:id/archivo', auth(['director','docente']), (req, res) => {
  const ex = db.prepare('SELECT archivo_data, archivo_nombre, archivo_tipo FROM examenes WHERE id=?').get(req.params.id);
  if (!ex || !ex.archivo_data) return res.status(404).json({ error: 'Sin archivo adjunto' });
  res.set('Content-Type', ex.archivo_tipo);
  res.set('Content-Disposition', `attachment; filename="${ex.archivo_nombre}"`);
  res.send(ex.archivo_data);
});

app.delete('/api/examenes/:id/archivo', auth(['director','docente']), (req, res) => {
  try {
    const ex = db.prepare(`
      SELECT e.archivo_nombre, a.docente_id
      FROM examenes e
      LEFT JOIN asignaciones a ON e.asignacion_id = a.id
      WHERE e.id=?`).get(req.params.id);
    if (!ex) return res.status(404).json({ error: 'Examen no encontrado' });
    if (req.user.rol !== 'director' && ex.docente_id !== req.user.docenteId)
      return res.status(403).json({ error: 'Sin permiso para borrar este archivo' });
    db.prepare('UPDATE examenes SET archivo_nombre=NULL, archivo_data=NULL, archivo_tipo=NULL WHERE id=?').run(req.params.id);
    audit(req.user.id, 'DELETE_ARCHIVO', 'examenes', req.params.id, { archivo: ex.archivo_nombre });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── REPOSITORIO DE ARCHIVOS ───────────────────────────────────────────────────
// Tabla repositorio: id, tipo (programa|contenido), materia_id, carrera_id, curso_id,
//   docente_id, nombre_archivo, datos, mime_tipo, subido_por, fecha, descripcion

// GET programas (director + docente)
app.get('/api/repositorio/programas', auth(['director','docente']), (req, res) => {
  const { carrera_id, curso_id, materia_id, anio } = req.query;
  let where = "WHERE r.tipo='programa'"; const params = [];
  if (carrera_id) { where += ' AND r.carrera_id=?'; params.push(carrera_id); }
  if (curso_id)   { where += ' AND r.curso_id=?';   params.push(curso_id); }
  if (materia_id) { where += ' AND r.materia_id=?'; params.push(materia_id); }
  if (anio)       { where += ' AND (cu.anio=? OR m.anio=?)'; params.push(parseInt(anio), parseInt(anio)); }
  const rows = db.prepare(`
    SELECT r.id, r.nombre_archivo, r.mime_tipo, r.descripcion, r.fecha,
      m.nombre as materia_nombre, ca.nombre as carrera_nombre, cu.anio, cu.division,
      u.nombre as subido_por_nombre, u.apellido as subido_por_apellido
    FROM repositorio r
    LEFT JOIN materias m ON r.materia_id=m.id
    LEFT JOIN carreras ca ON r.carrera_id=ca.id
    LEFT JOIN cursos cu ON r.curso_id=cu.id
    LEFT JOIN usuarios u ON r.subido_por=u.id
    ${where} ORDER BY r.fecha DESC`).all(...params);
  res.json(rows);
});

// GET contenidos (director + docente + alumno)
app.get('/api/repositorio/contenidos', auth(), (req, res) => {
  const { carrera_id, materia_id } = req.query;
  let where = "WHERE r.tipo='contenido'"; const params = [];
  // Alumno: solo ve contenidos de su carrera
  if (req.user.rol === 'alumno') {
    const al = db.prepare('SELECT carrera_id FROM alumnos WHERE usuario_id=?').get(req.user.id);
    if (al?.carrera_id) { where += ' AND r.carrera_id=?'; params.push(al.carrera_id); }
    else return res.json([]);
  }
  if (carrera_id) { where += ' AND r.carrera_id=?'; params.push(carrera_id); }
  if (materia_id) { where += ' AND r.materia_id=?'; params.push(materia_id); }
  const rows = db.prepare(`
    SELECT r.id, r.nombre_archivo, r.mime_tipo, r.descripcion, r.fecha,
      m.nombre as materia_nombre, ca.nombre as carrera_nombre, cu.anio, cu.division,
      u.nombre as subido_por_nombre, u.apellido as subido_por_apellido
    FROM repositorio r
    LEFT JOIN materias m ON r.materia_id=m.id
    LEFT JOIN carreras ca ON r.carrera_id=ca.id
    LEFT JOIN cursos cu ON r.curso_id=cu.id
    LEFT JOIN usuarios u ON r.subido_por=u.id
    ${where} ORDER BY r.fecha DESC`).all(...params);
  res.json(rows);
});

// POST: subir archivo al repositorio
app.post('/api/repositorio', auth(['director','docente']), upload.single('archivo'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Sin archivo' });
  const { tipo, materia_id, carrera_id, curso_id, descripcion } = req.body;
  if (!['programa','contenido'].includes(tipo)) return res.status(400).json({ error: 'Tipo inválido' });
  if (req.file.size > 20*1024*1024) return res.status(400).json({ error: 'El archivo no puede superar 20 MB' });
  const id = 'rep_'+Date.now()+'_'+Math.random().toString(36).slice(2,4);
  const fechaHoy = nowDate();
  db.prepare('INSERT INTO repositorio (id,tipo,materia_id,carrera_id,curso_id,nombre_archivo,datos,mime_tipo,subido_por,fecha,descripcion) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, tipo, materia_id||null, carrera_id||null, curso_id||null, req.file.originalname, req.file.buffer, req.file.mimetype, req.user.id, fechaHoy, descripcion||null);
  audit(req.user.id,'UPLOAD_REPOSITORIO','repositorio',id,{tipo,archivo:req.file.originalname});
  res.json({ ok: true, id });
});

// GET: descargar/ver archivo
app.get('/api/repositorio/:id/archivo', auth(), (req, res) => {
  const r = db.prepare('SELECT * FROM repositorio WHERE id=?').get(req.params.id);
  if (!r) return res.status(404).json({ error: 'Archivo no encontrado' });
  // Alumno: verificar acceso por carrera o curso
  if (req.user.rol === 'alumno') {
    const al = db.prepare('SELECT carrera_id, curso_id FROM alumnos WHERE usuario_id=?').get(req.user.id);
    if (!al) return res.status(403).json({ error: 'Sin acceso' });
    const matchCarrera = r.carrera_id && al.carrera_id && r.carrera_id === al.carrera_id;
    const matchCurso = r.curso_id && al.curso_id && r.curso_id === al.curso_id;
    const sinRestriccion = !r.carrera_id && !r.curso_id;
    if (!matchCarrera && !matchCurso && !sinRestriccion) return res.status(403).json({ error: 'Sin acceso' });
  }
  res.set('Content-Type', r.mime_tipo||'application/octet-stream');
  res.set('Content-Disposition', `attachment; filename="${r.nombre_archivo}"`);
  res.send(Buffer.from(r.datos));
});

// DELETE: eliminación de archivos deshabilitada para proteger integridad de datos
app.delete('/api/repositorio/:id', auth(['director','docente']), (req, res) => {
  res.status(403).json({ error: 'La eliminación de archivos no está permitida' });
});

// ── NAUTILUS (carpetas de alumnos por carrera/año + PDF individual) ──────────
app.post('/api/nautilus/carpetas', auth(ADM), (req, res) => {
  try {
    const { carrera_id, seccion, anio } = req.body;
    if (!carrera_id || !anio) return res.status(400).json({ error: 'Carrera y año son obligatorios' });
    const carrera = db.prepare('SELECT id FROM carreras WHERE id=?').get(carrera_id);
    if (!carrera) return res.status(400).json({ error: 'Carrera inválida' });
    const id = 'ncp_'+Date.now()+'_'+Math.random().toString(36).slice(2,6);
    db.prepare('INSERT INTO nautilus_carpetas (id,carrera_id,seccion,anio,creado_por,fecha) VALUES (?,?,?,?,?,?)')
      .run(id, carrera_id, seccion ? String(seccion).trim() : null, parseInt(anio,10), req.user.id, nowStr());
    audit(req.user.id,'CREAR_CARPETA_NAUTILUS','nautilus_carpetas',id,{carrera_id,seccion,anio});
    res.json({ ok:true, id });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/nautilus/carpetas', auth(ADM), (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT c.id, c.carrera_id, ca.nombre as carrera_nombre, c.seccion, c.anio, c.fecha,
        (SELECT COUNT(*) FROM nautilus_alumnos a WHERE a.carpeta_id=c.id) as total_alumnos,
        (SELECT COUNT(*) FROM nautilus_alumnos a WHERE a.carpeta_id=c.id AND a.pdf_datos IS NOT NULL) as total_con_pdf
      FROM nautilus_carpetas c JOIN carreras ca ON ca.id=c.carrera_id
      ORDER BY c.fecha DESC
    `).all();
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/nautilus/carpetas/:id', auth(ADM), (req, res) => {
  try {
    const carpeta = db.prepare(`
      SELECT c.id, c.carrera_id, ca.nombre as carrera_nombre, c.seccion, c.anio, c.fecha
      FROM nautilus_carpetas c JOIN carreras ca ON ca.id=c.carrera_id WHERE c.id=?
    `).get(req.params.id);
    if (!carpeta) return res.status(404).json({ error: 'Carpeta no encontrada' });
    const alumnos = db.prepare(`
      SELECT id, nombre, apellido, cedula, orden, pdf_nombre, pdf_subido_en,
        (pdf_datos IS NOT NULL) as tiene_pdf
      FROM nautilus_alumnos WHERE carpeta_id=? ORDER BY orden, apellido, nombre
    `).all(req.params.id);
    res.json({ ...carpeta, alumnos });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/nautilus/carpetas/:id', auth(ADM), (req, res) => {
  try {
    const carpeta = db.prepare('SELECT id FROM nautilus_carpetas WHERE id=?').get(req.params.id);
    if (!carpeta) return res.status(404).json({ error: 'Carpeta no encontrada' });
    db.prepare('DELETE FROM nautilus_alumnos WHERE carpeta_id=?').run(req.params.id);
    db.prepare('DELETE FROM nautilus_carpetas WHERE id=?').run(req.params.id);
    audit(req.user.id,'ELIMINAR_CARPETA_NAUTILUS','nautilus_carpetas',req.params.id);
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/nautilus/carpetas/:id/importar-excel', auth(ADM), upload.single('archivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Sin archivo' });
    const carpeta = db.prepare('SELECT id FROM nautilus_carpetas WHERE id=?').get(req.params.id);
    if (!carpeta) return res.status(404).json({ error: 'Carpeta no encontrada' });

    const rows = await leerFilas(req.file.buffer);
    if (!rows.length) return res.status(400).json({ error: 'El archivo está vacío' });

    const header = rows[0].map(c => _normTxt(c));
    const iNombre = header.findIndex(c => c === 'nombre');
    const iApellido = header.findIndex(c => c === 'apellido');
    const iCedula = header.findIndex(c => c.includes('cedula'));
    if (iNombre < 0 || iApellido < 0) return res.status(400).json({ error: 'No se encontraron las columnas Nombre/Apellido en el archivo' });

    let orden = db.prepare('SELECT COALESCE(MAX(orden),0) as m FROM nautilus_alumnos WHERE carpeta_id=?').get(req.params.id).m;
    let insertados = 0;
    const insert = db.prepare('INSERT INTO nautilus_alumnos (id,carpeta_id,nombre,apellido,cedula,orden) VALUES (?,?,?,?,?,?)');
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      const nombre = String(row[iNombre]||'').trim();
      const apellido = String(row[iApellido]||'').trim();
      if (!nombre && !apellido) continue;
      const cedula = iCedula >= 0 ? String(row[iCedula]||'').trim() : '';
      orden++;
      const id = 'nal_'+Date.now()+'_'+Math.random().toString(36).slice(2,6)+'_'+i;
      insert.run(id, req.params.id, nombre, apellido, cedula || null, orden);
      insertados++;
    }
    audit(req.user.id,'IMPORTAR_EXCEL_NAUTILUS','nautilus_carpetas',req.params.id,{insertados});
    res.json({ ok:true, insertados });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/nautilus/alumnos/:id', auth(ADM), (req, res) => {
  try {
    const al = db.prepare('SELECT id FROM nautilus_alumnos WHERE id=?').get(req.params.id);
    if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
    const { nombre, apellido, cedula } = req.body;
    if (!nombre || !apellido) return res.status(400).json({ error: 'Nombre y apellido son obligatorios' });
    db.prepare('UPDATE nautilus_alumnos SET nombre=?, apellido=?, cedula=? WHERE id=?')
      .run(String(nombre).trim(), String(apellido).trim(), cedula ? String(cedula).trim() : null, req.params.id);
    audit(req.user.id,'EDITAR_ALUMNO_NAUTILUS','nautilus_alumnos',req.params.id);
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/nautilus/alumnos/:id', auth(ADM), (req, res) => {
  try {
    const al = db.prepare('SELECT id FROM nautilus_alumnos WHERE id=?').get(req.params.id);
    if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
    db.prepare('DELETE FROM nautilus_alumnos WHERE id=?').run(req.params.id);
    audit(req.user.id,'ELIMINAR_ALUMNO_NAUTILUS','nautilus_alumnos',req.params.id);
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/nautilus/alumnos/:id/pdf', auth(ADM), upload.single('pdf'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Sin archivo' });
    if (req.file.mimetype !== 'application/pdf') return res.status(400).json({ error: 'El archivo debe ser un PDF' });
    if (req.file.size > 15*1024*1024) return res.status(400).json({ error: 'El PDF no puede superar 15 MB' });
    const al = db.prepare('SELECT id FROM nautilus_alumnos WHERE id=?').get(req.params.id);
    if (!al) return res.status(404).json({ error: 'Alumno no encontrado' });
    db.prepare('UPDATE nautilus_alumnos SET pdf_nombre=?, pdf_datos=?, pdf_mime=?, pdf_subido_en=? WHERE id=?')
      .run(req.file.originalname, req.file.buffer, req.file.mimetype, nowStr(), req.params.id);
    audit(req.user.id,'SUBIR_PDF_NAUTILUS','nautilus_alumnos',req.params.id,{archivo:req.file.originalname});
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/nautilus/alumnos/:id/pdf', auth(ADM), (req, res) => {
  try {
    const al = db.prepare('SELECT pdf_nombre, pdf_datos, pdf_mime FROM nautilus_alumnos WHERE id=?').get(req.params.id);
    if (!al || !al.pdf_datos) return res.status(404).json({ error: 'Sin PDF adjunto' });
    res.set('Content-Type', al.pdf_mime||'application/pdf');
    res.set('Content-Disposition', `inline; filename="${al.pdf_nombre}"`);
    res.send(Buffer.from(al.pdf_datos));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/nautilus/carpetas/:id/descargar', auth(ADM), async (req, res) => {
  try {
    const carpeta = db.prepare(`
      SELECT c.id, ca.nombre as carrera_nombre, c.seccion, c.anio
      FROM nautilus_carpetas c JOIN carreras ca ON ca.id=c.carrera_id WHERE c.id=?
    `).get(req.params.id);
    if (!carpeta) return res.status(404).json({ error: 'Carpeta no encontrada' });
    const alumnos = db.prepare(`
      SELECT nombre, apellido, pdf_nombre, pdf_datos FROM nautilus_alumnos
      WHERE carpeta_id=? AND pdf_datos IS NOT NULL ORDER BY apellido, nombre
    `).all(req.params.id);
    if (!alumnos.length) return res.status(400).json({ error: 'La carpeta no tiene documentos para descargar' });

    const zipNombre = `${carpeta.carrera_nombre} ${carpeta.anio}${carpeta.seccion?(' '+carpeta.seccion):''}`.replace(/[\\/:*?"<>|]/g,'_');
    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', `attachment; filename="${zipNombre}.zip"`);
    const archive = archiver('zip', { zlib: { level: 9 } });
    archive.on('error', err => { console.error('Nautilus ZIP error:', err.message); res.status(500).end(); });
    archive.pipe(res);
    const usados = new Set();
    for (const al of alumnos) {
      let nombreArchivo = `${al.apellido} ${al.nombre}`.trim().replace(/[\\/:*?"<>|]/g,'_') + '.pdf';
      let base = nombreArchivo, n = 1;
      while (usados.has(nombreArchivo)) { nombreArchivo = base.replace(/\.pdf$/,'') + ` (${++n}).pdf`; }
      usados.add(nombreArchivo);
      archive.append(Buffer.from(al.pdf_datos), { name: nombreArchivo });
    }
    audit(req.user.id,'DESCARGAR_ZIP_NAUTILUS','nautilus_carpetas',req.params.id,{cantidad:alumnos.length});
    await archive.finalize();
  } catch(e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ── DOCUMENTOS (repositorio institucional tipo Drive) ─────────────────────────
app.get('/api/documento-carpetas', auth(), (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT c.id, c.nombre, c.fecha, (SELECT COUNT(*) FROM documentos d WHERE d.carpeta_id=c.id) as total_archivos
      FROM documento_carpetas c ORDER BY c.nombre
    `).all();
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/documento-carpetas', auth(ADM), (req, res) => {
  const { nombre } = req.body;
  if (!nombre || !nombre.trim()) return res.status(400).json({ error: 'Nombre de carpeta requerido' });
  try {
    const id = 'carp_' + Date.now();
    db.prepare('INSERT INTO documento_carpetas (id,nombre,creado_por) VALUES (?,?,?)').run(id, nombre.trim(), req.user.id);
    audit(req.user.id, 'CREAR_CARPETA_DOCUMENTOS', 'documento_carpetas', id, { nombre });
    res.json({ id, ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/documento-carpetas/:id', auth(ADM), (req, res) => {
  const { nombre } = req.body;
  if (!nombre || !nombre.trim()) return res.status(400).json({ error: 'Nombre requerido' });
  try {
    const r = db.prepare('UPDATE documento_carpetas SET nombre=? WHERE id=?').run(nombre.trim(), req.params.id);
    if (!r.changes) return res.status(404).json({ error: 'Carpeta no encontrada' });
    audit(req.user.id, 'RENOMBRAR_CARPETA_DOCUMENTOS', 'documento_carpetas', req.params.id, { nombre });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
// Descargar carpeta completa como ZIP (Node built-in zlib, sin dependencias externas)
app.get('/api/documento-carpetas/:id/descargar', auth(), (req, res) => {
  try {
    const carpeta = db.prepare('SELECT * FROM documento_carpetas WHERE id=?').get(req.params.id);
    if (!carpeta) return res.status(404).json({ error: 'Carpeta no encontrada' });
    const docs = db.prepare('SELECT nombre_archivo, datos, mime_tipo FROM documentos WHERE carpeta_id=?').all(req.params.id);
    if (!docs.length) return res.status(404).json({ error: 'La carpeta está vacía' });

    const zlib = require('zlib');

    // Construir ZIP en memoria (formato PKZIP, deflate por archivo)
    const parts = [];
    const centralDir = [];
    let offset = 0;

    // Evitar nombres duplicados
    const usados = {};
    for (const doc of docs) {
      let nombre = doc.nombre_archivo || 'archivo';
      if (usados[nombre]) { const ext = nombre.lastIndexOf('.'); usados[nombre]++; nombre = ext>=0 ? nombre.slice(0,ext)+'_'+usados[nombre]+nombre.slice(ext) : nombre+'_'+usados[nombre]; } else usados[nombre] = 1;

      const data   = Buffer.isBuffer(doc.datos) ? doc.datos : Buffer.from(doc.datos);
      const compr  = zlib.deflateRawSync(data, { level: 6 });
      const useCompr = compr.length < data.length;
      const fileData = useCompr ? compr : data;
      const method   = useCompr ? 8 : 0;  // 8=deflate, 0=stored

      // CRC-32
      let crc = 0xFFFFFFFF;
      for (let i = 0; i < data.length; i++) {
        crc ^= data[i];
        for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (crc & 1 ? 0xEDB88320 : 0);
      }
      crc = (crc ^ 0xFFFFFFFF) >>> 0;

      const nameBytes = Buffer.from(nombre, 'utf8');
      const now = new Date();
      const dosDate = ((now.getFullYear()-1980)<<9)|((now.getMonth()+1)<<5)|now.getDate();
      const dosTime = (now.getHours()<<11)|(now.getMinutes()<<5)|(now.getSeconds()>>1);

      // Local file header
      const localHeader = Buffer.alloc(30 + nameBytes.length);
      localHeader.writeUInt32LE(0x04034b50, 0);   // signature
      localHeader.writeUInt16LE(20, 4);             // version needed
      localHeader.writeUInt16LE(0x800, 6);          // flags (UTF-8)
      localHeader.writeUInt16LE(method, 8);
      localHeader.writeUInt16LE(dosTime, 10);
      localHeader.writeUInt16LE(dosDate, 12);
      localHeader.writeUInt32LE(crc, 14);
      localHeader.writeUInt32LE(fileData.length, 18);
      localHeader.writeUInt32LE(data.length, 22);
      localHeader.writeUInt16LE(nameBytes.length, 26);
      localHeader.writeUInt16LE(0, 28);
      nameBytes.copy(localHeader, 30);

      parts.push(localHeader, fileData);

      // Central directory entry
      const cdEntry = Buffer.alloc(46 + nameBytes.length);
      cdEntry.writeUInt32LE(0x02014b50, 0);  // signature
      cdEntry.writeUInt16LE(20, 4);           // version made by
      cdEntry.writeUInt16LE(20, 6);           // version needed
      cdEntry.writeUInt16LE(0x800, 8);        // flags
      cdEntry.writeUInt16LE(method, 10);
      cdEntry.writeUInt16LE(dosTime, 12);
      cdEntry.writeUInt16LE(dosDate, 14);
      cdEntry.writeUInt32LE(crc, 16);
      cdEntry.writeUInt32LE(fileData.length, 20);
      cdEntry.writeUInt32LE(data.length, 24);
      cdEntry.writeUInt16LE(nameBytes.length, 28);
      cdEntry.writeUInt16LE(0, 30);  // extra
      cdEntry.writeUInt16LE(0, 32);  // comment
      cdEntry.writeUInt16LE(0, 34);  // disk start
      cdEntry.writeUInt16LE(0, 36);  // int attrib
      cdEntry.writeUInt32LE(0, 38);  // ext attrib
      cdEntry.writeUInt32LE(offset, 42);  // local header offset
      nameBytes.copy(cdEntry, 46);
      centralDir.push(cdEntry);

      offset += localHeader.length + fileData.length;
    }

    const cdBuffer = Buffer.concat(centralDir);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(centralDir.length, 8);
    eocd.writeUInt16LE(centralDir.length, 10);
    eocd.writeUInt32LE(cdBuffer.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    const zip = Buffer.concat([...parts, cdBuffer, eocd]);
    const nombreZip = (carpeta.nombre || 'carpeta').replace(/[^a-zA-Z0-9áéíóúÁÉÍÓÚñÑ _-]/g, '_');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(nombreZip)}.zip"`);
    audit(req.user.id, 'DESCARGAR_CARPETA_ZIP', 'documento_carpetas', req.params.id, { nombre: carpeta.nombre, archivos: docs.length });
    res.send(zip);
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/documento-carpetas/:id', auth(ADM), (req, res) => {
  try {
    const docs = db.prepare('SELECT COUNT(*) n FROM documentos WHERE carpeta_id=?').get(req.params.id).n;
    db.prepare('DELETE FROM documentos WHERE carpeta_id=?').run(req.params.id);
    db.prepare('DELETE FROM documento_carpetas WHERE id=?').run(req.params.id);
    audit(req.user.id, 'ELIMINAR_CARPETA_DOCUMENTOS', 'documento_carpetas', req.params.id, { archivos_eliminados: docs });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
// ── DOCUMENTOS INSTITUCIONALES ────────────────────────────────────────────────
app.get('/api/doc-institucionales', auth(ADM), (req, res) => {
  try {
    const rows = db.prepare(`SELECT id,tipo,numero,fecha_emision,asunto,institucion,nombre_archivo,mime_tipo,tamano,subido_por,creado_en FROM doc_institucionales ORDER BY fecha_emision DESC`).all();
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/doc-institucionales', auth(ADM), upload.single('archivo'), (req, res) => {
  try {
    const { tipo, numero, fecha_emision, asunto, institucion } = req.body;
    if (!tipo||!numero||!fecha_emision||!asunto||!institucion) return res.status(400).json({ error: 'Faltan campos obligatorios' });
    const id = uid();
    const archivo = req.file;
    db.prepare(`INSERT INTO doc_institucionales (id,tipo,numero,fecha_emision,asunto,institucion,nombre_archivo,datos,mime_tipo,tamano,subido_por) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, tipo, numero, fecha_emision, asunto, institucion,
        archivo?.originalname||null, archivo?.buffer||null, archivo?.mimetype||null, archivo?.size||null, req.user.id);
    audit(req.user.id, 'CREAR_DOC_INSTITUCIONAL', 'doc_institucionales', id, { tipo, numero, asunto });
    res.json({ id });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/doc-institucionales/:id/archivo', auth(ADM), (req, res) => {
  try {
    const d = db.prepare('SELECT nombre_archivo, datos, mime_tipo FROM doc_institucionales WHERE id=?').get(req.params.id);
    if (!d||!d.datos) return res.status(404).json({ error: 'Sin archivo' });
    res.setHeader('Content-Type', d.mime_tipo||'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(d.nombre_archivo||'documento')}"`);
    res.send(d.datos);
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/doc-institucionales/:id', auth(ADM), (req, res) => {
  try {
    const r = db.prepare('DELETE FROM doc_institucionales WHERE id=?').run(req.params.id);
    if (!r.changes) return res.status(404).json({ error: 'No encontrado' });
    audit(req.user.id, 'ELIMINAR_DOC_INSTITUCIONAL', 'doc_institucionales', req.params.id, {});
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/documentos', auth(), (req, res) => {
  try {
    const { carpeta_id } = req.query;
    let where = '';
    const params = [];
    if (carpeta_id) { where = 'WHERE d.carpeta_id=?'; params.push(carpeta_id); }
    const rows = db.prepare(`
      SELECT d.id, d.nombre_archivo, d.mime_tipo, d.tamano, d.categoria, d.descripcion, d.fecha, d.carpeta_id,
        u.nombre as subido_por_nombre, u.apellido as subido_por_apellido
      FROM documentos d LEFT JOIN usuarios u ON d.subido_por=u.id
      ${where}
      ORDER BY d.fecha DESC
    `).all(...params);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/documentos', auth(ADM), upload.single('archivo'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Archivo requerido' });
  try {
    const id = 'doc_' + Date.now();
    db.prepare('INSERT INTO documentos (id,nombre_archivo,datos,mime_tipo,tamano,categoria,descripcion,subido_por,carpeta_id) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, req.file.originalname, req.file.buffer, req.file.mimetype, req.file.size, req.body.categoria||null, req.body.descripcion||null, req.user.id, req.body.carpeta_id||null);
    audit(req.user.id, 'SUBIR_DOCUMENTO', 'documentos', id, { nombre: req.file.originalname });
    res.json({ id, ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/documentos/:id/descargar', auth(), (req, res) => {
  const d = db.prepare('SELECT * FROM documentos WHERE id=?').get(req.params.id);
  if (!d) return res.status(404).json({ error: 'Documento no encontrado' });
  res.setHeader('Content-Type', d.mime_tipo || 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(d.nombre_archivo)}"`);
  res.send(d.datos);
});
app.get('/api/documentos/:id/ver', auth(), (req, res) => {
  const d = db.prepare('SELECT id,nombre_archivo,datos,mime_tipo FROM documentos WHERE id=?').get(req.params.id);
  if (!d) return res.status(404).json({ error: 'Documento no encontrado' });
  const mime = d.mime_tipo || 'application/octet-stream';
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(d.nombre_archivo)}"`);
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.send(d.datos);
});
app.put('/api/documentos/:id/mover', auth(ADM), (req, res) => {
  try {
    db.prepare('UPDATE documentos SET carpeta_id=? WHERE id=?').run(req.body.carpeta_id||null, req.params.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/documentos/:id', auth(ADM), (req, res) => {
  try {
    const d = db.prepare('SELECT nombre_archivo FROM documentos WHERE id=?').get(req.params.id);
    if (!d) return res.status(404).json({ error: 'Documento no encontrado' });
    db.prepare('DELETE FROM documentos WHERE id=?').run(req.params.id);
    audit(req.user.id, 'ELIMINAR_DOCUMENTO', 'documentos', req.params.id, { nombre: d.nombre_archivo });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── FORMULARIOS (tipo Google Forms) ───────────────────────────────────────────
app.get('/api/formularios', auth(ADM), (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT f.*, (SELECT COUNT(*) FROM formulario_respuestas r WHERE r.formulario_id=f.id) as total_respuestas
      FROM formularios f ORDER BY f.fecha_creacion DESC
    `).all();
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/formularios', auth(ADM), (req, res) => {
  const { titulo, descripcion } = req.body;
  if (!titulo) return res.status(400).json({ error: 'Título requerido' });
  try {
    const id = 'form_' + Date.now();
    db.prepare('INSERT INTO formularios (id,titulo,descripcion,creado_por) VALUES (?,?,?,?)').run(id, titulo, descripcion||null, req.user.id);
    audit(req.user.id, 'CREAR_FORMULARIO', 'formularios', id, { titulo });
    res.json({ id, ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/formularios/:id', auth(ADM), (req, res) => {
  const f = db.prepare('SELECT * FROM formularios WHERE id=?').get(req.params.id);
  if (!f) return res.status(404).json({ error: 'Formulario no encontrado' });
  const preguntas = db.prepare('SELECT * FROM formulario_preguntas WHERE formulario_id=? ORDER BY orden').all(req.params.id);
  res.json({ ...f, preguntas: preguntas.map(p => ({ ...p, opciones: p.opciones ? JSON.parse(p.opciones) : [] })) });
});
app.put('/api/formularios/:id', auth(ADM), (req, res) => {
  const { titulo, descripcion, activo } = req.body;
  const f = db.prepare('SELECT id FROM formularios WHERE id=?').get(req.params.id);
  if (!f) return res.status(404).json({ error: 'Formulario no encontrado' });
  try {
    const sets = []; const vals = [];
    if (titulo !== undefined) { sets.push('titulo=?'); vals.push(titulo); }
    if (descripcion !== undefined) { sets.push('descripcion=?'); vals.push(descripcion); }
    if (activo !== undefined) { sets.push('activo=?'); vals.push(activo ? 1 : 0); }
    if (sets.length) { vals.push(req.params.id); db.prepare(`UPDATE formularios SET ${sets.join(',')} WHERE id=?`).run(...vals); }
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/formularios/:id', auth(ADM), (req, res) => {
  try {
    const respIds = db.prepare('SELECT id FROM formulario_respuestas WHERE formulario_id=?').all(req.params.id).map(r=>r.id);
    respIds.forEach(rid => db.prepare('DELETE FROM formulario_respuesta_valores WHERE respuesta_id=?').run(rid));
    db.prepare('DELETE FROM formulario_respuestas WHERE formulario_id=?').run(req.params.id);
    db.prepare('DELETE FROM formulario_preguntas WHERE formulario_id=?').run(req.params.id);
    db.prepare('DELETE FROM formularios WHERE id=?').run(req.params.id);
    audit(req.user.id, 'ELIMINAR_FORMULARIO', 'formularios', req.params.id, {});
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/formularios/:id/preguntas', auth(ADM), (req, res) => {
  const { tipo, texto_pregunta, opciones, requerida } = req.body;
  if (!['texto','opcion_multiple'].includes(tipo)) return res.status(400).json({ error: 'Tipo de pregunta inválido' });
  if (!texto_pregunta) return res.status(400).json({ error: 'El texto de la pregunta es requerido' });
  if (tipo === 'opcion_multiple' && (!Array.isArray(opciones) || opciones.filter(o=>o&&o.trim()).length < 2)) {
    return res.status(400).json({ error: 'Opción múltiple requiere al menos 2 opciones' });
  }
  try {
    const maxOrden = db.prepare('SELECT COALESCE(MAX(orden),-1) m FROM formulario_preguntas WHERE formulario_id=?').get(req.params.id).m;
    const id = 'preg_' + Date.now() + '_' + Math.random().toString(36).slice(2,5);
    db.prepare('INSERT INTO formulario_preguntas (id,formulario_id,orden,tipo,texto_pregunta,opciones,requerida) VALUES (?,?,?,?,?,?,?)')
      .run(id, req.params.id, maxOrden+1, tipo, texto_pregunta, tipo==='opcion_multiple'?JSON.stringify(opciones.filter(o=>o&&o.trim())):null, requerida?1:0);
    res.json({ id, ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/formularios/:fid/preguntas/:pid', auth(ADM), (req, res) => {
  const { tipo, texto_pregunta, opciones, requerida } = req.body;
  try {
    db.prepare('UPDATE formulario_preguntas SET tipo=?,texto_pregunta=?,opciones=?,requerida=? WHERE id=? AND formulario_id=?')
      .run(tipo, texto_pregunta, tipo==='opcion_multiple'&&Array.isArray(opciones)?JSON.stringify(opciones.filter(o=>o&&o.trim())):null, requerida?1:0, req.params.pid, req.params.fid);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/formularios/:fid/preguntas/:pid', auth(ADM), (req, res) => {
  try {
    db.prepare('DELETE FROM formulario_respuesta_valores WHERE pregunta_id=?').run(req.params.pid);
    db.prepare('DELETE FROM formulario_preguntas WHERE id=? AND formulario_id=?').run(req.params.pid, req.params.fid);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/formularios/:id/respuestas', auth(ADM), (req, res) => {
  try {
    const preguntas = db.prepare('SELECT id, texto_pregunta, orden FROM formulario_preguntas WHERE formulario_id=? ORDER BY orden').all(req.params.id);
    const respuestas = db.prepare('SELECT id, fecha FROM formulario_respuestas WHERE formulario_id=? ORDER BY fecha DESC').all(req.params.id);
    const valores = db.prepare(`
      SELECT v.respuesta_id, v.pregunta_id, v.valor FROM formulario_respuesta_valores v
      JOIN formulario_respuestas r ON v.respuesta_id=r.id WHERE r.formulario_id=?
    `).all(req.params.id);
    const porRespuesta = {};
    valores.forEach(v => { (porRespuesta[v.respuesta_id]=porRespuesta[v.respuesta_id]||{})[v.pregunta_id]=v.valor; });
    const filas = respuestas.map(r => ({ id: r.id, fecha: r.fecha, valores: porRespuesta[r.id]||{} }));
    res.json({ preguntas, respuestas: filas });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/formularios/:id/exportar-excel', auth(ADM), async (req, res) => {
  try {
    const f = db.prepare('SELECT titulo FROM formularios WHERE id=?').get(req.params.id);
    if (!f) return res.status(404).json({ error: 'Formulario no encontrado' });
    const preguntas = db.prepare('SELECT id, texto_pregunta, orden FROM formulario_preguntas WHERE formulario_id=? ORDER BY orden').all(req.params.id);
    const respuestas = db.prepare('SELECT id, fecha FROM formulario_respuestas WHERE formulario_id=? ORDER BY fecha DESC').all(req.params.id);
    const valores = db.prepare(`
      SELECT v.respuesta_id, v.pregunta_id, v.valor FROM formulario_respuesta_valores v
      JOIN formulario_respuestas r ON v.respuesta_id=r.id WHERE r.formulario_id=?
    `).all(req.params.id);
    const porRespuesta = {};
    valores.forEach(v => { (porRespuesta[v.respuesta_id]=porRespuesta[v.respuesta_id]||{})[v.pregunta_id]=v.valor; });
    const header = ['Fecha', ...preguntas.map(p => p.texto_pregunta)];
    const rows = respuestas.map(r => [
      (r.fecha||'').slice(0,16),
      ...preguntas.map(p => porRespuesta[r.id]?.[p.id] || '')
    ]);
    const anchos = header.map((h, i) => Math.min(Math.max(Math.max(h.length, ...rows.map(r => String(r[i]||'').length)) + 2, 12), 50));
    const buf = await excelBuffer([{ nombre: 'Respuestas', encabezados: header, matriz: rows, anchos, color: 'FF166534' }]);
    const nombre = (f.titulo||'formulario').replace(/[^a-zA-Z0-9áéíóúÁÉÍÓÚñÑ _-]/g,'_');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(nombre)}_respuestas.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── FORMULARIOS: acceso público (sin login) ───────────────────────────────────
app.get('/pub/formularios/:id', (req, res) => {
  const f = db.prepare('SELECT id, titulo, descripcion, activo FROM formularios WHERE id=?').get(req.params.id);
  if (!f) return res.status(404).json({ error: 'Formulario no encontrado' });
  if (!f.activo) return res.status(403).json({ error: 'Este formulario ya no está aceptando respuestas' });
  const preguntas = db.prepare('SELECT id, orden, tipo, texto_pregunta, opciones, requerida FROM formulario_preguntas WHERE formulario_id=? ORDER BY orden').all(req.params.id);
  res.json({ ...f, preguntas: preguntas.map(p => ({ ...p, opciones: p.opciones ? JSON.parse(p.opciones) : [] })) });
});
app.post('/pub/formularios/:id/responder', (req, res) => {
  const f = db.prepare('SELECT id, activo FROM formularios WHERE id=?').get(req.params.id);
  if (!f) return res.status(404).json({ error: 'Formulario no encontrado' });
  if (!f.activo) return res.status(403).json({ error: 'Este formulario ya no está aceptando respuestas' });
  const { respuestas } = req.body;
  if (!respuestas || typeof respuestas !== 'object') return res.status(400).json({ error: 'Respuestas inválidas' });
  try {
    const preguntas = db.prepare('SELECT id, requerida FROM formulario_preguntas WHERE formulario_id=?').all(req.params.id);
    for (const p of preguntas) {
      if (p.requerida && !String(respuestas[p.id]||'').trim()) {
        return res.status(400).json({ error: 'Faltan responder preguntas obligatorias' });
      }
    }
    const rid = 'resp_' + Date.now();
    db.prepare('INSERT INTO formulario_respuestas (id,formulario_id) VALUES (?,?)').run(rid, req.params.id);
    const insVal = db.prepare('INSERT INTO formulario_respuesta_valores (id,respuesta_id,pregunta_id,valor) VALUES (?,?,?,?)');
    const idsPreguntas = new Set(preguntas.map(p => String(p.id)));
    Object.entries(respuestas).forEach(([pid, valor], i) => {
      if (!idsPreguntas.has(String(pid))) return; // solo se guardan respuestas a preguntas de ESTE formulario
      const limpio = neutralizarHTML(valor, 2000).trim(); // texto de afuera: nada que arme código en el panel
      if (limpio) insVal.run('rv_'+Date.now()+'_'+i, rid, pid, limpio);
    });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.use((err, req, res, next) => {
  console.error('Error no manejado:', err.message);
  try { audit('sistema', 'ERROR', req.path, null, { error: err.message, method: req.method }); } catch {}
  res.status(500).json({ error: 'Error interno del servidor: ' + err.message });
});

// ── ÍNDICES ADICIONALES PARA PERFORMANCE ────────────────────────────────────
// (se ejecutan al inicio, no destructivos)
try {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_notas_asig_alumno ON notas(asignacion_id, alumno_id);
    CREATE INDEX IF NOT EXISTS idx_asistencia_fecha_asig ON asistencia(fecha, asignacion_id);
    CREATE INDEX IF NOT EXISTS idx_pagos_alumno_periodo ON pagos(alumno_id, periodo_id);
    CREATE INDEX IF NOT EXISTS idx_honorarios_docente_fecha ON honorarios(docente_id, fecha);
    CREATE INDEX IF NOT EXISTS idx_alumnos_carrera ON alumnos(carrera_id);
    CREATE INDEX IF NOT EXISTS idx_alumnos_curso ON alumnos(curso_id);
    CREATE INDEX IF NOT EXISTS idx_alumnos_estado ON alumnos(estado);
    CREATE INDEX IF NOT EXISTS idx_alumnos_apellido ON alumnos(apellido);
    CREATE INDEX IF NOT EXISTS idx_usuarios_ci ON usuarios(ci);
  `);
} catch {}

// ── MIGRACIÓN: inscripciones web pendientes → grupo aparte «Inscripción 2027» (2026-11-18, orden del director) ───────
// Quienes se anotaron por el formulario web y siguen pendientes son interesados, no alumnos: pasan al espacio
// "Inscripción 2027" en vez de darse de alta ahora. Solo toca las PENDIENTES del formulario web (las ya aprobadas o
// rechazadas del 2.º semestre 2026 quedan como están). Una sola vez.
try {
  if (!db.prepare("SELECT 1 FROM configuracion WHERE clave='mig_insc2027_pendientes_20261118'").get()) {
    const r = db.prepare("UPDATE solicitudes_registro SET tipo='inscripcion_2027' WHERE estado='pendiente' AND tipo='formulario_web'").run();
    db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor,descripcion) VALUES ('mig_insc2027_pendientes_20261118',?,'Migración: inscripciones web pendientes pasadas al grupo Inscripción 2027')").run(String(r.changes));
    console.log(`[Migración] Inscripción 2027: ${r.changes} inscripción(es) web pendiente(s) pasada(s) al grupo aparte ✓`);
  }
} catch (e) { console.warn('[Migración] Inscripción 2027:', e.message); }

// ── MIGRACIÓN: borrar «Introducción a la Enfermería» (ENF-117, 2.º semestre) — pedido del director (2026-12-07) ──
// Una sola vez. Antes de tocar nada: copia de la base en backups/ (nombre que la rotación no borra). Después, en una
// sola transacción: a los pagos de examen cargados sobre esta materia se les quita solo el vínculo con la asignación
// (monto, recibo y estado no cambian, y queda anotado en su historial) y se borra la materia con la cascada de la app.
// Si alguna nota tiene puntaje, NO borra nada y lo deja en el log.
try {
  const MIG = 'mig_borrar_intro_enfermeria_20261207';
  const MAT = 'm_enf_s2_intro';
  if (!db.prepare("SELECT 1 FROM configuracion WHERE clave=?").get(MIG)) {
    const asigs = db.prepare('SELECT id FROM asignaciones WHERE materia_id=?').all(MAT).map(a => a.id);
    const materia = db.prepare('SELECT id FROM materias WHERE id=?').get(MAT);
    if (!materia && asigs.length === 0) {
      db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor,descripcion) VALUES (?,'1','Migración: materia Introducción a la Enfermería ya no existe')").run(MIG);
    } else {
      const ph = asigs.map(() => '?').join(',');
      const cuenta = (sql) => asigs.length ? db.prepare(sql.replace('__IN__', `(${ph})`)).get(...asigs).n : 0;
      const cols = ['tp1','tp2','tp3','tp4','tp5','parcial','parcial_recuperatorio','final_ord','final_recuperatorio','complementario','extraordinario','puntaje_total'];
      const conNota = cuenta(`SELECT COUNT(*) n FROM notas WHERE asignacion_id IN __IN__ AND (${cols.map(c => `CAST(COALESCE(${c},0) AS REAL) <> 0`).join(' OR ')})`);
      if (conNota > 0) {
        console.warn(`[Migración] Introducción a la Enfermería: NO se borra (notas con puntaje: ${conNota})`);
      } else {
        const fecha = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const copia = path.join(BACKUP_DIR, `ITS_pre_borrado_intro_enf_${fecha}.db`);
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
        db.pragma('wal_checkpoint(TRUNCATE)');
        fs.copyFileSync(DB_PATH, copia);
        db.transaction(() => {
          const pagos = asigs.length ? db.prepare(`SELECT id, nro_recibo, asignacion_id, estado FROM pagos WHERE asignacion_id IN (${ph})`).all(...asigs) : [];
          for (const p of pagos) {
            db.prepare('UPDATE pagos SET asignacion_id=NULL WHERE id=?').run(p.id);
            registrarHistorial(db, { pago_id: p.id, nro_recibo: p.nro_recibo, usuario_id: null, accion: 'editado', campo: 'asignacion_id', antes: p.asignacion_id, despues: null, motivo: 'Materia Introducción a la Enfermería eliminada (no corresponde al plan)' });
            console.log(`[Migración] Pago ${p.nro_recibo || p.id} (${p.estado}) queda sin materia`);
          }
          // Otras tablas que apuntan a la materia o a la asignación y que la cascada no limpia (si quedara una fila, no se podría borrar)
          for (const id of asigs) {
            for (const t of ['reemplazos', 'solicitudes_alumno', 'informes_asistencia', 'extraordinarios_pendientes']) db.prepare(`DELETE FROM ${t} WHERE asignacion_id=?`).run(id);
          }
          for (const t of ['actividades', 'repositorio']) db.prepare(`DELETE FROM ${t} WHERE materia_id=?`).run(MAT);
          asigs.forEach(id => eliminarAsignacionCascada(id));
          db.prepare('DELETE FROM materias WHERE id=?').run(MAT);
          db.prepare("INSERT OR IGNORE INTO configuracion (clave,valor,descripcion) VALUES (?,'1','Migración: materia Introducción a la Enfermería borrada')").run(MIG);
        })();
        console.log(`[Migración] Introducción a la Enfermería borrada ✓ (copia previa: ${copia})`);
      }
    }
  }
} catch (e) { console.warn('[Migración] Introducción a la Enfermería:', e.message); }

// ── REGISTRO PÚBLICO VÍA QR ──────────────────────────────────────────────────
const pubLimiter = rateLimit({ windowMs: 60*1000, max: 80 });
app.use('/pub', pubLimiter);

// ── REGISTRO DIRECTO QR — nuevo alumno (crea cuenta activa + WA) ──────────────
app.post('/pub/registro-directo', async (req, res) => {
  const { nombre, apellido, ci, telefono, carrera_id, anio, division } = limpiarPersona(req.body);
  if (!nombre?.trim() || !apellido?.trim()) return res.status(400).json({ error: 'Nombre y apellido son obligatorios' });
  if (!ci || String(ci).replace(/\D/g,'').length < 5) return res.status(400).json({ error: 'Ingresá tu número de cédula' });
  if (!telefono || String(telefono).replace(/\D/g,'').length < 7) return res.status(400).json({ error: 'El número de teléfono es obligatorio' });
  if (!carrera_id) return res.status(400).json({ error: 'Seleccioná tu carrera' });
  if (!anio) return res.status(400).json({ error: 'Seleccioná tu año' });
  const ciNorm = String(ci).replace(/\D/g,'');
  try {
    // Verificar CI duplicado
    const existCI = db.prepare('SELECT a.nombre, a.apellido FROM alumnos a WHERE a.ci=?').get(ciNorm);
    if (existCI) return res.status(409).json({ error: 'Ya figurás como alumno/a del ITS con esa cédula. Usá la opción "Ya soy alumno/a" para recibir tus datos de acceso.', duplicate: true });
    // Verificar nombre duplicado
    const normStr = s => (s||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9]/g,'');
    const existNom = db.prepare('SELECT id FROM alumnos WHERE lower(nombre)=? AND lower(apellido)=? LIMIT 1').get(normStr(nombre.trim()), normStr(apellido.trim()));
    if (existNom) return res.status(409).json({ error: 'Ya existe un alumno con ese nombre. Si ya sos alumno/a usá la opción "Ya soy alumno/a" para recibir tus datos de acceso.', duplicate: true });
    const carrera = db.prepare('SELECT id, nombre FROM carreras WHERE id=?').get(carrera_id);
    if (!carrera) return res.status(400).json({ error: 'Carrera no válida' });
    // Buscar curso para el año indicado (con sección específica si viene)
    const curso = division
      ? db.prepare('SELECT id FROM cursos WHERE carrera_id=? AND anio=? AND division=? AND activo=1 LIMIT 1').get(carrera_id, parseInt(anio), division)
      : db.prepare('SELECT id FROM cursos WHERE carrera_id=? AND anio=? AND activo=1 ORDER BY division LIMIT 1').get(carrera_id, parseInt(anio));
    // Generar email/usuario
    const norm = s => (s||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9]/g,'');
    let email = emailAlumnoGenerado(nombre.trim(), apellido.trim(), ciNorm, '');
    const uid2 = 'u_' + Date.now() + '_' + Math.random().toString(36).slice(2,5);
    const aid  = 'a_' + Date.now() + '_' + Math.random().toString(36).slice(2,5);
    const fechaHoy = new Date().toISOString().slice(0,10);
    // Crear usuario
    db.prepare('INSERT INTO usuarios (id,nombre,apellido,email,password_hash,ci,rol,activo) VALUES (?,?,?,?,?,?,?,1)')
      .run(uid2, nombre.trim(), apellido.trim(), email, ciNorm, ciNorm, 'alumno');
    // Crear alumno activo
    db.prepare('INSERT INTO alumnos (id,nombre,apellido,ci,telefono,carrera_id,curso_id,estado,usuario_id,fecha_ingreso) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(aid, nombre.trim(), apellido.trim(), ciNorm, telefono, carrera_id, curso?.id||null, 'Activo', uid2, fechaHoy);
    // Crear notas vacías para materias del curso
    if (curso?.id) {
      const periodo = db.prepare('SELECT id FROM periodos WHERE activo=1').get();
      const asigs = db.prepare('SELECT id FROM asignaciones WHERE curso_id=?').all(curso.id);
      for (const asig of asigs) {
        try { db.prepare('INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,?)').run('n_'+Date.now()+'_'+Math.random().toString(36).slice(2,4), aid, asig.id, 'Pendiente'); } catch {}
      }
    }
    audit('sistema_publico', 'REGISTRO_DIRECTO_QR', 'alumnos', aid, { nombre: nombre.trim(), apellido: apellido.trim(), ci: ciNorm, carrera_id });
    // Enviar WhatsApp
    enviarBienvenidaQR(telefono, (nombre.trim()+' '+apellido.trim()), email, ciNorm);
    res.json({ ok: true, email, nombre: nombre.trim() });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/pub/institucion', (req, res) => {
  // La tabla se llama `institucion` (singular); con `instituciones` daba error 500 y el logo del QR nunca aparecía.
  let inst = null;
  try { inst = db.prepare('SELECT nombre, logo_base64 FROM institucion WHERE id=1').get(); } catch {}
  res.json({ nombre: (inst && inst.nombre) || 'ITS Santísima Trinidad', logo_base64: (inst && inst.logo_base64) || null });
});

app.get('/pub/carreras', (req, res) => {
  // Solo carreras con al menos una sección (curso) cargada — evita mostrar la
  // estructura "espejo" de una sede todavía sin operar (ej. Cerro Corá, sede 'cc',
  // que ya tiene carreras/materias precargadas pero cero secciones reales). Sin este
  // filtro, cada carrera aparecía duplicada en el selector del QR público y los
  // alumnos que elegían la copia vacía se quedaban sin poder avanzar en el formulario.
  const rows = db.prepare(`
    SELECT c.id, c.nombre, c.codigo FROM carreras c
    WHERE c.activa=1 AND EXISTS (SELECT 1 FROM cursos cu WHERE cu.carrera_id=c.id AND cu.activo=1)
    ORDER BY c.nombre`).all();
  res.json(rows);
});

app.get('/pub/carrera/:id', (req, res) => {
  const c = db.prepare('SELECT id, nombre, codigo FROM carreras WHERE id=?').get(req.params.id);
  if (!c) return res.status(404).json({ error: 'Carrera no encontrada' });
  res.json(c);
});

app.get('/pub/carrera/:id/cursos', (req, res) => {
  const cursos = db.prepare(`
    SELECT id, anio, division, turno
    FROM cursos WHERE carrera_id=? AND activo=1
    ORDER BY anio, division
  `).all(req.params.id);
  res.json(cursos);
});

// ── RUTAS PÚBLICAS CERRADAS (2026-11-18, orden del director) ─────────────────────────────────────────────────────
// Se quitaron GET /pub/carrera/:id/alumnos, POST /pub/alumno/completar y GET /pub/buscar-alumno: eran públicas (sin sesión) y
// devolvían cédula y teléfono de los alumnos o permitían modificar la ficha de cualquiera con solo su id. Ninguna página las usa:
// el QR usa /pub/registro-directo (alumno nuevo) y /pub/alumno/reenviar-credenciales (ya soy alumno/a).


// ── QR "YA SOY ALUMNO/A — QUIERO MIS DATOS OTRA VEZ" ─────────────────────────
// La persona escribe nombre, apellido y cédula; si coinciden con una ficha de alumno se le reenvía por WhatsApp su
// usuario y contraseña, SIEMPRE al número que figura en la ficha (nunca a uno que escriba otra persona). Solo si la
// ficha no tiene teléfono se pide uno y se guarda en la ficha. Si la ficha no tiene usuario del sistema todavía, se deja
// un pedido de "Incorporación Académica" para que Dirección lo habilite. No devuelve ningún dato personal salvo el
// final del número y el primer nombre. Límites: 60 intentos / 15 min por IP (el instituto comparte wifi: muchos alumnos
// escanean el QR desde la misma IP) y 3 envíos / hora por cédula (el tope que de verdad frena el abuso).
const credLimiterIp = rateLimit({ windowMs: 15*60*1000, max: 60, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Demasiados intentos. Esperá unos minutos e intentá de nuevo, o consultá en la Secretaría del ITS.' } });
const _credPorCi = new Map(); // cédula → marcas de tiempo de los envíos de la última hora
app.post('/pub/alumno/reenviar-credenciales', credLimiterIp, async (req, res) => {
  const tokens = s => String(s||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9 ]/g,' ')
    .split(/\s+/).filter(t => t.length >= 2);
  const { nombre, apellido, ci, telefono } = limpiarPersona(req.body);
  const ciNorm = String(ci||'').replace(/\D/g,'');
  const tipeado = [...tokens(nombre), ...tokens(apellido)];
  if (!tokens(nombre).length || !tokens(apellido).length) return res.status(400).json({ error: 'Ingresá tu nombre y tu apellido.' });
  if (ciNorm.length < 5) return res.status(400).json({ error: 'Ingresá tu número de cédula.' });
  const NO_ENCONTRADO = { error: 'No encontramos un alumno con esos datos. Revisá que el nombre, el apellido y la cédula estén bien escritos, o consultá en la Secretaría del ITS.' };
  try {
    const cand = db.prepare(`SELECT a.id, a.nombre, a.apellido, a.telefono, a.estado, a.carrera_id, a.usuario_id,
        u.nombre AS u_nombre, u.apellido AS u_apellido, u.email AS u_email, u.activo AS u_activo, u.rol AS u_rol
      FROM alumnos a LEFT JOIN usuarios u ON a.usuario_id=u.id
      WHERE (a.ci=? OR u.ci=?) AND a.estado!='Retirado'`).all(ciNorm, ciNorm);
    // Cada palabra escrita debe estar en el nombre o el apellido de la ficha (tolera tildes, mayúsculas y un solo nombre/apellido)
    const posibles = cand.filter(a => {
      const ficha = new Set([...tokens(a.nombre || a.u_nombre), ...tokens(a.apellido || a.u_apellido)]);
      return tipeado.every(t => ficha.has(t));
    });
    if (!posibles.length) return res.status(404).json(NO_ENCONTRADO);
    const tieneAcceso = a => !!(a.usuario_id && a.u_activo && a.u_rol === 'alumno' && a.u_email);
    const al = posibles.find(tieneAcceso) || posibles[0];
    const nombrePila = (tokens(al.nombre || al.u_nombre)[0] || '').replace(/^./, c => c.toUpperCase());
    const telFicha = normalizarTelefono(al.telefono);
    const telNuevo = normalizarTelefono(telefono);
    const telUsar = telFicha || telNuevo;
    if (!telUsar) return res.json({ necesita_telefono: true, nombre: nombrePila });

    // Ficha sin teléfono: se guarda el que escribió (es el único caso en que se acepta uno de afuera)
    const guardarTelSiFalta = () => {
      if (!telFicha && telNuevo) {
        db.prepare('UPDATE alumnos SET telefono=? WHERE id=?').run(String(telefono).trim(), al.id);
        audit('sistema_publico', 'TELEFONO_AUTOSERVICIO', 'alumnos', al.id, { telefono: telNuevo });
      }
    };

    // Ficha sin usuario del sistema → pedido de Incorporación Académica para que Dirección lo habilite
    if (!tieneAcceso(al)) {
      if (!al.carrera_id) return res.json({ estado: 'sin_carrera', nombre: nombrePila });
      guardarTelSiFalta();
      const yaPedido = db.prepare(`SELECT id FROM solicitudes_registro WHERE estado='pendiente' AND tipo='incorporacion_academica' AND alumno_id=?`).get(al.id);
      if (!yaPedido) {
        const id = 'sreg_' + Date.now();
        db.prepare('INSERT INTO solicitudes_registro (id,nombre,apellido,ci,telefono,carrera_id,alumno_id,tipo) VALUES (?,?,?,?,?,?,?,?)')
          .run(id, al.nombre || al.u_nombre || '', al.apellido || al.u_apellido || '', ciNorm, String(telefono || al.telefono || '').trim(), al.carrera_id, al.id, 'incorporacion_academica');
        audit('sistema_publico', 'SOLICITUD_REGISTRO', 'solicitudes_registro', id, { tipo: 'incorporacion_academica', origen: 'qr_ya_soy_alumno', alumno_id: al.id });
      }
      return res.json({ estado: 'acceso_solicitado', nombre: nombrePila });
    }

    // Tope por cédula: 3 envíos por hora
    const ahora = Date.now();
    const previos = (_credPorCi.get(ciNorm) || []).filter(t => ahora - t < 3600*1000);
    if (previos.length >= 3) return res.status(429).json({ error: 'Ya te enviamos tus datos varias veces en la última hora. Revisá tu WhatsApp o consultá en la Secretaría del ITS.' });
    previos.push(ahora); _credPorCi.set(ciNorm, previos);

    guardarTelSiFalta();
    const APP_URL = process.env.APP_URL || 'https://its-sistema-production.up.railway.app/';
    const nombreCompleto = `${al.nombre || al.u_nombre || ''} ${al.apellido || al.u_apellido || ''}`.replace(/\s+/g, ' ').trim();
    // Este pedido es público: una contraseña cambiada solo sale al teléfono que ya estaba en la ficha (no a uno cargado por acá)
    const telDeConfianza = !!telFicha && !db.prepare("SELECT 1 FROM auditoria WHERE accion='TELEFONO_AUTOSERVICIO' AND registro_id=?").get(al.id);
    const clave = claveAlumno.paraMensaje(al.usuario_id, ciNorm, telDeConfianza);
    const armar = c => getWASistemaTpl('credenciales_reenvio')
      .replace(/\{nombre\}/g, nombreCompleto)
      .replace(/\{email\}/g, al.u_email)
      .replace(/\{ci\}/g, () => c)
      .replace(/\{url\}/g, APP_URL);
    const msgRegistro = armar(clave.paraRegistro);
    const waRes = await sendWhatsApp(telUsar, armar(clave.texto), { motivo: 'credenciales_reenviadas', por: 'Autoservicio QR (alumno)', registro: msgRegistro });
    const wid = 'wam_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5);
    db.prepare(`INSERT INTO wa_mensajes (id,tipo,destinatario_tipo,destinatario_id,destinatario_nombre,destinatario_telefono,mensaje,estado,enviado_por) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(wid, 'individual', 'alumno', al.id, nombreCompleto, telUsar, msgRegistro, waRes.ok ? 'enviado' : 'fallido', 'sistema_auto');
    audit('sistema_publico', 'CREDENCIALES_AUTOSERVICIO', 'alumnos', al.id, { ok: !!waRes.ok, sinConfirmar: !!waRes.sinConfirmar, telefono: telUsar });
    if (!waRes.ok && !waRes.sinConfirmar) {
      _credPorCi.set(ciNorm, previos.slice(0, -1)); // un envío fallido no cuenta para el tope
      return res.status(502).json({ error: 'No pudimos enviar el WhatsApp en este momento. Probá de nuevo en unos minutos o consultá en la Secretaría del ITS.' });
    }
    res.json({ ok: true, estado: 'enviado', nombre: nombrePila, termina: telUsar.slice(-3), sinConfirmar: !!waRes.sinConfirmar });
  } catch(e) { console.error('[CREDENCIALES-AUTOSERVICIO]', e.message); res.status(500).json({ error: 'Ocurrió un error. Probá de nuevo en unos minutos.' }); }
});

app.post('/pub/solicitud-registro', (req, res) => {
  const { nombre, apellido, ci, telefono, carrera_id, curso_id, alumno_id, tipo } = limpiarPersona(req.body);
  if (!nombre || !apellido || !carrera_id) return res.status(400).json({ error: 'Nombre, apellido y carrera son requeridos' });
  if (!telefono || String(telefono).replace(/\D/g,'').length < 7) return res.status(400).json({ error: 'El número de teléfono es obligatorio' });
  const carrera = db.prepare('SELECT id FROM carreras WHERE id=?').get(carrera_id);
  if (!carrera) return res.status(400).json({ error: 'Carrera no válida' });
  const normStr = s => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,'');
  const esCambioCarrera = tipo === 'cambio_carrera' && alumno_id;
  // Inscripción 2027: interesados que todavía NO son alumnos (formulario público de /inscripcion). Quedan en su propio espacio
  // de Gestión de Alumnos y no se dan de alta hasta que Dirección los matricula.
  const esInsc2027 = tipo === 'inscripcion_2027';
  if (esInsc2027) {
    const ciInsc = String(ci||'').replace(/\D/g,'');
    if (ciInsc.length < 5) return res.status(400).json({ error: 'Ingresá tu número de cédula' });
    const yaAlumno = db.prepare('SELECT 1 FROM alumnos WHERE ci=? OR (lower(nombre)=? AND lower(apellido)=?) LIMIT 1').get(ciInsc, normStr(nombre), normStr(apellido));
    if (yaAlumno) return res.status(409).json({ error: 'Ya figurás como alumno/a del instituto, así que no necesitás inscribirte de nuevo. Si querés seguir cursando o tenés dudas, consultá en la Secretaría del ITS.', duplicate: true });
    const yaInscripto = db.prepare(`SELECT 1 FROM solicitudes_registro WHERE estado='pendiente' AND tipo='inscripcion_2027' AND ((ci!='' AND ci=?) OR (lower(nombre)=? AND lower(apellido)=?)) LIMIT 1`).get(ciInsc, normStr(nombre), normStr(apellido));
    if (yaInscripto) return res.status(409).json({ error: 'Ya recibimos tu inscripción. Dirección se va a comunicar con vos por WhatsApp.', duplicate: true });
  }

  if (!esCambioCarrera && !esInsc2027) {
    // Verificar duplicado por CI (LEFT JOIN incluye alumnos sin carrera asignada)
    if (ci) {
      const ciNorm = String(ci).replace(/[^0-9]/g,'');
      if (ciNorm) {
        const existCI = db.prepare(`
          SELECT a.apellido, a.nombre,
            COALESCE(c.nombre, 'Sin carrera asignada') as carrera,
            cu.anio, cu.division
          FROM alumnos a
          LEFT JOIN carreras c  ON a.carrera_id = c.id
          LEFT JOIN cursos   cu ON a.curso_id   = cu.id
          WHERE a.ci = ?`).get(ciNorm);
        if (existCI) {
          const sec = existCI.anio ? (' · ' + existCI.anio + '°' + (existCI.division && existCI.division !== 'U' ? ' Secc. ' + existCI.division : '')) : '';
          const detalle = existCI.apellido + ', ' + existCI.nombre + ' — ' + existCI.carrera + sec;
          return res.status(409).json({ error: 'Ya existe un alumno registrado con esa cédula: ' + detalle, duplicate: true });
        }
      }
    }
    // Verificar duplicado por nombre+apellido en CUALQUIER carrera/sección (incluye sin asignar)
    const existNombre = db.prepare(`
      SELECT a.id,
        COALESCE(c.nombre, 'Sin carrera asignada') as carrera,
        cu.anio, cu.division
      FROM alumnos a
      LEFT JOIN carreras c  ON a.carrera_id = c.id
      LEFT JOIN cursos   cu ON a.curso_id   = cu.id
      WHERE lower(a.nombre)=? AND lower(a.apellido)=?
      LIMIT 1`).get(normStr(nombre), normStr(apellido));
    if (existNombre) {
      const sec = existNombre.anio ? (' · ' + existNombre.anio + '°' + (existNombre.division && existNombre.division !== 'U' ? ' Secc. ' + existNombre.division : '')) : '';
      return res.status(409).json({ error: 'Ya existe un alumno con ese nombre: ' + existNombre.carrera + sec + '. Si ya estás registrado/a, buscá tu nombre en la lista.', duplicate: true });
    }
  }
  // Verificar solicitud pendiente duplicada en cualquier carrera
  const existSol = db.prepare(`SELECT id FROM solicitudes_registro WHERE estado='pendiente' AND ((ci!='' AND ci=?) OR (lower(nombre)=? AND lower(apellido)=?)) LIMIT 1`).get(ci||'__', normStr(nombre), normStr(apellido));
  if (existSol) return res.status(409).json({ error: 'Ya enviaste una solicitud de registro. El director la revisará pronto.', duplicate: true });
  const id = 'sreg_'+Date.now();
  db.prepare('INSERT INTO solicitudes_registro (id,nombre,apellido,ci,telefono,carrera_id,curso_id,alumno_id,tipo) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, nombre, apellido, ci||'', telefono, carrera_id, curso_id||null, alumno_id||null, tipo||'nuevo');
  // Alta AUTOMÁTICA del QR "Soy nuevo/a": son alumnos nuevos, no hace falta aprobación del director (pedido 2026-10-15).
  // Requiere CI y un curso válido de esa carrera; si algo falta o falla, queda pendiente como antes para que el director la resuelva.
  let autoAprobado = false;
  if (tipo === 'qr' && !esCambioCarrera && String(ci||'').replace(/\D/g,'') && curso_id
      && db.prepare('SELECT 1 FROM cursos WHERE id=? AND carrera_id=? AND activo=1').get(curso_id, carrera_id)) {
    try {
      aprobarRegistroNuevo(db.prepare('SELECT * FROM solicitudes_registro WHERE id=?').get(id), 'sistema_qr', { soloPorCi: true });
      autoAprobado = true;
    } catch(e) { console.warn('[SOLICITUD_REGISTRO] Alta automática falló, queda pendiente:', e.message); }
  }
  // Avisar al director: hasta ahora estas solicitudes quedaban invisibles salvo que
  // entrara manualmente al widget de Inicio — no generaban ningún aviso ni notificación,
  // por lo que alumnos completaban el formulario del QR y "no llegaba" ninguna señal al director.
  try {
    const director = db.prepare("SELECT id FROM usuarios WHERE rol='director' AND activo=1 LIMIT 1").get();
    const carreraNom = db.prepare('SELECT nombre FROM carreras WHERE id=?').get(carrera_id)?.nombre || carrera_id;
    if (director) {
      db.prepare('INSERT INTO avisos (id,titulo,contenido,tipo,fijado,destinatario,usuario_id) VALUES (?,?,?,?,?,?,?)')
        .run('av_solreg_' + Date.now(), esInsc2027 ? '🎓 Nueva inscripción 2027' : (autoAprobado ? '✅ Alumno nuevo registrado por QR' : '📝 Nueva solicitud de registro (QR)'),
          `${esInsc2027 ? 'Interesado/a' : 'Alumno'}: <strong>${apellido}, ${nombre}</strong> — Carrera: <strong>${carreraNom}</strong><br>CI: ${ci||'—'} · Tel: ${telefono}<br>${esInsc2027 ? 'Quedó en Gestión de Alumnos → Inscripción 2027, para contactarla y matricularla.' : (autoAprobado ? 'Dado de alta automáticamente: ya puede ingresar y ver sus materias.' : 'Revisar y aprobar en Alumnos y Usuarios.')}`, 'info', 0, 'director', director.id);
    }
  } catch(e) { console.warn('[SOLICITUD_REGISTRO] Error al avisar:', e.message); }
  audit('sistema_publico', 'SOLICITUD_REGISTRO', 'solicitudes_registro', id, { nombre, apellido, ci, carrera_id, autoAprobado });
  res.json({ id, ok: true, autoAprobado });
});

// ── INCORPORACIÓN ACADÉMICA (público) ─────────────────────────────────────────
// Para alumnos que YA están en el instituto (ya tienen ficha en `alumnos`) pero
// todavía no tienen acceso al sistema (usuario_id vacío). Distinto de
// /pub/solicitud-registro, que es para gente que TODAVÍA no es alumna.
app.post('/pub/incorporacion-academica', (req, res) => {
  const { nombre, apellido, ci, telefono, carrera_id } = limpiarPersona(req.body);
  if (!nombre || !apellido) return res.status(400).json({ error: 'Nombre y apellido son requeridos' });
  const ciNorm = String(ci||'').replace(/\D/g,'');
  if (ciNorm.length < 5) return res.status(400).json({ error: 'Ingresá tu número de cédula' });
  if (!telefono || String(telefono).replace(/\D/g,'').length < 7) return res.status(400).json({ error: 'El número de teléfono es obligatorio' });
  if (!carrera_id) return res.status(400).json({ error: 'Seleccioná tu carrera' });
  const carrera = db.prepare('SELECT id FROM carreras WHERE id=?').get(carrera_id);
  if (!carrera) return res.status(400).json({ error: 'Carrera no válida' });
  const norm = s => (s||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9]/g,'');

  // Buscar alumno existente: primero por CI, si no aparece por nombre+apellido+carrera.
  // El fallback compara en JS (no en SQL) porque norm() saca espacios y tildes
  // (ej. "Delvalle Britez") y el lower() de SQLite no hace eso — comparar directo
  // en SQL no matchearía apellidos compuestos o con acentos.
  let alumno = db.prepare('SELECT * FROM alumnos WHERE ci=?').get(ciNorm);
  if (!alumno) {
    const candidatos = db.prepare('SELECT * FROM alumnos WHERE carrera_id=?').all(carrera_id);
    alumno = candidatos.find(a => norm(a.nombre) === norm(nombre) && norm(a.apellido) === norm(apellido)) || null;
  }
  if (!alumno) {
    return res.status(404).json({ error: 'No encontramos tu registro como alumno del instituto con esos datos. Verificá que estén bien escritos o comunicate con Dirección.', notfound: true });
  }
  if (alumno.usuario_id) {
    const u = db.prepare('SELECT activo FROM usuarios WHERE id=?').get(alumno.usuario_id);
    if (u && u.activo) {
      return res.status(409).json({ error: 'Ya tenés acceso al sistema. Si olvidaste tu contraseña, comunicate con Dirección.', duplicate: true });
    }
  }
  const existSol = db.prepare(`SELECT id FROM solicitudes_registro WHERE estado='pendiente' AND tipo='incorporacion_academica' AND alumno_id=?`).get(alumno.id);
  if (existSol) return res.status(409).json({ error: 'Ya enviaste una solicitud de acceso. Dirección la va a revisar pronto.', duplicate: true });

  const id = 'sreg_'+Date.now();
  db.prepare('INSERT INTO solicitudes_registro (id,nombre,apellido,ci,telefono,carrera_id,alumno_id,tipo) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, nombre, apellido, ciNorm, telefono, carrera_id, alumno.id, 'incorporacion_academica');
  res.json({ id, ok: true, alumno: { nombre: alumno.nombre, apellido: alumno.apellido } });
});

app.get('/api/qr-cambios', auth(ADM), (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT qc.*, a.nombre as al_nombre, a.apellido as al_apellido, a.ci as al_ci,
        c.nombre as carrera_nombre, cu.anio as curso_anio, cu.division as curso_division
      FROM qr_cambios qc
      JOIN alumnos a ON qc.alumno_id=a.id
      JOIN carreras c ON a.carrera_id=c.id
      LEFT JOIN cursos cu ON a.curso_id=cu.id
      ORDER BY qc.fecha DESC
    `).all();
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── DEPURACIÓN DE ALUMNOS INACTIVOS ──────────────────────────────────────────
app.get('/api/alumnos/depuracion', auth(ADM), (req, res) => {
  try {
    const { carrera_id, curso_id } = req.query;
    // carrera_id es opcional: si no viene, se busca en TODAS las carreras a la vez.
    let q = `SELECT a.id, COALESCE(a.nombre,u.nombre,'') as nombre,
      COALESCE(a.apellido,u.apellido,'') as apellido,
      COALESCE(a.ci,u.ci,'') as ci, a.telefono, a.carrera_id, a.curso_id,
      c.nombre as carrera_nombre, cu.anio as curso_anio, cu.division as curso_division
      FROM alumnos a
      LEFT JOIN usuarios u ON a.usuario_id=u.id
      LEFT JOIN carreras c ON a.carrera_id=c.id
      LEFT JOIN cursos cu ON a.curso_id=cu.id
      WHERE a.estado='Activo'`;
    const params = [];
    if (carrera_id) { q += ' AND a.carrera_id=?'; params.push(carrera_id); }
    if (curso_id)   { q += ' AND a.curso_id=?';   params.push(curso_id); }
    const alumnos = db.prepare(q).all(...params);

    const resultado = [];
    for (const al of alumnos) {
      // Últimas N asistencias ordenadas más reciente primero
      const asistencias = db.prepare(
        `SELECT estado FROM asistencia WHERE alumno_id=? ORDER BY fecha DESC, id DESC LIMIT 20`
      ).all(al.id);

      if (asistencias.length < 12) continue; // no tiene suficientes registros

      // Contar racha de ausencias desde el más reciente
      let racha = 0;
      for (const r of asistencias) {
        if (r.estado === 'A') racha++;
        else break;
      }
      if (racha < 12) continue;

      // Pagos (no anulados)
      const { cnt_pagos } = db.prepare(
        `SELECT COUNT(*) as cnt_pagos FROM pagos WHERE alumno_id=? AND estado != 'Anulado'`
      ).get(al.id);

      // Puntaje cargado en alguna materia
      const { cnt_puntaje } = db.prepare(
        `SELECT COUNT(*) as cnt_puntaje FROM notas WHERE alumno_id=? AND puntaje_total > 0`
      ).get(al.id);

      const tienePagos   = cnt_pagos   > 0;
      const tienePuntaje = cnt_puntaje > 0;

      // Grupo: 1=eliminable, 2=tiene pagos, 3=tiene puntaje sin pagos
      let grupo;
      if (!tienePagos && !tienePuntaje) grupo = 1;
      else if (tienePagos)              grupo = 2;
      else                              grupo = 3;

      resultado.push({ ...al, racha_ausencias: racha, tienePagos, tienePuntaje, grupo });
    }

    // Ordenar: grupo 1 primero, luego por racha descendente
    resultado.sort((a, b) => a.grupo - b.grupo || b.racha_ausencias - a.racha_ausencias);
    res.json(resultado);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── ALUMNOS SIN NINGÚN REGISTRO (candidatos a "cáscara vacía") ────────────────
// Criterio (afinado con casos reales, ver auditoría 2026-09-07):
// 1. Ninguna de sus filas de notas tiene NINGÚN valor cargado (TP/parcial/final/etc).
//    Nota: la fila de notas SIEMPRE existe para un alumno con curso asignado (se
//    crea vacía automáticamente) — exigir "no exista la fila" casi nunca detecta
//    nada real; lo que importa es que esté vacía, no que falte.
// 2. Sin ningún pago.
// 3. Ingresó ANTES del inicio del semestre/período activo más reciente (o del
//    próximo período ya cargado con semestre=2 si todavía no se activó) — esto
//    excluye a los recién inscriptos que legítimamente aún no tuvieron su primer
//    TP ni pagaron la primera cuota. Sin este corte, un alumno anotado hoy mismo
//    aparecía como "candidato a borrar", lo cual es peligroso.
app.get('/api/alumnos/sin-registros', auth(ADM), (req, res) => {
  try {
    const corte = db.prepare("SELECT MIN(fecha_inicio) c FROM periodos WHERE semestre=2").get()?.c
      || db.prepare("SELECT fecha_inicio FROM periodos WHERE activo=1 LIMIT 1").get()?.fecha_inicio
      || '1900-01-01';
    const rows = db.prepare(`
      SELECT a.id, a.estado, a.fecha_ingreso,
        COALESCE(a.nombre,u.nombre,'') as nombre,
        COALESCE(a.apellido,u.apellido,'') as apellido,
        COALESCE(a.ci,u.ci,'') as ci, a.telefono,
        CASE WHEN a.usuario_id IS NOT NULL THEN 1 ELSE 0 END as tiene_acceso,
        c.nombre as carrera_nombre, cu.anio as curso_anio, cu.division as curso_division
      FROM alumnos a
      LEFT JOIN usuarios u ON a.usuario_id=u.id
      LEFT JOIN carreras c ON a.carrera_id=c.id
      LEFT JOIN cursos cu ON a.curso_id=cu.id
      WHERE NOT EXISTS (
          SELECT 1 FROM notas n WHERE n.alumno_id=a.id AND (
            n.tp1 IS NOT NULL OR n.tp2 IS NOT NULL OR n.tp3 IS NOT NULL OR n.tp4 IS NOT NULL OR n.tp5 IS NOT NULL
            OR n.parcial IS NOT NULL OR n.parcial_recuperatorio IS NOT NULL
            OR n.final_ord IS NOT NULL OR n.final_recuperatorio IS NOT NULL OR n.complementario IS NOT NULL
            OR n.extraordinario IS NOT NULL OR n.director_pts IS NOT NULL OR n.puntaje_total IS NOT NULL OR n.nota_final IS NOT NULL
          )
        )
        AND NOT EXISTS (SELECT 1 FROM pagos p WHERE p.alumno_id=a.id)
        AND (a.fecha_ingreso IS NULL OR a.fecha_ingreso < ?)
      ORDER BY COALESCE(a.apellido,u.apellido)
    `).all(corte);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// /webhook/whatsapp ya está registrado arriba como alias de manejarWebhookWA

// ── PANEL DE INTERESADOS (admisiones bot) ────────────────────────────────────
app.get('/api/interesados', auth(ADM), (req, res) => {
  try {
    res.json(db.prepare('SELECT * FROM interesados_bot ORDER BY fecha DESC').all());
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/interesados/:id/estado', auth(ADM), (req, res) => {
  try {
    const { estado } = req.body;
    if (!['nuevo','contactado','inscripto','descartado'].includes(estado))
      return res.status(400).json({ error: 'Estado inválido' });
    db.prepare('UPDATE interesados_bot SET estado=? WHERE id=?').run(estado, req.params.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/interesados/:id', auth(ADM), (req, res) => {
  try {
    db.prepare('DELETE FROM interesados_bot WHERE id=?').run(req.params.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── PAPELERA DE RECICLAJE ─────────────────────────────────────────────────────
app.get('/api/papelera', auth(ADM), (req, res) => {
  try {
    res.json(db.prepare(
      'SELECT id,tipo,nombre_display,eliminado_por,fecha_eliminacion,expira_en FROM papelera ORDER BY fecha_eliminacion DESC'
    ).all());
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/papelera/:id/restaurar', auth(ADM), async (req, res) => {
  try {
    const item = db.prepare('SELECT * FROM papelera WHERE id=?').get(req.params.id);
    if (!item) return res.status(404).json({ error: 'No encontrado en papelera' });
    const datos = JSON.parse(item.datos_json);

    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        if (item.tipo === 'alumno_completo' || item.tipo === 'alumno') {
          // Restaurar usuario
          if (datos.usuario) {
            const u = datos.usuario;
            db.prepare(`INSERT OR IGNORE INTO usuarios
              (id,nombre,apellido,ci,email,password_hash,rol,activo)
              VALUES (?,?,?,?,?,?,?,?)`)
              .run(u.id,u.nombre,u.apellido,u.ci,u.email,u.password_hash,u.rol,u.activo??1);
          }
          // Restaurar alumno
          if (datos.alumno) {
            const a = datos.alumno;
            db.prepare(`INSERT OR IGNORE INTO alumnos
              (id,usuario_id,matricula,carrera_id,curso_id,estado,ci,nombre,apellido,telefono)
              VALUES (?,?,?,?,?,?,?,?,?,?)`)
              .run(a.id,a.usuario_id,a.matricula,a.carrera_id,a.curso_id,a.estado??'Activo',a.ci,a.nombre,a.apellido,a.telefono);
          }
          // Restaurar notas
          (datos.notas||[]).forEach(n => {
            try { db.prepare(`INSERT OR IGNORE INTO notas
              (id,alumno_id,asignacion_id,tp1,tp2,tp3,tp4,tp5,parcial,parcial_recuperatorio,
               final_ord,final_recuperatorio,complementario,extraordinario,puntaje_total,nota_final,estado,director_pts)
              VALUES (@id,@alumno_id,@asignacion_id,@tp1,@tp2,@tp3,@tp4,@tp5,@parcial,@parcial_recuperatorio,
               @final_ord,@final_recuperatorio,@complementario,@extraordinario,@puntaje_total,@nota_final,@estado,@director_pts)`)
              .run(n); } catch {}
          });
          // Restaurar pagos
          (datos.pagos||[]).forEach(p => {
            try { db.prepare(`INSERT OR IGNORE INTO pagos
              (id,alumno_id,periodo_id,concepto,monto,fecha_pago,estado,descuento,medio_pago)
              VALUES (@id,@alumno_id,@periodo_id,@concepto,@monto,@fecha_pago,@estado,@descuento,@medio_pago)`)
              .run(p); } catch {}
          });
          // Restaurar asistencia
          (datos.asistencia||[]).forEach(a => {
            try { db.prepare(`INSERT OR IGNORE INTO asistencia
              (id,alumno_id,asignacion_id,fecha,estado,observacion)
              VALUES (@id,@alumno_id,@asignacion_id,@fecha,@estado,@observacion)`)
              .run(a); } catch {}
          });
          // Restaurar becas y habilitaciones
          (datos.becas||[]).forEach(b => {
            try { db.prepare(`INSERT OR IGNORE INTO becas
              (id,alumno_id,tipo,porcentaje,monto_fijo,fecha_inicio,fecha_fin,activa)
              VALUES (@id,@alumno_id,@tipo,@porcentaje,@monto_fijo,@fecha_inicio,@fecha_fin,@activa)`)
              .run(b); } catch {}
          });
          (datos.habilitaciones||[]).forEach(h => {
            try { db.prepare(`INSERT OR IGNORE INTO habilitaciones_examen
              (id,alumno_id,tipo_examen,asignacion_id,habilitado,habilitado_recuperatorio)
              VALUES (@id,@alumno_id,@tipo_examen,@asignacion_id,@habilitado,@habilitado_recuperatorio)`)
              .run(h); } catch {}
          });
        } else if (item.tipo === 'pago') {
          const p = datos;
          try { db.prepare(`INSERT OR IGNORE INTO pagos
            (id,alumno_id,periodo_id,concepto,monto,fecha_pago,estado,descuento,medio_pago,asignacion_id)
            VALUES (@id,@alumno_id,@periodo_id,@concepto,@monto,@fecha_pago,@estado,@descuento,@medio_pago,@asignacion_id)`)
            .run(p); } catch(e2) { throw new Error('Error restaurar pago: '+e2.message); }
        } else if (item.tipo === 'examen') {
          const e = datos;
          try { db.prepare(`INSERT OR IGNORE INTO examenes
            (id,asignacion_id,tipo,fecha,hora,aula,periodo_id,puntos_max)
            VALUES (@id,@asignacion_id,@tipo,@fecha,@hora,@aula,@periodo_id,@puntos_max)`)
            .run(e); } catch(e2) { throw new Error('Error restaurar examen: '+e2.message); }
        } else if (item.tipo === 'docente') {
          if (datos.usuario) {
            const u = datos.usuario;
            db.prepare(`INSERT OR IGNORE INTO usuarios
              (id,nombre,apellido,ci,email,password_hash,rol,activo)
              VALUES (?,?,?,?,?,?,?,?)`)
              .run(u.id,u.nombre,u.apellido,u.ci,u.email,u.password_hash,u.rol,u.activo??1);
          }
          if (datos.docente) {
            const d = datos.docente;
            try { db.prepare(`INSERT OR IGNORE INTO docentes
              (id,usuario_id,especialidad,titulo,telefono,celular)
              VALUES (@id,@usuario_id,@especialidad,@titulo,@telefono,@celular)`)
              .run(d); } catch {}
          }
        }
      })();
    } finally {
      db.pragma('foreign_keys = ON');
    }
    db.prepare('DELETE FROM papelera WHERE id=?').run(req.params.id);
    audit(req.user.id,'RESTAURAR','papelera',req.params.id,{ tipo: item.tipo, nombre: item.nombre_display });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Error al restaurar: '+e.message }); }
});

app.delete('/api/papelera/:id', auth(ADM), (req, res) => {
  try {
    db.prepare('DELETE FROM papelera WHERE id=?').run(req.params.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── PANEL DE CONSULTAS BOT ────────────────────────────────────────────────────
app.get('/api/consultas', auth(ADM), (req, res) => {
  try {
    res.json(db.prepare('SELECT * FROM wa_consultas ORDER BY fecha DESC').all());
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/consultas/:id/estado', auth(ADM), (req, res) => {
  try {
    const { estado } = req.body;
    if (!['pendiente','atendido'].includes(estado))
      return res.status(400).json({ error: 'Estado inválido' });
    db.prepare('UPDATE wa_consultas SET estado=? WHERE id=?').run(estado, req.params.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/consultas/:id', auth(ADM), (req, res) => {
  try {
    db.prepare('DELETE FROM wa_consultas WHERE id=?').run(req.params.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── DETECCIÓN DE ALUMNOS DUPLICADOS ──────────────────────────────────────────
app.get('/api/alumnos/duplicados', auth(ADM), (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT a.id, COALESCE(a.nombre,u.nombre,'') as nombre,
        COALESCE(a.apellido,u.apellido,'') as apellido,
        COALESCE(a.ci,u.ci,'') as ci,
        a.telefono, a.carrera_id, a.curso_id, a.estado, u.email,
        c.nombre as carrera_nombre, cu.anio as curso_anio, cu.division as curso_division,
        (SELECT COUNT(*) FROM pagos  WHERE alumno_id=a.id AND estado!='Anulado') as cnt_pagos,
        (SELECT COUNT(*) FROM notas  WHERE alumno_id=a.id AND puntaje_total>0)  as cnt_puntaje
      FROM alumnos a
      LEFT JOIN usuarios u  ON a.usuario_id = u.id
      LEFT JOIN carreras c  ON a.carrera_id  = c.id
      LEFT JOIN cursos   cu ON a.curso_id    = cu.id
      WHERE a.estado NOT IN ('Retirado','Inactivo')
      ORDER BY COALESCE(a.apellido,u.apellido), COALESCE(a.nombre,u.nombre)
    `).all();
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── DETALLE PARA COMPARACIÓN DE DUPLICADOS ───────────────────────────────────
app.get('/api/alumnos/:id/detalle-dup', auth(ADM), (req, res) => {
  try {
    const { id } = req.params;
    // Pagos agrupados por mes+concepto
    const pagos = db.prepare(`
      SELECT p.id, p.concepto, p.monto, p.fecha_pago, p.estado, p.medio_pago,
        strftime('%Y-%m', p.fecha_pago) as mes_anio
      FROM pagos p WHERE p.alumno_id=? AND p.estado!='Anulado'
      ORDER BY p.fecha_pago DESC
    `).all(id);
    // Notas resumidas
    const notas = db.prepare(`
      SELECT n.id, n.asignacion_id, n.puntaje_total, n.nota_final, n.estado,
        m.nombre as materia, a.id as asig_id
      FROM notas n
      LEFT JOIN asignaciones a ON n.asignacion_id=a.id
      LEFT JOIN materias m ON a.materia_id=m.id
      WHERE n.alumno_id=?
    `).all(id);
    // Asistencia resumen
    const asist = db.prepare(`
      SELECT COUNT(*) as total,
        SUM(CASE WHEN estado='P' THEN 1 ELSE 0 END) as presentes,
        SUM(CASE WHEN estado='A' THEN 1 ELSE 0 END) as ausentes
      FROM asistencia WHERE alumno_id=?
    `).get(id);
    res.json({ pagos, notas, asistencia: asist });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── UNIFICACIÓN DE DUPLICADOS ─────────────────────────────────────────────────
app.post('/api/alumnos/unificar', auth(ADM), (req, res) => {
  const { conservar_id, eliminar_id } = req.body;
  if (!conservar_id || !eliminar_id || conservar_id === eliminar_id)
    return res.status(400).json({ error: 'IDs inválidos' });

  const conservar = db.prepare('SELECT * FROM alumnos WHERE id=?').get(conservar_id);
  const eliminar  = db.prepare('SELECT * FROM alumnos WHERE id=?').get(eliminar_id);
  if (!conservar || !eliminar)
    return res.status(404).json({ error: 'Alumno no encontrado' });

  try {
    db.pragma('foreign_keys = OFF');
    const unif = db.transaction(() => {
      const log = [];

      // 1. PAGOS — reasignar los del duplicado al conservado
      //    Si ya hay un pago del mismo mes+concepto en conservar, igual se mueve
      //    (mismo alumno, puede haber pagado 2 meses en el mismo nombre)
      const pagosElim = db.prepare(
        "SELECT id, concepto, fecha_pago, strftime('%Y-%m',fecha_pago) as mes_anio FROM pagos WHERE alumno_id=?"
      ).all(eliminar_id);

      pagosElim.forEach(p => {
        db.prepare('UPDATE pagos SET alumno_id=? WHERE id=?').run(conservar_id, p.id);
        log.push(`pago_movido: ${p.id} (${p.mes_anio} ${p.concepto})`);
      });

      // 2. NOTAS — por asignacion_id
      //    Si conservar ya tiene nota para esa asignacion, fusionar campos vacíos
      //    Si no, reasignar directamente
      const notasElim = db.prepare('SELECT * FROM notas WHERE alumno_id=?').all(eliminar_id);
      notasElim.forEach(ne => {
        const exist = db.prepare('SELECT * FROM notas WHERE alumno_id=? AND asignacion_id=?').get(conservar_id, ne.asignacion_id);
        if (!exist) {
          db.prepare('UPDATE notas SET alumno_id=? WHERE id=?').run(conservar_id, ne.id);
          log.push(`nota_movida: ${ne.id}`);
        } else {
          // Fusionar: llenar campos nulos en conservar con valores del duplicado
          // (incluye tp_total/puntaje_total/nota_final: son calculados, si no se copian
          // quedan en null aunque los puntajes individuales sí se hayan movido)
          const campos = ['tp1','tp2','tp3','tp4','tp5','tp_total','parcial','parcial_recuperatorio',
            'parcial_efectivo','final_ord','final_recuperatorio','complementario','extraordinario',
            'final_efectivo','puntaje_total','nota_final','director_pts'];
          const sets = campos.filter(c => (exist[c]==null||exist[c]==='') && ne[c]!=null && ne[c]!=='')
            .map(c => `${c}=${ne[c]}`);
          if (sets.length) {
            db.prepare(`UPDATE notas SET ${sets.join(',')} WHERE id=?`).run(exist.id);
            log.push(`nota_fusionada: ${exist.id} campos=[${sets.join(',')}]`);
          }
          db.prepare('DELETE FROM notas WHERE id=?').run(ne.id);
        }
      });

      // 3. ASISTENCIA — reasignar fila por fila (UNIQUE alumno_id+asignacion_id+fecha:
      //    si ambos ya tienen asistencia para la misma clase/fecha, se descarta la del
      //    duplicado y se conserva la del registro que queda, en vez de fallar el UPDATE masivo)
      const asistElim = db.prepare('SELECT id, asignacion_id, fecha FROM asistencia WHERE alumno_id=?').all(eliminar_id);
      let asistMovida = 0;
      asistElim.forEach(as => {
        const existeAsist = db.prepare('SELECT id FROM asistencia WHERE alumno_id=? AND asignacion_id=? AND fecha=?').get(conservar_id, as.asignacion_id, as.fecha);
        if (existeAsist) db.prepare('DELETE FROM asistencia WHERE id=?').run(as.id);
        else { db.prepare('UPDATE asistencia SET alumno_id=? WHERE id=?').run(conservar_id, as.id); asistMovida++; }
      });
      if (asistElim.length) log.push(`asistencia_movida: ${asistMovida}/${asistElim.length} registros (resto: fecha duplicada, descartado)`);

      // 4. BECAS, HABILITACIONES, CONSTANCIAS, QR_CAMBIOS
      db.prepare('UPDATE becas SET alumno_id=? WHERE alumno_id=?').run(conservar_id, eliminar_id);
      db.prepare('UPDATE habilitaciones_examen SET alumno_id=? WHERE alumno_id=?').run(conservar_id, eliminar_id);
      db.prepare('UPDATE constancias SET alumno_id=? WHERE alumno_id=?').run(conservar_id, eliminar_id);
      db.prepare('UPDATE qr_cambios SET alumno_id=? WHERE alumno_id=?').run(conservar_id, eliminar_id);

      // 5. Completar datos faltantes en conservar con los del duplicado
      const a = conservar, b = eliminar;
      const campos2 = ['telefono','ci','matricula'];
      campos2.forEach(c => {
        if ((!a[c] || a[c]==='') && b[c]) {
          db.prepare(`UPDATE alumnos SET ${c}=? WHERE id=?`).run(b[c], conservar_id);
          log.push(`campo_completado: ${c}=${b[c]}`);
        }
      });

      // 6. Guardar en papelera y borrar duplicado
      const snapElim = { alumno: eliminar, motivo: 'unificacion_duplicados', conservar_id };
      const pid = 'pap_'+Date.now()+'_dup';
      const expira = new Date(Date.now()+30*24*60*60*1000).toISOString().slice(0,19).replace('T',' ');
      db.prepare('INSERT OR IGNORE INTO papelera (id,tipo,nombre_display,datos_json,eliminado_por,expira_en) VALUES (?,?,?,?,?,?)')
        .run(pid,'alumno_duplicado',`${eliminar.apellido||''}, ${eliminar.nombre||''} (duplicado unificado)`,
          JSON.stringify(snapElim), req.user?.id||null, expira);

      db.prepare('DELETE FROM alumnos WHERE id=?').run(eliminar_id);
      // Eliminar usuario del duplicado si existe y no es el mismo usuario
      if (eliminar.usuario_id && eliminar.usuario_id !== conservar.usuario_id) {
        db.prepare('DELETE FROM usuarios WHERE id=?').run(eliminar.usuario_id);
      }

      log.push(`duplicado_eliminado: ${eliminar_id}`);
      audit(req.user?.id, 'UNIFICAR_DUPLICADOS', 'alumnos', conservar_id,
        { conservar: conservar_id, eliminado: eliminar_id, log });
      return { ok: true, log };
    });

    const result = unif();
    db.pragma('foreign_keys = ON');
    res.json(result);
  } catch(e) {
    db.pragma('foreign_keys = ON');
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/solicitudes-registro', auth(ADM), (req, res) => {
  try {
    const sede = req.user.sede || 'pjc';
    const rows = db.prepare(`
      SELECT sr.*, sr.tipo, sr.alumno_id, c.nombre as carrera_nombre,
        cu.anio as curso_anio, cu.division as curso_division,
        al.nombre as al_nombre, al.apellido as al_apellido, al.matricula as al_matricula,
        al.usuario_id as al_usuario_id, alc.nombre as al_carrera_nombre,
        alcu.anio as al_curso_anio, alcu.division as al_curso_division
      FROM solicitudes_registro sr
      JOIN carreras c ON sr.carrera_id=c.id
      LEFT JOIN cursos cu ON sr.curso_id=cu.id
      LEFT JOIN alumnos al ON sr.alumno_id=al.id
      LEFT JOIN carreras alc ON al.carrera_id=alc.id
      LEFT JOIN cursos alcu ON al.curso_id=alcu.id
      WHERE c.sede_id=?
      ORDER BY sr.fecha DESC
    `).all(sede);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Inscripción 2027 cargada a mano por la Dirección (alguien que se acerca o escribe por WhatsApp): queda en el mismo espacio
// que las del formulario web. No crea alumno: solo registra al interesado para contactarlo y matricularlo después.
app.post('/api/inscripciones-2027', auth(ADM), (req, res) => {
  try {
    const { nombre, apellido, ci, telefono, carrera_id } = req.body || {};
    if (!String(nombre||'').trim() || !String(apellido||'').trim()) return res.status(400).json({ error: 'Nombre y apellido son requeridos' });
    const ciNorm = String(ci||'').replace(/\D/g,'');
    if (ciNorm.length < 5) return res.status(400).json({ error: 'Ingresá la cédula' });
    if (!carrera_id || !db.prepare('SELECT id FROM carreras WHERE id=?').get(carrera_id)) return res.status(400).json({ error: 'Seleccioná la carrera' });
    if (db.prepare('SELECT 1 FROM alumnos WHERE ci=?').get(ciNorm)) return res.status(409).json({ error: 'Esa cédula ya pertenece a un alumno del instituto' });
    if (db.prepare(`SELECT 1 FROM solicitudes_registro WHERE estado='pendiente' AND tipo='inscripcion_2027' AND ci=?`).get(ciNorm)) return res.status(409).json({ error: 'Esa cédula ya está anotada en Inscripción 2027' });
    const id = 'sreg_' + Date.now();
    db.prepare('INSERT INTO solicitudes_registro (id,nombre,apellido,ci,telefono,carrera_id,tipo) VALUES (?,?,?,?,?,?,?)')
      .run(id, String(nombre).trim(), String(apellido).trim(), ciNorm, String(telefono||'').trim(), carrera_id, 'inscripcion_2027');
    audit(req.user.id, 'INSCRIPCION_2027_MANUAL', 'solicitudes_registro', id, { nombre, apellido, ci: ciNorm, carrera_id });
    res.json({ ok: true, id });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Aprobación de una solicitud de alta de alumno nuevo (QR / formulario): crea usuario + alumno + planillas de notas
// (período activo y semestre en curso) y envía la bienvenida por WhatsApp. La usa el director al aprobar y el alta
// automática del QR "Soy nuevo/a" (sin aprobación manual). Devuelve { aid } o lanza error.
function aprobarRegistroNuevo(sol, actorId, opts = {}) {
  let aid = null;
  // Solicitudes sin curso (p. ej. formulario web): si la carrera tiene un único 1° año, se asigna ese. Con varias
  // secciones (p. ej. Cosmiatría A/B) no se adivina: queda sin curso para que Dirección lo asigne.
  let cursoSol = sol.curso_id || null;
  if (!cursoSol) {
    const c1 = db.prepare('SELECT id FROM cursos WHERE carrera_id=? AND anio=1 AND activo=1').all(sol.carrera_id);
    if (c1.length === 1) cursoSol = c1[0].id;
  }
  db.transaction(() => {

        const ciRaw = String(sol.ci||'').replace(/[^0-9]/g,'');
        const norm = s => (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,'');

        // ── 1. Encontrar o crear usuario ────────────────────────────────────
        const existPorCi = ciRaw ? db.prepare('SELECT id, rol FROM usuarios WHERE ci=?').get(ciRaw) : null;
        // Alta automática (opts.soloPorCi): nunca enlazar por nombre ni con usuarios que no sean alumnos (p. ej. un docente)
        if (opts.soloPorCi && existPorCi && existPorCi.rol !== 'alumno') throw new Error('La C.I. pertenece a un usuario que no es alumno');
        const existPorNombre = (!existPorCi && !opts.soloPorCi) ? db.prepare("SELECT id, rol FROM usuarios WHERE lower(nombre)=? AND lower(apellido)=? LIMIT 1").get(norm(sol.nombre), norm(sol.apellido)) : null;
        let finalUid;
        if (existPorCi) {
          finalUid = existPorCi.id;
          if (existPorCi.rol === 'alumno') db.prepare('UPDATE usuarios SET activo=1 WHERE id=?').run(finalUid);
        } else if (existPorNombre) {
          finalUid = existPorNombre.id;
          if (existPorNombre.rol === 'alumno') db.prepare('UPDATE usuarios SET activo=1 WHERE id=?').run(finalUid);
        } else {
          let emailFinal = emailAlumnoGenerado(sol.nombre, sol.apellido, ciRaw, '');
          finalUid = 'u_a_'+Date.now();
          db.prepare('INSERT INTO usuarios (id,nombre,apellido,ci,email,password_hash,rol,activo) VALUES (?,?,?,?,?,?,?,1)')
            .run(finalUid, sol.nombre, sol.apellido, ciRaw, emailFinal, require('bcryptjs').hashSync(ciRaw||'123456',10), 'alumno');
        }

        // ── 2. Encontrar o crear alumno, siempre sincronizar datos ─────────
        const yaAlumno = db.prepare('SELECT id FROM alumnos WHERE usuario_id=?').get(finalUid);
        if (!yaAlumno) {
          const carr = db.prepare('SELECT codigo FROM carreras WHERE id=?').get(sol.carrera_id);
          const yr = nowSys().getFullYear();
          const prefix = `${carr?.codigo||'ALU'}-${yr}-`;
          const existingMats = db.prepare('SELECT matricula FROM alumnos WHERE carrera_id=? AND matricula LIKE ?').all(sol.carrera_id, prefix+'%');
          const maxNum = existingMats.reduce((mx,r)=>{ const n=parseInt((r.matricula||'').slice(prefix.length))||0; return Math.max(mx,n); },0);
          const matricula = `${prefix}${String(maxNum+1).padStart(3,'0')}`;
          aid = 'a_'+Date.now()+'_'+Math.random().toString(36).slice(2,5);
          db.prepare('INSERT INTO alumnos (id,usuario_id,matricula,carrera_id,curso_id,fecha_ingreso,estado,ci,nombre,apellido,telefono) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
            .run(aid, finalUid, matricula, sol.carrera_id, cursoSol, nowDate(), 'Activo', ciRaw, sol.nombre, sol.apellido, sol.telefono||'');
        } else {
          aid = yaAlumno.id;
          // Sincronizar: carrera, curso, estado, datos personales — igual que un alumno nuevo
          const upd = ['carrera_id=?', 'estado=\'Activo\'', 'nombre=?', 'apellido=?'];
          const upv = [sol.carrera_id, sol.nombre, sol.apellido];
          if (cursoSol) { upd.push('curso_id=?'); upv.push(cursoSol); }
          if (ciRaw)        { upd.push('ci=?');       upv.push(ciRaw); }
          if (sol.telefono) { upd.push('telefono=?');  upv.push(sol.telefono); }
          upv.push(aid);
          db.prepare(`UPDATE alumnos SET ${upd.join(',')} WHERE id=?`).run(...upv);
        }

        // ── 3. Crear notas para las materias del curso: período activo Y semestre en curso ──
        crearNotasPendientes(aid, cursoSol || db.prepare('SELECT curso_id FROM alumnos WHERE id=?').get(aid)?.curso_id);
        db.prepare("UPDATE solicitudes_registro SET estado='aprobado' WHERE id=?").run(sol.id);
  })();
  audit(actorId,'APROBAR_REGISTRO','solicitudes_registro',sol.id,{nombre:sol.nombre});
  // Enviar WhatsApp de bienvenida con credenciales al alumno aprobado
  if (sol.telefono) {
    const usuAprobado = db.prepare('SELECT u.email FROM alumnos a JOIN usuarios u ON a.usuario_id=u.id WHERE a.id=?').get(aid);
    const ciNum = String(sol.ci||'').replace(/[^0-9]/g,'');
    const nombreCompleto = (sol.nombre||'')+' '+(sol.apellido||'');
    if (WA_BIENVENIDA_QR_NUEVO_ACTIVO) enviarBienvenidaQR(sol.telefono, nombreCompleto.trim(), usuAprobado?.email||'(ver en el sistema)', ciNum);
  }
  return { aid };
}

app.put('/api/solicitudes-registro/:id/resolver', auth(ADM), (req, res) => {
  const { accion, motivo } = req.body;
  const sol = db.prepare('SELECT * FROM solicitudes_registro WHERE id=?').get(req.params.id);
  if (!sol) return res.status(404).json({ error: 'Solicitud no encontrada' });
  if (accion === 'aprobar') {
      // Shortcut: cambio de carrera — solo mover al alumno existente
      if (sol.tipo === 'cambio_carrera' && sol.alumno_id) {
        try {
          const updFields = ['carrera_id=?']; const updVals = [sol.carrera_id];
          if (sol.curso_id) { updFields.push('curso_id=?'); updVals.push(sol.curso_id); }
          updFields.push("estado='Activo'");
          updVals.push(sol.alumno_id);
          db.prepare(`UPDATE alumnos SET ${updFields.join(',')} WHERE id=?`).run(...updVals);
          if (sol.curso_id) crearNotasPendientes(sol.alumno_id, sol.curso_id);
          db.prepare("UPDATE solicitudes_registro SET estado='aprobado' WHERE id=?").run(req.params.id);
          audit(req.user.id,'APROBAR_CAMBIO_CARRERA','solicitudes_registro',req.params.id,{alumno_id:sol.alumno_id,carrera_id:sol.carrera_id});
          return res.json({ ok: true, tipo: 'cambio_carrera' });
        } catch(e) { return res.status(500).json({ error: e.message }); }
      }
      // Shortcut: incorporación académica — el alumno ya existe, solo crear/activar su usuario
      if (sol.tipo === 'incorporacion_academica' && sol.alumno_id) {
        try {
          const alumno = db.prepare('SELECT * FROM alumnos WHERE id=?').get(sol.alumno_id);
          if (!alumno) return res.status(404).json({ error: 'El alumno ya no existe en el sistema' });
          const norm = s => (s||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9]/g,'');
          let finalUid = alumno.usuario_id;
          if (!finalUid) {
            const ciRaw = String(alumno.ci||sol.ci||'').replace(/[^0-9]/g,'');
            // Reusar usuario existente por CI (evita choque con UNIQUE usuarios.ci si ya hay
            // un usuario huérfano con esa cédula, en vez de fallar la aprobación)
            const existPorCi = ciRaw ? db.prepare('SELECT id FROM usuarios WHERE ci=?').get(ciRaw) : null;
            if (existPorCi) {
              finalUid = existPorCi.id;
              db.prepare('UPDATE usuarios SET activo=1 WHERE id=?').run(finalUid);
            } else {
              let emailFinal = emailAlumnoGenerado(alumno.nombre, alumno.apellido, ciRaw, '');
              finalUid = 'u_a_'+Date.now();
              db.prepare('INSERT INTO usuarios (id,nombre,apellido,ci,email,password_hash,rol,activo) VALUES (?,?,?,?,?,?,?,1)')
                .run(finalUid, alumno.nombre, alumno.apellido, ciRaw||null, emailFinal, require('bcryptjs').hashSync(ciRaw||'123456',10), 'alumno');
            }
            db.prepare('UPDATE alumnos SET usuario_id=? WHERE id=?').run(finalUid, alumno.id);
          } else {
            db.prepare('UPDATE usuarios SET activo=1 WHERE id=?').run(finalUid);
          }
          db.prepare("UPDATE solicitudes_registro SET estado='aprobado' WHERE id=?").run(req.params.id);
          audit(req.user.id,'APROBAR_INCORPORACION_ACADEMICA','solicitudes_registro',req.params.id,{alumno_id:alumno.id});
          if (sol.telefono) {
            const usu = db.prepare('SELECT email FROM usuarios WHERE id=?').get(finalUid);
            const ciNum = String(alumno.ci||sol.ci||'').replace(/[^0-9]/g,'');
            enviarBienvenidaQR(sol.telefono, (alumno.nombre+' '+alumno.apellido).trim(), usu?.email||'(ver en el sistema)', ciNum);
          }
          return res.json({ ok: true, tipo: 'incorporacion_academica' });
        } catch(e) { return res.status(500).json({ error: e.message }); }
      }
    try {
      aprobarRegistroNuevo(sol, req.user.id);
    } catch(e) { return res.status(500).json({ error: e.message }); }
  } else {
    db.prepare("UPDATE solicitudes_registro SET estado='rechazado',motivo_rechazo=? WHERE id=?").run(motivo||'', req.params.id);
    audit(req.user.id,'RECHAZAR_REGISTRO','solicitudes_registro',req.params.id,{motivo});
  }
  res.json({ ok: true });
});

// ── OLVIDÉ MI CONTRASEÑA (público, autoservicio con verificación de identidad) ──
// Sin email/SMS configurado: se verifica identidad pidiendo varios datos que
// deben coincidir TODOS con la ficha real del alumno (nombre, CI, usuario,
// carrera, curso y teléfono). Si coinciden, se resetea la contraseña
// directamente a los últimos 3 dígitos de la cédula — es el mismo valor que
// /api/login ya acepta siempre como atajo para alumnos (server.js ~línea 1293),
// así que no tiene sentido dejar elegir una contraseña personalizada: quedaría
// pisada la próxima vez que alguien entre con esos 3 dígitos igual.
app.post('/pub/olvide-password/verificar', (req, res) => {
  const { nombre, apellido, ci, usuario, carrera_id, curso_id, telefono } = req.body;
  const norm = s => (s||'').toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!nombre || !apellido) return res.status(400).json({ error: 'Nombre y apellido son requeridos' });
  const ciNorm = String(ci||'').replace(/[^0-9]/g,'');
  if (ciNorm.length < 4) return res.status(400).json({ error: 'Ingresá tu número de cédula' });
  if (!usuario || !usuario.trim()) return res.status(400).json({ error: 'Ingresá tu usuario' });
  if (!carrera_id || !curso_id) return res.status(400).json({ error: 'Seleccioná tu carrera, año y sección' });
  const telNorm = String(telefono||'').replace(/[^0-9]/g,'');
  if (telNorm.length < 7) return res.status(400).json({ error: 'Ingresá tu número de teléfono' });

  const GENERICO = { error: 'Los datos ingresados no coinciden con ningún alumno registrado. Verificá que estén bien escritos.' };
  try {
    const alumno = db.prepare(`
      SELECT al.*, u.id as usuario_real_id, u.ci as usuario_ci, u.email as usuario_email, u.activo as usuario_activo
      FROM alumnos al LEFT JOIN usuarios u ON al.usuario_id=u.id
      WHERE al.ci=? AND al.estado='Activo'
    `).get(ciNorm);
    if (!alumno || !alumno.usuario_real_id) return res.status(404).json(GENERICO);
    if (norm(alumno.nombre) !== norm(nombre) || norm(alumno.apellido) !== norm(apellido)) return res.status(404).json(GENERICO);
    if (alumno.carrera_id !== carrera_id || alumno.curso_id !== curso_id) return res.status(404).json(GENERICO);
    if (String(alumno.telefono||'').replace(/[^0-9]/g,'') !== telNorm) return res.status(404).json(GENERICO);
    const usuarioIngresado = norm(usuario).replace(/[^a-z0-9@. ]/gi,'').trim();
    const matchUsuario = (alumno.usuario_ci && alumno.usuario_ci===ciNorm) || (alumno.usuario_email && norm(alumno.usuario_email)===norm(usuario)) || usuarioIngresado===ciNorm;
    if (!matchUsuario) return res.status(404).json(GENERICO);
    if (!alumno.usuario_activo) return res.status(403).json({ error: 'Tu usuario está inactivo. Comunicate con Dirección.' });

    const ultimos3 = ciNorm.slice(-3);
    const hash = require('bcryptjs').hashSync(ciNorm, 10);
    db.prepare('UPDATE usuarios SET password_hash=? WHERE id=?').run(hash, alumno.usuario_real_id);
    claveAlumno.olvidar(alumno.usuario_real_id);
    audit(alumno.usuario_real_id, 'RESET_PASSWORD_AUTOSERVICIO', 'usuarios', alumno.usuario_real_id, {});
    res.json({ ok: true, ultimos3 });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/registro', (req, res) => res.sendFile(path.join(__dirname,'..','frontend','public','registro.html')));
// Un solo camino de inscripción: la página de carreras (elige carrera → ve la información → "Inscribirme"). El formulario
// solo se abre con la carrera elegida (?carrera=); los links viejos de /inscripcion sin carrera van a la página de carreras.
app.get('/inscripcion', (req, res) => req.query.carrera
  ? res.sendFile(path.join(__dirname,'..','frontend','public','inscripcion.html'))
  : res.redirect(302, '/carreras.html'));
app.get('/incorporacion-academica', (req, res) => res.sendFile(path.join(__dirname,'..','frontend','public','incorporacion-academica.html')));
app.get('/formulario/:id', (req, res) => res.sendFile(path.join(__dirname,'..','frontend','public','formulario-publico.html')));
// ── RSVP FIORELLA ─────────────────────────────────────────────────────────────
try {
  db.prepare(`CREATE TABLE IF NOT EXISTS rsvp_fiorella (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nombre TEXT NOT NULL,
    cantidad INTEGER DEFAULT 1,
    telefono TEXT,
    mensaje TEXT,
    fecha TEXT DEFAULT (datetime('now','localtime'))
  )`).run();
} catch {}
app.post('/api/rsvp/fiorella', (req, res) => {
  const { nombre, cantidad, telefono, mensaje } = req.body;
  if (!nombre) return res.status(400).json({ error: 'El nombre es requerido' });
  db.prepare('INSERT INTO rsvp_fiorella (nombre, cantidad, telefono, mensaje) VALUES (?,?,?,?)')
    .run(limpiarNombre(nombre) || 'Sin nombre', Math.min(Math.max(parseInt(cantidad)||1, 1), 50), limpiarTelefono(telefono) || null, neutralizarHTML(mensaje, 500) || null);
  res.json({ ok: true });
});
app.get('/api/rsvp/fiorella', auth(['director']), (req, res) => {
  const lista = db.prepare('SELECT * FROM rsvp_fiorella ORDER BY id DESC').all();
  res.json({ lista, total: lista.reduce((s,r)=>s+r.cantidad,0) });
});
// Una ruta /pub que no existe (p. ej. las que se cerraron) responde 404 en JSON, no la página de inicio
app.use('/pub', (req, res) => res.status(404).json({ error: 'No encontrado' }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname,'..','frontend','public','index.html')));
// ── SEMBRAR ARANCELES EXÁMENES CON COSTO ─────────────────────────────────────
try {
  const arancelesSeed = [
    { id: 'ar_parcial_rec',  tipo: 'parcial_recuperatorio', concepto: 'Examen Parcial Recuperatorio', monto: 30000  },
    { id: 'ar_final_ord',    tipo: 'final_ordinario',       concepto: 'Examen Final Ordinario',       monto: 50000  },
    { id: 'ar_final_rec',    tipo: 'final_recuperatorio',   concepto: 'Examen Final Recuperatorio',   monto: 80000  },
    { id: 'ar_complem',      tipo: 'complementario',        concepto: 'Examen Final Complementario',  monto: 120000 },
    { id: 'ar_extraord',     tipo: 'extraordinario',        concepto: 'Examen Final Extraordinario',  monto: 200000 },
    { id: 'ar_constancia',   tipo: 'constancia',            concepto: 'Constancia de estudios',       monto: 30000  },
  ];
  for (const ar of arancelesSeed) {
    const existing = db.prepare('SELECT id FROM aranceles WHERE tipo=? AND carrera_id IS NULL').get(ar.tipo);
    if (!existing) {
      try {
        db.prepare('INSERT INTO aranceles (id,concepto,monto,tipo,carrera_id,descripcion,anio,activo) VALUES (?,?,?,?,NULL,NULL,NULL,1)')
          .run(ar.id, ar.concepto, ar.monto, ar.tipo);
        console.log(`✓ Arancel sembrado: ${ar.concepto} — Gs. ${ar.monto}`);
      } catch(e2) { console.error('Arancel seed error:', ar.tipo, e2.message); }
    }
  }
} catch(e) { console.error('Aranceles seed error:', e.message); }
// Monografía Final de Grado: arancel propio (Gs. 1.800.000), editable desde Aranceles. Se siembra solo si no existe.
try {
  if (!db.prepare("SELECT 1 FROM aranceles WHERE concepto='Monografía Final de Grado'").get()) {
    db.prepare("INSERT INTO aranceles (id,concepto,monto,tipo,carrera_id,descripcion,anio,activo) VALUES ('ar_monografia','Monografía Final de Grado',1800000,'otro',NULL,'Pago único por alumno',NULL,1)").run();
    console.log('✓ Arancel sembrado: Monografía Final de Grado — Gs. 1800000');
  }
} catch(e) { console.error('Arancel monografía seed error:', e.message); }

if (process.env.ITS_TEST) { module.exports = { app, db }; } else app.listen(PORT, () => {
  console.log(`✓ ITS v4 en http://localhost:${PORT}`);
  // Auto-reconectar WhatsApp al arranque si estaba conectado previamente
  const EVO_URL = process.env.EVOLUTION_URL;
  const EVO_KEY = process.env.EVOLUTION_KEY;
  const EVO_INSTANCE = process.env.EVOLUTION_INSTANCE;
  if (EVO_URL && EVO_KEY && EVO_INSTANCE) {
    setTimeout(async () => {
      try {
        const r = await fetch(`${EVO_URL}/instance/connectionState/${EVO_INSTANCE}`, { headers: { apikey: EVO_KEY } });
        const d = await r.json().catch(() => ({}));
        const state = d?.instance?.state || d?.state || '';
        if (state !== 'open') {
          console.log('[WA] Estado al arranque:', state, '— intentando reconectar...');
          await fetch(`${EVO_URL}/instance/connect/${EVO_INSTANCE}`, { method: 'GET', headers: { apikey: EVO_KEY } });
          console.log('[WA] Reconexión iniciada.');
        } else {
          console.log('[WA] ✅ WhatsApp conectado al arranque.');
        }
      } catch(e) { console.warn('[WA] Auto-reconectar falló:', e.message); }
    }, 5000);
    // Configurar webhook para recibir mensajes entrantes (bot de admisiones)
    setTimeout(async () => {
      try {
        const APP_URL = process.env.APP_URL || 'https://its-sistema-production.up.railway.app';
        // La URL lleva la clave secreta (?k=...): sin ella el sistema rechaza lo que llegue al webhook (ver waWebhookClave)
        await fetch(`${EVO_URL.replace(/\/+$/,'')}/webhook/set/${EVO_INSTANCE}`, {
          method: 'POST',
          headers: { 'apikey': EVO_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ webhook: { enabled: true, url: waWebhookUrl(APP_URL), events: ['MESSAGES_UPSERT', 'CONTACTS_UPSERT'] } })
        });
        console.log('[BOT] ✅ Webhook Evolution configurado →', APP_URL+'/webhook/whatsapp (con clave)');
        const confirmada = await waConfirmarClaveEnEvolution(EVO_URL, EVO_KEY, EVO_INSTANCE);
        console.log(confirmada ? '[BOT] 🔒 Evolution confirmó la clave del webhook: se rechaza todo lo que llegue sin ella.' : '[BOT] ⚠️ Evolution no confirmó la clave del webhook: por ahora se acepta sin clave (se reintenta en el próximo arranque).');
      } catch(e) { console.warn('[BOT] Webhook config falló:', e.message); }
    }, 8000);
  }
});

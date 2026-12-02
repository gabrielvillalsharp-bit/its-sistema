# ESTADO DEL PROYECTO — ITS Sistema

> Actualizado: 2026-11-30 — los números de línea (`~línea N`) de este archivo son de junio y ya se corrieron; ver «Actualización 2026-11-30» al final  
> Leer este archivo al inicio de cada nueva conversación para retomar sin perder contexto.

---

## Resumen ejecutivo

Sistema de gestión académica del Instituto Técnico Superior (Paraguay). Monolito Node.js + Express, SQLite, frontend HTML/JS sin framework, notificaciones por WhatsApp (Evolution API). Desplegado en Railway.

**Archivos críticos:**
- `backend/server.js` — ~14.600 líneas, toda la lógica de backend
- `backend/db.js` — schema SQLite + `calcularPuntaje()`
- `frontend/public/index.html` — ~1,5 MB (~22.300 líneas), SPA completa

---

## Sistema de pagos y cuotas (implementado completamente)

### Montos base fijos por cuota

| Año | Carrera | Cuotas | Monto |
|-----|---------|--------|-------|
| 1° | Todas | 1–10 | Gs. 300.000 |
| 2° | Todas (excl. Cosmiatría) | 1–10 | Gs. 400.000 |
| 2° | Cosmiatría | 1–5 (Marzo–Julio) | Gs. 300.000 |
| 2° | Cosmiatría | 6–10 (Agosto–Dic) | Gs. 400.000 |
| 3° | Todas | 1–10 | Gs. 400.000 |
| — | Mora (todos) | Día ≥ 11 del mes de la cuota | Gs. 50.000 |

**Regla de mora:** Cuota N vence el mes N+2 (Cuota 1 = Marzo, Cuota 2 = Abril, …). La mora se aplica solo si el mes actual > mes de la cuota, o si es el mismo mes y el día ≥ 11.

### Mapeo Cuota N → Mes

```
Cuota 1 = Marzo    Cuota 6 = Agosto
Cuota 2 = Abril    Cuota 7 = Setiembre
Cuota 3 = Mayo     Cuota 8 = Octubre
Cuota 4 = Junio    Cuota 9 = Noviembre
Cuota 5 = Julio    Cuota 10 = Diciembre
```

### Funciones clave — Backend (`server.js`)

```js
// Línea ~6856
function cuotaBaseAlumno(al, cuotaNum)
// al requiere: al.curso_anio, al.carrera_nombre

// Línea ~6867
function calcCuotasEstado(al)
// Devuelve array de 10 objetos: {n, concepto, mes, base, mora, esperado, totalPagado, diferencia, pagada, fecha}
```

### Funciones clave — Frontend (`index.html`)

```js
// Línea ~1529
const _MESES_CUOTA_GLOBAL = ['','Marzo','Abril',...,'Diciembre'];
function cuotaAMes(c)        // "Cuota 3" → "Mayo"
function cuotaBaseParaAlumno(al, cuotaNum)  // espejo del backend
```

---

## Tablas nuevas (agregadas en esta etapa)

### `deuda_exoneraciones`
```sql
id TEXT PRIMARY KEY, alumno_id TEXT, monto INTEGER, motivo TEXT,
director_id TEXT, fecha TEXT DEFAULT (datetime('now','localtime'))
```

### `compromisos_pago`
```sql
id TEXT PRIMARY KEY,        -- 'cp_' + Date.now()
alumno_id TEXT,
director_id TEXT,
fecha_limite TEXT,          -- 'YYYY-MM-DD'
monto_total INTEGER DEFAULT 0,
concepto TEXT,
estado TEXT DEFAULT 'pendiente',   -- 'pendiente' | 'vencido' | 'cancelado'
fecha_creacion TEXT,
fecha_pago TEXT,
pago_id TEXT
```

### Columnas nuevas en `pagos`
```sql
mora_exonerada INTEGER DEFAULT 0
mora_monto INTEGER DEFAULT 0
```

---

## Endpoints de pagos/deuda

| Método | Ruta | Auth | Descripción |
|--------|------|------|-------------|
| GET | `/api/alumnos/:id/deuda` | director \| alumno propio | Deuda bruta/neta + exoneraciones |
| POST | `/api/alumnos/:id/exonerar-deuda` | director | Registrar exoneración |
| DELETE | `/api/alumnos/:id/exonerar-deuda/:exonId` | director | Eliminar exoneración |
| GET | `/api/alumnos/:id/cuotas-estado` | director \| alumno propio | Estado 10 cuotas + compromiso activo |
| GET | `/api/alumnos/:id/compromiso-pago` | director \| alumno propio | Lista compromisos |
| POST | `/api/alumnos/:id/compromiso-pago` | director | Crear compromiso (cancela pendiente previo) |
| DELETE | `/api/alumnos/:id/compromiso-pago/:compId` | director | Eliminar compromiso |

**Respuesta de `/api/alumnos/:id/deuda`:**
```json
{
  "deudaBruta": 50000,
  "totalExonerado": 0,
  "deudaNeta": 50000,
  "detalle": [{ "concepto":"Cuota 3","base":300000,"esperado":350000,"pagado":300000,"diferencia":50000,"fecha":"..." }],
  "exoneraciones": []
}
```

**Respuesta de `/api/alumnos/:id/cuotas-estado`:**
```json
{
  "cuotas": [{ "n":1,"concepto":"Cuota 1","mes":3,"base":300000,"mora":0,"esperado":300000,"totalPagado":300000,"diferencia":0,"pagada":true,"fecha":"..." }],
  "todasPagadas": false,
  "compromiso": { "id":"cp_...", "estado":"pendiente", "fecha_limite":"2026-07-01", "monto_total":600000 }
}
```

---

## Compromisos de pago — reglas de negocio

1. **Director** crea un compromiso con fecha límite para un alumno con cuotas pendientes.
2. Al crear, el sistema cancela el compromiso pendiente anterior automáticamente.
3. El cron diario (7 AM) vence compromisos cuya `fecha_limite < hoy`.
4. Si hay compromiso `vencido`: **los docentes no pueden cargar notas finales** (final_ord, final_recuperatorio, complementario, extraordinario). El director sí puede.
5. Recordatorios WA: 3 días antes y 1 día antes de la fecha límite.

---

## UI — Panel de director (historial de pagos de alumno)

Función: `selAlumnoPago(alId)` — línea **~11996**

Botones en el header del alumno:
- ↕ Mover sección
- 🔓 Habilitar examen
- ✏ Modificar nombre
- 💸 Exonerar deuda (solo si deudaNeta > 0)
- 📋 Compromiso de pago (siempre visible para director)
- 🗑 Eliminar alumno

Cards que aparecen en el cuerpo:
1. **Estado financiero** (habilitación, beca)
2. **Card de deuda** (naranja, solo si deudaBruta > 0) — con tabla por cuota y botón exonerar
3. **Card de compromiso** (verde/rojo según estado) — con botón editar y ✕ eliminar
4. Estado de cuotas + exámenes con arancel
5. Recuperatorios habilitados
6. Habilitaciones de examen
7. Historial de pagos

Funciones relacionadas:
- `mExonerarDeuda(alId, deudaNeta)` — línea **~12452**
- `confirmarExoneracion(alId, deudaNeta)` — línea **~12497**
- `eliminarExoneracion(exonId, alId)` — línea **~12489**
- `mCompromisoPago(alId)` — línea **~12512**
- `guardarCompromiso(alId)` — línea **~12543**
- `eliminarCompromiso(compId, alId)` — línea **~12556**

---

## UI — Vista alumno (Mi estado de cuenta)

Función: `pgMiEstadoCuenta(el)` — línea **~14145**

Llama a:
- `GET /api/pagos/alumno/:id`
- `GET /api/alumnos/:id/deuda`
- `GET /api/alumnos/:id/cuotas-estado`

Muestra:
- Banner de compromiso activo/vencido (si existe)
- Cards: Total abonado | Cuota mensual (monto correcto por año) | Saldo pendiente
- Grilla de 11 celdas (Matrícula + Cuotas 1-10), color por estado
- Card de deuda acumulada (si existe)
- Historial agrupado por tipo

---

## Lógica de mora (backend y frontend)

**Backend — `POST /api/pagos` (~línea 2790):**
```js
const esCuotaMensual = /^cuota\s+\d+/i.test(concepto || '');
const cuotaNum = esCuotaMensual ? parseInt(...) : 0;
const cuotaMes = cuotaNum + 2;  // Cuota 1 → mes 3 (Marzo)
const hoy = new Date();
const vencioMora = esCuotaMensual &&
  (cuotaMes < mesActual || (cuotaMes === mesActual && diaActual >= 11));
const moraMonto = vencioMora ? 50000 : 0;
```

**Frontend — `pgActualizarMora()` (~línea 12944):**
Misma lógica. Muestra/oculta el campo de mora al registrar un pago.

---

## Cron jobs relacionados con pagos

| Expresión | Propósito |
|-----------|-----------|
| `0 7 * * *` | Vence compromisos expirados + WA recordatorio 3d y 1d antes |

---

## Convenciones de IDs

| Prefijo | Tabla |
|---------|-------|
| `a_` | alumnos |
| `u_` | usuarios |
| `d_` | docentes |
| `n_` | notas |
| `p_` | pagos |
| `de_` | deuda_exoneraciones |
| `cp_` | compromisos_pago |
| `wam_` | wa_mensajes |

---

## Variables de entorno requeridas

```
PORT              JWT_SECRET          DB_PATH
RAILWAY_VOLUME_MOUNT_PATH
EVOLUTION_URL     EVOLUTION_KEY       EVOLUTION_INSTANCE
GITHUB_BACKUP_TOKEN   GITHUB_BACKUP_REPO
ALLOWED_ORIGIN
```

**NUNCA hardcodear claves en el código.** Siempre en Railway environment variables.

---

## Migraciones — cómo agregar una

En `server.js`, justo después del bloque `init()`, agregar:

```js
try { db.prepare("ALTER TABLE tabla ADD COLUMN col TEXT").run(); } catch {}
// o para tablas nuevas:
try { db.exec(`CREATE TABLE IF NOT EXISTS nueva_tabla (...)`); } catch {}
```

---

## Cambios aplicados 2026-06-18

### Bug Cosmiatría — deuda falsa de 100k
`GET /api/pagos/alumno/:id` (server.js ~línea 2777) no incluía JOIN con `carreras`.
`al.carrera_nombre` llegaba `undefined` al frontend → `cuotaBaseParaAlumno` no detectaba
Cosmiatría y devolvía 400k en lugar de 300k para cuotas 1–5.
**Fix:** agregado `LEFT JOIN carreras c ON a.carrera_id=c.id` y `c.nombre as carrera_nombre`.

### Nueva lógica de bloqueo de notas finales (server.js ~línea 1633)
**Antes:** bloqueaba al docente solo si había compromiso VENCIDO.
**Ahora:** si el alumno tiene cuotas con diferencia > 0 → bloquea al docente,
SALVO que exista un compromiso en estado `pendiente` (que actúa como pase temporal).
Director siempre puede cargar notas sin restricción.

### Panel de alumno — UI refactorizada
- **3 cards → 1 card financiera unificada**: estado (badge) + fila de deuda colapsable
  (tabla oculta por defecto, toggle con "▾ Ver detalle") + fila de compromiso
  (solo visible si el director creó uno)
- **Pestañas sutiles**: Tab "💰 Pagos" (card financiera + grilla de cuotas/exámenes intacta)
  y Tab "📋 Historial" (recuperatorios + habilitaciones + historial de pagos).
  Función global `swPTab(id, tab)` en index.html.
- **Header limpio**: eliminados botones "Mover sección" y "Modificar nombre".
  Todos los botones del header con el mismo estilo `rgba(255,255,255,.15)`.

### Texto modal compromiso actualizado
Describe correctamente que el compromiso *habilita* al alumno para rendir finales,
y que vencido lo bloquea nuevamente.

---

## Bot WhatsApp + Gemini AI — arquitectura completa

### Infraestructura implementada
- `backend/gemini.js`: cliente REST minimalista para Google AI Studio
  - `geminiChat(systemPrompt, historial, mensaje)` → texto de respuesta
  - `geminiLeerComprobante(base64, mime)` → JSON con monto/fecha/banco/remitente/estado
  - Modelo: `gemini-2.5-flash` (REST, sin SDK). Hoy el punto único de IA es `backend/ia.js`: usa Claude (`claude.js`) si hay `ANTHROPIC_API_KEY` y, si no, cae a Gemini
  - Variable requerida: `GEMINI_API_KEY` en Railway

### Webhook y procesamiento de mensajes entrantes
- `POST /webhook/whatsapp` y `POST /api/whatsapp/webhook` → `manejarWebhookWA()`
- Soporta mensajes de texto, imágenes (comprobantes), JIDs @lid, grupos ignorados
- Imágenes → `analizarComprobanteWA()` → Gemini lee datos, guarda en `pagos_pendientes_wa`
- Texto → `procesarMensajeBot()` → Gemini genera respuesta con etiquetas internas `[[INTERESADO:...]]` / `[[CONSULTA:...]]`

### Bot de admisiones (`procesarMensajeBot`)
- Detecta si el remitente es alumno activo (por teléfono) → contexto diferente en system prompt
- Extrae etiquetas `[[INTERESADO:Nombre|Carrera]]` → guarda en `interesados_bot`
- Extrae etiquetas `[[CONSULTA:resumen]]` → guarda en `wa_consultas`
- Historial de conversación por número (Map en memoria, TTL 24h, max 16 turnos)
- Bot pausable/reanudable desde el panel (`configuracion.bot_pausado`)

### Tablas relacionadas al bot
| Tabla | Propósito |
|-------|-----------|
| `interesados_bot` | Personas externas interesadas en inscribirse |
| `wa_consultas` | Consultas de alumnos activos recibidas por el bot |
| `wa_bot_log` | Log de cada paso: recibido → gemini_llamando → gemini_ok/error → envio_ok/fallido |
| `wa_recibidos` | Todos los mensajes de texto entrantes |
| `pagos_pendientes_wa` | Comprobantes de transferencia recibidos vía WhatsApp |

### Endpoints de gestión del bot
| Ruta | Descripción |
|------|-------------|
| `GET /api/whatsapp/bot/estado` | Estado (pausado, geminiConfigurado, evolutionConfigurado) |
| `POST /api/whatsapp/bot/pausar` | Pausa el bot |
| `POST /api/whatsapp/bot/reanudar` | Reanuda el bot |
| `POST /api/whatsapp/webhook-test` | Simula mensaje entrante (para pruebas sin WhatsApp real) |
| `GET /api/whatsapp/bot-log` | Log de procesamiento del bot (últimas 200 entradas) |
| `DELETE /api/whatsapp/bot-log` | Limpia el log |
| `GET /api/interesados` | Lista de interesados capturados por el bot |
| `GET /api/consultas` | Lista de consultas de alumnos |

### UI del panel WhatsApp
- Tab "Bot": estado (badge activo/pausado + avisos si faltan variables), test de envío directo, simulador de mensaje entrante, últimos envíos del bot
- Tab "Log Bot": log detallado paso a paso con colores por evento
- Panel "Interesados" (`go('interesados')`): consultas pendientes, interesados por carrera, mensajes no leídos

### Correcciones aplicadas (2026-06-19)
**Bug historial con etiquetas internas:** el historial guardaba `respuestaIA` (con `[[INTERESADO:...]]`)
en lugar de `limpio` (sin etiquetas). Gemini veía sus propias etiquetas internas en la historia
y podía repetirlas o confundirse. **Fix:** `est.historial.push({ role:'model', texto: limpio })`.

**Mejora endpoint de estado:** `GET /api/whatsapp/bot/estado` ahora devuelve
`{ pausado, geminiConfigurado, evolutionConfigurado }`. El panel muestra advertencia visible
si `GEMINI_API_KEY` o variables EVOLUTION_* no están configuradas en Railway.

---

## Pendientes / ideas futuras (no implementados)

- Reporte de compromisos vencidos para el director
- Marcar compromiso como pagado automáticamente cuando el alumno regulariza todas las cuotas
- El alumno en vista Mi Estado de Cuenta no ve el monto del compromiso en la grilla de cuotas individuales (solo en el banner)

---

## Actualización 2026-11-30

- **Pruebas automáticas:** `npm test` (vitest + supertest) y `npm run test:notas`. Detalle en `tests/LEEME.md`. Las pruebas arrancan el servidor con `ITS_TEST=1` (sin puerto, sin cron, base temporal).
- **Railway corre Node 18:** una librería solo ESM funciona en la compu y tira abajo el servidor en Railway (`ERR_REQUIRE_ESM`). Por eso `pdfkit` está fijado en 0.15.2 y `backend/pdf.js` lo carga recién al generar un PDF.
- **Módulos nuevos en `backend/`:** `excel.js` (exceljs, reemplaza a `xlsx`), `fechas.js` (hora de Paraguay con dayjs), `pdf.js`, `pagos_recibos.js` (recibo único R-000123; los pagos se anulan en vez de borrarse), `codigos.js` (matrícula y numeración de constancias), `constancia_imagen.js` (constancia de pago en PNG), y para el bot de WhatsApp `ia.js`, `claude.js`, `gemini.js`, `prompt_comprobante.js` y `bot_tools.js`.
- **WhatsApp:** se envía por Twilio si están `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` y `TWILIO_WHATSAPP_FROM`, salvo que `WA_PROVIDER=evolution` fuerce Evolution. El envío de imágenes solo funciona con Evolution. El webhook entrante exige una clave (`?k=`), guardada en `configuracion` o fijada con `WA_WEBHOOK_KEY`.
- **Variables nuevas:** `ANTHROPIC_API_KEY`, `CLAUDE_MODEL`, `GEMINI_API_KEY`, `IA_PROVIDER`, `WA_PROVIDER`, `TWILIO_*`, `WA_WEBHOOK_KEY`, `WA_INTERVALO_MS`, `APP_URL`, `AVISO_INACTIVO_DESDE`. La lista con la función de cada una está en `CLAUDE.md`.
- **Aviso automático a inactivos:** desde el 4/12/2026 (`AVISO_INACTIVO_DESDE`), si un docente carga puntaje a un alumno Inactivo con teléfono, se le avisa por WhatsApp (máximo 1 aviso cada 14 días por alumno).
- **Seguridad:** `GET /api/setup` (reseteo de emergencia del director) ya no está abierto. Solo funciona si en Railway está definida `SETUP_KEY` (16+ caracteres) y se pasa como `?k=` o en el header `x-setup-key`; pone una contraseña aleatoria, la muestra una sola vez y cada intento queda en auditoría (`SETUP_FAIL`, `SETUP_RESET_DIRECTOR`). Sin `SETUP_KEY` responde 404. Pendiente: `db.js` crea al director con la clave por defecto `director123` al arrancar si falta; conviene cambiarla en el primer ingreso.

---

## Actualización 2026-12-02 — Recuperatorios finales en días seguidos

- **Qué hubo antes (respaldo del 26/11):** Parcial recuperatorio 1.er semestre 10–23/06 (81 exámenes); Final recuperatorio 1.er semestre 03–10/08 (87 exámenes, lunes a viernes seguidos, 17 por día); Parcial recuperatorio 2.º semestre 02–26/11 (85 exámenes). El Final recuperatorio del 2.º semestre todavía no existía.
- **Regla vigente:** los recuperatorios finales se rinden en días hábiles seguidos (lunes a viernes) dentro de un rango; ya no rige «un día sí, un día no». Único límite por alumno: no rinde 2 exámenes el mismo día. Un docente no tiene 2 exámenes a la misma hora el mismo día (la clase unificada es un solo examen). Horas: 19:00 (turno 1) y 20:40 (turno 2).
- **Generador:** botón «Generar Recuperatorios Finales» (pantalla Exámenes). Pide «Desde» y «Hasta» (precargadas 04/01/2027 y 15/01/2027), muestra la vista previa y recién al confirmar crea los exámenes y avisa a cada docente. API: `GET /api/examenes/preview-recuperatorios-finales?fecha_inicio=&fecha_fin=[&periodo_id=]` y `POST /api/examenes/crear-recuperatorios-finales`. El cálculo está en `backend/calendario_recuperatorios.js` (pruebas en `tests/calendario_recuperatorios.test.js`).
- **Qué materias entran:** las del semestre en curso que tienen Final Ordinario cargado. Quedan fuera porque todavía no tienen exámenes cargados (según el respaldo del 26/11): las 6 materias de la **carrera** Electricidad 2.° (el director aún no las cargó) y la **materia** Introducción a la Enfermería de Enfermería 1.° (no tiene ni parcial, ni recuperatorio, ni final). Contabilidad 1.° no tiene materias del 2.º semestre cargadas, así que tampoco entra. Lo que no entre en el rango NO se corre fuera de él: sale en la lista roja «no entra en el rango», con el motivo.
- **Correcciones del generador viejo:** usaba el período «activo» (podía ser el semestre equivocado) y guardaba ese período en el examen, por lo que el alumno no lo veía; ahora el período sale de la propia materia. Tampoco se escalonan horas de a 90 minutos (en agosto salieron 22:00, 23:30 y 01:00). La fecha en el aviso al docente sale como DD/MM/AAAA.
- **Caso que había (según el respaldo del 26/11):** una alumna de Cosmiatría 2.° tenía la ficha en 1.° B (cambio del 21/10, sin rastro en la auditoría) y por eso figuraba en 11 exámenes para 10 días hábiles: Guaraní de 1.° B no entraba. Se corrige cambiando su curso a 2.° en la ficha: desde esta actualización el sistema quita las planillas vacías del curso que deja (ver abajo). Con eso entran los 86 exámenes, ningún alumno rinde 2 el mismo día.
- **Generar de nuevo no pisa lo ya creado:** la vista previa considera los recuperatorios finales que ya existen en el rango (mismo alumno el mismo día, mismo docente a la misma hora) y solo programa lo que falta. `programar({ grupos, dias, previos })`.

## Actualización 2026-12-02 — Cambio de curso y regularización de alumnos

- **Cambio de curso dentro de la misma carrera** (`PUT /api/alumnos/:id` y `PUT /api/alumnos/:id/asignar`): `aplicarCambioDeCurso` quita las planillas VACÍAS del curso que el alumno deja y deja el cambio en la auditoría como `CAMBIO_CURSO` (antes quedaban las planillas viejas y no había rastro). Solo toca el curso que deja. «Vacía» = Pendiente, sin ninguna nota ni puntos de dirección, sin asistencia y sin habilitaciones de examen (`quitarPlanillasVacias`, que ahora también usa `aplicarCambioDeCarrera`: en un cambio de carrera además se conservan las planillas con asistencia o habilitaciones, como decía su comentario).
- **Regularización de datos viejos:** `GET /api/admin/regularizar-alumnos` (vista previa, no cambia nada) y `POST /api/admin/regularizar-alumnos` (aplica; solo director). Para alumnos Activos e Inactivos: (1) matrícula de otra carrera → la siguiente de su carrera (la anterior queda en la auditoría, `MATRICULA_CAMBIADA`); (2) planillas vacías de otra carrera → se quitan (`REGULARIZACION_PLANILLAS`); (3) planillas vacías en otro curso de la MISMA carrera → solo se listan (`revisar_curso`), porque no se sabe cuál curso es el correcto: se resuelve corrigiendo el curso en la ficha; (4) activos sin curso → solo se listan (`sin_curso`): hay que decidir a qué carrera y curso van. Es idempotente. Retirados y egresados no entran.
- **Situaciones halladas en el respaldo del 26/11:** 11 alumnos con matrícula de otra carrera (todos habían cambiado de carrera), 3 con planillas vacías de la carrera anterior, 1 con planillas vacías en otro curso de su carrera, 9 activos sin carrera ni curso (importados con un solo pago «Cuota 1»; ningún dato dice a qué carrera van) y 8 de Contabilidad 1.° sin planillas del 2.º semestre (el curso no tiene materias del 2.º semestre cargadas: no es un problema de los alumnos).
- **Pruebas:** `tests/cambio_de_curso.test.js`, `tests/regularizar_alumnos.test.js` y el bloque `previos` de `tests/calendario_recuperatorios.test.js`. `tests/respaldo.test.js` comprueba que las pruebas ya no borran el último respaldo de `backups/`.

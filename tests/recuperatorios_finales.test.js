import { describe, it, expect, beforeAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
const request = require('supertest');
const jwt = require('jsonwebtoken');

// Prueba de integración del generador de recuperatorios finales contra el servidor (vista previa → crear → vista previa otra vez).
// Error hallado al verificar contra una copia de la base: una segunda generación ignoraba los exámenes ya creados y podía poner uno
// nuevo el mismo día que otro examen del mismo alumno.
let app, db, director;
const auth = (r) => r.set('Authorization', 'Bearer ' + director);
const Q = '?fecha_inicio=2027-01-04&fecha_fin=2027-01-15';
const preview = () => auth(request(app).get('/api/examenes/preview-recuperatorios-finales' + Q));
const crear = () => auth(request(app).post('/api/examenes/crear-recuperatorios-finales')).send({});

beforeAll(() => {
  process.env.ITS_TEST = '1';
  process.env.DB_PATH = path.join(os.tmpdir(), 'its_vitest_recup_' + Date.now() + '.db');
  process.env.JWT_SECRET = 'secreto-de-pruebas';
  for (const k of ['EVOLUTION_URL', 'EVOLUTION_KEY', 'EVOLUTION_INSTANCE', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
    'GITHUB_BACKUP_REPO', 'GITHUB_BACKUP_TOKEN', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_WHATSAPP_FROM', 'RAILWAY_VOLUME_MOUNT_PATH']) process.env[k] = '';
  ({ app, db } = require('../backend/server.js'));
  director = jwt.sign({ id: 'u_director', nombre: 'D', apellido: 'S', rol: 'director', email: 'd@its', docenteId: null, alumnoId: null, sede: 'pjc' }, 'secreto-de-pruebas', { expiresIn: '1h' });
});

describe('recuperatorios finales: vista previa, creación y segunda generación', () => {
  let asigs, per;
  beforeAll(() => {
    per = db.prepare('SELECT id FROM periodos ORDER BY id LIMIT 1').get().id;
    asigs = db.prepare('SELECT id FROM asignaciones WHERE curso_id=? AND periodo_id=? ORDER BY id').all('cosA_1a', per).map(r => r.id);
    // Final ordinario cargado en cada materia del curso, y un alumno que las cursa todas (así no puede rendir dos el mismo día)
    asigs.forEach(a => db.prepare("INSERT OR IGNORE INTO examenes (id,asignacion_id,tipo,fecha,hora,periodo_id) VALUES (?,?,'final_ord','2026-12-10','19:00',?)").run('t_fo_' + a, a, per));
    db.prepare("INSERT INTO alumnos (id,nombre,apellido,ci,estado,curso_id,carrera_id) VALUES ('t_rf1','Nom','Rf1','8800101','Activo','cosA_1a','cosA')").run();
    asigs.forEach(a => db.prepare("INSERT OR IGNORE INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,'Pendiente')").run('n_rf1_' + a, 't_rf1', a));
  });
  const fechasDe = () => db.prepare("SELECT e.asignacion_id a, e.fecha f FROM examenes e WHERE e.tipo='final_recuperatorio' AND e.asignacion_id IN (" + asigs.map(() => '?').join(',') + ")").all(...asigs);

  it('el alumno rinde un examen por día y todos entran en el rango', async () => {
    const r = await preview();
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const mios = r.body.resultado.filter(e => asigs.includes(e.asignacion_id));
    expect(mios.length).toBe(asigs.length);
    expect(new Set(mios.map(e => e.fecha)).size).toBe(asigs.length);
    expect(r.body.sin_fecha.filter(e => asigs.includes(e.asignacion_id))).toEqual([]);
    mios.forEach(e => { expect(e.fecha >= '2027-01-04' && e.fecha <= '2027-01-15').toBe(true); });
    const c = await crear();
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(fechasDe().length).toBe(asigs.length);
  });

  it('generar de nuevo no vuelve a programar lo ya creado', async () => {
    const r = await preview();
    expect(r.body.resultado.filter(e => asigs.includes(e.asignacion_id))).toEqual([]);
    expect(r.body.ya_programadas).toBeGreaterThanOrEqual(asigs.length);
  });

  it('si falta UN examen, el nuevo cae en un día en que el alumno está libre (no encima de los ya creados)', async () => {
    const creados = fechasDe().sort((a, b) => a.f.localeCompare(b.f));
    // se saca el del último día: sin tener en cuenta lo ya creado, el generador elegiría el primer día del rango, que ya está ocupado
    const quitado = creados[creados.length - 1];
    db.prepare("DELETE FROM examenes WHERE asignacion_id=? AND tipo='final_recuperatorio'").run(quitado.a);
    const ocupados = new Set(creados.slice(0, -1).map(x => x.f));

    const r = await preview();
    const nuevos = r.body.resultado.filter(e => asigs.includes(e.asignacion_id));
    expect(nuevos.length).toBe(1);
    expect(nuevos[0].asignacion_id).toBe(quitado.a);
    expect(ocupados.has(nuevos[0].fecha), `cae el ${nuevos[0].fecha}, día en que el alumno ya rinde otro examen`).toBe(false);
    expect(r.body.sin_fecha.filter(e => asigs.includes(e.asignacion_id))).toEqual([]);
  });
});

import { describe, it, expect, beforeAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
const request = require('supertest');
const jwt = require('jsonwebtoken');

// Datos que usa el «Acta de examen — alumnos habilitados» (Gestión de Alumnos → Habilitados → Imprimir PDF):
// la lista de habilitados trae la fecha cargada en el sistema para ese examen (el director puede cambiarla al imprimir).
let app, db, director, asig;
const lista = async () => (await request(app).get('/api/admin/habilitados').set('Authorization', 'Bearer ' + director)).body;

beforeAll(() => {
  process.env.ITS_TEST = '1';
  process.env.DB_PATH = path.join(os.tmpdir(), 'its_vitest_acta_' + Date.now() + '.db');
  process.env.JWT_SECRET = 'secreto-de-pruebas';
  for (const k of ['EVOLUTION_URL', 'EVOLUTION_KEY', 'EVOLUTION_INSTANCE', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
    'GITHUB_BACKUP_REPO', 'GITHUB_BACKUP_TOKEN', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_WHATSAPP_FROM', 'RAILWAY_VOLUME_MOUNT_PATH']) process.env[k] = '';
  ({ app, db } = require('../backend/server.js'));
  director = jwt.sign({ id: 'u_director', nombre: 'D', apellido: 'S', rol: 'director', email: 'd@its', docenteId: null, alumnoId: null, sede: 'pjc' }, 'secreto-de-pruebas', { expiresIn: '1h' });
  asig = db.prepare('SELECT id, periodo_id FROM asignaciones WHERE curso_id=? ORDER BY id').get('cosA_1a');
  db.prepare("DELETE FROM examenes WHERE asignacion_id=?").run(asig.id);
  db.prepare("INSERT INTO alumnos (id,nombre,apellido,ci,estado,curso_id,carrera_id) VALUES ('t_ac1','Nom','Acta','9900101','Activo','cosA_1a','cosA')").run();
  const hab = db.prepare("INSERT INTO habilitaciones_examen (id,alumno_id,asignacion_id,tipo_examen,habilitado) VALUES (?,'t_ac1',?,?,1)");
  ['final_ord', 'parcial_recuperatorio', 'complementario'].forEach(t => hab.run('hab_ac_' + t, asig.id, t));
  const ex = db.prepare('INSERT INTO examenes (id,asignacion_id,tipo,fecha,periodo_id) VALUES (?,?,?,?,?)');
  ex.run('t_ex_fo', asig.id, 'final_ord', '2026-12-10', asig.periodo_id);
  ex.run('t_ex_rec', asig.id, 'Recuperatorio', '2026-11-05', asig.periodo_id);   // así se guarda el Parcial Recuperatorio
});

describe('habilitados: datos para el acta de examen', () => {
  const de = (filas, tipo) => filas.find(f => f.alumno_id === 't_ac1' && f.tipo_examen === tipo);

  it('trae la fecha del examen cargada en el sistema (también la del Parcial Recuperatorio)', async () => {
    const filas = await lista();
    expect(de(filas, 'final_ord').fecha_examen).toBe('2026-12-10');
    expect(de(filas, 'parcial_recuperatorio').fecha_examen).toBe('2026-11-05');
  });

  it('si el examen no tiene fecha cargada, viene vacía (se escribe a mano al imprimir)', async () => {
    expect(de(await lista(), 'complementario').fecha_examen).toBeNull();
  });

  it('trae materia, carrera, período y una sola fila por habilitación', async () => {
    const filas = await lista();
    const f = de(filas, 'final_ord');
    expect(f.materia_nombre).toBeTruthy();
    expect(f.carrera_nombre).toBeTruthy();
    expect(f.periodo_nombre).toBeTruthy();
    expect(f.asignacion_id).toBe(asig.id);
    expect(filas.filter(x => x.alumno_id === 't_ac1').length).toBe(3);
  });
});

describe('habilitados: vista del docente (solo lectura)', () => {
  const comoDocente = async (docenteId) => (await request(app).get('/api/docente/habilitados')
    .set('Authorization', 'Bearer ' + jwt.sign({ id: 'u_x', rol: 'docente', docenteId, sede: 'pjc' }, 'secreto-de-pruebas'))).body;

  it('ve solo los habilitados de sus materias, con la fecha del examen', async () => {
    db.prepare("INSERT OR IGNORE INTO usuarios (id,nombre,apellido,email,password_hash,rol) VALUES ('u_dv','D','V','dv@its','x','docente')").run();
    db.prepare("INSERT OR IGNORE INTO docentes (id,usuario_id) VALUES ('d_vista','u_dv')").run();
    db.prepare("UPDATE asignaciones SET docente_id='d_vista' WHERE id=?").run(asig.id);
    const mias = (await comoDocente('d_vista')).filter(f => f.alumno_id === 't_ac1');
    expect(mias.length).toBe(3);
    expect(mias.find(f => f.tipo_examen === 'parcial_recuperatorio').fecha_examen).toBe('2026-11-05');
    expect(await comoDocente('d_otro')).toEqual([]);
  });
});

describe('Gestión de Alumnos: errores corregidos', () => {
  const get = (ruta) => request(app).get(ruta).set('Authorization', 'Bearer ' + director);

  it('la tarjeta Inactivos lista a los alumnos inactivos', async () => {
    db.prepare("INSERT INTO alumnos (id,nombre,apellido,ci,estado,curso_id,carrera_id) VALUES ('t_in1','Nom','Inac','9900102','Inactivo','cosA_1a','cosA')").run();
    const r = await get('/api/gestion-alumnos/inactivos');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(JSON.stringify(r.body)).toContain('t_in1');
  });

  it('«Pagó — falta nota» trae la fecha del Parcial Recuperatorio, una sola fila por habilitación', async () => {
    db.prepare("INSERT INTO examenes (id,asignacion_id,tipo,fecha,periodo_id) VALUES ('t_ex_fo2',?,'final_ord','2026-12-17',?)").run(asig.id, asig.periodo_id);
    const mias = (await get('/api/admin/habilitados-sin-nota')).body.filter(f => f.alumno_id === 't_ac1');
    expect(mias.find(f => f.tipo_examen === 'parcial_recuperatorio').fecha_examen).toBe('2026-11-05');
    expect(mias.filter(f => f.tipo_examen === 'final_ord').map(f => f.fecha_examen)).toEqual(['2026-12-17']);
  });
});

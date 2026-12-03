import { describe, it, expect, beforeAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
const request = require('supertest');
const jwt = require('jsonwebtoken');

// Regularización de datos de alumnos que quedaron de antes de que el sistema limpiara los cambios de carrera/curso (casos reales, 2026):
//  · alumnos con matrícula de OTRA carrera (p. ej. IQ-2026-025 en una alumna de Cosmiatría)
//  · alumnos que pasaron de carrera y conservan planillas VACÍAS de la carrera anterior (aparecían en exámenes que ya no les corresponden)
//  · alumnos con planillas vacías en otro curso de la MISMA carrera: no se sabe cuál es el correcto, se listan para decidir (no se borra)
//  · activos sin curso: se listan
// GET = vista previa (no cambia nada). POST = aplica y deja cada cambio en la auditoría.
let app, db, director, docente;
const auth = (r) => r.set('Authorization', 'Bearer ' + director);
const PER = 1;

beforeAll(() => {
  process.env.ITS_TEST = '1';
  process.env.DB_PATH = path.join(os.tmpdir(), 'its_vitest_regul_' + Date.now() + '.db');
  process.env.JWT_SECRET = 'secreto-de-pruebas';
  for (const k of ['EVOLUTION_URL', 'EVOLUTION_KEY', 'EVOLUTION_INSTANCE', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
    'GITHUB_BACKUP_REPO', 'GITHUB_BACKUP_TOKEN', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_WHATSAPP_FROM', 'RAILWAY_VOLUME_MOUNT_PATH']) process.env[k] = '';
  ({ app, db } = require('../backend/server.js'));
  try { db.prepare('ALTER TABLE alumnos ADD COLUMN direccion TEXT').run(); } catch {}
  director = jwt.sign({ id: 'u_director', nombre: 'D', apellido: 'S', rol: 'director', email: 'd@its', docenteId: null, alumnoId: null, sede: 'pjc' }, 'secreto-de-pruebas', { expiresIn: '1h' });
  docente = jwt.sign({ id: 'u_doc', nombre: 'Doc', apellido: 'X', rol: 'docente', email: 'doc@its', docenteId: 'd_x', alumnoId: null, sede: 'pjc' }, 'secreto-de-pruebas', { expiresIn: '1h' });
});

let seq = 0;
const asigsDe = (curso) => db.prepare('SELECT id FROM asignaciones WHERE curso_id=? AND periodo_id=? ORDER BY id').all(curso, PER).map(r => r.id);
const codigo = (carrera) => db.prepare('SELECT codigo FROM carreras WHERE id=?').get(carrera).codigo;
function alumno({ carrera, curso = null, matricula = null, estado = 'Activo', planillas = [] }) {
  const id = 't_rg' + (++seq);
  db.prepare("INSERT INTO alumnos (id,nombre,apellido,ci,estado,curso_id,carrera_id,matricula) VALUES (?,?,?,?,?,?,?,?)").run(id, 'Nom' + id, 'Ape' + id, '77' + (1000 + seq), estado, curso, carrera, matricula);
  planillas.forEach(c => asigsDe(c).forEach(a => db.prepare("INSERT INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,'Pendiente')").run('n_' + id + '_' + a, id, a)));
  return id;
}
const planillas = (al, curso) => db.prepare('SELECT COUNT(*) n FROM notas n JOIN asignaciones a ON a.id=n.asignacion_id WHERE n.alumno_id=? AND a.curso_id=?').get(al, curso).n;
const matricula = (al) => db.prepare('SELECT matricula FROM alumnos WHERE id=?').get(al).matricula;
const preview = () => auth(request(app).get('/api/admin/regularizar-alumnos'));
const aplicar = () => auth(request(app).post('/api/admin/regularizar-alumnos')).send({});
const filaDe = (lista, al) => lista.find(x => x.alumno_id === al);

describe('regularización de alumnos', () => {
  it('solo el director puede ver o aplicar la regularización', async () => {
    expect((await request(app).get('/api/admin/regularizar-alumnos')).status).toBe(401);
    expect((await request(app).get('/api/admin/regularizar-alumnos').set('Authorization', 'Bearer ' + docente)).status).toBe(403);
    expect((await request(app).post('/api/admin/regularizar-alumnos').set('Authorization', 'Bearer ' + docente).send({})).status).toBe(403);
  });

  it('la vista previa (GET) lista los casos y NO cambia nada', async () => {
    const mal = alumno({ carrera: 'cosA', curso: 'cosA_1a', matricula: 'IQ-2026-025', planillas: ['cosA_1a'] });
    const ant = alumno({ carrera: 'instr', curso: 'instr_1u', matricula: codigo('instr') + '-2025-801', planillas: ['instr_1u', 'farm_1u'] });
    const antes = db.prepare('SELECT COUNT(*) n FROM notas').get().n;
    const nAud = db.prepare('SELECT COUNT(*) n FROM auditoria').get().n;

    const r = await preview();
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.aplicado).toBe(false);
    expect(filaDe(r.body.matriculas, mal)).toMatchObject({ matricula_actual: 'IQ-2026-025' });
    expect(filaDe(r.body.planillas_otra_carrera, ant)).toMatchObject({ planillas_vacias: asigsDe('farm_1u').length });

    expect(matricula(mal)).toBe('IQ-2026-025');
    expect(planillas(ant, 'farm_1u')).toBe(asigsDe('farm_1u').length);
    expect(db.prepare('SELECT COUNT(*) n FROM notas').get().n).toBe(antes);
    expect(db.prepare('SELECT COUNT(*) n FROM auditoria').get().n).toBe(nAud);
  });

  it('al aplicar (POST) la matrícula pasa a la de su carrera y la anterior queda en la auditoría', async () => {
    const mal = alumno({ carrera: 'cosA', curso: 'cosA_1a', matricula: 'IQ-2026-701' });
    const bien = alumno({ carrera: 'cosA', curso: 'cosA_1a', matricula: codigo('cosA') + '-2025-802' });
    const r = await aplicar();
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.aplicado).toBe(true);
    expect(matricula(mal).split('-')[0]).toBe(codigo('cosA'));
    expect(matricula(mal)).not.toBe('IQ-2026-701');
    expect(matricula(bien)).toBe(codigo('cosA') + '-2025-802');           // la que ya correspondía no se toca
    const aud = db.prepare("SELECT detalle FROM auditoria WHERE registro_id=? AND accion='MATRICULA_CAMBIADA'").get(mal);
    expect(JSON.parse(aud.detalle)).toMatchObject({ antes: 'IQ-2026-701', despues: matricula(mal) });
    expect(filaDe(r.body.matriculas, mal)).toMatchObject({ matricula_actual: 'IQ-2026-701', matricula_nueva: matricula(mal) });
  });

  it('quita las planillas VACÍAS de otra carrera y conserva las que tienen notas, asistencia o habilitación y las de su propia carrera', async () => {
    const al = alumno({ carrera: 'instr', curso: 'instr_1u', matricula: codigo('instr') + '-2025-803', planillas: ['instr_1u', 'farm_1u'] });
    const [conNota, conAsistencia, conHabilitacion, ...vacias] = asigsDe('farm_1u');
    db.prepare('UPDATE notas SET tp1=5 WHERE alumno_id=? AND asignacion_id=?').run(al, conNota);
    db.prepare("INSERT INTO asistencia (id,alumno_id,asignacion_id,fecha,estado) VALUES (?,?,?,'2026-05-20','P')").run('as_' + al, al, conAsistencia);
    db.prepare("INSERT INTO habilitaciones_examen (id,alumno_id,asignacion_id,tipo_examen,habilitado) VALUES (?,?,?,'final_ord',1)").run('hab_' + al, al, conHabilitacion);

    const r = await aplicar();
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(planillas(al, 'farm_1u')).toBe(3);                             // quedan las 3 que tienen algo
    expect(planillas(al, 'instr_1u')).toBe(asigsDe('instr_1u').length);   // las de su carrera, intactas
    expect(filaDe(r.body.planillas_otra_carrera, al)).toMatchObject({ planillas_vacias: vacias.length });
    const aud = db.prepare("SELECT detalle FROM auditoria WHERE registro_id=? AND accion='REGULARIZACION_PLANILLAS'").get(al);
    expect(JSON.parse(aud.detalle)).toMatchObject({ planillas_vacias_quitadas: vacias.length });
  });

  it('una planilla de otra carrera que solo tiene la marca de Ausente se conserva', async () => {
    const al = alumno({ carrera: 'instr', curso: 'instr_1u', matricula: codigo('instr') + '-2025-805', planillas: ['instr_1u', 'farm_1u'] });
    const [conAusente] = asigsDe('farm_1u');
    db.prepare('UPDATE notas SET ausente=1 WHERE alumno_id=? AND asignacion_id=?').run(al, conAusente);
    const r = await aplicar();
    expect(r.status).toBe(200);
    expect(planillas(al, 'farm_1u')).toBe(1);
    expect(filaDe(r.body.planillas_otra_carrera, al)).toMatchObject({ planillas_vacias: asigsDe('farm_1u').length - 1 });
    const aud = db.prepare("SELECT detalle FROM auditoria WHERE registro_id=? AND accion='REGULARIZACION_PLANILLAS'").get(al);
    expect(JSON.parse(aud.detalle).asignaciones_quitadas).not.toContain(conAusente);
  });

  it('planillas vacías en OTRO CURSO DE LA MISMA carrera (alumna de 2.° con la ficha en 1.° B): se listan para decidir y NO se borran', async () => {
    const al = alumno({ carrera: 'cosA', curso: 'cosA_1b', matricula: codigo('cosA') + '-2025-804', planillas: ['cosA_1b', 'cosA_2u'] });
    const r = await aplicar();
    expect(r.status).toBe(200);
    const f = filaDe(r.body.revisar_curso, al);
    expect(f).toMatchObject({ curso_ficha: 'cosA_1b', curso_planillas: 'cosA_2u', planillas_vacias: asigsDe('cosA_2u').length });
    expect(planillas(al, 'cosA_1b')).toBe(asigsDe('cosA_1b').length);
    expect(planillas(al, 'cosA_2u')).toBe(asigsDe('cosA_2u').length);
  });

  it('los activos sin curso se listan y no se tocan; retirados y egresados no entran en la regularización', async () => {
    const sin = alumno({ carrera: null, curso: null });
    const retirado = alumno({ carrera: 'cosA', curso: 'cosA_1a', matricula: 'IQ-2026-899', estado: 'Retirado' });
    const egresado = alumno({ carrera: 'instr', curso: 'instr_1u', matricula: 'FAR-2026-898', estado: 'Egresado', planillas: ['farm_1u'] });
    const r = await aplicar();
    expect(filaDe(r.body.sin_curso, sin)).toBeTruthy();
    expect(matricula(retirado)).toBe('IQ-2026-899');
    expect(matricula(egresado)).toBe('FAR-2026-898');
    expect(planillas(egresado, 'farm_1u')).toBe(asigsDe('farm_1u').length);
    expect(filaDe(r.body.matriculas, retirado)).toBeUndefined();
  });

  it('es idempotente: una segunda aplicación no cambia nada más', async () => {
    await aplicar();
    const nAud = db.prepare('SELECT COUNT(*) n FROM auditoria').get().n;
    const nNotas = db.prepare('SELECT COUNT(*) n FROM notas').get().n;
    const r = await aplicar();
    expect(r.body.matriculas).toEqual([]);
    expect(r.body.planillas_otra_carrera).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) n FROM auditoria').get().n).toBe(nAud);
    expect(db.prepare('SELECT COUNT(*) n FROM notas').get().n).toBe(nNotas);
  });
});

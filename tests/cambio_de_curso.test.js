import { describe, it, expect, beforeAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
const request = require('supertest');
const jwt = require('jsonwebtoken');

// Caso real (diciembre 2026): una alumna de Cosmiatría 2.° quedó con la ficha en 1.° B. Al corregir la ficha, el sistema creaba/recuperaba
// las planillas del 2.° pero dejaba las del 1.° B: la alumna seguía figurando en las materias de ese curso (exámenes, listas, calendario)
// y el cambio no dejaba rastro en la auditoría. Ahora, al cambiar de curso dentro de la misma carrera se quitan las planillas VACÍAS del
// curso que deja y se audita (CAMBIO_CURSO). Lo que tiene datos se conserva.
let app, db, director;
const auth = (r) => r.set('Authorization', 'Bearer ' + director);
const PER = 1;

beforeAll(() => {
  process.env.ITS_TEST = '1';
  process.env.DB_PATH = path.join(os.tmpdir(), 'its_vitest_curso_' + Date.now() + '.db');
  process.env.JWT_SECRET = 'secreto-de-pruebas';
  for (const k of ['EVOLUTION_URL', 'EVOLUTION_KEY', 'EVOLUTION_INSTANCE', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
    'GITHUB_BACKUP_REPO', 'GITHUB_BACKUP_TOKEN', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_WHATSAPP_FROM', 'RAILWAY_VOLUME_MOUNT_PATH']) process.env[k] = '';
  ({ app, db } = require('../backend/server.js'));
  // una base nueva no trae algunas columnas que la de producción sí tiene (ver tests/LEEME.md)
  try { db.prepare('ALTER TABLE alumnos ADD COLUMN direccion TEXT').run(); } catch {}
  director =jwt.sign({ id: 'u_director', nombre: 'D', apellido: 'S', rol: 'director', email: 'd@its', docenteId: null, alumnoId: null, sede: 'pjc' }, 'secreto-de-pruebas', { expiresIn: '1h' });
});

let seq = 0;
const asigsDe = (curso) => db.prepare('SELECT id FROM asignaciones WHERE curso_id=? AND periodo_id=? ORDER BY id').all(curso, PER).map(r => r.id);
// Alumno con ficha en `fichaCurso` y planillas vacías en cada uno de `conPlanillasEn`
function alumno(fichaCurso, conPlanillasEn, carrera = 'cosA') {
  const id = 't_cc' + (++seq);
  db.prepare("INSERT INTO alumnos (id,nombre,apellido,ci,estado,curso_id,carrera_id) VALUES (?,?,?,?,'Activo',?,?)").run(id, 'Nom' + id, 'Ape' + id, '66' + (1000 + seq), fichaCurso, carrera);
  conPlanillasEn.forEach(c => asigsDe(c).forEach(a => db.prepare("INSERT INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,'Pendiente')").run('n_' + id + '_' + a, id, a)));
  return id;
}
const planillas = (al, curso) => db.prepare('SELECT COUNT(*) n FROM notas n JOIN asignaciones a ON a.id=n.asignacion_id WHERE n.alumno_id=? AND a.curso_id=?').get(al, curso).n;
const ultima = (al, accion) => { const r = db.prepare('SELECT detalle FROM auditoria WHERE registro_id=? AND accion=? ORDER BY rowid DESC LIMIT 1').get(al, accion); return r ? JSON.parse(r.detalle) : null; };
const cuantas = (al, accion) => db.prepare('SELECT COUNT(*) n FROM auditoria WHERE registro_id=? AND accion=?').get(al, accion).n;
const editar = (al, body) => auth(request(app).put('/api/alumnos/' + al)).send(body);
const asignar = (al, body) => auth(request(app).put('/api/alumnos/' + al + '/asignar')).send(body);

describe('cambio de curso dentro de la misma carrera (Cosmiatría 1.° B → 2.°)', () => {
  it('el caso real: se corrige la ficha a 2.° y se van las planillas vacías del 1.° B; las del 2.° (con datos) quedan', async () => {
    const al = alumno('cosA_1b', ['cosA_1b', 'cosA_2u']);
    const delDos = asigsDe('cosA_2u');
    // datos reales en el 2.°: puntos del director y asistencia
    db.prepare('UPDATE notas SET director_pts=2, puntaje_total=2 WHERE alumno_id=? AND asignacion_id=?').run(al, delDos[0]);
    db.prepare("INSERT INTO asistencia (id,alumno_id,asignacion_id,fecha,estado) VALUES (?,?,?,'2026-05-20','P')").run('as_' + al, al, delDos[1]);
    expect(planillas(al, 'cosA_1b')).toBe(6);

    const r = await editar(al, { curso_id: 'cosA_2u' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);

    expect(db.prepare('SELECT curso_id FROM alumnos WHERE id=?').get(al).curso_id).toBe('cosA_2u');
    expect(planillas(al, 'cosA_1b')).toBe(0);
    expect(planillas(al, 'cosA_2u')).toBe(delDos.length);
    expect(db.prepare('SELECT director_pts, puntaje_total FROM notas WHERE alumno_id=? AND asignacion_id=?').get(al, delDos[0])).toEqual({ director_pts: 2, puntaje_total: 2 });
    expect(db.prepare('SELECT COUNT(*) n FROM asistencia WHERE alumno_id=?').get(al).n).toBe(1);
    // queda en la auditoría
    expect(ultima(al, 'CAMBIO_CURSO')).toMatchObject({ curso_anterior: 'cosA_1b', curso_nuevo: 'cosA_2u', notas_vacias_quitadas: 6 });
    expect(cuantas(al, 'CAMBIO_CARRERA')).toBe(0);
  });

  it('lo mismo desde "Mover alumno a otra sección" (/asignar)', async () => {
    const al = alumno('cosA_1b', ['cosA_1b']);
    const r = await asignar(al, { carrera_id: 'cosA', curso_id: 'cosA_2u' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(planillas(al, 'cosA_1b')).toBe(0);
    expect(planillas(al, 'cosA_2u')).toBeGreaterThan(0);
    expect(ultima(al, 'CAMBIO_CURSO')).toMatchObject({ curso_anterior: 'cosA_1b', curso_nuevo: 'cosA_2u', notas_vacias_quitadas: 6 });
  });

  it('las planillas del curso anterior que ya tienen algo (nota, asistencia o habilitación) se conservan; solo se van las vacías', async () => {
    const al = alumno('cosA_1b', ['cosA_1b']);
    const [conNota, conAsistencia, conHabilitacion, ...vacias] = asigsDe('cosA_1b');
    db.prepare('UPDATE notas SET tp1=4 WHERE alumno_id=? AND asignacion_id=?').run(al, conNota);
    db.prepare("INSERT INTO asistencia (id,alumno_id,asignacion_id,fecha,estado) VALUES (?,?,?,'2026-05-21','A')").run('as2_' + al, al, conAsistencia);
    db.prepare("INSERT INTO habilitaciones_examen (id,alumno_id,asignacion_id,tipo_examen,habilitado) VALUES (?,?,?,'final_ord',1)").run('hab_' + al, al, conHabilitacion);

    expect((await editar(al, { curso_id: 'cosA_2u' })).status).toBe(200);

    const quedan = db.prepare('SELECT n.asignacion_id a FROM notas n JOIN asignaciones x ON x.id=n.asignacion_id WHERE n.alumno_id=? AND x.curso_id=?').all(al, 'cosA_1b').map(r => r.a).sort();
    expect(quedan).toEqual([conNota, conAsistencia, conHabilitacion].sort());
    expect(ultima(al, 'CAMBIO_CURSO').notas_vacias_quitadas).toBe(vacias.length);
  });

  it('no toca planillas de OTROS cursos que no son el que deja (p. ej. una materia pendiente de 1.° A)', async () => {
    const al = alumno('cosA_1b', ['cosA_1b', 'cosA_1a']);
    expect((await editar(al, { curso_id: 'cosA_2u' })).status).toBe(200);
    expect(planillas(al, 'cosA_1b')).toBe(0);
    expect(planillas(al, 'cosA_1a')).toBe(asigsDe('cosA_1a').length);
  });

  it('guardar la ficha SIN cambiar de curso no quita nada ni registra un cambio', async () => {
    const al = alumno('cosA_1b', ['cosA_1b', 'cosA_2u']);
    const r = await editar(al, { telefono: '0981123456', curso_id: 'cosA_1b' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(planillas(al, 'cosA_1b')).toBe(6);
    expect(planillas(al, 'cosA_2u')).toBe(asigsDe('cosA_2u').length);
    expect(cuantas(al, 'CAMBIO_CURSO')).toBe(0);
  });

  it('un alumno sin curso previo que recibe uno no pierde nada y no se registra como cambio de curso', async () => {
    const al = alumno(null, ['cosA_1b']);
    expect((await editar(al, { curso_id: 'cosA_2u' })).status).toBe(200);
    expect(planillas(al, 'cosA_1b')).toBe(6);
    expect(cuantas(al, 'CAMBIO_CURSO')).toBe(0);
  });

  it('una planilla que solo tiene la marca de Ausente (sin notas) NO es una planilla vacía: se conserva', async () => {
    const al = alumno('cosA_1b', ['cosA_1b']);
    const [conAusente] = asigsDe('cosA_1b');
    db.prepare('UPDATE notas SET ausente=1 WHERE alumno_id=? AND asignacion_id=?').run(al, conAusente);
    expect((await editar(al, { curso_id: 'cosA_2u' })).status).toBe(200);
    const quedan = db.prepare('SELECT n.asignacion_id a FROM notas n JOIN asignaciones x ON x.id=n.asignacion_id WHERE n.alumno_id=? AND x.curso_id=?').all(al, 'cosA_1b').map(r => r.a);
    expect(quedan).toEqual([conAusente]);
    expect(ultima(al, 'CAMBIO_CURSO').notas_vacias_quitadas).toBe(5);
  });

  it('la auditoría deja QUÉ planillas se quitaron (las materias), no solo cuántas', async () => {
    const al = alumno('cosA_1b', ['cosA_1b']);
    expect((await editar(al, { curso_id: 'cosA_2u' })).status).toBe(200);
    const d = ultima(al, 'CAMBIO_CURSO');
    expect(d.asignaciones_quitadas.slice().sort()).toEqual(asigsDe('cosA_1b').sort());
  });

  it('si el curso nuevo es de OTRA carrera la ficha queda inconsistente: no se borra nada y queda el rastro', async () => {
    const al = alumno('cosA_1b', ['cosA_1b']);
    const r = await editar(al, { curso_id: 'farm_1u' });   // la carrera sigue siendo Cosmiatría
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(planillas(al, 'cosA_1b')).toBe(6);
    expect(ultima(al, 'CAMBIO_CURSO')).toMatchObject({ curso_anterior: 'cosA_1b', curso_nuevo: 'farm_1u', notas_vacias_quitadas: 0 });
    expect(ultima(al, 'CAMBIO_CURSO').omitido).toMatch(/carrera/);
  });

  it('la importación de planilla de pagos que mueve a un alumno de curso también quita las planillas vacías del curso que deja', async () => {
    const al = alumno('cosA_1b', ['cosA_1b']);
    const r = await auth(request(app).post('/api/pagos/importar-planilla-confirmada')).send({
      carrera_id: 'cosA', curso_id: 'cosA_2u', conceptos: [], filas: [{ alumno_id: al, nombreCompleto: 'Nom Ape', nombre: 'Nom', apellido: 'Ape', montos: [], reasignar: true }]
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(db.prepare('SELECT curso_id FROM alumnos WHERE id=?').get(al).curso_id).toBe('cosA_2u');
    expect(planillas(al, 'cosA_1b')).toBe(0);
    expect(planillas(al, 'cosA_2u')).toBeGreaterThan(0);
    expect(ultima(al, 'CAMBIO_CURSO')).toMatchObject({ curso_anterior: 'cosA_1b', curso_nuevo: 'cosA_2u', notas_vacias_quitadas: 6 });
  });

  it('un cambio de CARRERA sigue como antes: quita las vacías de la carrera anterior, audita CAMBIO_CARRERA y no duplica con CAMBIO_CURSO', async () => {
    const al = alumno('cosA_1b', ['cosA_1b']);
    const r = await asignar(al, { carrera_id: 'farm', curso_id: 'farm_1u' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(db.prepare('SELECT carrera_id, curso_id FROM alumnos WHERE id=?').get(al)).toEqual({ carrera_id: 'farm', curso_id: 'farm_1u' });
    expect(planillas(al, 'cosA_1b')).toBe(0);
    expect(ultima(al, 'CAMBIO_CARRERA')).toMatchObject({ carrera_anterior: 'cosA', carrera_nueva: 'farm' });
    expect(cuantas(al, 'CAMBIO_CURSO')).toBe(0);
  });
});

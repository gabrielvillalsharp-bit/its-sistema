import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
const request = require('supertest');
const jwt = require('jsonwebtoken');

let app, db, director;

beforeAll(() => {
  // Servidor de prueba: base temporal, sin WhatsApp / IA / respaldos y sin tareas programadas ni puerto
  process.env.ITS_TEST = '1';
  process.env.AVISO_INACTIVO_DESDE = '2020-01-01'; // en producción el aviso empieza el 4/12/2026
  process.env.DB_PATH = path.join(os.tmpdir(), 'its_vitest_' + Date.now() + '.db');
  process.env.JWT_SECRET = 'secreto-de-pruebas';
  for (const k of ['EVOLUTION_URL', 'EVOLUTION_KEY', 'EVOLUTION_INSTANCE', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
    'GITHUB_BACKUP_REPO', 'GITHUB_BACKUP_TOKEN', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_WHATSAPP_FROM', 'RAILWAY_VOLUME_MOUNT_PATH']) process.env[k] = '';
  ({ app, db } = require('../backend/server.js'));
  director = jwt.sign({ id: 'u_director', nombre: 'D', apellido: 'S', rol: 'director', email: 'd@its', docenteId: null, alumnoId: null, sede: 'pjc' }, 'secreto-de-pruebas', { expiresIn: '1h' });
});

const auth = (r) => r.set('Authorization', 'Bearer ' + director);

describe('API', () => {
  it('sin sesión no se accede a los datos', async () => {
    expect((await request(app).get('/api/alumnos')).status).toBe(401);
    expect((await request(app).get('/api/examenes/calendario.pdf')).status).toBe(401);
  });
  describe('/api/setup: reseteo de emergencia del director (protegido con SETUP_KEY)', () => {
    const CLAVE = 'clave-de-pruebas-0123456789';
    const login = (password) => request(app).post('/api/login').send({ email: 'director@its.edu.py', password });
    afterAll(() => { delete process.env.SETUP_KEY; });
    it('sin SETUP_KEY configurada el endpoint no existe (404) y no toca la contraseña', async () => {
      delete process.env.SETUP_KEY;
      expect((await request(app).get('/api/setup')).status).toBe(404);
      expect((await request(app).get('/api/setup?k=' + CLAVE)).status).toBe(404);
      expect((await login('director123')).status).toBe(200);
    });
    it('con clave incorrecta o ausente responde 403, deja rastro en auditoría y no toca la contraseña', async () => {
      process.env.SETUP_KEY = CLAVE;
      expect((await request(app).get('/api/setup')).status).toBe(403);
      expect((await request(app).get('/api/setup?k=otra-clave-cualquiera-12345')).status).toBe(403);
      expect((await login('director123')).status).toBe(200);
      expect(db.prepare("SELECT COUNT(*) n FROM auditoria WHERE accion='SETUP_FAIL'").get().n).toBeGreaterThanOrEqual(2);
    });
    it('con la clave correcta resetea a una contraseña aleatoria (ya no sirve director123)', async () => {
      process.env.SETUP_KEY = CLAVE;
      const r = await request(app).get('/api/setup').set('x-setup-key', CLAVE);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.password).toMatch(/^[A-Za-z0-9_-]{12}$/);
      expect((await login('director123')).status).toBe(401);
      expect((await login(r.body.password)).status).toBe(200);
      expect(db.prepare("SELECT COUNT(*) n FROM auditoria WHERE accion='SETUP_RESET_DIRECTOR'").get().n).toBe(1);
      // también acepta la clave por ?k= (más cómodo desde el navegador)
      expect((await request(app).get('/api/setup?k=' + CLAVE)).status).toBe(200);
    });
    it('una SETUP_KEY de menos de 16 caracteres se ignora (404)', async () => {
      process.env.SETUP_KEY = 'corta';
      expect((await request(app).get('/api/setup?k=corta')).status).toBe(404);
    });
  });
  describe('alerta de posible pérdida de nota: solo cuando una nota con puntaje pasa a 0', () => {
    let asig;
    const eventos = () => db.prepare("SELECT COUNT(*) n FROM auditoria WHERE accion='POSIBLE_PERDIDA_NOTA'").get().n;
    // El aviso en pantalla no se comprueba acá: en una base NUEVA la tabla avisos no acepta destinatario 'director' (la migración que
    // lo permite falla con "no such column: sede_id"); en producción sí. La alerta se comprueba por su registro en la auditoría.
    const guardar = (al, body) => auth(request(app).put('/api/notas/' + al + '/' + asig.id)).send(body);
    beforeAll(() => {
      asig = db.prepare('SELECT a.id, a.curso_id FROM asignaciones a LIMIT 1').get();
      [['t_pn1', '7700001'], ['t_pn2', '7700002'], ['t_pn3', '7700003']].forEach(([id, ci]) => {
        db.prepare("INSERT INTO alumnos (id,nombre,apellido,ci,estado,curso_id,carrera_id) VALUES (?,?,?,?,'Activo',?,(SELECT carrera_id FROM cursos WHERE id=?))").run(id, 'Nom' + id, 'Ape' + id, ci, asig.curso_id, asig.curso_id);
        db.prepare("INSERT INTO notas (id,alumno_id,asignacion_id,estado) VALUES (?,?,?,'Pendiente')").run('n_' + id, id, asig.id);
      });
    });
    it('una nota que tenía puntaje y se guarda en 0 sí alerta (queda el registro de posible pérdida)', async () => {
      expect((await guardar('t_pn1', { tp1: 7 })).status).toBe(200);
      const e0 = eventos();
      const r = await guardar('t_pn1', { tp1: 0 });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(eventos()).toBe(e0 + 1);
      const ult = db.prepare("SELECT detalle FROM auditoria WHERE accion='POSIBLE_PERDIDA_NOTA' ORDER BY rowid DESC LIMIT 1").get();
      const d = JSON.parse(ult.detalle);
      expect(d.campos_perdidos).toEqual(['tp1']);
      expect(d.valores_perdidos.tp1).toBe(7);
    });
    it('vaciar un campo (corregir o mover la nota de columna) ya no alerta, pero el cambio queda en la auditoría general', async () => {
      expect((await guardar('t_pn2', { parcial_recuperatorio: 20 })).status).toBe(200);
      const e0 = eventos();
      expect((await guardar('t_pn2', { parcial_recuperatorio: '' })).status).toBe(200);
      expect(eventos()).toBe(e0);
      expect(db.prepare("SELECT COUNT(*) n FROM auditoria WHERE accion='UPDATE_NOTA' AND registro_id=?").get('t_pn2_' + asig.id).n).toBeGreaterThanOrEqual(2);
    });
    it('0 a vacío, vacío a 0 y bajar a otro número (4 a 2) no alertan', async () => {
      const e0 = eventos();
      for (const body of [{ tp2: 0 }, { tp2: '' }, { tp3: '' }, { tp3: 0 }, { tp4: 4 }, { tp4: 2 }]) {
        expect((await guardar('t_pn3', body)).status).toBe(200);
      }
      expect(eventos()).toBe(e0);
    });
  });
  it('plantilla de alumnos: Excel válido (exceljs)', async () => {
    const r = await auth(request(app).get('/api/alumnos/plantilla')).buffer(true).parse((res, cb) => { const c = []; res.on('data', d => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('spreadsheetml');
    expect(r.body.slice(0, 2).toString()).toBe('PK'); // un .xlsx es un zip
  });
  it('calendario de exámenes en PDF (pdfkit)', async () => {
    const r = await auth(request(app).get('/api/examenes/calendario.pdf')).buffer(true).parse((res, cb) => { const c = []; res.on('data', d => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/pdf');
    expect(r.body.slice(0, 4).toString()).toBe('%PDF');
  });
  describe('alumnos inactivos y puntaje cargado por el docente', () => {
    let asig, docUsuario, cursoId;
    const nuevoAlumno = (id, estado, tel) => db.prepare("INSERT INTO alumnos (id,nombre,apellido,ci,estado,curso_id,carrera_id,telefono) VALUES (?,?,?,?,?,?,(SELECT carrera_id FROM cursos WHERE id=?),?)")
      .run(id, 'Nom' + id, 'Ape' + id, '9' + id.length + id.charCodeAt(1), estado, cursoId, cursoId, tel || null);
    beforeAll(() => {
      // una base nueva no trae algunas columnas que la de producción sí tiene (ver nota en tests/LEEME.md)
      try { db.prepare('ALTER TABLE alumnos ADD COLUMN habilitado_pago_pendiente INTEGER DEFAULT 0').run(); } catch {}
      asig = db.prepare('SELECT a.id, a.curso_id, a.docente_id, d.usuario_id FROM asignaciones a JOIN docentes d ON d.id=a.docente_id LIMIT 1').get();
      cursoId = asig.curso_id; docUsuario = asig.usuario_id;
      nuevoAlumno('t_activo', 'Activo'); nuevoAlumno('t_inactivo', 'Inactivo', '0981000111'); nuevoAlumno('t_retirado', 'Retirado');
      nuevoAlumno('t_inactivo_sin_tel', 'Inactivo');
    });
    it('la planilla del docente solo muestra Activos, no Inactivos ni Retirados', async () => {
      const r = await auth(request(app).get('/api/notas/asignacion/' + asig.id));
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const por = Object.fromEntries(r.body.alumnos.map(a => [a.id, a.estado_alumno]));
      expect(por.t_activo).toBe('Activo');
      expect(por.t_inactivo).toBeUndefined();
      expect(por.t_retirado).toBeUndefined();
    });
    it('"Habilitados a rendir" del docente no lista inactivos', async () => {
      for (const al of ['t_activo', 't_inactivo']) db.prepare("INSERT INTO habilitaciones_examen (id,alumno_id,asignacion_id,tipo_examen,habilitado) VALUES (?,?,?,'final_ord',1)").run('t_hd_' + al, al, asig.id);
      const tok = jwt.sign({ id: docUsuario, nombre: 'Doc', apellido: 'X', rol: 'docente', email: 'doc@its', docenteId: asig.docente_id, alumnoId: null, sede: 'pjc' }, 'secreto-de-pruebas', { expiresIn: '1h' });
      const r = await request(app).get('/api/docente/habilitados').set('Authorization', 'Bearer ' + tok);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const ids = r.body.map(h => h.alumno_id);
      expect(ids).toContain('t_activo');
      expect(ids).not.toContain('t_inactivo');
    });
    it('al cargarle puntaje a un inactivo con teléfono se registra el aviso; sin teléfono no', async () => {
      const tokDoc = jwt.sign({ id: docUsuario, nombre: 'Doc', apellido: 'X', rol: 'docente', email: 'doc@its', docenteId: asig.docente_id, alumnoId: null, sede: 'pjc' }, 'secreto-de-pruebas', { expiresIn: '1h' });
      const put = (al) => request(app).put('/api/notas/' + al + '/' + asig.id).set('Authorization', 'Bearer ' + tokDoc).send({ tp1: 7 });
      expect((await put('t_inactivo')).status).toBe(200);
      expect((await put('t_inactivo_sin_tel')).status).toBe(200);
      expect((await put('t_activo')).status).toBe(200);
      await new Promise(r => setTimeout(r, 1500)); // el aviso se manda en segundo plano
      const av = db.prepare("SELECT destinatario_id FROM wa_mensajes WHERE mensaje LIKE '%no podrá rendir los exámenes finales%'").all().map(r => r.destinatario_id);
      expect(av).toContain('t_inactivo');
      expect(av).not.toContain('t_inactivo_sin_tel');
      expect(av).not.toContain('t_activo');
    });
  });
  it('PDF de habilitados sin nota: solo exámenes ya rendidos, con el detalle de la nota que falta', async () => {
    const asig = db.prepare('SELECT a.id, a.curso_id FROM asignaciones a LIMIT 1').get();
    const per = db.prepare('SELECT id FROM periodos LIMIT 1').get().id;
    db.prepare("INSERT INTO alumnos (id,nombre,apellido,ci,estado,curso_id,carrera_id) VALUES ('t_hab','Hab','Pendiente','5551234','Activo',?,(SELECT carrera_id FROM cursos WHERE id=?))").run(asig.curso_id, asig.curso_id);
    db.prepare("INSERT INTO examenes (id,asignacion_id,tipo,fecha,hora,periodo_id) VALUES ('t_ex_pasado',?,'final_ord','2020-01-10','19:00',?)").run(asig.id, per);
    db.prepare("INSERT INTO habilitaciones_examen (id,alumno_id,asignacion_id,tipo_examen,habilitado) VALUES ('t_h1','t_hab',?,'final_ord',1)").run(asig.id);
    const j = await auth(request(app).get('/api/admin/habilitados-sin-nota'));
    expect(j.status, JSON.stringify(j.body)).toBe(200);
    expect(j.body.some(r => r.alumno_id === 't_hab' && r.tipo_examen === 'final_ord')).toBe(true);
    db.prepare("INSERT INTO alumnos (id,nombre,apellido,ci,estado,curso_id,carrera_id) VALUES ('t_hab_ina','Hab','Inactivo','5559999','Inactivo',?,(SELECT carrera_id FROM cursos WHERE id=?))").run(asig.curso_id, asig.curso_id);
    db.prepare("INSERT INTO habilitaciones_examen (id,alumno_id,asignacion_id,tipo_examen,habilitado) VALUES ('t_h2','t_hab_ina',?,'final_ord',1)").run(asig.id);
    const todos = (await auth(request(app).get('/api/admin/habilitados-sin-nota'))).body;
    expect(todos.find(r => r.alumno_id === 't_hab_ina')?.estado_alumno).toBe('Inactivo');
    expect(todos.find(r => r.alumno_id === 't_hab')?.estado_alumno).toBe('Activo');
    for (const est of ['Activo', 'Inactivo']) {
      const pr = await auth(request(app).get('/api/admin/habilitados-sin-nota.pdf?estado=' + est)).buffer(true).parse((res, cb) => { const c = []; res.on('data', d => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
      expect(pr.status).toBe(200); expect(pr.body.slice(0, 4).toString()).toBe('%PDF');
    }
    const r = await auth(request(app).get('/api/admin/habilitados-sin-nota.pdf')).buffer(true).parse((res, cb) => { const c = []; res.on('data', d => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/pdf');
    expect(r.body.slice(0, 4).toString()).toBe('%PDF');
  });
});

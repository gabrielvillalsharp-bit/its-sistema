import { describe, it, expect, beforeAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
const request = require('supertest');
const jwt = require('jsonwebtoken');

// Mora perdonada al cobrar: no es deuda (antes el estado de cuenta igual la mostraba pendiente)
let app, db, director, n = 0;

beforeAll(() => {
  process.env.ITS_TEST = '1';
  process.env.DB_PATH = path.join(os.tmpdir(), 'its_vitest_mora_' + Date.now() + '.db');
  process.env.JWT_SECRET = 'secreto-de-pruebas';
  for (const k of ['GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GITHUB_BACKUP_REPO', 'GITHUB_BACKUP_TOKEN',
    'EVOLUTION_URL', 'EVOLUTION_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'RAILWAY_VOLUME_MOUNT_PATH']) process.env[k] = '';
  ({ app, db } = require('../backend/server.js'));
  director = jwt.sign({ id: 'u_director', nombre: 'D', apellido: 'S', rol: 'director', email: 'd@its', docenteId: null, alumnoId: null, sede: 'pjc' }, 'secreto-de-pruebas', { expiresIn: '1h' });
});

// Alumno de primer año (cuota de Gs. 300.000)
const alumno = (id) => db.prepare("INSERT INTO alumnos (id,estado,ci,nombre,apellido) VALUES (?,'Activo',?,'Ana',?)").run(id, id, id);
const pago = (al, cuota, monto, { mora = 0, perdonada = 0, fecha = '2000-03-01' } = {}) =>
  db.prepare("INSERT INTO pagos (id,alumno_id,concepto,monto,fecha_pago,estado,mora_monto,mora_exonerada) VALUES (?,?,?,?,?,'Pagado',?,?)")
    .run('pg_prueba_' + (++n), al, 'Cuota ' + cuota, monto, fecha, mora, perdonada);
const exoneracionVieja = (al, monto) => db.prepare("INSERT INTO deuda_exoneraciones (id,alumno_id,monto,fecha) VALUES (?,?,?,'2000-04-01 10:00:00')").run('de_prueba_' + (++n), al, monto);
const comoDirector = (r) => r.set('Authorization', 'Bearer ' + director);
const deuda = async (al) => (await comoDirector(request(app).get(`/api/alumnos/${al}/deuda`))).body;
const fila = (d, cuota) => d.detalle.find(x => x.n === cuota);

describe('Mora perdonada al cobrar', () => {
  it('no cuenta como deuda; la no perdonada sí, y lo que falta de la cuota también', async () => {
    alumno('a_mora');
    pago('a_mora', 1, 300000, { mora: 50000, perdonada: 1 });
    pago('a_mora', 2, 300000, { mora: 50000 });
    pago('a_mora', 3, 250000, { mora: 50000, perdonada: 1 });
    const d = await deuda('a_mora');
    expect(fila(d, 1)).toMatchObject({ pendiente: 0, exonerado: 0, diferencia: 0, esperado: 300000 });
    expect(fila(d, 2).pendiente).toBe(50000);
    expect(fila(d, 3).pendiente).toBe(50000);
    expect(d).toMatchObject({ deudaBruta: 100000, deudaNeta: 100000 });
    const c = (await comoDirector(request(app).get('/api/alumnos/a_mora/cuotas-estado'))).body.cuotas;
    expect(c[0].diferencia).toBe(0);
  });

  it('una exoneración anterior que tapaba una mora perdonada no queda como saldo a favor', async () => {
    alumno('a_vieja');
    pago('a_vieja', 1, 300000, { mora: 50000, perdonada: 1 });
    pago('a_vieja', 2, 250000);
    exoneracionVieja('a_vieja', 50000);
    const d = await deuda('a_vieja');
    expect(fila(d, 1)).toMatchObject({ exonerado: 50000, pendiente: 0 });
    expect(fila(d, 2)).toMatchObject({ exonerado: 0, pendiente: 50000 });
    expect(d.deudaNeta).toBe(50000);
  });

  it('una exoneración nueva cubre lo que de verdad se debe, no la mora ya perdonada', async () => {
    alumno('a_nueva');
    pago('a_nueva', 1, 300000, { mora: 50000, perdonada: 1 });
    pago('a_nueva', 2, 250000);
    const r = await comoDirector(request(app).post('/api/alumnos/a_nueva/exonerar-deuda')).send({ monto: 50000 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const d = await deuda('a_nueva');
    expect(fila(d, 1).exonerado).toBe(0);
    expect(fila(d, 2)).toMatchObject({ exonerado: 50000, pendiente: 0 });
    expect(d.deudaNeta).toBe(0);
  });

  it('un cobro posterior sin mora no le quita la exoneración a otra cuota', async () => {
    alumno('a_despues');
    pago('a_despues', 5, 250000);
    exoneracionVieja('a_despues', 50000);
    pago('a_despues', 2, 300000, { mora: 50000, perdonada: 1, fecha: '2099-01-01' });
    const d = await deuda('a_despues');
    expect(fila(d, 5)).toMatchObject({ exonerado: 50000, pendiente: 0 });
    expect(d.deudaNeta).toBe(0);
  });
});

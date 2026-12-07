import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

// La contraseña que sale por WhatsApp tiene que ser la vigente (antes salía siempre la cédula)
let app, db, director, fetchOriginal;
const enviados = []; // textos que «salieron» por WhatsApp (el envío está simulado: no sale nada de verdad)
const CI = '7654321';

beforeAll(() => {
  process.env.ITS_TEST = '1';
  process.env.DB_PATH = path.join(os.tmpdir(), 'its_vitest_clave_' + Date.now() + '.db');
  process.env.JWT_SECRET = 'secreto-de-pruebas';
  process.env.WA_INTERVALO_MS = '1';
  for (const k of ['GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GITHUB_BACKUP_REPO', 'GITHUB_BACKUP_TOKEN',
    'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_WHATSAPP_FROM', 'RAILWAY_VOLUME_MOUNT_PATH']) process.env[k] = '';
  process.env.WA_PROVIDER = 'evolution';
  process.env.EVOLUTION_URL = 'http://whatsapp.test';
  process.env.EVOLUTION_KEY = 'clave-falsa';
  process.env.EVOLUTION_INSTANCE = 'prueba';
  fetchOriginal = globalThis.fetch;
  globalThis.fetch = async (url, opciones) => {
    const cuerpo = JSON.parse(opciones?.body || '{}');
    const texto = cuerpo.textMessage?.text || cuerpo.text;
    if (texto) enviados.push(texto);
    return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) };
  };
  ({ app, db } = require('../backend/server.js'));
  director = jwt.sign({ id: 'u_director', nombre: 'D', apellido: 'S', rol: 'director', email: 'd@its', docenteId: null, alumnoId: null, sede: 'pjc' }, 'secreto-de-pruebas', { expiresIn: '1h' });
  db.prepare("INSERT INTO usuarios (id,nombre,apellido,ci,email,password_hash,rol,activo) VALUES ('u_clave','Ana','Prueba',?,'anaprueba@its.test',?,'alumno',1)").run(CI, bcrypt.hashSync(CI, 10));
  db.prepare("INSERT INTO alumnos (id,usuario_id,estado,ci,nombre,apellido,telefono) VALUES ('a_clave','u_clave','Activo',?,'Ana','Prueba','0981000111')").run(CI);
});
afterAll(() => { globalThis.fetch = fetchOriginal; });

const comoDirector = (r) => r.set('Authorization', 'Bearer ' + director);
const ingresar = async (password) => (await request(app).post('/api/login').send({ email: CI, password })).status;
const renglonClave = () => /Contraseña: (.*)/.exec(enviados.at(-1))[1].trim();
const reenviar = async () => {
  const r = await comoDirector(request(app).post('/api/whatsapp/enviar-credenciales/a_clave')).send({});
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return renglonClave();
};
const cambiaDirector = (password) => comoDirector(request(app).put('/api/usuarios/directores/u_clave/password')).send({ password });
const escritoEnRegistros = (texto) => ['wa_mensajes', 'wa_registro_envios']
  .reduce((n, t) => n + db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE instr(mensaje, ?) > 0`).get(texto).n, 0);

describe('Contraseña del alumno y WhatsApp', () => {
  it('sin cambios, se envía la cédula', async () => {
    expect(await reenviar()).toBe(CI);
  });

  it('si Dirección la cambia, se envía la nueva y la cédula deja de servir', async () => {
    expect((await cambiaDirector('Nueva$&2026')).status).toBe(200);
    expect(await reenviar()).toBe('Nueva$&2026');
    expect(await ingresar(CI)).toBe(401);
    expect(await ingresar(CI.slice(-3))).toBe(401);
    expect(await ingresar('Nueva$&2026')).toBe(200);
  });

  it('la contraseña cambiada no queda escrita en la base ni en los historiales de envío', async () => {
    expect(escritoEnRegistros('Nueva$&2026')).toBe(0);
    expect(db.prepare("SELECT clave_cambiada c FROM usuarios WHERE id='u_clave'").get().c).not.toContain('Nueva');
  });

  it('si la cambia el propio alumno, se envía la suya', async () => {
    const token = (await request(app).post('/api/login').send({ email: CI, password: 'Nueva$&2026' })).body.token;
    const r = await request(app).put('/api/mi-perfil/password').set('Authorization', 'Bearer ' + token).send({ actual: 'Nueva$&2026', nueva: 'miclave99' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await reenviar()).toBe('miclave99');
  });

  it('pedido público («Ya soy alumno/a»): manda la vigente al teléfono de la ficha', async () => {
    const r = await request(app).post('/pub/alumno/reenviar-credenciales').send({ nombre: 'Ana', apellido: 'Prueba', ci: CI });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(renglonClave()).toBe('miclave99');
  });

  it('pedido público con un teléfono cargado por ahí: no revela la contraseña cambiada', async () => {
    db.prepare("INSERT INTO auditoria (usuario_id,accion,tabla,registro_id) VALUES ('sistema_publico','TELEFONO_AUTOSERVICIO','alumnos','a_clave')").run();
    const r = await request(app).post('/pub/alumno/reenviar-credenciales').send({ nombre: 'Ana', apellido: 'Prueba', ci: CI });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(enviados.at(-1)).not.toContain('miclave99');
    expect(renglonClave()).toContain('la que cambiaste');
  });

  it('si vuelve a ponerse la cédula, todo queda como al principio', async () => {
    await cambiaDirector(CI);
    expect(await reenviar()).toBe(CI);
    expect(await ingresar(CI.slice(-3))).toBe(200);
  });
});

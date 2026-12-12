// El servidor de WhatsApp es Evolution API v2: formato de los envíos, del webhook y del QR
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
const request = require('supertest');
const jwt = require('jsonwebtoken');

let app, director;
const pedidos = [];
const fetchReal = global.fetch;

beforeAll(() => {
  process.env.ITS_TEST = '1';
  process.env.DB_PATH = path.join(os.tmpdir(), 'its_wa_v2_' + Date.now() + '.db');
  process.env.JWT_SECRET = 'secreto-de-pruebas';
  for (const k of ['GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GITHUB_BACKUP_REPO', 'GITHUB_BACKUP_TOKEN', 'RAILWAY_VOLUME_MOUNT_PATH']) delete process.env[k];
  ({ app } = require('../backend/server.js'));
  director = jwt.sign({ id: 'u_director', nombre: 'D', apellido: 'S', rol: 'director', email: 'd@its', sede: 'pjc' }, 'secreto-de-pruebas');
  Object.assign(process.env, { EVOLUTION_URL: 'http://evolution.test', EVOLUTION_KEY: 'clave-de-prueba', EVOLUTION_INSTANCE: 'its-notifs' });
  global.fetch = async (url, opts = {}) => {
    pedidos.push({ url: String(url), body: opts.body ? JSON.parse(opts.body) : null });
    const datos = String(url).includes('/instance/connect/') ? { base64: 'data:image/png;base64,AAAA', code: '2@abc', count: 1 }
      : String(url).includes('/instance/connectionState/') ? { instance: { instanceName: 'its-notifs', state: 'close' } } : { key: { id: 'x' } };
    return new Response(JSON.stringify(datos), { status: 200 });
  };
});

afterAll(() => {
  global.fetch = fetchReal;
  for (const k of ['EVOLUTION_URL', 'EVOLUTION_KEY', 'EVOLUTION_INSTANCE']) delete process.env[k];
});

const auth = (r) => r.set('Authorization', 'Bearer ' + director);

describe('WhatsApp con Evolution v2', () => {
  it('los textos van como { number, text }', async () => {
    await auth(request(app).post('/api/whatsapp/test-envio')).send({ telefono: '0991000000' });
    await auth(request(app).post('/api/whatsapp/bot-send-test')).send({ numero: '0991000000', mensaje: 'hola' });
    const envios = pedidos.filter(p => p.url.includes('/message/sendText/its-notifs'));
    expect(envios).toHaveLength(2);
    expect(envios.map(p => p.body.number)).toEqual(['595991000000', '595991000000']);
    expect(envios[1].body.text).toBe('hola');
    expect(envios.some(p => p.body.textMessage)).toBe(false);
  });

  it('el webhook se configura dentro de { webhook } sin imágenes en base64 (pesan y el webhook las rechazaba)', async () => {
    await auth(request(app).get('/api/whatsapp/webhook-diagnostico?reconfigurar=1'));
    const set = pedidos.find(p => p.url.includes('/webhook/set/its-notifs'));
    expect(set.body.webhook).toMatchObject({ enabled: true, base64: false, byEvents: false });
    expect(set.body.webhook.url).toContain('/webhook/whatsapp');
  });

  it('la pantalla de WhatsApp recibe el QR', async () => {
    const r = await auth(request(app).get('/api/whatsapp/qr'));
    expect(r.body).toMatchObject({ qr: 'data:image/png;base64,AAAA', state: 'close' });
  });
});

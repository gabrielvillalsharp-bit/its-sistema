import { describe, it, expect } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

// Error de diciembre 2026: cada vez que corría una prueba, el servidor hacía a los 5 s un respaldo automático de la base de PRUEBA
// dentro de backups/ y su rotación (se queda con 1 sola copia ITS_auto_*) borraba el respaldo real de producción.
describe('respaldo automático al arrancar', () => {
  it('en las pruebas no se hace y no borra los respaldos que ya existen', async () => {
    const vol = fs.mkdtempSync(path.join(os.tmpdir(), 'its_vol_'));
    const carpeta = path.join(vol, 'backups');
    fs.mkdirSync(carpeta);
    const real = 'ITS_auto_2026-11-27T00-30-48.db';
    fs.writeFileSync(path.join(carpeta, real), 'respaldo real de producción');

    process.env.ITS_TEST = '1';
    process.env.RAILWAY_VOLUME_MOUNT_PATH = vol; // los respaldos van a <volumen>/backups
    process.env.DB_PATH = path.join(vol, 'its.db');
    process.env.JWT_SECRET = 'secreto-de-pruebas';
    for (const k of ['EVOLUTION_URL', 'EVOLUTION_KEY', 'EVOLUTION_INSTANCE', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
      'GITHUB_BACKUP_REPO', 'GITHUB_BACKUP_TOKEN', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_WHATSAPP_FROM']) process.env[k] = '';
    require('../backend/server.js');

    await new Promise(r => setTimeout(r, 6500)); // el respaldo de arranque se programa a los 5 s
    expect(fs.readdirSync(carpeta).filter(f => f.startsWith('ITS_auto_'))).toEqual([real]);
    expect(fs.readFileSync(path.join(carpeta, real), 'utf8')).toBe('respaldo real de producción');
  }, 20000);
});

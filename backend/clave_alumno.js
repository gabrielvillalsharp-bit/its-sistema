// Contraseña de los alumnos: saber si la cambiaron y mandar por WhatsApp la que está vigente.
// usuarios.clave_cambiada: NULL = la inicial (su cédula). Con valor = la cambiaron; guarda la nueva CIFRADA
// (AES-256-GCM, llave derivada de JWT_SECRET) para poder reenviarla. El hash del ingreso no se toca acá.
const crypto = require('crypto');

module.exports = function claveAlumno(db, secreto) {
  const llave = crypto.createHash('sha256').update('clave-alumno:' + secreto).digest();
  const cifrar = (texto) => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', llave, iv);
    const datos = Buffer.concat([c.update(String(texto), 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), datos]).toString('base64');
  };
  const descifrar = (guardado) => {
    try {
      const b = Buffer.from(guardado, 'base64');
      const d = crypto.createDecipheriv('aes-256-gcm', llave, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    } catch { return null; } // por ejemplo, si cambió JWT_SECRET
  };

  // Llamar cada vez que alguien le pone una contraseña a un usuario (solo importa para alumnos)
  function anotar(usuarioId, nueva) {
    const u = db.prepare('SELECT rol, ci FROM usuarios WHERE id=?').get(usuarioId);
    if (!u || u.rol !== 'alumno') return;
    const ci = String(u.ci || '').replace(/\D/g, '');
    const esLaInicial = !!ci && (String(nueva) === ci || String(nueva) === ci.slice(-3));
    db.prepare('UPDATE usuarios SET clave_cambiada=? WHERE id=?').run(esLaInicial ? null : cifrar(nueva), usuarioId);
  }

  // La contraseña volvió a ser la cédula
  function olvidar(usuarioId) {
    db.prepare('UPDATE usuarios SET clave_cambiada=NULL WHERE id=?').run(usuarioId);
  }

  // Lo que va en el renglón «Contraseña» del mensaje.
  // texto: lo que recibe el alumno. paraRegistro: lo que queda escrito en el historial de envíos (nunca una clave propia).
  // incluirPropia = false cuando el teléfono de destino no es de confianza.
  function paraMensaje(usuarioId, ci, incluirPropia) {
    const guardado = usuarioId ? db.prepare('SELECT clave_cambiada FROM usuarios WHERE id=?').get(usuarioId)?.clave_cambiada : null;
    if (!guardado) {
      const t = ci || '(tu número de cédula)';
      return { texto: t, paraRegistro: t };
    }
    const propia = incluirPropia ? descifrar(guardado) : null;
    if (propia) return { texto: propia, paraRegistro: '•••••• (contraseña cambiada)' };
    const aviso = '(la que cambiaste; si no la recordás, pedí en Secretaría que te pongan una nueva)';
    return { texto: aviso, paraRegistro: aviso };
  }

  return { anotar, olvidar, paraMensaje };
};

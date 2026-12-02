// Calendario de exámenes recuperatorios (función pura, sin base de datos).
//
// Reglas (pedido del director, diciembre 2026):
//   - Los exámenes se rinden en días HÁBILES SEGUIDOS (lunes a viernes) dentro de una ventana [inicio, fin].
//     Ya no rige "un día sí, un día no".
//   - Ningún alumno rinde 2 exámenes el mismo día.
//   - Un docente no puede tener 2 exámenes a la misma hora el mismo día (un grupo = clase unificada = 1 examen).
//   - Si algo no entra en la ventana NO se corre fuera de ella: vuelve en `sinFecha` con el motivo.
//
// Entrada de `programar`:
//   grupos: [{ id, docente_id, hora, alumnos: [alumno_id, ...] }]   (un grupo = uno o más cursos que rinden juntos)
//   dias:   ['2027-01-04', ...] (salida de `diasHabiles`)
//   previos: [{ fecha, hora, docente_id, alumnos: [...] }]  exámenes que YA están creados (de una generación anterior):
//            sus alumnos y docentes tienen ese día ocupado, así que lo nuevo nunca se les pone encima.
// Salida: { asignados: [{ id, fecha }], sinFecha: [{ id, motivo }] }
const { sumarDias } = require('./fechas');

const dowUTC = (f) => new Date(f + 'T12:00:00Z').getUTCDay();

// Días lunes–viernes entre inicio y fin, ambos incluidos ('YYYY-MM-DD').
function diasHabiles(inicio, fin) {
  const out = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(inicio || '') || !/^\d{4}-\d{2}-\d{2}$/.test(fin || '') || fin < inicio) return out;
  for (let f = inicio; f <= fin && out.length < 400; f = sumarDias(f, 1)) {
    const d = dowUTC(f);
    if (d !== 0 && d !== 6) out.push(f);
  }
  return out;
}

function programar({ grupos, dias, previos = [] }) {
  const n = grupos.length;
  const asignados = [];
  const sinFecha = [];
  if (!n) return { asignados, sinFecha };
  if (!dias.length) {
    grupos.forEach(g => sinFecha.push({ id: g.id, motivo: 'No hay días hábiles en el rango elegido' }));
    return { asignados, sinFecha };
  }

  // Conflictos por alumno: dos grupos chocan si comparten al menos un alumno.
  const vecinos = grupos.map(() => new Set());
  const porAlumno = new Map();
  grupos.forEach((g, i) => (g.alumnos || []).forEach(a => {
    if (!porAlumno.has(a)) porAlumno.set(a, []);
    porAlumno.get(a).push(i);
  }));
  porAlumno.forEach(idx => {
    for (let x = 0; x < idx.length; x++)
      for (let y = x + 1; y < idx.length; y++) { vecinos[idx[x]].add(idx[y]); vecinos[idx[y]].add(idx[x]); }
  });

  const diaDe = new Array(n).fill(-1);          // índice de día asignado a cada grupo
  const carga = new Array(dias.length).fill(0); // exámenes por día
  const ocupadoDoc = new Set();                 // `${docente}|${dia}|${hora}`
  const clave = (i, d) => `${grupos[i].docente_id}|${d}|${grupos[i].hora}`;

  // Lo que ya está creado en el rango: días que cada alumno ya rinde y docente/hora ya ocupados
  const diaIdx = new Map(dias.map((f, i) => [f, i]));
  const diasDeAlumno = new Map(); // alumno → Set(día) con examen ya creado
  previos.forEach(p => {
    const d = diaIdx.get(p.fecha);
    if (d === undefined) return;
    (p.alumnos || []).forEach(a => {
      if (!diasDeAlumno.has(a)) diasDeAlumno.set(a, new Set());
      diasDeAlumno.get(a).add(d);
    });
    if (p.docente_id) ocupadoDoc.add(`${p.docente_id}|${d}|${p.hora}`);
  });

  const factibles = (i) => {
    const prohibidos = new Set();
    vecinos[i].forEach(v => { if (diaDe[v] >= 0) prohibidos.add(diaDe[v]); });
    (grupos[i].alumnos || []).forEach(a => { (diasDeAlumno.get(a) || []).forEach(d => prohibidos.add(d)); });
    const ok = [];
    for (let d = 0; d < dias.length; d++) {
      if (prohibidos.has(d)) continue;
      if (grupos[i].docente_id && ocupadoDoc.has(clave(i, d))) continue;
      ok.push(d);
    }
    return ok;
  };

  // Sin asignar: primero el grupo con MENOS días posibles (el más apretado); desempate: más conflictos.
  const pendientes = new Set(grupos.map((_, i) => i));
  while (pendientes.size) {
    let mejor = -1, mejorOpc = null;
    pendientes.forEach(i => {
      const opc = factibles(i);
      if (mejor < 0
        || opc.length < mejorOpc.length
        || (opc.length === mejorOpc.length && vecinos[i].size > vecinos[mejor].size)) { mejor = i; mejorOpc = opc; }
    });
    pendientes.delete(mejor);
    if (!mejorOpc.length) {
      // ¿Hay un alumno con más exámenes que días en el rango? Entonces es imposible para cualquier calendario.
      let critico = null;
      (grupos[mejor].alumnos || []).forEach(a => {
        const c = (porAlumno.get(a) || []).length + (diasDeAlumno.get(a) ? diasDeAlumno.get(a).size : 0);
        if (!critico || c > critico.examenes) critico = { alumno_id: a, examenes: c };
      });
      const imposible = critico && critico.examenes > dias.length;
      sinFecha.push({
        id: grupos[mejor].id,
        causa: imposible ? 'alumno' : 'cruce',
        alumno_id: imposible ? critico.alumno_id : null,
        examenes_alumno: imposible ? critico.examenes : null,
        motivo: imposible
          ? `Un alumno tiene ${critico.examenes} exámenes y el rango solo tiene ${dias.length} días hábiles`
          : 'No hay un día libre en el rango (choca con otros exámenes de sus alumnos o del docente)'
      });
      continue;
    }
    // Reparte parejo entre los días del rango; a igual carga, el más temprano.
    let d = mejorOpc[0];
    for (const c of mejorOpc) if (carga[c] < carga[d]) d = c;
    diaDe[mejor] = d;
    carga[d]++;
    if (grupos[mejor].docente_id) ocupadoDoc.add(clave(mejor, d));
  }

  grupos.forEach((g, i) => { if (diaDe[i] >= 0) asignados.push({ id: g.id, fecha: dias[diaDe[i]] }); });
  return { asignados, sinFecha };
}

module.exports = { diasHabiles, programar };

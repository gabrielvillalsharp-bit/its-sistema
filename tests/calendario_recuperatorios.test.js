import { describe, it, expect } from 'vitest';
const { diasHabiles, programar } = require('../backend/calendario_recuperatorios');

// Un grupo = un examen (o una clase unificada que rinde junta). `alumnos` son los que lo rinden.
const grupo = (id, docente_id, hora, alumnos) => ({ id, docente_id, hora, alumnos });

// Comprobaciones de las reglas, comunes a todos los casos
function verificar(grupos, dias, { asignados, sinFecha }) {
  const fechaDe = new Map(asignados.map(a => [a.id, a.fecha]));
  // todo dentro del rango y solo días hábiles
  asignados.forEach(a => expect(dias).toContain(a.fecha));
  // todos los grupos quedan asignados o en sinFecha, nunca repetidos ni perdidos
  expect(asignados.length + sinFecha.length).toBe(grupos.length);
  // ningún alumno rinde 2 exámenes el mismo día
  const alumnoDia = new Set();
  grupos.forEach(g => {
    const f = fechaDe.get(g.id);
    if (!f) return;
    g.alumnos.forEach(al => {
      const k = al + '|' + f;
      expect(alumnoDia.has(k), `alumno ${al} rinde 2 el ${f}`).toBe(false);
      alumnoDia.add(k);
    });
  });
  // un docente no tiene 2 exámenes a la misma hora el mismo día
  const docHora = new Set();
  grupos.forEach(g => {
    const f = fechaDe.get(g.id);
    if (!f || !g.docente_id) return;
    const k = `${g.docente_id}|${f}|${g.hora}`;
    expect(docHora.has(k), `docente ${g.docente_id} con 2 a las ${g.hora} el ${f}`).toBe(false);
    docHora.add(k);
  });
}

describe('diasHabiles', () => {
  it('4 al 15 de enero de 2027 son 10 días seguidos de lunes a viernes, sin sábado ni domingo', () => {
    const d = diasHabiles('2027-01-04', '2027-01-15');
    expect(d).toEqual(['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08',
      '2027-01-11', '2027-01-12', '2027-01-13', '2027-01-14', '2027-01-15']);
  });
  it('un rango solo de fin de semana, invertido o con fechas inválidas no da días', () => {
    expect(diasHabiles('2027-01-09', '2027-01-10')).toEqual([]);
    expect(diasHabiles('2027-01-15', '2027-01-04')).toEqual([]);
    expect(diasHabiles('basura', '2027-01-04')).toEqual([]);
    expect(diasHabiles('', '')).toEqual([]);
  });
  it('incluye el día de inicio y el de fin cuando son hábiles', () => {
    expect(diasHabiles('2027-01-06', '2027-01-06')).toEqual(['2027-01-06']);
  });
});

describe('programar (calendario de recuperatorios finales)', () => {
  const dias = diasHabiles('2027-01-04', '2027-01-15');

  it('un curso con 7 materias rinde una por día (nunca dos el mismo día) y los días son distintos', () => {
    const alumnos = ['a1', 'a2', 'a3'];
    const grupos = Array.from({ length: 7 }, (_, i) => grupo('m' + i, 'doc' + i, '19:00', alumnos));
    const r = programar({ grupos, dias });
    expect(r.sinFecha).toEqual([]);
    verificar(grupos, dias, r);
    expect(new Set(r.asignados.map(a => a.fecha)).size).toBe(7);
  });

  it('exámenes de cursos distintos sin alumnos en común pueden coincidir el mismo día y se reparten parejo', () => {
    const grupos = [];
    for (let c = 0; c < 4; c++) for (let m = 0; m < 3; m++) grupos.push(grupo(`c${c}m${m}`, `doc${c}_${m}`, '19:00', [`al${c}_1`, `al${c}_2`]));
    const r = programar({ grupos, dias });
    expect(r.sinFecha).toEqual([]);
    verificar(grupos, dias, r);
    const carga = {};
    r.asignados.forEach(a => { carga[a.fecha] = (carga[a.fecha] || 0) + 1; });
    // 12 exámenes en 10 días: ningún día debe pasar de 2 (se reparten, no se amontonan en pocos días)
    expect(Math.max(...Object.values(carga))).toBeLessThanOrEqual(2);
  });

  it('un docente con varias materias a la misma hora las rinde en días distintos', () => {
    const grupos = [0, 1, 2, 3, 4].map(i => grupo('g' + i, 'docX', '19:00', ['x' + i]));
    const r = programar({ grupos, dias });
    expect(r.sinFecha).toEqual([]);
    verificar(grupos, dias, r);
    expect(new Set(r.asignados.map(a => a.fecha)).size).toBe(5);
  });

  it('un docente puede tener 2 en el mismo día si son a horas distintas (19:00 y 20:40)', () => {
    const grupos = [grupo('t1', 'docY', '19:00', ['p']), grupo('t2', 'docY', '20:40', ['q'])];
    const r = programar({ grupos, dias: ['2027-01-04'] });
    expect(r.sinFecha).toEqual([]);
    verificar(grupos, ['2027-01-04'], r);
  });

  it('alumnos que cursan materias de dos cursos hacen que esas materias no coincidan', () => {
    const grupos = [grupo('A', 'd1', '19:00', ['comun', 'a']), grupo('B', 'd2', '19:00', ['comun', 'b'])];
    const r = programar({ grupos, dias });
    verificar(grupos, dias, r);
    const [fa, fb] = ['A', 'B'].map(id => r.asignados.find(x => x.id === id).fecha);
    expect(fa).not.toBe(fb);
  });

  it('lo que no entra en el rango NO se corre fuera de él: vuelve en sinFecha con motivo', () => {
    const dosDias = ['2027-01-04', '2027-01-05'];
    const grupos = [0, 1, 2].map(i => grupo('s' + i, 'doc' + i, '19:00', ['mismo']));
    const r = programar({ grupos, dias: dosDias });
    expect(r.asignados.length).toBe(2);
    expect(r.sinFecha.length).toBe(1);
    expect(r.sinFecha[0].motivo).toMatch(/rango/);
    verificar(grupos, dosDias, r);
  });

  it('un alumno con más exámenes que días del rango es imposible: se avisa quién es en lugar de chocarlo', () => {
    // 11 exámenes para el mismo alumno en un rango de 10 días hábiles
    const grupos = Array.from({ length: 11 }, (_, i) => grupo('x' + i, 'doc' + i, '19:00', ['unico', 'otro' + i]));
    const r = programar({ grupos, dias });
    verificar(grupos, dias, r);
    expect(r.asignados.length).toBe(10);
    expect(r.sinFecha.length).toBe(1);
    expect(r.sinFecha[0]).toMatchObject({ causa: 'alumno', alumno_id: 'unico', examenes_alumno: 11 });
    expect(r.sinFecha[0].motivo).toMatch(/11 exámenes.*10 días/);
  });

  it('sin días hábiles todo queda sin fecha; sin grupos no hay nada que programar', () => {
    const g = [grupo('z', 'd', '19:00', ['a'])];
    expect(programar({ grupos: g, dias: [] }).sinFecha.length).toBe(1);
    expect(programar({ grupos: [], dias })).toEqual({ asignados: [], sinFecha: [] });
  });

  // Error hallado al verificar contra una copia de la base: una 2.ª generación (por ejemplo, para el examen que no entró la 1.ª vez)
  // ignoraba los exámenes ya creados y podía poner uno encima de otro del mismo alumno o docente.
  describe('con exámenes ya creados (`previos`)', () => {
    const tres = ['2027-01-04', '2027-01-05', '2027-01-06'];
    const previo = (fecha, docente_id, hora, alumnos) => ({ fecha, docente_id, hora, alumnos });

    it('un alumno que ya rinde un día no recibe otro examen ese día', () => {
      const previos = [previo('2027-01-04', 'dP', '19:00', ['v']), previo('2027-01-05', 'dQ', '19:00', ['v'])];
      const r = programar({ grupos: [grupo('nuevo', 'dN', '19:00', ['v'])], dias: tres, previos });
      expect(r.sinFecha).toEqual([]);
      expect(r.asignados).toEqual([{ id: 'nuevo', fecha: '2027-01-06' }]);
    });
    it('un docente que ya tiene examen a esa hora ese día no recibe otro a la misma hora', () => {
      const previos = [previo('2027-01-04', 'docP', '19:00', ['x'])];
      const r = programar({ grupos: [grupo('nuevo', 'docP', '19:00', ['y'])], dias: tres, previos });
      expect(r.asignados[0].fecha).not.toBe('2027-01-04');
    });
    it('si el alumno ya tiene todos los días ocupados no se choca: queda sin fecha y se dice por qué', () => {
      const previos = tres.map((f, i) => previo(f, 'd' + i, '19:00', ['v']));
      const r = programar({ grupos: [grupo('nuevo', 'dN', '19:00', ['v'])], dias: tres, previos });
      expect(r.asignados).toEqual([]);
      expect(r.sinFecha[0]).toMatchObject({ causa: 'alumno', alumno_id: 'v', examenes_alumno: 4 });
    });
    it('los exámenes previos de fechas fuera del rango no estorban', () => {
      const previos = [previo('2026-12-20', 'd', '19:00', ['v'])];
      const r = programar({ grupos: [grupo('nuevo', 'd', '19:00', ['v'])], dias: tres, previos });
      expect(r.asignados.length).toBe(1);
    });
  });

  it('es determinista: la misma entrada da siempre el mismo calendario', () => {
    const grupos = Array.from({ length: 20 }, (_, i) => grupo('d' + i, 'doc' + (i % 5), i % 2 ? '19:00' : '20:40', ['al' + (i % 6), 'al' + ((i + 3) % 6)]));
    const a = programar({ grupos, dias });
    const b = programar({ grupos, dias });
    expect(b).toEqual(a);
  });
});

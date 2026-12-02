// Pruebas de las reglas de vacaciones. Sin dependencias y sin red:
//   node supabase/functions/vacaciones/reglas.prueba.mjs
//
// NOTA DE ORIGEN (2026-12-02): casos nuevos por las reglas del operador (año
// calendario, retroactivos, falta justificada); POR QUE arriba en reglas.ts.
//
// Node 22 le quita los tipos a reglas.ts al importarlo: se prueba el mismo
// archivo que se despliega.

import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {
  periodoDe, limitesPeriodo, costoDia, diaSemana, esFecha, validarSolicitud,
  usadosPorPeriodo, asignarIniciales, DIAS_POR_PERIODO, primeraFechaPermitida,
  ultimaFechaPermitida, sumarDias,
} from './reglas.ts';

let fallos = 0;
function comparar(caso, obtenido, esperado) {
  const a = JSON.stringify(obtenido), b = JSON.stringify(esperado);
  if (a === b) { console.log('  ok    ' + caso); return; }
  fallos++;
  console.log('  FALLA ' + caso + '\n        esperado ' + b + '\n        obtenido ' + a);
}

const FERIADOS = new Map([
  ['2026-12-24', { fecha: '2026-12-24', nombre: 'Nochebuena', medio_dia: true }],
  ['2026-12-25', { fecha: '2026-12-25', nombre: 'Navidad', medio_dia: false }],
]);
const HOY = '2026-11-09';   // lunes

function validar(dias, extra) {
  return validarSolicitud(Object.assign({
    dias, hoy: HOY, feriados: FERIADOS, ocupados: new Set(), usados: new Map(),
  }, extra || {}));
}

console.log('\nperiodo (año calendario)');
comparar('el 1 de enero arranca el periodo', periodoDe('2026-01-01'), 2026);
comparar('el 31 de diciembre sigue en el mismo', periodoDe('2026-12-31'), 2026);
comparar('octubre ya no es corte', periodoDe('2026-10-02'), 2026);
comparar('limites', limitesPeriodo(2026),
  { anio: 2026, inicio: '2026-01-01', fin: '2026-12-31', etiqueta: '2026' });
comparar('primera fecha retroactiva', primeraFechaPermitida('2026-11-09'), '2025-01-01');

console.log('\nfechas y dias habiles');
comparar('2026-11-09 es lunes', diaSemana('2026-11-09'), 0);
comparar('2026-11-15 es domingo', diaSemana('2026-11-15'), 6);
comparar('rechaza 30 de febrero', esFecha('2026-02-30'), false);
comparar('rechaza texto', esFecha('mañana'), false);
comparar('dia habil vale 1', costoDia('2026-11-10', FERIADOS), 1);
comparar('sabado vale 0', costoDia('2026-11-14', FERIADOS), 0);
comparar('feriado entero vale 0', costoDia('2026-12-25', FERIADOS), 0);
comparar('feriado de medio dia vale 0.5', costoDia('2026-12-24', FERIADOS), 0.5);

console.log('\nvalidacion');
{
  const r = validar(['2026-11-11', '2026-11-10', '2026-11-10']);
  comparar('ordena y quita repetidos', r.dias, ['2026-11-10', '2026-11-11']);
  comparar('total', r.total, 2);
  comparar('saldo', r.saldos, [{ periodo: 2026, etiqueta: '2026', pedidos: 2, usados: 2, disponibles: 13 }]);
}
comparar('medio dia suma 0.5', validar(['2026-12-23', '2026-12-24']).total, 1.5);
comparar('vacia', validar([]).error, 'Elegí al menos un día en el calendario');
comparar('no es lista', 'error' in validar('2026-11-10'), true);
comparar('fecha pasada (retroactiva) se acepta', 'error' in validar(['2026-11-06']), false);
comparar('retroactiva del año anterior se acepta', 'error' in validar(['2025-01-02']), false);
comparar('demasiado antigua', validar(['2024-12-31']).error,
  'El 31/12/2024 es demasiado antiguo: se aceptan fechas desde el 01/01/2025');
comparar('hoy se puede pedir', 'error' in validar([HOY]), false);
comparar('fin de semana', validar(['2026-11-14']).error,
  'El 14/11/2026 cae en fin de semana: no es día hábil');
comparar('feriado', validar(['2026-12-25']).error,
  'El 25/12/2026 es feriado (Navidad): no se trabaja');
comparar('demasiado lejos', 'error' in validar(['2028-01-03']), true);
comparar('ya pedido', validar(['2026-11-10'], { ocupados: new Set(['2026-11-10']) }).error,
  'Ya tenés pedido o aprobado el 10/11/2026');
comparar('fecha invalida', validar(['2026-11-31']).error, 'Hay una fecha inválida en la solicitud');

console.log('\nsaldo');
{
  const usados = new Map([[2026, 14]]);
  comparar('el ultimo dia entra', 'error' in validar(['2026-11-10'], { usados }), false);
  comparar('uno de mas no entra', validar(['2026-11-10', '2026-11-11'], { usados }).error,
    'En el período 2026 te queda 1 día y pediste 2');
  comparar('medio dia con medio de saldo', 'error' in validar(['2026-12-24'],
    { usados: new Map([[2026, 14.5]]) }), false);
}
{
  // Una solicitud que cruza el 1 de enero se descuenta de cada año.
  const r = validarSolicitud({
    dias: ['2026-12-30', '2026-12-31', '2027-01-04'], hoy: '2026-12-02', feriados: new Map(),
    ocupados: new Set(), usados: new Map([[2026, DIAS_POR_PERIODO - 2]]),
  });
  comparar('cruza el 1 de enero: dos años', r.saldos && r.saldos.map(s => [s.periodo, s.pedidos, s.disponibles]),
    [[2026, 2, 0], [2027, 1, 14]]);
}
{
  // El saldo de 2025 no se mezcla con el de 2026 (retroactiva).
  const r = validar(['2025-03-03'], { usados: new Map([[2026, 15], [2025, 14]]) });
  comparar('retroactiva descuenta de su año', r.saldos && r.saldos.map(s => [s.periodo, s.disponibles]), [[2025, 0]]);
}
comparar('usados por periodo ignora dias no habiles',
  [...usadosPorPeriodo(['2026-11-10', '2026-12-25', '2026-12-24', '2027-10-04'], FERIADOS)],
  [[2026, 1.5], [2027, 1]]);

console.log('\nfalta justificada');
{
  const usados = new Map([[2026, 15]]);   // saldo agotado
  const r = validar(['2026-11-10', '2026-12-24'], { tipo: 'falta_justificada', causa: 'igss', usados });
  comparar('con saldo agotado se acepta: no descuenta', 'error' in r, false);
  comparar('no genera saldos', r.saldos, []);
  comparar('total = dias habiles (medio dia incluido)', r.total, 1.5);
  comparar('guarda tipo y causa', [r.tipo, r.causa], ['falta_justificada', 'igss']);
  comparar('retroactiva', 'error' in validar(['2026-11-02'], { tipo: 'falta_justificada', causa: 'enfermedad' }), false);
}
comparar('sin tipo = vacaciones', [validar(['2026-11-10']).tipo, validar(['2026-11-10']).causa], ['vacaciones', null]);
comparar('falta sin causa', validar(['2026-11-10'], { tipo: 'falta_justificada' }).error,
  'Elegí la causa de la falta: IGSS o enfermedad');
comparar('causa fuera de la lista', 'error' in validar(['2026-11-10'], { tipo: 'falta_justificada', causa: 'otra' }), true);
comparar('causa en mayusculas no pasa', 'error' in validar(['2026-11-10'], { tipo: 'falta_justificada', causa: 'IGSS' }), true);
comparar('tipo desconocido', validar(['2026-11-10'], { tipo: 'permiso' }).error, 'Tipo de solicitud inválido');
comparar('causa en vacaciones se rechaza', 'error' in validar(['2026-11-10'], { tipo: 'vacaciones', causa: 'igss' }), true);
comparar('falta en fin de semana', 'error' in validar(['2026-11-14'], { tipo: 'falta_justificada', causa: 'igss' }), true);
comparar('falta sobre un dia ya pedido (vacaciones o falta)',
  validar(['2026-11-10'], { tipo: 'falta_justificada', causa: 'igss', ocupados: new Set(['2026-11-10']) }).error,
  'Ya tenés pedido o aprobado el 10/11/2026');
comparar('vacaciones sobre un dia de falta',
  validar(['2026-11-10'], { ocupados: new Set(['2026-11-10']) }).error,
  'Ya tenés pedido o aprobado el 10/11/2026');

console.log('\niniciales');
comparar('una letra si alcanza',
  asignarIniciales([{ id: 'a', nombre: 'Winston Pinto' }, { id: 'b', nombre: 'David Vargas' }]),
  { a: 'W', b: 'D' });
comparar('nombre y apellido si chocan',
  asignarIniciales([{ id: 'a', nombre: 'David Pinto' }, { id: 'b', nombre: 'David Vargas' }]),
  { a: 'DP', b: 'DV' });
comparar('primer nombre si chocan las dos',
  asignarIniciales([{ id: 'a', nombre: 'Ana Paz' }, { id: 'b', nombre: 'Ana Perez' }]),
  { a: 'Ana', b: 'Ana' });

console.log('\ntope hacia adelante');
comparar('ultima fecha permitida', ultimaFechaPermitida('2026-11-09'), '2027-12-31');
comparar('el 31 de dic del año siguiente entra', 'error' in validar(['2027-12-30']), false);
comparar('el 1 de enero siguiente no entra', 'error' in validar(['2028-01-03']), true);

// Copia de calendario.js (la del navegador) contra reglas.ts, que manda.
// Se carga el archivo en un contexto de vm con un `window` falso: al cargarse
// solo define funciones, no toca el DOM. NOTA DE ORIGEN (2026-12-02): POR QUE,
// las copias ya se habian desfasado una vez con el cambio de periodo; COMO,
// se comparan en un barrido de fechas (incluye 1 de enero, 31 de diciembre,
// fines de semana y feriados).
console.log('\ncopia de calendario.js');
{
  const codigo = readFileSync(new URL('../../../public/calendario.js', import.meta.url), 'utf8');
  const ventana = {};
  vm.runInNewContext(codigo, { window: ventana, Intl, Date, document: {} });
  const CAL = ventana.CALENDARIO;
  const objFeriados = Object.fromEntries(FERIADOS);
  let distintas = [];
  for (let f = '2024-12-25'; f <= '2028-01-05'; f = sumarDias(f, 1)) {
    const mio = [periodoDe(f), costoDia(f, FERIADOS), diaSemana(f)];
    const cal = [CAL.periodoDe(f), CAL.costoDia(f, objFeriados), CAL.diaSemana(f)];
    if (JSON.stringify(mio) !== JSON.stringify(cal)) distintas.push(f);
  }
  comparar('periodoDe, costoDia y diaSemana coinciden todos los dias', distintas, []);
  comparar('limitesPeriodo', CAL.limitesPeriodo(2026), limitesPeriodo(2026));
  comparar('primeraFechaPermitida', ['2026-01-01', '2026-12-31'].map(CAL.primeraFechaPermitida),
    ['2026-01-01', '2026-12-31'].map(primeraFechaPermitida));
  comparar('ultimaFechaPermitida', ['2026-01-01', '2026-12-31'].map(CAL.ultimaFechaPermitida),
    ['2026-01-01', '2026-12-31'].map(ultimaFechaPermitida));
  comparar('DIAS_POR_PERIODO', CAL.DIAS_POR_PERIODO, DIAS_POR_PERIODO);
}

console.log(fallos ? '\n' + fallos + ' FALLAS\n' : '\nTodo bien.\n');
process.exit(fallos ? 1 : 0);

// Pruebas de las reglas de vacaciones. Sin dependencias y sin red:
//   node supabase/functions/vacaciones/reglas.prueba.mjs
//
// Node 22 le quita los tipos a reglas.ts al importarlo: se prueba el mismo
// archivo que se despliega.

import {
  periodoDe, limitesPeriodo, costoDia, diaSemana, esFecha, validarSolicitud,
  usadosPorPeriodo, asignarIniciales, DIAS_POR_PERIODO,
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

console.log('\nperiodo');
comparar('el 2 de octubre arranca periodo nuevo', periodoDe('2026-10-02'), 2026);
comparar('el 1 de octubre es del periodo anterior', periodoDe('2026-10-01'), 2025);
comparar('enero es del periodo que arranco en octubre', periodoDe('2027-01-15'), 2026);
comparar('limites', limitesPeriodo(2026),
  { anio: 2026, inicio: '2026-10-02', fin: '2027-10-01', etiqueta: '2026–2027' });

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
  comparar('saldo', r.saldos, [{ periodo: 2026, etiqueta: '2026–2027', pedidos: 2, usados: 2, disponibles: 13 }]);
}
comparar('medio dia suma 0.5', validar(['2026-12-23', '2026-12-24']).total, 1.5);
comparar('vacia', validar([]).error, 'Elegí al menos un día en el calendario');
comparar('no es lista', 'error' in validar('2026-11-10'), true);
comparar('fecha pasada', validar(['2026-11-06']).error, 'El 06/11/2026 ya pasó');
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
    'En el período 2026–2027 te queda 1 día y pediste 2');
  comparar('medio dia con medio de saldo', 'error' in validar(['2026-12-24'],
    { usados: new Map([[2026, 14.5]]) }), false);
}
{
  // Una solicitud que cruza el 2 de octubre se descuenta de cada periodo.
  const r = validarSolicitud({
    dias: ['2027-09-30', '2027-10-01', '2027-10-04'], hoy: HOY, feriados: new Map(),
    ocupados: new Set(), usados: new Map([[2026, DIAS_POR_PERIODO - 2]]),
  });
  comparar('cruza el corte: dos periodos', r.saldos && r.saldos.map(s => [s.periodo, s.pedidos, s.disponibles]),
    [[2026, 2, 0], [2027, 1, 14]]);
}
comparar('usados por periodo ignora dias no habiles',
  [...usadosPorPeriodo(['2026-11-10', '2026-12-25', '2026-12-24', '2027-10-04'], FERIADOS)],
  [[2026, 1.5], [2027, 1]]);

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

console.log(fallos ? '\n' + fallos + ' FALLAS\n' : '\nTodo bien.\n');
process.exit(fallos ? 1 : 0);

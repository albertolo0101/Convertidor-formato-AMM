// Gravitas Mantenimiento — reglas de vacaciones.
//
// Logica pura, sin red ni base de datos, para poder probarla con Node:
//   node supabase/functions/vacaciones/reglas.prueba.mjs
//
// ESTE ARCHIVO MANDA. El kiosko y el panel tienen una copia chica de
// `periodoDe` y `costoDia` en public/calendario.js para dibujar el calendario,
// pero lo que se acepta o se rechaza se decide aca.
//
// Las reglas:
//   - 15 dias habiles por periodo.
//   - El periodo arranca el 2 de octubre y termina el 1 de octubre del año
//     siguiente. El "periodo 2026" va del 2026-10-02 al 2027-10-01.
//   - Dia habil = lunes a viernes que no sea feriado. Un feriado de medio dia
//     (24 y 31 de diciembre) cuesta medio dia de vacaciones.
//   - Cuentan contra el saldo las solicitudes PENDIENTES y las APROBADAS: si no
//     se contaran las pendientes, alguien podria pedir 15 dias tres veces antes
//     de que el administrador apruebe la primera.
//   - Una solicitud que cruza el 2 de octubre se descuenta de cada periodo por
//     separado.

export const DIAS_POR_PERIODO = 15;
// Mes y dia en que arranca cada periodo, como texto "MM-DD" para comparar.
export const INICIO_PERIODO = "10-02";
// Hasta cuantos dias adelante se puede pedir. Alcanza para planificar el
// periodo siguiente entero sin aceptar fechas absurdas por el endpoint publico.
export const MAX_DIAS_ADELANTE = 400;
// Tope por solicitud: dos periodos completos de dias habiles, con margen.
export const MAX_DIAS_SOLICITUD = 30;

export type Feriado = { fecha: string; nombre: string; medio_dia: boolean };
export type Saldo = {
  periodo: number;
  etiqueta: string;
  pedidos: number;
  usados: number;
  disponibles: number;
};

const RE_FECHA = /^\d{4}-\d{2}-\d{2}$/;

/** Fecha 'YYYY-MM-DD' real (rechaza 2026-02-30). */
export function esFecha(f: unknown): f is string {
  if (typeof f !== "string" || !RE_FECHA.test(f)) return false;
  const [a, m, d] = f.split("-").map(Number);
  const dt = new Date(Date.UTC(a, m - 1, d));
  return dt.getUTCFullYear() === a && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function aUTC(f: string): Date {
  const [a, m, d] = f.split("-").map(Number);
  return new Date(Date.UTC(a, m - 1, d));
}

export function sumarDias(f: string, n: number): string {
  const d = aUTC(f);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 0 = lunes … 6 = domingo. */
export function diaSemana(f: string): number {
  return (aUTC(f).getUTCDay() + 6) % 7;
}

/** Año en que arranco el periodo al que pertenece la fecha. */
export function periodoDe(f: string): number {
  const anio = Number(f.slice(0, 4));
  return f.slice(5) >= INICIO_PERIODO ? anio : anio - 1;
}

export function limitesPeriodo(anio: number) {
  return {
    anio,
    inicio: `${anio}-${INICIO_PERIODO}`,
    fin: sumarDias(`${anio + 1}-${INICIO_PERIODO}`, -1),
    etiqueta: `${anio}–${anio + 1}`,
  };
}

/**
 * Cuanto vale un dia de vacaciones: 1 un dia habil, 0.5 un feriado de medio
 * dia, 0 un fin de semana o un feriado entero (ese dia no se trabaja).
 */
export function costoDia(f: string, feriados: Map<string, Feriado>): number {
  if (diaSemana(f) >= 5) return 0;
  const fer = feriados.get(f);
  if (!fer) return 1;
  return fer.medio_dia ? 0.5 : 0;
}

/** Suma lo usado por periodo. Los dias que dejaron de ser habiles valen 0. */
export function usadosPorPeriodo(dias: string[], feriados: Map<string, Feriado>): Map<number, number> {
  const usados = new Map<number, number>();
  for (const f of dias) {
    if (!esFecha(f)) continue;
    const p = periodoDe(f);
    usados.set(p, (usados.get(p) ?? 0) + costoDia(f, feriados));
  }
  return usados;
}

/** "12.5" -> "12,5"; "3" -> "3". */
export function formatoDias(n: number): string {
  return String(n).replace(".", ",");
}

/** "1 día", "2 días", "0,5 días". */
export function cuantosDias(n: number): string {
  return formatoDias(n) + (n === 1 ? " día" : " días");
}

function legible(f: string): string {
  const [a, m, d] = f.split("-");
  return `${d}/${m}/${a}`;
}

/**
 * Valida una solicitud. Devuelve { error } o el detalle por periodo.
 *
 * `ocupados` son los dias que el trabajador ya tiene pedidos o aprobados;
 * `usados` lo que ya consumio en cada periodo (pendiente + aprobado).
 */
export function validarSolicitud(args: {
  dias: unknown;
  hoy: string;
  feriados: Map<string, Feriado>;
  ocupados: Set<string>;
  usados: Map<number, number>;
}): { error: string } | { dias: string[]; total: number; saldos: Saldo[] } {
  const { hoy, feriados, ocupados, usados } = args;

  if (!Array.isArray(args.dias) || !args.dias.length) {
    return { error: "Elegí al menos un día en el calendario" };
  }
  if (args.dias.length > MAX_DIAS_SOLICITUD) {
    return { error: `No se pueden pedir más de ${MAX_DIAS_SOLICITUD} días en una solicitud` };
  }
  if (!args.dias.every(esFecha)) {
    return { error: "Hay una fecha inválida en la solicitud" };
  }

  const dias = [...new Set(args.dias as string[])].sort();
  const limite = sumarDias(hoy, MAX_DIAS_ADELANTE);

  for (const f of dias) {
    if (f < hoy) return { error: `El ${legible(f)} ya pasó` };
    if (f > limite) return { error: `El ${legible(f)} está demasiado lejos para pedirlo hoy` };
    if (costoDia(f, feriados) === 0) {
      const fer = feriados.get(f);
      return {
        error: fer
          ? `El ${legible(f)} es feriado (${fer.nombre}): no se trabaja`
          : `El ${legible(f)} cae en fin de semana: no es día hábil`,
      };
    }
    if (ocupados.has(f)) {
      return { error: `Ya tenés pedido o aprobado el ${legible(f)}` };
    }
  }

  const pedidos = usadosPorPeriodo(dias, feriados);
  const saldos: Saldo[] = [];
  for (const [periodo, cuanto] of [...pedidos].sort((a, b) => a[0] - b[0])) {
    const ya = usados.get(periodo) ?? 0;
    const lim = limitesPeriodo(periodo);
    if (ya + cuanto > DIAS_POR_PERIODO) {
      const quedan = Math.max(0, DIAS_POR_PERIODO - ya);
      return {
        error: `En el período ${lim.etiqueta} te ${quedan === 1 ? "queda" : "quedan"} ` +
               `${cuantosDias(quedan)} y pediste ${formatoDias(cuanto)}`,
      };
    }
    saldos.push({
      periodo,
      etiqueta: lim.etiqueta,
      pedidos: cuanto,
      usados: ya + cuanto,
      disponibles: DIAS_POR_PERIODO - ya - cuanto,
    });
  }

  const total = [...pedidos.values()].reduce((s, n) => s + n, 0);
  return { dias, total, saldos };
}

/**
 * Iniciales para el calendario del kiosko. Una letra si alcanza para
 * distinguir; si dos trabajadores comparten la del nombre, nombre + apellido.
 * Es lo unico del trabajador que sale por el endpoint publico.
 */
export function asignarIniciales(trabajadores: { id: string; nombre: string }[]): Record<string, string> {
  const palabras = (n: string) => n.trim().split(/\s+/).filter(Boolean);
  const una = (n: string) => (palabras(n)[0] ?? "?").charAt(0).toUpperCase();
  const dos = (n: string) => {
    const p = palabras(n);
    return una(n) + (p.length > 1 ? p[p.length - 1].charAt(0).toUpperCase() : "");
  };

  const cuenta = (f: (n: string) => string) => {
    const c: Record<string, number> = {};
    trabajadores.forEach((t) => { c[f(t.nombre)] = (c[f(t.nombre)] ?? 0) + 1; });
    return c;
  };
  const c1 = cuenta(una);
  const c2 = cuenta(dos);

  const out: Record<string, string> = {};
  trabajadores.forEach((t) => {
    if (c1[una(t.nombre)] === 1) out[t.id] = una(t.nombre);
    else if (c2[dos(t.nombre)] === 1) out[t.id] = dos(t.nombre);
    else out[t.id] = palabras(t.nombre)[0] ?? "?";
  });
  return out;
}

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
//   - 15 dias habiles por AÑO CALENDARIO. El saldo se reinicia el 1 de enero:
//     el "periodo 2026" va del 2026-01-01 al 2026-12-31 y su etiqueta es "2026".
//   - Dia habil = lunes a viernes que no sea feriado. Un feriado de medio dia
//     (24 y 31 de diciembre) cuesta medio dia de vacaciones.
//   - Cuentan contra el saldo las solicitudes de VACACIONES PENDIENTES y las
//     APROBADAS: si no se contaran las pendientes, alguien podria pedir 15 dias
//     tres veces antes de que el administrador apruebe la primera.
//   - Una solicitud que cruza el 1 de enero se descuenta de cada año por
//     separado.
//   - Se aceptan fechas retroactivas (ver `primeraFechaPermitida`).
//   - Tipo "falta_justificada" (causa obligatoria: IGSS o enfermedad): mismo
//     flujo y mismas fechas, pero NO descuenta del saldo de 15 dias.
//
// NOTA DE ORIGEN (2026-12-02). POR QUE: el operador cambio las reglas de
// vacaciones: año calendario en vez de 2-oct a 1-oct, dias retroactivos solo
// para llevar el control, y una nueva "falta justificada". CUANDO: 2026-12-02.
// COMO: el periodo pasa a ser el año (periodoDe/limitesPeriodo), el tope hacia
// atras sale de `primeraFechaPermitida`, y tipo/causa se validan aca con lista
// cerrada porque el endpoint es publico.

export const DIAS_POR_PERIODO = 15;
// Tope por solicitud: dos periodos completos de dias habiles, con margen.
export const MAX_DIAS_SOLICITUD = 30;

export const TIPOS = ["vacaciones", "falta_justificada"] as const;
export const CAUSAS = ["igss", "enfermedad"] as const;
export type Tipo = typeof TIPOS[number];
export type Causa = typeof CAUSAS[number];

/**
 * INTERPRETACION de la cabeza (2026-12-02): el operador pidio poder elegir dias
 * ya tomados "solo para llevar el control" sin decir hasta cuando. Se acepta
 * desde el 1 de enero del AÑO ANTERIOR al actual: alcanza para cerrar el
 * control del año pasado y no deja inventar historia de hace años por el
 * endpoint publico. Para cambiarlo, es lo unico que hay que tocar.
 */
export function ultimaFechaPermitida(hoy: string): string {
  // 2026-12-02: tope hacia adelante = 31 de diciembre del año siguiente (antes
  // hoy+400 dias). Alcanza para planificar el año siguiente entero y coincide
  // con hasta donde hay feriados cargados en instalacion.sql.
  return `${Number(hoy.slice(0, 4)) + 1}-12-31`;
}

export function primeraFechaPermitida(hoy: string): string {
  return `${Number(hoy.slice(0, 4)) - 1}-01-01`;
}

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

/** Periodo de la fecha: el año calendario (2026-12-02: antes era 2-oct a 1-oct). */
export function periodoDe(f: string): number {
  return Number(f.slice(0, 4));
}

export function limitesPeriodo(anio: number) {
  return { anio, inicio: `${anio}-01-01`, fin: `${anio}-12-31`, etiqueta: String(anio) };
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
 * `ocupados` son los dias que el trabajador ya tiene pedidos o aprobados, de
 * CUALQUIER tipo: asi un dia no puede estar a la vez en vacaciones y en una
 * falta justificada (ni repetido). `usados` es lo que ya consumio de saldo en
 * cada periodo: SOLO vacaciones (pendiente + aprobado), nunca faltas.
 *
 * `total` de una falta justificada = sus dias habiles (con el medio dia de los
 * feriados de medio dia), igual que en vacaciones, para que la columna
 * `total > 0` siga valiendo; no se suma a ningun saldo (`saldos` va vacio).
 */
export function validarSolicitud(args: {
  dias: unknown;
  hoy: string;
  feriados: Map<string, Feriado>;
  ocupados: Set<string>;
  usados: Map<number, number>;
  tipo?: unknown;    // ausente = "vacaciones" (compatibilidad con el kiosko anterior)
  causa?: unknown;
}): { error: string } | { tipo: Tipo; causa: Causa | null; dias: string[]; total: number; saldos: Saldo[] } {
  const { hoy, feriados, ocupados, usados } = args;

  const tipo = args.tipo === undefined || args.tipo === null ? "vacaciones" : args.tipo;
  if (!(TIPOS as readonly unknown[]).includes(tipo)) return { error: "Tipo de solicitud inválido" };
  let causa: Causa | null = null;
  if (tipo === "falta_justificada") {
    if (!(CAUSAS as readonly unknown[]).includes(args.causa)) {
      return { error: "Elegí la causa de la falta: IGSS o enfermedad" };
    }
    causa = args.causa as Causa;
  } else if (args.causa !== undefined && args.causa !== null && args.causa !== "") {
    return { error: "La causa sólo aplica a las faltas justificadas" };
  }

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
  const limite = ultimaFechaPermitida(hoy);
  const primera = primeraFechaPermitida(hoy);

  for (const f of dias) {
    if (f < primera) {
      return { error: `El ${legible(f)} es demasiado antiguo: se aceptan fechas desde el ${legible(primera)}` };
    }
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
  const total = [...pedidos.values()].reduce((s, n) => s + n, 0);
  // Una falta justificada no toca el saldo de vacaciones.
  if (tipo === "falta_justificada") return { tipo, causa, dias, total, saldos: [] };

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

  return { tipo: tipo as Tipo, causa, dias, total, saldos };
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

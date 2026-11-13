// Gravitas Mantenimiento — Edge Function `registrar`
//
// Puerta de escritura del kiosko para los modulos que NO son asistencia:
// solicitudes de insumos, registro de actividad, visitas e incidencias.
//
// Una sola funcion para los tres porque comparten CORS, validacion y forma de
// respuesta; separarlas seria triplicar el mismo andamiaje.
//
// El kiosko guarda estos registros de forma ANONIMA por decision del usuario:
// no pide el codigo de 4 digitos. Por eso este endpoint no autentica a nadie —
// solo valida que lo que llega tenga sentido. Todo lo que se acepte aca lo
// puede enviar cualquiera en internet, asi que la validacion es la unica
// defensa: se rechaza lo malformado y se recorta lo excesivo.
//
// POST { tipo: "insumos" | "actividad" | "visita" | "incidencia", ... }
//  -> 200 { ok: true, id }
//  -> 400 { ok: false, error }

import { createClient } from "jsr:@supabase/supabase-js@2";
import {
  ACTIVIDADES, CATEGORIAS, esArea, filtrarSeleccion, validarActividad,
} from "./mapa.ts";

const ORIGENES_PERMITIDOS = [
  "https://gravitas-mantenimiento.alberto-175.workers.dev",
  "http://localhost:8090",
  "http://127.0.0.1:8090",
];
const SUFIJO_VISTAS_PREVIAS = ".alberto-175.workers.dev";

// Topes para que nadie llene la base desde afuera con un POST gigante
const MAX_ITEMS = 40;
const MAX_TEXTO = 500;
const MAX_NOTAS = 2000;
// 192 paneles + 17 areas. El tope solo frena un POST absurdo desde afuera;
// seleccionar la planta entera es legitimo.
const MAX_SELECCION = 250;

// El mapa y sus reglas viven en ./mapa.ts, que ademas se prueba con Node.

function cabecerasCors(origen: string | null): Record<string, string> {
  const cabeceras: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
  const permitido = origen !== null && (
    ORIGENES_PERMITIDOS.includes(origen) ||
    (origen.startsWith("https://") && origen.endsWith(SUFIJO_VISTAS_PREVIAS))
  );
  if (permitido) cabeceras["Access-Control-Allow-Origin"] = origen;
  return cabeceras;
}

function texto(v: unknown, max = MAX_TEXTO): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

const MAX_DIAS_INCIDENCIA = 366;

/** 'YYYY-MM-DD' que exista de verdad (rechaza 2026-02-30). */
function esFecha(f: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f)) return false;
  const [a, m, d] = f.split("-").map(Number);
  const dt = new Date(Date.UTC(a, m - 1, d));
  return dt.getUTCFullYear() === a && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

Deno.serve(async (req: Request) => {
  const cors = cabecerasCors(req.headers.get("origin"));
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...cors, "Content-Type": "application/json" },
    });

  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ ok: false, error: "Metodo no permitido" }, 405);

  const db = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "Peticion invalida" }, 400);
  }

  const tipo = texto(body.tipo, 20);

  // ---------------------------------------------------------------- insumos
  if (tipo === "insumos") {
    const crudos = Array.isArray(body.items) ? body.items : [];
    const items = crudos
      .slice(0, MAX_ITEMS)
      .map((it: Record<string, unknown>) => ({
        descripcion: texto(it?.descripcion),
        cantidad: texto(it?.cantidad, 60),
      }))
      .filter((it) => it.descripcion !== "");

    if (!items.length) {
      return json({ ok: false, error: "Agregá al menos un insumo" }, 400);
    }

    const { data, error } = await db
      .from("solicitudes_insumos")
      .insert({ items, notas: texto(body.notas, MAX_NOTAS) || null })
      .select("id")
      .single();

    if (error) return json({ ok: false, error: "No se pudo guardar la solicitud" }, 500);
    return json({ ok: true, id: data.id, cantidad: items.length });
  }

  // -------------------------------------------------------------- actividad
  if (tipo === "actividad") {
    // Paneles y areas viajan en la misma lista: para el reporte son todos
    // "lo que se trabajo", y separarlos en dos campos obligaria a migrar los
    // registros que ya existen.
    const sectores = filtrarSeleccion(body.sectores, MAX_SELECCION);

    const categorias = (Array.isArray(body.categorias) ? body.categorias : [])
      .map((c: unknown) => texto(c, 30))
      .filter((c: string) => CATEGORIAS.includes(c));

    const notas = texto(body.notas, MAX_NOTAS);

    // Trabajo de campo: paneles, areas o las dos cosas
    if (sectores.length) {
      const actividad = texto(body.actividad, 30);
      const problema = validarActividad(sectores, actividad);
      if (problema) return json({ ok: false, error: problema }, 400);

      const { data, error } = await db
        .from("registros_actividad")
        .insert({
          tipo: "sectores",
          actividad,
          sectores,
          notas: notas || null,
          requiere_revision: false,
        })
        .select("id")
        .single();

      if (error) return json({ ok: false, error: "No se pudo guardar el reporte" }, 500);
      const areas = sectores.filter(esArea).length;
      return json({
        ok: true, id: data.id,
        sectores: sectores.length, areas, paneles: sectores.length - areas,
        bandera: false,
      });
    }

    // Actividad especial: sin sectores. Exige categoria Y notas, y levanta la
    // bandera que solo el administrador puede bajar.
    if (!categorias.length) {
      return json({ ok: false, error: "Seleccioná sectores o áreas en el mapa, o marcá una actividad" }, 400);
    }
    if (!notas) {
      return json({ ok: false, error: "Las notas son obligatorias en estas actividades" }, 400);
    }

    const { data, error } = await db
      .from("registros_actividad")
      .insert({
        tipo: "especial",
        categorias,
        notas,
        requiere_revision: true,
      })
      .select("id")
      .single();

    if (error) return json({ ok: false, error: "No se pudo guardar el reporte" }, 500);
    return json({ ok: true, id: data.id, bandera: true });
  }

  // ---------------------------------------------------------------- visitas
  if (tipo === "visita") {
    const nombre = texto(body.nombre, 120);
    if (!nombre) return json({ ok: false, error: "El nombre del visitante es obligatorio" }, 400);

    // El documento es el punto del registro de visitas: sin el, la bitacora no
    // sirve para saber quien estuvo en la planta.
    const identificacion = texto(body.identificacion, 60);
    if (!identificacion) {
      return json({ ok: false, error: "La identificacion del visitante es obligatoria" }, 400);
    }

    const { data, error } = await db
      .from("visitas")
      .insert({
        nombre,
        identificacion,
        empresa: texto(body.empresa, 120) || null,
        motivo: texto(body.motivo, MAX_NOTAS) || null,
      })
      .select("id")
      .single();

    if (error) return json({ ok: false, error: "No se pudo registrar la visita" }, 500);
    return json({ ok: true, id: data.id });
  }

  // ------------------------------------------------------------ incidencias
  // Como insumos: anonima, sin codigo. Las fechas son cuando ocurrio (o va a
  // ocurrir) la incidencia, no cuando se reporto — eso ya lo dice creado_en.
  if (tipo === "incidencia") {
    const detalles = texto(body.detalles, MAX_NOTAS);
    if (!detalles) {
      return json({ ok: false, error: "Escribí los detalles de la incidencia" }, 400);
    }

    const desde = texto(body.fecha_desde, 10);
    const hasta = texto(body.fecha_hasta, 10) || null;
    if (!esFecha(desde)) return json({ ok: false, error: "Falta la fecha de la incidencia" }, 400);
    if (hasta !== null && !esFecha(hasta)) {
      return json({ ok: false, error: "La fecha final no es válida" }, 400);
    }
    if (hasta !== null && hasta < desde) {
      return json({ ok: false, error: "La fecha final es anterior a la inicial" }, 400);
    }
    // Un año para cada lado: el endpoint es publico y no tiene por que aceptar
    // fechas absurdas.
    const hoy = Date.now();
    const lejos = (f: string) => Math.abs(Date.parse(f + "T12:00:00Z") - hoy) > MAX_DIAS_INCIDENCIA * 86400_000;
    if (lejos(desde) || (hasta !== null && lejos(hasta))) {
      return json({ ok: false, error: "La fecha está fuera de rango" }, 400);
    }

    const { data, error } = await db
      .from("incidencias")
      .insert({
        fecha_desde: desde,
        // Un solo dia se guarda sin fecha final: "del 3 al 3" no dice nada mas.
        fecha_hasta: hasta === desde ? null : hasta,
        detalles,
      })
      .select("id")
      .single();

    if (error) return json({ ok: false, error: "No se pudo guardar la incidencia" }, 500);
    return json({ ok: true, id: data.id });
  }

  return json({ ok: false, error: "Tipo de registro desconocido" }, 400);
});

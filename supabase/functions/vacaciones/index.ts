// Gravitas Mantenimiento — Edge Function `vacaciones`
//
// Cuarta puerta publica del kiosko. Corre con service_role y se despliega con
// verify_jwt = false, igual que `marcar`.
//
// GET  -> el calendario que se muestra al abrir el modulo: feriados y los dias
//         de vacaciones YA APROBADOS, con la inicial de quien los toma.
//         Expone solo fecha + inicial. Nunca nombres completos, codigos, ids,
//         solicitudes pendientes ni rechazadas, ni las notas.
//
// POST { codigo, dias: ["YYYY-MM-DD", ...], notas? }
//      -> crea una solicitud PENDIENTE que el administrador aprueba en el panel.
//      El codigo de 4 digitos identifica al trabajador. Como este endpoint
//      confirma si un codigo existe, comparte el freno de fuerza bruta de
//      `marcar` (misma tabla intentos_fallidos, misma IP): sin eso seria una
//      segunda puerta para adivinar codigos.
//
//  -> 200 { ok, nombre, dias, total, saldos: [{ etiqueta, pedidos, usados, disponibles }] }
//  -> 400 { ok: false, error }   solicitud invalida (el mensaje se muestra tal cual)
//  -> 401 { ok: false, error }   codigo no reconocido
//  -> 429 { ok: false, error }   demasiados intentos
//
// Las reglas (periodo, dias habiles, saldo) viven en ./reglas.ts. Son DOS
// archivos al desplegar.

import { createClient } from "jsr:@supabase/supabase-js@2";
import {
  asignarIniciales, DIAS_POR_PERIODO, type Feriado, limitesPeriodo, MAX_DIAS_ADELANTE,
  periodoDe, sumarDias, usadosPorPeriodo, validarSolicitud,
} from "./reglas.ts";

const TZ = "America/Guatemala";
const MAX_INTENTOS = 10;
const VENTANA_INTENTOS_MIN = 10;
const MAX_NOTAS = 500;
// Cuanto hacia atras devuelve el calendario: lo justo para que el mes en curso
// y el anterior se vean completos.
const DIAS_ATRAS_CALENDARIO = 70;

const ORIGENES_PERMITIDOS = [
  "https://gravitas-mantenimiento.alberto-175.workers.dev",
  "http://localhost:8090",
  "http://127.0.0.1:8090",
];
const SUFIJO_VISTAS_PREVIAS = ".alberto-175.workers.dev";

function cabecerasCors(origen: string | null): Record<string, string> {
  const cabeceras: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Vary": "Origin",
  };
  const permitido = origen !== null && (
    ORIGENES_PERMITIDOS.includes(origen) ||
    (origen.startsWith("https://") && origen.endsWith(SUFIJO_VISTAS_PREVIAS))
  );
  if (permitido) cabeceras["Access-Control-Allow-Origin"] = origen;
  return cabeceras;
}

function fechaGT(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(d);
}

type Db = ReturnType<typeof createClient>;

async function leerFeriados(db: Db, desde: string, hasta: string): Promise<Feriado[]> {
  const { data, error } = await db
    .from("feriados")
    .select("fecha, nombre, medio_dia")
    .gte("fecha", desde)
    .lte("fecha", hasta)
    .order("fecha");
  if (error) throw error;
  return (data ?? []) as Feriado[];
}

Deno.serve(async (req: Request) => {
  const cors = cabecerasCors(req.headers.get("origin"));
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...cors, "Content-Type": "application/json" },
    });

  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  const db = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  const hoy = fechaGT(new Date());
  const periodo = limitesPeriodo(periodoDe(hoy));

  // ------------------------------------------------------------- calendario
  if (req.method === "GET") {
    const desde = sumarDias(hoy, -DIAS_ATRAS_CALENDARIO);
    const hasta = sumarDias(hoy, MAX_DIAS_ADELANTE);

    let feriados: Feriado[];
    try {
      feriados = await leerFeriados(db, desde, hasta);
    } catch {
      return json({ ok: false, error: "No se pudo leer el calendario" }, 500);
    }

    // Solo las APROBADAS. Una pendiente todavia no es una ausencia, y una
    // rechazada no le importa a nadie mas que al que la pidio.
    const { data: aprobadas, error } = await db
      .from("solicitudes_vacaciones")
      .select("trabajador_id, dias")
      .eq("estado", "aprobada")
      .gte("creado_en", new Date(Date.now() - 800 * 86400_000).toISOString());
    if (error) return json({ ok: false, error: "No se pudo leer el calendario" }, 500);

    const { data: trabajadores } = await db.from("trabajadores").select("id, nombre");
    const iniciales = asignarIniciales(trabajadores ?? []);

    const vacaciones: { fecha: string; iniciales: string }[] = [];
    (aprobadas ?? []).forEach((s: { trabajador_id: string; dias: string[] }) => {
      (s.dias ?? []).forEach((f) => {
        if (f >= desde && f <= hasta) {
          vacaciones.push({ fecha: f, iniciales: iniciales[s.trabajador_id] ?? "?" });
        }
      });
    });
    vacaciones.sort((a, b) => a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1
      : a.iniciales.localeCompare(b.iniciales));

    return json({
      ok: true,
      hoy,
      hasta,
      dias_por_periodo: DIAS_POR_PERIODO,
      periodo,
      feriados,
      vacaciones,
    });
  }

  if (req.method !== "POST") return json({ ok: false, error: "Metodo no permitido" }, 405);

  // -------------------------------------------------------------- solicitud
  let body: { codigo?: unknown; dias?: unknown; notas?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "Peticion invalida" }, 400);
  }

  const codigo = String(body.codigo ?? "").trim();
  if (!/^[0-9]{4}$/.test(codigo)) {
    return json({ ok: false, error: "El código debe ser de 4 dígitos" }, 400);
  }

  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "desconocida";

  const desdeIntentos = new Date(Date.now() - VENTANA_INTENTOS_MIN * 60_000).toISOString();
  const { count: fallidos } = await db
    .from("intentos_fallidos")
    .select("id", { count: "exact", head: true })
    .eq("ip", ip)
    .gte("intentado_en", desdeIntentos);

  if ((fallidos ?? 0) >= MAX_INTENTOS) {
    return json(
      { ok: false, error: "Demasiados intentos. Esperá unos minutos o avisá al administrador." },
      429,
    );
  }

  const { data: trabajador } = await db
    .from("trabajadores")
    .select("id, nombre")
    .eq("codigo", codigo)
    .eq("activo", true)
    .maybeSingle();

  if (!trabajador) {
    await db.from("intentos_fallidos").insert({ ip, codigo_intentado: codigo });
    return json({ ok: false, error: "Código no reconocido" }, 401);
  }

  // Lo que el trabajador ya tiene pedido o aprobado. Solo importa lo del
  // periodo actual en adelante: una solicitud nueva nunca toca uno anterior.
  const { data: previas, error: errPrevias } = await db
    .from("solicitudes_vacaciones")
    .select("dias")
    .eq("trabajador_id", trabajador.id)
    .in("estado", ["pendiente", "aprobada"]);
  if (errPrevias) return json({ ok: false, error: "No se pudo leer tu saldo" }, 500);

  const diasPrevios = (previas ?? [])
    .flatMap((s: { dias: string[] }) => s.dias ?? [])
    .filter((f: string) => f >= periodo.inicio);

  let feriados: Feriado[];
  try {
    feriados = await leerFeriados(db, periodo.inicio, sumarDias(hoy, MAX_DIAS_ADELANTE + 366));
  } catch {
    return json({ ok: false, error: "No se pudo leer el calendario" }, 500);
  }
  const mapaFeriados = new Map(feriados.map((f) => [f.fecha, f]));

  const r = validarSolicitud({
    dias: body.dias,
    hoy,
    feriados: mapaFeriados,
    ocupados: new Set(diasPrevios),
    usados: usadosPorPeriodo(diasPrevios, mapaFeriados),
  });
  if ("error" in r) return json({ ok: false, error: r.error }, 400);

  const notas = typeof body.notas === "string" ? body.notas.trim().slice(0, MAX_NOTAS) : "";

  const { data, error } = await db
    .from("solicitudes_vacaciones")
    .insert({
      trabajador_id: trabajador.id,
      dias: r.dias,
      total: r.total,
      notas: notas || null,
    })
    .select("id")
    .single();

  if (error) return json({ ok: false, error: "No se pudo guardar la solicitud" }, 500);

  // Se limpia el contador recien con la solicitud guardada, no al reconocer el
  // codigo: si no, un codigo propio + una solicitud invalida lo pondria en cero
  // gratis y se podrian seguir probando codigos ajenos. Toda la planta sale por
  // una sola IP, por eso se limpia.
  await db.from("intentos_fallidos").delete().eq("ip", ip);

  return json({
    ok: true,
    id: data.id,
    nombre: trabajador.nombre,
    dias: r.dias.length,
    total: r.total,
    saldos: r.saldos.map(({ etiqueta, pedidos, usados, disponibles }) =>
      ({ etiqueta, pedidos, usados, disponibles })),
  });
});

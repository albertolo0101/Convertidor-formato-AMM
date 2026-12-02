-- ============================================================================
-- Gravitas Mantenimiento — instalacion completa del backend de asistencia
--
-- Pegar ENTERO en el SQL Editor de Supabase y ejecutar una sola vez sobre un
-- proyecto nuevo y vacio.
--
-- Es idempotente: volver a correrlo no rompe nada ni duplica datos.
--
-- REGLA CENTRAL: la clave publicable viaja en el HTML, es publica por diseño.
-- Por eso 'anon' no puede leer ni escribir NINGUNA tabla. La unica puerta del
-- kiosko es la Edge Function 'marcar', que corre con service_role.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- 1. Tablas
-- ----------------------------------------------------------------------------

create table if not exists public.trabajadores (
  id        uuid primary key default gen_random_uuid(),
  codigo    text not null unique check (codigo ~ '^[0-9]{4}$'),
  nombre    text not null,
  activo    boolean not null default true,
  creado_en timestamptz not null default now()
);

create table if not exists public.asistencia (
  id            uuid primary key default gen_random_uuid(),
  trabajador_id uuid not null references public.trabajadores(id) on delete restrict,
  accion        text not null check (accion in ('entrada','salida')),
  marcado_en    timestamptz not null default now(),
  -- ruta en el bucket privado 'fotos'; null si no hubo camara o si ya se purgo
  foto_path     text,
  foto_purgada  boolean not null default false,
  creado_en     timestamptz not null default now()
);

create index if not exists asistencia_marcado_en_idx
  on public.asistencia (marcado_en desc);
create index if not exists asistencia_trabajador_idx
  on public.asistencia (trabajador_id, marcado_en desc);

create table if not exists public.admins (
  email     text primary key,
  creado_en timestamptz not null default now()
);

-- Freno de fuerza bruta: un codigo de 4 digitos son solo 10 000 combinaciones
create table if not exists public.intentos_fallidos (
  id               bigserial primary key,
  ip               text,
  codigo_intentado text,
  intentado_en     timestamptz not null default now()
);

create index if not exists intentos_fallidos_ip_idx
  on public.intentos_fallidos (ip, intentado_en desc);


-- ----------------------------------------------------------------------------
-- 2. Comprobacion de administrador
--
-- Va en el esquema 'private', NO en 'public': en public quedaria publicada como
-- endpoint /rest/v1/rpc/es_admin y el linter de seguridad lo marca.
-- SECURITY DEFINER evita la recursion infinita en la politica de 'admins'.
-- ----------------------------------------------------------------------------

create schema if not exists private;

create or replace function private.es_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.admins
    where email = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;


-- ----------------------------------------------------------------------------
-- 3. Row Level Security
-- ----------------------------------------------------------------------------

alter table public.trabajadores      enable row level security;
alter table public.asistencia        enable row level security;
alter table public.admins            enable row level security;
alter table public.intentos_fallidos enable row level security;

drop policy if exists "admins gestionan trabajadores" on public.trabajadores;
drop policy if exists "admins gestionan asistencia"   on public.asistencia;
drop policy if exists "admins leen admins"            on public.admins;
drop policy if exists "admins leen intentos"          on public.intentos_fallidos;

-- Sin politicas para 'anon' => anon no ve absolutamente nada
create policy "admins gestionan trabajadores" on public.trabajadores
  for all to authenticated using (private.es_admin()) with check (private.es_admin());

create policy "admins gestionan asistencia" on public.asistencia
  for all to authenticated using (private.es_admin()) with check (private.es_admin());

create policy "admins leen admins" on public.admins
  for select to authenticated using (private.es_admin());

create policy "admins leen intentos" on public.intentos_fallidos
  for select to authenticated using (private.es_admin());

-- Defensa en profundidad: ademas de la RLS, quitarle privilegios a anon
revoke all on public.trabajadores      from anon;
revoke all on public.asistencia        from anon;
revoke all on public.admins            from anon;
revoke all on public.intentos_fallidos from anon;

revoke all on schema private from anon, public;
grant usage on schema private to authenticated;
revoke all on function private.es_admin() from anon, public;
grant execute on function private.es_admin() to authenticated;


-- ----------------------------------------------------------------------------
-- 4. Almacenamiento de fotos — bucket PRIVADO
-- ----------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('fotos', 'fotos', false, 2097152, array['image/jpeg'])
on conflict (id) do nothing;

-- Sin esta politica ni un administrador autenticado podria generar la URL
-- firmada para ver una foto. Es la unica lectura de imagenes que existe.
drop policy if exists "admins leen fotos" on storage.objects;
create policy "admins leen fotos" on storage.objects
  for select to authenticated
  using (bucket_id = 'fotos' and private.es_admin());


-- ----------------------------------------------------------------------------
-- 5. Datos iniciales
--
-- Los codigos son la credencial del trabajador. Se eligieron no obvios a
-- proposito: el endpoint es descubrible desde el HTML publicado, y un '1234'
-- se acierta antes de que el freno de intentos alcance a actuar.
-- ----------------------------------------------------------------------------

-- ESTE REPOSITORIO ES PUBLICO. No pongas aca los codigos reales ni los correos
-- reales: reemplazalos al ejecutar y no los vuelvas a guardar en el archivo.
-- Los codigos son la credencial del trabajador y el endpoint es descubrible
-- desde el HTML publicado.

insert into public.trabajadores (codigo, nombre) values
  ('0000', 'CAMBIAR - Trabajador Uno'),
  ('0001', 'CAMBIAR - Trabajador Dos')
on conflict (codigo) do update set nombre = excluded.nombre;

insert into public.admins (email) values
  ('cambiar@ejemplo.com')
on conflict (email) do nothing;




-- ============================================================================
-- MODULOS ADICIONALES — insumos, registro de actividad y visitas
--
-- Se agregan aparte del bloque de asistencia. Todo sigue la misma regla: 'anon'
-- no toca ninguna tabla; el kiosko escribe a traves de Edge Functions.
--
-- Las tres tablas llevan 'trabajador_id' NULLABLE. Hoy el kiosko guarda estos
-- registros de forma anonima (decision del usuario: un toque menos por
-- operacion). La columna existe para que agregar autoria mas adelante sea un
-- cambio de interfaz y no una migracion sobre datos en vivo.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- Solicitudes de insumos
-- ----------------------------------------------------------------------------

create table if not exists public.solicitudes_insumos (
  id            uuid primary key default gen_random_uuid(),
  creado_en     timestamptz not null default now(),
  trabajador_id uuid references public.trabajadores(id) on delete set null,
  -- [{ "descripcion": "guantes", "cantidad": "2 pares" }, ...]
  items         jsonb not null,
  notas         text,
  estado        text not null default 'pendiente'
                  check (estado in ('pendiente','atendida')),
  atendida_en   timestamptz,
  atendida_por  text,
  constraint items_no_vacio check (jsonb_array_length(items) > 0)
);

create index if not exists solicitudes_insumos_creado_idx
  on public.solicitudes_insumos (creado_en desc);
create index if not exists solicitudes_insumos_estado_idx
  on public.solicitudes_insumos (estado, creado_en desc);


-- ----------------------------------------------------------------------------
-- Registro de actividad
--
-- Dos formas excluyentes:
--   tipo='sectores' -> trabajo sobre paneles: actividad + sectores del mapa
--   tipo='especial' -> inversores / rondas antifuego / subestacion / otros
--
-- Las especiales EXIGEN notas y levantan una bandera que solo el administrador
-- puede bajar. Las restricciones lo garantizan en la base, no solo en la UI:
-- si algun dia otro cliente escribe aca, no puede colar un registro incompleto.
-- ----------------------------------------------------------------------------

create table if not exists public.registros_actividad (
  id            uuid primary key default gen_random_uuid(),
  creado_en     timestamptz not null default now(),
  trabajador_id uuid references public.trabajadores(id) on delete set null,

  tipo          text not null check (tipo in ('sectores','especial')),

  actividad     text check (actividad in ('fumigacion','poda','lavado')),
  sectores      text[],

  categorias    text[],

  notas         text,

  requiere_revision boolean not null default false,
  revisado_en   timestamptz,
  revisado_por  text,

  constraint sectores_completos check (
    tipo <> 'sectores'
    or (actividad is not null and coalesce(array_length(sectores, 1), 0) >= 1)
  ),

  -- Notas obligatorias en las especiales: son las que hay que revisar, y una
  -- bandera sin explicacion no sirve de nada.
  constraint especial_completo check (
    tipo <> 'especial'
    or (coalesce(array_length(categorias, 1), 0) >= 1
        and notas is not null and btrim(notas) <> '')
  ),

  constraint categorias_validas check (
    categorias is null
    or categorias <@ array['inversores','rondas_antifuego','subestacion','otros']
  )
);

create index if not exists registros_actividad_creado_idx
  on public.registros_actividad (creado_en desc);
-- Indice parcial: el panel consulta sobre todo las banderas sin revisar
create index if not exists registros_actividad_revision_idx
  on public.registros_actividad (creado_en desc) where requiere_revision;

-- Anulacion (22 oct 2026). Un reporte cargado por error —por ejemplo, un sector
-- equivocado— se ANULA desde el panel, no se borra: deja de contar para la
-- planificacion pero queda a la vista con quien lo anulo, cuando y por que.
-- Un registro que desaparece sin dejar rastro no sirve como control. Se puede
-- restaurar si se anulo el que no era.
alter table public.registros_actividad add column if not exists anulado_en     timestamptz;
alter table public.registros_actividad add column if not exists anulado_por    text;
alter table public.registros_actividad add column if not exists anulado_motivo text;


-- ----------------------------------------------------------------------------
-- Visitas — solo registro de llegada, sin marcar salida
-- ----------------------------------------------------------------------------

create table if not exists public.visitas (
  id             uuid primary key default gen_random_uuid(),
  creado_en      timestamptz not null default now(),
  nombre         text not null check (btrim(nombre) <> ''),
  -- Documento de identidad. Nullable en la tabla para no romper instalaciones
  -- previas; la obligatoriedad la impone la Edge Function, que es la unica via
  -- de escritura.
  identificacion text,
  empresa        text,
  motivo         text
);

-- Para instalaciones que ya existian antes de que se pidiera el documento
alter table public.visitas add column if not exists identificacion text;

create index if not exists visitas_creado_idx
  on public.visitas (creado_en desc);


-- ----------------------------------------------------------------------------
-- RLS de los modulos nuevos — mismas reglas que asistencia
-- ----------------------------------------------------------------------------

alter table public.solicitudes_insumos  enable row level security;
alter table public.registros_actividad  enable row level security;
alter table public.visitas              enable row level security;

drop policy if exists "admins gestionan insumos"    on public.solicitudes_insumos;
drop policy if exists "admins gestionan actividad"  on public.registros_actividad;
drop policy if exists "admins gestionan visitas"    on public.visitas;

create policy "admins gestionan insumos" on public.solicitudes_insumos
  for all to authenticated using (private.es_admin()) with check (private.es_admin());

create policy "admins gestionan actividad" on public.registros_actividad
  for all to authenticated using (private.es_admin()) with check (private.es_admin());

create policy "admins gestionan visitas" on public.visitas
  for all to authenticated using (private.es_admin()) with check (private.es_admin());

revoke all on public.solicitudes_insumos from anon;
revoke all on public.registros_actividad from anon;
revoke all on public.visitas             from anon;


-- ============================================================================
-- VACACIONES, FERIADOS E INCIDENCIAS (nov 2026)
-- ============================================================================


-- ----------------------------------------------------------------------------
-- Feriados y asuetos — los edita el administrador desde el panel.
--
-- medio_dia: 24 y 31 de diciembre. Ese dia se trabaja la mañana, asi que
-- pedirlo de vacaciones cuesta medio dia.
-- ----------------------------------------------------------------------------

create table if not exists public.feriados (
  fecha           date primary key,
  nombre          text not null check (btrim(nombre) <> ''),
  medio_dia       boolean not null default false,
  actualizado_en  timestamptz not null default now(),
  actualizado_por text
);


-- ----------------------------------------------------------------------------
-- Solicitudes de vacaciones
--
-- A diferencia de insumos/actividad/visitas, aca trabajador_id es OBLIGATORIO:
-- el trabajador confirma con su codigo, y una vacacion sin dueño no existe.
--
-- 15 dias habiles por AÑO CALENDARIO (el saldo se reinicia el 1 de enero). Esas
-- reglas las aplica la Edge Function 'vacaciones' (reglas.ts), que es la unica
-- via de escritura del kiosko. 'total' son los dias habiles de la solicitud,
-- con medio dia por cada feriado de medio dia; en 'vacaciones' es lo que se
-- descuenta del saldo, en 'falta_justificada' solo se guarda (no descuenta).
--
-- NOTA DE ORIGEN (2026-12-02). POR QUE: el operador cambio el periodo a año
-- calendario y pidio la 'falta justificada' (IGSS o enfermedad). CUANDO:
-- 2026-12-02. COMO: las columnas tipo y causa se agregan DESPUES del create
-- table con 'add column if not exists' y sus checks con guarda, para que este
-- archivo corra igual sobre una base sin la tabla y sobre una que ya la tiene
-- sin esas columnas. 'motivo' NO es la causa: es el motivo del rechazo o la
-- anulacion. La causa es dato de salud: solo admins (RLS) la leen, y la Edge
-- Function nunca la devuelve por el endpoint publico.
-- ----------------------------------------------------------------------------

create table if not exists public.solicitudes_vacaciones (
  id            uuid primary key default gen_random_uuid(),
  creado_en     timestamptz not null default now(),
  trabajador_id uuid not null references public.trabajadores(id) on delete restrict,
  dias          date[] not null,
  total         numeric(4,1) not null check (total > 0),
  notas         text,
  -- pendiente -> aprobada | rechazada. Una aprobada que al final no se tomo se
  -- 'anula': devuelve los dias al saldo y queda el rastro de quien y por que.
  estado        text not null default 'pendiente'
                  check (estado in ('pendiente','aprobada','rechazada','anulada')),
  -- Quien aprobo o rechazo. La anulacion va aparte para no pisar quien la
  -- habia aprobado.
  resuelto_en   timestamptz,
  resuelto_por  text,
  anulada_en    timestamptz,
  anulada_por   text,
  motivo        text,
  constraint dias_no_vacio check (coalesce(array_length(dias, 1), 0) between 1 and 60)
);

alter table public.solicitudes_vacaciones
  add column if not exists tipo  text not null default 'vacaciones',
  add column if not exists causa text;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.solicitudes_vacaciones'::regclass
                    and conname = 'solicitudes_vacaciones_tipo_check') then
    alter table public.solicitudes_vacaciones
      add constraint solicitudes_vacaciones_tipo_check
      check (tipo in ('vacaciones','falta_justificada'));
  end if;
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.solicitudes_vacaciones'::regclass
                    and conname = 'solicitudes_vacaciones_causa_check') then
    alter table public.solicitudes_vacaciones
      add constraint solicitudes_vacaciones_causa_check
      check (causa in ('igss','enfermedad'));
  end if;
  -- causa no nula si y solo si es falta justificada
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.solicitudes_vacaciones'::regclass
                    and conname = 'causa_solo_en_falta') then
    alter table public.solicitudes_vacaciones
      add constraint causa_solo_en_falta
      check ((tipo = 'falta_justificada') = (causa is not null));
  end if;
end $$;

create index if not exists solicitudes_vacaciones_estado_idx
  on public.solicitudes_vacaciones (estado, creado_en desc);
create index if not exists solicitudes_vacaciones_trabajador_idx
  on public.solicitudes_vacaciones (trabajador_id, estado);


-- ----------------------------------------------------------------------------
-- Incidencias — como insumos: anonimas, con estado pendiente/atendida.
-- ----------------------------------------------------------------------------

create table if not exists public.incidencias (
  id            uuid primary key default gen_random_uuid(),
  creado_en     timestamptz not null default now(),
  trabajador_id uuid references public.trabajadores(id) on delete set null,
  -- Cuando ocurrio. Un solo dia deja fecha_hasta en null.
  fecha_desde   date not null,
  fecha_hasta   date,
  detalles      text not null check (btrim(detalles) <> ''),
  estado        text not null default 'pendiente'
                  check (estado in ('pendiente','atendida')),
  atendida_en   timestamptz,
  atendida_por  text,
  constraint fechas_en_orden check (fecha_hasta is null or fecha_hasta >= fecha_desde)
);

create index if not exists incidencias_creado_idx
  on public.incidencias (creado_en desc);
create index if not exists incidencias_estado_idx
  on public.incidencias (estado, creado_en desc);


-- ----------------------------------------------------------------------------
-- RLS — mismas reglas: solo administradores, anon nada.
-- ----------------------------------------------------------------------------

alter table public.feriados               enable row level security;
alter table public.solicitudes_vacaciones enable row level security;
alter table public.incidencias            enable row level security;

drop policy if exists "admins gestionan feriados"    on public.feriados;
drop policy if exists "admins gestionan vacaciones"  on public.solicitudes_vacaciones;
drop policy if exists "admins gestionan incidencias" on public.incidencias;

create policy "admins gestionan feriados" on public.feriados
  for all to authenticated using (private.es_admin()) with check (private.es_admin());

create policy "admins gestionan vacaciones" on public.solicitudes_vacaciones
  for all to authenticated using (private.es_admin()) with check (private.es_admin());

create policy "admins gestionan incidencias" on public.incidencias
  for all to authenticated using (private.es_admin()) with check (private.es_admin());

revoke all on public.feriados               from anon;
revoke all on public.solicitudes_vacaciones from anon;
revoke all on public.incidencias            from anon;


-- ----------------------------------------------------------------------------
-- Feriados de Guatemala de 2025, 2026 y 2027 (Codigo de Trabajo art. 127).
--
-- NOTA DE ORIGEN (2026-12-02). POR QUE: ahora se aceptan fechas retroactivas
-- desde el 1 de enero del año anterior y el tope hacia adelante es el 31 de
-- diciembre del año siguiente; sin los feriados de ese rango, un feriado se
-- contaria como dia habil. CUANDO: 2026-12-02. COMO: se cargan 2025, 2026 y
-- 2027 completos; Semana Santa sale del calculo de la Pascua y los dias de la
-- semana se verificaron con node. 30 de junio y 20 de octubre siguen el mismo
-- criterio de traslado que ya traia la carga de 2027.
--
-- El 30 de junio y el 20 de octubre se trasladan a lunes (Decreto 19-2018):
-- martes o miercoles al lunes anterior; jueves a domingo al lunes siguiente.
-- El 1 de mayo NO se traslada. La fiesta del municipio no esta: depende de
-- la localidad, cargala desde el panel.
--
-- 'do nothing': si el administrador ya corrigio una fecha, no se pisa.
-- ----------------------------------------------------------------------------

insert into public.feriados (fecha, nombre, medio_dia) values
  ('2025-01-01', 'Año Nuevo', false),
  ('2025-04-17', 'Jueves Santo', false),
  ('2025-04-18', 'Viernes Santo', false),
  ('2025-04-19', 'Sábado Santo', false),
  ('2025-05-01', 'Día del Trabajo', false),
  ('2025-06-30', 'Día del Ejército', false),
  ('2025-09-15', 'Día de la Independencia', false),
  ('2025-10-20', 'Día de la Revolución', false),
  ('2025-11-01', 'Día de Todos los Santos', false),
  ('2025-12-24', 'Nochebuena (medio día)', true),
  ('2025-12-25', 'Navidad', false),
  ('2025-12-31', 'Fin de año (medio día)', true),
  ('2026-01-01', 'Año Nuevo', false),
  ('2026-04-02', 'Jueves Santo', false),
  ('2026-04-03', 'Viernes Santo', false),
  ('2026-04-04', 'Sábado Santo', false),
  ('2026-05-01', 'Día del Trabajo', false),
  ('2026-06-29', 'Día del Ejército (trasladado del 30 de junio)', false),
  ('2026-09-15', 'Día de la Independencia', false),
  ('2026-10-19', 'Día de la Revolución (trasladado del 20 de octubre)', false),
  ('2026-11-01', 'Día de Todos los Santos', false),
  ('2026-12-24', 'Nochebuena (medio día)', true),
  ('2026-12-25', 'Navidad', false),
  ('2026-12-31', 'Fin de año (medio día)', true),
  ('2027-01-01', 'Año Nuevo', false),
  ('2027-03-25', 'Jueves Santo', false),
  ('2027-03-26', 'Viernes Santo', false),
  ('2027-03-27', 'Sábado Santo', false),
  ('2027-05-01', 'Día del Trabajo', false),
  ('2027-06-28', 'Día del Ejército (trasladado del 30 de junio)', false),
  ('2027-09-15', 'Día de la Independencia', false),
  ('2027-10-18', 'Día de la Revolución (trasladado del 20 de octubre)', false),
  ('2027-11-01', 'Día de Todos los Santos', false),
  ('2027-12-24', 'Nochebuena (medio día)', true),
  ('2027-12-25', 'Navidad', false),
  ('2027-12-31', 'Fin de año (medio día)', true)
on conflict (fecha) do nothing;


-- ============================================================================
-- VERIFICACION FINAL
--
-- Sobre una instalacion limpia deberia devolver:
--   trabajadores 2 · admins 2 · bucket_publico false · politicas_rls 10
--   tablas_creadas 10
-- ============================================================================

select
  (select count(*) from public.trabajadores)                   as trabajadores,
  (select count(*) from public.admins)                         as admins,
  (select count(*) from public.asistencia)                     as marcas,
  (select public from storage.buckets where id = 'fotos')      as bucket_publico,
  (select count(*) from pg_policies where schemaname = 'public') as politicas_rls,
  (select count(*) from information_schema.tables
     where table_schema = 'public'
       and table_name in ('trabajadores','asistencia','admins','intentos_fallidos',
                          'solicitudes_insumos','registros_actividad','visitas',
                          'feriados','solicitudes_vacaciones','incidencias'))
                                                               as tablas_creadas;

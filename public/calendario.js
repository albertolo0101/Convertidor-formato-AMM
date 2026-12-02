/**
 * Gravitas Mantenimiento — calendario mensual.
 *
 * NOTA DE ORIGEN (2026-12-02). POR QUE: el operador cambio el periodo de
 * vacaciones a año calendario y pidio que el calendario distinga solo por
 * ESTADO: solicitud (pendiente, naranja punteado) y aprobada (verde lleno),
 * sin diferenciar el tipo. CUANDO: 2026-12-02. COMO: periodoDe/limitesPeriodo
 * por año, `primeraFechaPermitida`, y el color de `.cal-chip.pend`.
 *
 * Lo comparten el modulo de vacaciones del kiosko y las pestañas de vacaciones
 * y feriados del panel. Igual que mapa.js: dibuja e inyecta su propio CSS; que
 * se pinta en cada dia lo decide la pagina con `pintarDia`.
 *
 *   const cal = CALENDARIO.construir(contenedor, {
 *     meses: 2,                       // cuantos meses lado a lado
 *     desde: '2026-11', hasta: '2027-12',   // limites de navegacion (opcional)
 *     alTocar: function (fecha) {},   // sin esto, solo lectura
 *     pintarDia: function (fecha, celda, extra) {},
 *   });
 *   cal.refrescar();   // vuelve a llamar pintarDia en cada dia visible
 *
 * **Las reglas de vacaciones que MANDAN viven en la Edge Function
 * (`supabase/functions/vacaciones/reglas.ts`).** Las copias de `periodoDe` y
 * `costoDia` que hay aca son solo para dibujar y para mostrar saldos en el
 * panel. Si cambia una regla, cambian las dos.
 */
(function () {

  const DIAS_SEMANA = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
  const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio',
                 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  const DIAS_POR_PERIODO = 15;

  /* ------------------------------------------------------------ fechas */
  function aUTC(f) {
    const t = f.split('-').map(Number);
    return new Date(Date.UTC(t[0], t[1] - 1, t[2] || 1));
  }
  function iso(d) { return d.toISOString().slice(0, 10); }
  function sumarDias(f, n) { const d = aUTC(f); d.setUTCDate(d.getUTCDate() + n); return iso(d); }
  /** 0 = lunes … 6 = domingo */
  function diaSemana(f) { return (aUTC(f).getUTCDay() + 6) % 7; }
  function hoyGT() {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Guatemala', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
  }
  // 2026-12-02: el periodo es el AÑO CALENDARIO (antes 2-oct a 1-oct). Mismo
  // criterio que periodoDe/limitesPeriodo de reglas.ts, que es la que manda.
  function periodoDe(f) { return Number(f.slice(0, 4)); }
  function limitesPeriodo(a) {
    return { anio: a, inicio: a + '-01-01', fin: a + '-12-31', etiqueta: String(a) };
  }
  // Desde cuando se aceptan fechas retroactivas: 1 de enero del año anterior.
  // Misma regla que primeraFechaPermitida de reglas.ts.
  function primeraFechaPermitida(hoy) { return (Number(hoy.slice(0, 4)) - 1) + '-01-01'; }
  // Hasta cuando se puede pedir: 31 de diciembre del año siguiente (2026-12-02;
  // antes hoy+400 dias). Misma regla que ultimaFechaPermitida de reglas.ts.
  function ultimaFechaPermitida(hoy) { return (Number(hoy.slice(0, 4)) + 1) + '-12-31'; }
  /** 1 dia habil · 0.5 feriado de medio dia · 0 fin de semana o feriado. */
  function costoDia(f, feriados) {
    if (diaSemana(f) >= 5) return 0;
    const fer = feriados && feriados[f];
    if (!fer) return 1;
    return fer.medio_dia ? 0.5 : 0;
  }
  function formatoDias(n) { return String(n).replace('.', ','); }
  /** '2026-12-24' -> '24 dic' */
  function corta(f) {
    const t = f.split('-').map(Number);
    return t[2] + ' ' + MESES[t[1] - 1].slice(0, 3);
  }
  /** '2026-12-24' -> 'jueves 24 de diciembre' */
  function larga(f) {
    const t = f.split('-').map(Number);
    return ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'][diaSemana(f)] +
           ' ' + t[2] + ' de ' + MESES[t[1] - 1];
  }

  /* --------------------------------------------------------------- CSS */
  const CSS = `
.cal{--cal-celda:46px;font-family:'IBM Plex Mono',monospace;}
.cal-nav{display:flex;align-items:center;gap:12px;margin-bottom:12px;}
.cal-nav button{background:transparent;border:1px solid #243048;color:#ccd6f6;
  width:44px;height:38px;font-size:18px;cursor:pointer;font-family:inherit;}
.cal-nav button:hover:not(:disabled){border-color:#00e5ff;color:#00e5ff;}
.cal-nav button:disabled{opacity:.25;cursor:default;}
.cal-meses{display:flex;gap:22px;flex-wrap:wrap;}
.cal-mes{flex:1;min-width:calc(var(--cal-celda) * 7 + 12px);}
.cal-tit{font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#e8f0ff;
  margin-bottom:8px;text-align:center;}
.cal-rejilla{display:grid;grid-template-columns:repeat(7,1fr);gap:2px;}
.cal-cab{font-size:9px;letter-spacing:.12em;text-transform:uppercase;color:#4a5878;
  text-align:center;padding:3px 0;}
.cal-dia{position:relative;min-height:var(--cal-celda);background:#0e1320;
  border:1px solid #1a2235;color:#ccd6f6;font-family:inherit;padding:3px 4px;
  display:flex;flex-direction:column;align-items:flex-start;gap:2px;text-align:left;}
.cal-dia.vacio{background:none;border:none;}
.cal-dia.tocable{cursor:pointer;}
.cal-dia.tocable:hover{border-color:#00e5ff;}
.cal-num{font-size:12px;font-weight:600;line-height:1;}
.cal-dia.finde{background:#0a0e17;color:#4a5878;}
.cal-dia.pasado{opacity:.35;}
.cal-dia.hoy{box-shadow:inset 0 0 0 1px #00e5ff;}
.cal-dia.hoy .cal-num{color:#00e5ff;}
.cal-dia.feriado{background:rgba(255,209,102,.13);border-color:rgba(255,209,102,.55);color:#ffd166;}
.cal-dia.feriado.medio{background:linear-gradient(135deg,rgba(255,209,102,.2) 50%,#0e1320 50%);}
.cal-dia.sel{background:rgba(0,229,255,.22);border-color:#00e5ff;color:#e8f0ff;}
.cal-dia.bloqueado{cursor:not-allowed;}
.cal-marca{font-size:8px;letter-spacing:.06em;text-transform:uppercase;line-height:1.1;
  overflow:hidden;max-width:100%;white-space:nowrap;text-overflow:ellipsis;}
.cal-chips{display:flex;flex-wrap:wrap;gap:2px;margin-top:auto;}
.cal-chip{font-size:9px;font-weight:700;line-height:1;padding:2px 4px;
  background:#00ff88;color:#04121a;}
.cal-chip.pend{background:transparent;color:#ff9f43;outline:1px dashed #ff9f43;outline-offset:-1px;}
`;

  function inyectarCss() {
    if (document.getElementById('cal-css')) return;
    const s = document.createElement('style');
    s.id = 'cal-css';
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  /* --------------------------------------------------------- construir */
  function construir(cont, op) {
    inyectarCss();
    op = op || {};
    const meses = op.meses || 1;
    const hoy = hoyGT();
    let primero = op.inicio || hoy.slice(0, 7);   // 'YYYY-MM'

    cont.classList.add('cal');
    cont.innerHTML =
      '<div class="cal-nav"><button type="button" data-nav="-1" title="Mes anterior">‹</button>' +
      '<button type="button" data-nav="1" title="Mes siguiente">›</button></div>' +
      '<div class="cal-meses"></div>';
    const caja = cont.querySelector('.cal-meses');

    function mesMas(ym, n) {
      const t = ym.split('-').map(Number);
      const d = new Date(Date.UTC(t[0], t[1] - 1 + n, 1));
      return iso(d).slice(0, 7);
    }

    function dibujar() {
      let html = '';
      for (let i = 0; i < meses; i++) {
        const ym = mesMas(primero, i);
        const t = ym.split('-').map(Number);
        const desfase = diaSemana(ym + '-01');
        const largo = new Date(Date.UTC(t[0], t[1], 0)).getUTCDate();
        html += '<div class="cal-mes"><div class="cal-tit">' + MESES[t[1] - 1] + ' ' + t[0] + '</div>' +
                '<div class="cal-rejilla">' +
                DIAS_SEMANA.map(function (d) { return '<div class="cal-cab">' + d + '</div>'; }).join('');
        for (let v = 0; v < desfase; v++) html += '<div class="cal-dia vacio"></div>';
        for (let d = 1; d <= largo; d++) {
          const f = ym + '-' + String(d).padStart(2, '0');
          html += '<button type="button" class="cal-dia" data-fecha="' + f + '">' +
                  '<span class="cal-num">' + d + '</span></button>';
        }
        html += '</div></div>';
      }
      caja.innerHTML = html;

      const nav = cont.querySelectorAll('[data-nav]');
      nav[0].disabled = !!op.desde && primero <= op.desde;
      nav[1].disabled = !!op.hasta && mesMas(primero, meses - 1) >= op.hasta;
      refrescar();
      if (op.alCambiarMes) op.alCambiarMes(primero, mesMas(primero, meses - 1));
    }

    function refrescar() {
      caja.querySelectorAll('[data-fecha]').forEach(function (c) {
        const f = c.dataset.fecha;
        c.className = 'cal-dia' +
          (diaSemana(f) >= 5 ? ' finde' : '') +
          (f < hoy ? ' pasado' : '') +
          (f === hoy ? ' hoy' : '') +
          (op.alTocar ? ' tocable' : '');
        c.title = larga(f);
        // Lo que no es el numero lo vuelve a poner pintarDia
        while (c.childNodes.length > 1) c.removeChild(c.lastChild);
        if (op.pintarDia) op.pintarDia(f, c);
      });
    }

    cont.addEventListener('click', function (e) {
      const n = e.target.closest('[data-nav]');
      if (n && !n.disabled) { primero = mesMas(primero, Number(n.dataset.nav)); dibujar(); return; }
      const c = e.target.closest('[data-fecha]');
      if (c && op.alTocar) op.alTocar(c.dataset.fecha, c);
    });

    dibujar();
    return {
      refrescar: refrescar,
      irA: function (ym) { primero = ym; dibujar(); },
      visibles: function () { return [primero, mesMas(primero, meses - 1)]; },
    };
  }

  /** Agrega una etiqueta chica dentro de la celda (nombre del feriado, etc). */
  function marca(celda, texto) {
    const s = document.createElement('span');
    s.className = 'cal-marca';
    s.textContent = texto;
    celda.appendChild(s);
  }

  /** Agrega las iniciales de quien esta de vacaciones ese dia. */
  function chips(celda, lista, clase) {
    if (!lista || !lista.length) return;
    let cont = celda.querySelector('.cal-chips');
    if (!cont) {
      cont = document.createElement('span');
      cont.className = 'cal-chips';
      celda.appendChild(cont);
    }
    lista.forEach(function (t) {
      const s = document.createElement('span');
      s.className = 'cal-chip' + (clase ? ' ' + clase : '');
      s.textContent = t;
      cont.appendChild(s);
    });
  }

  window.CALENDARIO = {
    construir: construir,
    marca: marca,
    chips: chips,
    hoyGT: hoyGT,
    sumarDias: sumarDias,
    diaSemana: diaSemana,
    periodoDe: periodoDe,
    primeraFechaPermitida: primeraFechaPermitida,
    ultimaFechaPermitida: ultimaFechaPermitida,
    limitesPeriodo: limitesPeriodo,
    costoDia: costoDia,
    formatoDias: formatoDias,
    corta: corta,
    larga: larga,
    MESES: MESES,
    DIAS_POR_PERIODO: DIAS_POR_PERIODO,
  };
})();

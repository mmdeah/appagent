// API para un agente de IA (o cualquier integración): todo lo que el dueño hace en la app,
// como operaciones con validación. Manual completo en API_AGENTE_IA.md (archivo local, no se
// publica porque el repositorio es público) o en vivo en GET /api/agent y /api/agent/openapi.json.
//
// - Todas las rutas viven en /api/agent y exigen la llave AGENT_API_KEY (variable de entorno,
//   mínimo 24 caracteres). Sin llave configurada, la API queda APAGADA.
// - Solo escribe cuando se le pide (nunca al arrancar) y cada cambio queda en la bitácora
//   con origen "agente-ia".
// - Las reglas de negocio replican las de las pantallas (frontend/src/views); si cambian allá,
//   hay que cambiarlas aquí.
const crypto = require('crypto');
const path = require('path');
const { spawn } = require('child_process');

const APP_URL = (process.env.APP_URL || 'https://appagent.up.railway.app').replace(/\/$/, '');

const ESTADOS = ['Con Cita', 'Recepción', 'Proceso', 'Calidad', 'Ingresos Rápidos', 'Entregado'];
const METODOS_PAGO = ['Efectivo', 'Nequi', 'Bancolombia', 'Banco de Bogota', 'Tarjeta'];
const CATEGORIAS_GASTO = ['Repuestos', 'Insumos', 'Nómina', 'Arriendo', 'Servicios Públicos', 'Herramientas', 'Impuestos', 'Otros'];
const PRIORIDADES = ['urgente', 'plazo_medio', 'plazo_largo'];
const ESTADOS_ITEM = ['Bueno', 'Regular', 'Malo', 'Necesario', 'Realizar'];
const DESGASTE = ['bajo_nivel', 'rayado', 'cristalizado'];
const AREAS_DIAGNOSTICO = ['Suspensión', 'Frenos', 'Motor', 'Caja de Cambios', 'Clutch / Embrague', 'Sistema de Refrigeración', 'Inyección', 'Sistema Eléctrico'];
const PERIODOS = ['hoy', '7d', '30d', '90d', 'semana', 'mes', 'mes_anterior', 'año', 'personalizado'];
const CLIENTES_FACTURACION = {
  ald: { nombre: 'ALD / Ayvens', coleccion: 'ald_billings', filtro: /(ald|ayvens)/i, sinCorte: false, diasPago: 30 },
  cn: { nombre: 'Consult Networks', coleccion: 'cn_billings', filtro: /consult.?networks/i, sinCorte: true, diasPago: 30 },
  laascension: { nombre: 'La Ascensión', coleccion: 'la_ascension_billings', filtro: /la\s*ascensi[oó]n/i, sinCorte: true, diasPago: 15 },
};
const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

// ───────── Utilidades ─────────
class ErrorApi extends Error {
  constructor(status, mensaje, extra) { super(mensaje); this.status = status; this.extra = extra; }
}
const fallo = (status, mensaje, extra) => { throw new ErrorApi(status, mensaje, extra); };
const norm = (t) => String(t ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const placaNorm = (t) => String(t || '').toUpperCase().replace(/[^A-Z0-9Ñ]/g, '');
const texto = (v) => String(v ?? '').trim();
const soloDigitos = (v) => String(v ?? '').replace(/\D/g, '');
const numero = (v, nombre, { min = 0 } = {}) => {
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  if (!Number.isFinite(n) || n < min) fallo(400, `"${nombre}" debe ser un número mayor o igual a ${min}`);
  return n;
};
const booleano = (v) => v === true || v === 'true' || v === 1 || v === '1' || v === 'Sí';
const enLista = (v, lista, nombre) => { if (!lista.includes(v)) fallo(400, `"${nombre}" debe ser uno de: ${lista.join(', ')}`); return v; };
const confirmado = (req) => booleano(req.body?.confirmar) || booleano(req.query.confirmar);

// Fechas: todo se calcula en hora de Colombia (el servidor corre en UTC).
const formatoBogota = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' });
const ymd = (v) => {
  if (!v) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : formatoBogota.format(d);
};
const hoy = () => formatoBogota.format(new Date());
const aUtc = (s) => new Date(`${s}T12:00:00Z`);
const sumarDias = (s, n) => { const d = aUtc(s); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dia = (y, m, d) => new Date(Date.UTC(y, m, d, 12)).toISOString().slice(0, 10); // m: 0-11, admite desbordes
const fechaValida = (v, nombre) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v || '') || Number.isNaN(aUtc(v).getTime())) fallo(400, `"${nombre}" debe ser una fecha YYYY-MM-DD`);
  return v;
};

const rango = (q) => {
  const periodo = q.periodo || (q.desde || q.hasta ? 'personalizado' : 'mes');
  enLista(periodo, PERIODOS, 'periodo');
  const h = hoy();
  const y = +h.slice(0, 4), m = +h.slice(5, 7) - 1, d = +h.slice(8, 10);
  let desde = null, hasta = null, ant = null;
  if (periodo === 'hoy') { desde = hasta = h; ant = [sumarDias(h, -1), sumarDias(h, -1)]; }
  else if (['7d', '30d', '90d'].includes(periodo)) {
    const n = parseInt(periodo, 10);
    desde = sumarDias(h, -(n - 1)); hasta = h; ant = [sumarDias(desde, -n), sumarDias(desde, -1)];
  } else if (periodo === 'semana') {
    const dow = aUtc(h).getUTCDay() || 7;
    desde = sumarDias(h, 1 - dow); hasta = sumarDias(desde, 6); ant = [sumarDias(desde, -7), sumarDias(desde, -1)];
  } else if (periodo === 'mes') {
    desde = dia(y, m, 1); hasta = dia(y, m + 1, 0);
    // Comparación justa: el mes anterior cortado en el mismo día de hoy.
    ant = [dia(y, m - 1, 1), dia(y, m - 1, Math.min(d, +dia(y, m, 0).slice(8)))];
  } else if (periodo === 'mes_anterior') {
    desde = dia(y, m - 1, 1); hasta = dia(y, m, 0); ant = [dia(y, m - 2, 1), dia(y, m - 1, 0)];
  } else if (periodo === 'año') {
    desde = `${y}-01-01`; hasta = `${y}-12-31`; ant = [`${y - 1}-01-01`, `${y - 1}${h.slice(4)}`];
  } else {
    desde = q.desde ? fechaValida(q.desde, 'desde') : null;
    hasta = q.hasta ? fechaValida(q.hasta, 'hasta') : null;
    if (desde && hasta) {
      const dias = Math.round((aUtc(hasta) - aUtc(desde)) / 86400000) + 1;
      ant = [sumarDias(desde, -dias), sumarDias(desde, -1)];
    }
  }
  return { periodo, desde, hasta, anterior: ant ? { desde: ant[0], hasta: ant[1] } : null };
};
const enRango = (fecha, r) => { const d = ymd(fecha); return !!d && (!r.desde || d >= r.desde) && (!r.hasta || d <= r.hasta); };

// Totales de una cotización (igual que quoteUtils.js): así se cuentan ingresos e IVA.
const totales = (items) => {
  let subtotal = 0, iva = 0;
  (items || []).forEach(it => {
    const lt = (Number(it.precio) || 0) * (Number(it.cantidad) || 1);
    subtotal += lt;
    if (it.aplicaIva) iva += lt * 0.19;
  });
  return { subtotal: Math.round(subtotal), iva: Math.round(iva), total: Math.round(subtotal + iva) };
};
// Precio de cada línea en el DOCUMENTO: si la orden reparte insumos y hay más de 5 ítems,
// el monto se reparte entre las líneas con valor (igual que precioEfectivo() del detalle).
const lineasDocumento = (orden, items) => {
  const conValor = items.filter(it => (Number(it.precio) || 0) > 0);
  const monto = Number(orden.insumosMonto ?? 30000) || 0;
  const extra = (orden.distribuirInsumos && items.length > 5 && conValor.length) ? monto / conValor.length : 0;
  return items.map(it => {
    const base = Number(it.precio) || 0;
    const cantidad = Number(it.cantidad) || 1;
    return { ...it, cantidad, precio: base === 0 ? 0 : base + extra / cantidad };
  });
};

// Orden de reparación por sistema (igual que frontend/src/ordenSistemas.js).
const ITEM_DIAGNOSTICO = 'Diagnóstico de falla';
const SIN_CATEGORIA = 'Adicionales';
const TEXTO_ORDEN = 'Este es el orden de reparación que recomendamos. Si no puedes hacer todo de una vez, empieza por el número 1.';
const sistemasConHallazgos = (items) => [...new Set((items || []).filter(i => i.state && i.state !== 'Bueno' && i.category !== 'Insumos').map(i => i.category))];
const agruparPorSistema = (items, orden = []) => {
  const grupos = new Map();
  (items || []).forEach(it => {
    const c = String(it.categoria || '').trim() || SIN_CATEGORIA;
    if (!grupos.has(c)) grupos.set(c, []);
    grupos.get(c).push(it);
  });
  const ordenados = (orden || []).filter(c => grupos.has(c));
  const resto = [...grupos.keys()].filter(c => !ordenados.includes(c));
  return [...ordenados, ...resto].map((sistema, i) => ({ sistema, posicion: i < ordenados.length ? i + 1 : null, items: grupos.get(sistema) }));
};

// Pastillas / discos (igual que desgaste.js).
const esFrenoDesgastable = (item, category) => (!category || norm(category) === 'frenos') && /^(pastillas|discos)\b/.test(norm(item));
const faltaCausa = (it) => it?.state === 'Malo' && esFrenoDesgastable(it.item, it.category) && !(it.desgaste || []).length;
const desgasteTxt = (it) => {
  const f = /^pastillas\b/.test(norm(it?.item));
  const formas = { bajo_nivel: f ? 'bajas de nivel' : 'bajos de nivel', rayado: f ? 'rayadas' : 'rayados', cristalizado: f ? 'cristalizadas' : 'cristalizados' };
  const t = (it?.desgaste || []).map(k => formas[k]).filter(Boolean);
  return t.length <= 1 ? (t[0] || '') : `${t.slice(0, -1).join(', ')} y ${t[t.length - 1]}`;
};

// ───────── Descripción de campos (para el catálogo y OpenAPI) ─────────
const campo = (type) => (desc, extra = {}) => ({ type, description: desc, ...extra });
const S = campo('string'), N = campo('number'), B = campo('boolean'), A = campo('array'), O = campo('object');
const R = (f) => ({ ...f, required: true });

module.exports = function registrarApiAgente(server, { router, audit, cotizacionReal, podarSolicitudes }) {
  const db = () => router.db;
  const todos = (col) => db().get(col).value() || [];
  // Crea la colección solo si hace falta para escribir en ella (nunca al arrancar).
  const col = (nombre) => { if (!db().has(nombre).value()) db().set(nombre, []).write(); return db().get(nombre); };
  const mismoId = (a, b) => String(a) === String(b);
  const buscarOrden = (id) => todos('orders').find(o => mismoId(o.id, id)) || fallo(404, `No existe la orden ${id}`);
  const registrar = (evento, datos) => audit.registrar(evento, { origen: 'agente-ia', ...datos });
  const ordenCorta = (o) => ({ id: o.id, placa: o.placa, cliente: o.cliente, estado: o.estado });

  const porOrden = (lista) => {
    const m = new Map();
    for (const x of lista) {
      const k = String(x.orderId);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(x);
    }
    return m;
  };
  const reciente = (lista) => lista.slice().sort((a, b) => new Date(b.fecha || 0) - new Date(a.fecha || 0));
  const elegirReporte = (lista) => reciente(lista.filter(r => r.items))[0] || null;
  const elegirReal = (lista) => { const q = reciente(lista); return q.find(x => x.slot === 1) || q.find(x => x.slot !== 2) || null; };
  const reporteDe = (id) => elegirReporte(todos('reports').filter(r => mismoId(r.orderId, id)));
  const borradorDe = (id) => reciente(todos('quotes').filter(q => mismoId(q.orderId, id) && q.slot === 2))[0] || null;

  // Índice orden -> reporte vigente y cotización real, para no recorrer todo por cada orden.
  const indice = () => {
    const reps = porOrden(todos('reports')), qts = porOrden(todos('quotes'));
    return {
      reporte: (o) => elegirReporte(reps.get(String(o.id)) || []),
      cotizacion: (o) => elegirReal(qts.get(String(o.id)) || []),
      total: (o) => totales(elegirReal(qts.get(String(o.id)) || [])?.items).total,
      iva: (o) => totales(elegirReal(qts.get(String(o.id)) || [])?.items).iva,
    };
  };

  const alertasDe = (o, rep, cot) => {
    if (o.estado === 'Entregado' || o.estado === 'Con Cita') return [];
    const a = [];
    if (!rep) a.push('sin_revision');
    if (!texto(o.kilometraje)) a.push('sin_kilometraje');
    if (rep?.items?.some(faltaCausa)) a.push('falta_causa_desgaste');
    if (texto(rep?.observacionGeneral) && !rep.observacionAprobada) a.push('observacion_por_aprobar');
    if (rep && !(cot?.items || []).length) a.push('revisada_sin_cotizacion');
    if ((cot?.items || []).some(it => !(Number(it.precio) > 0))) a.push('cotizacion_con_items_sin_precio');
    return a;
  };

  const resumenOrden = (o, ix) => {
    const rep = ix.reporte(o), cot = ix.cotizacion(o);
    return {
      id: o.id, placa: o.placa || '', cliente: o.cliente || '', marca: o.marca || '', modelo: o.modelo || '', anio: o.anio || '',
      kilometraje: o.kilometraje || '', estado: o.estado, fechaIngreso: o.fecha || null, fechaEntrega: o.fechaEntrega || null,
      metodoPago: o.metodoPago || null, total: totales(cot?.items).total, revisada: !!rep,
      ...(o.estado === 'Con Cita' ? { citaFecha: o.citaFecha, citaHora: o.citaHora } : {}),
      alertas: alertasDe(o, rep, cot),
    };
  };

  const mensajeRecepcion = (o) => `Buenos dias! Confirmamos recepcion del vehiculo de placas ${o.placa}, puedes ver mas detalles del servicio aqui ${APP_URL}/cliente`;

  const vistaCotizacion = (o, q) => q && ({
    id: q.id, fecha: q.fecha,
    items: (q.items || []).map((it, idx) => ({ idx, ...it })),
    totales: totales(q.items),
    totalesDocumento: totales(lineasDocumento(o, q.items || [])),
  });

  const detalleOrden = (id) => {
    const o = buscarOrden(id);
    const rep = reporteDe(o.id), cot = cotizacionReal(o.id);
    const { fotos, ...datos } = o;
    const tel = soloDigitos(o.telefono);
    return {
      orden: datos,
      fotos: (Array.isArray(fotos) ? fotos : []).map((f, indiceFoto) => ({ indice: indiceFoto, tipo: f?.tipo || null, descripcion: f?.descripcion || '' })),
      reporte: rep && { ...rep, items: (rep.items || []).map((it, idx) => ({ idx, ...it })) },
      cotizacion: vistaCotizacion(o, cot),
      borrador: vistaCotizacion(o, borradorDe(o.id)),
      alertas: alertasDe(o, rep, cot),
      enlaces: { panel: `${APP_URL}/orden/${o.id}`, cliente: `${APP_URL}/cliente` },
      mensajes: {
        recepcion: mensajeRecepcion(o),
        whatsappRecepcion: tel ? `https://wa.me/57${tel.slice(-10)}?text=${encodeURIComponent(mensajeRecepcion(o))}` : null,
      },
    };
  };

  // ───────── Registro de rutas ─────────
  const catalogo = [];
  const autenticar = (req, res, next) => {
    const llave = process.env.AGENT_API_KEY || '';
    if (llave.length < 24) return res.status(503).json({ error: 'API de agente apagada: configura AGENT_API_KEY (mínimo 24 caracteres) en el servidor.' });
    const dada = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || String(req.headers['x-api-key'] || '');
    const a = Buffer.from(dada), b = Buffer.from(llave);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'Llave inválida. Envía "Authorization: Bearer <AGENT_API_KEY>".' });
    next();
  };
  const ruta = (nombre, metodo, camino, resumen, { query, body } = {}, manejador) => {
    catalogo.push({ nombre, metodo, ruta: `/api/agent${camino}`, resumen, query, body, requiereLlave: true });
    server[metodo.toLowerCase()](`/api/agent${camino}`, autenticar, async (req, res) => {
      try {
        if (req.body === undefined) req.body = {};
        const salida = await manejador(req, res);
        if (salida !== undefined && !res.headersSent) res.json(salida);
      } catch (e) {
        if (e instanceof ErrorApi) return res.status(e.status).json({ error: e.message, ...e.extra });
        console.error(`API agente (${nombre}):`, e);
        res.status(500).json({ error: e.message });
      }
    });
  };
  // Endpoints que ya existían: se listan en el catálogo para que el agente los conozca.
  const existente = (nombre, metodo, camino, resumen, extra = {}) => catalogo.push({ nombre, metodo, ruta: camino, resumen, requiereLlave: false, ...extra });

  // ═════════ Catálogo y opciones ═════════
  const openapi = () => {
    const paths = {};
    catalogo.forEach(c => {
      const p = c.ruta.replace(/:(\w+)/g, '{$1}');
      const params = [...c.ruta.matchAll(/:(\w+)/g)].map(m => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
      Object.entries(c.query || {}).forEach(([name, f]) => {
        const { required, description, ...schema } = f;
        params.push({ name, in: 'query', required: !!required, description, schema });
      });
      const op = { operationId: c.nombre, summary: c.resumen, parameters: params, responses: { 200: { description: 'OK' } } };
      if (c.body) {
        const obligatorios = Object.entries(c.body).filter(([, f]) => f.required).map(([k]) => k);
        const properties = Object.fromEntries(Object.entries(c.body).map(([k, f]) => {
          const { required, ...schema } = f;
          if (schema.type === 'array' && !schema.items) schema.items = {};
          return [k, schema];
        }));
        op.requestBody = { content: { 'application/json': { schema: { type: 'object', properties, ...(obligatorios.length ? { required: obligatorios } : {}) } } } };
      }
      if (c.requiereLlave) op.security = [{ llave: [] }];
      (paths[p] = paths[p] || {})[c.metodo.toLowerCase()] = op;
    });
    return {
      openapi: '3.0.3',
      info: { title: 'AppAgent – taller automotriz (API para agente de IA)', version: '1.0.0' },
      components: { securitySchemes: { llave: { type: 'http', scheme: 'bearer' } } },
      paths,
    };
  };
  server.get('/api/agent/openapi.json', (req, res) => {
    const base = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
    res.json({ ...openapi(), servers: [{ url: base }] });
  });

  ruta('catalogo', 'GET', '', 'Lista de todas las operaciones disponibles', {}, () => ({
    manual: 'API_AGENTE_IA.md', openapi: '/api/agent/openapi.json', operaciones: catalogo,
  }));

  const formulario = () => todos('settings').find(s => s.id === 'revision_form');
  ruta('opciones', 'GET', '/opciones', 'Valores permitidos: estados, pagos, categorías, prioridades, formulario de revisión…', {}, () => ({
    fechaHoy: hoy(), estadosOrden: ESTADOS, metodosPago: METODOS_PAGO, categoriasGasto: CATEGORIAS_GASTO,
    prioridades: PRIORIDADES, estadosItemReporte: ESTADOS_ITEM, causasDesgaste: DESGASTE, areasDiagnostico: AREAS_DIAGNOSTICO,
    periodos: PERIODOS,
    clientesFacturacion: Object.fromEntries(Object.entries(CLIENTES_FACTURACION).map(([k, v]) => [k, { nombre: v.nombre, diaCorte: v.sinCorte ? null : 20, diasPago: v.diasPago }])),
    formularioRevision: formulario()?.categories || {},
  }));

  // ═════════ Panel de control ═════════
  const proximoCorteAld = () => {
    const h = hoy();
    const y = +h.slice(0, 4), m = +h.slice(5, 7) - 1, d = +h.slice(8, 10);
    const fecha = d < 20 ? dia(y, m, 20) : d === 20 ? h : dia(y, m + 1, 20);
    return { fecha, diasRestantes: Math.round((aUtc(fecha) - aUtc(h)) / 86400000) };
  };
  const facturasVencidas = () => Object.entries(CLIENTES_FACTURACION).flatMap(([clave, c]) =>
    todos(c.coleccion)
      .filter(b => !b.pagado && b.fechaVencimiento && new Date(b.fechaVencimiento) < new Date())
      .map(b => ({ cliente: clave, ciclo: b.id, vencio: ymd(b.fechaVencimiento) })));

  const cifras = (ix, r) => {
    const entregadas = todos('orders').filter(o => o.estado === 'Entregado' && enRango(o.fechaEntrega || o.fecha, r));
    const gastos = todos('expenses').filter(g => enRango(g.fecha, r));
    const ingresos = entregadas.reduce((s, o) => s + ix.total(o), 0);
    const egresos = gastos.reduce((s, g) => s + (Number(g.monto) || 0), 0);
    return { entregadas, gastos, ingresos, egresos, ganancia: ingresos - egresos };
  };

  ruta('resumen', 'GET', '/resumen', 'Estado del negocio hoy y lista de pendientes por atender', {}, () => {
    const ix = indice();
    const r = rango({ periodo: 'mes' });
    const mes = cifras(ix, r);
    const prev = cifras(ix, r.anterior);
    const ordenes = todos('orders');
    const activas = ordenes.filter(o => o.estado !== 'Entregado' && o.estado !== 'Con Cita');
    const marcadas = activas.map(o => resumenOrden(o, ix));
    const con = (alerta) => marcadas.filter(o => o.alertas.includes(alerta)).map(ordenCorta);
    return {
      fecha: hoy(),
      mes: {
        facturado: mes.ingresos, gastos: mes.egresos, ganancia: mes.ganancia,
        porFacturar: activas.reduce((s, o) => s + ix.total(o), 0),
        mismoPuntoMesAnterior: { facturado: prev.ingresos, gastos: prev.egresos, ganancia: prev.ganancia },
      },
      taller: {
        ordenesActivas: activas.length,
        porEstado: Object.fromEntries(ESTADOS.filter(e => e !== 'Entregado').map(e => [e, ordenes.filter(o => o.estado === e).length])),
        citasProximas: ordenes.filter(o => o.estado === 'Con Cita' && o.citaFecha >= hoy())
          .sort((a, b) => `${a.citaFecha} ${a.citaHora}`.localeCompare(`${b.citaFecha} ${b.citaHora}`))
          .slice(0, 20).map(o => ({ id: o.id, placa: o.placa, cliente: o.cliente, fecha: o.citaFecha, hora: o.citaHora, servicio: o.servicios })),
      },
      pendientes: {
        observacionesPorAprobar: con('observacion_por_aprobar'),
        desgasteSinCausa: con('falta_causa_desgaste'),
        sinRevision: con('sin_revision'),
        revisadasSinCotizacion: con('revisada_sin_cotizacion'),
        cotizacionesConItemsSinPrecio: con('cotizacion_con_items_sin_precio'),
        enCalidad: marcadas.filter(o => o.estado === 'Calidad').map(ordenCorta),
        solicitudesAsesor: (db().has('asesor_solicitudes').value() ? todos('asesor_solicitudes') : []).filter(s => s.estado === 'pendiente').length,
        facturasVencidas: facturasVencidas(),
        tareasAbiertas: (db().has('todos').value() ? todos('todos') : []).filter(t => !t.completed),
      },
      proximoCorteAld: proximoCorteAld(),
    };
  });

  // ═════════ Órdenes ═════════
  ruta('listar_ordenes', 'GET', '/ordenes', 'Buscar y listar órdenes (sin fotos)', {
    query: {
      estado: S('Filtra por estado', { enum: ESTADOS }), activas: B('true = todas menos Entregado y Con Cita'),
      placa: S('Placa exacta o parcial'), cliente: S('Parte del nombre del cliente'),
      desde: S('Fecha mínima YYYY-MM-DD (entrega si está entregada, si no ingreso)'), hasta: S('Fecha máxima YYYY-MM-DD'),
      limite: N('Máximo de resultados (por defecto 50, máximo 500)'),
    },
  }, (req) => {
    const q = req.query;
    if (q.estado) enLista(q.estado, ESTADOS, 'estado');
    const r = { desde: q.desde ? fechaValida(q.desde, 'desde') : null, hasta: q.hasta ? fechaValida(q.hasta, 'hasta') : null };
    const lista = todos('orders').filter(o =>
      (!q.estado || o.estado === q.estado)
      && (!booleano(q.activas) || (o.estado !== 'Entregado' && o.estado !== 'Con Cita'))
      && (!q.placa || placaNorm(o.placa).includes(placaNorm(q.placa)))
      && (!q.cliente || norm(o.cliente).includes(norm(q.cliente)))
      && (!(r.desde || r.hasta) || enRango(o.fechaEntrega || o.fecha, r))
    ).sort((a, b) => Number(b.id) - Number(a.id));
    const ix = indice();
    const limite = Math.min(Math.max(parseInt(q.limite, 10) || 50, 1), 500);
    return { total: lista.length, ordenes: lista.slice(0, limite).map(o => resumenOrden(o, ix)) };
  });

  ruta('ver_orden', 'GET', '/ordenes/:id', 'Detalle completo: datos, reporte, cotización real, borrador, alertas y mensajes', {}, (req) => detalleOrden(req.params.id));

  ruta('historial_vehiculo', 'GET', '/vehiculos/:placa', 'Historial de un vehículo por placa', {}, (req) => {
    const p = placaNorm(req.params.placa);
    const ix = indice();
    const lista = todos('orders').filter(o => placaNorm(o.placa) === p).sort((a, b) => Number(b.id) - Number(a.id));
    return { placa: p, visitas: lista.length, ordenes: lista.map(o => ({ ...resumenOrden(o, ix), servicios: o.servicios || '', items: (ix.cotizacion(o)?.items || []).map(i => i.descripcion) })) };
  });

  const CAMPOS_EDITABLES = ['placa', 'cliente', 'documento', 'telefono', 'correo', 'marca', 'modelo', 'anio', 'kilometraje', 'servicios', 'notas',
    'notasEntrega', 'metodoPago', 'distribuirInsumos', 'insumosMonto', 'comisionPagada', 'fleetExcluded', 'fleetCycleOverride'];
  const limpiarCampo = (k, v) => {
    if (['distribuirInsumos', 'comisionPagada', 'fleetExcluded'].includes(k)) return booleano(v);
    if (k === 'insumosMonto') return numero(v, k);
    if (k === 'kilometraje') return soloDigitos(v);
    if (k === 'placa') return texto(v).toUpperCase() || fallo(400, 'La placa no puede quedar vacía');
    if (k === 'metodoPago') return enLista(v, METODOS_PAGO, k);
    if (k === 'fleetCycleOverride') { if (v === null || v === '') return null; if (!/^\d{4}-\d{2}$/.test(v)) fallo(400, 'El ciclo debe ser YYYY-MM'); return v; }
    return texto(v);
  };

  ruta('crear_orden', 'POST', '/ordenes', 'Ingresar un vehículo (ingreso normal o ingreso rápido)', {
    body: {
      tipo: S('"ingreso" (columna Recepción) o "rapido" (Ingresos Rápidos)', { enum: ['ingreso', 'rapido'] }),
      placa: R(S('Placa')), cliente: R(S('Nombre del cliente')), marca: R(S('Marca')), modelo: R(S('Modelo')),
      anio: S('Año (obligatorio en ingreso normal)'), telefono: S('Obligatorio en ingreso normal'), servicios: S('Servicios a realizar (obligatorio en ingreso normal)'),
      kilometraje: S('Opcional; si falta, el técnico debe ponerlo'), documento: S('CC / NIT'), correo: S('Correo'), notas: S('Notas de recepción'),
      forzar: B('Crear aunque ya haya una orden abierta con esa placa'),
    },
  }, (req) => {
    const b = req.body;
    const tipo = enLista(b.tipo || 'ingreso', ['ingreso', 'rapido'], 'tipo');
    const obligatorios = ['placa', 'cliente', 'marca', 'modelo', ...(tipo === 'ingreso' ? ['anio', 'telefono', 'servicios'] : [])];
    const faltan = obligatorios.filter(k => !texto(b[k]));
    if (faltan.length) fallo(400, `Faltan datos: ${faltan.join(', ')}`);
    const placa = texto(b.placa).toUpperCase();
    const abierta = todos('orders').find(o => o.estado !== 'Entregado' && placaNorm(o.placa) === placaNorm(placa));
    if (abierta && !booleano(b.forzar)) {
      fallo(409, abierta.estado === 'Con Cita'
        ? 'Ese vehículo tiene una cita sin ingresar: actívala con cambiar_estado a "Recepción" en vez de crear otra orden.'
        : 'Ya hay una orden abierta con esa placa. Usa esa orden o repite con forzar=true.', { ordenExistente: ordenCorta(abierta) });
    }
    const datos = {};
    ['cliente', 'documento', 'telefono', 'correo', 'marca', 'modelo', 'anio', 'servicios', 'notas'].forEach(k => { datos[k] = texto(b[k]); });
    const nueva = col('orders').insert({
      placa, ...datos, kilometraje: soloDigitos(b.kilometraje),
      estado: tipo === 'rapido' ? 'Ingresos Rápidos' : 'Recepción', fecha: new Date().toISOString(), fotos: [],
    }).write();
    registrar('ORDEN_CREADA', { orden: ordenCorta(nueva) });
    return detalleOrden(nueva.id);
  });

  const asignarOrden = (o, cambios) => db().get('orders').find(x => x.id === o.id).assign(cambios).write();

  ruta('editar_orden', 'PATCH', '/ordenes/:id', 'Editar datos de la orden, del cliente o del vehículo', {
    body: {
      placa: S('Placa'), cliente: S('Cliente'), documento: S('CC / NIT'), telefono: S('Teléfono'), correo: S('Correo'),
      marca: S('Marca'), modelo: S('Modelo'), anio: S('Año'), kilometraje: S('Kilometraje'), servicios: S('Servicios solicitados'),
      notas: S('Notas de recepción'), notasEntrega: S('Notas y garantía (salen en la cotización)'), metodoPago: S('Método de pago', { enum: METODOS_PAGO }),
      distribuirInsumos: B('Repartir insumos entre los ítems del documento (si hay más de 5)'), insumosMonto: N('Monto de insumos a repartir'),
      comisionPagada: B('Comisión pagada por este vehículo'), fleetExcluded: B('Sacar la orden de la facturación de flota'),
      fleetCycleOverride: S('Mover a otro ciclo de facturación (YYYY-MM; vacío = automático)'),
    },
  }, (req) => {
    const o = buscarOrden(req.params.id);
    const desconocidos = Object.keys(req.body).filter(k => !CAMPOS_EDITABLES.includes(k));
    if (desconocidos.length) fallo(400, `Campos no editables aquí: ${desconocidos.join(', ')}. El estado se cambia con cambiar_estado o entregar_orden.`);
    const cambios = {};
    const detalle = {};
    Object.entries(req.body).forEach(([k, v]) => {
      const nuevo = limpiarCampo(k, v);
      if (JSON.stringify(o[k]) !== JSON.stringify(nuevo)) { detalle[k] = { antes: o[k] ?? null, despues: nuevo }; cambios[k] = nuevo; }
    });
    if (Object.keys(cambios).length) {
      asignarOrden(o, cambios);
      registrar('ORDEN_EDITADA', { orden: ordenCorta(buscarOrden(o.id)), cambios: detalle });
    }
    return detalleOrden(o.id);
  });

  ruta('cambiar_estado', 'POST', '/ordenes/:id/estado', 'Mover la orden de columna (para entregar usa entregar_orden)', {
    body: {
      estado: R(S('Nuevo estado', { enum: ESTADOS.filter(e => e !== 'Entregado') })),
      forzar: B('Necesario para reabrir una orden ya entregada'),
    },
  }, (req) => {
    const o = buscarOrden(req.params.id);
    const { estado } = req.body;
    if (estado === 'Entregado') fallo(400, 'Para entregar usa POST /api/agent/ordenes/:id/entregar');
    enLista(estado, ESTADOS, 'estado');
    if (o.estado === 'Entregado' && !booleano(req.body.forzar)) fallo(409, 'La orden ya está entregada; reabrirla cambia la facturación. Repite con forzar=true si de verdad quieres.');
    const cambios = { estado };
    const de = o.estado;
    asignarOrden(o, cambios);
    registrar('ORDEN_ESTADO', { orden: ordenCorta(buscarOrden(o.id)), de, a: estado });
    return detalleOrden(o.id);
  });

  ruta('entregar_orden', 'POST', '/ordenes/:id/entregar', 'Entregar el vehículo y registrar el pago (entra a facturación)', {
    body: {
      metodoPago: R(S('Cómo pagó', { enum: METODOS_PAGO })), notasEntrega: S('Notas y garantía'),
      fechaEntrega: S('YYYY-MM-DD si se entregó otro día (por defecto ahora)'), permitirSinValor: B('Entregar aunque la cotización esté en $0'),
    },
  }, (req) => {
    const o = buscarOrden(req.params.id);
    if (o.estado === 'Entregado') fallo(409, 'La orden ya estaba entregada', { fechaEntrega: o.fechaEntrega, metodoPago: o.metodoPago });
    if (o.estado === 'Con Cita') fallo(409, 'El vehículo aún no ha ingresado (está en "Con Cita")');
    const metodoPago = enLista(req.body.metodoPago, METODOS_PAGO, 'metodoPago');
    const cot = cotizacionReal(o.id);
    const t = totales(cot?.items);
    if (t.total <= 0 && !booleano(req.body.permitirSinValor)) fallo(409, 'La cotización está vacía o en $0. Arma la cotización primero, o repite con permitirSinValor=true.');
    const fechaEntrega = req.body.fechaEntrega ? `${fechaValida(req.body.fechaEntrega, 'fechaEntrega')}T12:00:00-05:00` : new Date().toISOString();
    const de = o.estado;
    asignarOrden(o, {
      estado: 'Entregado', fechaEntrega: new Date(fechaEntrega).toISOString(), metodoPago,
      ...(req.body.notasEntrega !== undefined ? { notasEntrega: texto(req.body.notasEntrega) } : {}),
    });
    registrar('ORDEN_ENTREGADA', { orden: ordenCorta(buscarOrden(o.id)), de, total: t.total, metodoPago, items: (cot?.items || []).map(i => ({ d: i.descripcion, c: i.cantidad, p: i.precio })) });
    return detalleOrden(o.id);
  });

  ruta('eliminar_orden', 'DELETE', '/ordenes/:id', 'Eliminar una orden con su reporte y cotizaciones (queda copia en la bitácora)', {
    query: { confirmar: R(S('La placa exacta de la orden (o su id si no tiene placa)')), incluirEntregada: B('Necesario si la orden ya está entregada') },
  }, (req) => {
    const o = buscarOrden(req.params.id);
    const clave = o.placa ? placaNorm(o.placa) : String(o.id);
    if (placaNorm(req.query.confirmar || req.body.confirmar) !== clave) fallo(400, `Para borrar envía confirmar=${o.placa || o.id}`);
    if (o.estado === 'Entregado' && !booleano(req.query.incluirEntregada)) fallo(409, 'La orden está entregada y cuenta en la facturación. Si de verdad quieres borrarla envía incluirEntregada=true.');
    const suyos = (c) => (db().has(c).value() ? todos(c) : []).filter(x => mismoId(x.orderId, o.id));
    const { fotos, ...sinFotos } = o;
    registrar('ORDEN_ELIMINADA', { orden: ordenCorta(o), copia: { orden: sinFotos, cotizaciones: suyos('quotes'), reportes: suyos('reports') } });
    ['quotes', 'reports', 'ai_reports'].forEach(c => { if (db().has(c).value()) db().get(c).remove(x => mismoId(x.orderId, o.id)).value(); });
    db().get('orders').remove(x => x.id === o.id).write();
    podarSolicitudes(o.id, null);
    return { eliminada: ordenCorta(o) };
  });

  // ───────── Fotos de la orden ─────────
  ruta('ver_foto', 'GET', '/ordenes/:id/fotos/:indice', 'Descargar una foto de la orden (imagen)', {}, (req, res) => {
    const o = buscarOrden(req.params.id);
    const f = (o.fotos || [])[Number(req.params.indice)];
    const m = /^data:([^;]+);base64,(.+)$/s.exec((typeof f === 'string' ? f : f?.src) || '');
    if (!m) fallo(404, 'No existe esa foto');
    res.type(m[1]).send(Buffer.from(m[2], 'base64'));
  });

  ruta('agregar_foto', 'POST', '/ordenes/:id/fotos', 'Agregar una foto a la orden (envíala ya reducida, máx. ~1280 px)', {
    body: {
      imagen: R(S('Data URL (data:image/jpeg;base64,...) o base64 puro')), mimeType: S('Si "imagen" es base64 puro (por defecto image/jpeg)'),
      descripcion: S('Texto de la foto'), tipo: S('"escaner", "pernos" o vacío', { enum: ['', 'escaner', 'pernos'] }),
    },
  }, (req) => {
    const o = buscarOrden(req.params.id);
    const { imagen, mimeType, descripcion, tipo } = req.body;
    if (!texto(imagen)) fallo(400, 'Falta "imagen"');
    const src = imagen.startsWith('data:image/') ? imagen : `data:${mimeType || 'image/jpeg'};base64,${imagen}`;
    if (tipo) enLista(tipo, ['escaner', 'pernos'], 'tipo');
    const foto = (descripcion || tipo) ? { src, descripcion: texto(descripcion), ...(tipo ? { tipo } : {}) } : src;
    const fotos = [...(o.fotos || []), foto];
    asignarOrden(o, { fotos });
    registrar('ORDEN_FOTO_AGREGADA', { orden: ordenCorta(o), descripcion: texto(descripcion) });
    return { indice: fotos.length - 1, fotos: fotos.length };
  });

  ruta('eliminar_foto', 'DELETE', '/ordenes/:id/fotos/:indice', 'Borrar una foto de la orden', { query: { confirmar: R(B('true')) } }, (req) => {
    const o = buscarOrden(req.params.id);
    const i = Number(req.params.indice);
    if (!(o.fotos || [])[i]) fallo(404, 'No existe esa foto');
    if (!confirmado(req)) fallo(400, 'Borrar una foto no se puede deshacer: envía confirmar=true');
    const fotos = o.fotos.filter((_, j) => j !== i);
    asignarOrden(o, { fotos });
    registrar('ORDEN_FOTO_ELIMINADA', { orden: ordenCorta(o), indice: i });
    return { fotos: fotos.length };
  });

  // ═════════ Reporte de revisión ═════════
  const CAMPOS_ITEM = {
    category: R(S('Categoría del formulario (Frenos, Suspensión…)')), item: R(S('Nombre del ítem')),
    state: R(S('Estado', { enum: ESTADOS_ITEM })), prioridad: S('Urgencia', { enum: PRIORIDADES }),
    manoObra: N('Mano de obra $'), requiereRepuesto: B('Necesita repuesto'), cantidadRepuesto: N('Cantidad de repuestos'), valorRepuesto: N('Valor unitario del repuesto $'),
    recibeReparacion: B('Se repara'), valorReparacion: N('Valor de la reparación $'),
    desgaste: A('Obligatorio si pastillas/discos están en Malo', { items: { type: 'string', enum: DESGASTE } }),
    area: S('Solo "Diagnostico Profundo en"', { enum: AREAS_DIAGNOSTICO }), cantidad: N('Solo insumos'),
  };
  const limpiarItemReporte = (datos) => {
    const out = {};
    Object.entries(datos).forEach(([k, v]) => {
      if (!CAMPOS_ITEM[k] || v === undefined) return;
      if (['manoObra', 'valorRepuesto', 'valorReparacion'].includes(k)) out[k] = v === '' ? '' : String(numero(v, k));
      else if (['cantidadRepuesto', 'cantidad'].includes(k)) out[k] = numero(v, k, { min: 1 });
      else if (['requiereRepuesto', 'recibeReparacion'].includes(k)) out[k] = booleano(v);
      else if (k === 'state') out[k] = enLista(v, ESTADOS_ITEM, k);
      else if (k === 'prioridad') out[k] = enLista(v, PRIORIDADES, k);
      else if (k === 'desgaste') {
        if (!Array.isArray(v)) fallo(400, '"desgaste" debe ser una lista');
        v.forEach(x => enLista(x, DESGASTE, 'desgaste'));
        out[k] = DESGASTE.filter(x => v.includes(x));
      } else out[k] = texto(v);
    });
    return out;
  };
  const exigirReporte = (id) => reporteDe(id) || fallo(404, 'La orden no tiene reporte de revisión');
  const guardarItemsReporte = (orden, rep, items, accion) => {
    db().get('reports').find(r => r.id === rep.id).assign({ items }).write();
    registrar('REPORTE_EDITADO', { orden: ordenCorta(orden), accion });
  };
  const itemEn = (rep, idx, nombre) => {
    const it = rep.items[Number(idx)];
    if (!it) fallo(404, 'No existe ese ítem en el reporte');
    if (nombre && norm(nombre) !== norm(it.item)) fallo(409, `El ítem ${idx} ahora es "${it.item}". Vuelve a leer la orden.`);
    return it;
  };
  const CAUSA_REQUERIDA = 'Pastillas/discos en "Malo" necesitan "desgaste": bajo_nivel, rayado y/o cristalizado';

  // Revisión completa del técnico: mismas validaciones que el formulario (TechnicianView).
  ruta('enviar_revision', 'POST', '/ordenes/:id/revision', 'Subir la revisión completa del técnico (reemplaza el reporte de la orden)', {
    body: {
      items: R(A('Ítems revisados: {category, item, state, manoObra, requiereRepuesto, cantidadRepuesto, recibeReparacion, desgaste[], area, cantidad, foto}', { items: { type: 'object' } })),
      pernos: R(S('¿Tiene pernos de seguridad?', { enum: ['si', 'no'] })), fotoPernos: S('Data URL de la foto del seguro (obligatoria si pernos="si" y la orden no la tiene)'),
      bornes: R(S('Bornes de la batería', { enum: ['bien', 'mal'] })),
      fotosEscaner: A('Data URLs de las fotos del escáner (al menos una si la orden no tiene)', { items: { type: 'string' } }),
      kilometraje: S('Obligatorio si la orden no lo tiene'), observacion: S('Observación general (queda pendiente de aprobación)'),
      reprobarDespues: B('Avisar que esto se corrige primero y se vuelve a verificar'),
      falloActual: R(S('¿El escáner muestra una falla actual?', { enum: ['si', 'no'] })),
      valorDiagnostico: N('Valor del diagnóstico de falla (si falloActual="si"; por defecto 0)'),
      ordenSistemas: A('Obligatorio si hay 2 o más sistemas con hallazgos: sus nombres (category) del más urgente al que puede esperar', { items: { type: 'string' } }),
    },
  }, (req) => {
    const o = buscarOrden(req.params.id);
    const b = req.body;
    if (o.estado === 'Entregado') fallo(409, 'La orden ya está entregada');
    const esImagen = (v, nombre) => (typeof v === 'string' && v.startsWith('data:image/') ? v : fallo(400, `"${nombre}" debe ser una data URL de imagen`));

    let km = soloDigitos(o.kilometraje);
    if (texto(b.kilometraje)) {
      const n = Number(soloDigitos(b.kilometraje));
      if (!(n > 0 && n <= 3000000)) fallo(400, 'Kilometraje inválido');
      km = String(n);
    }
    if (!Number(km)) fallo(400, 'Falta el kilometraje del vehículo');
    const pernos = enLista(b.pernos, ['si', 'no'], 'pernos');
    const bornes = enLista(b.bornes, ['bien', 'mal'], 'bornes');
    const tieneFoto = (tipo) => (o.fotos || []).some(f => f?.tipo === tipo);
    if (pernos === 'si' && !b.fotoPernos && !tieneFoto('pernos')) fallo(400, 'Falta "fotoPernos": la foto del seguro de los pernos');
    const escaner = Array.isArray(b.fotosEscaner) ? b.fotosEscaner : [];
    if (!escaner.length && !tieneFoto('escaner')) fallo(400, 'Falta al menos una foto del escáner en "fotosEscaner"');
    const fallaActual = enLista(b.falloActual, ['si', 'no'], 'falloActual');
    if (!Array.isArray(b.items) || !b.items.length) fallo(400, '"items" debe traer lo revisado');

    const fotosHallazgos = [];
    const items = b.items.map((crudo, i) => {
      const x = { ...crudo };
      if (!x.state && x.category === 'Insumos') x.state = 'Necesario';
      if (!x.state && x.category === 'Servicios Especializados') x.state = 'Realizar';
      const it = limpiarItemReporte(x);
      if (!it.category || !it.item || !it.state) fallo(400, `El ítem ${i} necesita category, item y state`);
      if (it.state === 'Malo') {
        if (it.requiereRepuesto === undefined) it.requiereRepuesto = true;
        if (faltaCausa(it)) fallo(400, `"${it.item}": ${CAUSA_REQUERIDA}`);
      } else delete it.desgaste;
      if (crudo.foto) fotosHallazgos.push({ src: esImagen(crudo.foto, 'foto'), descripcion: `${it.item} — ${it.category} (${it.state})` });
      return it;
    });
    if (!items.some(i => i.item === 'Bornes de la batería')) {
      items.push({
        category: 'Batería / Eléctrico', item: 'Bornes de la batería', state: bornes === 'mal' ? 'Malo' : 'Bueno',
        ...(bornes === 'mal' ? { requiereRepuesto: false, recibeReparacion: true } : {}),
      });
    }
    if (fallaActual === 'si') {
      const valor = b.valorDiagnostico === undefined || b.valorDiagnostico === '' ? 0 : numero(b.valorDiagnostico, 'valorDiagnostico');
      const yaViene = items.find(i => i.item === ITEM_DIAGNOSTICO);
      if (!yaViene) items.push({ category: 'Servicios Especializados', item: ITEM_DIAGNOSTICO, state: 'Realizar', manoObra: String(valor) });
      else if (valor) yaViene.manoObra = String(valor);
    }
    // El orden sugerido se pide por sistema, del más urgente al que puede esperar.
    const sistemas = sistemasConHallazgos(items);
    let ordenSistemas = sistemas;
    if (sistemas.length > 1) {
      const dados = Array.isArray(b.ordenSistemas) ? b.ordenSistemas.map(texto) : [];
      const elegidos = dados.map(d => sistemas.find(x => norm(x) === norm(d)));
      if (dados.length !== sistemas.length || new Set(elegidos).size !== sistemas.length || elegidos.includes(undefined)) {
        fallo(400, 'Envía "ordenSistemas" con todos los sistemas con hallazgos, del más urgente al que puede esperar', { sistemas });
      }
      ordenSistemas = elegidos;
    }

    const fotosEscaner = escaner.map((src, i) => ({ src: esImagen(src, 'fotosEscaner'), descripcion: `Escáner — códigos de avería${escaner.length > 1 ? ` (${i + 1} de ${escaner.length})` : ''}`, tipo: 'escaner' }));
    const fotoPernos = pernos === 'si' && b.fotoPernos ? [{ src: esImagen(b.fotoPernos, 'fotoPernos'), descripcion: 'Seguro de los pernos de seguridad', tipo: 'pernos' }] : [];
    const anterior = reporteDe(o.id);
    // Los precios que ya había puesto el admin se conservan si la revisión nueva no los trae.
    const conPrecios = items.map(it => {
      const previo = anterior?.items.find(p => norm(p.item) === norm(it.item) && norm(p.category) === norm(it.category));
      const heredados = previo ? Object.fromEntries(['manoObra', 'valorRepuesto', 'valorReparacion', 'cantidadRepuesto'].filter(k => previo[k] !== undefined && it[k] === undefined).map(k => [k, previo[k]])) : {};
      // El valor del diagnóstico que ya puso el admin no se pisa con $0.
      if (it.item === ITEM_DIAGNOSTICO && !Number(it.manoObra) && Number(previo?.manoObra) > 0) return { ...it, ...heredados, manoObra: previo.manoObra };
      return { ...it, ...heredados };
    });
    const obs = texto(b.observacion);
    const conservar = anterior && (!obs || obs === anterior.observacionGeneralOriginal);
    const reporte = {
      orderId: o.id, items: conPrecios, scannerCodes: [], precioDiagnostico: 0,
      reprobarDespues: booleano(b.reprobarDespues), pernosSeguridad: pernos === 'si', falloActual: fallaActual === 'si', fecha: new Date().toISOString(),
      ...(conservar
        ? { observacionGeneral: anterior.observacionGeneral, observacionGeneralOriginal: anterior.observacionGeneralOriginal, observacionAprobada: anterior.observacionAprobada }
        : obs ? { observacionGeneral: obs, observacionGeneralOriginal: obs, observacionAprobada: false } : {}),
    };

    const fotos = (o.fotos || []).filter(f => !(fotosEscaner.length && f?.tipo === 'escaner') && !(fotoPernos.length && f?.tipo === 'pernos'));
    asignarOrden(o, { kilometraje: km, ordenSistemas, fotos: [...fotos, ...fotosEscaner, ...fotoPernos, ...fotosHallazgos] });
    if (anterior) db().get('reports').find(r => r.id === anterior.id).assign(reporte).write();
    else col('reports').insert(reporte).write();
    registrar('REVISION_ENVIADA', { orden: ordenCorta(o), nItems: conPrecios.length, malos: conPrecios.filter(i => i.state === 'Malo').map(i => i.item), ...(anterior ? { reporteAnterior: anterior.items } : {}) });

    const malos = conPrecios.filter(i => i.state === 'Malo');
    const resumen = [`*REVISION TECNICA*`, `*${o.placa}* | ${o.marca} ${o.modelo}`, `${Number(km).toLocaleString('es-CO')} km`, '',
      ...(malos.length ? ['*REQUIERE ATENCION:*', ...malos.map(i => `- ${i.item} (${i.category}) - MALO${desgasteTxt(i) ? ` - ${desgasteTxt(i).toUpperCase()}` : ''}`), ''] : []),
      ...(ordenSistemas.length ? ['*ORDEN SUGERIDO DE REPARACION:*', ...ordenSistemas.map((x, i) => `${i + 1}. ${x}`), ''] : []),
      `*FALLA ACTUAL (ESCANER):* ${fallaActual.toUpperCase()}`,
      `*PERNOS DE SEGURIDAD:* ${pernos.toUpperCase()}`, `*BORNES DE BATERIA:* ${bornes.toUpperCase()}`].join('\n');
    return { resumenParaElTaller: resumen, orden: detalleOrden(o.id) };
  });

  ruta('agregar_item_reporte', 'POST', '/ordenes/:id/reporte/items', 'Agregar un ítem al reporte (crea el reporte si no existe)', { body: CAMPOS_ITEM }, (req) => {
    const o = buscarOrden(req.params.id);
    const item = limpiarItemReporte(req.body);
    if (!item.category || !item.item || !item.state) fallo(400, 'Faltan category, item y state');
    if (faltaCausa(item)) fallo(400, CAUSA_REQUERIDA);
    let rep = reporteDe(o.id);
    if (rep && rep.items.some(x => norm(x.item) === norm(item.item) && norm(x.category) === norm(item.category))) {
      fallo(409, 'Ese ítem ya está en el reporte: usa editar_item_reporte');
    }
    if (!rep) rep = col('reports').insert({ orderId: o.id, items: [], scannerCodes: [], precioDiagnostico: 0, fecha: new Date().toISOString() }).write();
    guardarItemsReporte(o, rep, [...rep.items, item], { agregado: item.item });
    return detalleOrden(o.id);
  });

  ruta('editar_item_reporte', 'PATCH', '/ordenes/:id/reporte/items/:idx', 'Editar estado, precios o causa de desgaste de un ítem', {
    body: { ...Object.fromEntries(Object.entries(CAMPOS_ITEM).map(([k, f]) => [k, { ...f, required: false }])), itemActual: S('Nombre actual del ítem, como verificación') },
  }, (req) => {
    const o = buscarOrden(req.params.id);
    const rep = exigirReporte(o.id);
    const actual = itemEn(rep, req.params.idx, req.body.itemActual);
    const cambios = limpiarItemReporte(req.body);
    const nuevo = { ...actual, ...cambios };
    if (('state' in cambios || 'desgaste' in cambios) && faltaCausa(nuevo)) fallo(400, CAUSA_REQUERIDA);
    if (nuevo.state !== 'Malo') delete nuevo.desgaste;
    guardarItemsReporte(o, rep, rep.items.map((x, i) => i === Number(req.params.idx) ? nuevo : x), { editado: actual.item, cambios });
    return detalleOrden(o.id);
  });

  ruta('eliminar_item_reporte', 'DELETE', '/ordenes/:id/reporte/items/:idx', 'Quitar un ítem del reporte', { query: { itemActual: S('Nombre del ítem, como verificación') } }, (req) => {
    const o = buscarOrden(req.params.id);
    const rep = exigirReporte(o.id);
    const it = itemEn(rep, req.params.idx, req.query.itemActual);
    guardarItemsReporte(o, rep, rep.items.filter((_, i) => i !== Number(req.params.idx)), { eliminado: it });
    return detalleOrden(o.id);
  });

  ruta('observacion_reporte', 'PUT', '/ordenes/:id/reporte/observacion', 'Editar y aprobar (o esconder) la observación que ve el cliente', {
    body: { texto: S('Texto; si se omite se conserva el actual'), aprobada: R(B('true = la ve el cliente')) },
  }, (req) => {
    const o = buscarOrden(req.params.id);
    const rep = exigirReporte(o.id);
    const t = req.body.texto !== undefined ? texto(req.body.texto) : texto(rep.observacionGeneral);
    const cambios = { observacionGeneral: t, observacionAprobada: booleano(req.body.aprobada) && !!t };
    db().get('reports').find(r => r.id === rep.id).assign(cambios).write();
    registrar('REPORTE_EDITADO', { orden: ordenCorta(o), accion: { observacion: cambios } });
    return detalleOrden(o.id);
  });

  // Precios sugeridos para repuestos sin valor (misma lógica que "Estimados" del detalle):
  // mismo vehículo → mismo modelo → misma marca → otras marcas. Mediana redondeada a miles.
  const estimados = (o) => {
    const rep = exigirReporte(o.id);
    const n = (t) => String(t || '').toLowerCase().trim().normalize('NFD').replace(/[̀-ͯ]/g, '');
    const placa = n(o.placa), marca = n(o.marca), modelo = n(o.modelo);
    const ABREV = { del: 'delantera', delan: 'delantera', tras: 'trasera', izq: 'izquierda', der: 'derecha' };
    const VACIAS = new Set(['de', 'la', 'el', 'los', 'las', 'y', 'e', 'en', 'para', 'con', 'un', 'una', 'repuesto', 'repuestos']);
    const raiz = (w) => w.replace(/[aeiouxs]+$/, '');
    const palabras = (t) => n(t).replace(/[^a-z0-9]+/g, ' ').split(' ')
      .filter(w => w && !VACIAS.has(w)).map(w => raiz(ABREV[w] || w)).filter(w => w.length >= 3 || /\d/.test(w));
    const misma = (a, b) => a === b || (Math.min(a.length, b.length) >= 5 && (a.startsWith(b) || b.startsWith(a)));
    const porId = new Map(todos('orders').map(x => [String(x.id), x]));
    const hist = [];
    todos('quotes').forEach(q => {
      const origen = porId.get(String(q.orderId));
      if (!origen || mismoId(origen.id, o.id) || q.slot === 2) return;
      (q.items || []).forEach(qi => {
        const precio = parseFloat(qi.precio) || 0;
        const d = n(qi.descripcion);
        if (precio > 0 && d && !/mano de obra|^reparacion|^insumo|diagnostico/.test(d)) hist.push({ o: origen, palabras: palabras(qi.descripcion), precio, fecha: q.fecha || origen.fecha });
      });
    });
    const mediana = (arr) => { const a = [...arr].sort((x, y) => x - y); const m = Math.floor(a.length / 2); return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
    return rep.items.map((it, idx) => ({ it, idx }))
      .filter(({ it }) => it.requiereRepuesto && it.state !== 'Necesario' && it.state !== 'Realizar' && !(parseFloat(it.valorRepuesto) > 0))
      .map(({ it, idx }) => {
        const buscadas = palabras(it.item);
        const c = hist.filter(h => buscadas.length && buscadas.every(b => h.palabras.some(t => misma(b, t))));
        const niveles = [
          ['Mismo vehículo', 1, placa ? c.filter(h => n(h.o.placa) === placa) : []],
          ['Mismo modelo', 2, marca ? c.filter(h => n(h.o.marca) === marca && n(h.o.modelo) === modelo) : []],
          ['Misma marca', 3, marca ? c.filter(h => n(h.o.marca) === marca) : []],
          ['Otras marcas', 4, c],
        ];
        const encontrado = niveles.find(([, , d]) => d.length > 0);
        if (!encontrado) return { idx, item: it.item, sinDatos: true };
        const [origen, nivel, datos] = encontrado;
        const precios = datos.map(d => d.precio);
        return {
          idx, item: it.item, origen, nivel, muestras: datos.length,
          sugerido: Math.round(mediana(precios) / 1000) * 1000, min: Math.min(...precios), max: Math.max(...precios),
          ultima: ymd(datos.map(d => d.fecha).filter(Boolean).sort().pop()),
        };
      });
  };
  ruta('estimar_repuestos', 'GET', '/ordenes/:id/reporte/estimados', 'Precios sugeridos desde el historial para repuestos sin valor', {}, (req) => ({ estimados: estimados(buscarOrden(req.params.id)) }));
  ruta('aplicar_estimados', 'POST', '/ordenes/:id/reporte/estimados/aplicar', 'Aplicar precios sugeridos al reporte', {
    body: { indices: A('idx a aplicar (opcional)', { items: { type: 'integer' } }), nivelMaximo: N('Si no envías indices: aplica hasta este nivel (1 vehículo, 2 modelo, 3 marca, 4 cualquiera). Por defecto 2') },
  }, (req) => {
    const o = buscarOrden(req.params.id);
    const maximo = req.body.nivelMaximo ? numero(req.body.nivelMaximo, 'nivelMaximo', { min: 1 }) : 2;
    const indices = Array.isArray(req.body.indices) ? req.body.indices.map(Number) : null;
    const aplicar = estimados(o).filter(e => !e.sinDatos && (indices ? indices.includes(e.idx) : e.nivel <= maximo));
    if (aplicar.length) {
      const rep = exigirReporte(o.id);
      const items = rep.items.map((it, i) => { const e = aplicar.find(x => x.idx === i); return e ? { ...it, valorRepuesto: String(e.sugerido) } : it; });
      guardarItemsReporte(o, rep, items, { estimados: aplicar.map(a => ({ item: a.item, valor: a.sugerido })) });
    }
    return { aplicados: aplicar, orden: detalleOrden(o.id) };
  });

  // ═════════ Cotizaciones ═════════
  const slotDe = (v) => ({ real: 1, borrador: 2, 1: 1, 2: 2 })[v] || fallo(400, 'La cotización es "real" (1) o "borrador" (2)');
  const cotizacionSlot = (ordenId, slot) => (slot === 1 ? cotizacionReal(ordenId) : borradorDe(ordenId));
  const limpiarLinea = (l, base = {}) => {
    const x = { ...base };
    if (l.descripcion !== undefined) x.descripcion = texto(l.descripcion);
    if (l.cantidad !== undefined) x.cantidad = numero(l.cantidad, 'cantidad', { min: 0.01 });
    if (l.precio !== undefined) x.precio = numero(l.precio, 'precio');
    if (l.aplicaIva !== undefined) x.aplicaIva = booleano(l.aplicaIva);
    if (l.prioridad !== undefined) x.prioridad = enLista(l.prioridad, PRIORIDADES, 'prioridad');
    if (l.categoria !== undefined) x.categoria = texto(l.categoria);
    if (l.aprobadoFlota !== undefined) x.aprobadoFlota = l.aprobadoFlota === null ? null : booleano(l.aprobadoFlota);
    if (!x.descripcion) fallo(400, 'Cada línea necesita "descripcion"');
    return { cantidad: 1, precio: 0, aplicaIva: false, prioridad: 'urgente', ...x };
  };
  const guardarCotizacion = (orden, slot, items) => {
    const q = cotizacionSlot(orden.id, slot);
    const antes = q?.items || [];
    const tipo = slot === 2 ? 'borrador' : 'real';
    const datos = { orderId: orden.id, items, slot, fecha: new Date().toISOString() };
    let guardada;
    if (q) { db().get('quotes').find(x => x.id === q.id).assign(datos).write(); guardada = q; }
    else guardada = col('quotes').insert({ ...datos, autorizada: false }).write();
    registrar(q ? 'COTIZACION_EDITADA' : 'COTIZACION_CREADA', {
      ordenId: orden.id, cotizacionId: guardada.id, tipo, total: totales(items).total, totalAntes: totales(antes).total,
      items: items.map(i => ({ d: i.descripcion, c: i.cantidad, p: i.precio, iva: i.aplicaIva ? 1 : undefined })),
    });
    // Igual que en la app: si se quitan ítems de la real, se limpian las solicitudes del asesor ligadas.
    if (slot === 1 && items.length < antes.length) {
      const vivos = new Set(items.map(i => norm(i.descripcion)));
      podarSolicitudes(orden.id, new Set(antes.map(i => norm(i.descripcion)).filter(d => !vivos.has(d))));
    }
  };
  const LINEA = {
    descripcion: R(S('Descripción')), cantidad: N('Por defecto 1'), precio: N('Valor unitario sin IVA'), aplicaIva: B('Sumar IVA 19%'),
    prioridad: S('Urgencia', { enum: PRIORIDADES }), categoria: S('Para agrupar el documento'), aprobadoFlota: B('Aprobación de la flota: true, false o null'),
  };
  const lineaEn = (orden, slot, idx, descripcionActual) => {
    const items = cotizacionSlot(orden.id, slot)?.items || [];
    const it = items[Number(idx)];
    if (!it) fallo(404, 'No existe esa línea en la cotización');
    if (descripcionActual && norm(descripcionActual) !== norm(it.descripcion)) fallo(409, `La línea ${idx} ahora es "${it.descripcion}". Vuelve a leer la orden.`);
    return items;
  };

  ruta('reemplazar_cotizacion', 'PUT', '/ordenes/:id/cotizacion/:slot', 'Guardar la lista completa de una cotización (slot: real o borrador)', {
    body: { items: R(A('Líneas', { items: { type: 'object', properties: Object.fromEntries(Object.entries(LINEA).map(([k, { required, ...f }]) => [k, f])) } })), confirmar: B('Necesario para dejarla vacía') },
  }, (req) => {
    const o = buscarOrden(req.params.id);
    const slot = slotDe(req.params.slot);
    if (!Array.isArray(req.body.items)) fallo(400, '"items" debe ser una lista');
    if (!req.body.items.length && !confirmado(req)) fallo(400, 'Para vaciar la cotización envía confirmar=true');
    guardarCotizacion(o, slot, req.body.items.map(l => limpiarLinea(l)));
    return detalleOrden(o.id);
  });

  ruta('agregar_linea', 'POST', '/ordenes/:id/cotizacion/:slot/items', 'Añadir una línea a la cotización', { body: LINEA }, (req) => {
    const o = buscarOrden(req.params.id);
    const slot = slotDe(req.params.slot);
    guardarCotizacion(o, slot, [...(cotizacionSlot(o.id, slot)?.items || []), limpiarLinea(req.body)]);
    return detalleOrden(o.id);
  });

  ruta('editar_linea', 'PATCH', '/ordenes/:id/cotizacion/:slot/items/:idx', 'Cambiar precio, cantidad, IVA, prioridad o aprobación de una línea', {
    body: { ...Object.fromEntries(Object.entries(LINEA).map(([k, f]) => [k, { ...f, required: false }])), descripcionActual: S('Descripción actual, como verificación') },
  }, (req) => {
    const o = buscarOrden(req.params.id);
    const slot = slotDe(req.params.slot);
    const items = lineaEn(o, slot, req.params.idx, req.body.descripcionActual);
    guardarCotizacion(o, slot, items.map((x, i) => i === Number(req.params.idx) ? limpiarLinea(req.body, x) : x));
    return detalleOrden(o.id);
  });

  ruta('eliminar_linea', 'DELETE', '/ordenes/:id/cotizacion/:slot/items/:idx', 'Quitar una línea de la cotización', { query: { descripcionActual: S('Como verificación') } }, (req) => {
    const o = buscarOrden(req.params.id);
    const slot = slotDe(req.params.slot);
    const items = lineaEn(o, slot, req.params.idx, req.query.descripcionActual);
    guardarCotizacion(o, slot, items.filter((_, i) => i !== Number(req.params.idx)));
    return detalleOrden(o.id);
  });

  ruta('mover_linea', 'POST', '/ordenes/:id/cotizacion/:slot/items/:idx/mover', 'Pasar una línea entre la cotización real y el borrador', { body: { descripcionActual: S('Como verificación') } }, (req) => {
    const o = buscarOrden(req.params.id);
    const slot = slotDe(req.params.slot);
    const otro = slot === 1 ? 2 : 1;
    const items = lineaEn(o, slot, req.params.idx, req.body.descripcionActual);
    const linea = items[Number(req.params.idx)];
    guardarCotizacion(o, otro, [...(cotizacionSlot(o.id, otro)?.items || []), linea]);
    guardarCotizacion(o, slot, items.filter((_, i) => i !== Number(req.params.idx)));
    return detalleOrden(o.id);
  });

  ruta('cotizacion_desde_reporte', 'POST', '/ordenes/:id/cotizacion/desde-reporte', 'Pasar los valores del reporte a la cotización (como el botón de la app)', {
    body: { cotizacion: S('"real" (por defecto) o "borrador"', { enum: ['real', 'borrador'] }), reemplazar: B('true = borrar las líneas actuales; false = solo agrega las que falten') },
  }, (req) => {
    const o = buscarOrden(req.params.id);
    const slot = slotDe(req.body.cotizacion || 'real');
    const rep = exigirReporte(o.id);
    const nuevas = [];
    rep.items.forEach(it => {
      const comun = { aplicaIva: false, prioridad: it.prioridad || 'urgente', categoria: it.category || 'Otros' };
      const causa = desgasteTxt(it) ? ` (${desgasteTxt(it)})` : '';
      if (it.category === 'Insumos' && (it.state === 'Necesario' || !it.state)) {
        nuevas.push({ descripcion: `Insumo: ${it.item}`, cantidad: parseInt(it.cantidad, 10) || 1, precio: 0, ...comun });
      } else if (it.category === 'Servicios Especializados' && (it.state === 'Realizar' || !it.state)) {
        const d = it.item === 'Diagnostico Profundo en' ? `Diagnóstico Profundo (${it.area || 'General'})` : it.item;
        nuevas.push({ descripcion: d, cantidad: 1, precio: parseFloat(it.manoObra) || 0, ...comun });
      } else {
        if (it.state && it.state !== 'Bueno') nuevas.push({ descripcion: `Mano de obra: ${it.item}${causa}`, cantidad: 1, precio: parseFloat(it.manoObra) || 0, ...comun });
        if (it.recibeReparacion) nuevas.push({ descripcion: `Reparación: ${it.item}${causa}`, cantidad: 1, precio: parseFloat(it.valorReparacion) || 0, ...comun });
        if (it.requiereRepuesto) nuevas.push({ descripcion: `Repuesto: ${it.item}${causa}`, cantidad: parseInt(it.cantidadRepuesto, 10) || 1, precio: parseFloat(it.valorRepuesto) || 0, ...comun });
      }
    });
    if (!nuevas.length) fallo(409, 'El reporte no tiene nada para cotizar');
    const actuales = booleano(req.body.reemplazar) ? [] : (cotizacionSlot(o.id, slot)?.items || []).filter(q => texto(q.descripcion) || q.precio > 0);
    const yaEstan = new Set(actuales.map(q => norm(q.descripcion)));
    const agregadas = nuevas.filter(x => !yaEstan.has(norm(x.descripcion)));
    if (agregadas.length) guardarCotizacion(o, slot, [...actuales, ...agregadas]);
    return { agregadas: agregadas.length, omitidasPorRepetidas: nuevas.length - agregadas.length, orden: detalleOrden(o.id) };
  });

  ruta('orden_reparacion', 'PUT', '/ordenes/:id/orden-reparacion', 'Definir el orden sugerido de reparación por sistema y si el cliente lo ve', {
    body: {
      sistemas: A('Categorías del más urgente al que puede esperar (si se omite se conserva)', { items: { type: 'string' } }),
      mostrar: B('true = el cliente lo ve en su cotización (por defecto)'),
    },
  }, (req) => {
    const o = buscarOrden(req.params.id);
    const cambios = {};
    if (req.body.sistemas !== undefined) {
      if (!Array.isArray(req.body.sistemas)) fallo(400, '"sistemas" debe ser una lista');
      cambios.ordenSistemas = [...new Set(req.body.sistemas.map(texto).filter(Boolean))];
    }
    if (req.body.mostrar !== undefined) cambios.mostrarOrdenSugerido = booleano(req.body.mostrar);
    if (!Object.keys(cambios).length) fallo(400, 'Envía "sistemas" o "mostrar"');
    asignarOrden(o, cambios);
    registrar('ORDEN_REPARACION_EDITADA', { orden: ordenCorta(o), cambios });
    return detalleOrden(o.id);
  });

  ruta('posicion_linea', 'POST', '/ordenes/:id/cotizacion/:slot/items/:idx/posicion', 'Cambiar de puesto una línea de la cotización', {
    body: { posicion: R(N('Puesto nuevo, contando desde 0')), descripcionActual: S('Como verificación') },
  }, (req) => {
    const o = buscarOrden(req.params.id);
    const slot = slotDe(req.params.slot);
    const items = lineaEn(o, slot, req.params.idx, req.body.descripcionActual);
    const destino = Math.min(items.length - 1, Math.floor(numero(req.body.posicion, 'posicion')));
    const nuevos = [...items];
    const [linea] = nuevos.splice(Number(req.params.idx), 1);
    nuevos.splice(destino, 0, linea);
    guardarCotizacion(o, slot, nuevos);
    return detalleOrden(o.id);
  });

  const ajuste = (id) => todos('settings').find(s => s.id === id);
  ruta('ver_notas_cotizacion', 'GET', '/notas-cotizacion', 'Bloc de notas compartido de la pestaña Cotización', {}, () => ({ texto: ajuste('cotizacion_notas')?.texto || '' }));
  ruta('guardar_notas_cotizacion', 'PUT', '/notas-cotizacion', 'Reemplazar el bloc de notas compartido', { body: { texto: R(S('Texto completo')) } }, (req) => {
    const t = String(req.body.texto ?? '');
    if (ajuste('cotizacion_notas')) db().get('settings').find({ id: 'cotizacion_notas' }).assign({ texto: t }).write();
    else col('settings').push({ id: 'cotizacion_notas', texto: t }).write();
    registrar('NOTAS_EDITADAS', {});
    return { texto: t };
  });

  // ───────── Documentos: cotización, cuenta de cobro y reporte (PDF o texto) ─────────
  const miles = (n) => Math.round(Number(n) || 0).toLocaleString('es-CO');
  const PRIO_TXT = { urgente: 'Urgente', plazo_medio: 'Plazo Medio', plazo_largo: 'Plazo Largo' };
  const generarPdf = (datos) => new Promise((resolve, reject) => {
    const py = spawn(process.env.PYTHON_BIN || 'python3', [path.join(__dirname, 'documento_pdf.py')]);
    const salida = [], errores = [];
    const limite = setTimeout(() => py.kill(), 30000);
    py.on('error', (e) => { clearTimeout(limite); reject(new Error(`No se pudo ejecutar Python: ${e.message}`)); });
    py.stdout.on('data', d => salida.push(d));
    py.stderr.on('data', d => errores.push(d));
    py.on('close', (code) => {
      clearTimeout(limite);
      if (code === 0) resolve(Buffer.concat(salida));
      else reject(new Error(`Falló el PDF: ${Buffer.concat(errores).toString().slice(-300)}`));
    });
    py.stdin.on('error', () => {});
    py.stdin.end(JSON.stringify(datos));
  });

  ruta('documento', 'GET', '/ordenes/:id/documento', 'Cotización, cuenta de cobro o reporte para enviar al cliente', {
    query: {
      tipo: S('Por defecto: cuenta_cobro si está Entregado o en Ingresos Rápidos, si no cotizacion', { enum: ['cotizacion', 'cuenta_cobro', 'reporte'] }),
      formato: S('pdf (por defecto) o texto (para WhatsApp)', { enum: ['pdf', 'texto'] }),
      agrupar: S('Solo cotización. Por defecto: sistema (orden de reparación) si está definido y visible', { enum: ['sistema', 'prioridad', 'categoria', 'ninguno'] }),
      soloMalos: B('Solo reporte: incluir únicamente lo que está en Malo'), fotos: B('Solo reporte: incluir fotos (por defecto true)'),
    },
  }, async (req, res) => {
    const o = buscarOrden(req.params.id);
    const tipo = enLista(req.query.tipo || (['Entregado', 'Ingresos Rápidos'].includes(o.estado) ? 'cuenta_cobro' : 'cotizacion'), ['cotizacion', 'cuenta_cobro', 'reporte'], 'tipo');
    const formato = enLista(req.query.formato || 'pdf', ['pdf', 'texto'], 'formato');
    const rep = reporteDe(o.id);
    const observacion = rep?.observacionAprobada ? texto(rep.observacionGeneral) : '';
    const { fotos, ...orden } = o;
    const datos = { tipo, orden, observacion };
    let mensaje;

    if (tipo === 'reporte') {
      exigirReporte(o.id);
      const items = rep.items.filter(it => it.state || ['Insumos', 'Servicios Especializados'].includes(it.category))
        .map(it => ({ ...it, state: it.state || (it.category === 'Insumos' ? 'Necesario' : 'Realizar') }))
        .filter(it => !booleano(req.query.soloMalos) || it.state === 'Malo')
        .map(it => ({ item: it.item, category: it.category, state: it.state, desgaste: desgasteTxt(it), repuesto: !!it.requiereRepuesto, reparacion: !!it.recibeReparacion }));
      datos.reporte = { fecha: ymd(rep.fecha), items, codigos: (rep.scannerCodes || []).filter(c => c.code) };
      datos.fotos = req.query.fotos === 'false' ? [] : (fotos || []).map(f => ({ src: typeof f === 'string' ? f : f?.src, descripcion: f?.descripcion || '', tipo: f?.tipo || '' }));
      mensaje = [`*Reporte de inspección ${o.placa}*`, ...items.filter(i => i.state !== 'Bueno').map(i => `- ${i.item}: ${i.state}${i.desgaste ? ` (${i.desgaste})` : ''}`),
        ...(observacion ? ['', observacion] : []), '', `Más detalles: ${APP_URL}/cliente`].join('\n');
    } else {
      const cot = cotizacionReal(o.id);
      if (!(cot?.items || []).length) fallo(409, 'La orden no tiene cotización');
      const lineas = lineasDocumento(o, cot.items);
      const conOrden = o.mostrarOrdenSugerido !== false && lineas.some(l => (o.ordenSistemas || []).includes(String(l.categoria || '').trim()));
      // Las revisiones antiguas tenían urgencia ítem por ítem.
      const porDefecto = conOrden ? 'sistema' : (rep?.items || []).some(i => i.prioridad) && !(o.ordenSistemas || []).length ? 'prioridad' : 'ninguno';
      const agrupar = tipo === 'cuenta_cobro' ? 'ninguno' : enLista(req.query.agrupar || porDefecto, ['sistema', 'prioridad', 'categoria', 'ninguno'], 'agrupar');
      const armarGrupo = (nombre, suyas) => ({ nombre, items: suyas.map(it => ({ descripcion: it.descripcion, cantidad: it.cantidad, precio: it.precio, aplicaIva: !!it.aplicaIva })), total: totales(suyas).total });
      if (agrupar === 'sistema') {
        datos.grupos = agruparPorSistema(lineas, o.ordenSistemas).map(g => armarGrupo(`${g.posicion ? `${g.posicion}. ` : ''}${g.sistema}`, g.items));
        datos.notaOrden = TEXTO_ORDEN;
      } else {
        const grupoDe = (it) => agrupar === 'prioridad' ? PRIO_TXT[it.prioridad || 'urgente'] : agrupar === 'categoria' ? (it.categoria || 'Sin categoría') : '';
        const nombres = agrupar === 'prioridad' ? PRIORIDADES.map(p => PRIO_TXT[p]) : [...new Set(lineas.map(grupoDe))];
        datos.grupos = nombres.map(nombre => armarGrupo(nombre, lineas.filter(it => grupoDe(it) === nombre))).filter(g => g.items.length);
      }
      datos.totales = totales(lineas);
      datos.reprobar = tipo === 'cotizacion' && !!rep?.reprobarDespues;
      const titulo = tipo === 'cuenta_cobro' ? 'Cuenta de cobro' : 'Cotización';
      mensaje = [`*${titulo} ${o.placa}* - ${o.marca} ${o.modelo}`,
        ...(datos.notaOrden ? ['', `_${datos.notaOrden}_`] : []),
        ...datos.grupos.flatMap(g => [...(g.nombre ? ['', `*${g.nombre}*`] : ['']), ...g.items.map(i => `- ${i.descripcion} x${i.cantidad}: $${miles(i.precio * i.cantidad * (i.aplicaIva ? 1.19 : 1))}`)]),
        '', ...(datos.totales.iva ? [`Subtotal: $${miles(datos.totales.subtotal)}`, `IVA: $${miles(datos.totales.iva)}`] : []), `*TOTAL: $${miles(datos.totales.total)}*`,
        ...(observacion ? ['', observacion] : [])].join('\n');
    }

    if (formato === 'texto') return { tipo, texto: mensaje };
    const pdf = await generarPdf(datos);
    res.setHeader('Content-Disposition', `attachment; filename="${tipo}_${placaNorm(o.placa) || o.id}.pdf"`);
    res.type('application/pdf').send(pdf);
  });

  // ═════════ Historial de precios ═════════
  ruta('buscar_precios', 'GET', '/precios', 'Cuánto se ha cobrado antes por un repuesto o servicio', {
    query: { marca: S('Marca'), modelo: S('Modelo'), anio: S('Año'), repuesto: S('Texto del repuesto o servicio'), limite: N('Por defecto 30') },
  }, (req) => {
    const { marca, modelo, anio, repuesto } = req.query;
    if (![marca, modelo, anio, repuesto].some(v => texto(v))) fallo(400, 'Envía al menos uno: marca, modelo, anio o repuesto');
    const incluye = (valor, filtro) => !texto(filtro) || norm(valor).includes(norm(filtro));
    const porId = new Map(todos('orders').map(o => [String(o.id), o]));
    const res = [];
    todos('quotes').forEach(q => {
      const o = porId.get(String(q.orderId));
      if (!o || q.slot === 2 || !incluye(o.marca, marca) || !incluye(o.modelo, modelo) || !incluye(o.anio, anio)) return;
      (q.items || []).forEach(it => {
        const precio = parseFloat(it.precio) || 0;
        if (!it.descripcion || precio <= 0 || !incluye(it.descripcion, repuesto)) return;
        res.push({ descripcion: it.descripcion, precio, cantidad: Number(it.cantidad) || 1, aplicaIva: !!it.aplicaIva, placa: o.placa, vehiculo: `${o.marca} ${o.modelo} ${o.anio || ''}`.trim(), fecha: ymd(o.fecha) });
      });
    });
    res.sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)));
    const limite = Math.min(Math.max(parseInt(req.query.limite, 10) || 30, 1), 200);
    return { cantidad: res.length, promedio: res.length ? Math.round(res.reduce((s, r) => s + r.precio, 0) / res.length) : 0, resultados: res.slice(0, limite) };
  });

  // ═════════ Gastos ═════════
  const GASTO = {
    concepto: R(S('Qué se compró')), monto: R(N('Total pagado (IVA incluido)')), fecha: S('YYYY-MM-DD, por defecto hoy'),
    categoria: S('Categoría', { enum: CATEGORIAS_GASTO }), metodoPago: S('Método de pago', { enum: METODOS_PAGO }),
    vendedor: S('Proveedor'), facturaIva: B('¿La factura discrimina IVA?'), ivaValor: N('Valor del IVA en pesos'),
    ordenId: S('Orden relacionada (antepone [PLACA] al concepto)'), verificado: B('Gasto revisado'),
  };
  const limpiarGasto = (b) => {
    const x = {};
    if (b.concepto !== undefined) x.concepto = texto(b.concepto) || fallo(400, '"concepto" no puede estar vacío');
    if (b.monto !== undefined) x.monto = Math.round(numero(b.monto, 'monto', { min: 1 }));
    if (b.fecha !== undefined) x.fecha = fechaValida(b.fecha, 'fecha');
    if (b.categoria !== undefined) x.categoria = enLista(b.categoria, CATEGORIAS_GASTO, 'categoria');
    if (b.metodoPago !== undefined) x.metodoPago = enLista(b.metodoPago, METODOS_PAGO, 'metodoPago');
    if (b.vendedor !== undefined) x.vendedor = texto(b.vendedor);
    if (b.facturaIva !== undefined) x.facturaIva = booleano(b.facturaIva) ? 'Sí' : 'No';
    if (b.ivaValor !== undefined) x.ivaValor = Math.round(numero(b.ivaValor || 0, 'ivaValor'));
    if (b.verificado !== undefined) x.verificado = booleano(b.verificado);
    return x;
  };
  // Si la factura tiene IVA pero no hay valor, se estima: el monto ya lo incluye (monto × 19/119).
  const ivaDeGasto = (g) => g.facturaIva !== 'Sí' ? { valor: 0, estimado: false }
    : Number(g.ivaValor) > 0 ? { valor: Number(g.ivaValor), estimado: false }
      : { valor: Math.round((Number(g.monto) || 0) * 19 / 119), estimado: true };
  const vistaGasto = (g) => ({ ...g, iva: ivaDeGasto(g) });
  const buscarGasto = (id) => todos('expenses').find(g => mismoId(g.id, id)) || fallo(404, `No existe el gasto ${id}`);

  ruta('listar_gastos', 'GET', '/gastos', 'Listar y sumar gastos', {
    query: { periodo: S('Por defecto mes', { enum: PERIODOS }), desde: S('YYYY-MM-DD'), hasta: S('YYYY-MM-DD'), categoria: S('Categoría', { enum: CATEGORIAS_GASTO }), metodoPago: S('Método', { enum: METODOS_PAGO }), q: S('Texto en el concepto o vendedor'), verificado: B('true / false'), placa: S('Placa relacionada'), limite: N('Por defecto 100') },
  }, (req) => {
    const q = req.query;
    const r = rango(q);
    const lista = todos('expenses').filter(g =>
      enRango(g.fecha, r)
      && (!q.categoria || g.categoria === q.categoria)
      && (!q.metodoPago || g.metodoPago === q.metodoPago)
      && (!q.q || norm(`${g.concepto} ${g.vendedor || ''}`).includes(norm(q.q)))
      && (q.verificado === undefined || !!g.verificado === booleano(q.verificado))
      && (!q.placa || placaNorm(g.placa || g.concepto).includes(placaNorm(q.placa)))
    ).sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)));
    const limite = Math.min(Math.max(parseInt(q.limite, 10) || 100, 1), 1000);
    return {
      rango: { desde: r.desde, hasta: r.hasta }, cantidad: lista.length, verificados: lista.filter(g => g.verificado).length,
      total: lista.reduce((s, g) => s + (Number(g.monto) || 0), 0),
      ivaCompras: lista.reduce((s, g) => s + ivaDeGasto(g).valor, 0),
      gastos: lista.slice(0, limite).map(vistaGasto),
    };
  });

  ruta('crear_gasto', 'POST', '/gastos', 'Registrar un gasto', { body: { ...GASTO, forzar: B('Registrar aunque exista uno igual (misma fecha, monto y concepto)') } }, (req) => {
    const b = req.body;
    if (!texto(b.concepto) || b.monto === undefined) fallo(400, 'Faltan concepto y monto');
    const x = limpiarGasto(b);
    const orden = b.ordenId ? buscarOrden(b.ordenId) : null;
    const gasto = {
      fecha: hoy(), categoria: 'Repuestos', metodoPago: 'Efectivo', vendedor: '', facturaIva: 'No', ivaValor: 0, ...x,
      concepto: orden ? `[${orden.placa}] ${x.concepto}` : x.concepto,
      ordenId: orden ? orden.id : null, placa: orden ? orden.placa : '',
    };
    if (gasto.ivaValor > 0 && b.facturaIva === undefined) gasto.facturaIva = 'Sí';
    if (gasto.facturaIva !== 'Sí') gasto.ivaValor = 0;
    const igual = todos('expenses').find(g => g.fecha === gasto.fecha && Number(g.monto) === gasto.monto && norm(g.concepto) === norm(gasto.concepto));
    if (igual && !booleano(b.forzar)) fallo(409, 'Ya hay un gasto igual. Si de verdad son dos, repite con forzar=true.', { existente: igual });
    const nuevo = col('expenses').insert(gasto).write();
    registrar('GASTO_CREADO', { gasto: nuevo });
    return vistaGasto(nuevo);
  });

  ruta('editar_gasto', 'PATCH', '/gastos/:id', 'Corregir un gasto o marcarlo verificado', {
    body: Object.fromEntries(Object.entries(GASTO).filter(([k]) => k !== 'ordenId').map(([k, f]) => [k, { ...f, required: false }])),
  }, (req) => {
    const antes = { ...buscarGasto(req.params.id) };
    const x = limpiarGasto(req.body);
    if ((x.facturaIva || antes.facturaIva) !== 'Sí' && (x.facturaIva !== undefined || x.ivaValor !== undefined)) x.ivaValor = 0;
    db().get('expenses').find(g => mismoId(g.id, antes.id)).assign(x).write();
    registrar('GASTO_EDITADO', { id: antes.id, antes, cambios: x });
    return vistaGasto(buscarGasto(antes.id));
  });

  ruta('eliminar_gasto', 'DELETE', '/gastos/:id', 'Borrar un gasto (queda copia en la bitácora)', { query: { confirmar: R(B('true')) } }, (req) => {
    const g = buscarGasto(req.params.id);
    if (!confirmado(req)) fallo(400, 'Envía confirmar=true para borrar');
    registrar('GASTO_ELIMINADO', { copia: g });
    db().get('expenses').remove(x => x.id === g.id).write();
    return { eliminado: g };
  });

  // ═════════ Finanzas e IVA ═════════
  ruta('finanzas', 'GET', '/finanzas', 'Ingresos, gastos, ganancia, saldos, categorías, mejores clientes y servicios', {
    query: { periodo: S('Por defecto mes', { enum: PERIODOS }), desde: S('YYYY-MM-DD'), hasta: S('YYYY-MM-DD'), tendencia: S('Serie agrupada por', { enum: ['dia', 'semana', 'mes'] }) },
  }, (req) => {
    const r = rango(req.query);
    const ix = indice();
    const p = cifras(ix, r);
    const prev = r.anterior ? cifras(ix, r.anterior) : null;
    const agrupar = (lista, clave, valor) => {
      const m = new Map();
      lista.forEach(x => {
        const nombre = texto(clave(x)) || '—', k = norm(nombre);
        const v = m.get(k) || { nombre, total: 0, veces: 0 };
        const suma = valor(x);
        v.total += suma.total; v.veces += suma.veces;
        m.set(k, v);
      });
      return [...m.values()].map(v => ({ ...v, total: Math.round(v.total) }));
    };
    const lineas = p.entregadas.flatMap(o => ix.cotizacion(o)?.items || []).filter(i => texto(i.descripcion));
    const bloque = (c) => ({
      ingresos: c.ingresos, gastos: c.egresos, ganancia: c.ganancia, vehiculos: c.entregadas.length,
      ticketPromedio: c.entregadas.length ? Math.round(c.ingresos / c.entregadas.length) : 0,
      margenPct: c.ingresos > 0 ? Math.round((c.ganancia / c.ingresos) * 1000) / 10 : null,
    });
    let tendencia;
    if (req.query.tendencia) {
      const t = enLista(req.query.tendencia, ['dia', 'semana', 'mes'], 'tendencia');
      const cubeta = (f) => { const d = ymd(f); if (t === 'mes') return d.slice(0, 7); if (t === 'semana') return sumarDias(d, 1 - (aUtc(d).getUTCDay() || 7)); return d; };
      const m = new Map();
      const sumar = (k, campoSuma, v) => { const x = m.get(k) || { periodo: k, ingresos: 0, gastos: 0 }; x[campoSuma] += v; m.set(k, x); };
      p.entregadas.forEach(o => sumar(cubeta(o.fechaEntrega || o.fecha), 'ingresos', ix.total(o)));
      p.gastos.forEach(g => sumar(cubeta(g.fecha), 'gastos', Number(g.monto) || 0));
      tendencia = [...m.values()].sort((a, b) => a.periodo.localeCompare(b.periodo)).map(x => ({ ...x, utilidad: x.ingresos - x.gastos }));
    }
    return {
      rango: { periodo: r.periodo, desde: r.desde, hasta: r.hasta },
      ...bloque(p),
      periodoAnterior: prev && { ...r.anterior, ...bloque(prev) },
      ivaGenerado: p.entregadas.reduce((s, o) => s + ix.iva(o), 0),
      saldosPorMetodo: Object.fromEntries(METODOS_PAGO.map(m => [m,
        p.entregadas.filter(o => (o.metodoPago || 'Efectivo') === m).reduce((s, o) => s + ix.total(o), 0)
        - p.gastos.filter(g => g.metodoPago === m).reduce((s, g) => s + (Number(g.monto) || 0), 0)])),
      gastosPorCategoria: agrupar(p.gastos, g => g.categoria || 'Sin categoría', g => ({ total: Number(g.monto) || 0, veces: 1 })).sort((a, b) => b.total - a.total),
      topClientes: agrupar(p.entregadas, o => o.cliente, o => ({ total: ix.total(o), veces: 1 })).sort((a, b) => b.total - a.total).slice(0, 5),
      topServicios: agrupar(lineas, i => i.descripcion, i => ({ total: (Number(i.precio) || 0) * (Number(i.cantidad) || 1), veces: Number(i.cantidad) || 1 })).sort((a, b) => b.veces - a.veces).slice(0, 5),
      ...(tendencia ? { tendencia } : {}),
    };
  });

  ruta('iva', 'GET', '/iva', 'IVA facturado frente a IVA comprado, con detalle', {
    query: { periodo: S('Por defecto mes', { enum: PERIODOS }), desde: S('YYYY-MM-DD'), hasta: S('YYYY-MM-DD') },
  }, (req) => {
    const r = rango(req.query);
    const ix = indice();
    const ventas = todos('orders').filter(o => o.estado === 'Entregado' && enRango(o.fechaEntrega || o.fecha, r)).map(o => {
      const items = (ix.cotizacion(o)?.items || []).filter(i => i.aplicaIva);
      const base = items.reduce((s, i) => s + (Number(i.precio) || 0) * (Number(i.cantidad) || 1), 0);
      return { ordenId: o.id, placa: o.placa, cliente: o.cliente, fechaEntrega: ymd(o.fechaEntrega || o.fecha), base: Math.round(base), iva: Math.round(base * 0.19), total: Math.round(base * 1.19), items };
    }).filter(v => v.items.length).sort((a, b) => b.fechaEntrega.localeCompare(a.fechaEntrega));
    const compras = todos('expenses').filter(g => g.facturaIva === 'Sí' && enRango(g.fecha, r))
      .map(g => ({ id: g.id, fecha: g.fecha, concepto: g.concepto, vendedor: g.vendedor || '', monto: Number(g.monto) || 0, ...ivaDeGasto(g) }));
    const generado = ventas.reduce((s, v) => s + v.iva, 0);
    const registrado = compras.filter(c => !c.estimado).reduce((s, c) => s + c.valor, 0);
    const estimado = compras.filter(c => c.estimado).reduce((s, c) => s + c.valor, 0);
    return {
      rango: { periodo: r.periodo, desde: r.desde, hasta: r.hasta },
      baseGravable: ventas.reduce((s, v) => s + v.base, 0), ivaGenerado: generado,
      ivaComprado: { total: registrado + estimado, registrado, estimado },
      diferencia: generado - registrado - estimado,
      aviso: 'Referencia interna, no es asesoría contable. Para declarar usa los valores reales de las facturas.',
      ventas, compras,
    };
  });

  // ═════════ Facturación de flotas ═════════
  const cliente = (clave) => CLIENTES_FACTURACION[clave] || fallo(404, `Cliente de facturación: ${Object.keys(CLIENTES_FACTURACION).join(', ')}`);
  const cicloValido = (c) => (/^\d{4}-(0[1-9]|1[0-2])$/.test(c) ? c : fallo(400, 'El ciclo debe ser YYYY-MM'));
  const cicloDeFecha = (fecha, sinCorte) => {
    const d = ymd(fecha);
    let y = +d.slice(0, 4), m = +d.slice(5, 7);
    if (!sinCorte && +d.slice(8, 10) >= 20) { m += 1; if (m > 12) { m = 1; y += 1; } }
    return `${y}-${String(m).padStart(2, '0')}`;
  };
  const ciclosDe = (clave) => {
    const c = cliente(clave);
    const facturas = db().has(c.coleccion).value() ? todos(c.coleccion) : [];
    const ix = indice();
    const grupos = new Map();
    const grupo = (k) => { if (!grupos.has(k)) grupos.set(k, []); return grupos.get(k); };
    todos('orders').filter(o => c.filtro.test(o.cliente || '') && o.estado === 'Entregado' && !o.fleetExcluded && o.fecha)
      .forEach(o => grupo(o.fleetCycleOverride || cicloDeFecha(o.fecha, c.sinCorte)).push(o));
    facturas.filter(b => (b.manualEntries || []).length).forEach(b => grupo(b.id));
    return [...grupos.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([ciclo, ordenes]) => {
      const b = facturas.find(x => x.id === ciclo);
      const ok = new Set((b?.approvedOrderIds || []).map(String));
      const [y, m] = ciclo.split('-').map(Number);
      const filas = ordenes.sort((a, z) => new Date(a.fecha) - new Date(z.fecha)).map(o => ({
        id: String(o.id), placa: o.placa, cliente: o.cliente, vehiculo: `${o.marca || ''} ${o.modelo || ''}`.trim(),
        fechaIngreso: ymd(o.fecha), total: ix.total(o), aprobada: ok.has(String(o.id)), comisionPagada: !!o.comisionPagada,
      }));
      const manuales = (b?.manualEntries || []).map(e => ({ ...e, id: `m_${e.id}`, total: Number(e.total) || 0, aprobada: ok.has(`m_${e.id}`) }));
      const todas = [...filas, ...manuales];
      const total = todas.reduce((s, f) => s + f.total, 0);
      const totalAprobado = todas.filter(f => f.aprobada).reduce((s, f) => s + f.total, 0);
      const estado = !b?.fechaEnvio ? 'pendiente_de_facturar' : b.pagado ? 'pagado' : new Date(b.fechaVencimiento) < new Date() ? 'vencido' : 'esperando_pago';
      return {
        ciclo, periodo: c.sinCorte ? `${MESES[m - 1]} ${y}` : `20 de ${MESES[(m + 10) % 12]} ${m === 1 ? y - 1 : y} — 20 de ${MESES[m - 1]} ${y}`,
        estado, fechaEnvio: ymd(b?.fechaEnvio), fechaVencimiento: ymd(b?.fechaVencimiento), fechaPago: ymd(b?.fechaPago),
        total, totalAprobado, totalPendiente: total - totalAprobado, ordenes: filas, manuales,
      };
    });
  };
  const factura = (clave, ciclo) => {
    const c = cliente(clave);
    cicloValido(ciclo);
    let b = col(c.coleccion).find({ id: ciclo }).value();
    if (!b) {
      const [year, month] = ciclo.split('-').map(Number);
      b = { id: ciclo, year, month, fechaEnvio: null, fechaVencimiento: null, pagado: false, fechaPago: null, approvedOrderIds: [], manualEntries: [] };
      col(c.coleccion).push(b).write();
    }
    return b;
  };
  const cambiarFactura = (clave, ciclo, cambios, accion) => {
    db().get(cliente(clave).coleccion).find({ id: ciclo }).assign(cambios).write();
    registrar('FACTURACION', { cliente: clave, ciclo, accion });
    return ciclosDe(clave).find(x => x.ciclo === ciclo) || { ciclo, ordenes: [], manuales: [] };
  };

  ruta('facturacion', 'GET', '/facturacion/:cliente', 'Ciclos de facturación (cliente: ald, cn o laascension)', { query: { ciclo: S('Solo un ciclo YYYY-MM') } }, (req) => {
    const c = cliente(req.params.cliente);
    const ciclos = ciclosDe(req.params.cliente);
    return {
      cliente: c.nombre, diasPago: c.diasPago, ...(req.params.cliente === 'ald' ? { proximoCorte: proximoCorteAld() } : {}),
      ciclos: req.query.ciclo ? ciclos.filter(x => x.ciclo === req.query.ciclo) : ciclos,
    };
  });
  ruta('aprobar_en_corte', 'POST', '/facturacion/:cliente/:ciclo/aprobar', 'Marcar (o desmarcar) vehículos como OK en un corte', {
    body: { ids: R(A('ids de órdenes o "m_<id>" de facturas manuales', { items: { type: 'string' } })), quitar: B('true = quitar el OK') },
  }, (req) => {
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : fallo(400, '"ids" debe ser una lista')).map(String);
    const { cliente: k, ciclo } = req.params;
    const b = factura(k, ciclo);
    const actuales = (b.approvedOrderIds || []).map(String);
    const approvedOrderIds = booleano(req.body.quitar) ? actuales.filter(x => !ids.includes(x)) : [...new Set([...actuales, ...ids])];
    return cambiarFactura(k, ciclo, { approvedOrderIds }, { aprobar: ids, quitar: booleano(req.body.quitar) });
  });
  ruta('marcar_facturada', 'POST', '/facturacion/:cliente/:ciclo/facturada', 'Registrar que se envió la factura (calcula el vencimiento)', { body: { fechaEnvio: S('YYYY-MM-DD, por defecto hoy') } }, (req) => {
    const { cliente: k, ciclo } = req.params;
    const c = cliente(k);
    factura(k, ciclo);
    const envio = req.body.fechaEnvio ? new Date(`${fechaValida(req.body.fechaEnvio, 'fechaEnvio')}T12:00:00-05:00`) : new Date();
    const vence = new Date(envio); vence.setUTCDate(vence.getUTCDate() + c.diasPago);
    return cambiarFactura(k, ciclo, { fechaEnvio: envio.toISOString(), fechaVencimiento: vence.toISOString() }, 'facturada');
  });
  ruta('marcar_pagada', 'POST', '/facturacion/:cliente/:ciclo/pagada', 'Registrar el pago de un corte', { body: { fechaPago: S('YYYY-MM-DD, por defecto hoy'), forzar: B('Marcar pagado aunque no se haya facturado') } }, (req) => {
    const { cliente: k, ciclo } = req.params;
    const b = factura(k, ciclo);
    if (!b.fechaEnvio && !booleano(req.body.forzar)) fallo(409, 'Ese corte no se ha marcado como facturado (usa marcar_facturada, o forzar=true)');
    const pago = req.body.fechaPago ? new Date(`${fechaValida(req.body.fechaPago, 'fechaPago')}T12:00:00-05:00`) : new Date();
    return cambiarFactura(k, ciclo, { pagado: true, fechaPago: pago.toISOString() }, 'pagada');
  });
  ruta('agregar_factura_manual', 'POST', '/facturacion/:cliente/:ciclo/manual', 'Agregar al corte un cobro que no es una orden', {
    body: { placa: R(S('Placa')), total: R(N('Valor')), cliente: S('Cliente'), vehiculo: S('Vehículo'), fecha: S('YYYY-MM-DD'), descripcion: S('Detalle') },
  }, (req) => {
    const b = req.body;
    if (!texto(b.placa) || b.total === undefined) fallo(400, 'Faltan placa y total');
    const { cliente: k, ciclo } = req.params;
    const actual = factura(k, ciclo);
    const entrada = { id: Date.now(), placa: texto(b.placa).toUpperCase(), cliente: texto(b.cliente), vehiculo: texto(b.vehiculo), fecha: b.fecha ? fechaValida(b.fecha, 'fecha') : hoy(), total: numero(b.total, 'total'), descripcion: texto(b.descripcion) };
    return cambiarFactura(k, ciclo, { manualEntries: [...(actual.manualEntries || []), entrada] }, { manualAgregada: entrada });
  });
  ruta('eliminar_factura_manual', 'DELETE', '/facturacion/:cliente/:ciclo/manual/:entrada', 'Borrar un cobro manual del corte', { query: { confirmar: R(B('true')) } }, (req) => {
    const { cliente: k, ciclo } = req.params;
    const actual = factura(k, ciclo);
    const id = String(req.params.entrada).replace(/^m_/, '');
    const entrada = (actual.manualEntries || []).find(e => String(e.id) === id) || fallo(404, 'No existe esa entrada');
    if (!confirmado(req)) fallo(400, 'Envía confirmar=true para borrar');
    return cambiarFactura(k, ciclo, { manualEntries: actual.manualEntries.filter(e => String(e.id) !== id) }, { manualEliminada: entrada });
  });

  // ═════════ Tareas, formulario técnico y usuarios de flota ═════════
  const tareas = () => (db().has('todos').value() ? todos('todos') : []);
  ruta('listar_tareas', 'GET', '/tareas', 'Tareas pendientes del admin', { query: { todas: B('Incluir las completadas') } }, (req) => ({ tareas: tareas().filter(t => booleano(req.query.todas) || !t.completed) }));
  ruta('crear_tarea', 'POST', '/tareas', 'Crear una tarea', { body: { texto: R(S('Tarea')) } }, (req) => {
    if (!texto(req.body.texto)) fallo(400, 'Falta "texto"');
    const t = col('todos').insert({ text: texto(req.body.texto), completed: false }).write();
    registrar('TAREA_CREADA', { tarea: t });
    return t;
  });
  const buscarTarea = (id) => tareas().find(t => mismoId(t.id, id)) || fallo(404, 'No existe la tarea');
  ruta('editar_tarea', 'PATCH', '/tareas/:id', 'Completar o cambiar una tarea', { body: { texto: S('Texto'), completada: B('true = hecha') } }, (req) => {
    const t = buscarTarea(req.params.id);
    const x = {};
    if (req.body.texto !== undefined) x.text = texto(req.body.texto) || fallo(400, 'Texto vacío');
    if (req.body.completada !== undefined) x.completed = booleano(req.body.completada);
    db().get('todos').find(y => y.id === t.id).assign(x).write();
    registrar('TAREA_EDITADA', { id: t.id, cambios: x });
    return buscarTarea(t.id);
  });
  ruta('eliminar_tarea', 'DELETE', '/tareas/:id', 'Borrar una tarea', {}, (req) => {
    const t = buscarTarea(req.params.id);
    registrar('TAREA_ELIMINADA', { copia: t });
    db().get('todos').remove(x => x.id === t.id).write();
    return { eliminada: t };
  });

  ruta('editar_formulario', 'POST', '/formulario', 'Cambiar lo que el técnico revisa (leer con "opciones")', {
    body: { accion: R(S('Qué hacer', { enum: ['agregar_item', 'quitar_item', 'agregar_categoria', 'quitar_categoria'] })), categoria: R(S('Categoría')), item: S('Ítem (para acciones de ítem)'), confirmar: B('Necesario para quitar una categoría') },
  }, (req) => {
    const accion = enLista(req.body.accion, ['agregar_item', 'quitar_item', 'agregar_categoria', 'quitar_categoria'], 'accion');
    const categoria = texto(req.body.categoria) || fallo(400, 'Falta "categoria"');
    const actual = formulario() || fallo(404, 'No hay formulario configurado en el servidor');
    const categories = JSON.parse(JSON.stringify(actual.categories || {}));
    if (accion === 'agregar_categoria') categories[categoria] = categories[categoria] || [];
    else {
      if (!categories[categoria]) fallo(404, `No existe la categoría "${categoria}"`, { categorias: Object.keys(categories) });
      if (accion === 'quitar_categoria') { if (!confirmado(req)) fallo(400, 'Envía confirmar=true para quitar la categoría'); delete categories[categoria]; }
      else {
        const item = texto(req.body.item) || fallo(400, 'Falta "item"');
        if (accion === 'agregar_item') { if (!categories[categoria].includes(item)) categories[categoria].push(item); }
        else categories[categoria] = categories[categoria].filter(i => i !== item);
      }
    }
    db().get('settings').find({ id: 'revision_form' }).assign({ categories }).write();
    registrar('FORMULARIO_EDITADO', { accion, categoria, item: req.body.item, antes: actual.categories });
    return { categories };
  });

  const usuarios = () => (db().has('fleet_users').value() ? todos('fleet_users') : []);
  const sinClave = ({ password, ...u }) => u;
  ruta('listar_usuarios_flota', 'GET', '/usuarios-flota', 'Usuarios del portal de flotas y asesores (sin contraseñas)', {}, () => ({ usuarios: usuarios().map(sinClave) }));
  ruta('crear_usuario_flota', 'POST', '/usuarios-flota', 'Crear un acceso de flota o de asesor', {
    body: { nombre: R(S('Nombre')), usuario: R(S('Usuario')), password: R(S('Contraseña')), empresa: R(S('Empresa', { enum: ['ald', 'cn', 'both'] })), rol: S('Por defecto flota', { enum: ['flota', 'asesor'] }) },
  }, (req) => {
    const b = req.body;
    const usuario = texto(b.usuario).toLowerCase().replace(/\s/g, '_');
    if (!texto(b.nombre) || !usuario || !texto(b.password)) fallo(400, 'Faltan nombre, usuario y password');
    if (usuarios().some(u => u.usuario === usuario)) fallo(409, 'Ese usuario ya existe');
    const nuevo = { id: Date.now(), nombre: texto(b.nombre), empresa: enLista(b.empresa, ['ald', 'cn', 'both'], 'empresa'), rol: enLista(b.rol || 'flota', ['flota', 'asesor'], 'rol'), usuario, password: String(b.password) };
    col('fleet_users').push(nuevo).write();
    registrar('USUARIO_FLOTA_CREADO', { usuario: sinClave(nuevo) });
    return sinClave(nuevo);
  });
  ruta('eliminar_usuario_flota', 'DELETE', '/usuarios-flota/:id', 'Quitar un acceso', { query: { confirmar: R(B('true')) } }, (req) => {
    const u = usuarios().find(x => mismoId(x.id, req.params.id)) || fallo(404, 'No existe el usuario');
    if (!confirmado(req)) fallo(400, 'Envía confirmar=true para borrar');
    db().get('fleet_users').remove(x => x.id === u.id).write();
    registrar('USUARIO_FLOTA_ELIMINADO', { usuario: sinClave(u) });
    return { eliminado: sinClave(u) };
  });

  // ═════════ Endpoints que ya existían (sin llave) ═════════
  existente('sincronizar_citas', 'POST', '/api/sync-citas', 'Traer ahora las citas de la app de agendamiento');
  existente('estado_citas', 'GET', '/api/sync-citas/status', 'Resultado de la última sincronización de citas');
  existente('solicitudes_asesor', 'GET', '/api/asesor/solicitudes', 'Cambios propuestos por asesores de Ayvens', { query: { estado: S('Estado', { enum: ['pendiente', 'aprobada', 'rechazada'] }), orderId: S('Orden') } });
  existente('aprobar_solicitud', 'POST', '/api/asesor/solicitudes/:id/aprobar', 'Aprobar una solicitud (aplica los cambios)');
  existente('rechazar_solicitud', 'POST', '/api/asesor/solicitudes/:id/rechazar', 'Rechazar una solicitud', { body: { nota: S('Motivo') } });
  existente('buscar_ordenes', 'GET', '/api/buscar-ordenes', 'Buscador libre de órdenes (placa, cliente, texto)', { query: { q: R(S('Mínimo 2 caracteres')) } });
  existente('asesor_ordenes', 'GET', '/api/asesor/ordenes', 'Portal asesor: órdenes activas de un asesor de Ayvens', { query: { asesor: R(S('Nombre del asesor')) } });
  existente('asesor_proponer_cambio', 'POST', '/api/asesor/solicitudes', 'Portal asesor: proponer cambios (quedan pendientes de aprobación)', { body: { orderId: R(S('Orden')), asesor: R(S('Nombre')), vehiculo: O('{placa, marca, modelo, anio, kilometraje}'), items: A('[{idx|null, descripcion, cantidad, precio, aplicaIva}]', { items: { type: 'object' } }) } });
  existente('flota_ordenes', 'GET', '/api/flota/orders', 'Portal de flotas: órdenes de una empresa', { query: { empresa: S('ald o cn', { enum: ['ald', 'cn'] }) } });
  existente('leer_recibo', 'POST', '/api/analyze-expense-image', 'IA: leer la foto de un recibo (luego usa crear_gasto)', { body: { imageBase64: R(S('Imagen en base64 sin prefijo')), mimeType: S('image/jpeg') } });
  existente('informe_ia', 'POST', '/api/generate-ai-report', 'IA: informe del vehículo en PDF', { body: { orderId: R(S('Orden')), allQuotes: B('Usar toda la cotización'), selectedItems: A('Descripciones a incluir', { items: { type: 'string' } }), notes: S('Enfoque') } });
  existente('preguntar_analista', 'POST', '/api/chat-analytics', 'IA: preguntas sobre el negocio', { body: { messages: R(A('[{role, content}]', { items: { type: 'object' } })) } });
  existente('ver_bitacora', 'GET', '/api/audit-log/texto', 'Bitácora de cambios', { query: { mes: S('YYYY-MM'), ultimas: N('Líneas, por defecto 200') } });
  existente('descargar_pdf_adjunto', 'GET', '/api/orders/:orderId/pdfs/:filename', 'Descargar un PDF adjunto a la orden');
  existente('subir_pdf_adjunto', 'POST', '/api/orders/:orderId/pdfs', 'Adjuntar un PDF a la orden (multipart, campo "pdf", máx. 20 MB)');
  existente('eliminar_pdf_adjunto', 'DELETE', '/api/orders/:orderId/pdfs/:fileId', 'Borrar un PDF adjunto');

  console.log(`API de agente: ${(process.env.AGENT_API_KEY || '').length >= 24 ? 'activa' : 'apagada (falta AGENT_API_KEY)'}`);
  return { catalogo };
};

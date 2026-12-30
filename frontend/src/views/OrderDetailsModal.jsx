import React, { useState, useRef, useEffect } from 'react';
import { API_URL, BACKEND_URL, fetchOrdersResumen } from '../api';
import { Printer, CheckCircle, X, Plus, Trash2, Camera, Edit2, Save, FileText, Upload, Download, Search, MoveRight, ArrowUp, ArrowDown } from 'lucide-react';
import { getQuoteSlot } from '../quoteUtils';
import PrecioInput from '../PrecioInput';
import { SIN_CATEGORIA, TEXTO_ORDEN, agruparPorSistema } from '../ordenSistemas';
import { DESGASTE_OPCIONES, esFrenoDesgastable, desgasteLista, desgasteTxt, desgasteTxtCap, faltaCausaDesgaste } from '../desgaste';

const fmt = (n) => (parseFloat(n) || 0).toLocaleString('es-CO', { minimumFractionDigits: 0, maximumFractionDigits: 2 });

// Colores fijos por concepto en la tabla del Reporte Técnico: la lista es larga
// y al bajar se pierde el encabezado, así que cada casilla de precio lleva su
// propia etiqueta y su color (mano de obra / repuesto / reparación).
const PRECIO_COLOR = { manoObra: '#60a5fa', repuesto: '#f59e0b', reparacion: '#a78bfa' };
const PriceCap = ({ texto }) => (
  <div className="hide-on-print" style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginBottom: '0.15rem' }}>{texto}</div>
);

const PAYMENT_METHODS = ['Efectivo', 'Nequi', 'Bancolombia', 'Banco de Bogota', 'Tarjeta'];

// order.fotos mezcla dos formatos: strings antiguos (sin descripción) y objetos
// nuevos { src, descripcion } (fotos de hallazgos marcados como Malo en la revisión).
const fotoSrc = (f) => (typeof f === 'string' ? f : f?.src);
const escHtml = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fotoDesc = (f) => (typeof f === 'string' ? '' : (f?.descripcion || ''));

export default function OrderDetailsModal({ order, onClose, fleetMode = false, initialTab = 'info', onUpdate, fotosCargando = false, fotosExternas = null }) {
  const [activeTab, setActiveTab] = useState(initialTab);
  // Un pedido puede tener más de un reporte histórico si el técnico subió varios;
  // usamos siempre el más reciente por fecha, no el primero del arreglo.
  const latestReport = (order.reports || []).slice().sort((a, b) => new Date(b.fecha) - new Date(a.fecha))[0] || null;
  const [reportData, setReportData] = useState(latestReport);
  // Cada orden puede tener hasta 2 cotizaciones independientes ("slots").
  // Se guarda todo en un solo estado indexado por slot (en vez de dos pares
  // useState paralelos) para que persistQuote() nunca lea un cierre viejo de
  // quoteId/quoteItems del slot equivocado. quoteItems/quoteId de abajo son
  // variables derivadas del slot activo, no su propio useState — así el
  // resto del archivo que ya las usa (tabla, calcTotals, printQuote) no
  // necesita cambios, solo los escritores (setQuoteItems, persistQuote...).
  const [activeSlot, setActiveSlot] = useState(1);
  const [quotes, setQuotes] = useState(() => {
    const q1 = getQuoteSlot(order, 1);
    const q2 = getQuoteSlot(order, 2);
    return {
      1: { id: q1?.id ?? null, items: q1?.items || [{ descripcion: '', cantidad: 1, precio: 0, aplicaIva: false }], autorizada: q1?.autorizada || false },
      2: q2 ? { id: q2.id, items: q2.items, autorizada: q2.autorizada || false } : null,
    };
  });
  const quoteItems = quotes[activeSlot]?.items || [];
  const quoteId = quotes[activeSlot]?.id ?? null;
  const setQuoteItems = (items) => setQuotes(prev => ({ ...prev, [activeSlot]: { ...(prev[activeSlot] || { id: null }), items } }));
  // Interruptor por orden: si está activado y la cotización tiene más de 5
  // ítems, se reparte el monto de insumosMonto entre todos ellos — se suma
  // como un extra por ítem en los cálculos y en el PDF, sin tocar el precio
  // base que el admin edita (así prender/apagar el interruptor es
  // reversible y no corrompe los precios guardados).
  const [distribuirInsumos, setDistribuirInsumos] = useState(!!order.distribuirInsumos);
  const [insumosMonto, setInsumosMonto] = useState(order.insumosMonto ?? 30000);
  const toggleDistribuirInsumos = async () => {
    const next = !distribuirInsumos;
    setDistribuirInsumos(next);
    Object.assign(order, { distribuirInsumos: next });
    try {
      await fetch(`${API_URL}/orders/${order.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ distribuirInsumos: next })
      });
      onUpdate && onUpdate();
    } catch (e) { console.error(e); }
  };
  const updateInsumosMonto = async (monto) => {
    setInsumosMonto(monto);
    Object.assign(order, { insumosMonto: monto });
    try {
      await fetch(`${API_URL}/orders/${order.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ insumosMonto: monto })
      });
      onUpdate && onUpdate();
    } catch (e) { console.error(e); }
  };
  // Los ítems que el admin dejó deliberadamente en $0 no entran en el
  // reparto — ni cuentan para dividir el monto, ni reciben una parte de él
  // (antes sí, y un ítem en $0 terminaba con un precio inventado).
  const itemsConValor = quoteItems.filter(it => (Number(it.precio) || 0) > 0);
  const insumosExtraPorItem = (distribuirInsumos && quoteItems.length > 5 && itemsConValor.length > 0)
    ? insumosMonto / itemsConValor.length
    : 0;
  // El extra es por ítem (por línea), no por unidad — si se sumara directo
  // al precio unitario, una línea con cantidad > 1 recibiría el extra varias
  // veces (precio+extra multiplicado por cantidad) y el total repartido ya
  // no sumaría el monto configurado. Se divide entre la cantidad para que,
  // al multiplicar de nuevo por cantidad al calcular el total de la línea,
  // quede sumado una sola vez.
  const precioEfectivo = (it) => {
    const base = Number(it.precio) || 0;
    if (base === 0) return 0;
    return base + (insumosExtraPorItem / (Number(it.cantidad) || 1));
  };

  // Notas de la pestaña Cotización: un solo bloc compartido, no por orden —
  // se guarda en /settings (id fijo "cotizacion_notas") para que quede
  // igual sin importar qué vehículo/orden se esté viendo, y sobreviva a
  // cerrar y volver a abrir la app.
  const [cotizacionNotas, setCotizacionNotas] = useState('');
  const [notasCargadas, setNotasCargadas] = useState(false);
  const notasSaveTimeout = useRef(null);
  useEffect(() => {
    fetch(`${API_URL}/settings/cotizacion_notas`)
      .then(r => r.ok ? r.json() : null)
      .then(d => setCotizacionNotas(d?.texto || ''))
      .catch(() => {})
      .finally(() => setNotasCargadas(true));
  }, []);
  const handleNotasChange = (texto) => {
    setCotizacionNotas(texto);
    clearTimeout(notasSaveTimeout.current);
    notasSaveTimeout.current = setTimeout(async () => {
      try {
        const res = await fetch(`${API_URL}/settings/cotizacion_notas`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: 'cotizacion_notas', texto })
        });
        if (!res.ok) {
          await fetch(`${API_URL}/settings`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: 'cotizacion_notas', texto })
          });
        }
      } catch (e) { console.error(e); }
    }, 600);
  };
  const [savingQuote, setSavingQuote] = useState(false);
  const [statusMsg, setStatusMsg] = useState({ text: '', type: '' });
  const [showConfirm, setShowConfirm] = useState(false);
  const [lightboxSrc, setLightboxSrc] = useState(null);

  // Fotos de la orden (las del técnico en la revisión, incluida la del
  // escáner, y las de ingreso): el admin puede borrar o cambiar cada una.
  // Estado local porque `order` es una prop que se muta sin re-render.
  const [fotos, setFotos] = useState(order.fotos || []);
  const [fotoBusy, setFotoBusy] = useState(false);
  const replaceFotoIdx = useRef(null);
  const replaceInputRef = useRef(null);

  // Cuando el detalle se abre desde /orden/ID las fotos llegan después del
  // resto (pesan mucho). Mientras tanto `fotos` está vacío a propósito, así que
  // NO se puede guardar nada de fotos (se borrarían las reales).
  useEffect(() => {
    if (!fotosExternas) return;
    setFotos(fotosExternas);
    Object.assign(order, { fotos: fotosExternas });
  }, [fotosExternas]);

  // Observación general del técnico: la escribe el técnico en la revisión, el
  // admin la edita y la aprueba; solo aprobada sale al cliente, al reporte
  // técnico y a la cotización.
  const [obsTexto, setObsTexto] = useState(latestReport?.observacionGeneral || '');
  const [obsBusy, setObsBusy] = useState(false);
  const obsAprobada = !!(reportData?.observacionAprobada && (reportData?.observacionGeneral || '').trim());
  const obsAprobadaTexto = obsAprobada ? reportData.observacionGeneral.trim() : '';
  const guardarObservacion = async (aprobada) => {
    if (!reportData?.id) return;
    setObsBusy(true);
    try {
      const texto = obsTexto.trim();
      const updated = { ...reportData, observacionGeneral: texto, observacionAprobada: aprobada && !!texto };
      const res = await fetch(`${API_URL}/reports/${reportData.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(updated)
      });
      if (!res.ok) throw new Error('El servidor rechazó el cambio');
      setReportData(updated);
      setObsTexto(texto);
      onUpdate && onUpdate();
      showStatus(updated.observacionAprobada ? 'Observación aprobada: ya sale al cliente' : 'Observación guardada');
    } catch (e) {
      console.error(e);
      showStatus('No se pudo guardar la observación. Intenta de nuevo.', 'error');
    } finally {
      setObsBusy(false);
    }
  };

  const persistFotos = async (next) => {
    if (fotosCargando) {
      showStatus('Espera a que terminen de cargar las fotos.', 'error');
      return false;
    }
    setFotoBusy(true);
    try {
      const res = await fetch(`${API_URL}/orders/${order.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fotos: next })
      });
      if (!res.ok) throw new Error('El servidor rechazó el cambio');
      setFotos(next);
      Object.assign(order, { fotos: next });
      onUpdate && onUpdate();
      return true;
    } catch (e) {
      console.error(e);
      showStatus('No se pudo guardar el cambio de fotos. Revisa tu conexión e intenta de nuevo.', 'error');
      return false;
    } finally {
      setFotoBusy(false);
    }
  };

  const deleteFoto = async (i) => {
    if (!window.confirm('¿Borrar esta foto de la orden? No se puede deshacer.')) return;
    if (await persistFotos(fotos.filter((_, j) => j !== i))) showStatus('Foto eliminada');
  };

  // Las fotos de cámara pesan varios MB: se reducen antes de guardarlas
  // (la del escáner con más resolución para que los códigos se lean).
  const compressFoto = (file, maxDim, quality) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = ev => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width >= height) { height = Math.round(height * maxDim / width); width = maxDim; }
          else { width = Math.round(width * maxDim / height); height = maxDim; }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width; canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = reject;
      img.src = ev.target.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });

  const replaceFoto = async (file) => {
    const i = replaceFotoIdx.current;
    if (!file || i == null) return;
    const old = fotos[i];
    const esEscaner = typeof old === 'object' && old?.tipo === 'escaner';
    let src;
    try {
      src = esEscaner ? await compressFoto(file, 1800, 0.82) : await compressFoto(file, 1280, 0.72);
    } catch {
      showStatus('No se pudo leer esa imagen.', 'error');
      return;
    }
    // Se conserva la descripción y el tipo de la foto original; las fotos
    // antiguas (string suelto) siguen siendo string.
    const nueva = typeof old === 'string' ? src : { ...old, src };
    if (await persistFotos(fotos.map((f, j) => j === i ? nueva : f))) showStatus('Foto cambiada');
  };

  // El admin también puede subir fotos al armar un reporte a mano. Desde la
  // sección "Fotos de la Orden" quedan sueltas; desde un ítem del reporte
  // llevan el nombre del ítem como descripción (igual que las del técnico).
  const addInputRef = useRef(null);
  const addFotoDesc = useRef('');
  const pickFotos = (descripcion = '') => { addFotoDesc.current = descripcion; addInputRef.current?.click(); };
  const addFotos = async (files) => {
    const lista = Array.from(files || []);
    if (!lista.length) return;
    setFotoBusy(true);
    try {
      const nuevas = [];
      for (const file of lista) {
        const src = await compressFoto(file, 1280, 0.72);
        nuevas.push(addFotoDesc.current ? { src, descripcion: addFotoDesc.current } : src);
      }
      if (await persistFotos([...fotos, ...nuevas])) showStatus(nuevas.length === 1 ? 'Foto agregada' : `${nuevas.length} fotos agregadas`);
    } catch {
      showStatus('No se pudo leer alguna de las imágenes.', 'error');
    } finally {
      setFotoBusy(false);
    }
  };
  const [metodoPago, setMetodoPago] = useState('Efectivo');
  const [notasEntrega, setNotasEntrega] = useState(order.notasEntrega || '');
  const [isEditingInfo, setIsEditingInfo] = useState(false);
  // Si está activado, el PDF del Reporte Técnico ("Imprimir Reporte") solo
  // incluye los ítems marcados como "Malo"; desactivado (por defecto) salen
  // todos los ítems revisados, igual que antes.
  const [showOnlyBad, setShowOnlyBad] = useState(() => localStorage.getItem('report_only_bad') === 'true');
  const toggleOnlyBad = () => {
    const next = !showOnlyBad;
    setShowOnlyBad(next);
    localStorage.setItem('report_only_bad', String(next));
  };
  // Ambos toggles son mutuamente excluyentes (organizar el PDF por
  // prioridad o por categoría, nunca las dos a la vez) — si por alguna
  // sesión vieja quedaron ambos en 'true' en localStorage, categoría gana
  // y prioridad se apaga al iniciar.
  const [showCategoria, setShowCategoria] = useState(() => localStorage.getItem('quote_show_categoria') === 'true');
  const [showPriority, setShowPriority] = useState(() => {
    if (localStorage.getItem('quote_show_categoria') === 'true') return false;
    return localStorage.getItem('quote_show_priority') !== 'false';
  });
  const togglePriority = () => {
    const next = !showPriority;
    setShowPriority(next);
    localStorage.setItem('quote_show_priority', String(next));
    if (next && showCategoria) { setShowCategoria(false); localStorage.setItem('quote_show_categoria', 'false'); }
  };
  // ── Orden de reparación por sistema (lo define el técnico; el admin lo ajusta) ──
  const [ordenSistemas, setOrdenSistemas] = useState(order.ordenSistemas || []);
  const [mostrarOrden, setMostrarOrden] = useState(order.mostrarOrdenSugerido !== false);
  const guardarEnOrden = async (cambios) => {
    Object.assign(order, cambios);
    try {
      const res = await fetch(`${API_URL}/orders/${order.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cambios)
      });
      if (!res.ok) throw new Error('El servidor rechazó el cambio');
      onUpdate && onUpdate();
    } catch (e) {
      console.error(e);
      showStatus('No se pudo guardar el cambio. Revisa tu conexión.', 'error');
    }
  };
  // Revisiones antiguas: tenían urgencia ítem por ítem y se siguen viendo así.
  const porPrioridadAntigua = ordenSistemas.length === 0 && (
    (reportData?.items || []).some(i => i.prioridad) ||
    [1, 2].some(n => (quotes[n]?.items || []).some(i => i.prioridad && i.prioridad !== 'urgente'))
  );
  const agrupaSistema = mostrarOrden && ordenSistemas.length > 0;
  const interruptorOrden = porPrioridadAntigua ? showPriority : mostrarOrden;
  const categoriaActiva = showCategoria && !(porPrioridadAntigua ? showPriority : agrupaSistema);

  const toggleMostrarOrden = () => {
    if (porPrioridadAntigua) return togglePriority();
    const next = !mostrarOrden;
    setMostrarOrden(next);
    guardarEnOrden({ mostrarOrdenSugerido: next });
    if (next && showCategoria) { setShowCategoria(false); localStorage.setItem('quote_show_categoria', 'false'); }
  };
  const alternarCategorias = () => {
    const next = !categoriaActiva;
    setShowCategoria(next);
    localStorage.setItem('quote_show_categoria', String(next));
    if (!next) return;
    if (showPriority) { setShowPriority(false); localStorage.setItem('quote_show_priority', 'false'); }
    if (agrupaSistema) { setMostrarOrden(false); guardarEnOrden({ mostrarOrdenSugerido: false }); }
  };
  const cambiarOrdenSistemas = (lista) => {
    setOrdenSistemas(lista);
    guardarEnOrden({ ordenSistemas: lista });
  };
  // Para cotizaciones sin orden del técnico (manuales o antiguas): lo crea el admin.
  const definirOrden = () => {
    const lista = agruparPorSistema(quoteItems).map(g => g.sistema).filter(c => c !== SIN_CATEGORIA && c !== 'Insumos');
    if (!lista.length) { showStatus('Primero pon los ítems en una categoría.', 'error'); return; }
    setMostrarOrden(true);
    setOrdenSistemas(lista);
    guardarEnOrden({ ordenSistemas: lista, mostrarOrdenSugerido: true });
  };
  const moverSistema = (sistema, paso) => {
    const visibles = agruparPorSistema(quoteItems, ordenSistemas).map(g => g.sistema);
    const i = visibles.indexOf(sistema), j = i + paso;
    if (i < 0 || j < 0 || j >= visibles.length) return;
    const otro = visibles[j];
    [visibles[i], visibles[j]] = [visibles[j], visibles[i]];
    // Los que ya tenían número (más el que se movió) quedan numerados; los que no
    // aparecen en esta cotización conservan su puesto.
    const numerados = visibles.filter(c => ordenSistemas.includes(c) || c === sistema || c === otro);
    const cola = [...numerados];
    const nueva = ordenSistemas.map(c => numerados.includes(c) ? cola.shift() : c);
    cambiarOrdenSistemas([...nueva, ...cola]);
  };
  const moverItem = (a, b) => {
    const q = [...quoteItems];
    [q[a], q[b]] = [q[b], q[a]];
    setQuoteItems(q);
  };
  const [categoriaNueva, setCategoriaNueva] = useState('');
  const itemVacio = (categoria) => ({ descripcion: '', cantidad: 1, precio: 0, aplicaIva: false, prioridad: 'urgente', ...(categoria ? { categoria } : {}) });
  // Pide el nombre cuando se elige «Nueva categoría…».
  const resolverCategoria = (v) => (v === '__nueva__' ? (window.prompt('Nombre de la nueva categoría:') || '').trim() : v);

  const [editedOrder, setEditedOrder] = useState({ ...order });
  const [showAddItem, setShowAddItem] = useState(false);
  const [newItem, setNewItem] = useState({ category: '', item: '', state: 'Malo', manoObra: '', requiereRepuesto: false, cantidadRepuesto: 1, valorRepuesto: '', recibeReparacion: false, valorReparacion: '', desgaste: [] });
  const [savingApprovals, setSavingApprovals] = useState(false);
  const [showPriceLookup, setShowPriceLookup] = useState(false);
  const [priceLookupForm, setPriceLookupForm] = useState({ marca: order.marca || '', modelo: order.modelo || '', anio: order.anio || '', repuesto: '' });
  const [priceLookupOrders, setPriceLookupOrders] = useState(null); // null = aún no cargado
  const [loadingPriceLookup, setLoadingPriceLookup] = useState(false);

  const openPriceLookup = async () => {
    setShowPriceLookup(true);
    if (priceLookupOrders !== null) return; // ya se cargó una vez, no repetir la consulta
    setLoadingPriceLookup(true);
    try {
      const data = await fetchOrdersResumen();
      setPriceLookupOrders(Array.isArray(data) ? data : []);
    } catch (e) {
      console.error(e);
      setPriceLookupOrders([]);
    } finally {
      setLoadingPriceLookup(false);
    }
  };

  const REPORT_CATEGORIES = ['Suspensión','Frenos','Dirección','Transmisión','Fugas','Batería / Eléctrico','Chequeo Visual Motor','Niveles','Otros','Insumos','Servicios Especializados'];
  const ITEM_STATES = ['Bueno','Regular','Malo'];

  const handleSaveApprovals = async () => {
    if (!quoteId) return;
    setSavingApprovals(true);
    try {
      const res = await fetch(`${API_URL}/quotes/${quoteId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: quoteItems }),
      });
      if (!res.ok) throw new Error('El servidor rechazó el guardado');
      showStatus('Aprobaciones guardadas');
      onUpdate && onUpdate();
    } catch (e) {
      console.error(e);
      showStatus('Error al guardar las aprobaciones. Intenta de nuevo.', 'error');
    }
    finally { setSavingApprovals(false); }
  };

  const handleAddReportItem = async () => {
    if (!newItem.category || !newItem.item) return;
    const item = {
      category: newItem.category,
      item: newItem.item,
      state: newItem.state,
      manoObra: newItem.state !== 'Bueno' ? newItem.manoObra : '',
      requiereRepuesto: newItem.state !== 'Bueno' ? newItem.requiereRepuesto : false,
      cantidadRepuesto: newItem.requiereRepuesto ? newItem.cantidadRepuesto : 1,
      valorRepuesto: newItem.requiereRepuesto ? newItem.valorRepuesto : '',
      recibeReparacion: newItem.state !== 'Bueno' ? newItem.recibeReparacion : false,
      valorReparacion: newItem.recibeReparacion ? newItem.valorReparacion : '',
      ...(newItem.state === 'Malo' && esFrenoDesgastable(newItem.item, newItem.category) ? { desgaste: desgasteLista(newItem) } : {}),
    };
    let updatedReport;
    if (!reportData || !reportData.items) {
      // Create new report from scratch
      const payload = { orderId: order.id, items: [item], scannerCodes: [], precioDiagnostico: 0, fecha: new Date().toISOString() };
      const res = await fetch(`${API_URL}/reports`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      updatedReport = await res.json();
    } else {
      updatedReport = { ...reportData, items: [...reportData.items, item] };
      await fetch(`${API_URL}/reports/${reportData.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(updatedReport) });
    }
    setReportData(updatedReport);
    setNewItem({ category: '', item: '', state: 'Malo', manoObra: '', requiereRepuesto: false, cantidadRepuesto: 1, valorRepuesto: '', recibeReparacion: false, valorReparacion: '', desgaste: [] });
    setShowAddItem(false);
    showStatus('Ítem agregado al reporte');
  };

  const handleDeleteReportItem = async (idx) => {
    const updatedReport = { ...reportData, items: reportData.items.filter((_, i) => i !== idx) };
    await fetch(`${API_URL}/reports/${reportData.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(updatedReport) });
    setReportData(updatedReport);
    showStatus('Ítem eliminado');
  };

  const showStatus = (text, type = 'success') => {
    setStatusMsg({ text, type });
    setTimeout(() => setStatusMsg({ text: '', type: '' }), 3000);
  };

  const handleSaveInfo = async () => {
    try {
      const res = await fetch(`${API_URL}/orders/${order.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        // Sin `fotos`: se guardan por su propio camino y, si la orden se abrió
        // sin fotos (carga rápida), mandarlas aquí las borraría.
        body: JSON.stringify((({ fotos: _f, ordenSistemas: _o, mostrarOrdenSugerido: _m, ...resto }) => resto)(editedOrder))
      });
      if (res.ok) {
        showStatus('Información actualizada correctamente');
        setIsEditingInfo(false);
        // Recargar la página o actualizar el estado padre sería ideal, pero por ahora actualizamos el local
        Object.assign(order, (({ fotos: _f, ordenSistemas: _o, mostrarOrdenSugerido: _m, ...resto }) => resto)(editedOrder));
      }
    } catch (err) {
      showStatus('Error al actualizar la información', 'error');
    }
  };

  const printWindow = (title, bodyHtml) => {
    const win = window.open('', '_blank', 'width=900,height=700');
    win.document.write(`
      <!DOCTYPE html><html><head>
        <meta charset="utf-8" />
        <title>${title}</title>
        <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
        <style>
          * { box-sizing: border-box; margin: 0; padding: 0; }
          body { font-family: 'Inter', sans-serif; font-size: 12px; color: #1e293b; padding: 40px; line-height: 1.5; }
          .header-title { font-size: 24px; font-weight: 800; color: #2563eb; text-transform: uppercase; margin-bottom: 24px; border-bottom: 2px solid #f1f5f9; padding-bottom: 12px; }
          .section-header { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .08em; color: #2563eb; margin: 24px 0 12px; display: flex; align-items: center; gap: 8px; }
          .section-header::after { content: ''; flex: 1; height: 1px; background: #e2e8f0; }
          .info-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 32px; margin-bottom: 24px; }
          .info-block h3 { font-size: 10px; text-transform: uppercase; color: #64748b; margin-bottom: 8px; font-weight: 700; }
          .info-row { display: flex; justify-content: space-between; margin-bottom: 4px; border-bottom: 1px solid #f8fafc; padding-bottom: 2px; }
          .info-row span:first-child { font-weight: 600; color: #475569; }
          .info-row span:last-child { color: #1e293b; font-weight: 500; }
          
          table { width: 100%; border-collapse: collapse; margin: 20px 0; }
          th { text-align: left; padding: 12px 8px; border-bottom: 2px solid #2563eb; color: #2563eb; font-size: 10px; text-transform: uppercase; font-weight: 700; }
          td { padding: 12px 8px; border-bottom: 1px solid #f1f5f9; vertical-align: middle; }
          .col-num { color: #94a3b8; font-weight: 600; width: 30px; }
          .col-desc { font-weight: 500; }
          .col-price { font-weight: 600; text-align: right; white-space: nowrap; }
          .col-iva { color: #10b981; font-weight: 700; text-align: right; white-space: nowrap; }
          .col-total { font-weight: 700; text-align: right; white-space: nowrap; }
          
          .totals-container { margin-top: 32px; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
          .total-row { display: flex; justify-content: space-between; width: 240px; font-size: 13px; color: #64748b; }
          .total-row.final { font-size: 18px; font-weight: 800; color: #1e293b; border-top: 2px solid #e2e8f0; padding-top: 12px; margin-top: 4px; }
          
          .badge { padding: 2px 8px; border-radius: 4px; font-size: 10px; font-weight: 700; text-transform: uppercase; }
          .badge-good { background: #dcfce7; color: #166534; }
          .badge-warn { background: #fef9c3; color: #854d0e; }
          .badge-bad { background: #fee2e2; color: #991b1b; }
          .disclaimer-box { margin-top: 24px; padding: 12px 16px; background: #f8fafc; border: 1px solid #e2e8f0; border-left: 3px solid #64748b; border-radius: 6px; font-size: 10.5px; color: #475569; line-height: 1.6; }
          .disclaimer-box b { color: #1e293b; }

          @media print { body { padding: 0; } .header-title { margin-top: 0; } }
        </style>
      </head><body>${bodyHtml}
      <script>window.onload = function(){ window.print(); }<\/script>
      </body></html>
    `);
    win.document.close();
  };

  const disclaimerHtml = `
    <div class="disclaimer-box">
      <b>⚠ Nota importante:</b> lo reportado corresponde únicamente a lo observado en el estado visible del vehículo al momento de la revisión. Pueden existir desgastes, fallas o daños ocultos no detectables sin desarme completo, que se identificarán solo al momento de intervenir el vehículo o posterior.
    </div>
  `;

  const printReport = () => {
    if (!reportData || !reportData.items) return;
    if (fotosCargando && !window.confirm('Las fotos todavía se están cargando: el PDF saldría sin ellas. ¿Imprimir de todos modos?')) return;
    const stateBadge = { Bueno: 'badge-good', Regular: 'badge-warn', Malo: 'badge-bad', Necesario: 'badge-warn', Realizar: 'badge-warn' };
    // Los ítems de Insumos/Servicios Especializados solo llegan aquí si el técnico los marcó,
    // así que si por datos viejos quedaron sin estado, se muestran con el estado que les corresponde
    // en vez de "NULL". Cualquier otro ítem sin estado real (checkbox desmarcado) no es un resultado y no se imprime.
    const rows = reportData.items
      .map(it => {
        if (it.category === 'Insumos' && !it.state) return { ...it, state: 'Necesario' };
        if (it.category === 'Servicios Especializados' && !it.state) return { ...it, state: 'Realizar' };
        return it;
      })
      .filter(it => it.state)
      .filter(it => !showOnlyBad || it.state === 'Malo')
      .map((it, i) => `
      <tr>
        <td class="col-num">${i + 1}</td>
        <td class="col-desc"><strong>${it.item}</strong>${desgasteTxt(it) ? `<br><span style="display:inline-block;margin-top:2px;padding:1px 6px;border-radius:4px;background:#fef3c7;color:#92400e;font-weight:700;font-size:9px">DESGASTE: ${desgasteTxt(it).toUpperCase()}</span>` : (faltaCausaDesgaste(it) ? `<br><span style="color:#b91c1c;font-size:9px;font-weight:700">Causa del desgaste sin especificar</span>` : '')}<br><small style="color: #64748b">${it.category}</small></td>
        <td style="text-align: center"><span class="badge ${stateBadge[it.state] || ''}">${it.state}</span></td>
        <td style="text-align: center">${(it.state === 'Necesario' || it.state === 'Realizar') ? '' : (it.requiereRepuesto ? 'SI' : 'NO')}</td>
        <td style="text-align: center">${(it.state === 'Necesario' || it.state === 'Realizar') ? '' : (it.recibeReparacion ? 'SI' : 'NO')}</td>
      </tr>
    `).join('');
    printWindow(`Reporte Técnico ${order.placa}`, `
      <div class="header-title">Reporte de Inspección</div>
      
      <div class="info-grid">
        <div class="info-block">
          <h3>Información General</h3>
          <div class="info-row"><span>Orden ID:</span> <span>ORD-${String(order.id).substring(0,8).toUpperCase()}</span></div>
          <div class="info-row"><span>Fecha:</span> <span>${new Date(reportData.fecha).toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric' })}</span></div>
          <div class="info-row"><span>Placa:</span> <span>${order.placa}</span></div>
        </div>
        <div class="info-block">
          <h3>Vehículo</h3>
          <div class="info-row"><span>Marca:</span> <span>${order.marca}</span></div>
          <div class="info-row"><span>Modelo:</span> <span>${order.modelo}</span></div>
          <div class="info-row"><span>Kilometraje:</span> <span>${order.kilometraje ? fmt(order.kilometraje) + ' KM' : 'N/A'}</span></div>
        </div>
      </div>

      ${obsAprobada ? `
      <div class="section-header">Observación General</div>
      <p style="padding: 10px 12px; background: #eff6ff; border-left: 3px solid #2563eb; border-radius: 6px; white-space: pre-wrap;">${escHtml(obsAprobadaTexto)}</p>` : ''}

      <div class="section-header">Resultados de la Revisión</div>
      <table>
        <thead>
          <tr>
            <th>#</th><th>Descripción / Sistema</th><th style="text-align: center">Estado</th><th style="text-align: center">Repuesto</th><th style="text-align: center">Reparación</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>

      ${reportData.scannerCodes?.filter(c => c.code).length > 0 ? `
        <div class="section-header">Códigos de Avería (Escáner)</div>
        <table>
          <thead>
            <tr><th style="width: 90px">Código</th><th>Descripción de la falla</th></tr>
          </thead>
          <tbody>
            ${reportData.scannerCodes.filter(c => c.code).map(c => `
              <tr>
                <td style="font-family: monospace; font-weight: 700; color: #b91c1c">${c.prefix}${c.code}</td>
                <td>${c.description || '—'}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
        <p style="font-size: 10px; color: #94a3b8; margin-top: -6px; margin-bottom: 12px;">Códigos de diagnóstico obtenidos por escáner. Solo informativo, no representa ningún valor cotizado.</p>
      ` : ''}

      ${(() => {
        // Todas las fotos adjuntas a la orden van en el reporte — no solo las
        // de "hallazgo" (las que el técnico toma al marcar un ítem como
        // Malo). Antes se filtraban las que no tenían descripción (fotos de
        // recepción u otras subidas sueltas), y esas simplemente no
        // aparecían nunca en el PDF descargado.
        const todasLasFotos = fotos;
        if (todasLasFotos.length === 0) return '';
        // La foto del escáner (códigos de avería) va aparte y a ancho completo
        // para que los códigos se lean bien; el resto, en la cuadrícula chica.
        const fotosEscaner = todasLasFotos.filter(f => f?.tipo === 'escaner');
        const fotosGenerales = todasLasFotos.filter(f => f?.tipo !== 'escaner');
        return `
        ${fotosEscaner.length > 0 ? `
        <div class="section-header">Escáner — Códigos de Avería</div>
        ${fotosEscaner.map(f => `
          <div style="margin-bottom: 16px; page-break-inside: avoid;">
            <img src="${fotoSrc(f)}" style="width: 100%; max-height: 620px; object-fit: contain; border-radius: 6px; border: 1px solid #e2e8f0; background: #f8fafc;" />
          </div>
        `).join('')}` : ''}
        ${fotosGenerales.length > 0 ? `
        <div class="section-header">Fotos de la Orden</div>
        <div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 12px; margin-bottom: 16px;">
          ${fotosGenerales.map(f => `
            <div>
              <img src="${fotoSrc(f)}" style="width: 100%; height: 130px; object-fit: cover; border-radius: 6px; border: 1px solid #e2e8f0;" />
              ${fotoDesc(f) ? `<div style="font-size: 10px; color: #64748b; text-align: center; margin-top: 4px;">${fotoDesc(f)}</div>` : ''}
            </div>
          `).join('')}
        </div>` : ''}
        `;
      })()}

      ${order.servicios ? `<div class="section-header">Servicios Solicitados</div><p style="padding: 10px; background: #f8fafc; border-radius: 6px; margin-bottom: 12px;">${order.servicios}</p>` : ''}
      ${order.notas ? `<div class="section-header">Notas y Observaciones</div><p style="padding: 10px; background: #fffbeb; border-radius: 6px; color: #92400e;">${order.notas}</p>` : ''}
      ${disclaimerHtml}
    `);
  };

  const printQuote = (forcedTitle = null) => {
    const sub = totals.sub, iva = totals.iva, total = totals.total;
    const mainTitle = forcedTitle || ((order.estado === 'Entregado' || order.estado === 'Ingresos Rápidos') ? 'CUENTA DE COBRO' : 'COTIZACIÓN');
    // Los dos modos de agrupación (prioridad / categoría) son mutuamente
    // excluyentes — si ninguno está activo, o es una cuenta de cobro, se
    // imprime como lista plana sin agrupar.
    const groupMode = mainTitle === 'CUENTA DE COBRO' ? null
      : agrupaSistema && quoteItems.some(it => ordenSistemas.includes(it.categoria)) ? 'sistema'
      : (porPrioridadAntigua && showPriority) ? 'prioridad'
      : categoriaActiva ? 'categoria' : null;
    // La columna extra solo existe al agrupar por prioridad o categoría.
    const columnaExtra = groupMode === 'prioridad' || groupMode === 'categoria';
    const isCuentaCobro = !groupMode;
    const prioOrder = ['urgente', 'plazo_medio', 'plazo_largo'];
    const prioMap = {
      urgente:     { label: 'Urgente',     color: '#ef4444', bg: '#fef2f2', headerBg: '#fee2e2' },
      plazo_medio: { label: 'Plazo Medio', color: '#d97706', bg: '#fffbeb', headerBg: '#fef3c7' },
      plazo_largo: { label: 'Plazo Largo', color: '#059669', bg: '#f0fdf4', headerBg: '#dcfce7' },
    };
    // La categoría es un texto libre (viene del reporte técnico: "Frenos",
    // "Suspensión", etc.), no un set fijo de 3 valores como la prioridad —
    // así que el color de cada grupo se asigna por orden de aparición en
    // vez de un mapa fijo.
    const catPalette = [
      { color: '#6366f1', bg: '#eef2ff', headerBg: '#e0e7ff' },
      { color: '#0ea5e9', bg: '#f0f9ff', headerBg: '#e0f2fe' },
      { color: '#10b981', bg: '#f0fdf4', headerBg: '#dcfce7' },
      { color: '#f59e0b', bg: '#fffbeb', headerBg: '#fef3c7' },
      { color: '#ef4444', bg: '#fef2f2', headerBg: '#fee2e2' },
      { color: '#8b5cf6', bg: '#f5f3ff', headerBg: '#ede9fe' },
      { color: '#ec4899', bg: '#fdf2f8', headerBg: '#fce7f3' },
      { color: '#14b8a6', bg: '#f0fdfa', headerBg: '#ccfbf1' },
    ];

    let rows = '';
    let globalNum = 1;

    if (isCuentaCobro) {
      // Cuenta de cobro (o ningún agrupamiento activo): lista plana
      rows = quoteItems.map((it, i) => {
        const lineTotal = precioEfectivo(it) * it.cantidad;
        const lineIva = it.aplicaIva ? lineTotal * 0.19 : 0;
        return `
          <tr>
            <td class="col-num">${i + 1}</td>
            <td class="col-desc">${it.descripcion}</td>
            <td style="text-align:center">${it.cantidad}</td>
            <td class="col-price">$${fmt(precioEfectivo(it))} COP</td>
            <td class="col-iva">${lineIva > 0 ? '$' + fmt(lineIva) + ' COP' : '—'}</td>
            <td class="col-total">$${fmt(Math.round(lineTotal + lineIva))} COP</td>
          </tr>`;
      }).join('');
    } else if (groupMode === 'prioridad') {
      // Cotización: agrupada por prioridad, con encabezados y subtotales
      const sortedItems = [...quoteItems].sort((a, b) =>
        prioOrder.indexOf(a.prioridad || 'urgente') - prioOrder.indexOf(b.prioridad || 'urgente')
      );
      prioOrder.forEach(prioKey => {
        const group = sortedItems.filter(it => (it.prioridad || 'urgente') === prioKey);
        if (group.length === 0) return;
        const p = prioMap[prioKey];
        const groupTotal = group.reduce((acc, it) => {
          const lt = precioEfectivo(it) * it.cantidad;
          return acc + (it.aplicaIva ? lt * 1.19 : lt);
        }, 0);
        rows += `<tr><td colspan="7" style="background:${p.headerBg};color:${p.color};font-weight:800;font-size:0.85rem;padding:6px 10px;letter-spacing:0.03em">${p.label}</td></tr>`;
        group.forEach(it => {
          const lineTotal = precioEfectivo(it) * it.cantidad;
          const lineIva = it.aplicaIva ? lineTotal * 0.19 : 0;
          rows += `
            <tr>
              <td class="col-num">${globalNum++}</td>
              <td class="col-desc">${it.descripcion}</td>
              <td style="text-align:center"><span style="font-size:0.78rem;font-weight:700;padding:2px 8px;border-radius:6px;background:${p.bg};color:${p.color}">${p.label}</span></td>
              <td style="text-align:center">${it.cantidad}</td>
              <td class="col-price">$${fmt(precioEfectivo(it))} COP</td>
              <td class="col-iva">${lineIva > 0 ? '$' + fmt(lineIva) + ' COP' : '—'}</td>
              <td class="col-total">$${fmt(Math.round(lineTotal + lineIva))} COP</td>
            </tr>`;
        });
        rows += `<tr style="background:${p.headerBg}"><td colspan="6" style="text-align:right;font-weight:700;font-size:0.85rem;color:${p.color};padding:5px 10px">Subtotal ${p.label}:</td><td class="col-total" style="font-weight:800;color:${p.color}">$${fmt(Math.round(groupTotal))} COP</td></tr>`;
      });
    } else if (groupMode === 'sistema') {
      // Cotización: agrupada por sistema, en el orden de reparación sugerido
      agruparPorSistema(quoteItems, ordenSistemas).forEach((g, gi) => {
        const p = catPalette[gi % catPalette.length];
        const nombre = `${g.posicion ? `${g.posicion}. ` : ''}${escHtml(g.sistema)}`;
        const groupTotal = g.entradas.reduce((acc, { it }) => {
          const lt = precioEfectivo(it) * it.cantidad;
          return acc + (it.aplicaIva ? lt * 1.19 : lt);
        }, 0);
        rows += `<tr><td colspan="6" style="background:${p.headerBg};color:${p.color};font-weight:800;font-size:0.9rem;padding:6px 10px">${nombre}</td></tr>`;
        g.entradas.forEach(({ it }) => {
          const lineTotal = precioEfectivo(it) * it.cantidad;
          const lineIva = it.aplicaIva ? lineTotal * 0.19 : 0;
          rows += `
            <tr>
              <td class="col-num">${globalNum++}</td>
              <td class="col-desc">${it.descripcion}</td>
              <td style="text-align:center">${it.cantidad}</td>
              <td class="col-price">$${fmt(precioEfectivo(it))} COP</td>
              <td class="col-iva">${lineIva > 0 ? '$' + fmt(lineIva) + ' COP' : '—'}</td>
              <td class="col-total">$${fmt(Math.round(lineTotal + lineIva))} COP</td>
            </tr>`;
        });
        rows += `<tr style="background:${p.headerBg}"><td colspan="5" style="text-align:right;font-weight:700;font-size:0.85rem;color:${p.color};padding:5px 10px">Subtotal ${escHtml(g.sistema)}:</td><td class="col-total" style="font-weight:800;color:${p.color}">$${fmt(Math.round(groupTotal))} COP</td></tr>`;
      });
    } else {
      // Cotización: agrupada por categoría (Frenos, Suspensión, etc.)
      const categorias = [];
      quoteItems.forEach(it => {
        const c = it.categoria || 'Sin categoría';
        if (!categorias.includes(c)) categorias.push(c);
      });
      categorias.forEach((catName, ci) => {
        const group = quoteItems.filter(it => (it.categoria || 'Sin categoría') === catName);
        if (group.length === 0) return;
        const p = catPalette[ci % catPalette.length];
        const groupTotal = group.reduce((acc, it) => {
          const lt = precioEfectivo(it) * it.cantidad;
          return acc + (it.aplicaIva ? lt * 1.19 : lt);
        }, 0);
        rows += `<tr><td colspan="7" style="background:${p.headerBg};color:${p.color};font-weight:800;font-size:0.85rem;padding:6px 10px;letter-spacing:0.03em">${catName}</td></tr>`;
        group.forEach(it => {
          const lineTotal = precioEfectivo(it) * it.cantidad;
          const lineIva = it.aplicaIva ? lineTotal * 0.19 : 0;
          rows += `
            <tr>
              <td class="col-num">${globalNum++}</td>
              <td class="col-desc">${it.descripcion}</td>
              <td style="text-align:center"><span style="font-size:0.78rem;font-weight:700;padding:2px 8px;border-radius:6px;background:${p.bg};color:${p.color}">${catName}</span></td>
              <td style="text-align:center">${it.cantidad}</td>
              <td class="col-price">$${fmt(precioEfectivo(it))} COP</td>
              <td class="col-iva">${lineIva > 0 ? '$' + fmt(lineIva) + ' COP' : '—'}</td>
              <td class="col-total">$${fmt(Math.round(lineTotal + lineIva))} COP</td>
            </tr>`;
        });
        rows += `<tr style="background:${p.headerBg}"><td colspan="6" style="text-align:right;font-weight:700;font-size:0.85rem;color:${p.color};padding:5px 10px">Subtotal ${catName}:</td><td class="col-total" style="font-weight:800;color:${p.color}">$${fmt(Math.round(groupTotal))} COP</td></tr>`;
      });
    }
    printWindow(`${mainTitle} ${order.placa}`, `
      <div class="header-title">${mainTitle}</div>
      
      <div class="section-header">Información de la Orden</div>
      <div style="margin-bottom: 24px">
        <div class="info-row" style="width: 300px"><span>Número de Orden:</span> <span>COT-${String(order.id).substring(0,8).toUpperCase()}</span></div>
        <div class="info-row" style="width: 300px"><span>Fecha de Emisión:</span> <span>${new Date().toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric' })}</span></div>
        <div class="info-row" style="width: 300px"><span>Estado:</span> <span>${order.estado}</span></div>
      </div>

      <div class="info-grid">
        <div class="info-block">
          <h3>Datos del Cliente</h3>
          <div class="info-row"><span>Nombre:</span> <span>${order.cliente}</span></div>
          ${order.documento ? `<div class="info-row"><span>CC / NIT:</span> <span>${order.documento}</span></div>` : ''}
          <div class="info-row"><span>Teléfono:</span> <span>${order.telefono}</span></div>
          <div class="info-row"><span>Email:</span> <span>${order.correo || 'N/A'}</span></div>
        </div>
        <div class="info-block">
          <h3>Datos del Vehículo</h3>
          <div class="info-row"><span>Marca/Modelo:</span> <span>${order.marca} ${order.modelo}</span></div>
          <div class="info-row"><span>Placa:</span> <span>${order.placa}</span></div>
          <div class="info-row"><span>Año:</span> <span>${order.anio}</span></div>
        </div>
      </div>

      ${mainTitle === 'COTIZACIÓN' && reportData?.reprobarDespues ? `
      <div style="margin: 0 0 18px; padding: 12px 16px; background: #fefce8; border: 1px solid #facc15; border-left: 6px solid #eab308; border-radius: 8px; page-break-inside: avoid;">
        <div style="font-size: 13px; font-weight: 700; color: #854d0e; margin-bottom: 4px;">Observación técnica</div>
        <div style="font-size: 12.5px; color: #422006; line-height: 1.55;">
          Esto es lo primero que se debe corregir en el vehículo. Una vez corregido esto, se vuelve a verificar el correcto funcionamiento. Pueden salir adicionales después de esta reparación.
        </div>
      </div>` : ''}

      ${obsAprobada ? `
      <div style="margin: 0 0 18px; padding: 12px 16px; background: #eff6ff; border: 1px solid #bfdbfe; border-left: 6px solid #2563eb; border-radius: 8px; page-break-inside: avoid;">
        <div style="font-size: 13px; font-weight: 700; color: #1e40af; margin-bottom: 4px;">Observación general</div>
        <div style="font-size: 12.5px; color: #1e293b; line-height: 1.55; white-space: pre-wrap;">${escHtml(obsAprobadaTexto)}</div>
      </div>` : ''}

      ${groupMode === 'sistema' ? `
      <div style="margin: 0 0 18px; padding: 12px 16px; background: #f0fdf4; border: 1px solid #bbf7d0; border-left: 6px solid #16a34a; border-radius: 8px; page-break-inside: avoid;">
        <div style="font-size: 13px; font-weight: 700; color: #166534; margin-bottom: 4px;">Orden de reparación sugerido</div>
        <div style="font-size: 12.5px; color: #14532d; line-height: 1.55;">${TEXTO_ORDEN}</div>
      </div>` : ''}

      <div class="section-header">Servicios Cotizados</div>
      <table>
        <thead>
          <tr>
            <th>#</th><th>Descripción</th>${columnaExtra ? `<th style="text-align:center">${groupMode === 'prioridad' ? 'Prioridad' : 'Categoría'}</th>` : ''}<th style="text-align:center">Cant.</th><th style="text-align:right">Precio Unit.</th><th style="text-align:right">IVA</th><th style="text-align:right">Total</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>

      <div class="totals-container">
        <div class="total-row"><span>Subtotal:</span> <span>$${fmt(sub)} COP</span></div>
        <div class="total-row"><span>IVA (19%):</span> <span>$${fmt(iva)} COP</span></div>
        <div class="total-row final"><span>TOTAL:</span> <span>$${fmt(total)} COP</span></div>
      </div>
      
      ${order.notasEntrega || notasEntrega ? `
        <div style="margin-top: 32px; padding: 16px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px;">
          <h3 style="font-size: 10px; text-transform: uppercase; color: #64748b; margin-bottom: 8px; font-weight: 700;">Notas y Garantía</h3>
          <p style="font-size: 11px; line-height: 1.6; color: #1e293b;">${order.notasEntrega || notasEntrega}</p>
        </div>
      ` : ''}
      
      ${order.servicios ? `
        <div class="section-header">Servicios Solicitados</div>
        <p style="padding: 10px; background: #f8fafc; border-radius: 6px; margin-bottom: 12px; font-size: 11px;">${order.servicios}</p>
      ` : ''}
      
      ${order.notas ? `
        <div class="section-header">Notas de Recepción</div>
        <p style="padding: 10px; border: 1px solid #e2e8f0; border-radius: 6px; color: #475569; font-size: 11px;">${order.notas}</p>
      ` : ''}

      ${disclaimerHtml}

      <div style="margin-top: 60px; border-top: 1px solid #e2e8f0; padding-top: 20px; font-size: 10px; color: #94a3b8; text-align: center;">
        Esta es una representación física de un documento digital. Generado por AppTaller2.
      </div>
    `);
  };

  // Marca/desmarca la causa del desgaste (bajo nivel / rayado / cristalizado) de un ítem del reporte.
  const toggleDesgasteReporte = (idx, causa) => {
    const nr = { ...reportData, items: [...reportData.items] };
    const actual = desgasteLista(nr.items[idx]);
    const nueva = actual.includes(causa) ? actual.filter(c => c !== causa) : [...actual, causa];
    nr.items[idx] = { ...nr.items[idx], desgaste: DESGASTE_OPCIONES.map(o => o.key).filter(k => nueva.includes(k)) };
    setReportData(nr);
  };

  const handleReportPrice = (idx, field, val) => {
    if (field === 'valorRepuesto' && estimadoAplicado[idx]) setEstimadoAplicado(prev => { const n = { ...prev }; delete n[idx]; return n; });
    const nr = { ...reportData, items: [...reportData.items] };
    nr.items[idx][field] = val;
    setReportData(nr);
  };

  // ── Estimados de repuestos desde el historial ──────────────────────────
  // Para cada repuesto del reporte que aún no tiene precio, busca el mismo
  // repuesto en cotizaciones anteriores y propone un valor (mediana) y un
  // rango. Va de lo más parecido a lo más general: este mismo vehículo →
  // mismo modelo → misma marca → otras marcas. Solo es una sugerencia: nada
  // se llena hasta que el admin marca cuáles aplicar.
  const [showEstimados, setShowEstimados] = useState(false);
  const [estimadosLoading, setEstimadosLoading] = useState(false);
  const [estimados, setEstimados] = useState([]);
  const [estimadoSel, setEstimadoSel] = useState({});
  const [estimadoAplicado, setEstimadoAplicado] = useState({}); // idx -> true: casilla llenada con un estimado

  const calcEstimados = (todas) => {
    const norm = (t) => (t || '').toString().toLowerCase().trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const placa = norm(order.placa), marca = norm(order.marca), modelo = norm(order.modelo);

    // Cruce por palabras (no por texto exacto): "Pastillas Del." coincide con
    // "Pastillas delanteras", "pastillas de freno delanteras", "Repuesto:
    // Pastillas Del."... Se normalizan abreviaturas (del/tras/izq/der), se
    // ignoran artículos y se comparan las raíces de las palabras (singular/
    // plural, masculino/femenino). Una descripción coincide si contiene TODAS
    // las palabras importantes del repuesto buscado.
    const ABREV = { del: 'delantera', delan: 'delantera', tras: 'trasera', izq: 'izquierda', der: 'derecha' };
    const VACIAS = new Set(['de', 'la', 'el', 'los', 'las', 'y', 'e', 'en', 'para', 'con', 'un', 'una', 'repuesto', 'repuestos']);
    const raiz = (w) => w.replace(/[aeiouxs]+$/, '');
    const palabras = (t) => norm(t).replace(/[^a-z0-9]+/g, ' ').split(' ')
      .filter(w => w && !VACIAS.has(w))
      .map(w => raiz(ABREV[w] || w))
      .filter(w => w.length >= 3 || /\d/.test(w));
    const mismaPalabra = (a, b) => a === b || (Math.min(a.length, b.length) >= 5 && (a.startsWith(b) || b.startsWith(a)));
    const contieneTodas = (buscadas, texto) => buscadas.length > 0 && buscadas.every(b => texto.some(t => mismaPalabra(b, t)));
    // Líneas de mano de obra / reparación / insumos no son precios de repuesto.
    const esOtroConcepto = (d) => /mano de obra|^reparacion|^insumo|diagnostico/.test(d);

    const hist = [];
    (todas || []).forEach(o => {
      if (String(o.id) === String(order.id)) return;
      (o.quotes || []).forEach(q => {
        if (q.slot === 2) return; // el borrador privado no es historial real
        (q.items || []).forEach(qi => {
          const precio = parseFloat(qi.precio) || 0;
          const d = norm(qi.descripcion);
          if (precio > 0 && d && !esOtroConcepto(d)) hist.push({ o, d, palabras: palabras(qi.descripcion), precio, fecha: q.fecha || o.fecha });
        });
      });
    });
    const mediana = (arr) => { const a = [...arr].sort((x, y) => x - y); const m = Math.floor(a.length / 2); return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
    const rows = [];
    (reportData?.items || []).forEach((it, idx) => {
      if (!it.requiereRepuesto || it.state === 'Necesario' || it.state === 'Realizar') return;
      if (parseFloat(it.valorRepuesto) > 0) return;
      const buscadas = palabras(it.item);
      const coinciden = hist.filter(h => contieneTodas(buscadas, h.palabras));
      const niveles = [
        ['Mismo vehículo', 1, placa ? coinciden.filter(h => norm(h.o.placa) === placa) : []],
        ['Mismo modelo', 2, marca ? coinciden.filter(h => norm(h.o.marca) === marca && norm(h.o.modelo) === modelo) : []],
        ['Misma marca', 3, marca ? coinciden.filter(h => norm(h.o.marca) === marca) : []],
        ['Otras marcas', 4, coinciden],
      ];
      const [origen, nivel, datos] = niveles.find(([, , d]) => d.length > 0) || [null, 0, []];
      if (!datos.length) { rows.push({ idx, item: it.item, sinDatos: true }); return; }
      const precios = datos.map(d => d.precio);
      const fechas = datos.map(d => new Date(d.fecha || 0)).sort((a, b) => b - a);
      rows.push({
        idx, item: it.item, origen, nivel, n: datos.length,
        sugerido: Math.round(mediana(precios) / 1000) * 1000,
        min: Math.min(...precios), max: Math.max(...precios),
        ultima: fechas[0] && fechas[0].getTime() ? fechas[0] : null,
      });
    });
    return rows;
  };

  const openEstimados = async () => {
    setShowEstimados(true);
    let todas = priceLookupOrders;
    if (todas === null) {
      setEstimadosLoading(true);
      try {
        const data = await fetchOrdersResumen();
        todas = Array.isArray(data) ? data : [];
        setPriceLookupOrders(todas);
      } catch (e) {
        console.error(e);
        todas = [];
      } finally {
        setEstimadosLoading(false);
      }
    }
    const rows = calcEstimados(todas);
    setEstimados(rows);
    // Marcados de entrada solo los del mismo vehículo o modelo; el resto lo decide el admin.
    setEstimadoSel(Object.fromEntries(rows.filter(r => !r.sinDatos && r.nivel <= 2).map(r => [r.idx, true])));
  };

  const aplicarEstimados = () => {
    const nr = { ...reportData, items: [...reportData.items] };
    const marcados = {};
    estimados.forEach(r => {
      if (r.sinDatos || !estimadoSel[r.idx]) return;
      nr.items[r.idx] = { ...nr.items[r.idx], valorRepuesto: String(r.sugerido) };
      marcados[r.idx] = true;
    });
    if (!Object.keys(marcados).length) return;
    setReportData(nr);
    setEstimadoAplicado(prev => ({ ...prev, ...marcados }));
    setShowEstimados(false);
    showStatus(`${Object.keys(marcados).length} estimado(s) aplicado(s)`);
  };

  const saveReport = async () => {
    if (!reportData) return;
    await fetch(`${API_URL}/reports/${reportData.id}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(reportData)
    });
    showStatus('Precios del reporte actualizados');
  };

  // Guarda o crea la cotización de un slot, devolviendo el id real de la fila
  // usada. Nunca vuelve a crear una fila nueva una vez que ya se creó una en
  // esta sesión para ese slot (eso era el bug: cada "Guardar Borrador"
  // posterior hacía POST otra vez en vez de PUT, dejando la edición más
  // reciente huérfana en una cotización que nadie volvía a leer). Siempre
  // manda "slot" en el payload: si no lo hiciéramos, una cotización nueva del
  // slot 2 quedaría sin marcar y getQuoteSlot() la confundiría con la del
  // slot 1 la próxima vez que se cargue la orden.
  const persistQuote = async (slot = activeSlot, extra = {}) => {
    const id = quotes[slot]?.id;
    const items = quotes[slot]?.items || [];
    const payload = { orderId: order.id, items, slot, fecha: new Date().toISOString(), ...extra };
    let res;
    if (id) {
      res = await fetch(`${API_URL}/quotes/${id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
      });
    } else {
      res = await fetch(`${API_URL}/quotes`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
      });
    }
    if (!res.ok) throw new Error('El servidor rechazó el guardado de la cotización');
    const saved = await res.json();
    setQuotes(prev => ({ ...prev, [slot]: { ...prev[slot], id: saved.id, autorizada: saved.autorizada || false } }));
    return saved;
  };

  const saveQuote = async () => {
    setSavingQuote(true);
    try {
      await persistQuote(activeSlot);
      showStatus('Cotización guardada exitosamente');
      onUpdate && onUpdate();
    } catch (e) {
      console.error(e);
      showStatus('Error al guardar el borrador. Verifica tu conexión e intenta de nuevo.', 'error');
      throw e;
    } finally {
      setSavingQuote(false);
    }
  };

  const doDeliver = async () => {
    try {
      // Primero guardamos las cotizaciones (las 2, si existen) para asegurar
      // que las estadísticas se actualicen y no se pierdan ediciones sin
      // guardar del slot que no estaba activo.
      await persistQuote(1);
      if (quotes[2]) await persistQuote(2);

      const res = await fetch(`${API_URL}/orders/${order.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          estado: 'Entregado',
          fechaEntrega: new Date().toISOString(),
          metodoPago,
          notasEntrega
        })
      });
      if (!res.ok) throw new Error('El servidor rechazó la entrega');

      onUpdate && onUpdate();
      onClose();
    } catch (e) {
      console.error(e);
      setShowConfirm(false);
      showStatus('Error al entregar el vehículo. Intenta de nuevo.', 'error');
    }
  };

  const transferToQuote = () => {
    if (!reportData || !reportData.items) return;
    const newItems = [];
    reportData.items.forEach(it => {
      const mO = parseFloat(it.manoObra) || 0;
      const vRep = parseFloat(it.valorReparacion) || 0;
      const vRepuesto = parseFloat(it.valorRepuesto) || 0;
      const cRepuesto = parseInt(it.cantidadRepuesto) || 1;

      const prio = it.prioridad || 'urgente';
      const cat = it.category || 'Otros';
      // Pastillas/discos: la causa del desgaste viaja a la cotización para que el cliente la vea.
      const causa = desgasteTxt(it) ? ` (${desgasteTxt(it)})` : '';
      if (it.category === 'Insumos' && (it.state === 'Necesario' || !it.state)) {
        newItems.push({ descripcion: `Insumo: ${it.item}`, cantidad: parseInt(it.cantidad) || 1, precio: 0, aplicaIva: false, prioridad: prio, categoria: cat });
      } else if (it.category === 'Servicios Especializados' && (it.state === 'Realizar' || !it.state)) {
        const desc = it.item === 'Diagnostico Profundo en' ? `Diagnóstico Profundo (${it.area || 'General'})` : it.item;
        newItems.push({ descripcion: desc, cantidad: 1, precio: mO, aplicaIva: false, prioridad: prio, categoria: cat });
      } else {
        // Se transfiere la línea aunque el técnico no le haya puesto precio
        // todavía (queda en $0 en la cotización) — así ningún ítem marcado
        // como necesario desaparece silenciosamente solo por no tener valor.
        if (it.state && it.state !== 'Bueno') newItems.push({ descripcion: `Mano de obra: ${it.item}${causa}`, cantidad: 1, precio: mO, aplicaIva: false, prioridad: prio, categoria: cat });
        if (it.recibeReparacion) newItems.push({ descripcion: `Reparación: ${it.item}${causa}`, cantidad: 1, precio: vRep, aplicaIva: false, prioridad: prio, categoria: cat });
        if (it.requiereRepuesto) newItems.push({ descripcion: `Repuesto: ${it.item}${causa}`, cantidad: cRepuesto, precio: vRepuesto, aplicaIva: false, prioridad: prio, categoria: cat });
      }
    });

    if (newItems.length > 0) {
      const current = quoteItems.filter(q => q.descripcion.trim() !== '' || q.precio > 0);
      setQuoteItems([...current, ...newItems]);
      setActiveTab('cotizacion');
      showStatus('Valores transferidos a la cotización', 'success');
    } else {
      showStatus('No hay valores mayores a $0 para transferir', 'warning');
    }
  };

  const calcTotals = () => {
    let sub = 0, iva = 0;
    quoteItems.forEach(it => {
      const lt = precioEfectivo(it) * it.cantidad;
      sub += lt;
      if (it.aplicaIva) iva += lt * 0.19;
    });
    return { sub, iva, total: Math.round(sub + iva) };
  };
  const totals = calcTotals();
  const categoriasDisponibles = [...new Set([
    ...REPORT_CATEGORIES,
    ...(reportData?.items || []).map(i => i.category),
    ...[1, 2].flatMap(n => (quotes[n]?.items || []).map(i => i.categoria)),
    categoriaNueva,
  ].filter(Boolean))];

  const stateColor = { Bueno: '#34d399', Regular: '#fbbf24', Malo: '#f87171' };

  const [pdfs, setPdfs] = useState(order.pdfs || []);
  const [uploadingPdf, setUploadingPdf] = useState(false);
  const pdfInputRef = useRef(null);

  const uploadPdf = async (file) => {
    if (!file) return;
    setUploadingPdf(true);
    const fd = new FormData();
    fd.append('pdf', file);
    try {
      const res = await fetch(`${BACKEND_URL}/api/orders/${order.id}/pdfs`, { method: 'POST', body: fd });
      if (!res.ok) throw new Error(await res.text());
      const newPdf = await res.json();
      setPdfs(prev => [...prev, newPdf]);
    } catch (e) {
      alert('Error al subir el PDF: ' + e.message);
    } finally {
      setUploadingPdf(false);
    }
  };

  const deletePdf = async (pdf) => {
    if (!window.confirm(`¿Eliminar "${pdf.originalName}"?`)) return;
    await fetch(`${BACKEND_URL}/api/orders/${order.id}/pdfs/${pdf.id}`, { method: 'DELETE' });
    setPdfs(prev => prev.filter(p => p.id !== pdf.id));
  };

  const tabs = [
    { id: 'info', label: 'Información' },
    { id: 'reporte', label: 'Reporte Técnico' },
    { id: 'cotizacion', label: 'Cotización' },
    { id: 'pdfs', label: `Documentos${pdfs.length ? ` (${pdfs.length})` : ''}` },
  ];

  return (<>
    <div className="modal-overlay">
      <div className="modal-box" style={{ maxWidth: 960 }}>
        <button onClick={onClose} className="hide-on-print"
          style={{ position: 'absolute', top: '1.25rem', right: '1.25rem', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)' }}>
          <X size={22} />
        </button>

        {/* Header */}
        <div style={{ marginBottom: '1.25rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.25rem' }}>
            <span style={{ fontWeight: 800, fontSize: '1.4rem' }}>{order.placa}</span>
            <span className={`badge ${order.estado === 'Calidad' ? 'badge-green' : order.estado === 'Proceso' ? 'badge-yellow' : 'badge-blue'}`}>{order.estado}</span>
            {!fleetMode && (
              <button type="button" className="hide-on-print" title="Copia un enlace directo a esta orden (abre solo esta orden, rápido con internet lento)"
                onClick={async () => {
                  const url = `${window.location.origin}/orden/${order.id}?tab=${activeTab}`;
                  try { await navigator.clipboard.writeText(url); showStatus('Enlace copiado'); }
                  catch { window.prompt('Copia el enlace:', url); }
                }}
                style={{ background: 'none', border: '1px solid var(--border)', borderRadius: 6, padding: '0.2rem 0.55rem', cursor: 'pointer', color: 'var(--text-muted)', fontSize: '0.75rem' }}>
                Copiar enlace
              </button>
            )}
          </div>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>
            {order.marca} {order.modelo} {order.anio} &nbsp;·&nbsp;
            <span style={{ color: 'var(--text)' }}>{order.cliente}</span> &nbsp;·&nbsp;
            {order.telefono}
          </p>
        </div>

        {statusMsg.text && (
          <div className={`toast toast-${statusMsg.type} hide-on-print`}>{statusMsg.text}</div>
        )}

        <div className="tabs hide-on-print">
          {tabs.map(t => (
            <button key={t.id} className={`tab-btn ${activeTab === t.id ? 'active' : ''}`} onClick={() => setActiveTab(t.id)}>
              {t.label}
            </button>
          ))}
        </div>

        <div className="printable-content">

          {/* ── INFO TAB ── */}
          {activeTab === 'info' && (
            <div>
              {!fleetMode && <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginBottom: '1rem' }} className="hide-on-print">
                {isEditingInfo && (
                  <button 
                    onClick={() => { setIsEditingInfo(false); setEditedOrder({ ...order }); }}
                    className="btn-secondary"
                    style={{ padding: '0.4rem 0.8rem', fontSize: '0.8rem' }}
                  >
                    Cancelar
                  </button>
                )}
                <button 
                  onClick={() => isEditingInfo ? handleSaveInfo() : setIsEditingInfo(true)}
                  className={isEditingInfo ? 'btn-success' : 'btn-secondary'}
                  style={{ padding: '0.4rem 0.8rem', fontSize: '0.8rem' }}
                >
                  {isEditingInfo ? <><Save size={14} /> Guardar</> : <><Edit2 size={14} /> Editar</>}
                </button>
              </div>}

              <p className="section-title">Datos del Cliente</p>
              <div className="info-grid" style={{ marginBottom: '1.5rem' }}>
                {[
                  ['Cliente', 'cliente'],
                  ['CC / NIT', 'documento'],
                  ['Teléfono', 'telefono'],
                  ['Correo', 'correo'],
                ].map(([label, field]) => (
                  <div key={field} className="info-item">
                    <div className="info-label">{label}</div>
                    {isEditingInfo ? (
                      <input 
                        type="text" 
                        value={editedOrder[field] || ''} 
                        onChange={e => setEditedOrder({ ...editedOrder, [field]: e.target.value })}
                        className="price-input"
                        style={{ width: '100%', marginTop: '0.2rem' }}
                      />
                    ) : (
                      <div className="info-value">{order[field] || 'N/A'}</div>
                    )}
                  </div>
                ))}
                <div className="info-item">
                  <div className="info-label">Fecha Ingreso</div>
                  <div className="info-value">{order.fecha ? new Date(order.fecha).toLocaleDateString('es-CO') : 'N/A'}</div>
                </div>
              </div>

              <p className="section-title">Datos del Vehículo</p>
              <div className="info-grid" style={{ marginBottom: '1.5rem' }}>
                {[
                  ['Placa', 'placa'],
                  ['Marca', 'marca'],
                  ['Modelo', 'modelo'],
                  ['Año', 'anio'],
                  ['Kilometraje', 'kilometraje'],
                ].map(([label, field]) => (
                  <div key={field} className="info-item">
                    <div className="info-label">{label}</div>
                    {isEditingInfo ? (
                      <input 
                        type="text" 
                        value={editedOrder[field] || ''} 
                        onChange={e => setEditedOrder({ ...editedOrder, [field]: e.target.value })}
                        className="price-input"
                        style={{ width: '100%', marginTop: '0.2rem' }}
                      />
                    ) : (
                      <div className="info-value">{field === 'kilometraje' ? (order[field] ? `${fmt(order[field])} km` : 'N/A') : order[field]}</div>
                    )}
                  </div>
                ))}
                <div className="info-item">
                  <div className="info-label">Estado</div>
                  <div className="info-value">{order.estado}</div>
                </div>

                <div className="info-item" style={{ gridColumn: '1 / -1' }}>
                  <div className="info-label">Servicios a Realizar</div>
                  {isEditingInfo ? (
                    <textarea 
                      value={editedOrder.servicios || ''} 
                      onChange={e => setEditedOrder({ ...editedOrder, servicios: e.target.value })}
                      style={{ width: '100%', background: 'var(--bg)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 8, padding: '0.5rem', marginTop: '0.2rem', minHeight: '60px' }}
                    />
                  ) : (
                    <div className="info-value">{order.servicios || 'Ninguno'}</div>
                  )}
                </div>

                <div className="info-item" style={{ gridColumn: '1 / -1' }}>
                  <div className="info-label">Notas / Observaciones</div>
                  {isEditingInfo ? (
                    <textarea 
                      value={editedOrder.notas || ''} 
                      onChange={e => setEditedOrder({ ...editedOrder, notas: e.target.value })}
                      style={{ width: '100%', background: 'var(--bg)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 8, padding: '0.5rem', marginTop: '0.2rem', minHeight: '60px' }}
                    />
                  ) : (
                    <div className="info-value">{order.notas || 'Sin notas'}</div>
                  )}
                </div>
              </div>

              {/* Fotos de ingreso */}
              {(fotos.length > 0 || !fleetMode) && (
                <>
                  <p className="section-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <span><Camera size={12} style={{ display: 'inline', marginRight: 4 }} />Fotos de la Orden{fotosCargando ? ' — cargando...' : ''}</span>
                    {!fleetMode && <button type="button" className="btn-secondary hide-on-print" disabled={fotoBusy} onClick={() => pickFotos()}
                      style={{ fontSize: '0.75rem', padding: '0.25rem 0.7rem', display: 'inline-flex', alignItems: 'center', gap: '0.3rem', textTransform: 'none', letterSpacing: 0 }}>
                      <Plus size={12} /> Agregar fotos
                    </button>}
                  </p>
                  <input type="file" accept="image/*" ref={replaceInputRef} style={{ display: 'none' }}
                    onChange={e => { replaceFoto(e.target.files?.[0]); e.target.value = ''; }} />
                  <div className="img-grid" style={{ marginBottom: '1.5rem', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))' }}>
                    {fotos.map((f, i) => (
                      <div key={i}>
                        <img src={fotoSrc(f)} className="img-thumb" alt={`foto-${i}`}
                          onClick={() => setLightboxSrc(fotoSrc(f))}
                          title={fotoDesc(f) || 'Clic para ver en grande'} />
                        {fotoDesc(f) && <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '0.25rem', textAlign: 'center' }}>{fotoDesc(f)}</div>}
                        {!fleetMode && (
                          <div className="hide-on-print" style={{ display: 'flex', gap: '0.3rem', justifyContent: 'center', marginTop: '0.3rem' }}>
                            <button type="button" disabled={fotoBusy} title="Cambiar esta foto"
                              onClick={() => { replaceFotoIdx.current = i; replaceInputRef.current?.click(); }}
                              style={{ background: 'none', border: '1px solid var(--border)', borderRadius: 6, padding: '0.2rem 0.45rem', cursor: 'pointer', color: 'var(--text-muted)', fontSize: '0.72rem', display: 'inline-flex', alignItems: 'center', gap: '0.2rem' }}>
                              <Camera size={11} /> Cambiar
                            </button>
                            <button type="button" disabled={fotoBusy} title="Borrar esta foto" onClick={() => deleteFoto(i)}
                              style={{ background: 'none', border: '1px solid rgba(239,68,68,0.4)', borderRadius: 6, padding: '0.2rem 0.45rem', cursor: 'pointer', color: '#ef4444', fontSize: '0.72rem', display: 'inline-flex', alignItems: 'center' }}>
                              <Trash2 size={11} />
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              )}

              {!fleetMode && <div className="hide-on-print" style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', marginTop: '1.5rem' }}>
                <button onClick={() => setShowConfirm(true)} className="btn-success" style={{ marginLeft: 'auto' }}>
                  <CheckCircle size={16} /> Entregar Vehículo
                </button>
              </div>}
            </div>
          )}

          {/* ── REPORTE TAB ── */}
          <input type="file" accept="image/*" multiple ref={addInputRef} style={{ display: 'none' }}
            onChange={e => { addFotos(e.target.files); e.target.value = ''; }} />
          {activeTab === 'reporte' && (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' }}>
                <p className="section-title" style={{ margin: 0 }}>Reporte Técnico del Técnico</p>
                {!fleetMode && <div className="hide-on-print" style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <button className="btn-secondary" style={{ fontSize: '0.82rem', padding: '0.4rem 0.9rem', display: 'flex', alignItems: 'center', gap: '0.4rem' }}
                    onClick={openEstimados} title="Busca en el historial los repuestos que aún no tienen precio">
                    <Search size={14} /> Sugerir estimados
                  </button>
                  <button className="btn-primary" style={{ fontSize: '0.82rem', padding: '0.4rem 0.9rem', display: 'flex', alignItems: 'center', gap: '0.4rem' }}
                    onClick={() => setShowAddItem(v => !v)}>
                    <Plus size={14} /> Añadir ítem
                  </button>
                </div>}
              </div>

              {/* Estimados de repuestos (desde el historial) */}
              {showEstimados && !fleetMode && (
                <div className="hide-on-print" style={{ marginBottom: '1rem', padding: '0.85rem 1rem', border: '1px solid var(--border)', borderRadius: 10, background: 'var(--bg)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
                    <span style={{ fontSize: '0.88rem', fontWeight: 600 }}>Estimados</span>
                    <button onClick={() => setShowEstimados(false)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex' }}><X size={15} /></button>
                  </div>
                  {estimadosLoading && <p style={{ color: 'var(--text-muted)', fontSize: '0.82rem' }}>Buscando...</p>}
                  {!estimadosLoading && estimados.length === 0 && (
                    <p style={{ color: 'var(--text-muted)', fontSize: '0.82rem' }}>No hay repuestos sin precio.</p>
                  )}
                  {!estimadosLoading && estimados.length > 0 && (
                    <>
                      <div style={{ display: 'flex', flexDirection: 'column' }}>
                        {estimados.map(r => (
                          <label key={r.idx} style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', padding: '0.5rem 0', borderTop: '1px solid var(--border)', cursor: r.sinDatos ? 'default' : 'pointer', opacity: r.sinDatos ? 0.55 : 1 }}>
                            <input type="checkbox" disabled={r.sinDatos} checked={!!estimadoSel[r.idx]} onChange={e => setEstimadoSel(prev => ({ ...prev, [r.idx]: e.target.checked }))} style={{ width: 16, height: 16 }} />
                            <span style={{ flex: 1, minWidth: 0 }}>
                              <span style={{ fontSize: '0.88rem' }}>{r.item}</span>
                              <span style={{ display: 'block', fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                                {r.sinDatos ? 'Sin historial' : `${r.origen} · ${r.n} trab.${r.n > 1 ? ` · $${fmt(r.min)} – $${fmt(r.max)}` : ''}${r.ultima ? ` · ${r.ultima.toLocaleDateString('es-CO', { month: 'short', year: 'numeric' }).replace(' de ', ' ')}` : ''}`}
                              </span>
                            </span>
                            {!r.sinDatos && <span style={{ fontWeight: 600, fontSize: '0.92rem', whiteSpace: 'nowrap' }}>${fmt(r.sugerido)}</span>}
                          </label>
                        ))}
                      </div>
                      <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.6rem', paddingTop: '0.6rem', borderTop: '1px solid var(--border)' }}>
                        <button className="btn-primary" style={{ fontSize: '0.8rem', padding: '0.35rem 0.9rem' }} disabled={!Object.values(estimadoSel).some(Boolean)} onClick={aplicarEstimados}>Aplicar</button>
                        <button className="btn-secondary" style={{ fontSize: '0.8rem', padding: '0.35rem 0.9rem' }} onClick={() => setShowEstimados(false)}>Cerrar</button>
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* Form to add new item */}
              {showAddItem && (
                <div className="hide-on-print" style={{ background: 'rgba(99,102,241,0.06)', border: '1px solid var(--primary)', borderRadius: 12, padding: '1.25rem', marginBottom: '1.25rem' }}>
                  <div className="form-grid-2" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem', marginBottom: '0.75rem' }}>
                    <div>
                      <label style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '0.3rem' }}>CATEGORÍA</label>
                      <select value={newItem.category} onChange={e => setNewItem({ ...newItem, category: e.target.value })}
                        style={{ width: '100%', padding: '0.5rem', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg)', fontSize: '0.9rem' }}>
                        <option value="">-- Seleccionar --</option>
                        {REPORT_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                      </select>
                    </div>
                    <div>
                      <label style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '0.3rem' }}>ÍTEM / DESCRIPCIÓN</label>
                      <input type="text" placeholder="Ej: Amortiguador delantero" value={newItem.item}
                        onChange={e => setNewItem({ ...newItem, item: e.target.value })}
                        style={{ width: '100%', padding: '0.5rem', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg)', fontSize: '0.9rem' }} />
                    </div>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '0.75rem', marginBottom: '0.75rem' }}>
                    <div>
                      <label style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '0.3rem' }}>ESTADO</label>
                      <div style={{ display: 'flex', gap: '0.4rem' }}>
                        {ITEM_STATES.map(s => (
                          <button key={s} type="button" onClick={() => setNewItem({ ...newItem, state: s })}
                            style={{ flex: 1, padding: '0.4rem', borderRadius: 8, border: '1.5px solid', fontSize: '0.8rem', fontWeight: 700, cursor: 'pointer', transition: 'all 0.15s',
                              borderColor: newItem.state === s ? (s === 'Bueno' ? '#10b981' : s === 'Regular' ? '#f59e0b' : '#ef4444') : 'var(--border)',
                              background: newItem.state === s ? (s === 'Bueno' ? 'rgba(16,185,129,0.15)' : s === 'Regular' ? 'rgba(245,158,11,0.15)' : 'rgba(239,68,68,0.15)') : 'transparent',
                              color: newItem.state === s ? (s === 'Bueno' ? '#10b981' : s === 'Regular' ? '#f59e0b' : '#ef4444') : 'var(--text-muted)'
                            }}>{s}</button>
                        ))}
                      </div>
                    </div>
                    {newItem.state !== 'Bueno' && (
                      <div>
                        <label style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '0.3rem' }}>MANO DE OBRA ($)</label>
                        <input type="text" className="price-input" placeholder="0" value={newItem.manoObra ? fmt(newItem.manoObra) : ''}
                          onChange={e => setNewItem({ ...newItem, manoObra: e.target.value.replace(/\D/g, '') })}
                          style={{ width: '100%', padding: '0.5rem', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg)', fontSize: '0.9rem' }} />
                      </div>
                    )}
                  </div>

                  {newItem.state === 'Malo' && esFrenoDesgastable(newItem.item, newItem.category) && (
                    <div style={{ marginBottom: '0.75rem' }}>
                      <label style={{ fontSize: '0.78rem', fontWeight: 700, color: desgasteLista(newItem).length ? 'var(--text-muted)' : '#ef4444', display: 'block', marginBottom: '0.3rem' }}>¿POR QUÉ ESTÁ EN MAL ESTADO? *</label>
                      <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                        {DESGASTE_OPCIONES.map(op => {
                          const on = desgasteLista(newItem).includes(op.key);
                          return (
                            <button key={op.key} type="button" title={op.ayuda}
                              onClick={() => setNewItem({ ...newItem, desgaste: on ? desgasteLista(newItem).filter(k => k !== op.key) : [...desgasteLista(newItem), op.key] })}
                              style={{ padding: '0.35rem 0.8rem', borderRadius: 999, fontSize: '0.82rem', fontWeight: 700, cursor: 'pointer',
                                border: on ? '1.5px solid var(--primary)' : '1px solid var(--border)', background: on ? 'rgba(99,102,241,0.18)' : 'transparent', color: on ? 'var(--primary)' : 'var(--text-muted)' }}>
                              {on ? '✓ ' : ''}{op.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {newItem.state !== 'Bueno' && (
                    <div style={{ display: 'flex', gap: '1.5rem', marginBottom: '0.75rem', flexWrap: 'wrap' }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 600, fontSize: '0.9rem', cursor: 'pointer' }}>
                        <input type="checkbox" checked={newItem.requiereRepuesto} onChange={e => setNewItem({ ...newItem, requiereRepuesto: e.target.checked })} />
                        Requiere repuesto
                      </label>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 600, fontSize: '0.9rem', cursor: 'pointer' }}>
                        <input type="checkbox" checked={newItem.recibeReparacion} onChange={e => setNewItem({ ...newItem, recibeReparacion: e.target.checked })} />
                        Recibe reparación
                      </label>
                    </div>
                  )}

                  {newItem.requiereRepuesto && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: '0.75rem', marginBottom: '0.75rem' }}>
                      <div>
                        <label style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '0.3rem' }}>CANT. REPUESTO</label>
                        <input type="number" min="0.1" step="any" value={newItem.cantidadRepuesto}
                          onChange={e => setNewItem({ ...newItem, cantidadRepuesto: parseFloat(e.target.value) || 1 })}
                          style={{ width: '100%', padding: '0.5rem', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg)', fontSize: '0.9rem' }} />
                      </div>
                      <div>
                        <label style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '0.3rem' }}>VALOR REPUESTO ($)</label>
                        <input type="text" className="price-input" placeholder="0" value={newItem.valorRepuesto ? fmt(newItem.valorRepuesto) : ''}
                          onChange={e => setNewItem({ ...newItem, valorRepuesto: e.target.value.replace(/\D/g, '') })}
                          style={{ width: '100%', padding: '0.5rem', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg)', fontSize: '0.9rem' }} />
                      </div>
                    </div>
                  )}

                  {newItem.recibeReparacion && (
                    <div style={{ marginBottom: '0.75rem' }}>
                      <label style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '0.3rem' }}>VALOR REPARACIÓN ($)</label>
                      <input type="text" className="price-input" placeholder="0" value={newItem.valorReparacion ? fmt(newItem.valorReparacion) : ''}
                        onChange={e => setNewItem({ ...newItem, valorReparacion: e.target.value.replace(/\D/g, '') })}
                        style={{ width: '100%', padding: '0.5rem', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg)', fontSize: '0.9rem' }} />
                    </div>
                  )}

                  <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end' }}>
                    <button className="btn-secondary" onClick={() => setShowAddItem(false)}>Cancelar</button>
                    <button className="btn-primary" onClick={handleAddReportItem} disabled={!newItem.category || !newItem.item || (newItem.state === 'Malo' && esFrenoDesgastable(newItem.item, newItem.category) && desgasteLista(newItem).length === 0)}>
                      <Plus size={14} /> Agregar al reporte
                    </button>
                  </div>
                </div>
              )}

              {(!reportData || !reportData.items) ? (
                <div style={{ textAlign: 'center', padding: '3rem', color: 'var(--text-muted)' }}>
                  El técnico aún no ha subido el reporte de revisión.<br/>
                  <span style={{ fontSize: '0.85rem' }}>Puedes agregar ítems manualmente con el botón de arriba.</span>
                </div>
              ) : (
                <>
                  {!fleetMode ? (
                    <div className="hide-on-print" style={{ marginBottom: '1.25rem', padding: '0.9rem 1rem', border: `1px solid ${obsAprobada ? 'rgba(16,185,129,0.5)' : 'var(--border)'}`, borderRadius: 10, background: 'var(--bg)' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.4rem', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <span style={{ fontSize: '0.88rem', fontWeight: 600 }}>Observación general</span>
                        <span style={{ fontSize: '0.74rem', fontWeight: 600, color: obsAprobada ? 'var(--success)' : (obsTexto.trim() ? '#d97706' : 'var(--text-muted)') }}>
                          {obsAprobada ? '✓ Aprobada · visible para el cliente' : (obsTexto.trim() ? 'Pendiente de aprobación' : 'Sin observación')}
                        </span>
                      </div>
                      <textarea value={obsTexto} onChange={e => setObsTexto(e.target.value)} rows={3}
                        placeholder="Observación del técnico (puedes editarla). Solo sale al cliente, al reporte y a la cotización cuando la apruebas."
                        style={{ width: '100%', background: 'var(--surface)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 8, padding: '0.5rem', fontFamily: 'inherit', fontSize: '0.88rem', resize: 'vertical' }} />
                      <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.5rem', flexWrap: 'wrap' }}>
                        <button className="btn-primary" style={{ fontSize: '0.8rem', padding: '0.35rem 0.9rem' }} disabled={obsBusy || !obsTexto.trim()} onClick={() => guardarObservacion(true)}>
                          {obsAprobada ? 'Guardar cambios' : 'Aprobar y mostrar'}
                        </button>
                        {!obsAprobada && <button className="btn-secondary" style={{ fontSize: '0.8rem', padding: '0.35rem 0.9rem' }} disabled={obsBusy} onClick={() => guardarObservacion(false)}>Guardar sin aprobar</button>}
                        {obsAprobada && <button className="btn-secondary" style={{ fontSize: '0.8rem', padding: '0.35rem 0.9rem' }} disabled={obsBusy} onClick={() => guardarObservacion(false)}>Ocultar al cliente</button>}
                      </div>
                    </div>
                  ) : obsAprobada && (
                    <div style={{ marginBottom: '1.25rem', padding: '0.8rem 1rem', background: '#eff6ff', borderLeft: '6px solid #2563eb', borderRadius: 10, color: '#1e293b' }}>
                      <div style={{ fontWeight: 700, fontSize: '0.9rem', color: '#1e40af', marginBottom: '0.2rem' }}>Observación general</div>
                      <div style={{ fontSize: '0.85rem', lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>{obsAprobadaTexto}</div>
                    </div>
                  )}
                  <table className="data-table" style={{ marginBottom: '1.5rem' }}>
                    <thead>
                      <tr>
                        <th>Categoría</th>
                        <th>Ítem</th>
                        <th>Estado</th>
                        <th><span style={{ color: PRECIO_COLOR.manoObra }}>●</span> M. de Obra ($)</th>
                        <th><span style={{ color: PRECIO_COLOR.repuesto }}>●</span> Repuesto</th>
                        <th><span style={{ color: PRECIO_COLOR.reparacion }}>●</span> Vr. Reparación ($)</th>
                        <th className="hide-on-print" style={{ width: 64 }}></th>
                      </tr>
                    </thead>
                    <tbody>
                      {reportData.items.map((it, idx) => (
                        <tr key={idx}>
                          <td style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>{it.category}</td>
                          <td style={{ fontWeight: 500 }}>
                            {it.item}
                            {desgasteTxt(it) && <span style={{ marginLeft: '0.5rem', fontSize: '0.72rem', fontWeight: 800, padding: '0.1rem 0.45rem', borderRadius: 6, background: 'rgba(245,158,11,0.18)', color: '#b45309', border: '1px solid rgba(245,158,11,0.45)' }}>{desgasteTxtCap(it)}</span>}
                            {it.state === 'Malo' && esFrenoDesgastable(it.item, it.category) && (!fleetMode ? (
                              <div className="hide-on-print" style={{ marginTop: '0.35rem', display: 'flex', gap: '0.3rem', flexWrap: 'wrap', alignItems: 'center' }}>
                                {DESGASTE_OPCIONES.map(op => {
                                  const on = desgasteLista(it).includes(op.key);
                                  return (
                                    <button key={op.key} type="button" onClick={() => toggleDesgasteReporte(idx, op.key)} title={op.ayuda}
                                      style={{ padding: '0.15rem 0.5rem', borderRadius: 999, fontSize: '0.72rem', fontWeight: 700, cursor: 'pointer',
                                        border: on ? '1.5px solid var(--primary)' : '1px solid var(--border)', background: on ? 'rgba(99,102,241,0.18)' : 'transparent', color: on ? 'var(--primary)' : 'var(--text-muted)' }}>
                                      {on ? '✓ ' : ''}{op.label}
                                    </button>
                                  );
                                })}
                                {faltaCausaDesgaste(it) && <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#ef4444' }}>⚠ Causa sin especificar</span>}
                              </div>
                            ) : faltaCausaDesgaste(it) && <div style={{ fontSize: '0.72rem', color: '#ef4444' }}>Causa del desgaste sin especificar</div>)}
                            {it.area && <span style={{ color: 'var(--primary)', fontWeight: 700, marginLeft: '0.4rem' }}>({it.area})</span>}
                            {it.cantidad && <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem', marginLeft: '0.4rem' }}>x{it.cantidad}</span>}
                          </td>
                          <td>
                            <span style={{ color: stateColor[it.state] || 'var(--text)', fontWeight: 600, fontSize: '0.82rem' }}>
                              {it.state || (it.category === 'Insumos' ? 'Necesario' : it.category === 'Servicios Especializados' ? 'Realizar' : '—')}
                            </span>
                          </td>
                          <td>
                            {it.state === 'Bueno' ? <span style={{ color: 'var(--text-muted)' }}>—</span> : (
                              <>
                                <span className={fleetMode ? undefined : 'show-on-print'}>{it.manoObra ? `$${fmt(it.manoObra)}` : '—'}</span>
                                {!fleetMode && <PriceCap texto="Mano de obra" />}
                                {!fleetMode && <input className="hide-on-print price-input" type="text" placeholder="$ 0" value={it.manoObra ? fmt(it.manoObra) : ''}
                                  onChange={e => handleReportPrice(idx, 'manoObra', e.target.value.replace(/\D/g, ''))}
                                  style={{ width: 100, fontSize: '0.82rem', borderLeft: `2px solid ${PRECIO_COLOR.manoObra}` }} />}
                              </>
                            )}
                          </td>
                          <td style={{ fontSize: '0.82rem' }}>
                            {it.state === 'Necesario' || it.state === 'Realizar' ? null : it.requiereRepuesto ? (
                               <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                                 <span style={{ color: 'var(--text-muted)' }}>✓ Requiere</span>
                                 {!fleetMode && <PriceCap texto="Repuesto" />}
                                 {!fleetMode && <div className="hide-on-print" style={{ display: 'flex', gap: '0.4rem' }}>
                                    <input type="number" step="any" min="0.1" placeholder="Cant" value={it.cantidadRepuesto || 1} onChange={e => handleReportPrice(idx, 'cantidadRepuesto', parseFloat(e.target.value.replace(',','.'))||1)} style={{ width: 55, fontSize: '0.8rem', padding: '0.4rem' }} />
                                    <input type="text" className="price-input" placeholder="$ Valor" value={it.valorRepuesto ? fmt(it.valorRepuesto) : ''} onChange={e => handleReportPrice(idx, 'valorRepuesto', e.target.value.replace(/\D/g, ''))} style={{ width: 90, fontSize: '0.8rem', padding: '0.4rem', borderLeft: `2px solid ${PRECIO_COLOR.repuesto}` }} />
                                 </div>}
                                 {!fleetMode && estimadoAplicado[idx] && <span className="hide-on-print" style={{ fontSize: '0.68rem', color: 'var(--text-muted)' }}>≈ estimado</span>}
                                 <span className={fleetMode ? undefined : 'show-on-print'}>
                                    {it.cantidadRepuesto || 1}x {it.valorRepuesto ? `$${fmt(it.valorRepuesto)}` : 'Pendiente'}
                                 </span>
                               </div>
                            ) : <span style={{ color: 'var(--text-muted)' }}>—</span>}
                          </td>
                          <td>
                            {it.state === 'Necesario' || it.state === 'Realizar' ? null : it.recibeReparacion ? (
                              <>
                                <span className={fleetMode ? undefined : 'show-on-print'}>{it.valorReparacion ? `$${fmt(it.valorReparacion)}` : 'Pendiente'}</span>
                                {!fleetMode && <PriceCap texto="Reparación" />}
                                {!fleetMode && <input className="hide-on-print price-input" type="text" placeholder="Pendiente"
                                  value={it.valorReparacion ? fmt(it.valorReparacion) : ''}
                                  onChange={e => handleReportPrice(idx, 'valorReparacion', e.target.value.replace(/\D/g, ''))}
                                  style={{ width: 110, fontSize: '0.82rem', borderLeft: `2px solid ${PRECIO_COLOR.reparacion}` }} />}
                              </>
                            ) : <span style={{ color: 'var(--text-muted)' }}>—</span>}
                          </td>
                          <td className="hide-on-print" style={{ textAlign: 'center', whiteSpace: 'nowrap' }}>
                            {!fleetMode && it.state && it.state !== 'Bueno' && (() => {
                              const n = fotos.filter(f => fotoDesc(f) === it.item).length;
                              return (
                                <button disabled={fotoBusy} onClick={() => pickFotos(it.item)}
                                  style={{ background: 'none', border: 'none', color: n ? 'var(--primary)' : 'var(--text-muted)', cursor: 'pointer', padding: '0.2rem', borderRadius: 6, display: 'inline-flex', alignItems: 'center', gap: 2, fontSize: '0.72rem' }}
                                  title={n ? `${n} foto(s) — agregar otra` : 'Agregar foto de este ítem'}>
                                  <Camera size={14} />{n > 0 && n}
                                </button>
                              );
                            })()}
                            {!fleetMode && <button onClick={() => handleDeleteReportItem(idx)}
                              style={{ background: 'none', border: 'none', color: 'var(--error)', cursor: 'pointer', padding: '0.2rem', borderRadius: 6, opacity: 0.7 }}
                              title="Eliminar ítem">
                              <Trash2 size={14} />
                            </button>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>

                  {reportData.scannerCodes?.filter(c => c.code).length > 0 && (
                    <>
                      <p className="section-title">Códigos de Escáner</p>
                      <div style={{ display: 'grid', gap: '0.5rem', marginBottom: '1.5rem' }}>
                        {reportData.scannerCodes.filter(c => c.code).map((c, i) => (
                          <div key={i} style={{ display: 'flex', gap: '0.75rem', padding: '0.5rem 0.75rem', background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.2)', borderRadius: 6 }}>
                            <span style={{ fontFamily: 'monospace', fontWeight: 700, color: '#f87171' }}>{c.prefix}{c.code}</span>
                            <span style={{ color: 'var(--text-muted)', fontSize: '0.9rem' }}>{c.description}</span>
                          </div>
                        ))}
                      </div>
                    </>
                  )}

                  {!fleetMode && <div className="hide-on-print" style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', marginTop: '1rem', marginBottom: '0.75rem', padding: '0.65rem 1rem', background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', borderRadius: 10 }}>
                    <span style={{ fontSize: '0.85rem', color: 'var(--text-muted)', fontWeight: 600 }}>Solo ítems malos en el PDF del reporte:</span>
                    <button
                      onClick={toggleOnlyBad}
                      style={{
                        display: 'flex', alignItems: 'center', gap: '0.4rem',
                        padding: '0.35rem 0.9rem', borderRadius: 20, fontWeight: 700, fontSize: '0.82rem', cursor: 'pointer', transition: 'all 0.2s',
                        background: showOnlyBad ? 'rgba(99,102,241,0.15)' : 'rgba(107,114,128,0.1)',
                        color: showOnlyBad ? 'var(--primary)' : 'var(--text-muted)',
                        border: showOnlyBad ? '1.5px solid var(--primary)' : '1.5px solid var(--border)',
                      }}
                    >
                      <span style={{ width: 28, height: 16, borderRadius: 99, background: showOnlyBad ? 'var(--primary)' : '#6b7280', display: 'inline-flex', alignItems: 'center', padding: '0 2px', transition: 'all 0.2s' }}>
                        <span style={{ width: 12, height: 12, borderRadius: '50%', background: 'white', marginLeft: showOnlyBad ? 'auto' : 0, transition: 'margin 0.2s' }} />
                      </span>
                      {showOnlyBad ? 'Activado' : 'Desactivado'}
                    </button>
                  </div>}

                  <div className="hide-on-print" style={{ display: 'flex', gap: '0.75rem', marginTop: '1rem' }}>
                    {!fleetMode && <button onClick={saveReport} className="btn-primary">Guardar Precios</button>}
                    {!fleetMode && <button onClick={transferToQuote} className="btn-success" style={{ marginLeft: 'auto' }}>
                      Pasar valores a Cotización
                    </button>}
                    <button onClick={printReport} className="btn-secondary" style={fleetMode ? { marginLeft: 'auto' } : undefined}><Printer size={16} /> Imprimir Reporte</button>
                  </div>
                </>
              )}
            </div>
          )}

          {/* ── COTIZACIÓN TAB ── */}
          {activeTab === 'cotizacion' && (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <p className="section-title" style={{ flex: 1 }}>Cotización / Cuenta de Cobro</p>
                {!fleetMode && (
                  <button className="btn-secondary hide-on-print" style={{ fontSize: '0.82rem', marginBottom: '1rem' }} onClick={openPriceLookup}>
                    <Search size={14} /> Historial de Precios
                  </button>
                )}
              </div>

              {obsAprobada && (
                <div style={{ marginBottom: '1rem', padding: '0.8rem 1rem', background: '#eff6ff', border: '1px solid #bfdbfe', borderLeft: '6px solid #2563eb', borderRadius: 10, color: '#1e293b' }}>
                  <div style={{ fontWeight: 700, fontSize: '0.9rem', color: '#1e40af', marginBottom: '0.2rem' }}>Observación general</div>
                  <div style={{ fontSize: '0.85rem', lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>{obsAprobadaTexto}</div>
                </div>
              )}

              {reportData?.reprobarDespues && (
                <div style={{ marginBottom: '1rem', padding: '0.8rem 1rem', background: '#fefce8', border: '1px solid #facc15', borderLeft: '6px solid #eab308', borderRadius: 10, color: '#422006' }}>
                  <div style={{ fontWeight: 700, fontSize: '0.9rem', color: '#854d0e', marginBottom: '0.2rem' }}>Observación técnica</div>
                  <div style={{ fontSize: '0.85rem', lineHeight: 1.5 }}>
                    Esto es lo primero que se debe corregir en el vehículo. Una vez corregido esto, se vuelve a verificar el correcto funcionamiento. Pueden salir adicionales después de esta reparación.
                    <span style={{ display: 'block', marginTop: '0.35rem', fontSize: '0.76rem', color: '#a16207' }}>El técnico lo activó en la revisión; sale siempre en el PDF de la cotización y no se puede quitar desde aquí.</span>
                  </div>
                </div>
              )}

              {/* Slot 1 = la cotización real (visible para cliente/flota, la que se
                  autoriza y cuenta para facturación). Slot 2 = un borrador privado
                  del admin, solo visible aquí, para ir moviendo ítems antes de
                  decidir cuáles quedan en la cotización real. */}
              <div className="hide-on-print" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '1rem' }}>
                <button
                  className={`tab-btn ${activeSlot === 1 ? 'active' : ''}`}
                  style={{ flex: 'none', padding: '0.5rem 1rem' }}
                  onClick={() => setActiveSlot(1)}>
                  Cotización
                </button>
                {quotes[2] && (
                  <button
                    className={`tab-btn ${activeSlot === 2 ? 'active' : ''}`}
                    style={{ flex: 'none', padding: '0.5rem 1rem' }}
                    onClick={() => setActiveSlot(2)}>
                    Borrador (solo yo)
                  </button>
                )}
                {!quotes[2] && !fleetMode && (
                  <button className="btn-secondary" style={{ fontSize: '0.8rem' }}
                    onClick={() => {
                      setQuotes(prev => ({ ...prev, 2: { id: null, items: [{ descripcion: '', cantidad: 1, precio: 0, aplicaIva: false, prioridad: 'urgente' }] } }));
                      setActiveSlot(2);
                    }}>
                    <Plus size={14} /> Agregar borrador
                  </button>
                )}
              </div>

              {!fleetMode && (
                <div className="hide-on-print" style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap', marginBottom: '1rem', padding: '0.6rem 0.9rem', background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', borderRadius: 10 }}>
                  <span style={{ fontSize: '0.82rem', color: 'var(--text-muted)', fontWeight: 600 }}>Distribuir insumos en cotizaciones de +5 ítems:</span>
                  <button
                    onClick={toggleDistribuirInsumos}
                    style={{
                      display: 'flex', alignItems: 'center', gap: '0.4rem',
                      padding: '0.3rem 0.8rem', borderRadius: 20, fontWeight: 700, fontSize: '0.8rem', cursor: 'pointer', transition: 'all 0.2s',
                      background: distribuirInsumos ? 'rgba(99,102,241,0.15)' : 'rgba(107,114,128,0.1)',
                      color: distribuirInsumos ? 'var(--primary)' : 'var(--text-muted)',
                      border: distribuirInsumos ? '1.5px solid var(--primary)' : '1.5px solid var(--border)',
                    }}
                  >
                    <span style={{ width: 26, height: 15, borderRadius: 99, background: distribuirInsumos ? 'var(--primary)' : '#6b7280', display: 'inline-flex', alignItems: 'center', padding: '0 2px', transition: 'all 0.2s' }}>
                      <span style={{ width: 11, height: 11, borderRadius: '50%', background: 'white', marginLeft: distribuirInsumos ? 'auto' : 0, transition: 'margin 0.2s' }} />
                    </span>
                    {distribuirInsumos ? 'Activado' : 'Desactivado'}
                  </button>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                    <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>Valor a repartir:</span>
                    <div style={{ position: 'relative' }}>
                      <span style={{ position: 'absolute', left: 8, top: '50%', transform: 'translateY(-50%)', fontSize: '0.85rem', color: 'var(--text-muted)', pointerEvents: 'none' }}>$</span>
                      <input type="text" className="price-input" value={insumosMonto ? fmt(insumosMonto) : ''}
                        onChange={e => updateInsumosMonto(parseInt(e.target.value.replace(/\D/g, '')) || 0)}
                        style={{ width: 100, paddingLeft: '1.1rem', fontSize: '0.8rem', padding: '0.25rem 0.4rem 0.25rem 1.1rem' }} />
                    </div>
                  </div>
                  {distribuirInsumos && (
                    <span style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                      {quoteItems.length > 5
                        ? `Repartiendo $${fmt(insumosMonto)} entre ${itemsConValor.length} ítem${itemsConValor.length !== 1 ? 's' : ''} con valor ($${fmt(insumosExtraPorItem)} c/u) — los ítems en $0 no se tocan`
                        : `Esta cotización tiene ${quoteItems.length} ítem${quoteItems.length !== 1 ? 's' : ''} — se necesitan más de 5 para repartir`}
                    </span>
                  )}
                </div>
              )}

              {!fleetMode && (
                <div className="hide-on-print" style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap', marginBottom: '0.75rem', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                  {agrupaSistema ? (
                    <span><strong style={{ color: 'var(--text)' }}>Orden de reparación sugerido.</strong> Usa las flechas para cambiar el orden de los sistemas o de los ítems, y luego guarda los ítems.</span>
                  ) : ordenSistemas.length === 0 ? (
                    <button type="button" className="btn-secondary" style={{ fontSize: '0.8rem' }} onClick={definirOrden}>Definir orden de reparación por sistema</button>
                  ) : (
                    <span>El orden sugerido está apagado: el cliente no lo ve.</span>
                  )}
                </div>
              )}

              <div style={{ overflowX: 'auto' }}>
              <table className="data-table quote-table">
                <thead>
                  <tr>
                    <th style={{ width: '32%' }}>Descripción</th>
                    {porPrioridadAntigua && <th style={{ textAlign: 'center' }}>Prioridad</th>}
                    <th style={{ textAlign: 'center' }}>Categoría</th>
                    <th style={{ textAlign: 'center' }}>Cant.</th>
                    <th style={{ textAlign: 'center' }}>Vr. Unitario</th>
                    <th style={{ textAlign: 'center' }}>+IVA 19%</th>
                    <th style={{ textAlign: 'right' }}>Total</th>
                    <th className={fleetMode ? undefined : 'hide-on-print'} style={{ width: fleetMode ? 90 : 96, textAlign: 'center' }}>{fleetMode ? 'Aprobación' : ''}</th>
                  </tr>
                </thead>
                <tbody>
                  {(() => {
                  const fila = (it, idx, anterior, siguiente) => {
                    const lt = precioEfectivo(it) * it.cantidad;
                    const total = it.aplicaIva ? lt * 1.19 : lt;
                    return (
                      <tr key={idx}>
                        <td>
                          {!fleetMode && <input className="hide-on-print" type="text" placeholder="Descripción" value={it.descripcion}
                            onChange={e => { const q=[...quoteItems]; q[idx].descripcion=e.target.value; setQuoteItems(q); }}
                            style={{ fontSize: '0.85rem' }} />}
                          <span className={fleetMode ? undefined : 'show-on-print'}>{it.descripcion}</span>
                        </td>
                        {porPrioridadAntigua && (
                        <td data-label="Prioridad:" style={{ textAlign: 'center', whiteSpace: 'nowrap' }}>
                          {(() => {
                            const prioridades = [
                              { key: 'urgente',     label: 'Urgente',      bg: 'rgba(239,68,68,0.15)',   color: '#ef4444', border: '#ef4444' },
                              { key: 'plazo_medio', label: 'Plazo Medio',  bg: 'rgba(245,158,11,0.15)', color: '#f59e0b', border: '#f59e0b' },
                              { key: 'plazo_largo', label: 'Plazo Largo',  bg: 'rgba(16,185,129,0.15)', color: '#10b981', border: '#10b981' },
                            ];
                            const current = it.prioridad || 'urgente';
                            const p = prioridades.find(p => p.key === current) || prioridades[0];
                            return (
                              <>
                                {!fleetMode && <select
                                  className="hide-on-print"
                                  value={current}
                                  onChange={e => { const q=[...quoteItems]; q[idx].prioridad=e.target.value; setQuoteItems(q); }}
                                  style={{ fontSize: '0.78rem', fontWeight: 700, padding: '0.25rem 0.4rem', borderRadius: 8, border: `1.5px solid ${p.border}`, background: p.bg, color: p.color, cursor: 'pointer', outline: 'none' }}
                                >
                                  {prioridades.map(op => <option key={op.key} value={op.key}>{op.label}</option>)}
                                </select>}
                                <span className={fleetMode ? undefined : 'show-on-print'} style={{ fontSize: '0.78rem', fontWeight: 700, padding: '2px 7px', borderRadius: 6, background: p.bg, color: p.color }}>{p.label}</span>
                              </>
                            );
                          })()}
                        </td>
                        )}
                        <td data-label="Categoría:" style={{ textAlign: 'center' }}>
                          {!fleetMode && (
                            <select className="hide-on-print" value={it.categoria || ''}
                              onChange={e => { const c = resolverCategoria(e.target.value); if (e.target.value === '__nueva__' && !c) return; const q=[...quoteItems]; q[idx]={ ...q[idx], categoria: c }; setQuoteItems(q); }}
                              style={{ fontSize: '0.78rem', padding: '0.25rem 0.3rem', borderRadius: 8, maxWidth: 140 }}>
                              <option value="">Sin categoría</option>
                              {categoriasDisponibles.map(c => <option key={c} value={c}>{c}</option>)}
                              <option value="__nueva__">➕ Nueva categoría…</option>
                            </select>
                          )}
                          <span className={fleetMode ? undefined : 'show-on-print'} style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>{it.categoria || '—'}</span>
                        </td>
                        <td data-label="Cantidad:" style={{ textAlign: 'center' }}>
                          {!fleetMode && <input className="hide-on-print" type="number" step="any" min="0.1" value={it.cantidad}
                            onChange={e => { const q=[...quoteItems]; q[idx].cantidad=parseFloat(e.target.value.replace(',','.'))||1; setQuoteItems(q); }}
                            style={{ width: 62, textAlign: 'center', fontSize: '0.9rem', padding: '0.2rem' }} />}
                          <span className={fleetMode ? undefined : 'show-on-print'}>{it.cantidad}</span>
                        </td>
                        <td data-label="Vr. unitario:" style={{ textAlign: 'center' }}>
                          {!fleetMode && <PrecioInput className="hide-on-print price-input" placeholder="0" value={it.precio}
                            onChange={v => { const q=[...quoteItems]; q[idx].precio=v; setQuoteItems(q); }}
                            style={{ width: 112, textAlign: 'right', fontSize: '0.9rem', padding: '0.2rem' }} />}
                          {!fleetMode && insumosExtraPorItem > 0 && (Number(it.precio) || 0) > 0 && (
                            <div className="hide-on-print" style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginTop: '0.15rem' }}>+${fmt(insumosExtraPorItem)} insumos</div>
                          )}
                          <span className={fleetMode ? undefined : 'show-on-print'}>${fmt(it.precio)}</span>
                        </td>
                        <td data-label="+IVA 19%:" style={{ textAlign: 'center' }}>
                          {!fleetMode && <input className="hide-on-print" type="checkbox"
                            checked={it.aplicaIva}
                            onChange={e => { const q=[...quoteItems]; q[idx].aplicaIva=e.target.checked; setQuoteItems(q); }} />}
                          <span className={fleetMode ? undefined : 'show-on-print'}>
                            {fleetMode
                              ? (it.aplicaIva ? `$${fmt((it.precio || 0) * (it.cantidad || 1) * 0.19)}` : '—')
                              : (it.aplicaIva ? 'Sí' : 'No')}
                          </span>
                        </td>
                        <td data-label="Total:" style={{ textAlign: 'right', fontWeight: 700 }} className="price">${fmt(Math.round(total))}</td>
                        <td className={fleetMode ? undefined : 'hide-on-print'} style={{ textAlign: 'center' }}>
                          {fleetMode ? (
                            <div style={{ display: 'flex', gap: '0.3rem', justifyContent: 'center' }}>
                              <button title="Aprobar"
                                onClick={() => { const q=[...quoteItems]; q[idx]={...q[idx], aprobadoFlota: q[idx].aprobadoFlota === true ? null : true}; setQuoteItems(q); }}
                                style={{ padding: '0.25rem 0.55rem', borderRadius: 6, border: '1.5px solid', fontSize: '0.85rem', fontWeight: 900, cursor: 'pointer',
                                  borderColor: it.aprobadoFlota === true ? '#10b981' : 'var(--border)',
                                  background: it.aprobadoFlota === true ? 'rgba(16,185,129,0.15)' : 'transparent',
                                  color: it.aprobadoFlota === true ? '#10b981' : 'var(--text-muted)' }}>✓</button>
                              <button title="Rechazar"
                                onClick={() => { const q=[...quoteItems]; q[idx]={...q[idx], aprobadoFlota: q[idx].aprobadoFlota === false ? null : false}; setQuoteItems(q); }}
                                style={{ padding: '0.25rem 0.55rem', borderRadius: 6, border: '1.5px solid', fontSize: '0.85rem', fontWeight: 900, cursor: 'pointer',
                                  borderColor: it.aprobadoFlota === false ? '#ef4444' : 'var(--border)',
                                  background: it.aprobadoFlota === false ? 'rgba(239,68,68,0.15)' : 'transparent',
                                  color: it.aprobadoFlota === false ? '#ef4444' : 'var(--text-muted)' }}>✗</button>
                            </div>
                          ) : (
                            <div style={{ display: 'flex', gap: '0.35rem', justifyContent: 'center', alignItems: 'center' }}>
                              <button type="button" title="Subir" disabled={anterior === undefined} onClick={() => moverItem(idx, anterior)}
                                style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: anterior === undefined ? 'default' : 'pointer', opacity: anterior === undefined ? 0.25 : 1, padding: 0 }}>
                                <ArrowUp size={15} />
                              </button>
                              <button type="button" title="Bajar" disabled={siguiente === undefined} onClick={() => moverItem(idx, siguiente)}
                                style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: siguiente === undefined ? 'default' : 'pointer', opacity: siguiente === undefined ? 0.25 : 1, padding: 0 }}>
                                <ArrowDown size={15} />
                              </button>
                              <button title={activeSlot === 1 ? 'Mover al borrador' : 'Mover a la cotización real'}
                                onClick={() => {
                                  const otherSlot = activeSlot === 1 ? 2 : 1;
                                  const item = quoteItems[idx];
                                  setQuotes(prev => {
                                    const activeItems = (prev[activeSlot]?.items || []).filter((_, i) => i !== idx);
                                    const other = prev[otherSlot] || { id: null, items: [], autorizada: false };
                                    return {
                                      ...prev,
                                      [activeSlot]: { ...prev[activeSlot], items: activeItems },
                                      [otherSlot]: { ...other, items: [...other.items, item] },
                                    };
                                  });
                                }}
                                style={{ background: 'none', border: 'none', color: 'var(--primary)', cursor: 'pointer' }}>
                                <MoveRight size={16} />
                              </button>
                              <button onClick={() => setQuoteItems(quoteItems.filter((_, i) => i !== idx))}
                                style={{ background: 'none', border: 'none', color: 'var(--danger)', cursor: 'pointer' }}>
                                <Trash2 size={16} />
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  };
                  if (!agrupaSistema || fleetMode) {
                    return quoteItems.map((it, i) => fila(it, i, i > 0 ? i - 1 : undefined, i < quoteItems.length - 1 ? i + 1 : undefined));
                  }
                  const grupos = agruparPorSistema(quoteItems, ordenSistemas);
                  const columnas = porPrioridadAntigua ? 8 : 7;
                  return grupos.map((g, gi) => (
                    <React.Fragment key={g.sistema}>
                      <tr className="hide-on-print">
                        <td colSpan={columnas} style={{ background: 'rgba(99,102,241,0.1)', padding: '0.4rem 0.75rem' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                            <span style={{ fontWeight: 800 }}>{g.posicion ? `${g.posicion}. ` : ''}{g.sistema}</span>
                            <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                              ${fmt(Math.round(g.entradas.reduce((acc, { it }) => acc + precioEfectivo(it) * it.cantidad * (it.aplicaIva ? 1.19 : 1), 0)))}
                            </span>
                            <span style={{ marginLeft: 'auto', display: 'flex', gap: '0.35rem', alignItems: 'center' }}>
                              <button type="button" className="btn-secondary" style={{ fontSize: '0.72rem', padding: '0.15rem 0.5rem' }}
                                onClick={() => setQuoteItems([...quoteItems, itemVacio(g.sistema === SIN_CATEGORIA ? '' : g.sistema)])}>
                                <Plus size={12} /> ítem
                              </button>
                              <button type="button" title="Subir sistema" disabled={gi === 0} onClick={() => moverSistema(g.sistema, -1)}
                                style={{ background: 'none', border: 'none', color: 'var(--primary)', cursor: gi === 0 ? 'default' : 'pointer', opacity: gi === 0 ? 0.25 : 1 }}>
                                <ArrowUp size={17} />
                              </button>
                              <button type="button" title="Bajar sistema" disabled={gi === grupos.length - 1} onClick={() => moverSistema(g.sistema, 1)}
                                style={{ background: 'none', border: 'none', color: 'var(--primary)', cursor: gi === grupos.length - 1 ? 'default' : 'pointer', opacity: gi === grupos.length - 1 ? 0.25 : 1 }}>
                                <ArrowDown size={17} />
                              </button>
                            </span>
                          </div>
                        </td>
                      </tr>
                      {g.entradas.map(({ it, idx }, k) => fila(it, idx, g.entradas[k - 1]?.idx, g.entradas[k + 1]?.idx))}
                    </React.Fragment>
                  ));
                  })()}
                </tbody>
              </table>
              </div>

              {!fleetMode && <div className="hide-on-print" style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', alignItems: 'center', marginTop: '0.75rem', marginBottom: '1.5rem' }}>
                <button className="btn-secondary" style={{ fontSize: '0.82rem' }} onClick={() => setQuoteItems([...quoteItems, itemVacio(categoriaNueva)])}>
                  <Plus size={14} /> Añadir ítem
                </button>
                <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>en la categoría</span>
                <select value={categoriaNueva} onChange={e => { const c = resolverCategoria(e.target.value); setCategoriaNueva(c); }}
                  style={{ fontSize: '0.82rem', width: 'auto', maxWidth: 220 }}>
                  <option value="">Sin categoría</option>
                  {[...new Set([...categoriasDisponibles, ...(categoriaNueva ? [categoriaNueva] : [])])].map(c => <option key={c} value={c}>{c}</option>)}
                  <option value="__nueva__">➕ Nueva categoría…</option>
                </select>
              </div>}

              {/* Notas (izquierda) + Totals box (derecha) */}
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '1.5rem', marginBottom: '1.5rem', flexWrap: 'wrap' }}>
                {!fleetMode && (
                  <div className="hide-on-print" style={{ flex: '1 1 300px', minWidth: 260 }}>
                    <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: '0.4rem' }}>
                      Notas (compartidas, todas las órdenes)
                    </label>
                    <textarea
                      value={cotizacionNotas}
                      onChange={e => handleNotasChange(e.target.value)}
                      placeholder={notasCargadas ? 'Escribe aquí lo que quieras recordar...' : 'Cargando...'}
                      rows={5}
                      style={{ width: '100%', resize: 'vertical', background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', borderRadius: 10, padding: '0.75rem', fontSize: '0.85rem', color: 'var(--text)' }}
                    />
                  </div>
                )}
                <div style={{ width: 300, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', borderRadius: 10, padding: '1rem' }}>
                  {[
                    ['Subtotal', `$${fmt(totals.sub)}`],
                    ['IVA (19%)', `$${fmt(totals.iva)}`],
                  ].map(([l,v]) => (
                    <div key={l} style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '0.5rem', fontSize: '0.9rem', color: 'var(--text-muted)' }}>
                      <span>{l}</span><span>{v}</span>
                    </div>
                  ))}
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 800, fontSize: '1.1rem', borderTop: '1px solid var(--border)', paddingTop: '0.75rem', color: 'var(--success)' }}>
                    <span>TOTAL</span><span>${fmt(totals.total)}</span>
                  </div>
                </div>
              </div>

              {!fleetMode && <div className="hide-on-print" style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem', marginBottom: '1rem', padding: '0.65rem 1rem', background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', borderRadius: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                  <span style={{ fontSize: '0.85rem', color: 'var(--text-muted)', fontWeight: 600 }}>{porPrioridadAntigua ? 'Mostrar prioridades en PDF de cotización:' : 'Mostrar al cliente el orden de reparación sugerido:'}</span>
                  <button
                    onClick={toggleMostrarOrden}
                    style={{
                      display: 'flex', alignItems: 'center', gap: '0.4rem',
                      padding: '0.35rem 0.9rem', borderRadius: 20, fontWeight: 700, fontSize: '0.82rem', cursor: 'pointer', transition: 'all 0.2s',
                      background: interruptorOrden ? 'rgba(99,102,241,0.15)' : 'rgba(107,114,128,0.1)',
                      color: interruptorOrden ? 'var(--primary)' : 'var(--text-muted)',
                      border: interruptorOrden ? '1.5px solid var(--primary)' : '1.5px solid var(--border)',
                    }}
                  >
                    <span style={{ width: 28, height: 16, borderRadius: 99, background: interruptorOrden ? 'var(--primary)' : '#6b7280', display: 'inline-flex', alignItems: 'center', padding: '0 2px', transition: 'all 0.2s' }}>
                      <span style={{ width: 12, height: 12, borderRadius: '50%', background: 'white', marginLeft: interruptorOrden ? 'auto' : 0, transition: 'margin 0.2s' }} />
                    </span>
                    {interruptorOrden ? 'Activado' : 'Desactivado'}
                  </button>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                  <span style={{ fontSize: '0.85rem', color: 'var(--text-muted)', fontWeight: 600 }}>Mostrar categorías en PDF de cotización:</span>
                  <button
                    onClick={alternarCategorias}
                    style={{
                      display: 'flex', alignItems: 'center', gap: '0.4rem',
                      padding: '0.35rem 0.9rem', borderRadius: 20, fontWeight: 700, fontSize: '0.82rem', cursor: 'pointer', transition: 'all 0.2s',
                      background: categoriaActiva ? 'rgba(99,102,241,0.15)' : 'rgba(107,114,128,0.1)',
                      color: categoriaActiva ? 'var(--primary)' : 'var(--text-muted)',
                      border: categoriaActiva ? '1.5px solid var(--primary)' : '1.5px solid var(--border)',
                    }}
                  >
                    <span style={{ width: 28, height: 16, borderRadius: 99, background: categoriaActiva ? 'var(--primary)' : '#6b7280', display: 'inline-flex', alignItems: 'center', padding: '0 2px', transition: 'all 0.2s' }}>
                      <span style={{ width: 12, height: 12, borderRadius: '50%', background: 'white', marginLeft: categoriaActiva ? 'auto' : 0, transition: 'margin 0.2s' }} />
                    </span>
                    {categoriaActiva ? 'Activado' : 'Desactivado'}
                  </button>
                </div>
              </div>}

              <div className="hide-on-print" style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', alignItems: 'center' }}>
                {!fleetMode && <button onClick={saveQuote} disabled={savingQuote} className="btn-secondary">{savingQuote ? 'Guardando...' : 'Guardar Borrador'}</button>}
                {fleetMode && (
                  <button onClick={handleSaveApprovals} disabled={savingApprovals} className="btn-primary">
                    {savingApprovals ? 'Guardando...' : '✓ Guardar aprobaciones'}
                  </button>
                )}
                <div style={{ marginLeft: fleetMode ? 0 : 'auto', display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <button onClick={() => printQuote('COTIZACIÓN')} className="btn-secondary"><Printer size={16} /> Cotización PDF</button>
                  <button onClick={() => printQuote('CUENTA DE COBRO')} className="btn-secondary"><Printer size={16} /> Cta. Cobro PDF</button>
                </div>
              </div>
            </div>
          )}

          {/* ── DOCUMENTOS TAB ── */}
          {activeTab === 'pdfs' && (
            <div>
              <p className="section-title">Documentos PDF</p>

              {/* Upload area */}
              <div
                style={{ border: '2px dashed var(--border)', borderRadius: 10, padding: '2rem', textAlign: 'center', marginBottom: '1.5rem', cursor: 'pointer', transition: 'border-color 0.2s' }}
                onClick={() => pdfInputRef.current?.click()}
                onDragOver={e => e.preventDefault()}
                onDrop={e => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) uploadPdf(f); }}
              >
                <input ref={pdfInputRef} type="file" accept="application/pdf" style={{ display: 'none' }}
                  onChange={e => { if (e.target.files[0]) uploadPdf(e.target.files[0]); e.target.value = ''; }} />
                {uploadingPdf ? (
                  <div style={{ color: 'var(--primary)', fontWeight: 600 }}>Subiendo...</div>
                ) : (
                  <>
                    <Upload size={28} style={{ color: 'var(--text-muted)', marginBottom: '0.5rem' }} />
                    <div style={{ fontWeight: 600, marginBottom: '0.2rem' }}>Arrastra un PDF aquí o haz clic para seleccionar</div>
                    <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>Máximo 20 MB · Solo archivos PDF</div>
                  </>
                )}
              </div>

              {/* Files list */}
              {pdfs.length === 0 ? (
                <div style={{ color: 'var(--text-muted)', textAlign: 'center', padding: '1rem', fontSize: '0.9rem' }}>
                  No hay documentos adjuntos aún.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                  {pdfs.map(pdf => (
                    <div key={pdf.id} style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', padding: '0.75rem 1rem', background: 'var(--card-bg)', border: '1px solid var(--border)', borderRadius: 8 }}>
                      <FileText size={20} color="var(--primary)" style={{ flexShrink: 0 }} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: 600, fontSize: '0.9rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{pdf.originalName}</div>
                        <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                          {(pdf.size / 1024).toFixed(0)} KB · {new Date(pdf.uploadedAt).toLocaleDateString('es-CO')}
                        </div>
                      </div>
                      <a
                        href={`${BACKEND_URL}/api/orders/${order.id}/pdfs/${pdf.filename}`}
                        download={pdf.originalName}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', padding: '0.35rem 0.75rem', background: 'rgba(99,102,241,0.12)', color: 'var(--primary)', border: '1px solid rgba(99,102,241,0.3)', borderRadius: 6, fontSize: '0.82rem', fontWeight: 600, textDecoration: 'none', flexShrink: 0 }}>
                        <Download size={13}/> Descargar
                      </a>
                      <button onClick={() => deletePdf(pdf)}
                        style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: '0.2rem', flexShrink: 0 }}>
                        <Trash2 size={16}/>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Confirm delivery */}
        {showConfirm && (
          <div className="modal-overlay hide-on-print" style={{ zIndex: 2000 }}>
            <div className="modal-box" style={{ maxWidth: 420, textAlign: 'center' }}>
              <h3 style={{ fontWeight: 700, marginBottom: '0.75rem', color: 'var(--warning)' }}>⚠ Confirmar Entrega</h3>
              <p style={{ color: 'var(--text-muted)', marginBottom: '1.25rem', lineHeight: 1.6, fontSize: '0.9rem' }}>
                ¿Confirmas que el vehículo ha sido entregado y el cliente ha realizado el pago total?
              </p>
              <div style={{ marginBottom: '2rem', textAlign: 'left' }}>
                <select value={metodoPago} onChange={e => setMetodoPago(e.target.value)} style={{ width: '100%', marginBottom: '1.25rem' }}>
                  {PAYMENT_METHODS.map(m => <option key={m} value={m}>{m}</option>)}
                </select>

                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '0.4rem' }}>Notas de Entrega / Garantía:</label>
                <textarea 
                  placeholder="Ej: Garantía de 3 meses por mano de obra. Recomendaciones..." 
                  value={notasEntrega} 
                  onChange={e => setNotasEntrega(e.target.value)} 
                  style={{ width: '100%', minHeight: 80, fontSize: '0.85rem' }} 
                />
              </div>
              <div style={{ display: 'flex', gap: '0.75rem' }}>
                <button className="btn-secondary" style={{ flex: 1, justifyContent: 'center' }} onClick={() => setShowConfirm(false)}>Cancelar</button>
                <button className="btn-primary" style={{ flex: 1, justifyContent: 'center', background: 'var(--success)', borderColor: 'var(--success)', color: 'white' }} onClick={doDeliver}>Confirmar Pago y Entrega</button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>

    {/* Lightbox para fotos */}
    {lightboxSrc && (
      <div className="lightbox-overlay" onClick={() => setLightboxSrc(null)}>
        <button
          onClick={() => setLightboxSrc(null)}
          style={{ position: 'fixed', top: '1rem', right: '1.5rem', background: 'rgba(0,0,0,0.7)', border: 'none', borderRadius: '50%', width: 38, height: 38, cursor: 'pointer', color: 'white', fontSize: 20, display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10000 }}
        >×</button>
        <img src={lightboxSrc} alt="foto ampliada" onClick={e => e.stopPropagation()} />
      </div>
    )}

    {/* Historial de Precios — panel lateral derecho */}
    {showPriceLookup && (() => {
      const norm = (s) => (s || '').toString().toLowerCase().trim();
      const { marca, modelo, anio, repuesto } = priceLookupForm;
      const hasFilter = marca.trim() || modelo.trim() || anio.trim() || repuesto.trim();

      const results = [];
      if (hasFilter && priceLookupOrders) {
        priceLookupOrders.forEach(o => {
          if (marca.trim() && !norm(o.marca).includes(norm(marca))) return;
          if (modelo.trim() && !norm(o.modelo).includes(norm(modelo))) return;
          if (anio.trim() && !norm(o.anio).includes(norm(anio))) return;
          (o.quotes || []).forEach(q => {
            (q.items || []).forEach(it => {
              const precio = parseFloat(it.precio) || 0;
              if (!it.descripcion || precio <= 0) return;
              if (repuesto.trim() && !norm(it.descripcion).includes(norm(repuesto))) return;
              results.push({
                key: `${o.id}-${it.descripcion}-${results.length}`,
                placa: o.placa, marca: o.marca, modelo: o.modelo, anio: o.anio,
                cliente: o.cliente, fecha: o.fecha,
                descripcion: it.descripcion, cantidad: parseFloat(it.cantidad) || 1,
                precio, aplicaIva: it.aplicaIva,
              });
            });
          });
        });
        results.sort((a, b) => new Date(b.fecha || 0) - new Date(a.fecha || 0));
      }
      const precios = results.map(r => r.precio);
      const promedio = precios.length ? precios.reduce((s, p) => s + p, 0) / precios.length : 0;

      return (
        <div className="modal-overlay hide-on-print" style={{ justifyContent: 'flex-end', padding: 0, zIndex: 2500 }} onClick={() => setShowPriceLookup(false)}>
          <div onClick={e => e.stopPropagation()} style={{ background: 'var(--bg-card)', borderLeft: '1px solid var(--border)', height: '100vh', width: 'min(440px, 100vw)', padding: '1.5rem', overflowY: 'auto', animation: 'slideInRight 0.25s ease' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                <div style={{ width: 34, height: 34, borderRadius: 9, background: 'linear-gradient(135deg,#6366f1,#4f46e5)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <Search size={17} color="white" />
                </div>
                <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>Historial de Precios</div>
              </div>
              <button onClick={() => setShowPriceLookup(false)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)' }}>
                <X size={20} />
              </button>
            </div>

            <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', marginBottom: '1rem' }}>
              Busca por cualquier combinación de datos — no hace falta llenarlos todos.
            </p>

            <div style={{ display: 'grid', gap: '0.75rem', marginBottom: '1.25rem' }}>
              <input placeholder="Marca (Ej. Mazda)" value={marca} onChange={e => setPriceLookupForm({ ...priceLookupForm, marca: e.target.value })} />
              <input placeholder="Modelo (Ej. 3)" value={modelo} onChange={e => setPriceLookupForm({ ...priceLookupForm, modelo: e.target.value })} />
              <input placeholder="Año (Ej. 2018)" value={anio} onChange={e => setPriceLookupForm({ ...priceLookupForm, anio: e.target.value })} />
              <input placeholder="Repuesto o servicio (Ej. Amortiguador)" value={repuesto} onChange={e => setPriceLookupForm({ ...priceLookupForm, repuesto: e.target.value })} />
              {hasFilter && (
                <button className="btn-secondary" style={{ justifyContent: 'center' }} onClick={() => setPriceLookupForm({ marca: '', modelo: '', anio: '', repuesto: '' })}>
                  Limpiar filtros
                </button>
              )}
            </div>

            {loadingPriceLookup && (
              <p style={{ color: 'var(--text-muted)', textAlign: 'center', padding: '1.5rem 0' }}>Cargando historial...</p>
            )}

            {!loadingPriceLookup && !hasFilter && (
              <p style={{ color: 'var(--text-muted)', textAlign: 'center', padding: '1.5rem 0' }}>
                Escribe al menos un dato para buscar.
              </p>
            )}

            {!loadingPriceLookup && hasFilter && results.length === 0 && (
              <p style={{ color: 'var(--text-muted)', textAlign: 'center', padding: '1.5rem 0' }}>
                No se encontraron coincidencias.
              </p>
            )}

            {!loadingPriceLookup && hasFilter && results.length > 0 && (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.6rem 0.85rem', background: 'var(--bg)', borderRadius: 8, marginBottom: '1rem', fontSize: '0.85rem' }}>
                  <span style={{ color: 'var(--text-muted)' }}>{results.length} resultado{results.length !== 1 ? 's' : ''}</span>
                  {results.length > 1 && <span>Promedio: <strong>${fmt(promedio)}</strong></span>}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                  {results.map(r => (
                    <div key={r.key} style={{ background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 10, padding: '0.85rem 1rem' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
                        <div style={{ fontWeight: 700, fontSize: '0.92rem' }}>{r.descripcion}</div>
                        <div style={{ fontWeight: 800, fontSize: '1rem', color: 'var(--primary)', whiteSpace: 'nowrap' }}>
                          ${fmt(r.precio)}{r.cantidad > 1 ? ` × ${r.cantidad}` : ''}
                        </div>
                      </div>
                      <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: '0.3rem' }}>
                        {r.marca} {r.modelo} {r.anio ? `(${r.anio})` : ''} · {r.placa}
                      </div>
                      <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.15rem', display: 'flex', justifyContent: 'space-between' }}>
                        <span>{r.cliente}</span>
                        <span>{r.fecha ? new Date(r.fecha).toLocaleDateString('es-CO') : ''}{r.aplicaIva ? ' · +IVA' : ''}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      );
    })()}
  </>);
}

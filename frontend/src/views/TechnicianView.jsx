import React, { useState, useEffect, useContext, useRef } from 'react';
import { API_URL, getPicoYPlaca, fetchOrdersResumen, citaDiaTxt } from '../api';
import { ThemeContext } from '../App';
import PhotoUploadModal from './PhotoUploadModal';
import { DESGASTE_OPCIONES, esFrenoDesgastable, desgasteLista, desgasteTxt, faltaCausaDesgaste } from '../desgaste';
import { sistemasConHallazgos } from '../ordenSistemas';
import {
  Wrench,
  Car,
  ClipboardList,
  ArrowLeft,
  PlusCircle,
  SendHorizonal,
  Camera,
  AlertTriangle,
  Info,
  X,
  RefreshCw,
  WifiOff
} from 'lucide-react';

const fmt = (n) => {
  if (n === null || n === undefined || n === '') return '';
  const num = parseFloat(n.toString().replace(/\D/g, '')) || 0;
  return num.toLocaleString('es-CO', { minimumFractionDigits: 0 });
};

const REVISION_CATEGORIES_DEFAULT = {
  "Suspensión": ["Amortiguadores Del.", "Amortiguadores Tras.", "Bujes de Tijera", "Tijeras", "Lágrimas", "Soporte de Amortiguadores", "Bujes Barra Estabilizadora", "Soportes de Motor", "Rótulas"],
  "Frenos": ["Pastillas Del.", "Pastillas Tras.", "Discos Del.", "Discos Tras.", "Líquido de Frenos", "Freno de Mano", "Mangueras de Freno", "Bomba de Freno", "Cilindro de Freno", "Campanas Traseras", "Bandas Traseras"],
  "Dirección": ["Caja de Dirección", "Terminales", "Axiales", "Bomba de Dirección", "Aceite Hidráulico", "Holgura Volante"],
  "Transmisión": ["Puntas", "Cardán", "Embrague", "Empaque Caja de Cambios", "Guardapolvos"],
  "Fugas": ["Fuga Aceite Motor", "Fuga Transmisión", "Fuga Dirección", "Fuga Refrigerante", "Fuga Combustible", "Fuga Frenos"],
  "Batería / Eléctrico": ["Batería", "Alternador", "Motor de Arranque"],
  "Chequeo Visual Motor": ["Correa Distribución", "Correa Accesorios", "Aceite Motor", "Cableado Visible", "Empaque tapavalvulas", "Empaque de Carter", "Reten Delantero Cigueñal", "Reten Trasero Cigueñal", "Tapacadena", "Sensor"],
  "Niveles": ["Aceite Motor", "Líquido Frenos", "Líquido Dirección", "Refrigerante", "Agua Limpiaparabrisas"],
  "Otros": ["Luces", "Limpiaparabrisas", "Pito", "Espejos", "Vidrios", "Tapicería", "Llantas (Estado)", "Llantas (Presión)"],
  "Insumos": ["Silicona", "Utiles de Aseo", "Prensa", "Pegante Shellac", "Cableado / Conexiones Electricas"],
  "Servicios Especializados": ["Diagnostico Profundo en", "Sincronizacion", "Mantenimiento de Frenos", "Escaner / Calibracion"]
};

const DIAGNOSTICO_AREAS = ["Suspensión", "Frenos", "Motor", "Caja de Cambios", "Clutch / Embrague", "Sistema de Refrigeración", "Inyección", "Sistema Eléctrico"];

const ITEM_DIAGNOSTICO = 'Diagnóstico de falla';

const kmNum = (k) => parseInt(String(k ?? '').replace(/\D/g, ''), 10) || 0;

// La lista del técnico llega sin fotos (solo texto); fotosTipos dice qué tipos hay.
const tieneFotoTipo = (o, tipo) => (o?.fotos || []).some(f => f?.tipo === tipo) || (o?.fotosTipos || []).includes(tipo);

export default function TechnicianView() {
  const { theme, toggleTheme } = useContext(ThemeContext);
  const [orders, setOrders] = useState([]);
  const [selectedOrder, setSelectedOrder] = useState(null);
  const [reportData, setReportData] = useState({});
  const [alerta, setAlerta] = useState(null); // { titulo, texto } — requisito que falta para poder subir
  const [pernos, setPernos] = useState(null); // ¿tiene pernos de seguridad? 'si' | 'no' | null (sin responder)
  const [pernosFoto, setPernosFoto] = useState(null); // foto del seguro de los pernos (obligatoria si tiene)
  const [kmInput, setKmInput] = useState(''); // kilometraje que el técnico escribe si la orden aún no lo tiene
  const [kmSaving, setKmSaving] = useState(false);
  const [kmError, setKmError] = useState('');
  const [observacion, setObservacion] = useState(''); // observación general de la revisión (el admin la aprueba antes de que la vea el cliente)
  const [bornes, setBornes] = useState(null); // estado de los bornes de la batería: 'bien' | 'mal' | null
  const [reprobar, setReprobar] = useState(false); // corregir primero y volver a probar con el escáner
  const [scannerFotos, setScannerFotos] = useState([]); // fotos del escáner con los códigos de avería (una o varias)
  const [falloActual, setFalloActual] = useState(null); // ¿el escáner muestra una falla actual? 'si' | 'no' | null
  const [valorDiag, setValorDiag] = useState(''); // valor del diagnóstico de falla (opcional; lo puede poner el admin)
  const [porOrdenar, setPorOrdenar] = useState(null); // sistemas con hallazgos, mientras se pregunta el orden
  const [elegidos, setElegidos] = useState([]); // orden que va marcando el técnico (más urgente primero)
  const [statusMsg, setStatusMsg] = useState({ text: '', type: '' });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [showPhotoUpload, setShowPhotoUpload] = useState(false);
  
  const [revisionCategories, setRevisionCategories] = useState(REVISION_CATEGORIES_DEFAULT);

  const fetchConfig = async () => {
    try {
      const res = await fetch(`${API_URL}/settings/revision_form`);
      const data = await res.json();
      if (data && data.categories) {
        setRevisionCategories(data.categories);
      }
    } catch (e) {
      console.warn('No se pudo cargar la config del formulario, usando valores por defecto');
    }
  };

  // Con internet lento en el taller, esta carga puede tardar o fallar — antes
  // eso se veía igual que "no hay vehículos" (la variable loading nunca se
  // usaba en el render). Ahora se distingue cargando / error de conexión /
  // realmente vacío, y un fallo reintenta solo unas pocas veces antes de
  // pedirle al técnico que reintente a mano.
  //
  // fetchGenRef evita que dos llamadas a fetchOrders() se pisen entre sí —
  // en particular, el doble montaje de React (StrictMode en desarrollo)
  // dispara este efecto dos veces, y sin esta guarda cada montaje arranca su
  // propia cadena de reintentos por separado, haciendo que los reintentos
  // nunca terminen (una cadena "vieja" seguía reintentando después de que la
  // "nueva" ya había mostrado el error).
  const fetchGenRef = useRef(0);
  const MAX_RETRIES = 3;

  const fetchOrders = () => {
    const gen = ++fetchGenRef.current;
    setLoading(true);
    setLoadError(false);
    setRetryCount(0);

    const tryFetch = (retryNum) => {
      fetchOrdersResumen()
        .then(data => {
          if (fetchGenRef.current !== gen) return; // una llamada más nueva ya tomó el control
          setOrders(data.filter(o => o.estado !== 'Entregado'));
          setLoading(false);
        })
        .catch(() => {
          if (fetchGenRef.current !== gen) return;
          if (retryNum < MAX_RETRIES) {
            const next = retryNum + 1;
            setRetryCount(next);
            setTimeout(() => { if (fetchGenRef.current === gen) tryFetch(next); }, next * 3000);
          } else {
            setLoading(false);
            setLoadError(true);
          }
        });
    };
    tryFetch(0);
  };

  useEffect(() => {
    fetchOrders();
    fetchConfig();
  }, []);

  // ── Borrador automático de la revisión ──────────────────────────────────
  // Lo que el técnico va llenando se guarda en el propio dispositivo (por
  // orden) mientras escribe, así si la app se recarga, se cierra o el celular
  // mata la pestaña, al volver a abrir esa orden —o al reabrir la app— todo
  // sigue ahí. Se borra solo cuando el reporte se envía con éxito.
  const draftKey = (id) => `revision_draft_${id}`;
  const ACTIVE_KEY = 'revision_active_order';

  const openOrder = (o) => {
    let draft = null;
    try { draft = JSON.parse(localStorage.getItem(draftKey(o.id)) || 'null'); } catch { /* borrador dañado: se ignora */ }
    setReportData(draft?.reportData || {});
    setReprobar(!!draft?.reprobar);
    setScannerFotos(draft?.scannerFotos || (draft?.scannerFoto ? [draft.scannerFoto] : []));
    setPernos(draft?.pernos || null);
    setPernosFoto(draft?.pernosFoto || null);
    setBornes(draft?.bornes || null);
    setObservacion(draft?.observacion || '');
    // Si ya se había subido una revisión, se conserva lo respondido sobre la falla.
    const previo = (o.reports || []).slice().sort((a, b) => new Date(b.fecha) - new Date(a.fecha))[0];
    const diagPrevio = previo?.items?.find(i => i.item === ITEM_DIAGNOSTICO);
    setFalloActual(draft?.falloActual ?? (previo?.falloActual === undefined ? null : (previo.falloActual ? 'si' : 'no')));
    setValorDiag(draft?.valorDiag ?? (Number(diagPrevio?.manoObra) > 0 ? String(diagPrevio.manoObra) : ''));
    setPorOrdenar(null);
    setKmInput(''); setKmError('');
    setSelectedOrder(o);
    try { localStorage.setItem(ACTIVE_KEY, String(o.id)); } catch { /* sin espacio/bloqueado */ }
  };

  const closeOrder = () => {
    setSelectedOrder(null);
    try { localStorage.removeItem(ACTIVE_KEY); } catch { /* nada */ }
  };

  const clearDraft = (id) => {
    try {
      localStorage.removeItem(draftKey(id));
      localStorage.removeItem(ACTIVE_KEY);
    } catch { /* nada */ }
  };

  useEffect(() => {
    if (!selectedOrder) return;
    const hasData = Object.keys(reportData).length > 0
      || scannerFotos.length > 0
      || pernos || bornes || observacion
      || reprobar || falloActual;
    if (!hasData) return;
    try {
      localStorage.setItem(draftKey(selectedOrder.id), JSON.stringify({ reportData, scannerFotos, reprobar, pernos, pernosFoto, bornes, observacion, falloActual, valorDiag, savedAt: Date.now() }));
    } catch (e) {
      console.warn('No se pudo guardar el borrador de la revisión', e);
    }
  }, [selectedOrder, reportData, scannerFotos, reprobar, pernos, pernosFoto, bornes, observacion, falloActual, valorDiag]);

  // Si la app se recargó con una revisión a medias, reabre esa orden sola
  // apenas cargue la lista de vehículos (una sola vez).
  const resumedRef = useRef(false);
  useEffect(() => {
    if (resumedRef.current || loading || orders.length === 0) return;
    resumedRef.current = true;
    let id = null;
    try { id = localStorage.getItem(ACTIVE_KEY); } catch { /* nada */ }
    const o = id && orders.find(x => String(x.id) === id);
    if (o) openOrder(o);
  }, [loading, orders]);

  const handleItemStateChange = (category, item, state) => {
    setReportData(prev => {
      const key = `${category}-${item}`;
      const current = prev[key] || {};
      // Sin estado (checkbox desmarcado) o repetir el mismo estado ya activo = quitar el ítem del reporte
      if (!state || current.state === state) {
        const next = { ...prev };
        delete next[key];
        return next;
      }
      const { desgaste, ...sinDesgaste } = current;
      return {
        ...prev,
        // La causa del desgaste solo aplica mientras el ítem esté en "Malo".
        [key]: { ...(state === 'Malo' ? current : sinDesgaste), state, category, item, requiereRepuesto: state === 'Malo' ? true : current.requiereRepuesto }
      };
    });
  };

  // Marca/desmarca una causa de desgaste (bajo nivel / rayado / cristalizado) de pastillas o discos.
  const toggleDesgaste = (category, item, causa) => {
    setReportData(prev => {
      const key = `${category}-${item}`;
      const actual = desgasteLista(prev[key]);
      const nueva = actual.includes(causa) ? actual.filter(c => c !== causa) : [...actual, causa];
      return { ...prev, [key]: { ...prev[key], desgaste: DESGASTE_OPCIONES.map(o => o.key).filter(k => nueva.includes(k)) } };
    });
  };

  const handleDetail = (category, item, field, value) => {
    setReportData(prev => ({
      ...prev,
      [`${category}-${item}`]: { ...prev[`${category}-${item}`], [field]: value }
    }));
  };

  // Las fotos de cámara vienen sin comprimir (varios MB cada una) — al subir
  // varias de una sola vez en submitReport(), la petición fácilmente supera
  // el límite del servidor y falla en silencio (antes no se revisaba el
  // resultado de esa petición). Se reduce cada foto aquí antes de guardarla
  // en el estado, así el reporte completo pesa una fracción de lo que pesaba.
  const compressImage = (file, maxDim = 1280, quality = 0.72) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (ev) => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width >= height) { height = Math.round(height * maxDim / width); width = maxDim; }
          else { width = Math.round(width * maxDim / height); height = maxDim; }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = reject;
      img.src = ev.target.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });

  const handlePhotoCapture = async (category, item, file) => {
    if (!file) return;
    try {
      const dataUrl = await compressImage(file);
      handleDetail(category, item, 'foto', dataUrl);
    } catch {
      // Si por algo falla comprimir (formato raro, etc), se usa la foto
      // original tal cual en vez de perderla.
      const reader = new FileReader();
      reader.onload = ev => handleDetail(category, item, 'foto', ev.target.result);
      reader.readAsDataURL(file);
    }
  };

  // Foto del escáner: más resolución que las demás fotos, para que los
  // códigos se lean bien en el informe.
  const handleScannerPhoto = async (files) => {
    for (const file of Array.from(files || [])) {
      let src;
      try {
        src = await compressImage(file, 1800, 0.82);
      } catch {
        src = await new Promise(resolve => {
          const reader = new FileReader();
          reader.onload = ev => resolve(ev.target.result);
          reader.readAsDataURL(file);
        });
      }
      setScannerFotos(prev => [...prev, src]);
    }
  };

  const handlePernosPhoto = async (file) => {
    if (!file) return;
    try {
      setPernosFoto(await compressImage(file));
    } catch {
      const reader = new FileReader();
      reader.onload = ev => setPernosFoto(ev.target.result);
      reader.readAsDataURL(file);
    }
  };

  const buildWhatsAppMessage = (items, nScannerFotos, ordenSistemas) => {
    const o = selectedOrder;
    const fecha = new Date().toLocaleDateString('es-CO');
    const fmtNum = (n) => Number(n || 0).toLocaleString('es-CO', { minimumFractionDigits: 0 });

    const conAtencion = items.filter(i => i.state === 'Malo');
    const insumos = items.filter(i => i.state === 'Necesario');
    const servicios = items.filter(i => i.state === 'Realizar');

    let totalMO = 0;
    let msg = `*REVISION TECNICA*\n`;
    msg += `*${o.placa}* | ${o.marca} ${o.modelo}\n`;
    msg += `${fecha}\n`;
    if (o.kilometraje) msg += `${fmtNum(o.kilometraje)} km\n`;
    msg += `\n`;

    if (conAtencion.length > 0) {
      msg += `*REQUIERE ATENCION:*\n`;
      conAtencion.forEach(i => {
        msg += `- ${i.item} (${i.category}) - ${i.state.toUpperCase()}${desgasteTxt(i) ? ` - ${desgasteTxt(i).toUpperCase()}` : ''}\n`;
        if (i.manoObra) {
          totalMO += Number(i.manoObra);
          msg += `  M.O: $${fmtNum(i.manoObra)}`;
        }
        const extras = [];
        if (i.requiereRepuesto) extras.push('requiere repuesto');
        if (i.recibeReparacion) extras.push('reparacion');
        if (extras.length) msg += ` | ${extras.join(', ')}`;
        if (i.manoObra || extras.length) msg += `\n`;
      });
      msg += `\n`;
    }

    if (insumos.length > 0) {
      msg += `*INSUMOS NECESARIOS:*\n`;
      insumos.forEach(i => {
        msg += `- ${i.item}${i.cantidad && i.cantidad > 1 ? ` (x${i.cantidad})` : ''}\n`;
      });
      msg += `\n`;
    }

    if (servicios.length > 0) {
      msg += `*SERVICIOS ESPECIALIZADOS:*\n`;
      servicios.forEach(i => {
        msg += `- ${i.item}${i.area ? ` - ${i.area}` : ''}`;
        if (i.manoObra) {
          totalMO += Number(i.manoObra);
          msg += ` | $${fmtNum(i.manoObra)}`;
        }
        msg += `\n`;
      });
      msg += `\n`;
    }

    if (ordenSistemas.length > 0) {
      msg += `*ORDEN SUGERIDO DE REPARACION:*\n`;
      ordenSistemas.forEach((s, i) => { msg += `${i + 1}. ${s}\n`; });
      msg += `\n`;
    }
    msg += `*FALLA ACTUAL (ESCANER):* ${falloActual === 'si' ? 'SI' : 'NO'}\n`;
    msg += `*PERNOS DE SEGURIDAD:* ${pernos === 'si' ? 'SI (foto del seguro adjunta en el informe)' : 'NO'}\n`;
    msg += `*BORNES DE BATERIA:* ${bornes === 'mal' ? 'MAL' : 'BIEN'}\n`;
    if (nScannerFotos > 0) {
      msg += `*ESCANER:* ${nScannerFotos} foto${nScannerFotos > 1 ? 's' : ''} de los codigos de averia adjunta${nScannerFotos > 1 ? 's' : ''} en el informe

`;
    }

    const buenas = items.filter(i => i.state === 'Bueno');
    if (buenas.length > 0) {
      msg += `En buen estado: ${buenas.length} items revisados\n\n`;
    }

    if (totalMO > 0) {
      msg += `*TOTAL ESTIMADO M.O: $${fmtNum(totalMO)}*\n`;
    }

    return msg.trim();
  };

  // Si el admin no puso el kilometraje al crear la orden, el técnico debe
  // ponerlo antes de empezar la revisión (se guarda en la orden).
  const guardarKm = async () => {
    const km = kmNum(kmInput);
    if (km <= 0 || km > 3000000) { setKmError('Escribe un kilometraje válido (solo números).'); return; }
    setKmSaving(true); setKmError('');
    try {
      const res = await fetch(`${API_URL}/orders/${selectedOrder.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kilometraje: String(km) })
      });
      if (!res.ok) throw new Error('rechazado');
      setSelectedOrder(prev => ({ ...prev, kilometraje: String(km) }));
      setOrders(prev => prev.map(o => o.id === selectedOrder.id ? { ...o, kilometraje: String(km) } : o));
      setKmInput('');
    } catch {
      setKmError('No se pudo guardar. Revisa la conexión e intenta de nuevo.');
    } finally {
      setKmSaving(false);
    }
  };

  const submitReport = async () => {
    if (!kmNum(selectedOrder?.kilometraje)) {
      setAlerta({ titulo: 'Falta el kilometraje', texto: 'Escribe el kilometraje del vehículo para poder subir la revisión.' });
      return;
    }
    // El reporte no se puede subir sin foto del escáner — ni en esta
    // revisión ni ya guardada en la orden de un envío anterior. Se valida
    // antes de abrir WhatsApp o tocar el servidor.
    // Tampoco sin responder lo de los pernos de seguridad (con foto del seguro
    // si los tiene) ni el estado de los bornes de la batería.
    const yaTienePernosFoto = tieneFotoTipo(selectedOrder, 'pernos');
    if (!pernos) {
      setAlerta({ titulo: 'Falta responder los pernos', texto: 'Indica si el vehículo tiene pernos de seguridad (Sí o No) antes de subir la revisión.' });
      return;
    }
    if (pernos === 'si' && !pernosFoto && !yaTienePernosFoto) {
      setAlerta({ titulo: 'Falta la foto del seguro', texto: 'El vehículo tiene pernos de seguridad: toma la foto del seguro de los pernos para poder subir la revisión.' });
      return;
    }
    if (!bornes) {
      setAlerta({ titulo: 'Faltan los bornes de la batería', texto: 'Revisa los bornes de la batería y marca si están Bien o Mal antes de subir la revisión.' });
      return;
    }
    // Pastillas/discos en "Malo" deben decir por qué (bajo nivel, rayado, cristalizado):
    // evita discusiones con el cliente cuando el grosor está bien pero están cristalizados.
    const sinCausa = Object.values(reportData).filter(faltaCausaDesgaste);
    if (sinCausa.length > 0) {
      setAlerta({
        titulo: 'Falta la causa del desgaste',
        texto: `Indica por qué están en mal estado (bajo nivel, rayado o cristalizado): ${sinCausa.map(i => i.item).join(' | ')}`
      });
      return;
    }
    const yaTieneEscaner = tieneFotoTipo(selectedOrder, 'escaner');
    if (scannerFotos.length === 0 && !yaTieneEscaner) {
      setAlerta({ titulo: 'Falta la foto del escáner', texto: 'No puedes subir el reporte sin adjuntar al menos una foto del escáner con los códigos de avería. Tómala en la sección "Escáner — códigos de avería" al final del formulario y vuelve a intentar.' });
      return;
    }
    if (!falloActual) {
      setAlerta({ titulo: 'Falta responder sobre la falla', texto: 'Indica si el escáner muestra una falla actual (Sí o No), debajo de las fotos del escáner.' });
      return;
    }
    // Último paso: en qué orden se deben reparar los sistemas con hallazgos.
    const sistemas = sistemasConHallazgos(armarItems().items);
    if (sistemas.length > 1) {
      setElegidos((selectedOrder.ordenSistemas || []).filter(x => sistemas.includes(x)));
      setPorOrdenar(sistemas);
      return;
    }
    enviarReporte(sistemas);
  };

  // Arma los ítems tal como se van a subir (y las fotos de hallazgos aparte).
  const armarItems = () => {
    // Cualquier ítem de Insumos/Servicios Especializados solo llega a reportData
    // marcado por el técnico (el checkbox); nunca debe subirse con estado vacío —
    // si así queda, se ve como "NULL" en el reporte y además transferToQuote() en
    // la vista de admin lo descarta silenciosamente al armar la cotización.
    const itemsRaw = Object.values(reportData).map(it => {
      if (it.category === 'Insumos' && !it.state) return { ...it, state: 'Necesario' };
      if (it.category === 'Servicios Especializados' && !it.state) return { ...it, state: 'Realizar' };
      return it;
    });
    // Las fotos de hallazgos se suben a order.fotos (igual que las demás fotos de la
    // orden) para no duplicar la imagen en base64 dentro del reporte también.
    const fotosHallazgos = itemsRaw
      .filter(it => it.foto)
      .map(it => ({ src: it.foto, descripcion: `${it.item} — ${it.category} (Malo)` }));
    const items = itemsRaw.map(({ foto, prioridad, ...rest }) => rest);
    // Los bornes entran como un ítem más del reporte (si están mal, urgente).
    if (!items.some(i => i.item === 'Bornes de la batería')) {
      items.push({
        category: 'Batería / Eléctrico', item: 'Bornes de la batería',
        state: bornes === 'mal' ? 'Malo' : 'Bueno',
        ...(bornes === 'mal' ? { requiereRepuesto: false, recibeReparacion: true } : {})
      });
    }
    // Falla actual en el escáner: entra sola como servicio de diagnóstico ($0 si nadie puso valor).
    if (falloActual === 'si') {
      items.push({ category: 'Servicios Especializados', item: ITEM_DIAGNOSTICO, state: 'Realizar', manoObra: valorDiag || '0' });
    }
    return { items, fotosHallazgos };
  };

  const enviarReporte = async (ordenSistemas) => {
    setPorOrdenar(null);
    const { items, fotosHallazgos } = armarItems();
    const fotoPernos = pernos === 'si' && pernosFoto
      ? [{ src: pernosFoto, descripcion: 'Seguro de los pernos de seguridad', tipo: 'pernos' }]
      : [];
    const fotosEscaner = scannerFotos.map((src, i) => ({
      src, descripcion: `Escáner — códigos de avería${scannerFotos.length > 1 ? ` (${i + 1} de ${scannerFotos.length})` : ''}`, tipo: 'escaner'
    }));

    // Abrir WhatsApp ANTES del await para evitar bloqueo de popup del navegador
    const mensaje = buildWhatsAppMessage(items, fotosEscaner.length, ordenSistemas);
    const waUrl = `https://wa.me/573014697942?text=${encodeURIComponent(mensaje)}`;
    window.open(waUrl, '_blank');

    const payload = {
      orderId: selectedOrder.id,
      items,
      scannerCodes: [],
      precioDiagnostico: 0,
      reprobarDespues: reprobar,
      pernosSeguridad: pernos === 'si',
      falloActual: falloActual === 'si',
      fecha: new Date().toISOString()
    };
    try {
      if (fotosHallazgos.length > 0 || fotosEscaner.length > 0 || fotoPernos.length > 0) {
        const orderRes = await fetch(`${API_URL}/orders/${selectedOrder.id}`);
        if (!orderRes.ok) throw new Error('No se pudo leer la orden para guardar las fotos');
        const orderActual = await orderRes.json();
        // Las fotos del escáner de este envío reemplazan a las del envío anterior (el formulario trae el juego completo), en vez de acumularse.
        const fotosActuales = (orderActual.fotos || []).filter(f => !(fotosEscaner.length > 0 && f?.tipo === 'escaner') && !(fotoPernos.length > 0 && f?.tipo === 'pernos'));
        // Antes esta petición no se revisaba: si el servidor la rechazaba
        // (payload muy grande, conexión mala), el reporte seguía y mostraba
        // "éxito" aunque las fotos nunca quedaran guardadas en la orden.
        const fotosRes = await fetch(`${API_URL}/orders/${selectedOrder.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fotos: [...fotosActuales, ...fotosEscaner, ...fotoPernos, ...fotosHallazgos] })
        });
        if (!fotosRes.ok) throw new Error('El servidor rechazó el guardado de las fotos');
      }
      // Un pedido activo tiene un solo reporte "vigente": si el técnico ya había
      // subido uno para esta orden, lo actualizamos en vez de crear otro — antes
      // cada envío creaba una fila nueva y el admin podía quedarse viendo la vieja.
      const existingRes = await fetch(`${API_URL}/reports?orderId=${selectedOrder.id}`);
      const existingReports = await existingRes.json();
      const existing = Array.isArray(existingReports) && existingReports.length > 0
        ? existingReports.sort((a, b) => new Date(b.fecha) - new Date(a.fecha))[0]
        : null;

      // Solo se borra el borrador local si el servidor confirmó el guardado.
      // Observación general: si el técnico no escribió nada nuevo (vacía o igual
      // a la que ya envió), se conserva lo que el admin editó/aprobó. Si escribe
      // algo distinto, vuelve a quedar pendiente de aprobación.
      const obs = observacion.trim();
      const conservar = existing && (!obs || obs === existing.observacionGeneralOriginal);
      const obsCampos = conservar
        ? { observacionGeneral: existing.observacionGeneral, observacionGeneralOriginal: existing.observacionGeneralOriginal, observacionAprobada: existing.observacionAprobada }
        : (obs ? { observacionGeneral: obs, observacionGeneralOriginal: obs, observacionAprobada: false } : {});
      Object.assign(payload, obsCampos);
      // Si el admin ya le puso valor al diagnóstico y el técnico no escribió uno, se conserva.
      const diag = payload.items.find(i => i.item === ITEM_DIAGNOSTICO);
      const diagAnterior = existing?.items?.find(i => i.item === ITEM_DIAGNOSTICO);
      if (diag && !valorDiag && Number(diagAnterior?.manoObra) > 0) diag.manoObra = diagAnterior.manoObra;

      const reportRes = existing
        ? await fetch(`${API_URL}/reports/${existing.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...payload, id: existing.id })
          })
        : await fetch(`${API_URL}/reports`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });
      if (!reportRes.ok) throw new Error('El servidor rechazó el reporte');
      const ordenRes = await fetch(`${API_URL}/orders/${selectedOrder.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ordenSistemas })
      });
      if (!ordenRes.ok) throw new Error('El servidor rechazó el orden de reparación');
      clearDraft(selectedOrder.id);
      setStatusMsg({ text: '✓ Reporte subido — revisa WhatsApp', type: 'success' });
      setTimeout(() => {
        setSelectedOrder(null);
        setReportData({});
        setScannerFotos([]);
        setPernos(null); setPernosFoto(null); setBornes(null); setObservacion('');
        setReprobar(false); setFalloActual(null); setValorDiag('');
        setStatusMsg({ text: '', type: '' });
        fetchOrders();
      }, 2000);
    } catch (e) { setStatusMsg({ text: '✗ Error al subir el reporte', type: 'error' }); }
  };

  // Los técnicos deben ver TODOS los vehículos activos (Recepción, Ingresos
  // Rápidos, Proceso, Calidad, etc.) en una sola lista — solo los ya
  // Entregados quedan afuera (eso ya se filtra en fetchOrders). Ya no se
  // separan por "cotización autorizada": ese paso de autorización se quitó,
  // ahora "Servicios a Realizar" (llenado a mano por el admin) es lo que le
  // dice al técnico qué hacer.
  // Igual que en el Kanban del admin: de las citas solo se ven las del próximo
  // día más cercano (más las atrasadas sin resolver).
  const hoyLocal = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
  const proximaCitaFecha = orders
    .filter(o => o.estado === 'Con Cita' && o.citaFecha && o.citaFecha >= hoyLocal)
    .map(o => o.citaFecha).sort()[0] || hoyLocal;
  const activeOrders = orders.filter(o => o.estado !== 'Con Cita' || !o.citaFecha || o.citaFecha <= proximaCitaFecha);

  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg)', color: 'var(--text)' }}>
      
      {selectedOrder ? (
        <div style={{ paddingBottom: '2rem' }}>
          <div className="tech-header">
            <button className="btn-secondary" onClick={closeOrder} style={{ padding: '0.4rem 0.8rem', fontSize: '0.95rem' }}>
              <ArrowLeft size={16} /> Volver
            </button>
            <div style={{ textAlign: 'center' }}>
              <div style={{ fontWeight: 900, fontSize: '1.2rem', lineHeight: 1 }}>{selectedOrder.placa}</div>
              <div style={{ fontSize: '1rem', color: 'var(--text-muted)' }}>{selectedOrder.marca} {selectedOrder.modelo}</div>
            </div>
            <button className="btn-success" onClick={submitReport} style={{ padding: '0.4rem 0.8rem', fontSize: '0.95rem' }}>
              <SendHorizonal size={16} /> Enviar
            </button>
          </div>

          <div style={{ maxWidth: 800, margin: '0 auto', padding: '1.5rem' }}>
            {statusMsg.text && <div className={`toast toast-${statusMsg.type}`} style={{ marginBottom: '1rem' }}>{statusMsg.text}</div>}

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.75rem', marginBottom: '1.5rem' }}>
              {selectedOrder.kilometraje && (
                <div className="card" style={{ padding: '0.75rem', borderLeft: '4px solid #3b82f6', marginBottom: 0 }}>
                  <div style={{ fontSize: '0.85rem', fontWeight: 800, color: '#3b82f6', textTransform: 'uppercase' }}>KM</div>
                  <div style={{ fontSize: '1.3rem', fontWeight: 900 }}>{fmt(selectedOrder.kilometraje)}</div>
                </div>
              )}
              {selectedOrder.notas && (
                <div className="card" style={{ padding: '0.75rem', borderLeft: '4px solid var(--warning)', marginBottom: 0 }}>
                  <div style={{ fontSize: '0.85rem', fontWeight: 800, color: 'var(--warning)', textTransform: 'uppercase' }}>Notas</div>
                  <div style={{ fontSize: '1.1rem', fontWeight: 600 }}>{selectedOrder.notas}</div>
                </div>
              )}
            </div>

            {selectedOrder.servicios && (
              <div className="card" style={{ borderLeft: '4px solid var(--primary)', padding: '1rem' }}>
                <div style={{ fontSize: '0.85rem', fontWeight: 800, color: 'var(--primary)', textTransform: 'uppercase', marginBottom: '0.4rem' }}>Servicios Solicitados</div>
                <div style={{ fontSize: '1.1rem', fontWeight: 600 }}>{selectedOrder.servicios}</div>
              </div>
            )}

            {Object.entries(revisionCategories).map(([category, items]) => (
              <div key={category} className="card" style={{ marginBottom: '1rem', padding: '1rem' }}>
                <h3 style={{ fontSize: '1rem', fontWeight: 800, textTransform: 'uppercase', color: 'var(--text-muted)', marginBottom: '1rem', borderBottom: '1px solid var(--border)', paddingBottom: '0.4rem' }}>{category}</h3>
                {items.map(item => {
                  const key = `${category}-${item}`;
                  const data = reportData[key];

                  if (category === 'Insumos') {
                    const isSelected = data?.state === 'Necesario';
                    return (
                      <div key={item} style={{ marginBottom: '0.75rem', paddingBottom: '0.75rem', borderBottom: '1px solid rgba(255,255,255,0.03)' }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', cursor: 'pointer', flex: 1 }}>
                            <input type="checkbox" checked={isSelected} onChange={e => handleItemStateChange(category, item, e.target.checked ? 'Necesario' : null)} style={{ width: 18, height: 18 }} />
                            <span style={{ fontSize: '1.1rem', fontWeight: 600 }}>{item}</span>
                          </label>
                          {isSelected && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                              <span style={{ fontSize: '0.85rem', fontWeight: 700, color: 'var(--text-muted)' }}>CANT:</span>
                              <input type="number" min="1" style={{ width: 60, padding: '0.3rem', textAlign: 'center' }} value={data?.cantidad || 1} onChange={e => handleDetail(category, item, 'cantidad', parseInt(e.target.value) || 1)} />
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  }

                  if (category === 'Servicios Especializados') {
                    const isSelected = data?.state === 'Realizar';
                    const isDiagnostico = item === 'Diagnostico Profundo en';
                    return (
                      <div key={item} style={{ marginBottom: '0.75rem', paddingBottom: '0.75rem', borderBottom: '1px solid rgba(255,255,255,0.03)' }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', cursor: 'pointer' }}>
                            <input type="checkbox" checked={isSelected} onChange={e => handleItemStateChange(category, item, e.target.checked ? 'Realizar' : null)} style={{ width: 18, height: 18 }} />
                            <span style={{ fontSize: '1.1rem', fontWeight: 600 }}>{item}</span>
                          </label>
                          {isSelected && isDiagnostico && (
                            <select value={data?.area || ''} onChange={e => handleDetail(category, item, 'area', e.target.value)} style={{ padding: '0.3rem', fontSize: '0.85rem', borderRadius: 6, flex: 1, minWidth: 120 }}>
                              <option value="">-- Seleccionar Área --</option>
                              {DIAGNOSTICO_AREAS.map(a => <option key={a} value={a}>{a}</option>)}
                            </select>
                          )}
                          {isSelected && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                              <span style={{ fontSize: '0.85rem', fontWeight: 700, color: 'var(--text-muted)' }}>VALOR ($):</span>
                              <input type="text" className="price-input" style={{ width: 110, padding: '0.3rem' }} value={data?.manoObra ? fmt(data.manoObra) : ''} onChange={e => handleDetail(category, item, 'manoObra', e.target.value.replace(/\D/g, ''))} />
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  }

                  const isGood = data?.state === 'Bueno';
                  const isBad = data?.state === 'Malo';
                  return (
                    <div key={item} style={{ marginBottom: '0.75rem', paddingBottom: '0.75rem', borderBottom: '1px solid rgba(255,255,255,0.03)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <span style={{ fontSize: '1.1rem', fontWeight: 600 }}>{item}</span>
                        <div style={{ display: 'flex', gap: '0.3rem' }}>
                          <button type="button" className={isGood ? 'state-btn good' : 'state-btn'} style={{ padding: '0.3rem 0.6rem', fontSize: '0.85rem' }} onClick={() => handleItemStateChange(category, item, 'Bueno')}>Bueno</button>
                          <button type="button" className={isBad ? 'state-btn bad' : 'state-btn'} style={{ padding: '0.3rem 0.6rem', fontSize: '0.85rem' }} onClick={() => handleItemStateChange(category, item, 'Malo')}>Malo</button>
                        </div>
                      </div>
                      {isBad && esFrenoDesgastable(item, category) && (
                        <div style={{ marginTop: '0.75rem', padding: '0.75rem', borderRadius: 10, background: 'var(--bg)', border: `1.5px solid ${desgasteLista(data).length ? 'rgba(16,185,129,0.5)' : 'rgba(239,68,68,0.6)'}` }}>
                          <div style={{ fontSize: '0.88rem', fontWeight: 800, marginBottom: '0.5rem', color: desgasteLista(data).length ? 'var(--text)' : '#ef4444' }}>
                            ¿Por qué están en mal estado? * <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>(marca una o varias)</span>
                          </div>
                          <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                            {DESGASTE_OPCIONES.map(op => {
                              const on = desgasteLista(data).includes(op.key);
                              return (
                                <button key={op.key} type="button" onClick={() => toggleDesgaste(category, item, op.key)}
                                  style={{ flex: '1 1 30%', minWidth: 96, padding: '0.55rem 0.5rem', borderRadius: 10, cursor: 'pointer', fontWeight: 800, fontSize: '0.95rem',
                                    border: on ? '2px solid var(--primary)' : '1.5px solid var(--border)',
                                    background: on ? 'rgba(99,102,241,0.18)' : 'transparent', color: on ? 'var(--primary)' : 'var(--text)' }}>
                                  {on ? '✓ ' : ''}{op.label}
                                </button>
                              );
                            })}
                          </div>
                          <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.5rem', lineHeight: 1.45 }}>
                            {DESGASTE_OPCIONES.map(op => <div key={op.key}><strong>{op.label}:</strong> {op.ayuda}</div>)}
                          </div>
                        </div>
                      )}
                      {isBad && (
                        <div className="form-grid-2" style={{ marginTop: '0.75rem', padding: '0.75rem', background: 'var(--bg)', borderRadius: 10, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                          <label style={{ fontSize: '0.85rem', fontWeight: 700 }}>Mano de Obra ($):<input type="text" className="price-input" value={data?.manoObra ? fmt(data.manoObra) : ''} onChange={e => handleDetail(category, item, 'manoObra', e.target.value.replace(/\D/g, ''))} /></label>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', justifyContent: 'center' }}>
                            <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '1rem', fontWeight: 600 }}><input type="checkbox" checked={data?.requiereRepuesto || false} onChange={e => handleDetail(category, item, 'requiereRepuesto', e.target.checked)} />Repuesto</label>
                            <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '1rem', fontWeight: 600 }}><input type="checkbox" checked={data?.recibeReparacion || false} onChange={e => handleDetail(category, item, 'recibeReparacion', e.target.checked)} />Reparación</label>
                          </div>
                        </div>
                      )}
                      {isBad && (
                        <div style={{ marginTop: '0.6rem' }}>
                          {data?.foto ? (
                            <div style={{ position: 'relative', display: 'inline-block' }}>
                              <img src={data.foto} alt="foto del hallazgo" style={{ width: 90, height: 90, objectFit: 'cover', borderRadius: 8, border: '1px solid var(--border)', display: 'block' }} />
                              <button type="button" onClick={() => handleDetail(category, item, 'foto', null)}
                                style={{ position: 'absolute', top: -6, right: -6, background: 'var(--error)', border: 'none', borderRadius: '50%', width: 20, height: 20, color: 'white', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                <X size={12} />
                              </button>
                            </div>
                          ) : (
                            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', padding: '0.5rem 0.8rem', border: '1.5px dashed var(--warning)', borderRadius: 8, color: 'var(--warning)', fontSize: '0.85rem', fontWeight: 700, cursor: 'pointer' }}>
                              <Camera size={16} /> Tomar foto del hallazgo
                              <input type="file" accept="image/*" capture="environment" style={{ display: 'none' }} onChange={e => handlePhotoCapture(category, item, e.target.files?.[0])} />
                            </label>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}

            <div className="card" style={{ padding: '1rem', borderLeft: `4px solid ${pernos ? 'var(--success)' : 'var(--warning)'}` }}>
              <h3 className="section-title" style={{ fontSize: '0.8rem' }}>¿El vehículo tiene pernos de seguridad? *</h3>
              <div style={{ display: 'flex', gap: '0.5rem', marginBottom: pernos === 'si' ? '0.75rem' : 0 }}>
                <button type="button" className={pernos === 'si' ? 'state-btn good' : 'state-btn'} style={{ padding: '0.5rem 1.4rem', fontSize: '1rem' }} onClick={() => setPernos('si')}>Sí</button>
                <button type="button" className={pernos === 'no' ? 'state-btn good' : 'state-btn'} style={{ padding: '0.5rem 1.4rem', fontSize: '1rem' }} onClick={() => { setPernos('no'); setPernosFoto(null); }}>No</button>
              </div>
              {pernos === 'si' && (
                pernosFoto ? (
                  <div style={{ position: 'relative', display: 'inline-block' }}>
                    <img src={pernosFoto} alt="seguro de los pernos" style={{ width: 120, height: 120, objectFit: 'cover', borderRadius: 10, border: '1px solid var(--border)', display: 'block' }} />
                    <button type="button" onClick={() => setPernosFoto(null)}
                      style={{ position: 'absolute', top: -6, right: -6, background: 'var(--error)', border: 'none', borderRadius: '50%', width: 22, height: 22, color: 'white', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <X size={13} />
                    </button>
                  </div>
                ) : (
                  <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem', padding: '0.9rem', border: '1.5px dashed var(--warning)', borderRadius: 10, color: 'var(--warning)', fontWeight: 700, cursor: 'pointer' }}>
                    <Camera size={18} /> Tomar foto del seguro de los pernos
                    <input type="file" accept="image/*" capture="environment" style={{ display: 'none' }} onChange={e => { handlePernosPhoto(e.target.files?.[0]); e.target.value = ''; }} />
                  </label>
                )
              )}
            </div>

            <div className="card" style={{ padding: '1rem', borderLeft: `4px solid ${bornes ? (bornes === 'mal' ? 'var(--error)' : 'var(--success)') : 'var(--warning)'}` }}>
              <h3 className="section-title" style={{ fontSize: '0.8rem' }}>Bornes de la batería *</h3>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <button type="button" className={bornes === 'bien' ? 'state-btn good' : 'state-btn'} style={{ padding: '0.5rem 1.4rem', fontSize: '1rem' }} onClick={() => setBornes('bien')}>Bien</button>
                <button type="button" className={bornes === 'mal' ? 'state-btn bad' : 'state-btn'} style={{ padding: '0.5rem 1.4rem', fontSize: '1rem' }} onClick={() => setBornes('mal')}>Mal</button>
              </div>
            </div>

            <div className="card" style={{ padding: '1rem' }}>
              <h3 className="section-title" style={{ fontSize: '0.8rem' }}>Observación general (opcional)</h3>
              <textarea value={observacion} onChange={e => setObservacion(e.target.value)} rows={3}
                placeholder="Algo que el cliente deba saber de la revisión..."
                style={{ width: '100%', fontSize: '1rem', padding: '0.7rem', borderRadius: 10, border: '1px solid var(--border)', background: 'var(--bg)', color: 'var(--text)', fontFamily: 'inherit', resize: 'vertical' }} />
              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.3rem' }}>El administrador la revisa antes de que salga al cliente.</div>
            </div>

            <label className="card" style={{ padding: '1rem', display: 'flex', alignItems: 'flex-start', gap: '0.75rem', cursor: 'pointer', borderLeft: `4px solid ${reprobar ? '#f59e0b' : 'var(--border)'}`, background: reprobar ? 'rgba(245,158,11,0.08)' : undefined }}>
              <input type="checkbox" checked={reprobar} onChange={e => setReprobar(e.target.checked)} style={{ width: 22, height: 22, marginTop: 2, flexShrink: 0 }} />
              <span>
                <span style={{ display: 'block', fontWeight: 800, fontSize: '1.05rem' }}>Corregir primero y volver a probar el vehículo</span>
                <span style={{ display: 'block', color: 'var(--text-muted)', fontSize: '0.88rem', marginTop: '0.25rem', lineHeight: 1.4 }}>
                  Marca esto si las fallas deben repararse antes y luego hay que probar de nuevo el vehículo con el escáner, por si aparece alguna falla adicional. Esto saldrá siempre en la cotización del cliente.
                </span>
              </span>
            </label>

            <div className="card" style={{ padding: '1rem' }}>
              <h3 className="section-title" style={{ fontSize: '0.8rem' }}>Escáner — códigos de avería</h3>
              <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', marginBottom: '0.75rem' }}>
                Toma las fotos que necesites de la pantalla del escáner donde se vean los códigos.
              </p>
              {scannerFotos.length > 0 && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: '0.6rem', marginBottom: '0.75rem' }}>
                  {scannerFotos.map((src, i) => (
                    <div key={i} style={{ position: 'relative' }}>
                      <img src={src} alt={`foto del escáner ${i + 1}`} style={{ width: '100%', height: 120, objectFit: 'contain', borderRadius: 10, border: '1px solid var(--border)', background: '#000', display: 'block' }} />
                      <button type="button" onClick={() => setScannerFotos(prev => prev.filter((_, j) => j !== i))}
                        style={{ position: 'absolute', top: 4, right: 4, background: 'var(--error)', border: 'none', borderRadius: '50%', width: 24, height: 24, color: 'white', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        <X size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem', padding: '1rem', border: '1.5px dashed var(--primary)', borderRadius: 10, color: 'var(--primary)', fontWeight: 700, cursor: 'pointer' }}>
                <Camera size={18} /> {scannerFotos.length > 0 ? 'Agregar otra foto del escáner' : 'Tomar foto del escáner'}
                <input type="file" accept="image/*" capture="environment" multiple style={{ display: 'none' }} onChange={e => { handleScannerPhoto(e.target.files); e.target.value = ''; }} />
              </label>

              <div style={{ marginTop: '1rem', paddingTop: '0.9rem', borderTop: '1px solid var(--border)' }}>
                <div style={{ fontWeight: 800, marginBottom: '0.5rem', color: falloActual ? 'var(--text)' : 'var(--warning)' }}>¿Hay una falla actual? *</div>
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  <button type="button" className={falloActual === 'si' ? 'state-btn bad' : 'state-btn'} style={{ padding: '0.5rem 1.4rem', fontSize: '1rem' }} onClick={() => setFalloActual('si')}>Sí</button>
                  <button type="button" className={falloActual === 'no' ? 'state-btn good' : 'state-btn'} style={{ padding: '0.5rem 1.4rem', fontSize: '1rem' }} onClick={() => { setFalloActual('no'); setValorDiag(''); }}>No</button>
                </div>
                {falloActual === 'si' && (
                  <div style={{ marginTop: '0.75rem' }}>
                    <label style={{ fontSize: '0.85rem', fontWeight: 700 }}>Valor del diagnóstico de falla ($):
                      <input type="text" inputMode="numeric" className="price-input" placeholder="0" value={valorDiag ? fmt(valorDiag) : ''} onChange={e => setValorDiag(e.target.value.replace(/\D/g, ''))} />
                    </label>
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.35rem' }}>Se agrega solo al reporte como «Diagnóstico de falla». Si lo dejas vacío queda en $0 y lo define el administrador.</div>
                  </div>
                )}
              </div>
            </div>

            <button className="btn-success" style={{ width: '100%', padding: '1rem', fontSize: '1.1rem', fontWeight: 900, marginTop: '1.5rem', borderRadius: 12, display: 'block' }} onClick={submitReport}>SUBIR REVISIÓN</button>
          </div>
        </div>
      ) : (
        <>
          <div className="tech-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
              <div style={{ width: 36, height: 36, borderRadius: 9, background: 'var(--primary)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'white' }}>
                <Wrench size={18} />
              </div>
              <div>
                <h1 style={{ fontSize: '1.1rem', fontWeight: 700, margin: 0, lineHeight: 1 }}>Panel Técnico</h1>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', margin: 0 }}>{orders.length} vehículos en taller</p>
              </div>
            </div>
            <div className="tech-header-actions">
              <button onClick={toggleTheme} className="theme-toggle" title="Cambiar tema" />
              <button className="btn-secondary" style={{ padding: '0.4rem 0.8rem', fontSize: '1rem' }} onClick={() => setShowPhotoUpload(true)}>
                <Camera size={14} /> Foto
              </button>
            </div>
          </div>

          <div style={{ padding: '1rem', maxWidth: 1600, margin: '0 auto' }}>
            {statusMsg.text && <div className={`toast toast-${statusMsg.type}`} style={{ marginBottom: '1.5rem' }}>{statusMsg.text}</div>}

            {loading && (
              <div className="card" style={{ textAlign: 'center', padding: '2.5rem', color: 'var(--text-muted)' }}>
                <RefreshCw size={24} className="spin" style={{ marginBottom: '0.6rem' }} />
                <div style={{ fontWeight: 600 }}>Cargando vehículos...{retryCount > 0 ? ` (reintento ${retryCount}/3)` : ''}</div>
                {retryCount > 0 && <div style={{ fontSize: '0.85rem', marginTop: '0.3rem' }}>La conexión está lenta, sigue intentando.</div>}
              </div>
            )}

            {!loading && loadError && (
              <div className="card" style={{ textAlign: 'center', padding: '2.5rem' }}>
                <WifiOff size={28} color="var(--error)" style={{ marginBottom: '0.75rem' }} />
                <div style={{ fontWeight: 700, marginBottom: '0.4rem' }}>No se pudieron cargar los vehículos</div>
                <div style={{ color: 'var(--text-muted)', fontSize: '0.9rem', marginBottom: '1.25rem' }}>Revisa la conexión a internet e intenta de nuevo.</div>
                <button className="btn-primary" onClick={() => fetchOrders()} style={{ margin: '0 auto' }}>
                  <RefreshCw size={16} /> Reintentar
                </button>
              </div>
            )}

            {!loading && !loadError && (
              <div>
                <h2 style={{ fontSize: '0.9rem', fontWeight: 800, textTransform: 'uppercase', color: 'var(--text-muted)', marginBottom: '1rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}><AlertTriangle size={14} color="var(--warning)" /> Vehículos Activos ({activeOrders.length})</h2>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 350px), 1fr))', gap: '1rem' }}>
                  {activeOrders.map(o => (
                    <div key={o.id} className="card" style={{ padding: '1.25rem', borderLeft: '4px solid var(--primary)' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '0.75rem' }}>
                        <div style={{ cursor: 'pointer' }} onClick={() => openOrder(o)}>
                          <div style={{ fontSize: '1.45rem', fontWeight: 900, lineHeight: 1, color: o.placa ? undefined : 'var(--text-muted)' }}>{o.placa || 'SIN PLACA'}</div>
                          <div style={{ fontSize: '0.95rem', color: 'var(--text-muted)', fontWeight: 600 }}>{o.marca} {o.modelo}</div>
                          {o.estado === 'Con Cita' && <div style={{ display: 'inline-block', marginTop: '0.3rem', fontSize: '0.78rem', fontWeight: 800, color: '#0ea5e9', background: 'rgba(14,165,233,0.12)', padding: '0.1rem 0.5rem', borderRadius: 999 }}>🗓 Cita {citaDiaTxt(o.citaFecha)}{o.citaHora ? ` ${o.citaHora}` : ''} · aún sin ingresar</div>}
                          {getPicoYPlaca(o.placa) && <div style={{ fontSize: '0.85rem', color: '#f59e0b', fontWeight: 800, marginTop: '0.2rem' }}>⚠️ {getPicoYPlaca(o.placa)}</div>}
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.4rem' }}>
                          <div style={{ background: 'var(--primary)', color: 'white', padding: '0.3rem 0.6rem', borderRadius: 6, fontWeight: 900, fontSize: '0.85rem' }}>{o.kilometraje ? `${fmt(o.kilometraje)} KM` : 'S/K'}</div>
                          <div style={{ display: 'flex', gap: '0.4rem' }}>
                            <button className="btn-secondary" onClick={() => openOrder(o)} style={{ padding: '0.3rem 0.6rem', fontSize: '0.85rem', fontWeight: 800 }}>Reportar</button>
                          </div>
                        </div>
                      </div>
                      {o.servicios && <div style={{ padding: '0.6rem', background: 'rgba(99,102,241,0.1)', borderRadius: 6, fontSize: '1rem', fontWeight: 600 }}>{o.servicios}</div>}
                    </div>
                  ))}
                  {activeOrders.length === 0 && <div className="card" style={{ textAlign: 'center', padding: '2rem', opacity: 0.5, borderStyle: 'dashed' }}>Vacio</div>}
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {showPhotoUpload && <PhotoUploadModal onClose={() => setShowPhotoUpload(false)} onSuccess={() => {}} />}
      {selectedOrder && !kmNum(selectedOrder.kilometraje) && (
        <div className="modal-overlay" style={{ zIndex: 1300 }}>
          <div className="modal-box" style={{ maxWidth: 420, textAlign: 'center' }}>
            <div style={{ fontWeight: 900, fontSize: '1.5rem', letterSpacing: 1 }}>{selectedOrder.placa}</div>
            <div style={{ color: 'var(--text-muted)', marginBottom: '1.1rem' }}>{selectedOrder.marca} {selectedOrder.modelo}</div>
            <h2 style={{ fontSize: '1.25rem', fontWeight: 900, marginBottom: '0.4rem' }}>¿Cuántos kilómetros tiene?</h2>
            <p style={{ color: 'var(--text-muted)', fontSize: '0.95rem', lineHeight: 1.45, marginBottom: '1rem' }}>
              Esta orden no tiene el kilometraje. Escríbelo antes de empezar la revisión.
            </p>
            <form onSubmit={e => { e.preventDefault(); guardarKm(); }}>
              <input autoFocus inputMode="numeric" placeholder="Ej. 85000" value={kmInput ? fmt(kmNum(kmInput)) : ''}
                onChange={e => { setKmInput(e.target.value.replace(/\D/g, '')); setKmError(''); }}
                style={{ width: '100%', fontSize: '1.6rem', fontWeight: 800, textAlign: 'center', padding: '0.8rem' }} />
              {kmError && <div style={{ color: 'var(--error)', fontSize: '0.88rem', marginTop: '0.5rem' }}>{kmError}</div>}
              <button type="submit" className="btn-primary" disabled={kmSaving || !kmNum(kmInput)}
                style={{ width: '100%', justifyContent: 'center', padding: '0.9rem', fontWeight: 800, marginTop: '1rem' }}>
                {kmSaving ? 'Guardando...' : 'Guardar y empezar'}
              </button>
            </form>
            <button type="button" className="btn-secondary" onClick={closeOrder} style={{ width: '100%', justifyContent: 'center', marginTop: '0.6rem' }}>Volver</button>
          </div>
        </div>
      )}
      {selectedOrder && porOrdenar && (
        <div className="modal-overlay" style={{ zIndex: 1250 }}>
          <div className="modal-box" style={{ maxWidth: 440, maxHeight: '92vh', overflowY: 'auto' }}>
            <h2 style={{ fontSize: '1.3rem', fontWeight: 900, marginBottom: '0.4rem' }}>¿En qué orden se debe reparar?</h2>
            <p style={{ color: 'var(--text-muted)', fontSize: '0.95rem', lineHeight: 1.45, marginBottom: '1rem' }}>
              Toca los sistemas empezando por el <strong>más urgente</strong> y termina por el que puede esperar.
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
              {porOrdenar.map(sistema => {
                const pos = elegidos.indexOf(sistema) + 1;
                const hallazgos = armarItems().items.filter(i => i.category === sistema && i.state !== 'Bueno').map(i => i.item);
                return (
                  <button key={sistema} type="button"
                    onClick={() => setElegidos(prev => prev.includes(sistema) ? prev.filter(x => x !== sistema) : [...prev, sistema])}
                    style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', textAlign: 'left', padding: '0.75rem', borderRadius: 12, cursor: 'pointer', color: 'var(--text)',
                      border: pos ? '2px solid var(--primary)' : '1.5px dashed var(--border)', background: pos ? 'rgba(99,102,241,0.14)' : 'transparent' }}>
                    <span style={{ flexShrink: 0, width: 34, height: 34, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 900,
                      background: pos ? 'var(--primary)' : 'var(--bg)', color: pos ? 'white' : 'var(--text-muted)' }}>{pos || ''}</span>
                    <span style={{ minWidth: 0 }}>
                      <span style={{ display: 'block', fontWeight: 800, fontSize: '1.05rem' }}>{sistema}</span>
                      <span style={{ display: 'block', fontSize: '0.8rem', color: 'var(--text-muted)' }}>{hallazgos.join(', ')}</span>
                    </span>
                  </button>
                );
              })}
            </div>
            <button type="button" className="btn-success" disabled={elegidos.length !== porOrdenar.length} onClick={() => enviarReporte(elegidos)}
              style={{ width: '100%', justifyContent: 'center', padding: '0.9rem', fontWeight: 900, marginTop: '1rem', opacity: elegidos.length === porOrdenar.length ? 1 : 0.5 }}>
              SUBIR REVISIÓN
            </button>
            <button type="button" className="btn-secondary" onClick={() => setPorOrdenar(null)} style={{ width: '100%', justifyContent: 'center', marginTop: '0.6rem' }}>Volver a la revisión</button>
          </div>
        </div>
      )}
      {alerta && (
        <div className="modal-overlay" style={{ zIndex: 1200 }}>
          <div className="modal-box" style={{ maxWidth: 420, textAlign: 'center' }}>
            <div style={{ width: 64, height: 64, borderRadius: '50%', background: 'rgba(245,158,11,0.15)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 1rem' }}>
              <AlertTriangle size={32} color="var(--warning)" />
            </div>
            <h2 style={{ fontSize: '1.4rem', fontWeight: 900, marginBottom: '0.6rem' }}>{alerta.titulo}</h2>
            <p style={{ color: 'var(--text-muted)', fontSize: '1rem', lineHeight: 1.5, marginBottom: '1.5rem' }}>{alerta.texto}</p>
            <button className="btn-primary" style={{ width: '100%', justifyContent: 'center', padding: '0.9rem', fontWeight: 800 }} onClick={() => setAlerta(null)}>Entendido</button>
          </div>
        </div>
      )}
    </div>
  );
}

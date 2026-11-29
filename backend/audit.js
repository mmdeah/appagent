// Bitácora de auditoría: un archivo de texto comprimido (.log.gz) por mes, en el que se
// anota EN TIEMPO REAL cada creación, cambio y borrado de órdenes y cotizaciones.
//
// - Solo se agrega al final (append): nunca se reescribe ni se toca db.json.
// - Cada evento se comprime y se anexa como un "miembro gzip" independiente; el archivo
//   completo sigue siendo un .gz válido (zcat / gunzip / 7-Zip lo leen de corrido).
// - Vive en <volumen>/audit, separado de db.json y de backups/.
// - Cualquier error al escribir se traga: la auditoría jamás debe tirar el servidor.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

let dir = null;

function init(dataDir) {
  try {
    dir = path.join(dataDir, 'audit');
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    console.error('Auditoría: no se pudo crear la carpeta:', e.message);
    dir = null;
  }
}

const bogota = (d = new Date()) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Bogota', dateStyle: 'short', timeStyle: 'medium' }).format(d);

// Quita campos pesados (fotos en base64) para que la bitácora se mantenga liviana.
function liviano(v) {
  return JSON.parse(JSON.stringify(v, (k, val) => {
    if (k === 'fotos' || k === 'photos') return Array.isArray(val) ? `[${val.length} fotos omitidas]` : undefined;
    if (typeof val === 'string' && val.length > 2000) return val.slice(0, 80) + `…[${val.length} caracteres omitidos]`;
    return val;
  }));
}

function archivoDelMes(mes) {
  const m = /^\d{4}-\d{2}$/.test(mes || '') ? mes : bogota().slice(0, 7);
  return path.join(dir, `auditoria_${m}.log.gz`);
}

// registrar('ORDEN_CREADA', { orderId: 5, ... })
function registrar(evento, datos = {}) {
  if (!dir) return;
  try {
    const linea = JSON.stringify({ hora: bogota(), utc: new Date().toISOString(), evento, ...liviano(datos) }) + '\n';
    fs.appendFileSync(archivoDelMes(), zlib.gzipSync(linea));
  } catch (e) {
    console.error('Auditoría: no se pudo escribir:', e.message);
  }
}

function meses() {
  try { return fs.readdirSync(dir).filter(f => /^auditoria_\d{4}-\d{2}\.log\.gz$/.test(f)).sort(); } catch { return []; }
}

function rutaMes(mes) {
  if (!dir) return null;
  const f = archivoDelMes(mes);
  return fs.existsSync(f) ? f : null;
}

// Texto plano (últimas N líneas) de un mes.
function leerTexto(mes, ultimas = 200) {
  const f = rutaMes(mes);
  if (!f) return '';
  const txt = zlib.gunzipSync(fs.readFileSync(f)).toString('utf8');
  const lineas = txt.split('\n').filter(Boolean);
  return lineas.slice(-Math.max(1, Math.min(Number(ultimas) || 200, 5000))).join('\n');
}

module.exports = { init, registrar, meses, rutaMes, leerTexto, liviano };

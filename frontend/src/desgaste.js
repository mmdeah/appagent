// Causa del desgaste de pastillas y discos de freno.
// Cuando el técnico marca "Malo" en Pastillas o Discos debe decir POR QUÉ:
//   - bajo nivel   -> queda poco material (grosor por debajo del mínimo)
//   - rayado       -> surcos / marcas en la superficie
//   - cristalizado -> superficie vitrificada y brillante (sobrecalentamiento); el grosor puede estar bien
// Se guarda en el ítem del reporte como  desgaste: ['bajo_nivel', 'rayado', ...]
// (se pueden marcar varias: un disco puede estar rayado y además bajo de nivel).

export const DESGASTE_OPCIONES = [
  { key: 'bajo_nivel',   label: 'Bajo nivel',   ayuda: 'Queda poco material: el grosor está por debajo del mínimo.' },
  { key: 'rayado',       label: 'Rayado',       ayuda: 'Tiene surcos o marcas en la superficie.' },
  { key: 'cristalizado', label: 'Cristalizado', ayuda: 'Superficie vitrificada y brillante por sobrecalentamiento (el grosor puede estar bien).' },
];

const norm = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

// ¿Este ítem del reporte es de pastillas o discos de freno?
export const esFrenoDesgastable = (item, category) =>
  (!category || norm(category) === 'frenos') && /^(pastillas|discos)\b/.test(norm(item));

// Pastillas -> femenino ("rayadas"); Discos -> masculino ("rayados").
const esFemenino = (item) => /^pastillas\b/.test(norm(item));
const FORMAS = {
  bajo_nivel:   { f: 'bajas de nivel', m: 'bajos de nivel' },
  rayado:       { f: 'rayadas',        m: 'rayados' },
  cristalizado: { f: 'cristalizadas',  m: 'cristalizados' },
};

export const desgasteLista = (it) => (Array.isArray(it?.desgaste) ? it.desgaste : []).filter(k => FORMAS[k]);

// "cristalizadas" · "rayados y bajos de nivel" · '' si no hay.
export const desgasteTxt = (it) => {
  const g = esFemenino(it?.item) ? 'f' : 'm';
  const t = desgasteLista(it).map(k => FORMAS[k][g]);
  if (t.length <= 1) return t[0] || '';
  return `${t.slice(0, -1).join(', ')} y ${t[t.length - 1]}`;
};

// Con la primera letra en mayúscula, para etiquetas: "Cristalizadas".
export const desgasteTxtCap = (it) => { const t = desgasteTxt(it); return t ? t.charAt(0).toUpperCase() + t.slice(1) : ''; };

// ¿Está marcado como malo pero sin decir la causa? (reportes viejos o por completar)
export const faltaCausaDesgaste = (it) =>
  it?.state === 'Malo' && esFrenoDesgastable(it.item, it.category) && desgasteLista(it).length === 0;

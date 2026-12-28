// Orden de reparación sugerido POR SISTEMA (Frenos, Suspensión…). Lo define el
// técnico al terminar la revisión y el admin lo puede cambiar. Se guarda en
// order.ordenSistemas (del más urgente al que puede esperar).
export const SIN_CATEGORIA = 'Adicionales';

export const TEXTO_ORDEN = 'Este es el orden de reparación que recomendamos. Si no puedes hacer todo de una vez, empieza por el número 1.';

export const categoriaDe = (it) => (it?.categoria || '').trim() || SIN_CATEGORIA;

// ¿Se le muestra al cliente? Por defecto sí, siempre que haya un orden definido.
export const muestraOrdenSugerido = (order, items) =>
  order?.mostrarOrdenSugerido !== false
  && (items || []).some(it => (order?.ordenSistemas || []).includes(categoriaDe(it)));

// Sistemas del reporte que tienen algo por hacer (los insumos no son un sistema).
export const sistemasConHallazgos = (items) => [...new Set((items || [])
  .filter(i => i.state && i.state !== 'Bueno' && i.category !== 'Insumos')
  .map(i => i.category))];

// Agrupa ítems de cotización por sistema: primero los del orden sugerido
// (numerados) y después el resto, en el orden en que aparecen.
export function agruparPorSistema(items, orden = []) {
  const grupos = new Map();
  (items || []).forEach((it, idx) => {
    const c = categoriaDe(it);
    if (!grupos.has(c)) grupos.set(c, []);
    grupos.get(c).push({ it, idx });
  });
  const ordenados = (orden || []).filter(c => grupos.has(c));
  const resto = [...grupos.keys()].filter(c => !ordenados.includes(c));
  return [...ordenados, ...resto].map((sistema, i) => ({
    sistema,
    posicion: i < ordenados.length ? i + 1 : null,
    entradas: grupos.get(sistema),
  }));
}

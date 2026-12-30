// Precios con centavos en formato colombiano (277.310,92).
const miles = (entero) => entero === '' ? '' : Number(entero).toLocaleString('es-CO');

export const formatearPrecio = (n) => Number(n)
  ? Number(n).toLocaleString('es-CO', { maximumFractionDigits: 2 }) : '';

// Convierte lo que se va escribiendo en { texto, valor }. Los puntos son separadores
// de miles, salvo un punto recién tecleado o pegado como decimal (teclado numérico).
export function leerPrecio(crudo, { tecleado, pegado } = {}) {
  let t = String(crudo).replace(/[^\d.,]/g, '');
  if (!t.includes(',')) {
    if (tecleado === '.') t = t.replace(/\.$/, ',');
    else if (pegado) t = t.replace(/\.(\d{1,2})$/, ',$1');
  }
  const [entero, ...resto] = t.replace(/\./g, '').split(',');
  const dec = resto.join('').slice(0, 2);
  return {
    texto: t.includes(',') ? `${miles(entero) || '0'},${dec}` : miles(entero),
    valor: parseFloat(`${entero || 0}.${dec || 0}`) || 0,
  };
}

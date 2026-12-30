import { useState } from 'react';
import { formatearPrecio, leerPrecio } from './precio';

// Campo de precio que admite centavos con coma: 277.310,92
export default function PrecioInput({ value, onChange, ...props }) {
  const [texto, setTexto] = useState(null); // solo mientras se escribe
  return (
    <input {...props} type="text" inputMode="decimal" value={texto ?? formatearPrecio(value)}
      onChange={e => {
        const r = leerPrecio(e.target.value, {
          tecleado: e.nativeEvent.data,
          pegado: e.nativeEvent.inputType === 'insertFromPaste',
        });
        setTexto(r.texto);
        onChange(r.valor);
      }}
      onBlur={() => setTexto(null)} />
  );
}

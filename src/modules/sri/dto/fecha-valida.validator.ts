import { registerDecorator, ValidationOptions } from 'class-validator';

/**
 * true si el texto dd/mm/aaaa es una fecha que existe en el calendario
 * (rechaza 31/02/2026, 00/01/2026, 29/02/2025, ...).
 */
export function esFechaDdMmAaaaValida(valor: unknown): boolean {
  if (typeof valor !== 'string') {
    return false;
  }
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(valor);
  if (!m) {
    return false;
  }
  const dia = parseInt(m[1], 10);
  const mes = parseInt(m[2], 10);
  const anio = parseInt(m[3], 10);
  const fecha = new Date(Date.UTC(anio, mes - 1, dia));
  return (
    fecha.getUTCFullYear() === anio &&
    fecha.getUTCMonth() === mes - 1 &&
    fecha.getUTCDate() === dia
  );
}

/**
 * Valida que una fecha dd/mm/aaaa exista. Se usa junto con @Matches, que solo
 * revisa el formato.
 */
export function EsFechaValida(opciones?: ValidationOptions) {
  return function (objeto: object, propiedad: string) {
    registerDecorator({
      name: 'esFechaValida',
      target: objeto.constructor,
      propertyName: propiedad,
      options: {
        message: `${propiedad} no es una fecha válida (dd/mm/yyyy)`,
        ...opciones,
      },
      validator: {
        validate: (valor: unknown) => esFechaDdMmAaaaValida(valor),
      },
    });
  };
}

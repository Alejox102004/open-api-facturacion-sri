import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { esFechaDdMmAaaaValida } from './fecha-valida.validator';
import { CreateFacturaDto } from './factura.dto';

describe('Fecha dd/mm/aaaa válida', () => {
  it.each(['24/11/2026', '29/02/2028', '31/12/2026', '01/01/2026'])(
    'acepta %s',
    (fecha) => {
      expect(esFechaDdMmAaaaValida(fecha)).toBe(true);
    },
  );

  it.each([
    '31/02/2026',
    '29/02/2026',
    '00/01/2026',
    '15/13/2026',
    '31/04/2026',
    '2026-11-24',
  ])('rechaza %s', (fecha) => {
    expect(esFechaDdMmAaaaValida(fecha)).toBe(false);
  });

  it('el DTO de factura rechaza una fecha de emisión que no existe', async () => {
    const dto = plainToInstance(CreateFacturaDto, {
      fechaEmision: '31/02/2026',
    });
    const errores = await validate(dto);
    const fecha = errores.find((e) => e.property === 'fechaEmision');
    expect(fecha?.constraints).toHaveProperty('esFechaValida');
  });
});

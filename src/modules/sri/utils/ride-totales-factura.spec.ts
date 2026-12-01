import { totalesFactura } from './ride-nota-credito';

describe('totalesFactura', () => {
  it('muestra una fila por tarifa, el 8% turístico y la propina', () => {
    const filas = totalesFactura({
      totalSinImpuestos: '45.00',
      totalDescuento: '0.00',
      totalConImpuestos: {
        totalImpuesto: [
          { codigo: '2', codigoPorcentaje: '8', baseImponible: '35.00', valor: '2.80' },
          { codigo: '2', codigoPorcentaje: '0', baseImponible: '10.00', valor: '0.00' },
        ],
      },
      propina: '3.50',
      importeTotal: '51.30',
    });

    expect(filas).toEqual([
      ['SUBTOTAL IVA 8%', '35.00', false],
      ['SUBTOTAL IVA 0%', '10.00', false],
      ['SUBTOTAL SIN IMPUESTOS', '45.00', false],
      ['TOTAL DESCUENTO', '0.00', false],
      ['IVA 8%', '2.80', false],
      ['PROPINA / SERVICIO', '3.50', false],
      ['VALOR TOTAL', '51.30', true],
    ]);
  });

  it('no trata el exento como 15% y muestra el 5%', () => {
    const filas = totalesFactura({
      totalSinImpuestos: '30.00',
      totalConImpuestos: {
        totalImpuesto: [
          { codigo: '2', codigoPorcentaje: '7', baseImponible: '10.00', valor: '0.00' },
          { codigo: '2', codigoPorcentaje: '5', baseImponible: '20.00', valor: '1.00' },
        ],
      },
      importeTotal: '31.00',
    });

    const etiquetas = filas.map((f) => f[0]);
    expect(etiquetas).toContain('SUBTOTAL EXENTO DE IVA');
    expect(etiquetas).toContain('IVA 5%');
    expect(etiquetas).not.toContain('IVA 15%');
    expect(etiquetas).not.toContain('PROPINA / SERVICIO');
  });
});

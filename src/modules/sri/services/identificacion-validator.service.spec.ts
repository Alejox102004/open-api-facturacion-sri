import { IdentificacionValidatorService } from './identificacion-validator.service';

describe('IdentificacionValidatorService', () => {
  const v = new IdentificacionValidatorService();

  it('acepta cédulas con provincia 30 (ecuatorianos en el exterior)', () => {
    expect(v.validar('05', '3050175763')).toEqual({ valido: true });
  });

  it('acepta RUC de sociedad privada aunque no cumpla Módulo 11 (series nuevas del SRI)', () => {
    expect(v.validar('04', '1793233452001')).toEqual({ valido: true });
  });

  it('sigue rechazando RUC de sociedad que no termina en 001', () => {
    expect(v.validar('04', '1793233452002').valido).toBe(false);
  });

  it('sigue rechazando cédulas con dígito verificador mal escrito', () => {
    const r = v.validar('05', '0405006122');
    expect(r.valido).toBe(false);
    expect(r.error).toContain('Esperado: 3');
  });

  it('sigue rechazando RUC de 12 dígitos y provincias inexistentes', () => {
    expect(v.validar('04', '040098267001').valido).toBe(false);
    expect(v.validar('05', '2550175763').valido).toBe(false);
  });
});

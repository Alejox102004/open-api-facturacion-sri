import { BadRequestException } from '@nestjs/common';
import { SriService, formatearFechaEcuador } from './sri.service';

// RUC 0401932181001 en las posiciones 11-23 de la clave.
const CLAVE =
  '2411202601' +
  '0401932181001' +
  '1' +
  '001001' +
  '000001217' +
  '72219773' +
  '1' +
  '3';

function crearServicio(deps: {
  repository?: any;
  soap?: any;
  xmlStorage?: any;
  config?: Record<string, unknown>;
}) {
  const events = { emit: jest.fn() };
  const service = new SriService(
    deps.soap ?? {},
    deps.repository ?? {},
    deps.xmlStorage ?? {
      saveXml: jest.fn().mockReturnValue('/xml/a.xml'),
    },
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    events as any,
    { get: (k: string, d: unknown) => deps.config?.[k] ?? d } as any,
    {} as any,
    {} as any,
  );
  return { service, events };
}

/**
 * Antes de anular un comprobante que no está AUTORIZADO localmente, se
 * confirma en el SRI que no lo autorizó ni lo está procesando.
 */
describe('SriService.anularComprobante - consulta el SRI', () => {
  function build(estadoLocal: string, respuestaSri: any) {
    const repository = {
      findComprobanteByClaveAcceso: jest.fn().mockResolvedValue({
        id: 'c1',
        clave_acceso: CLAVE,
        estado: estadoLocal,
        fecha_emision: '2026-11-24',
        emisor_id: 'e1',
        tipo_comprobante: '01',
        secuencial: '000001217',
      }),
      updateComprobante: jest.fn().mockResolvedValue({}),
      saveXml: jest.fn().mockResolvedValue({}),
    };
    const soap = {
      autorizarComprobante:
        respuestaSri instanceof Error
          ? jest.fn().mockRejectedValue(respuestaSri)
          : jest.fn().mockResolvedValue(respuestaSri),
    };
    const { service } = crearServicio({ repository, soap });
    return { service, repository };
  }

  it('PENDIENTE que el SRI ya autorizó: guarda la autorización y no anula', async () => {
    const { service, repository } = build('PENDIENTE', {
      autorizaciones: {
        autorizacion: {
          estado: 'AUTORIZADO',
          numeroAutorizacion: CLAVE,
          fechaAutorizacion: '2026-11-24T18:30:00-05:00',
          comprobante: '<factura/>',
        },
      },
    });

    await expect(service.anularComprobante(CLAVE)).rejects.toThrow(/AUTORIZ/);
    expect(repository.updateComprobante).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({ estado: 'AUTORIZADO' }),
    );
    expect(repository.updateComprobante).not.toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({ estado: 'ANULADO' }),
    );
  });

  it('EN_PROCESO en el SRI: no anula', async () => {
    const { service, repository } = build('EN_PROCESO', {
      autorizaciones: { autorizacion: { estado: 'EN PROCESO' } },
    });

    await expect(service.anularComprobante(CLAVE)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(repository.updateComprobante).not.toHaveBeenCalled();
  });

  it('PENDIENTE y el SRI no responde: no anula', async () => {
    const { service, repository } = build('PENDIENTE', new Error('ETIMEDOUT'));

    await expect(service.anularComprobante(CLAVE)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(repository.updateComprobante).not.toHaveBeenCalled();
  });

  it('PENDIENTE que el SRI no tiene: anula', async () => {
    const { service, repository } = build('PENDIENTE', {
      numeroComprobantes: '0',
    });

    await expect(service.anularComprobante(CLAVE)).resolves.toMatchObject({
      estadoAnterior: 'PENDIENTE',
    });
    expect(repository.updateComprobante).toHaveBeenCalledWith('c1', {
      estado: 'ANULADO',
      estado_sri: 'ANULADO',
    });
  });

  it('DEVUELTA y el SRI no responde: anula (el SRI ya la rechazó)', async () => {
    const { service, repository } = build('DEVUELTA', new Error('ETIMEDOUT'));

    await expect(service.anularComprobante(CLAVE)).resolves.toMatchObject({
      estadoAnterior: 'DEVUELTA',
    });
    expect(repository.updateComprobante).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({ estado: 'ANULADO' }),
    );
  });
});

/**
 * La sincronización actualiza filas que salen del filtro de estados; con
 * OFFSET se saltaba las siguientes. Ahora pagina con cursor.
 */
describe('SriService.sincronizarConSri - paginación por cursor', () => {
  function fila(n: number) {
    return {
      id: `id-${n}`,
      emisor_id: 'e1',
      clave_acceso: CLAVE.slice(0, 40) + String(n).padStart(9, '0'),
      tipo_comprobante: '01',
      fecha_emision: '2026-11-24',
      secuencial: String(n).padStart(9, '0'),
      estado: 'PENDIENTE',
      cursor_created_at: `2026-11-24 10:${String(200 - n).padStart(3, '0')}.123456-05`,
    };
  }

  it('procesa todas las filas aunque cada una cambie de estado', async () => {
    // 120 filas: tres lotes de 50, 50 y 20
    const filas = Array.from({ length: 120 }, (_, i) => fila(i + 1));
    const repository = {
      findComprobantesParaSincronizar: jest.fn(
        async ({ despuesDe, limit }: any) => {
          const desde = despuesDe
            ? filas.findIndex((f) => f.id === despuesDe.id) + 1
            : 0;
          return filas.slice(desde, desde + limit);
        },
      ),
      updateComprobante: jest.fn().mockResolvedValue({}),
      saveXml: jest.fn().mockResolvedValue({}),
    };
    const soap = {
      autorizarComprobante: jest.fn().mockResolvedValue({
        autorizaciones: {
          autorizacion: { estado: 'AUTORIZADO', numeroAutorizacion: 'x' },
        },
      }),
    };
    const { service } = crearServicio({
      repository,
      soap,
      config: { SRI_REQUEST_DELAY_MS: 0 },
    });
    const res = await service.sincronizarConSri({});

    expect(res.procesados).toBe(120);
    expect(res.actualizados).toBe(120);
    expect(
      new Set(soap.autorizarComprobante.mock.calls.map((c) => c[0])).size,
    ).toBe(120);
    const llamadas = repository.findComprobantesParaSincronizar.mock.calls;
    expect(llamadas[0][0].despuesDe).toBeNull();
    expect(llamadas).toHaveLength(3);
    expect(llamadas[1][0].despuesDe).toEqual({
      createdAt: filas[49].cursor_created_at,
      id: filas[49].id,
    });
    // Incluye las filas antiguas guardadas como "EN PROCESO"
    expect(llamadas[0][0].estados).toEqual(
      expect.arrayContaining(['PENDIENTE', 'EN_PROCESO', 'EN PROCESO']),
    );
  });
});

describe('SriService.reintentarComprobante - filas antiguas "EN PROCESO"', () => {
  it('acepta el estado con espacio', async () => {
    const repository = {
      findComprobanteByClaveAcceso: jest.fn().mockResolvedValue({
        id: 'c1',
        estado: 'EN PROCESO',
        fecha_emision: '2026-11-24',
      }),
      findXmlByComprobanteId: jest
        .fn()
        .mockResolvedValue({ xml_firmado_path: 'firmados/a.xml' }),
      updateComprobante: jest.fn().mockResolvedValue({}),
    };
    const soap = {
      enviarYAutorizar: jest.fn().mockResolvedValue({
        success: false,
        claveAcceso: CLAVE,
        estado: 'EN_PROCESO',
        mensajes: [],
      }),
    };
    const { service } = crearServicio({
      repository,
      soap,
      xmlStorage: { readXml: jest.fn().mockReturnValue('<factura/>') },
    });

    await expect(service.reintentarComprobante(CLAVE)).resolves.toMatchObject({
      estado: 'EN_PROCESO',
    });
  });
});

describe('formatearFechaEcuador', () => {
  it('usa la hora de Ecuador sin importar la zona del servidor', () => {
    expect(formatearFechaEcuador(new Date('2026-11-25T03:04:05Z'))).toBe(
      '24/11/2026 22:04:05',
    );
  });
});

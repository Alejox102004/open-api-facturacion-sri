import { BadRequestException, ForbiddenException, ValidationPipe } from '@nestjs/common';
import { QueryComprobantesPorReferenciaDto } from './dto/comprobantes-por-referencia.dto';
import { SriController } from './sri.controller';
import { SriService } from './sri.service';
import { EmisoresService } from '../emisores/emisores.service';
import { JwtPayload, UserRole } from '../auth/dto/auth.dto';

/**
 * GET /sri/comprobantes/por-referencia: el backend lo consulta antes de
 * re-emitir una venta con otra referencia, para no dejar dos facturas.
 */
const RUC_A = '0401932181001';
const RUC_B = '1790011223001';
const CLAVE = '2411202601' + RUC_A + '1' + '001001' + '000001217' + '72219773' + '1' + '3';
const CLAVE_VIEJA = '2311202601' + RUC_A + '1' + '001001' + '000001200' + '72219773' + '1' + '3';

const tenantA = { sub: 'u-a', rol: UserRole.ADMIN, tenantId: 'tenant-a' } as unknown as JwtPayload;
const tenantB = { sub: 'u-b', rol: UserRole.ADMIN, tenantId: 'tenant-b' } as unknown as JwtPayload;
const superadmin = { sub: 'sa', rol: UserRole.SUPERADMIN, tenantId: undefined } as unknown as JwtPayload;

function fila(over: Record<string, any>) {
  return {
    id: 'c1',
    emisor_id: 'emisor-a',
    tipo_comprobante: '01',
    clave_acceso: CLAVE,
    secuencial: '000001217',
    estado: 'PENDIENTE',
    fecha_emision: '2026-11-24',
    created_at: new Date('2026-11-24T15:00:00Z'),
    ...over,
  };
}

function buildService(opts: {
  filas: any[];
  derivadas?: string[];
  respuestaPorClave?: Record<string, any>;
  respuestaSri?: any;
  sriFalla?: boolean;
  async?: boolean;
  jobs?: any[];
}) {
  let filas = opts.filas;
  const repository = {
    findComprobantesByReferenciaExterna: jest.fn(async (_e: string, _t: string, ref: string) =>
      filas.filter((f) => (f.id_referencia_externa ?? 'venta:5') === ref),
    ),
    findReferenciasDerivadas: jest.fn().mockResolvedValue(opts.derivadas ?? []),
    updateComprobante: jest.fn(async (id: string, cambios: any) => {
      filas = filas.map((f) => (f.id === id ? { ...f, ...cambios } : f));
      return {};
    }),
    saveXml: jest.fn().mockResolvedValue({}),
  };
  const soap = {
    autorizarComprobante: opts.sriFalla
      ? jest.fn().mockRejectedValue(new Error('timeout'))
      : jest.fn(async (clave: string) =>
          opts.respuestaPorClave?.[clave] ?? opts.respuestaSri ?? { autorizaciones: {} },
        ),
  };
  const xmlStorage = { saveXml: jest.fn().mockReturnValue('/xml/a.xml') };
  const config = { get: jest.fn(() => (opts.async ? 'true' : 'false')) };
  const queue = { getJobs: jest.fn().mockResolvedValue(opts.jobs ?? []) };
  const service = new SriService(
    soap as any,
    repository as any,
    xmlStorage as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    { emit: jest.fn() } as any,
    config as any,
    {} as any,
    queue as any,
  );
  return { service, repository, soap, xmlStorage, queue };
}

const autorizadoSri = {
  autorizaciones: {
    autorizacion: {
      estado: 'AUTORIZADO',
      numeroAutorizacion: CLAVE,
      fechaAutorizacion: '2026-11-24T18:30:00-05:00',
      comprobante: '<factura/>',
    },
  },
};

describe('SriService.buscarPorReferencia', () => {
  it('sin comprobantes: vigente null y lista vacía', async () => {
    const { service } = buildService({ filas: [] });
    const res = await service.buscarPorReferencia('emisor-a', RUC_A, '01', 'venta:5');
    expect(res).toEqual({ referenciaExterna: 'venta:5', tipo: '01', vigente: null, enCola: false, comprobantes: [] });
  });

  it('PENDIENTE local y AUTORIZADO en el SRI: guarda la autorización y lo informa', async () => {
    const { service, repository, xmlStorage } = buildService({ filas: [fila({})], respuestaSri: autorizadoSri });
    const res = await service.buscarPorReferencia('emisor-a', RUC_A, '01', 'venta:5');

    expect(repository.updateComprobante).toHaveBeenCalledWith('c1', expect.objectContaining({ estado: 'AUTORIZADO' }));
    expect(xmlStorage.saveXml).toHaveBeenCalled();
    expect(res.vigente).toEqual({
      claveAcceso: CLAVE,
      estado: 'AUTORIZADO',
      fechaAutorizacion: '2026-11-24T18:30:00-05:00',
      numeroAutorizacion: CLAVE,
    });
    expect(res.comprobantes[0]).toEqual(expect.objectContaining({
      claveAcceso: CLAVE,
      estado: 'AUTORIZADO',
      secuencial: '000001217',
      createdAt: '2026-11-24T15:00:00.000Z',
    }));
  });

  it('EN PROCESO en el SRI: vigente PENDIENTE', async () => {
    const { service } = buildService({
      filas: [fila({})],
      respuestaSri: { autorizaciones: { autorizacion: { estado: 'EN PROCESO' } } },
    });
    const res = await service.buscarPorReferencia('emisor-a', RUC_A, '01', 'venta:5');
    expect(res.vigente).toEqual(expect.objectContaining({ claveAcceso: CLAVE, estado: 'PENDIENTE' }));
  });

  it('sin respuesta del SRI: se informa vigente (no se puede descartar)', async () => {
    const { service } = buildService({ filas: [fila({})], sriFalla: true });
    const res = await service.buscarPorReferencia('emisor-a', RUC_A, '01', 'venta:5');
    expect(res.vigente).toEqual(expect.objectContaining({ claveAcceso: CLAVE, estado: 'PENDIENTE' }));
  });

  it('todos rechazados: vigente null pero se listan, el más reciente primero', async () => {
    const { service } = buildService({
      filas: [
        fila({ id: 'c2', estado: 'DEVUELTA' }),
        fila({ id: 'c1', clave_acceso: CLAVE_VIEJA, secuencial: '000001200', estado: 'NO AUTORIZADO', created_at: new Date('2026-11-23T15:00:00Z') }),
      ],
      respuestaSri: { autorizaciones: {} },
    });
    const res = await service.buscarPorReferencia('emisor-a', RUC_A, '01', 'venta:5');
    expect(res.vigente).toBeNull();
    expect(res.comprobantes.map((c) => c.claveAcceso)).toEqual([CLAVE, CLAVE_VIEJA]);
  });

  it('NO AUTORIZADO en el SRI y vivo aquí: lo marca rechazado y no lo cuenta', async () => {
    const { service, repository } = buildService({
      filas: [fila({})],
      respuestaSri: { autorizaciones: { autorizacion: { estado: 'NO AUTORIZADO' } } },
    });
    const res = await service.buscarPorReferencia('emisor-a', RUC_A, '01', 'venta:5');
    expect(repository.updateComprobante).toHaveBeenCalledWith('c1', expect.objectContaining({ estado: 'NO AUTORIZADO' }));
    expect(res.vigente).toBeNull();
    expect(res.comprobantes[0].estado).toBe('NO AUTORIZADO');
  });

  it('modo asíncrono: detecta una emisión de la misma referencia en la cola', async () => {
    const { service, queue } = buildService({
      filas: [],
      async: true,
      jobs: [
        { data: { tipo: 'FACTURA', dto: { emisor: { ruc: RUC_B }, referenciaExterna: 'venta:5' } } },
        { data: { tipo: 'FACTURA', dto: { emisor: { ruc: RUC_A }, referenciaExterna: 'venta:5' } } },
      ],
    });
    const res = await service.buscarPorReferencia('emisor-a', RUC_A, '01', 'venta:5');
    expect(queue.getJobs).toHaveBeenCalled();
    expect(res.enCola).toBe(true);

    const otro = await service.buscarPorReferencia('emisor-a', RUC_A, '04', 'venta:5');
    expect(otro.enCola).toBe(false);
  });

  it('modo síncrono: no consulta la cola', async () => {
    const { service, queue } = buildService({ filas: [] });
    await service.buscarPorReferencia('emisor-a', RUC_A, '01', 'venta:5');
    expect(queue.getJobs).not.toHaveBeenCalled();
  });
});

describe('SriService.buscarPorReferencia — re-emisiones y clave excluida', () => {
  const REEMISION = 'venta:5:reemision:20261206';

  it('incluirDerivadas: encuentra la re-emisión autorizada de otro día', async () => {
    const { service, repository } = buildService({
      filas: [
        fila({ id: 'c1', clave_acceso: CLAVE_VIEJA, estado: 'NO AUTORIZADO', created_at: new Date('2026-11-23T15:00:00Z') }),
        fila({ id: 'c2', id_referencia_externa: REEMISION }),
      ],
      derivadas: [REEMISION],
      respuestaPorClave: {
        [CLAVE]: autorizadoSri,
        [CLAVE_VIEJA]: { autorizaciones: { autorizacion: { estado: 'NO AUTORIZADO' } } },
      },
    });
    const res = await service.buscarPorReferencia('emisor-a', RUC_A, '01', 'venta:5', { incluirDerivadas: true });

    expect(repository.findReferenciasDerivadas).toHaveBeenCalledWith('emisor-a', '01', 'venta:5');
    expect(res.vigente).toEqual(expect.objectContaining({ claveAcceso: CLAVE, estado: 'AUTORIZADO' }));
    expect(res.comprobantes.map((c) => [c.claveAcceso, c.referenciaExterna])).toEqual([
      [CLAVE, REEMISION],
      [CLAVE_VIEJA, 'venta:5'],
    ]);
  });

  it('sin incluirDerivadas no mira las re-emisiones', async () => {
    const { service, repository } = buildService({
      filas: [fila({ id: 'c2', id_referencia_externa: REEMISION })],
      derivadas: [REEMISION],
    });
    const res = await service.buscarPorReferencia('emisor-a', RUC_A, '01', 'venta:5');
    expect(repository.findReferenciasDerivadas).not.toHaveBeenCalled();
    expect(res.vigente).toBeNull();
  });

  it('excluirClave: la clave abandonada no cuenta y se revisan las demás', async () => {
    const { service, soap } = buildService({
      filas: [
        fila({ id: 'c2', clave_acceso: CLAVE, estado: 'PENDIENTE' }),
        fila({ id: 'c1', clave_acceso: CLAVE_VIEJA, estado: 'PENDIENTE', created_at: new Date('2026-11-23T15:00:00Z') }),
      ],
      respuestaSri: { autorizaciones: { autorizacion: { estado: 'EN PROCESO' } } },
    });
    const res = await service.buscarPorReferencia('emisor-a', RUC_A, '01', 'venta:5', { excluirClave: CLAVE });

    expect(soap.autorizarComprobante).toHaveBeenCalledTimes(1);
    expect(soap.autorizarComprobante).toHaveBeenCalledWith(CLAVE_VIEJA);
    expect(res.vigente).toEqual(expect.objectContaining({ claveAcceso: CLAVE_VIEJA, estado: 'PENDIENTE' }));
    expect(res.comprobantes).toHaveLength(2);
  });

  it('excluirClave sin otros comprobantes: vigente null', async () => {
    const { service } = buildService({ filas: [fila({ estado: 'PENDIENTE' })] });
    const res = await service.buscarPorReferencia('emisor-a', RUC_A, '01', 'venta:5', { excluirClave: CLAVE });
    expect(res.vigente).toBeNull();
  });

  it('cola: con derivadas también cuenta una re-emisión encolada', async () => {
    const { service } = buildService({
      filas: [],
      async: true,
      jobs: [{ data: { tipo: 'FACTURA', dto: { emisor: { ruc: RUC_A }, referenciaExterna: REEMISION } } }],
    });
    expect((await service.buscarPorReferencia('emisor-a', RUC_A, '01', 'venta:5')).enCola).toBe(false);
    expect((await service.buscarPorReferencia('emisor-a', RUC_A, '01', 'venta:5', { incluirDerivadas: true })).enCola).toBe(true);
    // venta:55 no es derivada de venta:5
    const { service: otro } = buildService({
      filas: [],
      async: true,
      jobs: [{ data: { tipo: 'FACTURA', dto: { emisor: { ruc: RUC_A }, referenciaExterna: 'venta:55' } } }],
    });
    expect((await otro.buscarPorReferencia('emisor-a', RUC_A, '01', 'venta:5', { incluirDerivadas: true })).enCola).toBe(false);
  });
});

describe('QueryComprobantesPorReferenciaDto', () => {
  const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
  const meta = { type: 'query' as const, metatype: QueryComprobantesPorReferenciaDto };

  it('acepta la consulta del backend y convierte incluirDerivadas', async () => {
    const dto = await pipe.transform(
      { ruc: RUC_A, referenciaExterna: 'venta:5', tipo: '01', incluirDerivadas: 'true', excluirClave: CLAVE },
      meta,
    );
    expect(dto.incluirDerivadas).toBe(true);
    expect(dto.excluirClave).toBe(CLAVE);
  });

  it.each([
    [{ ruc: '123', referenciaExterna: 'venta:5' }],
    [{ ruc: RUC_A, referenciaExterna: '' }],
    [{ ruc: RUC_A, referenciaExterna: 'venta:5', tipo: '07' }],
    [{ ruc: RUC_A, referenciaExterna: 'venta:5', excluirClave: 'abc' }],
  ])('rechaza %p', async (query) => {
    await expect(pipe.transform(query, meta)).rejects.toThrow(BadRequestException);
  });
});

describe('SriController.comprobantesPorReferencia — aislamiento por tenant', () => {
  function buildController(emisorTenant: string | null) {
    const emisores = new EmisoresService({} as any, {} as any);
    jest.spyOn(emisores, 'findByRuc').mockResolvedValue({ id: 'emisor-a', ruc: RUC_A, tenantId: emisorTenant } as any);
    const sriService = { buscarPorReferencia: jest.fn().mockResolvedValue({ vigente: null }) };
    const controller = new SriController(sriService as any, emisores, {} as any);
    return { controller, sriService };
  }

  it('el tenant dueño consulta con el id de SU emisor (tipo 01 por defecto)', async () => {
    const { controller, sriService } = buildController('tenant-a');
    await controller.comprobantesPorReferencia({ ruc: RUC_A, referenciaExterna: 'venta:5' }, tenantA);
    expect(sriService.buscarPorReferencia).toHaveBeenCalledWith('emisor-a', RUC_A, '01', 'venta:5', {
      incluirDerivadas: false,
      excluirClave: undefined,
    });
  });

  it('otro tenant recibe 403 y no se consulta nada', async () => {
    const { controller, sriService } = buildController('tenant-a');
    await expect(
      controller.comprobantesPorReferencia({ ruc: RUC_A, referenciaExterna: 'venta:5', tipo: '01' }, tenantB),
    ).rejects.toThrow(ForbiddenException);
    expect(sriService.buscarPorReferencia).not.toHaveBeenCalled();
  });

  it('un emisor sin tenant solo lo consulta SUPERADMIN', async () => {
    const { controller, sriService } = buildController(null);
    await expect(
      controller.comprobantesPorReferencia({ ruc: RUC_A, referenciaExterna: 'venta:5' }, tenantA),
    ).rejects.toThrow(ForbiddenException);
    await controller.comprobantesPorReferencia(
      { ruc: RUC_A, referenciaExterna: 'venta:5', tipo: '04', incluirDerivadas: true, excluirClave: CLAVE },
      superadmin,
    );
    expect(sriService.buscarPorReferencia).toHaveBeenCalledWith('emisor-a', RUC_A, '04', 'venta:5', {
      incluirDerivadas: true,
      excluirClave: CLAVE,
    });
  });
});

import { BadRequestException } from '@nestjs/common';
import { FacturaService } from './factura.service';
import { CreateFacturaDto } from '../dto';
import { TipoComprobante } from '../constants';

/**
 * La factura se guarda como PENDIENTE (con clave y XML firmado) antes de
 * enviarla al SRI. Si después falla el guardado de la respuesta, o llegan dos
 * peticiones con la misma venta a la vez, no se emite una segunda factura.
 */
describe('FacturaService - se guarda antes de enviar al SRI', () => {
  const CLAVE_PREVIA = '1'.repeat(49);
  const CLAVE_NUEVA = '2'.repeat(49);

  function dto(extra: Partial<CreateFacturaDto> = {}): CreateFacturaDto {
    return {
      ambiente: '2',
      fechaEmision: '24/11/2026',
      emisor: {
        ruc: '1790012345001',
        razonSocial: 'EMISOR DE PRUEBA S.A.',
        dirMatriz: 'Quito',
        establecimiento: '001',
        puntoEmision: '001',
        obligadoContabilidad: 'NO',
      },
      comprador: {
        tipoIdentificacion: '05',
        identificacion: '1710034065',
        razonSocial: 'CLIENTE PRUEBA',
      },
      detalles: [
        {
          codigoPrincipal: 'P001',
          descripcion: 'Producto',
          cantidad: 1,
          precioUnitario: 10,
          descuento: 0,
          impuestos: [
            {
              codigo: '2',
              codigoPorcentaje: '4',
              tarifa: 15,
              baseImponible: 10,
              valor: 1.5,
            },
          ],
        },
      ],
      pagos: [{ formaPago: '01', total: 11.5 }],
      ...extra,
    } as CreateFacturaDto;
  }

  function build(
    opts: {
      previas?: any[];
      previasEnBloqueo?: any[];
      previasDespues?: any[];
      falloAlActualizar?: boolean;
      sinPuntoEmision?: boolean;
      enviar?: () => Promise<any>;
    } = {},
  ) {
    const repository = {
      findEmisorByRuc: jest.fn().mockResolvedValue({
        id: 'emisor-1',
        certificado_nombre: 'cert.p12',
        certificado_password_encrypted: 'xxx',
      }),
      findPuntoEmision: jest
        .fn()
        .mockResolvedValue(
          opts.sinPuntoEmision ? null : { punto_emision_id: 'pe-1' },
        ),
      findComprobantesByReferenciaExterna: jest
        .fn()
        .mockResolvedValueOnce(opts.previas ?? [])
        .mockResolvedValueOnce(opts.previasEnBloqueo ?? opts.previas ?? [])
        .mockResolvedValue(opts.previasDespues ?? opts.previas ?? []),
      bloquearEnTransaccion: jest.fn().mockResolvedValue(undefined),
      updateComprobante: opts.falloAlActualizar
        ? jest.fn().mockRejectedValue(new Error('conexión perdida'))
        : jest.fn().mockResolvedValue({}),
      executeInTransaction: jest.fn((fn: (client: unknown) => unknown) =>
        Promise.resolve(fn({ cliente: 'tx' })),
      ),
      getNextSecuencial: jest.fn().mockResolvedValue('000000007'),
      createComprobante: jest.fn().mockResolvedValue({ id: 'fac-1' }),
      createDetalles: jest.fn().mockResolvedValue([{ id: 'det-1' }]),
      createImpuestos: jest.fn().mockResolvedValue([]),
      createDetallesAdicionales: jest.fn().mockResolvedValue([]),
      createTotales: jest.fn().mockResolvedValue([]),
      createPagos: jest.fn().mockResolvedValue([]),
      saveXml: jest.fn().mockResolvedValue({}),
      createInfoAdicional: jest.fn().mockResolvedValue([]),
    };
    const sriSoapClient = {
      autorizarComprobante: jest.fn().mockResolvedValue({
        claveAccesoConsultada: CLAVE_PREVIA,
        numeroComprobantes: '0',
      }),
      enviarYAutorizar: jest.fn(
        opts.enviar ??
          (() =>
            Promise.resolve({
              success: true,
              claveAcceso: CLAVE_NUEVA,
              estado: 'AUTORIZADO',
              numeroAutorizacion: CLAVE_NUEVA,
              fechaAutorizacion: '2026-11-24T10:00:00',
              xmlAutorizado: '<autorizado/>',
              mensajes: [],
            })),
      ),
    };
    const xmlStorage = {
      saveAllXmls: jest.fn().mockReturnValue({
        firmadoPath: 'firmados/fac.xml',
        autorizadoPath: undefined,
      }),
      saveXml: jest.fn().mockReturnValue('autorizados/fac.xml'),
    };
    const base = {
      validarIdentificacion: jest.fn(),
      validarTipoIdentificacionCatalogo: jest.fn().mockResolvedValue(undefined),
      validarImpuestosDetalles: jest.fn().mockResolvedValue(undefined),
      validarFormasPagoCatalogo: jest.fn().mockResolvedValue(undefined),
      getDefaultAmbiente: jest.fn().mockReturnValue('2'),
    };
    const events = { emit: jest.fn() };
    const service = new FacturaService(
      { generate: jest.fn().mockReturnValue(CLAVE_NUEVA) } as never,
      { buildFactura: jest.fn().mockReturnValue('<factura/>') } as never,
      {
        loadEmisorCertificate: jest.fn().mockResolvedValue({}),
        signXmlForEmisor: jest.fn().mockResolvedValue('<factura firmada/>'),
      } as never,
      sriSoapClient as never,
      repository as never,
      xmlStorage as never,
      base as never,
      events as never,
    );
    return { service, repository, sriSoapClient, xmlStorage, events };
  }

  it('guarda PENDIENTE dentro de la transacción antes de enviar y luego actualiza', async () => {
    const { service, repository, sriSoapClient } = build();

    const res = await service.emitirFactura(
      dto({ referenciaExterna: 'venta:10' }),
    );

    expect(res).toMatchObject({ success: true, claveAcceso: CLAVE_NUEVA });
    expect(repository.bloquearEnTransaccion).toHaveBeenCalledWith(
      `emisor-1:${TipoComprobante.FACTURA}:venta:10`,
      { cliente: 'tx' },
    );
    expect(repository.getNextSecuencial).toHaveBeenCalledWith(
      'pe-1',
      TipoComprobante.FACTURA,
      { cliente: 'tx' },
    );
    expect(repository.createComprobante).toHaveBeenCalledWith(
      expect.objectContaining({
        clave_acceso: CLAVE_NUEVA,
        estado: 'PENDIENTE',
        id_referencia_externa: 'venta:10',
      }),
      { cliente: 'tx' },
    );
    expect(
      repository.createComprobante.mock.invocationCallOrder[0],
    ).toBeLessThan(sriSoapClient.enviarYAutorizar.mock.invocationCallOrder[0]);
    expect(repository.updateComprobante).toHaveBeenCalledWith(
      'fac-1',
      expect.objectContaining({
        estado: 'AUTORIZADO',
        estado_sri: 'AUTORIZADO',
        numero_autorizacion: CLAVE_NUEVA,
      }),
    );
    expect(repository.saveXml).toHaveBeenLastCalledWith({
      comprobante_id: 'fac-1',
      xml_autorizado_path: 'autorizados/fac.xml',
    });
  });

  it('si falla guardar la respuesta del SRI, la factura no se pierde: queda con su clave', async () => {
    const { service, repository, events } = build({ falloAlActualizar: true });

    const res = await service.emitirFactura(
      dto({ referenciaExterna: 'venta:11' }),
    );

    // El cliente recibe la autorización; la fila ya existe con la clave y un
    // reintento la encuentra en FASE 0 y consulta el SRI.
    expect(res).toMatchObject({ success: true, claveAcceso: CLAVE_NUEVA });
    expect(repository.createComprobante).toHaveBeenCalledWith(
      expect.objectContaining({
        clave_acceso: CLAVE_NUEVA,
        estado: 'PENDIENTE',
        id_referencia_externa: 'venta:11',
      }),
      expect.anything(),
    );
    expect(events.emit).toHaveBeenCalledWith(
      'comprobante.persistencia_fallida',
      expect.objectContaining({ claveAcceso: CLAVE_NUEVA }),
    );
  });

  it('el reintento tras ese fallo devuelve la misma factura y no emite otra', async () => {
    const autorizadaEnSri = {
      claveAccesoConsultada: CLAVE_PREVIA,
      numeroComprobantes: '1',
      autorizaciones: {
        autorizacion: [
          {
            estado: 'AUTORIZADO',
            numeroAutorizacion: CLAVE_PREVIA,
            fechaAutorizacion: '2026-11-24T10:00:00',
            comprobante: '<autorizado/>',
          },
        ],
      },
    };
    const { service, repository, sriSoapClient, xmlStorage } = build({
      previas: [
        {
          id: 'fac-0',
          clave_acceso: CLAVE_PREVIA,
          estado: 'PENDIENTE',
          fecha_emision: '2026-11-24',
        },
      ],
    });
    sriSoapClient.autorizarComprobante.mockResolvedValue(autorizadaEnSri);

    const res = await service.emitirFactura(
      dto({ referenciaExterna: 'venta:11' }),
    );

    expect(res).toMatchObject({
      success: true,
      claveAcceso: CLAVE_PREVIA,
      estado: 'AUTORIZADO',
    });
    expect(repository.updateComprobante).toHaveBeenCalledWith(
      'fac-0',
      expect.objectContaining({ estado: 'AUTORIZADO' }),
    );
    // También guarda el XML autorizado, que el RIDE necesita
    expect(xmlStorage.saveXml).toHaveBeenCalledWith(
      '1'.repeat(13),
      CLAVE_PREVIA,
      expect.any(Date),
      'autorizado',
      '<autorizado/>',
    );
    expect(repository.getNextSecuencial).not.toHaveBeenCalled();
    expect(sriSoapClient.enviarYAutorizar).not.toHaveBeenCalled();
  });

  it('dos peticiones simultáneas: la segunda devuelve la clave de la primera', async () => {
    const primera = {
      id: 'fac-0',
      clave_acceso: CLAVE_PREVIA,
      estado: 'PENDIENTE',
    };
    // FASE 0 no ve nada (la primera aún no confirma); dentro del bloqueo ya
    // está la fila de la primera.
    const { service, repository, sriSoapClient } = build({
      previas: [],
      previasEnBloqueo: [primera],
      previasDespues: [primera],
    });

    const res = await service.emitirFactura(
      dto({ referenciaExterna: 'venta:12' }),
    );

    expect(res).toMatchObject({
      success: false,
      claveAcceso: CLAVE_PREVIA,
      estado: 'PENDIENTE',
    });
    expect(repository.getNextSecuencial).not.toHaveBeenCalled();
    expect(repository.createComprobante).not.toHaveBeenCalled();
    expect(sriSoapClient.enviarYAutorizar).not.toHaveBeenCalled();
  });

  it('dentro del bloqueo, una previa rechazada no impide emitir', async () => {
    const devuelta = {
      id: 'fac-0',
      clave_acceso: CLAVE_PREVIA,
      estado: 'DEVUELTA',
    };
    const { service, repository } = build({ previas: [devuelta] });

    const res = await service.emitirFactura(
      dto({ referenciaExterna: 'venta:13' }),
    );

    expect(res).toMatchObject({ success: true, claveAcceso: CLAVE_NUEVA });
    expect(repository.createComprobante).toHaveBeenCalledTimes(1);
  });

  it('si el SRI no responde, queda PENDIENTE (ya guardada) y devuelve su clave', async () => {
    const { service, repository } = build({
      enviar: () => Promise.reject(new Error('ETIMEDOUT')),
    });

    const res = await service.emitirFactura(
      dto({ referenciaExterna: 'venta:14' }),
    );

    expect(res).toMatchObject({
      success: false,
      claveAcceso: CLAVE_NUEVA,
      estado: 'PENDIENTE',
    });
    expect(res.mensajes).toEqual([
      expect.objectContaining({ identificador: 'SRI_TIMEOUT' }),
    ]);
    expect(repository.createComprobante).toHaveBeenCalledTimes(1);
    expect(repository.updateComprobante).not.toHaveBeenCalled();
  });

  it('con secuencial propio y sin punto de emisión en la base, no envía nada', async () => {
    const { service, sriSoapClient } = build({ sinPuntoEmision: true });

    await expect(
      service.emitirFactura(dto({ secuencial: '25' })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(sriSoapClient.enviarYAutorizar).not.toHaveBeenCalled();
  });

  it('si falla el guardado previo, no se envía al SRI', async () => {
    const { service, repository, sriSoapClient } = build();
    repository.createComprobante.mockRejectedValue(new Error('duplicado'));

    await expect(service.emitirFactura(dto())).rejects.toThrow('duplicado');
    expect(sriSoapClient.enviarYAutorizar).not.toHaveBeenCalled();
  });
});

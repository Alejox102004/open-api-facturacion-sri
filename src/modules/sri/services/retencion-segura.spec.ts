import { BadRequestException } from '@nestjs/common';
import { parseStringPromise } from 'xml2js';
import { PDFPage, PDFPageDrawTextOptions } from 'pdf-lib';
import { RetencionService } from './retencion.service';
import { XmlBuilderService } from './xml-builder.service';
import { CatalogoValidatorService } from './catalogo-validator.service';
import { RideGenerator } from '../utils/ride-generator';
import { CreateRetencionDto } from '../dto';
import { TipoComprobante } from '../constants';

/**
 * La retención sigue el patrón de la factura y la nota de crédito (no se emite
 * dos veces y se guarda antes de enviarla) y su XML 2.0.0 lleva los datos del
 * módulo de compras del ATS.
 */
describe('RetencionService', () => {
  const CLAVE_PREVIA = '1'.repeat(49);
  const CLAVE_NUEVA = '2'.repeat(49);
  const AUT = '3'.repeat(49);

  const sustento = {
    codDocSustento: '01',
    codSustento: '06',
    numDocSustento: '001-002-000000123',
    fechaEmisionDocSustento: '10/12/2026',
    fechaRegistroContable: '11/12/2026',
    numAutDocSustento: AUT,
    totalSinImpuestos: 100,
    importeTotal: 115,
    formaPago: '20',
    impuestosDocSustento: [
      {
        codImpuestoDocSustento: '2',
        codigoPorcentaje: '4',
        baseImponible: 100,
        tarifa: 15,
        valorImpuesto: 15,
      },
    ],
  };

  function dto(extra: Partial<CreateRetencionDto> = {}): CreateRetencionDto {
    return {
      ambiente: '2',
      fechaEmision: '12/12/2026',
      periodoFiscal: '12/2026',
      emisor: {
        ruc: '1790012345001',
        razonSocial: 'EMISOR DE PRUEBA S.A.',
        dirMatriz: 'Quito',
        establecimiento: '001',
        puntoEmision: '001',
        obligadoContabilidad: 'SI',
        agenteRetencion: '1',
      },
      sujetoRetenido: {
        tipoIdentificacion: '04',
        identificacion: '1790011111001',
        razonSocial: 'PROVEEDOR S.A.',
      },
      impuestos: [
        {
          codigo: '1',
          codigoRetencion: '312',
          baseImponible: 100,
          porcentajeRetener: 2,
          valorRetenido: 2,
          ...sustento,
        },
        {
          codigo: '2',
          codigoRetencion: '1',
          baseImponible: 15,
          porcentajeRetener: 30,
          valorRetenido: 4.5,
          ...sustento,
        },
      ],
      referenciaExterna: 'retencion:7',
      ...extra,
    } as CreateRetencionDto;
  }

  function build(opts: { previas?: any[]; enviar?: () => Promise<any> } = {}) {
    const repository = {
      findEmisorByRuc: jest.fn().mockResolvedValue({
        id: 'emisor-1',
        certificado_nombre: 'cert.p12',
        certificado_password_encrypted: 'xxx',
      }),
      findPuntoEmision: jest
        .fn()
        .mockResolvedValue({ punto_emision_id: 'pe-1' }),
      findComprobantesByReferenciaExterna: jest
        .fn()
        .mockResolvedValue(opts.previas ?? []),
      bloquearEnTransaccion: jest.fn().mockResolvedValue(undefined),
      updateComprobante: jest.fn().mockResolvedValue({}),
      executeInTransaction: jest.fn((fn: (client: unknown) => unknown) =>
        Promise.resolve(fn({})),
      ),
      getNextSecuencial: jest.fn().mockResolvedValue('000000007'),
      createComprobante: jest.fn().mockResolvedValue({ id: 'ret-1' }),
      createRetenciones: jest.fn().mockResolvedValue([]),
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
              xmlAutorizado: '<autorizado/>',
              mensajes: [],
            })),
      ),
    };
    const firmados: string[] = [];
    const service = new RetencionService(
      { generate: jest.fn().mockReturnValue(CLAVE_NUEVA) } as never,
      new XmlBuilderService(),
      {
        loadEmisorCertificate: jest.fn().mockResolvedValue({}),
        signXmlForEmisor: jest.fn((xml: string) => {
          firmados.push(xml);
          return Promise.resolve(xml);
        }),
      } as never,
      sriSoapClient as never,
      repository as never,
      {
        saveAllXmls: jest.fn().mockReturnValue({ firmadoPath: 'f.xml' }),
        saveXml: jest.fn().mockReturnValue('a.xml'),
      } as never,
      {
        validarIdentificacion: jest.fn(),
        validarTipoIdentificacionCatalogo: jest.fn(),
        validarRetencionesCatalogo: jest.fn(),
        validarDocumentoSustentoCatalogo: jest.fn(),
        getDefaultAmbiente: jest.fn().mockReturnValue('2'),
      } as never,
      { emit: jest.fn() } as never,
    );
    return { service, repository, sriSoapClient, firmados };
  }

  it('guarda PENDIENTE antes de enviar y luego registra la autorización', async () => {
    const { service, repository, sriSoapClient } = build();

    const res = await service.emitirRetencion(dto());

    expect(res).toMatchObject({ success: true, claveAcceso: CLAVE_NUEVA });
    expect(repository.createComprobante).toHaveBeenCalledWith(
      expect.objectContaining({
        tipo_comprobante: TipoComprobante.COMPROBANTE_RETENCION,
        id_referencia_externa: 'retencion:7',
        estado: 'PENDIENTE',
        importe_total: 6.5,
      }),
      expect.anything(),
    );
    expect(
      repository.createComprobante.mock.invocationCallOrder[0],
    ).toBeLessThan(sriSoapClient.enviarYAutorizar.mock.invocationCallOrder[0]);
    expect(repository.createRetenciones.mock.calls[0][0]).toHaveLength(2);
    expect(repository.updateComprobante).toHaveBeenCalledWith(
      'ret-1',
      expect.objectContaining({ estado: 'AUTORIZADO' }),
    );
  });

  it('con una previa autorizada la devuelve y no reserva secuencial', async () => {
    const { service, repository, sriSoapClient } = build({
      previas: [{ id: 'r0', clave_acceso: CLAVE_PREVIA, estado: 'AUTORIZADO' }],
    });

    const res = await service.emitirRetencion(dto());

    expect(res).toMatchObject({ success: true, claveAcceso: CLAVE_PREVIA });
    expect(repository.getNextSecuencial).not.toHaveBeenCalled();
    expect(sriSoapClient.enviarYAutorizar).not.toHaveBeenCalled();
  });

  it('si el SRI no responde devuelve PENDIENTE con su clave', async () => {
    const { service, repository } = build({
      enviar: () => Promise.reject(new Error('timeout')),
    });

    const res = await service.emitirRetencion(dto());

    expect(res).toMatchObject({
      success: false,
      estado: 'PENDIENTE',
      claveAcceso: CLAVE_NUEVA,
    });
    expect(repository.createComprobante).toHaveBeenCalledTimes(1);
  });

  it('rechaza un valor retenido que no cuadra con su base', async () => {
    const { service, repository } = build();
    const malo = dto();
    malo.impuestos[0].valorRetenido = 3;

    await expect(service.emitirRetencion(malo)).rejects.toThrow(
      BadRequestException,
    );
    expect(repository.getNextSecuencial).not.toHaveBeenCalled();
  });

  it('arma el docSustento con sustento, autorización y registro, en el orden del Anexo 10', async () => {
    const { service, firmados } = build();
    await service.emitirRetencion(dto());

    const xml = (await parseStringPromise(firmados[0], {
      explicitArray: false,
    })) as any;
    const doc = xml.comprobanteRetencion.docsSustento.docSustento;
    expect(Object.keys(doc)).toEqual([
      'codSustento',
      'codDocSustento',
      'numDocSustento',
      'fechaEmisionDocSustento',
      'fechaRegistroContable',
      'numAutDocSustento',
      'pagoLocExt',
      'totalSinImpuestos',
      'importeTotal',
      'impuestosDocSustento',
      'retenciones',
      'pagos',
    ]);
    expect(doc).toMatchObject({
      codSustento: '06',
      codDocSustento: '01',
      numDocSustento: '001002000000123',
      numAutDocSustento: AUT,
    });
    expect(doc.retenciones.retencion).toHaveLength(2);
    expect(xml.comprobanteRetencion.infoCompRetencion.parteRel).toBe('NO');
  });

  it('genera el RIDE con el sujeto, cada impuesto y el total', async () => {
    const { service, firmados } = build();
    await service.emitirRetencion(dto());

    const textos: string[] = [];
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const original = PDFPage.prototype.drawText;
    const spy = jest
      .spyOn(PDFPage.prototype, 'drawText')
      .mockImplementation(function (
        this: PDFPage,
        text: string,
        opts?: PDFPageDrawTextOptions,
      ) {
        textos.push(text);
        original.call(this, text, opts);
      });
    const pdf = await RideGenerator.generateFromXml(firmados[0]);
    spy.mockRestore();

    expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
    expect(textos).toEqual(
      expect.arrayContaining([
        'COMPROBANTE DE RETENCIÓN',
        'PROVEEDOR S.A.',
        '1790011111001',
        '001-002-000000123',
        'RENTA',
        'IVA',
        '312',
        '2%',
        '30%',
        '4.50',
        'TOTAL RETENIDO',
        '6.50',
      ]),
    );
  });
});

describe('CatalogoValidatorService - retenciones', () => {
  function build() {
    const filas = [
      { tipo: 'RENTA', codigo: '312', descripcion: 'x', porcentaje: '2.00' },
      { tipo: 'RENTA', codigo: '312C', descripcion: 'x', porcentaje: '1.75' },
      { tipo: 'IVA', codigo: '1', descripcion: 'x', porcentaje: '30.00' },
      { tipo: 'IVA', codigo: '10', descripcion: 'x', porcentaje: '20.00' },
    ];
    const db = {
      query: jest.fn((sql: string) =>
        Promise.resolve({
          rows: sql.includes('catalogo_retenciones') ? filas : [],
        }),
      ),
    };
    return new CatalogoValidatorService(db as never);
  }

  it('distingue renta e IVA por el código del impuesto', async () => {
    const res = await build().validateRetenciones([
      { codigo: '1', codigoRetencion: '312C', porcentajeRetener: 1.75 },
      { codigo: '2', codigoRetencion: '1', porcentajeRetener: 30 },
      { codigo: '2', codigoRetencion: '10', porcentajeRetener: 20 },
    ]);
    expect(res).toEqual({ valid: true, errors: [] });
  });

  it('rechaza códigos del impuesto equivocado, impuestos inválidos y otro porcentaje', async () => {
    const res = await build().validateRetenciones([
      { codigo: '1', codigoRetencion: '1' },
      { codigo: '9', codigoRetencion: '312' },
      { codigo: '1', codigoRetencion: '312', porcentajeRetener: 1 },
    ]);
    expect(res.valid).toBe(false);
    expect(res.errors).toHaveLength(3);
  });
});

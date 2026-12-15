import { BadRequestException } from '@nestjs/common';
import { PDFPage, PDFPageDrawTextOptions } from 'pdf-lib';
import {
  GuiaRemisionService,
  fechaHoyEcuador,
  tipoIdentificacionDestinatario,
  validarFechasTransporte,
} from './guia-remision.service';
import { XmlBuilderService } from './xml-builder.service';
import { CreateGuiaRemisionDto } from '../dto';
import { TipoComprobante } from '../constants';
import { RideGenerator } from '../utils/ride-generator';

/**
 * Guía de remisión para traslados entre establecimientos del mismo
 * contribuyente (Reglamento de Comprobantes de Venta, art. 28 num. 2):
 *  - XML según el XSD guiaRemision v1.1.0: con codEstabDestino, sin documento
 *    sustento (art. 30 num. 8 lit. d) y sin tipoIdentificacionDestinatario
 *    (no existe en el XSD);
 *  - fechas: inicio ≥ emisión y fin ≥ inicio (ficha técnica, error 82);
 *  - idempotencia por referencia externa y PENDIENTE si el SRI no responde;
 *  - RIDE propio de la guía.
 */
describe('GuiaRemisionService', () => {
  const RUC = '1790012345001';
  const CLAVE_PREVIA = '1'.repeat(49);
  const CLAVE_NUEVA = '0412202606179001234500120020010000000051234567811';

  function dto(
    extra: Partial<CreateGuiaRemisionDto> = {},
  ): CreateGuiaRemisionDto {
    return {
      ambiente: '2',
      fechaEmision: '04/12/2026',
      fechaIniTransporte: '04/12/2026',
      fechaFinTransporte: '05/12/2026',
      emisor: {
        ruc: RUC,
        razonSocial: 'EMISOR DE PRUEBA S.A.',
        dirMatriz: 'Quito',
        dirEstablecimiento: 'Bodega Norte, Quito',
        establecimiento: '002',
        puntoEmision: '001',
        obligadoContabilidad: 'NO',
        contribuyenteRimpe: 'CONTRIBUYENTE NEGOCIO POPULAR - RÉGIMEN RIMPE',
      },
      dirPartida: 'Bodega Norte, Quito',
      razonSocialTransportista: 'JUAN PEREZ',
      tipoIdentificacionTransportista: '05',
      rucTransportista: '1710034065',
      placa: 'PBA1234',
      destinatarios: [
        {
          identificacionDestinatario: RUC,
          razonSocialDestinatario: 'EMISOR DE PRUEBA S.A.',
          dirDestinatario: 'Local Sur, Quito',
          motivoTraslado:
            'Traslado entre establecimientos del mismo contribuyente',
          codEstabDestino: '003',
          ruta: 'Norte - Sur',
          detalles: [
            {
              codigoInterno: 'P001',
              descripcion: 'Cemento 50kg',
              cantidad: 10,
            },
            { descripcion: 'Arena (m3)', cantidad: 2.5 },
          ],
        },
      ],
      infoAdicional: [
        {
          nombre: 'Leyenda',
          valor: 'Contribuyente Negocio Popular - Régimen RIMPE',
        },
        { nombre: 'Transferencia', valor: 'TR-0015' },
      ],
      referenciaExterna: 'transferencia:15',
      ...extra,
    } as CreateGuiaRemisionDto;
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
      updateComprobante: jest.fn().mockResolvedValue({}),
      bloquearEnTransaccion: jest.fn().mockResolvedValue(undefined),
      executeInTransaction: jest.fn((fn: (client: unknown) => unknown) =>
        Promise.resolve(fn({ query: clientQuery })),
      ),
      getNextSecuencial: jest.fn().mockResolvedValue('000000005'),
      createComprobante: jest.fn().mockResolvedValue({ id: 'gr-1' }),
      saveXml: jest.fn().mockResolvedValue({}),
      createInfoAdicional: jest.fn().mockResolvedValue([]),
    };
    const clientQuery = jest.fn().mockResolvedValue({ rows: [{ id: 'd-1' }] });
    const sriSoapClient = {
      autorizarComprobante: jest.fn().mockResolvedValue({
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
              fechaAutorizacion: '2026-12-04T10:00:00',
              xmlAutorizado: '<autorizado/>',
              mensajes: [],
            })),
      ),
    };
    const builder = new XmlBuilderService();
    const buildSpy = jest.spyOn(builder, 'buildGuiaRemision');
    const claveAcceso = { generate: jest.fn().mockReturnValue(CLAVE_NUEVA) };
    const base = {
      validarIdentificacion: jest.fn(),
      validarTipoIdentificacionCatalogo: jest.fn().mockResolvedValue(undefined),
      getDefaultAmbiente: jest.fn().mockReturnValue('2'),
    };
    const service = new GuiaRemisionService(
      claveAcceso as never,
      builder,
      {
        signXmlForEmisor: jest.fn().mockResolvedValue('<guia firmada/>'),
        loadEmisorCertificate: jest.fn().mockResolvedValue(undefined),
      } as never,
      sriSoapClient as never,
      repository as never,
      {
        saveAllXmls: jest.fn().mockReturnValue({
          firmadoPath: 'firmados/gr.xml',
          autorizadoPath: undefined,
        }),
        saveXml: jest.fn().mockReturnValue('autorizados/gr.xml'),
      } as never,
      base as never,
      { emit: jest.fn() } as never,
    );
    return {
      service,
      repository,
      sriSoapClient,
      buildSpy,
      claveAcceso,
      base,
      clientQuery,
    };
  }

  describe('XML (XSD guiaRemision v1.1.0)', () => {
    it('lleva codEstabDestino y ruta, sin documento sustento ni tipoIdentificacionDestinatario', async () => {
      const { service, buildSpy } = build();
      await service.emitirGuiaRemision(dto());

      const xml = buildSpy.mock.results[0].value as string;
      expect(xml).toContain('<codDoc>06</codDoc>');
      expect(xml).toContain('<estab>002</estab>');
      expect(xml).toContain('<codEstabDestino>003</codEstabDestino>');
      expect(xml).toContain('<ruta>Norte - Sur</ruta>');
      expect(xml).toContain(
        `<identificacionDestinatario>${RUC}</identificacionDestinatario>`,
      );
      expect(xml).not.toContain('tipoIdentificacionDestinatario');
      expect(xml).not.toContain('codDocSustento');
      expect(xml).not.toContain('numDocSustento');
      expect(xml).not.toContain('numAutDocSustento');
      expect(xml).not.toContain('fechaEmisionDocSustento');
      expect(xml).toContain('<rucTransportista>1710034065</rucTransportista>');
      expect(xml).toContain('<placa>PBA1234</placa>');
      expect(xml).toContain(
        '<fechaIniTransporte>04/12/2026</fechaIniTransporte>',
      );
      expect(xml).toContain(
        '<fechaFinTransporte>05/12/2026</fechaFinTransporte>',
      );
      // Detalle sin código: codigoInterno es opcional en el XSD
      expect(xml).toMatch(
        /<detalle>\s*<descripcion>Arena \(m3\)<\/descripcion>/,
      );
      // Leyenda RIMPE en infoTributaria y en infoAdicional
      expect(xml).toContain(
        '<contribuyenteRimpe>CONTRIBUYENTE NEGOCIO POPULAR - RÉGIMEN RIMPE</contribuyenteRimpe>',
      );
      expect(xml).toContain(
        '<campoAdicional nombre="Leyenda">Contribuyente Negocio Popular - Régimen RIMPE</campoAdicional>',
      );
    });

    it('respeta el orden del XSD en el destinatario', async () => {
      const { service, buildSpy } = build();
      await service.emitirGuiaRemision(dto());
      const xml = buildSpy.mock.results[0].value as string;
      const orden = [
        '<identificacionDestinatario>',
        '<razonSocialDestinatario>',
        '<dirDestinatario>',
        '<motivoTraslado>',
        '<codEstabDestino>',
        '<ruta>',
        '<detalles>',
      ].map((t) => xml.indexOf(t));
      expect(orden.every((p) => p > 0)).toBe(true);
      expect([...orden].sort((a, b) => a - b)).toEqual(orden);
    });
  });

  describe('fechas (ficha técnica, error 82)', () => {
    it('rechaza inicio de transporte anterior a la emisión sin reservar secuencial', async () => {
      const { service, repository } = build();
      await expect(
        service.emitirGuiaRemision(dto({ fechaIniTransporte: '03/12/2026' })),
      ).rejects.toThrow(BadRequestException);
      expect(repository.getNextSecuencial).not.toHaveBeenCalled();
    });

    it('rechaza fin de transporte anterior al inicio', () => {
      expect(() =>
        validarFechasTransporte('04/12/2026', '06/12/2026', '05/12/2026'),
      ).toThrow(/fin del transporte/);
    });

    it('acepta inicio y fin el mismo día de la emisión', () => {
      expect(() =>
        validarFechasTransporte('04/12/2026', '04/12/2026', '04/12/2026'),
      ).not.toThrow();
    });

    it('usa la fecha de emisión (no la de inicio) en la clave de acceso', async () => {
      const { service, claveAcceso } = build();
      await service.emitirGuiaRemision(
        dto({
          fechaIniTransporte: '06/12/2026',
          fechaFinTransporte: '07/12/2026',
        }),
      );
      const fecha: Date = claveAcceso.generate.mock.calls[0][0].fechaEmision;
      expect([
        fecha.getDate(),
        fecha.getMonth() + 1,
        fecha.getFullYear(),
      ]).toEqual([4, 12, 2026]);
      expect(claveAcceso.generate.mock.calls[0][0].tipoComprobante).toBe(
        TipoComprobante.GUIA_REMISION,
      );
    });

    it('fecha de hoy en Ecuador (UTC-5)', () => {
      // 03:00 UTC del 5 de diciembre = 22:00 del 4 en Ecuador
      expect(fechaHoyEcuador(new Date('2026-12-05T03:00:00Z'))).toBe(
        '04/12/2026',
      );
    });
  });

  describe('identificaciones', () => {
    it('valida el destinatario con su tipo (RUC del propio emisor) y el transportista con cédula', async () => {
      const { service, base } = build();
      await service.emitirGuiaRemision(dto());
      expect(base.validarIdentificacion).toHaveBeenCalledWith(
        '05',
        '1710034065',
        'transportista',
      );
      expect(base.validarIdentificacion).toHaveBeenCalledWith(
        '04',
        RUC,
        'destinatario',
      );
    });

    it('deduce el tipo del destinatario por la longitud', () => {
      expect(
        tipoIdentificacionDestinatario({ identificacionDestinatario: RUC }),
      ).toBe('04');
      expect(
        tipoIdentificacionDestinatario({
          identificacionDestinatario: '1710034065',
        }),
      ).toBe('05');
      expect(
        tipoIdentificacionDestinatario({
          tipoIdentificacionDestinatario: '06',
          identificacionDestinatario: RUC,
        }),
      ).toBe('06');
    });
  });

  describe('emisión segura', () => {
    it('guarda la referencia externa y la fecha de emisión; secuencial tipo 06', async () => {
      const { service, repository } = build();
      const res = await service.emitirGuiaRemision(dto());
      expect(res).toMatchObject({
        success: true,
        claveAcceso: CLAVE_NUEVA,
        estado: 'AUTORIZADO',
      });
      expect(repository.getNextSecuencial).toHaveBeenCalledWith(
        'pe-1',
        TipoComprobante.GUIA_REMISION,
        expect.anything(),
      );
      expect(repository.createComprobante).toHaveBeenCalledWith(
        expect.objectContaining({
          tipo_comprobante: TipoComprobante.GUIA_REMISION,
          id_referencia_externa: 'transferencia:15',
          fecha_emision: '2026-12-04',
          fecha_ini_transporte: '2026-12-04',
          secuencial: '000000005',
        }),
        expect.anything(),
      );
    });

    it('guarda la guía PENDIENTE antes de enviarla y luego el resultado del SRI', async () => {
      const { service, repository, sriSoapClient } = build();
      await service.emitirGuiaRemision(dto());
      expect(repository.createComprobante).toHaveBeenCalledWith(
        expect.objectContaining({ estado: 'PENDIENTE' }),
        expect.anything(),
      );
      expect(
        repository.createComprobante.mock.invocationCallOrder[0],
      ).toBeLessThan(
        sriSoapClient.enviarYAutorizar.mock.invocationCallOrder[0],
      );
      expect(repository.updateComprobante).toHaveBeenCalledWith(
        'gr-1',
        expect.objectContaining({ estado: 'AUTORIZADO' }),
      );
      expect(repository.saveXml).toHaveBeenLastCalledWith({
        comprobante_id: 'gr-1',
        xml_autorizado_path: 'autorizados/gr.xml',
      });
    });

    it('si otra petición la emite mientras espera el bloqueo, devuelve esa', async () => {
      const { service, repository, sriSoapClient } = build();
      const otra = {
        id: 'gr-0',
        clave_acceso: CLAVE_PREVIA,
        estado: 'AUTORIZADO',
        numero_autorizacion: CLAVE_PREVIA,
      };
      repository.findComprobantesByReferenciaExterna
        .mockResolvedValueOnce([])
        .mockResolvedValue([otra]);
      const res = await service.emitirGuiaRemision(dto());
      expect(res.claveAcceso).toBe(CLAVE_PREVIA);
      expect(repository.getNextSecuencial).not.toHaveBeenCalled();
      expect(sriSoapClient.enviarYAutorizar).not.toHaveBeenCalled();
    });

    it('sin punto de emisión registrado no envía nada al SRI', async () => {
      const { service, repository, sriSoapClient } = build();
      repository.findPuntoEmision.mockResolvedValue(null);
      await expect(service.emitirGuiaRemision(dto())).rejects.toThrow(
        /Punto de emisión/,
      );
      expect(sriSoapClient.enviarYAutorizar).not.toHaveBeenCalled();
    });

    it('con una guía autorizada para la misma referencia no emite otra', async () => {
      const { service, repository, sriSoapClient } = build({
        previas: [
          {
            id: 'gr-0',
            clave_acceso: CLAVE_PREVIA,
            estado: 'AUTORIZADO',
            numero_autorizacion: CLAVE_PREVIA,
          },
        ],
      });
      const res = await service.emitirGuiaRemision(dto());
      expect(res).toMatchObject({
        success: true,
        claveAcceso: CLAVE_PREVIA,
        estado: 'AUTORIZADO',
      });
      expect(res.mensajes).toEqual([
        expect.objectContaining({ identificador: 'GUIA_REMISION_EXISTENTE' }),
      ]);
      expect(
        repository.findComprobantesByReferenciaExterna,
      ).toHaveBeenCalledWith(
        'emisor-1',
        TipoComprobante.GUIA_REMISION,
        'transferencia:15',
      );
      expect(repository.getNextSecuencial).not.toHaveBeenCalled();
      expect(sriSoapClient.enviarYAutorizar).not.toHaveBeenCalled();
    });

    it('con una previa PENDIENTE no registrada en el SRI devuelve esa clave', async () => {
      const { service, repository } = build({
        previas: [
          { id: 'gr-0', clave_acceso: CLAVE_PREVIA, estado: 'PENDIENTE' },
        ],
      });
      const res = await service.emitirGuiaRemision(dto());
      expect(res).toMatchObject({
        success: false,
        claveAcceso: CLAVE_PREVIA,
        estado: 'PENDIENTE',
      });
      expect(repository.getNextSecuencial).not.toHaveBeenCalled();
    });

    it('una previa NO AUTORIZADA permite emitir una nueva', async () => {
      const { service, repository, sriSoapClient } = build({
        previas: [
          { id: 'gr-0', clave_acceso: CLAVE_PREVIA, estado: 'NO AUTORIZADO' },
        ],
      });
      sriSoapClient.autorizarComprobante.mockResolvedValue({
        autorizaciones: { autorizacion: { estado: 'NO AUTORIZADO' } },
      });
      const res = await service.emitirGuiaRemision(dto());
      expect(res.claveAcceso).toBe(CLAVE_NUEVA);
      expect(repository.getNextSecuencial).toHaveBeenCalledTimes(1);
    });

    it('si el SRI no responde guarda la guía PENDIENTE y devuelve su clave', async () => {
      const { service, repository } = build({
        enviar: () => Promise.reject(new Error('timeout')),
      });
      const res = await service.emitirGuiaRemision(dto());
      expect(res).toMatchObject({
        success: false,
        claveAcceso: CLAVE_NUEVA,
        estado: 'PENDIENTE',
      });
      expect(repository.createComprobante).toHaveBeenCalledWith(
        expect.objectContaining({
          estado: 'PENDIENTE',
          id_referencia_externa: 'transferencia:15',
        }),
        expect.anything(),
      );
    });

    it('sin certificado no reserva secuencial', async () => {
      const { service, repository } = build();
      repository.findEmisorByRuc.mockResolvedValue({ id: 'emisor-1' });
      await expect(service.emitirGuiaRemision(dto())).rejects.toThrow(
        /certificado/,
      );
      expect(repository.getNextSecuencial).not.toHaveBeenCalled();
    });

    it('guarda codEstabDestino y ruta del destinatario', async () => {
      const { service, clientQuery } = build();
      await service.emitirGuiaRemision(dto());
      const insert = clientQuery.mock.calls.find((c) =>
        String(c[0]).includes('INSERT INTO guia_destinatarios'),
      );
      expect(insert[1]).toEqual(
        expect.arrayContaining(['003', 'Norte - Sur', '04']),
      );
    });
  });

  describe('RIDE', () => {
    it('genera el PDF de la guía con transporte, destino y bienes', async () => {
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

      try {
        const { service, buildSpy } = build();
        await service.emitirGuiaRemision(dto());
        const xml = buildSpy.mock.results[0].value as string;
        const autorizado = `<?xml version="1.0" encoding="UTF-8"?>
<autorizacion>
  <estado>AUTORIZADO</estado>
  <numeroAutorizacion>${CLAVE_NUEVA}</numeroAutorizacion>
  <fechaAutorizacion>04/12/2026 10:00:00</fechaAutorizacion>
  <comprobante><![CDATA[${xml}]]></comprobante>
</autorizacion>`;

        const pdf = await RideGenerator.generateFromXml(autorizado);
        expect(pdf.subarray(0, 4).toString()).toBe('%PDF');

        const todo = textos.join('\n');
        expect(todo).toContain('GUÍA DE REMISIÓN');
        expect(todo).toContain('No. 002-001-000000005');
        expect(todo).toContain('PBA1234');
        expect(todo).toContain('1710034065');
        expect(todo).toContain('JUAN PEREZ');
        expect(todo).toContain('04/12/2026');
        expect(todo).toContain('05/12/2026');
        expect(todo).toContain('003');
        expect(todo).toContain('Local Sur, Quito');
        expect(todo).toContain('Sin documento sustento (traslado propio)');
        expect(todo).toContain('Cemento 50kg');
        expect(todo).toContain('2.5');
        expect(todo).toContain('Contribuyente Negocio Popular - Régimen RIMPE');
        // La guía no tiene valores ni formas de pago
        expect(todo).not.toContain('VALOR TOTAL');
        expect(todo).not.toContain('FORMA DE PAGO');
      } finally {
        spy.mockRestore();
      }
    });
  });
});

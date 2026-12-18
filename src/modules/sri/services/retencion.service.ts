import {
  Injectable,
  Logger,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PoolClient } from 'pg';
import { Decimal } from 'decimal.js';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ClaveAccesoService } from './clave-acceso.service';
import { XmlBuilderService } from './xml-builder.service';
import { XmlSignerService } from './xml-signer.service';
import { SriSoapClient } from './sri-soap.client';
import { SriRepositoryService } from './sri-repository.service';
import { XmlStorageService } from './xml-storage.service';
import { SriBaseService } from './sri-base.service';
import { CreateRetencionDto, RetencionResponseDto } from '../dto';
import {
  InfoTributaria,
  Retencion,
  InfoRetencion,
  ImpuestoRetenido,
  SriOperationResult,
} from '../interfaces';
import { TipoComprobante, Ambiente, TipoEmision } from '../constants';
import {
  buscarComprobantePrevio,
  comprobanteVigente,
  TextosComprobantePrevio,
} from '../utils/comprobante-previo';
import { registrarResultadoSri } from '../utils/resultado-emision';

const TEXTOS_RETENCION_PREVIA: TextosComprobantePrevio = {
  identificador: 'RETENCION_EXISTENTE',
  etiqueta: 'Comprobante de retención',
  mensajeAutorizado:
    'Esta compra ya tiene un comprobante de retención autorizado; no se emitió otro.',
  mensajePendiente: (estadoLocal) =>
    `Esta compra ya tiene un comprobante de retención en proceso (${estadoLocal}); no se emitió otro. ` +
    'Consulte o reenvíe esta misma clave de acceso.',
};

@Injectable()
export class RetencionService {
  private readonly logger = new Logger(RetencionService.name);

  constructor(
    private readonly claveAccesoService: ClaveAccesoService,
    private readonly xmlBuilderService: XmlBuilderService,
    private readonly xmlSignerService: XmlSignerService,
    private readonly sriSoapClient: SriSoapClient,
    private readonly repository: SriRepositoryService,
    private readonly xmlStorage: XmlStorageService,
    private readonly base: SriBaseService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * Emite un Comprobante de Retención electrónico.
   * Mismo patrón que la factura y la nota de crédito: no emite dos para la
   * misma referencia y lo guarda como PENDIENTE (con su clave y XML firmado)
   * ANTES de enviarlo al SRI.
   */
  async emitirRetencion(
    dto: CreateRetencionDto,
  ): Promise<RetencionResponseDto> {
    this.logger.log('Iniciando emisión de comprobante de retención');

    try {
      // Validar identificación del sujeto retenido
      this.base.validarIdentificacion(
        dto.sujetoRetenido.tipoIdentificacion,
        dto.sujetoRetenido.identificacion,
        'sujeto retenido',
      );

      // Validar tipo de identificación contra catálogo
      await this.base.validarTipoIdentificacionCatalogo(
        dto.sujetoRetenido.tipoIdentificacion,
      );

      // Validar códigos de retención contra catálogo
      await this.base.validarRetencionesCatalogo(dto.impuestos);
      this.validarValores(dto);

      // Validar documento sustento contra catálogo
      for (const imp of dto.impuestos) {
        await this.base.validarDocumentoSustentoCatalogo(imp.codDocSustento);
      }

      const ambiente = dto.ambiente || this.base.getDefaultAmbiente();
      const tipoEmision = dto.tipoEmision || TipoEmision.NORMAL;

      // Get emisor info from database
      const emisor = await this.repository.findEmisorByRuc(dto.emisor.ruc);
      const puntoEmisionInfo = emisor
        ? await this.repository.findPuntoEmision(
            emisor.id,
            dto.emisor.establecimiento,
            dto.emisor.puntoEmision,
          )
        : null;

      // ─── FASE 0: No emitir dos retenciones para la misma compra ───
      if (dto.referenciaExterna && emisor) {
        const previa = await this.buscarRetencionPrevia(
          emisor.id,
          dto.referenciaExterna,
        );
        if (previa) {
          return previa;
        }
      }

      // Certificado y punto de emisión antes de reservar el secuencial, para
      // no consumir un número que nunca se va a usar.
      if (
        !emisor ||
        !emisor.certificado_nombre ||
        !emisor.certificado_password_encrypted
      ) {
        throw new BadRequestException(
          `El emisor con RUC ${dto.emisor.ruc} no tiene certificado digital configurado. ` +
            'Use el endpoint POST /certificates/upload-cert con el RUC para vincular un certificado P12.',
        );
      }
      if (!puntoEmisionInfo) {
        throw new BadRequestException(
          `Punto de emisión ${dto.emisor.establecimiento}-${dto.emisor.puntoEmision} no encontrado para emisor ${dto.emisor.ruc}. ` +
            'Regístrelo antes de emitir.',
        );
      }

      const [day, month, year] = dto.fechaEmision.split('/');
      const fechaEmision = new Date(
        parseInt(year),
        parseInt(month) - 1,
        parseInt(day),
      );

      // Carga el certificado (y lo deja en caché) fuera de la transacción:
      // dentro de ella la firma es solo cálculo.
      await this.xmlSignerService.loadEmisorCertificate(dto.emisor.ruc);

      // ─── FASE 1: Transacción — bloquear, reservar secuencial, firmar y
      // guardar como PENDIENTE ───
      const preparada = await this.repository.executeInTransaction(
        async (client) => {
          if (dto.referenciaExterna) {
            await this.repository.bloquearEnTransaccion(
              `${emisor.id}:${TipoComprobante.COMPROBANTE_RETENCION}:${dto.referenciaExterna}`,
              client,
            );
            const previas =
              await this.repository.findComprobantesByReferenciaExterna(
                emisor.id,
                TipoComprobante.COMPROBANTE_RETENCION,
                dto.referenciaExterna,
                client,
              );
            if (
              previas.some(
                (p) => p.clave_acceso && comprobanteVigente(p.estado),
              )
            ) {
              // Otra petición la emitió mientras se esperaba el bloqueo
              return null;
            }
          }

          const secuencial = dto.secuencial
            ? dto.secuencial.padStart(9, '0')
            : await this.repository.getNextSecuencial(
                puntoEmisionInfo.punto_emision_id,
                TipoComprobante.COMPROBANTE_RETENCION,
                client,
              );

          const claveAcceso = this.claveAccesoService.generate({
            fechaEmision,
            tipoComprobante: TipoComprobante.COMPROBANTE_RETENCION,
            ruc: dto.emisor.ruc,
            ambiente,
            establecimiento: dto.emisor.establecimiento,
            puntoEmision: dto.emisor.puntoEmision,
            secuencial,
            tipoEmision,
          });
          this.logger.log(`Clave de acceso RET generada: ${claveAcceso}`);

          const retencion = this.buildRetencionFromDto(
            dto,
            claveAcceso,
            secuencial,
            ambiente,
            tipoEmision,
          );
          const xml = this.xmlBuilderService.buildRetencion(retencion);
          const xmlFirmado = await this.xmlSignerService.signXmlForEmisor(
            xml,
            dto.emisor.ruc,
          );

          const comprobanteId = await this.persistirRetencion(
            dto,
            retencion,
            emisor.id,
            puntoEmisionInfo.punto_emision_id,
            claveAcceso,
            secuencial,
            ambiente,
            tipoEmision,
            xmlFirmado,
            fechaEmision,
            client,
          );

          return { comprobanteId, claveAcceso, xmlFirmado };
        },
      );

      if (!preparada) {
        const previa = await this.buscarRetencionPrevia(
          emisor.id,
          dto.referenciaExterna!,
        );
        if (previa) {
          return previa;
        }
        throw new ConflictException(
          'Otra emisión con la misma referencia acaba de cambiar de estado. Reintente.',
        );
      }

      const { comprobanteId, claveAcceso, xmlFirmado } = preparada;

      // ─── FASE 2: Fuera de transacción — Envío al SRI ───
      let resultado: SriOperationResult;
      try {
        resultado = await this.sriSoapClient.enviarYAutorizar(
          xmlFirmado,
          claveAcceso,
        );
      } catch (error) {
        // El SRI no respondió. Ya está guardada como PENDIENTE: devolver su
        // clave para consultar o reenviar ESTA misma, no emitir otra.
        return {
          success: false,
          claveAcceso,
          estado: 'PENDIENTE',
          mensajes: [
            {
              identificador: 'SRI_TIMEOUT',
              mensaje: `El SRI no respondió: ${(error as Error).message}. Consulte o reenvíe esta misma clave de acceso.`,
              tipo: 'ADVERTENCIA',
            },
          ],
        };
      }

      // ─── FASE 3: Guardar la respuesta del SRI ───
      await registrarResultadoSri(
        {
          repository: this.repository,
          xmlStorage: this.xmlStorage,
          eventEmitter: this.eventEmitter,
          logger: this.logger,
        },
        {
          id: comprobanteId,
          claveAcceso,
          rucEmisor: dto.emisor.ruc,
          fechaEmision,
          tipoComprobante: TipoComprobante.COMPROBANTE_RETENCION,
        },
        resultado,
      );

      return this.mapResultToRetencionResponse(resultado);
    } catch (error) {
      this.logger.error(
        `Error al emitir comprobante de retención: ${(error as Error).message}`,
      );
      throw error;
    }
  }

  /**
   * Busca un comprobante de retención anterior del emisor con la misma
   * referencia externa que esté autorizado o que todavía pueda autorizarse.
   */
  private async buscarRetencionPrevia(
    emisorId: string,
    referenciaExterna: string,
  ): Promise<RetencionResponseDto | null> {
    return buscarComprobantePrevio(
      {
        repository: this.repository,
        sriSoapClient: this.sriSoapClient,
        logger: this.logger,
        xmlStorage: this.xmlStorage,
      },
      emisorId,
      TipoComprobante.COMPROBANTE_RETENCION,
      referenciaExterna,
      TEXTOS_RETENCION_PREVIA,
    );
  }

  /** El valor retenido tiene que ser base × porcentaje (±1 centavo). */
  private validarValores(dto: CreateRetencionDto): void {
    for (const imp of dto.impuestos) {
      const esperado = new Decimal(imp.baseImponible)
        .times(imp.porcentajeRetener)
        .dividedBy(100)
        .toDecimalPlaces(2);
      if (esperado.minus(imp.valorRetenido).abs().greaterThan(0.01)) {
        throw new BadRequestException(
          `El valor retenido del código ${imp.codigoRetencion} no cuadra: ` +
            `${imp.porcentajeRetener}% de $${new Decimal(imp.baseImponible).toFixed(2)} es $${esperado.toFixed(2)} y se envió $${new Decimal(imp.valorRetenido).toFixed(2)}.`,
        );
      }
    }
  }

  /**
   * Guarda el comprobante como PENDIENTE, con sus retenciones, XML firmado e
   * información adicional. Devuelve su id.
   */
  private async persistirRetencion(
    dto: CreateRetencionDto,
    retencion: Retencion,
    emisorId: string,
    puntoEmisionId: string,
    claveAcceso: string,
    secuencial: string,
    ambiente: string,
    tipoEmision: string,
    xmlFirmado: string,
    fechaEmision: Date,
    client: PoolClient,
  ): Promise<string> {
    const aIso = (fecha: string) => fecha.split('/').reverse().join('-');
    const totalRetenido = retencion.impuestos.reduce(
      (suma, imp) => suma.plus(imp.valorRetenido),
      new Decimal(0),
    );

    const comprobante = await this.repository.createComprobante(
      {
        emisor_id: emisorId,
        punto_emision_id: puntoEmisionId,
        tipo_comprobante: TipoComprobante.COMPROBANTE_RETENCION,
        ambiente,
        tipo_emision: tipoEmision,
        secuencial,
        clave_acceso: claveAcceso,
        fecha_emision: aIso(dto.fechaEmision),
        id_referencia_externa: dto.referenciaExterna || undefined,
        estado: 'PENDIENTE',
        estado_sri: 'PENDIENTE',
        numero_autorizacion: claveAcceso,
        importe_total: totalRetenido.toDecimalPlaces(2).toNumber(),
        receptor_tipo_identificacion: dto.sujetoRetenido.tipoIdentificacion,
        receptor_identificacion: dto.sujetoRetenido.identificacion,
        receptor_razon_social: dto.sujetoRetenido.razonSocial,
        receptor_direccion: dto.sujetoRetenido.direccion,
        receptor_email: dto.sujetoRetenido.email,
      },
      client,
    );
    const comprobanteId = comprobante.id!;

    await this.repository.createRetenciones(
      retencion.impuestos.map((imp) => ({
        comprobante_id: comprobanteId,
        codigo: imp.codigo,
        codigo_retencion: imp.codigoRetencion,
        base_imponible: imp.baseImponible,
        porcentaje_retener: imp.porcentajeRetener,
        valor_retenido: imp.valorRetenido,
        cod_doc_sustento: imp.codDocSustento,
        num_doc_sustento: imp.numDocSustento,
        fecha_emision_doc_sustento: aIso(imp.fechaEmisionDocSustento),
        total_sin_impuestos: imp.totalSinImpuestos,
        importe_total: imp.importeTotal,
        pago_loc_ext: imp.pagoLocExt ?? '01',
      })),
      client,
    );

    const xmlPaths = this.xmlStorage.saveAllXmls(
      dto.emisor.ruc,
      claveAcceso,
      fechaEmision,
      undefined,
      xmlFirmado,
      undefined,
    );
    await this.repository.saveXml(
      {
        comprobante_id: comprobanteId,
        xml_firmado_path: xmlPaths.firmadoPath,
        xml_autorizado_path: xmlPaths.autorizadoPath,
      },
      client,
    );

    if (dto.infoAdicional && dto.infoAdicional.length > 0) {
      await this.repository.createInfoAdicional(
        dto.infoAdicional.map((info) => ({
          comprobante_id: comprobanteId,
          nombre: info.nombre,
          valor: info.valor,
        })),
        client,
      );
    }

    return comprobanteId;
  }

  /**
   * Construye objeto Retencion desde el DTO
   */
  private buildRetencionFromDto(
    dto: CreateRetencionDto,
    claveAcceso: string,
    secuencial: string,
    ambiente: Ambiente,
    tipoEmision: TipoEmision,
  ): Retencion {
    const infoTributaria: InfoTributaria = {
      ambiente,
      tipoEmision,
      razonSocial: dto.emisor.razonSocial,
      nombreComercial: dto.emisor.nombreComercial,
      ruc: dto.emisor.ruc,
      claveAcceso,
      codDoc: TipoComprobante.COMPROBANTE_RETENCION,
      estab: dto.emisor.establecimiento.padStart(3, '0'),
      ptoEmi: dto.emisor.puntoEmision.padStart(3, '0'),
      secuencial: secuencial.padStart(9, '0'),
      dirMatriz: dto.emisor.dirMatriz,
      agenteRetencion: dto.emisor.agenteRetencion,
      contribuyenteRimpe: dto.emisor.contribuyenteRimpe,
    };

    const infoCompRetencion: InfoRetencion = {
      fechaEmision: dto.fechaEmision,
      dirEstablecimiento: dto.emisor.dirEstablecimiento,
      contribuyenteEspecial: dto.emisor.contribuyenteEspecial,
      obligadoContabilidad: dto.emisor.obligadoContabilidad,
      tipoIdentificacionSujetoRetenido: dto.sujetoRetenido
        .tipoIdentificacion as any,
      tipoSujetoRetenido: dto.sujetoRetenido.tipoSujetoRetenido,
      parteRel: dto.sujetoRetenido.parteRel ?? 'NO',
      razonSocialSujetoRetenido: dto.sujetoRetenido.razonSocial,
      identificacionSujetoRetenido: dto.sujetoRetenido.identificacion,
      periodoFiscal: dto.periodoFiscal,
    };

    const impuestos: ImpuestoRetenido[] = dto.impuestos.map((imp) => ({
      codigo: imp.codigo,
      codigoRetencion: imp.codigoRetencion,
      baseImponible: imp.baseImponible,
      porcentajeRetener: imp.porcentajeRetener,
      valorRetenido: imp.valorRetenido,
      codDocSustento: imp.codDocSustento,
      codSustento: imp.codSustento,
      numAutDocSustento: imp.numAutDocSustento,
      fechaRegistroContable: imp.fechaRegistroContable,
      numDocSustento: imp.numDocSustento,
      fechaEmisionDocSustento: imp.fechaEmisionDocSustento,
      totalSinImpuestos: imp.totalSinImpuestos,
      importeTotal: imp.importeTotal,
      pagoLocExt: imp.pagoLocExt,
      formaPago: imp.formaPago,
      impuestosDocSustento: imp.impuestosDocSustento.map((impDoc) => ({
        codImpuestoDocSustento: impDoc.codImpuestoDocSustento,
        codigoPorcentaje: impDoc.codigoPorcentaje,
        baseImponible: impDoc.baseImponible,
        tarifa: impDoc.tarifa,
        valorImpuesto: impDoc.valorImpuesto,
      })),
    }));

    const retencion: Retencion = {
      infoTributaria,
      infoCompRetencion,
      impuestos,
    };

    // Información adicional
    const infoAdicional: any[] = [];

    if (dto.sujetoRetenido.email) {
      infoAdicional.push({ nombre: 'email', valor: dto.sujetoRetenido.email });
    }
    if (dto.sujetoRetenido.direccion) {
      infoAdicional.push({
        nombre: 'direccion',
        valor: dto.sujetoRetenido.direccion,
      });
    }

    if (dto.infoAdicional) {
      infoAdicional.push(...dto.infoAdicional);
    }

    if (infoAdicional.length > 0) {
      retencion.infoAdicional = infoAdicional;
    }

    return retencion;
  }

  mapResultToRetencionResponse(
    result: SriOperationResult,
  ): RetencionResponseDto {
    return {
      success: result.success,
      claveAcceso: result.claveAcceso,
      estado: result.estado,
      fechaAutorizacion: result.fechaAutorizacion,
      numeroAutorizacion: result.numeroAutorizacion,
      xmlAutorizado: result.xmlAutorizado,
      mensajes: result.mensajes,
    };
  }
}

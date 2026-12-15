import {
  Injectable,
  Logger,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { PoolClient } from 'pg';
import { ClaveAccesoService } from './clave-acceso.service';
import { XmlBuilderService } from './xml-builder.service';
import { XmlSignerService } from './xml-signer.service';
import { SriSoapClient } from './sri-soap.client';
import { SriRepositoryService } from './sri-repository.service';
import { XmlStorageService } from './xml-storage.service';
import { SriBaseService } from './sri-base.service';
import { CreateGuiaRemisionDto, GuiaRemisionResponseDto } from '../dto';
import {
  InfoTributaria,
  GuiaRemision,
  InfoGuiaRemision,
  DestinatarioGuiaRemision,
  SriOperationResult,
} from '../interfaces';
import { TipoComprobante, Ambiente, TipoEmision } from '../constants';
import {
  buscarComprobantePrevio,
  comprobanteVigente,
  TextosComprobantePrevio,
} from '../utils/comprobante-previo';
import { registrarResultadoSri } from '../utils/resultado-emision';

const TEXTOS_GUIA_PREVIA: TextosComprobantePrevio = {
  identificador: 'GUIA_REMISION_EXISTENTE',
  etiqueta: 'Guía de remisión',
  mensajeAutorizado:
    'Este traslado ya tiene una guía de remisión autorizada; no se emitió otra.',
  mensajePendiente: (estadoLocal) =>
    `Este traslado ya tiene una guía de remisión en proceso (${estadoLocal}); no se emitió otra. ` +
    'Consulte o reenvíe esta misma clave de acceso.',
};

/** dd/mm/yyyy → Date local (solo se usa día, mes y año). */
export function parseFecha(fecha: string): Date {
  const [day, month, year] = fecha.split('/').map((p) => parseInt(p, 10));
  return new Date(year, month - 1, day);
}

/** Hoy en Ecuador (America/Guayaquil) como dd/mm/yyyy. */
export function fechaHoyEcuador(now: Date = new Date()): string {
  const partes = new Intl.DateTimeFormat('es-EC', {
    timeZone: 'America/Guayaquil',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).formatToParts(now);
  const v = (t: string) => partes.find((p) => p.type === t)?.value ?? '';
  return `${v('day')}/${v('month')}/${v('year')}`;
}

/**
 * Ficha técnica offline (error 82): la fecha de inicio del transporte no
 * puede ser anterior a la de emisión; la de fin no puede ser anterior a la de
 * inicio. Lanza BadRequestException con un mensaje claro.
 */
export function validarFechasTransporte(
  fechaEmision: string,
  fechaIni: string,
  fechaFin: string,
): void {
  const emision = parseFecha(fechaEmision).getTime();
  const ini = parseFecha(fechaIni).getTime();
  const fin = parseFecha(fechaFin).getTime();
  if ([emision, ini, fin].some((t) => isNaN(t))) {
    throw new BadRequestException('Fechas de la guía de remisión inválidas');
  }
  if (ini < emision) {
    throw new BadRequestException(
      `La fecha de inicio del transporte (${fechaIni}) no puede ser anterior a la fecha de emisión de la guía (${fechaEmision}).`,
    );
  }
  if (fin < ini) {
    throw new BadRequestException(
      `La fecha de fin del transporte (${fechaFin}) no puede ser anterior a la de inicio (${fechaIni}).`,
    );
  }
}

/**
 * Tipo de identificación del destinatario: el enviado, o deducido por la
 * longitud (13 dígitos = RUC, 10 = cédula, otro = pasaporte).
 */
export function tipoIdentificacionDestinatario(dest: {
  tipoIdentificacionDestinatario?: string;
  identificacionDestinatario: string;
}): string {
  if (dest.tipoIdentificacionDestinatario) {
    return dest.tipoIdentificacionDestinatario;
  }
  const id = dest.identificacionDestinatario;
  if (/^\d{13}$/.test(id)) return '04';
  if (/^\d{10}$/.test(id)) return '05';
  return '06';
}

@Injectable()
export class GuiaRemisionService {
  private readonly logger = new Logger(GuiaRemisionService.name);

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
   * Emite una Guía de Remisión electrónica (tipo 06).
   *
   * Mismo patrón que la factura y la nota de crédito:
   *  - con la misma referenciaExterna no emite otra guía mientras la anterior
   *    esté autorizada o pueda autorizarse (devuelve esa);
   *  - verifica el certificado antes de reservar el secuencial;
   *  - guarda la guía como PENDIENTE antes de enviarla; si el SRI no responde
   *    devuelve su clave para consultarla o reenviarla (nunca un número nuevo).
   *
   * Fechas (ficha técnica offline, error 82): fechaIniTransporte no puede ser
   * anterior a la fecha de emisión y fechaFinTransporte no puede ser anterior
   * a fechaIniTransporte. La fecha de emisión (hoy en Ecuador si no viene) es
   * la que va en la clave de acceso.
   */
  async emitirGuiaRemision(
    dto: CreateGuiaRemisionDto,
  ): Promise<GuiaRemisionResponseDto> {
    this.logger.log('Iniciando emisión de guía de remisión');

    try {
      // Validar identificación del transportista
      this.base.validarIdentificacion(
        dto.tipoIdentificacionTransportista,
        dto.rucTransportista,
        'transportista',
      );

      // Validar tipo de identificación del transportista contra catálogo
      await this.base.validarTipoIdentificacionCatalogo(
        dto.tipoIdentificacionTransportista,
      );

      // Validar identificación de los destinatarios con su propio tipo (antes
      // se asumía cédula y un RUC de destinatario siempre fallaba).
      for (const dest of dto.destinatarios) {
        this.base.validarIdentificacion(
          tipoIdentificacionDestinatario(dest),
          dest.identificacionDestinatario,
          'destinatario',
        );
      }

      const fechaEmisionStr = dto.fechaEmision || fechaHoyEcuador();
      validarFechasTransporte(
        fechaEmisionStr,
        dto.fechaIniTransporte,
        dto.fechaFinTransporte,
      );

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

      // ─── FASE 0: No emitir dos guías para el mismo traslado ───
      if (dto.referenciaExterna && emisor) {
        const previa = await this.buscarGuiaPrevia(
          emisor.id,
          dto.referenciaExterna,
        );
        if (previa) {
          return previa;
        }
      }

      // Verificar certificado antes de reservar el secuencial, para no
      // consumir un número que nunca se va a usar.
      if (
        !emisor ||
        !emisor.certificado_nombre ||
        !emisor.certificado_password_encrypted
      ) {
        throw new BadRequestException(
          `El emisor ${dto.emisor.ruc} no tiene certificado P12 configurado. ` +
            `Use el endpoint /certificates/upload-cert para subir el certificado.`,
        );
      }

      // Sin punto de emisión en la base no se puede guardar la guía, y no se
      // envía al SRI nada que no quede guardado.
      if (!puntoEmisionInfo) {
        throw new BadRequestException(
          `Punto de emisión ${dto.emisor.establecimiento}-${dto.emisor.puntoEmision} no encontrado para emisor ${dto.emisor.ruc}. ` +
            'Regístrelo antes de emitir.',
        );
      }

      const fechaEmision = parseFecha(fechaEmisionStr);

      // Carga el certificado (y lo deja en caché) fuera de la transacción.
      await this.xmlSignerService.loadEmisorCertificate(dto.emisor.ruc);

      // ─── FASE 1: Transacción — bloquear, reservar secuencial, firmar y
      // guardar la guía como PENDIENTE ───
      const preparada = await this.repository.executeInTransaction(
        async (client) => {
          if (dto.referenciaExterna) {
            await this.repository.bloquearEnTransaccion(
              `${emisor.id}:${TipoComprobante.GUIA_REMISION}:${dto.referenciaExterna}`,
              client,
            );
            const previas =
              await this.repository.findComprobantesByReferenciaExterna(
                emisor.id,
                TipoComprobante.GUIA_REMISION,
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

          // Secuencial propio del tipo 06 en el punto de emisión
          // (independiente del de facturas).
          const secuencial = dto.secuencial
            ? dto.secuencial.padStart(9, '0')
            : await this.repository.getNextSecuencial(
                puntoEmisionInfo.punto_emision_id,
                TipoComprobante.GUIA_REMISION,
                client,
              );

          const claveAcceso = this.claveAccesoService.generate({
            fechaEmision,
            tipoComprobante: TipoComprobante.GUIA_REMISION,
            ruc: dto.emisor.ruc,
            ambiente,
            establecimiento: dto.emisor.establecimiento,
            puntoEmision: dto.emisor.puntoEmision,
            secuencial,
            tipoEmision,
          });
          this.logger.log(`Clave de acceso GR generada: ${claveAcceso}`);

          const guiaRemision = this.buildGuiaRemisionFromDto(
            dto,
            claveAcceso,
            secuencial,
            ambiente,
            tipoEmision,
          );
          const xml = this.xmlBuilderService.buildGuiaRemision(guiaRemision);
          const xmlFirmado = await this.xmlSignerService.signXmlForEmisor(
            xml,
            dto.emisor.ruc,
          );

          const comprobanteId = await this.persistirGuiaRemision(
            dto,
            emisor.id,
            puntoEmisionInfo.punto_emision_id,
            claveAcceso,
            secuencial,
            ambiente,
            tipoEmision,
            fechaEmisionStr,
            xmlFirmado,
            client,
          );

          return { comprobanteId, claveAcceso, xmlFirmado };
        },
      );

      if (!preparada) {
        const previa = await this.buscarGuiaPrevia(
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
        // El SRI no respondió. La guía ya está guardada como PENDIENTE:
        // devolver su clave para consultar o reenviar ESTA guía, no otra.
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
          tipoComprobante: TipoComprobante.GUIA_REMISION,
        },
        resultado,
      );

      return this.mapResultToGuiaRemisionResponse(resultado);
    } catch (error) {
      this.logger.error(
        `Error al emitir guía de remisión: ${(error as Error).message}`,
      );
      throw error;
    }
  }

  /**
   * Guarda la guía (PENDIENTE) con sus destinatarios, detalles y XML firmado,
   * dentro de la transacción de emisión. Devuelve el id del comprobante.
   */
  private async persistirGuiaRemision(
    dto: CreateGuiaRemisionDto,
    emisorId: string,
    puntoEmisionId: string,
    claveAcceso: string,
    secuencial: string,
    ambiente: string,
    tipoEmision: string,
    fechaEmisionStr: string,
    xmlFirmado: string,
    client: PoolClient,
  ): Promise<string> {
    // 1. Create main comprobante record
    const comprobante = await this.repository.createComprobante(
      {
        emisor_id: emisorId,
        punto_emision_id: puntoEmisionId,
        tipo_comprobante: TipoComprobante.GUIA_REMISION,
        ambiente,
        tipo_emision: tipoEmision,
        secuencial,
        clave_acceso: claveAcceso,
        fecha_emision: fechaEmisionStr.split('/').reverse().join('-'),
        id_referencia_externa: dto.referenciaExterna || undefined,
        estado: 'PENDIENTE',
        estado_sri: 'PENDIENTE',
        numero_autorizacion: claveAcceso,
        // Campos específicos de Guía de Remisión
        dir_partida: dto.dirPartida,
        placa: dto.placa,
        ruc_transportista: dto.rucTransportista,
        razon_social_transportista: dto.razonSocialTransportista,
        tipo_identificacion_transportista: dto.tipoIdentificacionTransportista,
        fecha_ini_transporte: dto.fechaIniTransporte
          .split('/')
          .reverse()
          .join('-'),
        fecha_fin_transporte: dto.fechaFinTransporte
          .split('/')
          .reverse()
          .join('-'),
      },
      client,
    );

    this.logger.log(`Guía de Remisión creada con ID: ${comprobante.id}`);

    // 2. Create destinatarios and their detalles
    for (const dest of dto.destinatarios) {
      // Insert destinatario
      const destResult = await client.query(
        `INSERT INTO guia_destinatarios 
             (comprobante_id, tipo_identificacion_destinatario, identificacion_destinatario, razon_social_destinatario,
              dir_destinatario, email_destinatario, motivo_traslado, cod_doc_sustento, num_doc_sustento, fecha_emision_doc_sustento,
              cod_estab_destino, ruta, num_aut_doc_sustento)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
             RETURNING id`,
        [
          comprobante.id,
          tipoIdentificacionDestinatario(dest),
          dest.identificacionDestinatario,
          dest.razonSocialDestinatario,
          dest.dirDestinatario,
          dest.emailDestinatario,
          dest.motivoTraslado,
          dest.codDocSustento,
          dest.numDocSustento,
          dest.fechaEmisionDocSustento?.split('/').reverse().join('-'),
          dest.codEstabDestino,
          dest.ruta,
          dest.numAutDocSustento,
        ],
      );
      const destinatarioId = destResult.rows[0].id;

      // Insert detalles for this destinatario
      for (const det of dest.detalles) {
        await client.query(
          `INSERT INTO guia_detalles 
               (destinatario_id, codigo_interno, codigo_adicional, descripcion, cantidad)
               VALUES ($1, $2, $3, $4, $5)`,
          [
            destinatarioId,
            det.codigoInterno ?? '',
            det.codigoAdicional,
            det.descripcion,
            det.cantidad,
          ],
        );
      }
    }

    // 3. XML firmado: es el que se reenvía si el SRI no responde
    const fechaEmision = parseFecha(fechaEmisionStr);
    const xmlPaths = this.xmlStorage.saveAllXmls(
      dto.emisor.ruc,
      claveAcceso,
      fechaEmision,
      undefined,
      xmlFirmado,
    );
    await this.repository.saveXml(
      {
        comprobante_id: comprobante.id!,
        xml_firmado_path: xmlPaths.firmadoPath,
      },
      client,
    );

    // 4. Create info adicional
    if (dto.infoAdicional && dto.infoAdicional.length > 0) {
      await this.repository.createInfoAdicional(
        dto.infoAdicional.map((info) => ({
          comprobante_id: comprobante.id!,
          nombre: info.nombre,
          valor: info.valor,
        })),
        client,
      );
    }

    this.logger.log(`Guía de Remisión ${claveAcceso} persistida correctamente`);

    return comprobante.id!;
  }

  /**
   * Busca una guía anterior del emisor con la misma referencia externa que
   * esté autorizada o que todavía pueda autorizarse.
   */
  private async buscarGuiaPrevia(
    emisorId: string,
    referenciaExterna: string,
  ): Promise<GuiaRemisionResponseDto | null> {
    return buscarComprobantePrevio(
      {
        repository: this.repository,
        sriSoapClient: this.sriSoapClient,
        logger: this.logger,
        xmlStorage: this.xmlStorage,
      },
      emisorId,
      TipoComprobante.GUIA_REMISION,
      referenciaExterna,
      TEXTOS_GUIA_PREVIA,
    );
  }

  /**
   * Construye objeto GuiaRemision desde el DTO
   */
  private buildGuiaRemisionFromDto(
    dto: CreateGuiaRemisionDto,
    claveAcceso: string,
    secuencial: string,
    ambiente: Ambiente,
    tipoEmision: TipoEmision,
  ): GuiaRemision {
    const infoTributaria: InfoTributaria = {
      ambiente,
      tipoEmision,
      razonSocial: dto.emisor.razonSocial,
      nombreComercial: dto.emisor.nombreComercial,
      ruc: dto.emisor.ruc,
      claveAcceso,
      codDoc: TipoComprobante.GUIA_REMISION,
      estab: dto.emisor.establecimiento.padStart(3, '0'),
      ptoEmi: dto.emisor.puntoEmision.padStart(3, '0'),
      secuencial: secuencial.padStart(9, '0'),
      dirMatriz: dto.emisor.dirMatriz,
      agenteRetencion: dto.emisor.agenteRetencion,
      contribuyenteRimpe: dto.emisor.contribuyenteRimpe,
    };

    const infoGuiaRemision: InfoGuiaRemision = {
      dirEstablecimiento: dto.emisor.dirEstablecimiento,
      dirPartida: dto.dirPartida,
      razonSocialTransportista: dto.razonSocialTransportista,
      tipoIdentificacionTransportista:
        dto.tipoIdentificacionTransportista as any,
      rucTransportista: dto.rucTransportista,
      obligadoContabilidad: dto.emisor.obligadoContabilidad,
      contribuyenteEspecial: dto.emisor.contribuyenteEspecial,
      fechaIniTransporte: dto.fechaIniTransporte,
      fechaFinTransporte: dto.fechaFinTransporte,
      placa: dto.placa,
    };

    const destinatarios: DestinatarioGuiaRemision[] = dto.destinatarios.map(
      (dest) => ({
        tipoIdentificacionDestinatario: dest.tipoIdentificacionDestinatario,
        identificacionDestinatario: dest.identificacionDestinatario,
        razonSocialDestinatario: dest.razonSocialDestinatario,
        dirDestinatario: dest.dirDestinatario,
        emailDestinatario: dest.emailDestinatario,
        motivoTraslado: dest.motivoTraslado,
        docAduaneroUnico: dest.docAduaneroUnico,
        codEstabDestino: dest.codEstabDestino,
        ruta: dest.ruta,
        codDocSustento: dest.codDocSustento,
        numDocSustento: dest.numDocSustento,
        numAutDocSustento: dest.numAutDocSustento,
        fechaEmisionDocSustento: dest.fechaEmisionDocSustento,
        detalles: dest.detalles.map((det) => ({
          codigoInterno: det.codigoInterno,
          codigoAdicional: det.codigoAdicional,
          descripcion: det.descripcion,
          cantidad: det.cantidad,
          detallesAdicionales: det.detallesAdicionales,
        })),
      }),
    );

    const guiaRemision: GuiaRemision = {
      infoTributaria,
      infoGuiaRemision,
      destinatarios,
    };

    // Información adicional
    if (dto.infoAdicional && dto.infoAdicional.length > 0) {
      guiaRemision.infoAdicional = dto.infoAdicional;
    }

    return guiaRemision;
  }

  mapResultToGuiaRemisionResponse(
    result: SriOperationResult,
  ): GuiaRemisionResponseDto {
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

import {
  Injectable,
  Logger,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PoolClient } from 'pg';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Decimal } from 'decimal.js';
import { ClaveAccesoService } from './clave-acceso.service';
import { XmlBuilderService } from './xml-builder.service';
import { XmlSignerService } from './xml-signer.service';
import { SriSoapClient } from './sri-soap.client';
import { SriRepositoryService } from './sri-repository.service';
import { XmlStorageService } from './xml-storage.service';
import { SriBaseService } from './sri-base.service';
import { CreateNotaCreditoDto, NotaCreditoResponseDto } from '../dto';
import {
  InfoTributaria,
  NotaCredito,
  InfoNotaCredito,
  DetalleNotaCredito,
  TotalImpuesto,
  SriOperationResult,
} from '../interfaces';
import { TipoComprobante, Ambiente, TipoEmision } from '../constants';
import {
  buscarComprobantePrevio,
  comprobanteVigente,
  TextosComprobantePrevio,
} from '../utils/comprobante-previo';
import { registrarResultadoSri } from '../utils/resultado-emision';

const TEXTOS_NOTA_CREDITO_PREVIA: TextosComprobantePrevio = {
  identificador: 'NOTA_CREDITO_EXISTENTE',
  etiqueta: 'Nota de crédito',
  mensajeAutorizado:
    'Esta devolución ya tiene una nota de crédito autorizada; no se emitió otra.',
  mensajePendiente: (estadoLocal) =>
    `Esta devolución ya tiene una nota de crédito en proceso (${estadoLocal}); no se emitió otra. ` +
    'Consulte o reenvíe esta misma clave de acceso.',
};

@Injectable()
export class NotaCreditoService {
  private readonly logger = new Logger(NotaCreditoService.name);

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
   * Emite una Nota de Crédito electrónica
   * Mismo patrón que la factura: no emite dos notas para la misma referencia
   * y guarda la nota como PENDIENTE (con su clave y XML firmado) ANTES de
   * enviarla al SRI. El tope contra el saldo de la factura se revisa dentro
   * de la misma transacción, con la factura modificada bloqueada, para que
   * dos notas simultáneas no lo superen.
   */
  async emitirNotaCredito(
    dto: CreateNotaCreditoDto,
  ): Promise<NotaCreditoResponseDto> {
    this.logger.log('Iniciando emisión de nota de crédito');

    try {
      // Validar identificación del comprador
      this.base.validarIdentificacion(
        dto.comprador.tipoIdentificacion,
        dto.comprador.identificacion,
        'comprador',
      );

      // Validar tipo de identificación contra catálogo
      await this.base.validarTipoIdentificacionCatalogo(
        dto.comprador.tipoIdentificacion,
      );

      // Validar códigos de impuesto contra catálogo
      await this.base.validarImpuestosDetalles(dto.detalles);

      // Validar documento sustento contra catálogo
      await this.base.validarDocumentoSustentoCatalogo(dto.codDocModificado);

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

      // ─── FASE 0: No emitir dos notas de crédito para la misma devolución ───
      // Si el sistema cliente reintenta, una nota anterior con la misma
      // referencia puede estar autorizada o en proceso en el SRI. Emitir otra
      // con un secuencial nuevo deja dos notas autorizadas por lo mismo.
      if (dto.referenciaExterna && emisor) {
        const previa = await this.buscarNotaCreditoPrevia(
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
          `El emisor con RUC ${dto.emisor.ruc} no tiene certificado digital configurado. ` +
            'Use el endpoint POST /certificates/upload-cert con el RUC para vincular un certificado P12.',
        );
      }

      // Sin punto de emisión en la base no se puede guardar la nota, y no se
      // envía al SRI nada que no quede guardado.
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

      // ─── FASE 1: Transacción — bloquear, validar saldo, reservar
      // secuencial, firmar y guardar la nota como PENDIENTE ───
      const preparada = await this.repository.executeInTransaction(
        async (client) => {
          // Orden fijo de bloqueos (referencia y luego factura) para no
          // provocar interbloqueos entre emisiones.
          if (dto.referenciaExterna) {
            await this.repository.bloquearEnTransaccion(
              `${emisor.id}:${TipoComprobante.NOTA_CREDITO}:${dto.referenciaExterna}`,
              client,
            );
            const previas =
              await this.repository.findComprobantesByReferenciaExterna(
                emisor.id,
                TipoComprobante.NOTA_CREDITO,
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

          // La suma de notas de crédito no puede superar el total de la factura
          await this.repository.bloquearEnTransaccion(
            `${emisor.id}:${TipoComprobante.NOTA_CREDITO}:doc:${ambiente}:${dto.codDocModificado}:${dto.numDocModificado}`,
            client,
          );
          const { valorModificacion } = this.calculateTotalesNotaCredito(
            this.buildDetallesNotaCredito(dto.detalles),
          );
          await this.validarTotalContraFactura(
            dto,
            emisor.id,
            ambiente,
            valorModificacion,
            client,
          );

          let secuencial: string;
          if (dto.secuencial) {
            secuencial = dto.secuencial.padStart(9, '0');
            this.logger.log(
              `Usando secuencial NC proporcionado: ${secuencial}`,
            );
          } else {
            secuencial = await this.repository.getNextSecuencial(
              puntoEmisionInfo.punto_emision_id,
              TipoComprobante.NOTA_CREDITO,
              client,
            );
            this.logger.log(`Secuencial NC auto-generado: ${secuencial}`);
          }

          const claveAcceso = this.claveAccesoService.generate({
            fechaEmision,
            tipoComprobante: TipoComprobante.NOTA_CREDITO,
            ruc: dto.emisor.ruc,
            ambiente,
            establecimiento: dto.emisor.establecimiento,
            puntoEmision: dto.emisor.puntoEmision,
            secuencial,
            tipoEmision,
          });
          this.logger.log(`Clave de acceso NC generada: ${claveAcceso}`);

          const notaCredito = this.buildNotaCreditoFromDto(
            dto,
            claveAcceso,
            secuencial,
            ambiente,
            tipoEmision,
          );
          const xml = this.xmlBuilderService.buildNotaCredito(notaCredito);
          const xmlFirmado = await this.xmlSignerService.signXmlForEmisor(
            xml,
            dto.emisor.ruc,
          );
          this.logger.log('XML de nota de crédito firmado con XAdES-BES');

          const comprobanteId = await this.persistirNotaCredito(
            dto,
            notaCredito,
            emisor.id,
            puntoEmisionInfo.punto_emision_id,
            claveAcceso,
            secuencial,
            ambiente,
            tipoEmision,
            xmlFirmado,
            { success: false, claveAcceso, estado: 'PENDIENTE', mensajes: [] },
            client,
          );

          return { comprobanteId, claveAcceso, xmlFirmado };
        },
      );

      if (!preparada) {
        const previa = await this.buscarNotaCreditoPrevia(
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
        // El SRI no respondió. La nota ya está guardada como PENDIENTE:
        // devolver su clave para que el cliente consulte o reenvíe ESTA misma
        // nota, en vez de recibir un error y emitir otra.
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
          tipoComprobante: TipoComprobante.NOTA_CREDITO,
        },
        resultado,
      );

      return this.mapResultToNotaCreditoResponse(resultado);
    } catch (error) {
      this.logger.error(
        `Error al emitir nota de crédito: ${(error as Error).message}`,
      );
      throw error;
    }
  }

  /**
   * Busca una nota de crédito anterior del emisor con la misma referencia
   * externa que esté autorizada o que todavía pueda autorizarse.
   */
  private async buscarNotaCreditoPrevia(
    emisorId: string,
    referenciaExterna: string,
  ): Promise<NotaCreditoResponseDto | null> {
    return buscarComprobantePrevio(
      {
        repository: this.repository,
        sriSoapClient: this.sriSoapClient,
        logger: this.logger,
        xmlStorage: this.xmlStorage,
      },
      emisorId,
      TipoComprobante.NOTA_CREDITO,
      referenciaExterna,
      TEXTOS_NOTA_CREDITO_PREVIA,
    );
  }

  /**
   * Si la factura original está en la base, verifica que esta nota de crédito
   * más las ya emitidas (autorizadas o pendientes) para esa factura no superen
   * su importe total. Si la factura no está registrada, no se valida.
   */
  private async validarTotalContraFactura(
    dto: CreateNotaCreditoDto,
    emisorId: string,
    ambiente: string,
    valorModificacion: number,
    client: PoolClient,
  ): Promise<void> {
    if (dto.codDocModificado !== (TipoComprobante.FACTURA as string)) {
      return;
    }

    const factura = await this.repository.findFacturaPorNumero(
      emisorId,
      ambiente,
      dto.numDocModificado,
      client,
    );
    if (
      !factura ||
      factura.importe_total === undefined ||
      factura.importe_total === null
    ) {
      this.logger.log(
        `Factura ${dto.numDocModificado} no registrada localmente; no se valida el total de la nota de crédito`,
      );
      return;
    }

    const totalFactura = new Decimal(factura.importe_total);
    const yaEmitido = new Decimal(
      await this.repository.sumarNotasCreditoPorDocModificado(
        emisorId,
        ambiente,
        dto.numDocModificado,
        client,
      ),
    );
    const esta = new Decimal(valorModificacion);

    if (yaEmitido.plus(esta).greaterThan(totalFactura)) {
      const disponible = Decimal.max(totalFactura.minus(yaEmitido), 0);
      throw new BadRequestException(
        `La nota de crédito por $${esta.toFixed(2)} supera el saldo de la factura ${dto.numDocModificado}: ` +
          `total de la factura $${totalFactura.toFixed(2)}, notas de crédito ya emitidas $${yaEmitido.toFixed(2)}, ` +
          `saldo disponible $${disponible.toFixed(2)}.`,
      );
    }
  }

  /**
   * Persists Nota de Crédito and all related data to database
   */
  private async persistirNotaCredito(
    dto: CreateNotaCreditoDto,
    notaCredito: NotaCredito,
    emisorId: string,
    puntoEmisionId: string,
    claveAcceso: string,
    secuencial: string,
    ambiente: string,
    tipoEmision: string,
    xmlFirmado: string,
    resultado: SriOperationResult,
    client: PoolClient,
  ): Promise<string> {
    // 1. Create main comprobante record
    const comprobante = await this.repository.createComprobante(
      {
        emisor_id: emisorId,
        punto_emision_id: puntoEmisionId,
        tipo_comprobante: TipoComprobante.NOTA_CREDITO,
        ambiente,
        tipo_emision: tipoEmision,
        secuencial,
        clave_acceso: claveAcceso,
        fecha_emision: dto.fechaEmision.split('/').reverse().join('-'),
        id_referencia_externa: dto.referenciaExterna || undefined,
        estado: resultado.success ? 'AUTORIZADO' : resultado.estado,
        estado_sri: resultado.estado,
        fecha_autorizacion: resultado.fechaAutorizacion,
        numero_autorizacion: resultado.numeroAutorizacion || claveAcceso,
        total_sin_impuestos: notaCredito.infoNotaCredito.totalSinImpuestos,
        total_descuento: 0,
        importe_total: notaCredito.infoNotaCredito.valorModificacion,
        moneda: notaCredito.infoNotaCredito.moneda,
        receptor_tipo_identificacion: dto.comprador.tipoIdentificacion,
        receptor_identificacion: dto.comprador.identificacion,
        receptor_razon_social: dto.comprador.razonSocial,
        receptor_direccion: dto.comprador.direccion,
        receptor_email: dto.comprador.email,
        receptor_telefono: dto.comprador.telefono,
        doc_modificado_tipo: dto.codDocModificado,
        doc_modificado_numero: dto.numDocModificado,
        doc_modificado_fecha: dto.fechaEmisionDocSustento
          ?.split('/')
          .reverse()
          .join('-'),
        motivo: dto.motivo,
      },
      client,
    );

    this.logger.log(`Nota de Crédito creada con ID: ${comprobante.id}`);

    // 2. Create detalles and their impuestos
    for (let i = 0; i < notaCredito.detalles.length; i++) {
      const det = notaCredito.detalles[i];
      const detalleRecords = await this.repository.createDetalles(
        [
          {
            comprobante_id: comprobante.id!,
            codigo_principal: det.codigoInterno,
            codigo_auxiliar: det.codigoAdicional,
            descripcion: det.descripcion,
            cantidad: det.cantidad,
            precio_unitario: det.precioUnitario,
            descuento: det.descuento,
            precio_total_sin_impuesto: det.precioTotalSinImpuesto,
            orden: i,
          },
        ],
        client,
      );

      const detalleId = detalleRecords[0].id!;

      // Create impuestos for this detalle
      if (det.impuestos && det.impuestos.length > 0) {
        await this.repository.createImpuestos(
          det.impuestos.map((imp) => ({
            comprobante_detalle_id: detalleId,
            codigo: imp.codigo,
            codigo_porcentaje: imp.codigoPorcentaje,
            tarifa: imp.tarifa,
            base_imponible: imp.baseImponible,
            valor: imp.valor,
          })),
          client,
        );
      }
    }

    // 3. Create totales (totalConImpuestos)
    if (notaCredito.infoNotaCredito.totalConImpuestos) {
      await this.repository.createTotales(
        notaCredito.infoNotaCredito.totalConImpuestos.map((tot) => ({
          comprobante_id: comprobante.id!,
          codigo: tot.codigo,
          codigo_porcentaje: tot.codigoPorcentaje,
          base_imponible: tot.baseImponible,
          valor: tot.valor,
        })),
        client,
      );
    }

    // 4. Save signed XML always (needed for retry), authorized only if authorized
    const fechaEmision = new Date(
      parseInt(dto.fechaEmision.split('/')[2]),
      parseInt(dto.fechaEmision.split('/')[1]) - 1,
      parseInt(dto.fechaEmision.split('/')[0]),
    );
    const xmlPaths = this.xmlStorage.saveAllXmls(
      dto.emisor.ruc,
      claveAcceso,
      fechaEmision,
      undefined,
      xmlFirmado, // firmado - always save for retry
      resultado.xmlAutorizado,
    );
    await this.repository.saveXml(
      {
        comprobante_id: comprobante.id!,
        xml_firmado_path: xmlPaths.firmadoPath,
        xml_autorizado_path: xmlPaths.autorizadoPath,
      },
      client,
    );

    // 5. Create info adicional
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

    this.logger.log(`Nota de Crédito ${claveAcceso} persistida correctamente`);
    return comprobante.id!;
  }

  /**
   * Construye objeto NotaCredito desde el DTO
   */
  private buildNotaCreditoFromDto(
    dto: CreateNotaCreditoDto,
    claveAcceso: string,
    secuencial: string,
    ambiente: Ambiente,
    tipoEmision: TipoEmision,
  ): NotaCredito {
    const detalles = this.buildDetallesNotaCredito(dto.detalles);
    const { totalSinImpuestos, totalConImpuestos, valorModificacion } =
      this.calculateTotalesNotaCredito(detalles);

    const infoTributaria: InfoTributaria = {
      ambiente,
      tipoEmision,
      razonSocial: dto.emisor.razonSocial,
      nombreComercial: dto.emisor.nombreComercial,
      ruc: dto.emisor.ruc,
      claveAcceso,
      codDoc: TipoComprobante.NOTA_CREDITO,
      estab: dto.emisor.establecimiento.padStart(3, '0'),
      ptoEmi: dto.emisor.puntoEmision.padStart(3, '0'),
      secuencial: secuencial.padStart(9, '0'),
      dirMatriz: dto.emisor.dirMatriz,
      agenteRetencion: dto.emisor.agenteRetencion,
      contribuyenteRimpe: dto.emisor.contribuyenteRimpe,
    };

    const infoNotaCredito: InfoNotaCredito = {
      fechaEmision: dto.fechaEmision,
      dirEstablecimiento: dto.emisor.dirEstablecimiento,
      tipoIdentificacionComprador: dto.comprador.tipoIdentificacion,
      razonSocialComprador: dto.comprador.razonSocial,
      identificacionComprador: dto.comprador.identificacion,
      contribuyenteEspecial: dto.emisor.contribuyenteEspecial,
      obligadoContabilidad: dto.emisor.obligadoContabilidad,
      codDocModificado: dto.codDocModificado,
      numDocModificado: dto.numDocModificado,
      fechaEmisionDocSustento: dto.fechaEmisionDocSustento,
      totalSinImpuestos,
      valorModificacion,
      moneda: 'DOLAR',
      totalConImpuestos,
      motivo: dto.motivo,
    };

    const notaCredito: NotaCredito = {
      infoTributaria,
      infoNotaCredito,
      detalles,
    };

    // Información adicional
    const infoAdicional: any[] = [];

    if (dto.comprador.email) {
      infoAdicional.push({ nombre: 'email', valor: dto.comprador.email });
    }
    if (dto.comprador.direccion) {
      infoAdicional.push({
        nombre: 'direccion',
        valor: dto.comprador.direccion,
      });
    }

    if (dto.infoAdicional) {
      infoAdicional.push(...dto.infoAdicional);
    }

    if (infoAdicional.length > 0) {
      notaCredito.infoAdicional = infoAdicional;
    }

    return notaCredito;
  }

  private buildDetallesNotaCredito(
    dtoDetalles: CreateNotaCreditoDto['detalles'],
  ): DetalleNotaCredito[] {
    return dtoDetalles.map((d) => {
      const precioTotalSinImpuesto =
        d.cantidad * d.precioUnitario - d.descuento;

      return {
        codigoInterno: d.codigoPrincipal,
        codigoAdicional: d.codigoAuxiliar,
        descripcion: d.descripcion,
        cantidad: d.cantidad,
        precioUnitario: d.precioUnitario,
        descuento: d.descuento,
        precioTotalSinImpuesto,
        detallesAdicionales: d.detallesAdicionales,
        impuestos: d.impuestos.map((imp) => ({
          codigo: imp.codigo,
          codigoPorcentaje: imp.codigoPorcentaje,
          tarifa: imp.tarifa,
          baseImponible: imp.baseImponible,
          valor: imp.valor,
        })),
      };
    });
  }

  private calculateTotalesNotaCredito(detalles: DetalleNotaCredito[]): {
    totalSinImpuestos: number;
    totalConImpuestos: TotalImpuesto[];
    valorModificacion: number;
  } {
    let totalSinImpuestos = new Decimal(0);
    const impuestosMap = new Map<
      string,
      {
        codigo: string;
        codigoPorcentaje: string;
        tarifa: number;
        baseImponible: Decimal;
        valor: Decimal;
      }
    >();

    detalles.forEach((detalle) => {
      totalSinImpuestos = totalSinImpuestos.plus(
        new Decimal(detalle.precioTotalSinImpuesto),
      );

      detalle.impuestos.forEach((imp) => {
        const key = `${imp.codigo}-${imp.codigoPorcentaje}`;
        const existing = impuestosMap.get(key);

        if (existing) {
          existing.baseImponible = existing.baseImponible.plus(
            new Decimal(imp.baseImponible),
          );
          existing.valor = existing.valor.plus(new Decimal(imp.valor));
        } else {
          impuestosMap.set(key, {
            codigo: imp.codigo,
            codigoPorcentaje: imp.codigoPorcentaje,
            tarifa: imp.tarifa,
            baseImponible: new Decimal(imp.baseImponible),
            valor: new Decimal(imp.valor),
          });
        }
      });
    });

    const totalConImpuestos: TotalImpuesto[] = Array.from(
      impuestosMap.values(),
    ).map((imp) => ({
      ...imp,
      baseImponible: imp.baseImponible.toDecimalPlaces(2).toNumber(),
      valor: imp.valor.toDecimalPlaces(2).toNumber(),
    }));

    const totalImpuestos = totalConImpuestos.reduce(
      (sum, imp) => sum.plus(new Decimal(imp.valor)),
      new Decimal(0),
    );
    const valorModificacion = totalSinImpuestos.plus(totalImpuestos);

    return {
      totalSinImpuestos: totalSinImpuestos.toDecimalPlaces(2).toNumber(),
      totalConImpuestos,
      valorModificacion: valorModificacion.toDecimalPlaces(2).toNumber(),
    };
  }

  mapResultToNotaCreditoResponse(
    result: SriOperationResult,
  ): NotaCreditoResponseDto {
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

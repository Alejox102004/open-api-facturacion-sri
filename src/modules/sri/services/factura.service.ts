import {
  Injectable,
  Logger,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PoolClient } from 'pg';
import { Decimal } from 'decimal.js';
import { ClaveAccesoService } from './clave-acceso.service';
import { XmlBuilderService } from './xml-builder.service';
import { XmlSignerService } from './xml-signer.service';
import { SriSoapClient } from './sri-soap.client';
import { SriRepositoryService } from './sri-repository.service';
import { XmlStorageService } from './xml-storage.service';
import { SriBaseService } from './sri-base.service';
import { CreateFacturaDto, FacturaResponseDto } from '../dto';
import {
  Factura,
  InfoTributaria,
  InfoFactura,
  DetalleFactura,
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

const TEXTOS_FACTURA_PREVIA: TextosComprobantePrevio = {
  identificador: 'FACTURA_EXISTENTE',
  etiqueta: 'Factura',
  mensajeAutorizado:
    'Esta venta ya tiene una factura autorizada; no se emitió otra.',
  mensajePendiente: (estadoLocal) =>
    `Esta venta ya tiene una factura en proceso (${estadoLocal}); no se emitió otra. ` +
    'Consulte o reenvíe esta misma clave de acceso.',
};

@Injectable()
export class FacturaService {
  private readonly logger = new Logger(FacturaService.name);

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
   * Emite una factura electrónica completa: valida, genera XML, firma, persiste
   * y envía al SRI.
   *
   * La factura se guarda como PENDIENTE (con su clave y el XML firmado) ANTES
   * de enviarla. Así, si algo falla después de que el SRI la autoriza, o si
   * llegan dos peticiones con la misma referencia a la vez, el comprobante ya
   * existe y nunca se emite un segundo por la misma venta. La conexión de DB
   * no queda abierta durante la llamada SOAP al SRI.
   */
  async emitirFactura(dto: CreateFacturaDto): Promise<FacturaResponseDto> {
    this.logger.log('Iniciando emisión de factura electrónica');

    try {
      // ========== PARALLEL BLOCK: Validaciones + Búsqueda Emisor ==========
      // Validación síncrona (no bloquea)
      this.base.validarIdentificacion(
        dto.comprador.tipoIdentificacion,
        dto.comprador.identificacion,
        'comprador',
      );

      // Ejecutar validaciones de catálogo Y búsqueda de emisor en paralelo
      const [, , , emisor] = await Promise.all([
        this.base.validarTipoIdentificacionCatalogo(
          dto.comprador.tipoIdentificacion,
        ),
        this.base.validarImpuestosDetalles(dto.detalles),
        dto.pagos && dto.pagos.length > 0
          ? this.base.validarFormasPagoCatalogo(dto.pagos)
          : Promise.resolve(),
        this.repository.findEmisorByRuc(dto.emisor.ruc),
      ]);

      // Variables de configuración
      const ambiente = dto.ambiente || this.base.getDefaultAmbiente();
      const tipoEmision = dto.tipoEmision || TipoEmision.NORMAL;
      const [day, month, year] = dto.fechaEmision.split('/');
      const fechaEmision = new Date(
        parseInt(year),
        parseInt(month) - 1,
        parseInt(day),
      );

      // Buscar punto de emisión
      const puntoEmisionInfo = emisor
        ? await this.repository.findPuntoEmision(
            emisor.id,
            dto.emisor.establecimiento,
            dto.emisor.puntoEmision,
          )
        : null;

      // ─── FASE 0: No emitir dos facturas para la misma venta ───
      // Si el sistema cliente reintenta (timeout, tarea programada, botón de
      // sincronizar), una factura anterior de la misma referencia puede estar
      // autorizada o en proceso en el SRI. Emitir otra con un secuencial nuevo
      // deja dos facturas autorizadas por la misma venta.
      if (dto.referenciaExterna && emisor) {
        const previa = await this.buscarFacturaPrevia(
          emisor.id,
          dto.referenciaExterna,
        );
        if (previa) {
          return previa;
        }
      }

      // Verificar certificado antes de reservar el secuencial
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

      // Sin punto de emisión en la base no se puede guardar el comprobante, y
      // no se envía al SRI nada que no quede guardado.
      if (!puntoEmisionInfo) {
        throw new BadRequestException(
          `Punto de emisión ${dto.emisor.establecimiento}-${dto.emisor.puntoEmision} no encontrado para emisor ${dto.emisor.ruc}. ` +
            'Regístrelo antes de emitir.',
        );
      }

      // Carga el certificado (y lo deja en caché) fuera de la transacción:
      // dentro de ella la firma es solo cálculo.
      await this.xmlSignerService.loadEmisorCertificate(dto.emisor.ruc);

      // ─── FASE 1: Transacción — bloquear referencia, reservar secuencial,
      // firmar y guardar la factura como PENDIENTE ───
      const preparada = await this.repository.executeInTransaction(
        async (client) => {
          if (dto.referenciaExterna) {
            // Dos peticiones con la misma referencia se atienden de una en una
            await this.repository.bloquearEnTransaccion(
              `${emisor.id}:${TipoComprobante.FACTURA}:${dto.referenciaExterna}`,
              client,
            );
            const previas =
              await this.repository.findComprobantesByReferenciaExterna(
                emisor.id,
                TipoComprobante.FACTURA,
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
                TipoComprobante.FACTURA,
                client,
              );

          const claveAcceso = this.claveAccesoService.generate({
            fechaEmision,
            tipoComprobante: TipoComprobante.FACTURA,
            ruc: dto.emisor.ruc,
            ambiente,
            establecimiento: dto.emisor.establecimiento,
            puntoEmision: dto.emisor.puntoEmision,
            secuencial,
            tipoEmision,
          });

          const factura = this.buildFacturaFromDto(
            dto,
            claveAcceso,
            secuencial,
            ambiente,
            tipoEmision,
          );
          const xml = this.xmlBuilderService.buildFactura(factura);
          const xmlFirmado = await this.xmlSignerService.signXmlForEmisor(
            xml,
            dto.emisor.ruc,
          );

          const comprobanteId = await this.persistirFactura(
            dto,
            factura,
            emisor.id,
            puntoEmisionInfo.punto_emision_id,
            claveAcceso,
            secuencial,
            ambiente,
            tipoEmision,
            xml,
            xmlFirmado,
            { success: false, claveAcceso, estado: 'PENDIENTE', mensajes: [] },
            client,
          );

          return { comprobanteId, claveAcceso, secuencial, xmlFirmado };
        },
      );

      if (!preparada) {
        const previa = await this.buscarFacturaPrevia(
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

      const { comprobanteId, claveAcceso, secuencial, xmlFirmado } = preparada;

      // ─── FASE 2: Fuera de transacción — Envío al SRI ───
      let resultado: SriOperationResult;
      try {
        resultado = await this.sriSoapClient.enviarYAutorizar(
          xmlFirmado,
          claveAcceso,
        );
      } catch (error) {
        // El SRI no respondió. La factura ya está guardada como PENDIENTE:
        // devolver su clave para que el cliente consulte o reenvíe ESTE mismo
        // comprobante, en vez de recibir un error y emitir otro.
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
          tipoComprobante: TipoComprobante.FACTURA,
        },
        resultado,
      );

      // 4. Emitir eventos para Webhooks
      if (resultado.success || resultado.estado === 'AUTORIZADO') {
        this.eventEmitter.emit('comprobante.autorizado', {
          emisorId: emisor.id,
          claveAcceso,
          tipoComprobante: TipoComprobante.FACTURA,
          secuencial,
          fechaAutorizacion: resultado.fechaAutorizacion,
          numeroAutorizacion: resultado.numeroAutorizacion,
        });
      } else if (
        resultado.estado === 'RECHAZADO' ||
        resultado.estado === 'DEVUELTA'
      ) {
        this.eventEmitter.emit('comprobante.rechazado', {
          emisorId: emisor.id,
          claveAcceso,
          tipoComprobante: TipoComprobante.FACTURA,
          estado: resultado.estado,
          mensajes: resultado.mensajes,
        });
      }

      return this.mapResultToResponse(resultado);
    } catch (error) {
      this.logger.error(`Error al emitir factura: ${(error as Error).message}`);
      throw error;
    }
  }

  /**
   * Genera XML preview de factura sin firmar ni enviar
   */
  generarXmlPreview(dto: CreateFacturaDto): string {
    if (!dto.secuencial) {
      throw new BadRequestException(
        'Para preview, el secuencial es obligatorio',
      );
    }
    const secuencial = dto.secuencial.padStart(9, '0');

    const ambiente = dto.ambiente || this.base.getDefaultAmbiente();
    const tipoEmision = dto.tipoEmision || TipoEmision.NORMAL;

    const [day, month, year] = dto.fechaEmision.split('/');
    const fechaEmision = new Date(
      parseInt(year),
      parseInt(month) - 1,
      parseInt(day),
    );

    const claveAcceso = this.claveAccesoService.generate({
      fechaEmision,
      tipoComprobante: TipoComprobante.FACTURA,
      ruc: dto.emisor.ruc,
      ambiente,
      establecimiento: dto.emisor.establecimiento,
      puntoEmision: dto.emisor.puntoEmision,
      secuencial,
      tipoEmision,
    });

    const factura = this.buildFacturaFromDto(
      dto,
      claveAcceso,
      secuencial,
      ambiente,
      tipoEmision,
    );
    return this.xmlBuilderService.buildFactura(factura);
  }

  /**
   * Genera XML firmado para debugging sin enviarlo al SRI
   */
  async generarFacturaFirmadaDebug(dto: CreateFacturaDto): Promise<{
    claveAcceso: string;
    xmlSinFirma: string;
    xmlFirmado: string;
  }> {
    this.logger.log('Generando factura firmada para debug');

    if (!dto.secuencial) {
      throw new BadRequestException('Para debug, el secuencial es obligatorio');
    }
    const secuencial = dto.secuencial.padStart(9, '0');

    const ambiente = dto.ambiente || this.base.getDefaultAmbiente();
    const tipoEmision = dto.tipoEmision || TipoEmision.NORMAL;

    const [day, month, year] = dto.fechaEmision.split('/');
    const fechaEmision = new Date(
      parseInt(year),
      parseInt(month) - 1,
      parseInt(day),
    );

    const claveAcceso = this.claveAccesoService.generate({
      fechaEmision,
      tipoComprobante: TipoComprobante.FACTURA,
      ruc: dto.emisor.ruc,
      ambiente,
      establecimiento: dto.emisor.establecimiento,
      puntoEmision: dto.emisor.puntoEmision,
      secuencial,
      tipoEmision,
    });

    const factura = this.buildFacturaFromDto(
      dto,
      claveAcceso,
      secuencial,
      ambiente,
      tipoEmision,
    );
    const xmlSinFirma = this.xmlBuilderService.buildFactura(factura);

    // Debug method - use emisor certificate from DB
    const xmlFirmado = await this.xmlSignerService.signXmlForEmisor(
      xmlSinFirma,
      dto.emisor.ruc,
    );

    return {
      claveAcceso,
      xmlSinFirma,
      xmlFirmado,
    };
  }

  /**
   * Persists factura and all related data to database
   */
  private async persistirFactura(
    dto: CreateFacturaDto,
    factura: Factura,
    emisorId: string,
    puntoEmisionId: string,
    claveAcceso: string,
    secuencial: string,
    ambiente: string,
    tipoEmision: string,
    xmlSinFirma: string,
    xmlFirmado: string,
    resultado: SriOperationResult,
    client: PoolClient,
  ): Promise<string> {
    // 1. Create main comprobante record
    const comprobante = await this.repository.createComprobante(
      {
        emisor_id: emisorId,
        punto_emision_id: puntoEmisionId,
        tipo_comprobante: TipoComprobante.FACTURA,
        ambiente,
        tipo_emision: tipoEmision,
        secuencial: secuencial,
        clave_acceso: claveAcceso,
        fecha_emision: dto.fechaEmision.split('/').reverse().join('-'),
        id_referencia_externa: dto.referenciaExterna || undefined,
        estado: resultado.success ? 'AUTORIZADO' : resultado.estado,
        estado_sri: resultado.estado,
        fecha_autorizacion: resultado.fechaAutorizacion,
        numero_autorizacion: resultado.numeroAutorizacion || claveAcceso,
        total_sin_impuestos: factura.infoFactura.totalSinImpuestos,
        total_descuento: factura.infoFactura.totalDescuento,
        importe_total: factura.infoFactura.importeTotal,
        propina: factura.infoFactura.propina,
        moneda: factura.infoFactura.moneda,
        receptor_tipo_identificacion: dto.comprador.tipoIdentificacion,
        receptor_identificacion: dto.comprador.identificacion,
        receptor_razon_social: dto.comprador.razonSocial,
        receptor_direccion: dto.comprador.direccion,
        receptor_email: dto.comprador.email,
        receptor_telefono: dto.comprador.telefono,
        guia_remision: dto.guiaRemision,
      },
      client,
    );

    this.logger.log(`Comprobante creado con ID: ${comprobante.id}`);

    // 2. Create detalles and their impuestos
    for (let i = 0; i < factura.detalles.length; i++) {
      const det = factura.detalles[i];
      const detalleRecords = await this.repository.createDetalles(
        [
          {
            comprobante_id: comprobante.id!,
            codigo_principal: det.codigoPrincipal,
            codigo_auxiliar: det.codigoAuxiliar,
            descripcion: det.descripcion,
            unidad_medida: det.unidadMedida,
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

      // Create detalles adicionales
      if (det.detallesAdicionales && det.detallesAdicionales.length > 0) {
        await this.repository.createDetallesAdicionales(
          det.detallesAdicionales.map((da) => ({
            comprobante_detalle_id: detalleId,
            nombre: da.nombre,
            valor: da.valor,
          })),
          client,
        );
      }
    }

    // 3. Create totales (totalConImpuestos)
    if (factura.infoFactura.totalConImpuestos) {
      await this.repository.createTotales(
        factura.infoFactura.totalConImpuestos.map((tot) => ({
          comprobante_id: comprobante.id!,
          codigo: tot.codigo,
          codigo_porcentaje: tot.codigoPorcentaje,
          descuento_adicional: tot.descuentoAdicional,
          base_imponible: tot.baseImponible,
          tarifa: tot.tarifa,
          valor: tot.valor,
          valor_devolucion_iva: tot.valorDevolucionIva,
        })),
        client,
      );
    }

    // 4. Create pagos
    if (factura.infoFactura.pagos) {
      await this.repository.createPagos(
        factura.infoFactura.pagos.map((pago) => ({
          comprobante_id: comprobante.id!,
          forma_pago: pago.formaPago,
          total: pago.total,
          plazo: pago.plazo,
          unidad_tiempo: pago.unidadTiempo,
        })),
        client,
      );
    }

    // 5. Save signed XML always (needed for retry), authorized only if authorized
    const fechaEmision = new Date(
      parseInt(dto.fechaEmision.split('/')[2]),
      parseInt(dto.fechaEmision.split('/')[1]) - 1,
      parseInt(dto.fechaEmision.split('/')[0]),
    );
    const xmlPaths = this.xmlStorage.saveAllXmls(
      dto.emisor.ruc,
      claveAcceso,
      fechaEmision,
      undefined, // sin_firma - not needed
      xmlFirmado, // firmado - always save for retry
      resultado.xmlAutorizado, // autorizado - only if success
    );
    await this.repository.saveXml(
      {
        comprobante_id: comprobante.id!,
        xml_firmado_path: xmlPaths.firmadoPath,
        xml_autorizado_path: xmlPaths.autorizadoPath,
      },
      client,
    );

    // 6. Create info adicional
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

    this.logger.log(`Factura ${claveAcceso} persistida correctamente`);
    return comprobante.id!;
  }

  /**
   * Construye objeto Factura a partir del DTO
   */
  private buildFacturaFromDto(
    dto: CreateFacturaDto,
    claveAcceso: string,
    secuencial: string,
    ambiente: Ambiente,
    tipoEmision: TipoEmision,
  ): Factura {
    const detalles = this.buildDetalles(dto.detalles);
    const {
      totalSinImpuestos,
      totalDescuento,
      totalConImpuestos,
      propina,
      importeTotal,
    } = this.calculateTotales(detalles, dto.propina);

    const infoTributaria: InfoTributaria = {
      ambiente,
      tipoEmision,
      razonSocial: dto.emisor.razonSocial,
      nombreComercial: dto.emisor.nombreComercial,
      ruc: dto.emisor.ruc,
      claveAcceso,
      codDoc: TipoComprobante.FACTURA,
      estab: dto.emisor.establecimiento.padStart(3, '0'),
      ptoEmi: dto.emisor.puntoEmision.padStart(3, '0'),
      secuencial: secuencial.padStart(9, '0'),
      dirMatriz: dto.emisor.dirMatriz,
      agenteRetencion: dto.emisor.agenteRetencion,
      contribuyenteRimpe: dto.emisor.contribuyenteRimpe,
    };

    const infoFactura: InfoFactura = {
      fechaEmision: dto.fechaEmision,
      dirEstablecimiento: dto.emisor.dirEstablecimiento,
      contribuyenteEspecial: dto.emisor.contribuyenteEspecial,
      obligadoContabilidad: dto.emisor.obligadoContabilidad,
      tipoIdentificacionComprador: dto.comprador.tipoIdentificacion,
      guiaRemision: dto.guiaRemision,
      razonSocialComprador: dto.comprador.razonSocial,
      identificacionComprador: dto.comprador.identificacion,
      direccionComprador: dto.comprador.direccion,
      totalSinImpuestos,
      totalDescuento,
      totalConImpuestos,
      propina: propina > 0 ? propina : undefined,
      importeTotal,
      moneda: 'DOLAR',
      pagos: dto.pagos.map((p) => ({
        formaPago: p.formaPago,
        total: p.total,
        plazo: p.plazo,
        unidadTiempo: p.unidadTiempo,
      })),
    };

    const factura: Factura = {
      infoTributaria,
      infoFactura,
      detalles,
    };

    const infoAdicional: any[] = [];

    if (dto.comprador.email) {
      infoAdicional.push({ nombre: 'email', valor: dto.comprador.email });
    }
    if (dto.comprador.telefono) {
      infoAdicional.push({ nombre: 'telefono', valor: dto.comprador.telefono });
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
      factura.infoAdicional = infoAdicional;
    }

    return factura;
  }

  private buildDetalles(
    dtoDetalles: CreateFacturaDto['detalles'],
  ): DetalleFactura[] {
    return dtoDetalles.map((d) => {
      const subtotal = d.cantidad * d.precioUnitario;
      if (d.descuento > subtotal) {
        throw new BadRequestException(
          `Descuento (${d.descuento}) no puede ser mayor al subtotal del detalle (${subtotal})`,
        );
      }
      const precioTotalSinImpuesto = subtotal - d.descuento;

      return {
        codigoPrincipal: d.codigoPrincipal,
        codigoAuxiliar: d.codigoAuxiliar,
        descripcion: d.descripcion,
        unidadMedida: d.unidadMedida,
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

  private calculateTotales(
    detalles: DetalleFactura[],
    propinaInput?: number,
  ): {
    totalSinImpuestos: number;
    totalDescuento: number;
    totalConImpuestos: TotalImpuesto[];
    propina: number;
    importeTotal: number;
  } {
    let totalSinImpuestos = new Decimal(0);
    let totalDescuento = new Decimal(0);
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
      totalDescuento = totalDescuento.plus(new Decimal(detalle.descuento));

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
    const propinaDec = new Decimal(propinaInput ?? 0).toDecimalPlaces(2);
    if (propinaDec.lessThan(0)) {
      throw new BadRequestException('La propina no puede ser negativa');
    }
    const maxPropina = totalSinImpuestos.times(0.1).toDecimalPlaces(2).plus(0.02);
    if (propinaDec.greaterThan(0) && propinaDec.greaterThan(maxPropina)) {
      throw new BadRequestException(
        `La propina legal (${propinaDec.toFixed(2)}) no puede superar el 10% del subtotal sin impuestos (${totalSinImpuestos.toFixed(2)})`,
      );
    }

    const importeTotal = totalSinImpuestos.plus(totalImpuestos).plus(propinaDec);

    return {
      totalSinImpuestos: totalSinImpuestos.toDecimalPlaces(2).toNumber(),
      totalDescuento: totalDescuento.toDecimalPlaces(2).toNumber(),
      totalConImpuestos,
      propina: propinaDec.toNumber(),
      importeTotal: importeTotal.toDecimalPlaces(2).toNumber(),
    };
  }

  /**
   * Busca una factura anterior del emisor con la misma referencia externa que
   * esté autorizada o que todavía pueda autorizarse. Devuelve su respuesta, o
   * null si no hay ninguna y se puede emitir una nueva sin riesgo de duplicar.
   */
  private async buscarFacturaPrevia(
    emisorId: string,
    referenciaExterna: string,
  ): Promise<FacturaResponseDto | null> {
    return buscarComprobantePrevio(
      {
        repository: this.repository,
        sriSoapClient: this.sriSoapClient,
        logger: this.logger,
        xmlStorage: this.xmlStorage,
      },
      emisorId,
      TipoComprobante.FACTURA,
      referenciaExterna,
      TEXTOS_FACTURA_PREVIA,
    );
  }

  mapResultToResponse(result: SriOperationResult): FacturaResponseDto {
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

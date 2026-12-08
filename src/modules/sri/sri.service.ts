import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { extractRucFromClaveAcceso } from './utils/clave-acceso.utils';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  SriSoapClient,
  FacturaService,
  NotaCreditoService,
  NotaDebitoService,
  RetencionService,
  GuiaRemisionService,
  XmlBuilderService,
} from './services';
import { SriRepositoryService } from './services/sri-repository.service';
import { XmlStorageService } from './services/xml-storage.service';
import { RideGenerator } from './utils/ride-generator';
import {
  CreateFacturaDto,
  FacturaResponseDto,
  CreateNotaCreditoDto,
  NotaCreditoResponseDto,
  CreateNotaDebitoDto,
  NotaDebitoResponseDto,
  CreateRetencionDto,
  RetencionResponseDto,
  CreateGuiaRemisionDto,
  GuiaRemisionResponseDto,
  EmisionEncoladaResponseDto,
} from './dto';
import { TIPO_COMPROBANTE_DESCRIPCIONES } from './constants';
import {
  buscarComprobantePrevio,
  RespuestaComprobantePrevio,
  TextosComprobantePrevio,
} from './utils/comprobante-previo';
import type { ComprobanteRecord } from './interfaces/repository.interface';
import type { ComprobantesPorReferenciaResponseDto } from './dto/comprobantes-por-referencia.dto';

/** Textos para la consulta por referencia (los mensajes no se devuelven). */
const TEXTOS_CONSULTA_REFERENCIA: TextosComprobantePrevio = {
  identificador: 'COMPROBANTE_EXISTENTE',
  etiqueta: 'Comprobante',
  mensajeAutorizado: 'Ya existe un comprobante autorizado para esta referencia.',
  mensajePendiente: (estadoLocal) =>
    `Ya existe un comprobante en proceso (${estadoLocal}) para esta referencia.`,
};

/** Fecha en ISO 8601; si no se puede interpretar, el texto tal cual. */
function fechaIso(valor: Date | string | null | undefined): string | null {
  if (!valor) {
    return null;
  }
  const fecha = new Date(valor);
  return Number.isNaN(fecha.getTime()) ? String(valor) : fecha.toISOString();
}

/** Código SRI → tipo usado en los trabajos de la cola de emisión. */
const TIPO_COLA_POR_CODIGO: Record<string, string> = {
  '01': 'FACTURA',
  '04': 'NOTA_CREDITO',
};
import type { SriAutorizacion } from './interfaces';

/**
 * Estados que se pueden anular aunque el SRI no responda: el SRI ya los
 * rechazó. Los PENDIENTE/EN_PROCESO necesitan confirmar en el SRI que no se
 * autorizaron.
 */
const ESTADOS_ANULABLES_SIN_SRI = [
  'DEVUELTA',
  'RECHAZADO',
  'NO AUTORIZADO',
  'ERROR',
];

/**
 * Fecha y hora en Ecuador (dd/mm/aaaa hh:mm:ss), sin depender de la zona
 * horaria del servidor.
 */
export function formatearFechaEcuador(fecha: Date): string {
  const partes = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'America/Guayaquil',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(fecha)
      .map((p) => [p.type, p.value]),
  );
  return `${partes.day}/${partes.month}/${partes.year} ${partes.hour}:${partes.minute}:${partes.second}`;
}

@Injectable()
export class SriService {
  private readonly logger = new Logger(SriService.name);

  constructor(
    private readonly sriSoapClient: SriSoapClient,
    private readonly repository: SriRepositoryService,
    private readonly xmlStorage: XmlStorageService,
    private readonly facturaService: FacturaService,
    private readonly notaCreditoService: NotaCreditoService,
    private readonly notaDebitoService: NotaDebitoService,
    private readonly retencionService: RetencionService,
    private readonly guiaRemisionService: GuiaRemisionService,
    private readonly eventEmitter: EventEmitter2,
    private readonly configService: ConfigService,
    private readonly xmlBuilder: XmlBuilderService,
    @InjectQueue('sri-emision') private readonly emisionQueue: Queue,
  ) {}

  // ==========================================
  // FACTURA — Delegado a FacturaService
  // ==========================================

  async emitirFactura(dto: CreateFacturaDto): Promise<EmisionEncoladaResponseDto | FacturaResponseDto> {
    const isAsync = this.configService.get<string>('SRI_EMISION_ASYNC') !== 'false';
    if (!isAsync) {
      return this.facturaService.emitirFactura(dto);
    }
    const job = await this.emisionQueue.add('emision', { tipo: 'FACTURA', dto });
    this.logger.log(`Factura encolada con Job ID: ${job.id}`);
    return {
      mensaje: 'Factura encolada para emisión asíncrona',
      jobId: job.id!,
      estado: 'EN_COLA',
    };
  }

  generarXmlPreview(dto: CreateFacturaDto): string {
    return this.facturaService.generarXmlPreview(dto);
  }

  async generarFacturaFirmadaDebug(dto: CreateFacturaDto): Promise<{
    claveAcceso: string;
    xmlSinFirma: string;
    xmlFirmado: string;
  }> {
    return this.facturaService.generarFacturaFirmadaDebug(dto);
  }

  // ==========================================
  // NOTA DE CRÉDITO — Delegado a NotaCreditoService
  // ==========================================

  async emitirNotaCredito(
    dto: CreateNotaCreditoDto,
  ): Promise<EmisionEncoladaResponseDto | NotaCreditoResponseDto> {
    const isAsync = this.configService.get<string>('SRI_EMISION_ASYNC') !== 'false';
    if (!isAsync) {
      return this.notaCreditoService.emitirNotaCredito(dto);
    }
    const job = await this.emisionQueue.add('emision', { tipo: 'NOTA_CREDITO', dto });
    this.logger.log(`Nota de crédito encolada con Job ID: ${job.id}`);
    return {
      mensaje: 'Nota de crédito encolada para emisión asíncrona',
      jobId: job.id!,
      estado: 'EN_COLA',
    };
  }

  // ==========================================
  // NOTA DE DÉBITO — Delegado a NotaDebitoService
  // ==========================================

  async emitirNotaDebito(
    dto: CreateNotaDebitoDto,
  ): Promise<EmisionEncoladaResponseDto | NotaDebitoResponseDto> {
    const isAsync = this.configService.get<string>('SRI_EMISION_ASYNC') !== 'false';
    if (!isAsync) {
      return this.notaDebitoService.emitirNotaDebito(dto);
    }
    const job = await this.emisionQueue.add('emision', { tipo: 'NOTA_DEBITO', dto });
    this.logger.log(`Nota de débito encolada con Job ID: ${job.id}`);
    return {
      mensaje: 'Nota de débito encolada para emisión asíncrona',
      jobId: job.id!,
      estado: 'EN_COLA',
    };
  }

  // ==========================================
  // RETENCIÓN — Delegado a RetencionService
  // ==========================================

  async emitirRetencion(
    dto: CreateRetencionDto,
  ): Promise<EmisionEncoladaResponseDto | RetencionResponseDto> {
    const isAsync = this.configService.get<string>('SRI_EMISION_ASYNC') !== 'false';
    if (!isAsync) {
      return this.retencionService.emitirRetencion(dto);
    }
    const job = await this.emisionQueue.add('emision', { tipo: 'RETENCION', dto });
    this.logger.log(`Retención encolada con Job ID: ${job.id}`);
    return {
      mensaje: 'Retención encolada para emisión asíncrona',
      jobId: job.id!,
      estado: 'EN_COLA',
    };
  }

  // ==========================================
  // GUÍA DE REMISIÓN — Delegado a GuiaRemisionService
  // ==========================================

  async emitirGuiaRemision(
    dto: CreateGuiaRemisionDto,
  ): Promise<EmisionEncoladaResponseDto | GuiaRemisionResponseDto> {
    const isAsync = this.configService.get<string>('SRI_EMISION_ASYNC') !== 'false';
    if (!isAsync) {
      return this.guiaRemisionService.emitirGuiaRemision(dto);
    }
    const job = await this.emisionQueue.add('emision', { tipo: 'GUIA_REMISION', dto });
    this.logger.log(`Guía de remisión encolada con Job ID: ${job.id}`);
    return {
      mensaje: 'Guía de remisión encolada para emisión asíncrona',
      jobId: job.id!,
      estado: 'EN_COLA',
    };
  }

  // ==========================================
  // AUTORIZACIÓN Y VALIDACIÓN
  // ==========================================

  /**
   * Consulta el estado de autorización de un comprobante en el SRI
   */
  async consultarAutorizacion(
    claveAcceso: string,
  ): Promise<FacturaResponseDto> {
    const response = await this.sriSoapClient.autorizarComprobante(claveAcceso);

    if (response.autorizaciones && response.autorizaciones.autorizacion) {
      const auth = Array.isArray(response.autorizaciones.autorizacion)
        ? response.autorizaciones.autorizacion[0]
        : response.autorizaciones.autorizacion;

      return {
        success: auth.estado === 'AUTORIZADO',
        claveAcceso,
        estado: auth.estado,
        fechaAutorizacion: auth.fechaAutorizacion,
        numeroAutorizacion: auth.numeroAutorizacion,
        xmlAutorizado: auth.comprobante,
        mensajes: auth.mensajes?.mensaje
          ? Array.isArray(auth.mensajes.mensaje)
            ? auth.mensajes.mensaje
            : [auth.mensajes.mensaje]
          : [],
      };
    }

    return {
      success: false,
      claveAcceso,
      estado: 'NO ENCONTRADO',
      mensajes: [
        {
          identificador: '404',
          mensaje: 'No se encontró el comprobante',
          tipo: 'ADVERTENCIA',
        },
      ],
    };
  }

  /**
   * Valida la estructura de un XML firmado
   */
  async validarXml(
    xmlFirmado: string,
  ): Promise<{ valido: boolean; errores: string[] }> {
    const errores: string[] = [];

    if (!xmlFirmado || typeof xmlFirmado !== 'string') {
      return {
        valido: false,
        errores: [
          'El XML proporcionado está vacío o no es una cadena de texto válida.',
        ],
      };
    }

    // 1. Verificar que es XML parseable usando xmlBuilder
    try {
      await this.xmlBuilder.parseXml(xmlFirmado);
    } catch (e) {
      errores.push(`XML malformado: ${(e as Error).message}`);
      return { valido: false, errores };
    }

    // 2. Verificar tipo de comprobante
    const tiposValidos = [
      '<factura',
      '<notaCredito',
      '<notaDebito',
      '<comprobanteRetencion',
      '<guiaRemision',
    ];
    if (!tiposValidos.some((t) => xmlFirmado.includes(t))) {
      errores.push('El XML no contiene un tipo de comprobante válido');
    }

    // 3. Verificar firma digital
    if (!xmlFirmado.includes('<ds:Signature')) {
      errores.push('El XML no contiene firma digital XAdES-BES');
    }

    // 4. Verificar clave de acceso de 49 dígitos
    if (!xmlFirmado.match(/<claveAcceso>(\d{49})<\/claveAcceso>/)) {
      errores.push('No se encontró una clave de acceso válida de 49 dígitos');
    }

    return {
      valido: errores.length === 0,
      errores,
    };
  }

  // ==========================================
  // CONSULTA DE COMPROBANTES
  // ==========================================

  /**
   * Lista comprobantes con filtros y paginación
   */
  async listarComprobantes(filters: {
    rucEmisor?: string;
    emisorIds?: string[];
    identificacionComprador?: string;
    tipoComprobante?: string;
    estado?: string;
    estados?: string[];
    fechaDesde?: string;
    fechaHasta?: string;
    establecimiento?: string;
    puntoEmision?: string;
    page?: number;
    limit?: number;
    offset?: number;
  }): Promise<{
    data: any[];
    meta: { total: number; page: number; limit: number; totalPages: number };
  }> {
    const page = filters.page || 1;
    const limit = filters.limit || 20;
    const offset = filters.offset;

    const result = await this.repository.findComprobantes({
      ...filters,
      page: offset !== undefined ? Math.floor(offset / limit) + 1 : page,
      limit,
    });

    const data = result.data.map((c) => ({
      id: c.id,
      emisorId: c.emisor_id,
      claveAcceso: c.clave_acceso,
      tipoComprobante: c.tipo_comprobante,
      tipoComprobanteDescripcion:
        TIPO_COMPROBANTE_DESCRIPCIONES[c.tipo_comprobante] ||
        c.tipo_comprobante,
      ambiente: c.ambiente,
      fechaEmision: c.fecha_emision,
      establecimiento: c.establecimiento,
      puntoEmision: c.punto_emision,
      secuencial: c.secuencial,
      rucEmisor: c.ruc_emisor,
      razonSocialEmisor: c.razon_social_emisor,
      identificacionComprador: c.identificacion_comprador,
      razonSocialComprador: c.razon_social_comprador,
      subtotal: parseFloat(c.subtotal) || 0,
      totalImpuestos: parseFloat(c.total_impuestos) || 0,
      total: parseFloat(c.total) || 0,
      estado: c.estado,
      fechaAutorizacion: c.fecha_autorizacion,
      numAutorizacion: c.num_autorizacion,
      createdAt: c.created_at,
      updatedAt: c.updated_at,
    }));

    return {
      data,
      meta: {
        total: result.total,
        page,
        limit,
        totalPages: Math.ceil(result.total / limit),
      },
    };
  }

  /**
   * Obtiene un comprobante por clave de acceso con sus detalles
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async obtenerComprobante(claveAcceso: string): Promise<any> {
    const comprobante =
      await this.repository.findComprobanteConDetalles(claveAcceso);
    if (!comprobante) {
      return null;
    }

    const detalles = await this.repository.findDetallesByComprobanteId(
      comprobante.id,
    );
    const infoAdicional =
      await this.repository.findInfoAdicionalByComprobanteId(comprobante.id);

    return {
      id: comprobante.id,
      claveAcceso: comprobante.clave_acceso,
      tipoComprobante: comprobante.tipo_comprobante,
      tipoComprobanteDescripcion:
        TIPO_COMPROBANTE_DESCRIPCIONES[comprobante.tipo_comprobante] ||
        comprobante.tipo_comprobante,
      ambiente: comprobante.ambiente,
      fechaEmision: comprobante.fecha_emision,
      establecimiento: comprobante.establecimiento,
      puntoEmision: comprobante.punto_emision,
      secuencial: comprobante.secuencial,
      rucEmisor: comprobante.ruc_emisor,
      razonSocialEmisor: comprobante.razon_social_emisor,
      identificacionComprador: comprobante.identificacion_comprador,
      razonSocialComprador: comprobante.razon_social_comprador,
      subtotal: parseFloat(comprobante.subtotal) || 0,
      totalImpuestos: parseFloat(comprobante.total_impuestos) || 0,
      total: parseFloat(comprobante.total) || 0,
      estado: comprobante.estado,
      fechaAutorizacion: comprobante.fecha_autorizacion,
      numAutorizacion: comprobante.num_autorizacion,
      createdAt: comprobante.created_at,
      updatedAt: comprobante.updated_at,
      detalles: detalles.map((d) => ({
        id: d.id,
        codigoPrincipal: d.codigo_principal,
        descripcion: d.descripcion,
        cantidad: parseFloat(d.cantidad) || 0,
        precioUnitario: parseFloat(d.precio_unitario) || 0,
        descuento: parseFloat(d.descuento) || 0,
        subtotal: parseFloat(d.subtotal) || 0,
      })),
      infoAdicional,
      xmlDisponible: comprobante.xml_disponible,
    };
  }

  /**
   * Obtiene el XML autorizado de un comprobante
   */
  async obtenerXmlAutorizado(claveAcceso: string): Promise<string | null> {
    const comprobante =
      await this.repository.findComprobanteByClaveAcceso(claveAcceso);
    if (!comprobante || !comprobante.id) {
      return null;
    }
    const xmlPath = await this.repository.findXmlAutorizado(comprobante.id);
    if (!xmlPath) {
      return null;
    }
    // Read XML content from file
    return this.xmlStorage.readXml(xmlPath);
  }

  async obtenerPdfAutorizado(claveAcceso: string): Promise<Buffer | null> {
    const xml = await this.obtenerXmlAutorizado(claveAcceso);
    if (!xml) {
      return null;
    }
    try {
      const ruc = extractRucFromClaveAcceso(claveAcceso);
      const emisor = await this.repository.findEmisorByRuc(ruc);
      const logoBuffer = emisor?.logo_bin ? Buffer.from(emisor.logo_bin) : undefined;

      let processedXml = xml;
      if (!xml.includes('<autorizacion>')) {
        const comprobante = await this.repository.findComprobanteByClaveAcceso(claveAcceso);
        const numAut = comprobante?.numero_autorizacion || claveAcceso;
        
        let fechaAutStr = 'Consultar portal SRI';
        if (comprobante?.fecha_autorizacion) {
          try {
            const dateObj = new Date(comprobante.fecha_autorizacion);
            if (!isNaN(dateObj.getTime())) {
              fechaAutStr = formatearFechaEcuador(dateObj);
            } else {
              fechaAutStr = String(comprobante.fecha_autorizacion);
            }
          } catch (e) {
            fechaAutStr = String(comprobante.fecha_autorizacion);
          }
        }

        processedXml = `<?xml version="1.0" encoding="UTF-8"?>
<autorizacion>
  <estado>AUTORIZADO</estado>
  <numeroAutorizacion>${numAut}</numeroAutorizacion>
  <fechaAutorizacion>${fechaAutStr}</fechaAutorizacion>
  <comprobante><![CDATA[${xml}]]></comprobante>
</autorizacion>`;
      }

      return await RideGenerator.generateFromXml(processedXml, logoBuffer);
    } catch (error) {
      this.logger.error(`Error generando RIDE PDF: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * Anula un comprobante que NO ha sido autorizado por el SRI
   * Solo permite anular comprobantes con estado diferente a AUTORIZADO
   */
  async anularComprobante(
    claveAcceso: string,
  ): Promise<{ message: string; claveAcceso: string; estadoAnterior: string }> {
    const comprobante =
      await this.repository.findComprobanteByClaveAcceso(claveAcceso);

    if (!comprobante) {
      throw new BadRequestException(`Comprobante ${claveAcceso} no encontrado`);
    }

    const estadoActual = comprobante.estado;

    // No permitir anular comprobantes autorizados
    if (estadoActual === 'AUTORIZADO') {
      throw new BadRequestException(
        'No se puede anular un comprobante que ya fue AUTORIZADO por el SRI. ' +
          'Para anular comprobantes autorizados, debe emitir una Nota de Crédito.',
      );
    }

    // No permitir anular si ya está anulado
    if (estadoActual === 'ANULADO') {
      throw new BadRequestException('El comprobante ya está ANULADO');
    }

    // Antes de anular, confirmar en el SRI que no lo autorizó ni lo está
    // procesando: un PENDIENTE local puede estar ya autorizado allá.
    let authSri: SriAutorizacion | undefined;
    try {
      const respuesta =
        await this.sriSoapClient.autorizarComprobante(claveAcceso);
      const autorizaciones = respuesta?.autorizaciones?.autorizacion;
      authSri = Array.isArray(autorizaciones)
        ? autorizaciones[0]
        : autorizaciones;
    } catch (error) {
      // Sin respuesta del SRI solo se anula lo que el SRI ya rechazó
      if (!ESTADOS_ANULABLES_SIN_SRI.includes(estadoActual)) {
        throw new BadRequestException(
          `No se pudo consultar el comprobante en el SRI (${(error as Error).message}). ` +
            'No se anula sin confirmar que el SRI no lo autorizó; intente más tarde.',
        );
      }
    }

    if (authSri?.estado === 'AUTORIZADO') {
      await this.guardarAutorizacionDesdeSri(
        {
          id: comprobante.id as string,
          claveAcceso,
          fechaEmision: comprobante.fecha_emision,
          emisorId: comprobante.emisor_id,
          tipoComprobante: comprobante.tipo_comprobante,
          secuencial: comprobante.secuencial,
        },
        authSri,
      );
      throw new BadRequestException(
        'El SRI ya AUTORIZÓ este comprobante (se actualizó su estado local); no se puede anular. ' +
          'Para anularlo debe emitir una Nota de Crédito.',
      );
    }

    if (authSri && authSri.estado !== 'NO AUTORIZADO') {
      throw new BadRequestException(
        `El SRI todavía está procesando este comprobante (${authSri.estado || 'EN PROCESO'}); no se puede anular. ` +
          'Verifique su estado en unos minutos.',
      );
    }

    // Actualizar estado a ANULADO
    await this.repository.updateComprobante(comprobante.id as string, {
      estado: 'ANULADO',
      estado_sri: 'ANULADO',
    });

    this.logger.log(
      `Comprobante ${claveAcceso} anulado. Estado anterior: ${estadoActual}`,
    );

    return {
      message: 'Comprobante anulado exitosamente',
      claveAcceso,
      estadoAnterior: estadoActual,
    };
  }

  /**
   * Reintenta enviar un comprobante DEVUELTA al SRI
   * Lee el XML firmado guardado y lo reenvía
   */
  async reintentarComprobante(claveAcceso: string): Promise<{
    claveAcceso: string;
    estado: string;
    fechaAutorizacion?: string;
    mensaje: string;
    errores?: string[];
  }> {
    const comprobante =
      await this.repository.findComprobanteByClaveAcceso(claveAcceso);

    if (!comprobante) {
      throw new BadRequestException(`Comprobante ${claveAcceso} no encontrado`);
    }

    const estadoActual = comprobante.estado;

    // Solo permitir reintentar si está DEVUELTA o RECHAZADO
    const estadosReintentables = [
      'DEVUELTA',
      'RECHAZADO',
      'PENDIENTE',
      'EN_PROCESO',
      'EN PROCESO', // filas antiguas, guardadas con el texto del SRI
    ];
    if (!estadosReintentables.includes(estadoActual)) {
      throw new BadRequestException(
        `No se puede reintentar un comprobante con estado ${estadoActual}. ` +
          `Solo se pueden reintentar comprobantes con estado: ${estadosReintentables.join(', ')}`,
      );
    }

    // Obtener path del XML firmado desde la BD
    const xmlRecord = await this.repository.findXmlByComprobanteId(
      comprobante.id!,
    );

    if (!xmlRecord?.xml_firmado_path) {
      throw new BadRequestException(
        `No existe registro de XML firmado para el comprobante ${claveAcceso}. ` +
          `El comprobante no puede ser reenviado.`,
      );
    }

    // Normalizar path para cross-platform (Windows/Linux)
    const xmlFirmadoPath = xmlRecord.xml_firmado_path.replace(/\\/g, '/');
    const xmlFirmado = this.xmlStorage.readXml(xmlFirmadoPath);

    if (!xmlFirmado) {
      throw new BadRequestException(
        `No se encontró el archivo XML firmado en: ${xmlFirmadoPath}. ` +
          `El archivo puede haber sido eliminado.`,
      );
    }

    this.logger.log(`Reenviando comprobante ${claveAcceso} al SRI`);

    // Reenviar al SRI
    const resultado = await this.sriSoapClient.enviarYAutorizar(
      xmlFirmado,
      claveAcceso,
    );

    // Actualizar estado del comprobante
    const esAutorizado = resultado.success && resultado.estado === 'AUTORIZADO';
    const nuevoEstado = esAutorizado ? 'AUTORIZADO' : resultado.estado;

    await this.repository.updateComprobante(comprobante.id as string, {
      estado: nuevoEstado,
      estado_sri: resultado.estado,
      fecha_autorizacion: resultado.fechaAutorizacion,
      numero_autorizacion: resultado.numeroAutorizacion,
    });

    // Si fue autorizado, guardar XML autorizado
    if (esAutorizado && resultado.xmlAutorizado) {
      // Extraer datos para guardar el XML
      const rucEmisor = extractRucFromClaveAcceso(claveAcceso);
      const fecha = new Date(comprobante.fecha_emision);

      const autorizadoPath = this.xmlStorage.saveXml(
        rucEmisor,
        claveAcceso,
        fecha,
        'autorizado',
        resultado.xmlAutorizado,
      );
      await this.repository.saveXml({
        comprobante_id: comprobante.id as string,
        xml_autorizado_path: autorizadoPath,
      });
    }

    this.logger.log(
      `Comprobante ${claveAcceso} reenviado. Nuevo estado: ${nuevoEstado}`,
    );

    // Convert mensajes to string array
    const errores = resultado.mensajes.map(
      (m) =>
        `[${m.tipo}] ${m.identificador}: ${m.mensaje}${m.informacionAdicional ? ` - ${m.informacionAdicional}` : ''}`,
    );

    return {
      claveAcceso,
      estado: nuevoEstado,
      fechaAutorizacion: resultado.fechaAutorizacion,
      mensaje: esAutorizado
        ? 'Comprobante autorizado exitosamente'
        : `Comprobante ${nuevoEstado.toLowerCase()}`,
      errores: errores.length > 0 ? errores : undefined,
    };
  }

  /**
   * Guarda localmente una autorización que el SRI ya emitió: estado, número,
   * fecha y XML autorizado (lo necesita el RIDE). Avisa por webhook.
   */
  private async guardarAutorizacionDesdeSri(
    comp: {
      id: string;
      claveAcceso: string;
      fechaEmision: string | Date;
      emisorId: string;
      tipoComprobante: string;
      secuencial: string;
    },
    auth: {
      fechaAutorizacion?: string;
      numeroAutorizacion?: string;
      comprobante?: string;
    },
  ): Promise<void> {
    await this.repository.updateComprobante(comp.id, {
      estado: 'AUTORIZADO',
      estado_sri: 'AUTORIZADO',
      fecha_autorizacion: auth.fechaAutorizacion,
      numero_autorizacion: auth.numeroAutorizacion,
    });

    if (auth.comprobante) {
      const autorizadoPath = this.xmlStorage.saveXml(
        extractRucFromClaveAcceso(comp.claveAcceso),
        comp.claveAcceso,
        new Date(comp.fechaEmision),
        'autorizado',
        auth.comprobante,
      );
      await this.repository.saveXml({
        comprobante_id: comp.id,
        xml_autorizado_path: autorizadoPath,
      });
    }

    this.eventEmitter.emit('comprobante.autorizado', {
      emisorId: comp.emisorId,
      claveAcceso: comp.claveAcceso,
      tipoComprobante: comp.tipoComprobante,
      secuencial: comp.secuencial,
      fechaAutorizacion: auth.fechaAutorizacion,
      numeroAutorizacion: auth.numeroAutorizacion,
    });
  }

  /**
   * Verifica el estado de un comprobante directamente en el SRI
   * Si el SRI ya lo autorizó y aquí sigue pendiente, guarda la autorización.
   */
  async verificarEnSri(claveAcceso: string): Promise<{
    claveAcceso: string;
    existeEnSri: boolean;
    estado: string;
    fechaAutorizacion?: string;
    numeroAutorizacion?: string;
    mensajes?: string[];
    estadoLocal?: string;
    sincronizado: boolean;
  }> {
    if (claveAcceso.length !== 49) {
      throw new BadRequestException('La clave de acceso debe tener 49 dígitos');
    }

    // 1. Consultar estado en nuestra BD
    const comprobanteLocal =
      await this.repository.findComprobanteByClaveAcceso(claveAcceso);
    const estadoLocal = comprobanteLocal?.estado;

    // 2. Consultar directamente al SRI
    this.logger.log(`Consultando estado en SRI para: ${claveAcceso}`);
    const respuestaSri =
      await this.sriSoapClient.autorizarComprobante(claveAcceso);

    // 3. Analizar respuesta del SRI
    let existeEnSri = false;
    let estadoSri = 'NO EXISTE';
    let fechaAutorizacion: string | undefined;
    let numeroAutorizacion: string | undefined;
    let mensajes: string[] = [];
    let authSri: any;

    if (
      respuestaSri.autorizaciones &&
      respuestaSri.autorizaciones.autorizacion
    ) {
      existeEnSri = true;
      const auth = Array.isArray(respuestaSri.autorizaciones.autorizacion)
        ? respuestaSri.autorizaciones.autorizacion[0]
        : respuestaSri.autorizaciones.autorizacion;

      authSri = auth;
      estadoSri = auth.estado || 'DESCONOCIDO';
      fechaAutorizacion = auth.fechaAutorizacion;
      numeroAutorizacion = auth.numeroAutorizacion;

      // Extraer mensajes si los hay
      if (auth.mensajes?.mensaje) {
        const msgs = Array.isArray(auth.mensajes.mensaje)
          ? auth.mensajes.mensaje
          : [auth.mensajes.mensaje];
        mensajes = msgs.map(
          (m: any) =>
            `[${m.tipo || 'INFO'}] ${m.identificador || ''}: ${m.mensaje || ''}`,
        );
      }
    }

    // 4. Si el SRI ya lo autorizó y aquí sigue pendiente, guardar la
    // autorización. Sin esto el backend marcaba la venta como AUTORIZADA (con
    // esta consulta) mientras aquí seguía PENDIENTE y sin XML autorizado, y el
    // RIDE (PDF) respondía 404.
    let estadoLocalFinal = estadoLocal;
    if (
      comprobanteLocal?.id &&
      estadoSri === 'AUTORIZADO' &&
      estadoLocal !== 'AUTORIZADO' &&
      estadoLocal !== 'ANULADO'
    ) {
      try {
        await this.guardarAutorizacionDesdeSri(
          {
            id: comprobanteLocal.id,
            claveAcceso,
            fechaEmision: comprobanteLocal.fecha_emision,
            emisorId: comprobanteLocal.emisor_id,
            tipoComprobante: comprobanteLocal.tipo_comprobante,
            secuencial: comprobanteLocal.secuencial,
          },
          authSri,
        );
        estadoLocalFinal = 'AUTORIZADO';
        this.logger.log(
          `...${claveAcceso.slice(-8)}: ${estadoLocal} -> AUTORIZADO (verificado en SRI)`,
        );
      } catch (error) {
        this.logger.error(
          `...${claveAcceso.slice(-8)}: no se pudo guardar la autorización - ${(error as Error).message}`,
        );
      }
    }

    // 5. Determinar si está sincronizado
    const sincronizado = estadoLocalFinal === estadoSri;

    this.logger.log(
      `Estado SRI: ${estadoSri}, Estado Local: ${estadoLocal || 'No existe'}, Sincronizado: ${sincronizado}`,
    );

    return {
      claveAcceso,
      existeEnSri,
      estado: estadoSri,
      fechaAutorizacion,
      numeroAutorizacion,
      mensajes: mensajes.length > 0 ? mensajes : undefined,
      estadoLocal: estadoLocalFinal || undefined,
      sincronizado,
    };
  }

  /**
   * Comprobantes de un emisor con una referencia externa (p. ej. venta:123).
   *
   * Antes de responder concilia con el SRI igual que la emisión
   * (buscarComprobantePrevio): consulta la autorización de los que no están en
   * estado final y guarda la autorización si el SRI ya los autorizó. Así el
   * sistema cliente puede decidir, sin duplicar, si re-emite con otra
   * referencia. Si el SRI no responde, el comprobante se informa como vigente.
   *
   * @param opciones.incluirDerivadas también las referencias
   *   `<referencia>:<sufijo>` (p. ej. venta:123:reemision:20261207).
   * @param opciones.excluirClave clave que el cliente ya consultó en el SRI y
   *   abandona: no se concilia ni cuenta como vigente (sí se lista).
   */
  async buscarPorReferencia(
    emisorId: string,
    ruc: string,
    tipoComprobante: string,
    referenciaExterna: string,
    opciones: { incluirDerivadas?: boolean; excluirClave?: string } = {},
  ): Promise<ComprobantesPorReferenciaResponseDto> {
    const referencias = [referenciaExterna];
    if (opciones.incluirDerivadas) {
      referencias.push(
        ...(await this.repository.findReferenciasDerivadas(
          emisorId,
          tipoComprobante,
          referenciaExterna,
        )),
      );
    }

    const excluir = opciones.excluirClave;
    const deps = {
      repository: {
        findComprobantesByReferenciaExterna: async (
          e: string,
          t: string,
          r: string,
        ) =>
          (
            await this.repository.findComprobantesByReferenciaExterna(e, t, r)
          ).filter((f) => !excluir || f.clave_acceso !== excluir),
        updateComprobante: this.repository.updateComprobante.bind(
          this.repository,
        ),
        saveXml: this.repository.saveXml.bind(this.repository),
      },
      sriSoapClient: this.sriSoapClient,
      logger: this.logger,
      xmlStorage: this.xmlStorage,
    };

    // Vigente de cada referencia; si hubiera más de uno, manda el autorizado.
    const vigentes: RespuestaComprobantePrevio[] = [];
    for (const referencia of referencias) {
      const previa = await buscarComprobantePrevio(
        deps,
        emisorId,
        tipoComprobante,
        referencia,
        TEXTOS_CONSULTA_REFERENCIA,
      );
      if (previa) {
        vigentes.push(previa);
      }
    }
    const vigente =
      vigentes.find((v) => v.estado === 'AUTORIZADO') ?? vigentes[0] ?? null;

    // Releer después de conciliar: buscarComprobantePrevio pudo cambiar estados.
    const filas: ComprobanteRecord[] = [];
    for (const referencia of referencias) {
      filas.push(
        ...(await this.repository.findComprobantesByReferenciaExterna(
          emisorId,
          tipoComprobante,
          referencia,
        )),
      );
    }
    const creadoEn = (f: ComprobanteRecord) =>
      (f as { created_at?: Date | string }).created_at;
    filas.sort(
      (a, b) =>
        new Date(creadoEn(b) ?? 0).getTime() -
        new Date(creadoEn(a) ?? 0).getTime(),
    );

    const enCola = await this.emisionEnCola(
      ruc,
      tipoComprobante,
      referenciaExterna,
      !!opciones.incluirDerivadas,
    );

    return {
      referenciaExterna,
      tipo: tipoComprobante,
      vigente: vigente
        ? {
            claveAcceso: vigente.claveAcceso,
            estado: vigente.estado === 'AUTORIZADO' ? 'AUTORIZADO' : 'PENDIENTE',
            fechaAutorizacion: vigente.fechaAutorizacion
              ? String(vigente.fechaAutorizacion)
              : null,
            numeroAutorizacion: vigente.numeroAutorizacion ?? null,
          }
        : null,
      enCola,
      comprobantes: filas
        .filter((f) => !!f.clave_acceso)
        .map((f) => ({
          claveAcceso: f.clave_acceso,
          referenciaExterna: f.id_referencia_externa ?? referenciaExterna,
          estado: f.estado,
          fechaAutorizacion: fechaIso(f.fecha_autorizacion),
          numeroAutorizacion: f.numero_autorizacion ?? null,
          secuencial: f.secuencial,
          createdAt: fechaIso(creadoEn(f)),
        })),
    };
  }

  /**
   * true si en la cola de emisión asíncrona hay un trabajo (en espera, activo
   * o por reintentar) con este emisor, tipo y referencia: todavía no tiene
   * clave de acceso pero puede crear el comprobante en cualquier momento.
   */
  private async emisionEnCola(
    ruc: string,
    tipoComprobante: string,
    referenciaExterna: string,
    incluirDerivadas: boolean,
  ): Promise<boolean> {
    const isAsync =
      this.configService.get<string>('SRI_EMISION_ASYNC') !== 'false';
    if (!isAsync) {
      return false;
    }
    const tipoCola = TIPO_COLA_POR_CODIGO[tipoComprobante];
    const jobs = await this.emisionQueue.getJobs([
      'waiting',
      'active',
      'delayed',
      'prioritized',
      'waiting-children',
    ]);
    return jobs.some(
      (job) =>
        job?.data?.tipo === tipoCola &&
        job.data.dto?.emisor?.ruc === ruc &&
        (job.data.dto?.referenciaExterna === referenciaExterna ||
          (incluirDerivadas &&
            typeof job.data.dto?.referenciaExterna === 'string' &&
            job.data.dto.referenciaExterna.startsWith(`${referenciaExterna}:`))),
    );
  }

  /**
   * Sincroniza comprobantes pendientes con el SRI
   * Flujo inteligente:
   * 1. Consulta SRI primero (evita duplicados)
   * 2. Si AUTORIZADO en SRI → actualiza BD local
   * 3. Si NO EXISTE en SRI y reintentar=true → reenvía XML firmado
   */
  async sincronizarConSri(options: {
    estados?: string[];
    reintentar?: boolean;
    limite?: number;
    rucEmisor?: string;
  }): Promise<{
    procesados: number;
    actualizados: number;
    reintentados: number;
    errores: number;
    detalle: Array<{
      claveAcceso: string;
      estadoAnterior: string;
      estadoSri: string;
      accion: string;
    }>;
  }> {
    const estados = [
      ...(options.estados || ['PENDIENTE', 'EN_PROCESO', 'DEVUELTA']),
    ];
    // Filas antiguas guardaron "EN PROCESO" (texto del SRI) en vez de EN_PROCESO
    if (estados.includes('EN_PROCESO') && !estados.includes('EN PROCESO')) {
      estados.push('EN PROCESO');
    }
    const reintentar = options.reintentar || false;
    const limiteGlobal = Math.min(
      options.limite || 200,
      this.configService.get<number>('SRI_SYNC_MAX_LIMIT', 500),
    );
    const BATCH_SIZE = 50;

    this.logger.log(
      `Sincronizando comprobantes con estados: ${estados.join(', ')}, reintentar: ${reintentar}, limite: ${limiteGlobal}`,
    );

    const detalle: Array<{
      claveAcceso: string;
      estadoAnterior: string;
      estadoSri: string;
      accion: string;
    }> = [];
    let actualizados = 0;
    let reintentados = 0;
    let errores = 0;
    let totalProcesados = 0;
    let cursor: { createdAt: string; id: string } | null = null;
    let hasMore = true;

    while (hasMore && totalProcesados < limiteGlobal) {
      const batchLimit = Math.min(BATCH_SIZE, limiteGlobal - totalProcesados);

      // Obtener lote de comprobantes pendientes, por cursor (no OFFSET): al
      // actualizar una fila sale del filtro de estados y el OFFSET se
      // saltaba las siguientes.
      // Limitar al emisor solicitado: sin este filtro un tenant sincronizaba
      // (y veía las claves de acceso de) los comprobantes de todos los demás.
      const filas = await this.repository.findComprobantesParaSincronizar({
        estados,
        limit: batchLimit,
        despuesDe: cursor,
        ...(options.rucEmisor ? { rucEmisor: options.rucEmisor } : {}),
      });

      const comprobantes = filas.map((c) => ({
        id: c.id,
        emisorId: c.emisor_id,
        claveAcceso: c.clave_acceso,
        tipoComprobante: c.tipo_comprobante,
        fechaEmision: c.fecha_emision,
        secuencial: c.secuencial,
        estado: c.estado,
      }));

      if (comprobantes.length === 0) {
        break;
      }

      if (comprobantes.length < batchLimit) {
        hasMore = false;
      }
      const ultima = filas[filas.length - 1];
      cursor = { createdAt: ultima.cursor_created_at, id: ultima.id };

      // Rate limiting configurable para evitar baneos de IP del SRI
      const delayMs = this.configService.get<number>(
        'SRI_REQUEST_DELAY_MS',
        150,
      );
      let syncProcessed = 0;

      for (const comp of comprobantes) {
        try {
          const estadoAnterior = comp.estado;

          this.logger.log(
            `Consultando SRI para: ...${comp.claveAcceso.slice(-8)}`,
          );
          const respuestaSri = await this.sriSoapClient.autorizarComprobante(
            comp.claveAcceso,
          );

          let estadoSri = 'NO EXISTE';
          let accion = 'SIN_CAMBIOS';

          if (
            respuestaSri.autorizaciones &&
            respuestaSri.autorizaciones.autorizacion
          ) {
            const auth = Array.isArray(respuestaSri.autorizaciones.autorizacion)
              ? respuestaSri.autorizaciones.autorizacion[0]
              : respuestaSri.autorizaciones.autorizacion;

            estadoSri = auth.estado || 'DESCONOCIDO';

            if (auth.estado === 'AUTORIZADO') {
              await this.guardarAutorizacionDesdeSri(
                {
                  id: comp.id,
                  claveAcceso: comp.claveAcceso,
                  fechaEmision: comp.fechaEmision,
                  emisorId: comp.emisorId,
                  tipoComprobante: comp.tipoComprobante,
                  secuencial: comp.secuencial,
                },
                auth,
              );

              accion = 'ACTUALIZADO';
              actualizados++;
              this.logger.log(
                `...${comp.claveAcceso.slice(-8)}: Actualizado a AUTORIZADO desde SRI`,
              );
            } else if (
              (auth.estado as string) === 'RECHAZADO' ||
              (auth.estado as string) === 'DEVUELTA' ||
              (auth.estado as string) === 'NO AUTORIZADO'
            ) {
              await this.repository.updateComprobante(comp.id, {
                estado: auth.estado,
                estado_sri: auth.estado,
              });

              accion = 'ACTUALIZADO';
              actualizados++;
              this.logger.log(
                `...${comp.claveAcceso.slice(-8)}: Actualizado a ${auth.estado} desde SRI`,
              );

              this.eventEmitter.emit('comprobante.rechazado', {
                emisorId: comp.emisorId,
                claveAcceso: comp.claveAcceso,
                tipoComprobante: comp.tipoComprobante,
                estado: auth.estado as string,
                mensajes: auth.mensajes?.mensaje || [],
              });
            }
          } else {
            if (reintentar) {
              try {
                await this.reintentarComprobante(comp.claveAcceso);
                accion = 'REINTENTADO';
                reintentados++;
                this.logger.log(
                  `...${comp.claveAcceso.slice(-8)}: Reenviado al SRI`,
                );
              } catch (retryError) {
                accion = 'ERROR_REINTENTO';
                errores++;
                this.logger.error(
                  `...${comp.claveAcceso.slice(-8)}: Error al reintentar - ${(retryError as Error).message}`,
                );
              }
            } else {
              accion = 'PENDIENTE_REINTENTO';
            }
          }

          detalle.push({
            claveAcceso: comp.claveAcceso,
            estadoAnterior,
            estadoSri,
            accion,
          });
        } catch (error) {
          errores++;
          detalle.push({
            claveAcceso: comp.claveAcceso,
            estadoAnterior: comp.estado,
            estadoSri: 'ERROR',
            accion: `ERROR: ${(error as Error).message}`,
          });
          this.logger.error(
            `Error procesando ...${comp.claveAcceso.slice(-8)}: ${(error as Error).message}`,
          );
        } finally {
          // Delay entre llamadas para no saturar el SRI
          syncProcessed++;
          if (syncProcessed % 50 === 0) {
            this.logger.log(
              `Sincronización progreso: ${totalProcesados + syncProcessed}/${limiteGlobal}`,
            );
          }
          if (syncProcessed < comprobantes.length) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
        }
      }

      totalProcesados += comprobantes.length;
    }

    this.logger.log(
      `Sincronización completada: ${totalProcesados} procesados, ${actualizados} actualizados, ${reintentados} reintentados, ${errores} errores`,
    );

    return {
      procesados: totalProcesados,
      actualizados,
      reintentados,
      errores,
      detalle,
    };
  }
}

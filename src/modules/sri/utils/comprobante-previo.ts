import { Logger } from '@nestjs/common';
import type { SriRepositoryService } from '../services/sri-repository.service';
import type { SriSoapClient } from '../services/sri-soap.client';
import type { XmlStorageService } from '../services/xml-storage.service';
import { extractRucFromClaveAcceso } from './clave-acceso.utils';

/**
 * Respuesta que se devuelve cuando ya existe un comprobante previo para la
 * misma referencia externa (misma forma que FacturaResponseDto y
 * NotaCreditoResponseDto).
 */
export interface RespuestaComprobantePrevio {
  success: boolean;
  claveAcceso: string;
  estado: string;
  fechaAutorizacion?: string;
  numeroAutorizacion?: string;
  mensajes: {
    identificador: string;
    mensaje: string;
    tipo: string;
  }[];
}

/**
 * Textos propios de cada tipo de comprobante para los mensajes de respuesta.
 */
export interface TextosComprobantePrevio {
  /** Prefijo de los identificadores de mensaje, p. ej. FACTURA_EXISTENTE */
  identificador: string;
  /** Nombre para los logs, p. ej. "Factura" */
  etiqueta: string;
  /** Mensaje cuando el comprobante previo ya está autorizado */
  mensajeAutorizado: string;
  /** Mensaje cuando el comprobante previo todavía puede autorizarse */
  mensajePendiente: (estadoLocal: string) => string;
}

export interface DependenciasComprobantePrevio {
  repository: Pick<
    SriRepositoryService,
    'findComprobantesByReferenciaExterna' | 'updateComprobante' | 'saveXml'
  >;
  sriSoapClient: Pick<SriSoapClient, 'autorizarComprobante'>;
  logger: Logger;
  /** Si se da, también se guarda el XML autorizado (lo necesita el RIDE) */
  xmlStorage?: Pick<XmlStorageService, 'saveXml'>;
}

/**
 * Estados locales con los que el comprobante quedó descartado: el SRI lo
 * rechazó o se anuló después de confirmar que el SRI no lo tenía.
 */
export const ESTADOS_RECHAZADOS = [
  'DEVUELTA',
  'RECHAZADO',
  'NO AUTORIZADO',
  'ERROR',
  'ANULADO',
];

/**
 * true si el comprobante local todavía cuenta: está autorizado o puede
 * autorizarse (PENDIENTE, EN_PROCESO, ...).
 */
export function comprobanteVigente(estado: string | null | undefined): boolean {
  return !ESTADOS_RECHAZADOS.includes(estado ?? 'PENDIENTE');
}

/**
 * Busca un comprobante anterior del emisor, del mismo tipo y con la misma
 * referencia externa, que esté autorizado o que todavía pueda autorizarse.
 * Devuelve su respuesta, o null si no hay ninguno y se puede emitir uno nuevo
 * sin riesgo de duplicar.
 */
export async function buscarComprobantePrevio(
  deps: DependenciasComprobantePrevio,
  emisorId: string,
  tipoComprobante: string,
  referenciaExterna: string,
  textos: TextosComprobantePrevio,
): Promise<RespuestaComprobantePrevio | null> {
  const { repository, sriSoapClient, logger } = deps;
  const previas = await repository.findComprobantesByReferenciaExterna(
    emisorId,
    tipoComprobante,
    referenciaExterna,
  );

  for (const previa of previas) {
    const claveAcceso = previa.clave_acceso;
    if (!claveAcceso) {
      continue;
    }

    if (previa.estado === 'AUTORIZADO') {
      logger.warn(
        `${textos.etiqueta} para referencia ${referenciaExterna} ya autorizada (${claveAcceso}); no se emite otra`,
      );
      return respuestaAutorizada(
        claveAcceso,
        previa.fecha_autorizacion,
        previa.numero_autorizacion || claveAcceso,
        textos,
      );
    }

    let estadoSri: string | null = null;
    let fechaAutorizacion: string | undefined;
    let numeroAutorizacion: string | undefined;
    let xmlAutorizado: string | undefined;
    try {
      const respuesta = await sriSoapClient.autorizarComprobante(claveAcceso);
      const autorizaciones = respuesta?.autorizaciones?.autorizacion;
      const auth = Array.isArray(autorizaciones)
        ? autorizaciones[0]
        : autorizaciones;
      if (auth) {
        estadoSri = auth.estado || 'DESCONOCIDO';
        fechaAutorizacion = auth.fechaAutorizacion;
        numeroAutorizacion = auth.numeroAutorizacion;
        xmlAutorizado = auth.comprobante;
      }
    } catch (error) {
      // Sin respuesta del SRI no se puede descartar que la anterior se
      // autorice: no emitir otra.
      logger.warn(
        `No se pudo consultar ${claveAcceso} en el SRI: ${(error as Error).message}`,
      );
      return respuestaComprobantePendiente(claveAcceso, previa.estado, textos);
    }

    if (estadoSri === 'AUTORIZADO') {
      await repository.updateComprobante(previa.id as string, {
        estado: 'AUTORIZADO',
        estado_sri: 'AUTORIZADO',
        fecha_autorizacion: fechaAutorizacion,
        numero_autorizacion: numeroAutorizacion || claveAcceso,
      });
      if (deps.xmlStorage && xmlAutorizado) {
        try {
          const path = deps.xmlStorage.saveXml(
            extractRucFromClaveAcceso(claveAcceso),
            claveAcceso,
            new Date(previa.fecha_emision),
            'autorizado',
            xmlAutorizado,
          );
          await repository.saveXml({
            comprobante_id: previa.id as string,
            xml_autorizado_path: path,
          });
        } catch (error) {
          logger.warn(
            `No se pudo guardar el XML autorizado de ${claveAcceso}: ${(error as Error).message}`,
          );
        }
      }
      logger.warn(
        `${textos.etiqueta} previa ${claveAcceso} estaba AUTORIZADA en el SRI; no se emite otra`,
      );
      return respuestaAutorizada(
        claveAcceso,
        fechaAutorizacion,
        numeroAutorizacion || claveAcceso,
        textos,
      );
    }

    if (estadoSri && estadoSri !== 'NO AUTORIZADO') {
      // EN PROCESO u otro estado no definitivo
      return respuestaComprobantePendiente(claveAcceso, 'EN_PROCESO', textos);
    }

    if (estadoSri === null) {
      // El SRI no lo tiene registrado. Si la recepción no lo rechazó, puede
      // seguir en camino: se reenvía ese mismo (mismo secuencial y clave).
      if (comprobanteVigente(previa.estado)) {
        return respuestaComprobantePendiente(
          claveAcceso,
          previa.estado,
          textos,
        );
      }
    }

    if (estadoSri === 'NO AUTORIZADO' && comprobanteVigente(previa.estado)) {
      // El SRI lo rechazó pero aquí seguía vivo: se registra el rechazo para
      // que la emisión (que revisa los estados locales dentro del bloqueo)
      // no lo siga contando.
      await repository.updateComprobante(previa.id as string, {
        estado: 'NO AUTORIZADO',
        estado_sri: 'NO AUTORIZADO',
      });
    }
    // NO AUTORIZADO o devuelto y no registrado en el SRI: ese no cuenta,
    // revisar el siguiente.
  }

  return null;
}

function respuestaAutorizada(
  claveAcceso: string,
  fechaAutorizacion: string | undefined,
  numeroAutorizacion: string,
  textos: TextosComprobantePrevio,
): RespuestaComprobantePrevio {
  return {
    success: true,
    claveAcceso,
    estado: 'AUTORIZADO',
    fechaAutorizacion,
    numeroAutorizacion,
    mensajes: [
      {
        identificador: textos.identificador,
        mensaje: textos.mensajeAutorizado,
        tipo: 'INFORMATIVO',
      },
    ],
  };
}

export function respuestaComprobantePendiente(
  claveAcceso: string,
  estadoLocal: string,
  textos: TextosComprobantePrevio,
): RespuestaComprobantePrevio {
  return {
    success: false,
    claveAcceso,
    estado: 'PENDIENTE',
    mensajes: [
      {
        identificador: `${textos.identificador}_PENDIENTE`,
        mensaje: textos.mensajePendiente(estadoLocal),
        tipo: 'ADVERTENCIA',
      },
    ],
  };
}

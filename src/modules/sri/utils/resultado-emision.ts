import { Logger } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { SriRepositoryService } from '../services/sri-repository.service';
import type { XmlStorageService } from '../services/xml-storage.service';
import type { SriOperationResult } from '../interfaces';

export interface DependenciasResultadoEmision {
  repository: Pick<SriRepositoryService, 'updateComprobante' | 'saveXml'>;
  xmlStorage: Pick<XmlStorageService, 'saveXml'>;
  eventEmitter: Pick<EventEmitter2, 'emit'>;
  logger: Logger;
}

export interface ComprobanteEmitido {
  id: string;
  claveAcceso: string;
  rucEmisor: string;
  fechaEmision: Date;
  tipoComprobante: string;
}

/**
 * Guarda en el comprobante (ya insertado como PENDIENTE antes de enviarlo) lo
 * que respondió el SRI: estado, autorización y XML autorizado.
 *
 * Si falla, NO lanza: el comprobante ya existe con su clave de acceso, así que
 * el siguiente intento del cliente (FASE 0), /sri/verificar o la
 * sincronización consultan el SRI con esa clave y recuperan la autorización
 * sin emitir otro comprobante.
 */
export async function registrarResultadoSri(
  deps: DependenciasResultadoEmision,
  comp: ComprobanteEmitido,
  resultado: SriOperationResult,
): Promise<void> {
  const { repository, xmlStorage, eventEmitter, logger } = deps;
  try {
    await repository.updateComprobante(comp.id, {
      estado: resultado.success ? 'AUTORIZADO' : resultado.estado,
      estado_sri: resultado.estado,
      fecha_autorizacion: resultado.fechaAutorizacion,
      numero_autorizacion: resultado.numeroAutorizacion || comp.claveAcceso,
    });

    if (resultado.xmlAutorizado) {
      const autorizadoPath = xmlStorage.saveXml(
        comp.rucEmisor,
        comp.claveAcceso,
        comp.fechaEmision,
        'autorizado',
        resultado.xmlAutorizado,
      );
      await repository.saveXml({
        comprobante_id: comp.id,
        xml_autorizado_path: autorizadoPath,
      });
    }
  } catch (error) {
    logger.error(
      `CRÍTICO: comprobante ${comp.claveAcceso} respondido por el SRI (${resultado.estado}) ` +
        `pero no se pudo guardar el resultado: ${(error as Error).message}. ` +
        'Queda PENDIENTE con su clave; se recupera al consultar el SRI.',
    );
    eventEmitter.emit('comprobante.persistencia_fallida', {
      claveAcceso: comp.claveAcceso,
      emisorRuc: comp.rucEmisor,
      tipoComprobante: comp.tipoComprobante,
      error: (error as Error).message,
      timestamp: new Date(),
    });
  }
}

/**
 * Ayudas del RIDE para la guía de remisión (tipo 06). Trabajan sobre el
 * objeto que devuelve xml2js con explicitArray: false.
 *
 * La guía no tiene comprador, valores ni formas de pago: el RIDE muestra el
 * transportista, la placa, el punto de partida, las fechas del transporte y,
 * por cada destinatario, el motivo, el destino (y su establecimiento), la
 * ruta, el documento sustento si lo hay y los bienes trasladados.
 */
import { CampoAdicionalXml, documentoModificado } from './ride-nota-credito';

export interface InfoGuiaRemisionXml {
  dirEstablecimiento?: string;
  dirPartida?: string;
  razonSocialTransportista?: string;
  tipoIdentificacionTransportista?: string;
  rucTransportista?: string;
  obligadoContabilidad?: string;
  contribuyenteEspecial?: string;
  fechaIniTransporte?: string;
  fechaFinTransporte?: string;
  placa?: string;
}

export interface DetalleGuiaXml {
  codigoInterno?: string;
  codigoAdicional?: string;
  descripcion?: string;
  cantidad?: string;
}

export interface DestinatarioGuiaXml {
  identificacionDestinatario?: string;
  razonSocialDestinatario?: string;
  dirDestinatario?: string;
  motivoTraslado?: string;
  docAduaneroUnico?: string;
  codEstabDestino?: string;
  ruta?: string;
  codDocSustento?: string;
  numDocSustento?: string;
  numAutDocSustento?: string;
  fechaEmisionDocSustento?: string;
  detalles?: { detalle?: DetalleGuiaXml | DetalleGuiaXml[] };
}

export interface GuiaRemisionXml {
  infoTributaria?: Record<string, unknown>;
  infoGuiaRemision?: InfoGuiaRemisionXml & Record<string, unknown>;
  destinatarios?: {
    destinatario?: DestinatarioGuiaXml | DestinatarioGuiaXml[];
  };
  infoAdicional?: {
    campoAdicional?: CampoAdicionalXml | CampoAdicionalXml[];
  };
}

/** Destinatario listo para dibujar */
export interface DestinoGuia {
  identificacion: string;
  razonSocial: string;
  direccion: string;
  motivo: string;
  codEstabDestino: string;
  ruta: string;
  docAduanero: string;
  /** "FACTURA 001-001-000000123" o '' si el traslado no tiene sustento */
  documentoSustento: string;
  fechaSustento: string;
  autorizacionSustento: string;
  detalles: {
    codigo: string;
    codigoAdicional: string;
    descripcion: string;
    cantidad: string;
  }[];
}

function lista<T>(v: T | T[] | undefined): T[] {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

function texto(v: unknown): string {
  return v === undefined || v === null ? '' : String(v as string);
}

/** Cantidad sin ceros de relleno: 10.000000 → 10; 2.500000 → 2.5 */
export function cantidadGuia(v: unknown): string {
  const n = parseFloat(texto(v));
  if (isNaN(n)) return '0';
  return String(parseFloat(n.toFixed(6)));
}

export function leerGuiaRemision(gr: GuiaRemisionXml): {
  info: InfoGuiaRemisionXml & Record<string, unknown>;
  it: Record<string, unknown>;
  destinos: DestinoGuia[];
  adicional: CampoAdicionalXml[];
} {
  return {
    info: gr.infoGuiaRemision ?? {},
    it: gr.infoTributaria ?? {},
    destinos: lista(gr.destinatarios?.destinatario).map((d) => ({
      identificacion: texto(d.identificacionDestinatario),
      razonSocial: texto(d.razonSocialDestinatario),
      direccion: texto(d.dirDestinatario),
      motivo: texto(d.motivoTraslado),
      codEstabDestino: texto(d.codEstabDestino),
      ruta: texto(d.ruta),
      docAduanero: texto(d.docAduaneroUnico),
      documentoSustento: d.codDocSustento
        ? documentoModificado(d.codDocSustento, d.numDocSustento)
        : '',
      fechaSustento: texto(d.fechaEmisionDocSustento),
      autorizacionSustento: texto(d.numAutDocSustento),
      detalles: lista(d.detalles?.detalle).map((det) => ({
        codigo: texto(det.codigoInterno),
        codigoAdicional: texto(det.codigoAdicional),
        descripcion: texto(det.descripcion),
        cantidad: cantidadGuia(det.cantidad),
      })),
    })),
    adicional: lista(gr.infoAdicional?.campoAdicional),
  };
}

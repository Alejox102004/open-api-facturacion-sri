/**
 * Ayudas del RIDE para el comprobante de retención (tipo 07, versión 2.0.0).
 * Trabajan sobre el objeto que devuelve xml2js con explicitArray: false.
 */
import { CampoAdicionalXml } from './ride-nota-credito';

interface RetencionXml {
  codigo?: string;
  codigoRetencion?: string;
  baseImponible?: string;
  porcentajeRetener?: string;
  valorRetenido?: string;
}

interface DocSustentoXml {
  codDocSustento?: string;
  numDocSustento?: string;
  fechaEmisionDocSustento?: string;
  retenciones?: { retencion?: RetencionXml | RetencionXml[] };
}

export interface ComprobanteRetencionXml {
  infoTributaria?: Record<string, unknown>;
  infoCompRetencion?: Record<string, unknown>;
  docsSustento?: { docSustento?: DocSustentoXml | DocSustentoXml[] };
  infoAdicional?: {
    campoAdicional?: CampoAdicionalXml | CampoAdicionalXml[];
  };
}

/** Fila de la tabla del RIDE, ya con textos listos para imprimir */
export interface FilaRetencion {
  comprobante: string;
  numero: string;
  fecha: string;
  periodo: string;
  base: string;
  impuesto: string;
  codigo: string;
  porcentaje: string;
  valor: string;
}

export interface DatosRetencion {
  sujeto: string;
  identificacion: string;
  fechaEmision: string;
  filas: FilaRetencion[];
  total: string;
}

const DOCUMENTO: Record<string, string> = {
  '01': 'FACTURA',
  '02': 'NOTA DE VENTA',
  '03': 'LIQ. DE COMPRA',
  '05': 'NOTA DE DÉBITO',
};

const IMPUESTO: Record<string, string> = {
  '1': 'RENTA',
  '2': 'IVA',
  '6': 'ISD',
};

function lista<T>(v: T | T[] | undefined): T[] {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

function texto(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** 001002000000003 → 001-002-000000003 */
function numeroDocumento(v: string | undefined): string {
  const n = v ?? '';
  return /^\d{15}$/.test(n)
    ? `${n.slice(0, 3)}-${n.slice(3, 6)}-${n.slice(6)}`
    : n;
}

export function leerRetencion(ret: ComprobanteRetencionXml): {
  info: Record<string, unknown>;
  it: Record<string, unknown>;
  adicional: CampoAdicionalXml[];
  datos: DatosRetencion;
} {
  const info = ret.infoCompRetencion ?? {};
  const periodo = texto(info.periodoFiscal);
  let total = 0;

  const filas = lista(ret.docsSustento?.docSustento).flatMap((doc) =>
    lista(doc.retenciones?.retencion).map((r) => {
      const valor = parseFloat(r.valorRetenido ?? '0') || 0;
      total += valor;
      const cod = doc.codDocSustento ?? '';
      return {
        comprobante: DOCUMENTO[cod] ?? `DOCUMENTO ${cod}`,
        numero: numeroDocumento(doc.numDocSustento),
        fecha: doc.fechaEmisionDocSustento ?? '',
        periodo,
        base: (parseFloat(r.baseImponible ?? '0') || 0).toFixed(2),
        impuesto: IMPUESTO[r.codigo ?? ''] ?? r.codigo ?? '',
        codigo: r.codigoRetencion ?? '',
        porcentaje: `${parseFloat(r.porcentajeRetener ?? '0') || 0}%`,
        valor: valor.toFixed(2),
      };
    }),
  );

  return {
    info,
    it: ret.infoTributaria ?? {},
    adicional: lista(ret.infoAdicional?.campoAdicional),
    datos: {
      sujeto: texto(info.razonSocialSujetoRetenido),
      identificacion: texto(info.identificacionSujetoRetenido),
      fechaEmision: texto(info.fechaEmision),
      filas,
      total: total.toFixed(2),
    },
  };
}

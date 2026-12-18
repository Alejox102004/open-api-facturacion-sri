# Comprobante de Retención

Comprobante electrónico tipo `07`, versión 2.0.0 (Anexo 10 de la ficha técnica
offline 2.34). Incluye la información del módulo de compras del ATS.

## Endpoint

```
POST /sri/emitir/retencion
```

## Ejemplo

```json
{
  "fechaEmision": "12/12/2026",
  "periodoFiscal": "12/2026",
  "referenciaExterna": "retencion:7",
  "emisor": { "...": "ver factura" },
  "sujetoRetenido": {
    "tipoIdentificacion": "04",
    "identificacion": "1790011111001",
    "razonSocial": "PROVEEDOR S.A.",
    "parteRel": "NO"
  },
  "impuestos": [
    {
      "codigo": "1",
      "codigoRetencion": "312",
      "baseImponible": 100.0,
      "porcentajeRetener": 2,
      "valorRetenido": 2.0,
      "codSustento": "06",
      "codDocSustento": "01",
      "numDocSustento": "001-002-000000123",
      "fechaEmisionDocSustento": "10/12/2026",
      "fechaRegistroContable": "11/12/2026",
      "numAutDocSustento": "(10, 37 o 49 dígitos)",
      "totalSinImpuestos": 100.0,
      "importeTotal": 115.0,
      "formaPago": "20",
      "impuestosDocSustento": [
        {
          "codImpuestoDocSustento": "2",
          "codigoPorcentaje": "4",
          "baseImponible": 100.0,
          "tarifa": 15,
          "valorImpuesto": 15.0
        }
      ]
    }
  ]
}
```

## Reglas

- `codigo` dice el impuesto: `1` renta, `2` IVA, `6` ISD. El código de retención
  se busca en el catálogo de ese impuesto y el porcentaje tiene que coincidir.
- Códigos de IVA (tabla 20): `9` 10%, `10` 20%, `1` 30%, `11` 50%, `2` 70%,
  `3` 100%, `7` retención en cero, `8` no procede.
- Códigos de renta: `GET /catalogos/retenciones`. Vigentes desde el 1 de marzo
  de 2026 (Res. NAC-DGERCGC26-00000009).
- `codSustento` (tabla 5 del ATS) es obligatorio y no es lo mismo que
  `codDocSustento` (tipo de documento).
- `valorRetenido` tiene que ser base × porcentaje (±1 centavo).
- `referenciaExterna`: si ya hay una retención vigente con la misma referencia se
  devuelve esa, no se emite otra. Se guarda `PENDIENTE` antes de enviarla al SRI.

## Actualizar el catálogo en una base existente

```
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/2026-12-15-catalogo-retenciones.sql
```

Después hay que reiniciar el microservicio: el catálogo se guarda en memoria.

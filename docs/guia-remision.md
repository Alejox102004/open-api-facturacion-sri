# Guía de Remisión

Comprobante electrónico tipo `06` utilizado para documentar el traslado de mercancías.

---

## Endpoint

```
POST /sri/emitir/guia-remision
```

---

## Estructura del JSON

```json
{
  "fechaIniTransporte": "30/01/2026",
  "fechaFinTransporte": "31/01/2026",
  "emisor": { ... },
  "dirPartida": "Guayaquil, Av. Principal 123",
  "razonSocialTransportista": "TRANSPORTES ECUADOR S.A.",
  "tipoIdentificacionTransportista": "04",
  "rucTransportista": "0957771397001",
  "placa": "ABC-1234",
  "destinatarios": [
    {
      "tipoIdentificacionDestinatario": "05",
      "identificacionDestinatario": "0926789017",
      "razonSocialDestinatario": "PEDRO GONZALEZ",
      "dirDestinatario": "Quito, Ecuador",
      "emailDestinatario": "pedro@email.com",
      "motivoTraslado": "Venta de mercadería",
      "codDocSustento": "01",
      "numDocSustento": "001-001-000000008",
      "fechaEmisionDocSustento": "28/01/2026",
      "detalles": [
        {
          "codigoInterno": "PROD100",
          "descripcion": "Producto de prueba",
          "cantidad": 10
        }
      ]
    }
  ]
}
```

---

## Campos del Emisor

| Campo                  | Tipo   | Obligatorio | Descripción                        |
| ---------------------- | ------ | ----------- | ---------------------------------- |
| `ruc`                  | string | ✅          | RUC del emisor (13 dígitos)        |
| `razonSocial`          | string | ✅          | Razón social                       |
| `nombreComercial`      | string | ❌          | Nombre comercial                   |
| `dirMatriz`            | string | ✅          | Dirección matriz                   |
| `dirEstablecimiento`   | string | ✅          | Dirección establecimiento          |
| `establecimiento`      | string | ✅          | Código establecimiento (3 dígitos) |
| `puntoEmision`         | string | ✅          | Punto de emisión (3 dígitos)       |
| `obligadoContabilidad` | enum   | ✅          | `SI` o `NO`                        |

---

## Campos del Transportista

| Campo                             | Tipo   | Obligatorio | Descripción               |
| --------------------------------- | ------ | ----------- | ------------------------- |
| `dirPartida`                      | string | ✅          | Dirección de partida      |
| `fechaIniTransporte`              | string | ✅          | Fecha inicio (dd/mm/yyyy) |
| `fechaFinTransporte`              | string | ✅          | Fecha fin (dd/mm/yyyy)    |
| `razonSocialTransportista`        | string | ✅          | Nombre del transportista  |
| `tipoIdentificacionTransportista` | string | ✅          | Código tipo ID            |
| `rucTransportista`                | string | ✅          | RUC/Cédula transportista  |
| `placa`                           | string | ✅          | Placa del vehículo        |

---

## Campos del Destinatario

| Campo                            | Tipo   | Obligatorio | Descripción             |
| -------------------------------- | ------ | ----------- | ----------------------- |
| `tipoIdentificacionDestinatario` | string | ❌          | Solo para validar la identificación; **no va en el XML** (el XSD v1.1.0 no lo tiene). Si falta se deduce: 13 dígitos = RUC, 10 = cédula |
| `identificacionDestinatario`     | string | ✅          | Número identificación   |
| `razonSocialDestinatario`        | string | ✅          | Razón social            |
| `dirDestinatario`                | string | ✅          | Dirección destino       |
| `emailDestinatario`              | string | ❌          | Email para notificación |
| `motivoTraslado`                 | string | ✅          | Motivo del traslado     |
| `codEstabDestino`                | string | ❌          | Código (3 dígitos) del establecimiento que recibe. Úsalo en traslados entre establecimientos propios |
| `ruta`                           | string | ❌          | Ruta (máx. 300)         |
| `codDocSustento`                 | string | ❌          | Código doc. sustento    |
| `numDocSustento`                 | string | ❌          | Número doc. sustento    |
| `fechaEmisionDocSustento`        | string | ❌          | Fecha doc. sustento     |

---

## Campos del Detalle

| Campo             | Tipo   | Obligatorio | Descripción              |
| ----------------- | ------ | ----------- | ------------------------ |
| `codigoInterno`   | string | ❌          | Código del producto (máx. 25) |
| `codigoAdicional` | string | ❌          | Código auxiliar          |
| `descripcion`     | string | ✅          | Descripción del producto |
| `cantidad`        | number | ✅          | Cantidad a transportar   |

---

## Tipos de Identificación

| Código | Descripción      |
| ------ | ---------------- |
| `04`   | RUC              |
| `05`   | Cédula           |
| `06`   | Pasaporte        |
| `07`   | Consumidor Final |

---

## Fechas, numeración e idempotencia

- `fechaEmision` (dd/mm/yyyy, opcional): por omisión, hoy en Ecuador. Es la fecha de la clave de acceso.
- `fechaIniTransporte` no puede ser anterior a `fechaEmision` y `fechaFinTransporte` no puede ser anterior a `fechaIniTransporte` (ficha técnica offline, error 82). Se valida antes de reservar el secuencial.
- Secuencial propio del tipo `06` en el punto de emisión (`secuenciales.tipo_comprobante = '06'`), independiente del de facturas.
- `referenciaExterna` (p. ej. `transferencia:15`): con la misma referencia no se emite otra guía mientras la anterior esté autorizada o pueda autorizarse; se devuelve esa (`GUIA_REMISION_EXISTENTE`). Si el SRI no responde, la guía queda `PENDIENTE` con su clave y se reenvía con `POST /sri/comprobantes/{clave}/reintentar`.
- `rucTransportista` acepta RUC, cédula o pasaporte (según `tipoIdentificacionTransportista`, máx. 13).

## Traslado entre establecimientos del mismo contribuyente

Reglamento de Comprobantes de Venta (D.E. 430, reforma 29-XII-2023): art. 28 num. 2 (obligatoria) y art. 30 num. 8 lit. d) (sin documento sustento).

```json
{
  "fechaEmision": "04/12/2026",
  "fechaIniTransporte": "04/12/2026",
  "fechaFinTransporte": "04/12/2026",
  "emisor": { "establecimiento": "001", "puntoEmision": "001", "...": "..." },
  "dirPartida": "Bodega matriz, Quito",
  "razonSocialTransportista": "JUAN PEREZ",
  "tipoIdentificacionTransportista": "05",
  "rucTransportista": "1710034065",
  "placa": "PBA1234",
  "destinatarios": [
    {
      "identificacionDestinatario": "<RUC del mismo emisor>",
      "razonSocialDestinatario": "<razón social del emisor>",
      "dirDestinatario": "Local Sur, Quito",
      "motivoTraslado": "Traslado entre establecimientos del mismo contribuyente",
      "codEstabDestino": "002",
      "detalles": [{ "codigoInterno": "P001", "descripcion": "Cemento", "cantidad": 10 }]
    }
  ],
  "referenciaExterna": "transferencia:15"
}
```

Sin `codDocSustento`, `numDocSustento`, `numAutDocSustento` ni `fechaEmisionDocSustento`.

## RIDE

`GET /sri/comprobantes/{clave}/pdf` genera un RIDE propio de la guía: transportista, placa, punto de partida, fechas del transporte y, por destinatario, motivo, destino, establecimiento destino, ruta, documento sustento (o "Sin documento sustento") y los bienes (cantidad, descripción, códigos). No muestra valores ni formas de pago.

## Ejemplo Completo

Ver [ejemplos/guia-remision.json](./ejemplos/guia-remision.json)

import { SriSoapClient } from './sri-soap.client';

/**
 * enviarYAutorizar: una recepción DEVUELTA con error 43 (clave registrada) o
 * 70 (clave en procesamiento) no es un rechazo: el SRI ya tiene ese
 * comprobante y hay que consultar su autorización. Y el estado de espera se
 * devuelve como EN_PROCESO (con guion bajo).
 */
describe('SriSoapClient.enviarYAutorizar', () => {
  const CLAVE =
    '2411202601' +
    '0401932181001' +
    '2' +
    '001001' +
    '000001217' +
    '72219773' +
    '1' +
    '3';

  function devuelta(identificador: string) {
    return {
      estado: 'DEVUELTA',
      comprobantes: {
        comprobante: {
          claveAcceso: CLAVE,
          mensajes: {
            mensaje: {
              identificador,
              mensaje: 'mensaje del SRI',
              tipo: 'ERROR',
            },
          },
        },
      },
    };
  }

  const autorizado = {
    claveAccesoConsultada: CLAVE,
    numeroComprobantes: '1',
    autorizaciones: {
      autorizacion: {
        estado: 'AUTORIZADO',
        numeroAutorizacion: CLAVE,
        fechaAutorizacion: '2026-11-24T10:00:00-05:00',
        comprobante: '<factura/>',
      },
    },
  };

  const sinAutorizaciones = {
    claveAccesoConsultada: CLAVE,
    numeroComprobantes: '0',
  };

  function build(recepcion: any, autorizaciones: any[]) {
    const client = new SriSoapClient(
      { get: (_k: string, d: unknown) => d } as any,
      {} as any,
    );
    const validar = jest
      .spyOn(client, 'validarComprobante')
      .mockResolvedValue(recepcion);
    const autorizar = jest.spyOn(client, 'autorizarComprobante');
    for (const a of autorizaciones) {
      autorizar.mockResolvedValueOnce(a);
    }
    autorizar.mockResolvedValue(sinAutorizaciones);
    return { client, validar, autorizar };
  }

  it.each(['43', '70'])(
    'DEVUELTA con error %s consulta la autorización y devuelve AUTORIZADO',
    async (codigo) => {
      const { client, autorizar } = build(devuelta(codigo), [autorizado]);

      const res = await client.enviarYAutorizar('<xml/>', CLAVE, 3, 0);

      expect(autorizar).toHaveBeenCalledWith(CLAVE);
      expect(res).toMatchObject({
        success: true,
        estado: 'AUTORIZADO',
        numeroAutorizacion: CLAVE,
        xmlAutorizado: '<factura/>',
      });
    },
  );

  it('DEVUELTA con error 43 y sin autorización todavía: EN_PROCESO, no DEVUELTA', async () => {
    const { client } = build(devuelta('43'), []);

    const res = await client.enviarYAutorizar('<xml/>', CLAVE, 2, 0);

    expect(res.success).toBe(false);
    expect(res.estado).toBe('EN_PROCESO');
    expect(res.mensajes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ identificador: '43' }),
        expect.objectContaining({ identificador: 'TIMEOUT' }),
      ]),
    );
  });

  it('DEVUELTA con error 45 (secuencial registrado) sigue siendo DEVUELTA', async () => {
    const { client, autorizar } = build(devuelta('45'), []);

    const res = await client.enviarYAutorizar('<xml/>', CLAVE, 3, 0);

    expect(res.estado).toBe('DEVUELTA');
    expect(autorizar).not.toHaveBeenCalled();
  });

  it('el tiempo agotado se devuelve como EN_PROCESO', async () => {
    const { client } = build({ estado: 'RECIBIDA' }, [
      {
        ...sinAutorizaciones,
        autorizaciones: { autorizacion: { estado: 'EN PROCESO' } },
      },
    ]);

    const res = await client.enviarYAutorizar('<xml/>', CLAVE, 2, 0);

    expect(res.estado).toBe('EN_PROCESO');
  });
});

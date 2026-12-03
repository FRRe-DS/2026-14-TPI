import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
    obtenerTokenM1,
    renovarTokenM1,
    reiniciarCacheTokenM1,
    TokenM1Error,
    configuracionTokenM1Incompleta,
    variablesTokenM1Faltantes,
} from '../src/tokenM1.js';

// Todo con fetch simulado: no se habla con ningún Keycloak real.
const URL_TOKEN = 'http://m1.test/realms/ds-2026-realm/protocol/openid-connect/token';
const SECRETO = 'secreto-super-privado-de-prueba';

// expiresIn null = Keycloak no manda expires_in
function respuestaToken(token: string, expiresIn: number | null = 300) {
    return new Response(
        JSON.stringify({ access_token: token, token_type: 'Bearer', ...(expiresIn !== null && { expires_in: expiresIn }) }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
}

function configurar() {
    vi.stubEnv('M1_TOKEN_URL', URL_TOKEN);
    vi.stubEnv('M1_CLIENT_ID', 'grupo-14');
    vi.stubEnv('M1_CLIENT_SECRET', SECRETO);
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    reiniciarCacheTokenM1();
    vi.stubEnv('M1_TOKEN_URL', '');
    vi.stubEnv('M1_CLIENT_ID', '');
    vi.stubEnv('M1_CLIENT_SECRET', '');
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('obtenerTokenM1 sin configurar', () => {
    it('devuelve null sin llamar a Keycloak si no hay variables', async () => {
        await expect(obtenerTokenM1()).resolves.toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(configuracionTokenM1Incompleta()).toBe(false);
    });

    it('con la configuración incompleta devuelve null e informa solo los nombres que faltan', async () => {
        vi.stubEnv('M1_TOKEN_URL', URL_TOKEN);
        vi.stubEnv('M1_CLIENT_ID', 'grupo-14');

        await expect(obtenerTokenM1()).resolves.toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(configuracionTokenM1Incompleta()).toBe(true);
        expect(variablesTokenM1Faltantes()).toEqual(['M1_CLIENT_SECRET']);
    });
});

describe('obtenerTokenM1 configurado', () => {
    beforeEach(configurar);

    it('pide el token con client credentials (secreto en el cuerpo, no en la URL)', async () => {
        fetchMock.mockResolvedValue(respuestaToken('token-1'));

        await expect(obtenerTokenM1()).resolves.toBe('token-1');

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, opciones] = fetchMock.mock.calls[0];
        expect(url).toBe(URL_TOKEN);
        expect(String(url)).not.toContain(SECRETO);
        expect(opciones.method).toBe('POST');
        expect(opciones.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
        const cuerpo = new URLSearchParams(String(opciones.body));
        expect(Object.fromEntries(cuerpo)).toEqual({
            grant_type: 'client_credentials',
            client_id: 'grupo-14',
            client_secret: SECRETO,
        });
    });

    it('cachea el token: dos llamadas seguidas hacen un solo pedido a Keycloak', async () => {
        fetchMock.mockResolvedValue(respuestaToken('token-1'));

        await obtenerTokenM1();
        await expect(obtenerTokenM1()).resolves.toBe('token-1');

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('pedidos simultáneos comparten un único pedido a Keycloak', async () => {
        fetchMock.mockResolvedValue(respuestaToken('token-1'));

        const tokens = await Promise.all(Array.from({ length: 5 }, () => obtenerTokenM1()));

        expect(tokens).toEqual(Array(5).fill('token-1'));
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('renueva unos segundos antes de que venza (expires_in 300 s -> renueva a los 270 s)', async () => {
        vi.useFakeTimers({ now: new Date('2026-12-03T00:00:00Z') });
        fetchMock
            .mockResolvedValueOnce(respuestaToken('token-1', 300))
            .mockResolvedValueOnce(respuestaToken('token-2', 300));

        await expect(obtenerTokenM1()).resolves.toBe('token-1');

        vi.advanceTimersByTime(269_000);
        await expect(obtenerTokenM1()).resolves.toBe('token-1');
        expect(fetchMock).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(2_000);
        await expect(obtenerTokenM1()).resolves.toBe('token-2');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('con un token de vida corta el margen es la mitad (expires_in 20 s -> renueva a los 10 s)', async () => {
        vi.useFakeTimers({ now: new Date('2026-12-03T00:00:00Z') });
        fetchMock
            .mockResolvedValueOnce(respuestaToken('token-1', 20))
            .mockResolvedValueOnce(respuestaToken('token-2', 20));

        await obtenerTokenM1();
        vi.advanceTimersByTime(9_000);
        await expect(obtenerTokenM1()).resolves.toBe('token-1');
        vi.advanceTimersByTime(2_000);
        await expect(obtenerTokenM1()).resolves.toBe('token-2');
    });

    it('sin expires_in asume una vida corta (60 s)', async () => {
        vi.useFakeTimers({ now: new Date('2026-12-03T00:00:00Z') });
        fetchMock
            .mockResolvedValueOnce(respuestaToken('token-1', null))
            .mockResolvedValueOnce(respuestaToken('token-2', null));

        await obtenerTokenM1();
        vi.advanceTimersByTime(29_000);
        await expect(obtenerTokenM1()).resolves.toBe('token-1');
        vi.advanceTimersByTime(2_000);
        await expect(obtenerTokenM1()).resolves.toBe('token-2');
    });
});

describe('renovarTokenM1', () => {
    beforeEach(configurar);

    it('descarta el token rechazado y pide uno nuevo', async () => {
        fetchMock
            .mockResolvedValueOnce(respuestaToken('token-1'))
            .mockResolvedValueOnce(respuestaToken('token-2'));

        const rechazado = await obtenerTokenM1();
        await expect(renovarTokenM1(rechazado!)).resolves.toBe('token-2');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('si otro pedido ya lo renovó, no vuelve a llamar a Keycloak', async () => {
        fetchMock
            .mockResolvedValueOnce(respuestaToken('token-1'))
            .mockResolvedValueOnce(respuestaToken('token-2'));

        await obtenerTokenM1();
        // Dos consultas reciben 401 con token-1 a la vez
        const [a, b] = await Promise.all([renovarTokenM1('token-1'), renovarTokenM1('token-1')]);
        // Una consulta tardía todavía tenía el token viejo
        const c = await renovarTokenM1('token-1');

        expect([a, b, c]).toEqual(['token-2', 'token-2', 'token-2']);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
});

describe('errores de Keycloak (sin filtrar el secreto)', () => {
    beforeEach(configurar);

    it('credenciales inválidas: TokenM1Error con el código OAuth y sin el secreto', async () => {
        fetchMock.mockResolvedValue(new Response(
            JSON.stringify({ error: 'unauthorized_client', error_description: `client ${SECRETO} inválido` }),
            { status: 401 }
        ));

        const error = await obtenerTokenM1().catch((e: unknown) => e);

        expect(error).toBeInstanceOf(TokenM1Error);
        expect((error as Error).message).toBe('M1 respondió HTTP 401 (unauthorized_client) al pedir el token.');
        expect((error as Error).message).not.toContain(SECRETO);
    });

    it('respuesta sin access_token: TokenM1Error', async () => {
        fetchMock.mockResolvedValue(new Response(JSON.stringify({ token_type: 'Bearer' }), { status: 200 }));

        await expect(obtenerTokenM1()).rejects.toThrow('M1 devolvió una respuesta sin access_token.');
    });

    it('respuesta que no es JSON: TokenM1Error sin código', async () => {
        fetchMock.mockResolvedValue(new Response('<html>error</html>', { status: 502 }));

        await expect(obtenerTokenM1()).rejects.toThrow('M1 respondió HTTP 502 al pedir el token.');
    });

    it('Keycloak caído o timeout: TokenM1Error solo con el tipo de error', async () => {
        fetchMock.mockRejectedValue(new TypeError(`fetch failed ${SECRETO}`));

        const error = await obtenerTokenM1().catch((e: unknown) => e);

        expect(error).toBeInstanceOf(TokenM1Error);
        expect((error as Error).message).toBe('No se pudo contactar a M1 para obtener el token (TypeError).');
    });

    it('después de un error, el siguiente intento vuelve a pedir el token', async () => {
        fetchMock
            .mockRejectedValueOnce(new TypeError('fetch failed'))
            .mockResolvedValueOnce(respuestaToken('token-1'));

        await expect(obtenerTokenM1()).rejects.toThrow(TokenM1Error);
        await expect(obtenerTokenM1()).resolves.toBe('token-1');
    });

    it('el log de token obtenido no incluye ni el token ni el secreto', async () => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        fetchMock.mockResolvedValue(respuestaToken('token-ultra-secreto'));

        await obtenerTokenM1();

        const logueado = info.mock.calls.flat().join(' ');
        expect(logueado).toContain('Token de M1 obtenido');
        expect(logueado).not.toContain('token-ultra-secreto');
        expect(logueado).not.toContain(SECRETO);
    });
});

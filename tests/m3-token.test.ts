import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';

// M4 -> M3 con el token de M1. Redis y fetch están simulados: no se habla con
// ningún Keycloak ni M3 real. index.ts lee M3_BASE_URL al cargarse.
const { redisMock, pipelineMock } = vi.hoisted(() => {
    process.env.M3_BASE_URL = 'http://m3.test';
    const pipelineMock = { hgetall: vi.fn(), exists: vi.fn(), exec: vi.fn() };
    return {
        pipelineMock,
        redisMock: { zrange: vi.fn(), zrem: vi.fn(), pipeline: vi.fn(() => pipelineMock) },
    };
});

vi.mock('ioredis', () => ({
    Redis: vi.fn(function () {
        return redisMock;
    }),
}));

import { app } from '../src/index.js';
import { reiniciarCacheTokenM1 } from '../src/tokenM1.js';

const URL_TOKEN = 'http://m1.test/realms/ds-2026-realm/protocol/openid-connect/token';
const SECRETO = 'secreto-super-privado-de-prueba';

// Un conductor disponible en Redis: [HGETALL ubicacion, HGETALL estado, EXISTS reserva]
const UN_CONDUCTOR = [
    [null, { latitud: '-27.45', longitud: '-58.98' }],
    [null, { connected: 'true', available: 'true' }],
    [null, 0],
];

function json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const conductorM3 = () => json({
    id: '1',
    habilitacion: 'APROBADA',
    id_vehiculo_activo: 'veh-1',
    vehiculos: [{ id: 'veh-1', tipo: 'AUTO', habilitacion: 'APROBADA' }],
});

// fetch simulado que distingue Keycloak de M3. tokens: lo que entrega Keycloak en cada pedido.
// respuestasM3: status de M3 en cada pedido (200 = conductor válido).
function simularRed(tokens: string[], respuestasM3: number[]) {
    const pedidosToken: unknown[] = [];
    const pedidosM3: Array<{ authorization: string | undefined }> = [];
    let iToken = 0;
    let iM3 = 0;

    const fetchMock = vi.fn(async (url: string, opciones: RequestInit = {}) => {
        if (url === URL_TOKEN) {
            pedidosToken.push(opciones.body);
            return json({ access_token: tokens[iToken++], token_type: 'Bearer', expires_in: 300 });
        }
        const headers = (opciones.headers ?? {}) as Record<string, string>;
        pedidosM3.push({ authorization: headers.Authorization });
        const status = respuestasM3[iM3++] ?? 200;
        return status === 200 ? conductorM3() : json({ error: 'no autorizado' }, status);
    });

    vi.stubGlobal('fetch', fetchMock);
    return { pedidosToken, pedidosM3 };
}

let logs: string[];

beforeEach(() => {
    vi.clearAllMocks();
    reiniciarCacheTokenM1();
    redisMock.pipeline.mockImplementation(() => pipelineMock);
    redisMock.zrange.mockResolvedValue(['1']);
    pipelineMock.exec.mockResolvedValue(UN_CONDUCTOR);

    vi.stubEnv('M1_TOKEN_URL', URL_TOKEN);
    vi.stubEnv('M1_CLIENT_ID', 'grupo-14');
    vi.stubEnv('M1_CLIENT_SECRET', SECRETO);

    // Se capturan todos los logs para comprobar que nunca aparece el secreto ni un token
    logs = [];
    for (const nivel of ['log', 'info', 'warn', 'error'] as const) {
        vi.spyOn(console, nivel).mockImplementation((...args: unknown[]) => {
            logs.push(args.map(String).join(' '));
        });
    }
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('M4 llama a M3 con el token de M1', () => {
    it('manda Authorization: Bearer <token> a M3', async () => {
        const red = simularRed(['token-1'], [200]);

        const res = await request(app).get('/mapa/api/conductores');

        expect(res.status).toBe(200);
        expect(res.body.conductores.map((c: { conductor_id: string }) => c.conductor_id)).toEqual(['1']);
        expect(red.pedidosM3).toEqual([{ authorization: 'Bearer token-1' }]);
    });

    it('reutiliza el token cacheado entre consultas', async () => {
        const red = simularRed(['token-1'], [200, 200]);

        await request(app).get('/mapa/api/conductores');
        await request(app).get('/mapa/api/conductores');

        expect(red.pedidosToken).toHaveLength(1);
        expect(red.pedidosM3.map(p => p.authorization)).toEqual(['Bearer token-1', 'Bearer token-1']);
    });

    it('sin variables M1_* llama a M3 sin Authorization, como antes', async () => {
        vi.stubEnv('M1_TOKEN_URL', '');
        vi.stubEnv('M1_CLIENT_ID', '');
        vi.stubEnv('M1_CLIENT_SECRET', '');
        const red = simularRed([], [200]);

        const res = await request(app).get('/mapa/api/conductores');

        expect(res.status).toBe(200);
        expect(red.pedidosToken).toHaveLength(0);
        expect(red.pedidosM3).toEqual([{ authorization: undefined }]);
    });

    it('si M3 responde 401, renueva el token una vez y reintenta', async () => {
        const red = simularRed(['token-viejo', 'token-nuevo'], [401, 200]);

        const res = await request(app).get('/mapa/api/conductores');

        expect(res.status).toBe(200);
        expect(res.body.conductores).toHaveLength(1);
        expect(red.pedidosToken).toHaveLength(2);
        expect(red.pedidosM3.map(p => p.authorization)).toEqual(['Bearer token-viejo', 'Bearer token-nuevo']);
    });

    it('si M3 sigue respondiendo 401 después de renovar, 503 M3_UNAVAILABLE (sin reintentar en loop)', async () => {
        const red = simularRed(['token-1', 'token-2', 'token-3'], [401, 401, 401]);

        const res = await request(app).get('/mapa/api/conductores');

        expect(res.status).toBe(503);
        expect(res.body.code).toBe('M3_UNAVAILABLE');
        expect(red.pedidosToken).toHaveLength(2);
        expect(red.pedidosM3).toHaveLength(2);
    });

    it('si varios conductores reciben 401 a la vez, se pide un solo token nuevo', async () => {
        redisMock.zrange.mockResolvedValue(['1', '2', '3']);
        pipelineMock.exec.mockResolvedValue([...UN_CONDUCTOR, ...UN_CONDUCTOR, ...UN_CONDUCTOR]);
        const red = simularRed(['token-viejo', 'token-nuevo'], [401, 401, 401, 200, 200, 200]);

        const res = await request(app).get('/mapa/api/conductores');

        expect(res.status).toBe(200);
        expect(red.pedidosToken).toHaveLength(2);
    });

    it('sin token en la consulta, un 401 de M3 no dispara renovación (503 como antes)', async () => {
        vi.stubEnv('M1_CLIENT_SECRET', '');
        const red = simularRed([], [401]);

        const res = await request(app).get('/mapa/api/conductores');

        expect(res.status).toBe(503);
        expect(red.pedidosToken).toHaveLength(0);
        expect(red.pedidosM3).toHaveLength(1);
    });

    it('si Keycloak rechaza las credenciales, 503 M3_UNAVAILABLE sin consultar a M3', async () => {
        const pedidosM3: string[] = [];
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
            if (url === URL_TOKEN) return json({ error: 'unauthorized_client' }, 401);
            pedidosM3.push(url);
            return conductorM3();
        }));

        const res = await request(app).get('/mapa/api/conductores');

        expect(res.status).toBe(503);
        expect(res.body.code).toBe('M3_UNAVAILABLE');
        expect(pedidosM3).toHaveLength(0);
    });

    it('si falla la renovación después de un 401, 503 M3_UNAVAILABLE', async () => {
        let pedidosToken = 0;
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
            if (url === URL_TOKEN) {
                pedidosToken++;
                return pedidosToken === 1
                    ? json({ access_token: 'token-1', expires_in: 300 })
                    : json({ error: 'temporarily_unavailable' }, 503);
            }
            return json({}, 401);
        }));

        const res = await request(app).get('/mapa/api/conductores');

        expect(res.status).toBe(503);
        expect(res.body.code).toBe('M3_UNAVAILABLE');
    });

    it('/conductores/cercanos también manda el token a M3', async () => {
        vi.stubEnv('JWT_SECRETO', '');
        vi.stubEnv('JWT_JWKS_URL', '');
        (redisMock as Record<string, unknown>).geosearch = vi.fn().mockResolvedValue([['1', '0.5']]);
        pipelineMock.exec.mockResolvedValue([
            [null, 1], [null, { connected: 'true', available: 'true' }], [null, 0],
        ]);
        const red = simularRed(['token-1'], [200]);

        const res = await request(app)
            .get('/api/v1/conductores/cercanos')
            .query({ origen_latitud: -27.4511, origen_longitud: -58.9867, tipo_vehiculo: 'AUTO' });

        expect(res.status).toBe(200);
        expect(red.pedidosM3).toEqual([{ authorization: 'Bearer token-1' }]);
    });

    it('ningún log incluye el secreto ni los tokens, ni siquiera en los errores', async () => {
        simularRed(['token-1', 'token-2'], [401, 401]);
        await request(app).get('/mapa/api/conductores');

        vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'unauthorized_client' }, 401)));
        reiniciarCacheTokenM1();
        await request(app).get('/mapa/api/conductores');

        const todo = logs.join('\n');
        expect(todo).toContain('Token de M1 obtenido');
        expect(todo).toContain('M3 rechazó la autenticación de M4');
        expect(todo).toContain('unauthorized_client');
        expect(todo).not.toContain(SECRETO);
        expect(todo).not.toContain('token-1');
        expect(todo).not.toContain('token-2');
    });
});

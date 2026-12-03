import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';

// Estos tests no usan Redis ni salen a internet: fetch siempre está mockeado
// y la "clave" de ORS es un texto de prueba, no hace falta una key real.
vi.mock('ioredis', () => ({
    Redis: vi.fn(function () {
        return {};
    })
}));

import { app } from '../src/index.js';
import { calcularRutaORS, obtenerRutaORS } from '../src/mapas.js';

// Plaza 25 de Mayo -> UTN FRRe
const ORIGEN = { lat: -27.4511, lon: -58.9867 };
const DESTINO = { lat: -27.4514, lon: -58.9790 };
const CONSULTA = {
    origen_latitud: ORIGEN.lat,
    origen_longitud: ORIGEN.lon,
    destino_latitud: DESTINO.lat,
    destino_longitud: DESTINO.lon,
    tipo_vehiculo: 'AUTO'
};

// Trazado como lo devuelve ORS en GeoJSON: cada punto en orden [longitud, latitud]
const COORDENADAS_ORS: Array<[number, number]> = [
    [-58.9867, -27.4511],
    [-58.9840, -27.4509],
    [-58.9840, -27.4520],
    [-58.9790, -27.4514]
];
// Lo que espera Leaflet: [latitud, longitud]
const GEOMETRIA_LEAFLET: Array<[number, number]> = COORDENADAS_ORS.map(([lon, lat]) => [lat, lon]);

function respuestaORS(geometry: unknown = { type: 'LineString', coordinates: COORDENADAS_ORS }) {
    return new Response(
        JSON.stringify({
            type: 'FeatureCollection',
            features: [
                {
                    type: 'Feature',
                    properties: { summary: { distance: 1050, duration: 150 } },
                    geometry
                }
            ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/geo+json' } }
    );
}

beforeEach(() => {
    vi.stubEnv('JWT_SECRETO', '');
    vi.stubEnv('JWT_JWKS_URL', '');
    vi.stubEnv('ORS_API_KEY', 'clave-prueba-heigit');
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

describe('obtenerRutaORS (src/mapas.ts)', () => {
    it('invierte las coordenadas de ORS (lon,lat) a [lat, lon] para Leaflet', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respuestaORS()));

        const ruta = await obtenerRutaORS(ORIGEN.lat, ORIGEN.lon, DESTINO.lat, DESTINO.lon, 'AUTO');

        expect(ruta).toMatchObject({
            distancia_estimada_km: 1.05,
            eta_minutos: 3,
            fuente: 'openrouteservice',
            geometria: GEOMETRIA_LEAFLET
        });
    });

    it('devuelve geometria null en el fallback local si ORS falla', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 403 })));

        const ruta = await obtenerRutaORS(ORIGEN.lat, ORIGEN.lon, DESTINO.lat, DESTINO.lon, 'AUTO');

        expect(ruta.fuente).toBe('estimacion_local');
        expect(ruta.geometria).toBeNull();
    });

    it('devuelve geometria null en el fallback local si no hay clave de ORS (sin llamar a la red)', async () => {
        vi.stubEnv('ORS_API_KEY', '');
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        const ruta = await obtenerRutaORS(ORIGEN.lat, ORIGEN.lon, DESTINO.lat, DESTINO.lon, 'AUTO');

        expect(ruta.fuente).toBe('estimacion_local');
        expect(ruta.geometria).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('conserva km y ETA de ORS con geometria null si el trazado viene mal formado', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
            respuestaORS({ type: 'LineString', coordinates: [[-58.98, 'x'], [-58.97, -27.45]] })
        ));

        const ruta = await obtenerRutaORS(ORIGEN.lat, ORIGEN.lon, DESTINO.lat, DESTINO.lon, 'AUTO');

        expect(ruta.fuente).toBe('openrouteservice');
        expect(ruta.distancia_estimada_km).toBe(1.05);
        expect(ruta.geometria).toBeNull();
    });
});

describe('calcularRutaORS (contrato EstimacionRuta)', () => {
    it('NO incluye geometria aunque ORS devuelva el trazado', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respuestaORS()));

        const ruta = await calcularRutaORS(ORIGEN.lat, ORIGEN.lon, DESTINO.lat, DESTINO.lon, 'AUTO');

        expect(ruta).not.toHaveProperty('geometria');
        expect(Object.keys(ruta).sort()).toEqual(['calculado_en', 'distancia_estimada_km', 'eta_minutos', 'fuente']);
    });

    it('GET /api/v1/rutas/estimacion sigue respondiendo sin geometria', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respuestaORS()));

        const res = await request(app).get('/api/v1/rutas/estimacion').query(CONSULTA);

        expect(res.status).toBe(200);
        expect(res.body.fuente).toBe('openrouteservice');
        expect(res.body).not.toHaveProperty('geometria');
    });
});

describe('GET /mapa/api/ruta', () => {
    it('devuelve km, ETA, fuente y la geometria en [lat, lon]', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respuestaORS()));

        const res = await request(app).get('/mapa/api/ruta').query(CONSULTA);

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
            distancia_estimada_km: 1.05,
            eta_minutos: 3,
            fuente: 'openrouteservice',
            geometria: GEOMETRIA_LEAFLET
        });
    });

    it('devuelve geometria null con la estimación local', async () => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('sin red')));

        const res = await request(app).get('/mapa/api/ruta').query(CONSULTA);

        expect(res.status).toBe(200);
        expect(res.body.fuente).toBe('estimacion_local');
        expect(res.body.geometria).toBeNull();
    });
});

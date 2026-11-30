import { describe, it, expect, vi, beforeEach } from "vitest";
import request from 'supertest';

//Mock de redis
const { redisMock, multiMock } = vi.hoisted(() => ({
    redisMock: {
        hset: vi.fn(),
        hgetall: vi.fn(),
        multi: vi.fn(),
        geoadd: vi.fn(),
        set: vi.fn(),
        sadd: vi.fn(),
        srem: vi.fn(),
        geosearch: vi.fn(),
        exists: vi.fn(),
        sismember: vi.fn(),
        get: vi.fn(),
        del: vi.fn(),
    },
    // Transacción MULTI/EXEC: cada método devuelve la misma cadena
    multiMock: {
        hset: vi.fn(),
        expire: vi.fn(),
        geoadd: vi.fn(),
        exec: vi.fn(),
    }
}));
vi.mock('ioredis', () => ({
    Redis: vi.fn(function () {
        return redisMock;
    })
}));
//-----

//Mock de la base de datos
const { poolMock } = vi.hoisted(() => ({
    poolMock: {
        query: vi.fn()
    }
}));

vi.mock('pg', () => ({
    Pool: vi.fn(function () {
        return poolMock;
    })
}));
//-----
 
import { app } from '../src/index.js';

beforeEach(() => {
    vi.resetAllMocks();

    // Por defecto: no hay ubicación previa y la transacción sale bien
    redisMock.hgetall.mockResolvedValue({});
    redisMock.multi.mockReturnValue(multiMock);
    multiMock.hset.mockReturnValue(multiMock);
    multiMock.expire.mockReturnValue(multiMock);
    multiMock.geoadd.mockReturnValue(multiMock);
    multiMock.exec.mockResolvedValue([[null, 1], [null, 1], [null, 1]]);
});

describe('PUT/api/v1/conductores/:conductor_id/ubicacion', () => {
    const conductorId = '00000000-0000-0000-0000-000000000000';
    const ruta = `/api/v1/conductores/${conductorId}/ubicacion`;
    const datos = {
        latitud: -27.451,
        longitud: -58.986,
        timestamp_ubicacion: '2026-11-08T10:00:00'
    };

    it('guarda la primera ubicación y responde 201', async () => {
        const respuesta = await request(app).put(ruta).send(datos);

        expect(respuesta.status).toBe(201);
        expect(respuesta.body.conductor_id).toBe(conductorId);
        expect(respuesta.body.timestamp_ubicacion).toBe(datos.timestamp_ubicacion);
        expect(respuesta.body.vigente).toBe(true);
        expect(Date.parse(respuesta.body.recibida_en)).not.toBeNaN();
        expect(Date.parse(respuesta.body.expira_en)).not.toBeNaN();

        expect(multiMock.hset).toHaveBeenCalledWith(
            `conductor:${conductorId}:ubicacion`,
            {
                latitud: String(datos.latitud),
                longitud: String(datos.longitud),
                timestamp_ubicacion: datos.timestamp_ubicacion,
                recibida_en: expect.any(String)
            }
        );
        expect(multiMock.expire).toHaveBeenCalledWith(
            `conductor:${conductorId}:ubicacion`,
            expect.any(Number)
        );
        expect(multiMock.geoadd).toHaveBeenCalledWith(
            'conductores_geo',
            datos.longitud,
            datos.latitud,
            conductorId
        );
        expect(multiMock.exec).toHaveBeenCalledTimes(1);

        // La clave "activo" ya no existe
        expect(redisMock.set).not.toHaveBeenCalled();
    });

    it('reemplaza una ubicación existente y responde 200', async () => {
        redisMock.hgetall.mockResolvedValue({
            latitud: '-27.400',
            longitud: '-58.900',
            timestamp_ubicacion: '2026-11-08T09:00:00'
        });

        const respuesta = await request(app).put(ruta).send(datos);

        expect(respuesta.status).toBe(200);
        expect(multiMock.exec).toHaveBeenCalledTimes(1);
    });

    it('devuelve 400 si no se envía timestamp_ubicacion', async () => {
        const respuesta = await request(app)
            .put(ruta)
            .send({ latitud: datos.latitud, longitud: datos.longitud });

        expect(respuesta.status).toBe(400);
        expect(respuesta.headers['content-type']).toContain('application/problem+json');
        expect(redisMock.multi).not.toHaveBeenCalled();
    });

    it('devuelve 400 si la latitud está fuera de rango', async () => {
        const respuesta = await request(app)
            .put(ruta)
            .send({ ...datos, latitud: 200 });

        expect(respuesta.status).toBe(400);
        expect(respuesta.headers['content-type']).toContain('application/problem+json');
        expect(redisMock.multi).not.toHaveBeenCalled();
    });

    it('devuelve 400 si la longitud no es un número', async () => {
        const respuesta = await request(app)
            .put(ruta)
            .send({ ...datos, longitud: 'abc' });

        expect(respuesta.status).toBe(400);
        expect(redisMock.multi).not.toHaveBeenCalled();
    });

    it('devuelve 409 si el timestamp es más viejo que el guardado', async () => {
        redisMock.hgetall.mockResolvedValue({
            latitud: '-27.451',
            longitud: '-58.986',
            timestamp_ubicacion: '2026-11-08T10:00:01'
        });

        const respuesta = await request(app).put(ruta).send(datos);

        expect(respuesta.status).toBe(409);
        expect(respuesta.headers['content-type']).toContain('application/problem+json');
        expect(redisMock.multi).not.toHaveBeenCalled();
    });

    it('devuelve 409 si el timestamp es igual pero las coordenadas difieren', async () => {
        redisMock.hgetall.mockResolvedValue({
            latitud: '-27.999',
            longitud: '-58.986',
            timestamp_ubicacion: datos.timestamp_ubicacion
        });

        const respuesta = await request(app).put(ruta).send(datos);

        expect(respuesta.status).toBe(409);
        expect(redisMock.multi).not.toHaveBeenCalled();
    });

    it('devuelve 500 si falla la lectura previa en Redis', async () => {
        redisMock.hgetall.mockRejectedValueOnce(undefined);

        const respuesta = await request(app).put(ruta).send(datos);

        expect(respuesta.status).toBe(500);
        expect(respuesta.headers['content-type']).toContain('application/problem+json');
        expect(respuesta.body).toMatchObject({
            status: 500,
            title: 'Error interno',
            detail: 'No se pudo actualizar la ubicación.'
        });
        expect(redisMock.multi).not.toHaveBeenCalled();
    });

    it('devuelve 500 si falla la transacción MULTI/EXEC', async () => {
        multiMock.exec.mockRejectedValueOnce(undefined);

        const respuesta = await request(app).put(ruta).send(datos);

        expect(respuesta.status).toBe(500);
        expect(respuesta.headers['content-type']).toContain('application/problem+json');
        expect(respuesta.body).toMatchObject({
            status: 500,
            title: 'Error interno',
            detail: 'No se pudo actualizar la ubicación.'
        });
    });

    it('devuelve 500 si un comando de la transacción devuelve error', async () => {
        multiMock.exec.mockResolvedValueOnce([[null, 1], [new Error('fallo'), null], [null, 1]]);

        const respuesta = await request(app).put(ruta).send(datos);

        expect(respuesta.status).toBe(500);
        expect(respuesta.body).toMatchObject({
            status: 500,
            title: 'Error interno',
            detail: 'No se pudo actualizar la ubicación.'
        });
    });
});

describe('PUT/api/v1/conductores/:conductor_id/estado-operativo', () => {
    it('agrega conductor(conectado y disponible)', async () => {
        const conductorId = '00000000-0000-0000-0000-000000000000';

        const datos = {
            event_id: 'evento-001',
            connected: true,
            available: true
        };

        poolMock.query.mockResolvedValue({
            rows: [
            { tipo_vehiculo: 'MOTO' }
            ]
        });

        // ACT
        const respuesta = await request(app)
            .put(`/api/v1/conductores/${conductorId}/estado-operativo`)
            .send(datos);
        //------

        expect(respuesta.status).toBe(200);

        expect(respuesta.body.conductor_id).toBe(conductorId);
        expect(respuesta.body.event_id).toBe('evento-001');
        expect(respuesta.body.connected).toBe(true);
        expect(respuesta.body.available).toBe(true);

        expect(poolMock.query).toHaveBeenCalledWith(
            "SELECT tipo_vehiculo FROM m4.conductor WHERE id = $1",
            [conductorId]
        );
   
        expect(redisMock.sadd).toHaveBeenCalledWith(
            'conductores:disponibles:MOTO',
            conductorId
        );

        expect(redisMock.srem).not.toHaveBeenCalled();
    });

    it('procesa la solicitud sin parametros', async () => {
        const conductorId = '00000000-0000-0000-0000-000000000000';

        poolMock.query.mockResolvedValue({
            rows: [{ tipo_vehiculo: 'MOTO' }]
        });

        // ACT
        const respuesta = await request(app)
            .put(`/api/v1/conductores/${conductorId}/estado-operativo`)
            .send({});
        //------
        
        expect(respuesta.status).toBe(200);

        expect(respuesta.body.conductor_id).toBe(conductorId);
        expect(respuesta.body.event_id).toBe('');
        expect(respuesta.body.connected).toBe(false);
        expect(respuesta.body.available).toBe(false);
        expect(respuesta.body.recibido_en.length).toBeGreaterThan(0);

        expect(poolMock.query).toHaveBeenCalledWith(
            'SELECT tipo_vehiculo FROM m4.conductor WHERE id = $1',
            [conductorId]
        );  

        expect(redisMock.srem).toHaveBeenCalledWith(
            'conductores:disponibles:MOTO',
            conductorId
        );

        expect(redisMock.sadd).not.toHaveBeenCalled();
    });

    it('retira conductor(conectado y no disponible)', async () => {
        const conductorId = '00000000-0000-0000-0000-000000000000';

        const datos = {
            event_id: 'evento-001',
            connected: true,
            available: false
        };

        poolMock.query.mockResolvedValue({
            rows: [
            { tipo_vehiculo: 'MOTO' }
            ]
        });

        // ACT
        const respuesta = await request(app)
            .put(`/api/v1/conductores/${conductorId}/estado-operativo`)
            .send(datos);
        //-----

        expect(respuesta.status).toBe(200);

        expect(respuesta.body.conductor_id).toBe(conductorId);
        expect(respuesta.body.event_id).toBe('evento-001');
        expect(respuesta.body.connected).toBe(true);
        expect(respuesta.body.available).toBe(false);

        expect(poolMock.query).toHaveBeenCalledWith(
            "SELECT tipo_vehiculo FROM m4.conductor WHERE id = $1",
            [conductorId]
        );

        expect(redisMock.sadd).not.toHaveBeenCalled();

        expect(redisMock.srem).toHaveBeenCalledWith(
            'conductores:disponibles:MOTO',
            conductorId
        );
    });

    it('retira conductor(no conectado)', async () => {
        const conductorId = '00000000-0000-0000-0000-000000000000';

        const datos = {
            event_id: 'evento-001',
            connected: false,
            available: true
        };

        poolMock.query.mockResolvedValue({
            rows: [
            { tipo_vehiculo: 'MOTO' }
            ]
        });

        // ACT
        const respuesta = await request(app)
            .put(`/api/v1/conductores/${conductorId}/estado-operativo`)
            .send(datos);
        //-----
        
        expect(respuesta.status).toBe(200);

        expect(respuesta.body.conductor_id).toBe(conductorId);
        expect(respuesta.body.event_id).toBe('evento-001');
        expect(respuesta.body.connected).toBe(false);
        expect(respuesta.body.available).toBe(false);

        expect(poolMock.query).toHaveBeenCalledWith(
            "SELECT tipo_vehiculo FROM m4.conductor WHERE id = $1",
            [conductorId]
        );

        expect(redisMock.sadd).not.toHaveBeenCalled();

        expect(redisMock.srem).toHaveBeenCalledWith(
            'conductores:disponibles:MOTO',
            conductorId
        );
    });

    it('utiliza AUTO(querySQL devuelve[])', async () => {
        const conductorId = '00000000-0000-0000-0000-000000000000';

        const datos = {
            event_id: 'evento-001',
            connected: true,
            available: true
        };

        poolMock.query.mockResolvedValue({
            rows: []
        });

        // ACT
        const respuesta = await request(app)
            .put(`/api/v1/conductores/${conductorId}/estado-operativo`)
            .send(datos);
        //-----

        expect(respuesta.status).toBe(200);

        expect(respuesta.body.conductor_id).toBe(conductorId);
        expect(respuesta.body.event_id).toBe('evento-001');
        expect(respuesta.body.connected).toBe(true);
        expect(respuesta.body.available).toBe(true);

        expect(poolMock.query).toHaveBeenCalledWith(
            "SELECT tipo_vehiculo FROM m4.conductor WHERE id = $1",
            [conductorId]
        );

        expect(redisMock.sadd).toHaveBeenCalledWith(
            'conductores:disponibles:AUTO',
            conductorId);

        expect(redisMock.srem).not.toHaveBeenCalled();
    });

    it('captura error(SQL falla)', async () => {
        const conductorId = '00000000-0000-0000-0000-000000000000';

        const datos = {
            event_id: 'evento-001',
            connected: true,
            available: true
        };

        poolMock.query.mockRejectedValue(undefined);

        // ACT
        const respuesta = await request(app)
            .put(`/api/v1/conductores/${conductorId}/estado-operativo`)
            .send(datos);
        //-----

        expect(respuesta.status).toBe(500);

        // Formato de error RFC 7807 (Problem Details), sin detalles internos
        expect(respuesta.headers['content-type']).toContain('application/problem+json');
        expect(respuesta.body).toMatchObject({
            status: 500,
            title: 'Error interno',
            detail: 'No se pudo actualizar el estado operativo.'
        });

        expect(poolMock.query).toHaveBeenCalledWith(
            "SELECT tipo_vehiculo FROM m4.conductor WHERE id = $1",
            [conductorId]
        );

        expect(redisMock.sadd).not.toHaveBeenCalled();
        expect(redisMock.srem).not.toHaveBeenCalled();
    });

    it('captura error(Redis falla)', async () => {
        const conductorId = '00000000-0000-0000-0000-000000000000';

        const datos = {
            event_id: 'evento-001',
            connected: true,
            available: true
        };

        poolMock.query.mockResolvedValue({
            rows: [
            { tipo_vehiculo: 'MOTO' }
            ]
        });

        redisMock.sadd.mockRejectedValue(undefined);

        // ACT
        const respuesta = await request(app)
            .put(`/api/v1/conductores/${conductorId}/estado-operativo`)
            .send(datos);
        //-----

        expect(respuesta.status).toBe(500);

        // Formato de error RFC 7807 (Problem Details), sin detalles internos
        expect(respuesta.headers['content-type']).toContain('application/problem+json');
        expect(respuesta.body).toMatchObject({
            status: 500,
            title: 'Error interno',
            detail: 'No se pudo actualizar el estado operativo.'
        });

        expect(poolMock.query).toHaveBeenCalledWith(
            "SELECT tipo_vehiculo FROM m4.conductor WHERE id = $1",
            [conductorId]
        );

        expect(redisMock.sadd).toHaveBeenCalledWith(
            'conductores:disponibles:MOTO',
            conductorId
        );

        expect(redisMock.srem).not.toHaveBeenCalled();
    });
});

describe('GET/api/v1/rutas/estimacion', () => {
    it('crea calculado_en', async () => {
        // ACT
        const respuesta = await request(app)
            .get('/api/v1/rutas/estimacion');
        //----

        expect(respuesta.status).toBe(200);
        //que no tenga 0 caracteres
        expect(respuesta.body.calculado_en.length).toBeGreaterThan(1);

        expect(respuesta.body.distancia_estimada_km).toBe(6.8);
        expect(respuesta.body.eta_minutos).toBe(18);
        expect(respuesta.body.fuente).toBe('estimacion_local');

        expect(Date.parse(respuesta.body.calculado_en)).not.toBeNaN();
    });
});

describe('POST/api/v1/geocodificaciones', () => {
    it('rellena etiqueta con datos', async () => {
        const datos = {
            direccion: 'Av. 9 de Julio 100',
            localidad: 'Resistencia',
            pais: 'Argentina'
        };

        // ACT
        const respuesta = await request(app)
            .post('/api/v1/geocodificaciones')
            .send(datos);
        //-----

        // La geocodificación simulada devuelve coordenadas de Resistencia
        expect(respuesta.status).toBe(200);
        expect(respuesta.body.coincidencias[0]).toEqual({
            latitud: -27.4511,
            longitud: -58.9867,
            etiqueta: 'Av. 9 de Julio 100, Resistencia, Argentina',
            confianza: 0.95
        });
    });

    it('Utiliza valores predefinidos(no se le pasan datos)', async () => {
        const datos = {};

        // ACT
        const respuesta = await request(app)
            .post('/api/v1/geocodificaciones')
            .send(datos);
        //------
        
        expect(respuesta.status).toBe(200);
        
        //La etiqueta siempre crea las ","; la localidad por defecto es Resistencia
        expect(respuesta.body.coincidencias[0].etiqueta).toBe(
            ', Resistencia, '
        );
    });
});

describe('GET/api/v1/conductores/cercanos', () => {
    it('devuelve conductores activos, disponibles y sin reserva', async () => {
        redisMock.geosearch.mockResolvedValue([
            ['id1', '1.23'],
            ['id2', '2.50'],
            ['id3', '3.00'],
            ['id4', '4.00']
        ]);

        redisMock.exists
            .mockResolvedValueOnce(1) 
            .mockResolvedValueOnce(0)

            .mockResolvedValueOnce(0) 
            .mockResolvedValueOnce(0) 

            .mockResolvedValueOnce(1) 
            .mockResolvedValueOnce(0) 

            .mockResolvedValueOnce(1) 
            .mockResolvedValueOnce(1)

        redisMock.sismember
            .mockResolvedValueOnce(1) 
            .mockResolvedValueOnce(1) 
            .mockResolvedValueOnce(0) 
            .mockResolvedValueOnce(1)

        // ACT
        const respuesta = await request(app)
            .get('/api/v1/conductores/cercanos')
            .query({
                origen_latitud: '-27.451',
                origen_longitud: '-58.986',
                tipo_vehiculo: 'AUTO',
                radio_km: '5'
            });
        //-----

        expect(respuesta.status).toBe(200);
        expect(respuesta.body.conductores).toHaveLength(1);

        expect(respuesta.body.conductores[0]).toEqual({
            conductor_id: 'id1',
            distancia_origen_km: 1.23,
            eta_retiro_minutos: 4,
            tipo_vehiculo: 'AUTO'
        });

        expect(respuesta.body.radio_aplicado_km).toBe(5);
        expect(respuesta.body.generado_en.length).toBeGreaterThan(0);
    });


    it('aplica el radio predeterminado de 5 km', async () => {
        redisMock.geosearch.mockResolvedValue([]);

        // ACT
        const respuesta = await request(app)
            .get('/api/v1/conductores/cercanos')
            .query({
                origen_latitud: '-27.451',
                origen_longitud: '-58.986',
                tipo_vehiculo: 'AUTO'
            });
        //-----

        expect(respuesta.status).toBe(200);

        expect(respuesta.body.conductores).toEqual([]);
        expect(respuesta.body.radio_aplicado_km).toBe(5);

        expect(redisMock.geosearch).toHaveBeenCalledWith(
            'conductores_geo',
            'FROMLONLAT', -58.986, -27.451,
            'BYRADIUS', 5, 'km',
            'ASC', 'WITHDIST'
        );
    });

    it('devuelve 400 si faltan los parámetros obligatorios', async () => {
        // ACT
        const respuesta = await request(app)
            .get('/api/v1/conductores/cercanos');
        //-----

        // Según el contrato, origen_latitud, origen_longitud y tipo_vehiculo son obligatorios
        expect(respuesta.status).toBe(400);
        expect(respuesta.headers['content-type']).toContain('application/problem+json');
        expect(respuesta.body).toMatchObject({
            status: 400,
            title: 'Solicitud inválida',
            detail: 'El parámetro origen_latitud es obligatorio.'
        });

        expect(redisMock.geosearch).not.toHaveBeenCalled();
    });

    it('no encuentra conductores(respuesta[])', async () => {
        redisMock.geosearch.mockResolvedValue([]);

        // ACT
        const respuesta = await request(app)
            .get('/api/v1/conductores/cercanos')
            .query({
                origen_latitud: '-27.451',
                origen_longitud: '-58.986',
                tipo_vehiculo: 'AUTO'
            });
        //-----

        expect(respuesta.status).toBe(200);
        expect(respuesta.body.conductores).toEqual([]);
    });


    it('Debe devolver 500 si falla la búsqueda geoespacial en Redis', async () => {
        redisMock.geosearch.mockRejectedValue(undefined);

        // ACT
        const respuesta = await request(app)
            .get('/api/v1/conductores/cercanos')
            .query({
                origen_latitud: '-27.451',
                origen_longitud: '-58.986',
                tipo_vehiculo: 'AUTO'
            });
        //-----

        expect(respuesta.status).toBe(500);

        // Formato de error RFC 7807 (Problem Details), sin detalles internos
        expect(respuesta.headers['content-type']).toContain('application/problem+json');
        expect(respuesta.body).toMatchObject({
            status: 500,
            title: 'Error interno',
            detail: 'No se pudo buscar conductores cercanos.'
        });
    });
});

// RESERVA TEMPORAL O LIBERACIÓN
// SALUD

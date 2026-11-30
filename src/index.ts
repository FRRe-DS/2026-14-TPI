import express from 'express';
import type { Request, Response } from 'express';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import swaggerUi from 'swagger-ui-express';
import YAML from 'yamljs';
import path from 'path';
import { fileURLToPath } from 'url';
import { performance } from 'node:perf_hooks';
import {
    cerrarObservabilidad, observarHttp, registrarBusquedaCercanos, registrarReserva,
    registrarUbicacion, trazarDb, trazarRedis
} from './observabilidad.js';
import { requestId } from './middleware/requestId.js';
import { autenticacion, autenticacionActiva } from './middleware/autenticacion.js';
import { sendProblem, logError, notFoundHandler, errorHandler } from './errors/problem.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(observarHttp);
app.use(requestId);
app.use(express.json());
app.use(express.static(path.join(__dirname, '../front')));

// Todas las rutas de negocio exigen JWT de M1 (si está configurado); /health y /docs quedan libres
app.use('/api/v1', autenticacion);

const PORT = Number(process.env.PORT) || 3000;
const DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5433/postgres";
const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

const UBICACION_TTL_SEGUNDOS =
    Number(process.env.UBICACION_TTL_SEGUNDOS) || 30;
const HOLD_DURACION_SEGUNDOS =
    Number(process.env.HOLD_DURACION_SEGUNDOS) || 600; // 10 minutos de reserva temporal según contrato

const M3_BASE_URL = process.env.M3_BASE_URL || "";
const M3_TIMEOUT_MS = Number(process.env.M3_TIMEOUT_MS) || 2000;
const IDEMPOTENCIA_TTL_SEGUNDOS =
    Number(process.env.IDEMPOTENCIA_TTL_SEGUNDOS) || 10800;

const RADIOS_BUSQUEDA_KM = [5, 6.5, 8, 9.5] as const;


// Conexiones a PostgreSQL (persistente) y Redis (efímero/geoespacial)
const pool = new Pool({ connectionString: DATABASE_URL });
const redisClient = new Redis(REDIS_URL);

// Cargar el archivo OpenAPI
const swaggerDocument = YAML.load(path.join(__dirname, '../contracts/openapi.yml'));

// ACTUALIZAR UBICACIÓN VIGENTE
app.put('/api/v1/conductores/:conductor_id/ubicacion', async (req: Request, res: Response): Promise<any> => {
    const conductor_id = String(req.params.conductor_id);
    const body = req.body || {};
    const latitud = Number(body.latitud);
    const longitud = Number(body.longitud);
    const rawTs = body.timestamp_ubicacion;
    const timestamp_ubicacion = typeof rawTs === 'string' ? rawTs : (Array.isArray(rawTs) ? String(rawTs[0]) : undefined);

        // Validar coordenadas
    if (
        typeof body.latitud !== 'number' || !Number.isFinite(latitud) ||
        latitud < -90 || latitud > 90
    ) {
        return sendProblem(req, res, {
            status: 400,
            title: 'Solicitud inválida',
            detail: 'latitud es obligatoria y debe ser un número entre -90 y 90.'
        });
    }

    if (
        typeof body.longitud !== 'number' || !Number.isFinite(longitud) ||
        longitud < -180 || longitud > 180
    ) {
        return sendProblem(req, res, {
            status: 400,
            title: 'Solicitud inválida',
            detail: 'longitud es obligatoria y debe ser un número entre -180 y 180.'
        });
    }

    // Validar timestamp_ubicacion (obligatorio, ISO 8601)
    const esIso =
        typeof timestamp_ubicacion === 'string' &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(timestamp_ubicacion) &&
        !Number.isNaN(Date.parse(timestamp_ubicacion));

    if (!esIso) {
        return sendProblem(req, res, {
            status: 400,
            title: 'Solicitud inválida',
            detail: 'timestamp_ubicacion es obligatorio y debe tener formato ISO 8601.'
        });
    }

    try {
        const ubicacionKey = `conductor:${conductor_id}:ubicacion`;
        
                // Leer la ubicación anterior antes de guardar
        const previa = await trazarRedis('HGETALL', () => redisClient.hgetall(ubicacionKey));
        const existia = Object.keys(previa).length > 0;

        if (existia && previa.timestamp_ubicacion) {
            const nuevoTs = Date.parse(timestamp_ubicacion as string);
            const viejoTs = Date.parse(previa.timestamp_ubicacion);

            // Paquete atrasado: no sobreescribir
            if (nuevoTs < viejoTs) {
                return sendProblem(req, res, {
                    status: 409,
                    title: 'Conflicto de ubicación',
                    detail: 'La ubicación recibida es más antigua que la vigente.',
                    code: 'UBICACION_ATRASADA'
                });
            }

            // Mismo timestamp con coordenadas distintas
            if (
                nuevoTs === viejoTs &&
                (Number(previa.latitud) !== latitud || Number(previa.longitud) !== longitud)
            ) {
                return sendProblem(req, res, {
                    status: 409,
                    title: 'Conflicto de ubicación',
                    detail: 'Ya existe una ubicación con el mismo timestamp y coordenadas distintas.',
                    code: 'UBICACION_CONFLICTO'
                });
            }
        }

        const recibida_en = new Date().toISOString();
        const expira_en = new Date(Date.now() + UBICACION_TTL_SEGUNDOS * 1000).toISOString();

        // Guardado atómico: hash de ubicación + TTL + índice geoespacial
        const resultadoTx = await trazarRedis('MULTI', () => redisClient
            .multi()
            .hset(ubicacionKey, {
                latitud: String(latitud),
                longitud: String(longitud),
                timestamp_ubicacion: timestamp_ubicacion as string,
                recibida_en
            })
            .expire(ubicacionKey, UBICACION_TTL_SEGUNDOS)
            .geoadd('conductores_geo', longitud, latitud, conductor_id)
            .exec());

        if (!resultadoTx || resultadoTx.some(([err]) => err)) {
            throw new Error('Falló la transacción de ubicación en Redis');
        }
        registrarUbicacion();

        return res.status(existia ? 200 : 201).json({
            conductor_id,
            timestamp_ubicacion: timestamp_ubicacion as string,
            recibida_en,
            vigente: true,
            expira_en
        });
    } catch (error) {
    logError(req, error);
    return sendProblem(req, res, {
        status: 500,
        title: 'Error interno',
        detail: 'No se pudo actualizar la ubicación.',
        });
    }
});


// ACTUALIZAR ESTADO OPERATIVO
app.put('/api/v1/conductores/:conductor_id/estado-operativo', async (req: Request, res: Response): Promise<any> => {
    const conductor_id = String(req.params.conductor_id);
    const body = req.body || {};
    const event_id = String(body.event_id || '');
    const connected = Boolean(body.connected);
    const available = Boolean(body.available);

    try {
        const availableEfectivo = connected ? available : false;

        // Consultar tipo de vehículo desde PostgreSQL
        let tipoVehiculo = "AUTO";
        const consultaTipo = "SELECT tipo_vehiculo FROM m4.conductor WHERE id = $1";
        const dbResult = await trazarDb('SELECT', 'm4.conductor', consultaTipo, () => pool.query(consultaTipo, [conductor_id]));
        if (dbResult.rows.length > 0) {
            tipoVehiculo = String(dbResult.rows[0].tipo_vehiculo || "AUTO");
        }

        const setDisponibles = `conductores:disponibles:${tipoVehiculo}`;

        if (connected && availableEfectivo) {
            await trazarRedis('SADD', () => redisClient.sadd(setDisponibles, conductor_id));
        } else {
            await trazarRedis('SREM', () => redisClient.srem(setDisponibles, conductor_id));
        }

        const recibido_en = new Date().toISOString();
        return res.status(200).json({
            conductor_id,
            event_id,
            connected,
            available: availableEfectivo,
            recibido_en
        });
    } catch (error) {
    logError(req, error);
    return sendProblem(req, res, {
        status: 500,
        title: 'Error interno',
        detail: 'No se pudo actualizar el estado operativo.',
    });
}
});


// BUSCAR CONDUCTORES CERCANOS
app.get('/api/v1/conductores/cercanos', async (req: Request, res: Response): Promise<any> => {
    const qLat = req.query.origen_latitud;
    const qLon = req.query.origen_longitud;
    const qTipo = req.query.tipo_vehiculo;
    const qLimite = req.query.limite;

    // Los tres parámetros son obligatorios y deben llegar como valores simples.
    if (typeof qLat !== 'string' || qLat.trim() === '') {
        return sendProblem(req, res, {
            status: 400,
            title: 'Solicitud inválida',
            detail: 'El parámetro origen_latitud es obligatorio.'
        });
    }

    if (typeof qLon !== 'string' || qLon.trim() === '') {
        return sendProblem(req, res, {
            status: 400,
            title: 'Solicitud inválida',
            detail: 'El parámetro origen_longitud es obligatorio.'
        });
    }

    if (typeof qTipo !== 'string' || qTipo.trim() === '') {
        return sendProblem(req, res, {
            status: 400,
            title: 'Solicitud inválida',
            detail: 'El parámetro tipo_vehiculo es obligatorio.'
        });
    }

    const origenLat = Number(qLat);
    if (!Number.isFinite(origenLat) || origenLat < -90 || origenLat > 90) {
        return sendProblem(req, res, {
            status: 400,
            title: 'Solicitud inválida',
            detail: 'origen_latitud debe ser un número entre -90 y 90.'
        });
    }

    const origenLon = Number(qLon);
    if (!Number.isFinite(origenLon) || origenLon < -180 || origenLon > 180) {
        return sendProblem(req, res, {
            status: 400,
            title: 'Solicitud inválida',
            detail: 'origen_longitud debe ser un número entre -180 y 180.'
        });
    }

    const tipoVehiculo = qTipo.trim().toUpperCase();
    if (tipoVehiculo !== 'AUTO' && tipoVehiculo !== 'MOTO') {
        return sendProblem(req, res, {
            status: 400,
            title: 'Solicitud inválida',
            detail: 'tipo_vehiculo debe ser AUTO o MOTO.'
        });
    }

    let limite = 20;
    if (qLimite !== undefined) {
        if (typeof qLimite !== 'string' || qLimite.trim() === '') {
            return sendProblem(req, res, {
                status: 400,
                title: 'Solicitud inválida',
                detail: 'limite debe ser un número entero entre 1 y 100.'
            });
        }

        const limiteRecibido = Number(qLimite);
        if (!Number.isInteger(limiteRecibido) || limiteRecibido < 1 || limiteRecibido > 100) {
            return sendProblem(req, res, {
                status: 400,
                title: 'Solicitud inválida',
                detail: 'limite debe ser un número entero entre 1 y 100.'
            });
        }

        limite = limiteRecibido;
    }

    const radioKm = RADIOS_BUSQUEDA_KM[0];


    const inicioBusqueda = performance.now();
    try {
        // Búsqueda geoespacial en Redis ordenada por distancia ascendente
        const resultados: any = await trazarRedis('GEOSEARCH', () => redisClient.geosearch(
            'conductores_geo',
            'FROMLONLAT', origenLon, origenLat,
            'BYRADIUS', radioKm, 'km',
            'ASC', 'WITHDIST'
        ));

        const setDisponibles = `conductores:disponibles:${tipoVehiculo}`;
        const conductores: Array<{
            conductor_id: string;
            distancia_origen_km: number;
            eta_retiro_minutos: number;
            tipo_vehiculo: string;
        }> = [];

        if (Array.isArray(resultados)) {
            for (const item of resultados) {
                const conductorId = String(item[0]);
                const distancia = parseFloat(String(item[1]));

                // Validar que esté activo (TTL vigente), disponible en el set y sin reserva temporal
                const isActivo = await trazarRedis('EXISTS', () => redisClient.exists(`conductor:${conductorId}:activo`));
                const isDisponible = await trazarRedis('SISMEMBER', () => redisClient.sismember(setDisponibles, conductorId));
                const isReservado = await trazarRedis('EXISTS', () => redisClient.exists(`conductor:${conductorId}:reserva`));

                if (isActivo && isDisponible && !isReservado) {
                    conductores.push({
                        conductor_id: conductorId,
                        distancia_origen_km: Number(distancia.toFixed(2)),
                        eta_retiro_minutos: Math.max(1, Math.round(distancia * 3)),
                        tipo_vehiculo: tipoVehiculo
                    });
                }
            }
        }

        res.setHeader('Cache-Control', 'no-store');

        return res.status(200).json({
            conductores: conductores.slice(0, limite),
            radio_aplicado_km: radioKm,
            generado_en: new Date().toISOString()
        });
    } catch (error) {
    logError(req, error);
    return sendProblem(req, res, {
        status: 500,
        title: 'Error interno',
        detail: 'No se pudo buscar conductores cercanos.',
    });
    } finally {
        registrarBusquedaCercanos(inicioBusqueda);
    }
});


// RESERVA TEMPORAL O LIBERACIÓN
app.post('/api/v1/conductores/:conductor_id/reserva', async (req: Request, res: Response): Promise<any> => {
    const conductor_id = String(req.params.conductor_id);
    const body = req.body || {};
    const rawEstado = body.estado_temporal;
    const rawSol = body.solicitud_id;

    const estado_temporal = typeof rawEstado === 'string' ? rawEstado : (Array.isArray(rawEstado) ? String(rawEstado[0]) : '');
    const solicitud_id = typeof rawSol === 'string' ? rawSol : (Array.isArray(rawSol) ? String(rawSol[0]) : String(rawSol ?? ''));

    const reservaKey = `conductor:${conductor_id}:reserva`;
    const setAuto = 'conductores:disponibles:AUTO';
    const setMoto = 'conductores:disponibles:MOTO';

    try {
        if (estado_temporal === 'RESERVADO') {
            // SET NX con expiración de 10 minutos (atómico)
            const result = await trazarRedis('SET', () => redisClient.set(reservaKey, solicitud_id, 'EX', HOLD_DURACION_SEGUNDOS, 'NX'));
            let repetida = false;
            if (!result) {
                const currentHolder = await trazarRedis('GET', () => redisClient.get(reservaKey));
                if (currentHolder && currentHolder !== solicitud_id) {
                    registrarReserva('conflicto');
                    return sendProblem(req, res, {
                        status: 409,
                        type: '/errores/conductor-reservado',
                        title: 'Conductor no disponible para reserva',
                        detail: 'El conductor ya está reservado por otra solicitud.',
                        code: 'CONDUCTOR_RESERVADO',
                    });
                }
                repetida = currentHolder === solicitud_id;
            }
            // Retirar temporalmente de disponibles
            await trazarRedis('SREM', () => redisClient.srem(setAuto, conductor_id));
            await trazarRedis('SREM', () => redisClient.srem(setMoto, conductor_id));
            if (result) registrarReserva('creada');
            else if (repetida) registrarReserva('idempotente');

        } else if (estado_temporal === 'LIBERADO') {
            const currentHolder = await trazarRedis('GET', () => redisClient.get(reservaKey));
            if (currentHolder && currentHolder !== solicitud_id) {
                registrarReserva('conflicto');
                return sendProblem(req, res, {
                    status: 409,
                    type: '/errores/conflicto-reserva',
                    title: 'Conflicto al liberar',
                    detail: 'La solicitud_id no coincide con la reserva actual.',
                    code: 'SOLICITUD_NO_COINCIDE',
                });
            }
            const eliminadas = await trazarRedis('DEL', () => redisClient.del(reservaKey));
            if (eliminadas > 0) registrarReserva('liberada');
        }

        const actualizado_en = new Date().toISOString();
        const expira_en = new Date(Date.now() + HOLD_DURACION_SEGUNDOS * 1000).toISOString();

        return res.status(200).json({
            conductor_id,
            solicitud_id,
            estado_temporal,
            actualizado_en,
            expira_en,
            idempotente: false
        });
    } catch (error) {
    logError(req, error);
    return sendProblem(req, res, {
        status: 500,
        title: 'Error interno',
        detail: 'No se pudo realizar la reserva',
    });
}
});


// ESTIMACIÓN DE RUTAS
app.get('/api/v1/rutas/estimacion', (req: Request, res: Response) => {
    return res.status(200).json({
        distancia_estimada_km: 6.8,
        eta_minutos: 18,
        calculado_en: new Date().toISOString(),
        fuente: 'estimacion_local'
    });
});


// GEOCODIFICACIÓN
app.post('/api/v1/geocodificaciones', (req: Request, res: Response) => {
    const body = req.body || {};
    const direccion = String(body.direccion || '');
    const localidad = String(body.localidad || 'Resistencia');
    const pais = String(body.pais || '');
    return res.status(200).json({
        coincidencias: [
            {
                latitud: -27.4511,
                longitud: -58.9867,
                etiqueta: `${direccion}, ${localidad}, ${pais}`,
                confianza: 0.95
            }
        ]
    });
});

// ENDPOINTS DE SALUD 
app.get('/health/live', (req: Request, res: Response) => {
    return res.status(200).json({ status: 'UP' });
});

app.get('/health/ready', async (req: Request, res: Response): Promise<any> => {
    try {
        await redisClient.ping();
        return res.status(200).json({ status: 'READY' });
    } catch (e) {
    logError(req, e);
    return sendProblem(req, res, {
        status: 503,
        title: 'Servicio no disponible',
        detail: 'La instancia no está lista para atender solicitudes.',
    });
}
});

//ENDPOINT HTML
app.get('/api/v1/conductores', async (req: Request, res: Response): Promise<any> => {
    try {
        // Obtener conductores disponibles por tipo de vehículo
        const [autos, motos] = await Promise.all([
            trazarRedis('SMEMBERS', () => redisClient.smembers('conductores:disponibles:AUTO')),
            trazarRedis('SMEMBERS', () => redisClient.smembers('conductores:disponibles:MOTO'))
        ]);
        
        const candidatos = [
            ...autos.map(id => ({ id, tipo: 'AUTO' })),
            ...motos.map(id => ({ id, tipo: 'MOTO' }))
        ];
        
        if (candidatos.length === 0) {
            return res.status(200).json({
                conductores: [],
                generado_en: new Date().toISOString()
            });
        }

        const pipe = redisClient.pipeline();
        for (const c of candidatos) {
            pipe.exists(`conductor:${c.id}:activo`);
            pipe.exists(`conductor:${c.id}:reserva`);
            pipe.geopos('conductores_geo', c.id);
        }

        const resultados = await trazarRedis('PIPELINE', () => pipe.exec()) ?? [];

        const conductores: Array<{
            conductor_id: string;
            tipo_vehiculo: string;
            longitud: number;
            latitud: number;
        }> = [];

        for (let i = 0; i < candidatos.length; i++) {
            const activo = resultados[i * 3]?.[1] === 1;
            const reservado = resultados[i * 3 + 1]?.[1] === 1;
            const posicion = resultados[i * 3 + 2]?.[1] as any[] | null;

            // Validar disponibilidad y ubicación
            if (!activo || reservado || !posicion?.[0]) continue;

            const ubicacion = posicion[0];

            conductores.push({
                conductor_id: candidatos[i].id,
                tipo_vehiculo: candidatos[i].tipo,
                longitud: parseFloat(ubicacion[0]),
                latitud: parseFloat(ubicacion[1])
            });
        }

        return res.status(200).json({
            conductores,
            generado_en: new Date().toISOString()
        });
    } catch (error) {
        logError(req, error);
        return sendProblem(req, res, {
            status: 500,
            title: 'Error interno',
            detail: 'No se pudo listar los conductores.',
        });
    }
});

// Montar la interfaz de Swagger
app.use('/docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
app.use(notFoundHandler);
app.use(errorHandler);

// Inicialización del servidor
if (process.env.NODE_ENV !== 'test') {
    const servidor = app.listen(PORT, () => {
        console.log(`[M4] Servidor TypeScript ejecutándose en el puerto ${PORT}`);
        if (!autenticacionActiva()) {
            console.warn('[M4] Autenticación JWT DESACTIVADA: falta configurar JWT_SECRETO o JWT_JWKS_URL');
        }
    });
    const detener = () => servidor.close(() => {
        void cerrarObservabilidad().catch(() => {
            console.warn('[M4] No se pudo cerrar OpenTelemetry correctamente');
        }).finally(() => process.exit());
    });
    process.once('SIGTERM', detener);
    process.once('SIGINT', detener);
}

export { app };

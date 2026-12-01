import express from 'express';
import type { Request, Response } from 'express';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import swaggerUi from 'swagger-ui-express';
import YAML from 'yamljs';
import path from 'path';
import { fileURLToPath } from 'url';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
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

    try {
        const ubicacionKey = `conductor:${conductor_id}:ubicacion`;
        const activoKey = `conductor:${conductor_id}:activo`;

        // Guardar hash de ubicación, agregar a índice geoespacial y marcar activo con TTL
        await trazarRedis('HSET', () => redisClient.hset(ubicacionKey, {
            latitud: String(latitud),
            longitud: String(longitud),
            timestamp_ubicacion: timestamp_ubicacion || new Date().toISOString()
        }));

        await trazarRedis('GEOADD', () => redisClient.geoadd('conductores_geo', longitud, latitud, conductor_id));
        await trazarRedis('SET', () => redisClient.set(activoKey, '1', 'EX', UBICACION_TTL_SEGUNDOS));
        registrarUbicacion();

        const recibida_en = new Date().toISOString();
        const expira_en = new Date(Date.now() + UBICACION_TTL_SEGUNDOS * 1000).toISOString();

        return res.status(200).json({
            conductor_id,
            timestamp_ubicacion: timestamp_ubicacion || recibida_en,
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
// M3 informa si el conductor está conectado y disponible. El estado se guarda en el hash
// conductor:{id}:estado (ya no en los sets conductores:disponibles:{tipo}). La habilitación
// y el tipo de vehículo los consulta GET /conductores/cercanos a M3, no esta ruta.
const CAMPOS_ESTADO_OPERATIVO = new Set(['event_id', 'connected', 'available', 'timestamp_evento']);
const FORMATO_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// ISO 8601 con zona horaria (Z o ±hh:mm), por ejemplo 2026-10-22T15:04:05Z
const FORMATO_FECHA_HORA = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function esFechaHoraValida(valor: unknown): valor is string {
    return typeof valor === 'string' && FORMATO_FECHA_HORA.test(valor) && Number.isFinite(Date.parse(valor));
}

function validarEstadoOperativo(body: any): string | null {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return 'El cuerpo debe ser un objeto JSON.';
    const ajeno = Object.keys(body).find(campo => !CAMPOS_ESTADO_OPERATIVO.has(campo));
    if (ajeno) return `El campo ${ajeno} no está permitido.`;
    if (typeof body.connected !== 'boolean') return 'connected es obligatorio y debe ser true o false.';
    if (typeof body.available !== 'boolean') return 'available es obligatorio y debe ser true o false.';
    if (body.event_id !== undefined && (typeof body.event_id !== 'string' || !FORMATO_UUID.test(body.event_id))) {
        return 'event_id debe ser un UUID.';
    }
    if (body.timestamp_evento !== undefined && !esFechaHoraValida(body.timestamp_evento)) {
        return 'timestamp_evento debe ser una fecha y hora ISO 8601 con zona horaria.';
    }
    return null;
}

app.put('/api/v1/conductores/:conductor_id/estado-operativo', async (req: Request, res: Response): Promise<any> => {
    const conductor_id = String(req.params.conductor_id);
    const body = req.body;

    const invalido = validarEstadoOperativo(body);
    if (invalido) {
        return sendProblem(req, res, {
            status: 400,
            title: 'Solicitud inválida',
            detail: invalido,
        });
    }

    const event_id: string | undefined = body.event_id;
    const connected: boolean = body.connected;
    // Si connected es false, se guarda available=false aunque el body diga true (contrato)
    const available: boolean = connected ? body.available : false;

    const estadoKey = `conductor:${conductor_id}:estado`;
    const eventoKey = event_id ? `conductor:${conductor_id}:evento:${event_id}` : null;
    // Huella del contenido del evento: permite saber si un event_id repetido trae el mismo body
    const huella = createHash('sha256')
        .update(JSON.stringify([body.connected, body.available, body.timestamp_evento ?? null]))
        .digest('hex');

    try {
        // Idempotencia: el mismo event_id con el mismo body devuelve la respuesta original sin reprocesar
        if (eventoKey) {
            const previo = await trazarRedis('GET', () => redisClient.get(eventoKey));
            if (previo) {
                const registrado = JSON.parse(previo);
                if (registrado.huella !== huella) {
                    return sendProblem(req, res, {
                        status: 422,
                        title: 'Solicitud no procesable',
                        detail: 'El event_id ya se usó con un contenido distinto.',
                        code: 'EVENT_ID_REUTILIZADO',
                    });
                }
                return res.status(registrado.status).json(registrado.respuesta);
            }
        }

        const recibido_en = new Date().toISOString();
        // Si M3 no informa timestamp_evento, se usa la hora de recepción
        const timestamp_evento = body.timestamp_evento ? new Date(body.timestamp_evento).toISOString() : recibido_en;

        // Control de orden: un evento más viejo que el estado vigente no lo sobreescribe
        const vigente = await trazarRedis('HGETALL', () => redisClient.hgetall(estadoKey));
        const existe = Boolean(vigente && Object.keys(vigente).length > 0);
        if (existe && vigente.timestamp_evento && Date.parse(timestamp_evento) < Date.parse(vigente.timestamp_evento)) {
            return sendProblem(req, res, {
                status: 409,
                title: 'Evento fuera de orden',
                detail: 'El evento es anterior al estado operativo vigente del conductor.',
                code: 'EVENTO_FUERA_DE_ORDEN',
            });
        }

        await trazarRedis('HSET', () => redisClient.hset(estadoKey, {
            connected: String(connected),
            available: String(available),
            event_id: event_id ?? '',
            timestamp_evento,
            recibido_en,
        }));

        // 201 si es la primera proyección operativa del conductor; 200 si reemplaza una existente
        const status = existe ? 200 : 201;
        const respuesta = {
            conductor_id,
            ...(event_id && { event_id }),
            connected,
            available,
            ...(body.timestamp_evento && { actualizado_en: timestamp_evento }),
            recibido_en,
        };

        if (eventoKey) {
            await trazarRedis('SET', () => redisClient.set(
                eventoKey, JSON.stringify({ huella, status, respuesta }), 'EX', IDEMPOTENCIA_TTL_SEGUNDOS
            ));
        }

        return res.status(status).json(respuesta);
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
        const radiosBusqueda = [5, 6.5, 8, 9.5];
        let radioKm = radiosBusqueda[radiosBusqueda.length - 1];

        // Evita revisar dos veces al mismo conductor si se amplía el radio
        const idsRevisados = new Set<string>();

        const conductores: Array<{
        conductor_id: string;
        distancia_origen_km: number;
        eta_retiro_minutos: number;
        tipo_vehiculo: string;
    }> = [];

    // radios progresivos
    for (const radioActual of radiosBusqueda) {
    radioKm = radioActual;

    const resultados: any = await trazarRedis('GEOSEARCH', () =>
      redisClient.geosearch(
        'conductores_geo',
        'FROMLONLAT',
        origenLon,
        origenLat,
        'BYRADIUS',
        radioKm,
        'km',
        'ASC',
        'WITHDIST'
      )
    );

    if (!Array.isArray(resultados) || resultados.length === 0) {
      continue;
    }

    // conductores que todavia no evaluamos en un radio menor
    const candidatosNuevos: Array<{ conductorId: string; distancia: number }> = [];
    for (const item of resultados) {
      const conductorId = String(item[0]);
      const distancia = parseFloat(String(item[1]));

      if (!idsRevisados.has(conductorId) && !Number.isNaN(distancia)) {
        idsRevisados.add(conductorId);
        candidatosNuevos.push({ conductorId, distancia });
      }
    }

    if (candidatosNuevos.length === 0) {
      continue;
    }

    // cola de todas las consultas y mandamos en un solo viaje
    const pipe = redisClient.pipeline();

    for (const cand of candidatosNuevos) {
      pipe.exists(`conductor:${cand.conductorId}:ubicacion`);

      pipe.hgetall(`conductor:${cand.conductorId}:estado`);

      pipe.exists(`conductor:${cand.conductorId}:reserva`);
    }

    const resultadosPipe = await trazarRedis('PIPELINE', () => pipe.exec());

    const idsVencidos: string[] = [];

    for (let i = 0; i < candidatosNuevos.length; i++) {
      const cand = candidatosNuevos[i];
      const base = i * 3;

      const [errUbic, existeUbic] = resultadosPipe?.[base] ?? [null, 0];
      const [errEstado, estadoHash] = resultadosPipe?.[base + 1] ?? [null, {}];
      const [errReserva, existeReserva] = resultadosPipe?.[base + 2] ?? [null, 0];

      if (errUbic || errEstado || errReserva) {
        continue;
      }

      const ubicacionVigente = Number(existeUbic) === 1;
  if (!ubicacionVigente) {
    idsVencidos.push(cand.conductorId);
    continue; // No es candidato válido; ya quedó anotado para borrarlo de conductores:geo
  }

  const estado = (estadoHash ?? {}) as Record<string, string>;
  const estaConectado = estado.connected === 'true';
  const estaDisponible = estado.available === 'true';
  const estaReservado = Number(existeReserva) === 1;

  if (estaConectado && estaDisponible && !estaReservado) {
    const etaMinutos = Math.max(1, Math.round(cand.distancia * 3));

    conductores.push({
      conductor_id: cand.conductorId,
      distancia_origen_km: cand.distancia,
      eta_retiro_minutos: etaMinutos,
      tipo_vehiculo: String(tipoVehiculo),
    });
  }
}

// Limpieza perezosa: si hubo conductores con TTL vencido, los sacamos de conductores:geo
if (idsVencidos.length > 0) {
  await trazarRedis('ZREM', () =>
    redisClient.zrem("conductores_geo", ...idsVencidos)
  );
}

    // si se encuentran candidatos en este radio, cortamos el for
    if (conductores.length > 0) {
      break;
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
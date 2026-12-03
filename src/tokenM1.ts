// Token de M4 para llamar a otros módulos (hoy, a M3) en nombre propio.
// M1 (Keycloak) lo emite con el flujo client credentials: M4 se identifica con su
// client_id y client_secret, sin usuario. El token se cachea y se renueva un poco
// antes de que venza (según expires_in), así no se le pide uno a Keycloak en cada consulta.
//
// Configuración (variables de entorno):
//   M1_TOKEN_URL      -> endpoint de tokens del realm (…/protocol/openid-connect/token)
//   M1_CLIENT_ID      -> client de M4 en Keycloak
//   M1_CLIENT_SECRET  -> secreto de ese client (NUNCA se loguea ni va en la URL)
//   M1_TIMEOUT_MS     -> opcional, timeout del pedido a Keycloak (2000 ms por defecto)
// Si falta alguna de las tres primeras, obtenerTokenM1() devuelve null y M4 llama a M3
// sin Authorization, como antes (simulador de M3 y CI).

const VARIABLES_REQUERIDAS = ['M1_TOKEN_URL', 'M1_CLIENT_ID', 'M1_CLIENT_SECRET'] as const;

// Margen para renovar antes del vencimiento: 30 s, o la mitad de la vida del token si dura menos de 1 min
const MARGEN_MAXIMO_MS = 30_000;
// Si Keycloak no informa expires_in, se asume una vida corta
const VIDA_POR_DEFECTO_S = 60;

export class TokenM1Error extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'TokenM1Error';
    }
}

interface TokenCacheado {
    token: string;
    renovarEn: number;
    // Identifica la configuración con la que se pidió (si cambia, el token no sirve)
    clave: string;
}

let cache: TokenCacheado | null = null;
// Pedido a Keycloak en curso: los pedidos simultáneos esperan este mismo en lugar de pedir otro
let pedidoEnCurso: Promise<string> | null = null;

// Se lee en cada llamada para que los tests puedan cambiar la configuración
function leerConfiguracion() {
    return {
        url: process.env.M1_TOKEN_URL?.trim() || '',
        clientId: process.env.M1_CLIENT_ID?.trim() || '',
        secreto: process.env.M1_CLIENT_SECRET?.trim() || '',
        timeoutMs: Number(process.env.M1_TIMEOUT_MS) || 2000,
    };
}

// Nombres (nunca valores) de las variables que faltan
export function variablesTokenM1Faltantes(): string[] {
    return VARIABLES_REQUERIDAS.filter((nombre) => !process.env[nombre]?.trim());
}

export function tokenM1Configurado(): boolean {
    return variablesTokenM1Faltantes().length === 0;
}

// Algunas variables cargadas y otras no: casi seguro un error de configuración (M4 avisa al arrancar)
export function configuracionTokenM1Incompleta(): boolean {
    const faltantes = variablesTokenM1Faltantes().length;
    return faltantes > 0 && faltantes < VARIABLES_REQUERIDAS.length;
}

async function pedirTokenAKeycloak(): Promise<string> {
    const { url, clientId, secreto, timeoutMs } = leerConfiguracion();

    let respuesta: Response;
    try {
        // El secreto viaja solo en el cuerpo del POST (form urlencoded), nunca en la URL
        respuesta = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                Accept: 'application/json',
            },
            body: new URLSearchParams({
                grant_type: 'client_credentials',
                client_id: clientId,
                client_secret: secreto,
            }),
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (error) {
        // Solo el tipo de error (TimeoutError, TypeError...): nada que pueda incluir datos del pedido
        const tipo = error instanceof Error ? error.name : 'Error';
        throw new TokenM1Error(`No se pudo contactar a M1 para obtener el token (${tipo}).`);
    }

    let datos: unknown = null;
    try {
        datos = await respuesta.json();
    } catch {
        datos = null;
    }
    const cuerpo = (datos && typeof datos === 'object' ? datos : {}) as Record<string, unknown>;

    if (!respuesta.ok) {
        // Del cuerpo de error solo se usa el código OAuth (p. ej. "unauthorized_client"), sanitizado
        const codigo = typeof cuerpo.error === 'string' && /^[a-z_]{1,50}$/.test(cuerpo.error)
            ? ` (${cuerpo.error})`
            : '';
        throw new TokenM1Error(`M1 respondió HTTP ${respuesta.status}${codigo} al pedir el token.`);
    }

    const token = cuerpo.access_token;
    if (typeof token !== 'string' || token.length === 0) {
        throw new TokenM1Error('M1 devolvió una respuesta sin access_token.');
    }

    const vidaS = typeof cuerpo.expires_in === 'number' && cuerpo.expires_in > 0
        ? cuerpo.expires_in
        : VIDA_POR_DEFECTO_S;
    const vidaMs = vidaS * 1000;
    const margenMs = Math.min(MARGEN_MAXIMO_MS, vidaMs / 2);

    cache = {
        token,
        renovarEn: Date.now() + vidaMs - margenMs,
        clave: `${url}|${clientId}`,
    };
    console.info(`[M4] Token de M1 obtenido para llamar a M3 (vence en ${vidaS} s)`);

    return token;
}

// Devuelve el token vigente (cacheado o nuevo), o null si no está configurado.
// Lanza TokenM1Error si Keycloak no lo entrega.
export async function obtenerTokenM1(): Promise<string | null> {
    if (!tokenM1Configurado()) return null;

    const { url, clientId } = leerConfiguracion();
    if (cache && cache.clave === `${url}|${clientId}` && Date.now() < cache.renovarEn) {
        return cache.token;
    }

    if (!pedidoEnCurso) {
        pedidoEnCurso = pedirTokenAKeycloak().finally(() => {
            pedidoEnCurso = null;
        });
    }
    return pedidoEnCurso;
}

// Para cuando el destino rechaza el token (401): lo descarta y pide otro.
// Solo descarta si el rechazado sigue siendo el cacheado; si otro pedido ya lo renovó,
// devuelve el nuevo sin volver a llamar a Keycloak.
export async function renovarTokenM1(tokenRechazado: string): Promise<string | null> {
    if (cache?.token === tokenRechazado) {
        cache = null;
    }
    return obtenerTokenM1();
}

// Solo para tests
export function reiniciarCacheTokenM1(): void {
    cache = null;
    pedidoEnCurso = null;
}

import { describe, it, expect } from 'vitest';
import { calcularRutaORS, geocodificarDireccionORS } from '../src/mapas.js';

const tieneApiKey = Boolean(process.env.ORS_API_KEY && process.env.ORS_API_KEY.trim().length > 10);

describe.runIf(tieneApiKey)('Prueba REAL contra servidor externo HeiGIT (api.heigit.org)', () => {
    it('Ruta real 1: Plaza 25 de Mayo -> UTN FRRe (Resistencia)', async () => {
        const res = await calcularRutaORS(-27.4511, -58.9867, -27.4514, -58.9790, 'AUTO');
        console.log('Respuesta real HeiGIT (Plaza -> UTN):', res);

        expect(res.fuente).toBe('openrouteservice');
        expect(res.distancia_estimada_km).toBeGreaterThanOrEqual(0.8);
        expect(res.distancia_estimada_km).toBeLessThanOrEqual(2.2);
        expect(res.eta_minutos).toBeGreaterThanOrEqual(1);
        expect(res.eta_minutos).toBeLessThanOrEqual(7);
    }, 10000);

    it('Ruta real 2: Plaza 25 de Mayo -> Shopping Sarmiento (Resistencia)', async () => {
        const res = await calcularRutaORS(-27.4511, -58.9867, -27.4368, -58.9698, 'AUTO');
        console.log('Respuesta real HeiGIT (Plaza -> Shopping):', res);

        expect(res.fuente).toBe('openrouteservice');
        expect(res.distancia_estimada_km).toBeGreaterThanOrEqual(2.3);
        expect(res.distancia_estimada_km).toBeLessThanOrEqual(3.5);
        expect(res.eta_minutos).toBeGreaterThanOrEqual(4);
        expect(res.eta_minutos).toBeLessThanOrEqual(9);
    }, 10000);

    it('Ruta real 3: Plaza 25 de Mayo -> Aeropuerto Internacional Resistencia (Ruta 11)', async () => {
        // Coordenada exacta sobre Ruta Nacional 11 en el acceso al aeropuerto
        const res = await calcularRutaORS(-27.4511, -58.9867, -27.4492, -59.0436, 'AUTO');
        console.log('Respuesta real HeiGIT (Plaza -> Aeropuerto):', res);

        expect(res.fuente).toBe('openrouteservice');
        expect(res.distancia_estimada_km).toBeGreaterThanOrEqual(6.5);
        expect(res.distancia_estimada_km).toBeLessThanOrEqual(11.5);
        expect(res.eta_minutos).toBeGreaterThanOrEqual(9);
        expect(res.eta_minutos).toBeLessThanOrEqual(18);
    }, 10000);

    it('Geocodificación real: "French 414, Resistencia, Argentina" en Pelias (HeiGIT)', async () => {
        const coincidencias = await geocodificarDireccionORS('French 414', 'Resistencia', 'Argentina');
        console.log('Respuesta real Pelias (French 414):', coincidencias);

        expect(coincidencias.length).toBeGreaterThan(0);
        expect(coincidencias[0].latitud).toBeCloseTo(-27.45, 1);
        expect(coincidencias[0].longitud).toBeCloseTo(-58.98, 1);
    }, 10000);
});
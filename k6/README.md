# Pruebas de carga con k6 (M4 – G14)

El script simula usuarios que recorren el flujo principal de M4:
**ubicación → estado operativo (disponible) → cercanos → reserva → estimación**.
Se basa en `e2e/flujo.py`. G14 no pide token.

- Cada recorrido usa un conductor nuevo, con coordenadas al azar alrededor de Resistencia.
- Cada usuario: subida de 30 s, tiempo sostenido (`DURACION`), bajada de 15 s y 1 s de espera entre recorridos.
- Umbrales: menos de 1 % de errores y p95 por debajo de 1 s.

## Cómo correrlo

Hace falta Docker; k6 corre en un contenedor (`grafana/k6`), no hay que instalarlo.

```bash
# Contra el ambiente local (deploy/compose.ambiente.yml levantado, puerto 3000)
./k6/correr.sh 50            # 50 usuarios, 1 minuto sostenido
./k6/correr.sh 500 2m        # 500 usuarios, 2 minutos

# Contra el servidor
./k6/correr.sh 100 1m -e API=http://<ip-del-servidor>
```

Cada corrida guarda el resumen en `k6/resultados/` (`.txt` legible y `.json`).

## Resultados (28/11/2026)

### En AWS

| Usuarios | Pedidos/s | Latencia p50 | Latencia p95 | Errores |
|---|---|---|---|---|
| 50 | 84 | 0,2 s | 0,6 s | 0 % |
| 100 | 74 | 0,2 s | 4,8 s | 0 % |

La latencia mínima (~180 ms) es la ida y vuelta de red hasta la región `us-east-2`. No se probó con 500 y 1000
usuarios en el servidor para no dejarlo fuera de servicio.

### En una compu local

| Usuarios | Pedidos/s | Latencia p95 | Errores |
|---|---|---|---|
| 50 | 93 | 1,3 s | 0 % |
| 100 | 77 | 4,9 s | 0 % |
| 500 | 45 | 38 s | 0 % |
| 1000 | 42 | 60 s | 10 % (timeouts en cercanos) |

## Hallazgos

1. **"Cercanos" es el cuello de botella.** Con unos 7.000 conductores cargados, una sola búsqueda tarda ~0,7 s sin
   carga, mientras que estimación tarda ~1 ms. Al subir los usuarios, los pedidos por segundo bajan en lugar de subir.
2. **Por qué:** `GEOSEARCH` devuelve todos los conductores del radio, sin límite (`COUNT`), y por cada uno se hacen
   3 consultas a Redis (`activo`, `disponibles`, `reserva`), una detrás de otra.
3. **El índice geográfico crece sin límite.** Cuando la ubicación de un conductor vence, el conductor sigue en
   `conductores_geo`; cada búsqueda recorre también a los vencidos.
4. **Posibles mejoras:** usar `COUNT` en `GEOSEARCH`, agrupar las consultas por candidato en un pipeline o
   `MULTI` de Redis, y sacar de `conductores_geo` a los conductores vencidos.

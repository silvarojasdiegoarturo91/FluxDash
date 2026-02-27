# FluxDash

API Redis con dos modos en paralelo:

- Modo `Upstash-like REST` (Bearer token, comandos Redis directos).
- Modo `Legacy Gateway` (`/admin/*` + `/kv/*` con API Key + HMAC).

## Capacidades Del Proyecto

### 1) API Compatible Con Estilo Upstash

- Ejecutar comandos Redis por URL:
  - `GET /get/foo`
  - `GET /set/foo/bar`
- Ejecutar comandos Redis por body:
  - `POST /` con body `["SET","foo","bar"]`
- Ejecutar pipeline:
  - `POST /pipeline` con body `[["SET","a","1"],["GET","a"]]`
- Ejecutar transacciones:
  - `POST /multi-exec` con body `[["SET","k","v"],["GET","k"]]`
- Soportar argumentos `string`, `number`, `boolean`, `null`, objetos:
  - `boolean` se convierte a `"1"` o `"0"`.
  - objetos se serializan a JSON string.
- Respuestas homogéneas:
  - comando simple: `{ "result": ... }` o `{ "error": "..." }`
  - pipeline/multi: `{ "result": [ { "result": ... } | { "error": "..." } ] }`

### 2) Autenticación Bearer Para Modo Upstash-like

- Token de lectura/escritura: `UPSTASH_REST_TOKEN` (o `UPSTASH_TOKEN`).
- Token read-only: `UPSTASH_READONLY_TOKEN` (o `UPSTASH_REST_READONLY_TOKEN`).
- Si no defines tokens, el modo Upstash-like queda abierto (útil solo en local).
- En `401` añade header `WWW-Authenticate: Bearer`.
- El token read-only solo permite comandos de lectura:
  - `ECHO`, `EXISTS`, `GET`, `HGET`, `HGETALL`, `HLEN`, `HKEYS`, `HMGET`, `HSTRLEN`, `HVALS`
  - `INFO`, `KEYS`, `LLEN`, `LRANGE`, `MGET`, `PING`, `PTTL`, `SCAN`
  - `SCARD`, `SISMEMBER`, `SMEMBERS`, `SRANDMEMBER`, `STRLEN`, `TIME`, `TTL`, `TYPE`
  - `ZCARD`, `ZCOUNT`, `ZRANGE`, `ZRANK`, `ZREVRANGE`, `ZREVRANK`, `ZSCORE`

### 3) Modo Legacy: Administración De Clientes

- Crear clientes con `apiKey` y `apiSecret`.
- Listar, consultar, actualizar y eliminar clientes.
- Rotar secreto (`rotate-secret`).
- Revocar y activar cliente (`revoke`, `activate`).
- Resetear rate limit por cliente.
- Persistir clientes en Redis (`client:*`) con TTL de 30 días.
- Cargar clientes desde Redis al iniciar el servicio.

Rutas admin:

| Método | Endpoint | Capacidad |
|---|---|---|
| GET | `/admin/info` | Estado del servicio, total de clientes, estado de Redis |
| POST | `/admin/clients` | Crear cliente |
| GET | `/admin/clients` | Listar clientes |
| GET | `/admin/clients/:apiKey` | Ver cliente |
| PUT | `/admin/clients/:apiKey` | Actualizar cliente |
| DELETE | `/admin/clients/:apiKey` | Eliminar cliente |
| POST | `/admin/clients/:apiKey/rotate-secret` | Rotar secret |
| POST | `/admin/clients/:apiKey/reset-rate-limit` | Reset rate-limit |
| POST | `/admin/clients/:apiKey/revoke` | Revocar cliente |
| POST | `/admin/clients/:apiKey/activate` | Activar cliente |

Auth admin requerida:

- `x-admin-user`
- `x-admin-pass`

### 4) Fase 2: KV Con HMAC + Namespacing Por `clientId`

- Aislamiento por tenant con prefijo:
  - `tenant:<clientId>:<key>`
- Endpoints KV implementados en Fase 2:

| Método | Endpoint | Capacidad |
|---|---|---|
| POST | `/kv/set` | Guardar valor (+ TTL opcional) |
| POST | `/kv/get` | Obtener valor |
| POST | `/kv/del` | Eliminar key |
| POST | `/kv/incr` | Incrementar por valor entero |
| POST | `/kv/ttl` | Consultar TTL |

Auth HMAC requerida para estos endpoints:

- `x-api-key`
- `x-ts` (timestamp unix ms)
- `x-signature` (`HMAC_SHA256(secret, ts + "." + bodyJSON)`)

Endpoint identidad de cliente:

| Método | Endpoint | Capacidad |
|---|---|---|
| GET | `/me` | Devuelve `clientId` resuelto desde `x-api-key` |

### 5) Rate Limiting Y Quota (Fase 2)

- Rate limit por minuto por `clientId`.
- Quota diaria por `clientId`.
- Headers de respuesta:
  - `X-RateLimit-Limit`
  - `X-RateLimit-Remaining`
  - `X-RateLimit-Reset`
  - `X-Quota-Limit`
  - `X-Quota-Remaining`
- Errores:
  - `429` cuando excede rate limit
  - `402` cuando excede quota

### 6) Fase 3: Pipeline Con Whitelist + Hardening

- Endpoint:
  - `POST /pipeline` (protegido por HMAC)
- Formato body:
  - `[["SET","k","v"],["INCRBY","k",1],["GET","k"]]`
- Namespacing automático por tenant:
  - cada key se transforma a `tenant:<clientId>:<key>`
- Whitelist de comandos permitidos (configurable):
  - `GET, SET, DEL, INCR, INCRBY, DECR, DECRBY, TTL, PTTL, EXPIRE, MGET`
- Hardening:
  - límite de tamaño de body HTTP (`HTTP_BODY_LIMIT`)
  - timeout global por request (`HTTP_REQUEST_TIMEOUT_MS`)
  - límites de pipeline:
    - `PIPELINE_MAX_COMMANDS`
    - `PIPELINE_MAX_ARGS_PER_COMMAND`
    - `PIPELINE_MAX_ARG_LENGTH`
    - `PIPELINE_TIMEOUT_MS`

### 7) Observabilidad (Fase 3)

- Logs JSON por request:
  - `requestId`, `method`, `path`, `status`, `durationMs`, `clientId`
- Header de trazabilidad:
  - `X-Request-Id`
- Métricas Prometheus:
  - endpoint `GET /metrics`
  - contadores de requests, errores, rate-limit, quota y timeouts

### 8) Salud Y Estado

- `GET /health` devuelve estado y timestamp.
- `GET /me` devuelve identidad autenticada por HMAC.
- `GET /metrics` expone métricas Prometheus.

### 9) Docker Compose Completo (Fase 3)

- `api` (FluxDash)
- `redis` (backend de datos)
- `prometheus` (scrape de `/metrics`)
- `grafana` (visualización)

Comando:

```bash
docker compose up -d --build
```

UIs:

- API: `http://localhost:3000`
- Prometheus: `http://localhost:9090`
- Grafana: `http://localhost:3001` (admin/admin)

### 10) Copia De Datos Hacia Upstash

Script: `npm run copy:upstash`

Capacidades:

- Copiar desde `SOURCE_REDIS_URL` (o `REDIS_URL`) hacia `UPSTASH_REDIS_URL`.
- Escaneo incremental con `SCAN` + patrón (`COPY_PATTERN`).
- Tamaño de batch configurable (`COPY_SCAN_COUNT`).
- Modo simulación (`COPY_DRY_RUN=true`).
- Preserva TTL (vía `PTTL` + `PEXPIRE`).
- Copia tipos:
  - `string`
  - `hash`
  - `list`
  - `set`
  - `zset`
- Reporte de progreso y resumen final (`scanned`, `copied`, `skipped`, `failed`).

## Variables De Entorno

| Variable | Uso |
|---|---|
| `REDIS_URL` | Redis backend principal |
| `UPSTASH_REDIS_URL` | Redis destino Upstash (y fallback de conexión principal) |
| `UPSTASH_REST_TOKEN` | Token full-access para modo Upstash-like |
| `UPSTASH_READONLY_TOKEN` | Token read-only para modo Upstash-like |
| `API_KEYS_STORE_PATH` | Ruta del almacén persistente de API keys |
| `HMAC_MAX_SKEW_MS` | Ventana máxima para timestamp HMAC |
| `HMAC_DEV_CLIENT_ID` | ClientId semilla de desarrollo |
| `HMAC_DEV_API_KEY` | API key semilla de desarrollo |
| `HMAC_DEV_API_SECRET` | API secret semilla de desarrollo |
| `HMAC_DEFAULT_RATE_LIMIT_PER_MIN` | Rate limit default por cliente/minuto |
| `HMAC_DEFAULT_QUOTA_PER_DAY` | Quota diaria default por cliente |
| `PIPELINE_WHITELIST` | Lista de comandos permitidos en `/pipeline` |
| `PIPELINE_MAX_COMMANDS` | Máximo de comandos por batch |
| `PIPELINE_MAX_ARGS_PER_COMMAND` | Máximo de argumentos por comando |
| `PIPELINE_MAX_ARG_LENGTH` | Longitud máxima por argumento string |
| `PIPELINE_TIMEOUT_MS` | Timeout de ejecución de pipeline |
| `HTTP_BODY_LIMIT` | Límite global de payload JSON |
| `HTTP_REQUEST_TIMEOUT_MS` | Timeout global por request HTTP |
| `SOURCE_REDIS_URL` | Origen para script de copia |
| `COPY_PATTERN` | Patrón de scan para copia (`*` por defecto) |
| `COPY_SCAN_COUNT` | Tamaño de lote para scan (default `500`) |
| `COPY_DRY_RUN` | Simulación de copia (`true/false`) |
| `PORT` | Puerto HTTP |
| `NODE_ENV` | Entorno (`development`, etc.) |
| `ADMIN_USER` | Usuario admin legacy |
| `ADMIN_PASS` | Password admin legacy |

## Scripts

| Script | Descripción |
|---|---|
| `npm run dev` | Ejecuta API en desarrollo con `nodemon + ts-node` |
| `npm run build` | Compila TypeScript a `dist/` |
| `npm run start` | Ejecuta build compilado |
| `npm run copy:upstash` | Copia datos a Upstash |
| `npm test` | Ejecuta tests (middleware + integración Redis) |
| `npm run lint` | Placeholder (sin linter real configurado) |

## Uso Rápido

1. Copiar variables:

```bash
cp .env.example .env
```

2. Levantar Redis local:

```bash
docker compose up -d --build
```

3. Ejecutar API:

```bash
npm run dev
```

4. Probar identidad HMAC:

```bash
curl -s http://localhost:3000/me \
  -H "x-api-key: $HMAC_DEV_API_KEY" \
  -H "x-ts: $(date +%s%3N)" \
  -H "x-signature: <firma_hmac_sha256>"
```

5. Probar pipeline de Fase 3:

```bash
curl -s -X POST http://localhost:3000/pipeline \
  -H "x-api-key: $HMAC_DEV_API_KEY" \
  -H "x-ts: <timestamp_ms>" \
  -H "x-signature: <firma_hmac_sha256>" \
  -H "Content-Type: application/json" \
  -d '[["SET","k","1"],["INCRBY","k",2],["GET","k"]]'
```

6. Ver métricas:

```bash
curl -s http://localhost:3000/metrics
```

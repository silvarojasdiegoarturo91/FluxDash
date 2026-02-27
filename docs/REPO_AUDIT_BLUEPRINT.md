# FluxDash Repo Audit + Blueprint

This blueprint was produced following the installed skill workflows:
- `security-ownership-map` (fallback mode: dependency blocked in this environment)
- `gh-fix-ci` (test hardening workflow adapted to local test suite)
- `doc` (documentation delivery)

## 1) Arquitectura actual

### Mapa de modulos/archivos

- `src/index.ts`
  - Bootstrap de Express.
  - Inicializa Redis (`ioredis`) y middlewares globales.
  - Monta rutas legacy (`/admin/*`, `/kv/*`) y rutas Upstash-like (`/`, `/pipeline`, `/multi-exec`).
- `src/upstash.ts`
  - Capa de compatibilidad REST para `@upstash/redis`.
  - Auth Bearer (`Authorization: Bearer <token>`).
  - Parseo de comandos, whitelist, pipeline/multi y formato de respuesta.
- `src/apikey-store.ts`
  - Store de API keys/tokens basado en archivo JSON (`data/api-keys.json`).
- `src/auth.ts`
  - Auth legacy HMAC/admin para endpoints heredados.
- `src/ratelimit.ts`
  - Rate-limiter basado en Redis para el modo legacy.
- `src/kv-v2.ts`, `src/pipeline-v2.ts`, `src/hmac-auth-middleware.ts`
  - Implementaciones HMAC/tenant-oriented de fases anteriores.
- `src/observability.ts`
  - Logging/metricas para request tracing.
- `tests/*.test.js`
  - Tests de HMAC, KV, pipeline y compatibilidad Upstash.

### Puntos de entrada (routes/controllers)

- Compatibilidad Upstash:
  - `POST /`
  - `POST /pipeline`
  - `POST /multi-exec`
- Operativas:
  - `GET /health`
  - `GET /metrics`
  - `GET /me`
- Legacy:
  - `GET/POST/PUT/DELETE /admin/*`
  - `POST /kv/*` (familia completa)

### Conexion a Redis / DB

- Backend de datos: Redis via `ioredis`.
- Conexion principal:
  - `REDIS_URL` (preferente)
  - fallback: `UPSTASH_REDIS_URL`
- Store de tokens:
  - archivo local JSON en `API_KEYS_STORE_PATH` (por defecto `./data/api-keys.json`).

### Partes faciles de refactorizar

- Separar app legacy y app compatibilidad en dos entrypoints (`legacy-app.ts`, `upstash-app.ts`).
- Migrar `src/index.ts` a composition-root mas pequeño (rutas por modulo).
- Unificar manejo de errores HTTP (actualmente hay caminos mixtos 200+error y 4xx/5xx).

### Riesgos de compatibilidad

- Coexistencia de rutas legacy y compatibilidad en el mismo proceso puede confundir contratos.
- Si se endurece whitelist sin versionado, clientes existentes pueden romper.
- Cambios en formato de pipeline (debe permanecer array plano para `@upstash/redis`).

## 2) Arquitectura objetivo (estilo Upstash MVP)

### Objetivo

Drop-in replacement para `Redis.fromEnv()` de `@upstash/redis`, sin HMAC:

- Entrada REST HTTP stateless.
- Auth Bearer token.
- Comandos por body array.
- Respuestas compatibles:
  - comando simple: `{ "result": ... }` o `{ "error": ... }`
  - pipeline/multi: `[{"result":...},{"error":...}]`

### Componentes target

- `api-compatible` (surface publica):
  - `POST /`, `POST /pipeline`, `POST /multi-exec`
  - auth Bearer + whitelist
- `redis-private`:
  - no expuesto publicamente en compose
- `token-store`:
  - `FileApiKeyStore` (MVP), migrable a DB posteriormente
- `observability`:
  - health, logs JSON, metrics

## 3) Plan de cambios por fases (concreto)

### Fase A: Auditoria y limpieza de superficie

1. Mantener contrato REST compatible como superficie primaria.
2. Documentar claramente endpoints legacy vs compatibles.
3. Preparar split opcional por flags (`ENABLE_LEGACY=true/false`).

### Fase B: Test generation (unit + integration)

1. Unit tests de parser/auth/whitelist (compatibilidad REST).
2. Integration tests de comandos minimos (`GET/SET/INCR/DEL/EXPIRE/TTL`) con Redis real.
3. Casos de seguridad:
   - token invalido
   - readonly bloquea writes
   - comandos peligrosos bloqueados

### Fase C: Documentacion operativa

1. Guia unica de sustitucion de Upstash (`UPSTASH_REDIS_REST_URL/TOKEN`).
2. Matriz de comandos soportados y no soportados.
3. Runbook de despliegue y smoke tests con `curl`.

## Ownership snapshot (fallback)

No se pudo ejecutar el script automatizado de `security-ownership-map` por falta de dependencias de Python (`networkx` sin `pip` disponible en este entorno).  
Snapshot local por `git log` (ultimos 12 meses): autor principal unico en este repositorio.

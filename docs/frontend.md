# Frontend Dashboard (FluxDash)

Ruta del proyecto frontend:

- `/home/diegos/Documents/FluxDashFront-end`

## Stack

- Next.js (App Router)
- TypeScript
- Tailwind CSS
- UI components estilo shadcn (`components/ui/*`)
- Forms: `react-hook-form` + `zod`
- Charts: `recharts`
- Tests: `vitest` + `@testing-library/react` + `playwright`

## Ejecutar local

```bash
cd /home/diegos/Documents/luxDashFront-end
cp .env.example .env.local
npm install
npm run dev
```

Abrir: `http://localhost:3000`

## Variables de entorno

- `NEXT_PUBLIC_API_BASE_URL`: URL base de API (ej: `/api/mock` o `http://localhost:3000`)
- `NEXT_PUBLIC_USE_MOCKS`: `true|false` para guiar modo desarrollo
- `NEXT_PUBLIC_APP_NAME`: nombre visible del panel
- `NEXT_PUBLIC_UI_RATE_LIMIT_PER_MIN`: umbral UX de requests/min del dashboard

## Auth del panel

- El panel usa sesion por cookie/JWT contra backend (`/auth/login`, `/auth/logout`, `/me`).
- En modo mock, se usa cookie `fluxdash_panel_session` emitida por `/api/mock/auth/login`.
- Los tokens Upstash-like (`Authorization: Bearer TOKEN`) son para clientes de data plane y NO para login del panel.

## Rutas principales (`app/`)

- `/login`
- `/overview`
- `/projects`
- `/databases`
- `/tokens`
- `/quickstart`
- `/usage`
- `/limits`
- `/audit`
- `/logs`
- `/alerts`
- `/status`
- `/billing`
- `/phases`

## Adapter API y mocks

Capa cliente:

- `lib/api/client.ts`
- `lib/api/types.ts`

Mocks completos:

- `app/api/mock/*`
- `lib/mocks/store.ts`
- `lib/mocks/http.ts`

Con `NEXT_PUBLIC_API_BASE_URL=/api/mock` la app funciona end-to-end sin backend externo.

## Componentes y patrones

- UI base reutilizable en `components/ui/*`
- Tablas con busqueda + paginacion: `components/tables/data-table.tsx`
- Estados comunes: `components/states/*`
- Guard de roles: `components/role-guard.tsx`
- Shell de app: `components/layout/*`

## Roles y permisos

Roles minimos implementados:

- `owner`: todo + cambiar plan
- `admin`: gestion operativa (projects/databases/tokens/limits/alerts)
- `reader`: solo lectura

## Token one-time display

Al crear token:

- se muestra secret una sola vez
- boton copy-to-clipboard
- confirmacion explicita \"I have copied this token\" antes de cerrar

## Rate limit UX en frontend

- Se aplica un guard de UX en cliente (`NEXT_PUBLIC_UI_RATE_LIMIT_PER_MIN`).
- Cuando el panel supera ese umbral por minuto, muestra warning visual.
- La enforcement real de rate/quota sigue siendo backend.

## Tests

Unit:

```bash
npm run test:unit
```

E2E smoke:

```bash
npm run test:e2e
```

Archivos:

- `tests/unit/token-secret-dialog.test.tsx`
- `tests/unit/data-table.test.tsx`
- `e2e/smoke.spec.ts`

## Fases implementadas

Notas:

- `FluxDashFront-end/phases/phase-1.md`
- `FluxDashFront-end/phases/phase-2.md`
- `FluxDashFront-end/phases/phase-3.md`
- `FluxDashFront-end/phases/phase-4.md`

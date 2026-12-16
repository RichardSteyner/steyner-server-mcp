# steyner-mcp

Servidor [MCP (Model Context Protocol)](https://modelcontextprotocol.io) construido con **NestJS 12 + TypeScript (ESM)** que conecta clientes de IA (Claude, ChatGPT, MCP Inspector, `mcp-remote`...) con un backend de logs técnicos. Expone **tools**, **resources** y **prompts** por HTTP (Streamable HTTP, modo stateless).

> **Estado:** la entrada está protegida con **OAuth 2.1** (este servicio es el *resource server*; el *authorization server* vive en el backend) y las acciones se ejecutan **con la identidad de quien inició sesión** mediante intercambio de tokens (RFC 8693). Verificado con el flujo manual completo y con un conector OAuth real; no probado aún con ChatGPT. La cuenta de servicio sigue existiendo como respaldo. Ver la [hoja de ruta](#hoja-de-ruta).

---

## Qué hace

El MCP actúa como puente entre el modelo y el backend de logs.

- **Hacia el cliente (entrada):** valida el *access token* OAuth de cada petición (firma, emisor, audiencia, caducidad y scope) y publica los metadatos para que los clientes descubran dónde iniciar sesión.
- **Hacia el backend (salida):** cambia el token del usuario por otro de vida corta emitido *para el backend* y llama a la API con la identidad de esa persona. Si el intercambio no está configurado, usa una **cuenta de servicio** (login con correo y contraseña, JWT en memoria de 4 h).

### Tools

| Tool | Descripción |
|---|---|
| `listar_logs` | Lista los logs vigentes con paginación (`limite`, `desde`, `sort`, `order`). `sort` admite `titulo`, `tipo`, `detalleTipo` y `_id` (con `order: "desc"`, los más recientes primero). Devuelve `total` y `logs`. |
| `crear_log` | Crea un log. Obligatorios: `titulo`, `tipo`, `detalleTipo`, `descripcion`, `solucion`. Opcional: `codigoClave`. El título es único y el backend lo guarda en MAYÚSCULAS. |
| `actualizar_log` | Actualiza un log por `id` (24 caracteres hexadecimales). **El backend no admite cambios parciales:** hay que enviar `titulo`, `tipo`, `detalleTipo`, `descripcion` y `solucion` en cada actualización. `codigoClave` es opcional (si se omite, se conserva). Para modificar un log, primero se leen sus valores con `listar_logs` y se reenvían todos. |

### Resources

| URI | Descripción |
|---|---|
| `logs://vigentes` | Primera página (10) de los logs vigentes, como contexto de solo lectura. |

### Prompts

| Nombre | Descripción |
|---|---|
| `registrar-log` | Convierte el relato de un problema en un log estructurado y lo registra con `crear_log`. |

### Limitaciones conocidas del backend

- No existe un endpoint para obtener un log por id, así que no hay tool `obtener_log`.
- La ruta de actualización valida los campos obligatorios y responde `400` con `{ "errors": [...] }` si falta alguno. El MCP muestra esos mensajes.
- `vigencia` y `usuario` se ignoran al crear y actualizar: desde el MCP no se puede desactivar un log ni cambiar su autor.
- Al actualizar un id inexistente el backend responde `200` con `null`; el MCP lo traduce a un error claro.
- Algunos errores llegan como `500` genérico (id inválido, título duplicado al actualizar).
- `GET /api/logs` es público en el backend (no exige token). El MCP lo llama igualmente con token.
- Si el backend está en el plan gratuito de Render, **se duerme tras ~15 minutos sin tráfico**. Con el backend dormido, las peticiones que salen desde otro servicio de Render (como este MCP) reciben un `429` y no lo despiertan, mientras que las de un navegador o de tu PC sí. Ver [Solución de problemas](#solución-de-problemas).

---

## Arquitectura

Este repositorio implementa el **MCP Resource Server**. No es el servicio que inicia sesión ni el que emite los tokens: recibe las peticiones MCP, valida la identidad presentada por el cliente y coordina el acceso al backend de logs.

La solución se compone de dos proyectos desplegables (y tres responsabilidades lógicas):

1. **Authorization Server**: vive en el proyecto externo del backend. Gestiona el login y consentimiento, emite los JWT y publica las claves públicas de verificación.
2. **MCP Resource Server**: es este repositorio. Protege el endpoint `POST /mcp`, valida los tokens y expone Tools, Resources y Prompts.
3. **Backend API de logs**: también vive en el proyecto externo. Ejecuta las operaciones REST y persiste los datos en MongoDB.

### Diagrama de arquitectura

![Arquitectura y flujo de solicitudes de steyner-server-mcp](docs/architecture.svg)

[Ver diagrama en tamaño completo](docs/architecture.svg).

### Cómo funciona una solicitud, paso a paso

**Fase A — Autenticación (antes de llamar a las tools)**

1. El usuario conecta un cliente MCP (Claude, ChatGPT, MCP Inspector, etc.) e inicia el flujo **OAuth 2.1 Authorization Code + PKCE**.
2. El cliente descubre los metadatos OAuth y es redirigido al **Authorization Server** del proyecto externo.
3. El Authorization Server autentica al usuario, solicita su consentimiento cuando corresponde y emite un **Access Token (JWT)**. El token está destinado al MCP, por lo que su `aud` debe coincidir exactamente con `MCP_RESOURCE_URL`.
4. El cliente conserva el token y lo envía en las llamadas MCP mediante `Authorization: Bearer <access_token>`.

**Fase B — Validación y ejecución (por cada petición MCP)**

5. El cliente envía `POST /mcp` con el Bearer token y el mensaje JSON-RPC (por ejemplo, `tools/call`).
6. `OAuthGuard` valida el JWT antes de permitir el acceso:
   - Verifica la **firma ES256** usando las claves públicas del Authorization Server.
   - Comprueba `iss` (emisor), `aud` (recurso destinatario), `exp` (caducidad) y el scope requerido `mcp`.
   - Si el token no es válido responde `401`; si no tiene permisos suficientes responde `403`.
7. Si la validación es correcta, el guard construye `req.auth`. El controller crea el servidor MCP para esa petición y las Tools registradas ejecutan la operación solicitada.
8. `BackendClient.forRequest(auth)` decide cómo llamar al backend:
   - **Con Token Exchange configurado:** `TokenExchangeService` solicita al Authorization Server un token nuevo mediante **RFC 8693**. Ese token es de corta duración, está destinado al Backend API y conserva la identidad del usuario. El MCP utiliza ese token para llamar a la API.
   - **Sin Token Exchange:** utiliza la cuenta de servicio configurada en el MCP. Esta es una modalidad de respaldo/transición, no una identidad individual.
9. El Backend API valida el token recibido en `x-token`, ejecuta la operación sobre los logs y consulta o actualiza MongoDB.
10. La API devuelve el resultado al MCP, y el MCP lo devuelve al cliente en formato MCP/JSON-RPC.

### ¿Qué papel cumplen las claves y JWKS?

La firma del JWT permite comprobar que el token fue emitido por quien dice haberlo emitido y que no fue modificado:

- El **Authorization Server** firma el JWT con su **clave privada**. Esa clave privada permanece en el proyecto de autenticación y nunca debe copiarse al MCP.
- El Authorization Server publica la clave **pública** correspondiente en un documento **JWKS** (*JSON Web Key Set*).
- Este MCP obtiene las claves públicas mediante `OAUTH_JWKS_JSON` (configuración local) o `OAUTH_JWKS_URI` (consulta remota) y las utiliza para verificar la firma.
- La clave pública no permite firmar tokens; sirve para verificar las firmas. Por eso puede estar configurada en el MCP sin convertirse en un secreto.

La validación criptográfica no se limita a comprobar la firma: también se verifican emisor, audiencia, caducidad y scope. Un JWT correctamente firmado pero emitido para otra API, expirado o sin el scope `mcp` debe rechazarse.

### Componentes de este repositorio

| Componente | Responsabilidad |
|---|---|
| `OAuthGuard` | Protege `POST /mcp`; valida firma y claims del JWT y construye el contexto de autenticación. |
| `OauthMetadataController` | Publica Protected Resource Metadata (RFC 9728) para que los clientes descubran el servidor de autorización. |
| `McpController` | Recibe las peticiones HTTP MCP, conecta el transporte stateless y gestiona su ciclo de vida. |
| `McpService` | Registra Tools, Resources y Prompts y crea el servidor MCP ligado al contexto de la petición. |
| `logs.tools.ts` | Implementa `listar_logs`, `crear_log` y `actualizar_log`. |
| `BackendClient` | Centraliza las llamadas a la API y decide si usa identidad delegada o cuenta de servicio. |
| `TokenExchangeService` | Intercambia el token del usuario por un token destinado al backend (RFC 8693) y gestiona su caché. |

### Diferencia entre OAuth y Token Exchange

Son dos pasos distintos y ocurren en momentos diferentes:

- **OAuth 2.1 (cliente → Authorization Server):** permite que el usuario inicie sesión y que el cliente obtenga un token cuyo destinatario es el MCP.
- **Token Exchange (MCP → Authorization Server):** el MCP presenta el token validado del usuario y sus credenciales de cliente para obtener otro token, ahora destinado al Backend API. Así el backend puede identificar al usuario que originó la operación.

El MCP **no autentica al usuario con su contraseña**, no emite el Access Token inicial y tampoco es dueño de la clave privada de firma. Su papel es validar el token recibido, exponer la interfaz MCP y delegar de forma controlada la identidad al backend.

### Identidad utilizada para llamar al backend

| Situación | Identidad |
|---|---|
| Usuario OAuth y `OAUTH_EXCHANGE_CLIENT_SECRET` definido | **El usuario**, mediante Token Exchange |
| Usuario OAuth y sin secreto de intercambio | Cuenta de servicio |
| Token Exchange configurado, pero falla | **Error**; no se cambia silenciosamente a cuenta de servicio para evitar atribuir la operación a otra persona |
| Entrada con clave estática (`MCP_ALLOW_API_KEY=true`) | Cuenta de servicio |

### Estructura del proyecto

```
steyner-mcp/
├── package.json
├── tsconfig.json
├── nest-cli.json
├── .env.example
└── src/
    ├── main.ts
    ├── app.module.ts
    ├── auth/
    │   ├── auth.config.ts                  # lee las variables OAuth en tiempo de ejecución
    │   ├── auth-context.ts                 # AuthContext (compatible con AuthInfo del SDK)
    │   ├── oauth.guard.ts                  # valida el JWT y responde 401/403 con WWW-Authenticate
    │   └── oauth-metadata.controller.ts    # /.well-known/oauth-protected-resource (RFC 9728)
    ├── backend/
    │   ├── backend.module.ts
    │   ├── backend-client.service.ts       # forRequest(): usuario (intercambio) o cuenta de servicio
    │   ├── backend-error.ts
    │   └── token-exchange.service.ts       # intercambio de tokens con caché
    └── mcp/
        ├── mcp.module.ts
        ├── mcp.controller.ts               # POST /mcp (GET/DELETE → 405)
        ├── mcp.service.ts                  # crea el McpServer ligado a la identidad de la petición
        └── tools/
            ├── results.ts                  # ok(), errorResult(), fail()
            └── logs.tools.ts               # listar, crear, actualizar
```

`mcp.module.ts` registra `McpController` y `OauthMetadataController` como controllers, y `McpService` y `OAuthGuard` como providers. El antiguo `api-key.guard.ts` ya no se usa y se puede borrar.

---

## Requisitos

- **Node.js 20.19+ o 22.12+** (requisito de NestJS 12; se recomienda una versión LTS)
- **pnpm**
- Un authorization server compatible (el del backend de este proyecto) con el intercambio de tokens habilitado
- Una cuenta de servicio en el backend **solo si** usas el respaldo o la clave estática (no reutilices una cuenta personal)

---

## Configuración

Copia `.env.example` a `.env` y completa los valores. En Render, las mismas variables van en **Environment**.

| Variable | Obligatoria | Descripción |
|---|---|---|
| `BACKEND_URL` | Sí | URL base del backend |
| `BACKEND_LOGIN_PATH` | No (`/api/auth/login`) | Ruta de login de la cuenta de servicio |
| `BACKEND_USER_EMAIL`, `BACKEND_USER_PASSWORD` | Solo para el respaldo | Cuenta de servicio |
| `MCP_RESOURCE_URL` | Sí | URL pública **exacta** del endpoint MCP, p. ej. `https://<tu-mcp>.onrender.com/mcp`. Es el `aud` de los tokens y debe ser **idéntica** en el backend |
| `OAUTH_ISSUER` | Sí | URL pública del authorization server, sin barra final. Debe ser `https` (solo se permite `http` en `localhost`) |
| `OAUTH_JWKS_JSON` | Sí\* | Claves **públicas** de firma (no es un secreto), generadas con el script del backend. \*Alternativa: `OAUTH_JWKS_URI` |
| `OAUTH_EXCHANGE_CLIENT_SECRET` | Para el intercambio | **Secreto**, mismo valor que en el backend, mínimo 32 caracteres |
| `OAUTH_EXCHANGE_CLIENT_ID` | No (`mcp-resource-server`) | Idéntico al del backend si lo cambias |
| `OAUTH_BACKEND_AUDIENCE` | No (`<issuer>/api`) | Idéntica a la del backend si la cambias |
| `MCP_ALLOW_API_KEY` | No | `true` solo durante una transición: permite entrar con `MCP_API_KEY` |
| `MCP_API_KEY` | Solo con `MCP_ALLOW_API_KEY` | Clave estática (la cuenta de servicio ejecuta las acciones) |
| `PORT` | No | Render lo inyecta |

```env
BACKEND_URL=https://<tu-backend>.onrender.com
BACKEND_LOGIN_PATH=/api/auth/login

MCP_RESOURCE_URL=https://<tu-mcp>.onrender.com/mcp
OAUTH_ISSUER=https://<tu-backend>.onrender.com
OAUTH_JWKS_JSON={"keys":[...]}

OAUTH_EXCHANGE_CLIENT_SECRET=
# OAUTH_EXCHANGE_CLIENT_ID=mcp-resource-server
# OAUTH_BACKEND_AUDIENCE=https://<tu-backend>.onrender.com/api

# Solo para el respaldo / transición
BACKEND_USER_EMAIL=
BACKEND_USER_PASSWORD=
# MCP_ALLOW_API_KEY=true
# MCP_API_KEY=
```

Genera el secreto de intercambio con:

```bash
node -p "crypto.randomBytes(32).toString('hex')"
```

Notas importantes:

- **El servicio no arranca si falta `MCP_RESOURCE_URL`, `OAUTH_ISSUER` o las claves** (`OAUTH_JWKS_JSON`/`OAUTH_JWKS_URI`). Es intencional: es mejor fallar al iniciar que dejar `/mcp` sin proteger. El log indica qué variable falta. Esto también aplica en local.
- **El MCP nunca debe tener la clave privada de firma** (`OAUTH_PRIVATE_KEY`): solo la parte pública (`OAUTH_JWKS_JSON`). Esa clave es del authorization server.
- **Nunca subas `.env` al repositorio.** Debe estar en `.gitignore` junto con `node_modules` y `dist`.
- Si cambias la clave de firma en el backend, actualiza `OAUTH_JWKS_JSON` aquí; los tokens anteriores dejarán de valer y habrá que volver a conectar.

---

## Ejecutar en local

```bash
# 1. Instalar dependencias
pnpm install

# 2. Desarrollo (recarga automática)
pnpm start:dev

# Alternativa: compilar y ejecutar como en producción
pnpm build
pnpm start:prod
```

El servidor queda en `http://localhost:3000/mcp`.

> Abrir `/mcp` en el navegador responde `405 Method not allowed`. Es lo esperado: el endpoint solo atiende `POST`.
>
> Contra el backend de producción, el flujo OAuth completo no funciona desde `localhost`, porque la audiencia del token es la URL pública del MCP. Para probar en local con el Inspector, usa `MCP_ALLOW_API_KEY=true` y una `MCP_API_KEY` (entra con la cuenta de servicio).

### Scripts

| Script | Acción |
|---|---|
| `pnpm build` | Compila con `nest build` a `dist/` |
| `pnpm start` | Arranca con el CLI de Nest |
| `pnpm start:dev` | Arranca en modo watch |
| `pnpm start:prod` | Ejecuta `node dist/main.js` |

---

## Conectar un cliente

**Claude (conector personalizado):** añade un conector por URL con `https://<tu-mcp>.onrender.com/mcp`. El cliente descubre el authorization server, se registra, abre la página de login y, tras autorizar, vuelve con el token. No se escribe ninguna clave en el cliente.

**Claude Desktop con `mcp-remote` (OAuth):** la entrada del JSON no lleva cabecera ni secreto. Verifica los detalles en el README de `mcp-remote`.

```json
{
  "mcpServers": {
    "steyner-mcp": {
      "command": "npx",
      "args": ["mcp-remote@latest", "https://<tu-mcp>.onrender.com/mcp"]
    }
  }
}
```

Tras editar el archivo, cierra Claude Desktop por completo (incluida la bandeja del sistema) y vuelve a abrirlo. `mcp-remote` guarda los tokens en una carpeta local sin cifrar (normalmente `~/.mcp-auth`).

**Clave estática (solo transición):** con `MCP_ALLOW_API_KEY=true`, un cliente puede enviar `Authorization: Bearer <MCP_API_KEY>`. No hay usuario, así que las acciones las ejecuta la cuenta de servicio. En Claude Desktop se logra con `mcp-remote` y `--header "Authorization:${MCP_AUTH_HEADER}"` (valor con el espacio en `env`, por un bug de espacios en `args` en Windows).

**ChatGPT:** pendiente de verificar. Su URL de callback debe estar permitida en el authorization server (`OAUTH_ALLOWED_REDIRECT_URIS`).

---

## Probar

### MCP Inspector

El paquete del Inspector expone dos ejecutables (`mcp-inspector` y `mcpdo`), por lo que hay que indicar cuál usar:

```bash
# Con pnpm
pnpm --package=@modelcontextprotocol/inspector dlx mcp-inspector

# Con npm
npx -p @modelcontextprotocol/inspector mcp-inspector
```

Configuración en la interfaz: **Transport Type** Streamable HTTP, **URL** `http://localhost:3000/mcp` (o la pública) y, o bien el flujo OAuth, o bien el header `Authorization: Bearer <MCP_API_KEY>` si usas la clave estática.

> Con algunas versiones del Inspector, el registro dinámico puede fallar con `Dynamic Client Registration rejected (HTTP 404): Cannot POST /register`: el cliente intenta `/register` en el origen del MCP en lugar del `registration_endpoint` publicado. La causa no está confirmada (descubrimiento en el navegador/CORS o versión del Inspector). Antes de culpar al servidor, repite el flujo manual de abajo.

Orden de pruebas sugerido: `listar_logs` con `limite: 3`; `crear_log` con un título claramente de prueba (es el backend real); `actualizar_log` con el `_id` creado enviando **todos** los campos; el resource `logs://vigentes` y el prompt `registrar-log`.

### Descubrimiento (en el navegador)

Ambas deben responder JSON:

- `https://<tu-mcp>.onrender.com/.well-known/oauth-protected-resource/mcp` (también existe sin `/mcp`)
- `https://<tu-backend>.onrender.com/.well-known/oauth-authorization-server`

Sin token, `POST /mcp` debe responder **401** con un header `WWW-Authenticate: Bearer ... resource_metadata="..."`.

### Flujo OAuth manual (PowerShell)

Útil para distinguir si un fallo es del servidor o del cliente. Despierta antes el backend y el MCP si están en un plan que duerme. Usa `curl.exe`, no el alias `curl`.

1. **Registrar un cliente:**

```powershell
Set-Content reg.json '{"client_name":"Prueba manual","redirect_uris":["http://localhost:53682/callback"],"token_endpoint_auth_method":"none"}'
curl.exe -i -X POST https://<tu-backend>/oauth/register -H "Content-Type: application/json" --data "@reg.json"
```

2. **Generar PKCE:**

```powershell
node -e "const c=require('crypto');const v=c.randomBytes(32).toString('base64url');console.log('verifier='+v);console.log('challenge='+c.createHash('sha256').update(v).digest('base64url'))"
```

3. **Abrir en el navegador** (sustituye `CLIENT_ID` y `CHALLENGE`). Tras iniciar sesión, el navegador va a `localhost` y muestra un error de conexión: es normal. El `code` está en la barra de direcciones.

```
https://<tu-backend>/oauth/authorize?response_type=code&client_id=CLIENT_ID&redirect_uri=http%3A%2F%2Flocalhost%3A53682%2Fcallback&code_challenge=CHALLENGE&code_challenge_method=S256&state=abc123&resource=https%3A%2F%2F<tu-mcp>%2Fmcp
```

4. **Canjear el código** (en menos de 60 s; es de un solo uso):

```powershell
curl.exe -X POST https://<tu-backend>/oauth/token -d "grant_type=authorization_code" -d "client_id=CLIENT_ID" -d "code=CODE" -d "redirect_uri=http://localhost:53682/callback" -d "code_verifier=VERIFIER"
```

5. **Llamar al MCP** con el `access_token` (`body.json` = `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"listar_logs","arguments":{"limite":1}}}`):

```powershell
curl.exe -X POST https://<tu-mcp>/mcp -H "Authorization: Bearer ACCESS_TOKEN" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" --data "@body.json"
```

6. **Refrescar** (consume el refresh token y emite uno nuevo) y **revocar** (`/oauth/revoke` responde siempre `200` con cuerpo vacío; para comprobarlo, intenta refrescar de nuevo y debe dar `invalid_grant`).

> No pegues en chats ni tickets un `code` vigente, ni `access_token` ni `refresh_token`. Borra el cliente de prueba al terminar.

### Cómo comprobar que se usó el intercambio

En los logs del **backend**, alrededor de la llamada, debe verse:

```
[entrada] ... POST /oauth/token  ua=steyner-mcp/1.0
[oauth] intercambio concedido user=<id> actor=mcp-resource-server
[entrada] ... POST /api/logs     ua=steyner-mcp/1.0
```

y **ningún** `POST /api/auth/login` del MCP. Si aparece ese login, el MCP usó la cuenta de servicio. Para ver un cambio real de `usuario` hay que autorizar con una cuenta distinta de la de siempre (debe estar en la lista blanca del backend): todas las pruebas hechas hasta ahora fueron con la misma persona.

El refresh de un cliente se reconoce por `[oauth] tokens emitidos grant=refresh_token ...` en el backend (el log `[entrada]` no muestra el grant).

---

## Despliegue en Render

1. Sube el repositorio a GitHub (sin `.env`).
2. En Render crea un **Web Service** conectado al repositorio.
3. Configura:

| Campo | Valor |
|---|---|
| Runtime | Node |
| Build Command | `pnpm install --frozen-lockfile --prod=false && pnpm build` |
| Start Command | `pnpm start:prod` |

4. En **Environment** añade las variables de la tabla de [Configuración](#configuración). No hace falta definir `PORT`.
5. Fija la versión de Node, con la variable `NODE_VERSION` o con un campo `engines` en `package.json`:

```json
"engines": { "node": ">=20.19.0" }
```

6. **Orden de despliegue:** primero el backend (con el authorization server y el secreto de intercambio activos) y después el MCP. Antes de probar, abre el backend en el navegador para que esté despierto.

> Verifica en la documentación de Render los detalles que cambian con el tiempo: cómo fija la versión de Node, cómo detecta pnpm (puede requerir el campo `packageManager` en `package.json`) y el comportamiento de los planes gratuitos (los servicios se suspenden tras un periodo de inactividad y el arranque tarda).

Con la URL pública de Render, el endpoint del MCP será `https://<tu-servicio>.onrender.com/mcp`.

---

## Seguridad

- **El MCP valida la audiencia:** un token emitido para otro recurso se rechaza (`aud` ≠ `MCP_RESOURCE_URL`).
- **No reenvía el token del usuario al backend** (*token passthrough*, prohibido por la especificación de MCP): lo cambia por otro destinado al backend, de 5 minutos y limitado a `/api/logs`. Un token de usuario robado, por sí solo, no sirve para pedir tokens del backend: el intercambio exige además `OAUTH_EXCHANGE_CLIENT_SECRET`.
- **El secreto de intercambio es simétrico:** está en el backend y en el MCP. Trátalo como una contraseña: no lo subas a Git ni lo pegues en chats. Para rotarlo, cámbialo en ambos servicios a la vez.
- **Las claves públicas (`OAUTH_JWKS_JSON`) no son secretas;** la clave privada de firma solo vive en el backend.
- **El SDK de MCP también lee `req.auth`** y lo expone a los handlers como `authInfo`, token incluido, dentro del proceso. Ninguna tool lo usa: no lo imprimas en logs.
- **Quién puede usar el MCP** lo decide el backend (contraseña + lista blanca de correos autorizados), no este servicio.
- Los *access tokens* no son revocables (duran 30 minutos por defecto); lo mitiga que el intercambio revalida a la persona (activa y en la lista blanca) cada vez, es decir, cada 5 minutos.
- Evita registrar secretos en los logs: un aviso de arranque de una dependencia puede imprimir la cadena de conexión de la base de datos con su contraseña. Revisa los logs de arranque de cada servicio.

---

## Historial de lo implementado

### Fase 1: servidor MCP base

1. Arquitectura: el MCP es un *resource server* de OAuth 2.1; los tokens los emite un authorization server aparte.
2. NestJS 12, SDK de MCP, `zod` y `jose`; TypeScript en modo ESM con decoradores experimentales.
3. Transporte Streamable HTTP en modo stateless (un `McpServer` y un transport por petición).

### Fase 1.5: conexión al backend

1. `BackendClient`: login con cuenta de servicio, caché del JWT, renovación preventiva, re-login en 401, timeouts y log de diagnóstico de fallos.
2. Tools de logs con esquemas Zod y descripciones orientadas al modelo; errores del backend mapeados a resultados `isError: true`.

### Fase 2: protección OAuth 2.1

1. `OAuthGuard`: valida ES256 con JWKS local, `iss`, `aud`, `exp` y scope; responde `401`/`403` con `WWW-Authenticate`.
2. `/.well-known/oauth-protected-resource` (RFC 9728).
3. El authorization server se construyó en el backend (en lugar de Keycloak): registro dinámico, PKCE, rotación de refresh tokens, lista blanca de usuarios.

### Fase 3: identidad del usuario

1. Intercambio de tokens (RFC 8693) con caché por token de usuario.
2. `BackendClient.forRequest(auth)` elige usuario o cuenta de servicio; si el intercambio está configurado y falla, devuelve error.
3. Errores de validación del backend (`{ errors: [...] }`) mostrados al modelo, y `actualizar_log` alineado con los campos obligatorios.

---

## Lecciones aprendidas

| Problema | Causa | Solución |
|---|---|---|
| Error de decoradores en el editor | El archivo no pertenecía a ningún tsconfig (`TS18003`: no había archivos en `src/`) | Poner todo el código dentro de `src/` |
| `TS1479` al importar `@nestjs/common` | NestJS 12 publica sus paquetes como ESM y el proyecto compilaba a CommonJS | `"type": "module"` y `module`/`moduleResolution: "nodenext"` |
| `TS2307` en imports relativos | En ESM los imports relativos exigen extensión | Escribir `./archivo.js` aunque el archivo sea `.ts` |
| `pnpm start:dev` no existía | Faltaban los scripts en `package.json` | Añadir `build`, `start`, `start:dev` y `start:prod` |
| El CLI de Nest no funcionaba | TypeScript 7.0 no expone la API programática que necesita el CLI | Usar `typescript@^6` hasta que la 7.1 la reincorpore |
| `could not determine executable to run` | El Inspector tiene dos binarios | Indicar `mcp-inspector` explícitamente |
| `Cannot find module dist/main.js` en Render | El Build Command solo instalaba dependencias | `pnpm install --frozen-lockfile --prod=false && pnpm build` |
| `fetch failed` con `ssl/tls alert handshake failure` o `429` en el login | El backend estaba **dormido** (plan gratuito): el borde de Render rechaza las peticiones de otro servicio de Render sin despertarlo | Mantener el backend despierto (plan sin suspensión o un monitor externo); un navegador o tu PC sí lo despiertan |
| `TS2345` en `transport.handleRequest` | `req.auth` choca con el tipo `AuthInfo` del SDK (`token` y `clientId` obligatorios) | `AuthContext` compatible; el id del usuario va en `extra.sub` |
| `400 Bad Request` sin detalle al actualizar | La ruta valida los campos obligatorios y responde `{ errors: [...] }`, que el cliente no mostraba | Enviar todos los campos y mostrar `errors[].msg` |
| `El intercambio de tokens no está habilitado` | Falta `OAUTH_EXCHANGE_CLIENT_SECRET` en el **backend** | Definirla con el mismo valor que en el MCP y redesplegar |
| El MCP seguía usando la cuenta de servicio | Faltaban las variables de intercambio en el **MCP**, y con ellas ausentes vuelve al respaldo sin avisar | Definir `OAUTH_EXCHANGE_CLIENT_SECRET` (y `ID`/`AUDIENCE` si difieren) |

### Buenas prácticas

- El compilador manda, no el editor: ante un error raro, `pnpm exec tsc --noEmit`.
- No ejecutar la app con `tsx`: no emite los metadatos de decoradores que Nest necesita. Usar `nest start`.
- En PowerShell usar `curl.exe`.
- Verificar la compatibilidad de versiones (Nest, TypeScript, SDK de MCP) antes de actualizar: cambian con rapidez.
- No usar `NODE_TLS_REJECT_UNAUTHORIZED=0` para "arreglar" errores de TLS.
- Ante un fallo de red intermitente, poner un log en el **primer middleware** del backend para saber si la petición llega o la rechaza la capa de red.
- Que un flujo OAuth funcione a mano no garantiza que cada cliente lo use bien (refresh, descubrimiento): probar con el cliente real.
- Evitar rutas de proyecto con tildes o espacios si aparecen errores inexplicables.

---

## Solución de problemas

| Síntoma | Qué revisar |
|---|---|
| `401` con `WWW-Authenticate: ... error="invalid_token"` | `OAUTH_ISSUER` (debe coincidir con el `iss`), `MCP_RESOURCE_URL` (el `aud`, idéntico al del backend, sin barra de más) y `OAUTH_JWKS_JSON` (la clave que firmó el token) |
| `403` `insufficient_scope` | El token no trae el scope `mcp` |
| El servicio no arranca: `Falta la variable de entorno ...` | Las variables obligatorias de la tabla de configuración |
| `El intercambio de tokens no está habilitado` | Falta `OAUTH_EXCHANGE_CLIENT_SECRET` en el backend |
| `El backend rechazó las credenciales del MCP para el intercambio` | `OAUTH_EXCHANGE_CLIENT_ID` y `OAUTH_EXCHANGE_CLIENT_SECRET` deben ser idénticos en backend y MCP |
| Error de audiencia o scope en el intercambio | `OAUTH_BACKEND_AUDIENCE` idéntica en ambos |
| `Tu sesión ya no es válida o la cuenta ya no está autorizada` | El usuario se desactivó o salió de la lista blanca, o el token caducó: volver a conectar |
| Se ve un `POST /api/auth/login` del MCP en el backend | El MCP usó la cuenta de servicio: falta el secreto de intercambio en el MCP, o el cliente entró con la clave estática |
| `400 Bad Request` al actualizar | Faltan campos obligatorios; el mensaje ahora indica cuáles |
| `429 Too Many Requests` en el login o en el intercambio | El backend está dormido: abrirlo en el navegador y reintentar |
| `El backend no respondió a tiempo` | Estado del backend; el timeout es de 15 s |
| Inspector: `Cannot POST /register` (404) | Ver la nota del [Inspector](#mcp-inspector) |
| `fetch failed` / error TLS | Que `BACKEND_URL` abra desde el navegador, la versión de Node (usar LTS) y el certificado del dominio |

---

## Hoja de ruta

- [x] Desplegar en Render y probar con un cliente real.
- [x] Proteger el MCP con OAuth 2.1 (resource server, metadatos, guard con `aud`, `401` con `WWW-Authenticate`).
- [x] Authorization server propio en el backend (en lugar de Keycloak).
- [x] Identidad por usuario mediante intercambio de tokens.
- [ ] Probar el intercambio con una **segunda cuenta** de la lista blanca (verifica que el `usuario` del log cambie).
- [ ] Migrar o eliminar el conector que entra con clave estática; después borrar `BACKEND_USER_EMAIL`, `BACKEND_USER_PASSWORD`, `MCP_ALLOW_API_KEY` y `MCP_API_KEY`.
- [ ] Verificar el flujo con ChatGPT y con otras versiones de los clientes (refresh y registro).
- [ ] Resolver el backend dormido (plan sin suspensión o monitor externo con una ruta `/health`).
- [ ] Añadir `GET /api/logs/:id` en el backend para poder actualizar de forma parcial sin que el modelo reenvíe todos los campos.
- [ ] Mejorar los errores del backend (400 y 404 reales en lugar de 500 genéricos) y decidir si `GET /api/logs` debe seguir siendo público.
- [ ] Opcional: restringir el registro de clientes al loopback desactivable (`OAUTH_ALLOW_LOOPBACK=false`) si solo deben conectarse Claude y ChatGPT.

---

## Referencias

- [Especificación de autorización de MCP](https://modelcontextprotocol.io/specification/latest/basic/authorization)
- [SDK de MCP para TypeScript](https://github.com/modelcontextprotocol/typescript-sdk)
- [RFC 9728: Protected Resource Metadata](https://www.rfc-editor.org/rfc/rfc9728)
- [RFC 8693: Token Exchange](https://www.rfc-editor.org/rfc/rfc8693)
- [RFC 8252: OAuth para aplicaciones nativas](https://www.rfc-editor.org/rfc/rfc8252)
- [NestJS](https://nestjs.com)
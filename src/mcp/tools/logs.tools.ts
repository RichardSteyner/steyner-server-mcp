import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BackendApi } from '../../backend/backend-client.service.js';
import { errorResult, fail, ok } from './results.js';

const LOGS_PATH = '/api/logs';
const UPDATE_METHOD = 'PUT' as const; 

// `backend` es el cliente ligado a la identidad de ESTA petición (el usuario que autorizó el MCP,
// o la cuenta de servicio si no hay intercambio de tokens): lo decide McpService.
export function registerLogTools(server: McpServer, backend: BackendApi) {
  server.registerTool(
    'listar_logs',
    {
      title: 'Listar logs',
      description:
        'Lista los logs vigentes con paginación. Cada log incluye su `_id`, que se usa en actualizar_log. ' +
        'No hay búsqueda por texto: para encontrar uno, recorre las páginas con `desde`. ' +
        'Devuelve `total` (cantidad de logs vigentes) y `logs`.',
      inputSchema: {
        limite: z.number().int().min(1).max(50).optional().describe('Cantidad por página (1-50). Por defecto 10.'),
        desde: z.number().int().min(0).optional().describe('Cuántos logs saltar (para paginar). Por defecto 0.'),
        sort: z
          .enum(['titulo', 'tipo', 'detalleTipo', '_id'])
          .optional()
          .describe('Campo de orden. Por defecto "titulo". Usa "_id" con order "desc" para obtener los más recientes primero.'),
        order: z.enum(['asc', 'desc']).optional().describe('Sentido del orden. Por defecto "desc".'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ limite, desde, sort, order }) => {
      try {
        const data = await backend.request<{ total: number; logs: unknown[] }>('GET', LOGS_PATH, {
          query: { limite, desde, sort, order },
        });
        return ok(data);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'crear_log',
    {
      title: 'Crear log',
      description:
        'Crea un log nuevo. El título debe ser único: el backend lo guarda en MAYÚSCULAS y falla si ya existe uno igual. ' +
        'Todos los campos son obligatorios salvo codigoClave. No inventes la solución: si no la conoces, pídela.',
      inputSchema: {
        titulo: z.string().min(1).describe('Título corto y único del log.'),
        tipo: z.string().min(1).describe('Categoría general del log.'),
        detalleTipo: z.string().min(1).describe('Subcategoría o detalle del tipo.'),
        descripcion: z.string().min(1).describe('Descripción del problema o evento.'),
        solucion: z.string().min(1).describe('Solución aplicada o recomendada.'),
        codigoClave: z.string().optional().describe('Fragmento de código o comando clave, si aplica.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        const log = await backend.request('POST', LOGS_PATH, { body: args });
        return ok(log);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'actualizar_log',
    {
      title: 'Actualizar log',
      description:
        'Actualiza un log existente. El backend NO admite cambios parciales: exige titulo, tipo, detalleTipo, ' +
        'descripcion, solucion y codigoClave en cada actualización. Para modificar un log, primero lee sus valores actuales ' +
        'con listar_logs (usa su `_id`) y reenvía TODOS esos campos, cambiando solo lo que corresponda; no los ' +
        'acortes ni los resumas, porque lo que envíes reemplaza el contenido anterior. ' +
        'El título se guarda en MAYÚSCULAS y no puede coincidir con otro log. ' +
        'No se puede cambiar la vigencia ni el usuario desde aquí.',
      inputSchema: {
        id: z
          .string()
          .regex(/^[a-f\d]{24}$/i, 'Debe ser un id de 24 caracteres hexadecimales')
          .describe('El `_id` del log.'),
        titulo: z.string().min(1).describe('Título del log (el actual, o el nuevo si quieres cambiarlo).'),
        tipo: z.string().min(1).describe('Categoría general del log (actual o modificada).'),
        detalleTipo: z.string().min(1).describe('Subcategoría o detalle del tipo (actual o modificada).'),
        descripcion: z.string().min(1).describe('Descripción completa (actual o modificada).'),
        solucion: z.string().min(1).describe('Solución completa (actual o modificada).'),
        codigoClave: z
          .string()
          .optional()
          .describe('Fragmento de código o comando clave (actual o modificada).'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id, ...campos }) => {
      // Se descartan los opcionales no enviados para no pisar el valor actual con undefined.
      const body = Object.fromEntries(Object.entries(campos).filter(([, v]) => v !== undefined));
      try {
        const log = await backend.request<unknown>(UPDATE_METHOD, `${LOGS_PATH}/${id}`, { body });
        // Tu backend responde 200 con null cuando el id no existe
        if (log === null) return errorResult(`No existe ningún log con el id ${id}.`);
        return ok(log);
      } catch (e) {
        return fail(e);
      }
    },
  );
}
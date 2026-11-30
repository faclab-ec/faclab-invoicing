import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';

import { AppError } from '#/shared/errors/app-error';
import { logger } from '#/shared/logger';

function buildMeta(request: FastifyRequest): { requestId: string; timestamp: string } {
  return {
    requestId: request.id as string,
    timestamp: new Date().toISOString(),
  };
}

// Responses of the API carry people's data and documents: no browser or proxy keeps them
// (S9.4, ASVS 14.3.2). A route that sets its own Cache-Control (the logo) keeps it
const NO_STORE_PREFIX = '/api/';

async function responsePlugin(app: FastifyInstance): Promise<void> {
  app.addHook('onSend', async (request, reply) => {
    if (request.url.startsWith(NO_STORE_PREFIX) && !reply.hasHeader('cache-control')) {
      reply.header('cache-control', 'no-store');
    }
  });

  app.decorateReply(
    'success',
    function (this: FastifyReply, data: unknown, extraMeta: Record<string, unknown> = {}) {
      const meta = { ...buildMeta(this.request), ...extraMeta };
      return this.send({ data, meta });
    },
  );

  app.setErrorHandler(
    (error: Error & { statusCode?: number; validation?: unknown }, request, reply) => {
      const meta = buildMeta(request);

      if (error instanceof AppError) {
        return reply.status(error.statusCode).send({
          errors: [{ code: error.code, message: error.message }],
          meta,
        });
      }

      // Fastify schema validation errors carry a `validation` array. The public API answers them
      // 422, as faclab-core's (S6.3)
      if (error.validation !== undefined) {
        return reply.status(request.url.startsWith('/api/v1') ? 422 : 400).send({
          errors: [{ code: 'VALIDATION_ERROR', message: error.message }],
          meta,
        });
      }

      // Unknown errors — log and return 500
      logger.error({ err: error }, 'Unhandled error');
      return reply.status(500).send({
        errors: [{ code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' }],
        meta,
      });
    },
  );
}

// fp ensures the plugin is not scoped — decorators and error handler apply to the whole app
export default fp(responsePlugin, { name: 'response-plugin' });

import { z } from 'zod';

import { LOCAL_DEFAULTS } from './local';
import { PRODUCTION_DEFAULTS } from './production';
import { SRI_ENDPOINTS, SriEndpoints, SriEnvironment } from './sri';

export interface AppConfig {
  serviceName: string;
  serviceVersion: string;
  logger: {
    level: string;
  };
  http: {
    port: number;
    host: string;
    corsOrigins: string[];
  };
  externalServices: {
    // The web services of each SRI environment; an issuer's environment picks one
    sriEndpoints: Record<SriEnvironment, SriEndpoints>;
    // Only production may reach the environment with tax validity
    sriProductionAllowed: boolean;
    sriTimeoutMs: number;
  };
  signing: {
    // Base64 of a 32-byte key; encrypts the certificate passwords at rest
    passwordKey: string;
  };
  // How often the worker puts back in the queue the invoices whose issuer became ready
  invoiceRecovery: {
    intervalMs: number;
  };
  // The worker that takes invoices from the queue (S4.2)
  invoiceQueue: {
    // Invoices processed at the same time by each worker
    concurrency: number;
    pollIntervalMs: number;
    // How long a worker holds an invoice before another may take it: longer than any SRI call
    lockTimeoutMs: number;
  };
  // Whether the API process also runs the consumer and the worker (false: only `worker.ts` does)
  runBackground: boolean;
  // How often the worker samples the queue, the deliveries, the dead letters and the certificates
  // for the metrics (S7.2)
  telemetry: {
    metricsIntervalMs: number;
  };
  kafka: {
    brokers: string[];
    groupId: string;
    // Company that invoices sales.confirmed v1, which names none (development only)
    salesV1TenantId: string | null;
  };
  database: {
    // PostgreSQL connection string of the faclab_invoicing database
    url: string;
  };
  // S3-compatible bucket for the authorized invoices (D-2: self-hosted on the VPS)
  objectStorage: {
    // Null for AWS itself
    endpoint: string | null;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    forcePathStyle: boolean;
  };
  // The delivery of authorized invoices to their buyers: RIDE and email (S4.4, D-3: any SMTP)
  invoiceEmail: {
    // Off: deliveries only keep the RIDE (the rollback switch)
    enabled: boolean;
    // The platform's sender address; the issuer's trade name goes as its name
    from: string | null;
    smtp: {
      host: string | null;
      port: number;
      // TLS from the start (465); otherwise STARTTLS when the server offers it
      secure: boolean;
      // Refuse to send without STARTTLS: production
      requireTls: boolean;
      user: string | null;
      password: string | null;
      timeoutMs: number;
    };
    // Deliveries processed at the same time by each worker
    concurrency: number;
  };
  // The public API /api/v1/invoices (S6.3), for integration clients of faclab-core
  publicApi: {
    // Off: every route answers 503 PUBLIC_API_DISABLED (the rollback switch)
    enabled: boolean;
    // Per client and per company, as in faclab-core (GCRA in PostgreSQL, D-6)
    rateLimit: {
      enabled: boolean;
      client: { perMinute: number; burst: number };
      tenant: { perMinute: number; burst: number };
    };
  };
  // Rules that the accountant may still change (D-4)
  invoicing: {
    // `sale`: when faclab-core asked to invoice the sale; `prepared`: when the XML is built
    emissionDate: EmissionDateRule;
    // Highest total of an invoice to the final consumer, in USD
    finalConsumerMaxTotal: number;
    // RUC of the invoicing system's provider, written in every invoice (Anexo 26)
    providerRuc: string | null;
  };
  // Access tokens are faclab-core's, checked with the public keys it publishes (S6.1):
  // this service holds nothing that could issue one
  auth: {
    // faclab-core's /.well-known/jwks.json
    jwksUrl: string;
    // faclab-core's JWT_ISSUER
    issuer: string;
    // This service's name in the tokens' aud
    audience: string;
    // A person's token is checked against its session in faclab-core (S9.4), so a logout or a
    // removal stops it within `cacheMs` instead of when it expires; disabled: only its signature
    sessionCheck: {
      enabled: boolean;
      // faclab-core's GET /api/auth/session
      url: string;
      cacheMs: number;
    };
  };
  timezone: string;
  environment: AppEnvironment;
}

export const EMISSION_DATE_RULES = ['sale', 'prepared'] as const;
export type EmissionDateRule = (typeof EMISSION_DATE_RULES)[number];

export const APP_ENVIRONMENTS = ['local', 'production'] as const;
export type AppEnvironment = (typeof APP_ENVIRONMENTS)[number];

// Every variable read here; OTEL_* are read by instrumentation.ts, which runs first
const ENV_VARS = [
  'KAFKA_BROKERS',
  'DATABASE_URL',
  'CORS_ORIGINS',
  'JWT_JWKS_URL',
  'JWT_ISSUER',
  'JWT_AUDIENCE',
  'SESSION_CHECK_ENABLED',
  'SESSION_CHECK_CACHE_SECONDS',
  'CORE_SESSION_URL',
  'CERTIFICATE_PASSWORD_KEY',
  'HTTP_PORT',
  'LOG_LEVEL',
  'SRI_TIMEOUT_MS',
  'SRI_TEST_RECEPTION_WSDL',
  'SRI_TEST_AUTHORIZATION_WSDL',
  'INVOICE_RETRY_INTERVAL_MS',
  'INVOICE_WORKER_CONCURRENCY',
  'INVOICE_POLL_INTERVAL_MS',
  'INVOICE_LOCK_TIMEOUT_MS',
  'RUN_BACKGROUND',
  'WORKER_METRICS_INTERVAL_MS',
  'SERVICE_VERSION',
  'SALES_V1_TENANT_ID',
  'OBJECT_STORAGE_ENDPOINT',
  'OBJECT_STORAGE_REGION',
  'OBJECT_STORAGE_BUCKET',
  'OBJECT_STORAGE_ACCESS_KEY_ID',
  'OBJECT_STORAGE_SECRET_ACCESS_KEY',
  'OBJECT_STORAGE_FORCE_PATH_STYLE',
  'INVOICE_EMISSION_DATE',
  'FINAL_CONSUMER_MAX_TOTAL',
  'INVOICING_PROVIDER_RUC',
  'INVOICE_EMAIL_ENABLED',
  'INVOICE_EMAIL_FROM',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_SECURE',
  'SMTP_USER',
  'SMTP_PASSWORD',
  'SMTP_TIMEOUT_MS',
  'INVOICE_DELIVERY_CONCURRENCY',
  'PUBLIC_API_ENABLED',
  'PUBLIC_API_RATE_LIMIT_ENABLED',
  'PUBLIC_API_RATE_LIMIT_PER_MINUTE',
  'PUBLIC_API_RATE_LIMIT_BURST',
  'PUBLIC_API_TENANT_RATE_LIMIT_PER_MINUTE',
  'PUBLIC_API_TENANT_RATE_LIMIT_BURST',
] as const;
type EnvVar = (typeof ENV_VARS)[number];
export type EnvDefaults = Partial<Record<EnvVar, string>>;

// Defaults that don't depend on the environment
const DEFAULTS: EnvDefaults = {
  HTTP_PORT: '3173',
  JWT_ISSUER: 'faclab-core',
  JWT_AUDIENCE: 'faclab-invoicing',
  SESSION_CHECK_ENABLED: 'true',
  SESSION_CHECK_CACHE_SECONDS: '5',
  SRI_TIMEOUT_MS: '30000',
  INVOICE_RETRY_INTERVAL_MS: '60000',
  INVOICE_WORKER_CONCURRENCY: '4',
  INVOICE_POLL_INTERVAL_MS: '1000',
  INVOICE_LOCK_TIMEOUT_MS: '120000',
  // As in faclab-core: the API runs everything unless the deployment has a worker of its own
  RUN_BACKGROUND: 'true',
  WORKER_METRICS_INTERVAL_MS: '60000',
  // Set at build time (tag or commit SHA); instrumentation.ts reads it too
  SERVICE_VERSION: 'dev',
  OBJECT_STORAGE_FORCE_PATH_STYLE: 'true',
  INVOICE_EMISSION_DATE: 'sale',
  // ficha técnica 2.34, 9.10: above this the invoice needs the buyer's data
  FINAL_CONSUMER_MAX_TOTAL: '50',
  INVOICE_EMAIL_ENABLED: 'true',
  // Submission with STARTTLS, what every transactional provider offers
  SMTP_PORT: '587',
  SMTP_SECURE: 'false',
  SMTP_TIMEOUT_MS: '20000',
  INVOICE_DELIVERY_CONCURRENCY: '2',
  // The public API (S6.3): the same limits as faclab-core's
  PUBLIC_API_ENABLED: 'true',
  PUBLIC_API_RATE_LIMIT_ENABLED: 'true',
  PUBLIC_API_RATE_LIMIT_PER_MINUTE: '600',
  PUBLIC_API_RATE_LIMIT_BURST: '50',
  PUBLIC_API_TENANT_RATE_LIMIT_PER_MINUTE: '1200',
  PUBLIC_API_TENANT_RATE_LIMIT_BURST: '100',
};

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

export class ConfigError extends Error {
  constructor(environment: string, problems: string[]) {
    super(
      `Invalid configuration for NODE_ENV=${environment}:\n` +
        problems.map((problem) => `- ${problem}`).join('\n'),
    );
    this.name = 'ConfigError';
  }
}

const isBlank = (value: string | undefined): value is undefined =>
  value === undefined || value.trim() === '';

const isAppEnvironment = (value: string): value is AppEnvironment =>
  (APP_ENVIRONMENTS as readonly string[]).includes(value);

const commaList = (value: string) =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

const positiveInt = z.coerce.number().int().positive();

const booleanFlag = z.enum(['true', 'false']).transform((value) => value === 'true');

// A lease shorter than this could run out while its worker still waits for the SRI
const MIN_LOCK_TIMEOUT_SRI_CALLS = 2;
// …or for the mail server: connecting, its greeting and the message each wait up to the timeout
const MIN_LOCK_TIMEOUT_SMTP_CALLS = 3;
// Slots of both workers: each holds a database connection while it saves, and the pool has 10
const MAX_WORKER_SLOTS = 8;

const isHttpUrl = (value: string) => {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

const isPostgresUrl = (value: string) => {
  try {
    return ['postgres:', 'postgresql:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

const sriSimulatorWsdl = (production: boolean) =>
  z
    .string()
    .refine(isHttpUrl, 'must be an http:// or https:// URL')
    .optional()
    .refine((value) => !production || value === undefined, "can't be set in production");

function schemaFor(environment: AppEnvironment) {
  const production = environment === 'production';
  return z
    .object({
      KAFKA_BROKERS: z
        .string()
        .transform(commaList)
        .pipe(z.array(z.string()).nonempty('must list at least one broker')),
      DATABASE_URL: z
        .string()
        .refine(isPostgresUrl, 'must be a postgres:// or postgresql:// connection string'),
      CORS_ORIGINS: z
        .string()
        .transform(commaList)
        .pipe(z.array(z.string()).nonempty('must list at least one origin'))
        .refine((origins) => !production || !origins.includes('*'), "can't be * outside local"),
      JWT_JWKS_URL: z.string().refine(isHttpUrl, 'must be an http:// or https:// URL'),
      JWT_ISSUER: z.string(),
      JWT_AUDIENCE: z.string().min(1),
      // false only checks the token's signature: the rollback switch of S9.4
      SESSION_CHECK_ENABLED: booleanFlag,
      SESSION_CHECK_CACHE_SECONDS: z.coerce.number().int().min(0).max(60),
      // Without it, /api/auth/session of the host that publishes JWT_JWKS_URL
      CORE_SESSION_URL: z
        .string()
        .refine(isHttpUrl, 'must be an http:// or https:// URL')
        .optional(),
      // Losing or changing it makes every stored certificate unreadable
      CERTIFICATE_PASSWORD_KEY: z
        .string()
        .refine(
          (value) => Buffer.from(value, 'base64').length === 32,
          'must be 32 random bytes in base64',
        ),
      HTTP_PORT: z.coerce.number().int().min(1).max(65535),
      LOG_LEVEL: z.enum(LOG_LEVELS),
      SRI_TIMEOUT_MS: positiveInt,
      // A simulator in place of celcer, for end-to-end tests (S9.1); never in production
      SRI_TEST_RECEPTION_WSDL: sriSimulatorWsdl(production),
      SRI_TEST_AUTHORIZATION_WSDL: sriSimulatorWsdl(production),
      INVOICE_RETRY_INTERVAL_MS: positiveInt,
      // Each slot holds a database connection while it saves: keep it under the pool's 10
      INVOICE_WORKER_CONCURRENCY: positiveInt.max(8),
      INVOICE_POLL_INTERVAL_MS: positiveInt,
      INVOICE_LOCK_TIMEOUT_MS: positiveInt,
      RUN_BACKGROUND: booleanFlag,
      // At least the metrics' export interval (30 s): sampling more often adds queries, not data
      WORKER_METRICS_INTERVAL_MS: positiveInt.min(30_000),
      SERVICE_VERSION: z.string(),
      // sales.confirmed v1 names no company: only a development setup invoices it, with this one
      SALES_V1_TENANT_ID: z
        .string()
        .uuid()
        .optional()
        .refine((value) => !production || value === undefined, "can't be set in production"),
      // Empty: AWS S3 itself
      OBJECT_STORAGE_ENDPOINT: z
        .string()
        .refine(isHttpUrl, 'must be an http:// or https:// URL')
        .optional(),
      OBJECT_STORAGE_REGION: z.string().min(1),
      OBJECT_STORAGE_BUCKET: z.string().min(1),
      OBJECT_STORAGE_ACCESS_KEY_ID: z.string().min(1),
      OBJECT_STORAGE_SECRET_ACCESS_KEY: z.string().min(1),
      OBJECT_STORAGE_FORCE_PATH_STYLE: booleanFlag,
      INVOICE_EMISSION_DATE: z.enum(EMISSION_DATE_RULES),
      FINAL_CONSUMER_MAX_TOTAL: z.coerce.number().positive(),
      INVOICING_PROVIDER_RUC: z
        .string()
        .regex(/^\d{13}$/, 'must be a RUC of 13 digits')
        .optional(),
      INVOICE_EMAIL_ENABLED: booleanFlag,
      INVOICE_EMAIL_FROM: z.string().email('must be an email address').optional(),
      SMTP_HOST: z.string().min(1).optional(),
      SMTP_PORT: z.coerce.number().int().min(1).max(65535),
      SMTP_SECURE: booleanFlag,
      SMTP_USER: z.string().min(1).optional(),
      SMTP_PASSWORD: z.string().min(1).optional(),
      SMTP_TIMEOUT_MS: positiveInt,
      INVOICE_DELIVERY_CONCURRENCY: positiveInt.max(4),
      PUBLIC_API_ENABLED: booleanFlag,
      PUBLIC_API_RATE_LIMIT_ENABLED: booleanFlag,
      PUBLIC_API_RATE_LIMIT_PER_MINUTE: positiveInt,
      PUBLIC_API_RATE_LIMIT_BURST: positiveInt,
      PUBLIC_API_TENANT_RATE_LIMIT_PER_MINUTE: positiveInt,
      PUBLIC_API_TENANT_RATE_LIMIT_BURST: positiveInt,
    })
    .refine(
      (values) =>
        values.INVOICE_LOCK_TIMEOUT_MS >= MIN_LOCK_TIMEOUT_SRI_CALLS * values.SRI_TIMEOUT_MS,
      {
        message: `must be at least ${MIN_LOCK_TIMEOUT_SRI_CALLS} times SRI_TIMEOUT_MS`,
        path: ['INVOICE_LOCK_TIMEOUT_MS'],
      },
    )
    .refine(
      (values) =>
        values.INVOICE_LOCK_TIMEOUT_MS >= MIN_LOCK_TIMEOUT_SMTP_CALLS * values.SMTP_TIMEOUT_MS,
      {
        message: `must be at least ${MIN_LOCK_TIMEOUT_SMTP_CALLS} times SMTP_TIMEOUT_MS`,
        path: ['INVOICE_LOCK_TIMEOUT_MS'],
      },
    )
    .refine(
      (values) =>
        values.INVOICE_WORKER_CONCURRENCY + values.INVOICE_DELIVERY_CONCURRENCY <= MAX_WORKER_SLOTS,
      {
        message: `plus INVOICE_WORKER_CONCURRENCY must be at most ${MAX_WORKER_SLOTS}`,
        path: ['INVOICE_DELIVERY_CONCURRENCY'],
      },
    )
    .refine((values) => !values.INVOICE_EMAIL_ENABLED || values.SMTP_HOST !== undefined, {
      message: 'is required while INVOICE_EMAIL_ENABLED is true',
      path: ['SMTP_HOST'],
    })
    .refine((values) => !values.INVOICE_EMAIL_ENABLED || values.INVOICE_EMAIL_FROM !== undefined, {
      message: 'is required while INVOICE_EMAIL_ENABLED is true',
      path: ['INVOICE_EMAIL_FROM'],
    })
    .refine((values) => (values.SMTP_USER === undefined) === (values.SMTP_PASSWORD === undefined), {
      message: 'must be set together with SMTP_USER',
      path: ['SMTP_PASSWORD'],
    })
    .refine(
      (values) =>
        (values.SRI_TEST_RECEPTION_WSDL === undefined) ===
        (values.SRI_TEST_AUTHORIZATION_WSDL === undefined),
      {
        // Half a simulator would send to one service and ask the other
        message: 'must be set together with SRI_TEST_RECEPTION_WSDL',
        path: ['SRI_TEST_AUTHORIZATION_WSDL'],
      },
    );
}

// Messages name the variable but never echo its value, which may be a secret (zod's own don't
// either)
const errorMap: z.ZodErrorMap = (issue) => {
  if (issue.code === 'invalid_type' && issue.input === undefined) return 'is required';
  if (issue.code === 'invalid_value') return `must be one of: ${issue.values.join(', ')}`;
  return undefined;
};

/**
 * Builds the configuration from environment variables. NODE_ENV picks the defaults: `local` has one
 * for everything, `production` refuses to start without the values that depend on where it runs.
 */
export function parseConfig(env: Record<string, string | undefined>): AppConfig {
  const environment = isBlank(env.NODE_ENV) ? 'local' : env.NODE_ENV.trim();
  if (!isAppEnvironment(environment)) {
    throw new ConfigError(environment, ['NODE_ENV must be one of: local, production']);
  }

  const defaults: EnvDefaults = {
    ...DEFAULTS,
    ...(environment === 'production' ? PRODUCTION_DEFAULTS : LOCAL_DEFAULTS),
  };
  const raw = Object.fromEntries(
    ENV_VARS.map((name) => {
      const value = env[name];
      return [name, isBlank(value) ? defaults[name] : value];
    }),
  );

  const result = schemaFor(environment).safeParse(raw, { error: errorMap });
  if (!result.success) {
    throw new ConfigError(
      environment,
      result.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`),
    );
  }

  const values = result.data;
  return {
    serviceName: 'faclab-invoicing',
    serviceVersion: values.SERVICE_VERSION,
    logger: {
      level: values.LOG_LEVEL,
    },
    http: {
      port: values.HTTP_PORT,
      host: '0.0.0.0',
      corsOrigins: values.CORS_ORIGINS,
    },
    externalServices: {
      sriEndpoints: {
        ...SRI_ENDPOINTS,
        test: {
          receptionWsdl: values.SRI_TEST_RECEPTION_WSDL ?? SRI_ENDPOINTS.test.receptionWsdl,
          authorizationWsdl:
            values.SRI_TEST_AUTHORIZATION_WSDL ?? SRI_ENDPOINTS.test.authorizationWsdl,
        },
      },
      sriProductionAllowed: environment === 'production',
      sriTimeoutMs: values.SRI_TIMEOUT_MS,
    },
    signing: {
      passwordKey: values.CERTIFICATE_PASSWORD_KEY,
    },
    invoiceRecovery: {
      intervalMs: values.INVOICE_RETRY_INTERVAL_MS,
    },
    invoiceQueue: {
      concurrency: values.INVOICE_WORKER_CONCURRENCY,
      pollIntervalMs: values.INVOICE_POLL_INTERVAL_MS,
      lockTimeoutMs: values.INVOICE_LOCK_TIMEOUT_MS,
    },
    runBackground: values.RUN_BACKGROUND,
    telemetry: {
      metricsIntervalMs: values.WORKER_METRICS_INTERVAL_MS,
    },
    kafka: {
      brokers: values.KAFKA_BROKERS,
      groupId: 'faclab-invoicing',
      salesV1TenantId: values.SALES_V1_TENANT_ID?.toLowerCase() ?? null,
    },
    database: {
      url: values.DATABASE_URL,
    },
    objectStorage: {
      endpoint: values.OBJECT_STORAGE_ENDPOINT ?? null,
      region: values.OBJECT_STORAGE_REGION,
      bucket: values.OBJECT_STORAGE_BUCKET,
      accessKeyId: values.OBJECT_STORAGE_ACCESS_KEY_ID,
      secretAccessKey: values.OBJECT_STORAGE_SECRET_ACCESS_KEY,
      forcePathStyle: values.OBJECT_STORAGE_FORCE_PATH_STYLE,
    },
    invoiceEmail: {
      enabled: values.INVOICE_EMAIL_ENABLED,
      from: values.INVOICE_EMAIL_FROM ?? null,
      smtp: {
        host: values.SMTP_HOST ?? null,
        port: values.SMTP_PORT,
        secure: values.SMTP_SECURE,
        requireTls: environment === 'production' && !values.SMTP_SECURE,
        user: values.SMTP_USER ?? null,
        password: values.SMTP_PASSWORD ?? null,
        timeoutMs: values.SMTP_TIMEOUT_MS,
      },
      concurrency: values.INVOICE_DELIVERY_CONCURRENCY,
    },
    publicApi: {
      enabled: values.PUBLIC_API_ENABLED,
      rateLimit: {
        enabled: values.PUBLIC_API_RATE_LIMIT_ENABLED,
        client: {
          perMinute: values.PUBLIC_API_RATE_LIMIT_PER_MINUTE,
          burst: values.PUBLIC_API_RATE_LIMIT_BURST,
        },
        tenant: {
          perMinute: values.PUBLIC_API_TENANT_RATE_LIMIT_PER_MINUTE,
          burst: values.PUBLIC_API_TENANT_RATE_LIMIT_BURST,
        },
      },
    },
    invoicing: {
      emissionDate: values.INVOICE_EMISSION_DATE,
      finalConsumerMaxTotal: values.FINAL_CONSUMER_MAX_TOTAL,
      providerRuc: values.INVOICING_PROVIDER_RUC ?? null,
    },
    auth: {
      jwksUrl: values.JWT_JWKS_URL,
      issuer: values.JWT_ISSUER,
      audience: values.JWT_AUDIENCE,
      sessionCheck: {
        enabled: values.SESSION_CHECK_ENABLED,
        url: values.CORE_SESSION_URL ?? new URL('/api/auth/session', values.JWT_JWKS_URL).href,
        cacheMs: values.SESSION_CHECK_CACHE_SECONDS * 1000,
      },
    },
    timezone: 'America/Guayaquil',
    environment,
  };
}

function loadConfig(): AppConfig {
  return parseConfig(process.env);
}

export default loadConfig;

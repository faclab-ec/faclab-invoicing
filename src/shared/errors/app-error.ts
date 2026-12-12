export abstract class AppError extends Error {
  abstract readonly statusCode: number;
  abstract readonly code: string;

  constructor(message: string) {
    super(message);
    this.name = this.constructor.name;
    // Required for correct instanceof checks when targeting CommonJS
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class NotFoundError extends AppError {
  readonly statusCode = 404;
  readonly code = 'NOT_FOUND';
}

/** A request this service can't take; `code` names the case when the client must tell it apart */
export class BadRequestError extends AppError {
  readonly statusCode = 400;

  constructor(
    message: string,
    readonly code: string = 'BAD_REQUEST',
  ) {
    super(message);
  }
}

export class ValidationError extends AppError {
  readonly statusCode = 422;
  readonly code = 'VALIDATION_ERROR';
}

export class InternalError extends AppError {
  readonly statusCode = 500;
  readonly code = 'INTERNAL_ERROR';
}

export class ConflictError extends AppError {
  readonly statusCode = 409;

  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Well-formed but not acceptable, with a code of its own (e.g. a certificate of another RUC) */
export class UnprocessableError extends AppError {
  readonly statusCode = 422;

  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** A service this one depends on (object storage) is down: worth trying again later */
export class ServiceUnavailableError extends AppError {
  readonly statusCode = 503;

  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The object storage failed (the documents, the logo): the request can be tried again later */
export const storageUnavailable = () =>
  new ServiceUnavailableError(
    'STORAGE_UNAVAILABLE',
    'The document storage is not available, try again later',
  );

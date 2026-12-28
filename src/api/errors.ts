export class LmTermError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LmTermError";
    this.code = code;
  }
}

export class ConfigError extends LmTermError {
  constructor(message: string) {
    super("config_error", message);
    this.name = "ConfigError";
  }
}

export class UsageError extends LmTermError {
  constructor(message: string) {
    super("usage_error", message);
    this.name = "UsageError";
  }
}

export class ConnectionError extends LmTermError {
  readonly endpoint: string;
  constructor(endpoint: string, message: string, options?: { cause?: unknown }) {
    super("connection_error", message, options);
    this.name = "ConnectionError";
    this.endpoint = endpoint;
  }
}

export class AuthError extends LmTermError {
  readonly status: number;
  constructor(message: string, status = 401) {
    super("auth_error", message);
    this.name = "AuthError";
    this.status = status;
  }
}

export class IncompatibleApiError extends LmTermError {
  readonly status: number;
  constructor(message: string, status = 404) {
    super("incompatible_api", message);
    this.name = "IncompatibleApiError";
    this.status = status;
  }
}

export class ApiError extends LmTermError {
  readonly status: number;
  readonly type: string;
  readonly detailCode?: string;
  readonly param?: string;
  readonly endpoint: string;
  constructor(args: {
    status: number;
    type: string;
    message: string;
    code?: string;
    param?: string;
    endpoint?: string;
    codeName?: string;
  }) {
    super(args.codeName ?? "api_error", args.message);
    this.name = "ApiError";
    this.status = args.status;
    this.type = args.type;
    this.detailCode = args.code;
    this.param = args.param;
    this.endpoint = args.endpoint ?? "";
  }
}

export class CancelledError extends LmTermError {
  constructor(message = "Cancelled") {
    super("cancelled", message);
    this.name = "CancelledError";
  }
}

export class NotFoundError extends LmTermError {
  constructor(message: string) {
    super("not_found", message);
    this.name = "NotFoundError";
  }
}

export class LmsCliError extends LmTermError {
  readonly exitCode: number;
  constructor(message: string, exitCode: number) {
    super("lms_cli_error", message);
    this.name = "LmsCliError";
    this.exitCode = exitCode;
  }
}

export function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof CancelledError) return true;
  if (typeof err === "object" && err !== null) {
    const name = (err as { name?: string }).name;
    if (name === "AbortError" || name === "TimeoutError") return true;
  }
  return false;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

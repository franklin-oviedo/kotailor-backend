export class HttpException extends Error {
  constructor(message: string, private readonly status: number) {
    super(message);
  }

  getStatus(): number {
    return this.status;
  }
}

export class BadRequestException extends HttpException {
  constructor(message = 'Bad Request') { super(message, 400); }
}

export class ForbiddenException extends HttpException {
  constructor(message = 'Forbidden') { super(message, 403); }
}

export class UnauthorizedException extends HttpException {
  constructor(message = 'Unauthorized') { super(message, 401); }
}

export class ServiceUnavailableException extends HttpException {
  constructor(message = 'Service Unavailable') { super(message, 503); }
}

export class NotFoundException extends HttpException {
  constructor(message = 'Not Found') { super(message, 404); }
}

export class ConflictException extends HttpException {
  constructor(message = 'Conflict') { super(message, 409); }
}

export class Logger {
  constructor(private readonly context: string) {}

  warn(message: string): void {
    console.warn(this.context, message);
  }

  error(message: string): void {
    console.error(this.context, message);
  }
}

export function Injectable(): ClassDecorator {
  return () => undefined;
}

export function Inject(_token: unknown): ParameterDecorator {
  return () => undefined;
}

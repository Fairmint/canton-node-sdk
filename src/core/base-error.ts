import { type ErrorContext } from './errors';

/**
 * Root of the SDK's error hierarchy: carries a machine-readable `code` and optional JSON-serializable `context`, and
 * keeps `instanceof` working for subclasses when compiled to older targets. Not part of the public surface; consumers
 * use {@link CantonError} and its subclasses.
 */
export class BaseError extends Error {
  public override readonly name: string;

  constructor(
    message: string,
    public readonly code: string,
    public readonly context?: ErrorContext
  ) {
    super(message);
    this.name = 'BaseError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

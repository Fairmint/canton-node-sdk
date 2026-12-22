import { z } from 'zod';
import { CantonError } from '../errors';

export class WebSocketErrorUtils {
  /** @throws CantonError if parsing fails */
  static parseUnion<T>(msg: unknown, unionSchema: z.ZodSchema<T>, operationName: string): T {
    try {
      return unionSchema.parse(msg);
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new CantonError(
          `Failed to parse ${operationName} message: ${error.issues.map((e) => e.message).join(', ')}`,
          'VALIDATION_ERROR',
          { originalMessage: msg, validationErrors: error.issues }
        );
      }
      throw new CantonError(
        `Failed to parse ${operationName} message: ${error instanceof Error ? error.message : String(error)}`,
        'VALIDATION_ERROR',
        { originalMessage: msg }
      );
    }
  }

  /** @throws CantonError if JSON parsing fails */
  static safeJsonParse(data: string, context: string): unknown {
    try {
      return JSON.parse(data);
    } catch (error) {
      throw new CantonError(
        `Failed to parse JSON in ${context}: ${error instanceof Error ? error.message : String(error)}`,
        'VALIDATION_ERROR',
        { rawData: data, context }
      );
    }
  }
}

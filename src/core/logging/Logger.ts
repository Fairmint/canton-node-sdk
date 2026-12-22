/** Priority of each log level; a lower number is more severe. */
export const LogLevels = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
} as const;

/** A message is logged when its level is at least as severe as the configured minimum. */
export type LogLevel = keyof typeof LogLevels;

/** @deprecated Use LogLevels instead */
export const LOG_LEVEL_VALUES: Record<LogLevel, number> = LogLevels;

/**
 * Logger interface for SDK operations. Implement it to integrate with your logging infrastructure, or use
 * {@link FileLogger} (JSON logs on disk, the default), {@link ConsoleLogger} or {@link CompositeLogger}.
 */
export interface Logger {
  /** Logs an API request and its response. Called by HttpClient for every HTTP call. */
  logRequestResponse(url: string, request: unknown, response: unknown): Promise<void>;

  /** Logs a debug message. Only shown when log level is `'debug'`. */
  debug?(message: string, context?: Record<string, unknown>): void;

  /** Logs an info message. Shown at `'info'` and `'debug'` levels. */
  info?(message: string, context?: Record<string, unknown>): void;

  /** Logs a warning. Shown at `'warn'`, `'info'`, and `'debug'` levels. */
  warn?(message: string, context?: Record<string, unknown>): void;

  /** Logs an error. Always shown regardless of log level. */
  error?(message: string, context?: Record<string, unknown>): void;
}

export interface LoggerConfig {
  /** Enable or disable logging (default: true). */
  readonly enableLogging?: boolean;
  /** Directory for log files (FileLogger only). */
  readonly logDir?: string;
  /** Minimum log level to output (default: 'info'). */
  readonly logLevel?: LogLevel;
}

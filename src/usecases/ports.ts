export interface Store {
  /** Cheap check that the store answers (readiness). */
  ping(): Promise<void>;
}

export interface Logger {
  info(fields: object, message?: string): void;
  warn(fields: object, message?: string): void;
  error(fields: object, message?: string): void;
}

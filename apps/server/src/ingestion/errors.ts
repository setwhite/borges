import { isUuid } from "../contracts/ids.js";

export type IngestionErrorCode = "source_not_found" | "invalid_request";

export class IngestionError extends Error {
  readonly code: IngestionErrorCode;

  constructor(code: IngestionErrorCode, message: string) {
    super(message);
    this.name = "IngestionError";
    this.code = code;
  }
}

export function requireUuid(value: string, field: string): void {
  if (!isUuid(value)) {
    throw new IngestionError(
      "invalid_request",
      `${field} must be a UUID: ${value}`,
    );
  }
}

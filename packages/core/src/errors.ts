import { z } from "zod";

export type RelaykitErrorCode =
  | "config_missing"
  | "config_invalid"
  | "invalid_input"
  | "not_found"
  | "telegram_api"
  | "network"
  | "internal";

export class RelaykitError extends Error {
  readonly code: RelaykitErrorCode;

  constructor(code: RelaykitErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RelaykitError";
    this.code = code;
  }
}

export function toRelaykitError(error: unknown): RelaykitError {
  if (error instanceof RelaykitError) {
    return error;
  }

  if (error instanceof z.ZodError) {
    return new RelaykitError("invalid_input", z.prettifyError(error), { cause: error });
  }

  const message = error instanceof Error ? error.message : String(error);
  return new RelaykitError("internal", message, { cause: error });
}

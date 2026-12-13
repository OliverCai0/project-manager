import type { ZodError } from "zod";

export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 500,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new ApiError(404, "not_found", `${what} not found`);
export const conflict = (msg: string) => new ApiError(409, "conflict", msg);
export const badRequest = (msg: string, details?: unknown) => new ApiError(400, "bad_request", msg, details);

export function fromZod(err: ZodError) {
  return new ApiError(
    422,
    "validation_error",
    "Invalid input",
    err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  );
}

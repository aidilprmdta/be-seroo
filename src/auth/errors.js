import { AppError } from "../core/AppError.js";

export class AuthError extends AppError {}

export function invalidCredentials() {
  return new AuthError(
    "INVALID_CREDENTIALS",
    401,
    "Email atau password tidak valid.",
  );
}

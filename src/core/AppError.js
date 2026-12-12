/**
 * Base domain error for all backend application modules.
 * Enforces encapsulation of error metadata and polymorphic HTTP serialization.
 */
export class AppError extends Error {
  #code;
  #statusCode;
  #details;

  constructor(code, statusCode = 400, message = "Terjadi kesalahan.", details = undefined) {
    super(message);
    this.name = new.target.name;
    this.#code = code;
    this.#statusCode = statusCode;
    this.#details = details;
  }

  get code() {
    return this.#code;
  }

  get statusCode() {
    return this.#statusCode;
  }

  get status() {
    return this.#statusCode;
  }

  get details() {
    return this.#details;
  }

  toJSON(requestId) {
    return {
      success: false,
      error: {
        code: this.#code,
        message: this.message,
        ...(requestId ? { requestId } : {}),
      },
    };
  }
}

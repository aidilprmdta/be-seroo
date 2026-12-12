/**
 * Abstract base class for backend domain services.
 * Encapsulates Prisma client access and shared transaction helpers.
 */
export class BaseService {
  #prisma;

  constructor(prisma) {
    if (new.target === BaseService) {
      throw new TypeError("BaseService is abstract and cannot be instantiated directly.");
    }
    this.#prisma = prisma;
  }

  get prisma() {
    return this.#prisma;
  }

  async runInTransaction(callback, options) {
    return this.#prisma.$transaction(callback, options);
  }
}

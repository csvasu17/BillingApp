/** An error whose message is safe to return to the caller, with the HTTP status to use. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

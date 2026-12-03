/** An error the iPhone app shows, with the HTTP status Codync's host would send. */
export class PhoneApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

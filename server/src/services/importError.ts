/** An import or AI failure with a message that's safe to show the user. */
export class ImportError extends Error {
  constructor(message: string, public status = 422) {
    super(message);
  }
}

/** What a caught value has to say: an `Error`'s message, or the value as text, since anything can be thrown. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** In an editable API record a masked credential means "reuse the saved value". */
export const SECRET_PLACEHOLDER = "********";

export function isCredentialField(key: string): boolean {
  return /^(?:password|aokeys|birdprivatekey|privatekey|remotepublickey|sharedsecret|secret)$/i.test(key);
}

/** Conflict panels may include both server data and secrets typed locally. */
export function credentialSafeSummary(value: unknown): string {
  return JSON.stringify(value, (key, item: unknown) =>
    isCredentialField(key) && item ? SECRET_PLACEHOLDER : item, 2);
}

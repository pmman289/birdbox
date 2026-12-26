import { isBirdSourceField, redactBirdSource, SECRET_PLACEHOLDER } from "./credential-text.js";

export { SECRET_PLACEHOLDER };

export function isCredentialField(key: string): boolean {
  return /^(?:password|aokeys|birdprivatekey|privatekey|remotepublickey|sharedsecret|secret)$/i.test(key);
}

/** Conflict panels may include both server data and secrets typed locally. */
export function credentialSafeSummary(value: unknown): string {
  return JSON.stringify(value, (key, item: unknown) => {
    if (isCredentialField(key) && item) return SECRET_PLACEHOLDER;
    return typeof item === "string" && isBirdSourceField(key) ? redactBirdSource(item, key) : item;
  }, 2);
}

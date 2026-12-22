import {
  decryptCredentialSecret,
  encodeCredentialSecretForMemory,
  decodeCredentialSecretFromMemory,
  encryptCredentialSecret,
  resolveCredentialEncryptionMaterial,
} from "./credential_encryption.js";

/** Encodes an API key for storage (encrypt when persistent storage is configured). */
export function encodeStoredApiKey(apiKey: string): string {
  const encryptionMaterial = resolveCredentialEncryptionMaterial();
  if (encryptionMaterial) {
    return `enc:${encryptCredentialSecret(apiKey)}`;
  }

  return encodeCredentialSecretForMemory(apiKey);
}

/** Decodes a stored API key value. Never log the result. */
export function decodeStoredApiKey(stored: string): string {
  if (stored.startsWith("mem:")) {
    return decodeCredentialSecretFromMemory(stored);
  }

  if (stored.startsWith("enc:")) {
    return decryptCredentialSecret(stored.slice(4));
  }

  throw new Error("Stored credential secret is not in a recognised format.");
}

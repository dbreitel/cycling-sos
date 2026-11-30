const encoder = new TextEncoder();

export function bytes(text) {
  return encoder.encode(text);
}

export function hex(array) {
  return Array.from(array, byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes(text)));
}

export async function hmac(key, message) {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, bytes(message)));
}

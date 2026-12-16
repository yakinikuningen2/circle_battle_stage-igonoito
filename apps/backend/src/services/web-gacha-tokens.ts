import type { z } from "zod";
import type { WebGachaConfig } from "./web-gacha-discord";

const encoder = new TextEncoder();
const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

export function randomToken() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function codeChallenge(verifier: string) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))));
}

// The cookie and draft ticket are opaque to the browser: neither Discord IDs
// nor the player's previous challenge/post IDs appear in our JSON responses.
export async function webTokens(cfg: WebGachaConfig) {
  const key = await crypto.subtle.importKey(
    "raw",
    await crypto.subtle.digest("SHA-256", encoder.encode(cfg.LOG_GACHA_SECRET)),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
  const associatedData = (purpose: string) =>
    encoder.encode(
      JSON.stringify([
        "log-web-v1",
        purpose,
        cfg.LOG_WEB_ORIGIN,
        cfg.DISCORD_CLIENT_ID,
        cfg.DISCORD_GUILD_ID,
        cfg.DISCORD_ALLOWED_CHANNEL_ID,
        cfg.DISCORD_ALLOWED_ROLE_ID,
      ]),
    );

  return {
    async issue(purpose: string, data: object, seconds: number) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: associatedData(purpose) },
        key,
        encoder.encode(JSON.stringify({ ...data, expires: Date.now() + seconds * 1000 })),
      );
      return base64url(new Uint8Array([...iv, ...new Uint8Array(ciphertext)]));
    },
    async read<T extends z.ZodTypeAny>(
      purpose: string,
      value: string | undefined,
      schema: T,
    ): Promise<z.infer<T> | null> {
      if (!value || !/^[\w-]{40,4096}$/.test(value)) return null;
      try {
        const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
          c.charCodeAt(0),
        );
        if (base64url(bytes) !== value) return null;
        const raw = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: associatedData(purpose) },
          key,
          bytes.slice(12),
        );
        const { expires, ...data } = JSON.parse(new TextDecoder().decode(raw));
        if (typeof expires !== "number" || expires <= Date.now()) return null;
        return schema.parse(data);
      } catch {
        return null;
      }
    },
  };
}

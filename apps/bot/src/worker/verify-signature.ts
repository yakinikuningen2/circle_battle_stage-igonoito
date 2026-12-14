export const DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS = 300;

export type SignatureFailureReason =
  | "missing_headers"
  | "invalid_timestamp"
  | "stale_timestamp"
  | "invalid_hex"
  | "invalid_signature"
  | "crypto_error";

export type VerifySignatureResult = { ok: true } | { ok: false; reason: SignatureFailureReason };

export interface VerifyDiscordSignatureParams {
  signatureHex: string | undefined;
  timestamp: string | undefined;
  rawBody: Uint8Array;
  publicKeyHex: string;
  nowMs?: number;
  maxTimestampSkewSeconds?: number;
}

const ED25519_PUBLIC_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
const textEncoder = new TextEncoder();

// 同一アイソレート内で PublicKey の CryptoKey 変換を再利用し、毎リクエストの CPU 消費を抑える
const cachedPublicKeys = new Map<string, Promise<CryptoKey>>();

export const hexToBytes = (hex: string, expectedBytes: number): Uint8Array<ArrayBuffer> | null => {
  const normalized = hex.trim();
  if (normalized.length !== expectedBytes * 2 || !/^[0-9a-fA-F]+$/.test(normalized)) {
    return null;
  }
  const buffer = new ArrayBuffer(expectedBytes);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < expectedBytes; i++) {
    bytes[i] = Number.parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
};

const importEd25519PublicKey = async (publicKeyHex: string): Promise<CryptoKey> => {
  const keyBytes = hexToBytes(publicKeyHex, ED25519_PUBLIC_KEY_BYTES);
  if (!keyBytes) {
    throw new Error("Invalid public key hex");
  }

  // W3C 標準 "Ed25519" を優先し、旧 workerd 互換が必要な環境のみ "NODE-ED25519" へフォールバックする
  try {
    return await crypto.subtle.importKey("raw", keyBytes, "Ed25519", false, ["verify"]);
  } catch {
    return await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "NODE-ED25519", namedCurve: "NODE-ED25519" },
      false,
      ["verify"],
    );
  }
};

const getCachedPublicKey = (publicKeyHex: string): Promise<CryptoKey> => {
  const normalized = publicKeyHex.trim().toLowerCase();
  const existing = cachedPublicKeys.get(normalized);
  if (existing) {
    return existing;
  }
  const promise = importEd25519PublicKey(normalized).catch((err) => {
    cachedPublicKeys.delete(normalized);
    throw err;
  });
  cachedPublicKeys.set(normalized, promise);
  return promise;
};

export const verifyDiscordRequestSignature = async (
  params: VerifyDiscordSignatureParams,
): Promise<VerifySignatureResult> => {
  const signatureHex = params.signatureHex?.trim();
  const timestamp = params.timestamp?.trim();
  if (!signatureHex || !timestamp) {
    return { ok: false, reason: "missing_headers" };
  }

  if (!/^\d{1,12}$/.test(timestamp)) {
    return { ok: false, reason: "invalid_timestamp" };
  }

  const timestampSec = Number(timestamp);
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const maxSkew = params.maxTimestampSkewSeconds ?? DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS;
  if (!Number.isSafeInteger(timestampSec) || Math.abs(nowSec - timestampSec) > maxSkew) {
    return { ok: false, reason: "stale_timestamp" };
  }

  const signatureBytes = hexToBytes(signatureHex, ED25519_SIGNATURE_BYTES);
  if (!signatureBytes) {
    return { ok: false, reason: "invalid_hex" };
  }

  const timestampBytes = textEncoder.encode(timestamp);
  const payloadBuffer = new ArrayBuffer(timestampBytes.byteLength + params.rawBody.byteLength);
  const payload = new Uint8Array(payloadBuffer);
  payload.set(timestampBytes, 0);
  payload.set(params.rawBody, timestampBytes.byteLength);

  try {
    const publicKey = await getCachedPublicKey(params.publicKeyHex);
    const algoName = publicKey.algorithm.name;
    const verified = await crypto.subtle.verify(algoName, publicKey, signatureBytes, payload);
    return verified ? { ok: true } : { ok: false, reason: "invalid_signature" };
  } catch {
    return { ok: false, reason: "crypto_error" };
  }
};

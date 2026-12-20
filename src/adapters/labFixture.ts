/**
 * DEMO / LAB ONLY — deterministic Ed25519 fixture for local exchange-api auth.
 * Never use this keypair for real funds. Gated by isLabApiEnabled() (loopback).
 */

import * as ed from "@noble/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import { sha512 } from "@noble/hashes/sha512";
import { authChallenge, authVerify, type ExchangeApiError, type VerifyResponse } from "./exchangeApi";
import { isLabApiEnabled } from "../config/integration";

/** Sync ed25519 for Node ≤18 / browsers without async-only path. */
ed.etc.sha512Sync ??= (...m: Uint8Array[]) => sha512(ed.etc.concatBytes(...m));

/** Fixed lab seed (01..20) — matches Go FixtureSigner style; DEMO/LAB only.
 * Production paper builds (VITE_LAB_API≠1) DCE this string out of the bundle.
 */
export const LAB_FIXTURE_SEED_HEX =
  import.meta.env.DEV || import.meta.env.VITE_LAB_API === "1" || import.meta.env.VITE_LAB_API === "true"
    ? "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20"
    : "";

export type LabFixtureIdentity = {
  /** DEMO/LAB banner */
  label: "DEMO/LAB fixture";
  /** Legacy HMC- + 16 hex (exchange account key). */
  address: string;
  /** Economics v2 long form of the same key. */
  longAddress: string;
  pubkeyHex: string;
  seedHex: string;
};

function hexToBytes(hex: string): Uint8Array {
  const h = hex.trim().toLowerCase().replace(/^0x/, "");
  if (h.length % 2) throw new Error("odd hex length");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** HMC- + first 16 hex of sha256(ed25519 pubkey) — legacy account key. */
export function addressFromPubKey(pub: Uint8Array): string {
  const sum = sha256(pub);
  return `HMC-${bytesToHex(sum).slice(0, 16)}`;
}

/** HMC- + full sha256(ed25519 pubkey) — Economics v2 long form (same key, distinct on-chain account). */
export function longAddressFromPubKey(pub: Uint8Array): string {
  const sum = sha256(pub);
  return `HMC-${bytesToHex(sum)}`;
}

/** Accept legacy-16 or long-64; returns lowercase canonical form (not collapsed). */
export function normalizeHmcAddress(address: string): string | null {
  const a = address.trim();
  if (!/^hmc-[0-9a-fA-F]{16}$/i.test(a) && !/^hmc-[0-9a-fA-F]{64}$/i.test(a)) return null;
  return `HMC-${a.slice(4).toLowerCase()}`;
}

/** Exchange account identity: long collapses to legacy-16 (same as desk AccountIdentity). */
export function accountIdentityHmc(address: string): string | null {
  const n = normalizeHmcAddress(address);
  if (!n) return null;
  if (n.length === 4 + 64) return n.slice(0, 4 + 16);
  return n;
}

export function labFixtureIdentity(seedHex = LAB_FIXTURE_SEED_HEX): LabFixtureIdentity {
  if (!seedHex) {
    throw new Error("Lab fixture seed unavailable in this build");
  }
  const seed = hexToBytes(seedHex);
  if (seed.length !== 32) throw new Error("seed must be 32 bytes");
  const pub = ed.getPublicKey(seed);
  return {
    label: "DEMO/LAB fixture",
    address: addressFromPubKey(pub),
    longAddress: longAddressFromPubKey(pub),
    pubkeyHex: bytesToHex(pub),
    seedHex,
  };
}

export function signLabFixtureMessage(message: string | Uint8Array, seedHex = LAB_FIXTURE_SEED_HEX): string {
  if (!seedHex) throw new Error("Lab fixture seed unavailable in this build");
  const seed = hexToBytes(seedHex);
  const msg = typeof message === "string" ? new TextEncoder().encode(message) : message;
  return bytesToHex(ed.sign(msg, seed));
}

/**
 * Challenge → sign with lab fixture → verify (sets httpOnly session cookie on API origin).
 * Clearly DEMO/LAB only — requires isLabApiEnabled().
 */
export async function labFixtureConnect(
  seedHex = LAB_FIXTURE_SEED_HEX,
): Promise<(VerifyResponse & { fixture: LabFixtureIdentity }) | ExchangeApiError> {
  if (!isLabApiEnabled()) {
    return {
      ok: false,
      status: 0,
      code: "disabled",
      message: "Lab API disabled — set VITE_EXCHANGE_API_ORIGIN or VITE_LAB_API=1 (loopback only)",
    };
  }
  if (!seedHex) {
    return {
      ok: false,
      status: 0,
      code: "disabled",
      message: "Lab fixture stripped from this build (paper release)",
    };
  }
  const fixture = labFixtureIdentity(seedHex);
  // Prefer long form for auth; exchange maps it to the legacy account key.
  const ch = await authChallenge(fixture.longAddress);
  if ("ok" in ch && ch.ok === false) return ch;
  const challenge = ch as Exclude<typeof ch, ExchangeApiError>;
  const sig = signLabFixtureMessage(challenge.message, seedHex);
  const verified = await authVerify({
    challenge_id: challenge.challenge_id,
    address: fixture.longAddress,
    pubkey_ed25519: fixture.pubkeyHex,
    sig_ed25519: sig,
  });
  if ("ok" in verified && verified.ok === false) return verified;
  return { ...(verified as VerifyResponse), fixture };
}

/**
 * @vitest-environment happy-dom
 */
import { describe, expect, it, beforeEach } from "vitest";
import * as ed from "@noble/ed25519";
import { sha512 } from "@noble/hashes/sha512";
import { addressFromPubKey, longAddressFromPubKey, LAB_FIXTURE_SEED_HEX } from "./adapters/labFixture";
import { parseWalletLoginHash, walletLoginUrl, walletLoginPubKeyOwnsAddress, DEFAULT_WALLET_LOGIN_URL } from "./walletLogin";

ed.etc.sha512Sync ??= (...m: Uint8Array[]) => sha512(ed.etc.concatBytes(...m));

const id = "0b6f3f0e-6c3a-4c4e-9a54-6a5d1f1c2b3a";
const addr = "HMC-0123456789abcdef";
const pub = "ab".repeat(32);
const sig = "cd".repeat(64);

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

describe("wallet login fragment", () => {
  it("parses a well-formed v1 fragment", () => {
    expect(parseWalletLoginHash(`#hm-login=v1.${id}.${addr}.${pub}.${sig}`)).toEqual({
      challengeId: id, address: addr, pubkeyHex: pub, sigHex: sig,
    });
  });
  it("accepts a long address and other fragment params", () => {
    const long = "HMC-" + "ef".repeat(32);
    expect(parseWalletLoginHash(`#x=1&hm-login=v1.${id}.${long}.${pub}.${sig}`)?.address).toBe(long);
  });
  it("rejects anything malformed", () => {
    for (const bad of [
      "", "#", `#hm-login=v2.${id}.${addr}.${pub}.${sig}`, `#hm-login=v1.${id}.${addr}.${pub}`,
      `#hm-login=v1.not-a-uuid.${addr}.${pub}.${sig}`, `#hm-login=v1.${id}.HMC-xyz.${pub}.${sig}`,
      `#hm-login=v1.${id}.${addr}.${pub}.${sig}<script>`,
    ]) {
      expect(parseWalletLoginHash(bad)).toBeNull();
    }
  });
});

describe("walletLoginPubKeyOwnsAddress", () => {
  it("binds short and long; refuses forged long prefix", () => {
    const seed = hexToBytes(LAB_FIXTURE_SEED_HEX);
    const pubBytes = ed.getPublicKey(seed);
    const pubHex = Array.from(pubBytes, (x) => x.toString(16).padStart(2, "0")).join("");
    const short = addressFromPubKey(pubBytes);
    const long = longAddressFromPubKey(pubBytes);
    expect(walletLoginPubKeyOwnsAddress(pubHex, short)).toBe(true);
    expect(walletLoginPubKeyOwnsAddress(pubHex, long)).toBe(true);
    expect(walletLoginPubKeyOwnsAddress(pubHex, short + "0".repeat(48))).toBe(false);
    expect(walletLoginPubKeyOwnsAddress(pubHex, "HMC-0000000000000000")).toBe(false);
  });
});

describe("wallet login URL", () => {
  beforeEach(() => localStorage.clear());
  it("defaults to the local dashboard and only accepts loopback overrides", () => {
    expect(walletLoginUrl()).toBe(DEFAULT_WALLET_LOGIN_URL);
    localStorage.setItem("hackme.walletLogin.url.v1", "http://127.0.0.1:18090/exchange-login");
    expect(walletLoginUrl()).toBe("http://127.0.0.1:18090/exchange-login");
    localStorage.setItem("hackme.walletLogin.url.v1", "https://evil.example/exchange-login");
    expect(walletLoginUrl()).toBe(DEFAULT_WALLET_LOGIN_URL);
  });
});

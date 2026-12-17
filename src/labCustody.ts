/**
 * Lab custody helpers — keep SPA client checks aligned with
 * hackme-exchange-api `ledger.ValidateWithdrawDestination`.
 */

import { accountIdentityHmc } from "./adapters/labFixture";
import { isDeskConnectEnabled, isLabLoopbackApi } from "./config/integration";
import { NATIVE_WITHDRAW_MIN, USDT_WITHDRAW_MIN } from "./custodyLimits";

/** Legacy HMC- + 16 hex, or (from chain block 550,000) long HMC- + 64 hex — API enforces the height. */
const HMC_DEST_RE = /^HMC-(?:[0-9a-fA-F]{16}|[0-9a-fA-F]{64})$/;
const EVM_DEST_RE = /^0x[0-9a-fA-F]{40}$/;

/** Soft-launch desk (not lab loopback): USDT outs must be real BEP-20 0x. */
function deskRequiresEvmUsdt(): boolean {
  return isDeskConnectEnabled() && !isLabLoopbackApi();
}

/** Matches API `IsLabStubDepositAddress` / labdep prefix rejection for paper outs. */
function looksLikeLabDepositStub(dest: string): boolean {
  return /^labdep/i.test(dest.trim());
}

/** Matches API `safePaperWithdrawDest` (defense-in-depth vs stored XSS). */
export function safePaperWithdrawDest(dest: string): boolean {
  const lower = dest.toLowerCase();
  for (const prefix of ["javascript:", "data:", "vbscript:"]) {
    if (lower.startsWith(prefix)) return false;
  }
  for (let i = 0; i < dest.length; i++) {
    const c = dest.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
    const ch = dest[i]!;
    if (ch === "<" || ch === ">" || ch === '"' || ch === "'" || ch === "`") return false;
  }
  return true;
}

export type WithdrawDestCheck = { ok: true } | { ok: false; hint: string };

/**
 * Client-side withdraw destination gate (mirrors API).
 * HMC/SUP → on-chain HMC- + 16 hex (or 64 hex once the chain accepts long addresses). USDT/BTC → paper ops stubs (not HMC- / not deposit stubs).
 * Optional `selfAddress` rejects withdrawing to the session account (API ErrWithdrawSelfDest).
 */
export function validateLabWithdrawDestination(
  asset: string,
  destination: string,
  selfAddress?: string,
): WithdrawDestCheck {
  const a = asset.trim().toUpperCase();
  const dest = destination.trim();
  if (!dest) {
    return { ok: false, hint: "Amount and destination required" };
  }
  if (dest.length > 128) {
    return { ok: false, hint: "Destination too long (max 128)" };
  }
  const self = (selfAddress || "").trim();
  // Match API: AccountIdentity(dest) == session account (long collapses to legacy-16).
  const selfId = accountIdentityHmc(self);
  const destId = accountIdentityHmc(dest);
  if (selfId && destId && selfId === destId) {
    return { ok: false, hint: "Cannot withdraw to your own account address" };
  }
  // HMC + SUP share the Ed25519 rail (API ValidateWithdrawDestination).
  if (a === "HMC" || a === "SUP") {
    if (!HMC_DEST_RE.test(dest)) {
      return { ok: false, hint: `${a} destination must be HMC- + 16 hex (or HMC- + 64 hex from block 550,000)` };
    }
    return { ok: true };
  }
  if (a === "USDT") {
    // Desk / mainnet bridge: real BEP-20 0x only. Lab paper still accepts ops stubs.
    if (EVM_DEST_RE.test(dest)) return { ok: true };
    if (deskRequiresEvmUsdt()) {
      return {
        ok: false,
        hint: "USDT needs a BSC 0x… address (BEP-20) — paper stubs not accepted on desk",
      };
    }
    if (dest.toUpperCase().startsWith("HMC-") || looksLikeLabDepositStub(dest) || dest.length < 8) {
      return {
        ok: false,
        hint: "USDT needs a BSC 0x… address (BEP-20) — not HMC- or deposit stubs",
      };
    }
    if (!safePaperWithdrawDest(dest)) {
      return { ok: false, hint: "Invalid destination characters (no markup / URI schemes)" };
    }
    return { ok: true };
  }
  if (a === "BTC") {
    if (dest.toUpperCase().startsWith("HMC-") || looksLikeLabDepositStub(dest) || dest.length < 8) {
      return {
        ok: false,
        hint: "BTC needs a paper stub dest (e.g. lab-ops-btc-01) — not HMC- or deposit addresses",
      };
    }
    if (!safePaperWithdrawDest(dest)) {
      return { ok: false, hint: "Invalid destination characters (no markup / URI schemes)" };
    }
    return { ok: true };
  }
  return { ok: false, hint: `Unsupported asset ${a || "(empty)"}` };
}

/** Soft min for UI — matches API default EXCHANGE_WITHDRAW_MIN (1e6 minor = 0.01). */
export const LAB_WITHDRAW_MIN_DISPLAY = NATIVE_WITHDRAW_MIN;

export function validateLabWithdrawAmount(displayAmount: number, asset?: string): WithdrawDestCheck {
  if (!(displayAmount > 0) || !Number.isFinite(displayAmount)) {
    return { ok: false, hint: "Amount and destination required" };
  }
  const a = (asset || "").trim().toUpperCase();
  const min = a === "USDT" ? USDT_WITHDRAW_MIN : LAB_WITHDRAW_MIN_DISPLAY;
  if (displayAmount < min) {
    return { ok: false, hint: `Minimum withdraw is ${min}${a ? ` ${a}` : ""}` };
  }
  return { ok: true };
}

/**
 * Most that can be withdrawn when the fee is charged ON TOP of the amount: the wallet is
 * debited amount+fee, so entering the full balance always failed "insufficient balance"
 * (the exact trap a real user hit on 2026-11-25). Max = available - fee, floored to the
 * asset's display precision so it never rounds up past the balance.
 */
export function withdrawMaxAmount(available: number, fee: number, decimals: number): number {
  const net = available - (fee > 0 ? fee : 0);
  if (!(net > 0)) return 0;
  const factor = Math.pow(10, decimals);
  return Math.floor(net * factor) / factor;
}

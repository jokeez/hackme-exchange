/**
 * Loopback exchange-api HTTP client (private lab).
 * Does not enable isLiveMode() — public stays paper; lab opt-in uses server matching when session present.
 */

import { INTEGRATION } from "../config/integration";
import { clearServerVipVolume } from "../fees";
import { fetchWithTimeout } from "../fetchTimeout";
import { isAllowedExchangeApiOrigin, isLoopbackOrigin } from "../sanitize";
import type { Candle, OrderSide, PairId, Wallet } from "../types";

export const MINOR_UNIT_SCALE = 1e8;

export type ExchangeApiError = {
  ok: false;
  status: number;
  code: string;
  message: string;
};

export type ChallengeResponse = {
  challenge_id: string;
  address: string;
  nonce: string;
  message: string;
  expires_at: string;
};

export type VerifyResponse = {
  ok: true;
  address: string;
  csrf_token: string;
  expires_at: string;
};

export type SessionRestoreResponse =
  | {
      ok: true;
      address: string;
      csrf_token: string;
      expires_at?: string;
      session_ver?: number;
      totp?: { enabled: boolean; pending: boolean };
      note?: string;
    }
  | {
      ok: false;
      address?: string;
      note?: string;
    };

export type BalanceRow = {
  asset: string;
  available: number;
  reserved: number;
  hold?: number;
  amount: number;
};

export type BalancesResponse = {
  address: string;
  balances: BalanceRow[];
  note?: string;
};

export type HealthResponse = {
  ok: boolean;
  service?: string;
  phase?: string;
  warning?: string;
  ledger?: string;
  matching?: string;
  fees?: {
    maker_bps?: number;
    taker_bps?: number;
    vip?: string;
    regular_maker_bps?: number;
    regular_taker_bps?: number;
    /** When true / set, server convert charges spot taker (SPA may prefer API convert). */
    convert_taker_bps?: number;
    convert_fee?: boolean | string | number;
    /** Server accepts pay_fee_in_hmc on orders / convert. */
    hmc_fee_pay?: boolean | string | number;
    /** Hint string or bool — presence implies server HMC fee-pay. */
    pay_fee_in_hmc?: boolean | string | number;
    hmc_discount_pct?: number;
    /** Live API name for HMC fee discount (alias of hmc_discount_pct). */
    hmc_fee_discount_pct?: number;
  };
  /** Optional feature flags (sibling API may nest or flatten). */
  features?: {
    convert_fee?: boolean | string | number;
    hmc_fee_pay?: boolean | string | number;
  };
  convert_fee?: boolean | string | number;
  hmc_fee_pay?: boolean | string | number;
  /**
   * Lab fee-collection address (public ledger address only — never a private key).
   * From API `EXCHANGE_FEE_WALLET`; omit/empty → SPA hides the row.
   * Live API may return `{ address, note }` or a plain string.
   */
  fee_wallet?: string | { address?: string; note?: string };
  /** Optional lab trading guards (API may expose flat or nested). */
  min_notional?: number;
  min_notional_quote?: number;
  price_band_bps?: number;
  max_open_orders?: number;
  band_bps?: number;
  lab_mm?: boolean | string | number | { enabled?: boolean; seeded?: boolean; on?: boolean; active?: boolean; seed?: boolean };
  mm_seeded?: boolean | string | number;
  lab_mm_seeded?: boolean | string | number;
  lab_mm_enabled?: boolean | string | number;
  trading?: {
    min_notional?: number;
    min_notional_quote?: number;
    price_band_bps?: number;
    max_open_orders?: number;
    lab_mm?: boolean | string | number;
    mm_seeded?: boolean | string | number;
    seeded?: boolean | string | number;
  };
  risk?: {
    min_notional?: number;
    price_band_bps?: number;
    band_bps?: number;
    max_open_orders?: number;
  };
  /** Optional live market stream endpoints (WebSocket URL or path template with {pair}). */
  streams?: {
    market?: string;
    book?: string;
    l2?: string;
    trades?: string;
  };
  deposit?: { enabled?: boolean; pause?: string };
  custody_fees?: { enabled?: boolean; quote?: string; pause?: string };
  withdraw?: {
    enabled?: boolean;
    min?: number;
    daily_cap?: number;
    require_2fa?: boolean;
    note?: string;
  };
};

/** Server order snapshot (integer minors). */
export type ApiOrder = {
  id: string;
  account?: string;
  pair: string;
  side: string;
  type: string;
  price: number;
  stop_price?: number;
  qty: number;
  remaining: number;
  status: string;
  reserved_asset?: string;
  reserved_amt?: number;
  created_at?: string;
  updated_at?: string;
};

export type ApiFill = {
  id: string;
  pair: string;
  price: number;
  qty: number;
  quote: number;
  taker_order_id?: string;
  maker_order_id?: string;
  taker_account?: string;
  maker_account?: string;
  /** Relative role for viewer when counterparty is redacted (API-002). */
  role?: "taker" | "maker";
  taker_side?: string;
  taker_fee_quote?: number;
  maker_fee_quote?: number;
  /** Minor units when fee paid in HMC (−discount path). */
  taker_fee_hmc?: number;
  maker_fee_hmc?: number;
  created_at?: string;
};

export type PlaceOrderResponse = {
  ok: true;
  order: ApiOrder;
  fills: ApiFill[];
};

export type OrderSubmitBody = {
  pair: string;
  side: string;
  type: string;
  qty: number;
  price?: number;
  stop_price?: number;
  stop_limit_price?: number;
  trail_bps?: number;
  trail_pct?: number;
  /** Optional — when API supports server-side HMC fee-pay (−discount). Never an admin token. */
  pay_fee_in_hmc?: boolean;
  /** Limit only — reject if would immediately take. */
  post_only?: boolean;
  /** Limit only — GTC | IOC | FOK. */
  time_in_force?: "GTC" | "IOC" | "FOK";
};

const CSRF_STORAGE_KEY = "hackme-ex-lab-csrf";
const ADDR_STORAGE_KEY = "hackme-ex-lab-address";
const EXPIRES_STORAGE_KEY = "hackme-ex-lab-expires-ms";

let sessionCsrf = "";
let sessionAddress = "";
let sessionExpiresAtMs = 0;

export function getLabSessionMeta(): { address: string; hasCsrf: boolean } {
  if (typeof sessionStorage !== "undefined" || typeof localStorage !== "undefined") {
    if (!sessionAddress) {
      try {
        sessionAddress =
          sessionStorage.getItem(ADDR_STORAGE_KEY) ??
          (typeof localStorage !== "undefined" ? localStorage.getItem(ADDR_STORAGE_KEY) : null) ??
          "";
      } catch {
        sessionAddress = "";
      }
    }
    if (!sessionExpiresAtMs) {
      try {
        const raw = sessionStorage.getItem(EXPIRES_STORAGE_KEY);
        const n = raw ? Number(raw) : 0;
        if (Number.isFinite(n) && n > 0) sessionExpiresAtMs = n;
      } catch {
        /* ignore */
      }
    }
    // CSRF stays memory-only; clear any legacy stored CSRF from older builds.
    try {
      sessionStorage.removeItem(CSRF_STORAGE_KEY);
    } catch {
      /* ignore */
    }
  }
  return { address: sessionAddress, hasCsrf: !!sessionCsrf };
}

/** UI helper — address without CSRF after reload is stale (must reconnect). */
export function labSessionLabel(): { live: boolean; address: string; label: string } {
  const { address, hasCsrf } = getLabSessionMeta();
  if (hasCsrf && address) {
    return { live: true, address, label: address };
  }
  if (address) {
    return {
      live: false,
      address,
      label: `${address} · reconnect required`,
    };
  }
  return { live: false, address: "", label: "not connected" };
}

export function clearLabSessionMeta(): void {
  sessionCsrf = "";
  sessionAddress = "";
  sessionExpiresAtMs = 0;
  clearServerVipVolume();
  try {
    sessionStorage.removeItem(CSRF_STORAGE_KEY);
    sessionStorage.removeItem(ADDR_STORAGE_KEY);
    sessionStorage.removeItem(EXPIRES_STORAGE_KEY);
  } catch {
    /* ignore */
  }
  try {
    localStorage.removeItem(ADDR_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

/** Memory CSRF + address (tests / reconnect helpers). CSRF never written to storage. */
export function setLabSessionMeta(address: string, csrf: string, expiresAtIso?: string): void {
  persistSession(address, csrf, expiresAtIso);
}

/** JWT / session expiry from last verify or restore (0 if unknown). */
export function getSessionExpiresAtMs(): number {
  return sessionExpiresAtMs;
}

/** Milliseconds until session cookie expiry; null if unknown / not connected. */
export function sessionMsRemaining(): number | null {
  if (!sessionExpiresAtMs || sessionExpiresAtMs <= 0) return null;
  return sessionExpiresAtMs - Date.now();
}

function parseExpiresAtMs(iso: unknown): number {
  if (typeof iso !== "string" || !iso.trim()) return 0;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

function persistSession(address: string, csrf: string, expiresAtIso?: string): void {
  sessionAddress = address;
  sessionCsrf = csrf;
  if (expiresAtIso !== undefined) {
    sessionExpiresAtMs = parseExpiresAtMs(expiresAtIso);
  }
  try {
    // Address survives reload/tab close; CSRF stays memory-only (XSS→API).
    sessionStorage.setItem(ADDR_STORAGE_KEY, address);
    sessionStorage.removeItem(CSRF_STORAGE_KEY);
    if (sessionExpiresAtMs > 0) {
      sessionStorage.setItem(EXPIRES_STORAGE_KEY, String(sessionExpiresAtMs));
    } else {
      sessionStorage.removeItem(EXPIRES_STORAGE_KEY);
    }
  } catch {
    /* ignore */
  }
  try {
    localStorage.setItem(ADDR_STORAGE_KEY, address);
  } catch {
    /* ignore */
  }
}

export function exchangeApiBase(): string {
  const configured = INTEGRATION.exchangeApiOrigin.replace(/\/$/, "");
  if (!configured) return "";
  if (typeof window !== "undefined") {
    const page = window.location.origin.replace(/\/$/, "");
    // Vite dev (:5199) and preview — same-origin proxy, avoids direct :18443 spam.
    // Only for loopback lab targets (desk uses configured /desk-api or CF host as-is).
    if (page !== configured && isLoopbackOrigin(page) && isLoopbackOrigin(configured)) {
      return `${page}/exchange-api`;
    }
  }
  return configured;
}

function resolveBase(baseOverride?: string): string {
  return (baseOverride ?? exchangeApiBase()).replace(/\/$/, "");
}

function apiUrl(path: string, baseOverride?: string): string | null {
  const base = resolveBase(baseOverride);
  if (!base) return null;
  // Loopback lab OR allowlisted public desk (when INTEGRATION opted in).
  if (!isAllowedExchangeApiOrigin(base, INTEGRATION.publicDeskConnect)) return null;
  const p = path.startsWith("/") ? path : `/${path}`;
  return `${base}${p}`;
}

const disabled = (): ExchangeApiError => ({
  ok: false,
  status: 0,
  code: "disabled",
  message: "lab API not enabled",
});


async function parseJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { raw: text };
  }
}

function asError(status: number, body: unknown, fallback: string): ExchangeApiError {
  const o = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const errObj = o.error && typeof o.error === "object" ? (o.error as Record<string, unknown>) : null;
  const errStr = typeof o.error === "string" ? o.error : undefined;
  const src = errObj ?? o;
  const message = String(
    (errObj && (errObj.message ?? errObj.error)) ??
      errStr ??
      o.message ??
      fallback,
  );
  return {
    ok: false,
    status,
    code: String(src.code ?? o.code ?? `http_${status}`),
    message,
  };
}

/** True when the desk JWT cookie did not ride along (401 / "session required"). */
export function isSessionRequiredError(err: Pick<ExchangeApiError, "code" | "message" | "status">): boolean {
  const code = (err.code || "").toLowerCase();
  const msg = (err.message || "").toLowerCase();
  if (err.status === 401) return true;
  if (code === "unauthorized" || code === "session_required") return true;
  return msg.includes("session required");
}

/**
 * Hub `#exchange` iframe is third-party to the desk host — without CHIPS cookies
 * Connect looks OK (CSRF in JSON) but /balances returns session required.
 */
export function hubEmbedSessionBlockedHint(): string {
  return "Hub iframe blocked desk session cookie — click Pop out (top bar) to open the desk and see balances";
}

/** Human-readable order/API reject for ticket / toast (code + message). */
export function formatExchangeReject(err: ExchangeApiError): string {
  const code = (err.code || "").trim();
  const msg = (err.message || "").trim();
  const friendly: Record<string, string> = {
    insufficient_balance: "Insufficient balance",
    insufficient_hmc_fee: "Insufficient HMC for fee",
    min_notional: "Below minimum notional",
    price_band: "Price outside allowed band",
    post_only: "Post-only would take liquidity",
    fok_unfilled: "FOK cannot be fully filled",
    unsupported_type: "Order type not supported on lab API",
    csrf_failed: "Session expired — reconnect desk wallet",
    session_revoked: "Session revoked — reconnect desk wallet",
    unauthorized: "Unauthorized — reconnect desk wallet",
    rate_limited: "Rate limited — retry shortly",
    convert_failed: "Convert rejected",
    convert_inventory: "Convert inventory low — try a smaller size or use Spot book",
    convert_mint_disabled: "Convert inventory required — mint path off on this edge",
    no_mid: "Desk mid unavailable — wait for live ticker",
    unknown_pair: "Unsupported convert / trade pair",
    hmc_price_unavailable: "HMC mid unavailable for fee conversion",
    too_many_open: "Too many open orders",
    invalid_order: "Invalid order",
    order_too_large: "Order too large — at most 10,000 per order",
    invalid_destination: "Invalid destination address",
    max_tx_exceeded:
      "Amount exceeds soft-launch per-tx hot-wallet cap (5 HMC / 5 SUP) — withdraw in smaller chunks",
    daily_cap_exceeded: "Daily withdraw cap exceeded — try again tomorrow or smaller size",
    hot_cap_exceeded: "Hot wallet daily/tx cap exceeded — try a smaller withdraw",
  };
  if (code && msg) {
    const soft = code.replace(/_/g, " ");
    const msgLc = msg.toLowerCase();
    const softLc = soft.toLowerCase();
    // Missing JWT cookie — API returns terse "session required"; prefer reconnect copy.
    if (code === "unauthorized" && msgLc.includes("session required") && friendly[code]) {
      return friendly[code]!;
    }
    // API already sent a human sentence that starts with the soft code — prefer it.
    if (msgLc === softLc || msgLc.startsWith(softLc) || msgLc.startsWith(code.toLowerCase())) {
      return friendly[code] && msgLc === softLc ? friendly[code]! : msg;
    }
    return `${code}: ${msg}`;
  }
  if (friendly[code] && !msg) return friendly[code]!;
  return msg || code || (err.status ? `request rejected (${err.status})` : "request rejected");
}

/**
 * POST /convert — lab convert at seed/default mid (never BBO/last alone) + VIP taker fee.
 * Session+CSRF only; never sends admin token.
 */
export async function postLabConvert(
  body: {
    from: string;
    to: string;
    amount: number;
    pay_fee_in_hmc?: boolean;
  },
  timeoutMs = 8_000,
  baseOverride?: string,
): Promise<
  | {
      ok: true;
      got: number;
      net_to?: number;
      mid?: number;
      fee_quote?: number;
      fee_hmc?: number;
      fee_bps?: number;
      paid_in_hmc?: boolean;
      warning?: string;
    }
  | ExchangeApiError
> {
  const url = apiUrl("/convert", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        mode: "cors",
        credentials: "include",
        headers: csrfHeaders(true),
        body: JSON.stringify(body),
      },
      timeoutMs,
    );
    const parsed = await parseJson(res);
    if (!res.ok) return asError(res.status, parsed, "convert failed");
    const data = parsed as {
      got?: number;
      amount_to?: number;
      net_to?: number;
      mid?: number;
      fee_quote?: number;
      fee_hmc?: number;
      fee_bps?: number;
      paid_in_hmc?: boolean;
      warning?: string;
    };
    const got = Number(data.got ?? data.amount_to ?? 0);
    if (!(got > 0)) {
      return { ok: false, status: res.status, code: "convert_failed", message: "convert returned no amount" };
    }
    return {
      ok: true,
      got,
      net_to: data.net_to != null ? Number(data.net_to) : undefined,
      mid: data.mid != null ? Number(data.mid) : undefined,
      fee_quote: data.fee_quote,
      fee_hmc: data.fee_hmc,
      fee_bps: data.fee_bps,
      paid_in_hmc: data.paid_in_hmc,
      warning: data.warning,
    };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

/** GET /convert/quote — server mid/fee preview (aligns SPA with ConvertMid). */
export async function getLabConvertQuote(
  body: {
    from: string;
    to: string;
    amount: number;
    pay_fee_in_hmc?: boolean;
  },
  timeoutMs = 5_000,
  baseOverride?: string,
): Promise<
  | {
      ok: true;
      got: number;
      net_to: number;
      mid: number;
      fee_quote: number;
      fee_hmc: number;
      fee_bps: number;
      paid_in_hmc: boolean;
    }
  | ExchangeApiError
> {
  const q = new URLSearchParams({
    from: body.from,
    to: body.to,
    amount: String(Math.trunc(body.amount)),
  });
  if (body.pay_fee_in_hmc) q.set("pay_fee_in_hmc", "1");
  const url = apiUrl(`/convert/quote?${q}`, baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(url, { method: "GET", mode: "cors", credentials: "include", cache: "no-store" }, timeoutMs);
    const parsed = await parseJson(res);
    if (!res.ok) return asError(res.status, parsed, "convert quote failed");
    const data = parsed as {
      got?: number;
      net_to?: number;
      mid?: number;
      fee_quote?: number;
      fee_hmc?: number;
      fee_bps?: number;
      paid_in_hmc?: boolean;
    };
    const got = Number(data.got ?? 0);
    const mid = Number(data.mid ?? 0);
    if (!(got > 0) || !(mid > 0)) {
      return { ok: false, status: res.status, code: "convert_failed", message: "empty convert quote" };
    }
    return {
      ok: true,
      got,
      net_to: Number(data.net_to ?? got),
      mid,
      fee_quote: Number(data.fee_quote ?? 0),
      fee_hmc: Number(data.fee_hmc ?? 0),
      fee_bps: Number(data.fee_bps ?? 0),
      paid_in_hmc: !!data.paid_in_hmc,
    };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function exchangeHealth(
  timeoutMs = 2_500,
  baseOverride?: string,
): Promise<HealthResponse | ExchangeApiError> {
  const url = apiUrl("/health", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(url, { cache: "no-store", mode: "cors" }, timeoutMs);
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "health failed");
    return body as HealthResponse;
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function authChallenge(
  address: string,
  timeoutMs = 5_000,
  baseOverride?: string,
): Promise<ChallengeResponse | ExchangeApiError> {
  const url = apiUrl("/auth/challenge", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        mode: "cors",
        credentials: "include",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ address }),
      },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "challenge failed");
    return body as ChallengeResponse;
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

/** GET /auth/session — restore CSRF when httpOnly JWT cookie is still valid. */
export async function authSessionRestore(
  timeoutMs = 5_000,
  baseOverride?: string,
): Promise<SessionRestoreResponse | ExchangeApiError> {
  const url = apiUrl("/auth/session", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: "GET",
        mode: "cors",
        credentials: "include",
        cache: "no-store",
        headers: { Accept: "application/json" },
      },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "session probe failed");
    const out = body as SessionRestoreResponse;
    if (out.ok && out.csrf_token && out.address) {
      persistSession(out.address, out.csrf_token, out.expires_at);
    }
    return out;
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

export type TwoFAStatusResponse =
  | {
      ok: true;
      enabled: boolean;
      pending: boolean;
      recovery_left?: number;
      note?: string;
      withdraw_cooldown_until?: string;
      withdraw_cooldown_sec?: number;
    }
  | ExchangeApiError;

export type TwoFASetupResponse =
  | {
      ok: true;
      otpauth_url: string;
      secret_base32: string;
      pending: boolean;
      note?: string;
    }
  | ExchangeApiError;

export type TwoFAConfirmResponse =
  | { ok: true; enabled: boolean; recovery_codes?: string[]; note?: string }
  | ExchangeApiError;

/** GET /auth/2fa/status */
export async function auth2faStatus(
  timeoutMs = 5_000,
  baseOverride?: string,
): Promise<TwoFAStatusResponse | ExchangeApiError> {
  const url = apiUrl("/auth/2fa/status", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      { method: "GET", mode: "cors", credentials: "include", headers: { Accept: "application/json" }, cache: "no-store" },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "2fa status failed");
    return body as TwoFAStatusResponse;
  } catch (e) {
    return { ok: false, status: 0, code: "unreachable", message: e instanceof Error ? e.message : String(e) };
  }
}

/** POST /auth/2fa/setup */
export async function auth2faSetup(
  timeoutMs = 8_000,
  baseOverride?: string,
): Promise<TwoFASetupResponse | ExchangeApiError> {
  const url = apiUrl("/auth/2fa/setup", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      { method: "POST", mode: "cors", credentials: "include", headers: csrfHeaders(true), body: "{}" },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "2fa setup failed");
    return body as TwoFASetupResponse;
  } catch (e) {
    return { ok: false, status: 0, code: "unreachable", message: e instanceof Error ? e.message : String(e) };
  }
}

/** POST /auth/2fa/confirm */
export async function auth2faConfirm(
  code: string,
  timeoutMs = 8_000,
  baseOverride?: string,
): Promise<TwoFAConfirmResponse> {
  const url = apiUrl("/auth/2fa/confirm", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        mode: "cors",
        credentials: "include",
        headers: csrfHeaders(true),
        body: JSON.stringify({ code: code.trim() }),
      },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "2fa confirm failed");
    // Confirm rotates the session cookie + CSRF (same as disable / recovery rotate).
    adoptRotatedSession(body);
    return body as TwoFAConfirmResponse;
  } catch (e) {
    return { ok: false, status: 0, code: "unreachable", message: e instanceof Error ? e.message : String(e) };
  }
}

/** 2FA disable / recovery rotate end every other session and re-issue ours (new CSRF). */
function adoptRotatedSession(body: unknown): void {
  const b = body as { session_rotated?: boolean; address?: string; csrf_token?: string; expires_at?: string };
  if (b && b.session_rotated && b.address && b.csrf_token) {
    persistSession(b.address, b.csrf_token, b.expires_at);
  }
}

/** POST /auth/2fa/recovery/rotate */
export async function auth2faRecoveryRotate(
  code: string,
  timeoutMs = 8_000,
  baseOverride?: string,
): Promise<TwoFAConfirmResponse> {
  const url = apiUrl("/auth/2fa/recovery/rotate", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        mode: "cors",
        credentials: "include",
        headers: csrfHeaders(true),
        body: JSON.stringify({ code: code.trim() }),
      },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "2fa recovery rotate failed");
    adoptRotatedSession(body);
    return body as TwoFAConfirmResponse;
  } catch (e) {
    return { ok: false, status: 0, code: "unreachable", message: e instanceof Error ? e.message : String(e) };
  }
}

/** POST /auth/2fa/disable */
export async function auth2faDisable(
  code: string,
  timeoutMs = 8_000,
  baseOverride?: string,
): Promise<{ ok: true; enabled: boolean; note?: string } | ExchangeApiError> {
  const url = apiUrl("/auth/2fa/disable", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        mode: "cors",
        credentials: "include",
        headers: csrfHeaders(true),
        body: JSON.stringify({ code: code.trim() }),
      },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "2fa disable failed");
    adoptRotatedSession(body);
    return body as { ok: true; enabled: boolean; note?: string };
  } catch (e) {
    return { ok: false, status: 0, code: "unreachable", message: e instanceof Error ? e.message : String(e) };
  }
}

export async function authVerify(
  payload: {
    challenge_id: string;
    address: string;
    pubkey_ed25519: string;
    sig_ed25519: string;
    /** Ignored by the API. Wallet-linked requires a /auth/wallet-challenge ceremony. */
    via?: string;
  },
  timeoutMs = 5_000,
  baseOverride?: string,
): Promise<VerifyResponse | ExchangeApiError> {
  const url = apiUrl("/auth/verify", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        mode: "cors",
        credentials: "include",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
      },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "verify failed");
    const ok = body as VerifyResponse;
    if (ok.csrf_token) persistSession(ok.address, ok.csrf_token, ok.expires_at);
    return ok;
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function authLogout(
  timeoutMs = 5_000,
  baseOverride?: string,
): Promise<{ ok: true } | ExchangeApiError> {
  const url = apiUrl("/auth/logout", baseOverride);
  if (!url) return disabled();
  getLabSessionMeta();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (sessionCsrf) headers["X-CSRF-Token"] = sessionCsrf;
  try {
    const res = await fetchWithTimeout(
      url,
      { method: "POST", mode: "cors", credentials: "include", headers },
      timeoutMs,
    );
    const body = await parseJson(res);
    clearLabSessionMeta();
    if (!res.ok) return asError(res.status, body, "logout failed");
    return { ok: true };
  } catch (e) {
    clearLabSessionMeta();
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

/** POST /auth/revoke-all — invalidate all sessions (version bump + current jti). */
export async function authRevokeAll(
  timeoutMs = 5_000,
  baseOverride?: string,
): Promise<{ ok: true; session_version?: number } | ExchangeApiError> {
  const url = apiUrl("/auth/revoke-all", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      { method: "POST", mode: "cors", credentials: "include", headers: csrfHeaders() },
      timeoutMs,
    );
    const body = await parseJson(res);
    clearLabSessionMeta();
    if (!res.ok) return asError(res.status, body, "revoke-all failed");
    const o = body as { session_version?: number };
    return { ok: true, session_version: o.session_version };
  } catch (e) {
    clearLabSessionMeta();
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

export type ApiWithdraw = {
  id: string;
  account?: string;
  asset: string;
  amount: number;
  fee?: number;
  destination: string;
  status: string;
  tx_id?: string;
  fail_reason?: string;
  created_at?: string;
  updated_at?: string;
};

export type DepositAddressResponse = {
  ok: true;
  account_address: string;
  asset: string;
  deposit_address: string;
  /** Economics v2 long form of the same deposit key (also watched/credited). */
  deposit_address_long?: string;
  kind: string;
  bridge_model?: string;
  warning?: string;
  chain_id?: number;
  network?: string;
  contract?: string;
  standard?: string;
  token?: string;
};

/** GET /deposit/address?asset= */
export async function fetchDepositAddress(
  asset: string,
  timeoutMs = 5_000,
  baseOverride?: string,
): Promise<DepositAddressResponse | ExchangeApiError> {
  const q = encodeURIComponent(String(asset || "").toUpperCase());
  const url = apiUrl(`/deposit/address?asset=${q}`, baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      { cache: "no-store", mode: "cors", credentials: "include", headers: { Accept: "application/json" } },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "deposit address failed");
    return body as DepositAddressResponse;
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

export type PendingDeposit = {
  asset: string;
  tx_hash: string;
  /** Minor units (1e8). */
  amount: number;
  applied_unix: number;
  to: string;
  /** Seconds left of the confirmation wait; 0 = credited on the next poll. */
  eta_sec: number;
};

/** GET /deposit/pending — chain-applied deposits still in the confirmation wait. */
export async function fetchPendingDeposits(
  timeoutMs = 8_000,
  baseOverride?: string,
): Promise<{ ok: true; pending: PendingDeposit[] } | ExchangeApiError> {
  const url = apiUrl("/deposit/pending", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      { cache: "no-store", mode: "cors", credentials: "include", headers: { Accept: "application/json" } },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "pending deposits failed");
    const rows = Array.isArray((body as { pending?: unknown }).pending) ? (body as { pending: PendingDeposit[] }).pending : [];
    return { ok: true, pending: rows };
  } catch (e) {
    return { ok: false, status: 0, code: "unreachable", message: e instanceof Error ? e.message : String(e) };
  }
}

/** POST /withdraw — request only; admin complete is CLI/API (never SPA admin token). */
export async function requestWithdraw(
  body: { asset: string; amount: number; destination: string; totp_code?: string; client_withdraw_id?: string },
  timeoutMs = 8_000,
  baseOverride?: string,
): Promise<
  { ok: true; withdraw: ApiWithdraw; fee_quote?: CustodyFeeQuote; warning?: string } | ExchangeApiError
> {
  const url = apiUrl("/withdraw", baseOverride);
  if (!url) return disabled();
  try {
    const headers = csrfHeaders(true);
    const payload = {
      ...body,
      client_withdraw_id:
        body.client_withdraw_id?.trim() ||
        (typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `withdraw-${Date.now()}-${Math.random().toString(16).slice(2)}`),
    };
    if (payload.totp_code) headers["X-2FA-Code"] = payload.totp_code;
    const send = async (outgoing: typeof payload | typeof body) =>
      fetchWithTimeout(
        url,
        {
          method: "POST",
          mode: "cors",
          credentials: "include",
          headers,
          body: JSON.stringify(outgoing),
        },
        timeoutMs,
      );
    let res = await send(payload);
    let parsed = await parseJson(res);
    if (!res.ok) {
      const err = asError(res.status, parsed, "withdraw failed");
      const legacyServer =
        "client_withdraw_id" in payload &&
        err.code === "invalid_json" &&
        /invalid request body/i.test(err.message);
      if (!legacyServer) return err;
      res = await send(body);
      parsed = await parseJson(res);
      if (!res.ok) return asError(res.status, parsed, "withdraw failed");
    }
    const data = parsed as { withdraw: ApiWithdraw; fee_quote?: CustodyFeeQuote; warning?: string };
    return { ok: true, withdraw: data.withdraw, fee_quote: data.fee_quote, warning: data.warning };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

export type CustodyFeeQuote = {
  side: string;
  asset: string;
  amount: number;
  fee: number;
  receive: number;
  debit_total: number;
  min_withdraw?: number;
  note?: string;
  paused?: boolean;
};

/** GET /fees/custody — schedule + optional quote. */
export async function fetchCustodyFees(
  params?: { side?: string; asset?: string; amount?: number },
  timeoutMs = 5_000,
  baseOverride?: string,
): Promise<
  | {
      ok: true;
      schedule: Array<Record<string, unknown>>;
      quote?: CustodyFeeQuote;
      deposit_enabled: boolean;
      withdraw_enabled: boolean;
      custody_fees_on: boolean;
    }
  | ExchangeApiError
> {
  const q = new URLSearchParams();
  if (params?.side) q.set("side", params.side);
  if (params?.asset) q.set("asset", params.asset);
  if (params?.amount != null && params.amount > 0) q.set("amount", String(Math.trunc(params.amount)));
  const qs = q.toString();
  const url = apiUrl(`/fees/custody${qs ? `?${qs}` : ""}`, baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      { cache: "no-store", mode: "cors", credentials: "include", headers: { Accept: "application/json" } },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "custody fees failed");
    const data = body as {
      schedule?: Array<Record<string, unknown>>;
      quote?: CustodyFeeQuote;
      deposit_enabled?: boolean;
      withdraw_enabled?: boolean;
      custody_fees_on?: boolean;
    };
    return {
      ok: true,
      schedule: data.schedule ?? [],
      quote: data.quote,
      deposit_enabled: data.deposit_enabled !== false,
      withdraw_enabled: data.withdraw_enabled !== false,
      custody_fees_on: data.custody_fees_on !== false,
    };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

/** GET /withdrawals */
export async function listWithdrawals(
  timeoutMs = 5_000,
  baseOverride?: string,
): Promise<{ ok: true; withdrawals: ApiWithdraw[] } | ExchangeApiError> {
  const url = apiUrl("/withdrawals", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      { cache: "no-store", mode: "cors", credentials: "include", headers: { Accept: "application/json" } },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "list withdrawals failed");
    const list = (body as { withdrawals?: ApiWithdraw[] }).withdrawals ?? [];
    return { ok: true, withdrawals: list };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * POST /lab/deposit — credit authenticated session wallet (any asset the API allows).
 * No address mapping. Never sends admin token.
 */
export async function postLabDeposit(
  body: { asset: "HMC" | "USDT" | "BTC" | "SUP"; amount: number; tx_id?: string; reason?: string },
  timeoutMs = 8_000,
  baseOverride?: string,
): Promise<{ ok: true; balance_after?: number } | ExchangeApiError> {
  const url = apiUrl("/lab/deposit", baseOverride);
  if (!url) return disabled();
  try {
    const payload = {
      asset: body.asset,
      amount: body.amount,
      reason: body.reason?.trim() || "spa_lab_mint",
      tx_id:
        body.tx_id?.trim() ||
        (typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `labdep-${Date.now()}-${Math.random().toString(16).slice(2)}`),
    };
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        mode: "cors",
        credentials: "include",
        headers: csrfHeaders(true),
        body: JSON.stringify(payload),
      },
      timeoutMs,
    );
    const parsed = await parseJson(res);
    if (!res.ok) return asError(res.status, parsed, "lab deposit failed");
    const data = parsed as { balance_after?: number };
    return { ok: true, balance_after: data.balance_after };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * POST /lab/bridge-credit — paper USDT/BTC only (lab stub address).
 * Not a real chain bridge. Never sends admin token.
 */
export async function postLabBridgeCredit(
  body: { asset: "USDT" | "BTC"; amount: number; tx_id?: string },
  timeoutMs = 8_000,
  baseOverride?: string,
): Promise<
  | { ok: true; balance_after: number; deposit_address: string; warning?: string; bridge_model?: string }
  | ExchangeApiError
> {
  const url = apiUrl("/lab/bridge-credit", baseOverride);
  if (!url) return disabled();
  try {
    const payload = {
      asset: body.asset,
      amount: body.amount,
      tx_id:
        body.tx_id?.trim() ||
        (typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `bridge-${Date.now()}-${Math.random().toString(16).slice(2)}`),
    };
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        mode: "cors",
        credentials: "include",
        headers: csrfHeaders(true),
        body: JSON.stringify(payload),
      },
      timeoutMs,
    );
    const parsed = await parseJson(res);
    if (!res.ok) return asError(res.status, parsed, "bridge-credit failed");
    const data = parsed as {
      balance_after: number;
      deposit_address: string;
      warning?: string;
      bridge_model?: string;
    };
    return {
      ok: true,
      balance_after: data.balance_after,
      deposit_address: data.deposit_address,
      warning: data.warning,
      bridge_model: data.bridge_model,
    };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function fetchExchangeBalances(
  timeoutMs = 5_000,
  baseOverride?: string,
): Promise<(BalancesResponse & { ok: true }) | ExchangeApiError> {
  const url = apiUrl("/balances", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      { cache: "no-store", mode: "cors", credentials: "include", headers: { Accept: "application/json" } },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "balances failed");
    const data = body as BalancesResponse;
    return { ok: true, ...data };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

function csrfHeaders(json = false): Record<string, string> {
  getLabSessionMeta();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (json) headers["Content-Type"] = "application/json";
  if (sessionCsrf) headers["X-CSRF-Token"] = sessionCsrf;
  return headers;
}

/**
 * POST /orders — lab matching (limit/market). Requires session + CSRF.
 * Body uses integer minors: qty = base×1e8, price = quote-minor per 1 whole base.
 */
async function postExchangeOrderOnce(
  body: OrderSubmitBody,
  timeoutMs: number,
  baseOverride?: string,
): Promise<(PlaceOrderResponse & { status: number }) | ExchangeApiError> {
  const url = apiUrl("/orders", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        mode: "cors",
        credentials: "include",
        headers: csrfHeaders(true),
        body: JSON.stringify(body),
      },
      timeoutMs,
    );
    const parsed = await parseJson(res);
    if (res.status === 501) {
      return asError(501, parsed, "matching engine not enabled");
    }
    if (!res.ok) return asError(res.status, parsed, "order rejected");
    const data = parsed as PlaceOrderResponse;
    return {
      ok: true,
      status: res.status,
      order: data.order,
      fills: Array.isArray(data.fills) ? data.fills : [],
    };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * POST /orders — lab/desk matching. On csrf_failed, restore CSRF from httpOnly
 * session cookie once and retry (Connect memory CSRF can desync after remount).
 */
export async function postExchangeOrder(
  body: OrderSubmitBody,
  timeoutMs = 5_000,
  baseOverride?: string,
): Promise<(PlaceOrderResponse & { status: number }) | ExchangeApiError> {
  const first = await postExchangeOrderOnce(body, timeoutMs, baseOverride);
  if (first.ok) return first;
  if (first.code !== "csrf_failed" && first.status !== 403) return first;
  const restored = await authSessionRestore(timeoutMs, baseOverride);
  if (!("ok" in restored) || !restored.ok || !restored.csrf_token) return first;
  return postExchangeOrderOnce(body, timeoutMs, baseOverride);
}

export async function listExchangeOrders(
  pairApi?: string,
  timeoutMs = 5_000,
  baseOverride?: string,
): Promise<{ ok: true; orders: ApiOrder[] } | ExchangeApiError> {
  const q = pairApi ? `?pair=${encodeURIComponent(pairApi)}` : "";
  const url = apiUrl(`/orders${q}`, baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      { cache: "no-store", mode: "cors", credentials: "include", headers: { Accept: "application/json" } },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "list orders failed");
    const orders = (body as { orders?: ApiOrder[] }).orders ?? [];
    return { ok: true, orders };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function cancelExchangeOrder(
  orderId: string,
  timeoutMs = 5_000,
  baseOverride?: string,
): Promise<{ ok: true; order: ApiOrder } | ExchangeApiError> {
  const url = apiUrl(`/orders/${encodeURIComponent(orderId)}`, baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      { method: "DELETE", mode: "cors", credentials: "include", headers: csrfHeaders() },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "cancel failed");
    const order = (body as { order: ApiOrder }).order;
    return { ok: true, order };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function listExchangeFills(
  limit = 50,
  timeoutMs = 5_000,
  baseOverride?: string,
  pair?: string,
): Promise<{ ok: true; fills: ApiFill[]; source?: string } | ExchangeApiError> {
  const q = new URLSearchParams();
  q.set("limit", String(Math.max(1, Math.min(100, limit))));
  if (pair) q.set("pair", pair);
  const url = apiUrl(`/fills?${q}`, baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      { cache: "no-store", mode: "cors", credentials: "include", headers: { Accept: "application/json" } },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "list fills failed");
    const data = body as { fills?: ApiFill[]; source?: string };
    return { ok: true, fills: data.fills ?? [], source: data.source };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

export type ApiVipTier = {
  name: string;
  maker_bps: number;
  taker_bps: number;
  min_vol_usdt_minor: number;
};

export type VipResponse = {
  ok: true;
  address: string;
  /** 30d USDT volume in quote-minor units (1e8 = 1 USDT). */
  volume_30d_usdt: number;
  tier: ApiVipTier;
  note?: string;
};

/** GET /vip — session 30d volume + fee tier (soft-launch source of truth). */
export async function fetchExchangeVip(
  timeoutMs = 5_000,
  baseOverride?: string,
): Promise<VipResponse | ExchangeApiError> {
  const url = apiUrl("/vip", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      { cache: "no-store", mode: "cors", credentials: "include", headers: { Accept: "application/json" } },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "vip lookup failed");
    const data = body as Partial<VipResponse>;
    const vol = Number(data.volume_30d_usdt ?? 0);
    const tier = data.tier;
    if (!tier || typeof tier !== "object") {
      return { ok: false, status: res.status, code: "vip_error", message: "vip tier missing" };
    }
    return {
      ok: true,
      address: typeof data.address === "string" ? data.address : "",
      volume_30d_usdt: Number.isFinite(vol) && vol > 0 ? vol : 0,
      tier: {
        name: String(tier.name ?? "Regular"),
        maker_bps: Number(tier.maker_bps ?? 8),
        taker_bps: Number(tier.taker_bps ?? 10),
        min_vol_usdt_minor: Number(tier.min_vol_usdt_minor ?? 0),
      },
      note: typeof data.note === "string" ? data.note : undefined,
    };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

/** Public market print (GET /trades) — no accounts / fees. */
export type ApiMarketTrade = {
  id: string;
  pair: string;
  price: number;
  qty: number;
  quote?: number;
  taker_side?: string;
  created_at?: string;
};

/** GET /trades?pair= — public tape (no session). */
export async function fetchPublicTrades(
  pair: string,
  limit = 40,
  timeoutMs = 5_000,
  baseOverride?: string,
  opts?: { window?: "24h" | "7d" },
): Promise<{ ok: true; trades: ApiMarketTrade[]; source?: string } | ExchangeApiError> {
  const q = new URLSearchParams();
  q.set("pair", pair);
  const cap = pair ? 2500 : 100;
  q.set("limit", String(Math.max(1, Math.min(cap, limit))));
  if (opts?.window) q.set("window", opts.window);
  const url = apiUrl(`/trades?${q}`, baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      { cache: "no-store", mode: "cors", credentials: "include", headers: { Accept: "application/json" } },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "list trades failed");
    const data = body as { trades?: ApiMarketTrade[]; source?: string };
    return { ok: true, trades: data.trades ?? [], source: data.source };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

/** Public OHLC candle (GET /candles or /klines) — integer minors. */
export type ApiCandle = {
  open_time: string;
  close_time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quote_volume?: number;
  n_trades?: number;
};

/**
 * GET /candles?pair=&interval= — durable OHLC from fills.
 * Live chart hydrates closed bars from this endpoint (SoT); tip still paints from last/VWAP.
 */
export async function fetchPublicCandles(
  pair: string,
  opts?: {
    interval?: string;
    limit?: number;
    timeoutMs?: number;
    baseOverride?: string;
    path?: "candles" | "klines";
    /** RFC3339 — last bar is the bucket containing `end` (older-history paging). */
    end?: string;
  },
): Promise<{ ok: true; candles: ApiCandle[]; interval: string } | ExchangeApiError> {
  const q = new URLSearchParams();
  q.set("pair", pair);
  q.set("interval", opts?.interval ?? "1m");
  q.set("limit", String(Math.max(1, Math.min(1500, opts?.limit ?? 500))));
  if (opts?.end) q.set("end", opts.end);
  const path = opts?.path ?? "candles";
  const url = apiUrl(`/${path}?${q}`, opts?.baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      { cache: "no-store", mode: "cors", credentials: "include", headers: { Accept: "application/json" } },
      opts?.timeoutMs ?? 8_000,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "list candles failed");
    const data = body as { candles?: ApiCandle[]; interval?: string };
    return {
      ok: true,
      candles: data.candles ?? [],
      interval: data.interval ?? opts?.interval ?? "1m",
    };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

/** Convert durable API OHLC minors → demo display candles (1m bucket unix sec). */
export function apiCandlesToDemoBars(rows: ApiCandle[]): Candle[] {
  const out: Candle[] = [];
  for (const row of rows) {
    const ms = Date.parse(String(row.open_time || ""));
    if (!(ms > 0)) continue;
    const time = Math.floor(ms / 1000);
    const open = apiPriceToDisplay(Number(row.open));
    const high = apiPriceToDisplay(Number(row.high));
    const low = apiPriceToDisplay(Number(row.low));
    const close = apiPriceToDisplay(Number(row.close));
    if (![open, high, low, close].every((n) => Number.isFinite(n) && n > 0)) continue;
    const volume = minorToDisplay(Number(row.volume ?? 0));
    out.push({
      time,
      open,
      high: Math.max(high, open, close),
      low: Math.min(low, open, close),
      close,
      volume: Number.isFinite(volume) && volume > 0 ? volume : 0,
    });
  }
  return out.sort((a, b) => a.time - b.time);
}

/** Public 24h ticker row from durable fills (GET /ticker · /tickers). */
export type ApiMarketTicker = {
  pair: string;
  last?: number;
  open_24h?: number;
  high_24h?: number;
  low_24h?: number;
  volume_24h_base?: number;
  volume_24h_quote?: number;
  n_trades_24h?: number;
  change_bps?: number;
  /** Newest durable fill (RFC 3339); null when the pair never traded. */
  last_trade_at?: string | null;
  /** last is the last trade price from before the 24h window (no trades inside it). */
  last_is_stale?: boolean;
};

/** GET /tickers — all pairs 24h stats from durable fills. */
export async function fetchPublicTickers(
  timeoutMs = 5_000,
  baseOverride?: string,
): Promise<{ ok: true; tickers: ApiMarketTicker[] } | ExchangeApiError> {
  const url = apiUrl("/tickers", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      { cache: "no-store", mode: "cors", credentials: "include", headers: { Accept: "application/json" } },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "list tickers failed");
    const data = body as { tickers?: ApiMarketTicker[] };
    return { ok: true, tickers: data.tickers ?? [] };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

/** L2 level from GET /book (integer minors). */
export type ApiBookLevel = {
  price: number;
  qty: number;
  n?: number;
};

export type BookResponse = {
  ok: true;
  pair: string;
  bids: ApiBookLevel[];
  asks: ApiBookLevel[];
  ts?: string;
  note?: string;
};

/** GET /book?pair= — public lab L2 snapshot (no session). Fast poll OK. */
export async function fetchExchangeBook(
  pairApi: string,
  timeoutMs = 3_000,
  baseOverride?: string,
): Promise<BookResponse | ExchangeApiError> {
  const q = encodeURIComponent(pairApi);
  const url = apiUrl(`/book?pair=${q}`, baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      { cache: "no-store", mode: "cors", credentials: "omit", headers: { Accept: "application/json" } },
      timeoutMs,
    );
    const body = await parseJson(res);
    if (!res.ok) return asError(res.status, body, "book failed");
    const data = body as BookResponse;
    return {
      ok: true,
      pair: data.pair,
      bids: Array.isArray(data.bids) ? data.bids : [],
      asks: Array.isArray(data.asks) ? data.asks : [],
      ts: data.ts,
      note: data.note,
    };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

export type LabCounterpartyResponse = {
  ok: true;
  warning?: string;
  bot_address: string;
  crossed_order_id: string;
  order: ApiOrder;
  fills: ApiFill[];
};

/**
 * POST /lab/counterparty — DEMO/LAB bot crosses a resting session order.
 * Requires session + CSRF. Self-trade still blocked (distinct bot account).
 */
export async function postLabCounterparty(
  body: { pair: string; order_id?: string; qty?: number },
  timeoutMs = 8_000,
  baseOverride?: string,
): Promise<(LabCounterpartyResponse & { status: number }) | ExchangeApiError> {
  const url = apiUrl("/lab/counterparty", baseOverride);
  if (!url) return disabled();
  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        mode: "cors",
        credentials: "include",
        headers: csrfHeaders(true),
        body: JSON.stringify(body),
      },
      timeoutMs,
    );
    const parsed = await parseJson(res);
    if (!res.ok) return asError(res.status, parsed, "counterparty failed");
    const data = parsed as LabCounterpartyResponse;
    return {
      ok: true,
      status: res.status,
      warning: data.warning,
      bot_address: data.bot_address,
      crossed_order_id: data.crossed_order_id,
      order: data.order,
      fills: Array.isArray(data.fills) ? data.fills : [],
    };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      code: "unreachable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

/** Demo pair id `HMC_USDT` → API `HMC/USDT`. */
export function pairIdToApi(pairId: PairId | string): string {
  return String(pairId).replace(/_/g, "/").toUpperCase();
}

/** API `HMC/USDT` → demo `HMC_USDT` (or null if unknown). */
export function apiPairToId(pair: string): PairId | null {
  const id = String(pair || "")
    .trim()
    .toUpperCase()
    .replace(/\//g, "_");
  const known: PairId[] = ["HMC_USDT", "SUP_USDT", "HMC_SUP", "HMC_BTC", "SUP_BTC"];
  return (known as string[]).includes(id) ? (id as PairId) : null;
}

/** Display quote-per-base → API price (quote minor per 1 whole base). */
export function displayPriceToApi(displayPrice: number): number {
  if (!Number.isFinite(displayPrice) || displayPrice <= 0) return 0;
  return Math.round(displayPrice * MINOR_UNIT_SCALE);
}

export function apiPriceToDisplay(apiPrice: number): number {
  if (!Number.isFinite(apiPrice)) return 0;
  return apiPrice / MINOR_UNIT_SCALE;
}

/** Build POST /orders body from demo display units. */
export function buildPlaceOrderBody(
  pairId: PairId,
  side: OrderSide,
  type: "limit" | "market" | "stop_limit" | "stop_market" | "oco" | "trailing_stop",
  amountBase: number,
  priceDisplay?: number,
  stopDisplay?: number,
  opts?: {
    stopLimitDisplay?: number;
    trailPct?: number;
    payFeeInHmc?: boolean;
    postOnly?: boolean;
    timeInForce?: "GTC" | "IOC" | "FOK";
  },
): OrderSubmitBody | { error: string } {
  const qty = displayToMinor(amountBase);
  if (qty <= 0) return { error: "qty must be > 0" };
  const body: OrderSubmitBody = {
    pair: pairIdToApi(pairId),
    side,
    type,
    qty,
  };
  if (type === "limit" || type === "stop_limit" || type === "oco") {
    const price = displayPriceToApi(priceDisplay ?? 0);
    if (price <= 0) return { error: "limit price required" };
    body.price = price;
  } else if (type === "stop_market") {
    const stop = displayPriceToApi(stopDisplay ?? 0);
    if (stop <= 0) return { error: "stop price required" };
    body.stop_price = stop;
    if (side === "buy") {
      const ceil = displayPriceToApi(priceDisplay ?? 0);
      if (ceil <= 0) return { error: "buy stop_market needs price ceiling" };
      body.price = ceil;
    } else if (priceDisplay != null && priceDisplay > 0) {
      body.price = displayPriceToApi(priceDisplay);
    }
  } else if (type === "trailing_stop") {
    // Optional limit child; mark is server-side. Trail % required.
    const trail = opts?.trailPct ?? 0;
    if (!(trail > 0)) return { error: "trail % required" };
    body.trail_pct = trail;
    if (priceDisplay != null && priceDisplay > 0) {
      body.price = displayPriceToApi(priceDisplay);
    }
  } else if (type === "market" && side === "buy") {
    // Always send a slip ceiling. Server also synthesizes one if omitted — belt+suspenders.
    const price = displayPriceToApi(priceDisplay ?? 0);
    if (price <= 0) return { error: "market buy needs price ceiling" };
    body.price = price;
  } else if (priceDisplay != null && priceDisplay > 0) {
    body.price = displayPriceToApi(priceDisplay);
  }
  if (type === "stop_limit" || type === "oco") {
    const stop = displayPriceToApi(stopDisplay ?? 0);
    if (stop <= 0) return { error: "stop price required" };
    body.stop_price = stop;
  }
  if (type === "oco") {
    const sl = displayPriceToApi(opts?.stopLimitDisplay ?? stopDisplay ?? 0);
    if (sl > 0) body.stop_limit_price = sl;
  }
  // Wire optional HMC fee-pay flag for sibling API; ignored until server supports it.
  // Never send admin tokens on this path.
  if (opts?.payFeeInHmc) body.pay_fee_in_hmc = true;
  // Limit TIF / post-only — server enforces; stop types ignore these fields.
  if (type === "limit") {
    if (opts?.postOnly) body.post_only = true;
    const tif = opts?.timeInForce;
    if (tif && tif !== "GTC") body.time_in_force = tif;
  }
  return body;
}

/** Integer minor units (1e8) → display float. */
export function minorToDisplay(minor: number): number {
  if (!Number.isFinite(minor)) return 0;
  return minor / MINOR_UNIT_SCALE;
}

export function displayToMinor(display: number): number {
  if (!Number.isFinite(display)) return 0;
  return Math.round(display * MINOR_UNIT_SCALE);
}

export function balancesToWalletPartial(balances: BalanceRow[]): Partial<Wallet> {
  const out: Partial<Wallet> = {};
  for (const row of balances) {
    const asset = String(row.asset || "").toUpperCase();
    const avail = typeof row.available === "number" ? row.available : Number(row.amount ?? 0);
    const display = minorToDisplay(avail);
    if (asset === "USDT") out.usdt = display;
    else if (asset === "HMC") out.hmc = display;
    else if (asset === "SUP") out.sup = display;
    else if (asset === "BTC") out.btc = display;
  }
  return out;
}

/** Screening quarantine (USDT KYT etc.) — display units, not minor. */
export type LedgerHoldRow = { asset: string; hold: number };

let cachedLedgerHolds: LedgerHoldRow[] = [];

export function rememberLedgerHolds(balances: BalanceRow[] | null | undefined): LedgerHoldRow[] {
  const rows: LedgerHoldRow[] = [];
  for (const row of balances ?? []) {
    const holdMinor = typeof row.hold === "number" ? row.hold : 0;
    if (!(holdMinor > 0)) continue;
    const asset = String(row.asset || "").toUpperCase();
    if (!asset) continue;
    rows.push({ asset, hold: minorToDisplay(holdMinor) });
  }
  cachedLedgerHolds = rows;
  return rows;
}

export function getLedgerHolds(): LedgerHoldRow[] {
  return cachedLedgerHolds.slice();
}

/** Merge server balances into demo wallet.
 * Lab session: server is authoritative — missing assets become 0 (no paper inflate).
 */
export function mergeApiBalancesIntoWallet(demo: Wallet, balances: BalanceRow[], opts?: { labAuthoritative?: boolean }): Wallet {
  const partial = balancesToWalletPartial(balances);
  const lab = !!opts?.labAuthoritative;
  return {
    usdt: partial.usdt ?? (lab ? 0 : demo.usdt),
    hmc: partial.hmc ?? (lab ? 0 : demo.hmc),
    sup: partial.sup ?? (lab ? 0 : demo.sup),
    btc: partial.btc ?? (lab ? 0 : demo.btc),
  };
}

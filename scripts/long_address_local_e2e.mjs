#!/usr/bin/env node
// Browser half of the isolated long-address E2E. Started by
// scripts/tests/long_address_local_e2e.sh in jokeez/hackme, which provides a
// throwaway chain, exchange API, desktop wallet and funded account.
// The browser loads the SPA in public desk mode under its production origin, but
// every request is answered from loopback servers or dropped.
// The withdraw-ui step reloads the account view and needs the remount fix from #27.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const need = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required; run scripts/tests/long_address_local_e2e.sh from jokeez/hackme`);
  return v;
};
const loop = (k) => {
  const u = new URL(need(k));
  if (u.protocol !== "http:" || u.hostname !== "127.0.0.1" || u.port === "8080") throw new Error(`${k} must be an isolated loopback URL`);
  return u.origin;
};
if (Object.values(os.networkInterfaces()).flat().some((i) => i && !i.internal)) throw new Error("refusing to run outside a private network namespace");
const API = loop("LA_API"), NODE = loop("LA_NODE"), HUB = loop("LA_HUB");
const PORT = Number(new URL(API).port) + 2;
const VITE = `http://127.0.0.1:${PORT}`;
const SPA = "https://exchange.hackme.tech";
const seed = fs.readFileSync(need("LA_SEED_FILE"), "utf8").trim();
const destLong = need("LA_DEST_LONG"), destShort = need("LA_DEST_SHORT");
if (!/^HMC-[0-9a-f]{64}$/.test(destLong) || !/^HMC-[0-9a-f]{16}$/.test(destShort)) throw new Error("LA_DEST_LONG/LA_DEST_SHORT have the wrong form");
const U = 1e8;

let current = "setup";
const emit = (id, status, evidence) => console.log("STEP " + JSON.stringify({ id, status, evidence }));
const pass = (ev) => emit(current, "PASS", ev);
const check = (c, msg) => { if (!c) throw new Error(msg); };
const near = (a) => a.slice(0, -1) + (a.endsWith("0") ? "1" : "0");

function totp(b32, step) {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of b32.replace(/=+$/, "").toUpperCase()) bits += A.indexOf(c).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const ctr = Buffer.alloc(8); ctr.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac("sha1", key).update(ctr).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1e6).padStart(6, "0");
}

const totpStep = () => Math.floor(Date.now() / 30000);
// Leave room so a code for the oldest accepted step is still valid on arrival.
async function safeTotpStep() {
  const left = 30000 - (Date.now() % 30000);
  if (left < 8000) await new Promise((r) => setTimeout(r, left + 500));
  return totpStep();
}

process.env.VITE_INTEGRATION_MODE = "paper";
process.env.VITE_LAB_API = "0";
process.env.VITE_EXCHANGE_API_ORIGIN = "";
process.env.VITE_PUBLIC_DESK_CONNECT = "1";
process.env.VITE_NODE_ORIGIN = NODE;

const server = await createServer({
  root, configFile: false, logLevel: "error", envDir: need("LA_OUT"),
  server: { host: "127.0.0.1", port: PORT, strictPort: true, open: false, hmr: false, ws: false, allowedHosts: true },
});
await server.listen();

let browser;
async function launch() {
  try { return await chromium.launch(); } catch (e) {
    const base = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(process.env.HOME || "", ".cache/ms-playwright");
    const dirs = fs.existsSync(base) ? fs.readdirSync(base).filter((d) => d.startsWith("chromium-")).sort().reverse() : [];
    for (const d of dirs) for (const sub of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
      const exe = path.join(base, d, sub);
      if (fs.existsSync(exe)) return chromium.launch({ executablePath: exe });
    }
    throw e;
  }
}

function forward(target, method, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(target, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(body || undefined);
  });
}

async function context() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: "block" });
  const jar = new Map();
  await ctx.routeWebSocket(/.*/, (ws) => ws.close());
  await ctx.route("**/*", async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (u.origin === NODE) return r.continue();
    if (u.origin !== SPA) return r.abort();
    const p = u.pathname + u.search;
    let target = VITE + p, api = false;
    if (p.startsWith("/desk-api/")) { target = API + p.slice(9); api = true; }
    else if (p.startsWith("/hub-proxy/")) target = HUB + p.slice(10);
    else if (p.startsWith("/pool-proxy")) return r.fulfill({ status: 503, body: "{}" });
    const h = {};
    for (const [k, v] of Object.entries(req.headers())) if (!/^(host|origin|referer|cookie|accept-encoding|connection|sec-)/.test(k)) h[k] = v;
    if (api && jar.size) h.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    try {
      const res = await forward(target, req.method(), h, req.postDataBuffer());
      for (const c of res.headers["set-cookie"] || []) {
        const [kv] = c.split(";"); const i = kv.indexOf("=");
        if (/max-age=0|max-age=-/i.test(c) || !kv.slice(i + 1)) jar.delete(kv.slice(0, i)); else jar.set(kv.slice(0, i), kv.slice(i + 1));
      }
      const out = {};
      for (const [k, v] of Object.entries(res.headers)) if (!/^(set-cookie|transfer-encoding|connection|content-length)$/.test(k)) out[k] = String(v);
      await r.fulfill({ status: res.status, headers: out, body: res.body });
    } catch { await r.abort().catch(() => {}); }
  });
  await ctx.addInitScript((o) => {
    if (location.origin !== o) return;
    localStorage.setItem("hackme-ex-tour-v1", "1");
    localStorage.setItem("hackme.tour.v2.done", "1");
  }, SPA);
  return ctx;
}

// Runs fn inside the page with the SPA's own modules.
const inPage = (page, fn, arg) => page.evaluate(`(async (arg) => {
  const api = await import("/src/adapters/exchangeApi.ts");
  const fx = await import("/src/adapters/labFixture.ts");
  const desk = await import("/src/adapters/deskWallet.ts");
  const wl = await import("/src/walletLogin.ts");
  const custody = await import("/src/labCustody.ts");
  const dep = await import("/src/deskDepositAddress.ts");
  const hmc = async () => { const r = await api.fetchExchangeBalances(); if (!r.ok) throw new Error("balances " + r.code); return (r.balances || []).find((b) => b.asset === "HMC") || { amount: 0, reserved: 0 }; };
  const login = async (seed, addr) => { const id = fx.labFixtureIdentity(seed); const ch = await api.authChallenge(addr);
    return api.authVerify({ challenge_id: ch.challenge_id, address: addr, pubkey_ed25519: id.pubkeyHex, sig_ed25519: fx.signLabFixtureMessage(ch.message, seed) }); };
  return (${fn})(arg);
})(${JSON.stringify(arg ?? null)})`);

async function approve(page) {
  await page.goto(`${NODE}/exchange-login`);
  const shown = await page.locator(".addr").innerText();
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/exchange-login/approve")),
    page.click("#ok"),
  ]);
  return { shown, res };
}

let code = 0;
let page;
try {
  browser = await launch();

  // Negative: a fragment whose long address shares only the prefix never reaches the API.
  current = "wallet-login.prefix-only";
  {
    const ctx = await context();
    const p = await ctx.newPage();
    await p.goto(SPA);
    const id = await inPage(p, (s) => { const i = fx.labFixtureIdentity(s); return { l: i.longAddress, pub: i.pubkeyHex }; }, seed);
    let hits = 0;
    p.on("request", (r) => { if (r.url().includes("/auth/verify")) hits++; });
    await p.goto("about:blank");
    await p.goto(`${SPA}/#hm-login=v1.00000000-0000-4000-8000-000000000000.${near(id.l)}.${id.pub}.${"0".repeat(128)}`);
    await p.getByText("does not match the signed key").first().waitFor({ timeout: 30000 });
    check(hits === 0 && !p.url().includes("hm-login"), "forged fragment leaked");
    pass("forged fragment refused in browser, 0 verify calls, hash wiped");
    await ctx.close();
  }

  current = "wallet-login";
  const ctx = await context();
  page = await ctx.newPage();
  const verified = page.waitForResponse((r) => r.url().endsWith("/auth/verify"), { timeout: 60000 });
  const { shown } = await approve(page);
  const vr = await verified;
  const sent = JSON.parse(vr.request().postData()).address;
  const body = await vr.json();
  check(/^HMC-[0-9a-f]{64}$/.test(shown) && sent === shown, "wallet did not present long form");
  check(vr.ok() && body.address === shown.slice(0, 20), `verify ${vr.status()}`);
  await page.waitForFunction(() => localStorage.getItem("hackme.desk.loginMode.v1") === "wallet");
  check(!page.url().includes("hm-login"), "fragment left in URL");
  pass("clicked Log in on wallet page; SPA verified long form into legacy-16 session");

  current = "deposit-ui";
  await page.evaluate(() => { location.hash = "#account/deposit"; });
  const depBtn = page.locator("#btn-desk-dep-hmc");
  await depBtn.waitFor({ state: "attached", timeout: 30000 });
  if (!(await depBtn.isVisible())) await page.locator("#btn-acct-deposit").first().click();
  await depBtn.click();
  await page.waitForFunction(() => (document.getElementById("lab-deposit-addr")?.value || "").length > 0, null, { timeout: 20000 });
  const d = await inPage(page, () => api.fetchDepositAddress("HMC"));
  const shownDep = await page.inputValue("#lab-deposit-addr");
  const meta = await page.locator("#lab-deposit-meta").innerText();
  check(shownDep === d.deposit_address_long && /^HMC-[0-9a-f]{64}$/.test(shownDep) && meta.split(/[^A-Za-z0-9-]+/).includes(d.deposit_address), `deposit UI ${shownDep} / ${meta}`);
  pass("deposit panel shows long form and lists the legacy form");

  current = "balance-ui";
  await page.waitForFunction(() => Number(document.getElementById("lab-wd-avail")?.dataset.hmc) === 40, null, { timeout: 20000 });
  const avail = await page.locator("#lab-wd-avail").textContent();
  check(/\b40(\.0+)? HMC/.test(avail || ""), `balance text ${avail}`);
  pass("account view shows the credited 40 HMC");

  current = "order.place-cancel";
  const o = await inPage(page, async () => {
    await api.authSessionRestore();
    const b = api.buildPlaceOrderBody(api.apiPairToId("HMC/USDT"), "sell", "limit", 30, 0.073);
    if (b.error) return { err: b.error };
    const r = await api.postExchangeOrder(b);
    if (!r.ok) return { err: r.code + " " + r.message };
    const held = (await hmc()).reserved;
    const c = await api.cancelExchangeOrder(r.order.id);
    const after = await hmc();
    return { held, ok: c.ok, after: after.reserved, amount: after.amount };
  });
  check(o.ok && o.held === 30 * U && o.after === 0 && o.amount === 40 * U, JSON.stringify(o));
  pass("adapter built, placed and cancelled a 30 HMC sell; reserve released");

  current = "2fa.enroll";
  const setup = await inPage(page, () => api.auth2faSetup());
  check(setup.ok, `2fa setup ${setup.code}`);
  const step = await safeTotpStep();
  const conf = await inPage(page, (c) => api.auth2faConfirm(c), totp(setup.secret_base32, step - 1));
  check(conf.ok, `2fa confirm ${conf.code}`);
  check(conf.recovery_codes?.length, "2fa confirm returned no recovery codes");
  pass("per-user TOTP enrolled through adapter");
  await page.goto("about:blank");
  await page.goto(`${SPA}/#account/withdraw`);

  current = "withdraw-ui.long";
  // The deep link must survive the remounts after restore and the 2FA status read.
  await page.waitForSelector("#btn-lab-wd-request:not([disabled])", { state: "attached", timeout: 30000 });
  check(await page.locator("#acct-cash-withdraw").isVisible(), "withdraw tab closed after session restore");
  await page.fill("#lab-wd-2fa", totp(setup.secret_base32, Math.max(step, await safeTotpStep())));
  await page.selectOption("#lab-wd-asset", "HMC");
  await page.fill("#lab-wd-amt", "5");
  await page.fill("#lab-wd-dest", destLong);
  const [wr] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/withdraw") && r.request().method() === "POST", { timeout: 20000 }),
    page.click("#btn-lab-wd-request"),
  ]);
  const wj = await wr.json();
  check(wr.ok() && wj.withdraw.destination === destLong && wj.withdraw.asset === "HMC" && wj.withdraw.amount === 5 * U, `withdraw ${wr.status()} ${wj.code || ""}`);
  pass("withdraw form submitted 5 HMC with TOTP to an external long destination");
  await ctx.close();

  current = "desk-connect";
  const ctx2 = await context();
  page = await ctx2.newPage();
  await page.goto(SPA);
  let presented = "";
  page.on("request", (r) => { if (r.url().endsWith("/auth/challenge")) presented = JSON.parse(r.postData()).address; });
  const dc = await inPage(page, async (s) => { const r = await desk.deskWalletConnect(s); return { ok: r.ok, address: r.address, b: (await hmc()).amount }; }, seed);
  check(dc.ok && presented === shown && dc.address === body.address, JSON.stringify(dc));
  pass("desk wallet connect presented long form, same account");

  current = "short-login.same-account";
  const sl = await inPage(page, async ({ s, a }) => { await api.authLogout(); const r = await login(s, a); return { ok: r.ok, address: r.address, b: (await hmc()).amount }; }, { s: seed, a: body.address });
  check(sl.ok && sl.address === body.address && sl.b === dc.b && sl.b === 35 * U - (wj.withdraw.fee || 0), JSON.stringify(sl));
  pass(`short login through adapter sees the same ${sl.b / U} HMC`);

  current = "login.prefix-only";
  const bad = await inPage(page, ({ s, a }) => login(s, a), { s: seed, a: near(shown) });
  check(bad.ok === false && bad.status === 401, JSON.stringify({ s: bad.status, c: bad.code }));
  pass(`adapter login refused 401 ${bad.code}`);

  current = "withdraw.short";
  const w2 = await inPage(page, async (arg) => { const { s, a, dest, self } = arg;
    await login(s, a);
    const selfCheck = custody.validateLabWithdrawDestination("HMC", self, a);
    const okCheck = custody.validateLabWithdrawDestination("HMC", dest, a);
    const r = await api.requestWithdraw({ asset: "HMC", amount: 5e8, destination: dest, totp_code: arg.code });
    return { self: selfCheck.ok, valid: okCheck.ok, ok: r.ok, dest: r.withdraw?.destination, asset: r.withdraw?.asset, amount: r.withdraw?.amount, err: r.code };
  }, { s: seed, a: body.address, dest: destShort, self: shown, code: conf.recovery_codes[0] });
  check(!w2.self && w2.valid && w2.ok && w2.dest === destShort && w2.asset === "HMC" && w2.amount === 5 * U, JSON.stringify(w2));
  pass("adapter withdrew 5 HMC (2FA recovery code) to short destination; own long form caught client-side");
} catch (e) {
  code = 1;
  emit(current, "FAIL", String(e?.message || e).split("\n")[0]);
  if (page && !page.isClosed()) {
    await page.screenshot({ path: path.join(need("LA_OUT"), "spa-fail.png") }).catch(() => {});
    console.log((await page.evaluate(() => document.body.innerText).catch(() => "")).slice(0, 3000));
  }
} finally {
  await browser?.close();
  await server.close();
}
process.exit(code);

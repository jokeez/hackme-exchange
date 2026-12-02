/**
 * The support address is the only way a customer can reach a human: the exchange
 * stores no email, phone or handle for anyone. If these links ever vanish, a
 * customer with a stuck deposit or withdrawal has nowhere to go, so pin them.
 * @vitest-environment happy-dom
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderAccountPage } from "./account";
import { baseState, sampleMarket } from "./testFixtures";

const SUPPORT = "support@hackme.tech";
const ROOT = join(import.meta.dirname, "..");
const INFO_PAGES = ["public/info/buy.html", "public/info/reserves.html"];

/** Any mailto: target the UI or the static pages hand a customer. */
function mailtoTargets(html: string): string[] {
  return Array.from(html.matchAll(/mailto:([^"'\s>]+)/gi)).map((m) => m[1].toLowerCase());
}

describe("support contact", () => {
  it("is reachable from the account funds dock", () => {
    document.body.innerHTML = renderAccountPage(baseState(), sampleMarket());
    const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href^="mailto:"]'));
    expect(links.length).toBeGreaterThan(0);
    for (const a of links) expect(a.getAttribute("href")).toBe(`mailto:${SUPPORT}`);
  });

  it("tells a customer with a stuck withdrawal where to write", () => {
    document.body.innerHTML = renderAccountPage(baseState(), sampleMarket());
    const hint = document.querySelector(".cex-wd-support");
    expect(hint).not.toBeNull();
    expect(hint?.textContent ?? "").toContain(SUPPORT);
    // Publishing a support address invites impersonation; the warning ships with it.
    expect((hint?.textContent ?? "").toLowerCase()).toMatch(/never asks/);
    expect(hint?.querySelector(`a[href="mailto:${SUPPORT}"]`)).not.toBeNull();
  });

  it("is on the public info pages", () => {
    for (const rel of INFO_PAGES) {
      const html = readFileSync(join(ROOT, rel), "utf8");
      expect(html, rel).toContain(SUPPORT);
      expect(mailtoTargets(html), rel).toContain(SUPPORT);
    }
  });

  it("is not left for Cloudflare to obfuscate", () => {
    // Scrape Shield rewrites a bare mailto: in served HTML to /cdn-cgi/l/email-protection and
    // renders "[email protected]" until its script runs — the live pages did exactly that
    // until 2026-12-02. A customer reading with JavaScript off then has no address at all.
    for (const rel of INFO_PAGES) {
      const html = readFileSync(join(ROOT, rel), "utf8");
      const idx = html.indexOf(`mailto:${SUPPORT}`);
      expect(idx, rel).toBeGreaterThan(-1);
      const before = html.slice(0, idx);
      const after = html.slice(idx);
      expect(before.lastIndexOf("<!--email_off-->"), rel).toBeGreaterThan(
        before.lastIndexOf("<!--/email_off-->"),
      );
      expect(after.indexOf("<!--/email_off-->"), rel).toBeGreaterThan(-1);
    }
  });

  it("advertises no address other than support@hackme.tech", () => {
    document.body.innerHTML = renderAccountPage(baseState(), sampleMarket());
    const seen = mailtoTargets(document.body.innerHTML);
    for (const rel of INFO_PAGES) seen.push(...mailtoTargets(readFileSync(join(ROOT, rel), "utf8")));
    expect(seen.length).toBeGreaterThan(0);
    for (const addr of seen) expect(addr).toBe(SUPPORT);
  });
});

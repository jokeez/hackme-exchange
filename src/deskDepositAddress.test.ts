/**
 * @vitest-environment happy-dom
 * Desk HMC/SUP deposit UI prefers a well-formed credited long address.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./config/integration", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./config/integration")>();
  return {
    ...actual,
    isDeskConnectEnabled: () => true,
    isLabLoopbackApi: () => false,
    isLabApiEnabled: () => false,
  };
});

import { renderAccountPage } from "./account";
import { setLabSessionMeta, clearLabSessionMeta } from "./adapters/exchangeApi";
import { setDeskMatchingStatus } from "./adapters/labMatching";
import { applyDeskDepositAddressReveal, deskDepositAddressChoice } from "./deskDepositAddress";
import { baseState, sampleMarket } from "./testFixtures";

const SHORT = "HMC-09dc5f553bfff940";
const LONG = "HMC-09dc5f553bfff940cdec9a8035cff1982fb964b328391cfc7569da69f0692fad";
const OTHER_LONG = "HMC-" + "ab".repeat(32);

function mountDeskDepositDom(): void {
  setLabSessionMeta(SHORT, "csrf-dep-long");
  setDeskMatchingStatus("ok");
  document.body.innerHTML = renderAccountPage(baseState(), sampleMarket(), {
    feeWallet: null,
    deskEdge: { matching: "ok", depositEnabled: true, withdrawEnabled: true },
  });
}

describe("desk deposit address choice", () => {
  it("prefers a well-formed credited long form and keeps the short sibling", () => {
    const choice = deskDepositAddressChoice(SHORT, LONG);
    expect(choice.preferLong).toBe(true);
    expect(choice.display).toBe(LONG);
    expect(choice.display).toHaveLength(68);
    expect(choice.meta).toBe(`Preferred long · also credited: legacy short ${SHORT}`);
  });

  it("falls back to short when long is missing", () => {
    const choice = deskDepositAddressChoice(SHORT, "");
    expect(choice.preferLong).toBe(false);
    expect(choice.display).toBe(SHORT);
    expect(choice.meta).toBe("");
  });

  it("falls back to short when long is malformed or only shares a prefix", () => {
    for (const bad of ["HMC-deadbeef", LONG.slice(0, 40), OTHER_LONG, "not-an-address"]) {
      const choice = deskDepositAddressChoice(SHORT, bad);
      expect(choice.preferLong).toBe(false);
      expect(choice.display).toBe(SHORT);
      expect(choice.display).not.toBe(bad);
    }
  });
});

describe("desk deposit reveal UI", () => {
  beforeEach(() => {
    clearLabSessionMeta();
    sessionStorage.clear();
    mountDeskDepositDom();
  });

  it("shows the credited long address and lists the short form as also credited", () => {
    applyDeskDepositAddressReveal(deskDepositAddressChoice(SHORT, LONG));
    const addr = document.getElementById("lab-deposit-addr") as HTMLInputElement;
    const meta = document.getElementById("lab-deposit-meta");
    expect(document.getElementById("lab-deposit-reveal")?.hidden).toBe(false);
    expect(addr.value).toBe(LONG);
    expect(meta?.hidden).toBe(false);
    expect(meta?.textContent).toContain("Preferred long");
    expect(meta?.textContent).toContain(`legacy short ${SHORT}`);
  });

  it("keeps the short address in the deposit field when long is missing or malformed", () => {
    applyDeskDepositAddressReveal(deskDepositAddressChoice(SHORT));
    expect((document.getElementById("lab-deposit-addr") as HTMLInputElement).value).toBe(SHORT);

    applyDeskDepositAddressReveal(deskDepositAddressChoice(SHORT, "HMC-not-a-long-address"));
    expect((document.getElementById("lab-deposit-addr") as HTMLInputElement).value).toBe(SHORT);
    expect(document.getElementById("lab-deposit-meta")?.textContent || "").not.toContain("Preferred long");
  });
});

/** Desk HMC/SUP deposit display: prefer a credited long form, keep short as fallback. */

const SHORT_RE = /^HMC-[0-9a-fA-F]{16}$/;
const LONG_RE = /^HMC-[0-9a-fA-F]{64}$/;

export type DeskDepositAddressChoice = {
  display: string;
  short: string;
  long: string;
  preferLong: boolean;
  meta: string;
};

function wellFormedLongSibling(short: string, long: string): boolean {
  if (!LONG_RE.test(long)) return false;
  if (!SHORT_RE.test(short)) return true;
  return long.slice(0, short.length).toLowerCase() === short.toLowerCase();
}

/**
 * Choose the address shown for a Desk HMC/SUP deposit.
 * A well-formed sibling long form is preferred; missing or malformed long falls back to short.
 * Short remains credited and is listed when long is shown.
 */
export function deskDepositAddressChoice(
  depositAddress: string,
  depositAddressLong?: string,
): DeskDepositAddressChoice {
  const short = String(depositAddress || "").trim();
  const long = String(depositAddressLong || "").trim();
  const preferLong = wellFormedLongSibling(short, long);
  const display = preferLong ? long : short;
  let meta = "";
  if (preferLong && short) {
    meta = `Preferred long · also credited: legacy short ${short}`;
  } else if (LONG_RE.test(long) && short) {
    meta = `Primary (legacy short) · also credited: long ${long}`;
  }
  return { display, short, long, preferLong, meta };
}

/** Write the chosen deposit address into the Desk reveal controls. */
export function applyDeskDepositAddressReveal(choice: DeskDepositAddressChoice): void {
  const reveal = document.getElementById("lab-deposit-reveal");
  const addrInp = document.getElementById("lab-deposit-addr") as HTMLInputElement | null;
  const metaEl = document.getElementById("lab-deposit-meta");
  if (reveal) reveal.hidden = false;
  if (addrInp) addrInp.value = choice.display;
  if (!metaEl) return;
  if (choice.meta) {
    metaEl.hidden = false;
    metaEl.textContent = choice.meta;
  } else {
    metaEl.hidden = true;
    metaEl.textContent = "";
  }
}

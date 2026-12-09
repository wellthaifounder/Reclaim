// Reclaim MCP — HSA candidate tiering for the `search_hsa_candidates` tool.
//
// Answers one question for an assistant: "which of these charges are worth a
// second look for HSA eligibility, and why?" It reuses the ingest
// classifier's own lists (../_shared/medicalClassifier.ts) so the connector
// and the app can never disagree about what counts as a pharmacy or a
// superstore.
//
// This is a *search*, not a verdict. It never sets is_medical and never files
// anything. Eligibility is settled at substantiation, where the date of
// service, the patient and the Pub 502 category are known.
//
// Tiers:
//   likely — medical MCC, Plaid MEDICAL_* category (minus veterinary), a
//            known pharmacy/provider brand, or the user already confirmed it.
//   maybe  — superstores, groceries, warehouse clubs, online marketplaces:
//            baskets that sometimes hold an OTC item (allergy medicine,
//            contact solution, first-aid supplies) but usually don't.
//   (none) — transfers, loan payments, income, fees, vet care, refunds, and
//            anything the user has already said isn't healthcare.

import {
  EXCLUDED_PFC_DETAILED,
  EXCLUDED_PFC_PRIMARY,
  MEDICAL_BRANDS,
  MEDICAL_PFC_DETAILED,
  OTC_LANE_BRANDS,
  OTC_PFC_DETAILED,
} from "../_shared/medicalClassifier.ts";

export type CandidateTier = "likely" | "maybe";

export interface CandidateTxn {
  vendor: string | null;
  description: string | null;
  merchant_category_code: string | null;
  pfc_primary: string | null;
  pfc_detailed: string | null;
  signed_amount: number | null;
  is_medical: boolean | null;
  is_transfer: boolean | null;
  classification_reason: string | null;
}

export interface MccInfo {
  description: string;
  is_medical: boolean;
  is_reviewable_otc: boolean;
}

export interface CandidateVerdict {
  tier: CandidateTier;
  /** Plain-language reasons, strongest first. Never empty. */
  reasons: string[];
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Word-boundary anchored, exactly like the classifier: "target" must not
// match "Targeted Ads LLC" and "cvs" must not match "CVSHOP".
function buildMatcher(terms: readonly string[]): RegExp {
  return new RegExp(`\\b(?:${terms.map(escapeRegex).join("|")})\\b`, "i");
}

const MEDICAL_BRAND_RE = buildMatcher(MEDICAL_BRANDS);
const OTC_BRAND_RE = buildMatcher(OTC_LANE_BRANDS);

function humanize(code: string): string {
  return code.toLowerCase().replace(/_/g, " ");
}

/**
 * Tier one transaction. Returns null when it is not a candidate at all.
 *
 * `mcc` is the mcc_codes table keyed by code. A missing map entry just means
 * the MCC carries no signal either way.
 */
export function tierCandidate(
  txn: CandidateTxn,
  mcc: ReadonlyMap<string, MccInfo>,
): CandidateVerdict | null {
  // ── Never candidates ────────────────────────────────────────────────────
  if (txn.is_transfer) return null;
  // Plaid convention: positive = money out. A negative amount is a refund or
  // deposit. Manual entries have no signed amount and are always spending.
  if (txn.signed_amount !== null && txn.signed_amount <= 0) return null;
  // The user's own "not healthcare" outranks every signal below.
  if (txn.classification_reason === "user" && !txn.is_medical) return null;

  const primary = (txn.pfc_primary ?? "").toUpperCase();
  const detailed = (txn.pfc_detailed ?? "").toUpperCase();
  if (EXCLUDED_PFC_PRIMARY.has(primary)) return null;
  if (EXCLUDED_PFC_DETAILED.has(detailed)) return null;

  const name = `${txn.vendor ?? ""} ${txn.description ?? ""}`.trim();
  const mccInfo = txn.merchant_category_code
    ? mcc.get(txn.merchant_category_code)
    : undefined;

  // ── Likely ──────────────────────────────────────────────────────────────
  const likely: string[] = [];
  if (txn.classification_reason === "user" && txn.is_medical) {
    likely.push("You already confirmed this as a healthcare expense");
  }
  if (mccInfo?.is_medical) {
    likely.push(
      `Merchant category code ${txn.merchant_category_code} (${mccInfo.description})`,
    );
  }
  if (MEDICAL_PFC_DETAILED.has(detailed)) {
    likely.push(`Bank category: ${humanize(detailed)}`);
  } else if (primary === "MEDICAL") {
    likely.push("Bank category: medical");
  }
  const brand = MEDICAL_BRAND_RE.exec(name);
  if (brand) {
    likely.push(`Merchant name matches "${brand[0]}", a pharmacy or provider`);
  }
  if (likely.length > 0) return { tier: "likely", reasons: likely };

  // ── Maybe ───────────────────────────────────────────────────────────────
  const maybe: string[] = [];
  if (mccInfo?.is_reviewable_otc) {
    maybe.push(
      `Merchant category code ${txn.merchant_category_code} (${mccInfo.description}) sometimes includes OTC health items`,
    );
  }
  if (OTC_PFC_DETAILED.has(detailed)) {
    maybe.push(
      `Bank category: ${humanize(detailed)}, which sometimes includes OTC health items`,
    );
  }
  const store = OTC_BRAND_RE.exec(name);
  if (store) {
    maybe.push(
      `"${store[0]}" sells some HSA-eligible items; check the receipt for OTC medicine or supplies`,
    );
  }
  if (txn.classification_reason === "possible_otc" && maybe.length === 0) {
    maybe.push("Reclaim flagged this as a possible OTC purchase");
  }
  if (maybe.length > 0) return { tier: "maybe", reasons: maybe };

  return null;
}

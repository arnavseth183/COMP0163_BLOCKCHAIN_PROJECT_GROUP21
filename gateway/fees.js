/**
 * Fee quoting — mirrors contracts/FeeEngine.sol exactly.
 * Used for off-chain quotes shown in the UI before submission.
 * The contract remains the source of truth at settlement time.
 */

const BPS_DENOMINATOR = 10_000;
const MAX_FEE_BPS = 1_000;

// Jurisdiction tiers (basis points). Mirrors FeeSchedule defaults;
// the deployed contract's schedule is authoritative on-chain.
const JURISDICTION_BPS = {
  840: 25,  // USA
  826: 30,  // UK
  356: 100, // India
  392: 40,  // Japan
  276: 35,  // Germany
  250: 35,  // France
};
const BASE_FEE_BPS = 25;

function feeBpsFor(countryCode) {
  const bps = JURISDICTION_BPS[countryCode] ?? BASE_FEE_BPS;
  return Math.min(bps, MAX_FEE_BPS);
}

function computeFee(amount, countryCode) {
  // ceil(amount * feeBps / 10000) — matches Solidity Math.mulDiv Ceil
  const bps = feeBpsFor(countryCode);
  return Math.ceil((amount * bps) / BPS_DENOMINATOR);
}

module.exports = { feeBpsFor, computeFee, BPS_DENOMINATOR, MAX_FEE_BPS };

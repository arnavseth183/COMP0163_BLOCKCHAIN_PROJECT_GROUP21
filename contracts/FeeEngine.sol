// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/**
 * @title FeeEngine
 * @notice Pure library implementing the gateway's fee schedule.
 *
 * Fee model (master's-level design notes):
 *  - Base fee expressed in basis points (1 bps = 0.01%).
 *  - Jurisdiction tiers can override the base rate for the *sender* country,
 *    mirroring the cross-border fee logic used in the legacy Node gateway.
 *  - Merchant tier discounts are applied multiplicatively on top of the
 *    jurisdiction rate, capped so the effective fee never exceeds MAX_FEE_BPS.
 *  - All arithmetic uses Solidity 0.8 checked math via Math.mulDiv, which
 *    gives full precision without intermediate overflow for amounts up to
 *    uint256 max / MAX_FEE_BPS.
 */
library FeeEngine {
    uint16 public constant MAX_FEE_BPS = 1_000; // 10% hard cap
    uint16 public constant BPS_DENOMINATOR = 10_000;

    /// @notice Jurisdiction tier -> override fee in bps. 0 means "use base".
    ///         Index by ISO-3166 numeric country code for compactness.
    struct FeeSchedule {
        uint16 baseFeeBps;
        mapping(uint16 => uint16) jurisdictionOverrideBps;
        mapping(address => uint16) merchantTierDiscountBps; // discount, not rate
        address feeRecipient;
    }

    /**
     * @dev Resolve the effective fee in basis points for a payment.
     * @param schedule   Active fee schedule.
     * @param merchant   Payee address (discount lookup).
     * @param country    Sender jurisdiction code (0 = domestic / unknown).
     * @return feeBps    Effective fee in basis points (<= MAX_FEE_BPS).
     */
    function resolveFeeBps(
        FeeSchedule storage schedule,
        address merchant,
        uint16 country
    ) internal view returns (uint16 feeBps) {
        uint16 rate = schedule.baseFeeBps;

        uint16 overrideRate = schedule.jurisdictionOverrideBps[country];
        if (overrideRate != 0) {
            rate = overrideRate;
        }

        // Apply merchant loyalty discount multiplicatively:
        //   effective = rate * (1 - discountBps / 10_000)
        uint16 discount = schedule.merchantTierDiscountBps[merchant];
        if (discount > BPS_DENOMINATOR) discount = BPS_DENOMINATOR;

        feeBps = uint16(Math.mulDiv(rate, BPS_DENOMINATOR - discount, BPS_DENOMINATOR));

        if (feeBps > MAX_FEE_BPS) feeBps = MAX_FEE_BPS;
    }

    /**
     * @dev Compute the fee amount for a gross payment amount.
     *      Rounds in favour of the gateway (ceil) to avoid dust-fee evasion.
     */
    function computeFee(
        uint256 amount,
        uint16 feeBps
    ) internal pure returns (uint256) {
        if (feeBps == 0 || amount == 0) return 0;
        // ceil(amount * feeBps / 10_000)
        return Math.mulDiv(amount, feeBps, BPS_DENOMINATOR, Math.Rounding.Ceil);
    }
}

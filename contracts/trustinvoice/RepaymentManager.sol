// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {InvoiceRegistry} from "./InvoiceRegistry.sol";
import {InvoiceParticipationToken} from "./InvoiceParticipationToken.sol";

/**
 * @title RepaymentManager — TRUST-INVOICE
 * @notice Debtor repayment and proportional, pull-based investor settlement.
 *
 * Design (spec §4D):
 *  - The debtor (or a designated payer — we accept debtor only, documented)
 *    repays into this contract. Funds accumulate in `repaid[fingerprint]`.
 *  - Investors claim pro-rata of ACTUAL recovered funds:
 *        entitlement = repaid * participationBalance / totalSupply(tokenId)
 *        payout      = entitlement - alreadyClaimed
 *    This cumulative-entitlement formulation makes partial recoveries and
 *    multiple repayments correct by construction — an investor's payout can
 *    never exceed their share of money actually recovered, and double
 *    claims are impossible because `claimed` is cumulative.
 *  - When repaid >= faceValue the registry moves the invoice to SETTLED;
 *    claims remain open afterwards (pull pattern — investors claim lazily).
 *  - After maturity + DEFAULT_GRACE with a shortfall, anyone may declare
 *    DEFAULTED; investors keep claiming whatever was recovered (spec:
 *    "investors receive only the amount actually recovered").
 *  - Rounding dust: entitlement uses Math.mulDiv (full precision); residual
 *    wei-level dust stays in the contract and is recoverable by governance
 *    via recoverResidual — never silently redistributed.
 */
contract RepaymentManager is ReentrancyGuard {
    using SafeERC20 for IERC20;

    InvoiceRegistry public immutable registry;
    InvoiceParticipationToken public immutable participationToken;
    IERC20 public immutable stablecoin;

    /// @notice Grace period after maturity before default can be declared.
    uint64 public constant DEFAULT_GRACE = 7 days;

    mapping(bytes32 => uint256) public repaid;                    // cumulative recovered
    mapping(bytes32 => mapping(address => uint256)) public claimed; // cumulative paid out

    uint256 public totalRepaid;
    uint256 public totalClaimed;

    error BadStatus(bytes32 fingerprint);
    error NotDebtor(bytes32 fingerprint);
    error ZeroAmount();
    error NothingToClaim(bytes32 fingerprint);
    error GraceNotPassed(bytes32 fingerprint, uint64 eligibleAt);
    error CapExceeded(bytes32 fingerprint, uint256 attempted);
    error ModulePaused();

    event Repaid(bytes32 indexed fingerprint, address indexed payer, uint256 amount, uint256 totalRepaid);
    event Claimed(bytes32 indexed fingerprint, address indexed investor, uint256 amount);
    event DefaultDeclared(bytes32 indexed fingerprint, uint256 recovered, uint256 faceValue);

    constructor(
        address registry_,
        address participationToken_,
        address stablecoin_
    ) {
        registry = InvoiceRegistry(registry_);
        participationToken = InvoiceParticipationToken(participationToken_);
        stablecoin = IERC20(stablecoin_);
    }

    // -------------------------------------------------------------- repay

    /**
     * @notice Debtor repays `amount`. May be called multiple times (install-
     *         ment style). If a dispute-set recoveryCap exists, total
     *         repayments are bounded by it — the negotiated settlement amount.
     */
    function repay(bytes32 fingerprint, uint256 amount)
        external
        nonReentrant
    {
        if (registry.modulePaused(registry.MODULE_REPAYMENT())) revert ModulePaused();
        if (amount == 0) revert ZeroAmount();

        (, address debtor, uint256 faceValue, , , uint64 maturity, ,
         InvoiceRegistry.InvoiceStatus status, uint256 recoveryCap) =
            registry.invoiceTerms(fingerprint);
        if (status != InvoiceRegistry.InvoiceStatus.Funded &&
            status != InvoiceRegistry.InvoiceStatus.Defaulted) {
            revert BadStatus(fingerprint);
        }
        if (msg.sender != debtor) revert NotDebtor(fingerprint);

        uint256 already = repaid[fingerprint];
        uint256 cap = recoveryCap != 0 ? recoveryCap : faceValue;
        if (already + amount > cap) revert CapExceeded(fingerprint, amount);

        stablecoin.safeTransferFrom(msg.sender, address(this), amount);
        repaid[fingerprint] = already + amount;
        totalRepaid += amount;

        if (already + amount >= faceValue && status == InvoiceRegistry.InvoiceStatus.Funded) {
            registry.markSettled(fingerprint);
        }

        emit Repaid(fingerprint, msg.sender, amount, already + amount);
    }

    // -------------------------------------------------------------- claim

    /**
     * @notice Investor pulls their cumulative entitlement minus what they
     *         already claimed. Safe under partial recovery: entitlement is
     *         always proportional to funds ACTUALLY held.
     */
    function claim(bytes32 fingerprint) external nonReentrant {
        if (registry.modulePaused(registry.MODULE_REPAYMENT())) revert ModulePaused();

        (, , , , , , , InvoiceRegistry.InvoiceStatus status, ) =
            registry.invoiceTerms(fingerprint);
        // Claims allowed once funding completed and not cancelled/expired/
        // disputed — i.e. Funded, Settled or Defaulted.
        if (
            status != InvoiceRegistry.InvoiceStatus.Funded &&
            status != InvoiceRegistry.InvoiceStatus.Settled &&
            status != InvoiceRegistry.InvoiceStatus.Defaulted
        ) {
            revert BadStatus(fingerprint);
        }

        uint256 tokenId = participationToken.tokenIdOf(fingerprint);
        if (tokenId == 0) revert NothingToClaim(fingerprint);

        uint256 balance = participationToken.balanceOf(msg.sender, tokenId);
        uint256 supply = participationToken.totalSupply(tokenId);
        uint256 pool = repaid[fingerprint];
        if (balance == 0 || supply == 0 || pool == 0) revert NothingToClaim(fingerprint);

        // Cumulative entitlement — recomputed on every claim so additional
        // repayments automatically increase what's claimable.
        uint256 entitlement = Math.mulDiv(pool, balance, supply);
        uint256 payout = entitlement - claimed[fingerprint][msg.sender];
        if (payout == 0) revert NothingToClaim(fingerprint);

        claimed[fingerprint][msg.sender] += payout;
        totalClaimed += payout;
        stablecoin.safeTransfer(msg.sender, payout);

        emit Claimed(fingerprint, msg.sender, payout);
    }

    // ------------------------------------------------------------- default

    /**
     * @notice After maturity + grace, declare DEFAULTED if face value was not
     *         fully repaid. Permissionless (liveness). Investors may still
     *         claim whatever was recovered.
     */
    function declareDefault(bytes32 fingerprint) external {
        (, , uint256 faceValue, , , uint64 maturity, ,
         InvoiceRegistry.InvoiceStatus status, ) =
            registry.invoiceTerms(fingerprint);
        if (status != InvoiceRegistry.InvoiceStatus.Funded) revert BadStatus(fingerprint);
        if (block.timestamp <= uint256(maturity) + DEFAULT_GRACE) {
            revert GraceNotPassed(fingerprint, maturity + DEFAULT_GRACE);
        }
        if (repaid[fingerprint] >= faceValue) revert BadStatus(fingerprint); // fully repaid → settle instead

        registry.markDefaulted(fingerprint);
        emit DefaultDeclared(fingerprint, repaid[fingerprint], faceValue);
    }

    // NOTE: wei-level rounding dust from mulDiv entitlements remains in the
    // contract. It is intentionally NOT sweepable — any sweep function could
    // not distinguish dust from unclaimed investor entitlements without an
    // investor registry, and the amounts are negligible (≤ nInvestors wei).
    // Documented limitation; see SECURITY.md.
}

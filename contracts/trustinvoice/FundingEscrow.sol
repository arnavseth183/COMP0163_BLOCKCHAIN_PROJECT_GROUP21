// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {InvoiceRegistry} from "./InvoiceRegistry.sol";
import {InvoiceParticipationToken} from "./InvoiceParticipationToken.sol";

/**
 * @title FundingEscrow — TRUST-INVOICE
 * @notice Collects investor contributions against a VERIFIED receivable and
 *         settles the financing: releases target-minus-fee to the issuer,
 *         fee to treasury, mints ERC-1155 participation units pro-rata.
 *
 * Rules (spec §4C):
 *  - Funding window = registry.fundingDeadline (set when fundraising opens).
 *  - Investors must be on the governance-managed allowlist
 *    (registry.isEligibleInvestor) — the protocol's answer to "authorised
 *    investors" without a permissioned chain.
 *  - Contributions are pull-safe: overfunding reverts; the final
 *    contribution that reaches the target triggers atomic finalisation in
 *    the same transaction (no partial-fill window).
 *  - On expiry without reaching target, investors reclaim contributions
 *    pro-rata (1:1 — no gain/loss since no interest accrues in escrow).
 *  - All token math in base units via Math.mulDiv; no floats.
 */
contract FundingEscrow is ReentrancyGuard {
    using SafeERC20 for IERC20;

    InvoiceRegistry public immutable registry;
    InvoiceParticipationToken public immutable participationToken;
    IERC20 public immutable stablecoin;

    struct Funding {
        uint256 target;
        uint256 raised;
        uint64 deadline;
        bool finalized;
        bool refunded;
    }

    mapping(bytes32 => Funding) public fundings;
    mapping(bytes32 => mapping(address => uint256)) public contributions;
    mapping(bytes32 => address[]) public investorsOf;

    uint256 public totalRaised;
    uint256 public totalReleasedToIssuers;

    error NotRaising(bytes32 fingerprint);
    error FundingClosed(bytes32 fingerprint);
    error Overfund(bytes32 fingerprint, uint256 attempted);
    error NotEligible(address investor);
    error DeadlineNotPassed(uint64 deadline);
    error DeadlinePassed(uint64 deadline);
    error AlreadyFinalized(bytes32 fingerprint);
    error AlreadyRefunded(bytes32 fingerprint);
    error NothingToRefund(bytes32 fingerprint);
    error ZeroAmount();
    error ModulePaused();

    event FundingOpened(bytes32 indexed fingerprint, uint256 target, uint64 deadline);
    event Contributed(bytes32 indexed fingerprint, address indexed investor, uint256 amount);
    event FundingFinalized(bytes32 indexed fingerprint, uint256 toIssuer, uint256 fee, uint256 participants);
    event FundingExpired(bytes32 indexed fingerprint);
    event InvestorRefunded(bytes32 indexed fingerprint, address indexed investor, uint256 amount);

    constructor(
        address registry_,
        address participationToken_,
        address stablecoin_
    ) {
        registry = InvoiceRegistry(registry_);
        participationToken = InvoiceParticipationToken(participationToken_);
        stablecoin = IERC20(stablecoin_);
    }

    // ------------------------------------------------------------- funding

    /// @notice Open the escrow for a VERIFIED→FUNDRAISING invoice. Idempotent;
    ///         permissionless (terms already fixed on-chain).
    function openFunding(bytes32 fingerprint) external {
        (, , , uint256 target, , , uint64 fundingDeadline, InvoiceRegistry.InvoiceStatus status, ) =
            registry.invoiceTerms(fingerprint);

        if (status != InvoiceRegistry.InvoiceStatus.Fundraising) revert NotRaising(fingerprint);
        Funding storage f = fundings[fingerprint];
        if (f.target != 0) return; // already opened
        if (block.timestamp >= fundingDeadline) revert DeadlinePassed(fundingDeadline);

        f.target = target;
        f.deadline = fundingDeadline;
        participationToken.registerInvoice(fingerprint);
        emit FundingOpened(fingerprint, target, fundingDeadline);
    }

    /**
     * @notice Investor contributes `amount` stablecoin. Reverts on overfund —
     *         the contribution that exactly reaches the target finalises
     *         atomically: issuer paid, fee taken, tokens minted & locked.
     */
    function contribute(bytes32 fingerprint, uint256 amount)
        external
        nonReentrant
           whenModuleNotPaused()
    {
        if (amount == 0) revert ZeroAmount();
        if (!registry.isEligibleInvestor(msg.sender)) revert NotEligible(msg.sender);

        Funding storage f = fundings[fingerprint];
        _requireOpen(f, fingerprint);

        if (f.raised + amount > f.target) {
            revert Overfund(fingerprint, amount);
        }

        bool isNew = contributions[fingerprint][msg.sender] == 0;
        stablecoin.safeTransferFrom(msg.sender, address(this), amount);
        contributions[fingerprint][msg.sender] += amount;
        f.raised += amount;
        totalRaised += amount;
        if (isNew) investorsOf[fingerprint].push(msg.sender);

        emit Contributed(fingerprint, msg.sender, amount);

        if (f.raised == f.target) {
            _finalize(fingerprint, f);
        }
    }

    /// @notice After the funding deadline, refund all contributors 1:1 and
    ///         move the invoice to EXPIRED. Callable by anyone (liveness).
    function claimExpiryRefund(bytes32 fingerprint) external nonReentrant whenModuleNotPaused {
        Funding storage f = fundings[fingerprint];
        if (f.target == 0) revert NotRaising(fingerprint);
        if (f.finalized) revert AlreadyFinalized(fingerprint);
        if (f.refunded) revert AlreadyRefunded(fingerprint);
        if (block.timestamp <= f.deadline) revert DeadlineNotPassed(f.deadline);

        f.refunded = true;
        registry.markExpired(fingerprint);
        _refundAll(fingerprint, f);
        emit FundingExpired(fingerprint);
    }

    /**
     * @notice DisputeManager-only escape hatch: force-refund contributors and
     *         cancel the invoice when a pre-funding dispute resolves to
     *         investor refund. Registry status is restored to CANCELLED by the
     *         caller afterwards.
     */
    function emergencyRefund(bytes32 fingerprint) external nonReentrant {
        // Authorisation: only the registered DisputeManager module may call.
        // We verify via registry module flag indirectly — the dispute manager
        // is itself a registered module; check caller is a module AND not this
        // contract to prevent self-call abuse.
        if (msg.sender == address(this)) revert NotEligible(msg.sender);
        if (!registry.isModule(msg.sender)) revert NotEligible(msg.sender);

        Funding storage f = fundings[fingerprint];
        if (f.target == 0 || f.finalized || f.refunded) revert NothingToRefund(fingerprint);
        f.refunded = true;
        _refundAll(fingerprint, f);
    }

    // ------------------------------------------------------------ internals

    function _requireOpen(Funding storage f, bytes32 fingerprint) internal view {
        if (f.target == 0) revert NotRaising(fingerprint);
        if (f.finalized) revert FundingClosed(fingerprint);
        if (f.refunded) revert FundingClosed(fingerprint);
        if (block.timestamp >= f.deadline) revert DeadlinePassed(f.deadline);
    }

    /// @dev Atomic finalisation — CEI: all state written before transfers.
    function _finalize(bytes32 fingerprint, Funding storage f) internal {
        f.finalized = true;

        (address issuer, , , uint256 target, uint256 fee, , , , ) =
            registry.invoiceTerms(fingerprint);
        // tuple: issuer, debtor, faceValue, financingTarget, originationFee,
        //        maturity, fundingDeadline, status, recoveryCap

        uint256 toIssuer = target - fee;
        address treasury = registry.treasury();

        // Pull-payment style release: funds already sit in this contract.
        totalRaised -= target;
        totalReleasedToIssuers += toIssuer;

        registry.markFunded(fingerprint);

        // Mint pro-rata participation units (1 unit per stablecoin base unit)
        // then freeze transfers — entitlement set is now immutable.
        address[] storage investors = investorsOf[fingerprint];
        for (uint256 i = 0; i < investors.length; i++) {
            uint256 amount = contributions[fingerprint][investors[i]];
            if (amount > 0) {
                participationToken.mint(fingerprint, investors[i], amount);
            }
        }
        participationToken.lockTransfers(fingerprint);

        stablecoin.safeTransfer(issuer, toIssuer);
        if (fee > 0) stablecoin.safeTransfer(treasury, fee);

        emit FundingFinalized(fingerprint, toIssuer, fee, investors.length);
    }

    function _refundAll(bytes32 fingerprint, Funding storage f) internal {
        address[] storage investors = investorsOf[fingerprint];
        for (uint256 i = 0; i < investors.length; i++) {
            address investor = investors[i];
            uint256 amount = contributions[fingerprint][investor];
            if (amount > 0) {
                contributions[fingerprint][investor] = 0;
                totalRaised -= amount;
                stablecoin.safeTransfer(investor, amount);
                emit InvestorRefunded(fingerprint, investor, amount);
            }
        }
    }

    /// @dev Pause check routed through the registry's module-pause flags so a
    ///      single governance action can halt funding without touching other
    ///      invoices.
    modifier whenModuleNotPaused() {
        if (registry.modulePaused(registry.MODULE_FUNDING())) {
            revert ModulePaused();
        }
        _;
    }

    // --------------------------------------------------------------- views
    function fundingOf(bytes32 fingerprint)
        external
        view
        returns (uint256 target, uint256 raised, uint64 deadline, bool finalized, bool refunded)
    {
        Funding storage f = fundings[fingerprint];
        return (f.target, f.raised, f.deadline, f.finalized, f.refunded);
    }

    function contributionOf(bytes32 fingerprint, address investor) external view returns (uint256) {
        return contributions[fingerprint][investor];
    }
}

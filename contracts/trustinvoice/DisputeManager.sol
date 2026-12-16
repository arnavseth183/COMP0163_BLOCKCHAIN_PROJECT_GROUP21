// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {InvoiceRegistry} from "./InvoiceRegistry.sol";
import {FundingEscrow} from "./FundingEscrow.sol";
import {InvoiceParticipationToken} from "./InvoiceParticipationToken.sol";

/**
 * @title DisputeManager — TRUST-INVOICE
 * @notice Invoice-scoped dispute handling with evidence hashes and
 *         authorised resolution (spec §4E).
 *
 * Design:
 *  - ANY legitimate stakeholder may raise a dispute: issuer, debtor, or an
 *    investor holding participation units. Each dispute records an
 *    evidenceHash — the keccak256 of off-chain evidence (documents, comms)
 *    stored in encrypted storage, keeping PII off-chain.
 *  - Raising a dispute suspends ONLY that invoice (Mechanism 3): registry
 *    status → DISPUTED, which blocks repay/claim/funding transitions for
 *    this invoice while every other invoice continues normally.
 *  - Resolution is restricted to the registry's disputeArbitrator (a role
 *    appointed by governance, NOT the deployer admin by default —
 *    separation of duties). Outcomes:
 *      Resume            → restore pre-dispute status, settlement continues
 *      RefundInvestors   → pre-funding only: escrow refunds all contributors
 *                          and the invoice is CANCELLED. Post-funding this
 *                          outcome is impossible on-chain (funds already
 *                          released to issuer) and therefore rejected —
 *                          protecting investors from admin confiscation.
 *      PartialRecovery   → restore as FUNDED with a recoveryCap; the debtor
 *                          repays the negotiated amount and investors share
 *                          it pro-rata through the normal claim path.
 *  - A disputed invoice can NEVER settle automatically: repay() and claim()
 *    both require Funded/Settled/Defaulted status.
 */
contract DisputeManager is ReentrancyGuard {
    InvoiceRegistry public immutable registry;
    FundingEscrow public immutable fundingEscrow;
    InvoiceParticipationToken public immutable participationToken;

    enum Resolution {
        Resume,
        RefundInvestors,
        PartialRecovery
    }

    struct Dispute {
        bytes32 evidenceHash;
        address raisedBy;
        uint64 raisedAt;
        bool resolved;
        Resolution resolution;
        InvoiceRegistry.InvoiceStatus prevStatus;
    }

    mapping(bytes32 => Dispute) public disputes; // fingerprint => dispute

    error DisputeExists(bytes32 fingerprint);
    error NoDispute(bytes32 fingerprint);
    error AlreadyResolved(bytes32 fingerprint);
    error NotStakeholder(bytes32 fingerprint);
    error BadStatus(bytes32 fingerprint);
    error NotArbitrator();
    error BadResolution(bytes32 fingerprint);
    error ZeroEvidence();
    error ZeroAmount();

    event DisputeRaised(bytes32 indexed fingerprint, address indexed raisedBy, bytes32 evidenceHash);
    event DisputeResolvedEvent(
        bytes32 indexed fingerprint, Resolution resolution, uint256 recoveryAmount
    );

    constructor(
        address registry_,
        address fundingEscrow_,
        address participationToken_
    ) {
        registry = InvoiceRegistry(registry_);
        fundingEscrow = FundingEscrow(fundingEscrow_);
        participationToken = InvoiceParticipationToken(participationToken_);
    }

    // ------------------------------------------------------------- raise

    /**
     * @notice Raise a dispute with an evidence hash. Allowed for issuer,
     *         debtor, or any investor holding units of this invoice.
     */
    function raiseDispute(bytes32 fingerprint, bytes32 evidenceHash) external {
        if (evidenceHash == bytes32(0)) revert ZeroEvidence();
        if (disputes[fingerprint].raisedBy != address(0)) revert DisputeExists(fingerprint);

        (address issuer, address debtor, , , , , ,
         InvoiceRegistry.InvoiceStatus status, ) = registry.invoiceTerms(fingerprint);
        if (status == InvoiceRegistry.InvoiceStatus.None) revert BadStatus(fingerprint);

        bool isStakeholder = msg.sender == issuer || msg.sender == debtor;
        if (!isStakeholder) {
            uint256 tokenId = participationToken.tokenIdOf(fingerprint);
            isStakeholder = tokenId != 0 && participationToken.balanceOf(msg.sender, tokenId) > 0;
        }
        if (!isStakeholder) revert NotStakeholder(fingerprint);

        // Only post-verification states can be disputed.
        if (
            status != InvoiceRegistry.InvoiceStatus.Fundraising &&
            status != InvoiceRegistry.InvoiceStatus.Funded &&
            status != InvoiceRegistry.InvoiceStatus.Defaulted
        ) {
            revert BadStatus(fingerprint);
        }

        disputes[fingerprint] = Dispute({
            evidenceHash: evidenceHash,
            raisedBy: msg.sender,
            raisedAt: uint64(block.timestamp),
            resolved: false,
            resolution: Resolution.Resume,
            prevStatus: status
        });

        registry.setDisputed(fingerprint, evidenceHash);
        emit DisputeRaised(fingerprint, msg.sender, evidenceHash);
    }

    // ------------------------------------------------------------ resolve

    /**
     * @notice Arbitrator resolves the dispute.
     * @param recoveryAmount For PartialRecovery: the total amount the debtor
     *        agrees to pay; capped by remaining face-value entitlement and
     *        recorded as recoveryCap for the repayment manager.
     */
    function resolveDispute(
        bytes32 fingerprint,
        Resolution resolution,
        uint256 recoveryAmount
    ) external nonReentrant {
        if (msg.sender != registry.disputeArbitrator()) revert NotArbitrator();

        Dispute storage d = disputes[fingerprint];
        if (d.raisedBy == address(0)) revert NoDispute(fingerprint);
        if (d.resolved) revert AlreadyResolved(fingerprint);
        d.resolved = true;
        d.resolution = resolution;

        InvoiceRegistry.InvoiceStatus prev = d.prevStatus;

        if (resolution == Resolution.Resume) {
            registry.restoreAfterDispute(fingerprint, prev);
        } else if (resolution == Resolution.RefundInvestors) {
            // Only valid BEFORE funding finalised — once funds reached the
            // issuer they cannot be clawed back on-chain. Rejecting this for
            // funded invoices prevents administrative confiscation.
            if (prev != InvoiceRegistry.InvoiceStatus.Fundraising) {
                revert BadResolution(fingerprint);
            }
            fundingEscrow.emergencyRefund(fingerprint);
            registry.restoreAfterDispute(fingerprint, InvoiceRegistry.InvoiceStatus.Cancelled);
        } else {
            // PartialRecovery — negotiated settlement. Only meaningful for
            // funded/defaulted invoices.
            if (prev != InvoiceRegistry.InvoiceStatus.Funded &&
                prev != InvoiceRegistry.InvoiceStatus.Defaulted) {
                revert BadResolution(fingerprint);
            }
            if (recoveryAmount == 0) revert ZeroAmount();
            registry.setRecoveryCap(fingerprint, recoveryAmount);
            // Restore the pre-dispute status (Funded or Defaulted) — the
            // recoveryCap bounds further repayments via RepaymentManager.
            registry.restoreAfterDispute(fingerprint, prev);
        }

        emit DisputeResolvedEvent(fingerprint, resolution, recoveryAmount);
    }

    // --------------------------------------------------------------- views
    function getDispute(bytes32 fingerprint)
        external
        view
        returns (
            bytes32 evidenceHash,
            address raisedBy,
            uint64 raisedAt,
            bool resolved,
            Resolution resolution,
            InvoiceRegistry.InvoiceStatus prevStatus
        )
    {
        Dispute storage d = disputes[fingerprint];
        return (d.evidenceHash, d.raisedBy, d.raisedAt, d.resolved, d.resolution, d.prevStatus);
    }
}

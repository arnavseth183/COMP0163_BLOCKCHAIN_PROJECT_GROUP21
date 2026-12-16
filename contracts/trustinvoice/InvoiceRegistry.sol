// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/**
 * @title InvoiceRegistry — TRUST-INVOICE
 * @notice Canonical on-chain registry for tokenised invoice receivables.
 *
 * Lifecycle (spec §2.2 / §4A):
 *   SUBMITTED → VERIFIED → FUNDRAISING → FUNDED → SETTLED
 *   plus CANCELLED, EXPIRED, DISPUTED, DEFAULTED.
 *
 * Trust model:
 *  - The ISSUER registers the receivable and confirms it.
 *  - The DEBTOR must acknowledge the payment obligation on-chain.
 *  - An authorised VERIFIER (role-gated, appointed by governance) validates
 *    the off-chain evidence hash. Only when all three attestations exist
 *    does the invoice become eligible for financing — the protocol's
 *    dual-attestation + verifier mechanism (Mechanism 1).
 *  - Module contracts (FundingEscrow, RepaymentManager, DisputeManager)
 *    drive post-verification transitions via `onlyModule`. They cannot
 *    fabricate invoices or alter attested terms.
 *  - GOVERNANCE_ROLE (held by GovernanceExecutor) may change operational
 *    parameters only. It CANNOT modify a funded invoice's terms — every
 *    economic parameter is snapshotted into the Invoice struct at
 *    registration (Mechanism 4: immutable funding terms).
 *
 * Duplicate protection (Mechanism 2): fingerprint =
 *   keccak256(abi.encode(issuer, debtor, keccak256(invoiceRef)))
 * is unique per (issuer, debtor, canonical reference); re-registration
 * reverts. This prevents duplicate financing *within this deployment* —
 * it cannot detect duplicates on external platforms (documented limit).
 */
contract InvoiceRegistry is AccessControl, ReentrancyGuard, Pausable {
    // ------------------------------------------------------------------ roles
    bytes32 public constant VERIFIER_ROLE = keccak256("VERIFIER_ROLE");
    bytes32 public constant GOVERNANCE_ROLE = keccak256("GOVERNANCE_ROLE");
    bytes32 public constant SECURITY_COUNCIL_ROLE = keccak256("SECURITY_COUNCIL_ROLE");

    // ------------------------------------------------------------- enums
    enum InvoiceStatus {
        None,
        Submitted,
        Verified,
        Fundraising,
        Funded,
        Settled,
        Cancelled,
        Expired,
        Disputed,
        Defaulted
    }

    /// @notice Governance-action ids — must mirror the GovAction enum.
    enum GovAction {
        AddVerifier,
        RemoveVerifier,
        SetEligibleInvestor,
        SetOriginationFeeBps,
        SetMaxInvoiceValue,
        SetFundingWindow,
        SetDisputeArbitrator,
        PauseModule,
        UnpauseModule
    }

    // ------------------------------------------------------------- structs
    struct Invoice {
        address issuer;
        address debtor;
        string invoiceRef;          // canonical reference (hashed into fingerprint)
        uint256 faceValue;          // total repayment the debtor owes (token base units)
        uint256 financingTarget;    // amount investors must contribute
        uint256 originationFee;     // fee snapshotted at registration (base units)
        uint64 maturity;            // unix ts — debtor repayment due
        uint64 fundingDeadline;     // unix ts — funding window close
        uint64 createdAt;
        bytes32 docHash;            // keccak256 of off-chain invoice document
        bytes32 fingerprint;        // unique receivable id (Mechanism 2)
        InvoiceStatus status;
        bool issuerConfirmed;
        bool debtorAcked;
        address verifier;
        uint256 recoveryCap;        // set by DisputeManager for partial recoveries (0 = none)
    }

    // -------------------------------------------------------------- storage
    mapping(bytes32 => Invoice) private _invoices;         // fingerprint => invoice
    mapping(bytes32 => bool) public fingerprintUsed;
    mapping(address => bool) public isEligibleInvestor;    // governance-managed allowlist
    mapping(address => bool) public isModule;              // authorised transition modules
    mapping(uint8 => bool) public modulePaused;            // emergency pause per module

    // Governance-controlled operational parameters (never retroactive).
    uint16 public originationFeeBps = 200;   // 2.00% origination fee
    uint256 public maxInvoiceValue = type(uint256).max;    // no cap by default
    uint64 public fundingWindow = 14 days;
    address public disputeArbitrator;
    address public treasury;                // fee recipient

    uint256 public totalInvoices;
    uint256 public totalFinanced;

    // Module ids for pause checks (must match module contracts' constants).
    uint8 public constant MODULE_FUNDING = 1;
    uint8 public constant MODULE_REPAYMENT = 2;
    uint8 public constant MODULE_DISPUTE = 3;

    // -------------------------------------------------------------- errors
    error DuplicateFingerprint(bytes32 fingerprint);
    error InvoiceNotFound(bytes32 fingerprint);
    error InvalidTransition(InvoiceStatus from, InvoiceStatus to);
    error ZeroAddress();
    error ZeroAmount();
    error BadFinancingTerms();
    error AlreadyConfirmed(bytes32 fingerprint);
    error NotIssuer(bytes32 fingerprint);
    error NotDebtor(bytes32 fingerprint);
    error NotVerifier();
    error AttestationsIncomplete(bytes32 fingerprint);
    error NotEligibleInvestor(address investor);
    error ModulePaused(uint8 moduleId);
    error NotModule();
    error NotGovernance();
    error BadParams();
    error DeadlineNotPassed(uint64 deadline);
    error DeadlinePassed(uint64 deadline);

    // -------------------------------------------------------------- events
    event InvoiceRegistered(
        bytes32 indexed fingerprint, address indexed issuer, address indexed debtor,
        uint256 faceValue, uint256 financingTarget, uint64 maturity, bytes32 docHash
    );
    event IssuerConfirmed(bytes32 indexed fingerprint);
    event DebtorAcknowledged(bytes32 indexed fingerprint);
    event InvoiceVerified(bytes32 indexed fingerprint, address indexed verifier);
    event FundraisingStarted(bytes32 indexed fingerprint, uint64 deadline);
    event InvoiceFunded(bytes32 indexed fingerprint);
    event InvoiceSettled(bytes32 indexed fingerprint);
    event InvoiceCancelled(bytes32 indexed fingerprint);
    event InvoiceExpired(bytes32 indexed fingerprint);
    event InvoiceDisputed(bytes32 indexed fingerprint, bytes32 evidenceHash);
    event DisputeResolved(bytes32 indexed fingerprint, InvoiceStatus restoredTo);
    event InvoiceDefaulted(bytes32 indexed fingerprint);
    event RecoveryCapSet(bytes32 indexed fingerprint, uint256 cap);
    event ModuleSet(address indexed module, bool allowed);
    event ModulePauseSet(uint8 indexed moduleId, bool paused);
    event GovernanceApplied(uint8 indexed action, bytes params);
    event ParameterUpdated(string name, uint256 value);

    // ------------------------------------------------------------ modifiers
    modifier onlyModule() {
        if (!isModule[msg.sender]) revert NotModule();
        _;
    }
    modifier onlyGovernance() {
        if (!hasRole(GOVERNANCE_ROLE, msg.sender)) revert NotGovernance();
        _;
    }
    modifier onlyVerifier() {
        if (!hasRole(VERIFIER_ROLE, msg.sender)) revert NotVerifier();
        _;
    }
    modifier whenModuleActive(uint8 moduleId) {
        if (modulePaused[moduleId]) revert ModulePaused(moduleId);
        _;
    }

    constructor(address admin, address arbitrator_, address treasury_) {
        if (admin == address(0) || arbitrator_ == address(0) || treasury_ == address(0)) {
            revert ZeroAddress();
        }
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(VERIFIER_ROLE, admin);
        _grantRole(GOVERNANCE_ROLE, admin);
        _grantRole(SECURITY_COUNCIL_ROLE, admin);
        disputeArbitrator = arbitrator_;
        treasury = treasury_;
    }

    // ============================================================ ISSUER FLOW

    /**
     * @notice Register a receivable. `invoiceRef` is the canonical
     *         human-readable reference; the fingerprint binds
     *         (issuer, debtor, ref) so the same invoice cannot be
     *         financed twice inside the protocol.
     */
    function register(
        string calldata invoiceRef,
        address debtor,
        uint256 faceValue,
        uint256 financingTarget,
        uint64 maturity,
        bytes32 docHash
    ) external whenNotPaused returns (bytes32 fingerprint) {
        if (debtor == address(0) || debtor == msg.sender) revert ZeroAddress();
        if (faceValue == 0 || financingTarget == 0) revert ZeroAmount();
        if (financingTarget >= faceValue) revert BadFinancingTerms(); // discount must be > 0
        if (faceValue > maxInvoiceValue) revert BadParams();
        if (maturity <= block.timestamp) revert DeadlinePassed(maturity);
        if (docHash == bytes32(0)) revert ZeroAmount();

        bytes32 refHash = keccak256(bytes(invoiceRef));
        fingerprint = keccak256(abi.encode(msg.sender, debtor, refHash));
        if (fingerprintUsed[fingerprint]) revert DuplicateFingerprint(fingerprint);
        fingerprintUsed[fingerprint] = true;

        uint256 fee = Math.mulDiv(faceValue, originationFeeBps, 10_000);
        _invoices[fingerprint] = Invoice({
            issuer: msg.sender,
            debtor: debtor,
            invoiceRef: invoiceRef,
            faceValue: faceValue,
            financingTarget: financingTarget,
            originationFee: fee,
            maturity: maturity,
            fundingDeadline: 0,
            createdAt: uint64(block.timestamp),
            docHash: docHash,
            fingerprint: fingerprint,
            status: InvoiceStatus.Submitted,
            issuerConfirmed: false,
            debtorAcked: false,
            verifier: address(0),
            recoveryCap: 0
        });
        totalInvoices++;

        emit InvoiceRegistered(fingerprint, msg.sender, debtor, faceValue, financingTarget, maturity, docHash);
    }

    /// @notice Issuer attests the receivable is genuine.
    function confirmByIssuer(bytes32 fingerprint) external {
        Invoice storage inv = _invoices[fingerprint];
        if (inv.status == InvoiceStatus.None) revert InvoiceNotFound(fingerprint);
        if (msg.sender != inv.issuer) revert NotIssuer(fingerprint);
        if (inv.issuerConfirmed) revert AlreadyConfirmed(fingerprint);
        inv.issuerConfirmed = true;
        emit IssuerConfirmed(fingerprint);
    }

    /// @notice Debtor acknowledges the payment obligation on-chain.
    function acknowledgeByDebtor(bytes32 fingerprint) external {
        Invoice storage inv = _invoices[fingerprint];
        if (inv.status == InvoiceStatus.None) revert InvoiceNotFound(fingerprint);
        if (msg.sender != inv.debtor) revert NotDebtor(fingerprint);
        inv.debtorAcked = true;
        emit DebtorAcknowledged(fingerprint);
    }

    /// @notice Optional VerifierStake contract. When set, verify() requires
    ///         the caller to hold stake ≥ minimumStake — skin-in-the-game
    ///         for attestation (see VerifierStake.sol). Zero address disables.
    address public verifierStake;

    error StakeRequired();

    /**
     * @notice Verifier approves the off-chain evidence. Requires BOTH prior
     *         attestations — this is the dual-attestation gate (Mechanism 1).
     */
    function verify(bytes32 fingerprint) external onlyVerifier whenNotPaused {
        Invoice storage inv = _invoices[fingerprint];
        if (inv.status == InvoiceStatus.None) revert InvoiceNotFound(fingerprint);
        if (inv.status != InvoiceStatus.Submitted) {
            revert InvalidTransition(inv.status, InvoiceStatus.Verified);
        }
        if (!inv.issuerConfirmed || !inv.debtorAcked) revert AttestationsIncomplete(fingerprint);
        if (verifierStake != address(0)) {
            (bool ok, bytes memory data) = verifierStake.staticcall(
                abi.encodeWithSignature("stakeOf(address)", msg.sender)
            );
            if (!ok || data.length < 32) revert StakeRequired();
            uint256 staked = abi.decode(data, (uint256));
            (bool ok2, bytes memory d2) = verifierStake.staticcall(
                abi.encodeWithSignature("minimumStake()")
            );
            uint256 min = ok2 && d2.length >= 32 ? abi.decode(d2, (uint256)) : 1;
            if (staked < min) revert StakeRequired();
        }
        inv.status = InvoiceStatus.Verified;
        inv.verifier = msg.sender;
        emit InvoiceVerified(fingerprint, msg.sender);
    }

    /// @notice Open the funding window. Permissionless once Verified —
    ///         the economics are already fixed, so early opening harms no one.
    function startFundraising(bytes32 fingerprint) external whenNotPaused {
        Invoice storage inv = _invoices[fingerprint];
        if (inv.status == InvoiceStatus.None) revert InvoiceNotFound(fingerprint);
        if (inv.status != InvoiceStatus.Verified) {
            revert InvalidTransition(inv.status, InvoiceStatus.Fundraising);
        }
        inv.status = InvoiceStatus.Fundraising;
        inv.fundingDeadline = uint64(block.timestamp) + fundingWindow;
        emit FundraisingStarted(fingerprint, inv.fundingDeadline);
    }

    /// @notice Issuer cancels before funding opens (no investor funds at risk).
    function cancel(bytes32 fingerprint) external {
        Invoice storage inv = _invoices[fingerprint];
        if (inv.status == InvoiceStatus.None) revert InvoiceNotFound(fingerprint);
        if (msg.sender != inv.issuer) revert NotIssuer(fingerprint);
        if (inv.status != InvoiceStatus.Submitted && inv.status != InvoiceStatus.Verified) {
            revert InvalidTransition(inv.status, InvoiceStatus.Cancelled);
        }
        inv.status = InvoiceStatus.Cancelled;
        emit InvoiceCancelled(fingerprint);
    }

    // ==================================================== MODULE TRANSITIONS
    // Only authorised module contracts may drive these — they encode the
    // business rules of their own component (funding math, repayment math,
    // dispute outcomes) and the registry trusts their status claims.

    /// @notice FundingEscrow → registry: funding target reached.
    function markFunded(bytes32 fingerprint) external onlyModule whenModuleActive(MODULE_FUNDING) {
        Invoice storage inv = _invoices[fingerprint];
        if (inv.status != InvoiceStatus.Fundraising) {
            revert InvalidTransition(inv.status, InvoiceStatus.Funded);
        }
        inv.status = InvoiceStatus.Funded;
        totalFinanced += inv.financingTarget;
        emit InvoiceFunded(fingerprint);
    }

    /// @notice FundingEscrow → registry: funding window expired unfunded.
    function markExpired(bytes32 fingerprint) external onlyModule whenModuleActive(MODULE_FUNDING) {
        Invoice storage inv = _invoices[fingerprint];
        if (inv.status != InvoiceStatus.Fundraising) {
            revert InvalidTransition(inv.status, InvoiceStatus.Expired);
        }
        if (block.timestamp <= inv.fundingDeadline) revert DeadlineNotPassed(inv.fundingDeadline);
        inv.status = InvoiceStatus.Expired;
        emit InvoiceExpired(fingerprint);
    }

    /// @notice RepaymentManager → registry: debtor repaid in full.
    function markSettled(bytes32 fingerprint) external onlyModule whenModuleActive(MODULE_REPAYMENT) {
        Invoice storage inv = _invoices[fingerprint];
        if (inv.status != InvoiceStatus.Funded && inv.status != InvoiceStatus.Defaulted) {
            revert InvalidTransition(inv.status, InvoiceStatus.Settled);
        }
        inv.status = InvoiceStatus.Settled;
        emit InvoiceSettled(fingerprint);
    }

    /// @notice RepaymentManager → registry: maturity + grace passed, shortfall.
    function markDefaulted(bytes32 fingerprint) external onlyModule whenModuleActive(MODULE_REPAYMENT) {
        Invoice storage inv = _invoices[fingerprint];
        if (inv.status != InvoiceStatus.Funded) {
            revert InvalidTransition(inv.status, InvoiceStatus.Defaulted);
        }
        inv.status = InvoiceStatus.Defaulted;
        emit InvoiceDefaulted(fingerprint);
    }

    /// @notice DisputeManager → registry: suspend settlement (Mechanism 3 —
    ///         invoice-level isolation; other invoices unaffected).
    function setDisputed(bytes32 fingerprint, bytes32 evidenceHash) external onlyModule whenModuleActive(MODULE_DISPUTE) {
        Invoice storage inv = _invoices[fingerprint];
        if (
            inv.status != InvoiceStatus.Fundraising &&
            inv.status != InvoiceStatus.Funded &&
            inv.status != InvoiceStatus.Defaulted
        ) {
            revert InvalidTransition(inv.status, InvoiceStatus.Disputed);
        }
        inv.status = InvoiceStatus.Disputed;
        emit InvoiceDisputed(fingerprint, evidenceHash);
    }

    /// @notice DisputeManager → registry: restore pre-dispute status or move
    ///         to a terminal state after a resolution.
    function restoreAfterDispute(
        bytes32 fingerprint,
        InvoiceStatus restoredTo
    ) external onlyModule whenModuleActive(MODULE_DISPUTE) {
        Invoice storage inv = _invoices[fingerprint];
        if (inv.status != InvoiceStatus.Disputed) {
            revert InvalidTransition(inv.status, restoredTo);
        }
        if (
            restoredTo != InvoiceStatus.Fundraising &&
            restoredTo != InvoiceStatus.Funded &&
            restoredTo != InvoiceStatus.Defaulted &&
            restoredTo != InvoiceStatus.Cancelled &&
            restoredTo != InvoiceStatus.Expired
        ) {
            revert BadParams();
        }
        inv.status = restoredTo;
        emit DisputeResolved(fingerprint, restoredTo);
    }

    /// @notice DisputeManager → registry: cap total recovery for partial
    ///         settlements negotiated in dispute resolution.
    function setRecoveryCap(bytes32 fingerprint, uint256 cap) external onlyModule whenModuleActive(MODULE_DISPUTE) {
        Invoice storage inv = _invoices[fingerprint];
        if (inv.status != InvoiceStatus.Disputed) revert InvalidTransition(inv.status, InvoiceStatus.Disputed);
        inv.recoveryCap = cap;
        emit RecoveryCapSet(fingerprint, cap);
    }

    // ============================================================= GOVERNANCE

    /**
     * @notice Single entry point for all governance-driven parameter changes.
     *         GovernanceExecutor is the only expected caller. Actions can
     *         never rewrite an existing Invoice — they only affect FUTURE
     *         registrations and module operation (Mechanism 4).
     */
    function applyGovernance(uint8 action, bytes calldata params) external onlyGovernance {
        GovAction a = GovAction(action);
        if (a == GovAction.AddVerifier) {
            (address v) = abi.decode(params, (address));
            _grantRole(VERIFIER_ROLE, v);
        } else if (a == GovAction.RemoveVerifier) {
            (address v) = abi.decode(params, (address));
            _revokeRole(VERIFIER_ROLE, v);
        } else if (a == GovAction.SetEligibleInvestor) {
            (address who, bool allowed) = abi.decode(params, (address, bool));
            isEligibleInvestor[who] = allowed;
        } else if (a == GovAction.SetOriginationFeeBps) {
            (uint16 bps) = abi.decode(params, (uint16));
            if (bps > 1_000) revert BadParams(); // ≤10%
            originationFeeBps = bps;
            emit ParameterUpdated("originationFeeBps", bps);
        } else if (a == GovAction.SetMaxInvoiceValue) {
            (uint256 cap) = abi.decode(params, (uint256));
            maxInvoiceValue = cap;
            emit ParameterUpdated("maxInvoiceValue", cap);
        } else if (a == GovAction.SetFundingWindow) {
            (uint64 window) = abi.decode(params, (uint64));
            if (window < 1 hours || window > 90 days) revert BadParams();
            fundingWindow = window;
            emit ParameterUpdated("fundingWindow", window);
        } else if (a == GovAction.SetDisputeArbitrator) {
            (address arb) = abi.decode(params, (address));
            if (arb == address(0)) revert ZeroAddress();
            disputeArbitrator = arb;
        } else if (a == GovAction.PauseModule) {
            (uint8 moduleId) = abi.decode(params, (uint8));
            modulePaused[moduleId] = true;
            emit ModulePauseSet(moduleId, true);
        } else if (a == GovAction.UnpauseModule) {
            (uint8 moduleId) = abi.decode(params, (uint8));
            modulePaused[moduleId] = false;
            emit ModulePauseSet(moduleId, false);
        } else {
            revert BadParams();
        }
        emit GovernanceApplied(action, params);
    }

    /// @notice Point the registry at a VerifierStake contract (admin only).
    ///         Pass address(0) to disable the stake requirement.
    function setVerifierStake(address stake_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        verifierStake = stake_;
    }

    /// @notice Authorise / de-authorise a module contract (admin only —
    ///         module set is fixed at deployment; rotation requires redeploy
    ///         or admin action, documented trust assumption).
    function setModule(address module, bool allowed) external onlyRole(DEFAULT_ADMIN_ROLE) {
        isModule[module] = allowed;
        emit ModuleSet(module, allowed);
    }

    /// @notice Emergency pause — security council can halt a module instantly
    ///         (documented incident process; unpause still requires governance
    ///         or council review per SECURITY.md).
    function emergencyPauseModule(uint8 moduleId) external onlyRole(SECURITY_COUNCIL_ROLE) {
        modulePaused[moduleId] = true;
        emit ModulePauseSet(moduleId, true);
    }

    function emergencyUnpauseModule(uint8 moduleId) external onlyRole(SECURITY_COUNCIL_ROLE) {
        modulePaused[moduleId] = false;
        emit ModulePauseSet(moduleId, false);
    }

    function setTreasury(address treasury_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
    }

    // --------------------------------------------------------------- views
    function getInvoice(bytes32 fingerprint)
        external
        view
        returns (
            address issuer,
            address debtor,
            string memory invoiceRef,
            uint256 faceValue,
            uint256 financingTarget,
            uint256 originationFee,
            uint64 maturity,
            uint64 fundingDeadline,
            uint64 createdAt,
            bytes32 docHash,
            InvoiceStatus status,
            bool issuerConfirmed,
            bool debtorAcked,
            address verifier,
            uint256 recoveryCap
        )
    {
        Invoice storage inv = _invoices[fingerprint];
        return (
            inv.issuer, inv.debtor, inv.invoiceRef, inv.faceValue, inv.financingTarget,
            inv.originationFee, inv.maturity, inv.fundingDeadline, inv.createdAt,
            inv.docHash, inv.status, inv.issuerConfirmed, inv.debtorAcked,
            inv.verifier, inv.recoveryCap
        );
    }

    /// @notice Compact view for module contracts — the fields they actually
    ///         need, in a stable order (getInvoice returns the full struct).
    function invoiceTerms(bytes32 fingerprint)
        external
        view
        returns (
            address issuer,
            address debtor,
            uint256 faceValue,
            uint256 financingTarget,
            uint256 originationFee,
            uint64 maturity,
            uint64 fundingDeadline,
            InvoiceStatus status,
            uint256 recoveryCap
        )
    {
        Invoice storage inv = _invoices[fingerprint];
        return (
            inv.issuer, inv.debtor, inv.faceValue, inv.financingTarget,
            inv.originationFee, inv.maturity, inv.fundingDeadline,
            inv.status, inv.recoveryCap
        );
    }

    /// @notice Compute the fingerprint off-chain callers can verify.
    function computeFingerprint(address issuer, address debtor, string calldata invoiceRef)
        external
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(issuer, debtor, keccak256(bytes(invoiceRef))));
    }
}

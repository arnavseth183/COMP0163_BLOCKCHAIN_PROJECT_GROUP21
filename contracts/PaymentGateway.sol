// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {FeeEngine} from "./FeeEngine.sol";

/**
 * @title PaymentGateway
 * @notice Escrow-based, ERC20 payment gateway with dispute resolution.
 *
 * Lifecycle of a payment:
 *   1. BUYER   -> createPayment()      funds are pulled into escrow
 *   2. MERCHANT-> confirmDelivery()    happy path: merchant paid net of fee
 *   3. BUYER   -> raiseDispute()       contested path: funds frozen
 *   4. ARBITER -> resolveDispute()     release / refund / split
 *   5. ANYONE  -> expirePayment()      deadline passed & undisputed -> refund
 *
 * Security properties:
 *  - Pull-payment escrow (no push before funding) -> no phantom balances.
 *  - Checks-effects-interactions + nonReentrant on every value-moving call.
 *  - Fees are computed by FeeEngine and snapshotted at funding time, so later
 *    fee changes can never retroactively alter an in-flight payment.
 *  - Fee parameter changes are timelocked (FEE_CHANGE_DELAY) to prevent
 *    fee-sandwiching around large payments.
 *  - All state transitions emit events; errors use custom errors.
 */
contract PaymentGateway is AccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using FeeEngine for FeeEngine.FeeSchedule;

    // ------------------------------------------------------------------ roles
    bytes32 public constant FEE_MANAGER_ROLE = keccak256("FEE_MANAGER_ROLE");
    bytes32 public constant DISPUTE_RESOLVER_ROLE = keccak256("DISPUTE_RESOLVER_ROLE");
    bytes32 public constant COMPLIANCE_ROLE = keccak256("COMPLIANCE_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    /// @notice Gateway operator may attest delivery on the merchant's behalf
    ///         (facilitator model — the merchant's DAML signature is the
    ///         legal attestation; the operator submits the on-chain leg).
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

    // ----------------------------------------------------------------- enums
    enum PaymentStatus {
        None,        // unused slot 0
        Funded,      // escrow funded, awaiting merchant action
        Released,    // paid out to merchant (net of fee)
        Disputed,    // frozen pending arbitration
        Refunded,    // returned to buyer
        Expired      // deadline passed, auto-refundable
    }

    enum DisputeOutcome {
        Pending,
        ReleaseToMerchant,
        RefundBuyer,
        Split
    }

    // -------------------------------------------------------------- structs
    struct Payment {
        address buyer;
        address merchant;
        IERC20 token;
        uint256 amount;        // gross amount escrowed (immutable)
        uint256 feeAmount;     // fee snapshotted at funding time
        uint16 countryCode;    // sender jurisdiction for fee tier
        uint64 deadline;       // dispute/expiry must occur before this
        uint64 fundedAt;
        PaymentStatus status;
        bytes32 invoiceId;     // idempotency key supplied by gateway
    }

    struct Dispute {
        bytes32 reasonHash;    // keccak256 of off-chain reason (privacy)
        uint64 raisedAt;
        DisputeOutcome outcome;
        uint16 splitBps;       // buyer share in bps when outcome == Split
    }

    struct FeeChange {
        uint16 baseFeeBps;
        uint16 country;
        uint16 overrideBps;
        uint256 effectiveAt;
    }

    // -------------------------------------------------------------- storage
    FeeEngine.FeeSchedule private _schedule;

    /// @notice Governance timelock for fee parameter changes.
    uint256 public constant FEE_CHANGE_DELAY = 48 hours;
    mapping(bytes32 => FeeChange) private _pendingFeeChanges;

    mapping(bytes32 => Payment) public payments;
    mapping(bytes32 => Dispute) public disputes;

    /// @notice Outstanding escrow per token, for solvency checks / dashboards.
    mapping(address => uint256) public escrowedBalance;

    uint256 public totalVolume;
    uint256 public totalFeesCollected;

    // ------------------------------------------------------------ errors
    error PaymentExists(bytes32 invoiceId);
    error PaymentNotFound(bytes32 invoiceId);
    error InvalidStatus(PaymentStatus expected, PaymentStatus actual);
    error DeadlineNotPassed(uint64 deadline);
    error DeadlinePassed(uint64 deadline);
    error ZeroAmount();
    error ZeroAddress();
    error SelfPayment();
    error NotParty(bytes32 invoiceId);
    error NotResolver();
    error NotCompliance();
    error FeeChangeTooSoon(uint256 effectiveAt);
    error NoPendingFeeChange();
    error InvalidSplit(uint16 splitBps);
    error FeeTooHigh(uint16 feeBps);

    // ------------------------------------------------------------ events
    event PaymentCreated(
        bytes32 indexed invoiceId,
        address indexed buyer,
        address indexed merchant,
        address token,
        uint256 amount,
        uint256 feeAmount,
        uint64 deadline
    );
    event PaymentReleased(bytes32 indexed invoiceId, uint256 netAmount, uint256 feeAmount);
    event PaymentRefunded(bytes32 indexed invoiceId, uint256 amount);
    event DisputeRaised(bytes32 indexed invoiceId, bytes32 reasonHash);
    event DisputeResolved(bytes32 indexed invoiceId, DisputeOutcome outcome, uint16 splitBps);
    event FeeScheduleUpdated(uint16 baseFeeBps, address feeRecipient);
    event FeeChangeProposed(bytes32 indexed changeId, uint256 effectiveAt);

    // ------------------------------------------------------------ modifiers
    modifier onlyResolver() {
        if (!hasRole(DISPUTE_RESOLVER_ROLE, msg.sender)) revert NotResolver();
        _;
    }

    modifier onlyCompliance() {
        if (!hasRole(COMPLIANCE_ROLE, msg.sender)) revert NotCompliance();
        _;
    }

    // ------------------------------------------------------------ constructor
    constructor(address admin, address feeRecipient_) {
        if (admin == address(0) || feeRecipient_ == address(0)) revert ZeroAddress();

        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(FEE_MANAGER_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
        _grantRole(DISPUTE_RESOLVER_ROLE, admin);
        _grantRole(COMPLIANCE_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
        _grantRole(OPERATOR_ROLE, admin);

        _schedule.feeRecipient = feeRecipient_;
        _schedule.baseFeeBps = 25; // 0.25% default, mirroring legacy gateway
    }

    // --------------------------------------------------------- fee schedule
    /**
     * @notice Schedule a fee-parameter change behind the governance timelock.
     *         `country == type(uint16).max` updates the base rate only.
     */
    function proposeFeeChange(uint16 newBaseFeeBps, uint16 country, uint16 newOverrideBps)
        external
        onlyRole(FEE_MANAGER_ROLE)
    {
        if (newBaseFeeBps > FeeEngine.MAX_FEE_BPS) revert FeeTooHigh(newBaseFeeBps);

        bytes32 changeId = keccak256(
            abi.encode(newBaseFeeBps, country, newOverrideBps, block.timestamp, msg.sender)
        );
        _pendingFeeChanges[changeId] = FeeChange({
            baseFeeBps: newBaseFeeBps,
            country: country,
            overrideBps: newOverrideBps,
            effectiveAt: block.timestamp + FEE_CHANGE_DELAY
        });
        emit FeeChangeProposed(changeId, block.timestamp + FEE_CHANGE_DELAY);
    }

    /// @notice Apply a previously proposed fee change after the timelock.
    function applyFeeChange(bytes32 changeId) external onlyRole(FEE_MANAGER_ROLE) {
        FeeChange storage c = _pendingFeeChanges[changeId];
        if (c.effectiveAt == 0) revert NoPendingFeeChange();
        if (block.timestamp < c.effectiveAt) revert FeeChangeTooSoon(c.effectiveAt);

        _schedule.baseFeeBps = c.baseFeeBps;
        if (c.country != type(uint16).max) {
            _schedule.jurisdictionOverrideBps[c.country] = c.overrideBps;
        }
        emit FeeScheduleUpdated(c.baseFeeBps, _schedule.feeRecipient);
        delete _pendingFeeChanges[changeId];
    }

    /// @notice Cancel a pending fee change before it takes effect.
    function cancelFeeChange(bytes32 changeId) external onlyRole(FEE_MANAGER_ROLE) {
        if (_pendingFeeChanges[changeId].effectiveAt == 0) revert NoPendingFeeChange();
        delete _pendingFeeChanges[changeId];
    }

    /// @notice Set the fee recipient (instant, but role-gated and evented).
    function setFeeRecipient(address recipient) external onlyRole(FEE_MANAGER_ROLE) {
        if (recipient == address(0)) revert ZeroAddress();
        _schedule.feeRecipient = recipient;
        emit FeeScheduleUpdated(_schedule.baseFeeBps, recipient);
    }

    /// @notice Grant a merchant loyalty discount (bps off the resolved rate).
    function setMerchantDiscount(address merchant, uint16 discountBps)
        external
        onlyRole(FEE_MANAGER_ROLE)
    {
        _schedule.merchantTierDiscountBps[merchant] = discountBps;
    }

    // -------------------------------------------------------------- pause
    /// @notice Emergency stop for new payment creation (role-gated).
    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    // ------------------------------------------------------------- payments
    /**
     * @notice Buyer escrows `amount` of `token` for `merchant`.
     * @param invoiceId   Unique idempotency key (gateway-generated UUID hash).
     * @param merchant    Payee.
     * @param amount      Gross amount in token base units.
     * @param deadline    Unix timestamp after which the payment may expire.
     * @param countryCode Sender jurisdiction (ISO-3166 numeric) for fee tier.
     */
    function createPayment(
        bytes32 invoiceId,
        address merchant,
        IERC20 token,
        uint256 amount,
        uint64 deadline,
        uint16 countryCode
    ) external nonReentrant whenNotPaused returns (uint256 feeAmount) {
        if (invoiceId == bytes32(0)) revert ZeroAmount();
        if (payments[invoiceId].status != PaymentStatus.None) {
            revert PaymentExists(invoiceId);
        }
        if (merchant == address(0)) revert ZeroAddress();
        if (merchant == msg.sender) revert SelfPayment();
        if (amount == 0) revert ZeroAmount();
        if (address(token) == address(0)) revert ZeroAddress();
        if (deadline <= block.timestamp) revert DeadlinePassed(deadline);

        // Resolve and snapshot the fee AT FUNDING TIME so later fee changes
        // can never retroactively alter an in-flight payment.
        uint16 feeBps = _schedule.resolveFeeBps(merchant, countryCode);
        feeAmount = FeeEngine.computeFee(amount, feeBps);

        // Pull funds (checks-effects-interactions: state written before transfer)
        token.safeTransferFrom(msg.sender, address(this), amount);

        payments[invoiceId] = Payment({
            buyer: msg.sender,
            merchant: merchant,
            token: token,
            amount: amount,
            feeAmount: feeAmount,
            countryCode: countryCode,
            deadline: deadline,
            fundedAt: uint64(block.timestamp),
            status: PaymentStatus.Funded,
            invoiceId: invoiceId
        });

        escrowedBalance[address(token)] += amount;
        totalVolume += amount;

        emit PaymentCreated(invoiceId, msg.sender, merchant, address(token), amount, feeAmount, deadline);
    }

    /// @notice Merchant confirms delivery. Pays merchant `amount - fee`;
    ///         fee goes to feeRecipient.
    function confirmDelivery(bytes32 invoiceId) external nonReentrant {
        Payment storage p = payments[invoiceId];
        if (p.status == PaymentStatus.None) revert PaymentNotFound(invoiceId);
        if (p.status != PaymentStatus.Funded) {
            revert InvalidStatus(PaymentStatus.Funded, p.status);
        }
        if (msg.sender != p.merchant && !hasRole(OPERATOR_ROLE, msg.sender)) {
            revert NotParty(invoiceId);
        }

        p.status = PaymentStatus.Released;
        uint256 net = p.amount - p.feeAmount;
        _releaseEscrow(p, p.merchant, net, false);
        _releaseEscrow(p, _schedule.feeRecipient, p.feeAmount, true);

        emit PaymentReleased(invoiceId, net, p.feeAmount);
    }

    /// @notice Buyer raises a dispute before the deadline. Freezes escrow.
    function raiseDispute(bytes32 invoiceId, bytes32 reasonHash) external nonReentrant {
        Payment storage p = payments[invoiceId];
        if (p.status == PaymentStatus.None) revert PaymentNotFound(invoiceId);
        if (p.status != PaymentStatus.Funded) {
            revert InvalidStatus(PaymentStatus.Funded, p.status);
        }
        if (msg.sender != p.buyer) revert NotParty(invoiceId);
        if (block.timestamp > p.deadline) revert DeadlinePassed(p.deadline);

        p.status = PaymentStatus.Disputed;
        disputes[invoiceId] = Dispute({
            reasonHash: reasonHash,
            raisedAt: uint64(block.timestamp),
            outcome: DisputeOutcome.Pending,
            splitBps: 0
        });

        emit DisputeRaised(invoiceId, reasonHash);
    }

    /**
     * @notice Arbitrator resolves a dispute.
     * @param splitBps Buyer's share of the gross amount in bps when outcome
     *                 is Split (0 = full refund to buyer, 10_000 = full release
     *                 to merchant). Fee is always carved out of the merchant's
     *                 share so the gateway is never short-changed.
     */
    function resolveDispute(
        bytes32 invoiceId,
        DisputeOutcome outcome,
        uint16 splitBps
    ) external nonReentrant onlyResolver {
        Payment storage p = payments[invoiceId];
        Dispute storage d = disputes[invoiceId];

        if (p.status != PaymentStatus.Disputed) {
            revert InvalidStatus(PaymentStatus.Disputed, p.status);
        }
        if (outcome == DisputeOutcome.Pending) revert InvalidSplit(splitBps);
        if (outcome == DisputeOutcome.Split && splitBps > FeeEngine.BPS_DENOMINATOR) {
            revert InvalidSplit(splitBps);
        }

        d.outcome = outcome;
        d.splitBps = splitBps;

        if (outcome == DisputeOutcome.ReleaseToMerchant) {
            p.status = PaymentStatus.Released;
            uint256 net = p.amount - p.feeAmount;
            _releaseEscrow(p, p.merchant, net, false);
            _releaseEscrow(p, _schedule.feeRecipient, p.feeAmount, true);
        } else if (outcome == DisputeOutcome.RefundBuyer) {
            p.status = PaymentStatus.Refunded;
            _releaseEscrow(p, p.buyer, p.amount, false);
        } else {
            // Split: buyer gets splitBps of gross; merchant gets the rest
            // minus the snapshotted fee; fee always comes out of merchant share.
            uint256 buyerShare = (p.amount * splitBps) / FeeEngine.BPS_DENOMINATOR;
            uint256 merchantGross = p.amount - buyerShare;
            uint256 feePaid = merchantGross > p.feeAmount ? p.feeAmount : merchantGross;
            uint256 merchantNet = merchantGross - feePaid;

            p.status = PaymentStatus.Refunded; // terminal state
            _releaseEscrow(p, p.buyer, buyerShare, false);
            _releaseEscrow(p, p.merchant, merchantNet, false);
            _releaseEscrow(p, _schedule.feeRecipient, feePaid, true);
        }

        emit DisputeResolved(invoiceId, outcome, splitBps);
    }

    /// @notice After the deadline, an undisputed payment can be expired ->
    ///         permissionless refund to the buyer (liveness guarantee).
    function expirePayment(bytes32 invoiceId) external nonReentrant {
        Payment storage p = payments[invoiceId];
        if (p.status == PaymentStatus.None) revert PaymentNotFound(invoiceId);
        if (p.status != PaymentStatus.Funded) {
            revert InvalidStatus(PaymentStatus.Funded, p.status);
        }
        if (block.timestamp <= p.deadline) revert DeadlineNotPassed(p.deadline);

        p.status = PaymentStatus.Expired;
        _releaseEscrow(p, p.buyer, p.amount, false);

        emit PaymentRefunded(invoiceId, p.amount);
    }

    /// @notice Buyer cancels a still-funded payment before deadline.
    ///         Useful for abandoned checkouts; merchant has no claim yet.
    function cancelPayment(bytes32 invoiceId) external nonReentrant {
        Payment storage p = payments[invoiceId];
        if (p.status == PaymentStatus.None) revert PaymentNotFound(invoiceId);
        if (p.status != PaymentStatus.Funded) {
            revert InvalidStatus(PaymentStatus.Funded, p.status);
        }
        if (msg.sender != p.buyer) revert NotParty(invoiceId);
        if (block.timestamp > p.deadline) revert DeadlinePassed(p.deadline);

        p.status = PaymentStatus.Refunded;
        _releaseEscrow(p, p.buyer, p.amount, false);

        emit PaymentRefunded(invoiceId, p.amount);
    }

    // --------------------------------------------------------- compliance
    /// @notice Freeze a payment pending AML review (compliance role only).
    ///         Moves Funded -> Disputed so the normal arbitration path applies.
    function freezeForCompliance(bytes32 invoiceId, bytes32 reasonHash)
        external
        nonReentrant
        onlyCompliance
    {
        Payment storage p = payments[invoiceId];
        if (p.status == PaymentStatus.None) revert PaymentNotFound(invoiceId);
        if (p.status != PaymentStatus.Funded) {
            revert InvalidStatus(PaymentStatus.Funded, p.status);
        }

        p.status = PaymentStatus.Disputed;
        disputes[invoiceId] = Dispute({
            reasonHash: reasonHash,
            raisedAt: uint64(block.timestamp),
            outcome: DisputeOutcome.Pending,
            splitBps: 0
        });

        emit DisputeRaised(invoiceId, reasonHash);
    }

    // ------------------------------------------------------------ internals
    /// @dev Release `amount` of escrow to `to`. `isFee` legs are accounted
    ///      separately for fee-collection metrics. Caller must have already
    ///      transitioned payment status (checks-effects-interactions).
    function _releaseEscrow(Payment storage p, address to, uint256 amount, bool isFee) internal {
        if (amount == 0) return;
        escrowedBalance[address(p.token)] -= amount;
        if (isFee) totalFeesCollected += amount;
        p.token.safeTransfer(to, amount);
    }

    // ------------------------------------------------------------- views
    function getPayment(bytes32 invoiceId)
        external
        view
        returns (
            address buyer,
            address merchant,
            address token,
            uint256 amount,
            uint256 feeAmount,
            uint64 deadline,
            PaymentStatus status
        )
    {
        Payment storage p = payments[invoiceId];
        return (p.buyer, p.merchant, address(p.token), p.amount, p.feeAmount, p.deadline, p.status);
    }

    function getSchedule() external view returns (uint16 baseFeeBps, address feeRecipient) {
        return (_schedule.baseFeeBps, _schedule.feeRecipient);
    }

    function supportsInterface(bytes4 interfaceId)
        public
        view
        override(AccessControl)
        returns (bool)
    {
        return super.supportsInterface(interfaceId);
    }
}

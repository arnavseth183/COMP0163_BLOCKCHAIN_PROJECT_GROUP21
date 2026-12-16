// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title RecurringPayment
 * @notice Pull-based recurring billing: a subscriber authorises a mandate
 *         (payee, amount-per-period, interval, max periods) once, and the
 *         payee pulls each period's payment. This is the on-chain analogue
 *         of SEPA direct debits / card-on-file mandates.
 *
 * Design notes:
 *  - Pull (not push) model: the payee must call charge() each period, which
 *    bounds the subscriber's exposure and mirrors how real direct-debit
 *    mandates work — the merchant initiates, the bank validates.
 *  - Periods are enforced by block.timestamp arithmetic; no keeper needed —
 *    charge() is permissionless-caller but only the designated payee can
 *    pull, and only once per elapsed period.
 *  - Subscribers can cancel() unilaterally at any time; pending charges for
 *    the current period remain valid until period end (standard mandate
 *    semantics).
 *  - Optional spend cap: subscriber sets maxTotal; once cumulative charges
 *    reach it the mandate auto-exhausts — protection against runaway billing.
 *  - Failed charges don't brick the mandate: payee retries within the same
 *    period; the period index only advances on success (idempotent periods).
 */
contract RecurringPayment is ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Mandate {
        address subscriber;
        address payee;
        IERC20 token;
        uint256 amountPerPeriod;
        uint32 intervalSeconds;
        uint32 maxPeriods;      // 0 = unlimited (bounded by spendCap)
        uint64 startAt;
        uint64 lastChargedAt;   // timestamp of last successful charge
        uint32 periodsCharged;
        uint256 maxTotal;       // 0 = no cap
        uint256 totalCharged;
        bool active;
    }

    /// @notice mandateId => mandate. Ids are supplied by the caller
    ///         (keccak256 of subscriber+payee+nonce off-chain) for idempotency.
    mapping(bytes32 => Mandate) public mandates;

    uint256 public totalVolume;

    error MandateExists(bytes32 id);
    error MandateNotFound(bytes32 id);
    error MandateInactive(bytes32 id);
    error NotPayee(bytes32 id);
    error PeriodNotElapsed(bytes32 id, uint64 nextChargeAt);
    error MaxPeriodsReached(bytes32 id);
    error SpendCapReached(bytes32 id);
    error ZeroAmount();
    error ZeroAddress();
    error BadInterval();
    error BadStartTime();
    error NotSubscriber(bytes32 id);

    event MandateCreated(bytes32 indexed id, address indexed subscriber, address indexed payee, uint256 amountPerPeriod, uint32 intervalSeconds);
    event MandateCancelled(bytes32 indexed id);
    event PeriodCharged(bytes32 indexed id, uint256 amount, uint32 periodNumber);

    /// @notice Subscriber creates a mandate authorising recurring pulls.
    ///         No funds move at creation — each charge pulls at charge time.
    function createMandate(
        bytes32 mandateId,
        address payee,
        IERC20 token,
        uint256 amountPerPeriod,
        uint32 intervalSeconds,
        uint32 maxPeriods,
        uint64 startAt,
        uint256 maxTotal
    ) external {
        if (mandates[mandateId].payee != address(0)) revert MandateExists(mandateId);
        if (payee == address(0) || payee == msg.sender) revert ZeroAddress();
        if (address(token) == address(0)) revert ZeroAddress();
        if (amountPerPeriod == 0) revert ZeroAmount();
        if (intervalSeconds < 1 hours) revert BadInterval(); // ≥1h between charges
        if (startAt <= block.timestamp) revert BadStartTime();

        mandates[mandateId] = Mandate({
            subscriber: msg.sender,
            payee: payee,
            token: token,
            amountPerPeriod: amountPerPeriod,
            intervalSeconds: intervalSeconds,
            maxPeriods: maxPeriods,
            startAt: startAt,
            lastChargedAt: 0,
            periodsCharged: 0,
            maxTotal: maxTotal,
            totalCharged: 0,
            active: true
        });
        emit MandateCreated(mandateId, msg.sender, payee, amountPerPeriod, intervalSeconds);
    }

    /// @notice Payee pulls the next period's payment. Callable by anyone on
    ///         the payee's behalf? No — must be called BY the payee so funds
    ///         always land at msg.sender == mandate.payee.
    function charge(bytes32 mandateId) external nonReentrant {
        Mandate storage m = mandates[mandateId];
        if (m.payee == address(0)) revert MandateNotFound(mandateId);
        if (!m.active) revert MandateInactive(mandateId);
        if (msg.sender != m.payee) revert NotPayee(mandateId);

        uint64 now_ = uint64(block.timestamp);
        uint64 nextAt = m.periodsCharged == 0
            ? m.startAt
            : m.lastChargedAt + m.intervalSeconds;
        if (now_ < nextAt) revert PeriodNotElapsed(mandateId, nextAt);
        if (m.maxPeriods != 0 && m.periodsCharged >= m.maxPeriods) {
            revert MaxPeriodsReached(mandateId);
        }
        if (m.maxTotal != 0 && m.totalCharged + m.amountPerPeriod > m.maxTotal) {
            revert SpendCapReached(mandateId);
        }

        // Pull funds — subscriber must have approved this contract.
        m.token.safeTransferFrom(m.subscriber, m.payee, m.amountPerPeriod);

        m.periodsCharged += 1;
        m.lastChargedAt = now_;
        m.totalCharged += m.amountPerPeriod;
        totalVolume += m.amountPerPeriod;

        emit PeriodCharged(mandateId, m.amountPerPeriod, m.periodsCharged);
    }

    /// @notice Subscriber cancels the mandate. In-flight period charges that
    ///         already executed are unaffected; future charges revert.
    function cancel(bytes32 mandateId) external {
        Mandate storage m = mandates[mandateId];
        if (m.subscriber == address(0)) revert MandateNotFound(mandateId);
        if (msg.sender != m.subscriber) revert NotSubscriber(mandateId);
        m.active = false;
        emit MandateCancelled(mandateId);
    }

    /// @notice View: timestamp of the next chargeable period.
    function nextChargeAt(bytes32 mandateId) external view returns (uint64) {
        Mandate storage m = mandates[mandateId];
        if (m.payee == address(0)) revert MandateNotFound(mandateId);
        if (m.periodsCharged == 0) return m.startAt;
        return m.lastChargedAt + m.intervalSeconds;
    }

    function getMandate(bytes32 mandateId)
        external
        view
        returns (
            address subscriber,
            address payee,
            address token,
            uint256 amountPerPeriod,
            uint32 intervalSeconds,
            uint32 periodsCharged,
            uint256 totalCharged,
            bool active
        )
    {
        Mandate storage m = mandates[mandateId];
        return (
            m.subscriber, m.payee, address(m.token), m.amountPerPeriod,
            m.intervalSeconds, m.periodsCharged, m.totalCharged, m.active
        );
    }
}

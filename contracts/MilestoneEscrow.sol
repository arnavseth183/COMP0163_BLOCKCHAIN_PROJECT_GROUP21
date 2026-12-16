// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/**
 * @title MilestoneEscrow
 * @notice Escrow for milestone-based freelance/contractor payments: funds are
 * released incrementally as deliverables are approved, with a dispute window
 * and expiry fallback — the on-chain analogue of DAML's EscrowAgreement
 * milestone flow.
 *
 * Lifecycle:
 *   1. fund()            buyer escrows the full contract amount
 *   2. approveMilestone() buyer approves a milestone -> payee pulls funds
 *   3. raiseDispute()    either party freezes remaining escrow during window
 *   4. resolveDispute()  owner/arbitrator splits or refunds remainder
 *   5. expire()          after deadline, unspent funds return to buyer
 *
 * Design notes:
 *  - Milestones are pull-based (payee calls claimMilestone) so a reverting
 *    token transfer can't be weaponised by ordering; each claim is
 *    nonReentrant.
 *  - The arbitrator is a distinct role (not the owner) so the party funding
 *    the escrow cannot unilaterally decide disputes — separation of duties.
 *  - Sum of milestone amounts must equal the funded amount exactly; the
 *    contract enforces this at funding so no dust is stranded and every
 *    token is accounted for.
 */
contract MilestoneEscrow is ReentrancyGuard, Ownable {
    using SafeERC20 for IERC20;

    enum Status { None, Active, Disputed, Closed, Expired }

    struct Escrow {
        address buyer;
        address payee;
        IERC20 token;
        uint256 totalAmount;
        uint256 releasedAmount;
        uint64 deadline;
        uint64 fundedAt;
        Status status;
    }

    struct Milestone {
        bytes32 id;
        uint256 amount;
        bool approved;
        bool claimed;
    }

    mapping(bytes32 => Escrow) public escrows;
    mapping(bytes32 => Milestone[]) private _milestones;
    /// @notice Arbitrator role — set at construction, transferable by owner.
    address public arbitrator;

    uint256 public totalEscrowed;
    uint256 public totalReleased;

    error EscrowNotFound(bytes32 id);
    error InvalidStatus(Status expected, Status actual);
    error NotParty(bytes32 id);
    error NotArbitrator();
    error ZeroAmount();
    error ZeroAddress();
    error MilestonesMismatch(uint256 milestoneSum, uint256 funded);
    error MilestoneAlreadyProcessed(bytes32 escrowId, bytes32 milestoneId);
    error DeadlineNotPassed(uint64 deadline);
    error DeadlinePassed(uint64 deadline);
    error MilestoneNotFound(bytes32 escrowId, bytes32 milestoneId);

    event EscrowFunded(bytes32 indexed id, address indexed buyer, address indexed payee, uint256 amount, uint64 deadline);
    event MilestoneApproved(bytes32 indexed escrowId, bytes32 indexed milestoneId);
    event MilestoneClaimed(bytes32 indexed escrowId, bytes32 indexed milestoneId, uint256 amount);
    event DisputeRaised(bytes32 indexed escrowId);
    event DisputeResolved(bytes32 indexed escrowId, uint256 toPayee, uint256 toBuyer);
    event Expired(bytes32 indexed escrowId, uint256 refund);
    event ArbitratorUpdated(address indexed arbitrator);

    constructor(address arbitrator_) Ownable(msg.sender) {
        if (arbitrator_ == address(0)) revert ZeroAddress();
        arbitrator = arbitrator_;
    }

    /// @notice Buyer funds the escrow. `milestoneAmounts` must sum exactly to
    ///         `totalAmount`; milestone ids are derived deterministically.
    function fund(
        bytes32 escrowId,
        address payee,
        IERC20 token,
        uint256 totalAmount,
        uint64 deadline,
        bytes32[] calldata milestoneIds,
        uint256[] calldata milestoneAmounts
    ) external nonReentrant {
        if (escrows[escrowId].status != Status.None) revert InvalidStatus(Status.None, escrows[escrowId].status);
        if (payee == address(0) || payee == msg.sender) revert ZeroAddress();
        if (totalAmount == 0) revert ZeroAmount();
        if (address(token) == address(0)) revert ZeroAddress();
        if (deadline <= block.timestamp) revert DeadlinePassed(deadline);
        if (milestoneIds.length == 0 || milestoneIds.length != milestoneAmounts.length) revert ZeroAmount();

        uint256 sum;
        for (uint256 i = 0; i < milestoneAmounts.length; i++) {
            if (milestoneAmounts[i] == 0) revert ZeroAmount();
            sum += milestoneAmounts[i];
        }
        if (sum != totalAmount) revert MilestonesMismatch(sum, totalAmount);

        token.safeTransferFrom(msg.sender, address(this), totalAmount);

        escrows[escrowId] = Escrow({
            buyer: msg.sender,
            payee: payee,
            token: token,
            totalAmount: totalAmount,
            releasedAmount: 0,
            deadline: deadline,
            fundedAt: uint64(block.timestamp),
            status: Status.Active
        });

        Milestone[] storage ms = _milestones[escrowId];
        for (uint256 i = 0; i < milestoneIds.length; i++) {
            ms.push(Milestone({id: milestoneIds[i], amount: milestoneAmounts[i], approved: false, claimed: false}));
        }

        totalEscrowed += totalAmount;
        emit EscrowFunded(escrowId, msg.sender, payee, totalAmount, deadline);
    }

    /// @notice Buyer approves a milestone for release.
    function approveMilestone(bytes32 escrowId, bytes32 milestoneId) external {
        Escrow storage e = escrows[escrowId];
        if (e.status == Status.None) revert EscrowNotFound(escrowId);
        if (e.status != Status.Active) revert InvalidStatus(Status.Active, e.status);
        if (msg.sender != e.buyer) revert NotParty(escrowId);

        Milestone storage m = _findMilestone(escrowId, milestoneId);
        if (m.approved || m.claimed) revert MilestoneAlreadyProcessed(escrowId, milestoneId);
        m.approved = true;
        emit MilestoneApproved(escrowId, milestoneId);
    }

    /// @notice Payee claims an approved milestone (pull payment).
    function claimMilestone(bytes32 escrowId, bytes32 milestoneId) external nonReentrant {
        Escrow storage e = escrows[escrowId];
        if (e.status == Status.None) revert EscrowNotFound(escrowId);
        if (e.status != Status.Active) revert InvalidStatus(Status.Active, e.status);
        if (msg.sender != e.payee) revert NotParty(escrowId);
        if (block.timestamp > e.deadline) revert DeadlinePassed(e.deadline);

        Milestone storage m = _findMilestone(escrowId, milestoneId);
        if (!m.approved || m.claimed) revert MilestoneAlreadyProcessed(escrowId, milestoneId);

        m.claimed = true;
        e.releasedAmount += m.amount;
        totalReleased += m.amount;
        e.token.safeTransfer(msg.sender, m.amount);
        emit MilestoneClaimed(escrowId, milestoneId, m.amount);
    }

    /// @notice Either party freezes remaining escrow for arbitration.
    function raiseDispute(bytes32 escrowId) external {
        Escrow storage e = escrows[escrowId];
        if (e.status == Status.None) revert EscrowNotFound(escrowId);
        if (e.status != Status.Active) revert InvalidStatus(Status.Active, e.status);
        if (msg.sender != e.buyer && msg.sender != e.payee) revert NotParty(escrowId);
        if (block.timestamp > e.deadline) revert DeadlinePassed(e.deadline);

        e.status = Status.Disputed;
        emit DisputeRaised(escrowId);
    }

    /// @notice Arbitrator closes a disputed escrow: `toPayee` of the
    ///         *remaining* escrow goes to payee, rest refunds to buyer.
    function resolveDispute(bytes32 escrowId, uint256 toPayee) external nonReentrant {
        Escrow storage e = escrows[escrowId];
        if (e.status == Status.None) revert EscrowNotFound(escrowId);
        if (e.status != Status.Disputed) revert InvalidStatus(Status.Disputed, e.status);
        if (msg.sender != arbitrator) revert NotArbitrator();

        uint256 remaining = e.totalAmount - e.releasedAmount;
        uint256 payeeShare = toPayee > remaining ? remaining : toPayee;
        uint256 buyerRefund = remaining - payeeShare;

        e.status = Status.Closed;
        totalEscrowed -= remaining;
        totalReleased += payeeShare;

        if (payeeShare > 0) e.token.safeTransfer(e.payee, payeeShare);
        if (buyerRefund > 0) e.token.safeTransfer(e.buyer, buyerRefund);

        emit DisputeResolved(escrowId, payeeShare, buyerRefund);
    }

    /// @notice After the deadline, the buyer can recover unspent escrow.
    function expire(bytes32 escrowId) external nonReentrant {
        Escrow storage e = escrows[escrowId];
        if (e.status == Status.None) revert EscrowNotFound(escrowId);
        if (e.status != Status.Active) revert InvalidStatus(Status.Active, e.status);
        if (msg.sender != e.buyer) revert NotParty(escrowId);
        if (block.timestamp <= e.deadline) revert DeadlineNotPassed(e.deadline);

        uint256 remaining = e.totalAmount - e.releasedAmount;
        e.status = Status.Expired;
        totalEscrowed -= remaining;
        if (remaining > 0) e.token.safeTransfer(e.buyer, remaining);
        emit Expired(escrowId, remaining);
    }

    /// @notice Rotate the arbitrator (owner only).
    function setArbitrator(address arbitrator_) external onlyOwner {
        if (arbitrator_ == address(0)) revert ZeroAddress();
        arbitrator = arbitrator_;
        emit ArbitratorUpdated(arbitrator_);
    }

    // ------------------------------------------------------------- views
    function getMilestones(bytes32 escrowId)
        external
        view
        returns (bytes32[] memory ids, uint256[] memory amounts, bool[] memory approved, bool[] memory claimed)
    {
        Milestone[] storage ms = _milestones[escrowId];
        uint256 n = ms.length;
        ids = new bytes32[](n);
        amounts = new uint256[](n);
        approved = new bool[](n);
        claimed = new bool[](n);
        for (uint256 i = 0; i < n; i++) {
            ids[i] = ms[i].id;
            amounts[i] = ms[i].amount;
            approved[i] = ms[i].approved;
            claimed[i] = ms[i].claimed;
        }
    }

    function getEscrow(bytes32 escrowId)
        external
        view
        returns (
            address buyer,
            address payee,
            address token,
            uint256 totalAmount,
            uint256 releasedAmount,
            uint64 deadline,
            Status status
        )
    {
        Escrow storage e = escrows[escrowId];
        return (e.buyer, e.payee, address(e.token), e.totalAmount, e.releasedAmount, e.deadline, e.status);
    }

    function _findMilestone(bytes32 escrowId, bytes32 milestoneId)
        internal
        view
        returns (Milestone storage)
    {
        Milestone[] storage ms = _milestones[escrowId];
        for (uint256 i = 0; i < ms.length; i++) {
            if (ms[i].id == milestoneId) return ms[i];
        }
        revert MilestoneNotFound(escrowId, milestoneId);
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/**
 * @title TimelockVault
 * @notice Custodial savings vault: users deposit ERC20, funds unlock after a
 *         configurable lock period, and early exit pays a penalty to the
 *         protocol fee recipient.
 *
 * Design notes:
 *  - Each deposit is an independent vault entry with its own unlock time —
 *    users can ladder deposits (like fixed deposits / CDs in traditional
 *    finance) without one early withdrawal resetting all locks.
 *  - Early withdrawal penalty is a percentage in bps, snapshotted per vault
 *    at deposit time so later policy changes never retroactively penalise
 *    existing savers (same principle as PaymentGateway's fee snapshotting).
 *  - The vault is non-custodial in accounting terms: every token held is
 *    fully backed by vault entries; `totalLiabilities()` lets anyone audit
 *    solvency on-chain.
 *  - Penalty funds flow to `penaltyRecipient` (the gateway fee wallet),
 *    creating a revenue stream for early-exit liquidity provision.
 */
contract TimelockVault is ReentrancyGuard, Ownable {
    using SafeERC20 for IERC20;

    uint16 public constant BPS_DENOMINATOR = 10_000;
    uint64 public constant MIN_LOCK = 1 hours;
    uint64 public constant MAX_LOCK = 365 days;

    struct VaultEntry {
        address owner;
        uint256 principal;      // amount deposited
        uint256 penaltyPaid;    // penalty already charged (0 until exit)
        uint64 unlockAt;        // block.timestamp when full withdrawal allowed
        uint16 penaltyBps;      // early-exit penalty snapshotted at deposit
        bool exited;
    }

    IERC20 public immutable token;
    address public penaltyRecipient;
    uint16 public defaultPenaltyBps;   // applied to NEW deposits
    uint64 public defaultLockDuration; // applied to NEW deposits

    VaultEntry[] private _entries;
    mapping(address => uint256[]) private _byOwner;
    uint256 public totalLiabilities;

    error ZeroAmount();
    error ZeroAddress();
    error NotOwner(uint256 vaultId);
    error AlreadyExited(uint256 vaultId);
    error LockNotExpired(uint256 vaultId, uint64 unlockAt);
    error InvalidPenalty(uint16 bps);
    error InvalidLock(uint64 duration);
    error BadParams();

    event Deposited(uint256 indexed vaultId, address indexed owner, uint256 amount, uint64 unlockAt);
    event Withdrawn(uint256 indexed vaultId, address indexed owner, uint256 amount, uint256 penalty);
    event PenaltyConfigUpdated(uint16 penaltyBps, uint64 lockDuration, address recipient);

    constructor(
        address token_,
        address penaltyRecipient_,
        uint16 defaultPenaltyBps_,
        uint64 defaultLockDuration_
    ) Ownable(msg.sender) {
        if (address(token_) == address(0) || penaltyRecipient_ == address(0)) revert ZeroAddress();
        if (defaultPenaltyBps_ > 5_000) revert InvalidPenalty(defaultPenaltyBps_); // ≤50%
        if (defaultLockDuration_ < MIN_LOCK || defaultLockDuration_ > MAX_LOCK) {
            revert InvalidLock(defaultLockDuration_);
        }
        token = IERC20(token_);
        penaltyRecipient = penaltyRecipient_;
        defaultPenaltyBps = defaultPenaltyBps_;
        defaultLockDuration = defaultLockDuration_;
    }

    /// @notice Deposit `amount` of token; funds unlock after `lockDuration`.
    ///         Pass lockDuration = 0 to use the vault default.
    function deposit(uint256 amount, uint64 lockDuration)
        external
        nonReentrant
        returns (uint256 vaultId)
    {
        if (amount == 0) revert ZeroAmount();
        uint64 dur = lockDuration == 0 ? defaultLockDuration : lockDuration;
        if (dur < MIN_LOCK || dur > MAX_LOCK) revert InvalidLock(dur);

        token.safeTransferFrom(msg.sender, address(this), amount);

        vaultId = _entries.length;
        _entries.push(VaultEntry({
            owner: msg.sender,
            principal: amount,
            penaltyPaid: 0,
            unlockAt: uint64(block.timestamp) + dur,
            penaltyBps: defaultPenaltyBps, // snapshot at deposit time
            exited: false
        }));
        _byOwner[msg.sender].push(vaultId);
        totalLiabilities += amount;

        emit Deposited(vaultId, msg.sender, amount, uint64(block.timestamp) + dur);
    }

    /// @notice Withdraw a matured vault in full. If early, pay the snapshotted
    ///         penalty on the principal to the penalty recipient.
    function withdraw(uint256 vaultId) external nonReentrant {
        VaultEntry storage e = _entries[vaultId];
        if (e.owner != msg.sender) revert NotOwner(vaultId);
        if (e.exited) revert AlreadyExited(vaultId);

        uint256 principal = e.principal;
        uint256 penalty = 0;
        if (block.timestamp < e.unlockAt) {
            penalty = (principal * e.penaltyBps) / BPS_DENOMINATOR;
            if (penalty > 0) {
                token.safeTransfer(penaltyRecipient, penalty);
            }
        }
        e.exited = true;
        e.principal = 0;
        totalLiabilities -= principal;

        token.safeTransfer(msg.sender, principal - penalty);
        emit Withdrawn(vaultId, msg.sender, principal - penalty, penalty);
    }

    // ------------------------------------------------------------- admin
    /// @notice Update policy for FUTURE deposits only. Existing entries keep
    ///         their snapshotted penaltyBps and unlockAt — no retroactivity.
    function setPolicy(uint16 newPenaltyBps, uint64 newLockDuration, address newRecipient)
        external
        onlyOwner
    {
        if (newPenaltyBps > 5_000) revert InvalidPenalty(newPenaltyBps);
        if (newLockDuration < MIN_LOCK || newLockDuration > MAX_LOCK) revert InvalidLock(newLockDuration);
        if (newRecipient == address(0)) revert ZeroAddress();
        defaultPenaltyBps = newPenaltyBps;
        defaultLockDuration = newLockDuration;
        penaltyRecipient = newRecipient;
        emit PenaltyConfigUpdated(newPenaltyBps, newLockDuration, newRecipient);
    }

    // ------------------------------------------------------------- views
    function vaultCount() external view returns (uint256) {
        return _entries.length;
    }

    function getEntry(uint256 vaultId)
        external
        view
        returns (
            address owner,
            uint256 principal,
            uint64 unlockAt,
            uint16 penaltyBps,
            bool exited
        )
    {
        VaultEntry storage e = _entries[vaultId];
        return (e.owner, e.principal, e.unlockAt, e.penaltyBps, e.exited);
    }

    function vaultsOf(address account) external view returns (uint256[] memory) {
        return _byOwner[account];
    }

    /// @notice Solvency check: contract balance must cover all liabilities.
    function isSolvent() external view returns (bool) {
        return token.balanceOf(address(this)) >= totalLiabilities;
    }
}

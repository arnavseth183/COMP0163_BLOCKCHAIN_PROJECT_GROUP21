// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/**
 * @title VerifierStake — TRUST-INVOICE
 * @notice Skin-in-the-game for authorised verifiers (addresses the
 *         "centralised verifier trust" limitation in SECURITY.md).
 *
 * Design:
 *  - A verifier must hold VERIFIER_ROLE on InvoiceRegistry AND maintain a
 *    minimum stake (in the settlement stablecoin) to attest receivables.
 *  - If the arbitrator resolves a dispute finding an attestation false,
 *    the arbitrator (or governance) can slash the verifier's stake.
 *    Slashed funds are sent to the protocol treasury (governance admin).
 *  - Unstaking is permissionless but cannot drop the balance below the
 *    configured minimum while the verifier still holds VERIFIER_ROLE —
 *    enforced off-chain by governance flow + on-chain minimum check here.
 *
 * Trust note: the arbitrator is still a trusted party; slashing makes
 * dishonesty *costly* rather than *impossible*. Full trustlessness would
 * require a decentralised dispute oracle, which is out of scope for an
 * EVM-only prototype (documented limitation).
 */
contract VerifierStake is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    IERC20 public immutable stakeToken;      // settlement stablecoin (e.g. TI-USDC)
    uint256 public minimumStake;             // governance-adjustable
    address public treasury;                 // receives slashed funds

    mapping(address => uint256) public stakeOf;
    mapping(address => uint256) public totalSlashed;

    bytes32 public constant SLASHER_ROLE = keccak256("SLASHER_ROLE"); // arbitrator + governance

    event Staked(address indexed verifier, uint256 amount);
    event Unstaked(address indexed verifier, uint256 amount);
    event Slashed(address indexed verifier, uint256 amount, bytes32 reason, address indexed by_);
    event MinimumStakeUpdated(uint256 min);
    event TreasuryUpdated(address treasury);

    error ZeroAmount();
    error BelowMinimum(uint256 have, uint256 min);
    error InsufficientStake(uint256 have, uint256 requested);
    error ZeroAddress();

    constructor(address admin, address token_, uint256 minStake_, address treasury_) {
        if (admin == address(0) || token_ == address(0) || treasury_ == address(0)) {
            revert ZeroAddress();
        }
        stakeToken = IERC20(token_);
        minimumStake = minStake_;
        treasury = treasury_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(SLASHER_ROLE, admin);
    }

    /// @notice Deposit stake. Anyone may stake on behalf of a verifier via `onBehalfOf`.
    function stake(uint256 amount, address onBehalfOf) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (onBehalfOf == address(0)) revert ZeroAddress();
        stakeToken.safeTransferFrom(msg.sender, address(this), amount);
        stakeOf[onBehalfOf] += amount;
        emit Staked(onBehalfOf, amount);
    }

    /// @notice Withdraw stake. Cannot reduce below minimumStake.
    function unstake(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 have = stakeOf[msg.sender];
        if (amount > have) revert InsufficientStake(have, amount);
        if (have - amount < minimumStake) revert BelowMinimum(have - amount, minimumStake);
        stakeOf[msg.sender] -= amount;
        stakeToken.safeTransfer(msg.sender, amount);
        emit Unstaked(msg.sender, amount);
    }

    /**
     * @notice Slash a verifier's stake. Callable by SLASHER_ROLE
     *         (dispute arbitrator or governance executor). Cannot slash
     *         more than the current stake; remainder stays withdrawable.
     */
    function slash(address verifier, uint256 amount, bytes32 reason) external onlyRole(SLASHER_ROLE) nonReentrant {
        uint256 have = stakeOf[verifier];
        uint256 take = amount > have ? have : amount;
        if (take == 0) revert ZeroAmount();
        stakeOf[verifier] -= take;
        totalSlashed[verifier] += take;
        stakeToken.safeTransfer(treasury, take);
        emit Slashed(verifier, take, reason, msg.sender);
    }

    // ------------------------------------------------------------- admin

    function setMinimumStake(uint256 min) external onlyRole(DEFAULT_ADMIN_ROLE) {
        minimumStake = min;
        emit MinimumStakeUpdated(min);
    }

    function setTreasury(address t) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (t == address(0)) revert ZeroAddress();
        treasury = t;
        emit TreasuryUpdated(t);
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {InvoiceRegistry} from "./InvoiceRegistry.sol";

/**
 * @title GovernanceExecutor — TRUST-INVOICE
 * @notice Execution target for the OpenZeppelin Governor + TimelockController
 *         stack. This contract — and ONLY this contract — holds
 *         GOVERNANCE_ROLE on InvoiceRegistry.
 *
 * Why this indirection matters:
 *  - OZ Governor executes arbitrary (target, calldata) pairs after a
 *    successful vote + timelock. Without a chokepoint, a passed proposal
 *    could call ANY contract. Here, governance value/authority is funnelled
 *    through executeAction(), which forwards only to the registry's
 *    enumerated GovAction set — actions that cannot touch funded invoice
 *    terms (Mechanism 4 preserved).
 *  - The only authorised caller is the TimelockController: even if a
 *    proposal somehow queued a call, it must survive the timelock delay.
 *  - Emergency pause/unpause remains available to the SECURITY_COUNCIL
 *    directly (no voting delay) for incident response — logged on-chain.
 */
contract GovernanceExecutor is AccessControl, ReentrancyGuard {
    InvoiceRegistry public immutable registry;
    address public immutable timelock;   // OZ TimelockController

    bytes32 public constant COUNCIL_ROLE = keccak256("SECURITY_COUNCIL_ROLE");

    error NotTimelock();
    error NotCouncil();
    error ZeroAddress();

    event ActionExecuted(uint8 indexed action, bytes params, address indexed viaTimelock);
    event EmergencyPause(uint8 indexed moduleId, bool paused, address indexed council);

    constructor(address admin, address registry_, address timelock_) {
        if (admin == address(0) || registry_ == address(0) || timelock_ == address(0)) {
            revert ZeroAddress();
        }
        registry = InvoiceRegistry(registry_);
        timelock = timelock_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(COUNCIL_ROLE, admin);
    }

    modifier onlyTimelock() {
        if (msg.sender != timelock) revert NotTimelock();
        _;
    }

    /**
     * @notice Execute a governance action. Callable ONLY by the timelock
     *         controller — i.e. only after a passed vote + delay.
     *         Forwards verbatim to registry.applyGovernance, which
     *         validates the enumerated action and its parameters.
     */
    function executeAction(uint8 action, bytes calldata params)
        external
        onlyTimelock
        nonReentrant
    {
        registry.applyGovernance(action, params);
        emit ActionExecuted(action, params, msg.sender);
    }

    // ------------------------------------------------------------ emergency

    /// @notice Security council emergency brake — pauses a module instantly.
    function emergencyPause(uint8 moduleId) external {
        if (!hasRole(COUNCIL_ROLE, msg.sender)) revert NotCouncil();
        registry.emergencyPauseModule(moduleId);
        emit EmergencyPause(moduleId, true, msg.sender);
    }

    function emergencyUnpause(uint8 moduleId) external {
        if (!hasRole(COUNCIL_ROLE, msg.sender)) revert NotCouncil();
        registry.emergencyUnpauseModule(moduleId);
        emit EmergencyPause(moduleId, false, msg.sender);
    }
}

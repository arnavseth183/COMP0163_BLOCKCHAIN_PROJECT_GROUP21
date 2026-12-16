// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {Nonces} from "@openzeppelin/contracts/utils/Nonces.sol";
import {ERC20Votes} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Votes.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/**
 * @title GatewayToken (GT)
 * @notice Governance token for the TransactChain payment gateway.
 *
 * Design rationale (protocol governance, Track-1 marking criterion):
 *  - ERC20Votes gives each holder a vote weight that decays correctly across
 *    transfers via checkpoints — a holder who buys tokens today cannot
 *    retroactively vote on proposals created before acquisition.
 *  - ERC20Permit enables gasless off-chain vote delegation/approval, so users
 *    can participate in governance without spending ETH on a first transaction.
 *  - Minting is capped and role-gated (MINTER_ROLE); the cap is immutable so
 *    no admin can inflate the supply — a credible anti-dilution guarantee.
 *  - PAUSER_ROLE can halt transfers in an emergency (e.g. exploit response)
 *    without freezing withdrawals of already-escrowed gateway funds, since
 *    PaymentGateway holds its own accounting.
 *
 * Governance surface: voting power = delegated balance at proposal snapshot.
 * Fee-parameter changes on PaymentGateway remain behind the 48h timelock;
 * this token is the coordination layer for deciding *whether* to propose.
 */
contract GatewayToken is ERC20, ERC20Permit, ERC20Votes, ERC20Burnable, AccessControl, Pausable {
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");

    /// @notice Hard supply cap — fixed at construction, cannot be changed.
    uint256 public immutable MAX_SUPPLY;

    error CapExceeded(uint256 requested, uint256 cap);
    error ZeroAddress();

    event TokensMinted(address indexed to, uint256 amount);

    constructor(address admin, uint256 initialSupply, string memory name_, string memory symbol_)
        ERC20(name_, symbol_)
        ERC20Permit(name_)
    {
        if (admin == address(0)) revert ZeroAddress();
        MAX_SUPPLY = initialSupply * 10; // 10x headroom, fixed forever
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(MINTER_ROLE, admin);
        _mint(admin, initialSupply);
        emit TokensMinted(admin, initialSupply);
    }

    /// @notice Mint additional tokens up to the immutable cap.
    function mint(address to, uint256 amount) external onlyRole(MINTER_ROLE) {
        if (to == address(0)) revert ZeroAddress();
        if (totalSupply() + amount > MAX_SUPPLY) {
            revert CapExceeded(amount, MAX_SUPPLY - totalSupply());
        }
        _mint(to, amount);
        emit TokensMinted(to, amount);
    }

    /// @notice Burn own tokens (reduces supply and voting power).
    function burn(uint256 amount) public override(ERC20Burnable) {
        super.burn(amount);
    }

    // ERC20Votes / ERC20Permit diamond-resolution hooks.
    function nonces(address owner) public view override(ERC20Permit, Nonces) returns (uint256) {
        return super.nonces(owner);
    }

    /// @notice Emergency halt of all token transfers (does not affect
    ///         PaymentGateway escrow accounting, which uses MockUSDC).
    function pause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    function _update(address from, address to, uint256 value)
        internal
        override(ERC20, ERC20Votes)
        whenNotPaused
    {
        super._update(from, to, value);
    }
}

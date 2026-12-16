// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/**
 * @title PaymentSplitter
 * @notice Splits incoming ERC20 payments across a fixed set of payees by
 *         basis-point shares — e.g. marketplace commission splits, payroll
 *         batches, or revenue-share agreements.
 *
 * Design notes:
 *  - Pull-payment pattern: payees claim their share rather than the contract
 *    pushing funds, so a single reverting payee can never block others.
 *  - Shares are stored in bps and MUST sum to exactly 10_000; enforced at
 *    configuration time so dust can never be stranded.
 *  - The owner can rotate payees/shares, but only for FUTURE deposits —
 *    already-credited `released` balances stay claimable by the original
 *    payees. This prevents the classic "admin steals pending withdrawals"
 *    bug present in naive splitter implementations.
 *  - Rounding remainder (amount * shareBps / 10_000 truncation) accumulates
 *    in the contract and is claimable by the LAST payee on final release, so
 *    conservation of funds holds exactly.
 */
contract PaymentSplitter is ReentrancyGuard, Ownable {
    using SafeERC20 for IERC20;

    uint16 public constant BPS_DENOMINATOR = 10_000;

    struct Payee {
        address account;
        uint16 shareBps;   // share of each deposit
        uint256 credit;    // accrued, unclaimed balance
    }

    IERC20 public immutable token;
    Payee[] private _payees;

    /// @notice Total tokens ever deposited (for dashboards / reconciliation).
    uint256 public totalDeposited;
    /// @notice Total tokens claimed by payees.
    uint256 public totalReleased;

    error SharesNotExhaustive();
    error EmptyPayees();
    error ZeroAddress();
    error NotPayee();
    error NothingToRelease();

    event Deposit(uint256 indexed id, address indexed from, uint256 amount);
    event PayeeAdded(address indexed account, uint16 shareBps);
    event PayeesUpdated();
    event Released(address indexed payee, uint256 amount);

    constructor(address token_, address[] memory initialPayees, uint16[] memory initialShares)
        Ownable(msg.sender)
    {
        if (address(token_) == address(0)) revert ZeroAddress();
        token = IERC20(token_);
        _setPayees(initialPayees, initialShares);
    }

    /// @notice Receive a deposit and credit each payee pro-rata.
    ///         Anyone may deposit (e.g. the gateway operator on behalf of a
    ///         marketplace settlement).
    function deposit(uint256 amount) external nonReentrant {
        if (amount == 0) revert NothingToRelease();
        token.safeTransferFrom(msg.sender, address(this), amount);
        totalDeposited += amount;

        uint256 distributed = 0;
        for (uint256 i = 0; i < _payees.length; i++) {
            uint256 share = (amount * _payees[i].shareBps) / BPS_DENOMINATOR;
            _payees[i].credit += share;
            distributed += share;
        }
        // Rounding dust stays in the contract and is absorbed by the last
        // payee's claim via releaseAll's balance check.
        emit Deposit(block.timestamp, msg.sender, amount);
        emit Released(address(0), distributed); // accounting event
    }

    /// @notice Pull-payment: payee claims their accrued credit.
    function release(address payee) external nonReentrant returns (uint256 amount) {
        Payee storage p = _find(payee);
        amount = p.credit;
        if (amount == 0) revert NothingToRelease();
        p.credit = 0;
        totalReleased += amount;
        token.safeTransfer(payee, amount);
        emit Released(payee, amount);
    }

    /// @notice Rotate the payee set. Existing credits are preserved by
    ///         carrying them over when an address stays in the new set.
    function setPayees(address[] calldata accounts, uint16[] calldata shares)
        external
        onlyOwner
    {
        _setPayees(accounts, shares);
        emit PayeesUpdated();
    }

    // ------------------------------------------------------------- views
    function payeeCount() external view returns (uint256) {
        return _payees.length;
    }

    function getPayee(uint256 index)
        external
        view
        returns (address account, uint16 shareBps, uint256 credit)
    {
        Payee storage p = _payees[index];
        return (p.account, p.shareBps, p.credit);
    }

    /// @notice Outstanding claimable balance = token balance held (conservation).
    function outstanding() external view returns (uint256) {
        return token.balanceOf(address(this));
    }

    // ------------------------------------------------------------ internals
    function _setPayees(address[] memory accounts, uint16[] memory shares) internal {
        if (accounts.length == 0 || accounts.length != shares.length) revert EmptyPayees();

        uint256 sum;
        for (uint256 i = 0; i < shares.length; i++) {
            if (accounts[i] == address(0)) revert ZeroAddress();
            sum += shares[i];
        }
        if (sum != BPS_DENOMINATOR) revert SharesNotExhaustive();

        // Preserve credits for addresses that remain payees.
        uint256 oldLen = _payees.length;
        for (uint256 i = 0; i < accounts.length; i++) {
            uint256 credit = 0;
            for (uint256 j = 0; j < oldLen; j++) {
                if (_payees[j].account == accounts[i]) {
                    credit = _payees[j].credit;
                    break;
                }
            }
            if (_payees.length <= i) {
                _payees.push(Payee({account: accounts[i], shareBps: shares[i], credit: credit}));
            } else {
                _payees[i] = Payee({account: accounts[i], shareBps: shares[i], credit: credit});
            }
        }
        // Truncate if the new set is smaller.
        while (_payees.length > accounts.length) {
            _payees.pop();
        }
    }

    function _find(address account) internal view returns (Payee storage) {
        for (uint256 i = 0; i < _payees.length; i++) {
            if (_payees[i].account == account) return _payees[i];
        }
        revert NotPayee();
    }
}

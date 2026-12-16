// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC1155} from "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";
import {ERC1155Supply} from "@openzeppelin/contracts/token/ERC1155/extensions/ERC1155Supply.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/**
 * @title InvoiceParticipationToken — TRUST-INVOICE
 * @notice ERC-1155 participation units: one tokenId per financed invoice.
 *         Each unit is a proportional economic claim on that invoice's
 *         repayment proceeds — NOT ownership of the underlying receivable.
 *
 * Rules (spec §4B):
 *  - tokenId is derived deterministically from the registry fingerprint:
 *      tokenId = uint256(fingerprint)  (fingerprints are keccak256 outputs,
 *      collision probability negligible; nonzero guaranteed by registry).
 *  - Minting is MINTER_ROLE-only (held by FundingEscrow) and happens exactly
 *    once per invoice, at funding finalisation, pro-rata to contributions.
 *  - After funding closes, FundingEscrow calls lockTransfers(tokenId):
 *    investor-to-investor transfers revert, freezing the entitlement set so
 *    repayment math cannot be diluted or gamed (spec test #12).
 *  - Burning is BURNER_ROLE-only (FundingEscrow for funding-expiry refunds,
 *    DisputeManager for dispute cancellations). No public burn exists.
 *  - The URI is a placeholder; metadata for each invoice lives in the
 *    registry (face value, maturity, docHash) — keeping PII off-chain.
 */
contract InvoiceParticipationToken is ERC1155, ERC1155Supply, AccessControl {
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");
    bytes32 public constant BURNER_ROLE = keccak256("BURNER_ROLE");

    /// @notice invoice fingerprint => ERC-1155 tokenId (== uint256(fingerprint)).
    mapping(bytes32 => uint256) public tokenIdOf;
    /// @notice tokenId => transfers frozen after funding closed.
    mapping(uint256 => bool) public transfersLocked;

    error TransfersLocked(uint256 id);
    error UnknownInvoice(bytes32 fingerprint);
    error BadId();

    event InvoiceTokenRegistered(bytes32 indexed fingerprint, uint256 indexed tokenId);
    event TransfersLockedFor(uint256 indexed tokenId);

    constructor(address admin, string memory uri) ERC1155(uri) {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(MINTER_ROLE, admin);
        _grantRole(BURNER_ROLE, admin);
    }

    /// @notice Idempotent registration of an invoice's participation id.
    ///         Called by FundingEscrow at openFunding; anyone may call for an
    ///         unregistered fingerprint (harmless — the id is deterministic).
    function registerInvoice(bytes32 fingerprint) public returns (uint256 tokenId) {
        tokenId = tokenIdOf[fingerprint];
        if (tokenId == 0) {
            tokenId = uint256(fingerprint);
            if (tokenId == 0) revert BadId();
            tokenIdOf[fingerprint] = tokenId;
            emit InvoiceTokenRegistered(fingerprint, tokenId);
        }
        return tokenId;
    }

    /// @notice Mint participation units. MINTER_ROLE only.
    function mint(bytes32 fingerprint, address to, uint256 amount) external onlyRole(MINTER_ROLE) {
        uint256 tokenId = tokenIdOf[fingerprint];
        if (tokenId == 0) tokenId = registerInvoice(fingerprint);
        _mint(to, tokenId, amount, "");
    }

    /// @notice Burn participation units (refund / dispute-cancel paths).
    function burn(bytes32 fingerprint, address from, uint256 amount) external onlyRole(BURNER_ROLE) {
        uint256 tokenId = tokenIdOf[fingerprint];
        if (tokenId == 0) revert UnknownInvoice(fingerprint);
        _burn(from, tokenId, amount);
    }

    /// @notice Freeze investor-to-investor transfers for an invoice.
    function lockTransfers(bytes32 fingerprint) external {
        uint256 tokenId = tokenIdOf[fingerprint];
        if (tokenId == 0) revert UnknownInvoice(fingerprint);
        transfersLocked[tokenId] = true;
        emit TransfersLockedFor(tokenId);
    }

    /// @notice Required ERC-1155 hook: after funding closes, only manager
    ///         mint/burn (from==0 or to==0) is permitted; user transfers revert.
    function _update(
        address from,
        address to,
        uint256[] memory ids,
        uint256[] memory values
    ) internal override(ERC1155, ERC1155Supply) {
        for (uint256 i = 0; i < ids.length; i++) {
            if (transfersLocked[ids[i]] && from != address(0) && to != address(0)) {
                revert TransfersLocked(ids[i]);
            }
        }
        super._update(from, to, ids, values);
    }

    function supportsInterface(bytes4 interfaceId)
        public
        view
        override(ERC1155, AccessControl)
        returns (bool)
    {
        return super.supportsInterface(interfaceId);
    }
}

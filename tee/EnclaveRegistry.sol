// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title EnclaveRegistry
/// @notice A public, append-only record of which enclave code versions the
///         advisor approved, and of every time the app verified one.
///
/// The TEE proves WHAT code runs (its compose hash, signed by the chip).
/// This contract proves the advisor APPROVED that code, and when: nobody,
/// the advisor included, can quietly swap the code or rewrite the history.
/// No client data is ever written here, only hashes.
contract EnclaveRegistry {
    address public immutable owner;

    /// compose hash (sha256 of the enclave's app config) => approved
    mapping(bytes32 => bool) public approved;

    event Approved(bytes32 indexed composeHash, string note);
    event Revoked(bytes32 indexed composeHash);
    /// One receipt per verification: which code passed, a hash of the
    /// hardware evidence, and whether it was a simulated (rehearsal) enclave.
    event Verified(bytes32 indexed composeHash, bytes32 evidenceHash, bool simulated);

    error NotOwner();
    error NotApproved();

    constructor() {
        owner = msg.sender;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    function approve(bytes32 composeHash, string calldata note) external onlyOwner {
        approved[composeHash] = true;
        emit Approved(composeHash, note);
    }

    function revoke(bytes32 composeHash) external onlyOwner {
        approved[composeHash] = false;
        emit Revoked(composeHash);
    }

    function recordCheck(bytes32 composeHash, bytes32 evidenceHash, bool simulated) external onlyOwner {
        if (!approved[composeHash]) revert NotApproved();
        emit Verified(composeHash, evidenceHash, simulated);
    }
}

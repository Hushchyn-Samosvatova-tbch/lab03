// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface IVaultWithdraw {
    function withdraw() external;
}

/// @title ReentrancyAttacker
/// @notice Тестовий контракт: під час отримання ETH намагається повторно викликати withdraw().
/// @dev Використовується лише в тестах для перевірки захисту від повторного входу (T3).
contract ReentrancyAttacker {
    IVaultWithdraw public immutable vault;
    uint256 public attempts;
    bool public reentrySucceeded;
    bool public reentryBlocked;

    /// @param vault_ Адреса EscrowVault.
    constructor(address vault_) {
        vault = IVaultWithdraw(vault_);
    }

    /// @notice Починає виведення коштів із сховища.
    function attack() external {
        vault.withdraw();
    }

    receive() external payable {
        attempts += 1;
        if (attempts == 1) {
            try vault.withdraw() {
                reentrySucceeded = true;
            } catch {
                reentryBlocked = true;
            }
        }
    }
}

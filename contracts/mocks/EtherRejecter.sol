// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface IVaultWithdraw2 {
    function withdraw() external;
}

/// @title EtherRejecter
/// @notice Тестовий контракт без receive(): будь-який переказ ETH на нього завершується відкатом.
/// @dev Використовується для перевірки помилки TransferFailed і того, що збій одного одержувача
///      не блокує розрахунок (pull-платежі).
contract EtherRejecter {
    /// @notice Намагається вивести кошти зі сховища (переказ на цей контракт відкотиться).
    /// @param vault Адреса EscrowVault.
    function pull(address vault) external {
        IVaultWithdraw2(vault).withdraw();
    }
}

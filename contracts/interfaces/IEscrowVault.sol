// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title IEscrowVault
/// @notice Мінімальний інтерфейс сховища коштів, який використовує OrderManager.
interface IEscrowVault {
    /// @notice Блокує депозит перевізника (ETH передається разом з викликом).
    /// @param orderId Ідентифікатор замовлення.
    /// @param carrier Адреса перевізника, якому належить депозит.
    function lockDeposit(uint256 orderId, address carrier) external payable;

    /// @notice Блокує оплату замовника (ETH передається разом з викликом).
    /// @param orderId Ідентифікатор замовлення.
    /// @param customer Адреса замовника.
    function lockPayment(uint256 orderId, address customer) external payable;

    /// @notice Розрахунок без штрафу: перевізнику кредитується price + deposit.
    /// @param orderId Ідентифікатор замовлення.
    function settleOnTime(uint256 orderId) external;

    /// @notice Розрахунок зі штрафом: замовнику penalty, перевізнику решта.
    /// @param orderId Ідентифікатор замовлення.
    /// @param penalty Сума штрафу (не більша за депозит).
    function settleLate(uint256 orderId, uint256 penalty) external;

    /// @notice Повертає лише депозит перевізника (скасування до оплати).
    /// @param orderId Ідентифікатор замовлення.
    function refundDeposit(uint256 orderId) external;

    /// @notice Повертає замовнику ціну, а перевізнику депозит.
    /// @param orderId Ідентифікатор замовлення.
    function refundAll(uint256 orderId) external;
}

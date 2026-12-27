// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title ITrustRegistry
/// @notice Мінімальний інтерфейс реєстру довіри, який використовує OrderManager.
interface ITrustRegistry {
    /// @notice Чи зареєстрований перевізник.
    /// @param carrier Адреса перевізника.
    /// @return true, якщо зареєстрований.
    function isRegistered(address carrier) external view returns (bool);

    /// @notice Множник депозиту (у bps) залежно від репутації перевізника.
    /// @param carrier Адреса перевізника.
    /// @return 9000, 10000 або 12000.
    function depositMultiplierBps(address carrier) external view returns (uint16);

    /// @notice Записує незмінний прогноз моделі.
    /// @param predictionId Ідентифікатор прогнозу.
    /// @param orderId Ідентифікатор замовлення.
    /// @param riskBps Ризик затримки в bps.
    /// @param expectedDelayHours Очікувана затримка в годинах.
    /// @param modelHash Хеш версії моделі.
    /// @param featuresHash Хеш вектора ознак.
    function recordPrediction(
        bytes32 predictionId,
        uint256 orderId,
        uint16 riskBps,
        uint32 expectedDelayHours,
        bytes32 modelHash,
        bytes32 featuresHash
    ) external;

    /// @notice Записує фактичний результат, оновлює метрики моделі та репутацію.
    /// @param predictionId Ідентифікатор прогнозу, який закривається.
    /// @param carrier Адреса перевізника.
    /// @param actualDelayHours Фактична затримка в годинах.
    /// @param late Чи була доставка із запізненням.
    /// @param forceMajeure Чи визнано форс-мажор.
    function recordOutcome(
        bytes32 predictionId,
        address carrier,
        uint32 actualDelayHours,
        bool late,
        bool forceMajeure
    ) external;
}

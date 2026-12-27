// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ITrustRegistry} from "./interfaces/ITrustRegistry.sol";

/// @title TrustRegistry
/// @notice Реєстр перевізників із репутацією, незмінний журнал прогнозів моделі та агрегати
///         точності по кожній версії моделі (Brier і абсолютна похибка в годинах).
/// @dev Змінюється лише OrderManager (onlyManager), тому репутацію й метрики неможливо
///      підробити напряму. Реєструвати перевізників може лише власник (multisig).
contract TrustRegistry is ITrustRegistry, Ownable2Step {
    using SafeCast for uint256;

    // @notice Статистика перевізника. Порядок полів підібрано під пакування (1 слот + хеш).
    struct CarrierStats {
        bool registered;
        uint16 score;
        uint32 completed;
        uint32 onTime;
        uint32 late;
        uint64 totalDelayHours;
        bytes32 profileHash;
    }

    // @notice Запис прогнозу й (після розрахунку) фактичного результату.
    struct PredictionRecord {
        uint64 orderId;
        uint64 createdAt;
        uint32 expectedDelayHours;
        uint32 actualDelayHours;
        uint16 riskBps;
        bool settled;
        bool late;
        bytes32 modelHash;
        bytes32 featuresHash;
    }

    // @notice Агрегати точності версії моделі.
    // @dev Середній Brier = sumBrier / (n * 1e8), де 1e8 = (10000 bps)^2.
    struct ModelStats {
        uint64 n;
        uint64 sumBrier;
        uint64 sumAbsErrHours;
    }

    uint16 public constant INITIAL_SCORE = 500;
    uint16 public constant MAX_SCORE = 1000;
    uint16 private constant ON_TIME_BONUS = 10;
    uint16 private constant LATE_BASE_PENALTY = 20;
    uint16 private constant LATE_MAX_PENALTY = 100;
    uint16 private constant LOW_SCORE = 300;
    uint16 private constant HIGH_SCORE = 800;
    uint16 private constant MULT_LOW = 12_000;
    uint16 private constant MULT_MID = 10_000;
    uint16 private constant MULT_HIGH = 9_000;
    uint256 private constant BPS = 10_000;

    /// @notice Адреса OrderManager.
    /// @notice Зареєстрована версія моделі: SHA-256 файлу артефакту та хеш картки моделі.
    struct ModelInfo {
        uint64 registeredAt;
        bytes32 cardHash;
    }

    address public immutable manager;

    mapping(address carrier => CarrierStats) private _carriers;
    mapping(bytes32 predictionId => PredictionRecord) private _predictions;
    mapping(bytes32 modelHash => ModelStats) private _modelStats;
    mapping(bytes32 modelHash => ModelInfo) private _models;

    /// @notice Перевізника зареєстровано.
    /// @param carrier Адреса перевізника.
    /// @param profileHash Хеш профілю (персональні дані поза ланцюгом).
    event CarrierRegistered(address indexed carrier, bytes32 profileHash);

    /// @notice Прогноз записано.
    /// @param predictionId Ідентифікатор прогнозу.
    /// @param orderId Ідентифікатор замовлення.
    /// @param riskBps Ризик затримки в bps.
    /// @param expectedDelayHours Очікувана затримка в годинах.
    /// @param modelHash Хеш версії моделі.
    event PredictionRecorded(
        bytes32 indexed predictionId,
        uint256 indexed orderId,
        uint16 riskBps,
        uint32 expectedDelayHours,
        bytes32 modelHash
    );

    /// @notice Фактичний результат записано, прогноз закрито.
    /// @param orderId Ідентифікатор замовлення.
    /// @param predictionId Ідентифікатор прогнозу.
    /// @param actualDelayHours Фактична затримка в годинах.
    /// @param late Чи була доставка із запізненням.
    event OutcomeRecorded(
        uint256 indexed orderId,
        bytes32 indexed predictionId,
        uint32 actualDelayHours,
        bool late
    );

    /// @notice Репутацію перевізника змінено.
    /// @param carrier Адреса перевізника.
    /// @param newScore Нова оцінка (0..1000).
    event ReputationUpdated(address indexed carrier, uint16 newScore);

    /// @notice Викликач не є OrderManager.
    /// @notice Зареєстровано нову версію моделі.
    event ModelRegistered(bytes32 indexed modelHash, bytes32 cardHash);

    error ModelAlreadyRegistered();
    error NotManager();
    /// @notice Передано нульову адресу або нульовий хеш.
    error ZeroAddress();
    /// @notice Перевізник уже зареєстрований.
    error AlreadyRegistered();
    /// @notice Прогноз із таким ідентифікатором уже існує.
    error PredictionExists();
    /// @notice Прогнозу з таким ідентифікатором немає.
    error PredictionNotFound();
    /// @notice Результат для цього прогнозу вже записано.
    error AlreadySettled();

    modifier onlyManager() {
        if (msg.sender != manager) revert NotManager();
        _;
    }

    /// @param initialOwner Власник реєстру (multisig у бойовому розгортанні).
    /// @param manager_ Адреса OrderManager, обчислена заздалегідь.
    constructor(address initialOwner, address manager_) Ownable(initialOwner) {
        if (manager_ == address(0)) revert ZeroAddress();
        manager = manager_;
    }

    /// @notice Реєструє перевізника з початковою оцінкою 500.
    /// @param carrier Адреса перевізника.
    /// @param profileHash Хеш профілю перевізника (ПІБ і документи лишаються поза ланцюгом).
    function registerCarrier(address carrier, bytes32 profileHash) external onlyOwner {
        if (carrier == address(0) || profileHash == bytes32(0)) revert ZeroAddress();
        CarrierStats storage c = _carriers[carrier];
        if (c.registered) revert AlreadyRegistered();
        c.registered = true;
        c.score = INITIAL_SCORE;
        c.profileHash = profileHash;
        emit CarrierRegistered(carrier, profileHash);
    }

    /// @notice Реєструє версію моделі. Оракул-сервіс підписує прогнози лише зареєстрованих версій.
    /// @param modelHash SHA-256 файлу model.joblib.
    /// @param cardHash SHA-256 файлу model_card.json.
    function registerModel(bytes32 modelHash, bytes32 cardHash) external onlyOwner {
        if (modelHash == bytes32(0)) revert ZeroAddress();
        if (_models[modelHash].registeredAt != 0) revert ModelAlreadyRegistered();
        _models[modelHash] = ModelInfo(uint64(block.timestamp), cardHash);
        emit ModelRegistered(modelHash, cardHash);
    }

    /// @notice Дані про версію моделі (registeredAt = 0, якщо не зареєстрована).
    function getModelInfo(bytes32 modelHash) external view returns (ModelInfo memory) {
        return _models[modelHash];
    }

    /// @inheritdoc ITrustRegistry
    function recordPrediction(
        bytes32 predictionId,
        uint256 orderId,
        uint16 riskBps,
        uint32 expectedDelayHours,
        bytes32 modelHash,
        bytes32 featuresHash
    ) external onlyManager {
        PredictionRecord storage r = _predictions[predictionId];
        if (r.createdAt != 0) revert PredictionExists();
        r.orderId = orderId.toUint64();
        r.createdAt = uint64(block.timestamp);
        r.expectedDelayHours = expectedDelayHours;
        r.riskBps = riskBps;
        r.modelHash = modelHash;
        r.featuresHash = featuresHash;
        emit PredictionRecorded(predictionId, orderId, riskBps, expectedDelayHours, modelHash);
    }

    // Форс-мажор закриває прогноз, але не впливає ні на репутацію, ні на статистику моделі.
    /// @inheritdoc ITrustRegistry
    function recordOutcome(
        bytes32 predictionId,
        address carrier,
        uint32 actualDelayHours,
        bool late,
        bool forceMajeure
    ) external onlyManager {
        PredictionRecord storage r = _predictions[predictionId];
        if (r.createdAt == 0) revert PredictionNotFound();
        if (r.settled) revert AlreadySettled();
        r.settled = true;
        r.actualDelayHours = actualDelayHours;
        r.late = late;
        emit OutcomeRecorded(r.orderId, predictionId, actualDelayHours, late);
        if (forceMajeure) return;
        _updateModelStats(r, actualDelayHours, late);
        _updateReputation(carrier, actualDelayHours, late);
    }

    /// @inheritdoc ITrustRegistry
    function isRegistered(address carrier) external view returns (bool) {
        return _carriers[carrier].registered;
    }

    /// @notice Репутаційна оцінка перевізника (0..1000).
    /// @param carrier Адреса перевізника.
    /// @return Оцінка; для незареєстрованої адреси 0.
    function scoreOf(address carrier) public view returns (uint16) {
        return _carriers[carrier].score;
    }

    /// @inheritdoc ITrustRegistry
    function depositMultiplierBps(address carrier) external view returns (uint16) {
        uint16 s = scoreOf(carrier);
        if (s < LOW_SCORE) return MULT_LOW;
        if (s >= HIGH_SCORE) return MULT_HIGH;
        return MULT_MID;
    }

    /// @notice Запис прогнозу за ідентифікатором.
    /// @param predictionId Ідентифікатор прогнозу.
    /// @return Структура PredictionRecord.
    function getPrediction(bytes32 predictionId) external view returns (PredictionRecord memory) {
        return _predictions[predictionId];
    }

    /// @notice Агрегати точності версії моделі.
    /// @param modelHash Хеш версії моделі.
    /// @return Структура ModelStats.
    function getModelStats(bytes32 modelHash) external view returns (ModelStats memory) {
        return _modelStats[modelHash];
    }

    /// @notice Статистика перевізника.
    /// @param carrier Адреса перевізника.
    /// @return Структура CarrierStats.
    function getCarrierStats(address carrier) external view returns (CarrierStats memory) {
        return _carriers[carrier];
    }

    function _updateModelStats(PredictionRecord storage r, uint32 actualDelayHours, bool late) private {
        uint256 risk = r.riskBps;
        uint256 y = late ? BPS : 0;
        uint256 diff = risk > y ? risk - y : y - risk;
        uint256 expected = r.expectedDelayHours;
        uint256 actual = actualDelayHours;
        ModelStats storage m = _modelStats[r.modelHash];
        m.n += 1;
        m.sumBrier += (diff * diff).toUint64();
        m.sumAbsErrHours += (actual > expected ? actual - expected : expected - actual).toUint64();
    }

    function _updateReputation(address carrier, uint32 actualDelayHours, bool late) private {
        CarrierStats storage c = _carriers[carrier];
        c.completed += 1;
        if (late) {
            c.late += 1;
            c.totalDelayHours += actualDelayHours;
            uint256 penalty = uint256(LATE_BASE_PENALTY) + actualDelayHours;
            if (penalty > LATE_MAX_PENALTY) penalty = LATE_MAX_PENALTY;
            c.score = c.score > penalty ? uint16(c.score - penalty) : 0;
        } else {
            c.onTime += 1;
            uint256 s = uint256(c.score) + ON_TIME_BONUS;
            c.score = s > MAX_SCORE ? MAX_SCORE : uint16(s);
        }
        emit ReputationUpdated(carrier, c.score);
    }
}

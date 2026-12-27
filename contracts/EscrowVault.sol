// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {IEscrowVault} from "./interfaces/IEscrowVault.sol";

/// @title EscrowVault
/// @notice Тримає ETH замовника (оплата) і перевізника (депозит) та розподіляє їх за командами
///         OrderManager. Виплати виконуються за схемою pull: розрахунок лише нараховує кредити,
///         а гроші виводяться окремим викликом withdraw().
/// @dev Усі змінювальні функції, крім withdraw, доступні лише адресі manager (незмінна після
///      розгортання). У сховищі немає receive/fallback, тому випадково надіслати ETH напряму неможливо.
contract EscrowVault is IEscrowVault, ReentrancyGuard {
    using SafeCast for uint256;

    // @notice Заблоковані кошти одного замовлення.
    // @dev Порядок полів підібрано під пакування у слоти сховища.
    struct Lock {
        address customer;
        bool closed;
        address carrier;
        uint128 price;
        uint128 deposit;
    }

    /// @notice Адреса OrderManager, єдиного контракту, що керує коштами.
    address public immutable manager;

    mapping(uint256 orderId => Lock) private _locks;
    mapping(address account => uint256 amount) private _pending;

    /// @notice Кошти замовлення заблоковано в частині депозиту.
    /// @param orderId Ідентифікатор замовлення.
    /// @param carrier Адреса перевізника.
    /// @param amount Сума депозиту у wei.
    event DepositLocked(uint256 indexed orderId, address indexed carrier, uint256 amount);

    /// @notice Кошти замовлення заблоковано в частині оплати.
    /// @param orderId Ідентифікатор замовлення.
    /// @param customer Адреса замовника.
    /// @param amount Сума оплати у wei.
    event PaymentLocked(uint256 indexed orderId, address indexed customer, uint256 amount);

    /// @notice Адресі нараховано кредит, доступний для виведення.
    /// @param orderId Ідентифікатор замовлення.
    /// @param to Отримувач кредиту.
    /// @param amount Сума у wei.
    event Credited(uint256 indexed orderId, address indexed to, uint256 amount);

    /// @notice Кошти виведено.
    /// @param to Отримувач.
    /// @param amount Сума у wei.
    event Withdrawn(address indexed to, uint256 amount);

    /// @notice Викликач не є OrderManager.
    error NotManager();
    /// @notice Передано нульову адресу.
    error ZeroAddress();
    /// @notice Передано нульову суму.
    error ZeroAmount();
    /// @notice Для цього замовлення відповідну частину вже заблоковано.
    error AlreadyLocked();
    /// @notice Для цього замовлення немає потрібного блокування.
    error NotLocked();
    /// @notice Блокування вже закрите (розраховане або повернене).
    error LockClosed();
    /// @notice Оплату замовника вже внесено, тож повернення лише депозиту неприпустиме.
    error AlreadyFunded();
    /// @notice Штраф перевищує депозит.
    error PenaltyExceedsDeposit();
    /// @notice У викликача немає коштів до виведення.
    error NothingToWithdraw();
    /// @notice Переказ ETH завершився невдачею.
    error TransferFailed();

    modifier onlyManager() {
        if (msg.sender != manager) revert NotManager();
        _;
    }

    /// @param manager_ Адреса OrderManager, обчислена заздалегідь (див. scripts/lib/deploy.ts).
    constructor(address manager_) {
        if (manager_ == address(0)) revert ZeroAddress();
        manager = manager_;
    }

    /// @inheritdoc IEscrowVault
    function lockDeposit(uint256 orderId, address carrier) external payable onlyManager {
        if (carrier == address(0)) revert ZeroAddress();
        if (msg.value == 0) revert ZeroAmount();
        Lock storage l = _locks[orderId];
        if (l.carrier != address(0)) revert AlreadyLocked();
        l.carrier = carrier;
        l.deposit = msg.value.toUint128();
        emit DepositLocked(orderId, carrier, msg.value);
    }

    /// @inheritdoc IEscrowVault
    function lockPayment(uint256 orderId, address customer) external payable onlyManager {
        if (customer == address(0)) revert ZeroAddress();
        if (msg.value == 0) revert ZeroAmount();
        Lock storage l = _locks[orderId];
        if (l.customer != address(0)) revert AlreadyLocked();
        l.customer = customer;
        l.price = msg.value.toUint128();
        emit PaymentLocked(orderId, customer, msg.value);
    }

    /// @inheritdoc IEscrowVault
    function settleOnTime(uint256 orderId) external onlyManager {
        Lock storage l = _fundedOpenLock(orderId);
        l.closed = true;
        _credit(orderId, l.carrier, uint256(l.price) + l.deposit);
    }

    /// @inheritdoc IEscrowVault
    function settleLate(uint256 orderId, uint256 penalty) external onlyManager {
        Lock storage l = _fundedOpenLock(orderId);
        if (penalty > l.deposit) revert PenaltyExceedsDeposit();
        l.closed = true;
        if (penalty > 0) _credit(orderId, l.customer, penalty);
        _credit(orderId, l.carrier, uint256(l.price) + l.deposit - penalty);
    }

    /// @inheritdoc IEscrowVault
    function refundDeposit(uint256 orderId) external onlyManager {
        Lock storage l = _openLock(orderId);
        if (l.customer != address(0)) revert AlreadyFunded();
        l.closed = true;
        _credit(orderId, l.carrier, l.deposit);
    }

    /// @inheritdoc IEscrowVault
    function refundAll(uint256 orderId) external onlyManager {
        Lock storage l = _fundedOpenLock(orderId);
        l.closed = true;
        _credit(orderId, l.customer, l.price);
        _credit(orderId, l.carrier, l.deposit);
    }

    /// @notice Виводить усі нараховані кредити викликача.
    /// @dev Checks-effects-interactions: баланс обнуляється до переказу; додатково діє nonReentrant.
    function withdraw() external nonReentrant {
        uint256 amount = _pending[msg.sender];
        if (amount == 0) revert NothingToWithdraw();
        _pending[msg.sender] = 0;
        emit Withdrawn(msg.sender, amount);
        (bool ok, ) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    /// @notice Сума, яку акаунт може вивести.
    /// @param account Адреса акаунта.
    /// @return Сума у wei.
    function pendingOf(address account) external view returns (uint256) {
        return _pending[account];
    }

    /// @notice Стан блокування замовлення (для тестів, аудиту й інваріантів).
    /// @param orderId Ідентифікатор замовлення.
    /// @return Структура Lock.
    function getLock(uint256 orderId) external view returns (Lock memory) {
        return _locks[orderId];
    }

    function _credit(uint256 orderId, address to, uint256 amount) private {
        _pending[to] += amount;
        emit Credited(orderId, to, amount);
    }

    /// @dev Блокування існує (депозит внесено) і ще не закрите.
    function _openLock(uint256 orderId) private view returns (Lock storage l) {
        l = _locks[orderId];
        if (l.carrier == address(0)) revert NotLocked();
        if (l.closed) revert LockClosed();
    }

    /// @dev Те саме, але вимагає також внесеної оплати.
    function _fundedOpenLock(uint256 orderId) private view returns (Lock storage l) {
        l = _openLock(orderId);
        if (l.customer == address(0)) revert NotLocked();
    }
}

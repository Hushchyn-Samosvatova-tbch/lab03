// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {IEscrowVault} from "./interfaces/IEscrowVault.sol";
import {ITrustRegistry} from "./interfaces/ITrustRegistry.sol";

/// @title OrderManager
/// @notice Єдина точка входу для сторін угоди. Веде замовлення як скінченний автомат
///         (Open -> Accepted -> Funded -> InTransit -> Delivered -> Settled, а також Disputed і
///         Cancelled), перевіряє підписаний оракулом прогноз (EIP-712), обчислює ціну, депозит і
///         штраф за формулами розд. 4.5 ЛР 1 та передає гроші й репутацію у EscrowVault і TrustRegistry.
/// @dev Оракул лише підписує структуру Prediction; транзакцій він не надсилає, тому вже створені
///      замовлення завершуються без нього (НФВ-6). Усі параметри й арбітр фіксуються в замовленні
///      під час створення (версія параметрів), тож пізніші зміни їх не зачіпають (загроза T5).
contract OrderManager is Ownable2Step, Pausable, EIP712 {
    using SafeCast for uint256;

    // ------------------------------------------------------------------ типи

    // @notice Стани замовлення.
    enum OrderState {
        Open,
        Accepted,
        Funded,
        InTransit,
        Delivered,
        Settled,
        Disputed,
        Cancelled
    }

    // @notice Параметри замовлення, які подає замовник (і які підписує оракул через inputHash).
    struct OrderInput {
        address carrier;
        address receiver;
        uint128 basePrice;
        uint64 deadline;
        bytes32 detailsHash;
    }

    // @notice Результат моделі, підписаний оракулом. Адреса замовника та inputHash
    //         додаються контрактом при перевірці підпису.
    struct Prediction {
        uint16 riskBps;
        uint32 expectedDelayHours;
        bytes32 modelHash;
        bytes32 featuresHash;
        uint64 validUntil;
        uint256 nonce;
    }

    // @notice Параметри ціни, депозиту, штрафу й таймаутів (один слот сховища, 240 біт).
    struct PricingParams {
        uint16 premiumMaxBps;
        uint16 depositMinBps;
        uint16 depositMaxBps;
        uint16 graceHours;
        uint16 penaltyBpsPerHour;
        uint16 penaltyCapBps;
        uint32 fundingWindow;
        uint32 confirmWindow;
        uint16 toleranceHours;
        uint32 disputeTimeout;
        uint32 predictionTtl;
    }

    // @notice Замовлення. Поля, які задаються під час створення, упаковано у 4 слоти
    //         (+ 2 слоти хешів); часові мітки, що з'являються пізніше, лежать у двох
    //         останніх слотах і не коштують газу в createOrder. price і deposit - uint96
    //         (до ~7,9e10 ETH), щоб вони вмістилися поруч з адресою.
    struct Order {
        address customer;
        uint64 deadline;
        uint32 paramsVersion;
        address carrier;
        uint64 acceptedAt;
        uint16 riskBps;
        OrderState state;
        address receiver;
        uint96 price;
        address arbiter;
        uint96 deposit;
        bytes32 predictionId;
        bytes32 detailsHash;
        uint64 pickupAt;
        uint64 reportedAt;
        uint64 deliveredAt;
        uint64 confirmedAt;
        uint64 disputedAt;
    }

    // ------------------------------------------------------------ константи

    /// @notice Хеш типу EIP-712 для підписаного прогнозу.
    bytes32 public constant PREDICTION_TYPEHASH = keccak256(
        "Prediction(address customer,bytes32 inputHash,uint16 riskBps,uint32 expectedDelayHours,bytes32 modelHash,bytes32 featuresHash,uint64 validUntil,uint256 nonce)"
    );

    uint256 private constant BPS = 10_000;

    // Межі параметрів, які може встановити власник (захист від зловживань, НФВ-9).
    uint256 private constant MAX_PREMIUM_BPS = 1_000;
    uint256 private constant MIN_DEPOSIT_BPS = 500;
    uint256 private constant MAX_DEPOSIT_BPS = 5_000;
    uint256 private constant MAX_GRACE_HOURS = 168;
    uint256 private constant MAX_PENALTY_BPS_PER_HOUR = 100;
    uint256 private constant MAX_PENALTY_CAP_BPS = 5_000;
    uint256 private constant MAX_TOLERANCE_HOURS = 24;
    uint256 private constant MIN_PREDICTION_TTL = 60;
    uint256 private constant MAX_PREDICTION_TTL = 900;

    // ------------------------------------------------------------- сховище

    /// @notice Сховище коштів.
    IEscrowVault public immutable vault;
    /// @notice Реєстр довіри.
    ITrustRegistry public immutable registry;

    /// @notice Адреса, чий підпис оракула приймається.
    address public oracleSigner;
    /// @notice Арбітр, який буде зафіксований у нових замовленнях.
    address public arbiter;
    /// @notice Лічильник створених замовлень (останній виданий orderId).
    uint256 public nextOrderId;
    /// @notice Поточна версія параметрів.
    uint32 public paramsVersion;
    /// @notice Наступний очікуваний nonce підпису оракула для кожного замовника.
    mapping(address customer => uint256 nonce) public nonces;

    mapping(uint256 orderId => Order) private _orders;
    mapping(uint32 version => PricingParams) private _paramsByVersion;

    // ---------------------------------------------------------------- події

    /// @notice Замовлення створено.
    /// @param orderId Ідентифікатор замовлення.
    /// @param customer Замовник.
    /// @param carrier Перевізник.
    /// @param receiver Отримувач.
    /// @param price Ціна з надбавкою за ризик (wei).
    /// @param deposit Необхідний депозит перевізника (wei).
    /// @param riskBps Ризик затримки в bps.
    /// @param predictionId Ідентифікатор прогнозу.
    event OrderCreated(
        uint256 indexed orderId,
        address indexed customer,
        address indexed carrier,
        address receiver,
        uint128 price,
        uint128 deposit,
        uint16 riskBps,
        bytes32 predictionId
    );
    /// @notice Перевізник прийняв замовлення й заблокував депозит.
    /// @param orderId Ідентифікатор замовлення.
    /// @param carrier Перевізник.
    /// @param deposit Фактично заблокований депозит (wei).
    event OrderAccepted(uint256 indexed orderId, address indexed carrier, uint128 deposit);
    /// @notice Замовник заблокував оплату.
    /// @param orderId Ідентифікатор замовлення.
    /// @param customer Замовник.
    /// @param price Сума оплати (wei).
    event OrderFunded(uint256 indexed orderId, address indexed customer, uint128 price);
    /// @notice Вантаж передано перевізнику.
    /// @param orderId Ідентифікатор замовлення.
    /// @param pickupAt Час передачі (unix).
    event HandoverConfirmed(uint256 indexed orderId, uint64 pickupAt);
    /// @notice Перевізник повідомив про доставку.
    /// @param orderId Ідентифікатор замовлення.
    /// @param deliveredAt Заявлений час доставки (unix).
    /// @param proofHash Хеш доказів доставки (файли в IPFS).
    event DeliveryReported(uint256 indexed orderId, uint64 deliveredAt, bytes32 proofHash);
    /// @notice Отримувач підтвердив час отримання в межах допуску.
    /// @param orderId Ідентифікатор замовлення.
    /// @param receivedAt Підтверджений час отримання (unix).
    event ReceiptConfirmed(uint256 indexed orderId, uint64 receivedAt);
    /// @notice Відкрито спір.
    /// @param orderId Ідентифікатор замовлення.
    /// @param by Ініціатор (для автоматичного спору при розбіжності часу це отримувач).
    /// @param reasonHash Хеш опису причини (нуль при автоматичному спорі).
    event DisputeOpened(uint256 indexed orderId, address indexed by, bytes32 reasonHash);
    /// @notice Арбітр вирішив спір.
    /// @param orderId Ідентифікатор замовлення.
    /// @param finalDeliveredAt Остаточний час доставки.
    /// @param forceMajeure Чи визнано форс-мажор.
    event DisputeResolved(uint256 indexed orderId, uint64 finalDeliveredAt, bool forceMajeure);
    /// @notice Замовлення розраховано.
    /// @param orderId Ідентифікатор замовлення.
    /// @param delayHours Години запізнення (округлення вгору).
    /// @param penalty Штраф, нарахований замовнику (wei).
    event OrderSettled(uint256 indexed orderId, uint32 delayHours, uint256 penalty);
    /// @notice Замовлення скасовано.
    /// @param orderId Ідентифікатор замовлення.
    event OrderCancelled(uint256 indexed orderId);
    /// @notice Параметри змінено (створюється нова версія).
    /// @param version Номер нової версії.
    /// @param newParams Нові параметри.
    event ParamsUpdated(uint32 indexed version, PricingParams newParams);
    /// @notice Змінено адресу підписанта оракула.
    /// @param oldSigner Попередня адреса.
    /// @param newSigner Нова адреса.
    event OracleSignerChanged(address indexed oldSigner, address indexed newSigner);
    /// @notice Змінено арбітра для нових замовлень.
    /// @param oldArbiter Попередній арбітр.
    /// @param newArbiter Новий арбітр.
    event ArbiterChanged(address indexed oldArbiter, address indexed newArbiter);

    // ---------------------------------------------------------------- помилки

    /// @notice Підпис оракула недійсний або чужий.
    error BadSignature();
    /// @notice Термін дії прогнозу минув.
    error PredictionExpired();
    /// @notice Неправильний nonce (повторне використання або пропуск).
    error InvalidNonce();
    /// @notice Прогноз поза допустимими межами (ризик > 100 % або термін дії задовгий).
    error InvalidPrediction();
    /// @notice Некоректні вхідні дані (нульова адреса, ціна або хеш).
    error InvalidInput();
    /// @notice Перевізник не зареєстрований у реєстрі.
    error CarrierNotRegistered();
    /// @notice Дедлайн уже минув.
    error DeadlineInPast();
    /// @notice Викликач не є замовником цього замовлення.
    error NotCustomer();
    /// @notice Викликач не є перевізником цього замовлення.
    error NotCarrier();
    /// @notice Викликач не є отримувачем цього замовлення.
    error NotReceiver();
    /// @notice Викликач не є арбітром цього замовлення.
    error NotArbiter();
    /// @notice Викликач не є стороною цього замовлення.
    error NotParty();
    /// @notice Дія недопустима в поточному стані замовлення.
    error InvalidState();
    /// @notice Депозит менший за необхідний.
    error DepositTooLow();
    /// @notice Сума оплати не дорівнює ціні.
    error WrongPayment();
    /// @notice Строк внесення оплати минув.
    error FundingWindowExpired();
    /// @notice Таймаут ще не настав.
    error TimeoutNotReached();
    /// @notice Час поза допустимим діапазоном (раніше передачі або в майбутньому).
    error TimestampOutOfRange();
    /// @notice Параметр поза дозволеними межами.
    error ParamOutOfBounds();
    /// @notice Передано нульову адресу.
    error ZeroAddress();

    // -------------------------------------------------------------- модифікатори

    modifier onlyCustomer(uint256 orderId) {
        if (msg.sender != _orders[orderId].customer) revert NotCustomer();
        _;
    }

    modifier onlyCarrier(uint256 orderId) {
        if (msg.sender != _orders[orderId].carrier) revert NotCarrier();
        _;
    }

    modifier onlyReceiver(uint256 orderId) {
        if (msg.sender != _orders[orderId].receiver) revert NotReceiver();
        _;
    }

    // Арбітр береться з самого замовлення (зафіксований під час створення).
    modifier onlyArbiter(uint256 orderId) {
        if (msg.sender != _orders[orderId].arbiter) revert NotArbiter();
        _;
    }

    modifier inState(uint256 orderId, OrderState s) {
        if (_orders[orderId].state != s) revert InvalidState();
        _;
    }

    // ------------------------------------------------------------ конструктор

    /// @param initialOwner Власник контракту (multisig у бойовому розгортанні).
    /// @param oracleSigner_ Адреса ключа оракула.
    /// @param arbiter_ Адреса арбітра.
    /// @param vault_ Адреса EscrowVault.
    /// @param registry_ Адреса TrustRegistry.
    constructor(
        address initialOwner,
        address oracleSigner_,
        address arbiter_,
        address vault_,
        address registry_
    ) Ownable(initialOwner) EIP712("DelayShield", "1") {
        if (oracleSigner_ == address(0) || arbiter_ == address(0) || vault_ == address(0) || registry_ == address(0)) {
            revert ZeroAddress();
        }
        oracleSigner = oracleSigner_;
        arbiter = arbiter_;
        vault = IEscrowVault(vault_);
        registry = ITrustRegistry(registry_);

        PricingParams memory d;
        d.premiumMaxBps = 1_000;
        d.depositMinBps = 500;
        d.depositMaxBps = 2_000;
        d.graceHours = 2;
        d.penaltyBpsPerHour = 25;
        d.penaltyCapBps = 2_000;
        d.fundingWindow = 1 days;
        d.confirmWindow = 48 hours;
        d.toleranceHours = 2;
        d.disputeTimeout = 14 days;
        d.predictionTtl = 900;
        _paramsByVersion[1] = d;
        paramsVersion = 1;
        emit ParamsUpdated(1, d);
    }

    // ------------------------------------------------------- створення замовлення

    /// @notice Створює замовлення за підписаним оракулом прогнозом. Викликач стає замовником.
    /// @dev Перевіряє: підпис і домен EIP-712, термін дії, nonce, межі ризику, реєстрацію перевізника.
    ///      Ціну й депозит контракт перераховує сам за поточними параметрами.
    /// @param input Параметри замовлення.
    /// @param p Результат моделі (без адреси замовника й inputHash, їх додає контракт).
    /// @param sig Підпис оракула (65 байтів, EIP-712).
    /// @return orderId Ідентифікатор нового замовлення.
    function createOrder(OrderInput calldata input, Prediction calldata p, bytes calldata sig)
        external
        whenNotPaused
        returns (uint256 orderId)
    {
        if (input.carrier == address(0) || input.receiver == address(0) || input.basePrice == 0) {
            revert InvalidInput();
        }
        if (input.deadline <= block.timestamp) revert DeadlineInPast();
        if (!registry.isRegistered(input.carrier)) revert CarrierNotRegistered();
        bytes32 predictionId = _verifyPrediction(input, p, sig);
        orderId = _store(input, p.riskBps, predictionId);
        _recordPrediction(predictionId, orderId, p);
    }

    /// @notice Скасовує замовлення замовником у станах Open і Accepted (депозит повертається).
    /// @param orderId Ідентифікатор замовлення.
    function cancelOrder(uint256 orderId) external onlyCustomer(orderId) {
        Order storage o = _orders[orderId];
        OrderState s = o.state;
        if (s != OrderState.Open && s != OrderState.Accepted) revert InvalidState();
        o.state = OrderState.Cancelled;
        if (s == OrderState.Accepted) vault.refundDeposit(orderId);
        emit OrderCancelled(orderId);
    }

    /// @notice Перевізник приймає замовлення, вносячи депозит не менший за необхідний.
    /// @dev Фактично внесена сума стає депозитом замовлення.
    /// @param orderId Ідентифікатор замовлення.
    function acceptOrder(uint256 orderId)
        external
        payable
        whenNotPaused
        onlyCarrier(orderId)
        inState(orderId, OrderState.Open)
    {
        Order storage o = _orders[orderId];
        if (block.timestamp >= o.deadline) revert DeadlineInPast();
        if (msg.value < o.deposit) revert DepositTooLow();
        uint96 deposit = msg.value.toUint96();
        o.deposit = deposit;
        o.acceptedAt = uint64(block.timestamp);
        o.state = OrderState.Accepted;
        vault.lockDeposit{value: msg.value}(orderId, msg.sender);
        emit OrderAccepted(orderId, msg.sender, deposit);
    }

    /// @notice Замовник вносить точну суму ціни в ескроу.
    /// @param orderId Ідентифікатор замовлення.
    function fundOrder(uint256 orderId)
        external
        payable
        whenNotPaused
        onlyCustomer(orderId)
        inState(orderId, OrderState.Accepted)
    {
        Order storage o = _orders[orderId];
        if (block.timestamp >= o.deadline) revert DeadlineInPast();
        if (block.timestamp > uint256(o.acceptedAt) + _paramsByVersion[o.paramsVersion].fundingWindow) {
            revert FundingWindowExpired();
        }
        if (msg.value != o.price) revert WrongPayment();
        o.state = OrderState.Funded;
        vault.lockPayment{value: msg.value}(orderId, msg.sender);
        emit OrderFunded(orderId, msg.sender, o.price);
    }

    /// @notice Будь-хто скасовує прострочене замовлення: Accepted після строку оплати або
    ///         Funded після дедлайну без передачі вантажу. Гроші повертаються без штрафу.
    /// @param orderId Ідентифікатор замовлення.
    function cancelExpired(uint256 orderId) external {
        Order storage o = _orders[orderId];
        OrderState s = o.state;
        if (s == OrderState.Accepted) {
            if (block.timestamp <= uint256(o.acceptedAt) + _paramsByVersion[o.paramsVersion].fundingWindow) {
                revert TimeoutNotReached();
            }
            o.state = OrderState.Cancelled;
            vault.refundDeposit(orderId);
        } else if (s == OrderState.Funded) {
            if (block.timestamp <= o.deadline) revert TimeoutNotReached();
            o.state = OrderState.Cancelled;
            vault.refundAll(orderId);
        } else {
            revert InvalidState();
        }
        emit OrderCancelled(orderId);
    }

    // ------------------------------------------------------------ доставка

    /// @notice Замовник підтверджує передачу вантажу перевізнику.
    /// @param orderId Ідентифікатор замовлення.
    function confirmHandover(uint256 orderId)
        external
        onlyCustomer(orderId)
        inState(orderId, OrderState.Funded)
    {
        Order storage o = _orders[orderId];
        if (block.timestamp > o.deadline) revert DeadlineInPast();
        o.pickupAt = uint64(block.timestamp);
        o.state = OrderState.InTransit;
        emit HandoverConfirmed(orderId, o.pickupAt);
    }

    /// @notice Перевізник повідомляє про доставку із заявленим часом і хешем доказів.
    /// @param orderId Ідентифікатор замовлення.
    /// @param deliveredAt Заявлений час доставки (не раніше передачі й не пізніше поточного моменту).
    /// @param proofHash Хеш доказів доставки.
    function markDelivered(uint256 orderId, uint64 deliveredAt, bytes32 proofHash)
        external
        onlyCarrier(orderId)
        inState(orderId, OrderState.InTransit)
    {
        Order storage o = _orders[orderId];
        if (deliveredAt < o.pickupAt || deliveredAt > block.timestamp) revert TimestampOutOfRange();
        o.deliveredAt = deliveredAt;
        o.reportedAt = uint64(block.timestamp);
        o.state = OrderState.Delivered;
        emit DeliveryReported(orderId, deliveredAt, proofHash);
    }

    /// @notice Отримувач підтверджує час отримання. Якщо він відрізняється від заявленого
    ///         перевізником не більше ніж на toleranceHours, замовлення розраховується за часом
    ///         отримувача; інакше автоматично відкривається спір.
    /// @param orderId Ідентифікатор замовлення.
    /// @param deliveredAt Час отримання за версією отримувача.
    function confirmReceipt(uint256 orderId, uint64 deliveredAt)
        external
        onlyReceiver(orderId)
        inState(orderId, OrderState.Delivered)
    {
        Order storage o = _orders[orderId];
        if (deliveredAt < o.pickupAt || deliveredAt > block.timestamp) revert TimestampOutOfRange();
        o.confirmedAt = deliveredAt;
        uint256 claimed = o.deliveredAt;
        uint256 diff = deliveredAt > claimed ? deliveredAt - claimed : claimed - deliveredAt;
        if (diff <= uint256(_paramsByVersion[o.paramsVersion].toleranceHours) * 1 hours) {
            emit ReceiptConfirmed(orderId, deliveredAt);
            _settle(orderId, deliveredAt, false);
        } else {
            o.state = OrderState.Disputed;
            o.disputedAt = uint64(block.timestamp);
            emit DisputeOpened(orderId, msg.sender, bytes32(0));
        }
    }

    /// @notice Будь-хто завершує замовлення після таймауту: Delivered після confirmWindow
    ///         (розрахунок за часом перевізника) або Disputed після disputeTimeout (за часом
    ///         перевізника; якщо доставку не заявлено, кошти повертаються без штрафу).
    /// @param orderId Ідентифікатор замовлення.
    function finalizeByTimeout(uint256 orderId) external {
        Order storage o = _orders[orderId];
        PricingParams memory pp = _paramsByVersion[o.paramsVersion];
        OrderState s = o.state;
        if (s == OrderState.Delivered) {
            if (block.timestamp <= uint256(o.reportedAt) + pp.confirmWindow) revert TimeoutNotReached();
            _settle(orderId, o.deliveredAt, false);
        } else if (s == OrderState.Disputed) {
            if (block.timestamp <= uint256(o.disputedAt) + pp.disputeTimeout) revert TimeoutNotReached();
            if (o.deliveredAt == 0) {
                _settleUndelivered(orderId);
            } else {
                _settle(orderId, o.deliveredAt, false);
            }
        } else {
            revert InvalidState();
        }
    }

    // ------------------------------------------------------------- спори

    /// @notice Сторона угоди відкриває спір у станах InTransit або Delivered.
    /// @param orderId Ідентифікатор замовлення.
    /// @param reasonHash Хеш опису причини (докази поза ланцюгом).
    function openDispute(uint256 orderId, bytes32 reasonHash) external {
        Order storage o = _orders[orderId];
        if (msg.sender != o.customer && msg.sender != o.carrier && msg.sender != o.receiver) revert NotParty();
        if (reasonHash == bytes32(0)) revert InvalidInput();
        OrderState s = o.state;
        if (s != OrderState.InTransit && s != OrderState.Delivered) revert InvalidState();
        o.state = OrderState.Disputed;
        o.disputedAt = uint64(block.timestamp);
        emit DisputeOpened(orderId, msg.sender, reasonHash);
    }

    /// @notice Арбітр задає остаточний час доставки та ознаку форс-мажору. Розподіл коштів
    ///         визначає та сама формула штрафу; арбітр не може переспрямувати гроші.
    /// @param orderId Ідентифікатор замовлення.
    /// @param finalDeliveredAt Остаточний час доставки.
    /// @param forceMajeure Чи визнано форс-мажор (штрафу й змін репутації немає).
    function resolveDispute(uint256 orderId, uint64 finalDeliveredAt, bool forceMajeure)
        external
        onlyArbiter(orderId)
        inState(orderId, OrderState.Disputed)
    {
        Order storage o = _orders[orderId];
        if (finalDeliveredAt < o.pickupAt || finalDeliveredAt > block.timestamp) revert TimestampOutOfRange();
        emit DisputeResolved(orderId, finalDeliveredAt, forceMajeure);
        _settle(orderId, finalDeliveredAt, forceMajeure);
    }

    // ------------------------------------------------------ адміністрування

    /// @notice Встановлює нові параметри в допустимих межах (створює нову версію; наявні
    ///         замовлення зберігають свою версію).
    /// @param newParams Нові параметри.
    function setParams(PricingParams calldata newParams) external onlyOwner {
        _checkBounds(newParams);
        uint32 version = paramsVersion + 1;
        paramsVersion = version;
        _paramsByVersion[version] = newParams;
        emit ParamsUpdated(version, newParams);
    }

    /// @notice Замінює ключ оракула; підписи старого ключа відхиляються одразу.
    /// @param signer Нова адреса підписанта.
    function setOracleSigner(address signer) external onlyOwner {
        if (signer == address(0)) revert ZeroAddress();
        emit OracleSignerChanged(oracleSigner, signer);
        oracleSigner = signer;
    }

    /// @notice Замінює арбітра для нових замовлень (наявні зберігають свого арбітра).
    /// @param newArbiter Нова адреса арбітра.
    function setArbiter(address newArbiter) external onlyOwner {
        if (newArbiter == address(0)) revert ZeroAddress();
        emit ArbiterChanged(arbiter, newArbiter);
        arbiter = newArbiter;
    }

    /// @notice Аварійна зупинка: блокує створення, прийняття й фінансування замовлень.
    ///         Розрахунок, скасування й виведення коштів лишаються доступними.
    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Знімає аварійну зупинку.
    function unpause() external onlyOwner {
        _unpause();
    }

    // ----------------------------------------------------------------- читання

    /// @notice Повертає замовлення.
    /// @param orderId Ідентифікатор замовлення.
    /// @return Структура Order.
    function getOrder(uint256 orderId) external view returns (Order memory) {
        return _orders[orderId];
    }

    /// @notice Поточні параметри.
    /// @return Структура PricingParams.
    function params() external view returns (PricingParams memory) {
        return _paramsByVersion[paramsVersion];
    }

    /// @notice Параметри певної версії.
    /// @param version Номер версії.
    /// @return Структура PricingParams.
    function paramsAt(uint32 version) external view returns (PricingParams memory) {
        return _paramsByVersion[version];
    }

    /// @notice Ціна й депозит за поточними параметрами (формули 4.5 ЛР 1).
    /// @param riskBps Ризик затримки в bps (0..10000).
    /// @param basePrice Базова ціна.
    /// @param carrier Адреса перевізника (впливає множник репутації).
    /// @return price Ціна з надбавкою за ризик.
    /// @return deposit Необхідний депозит перевізника.
    function quote(uint16 riskBps, uint128 basePrice, address carrier)
        public
        view
        returns (uint256 price, uint256 deposit)
    {
        if (riskBps > BPS) revert InvalidPrediction();
        PricingParams memory pp = _paramsByVersion[paramsVersion];
        uint256 premiumBps = (uint256(pp.premiumMaxBps) * riskBps) / BPS;
        price = (uint256(basePrice) * (BPS + premiumBps)) / BPS;
        uint256 depositBps = uint256(pp.depositMinBps)
            + ((uint256(pp.depositMaxBps) - pp.depositMinBps) * riskBps) / BPS;
        deposit = (price * depositBps * registry.depositMultiplierBps(carrier)) / (BPS * BPS);
    }

    /// @notice Штраф за затримку для замовлення за його версією параметрів.
    /// @param orderId Ідентифікатор замовлення.
    /// @param deliveredAt Час доставки.
    /// @return Штраф у wei (не більший за депозит).
    function computePenalty(uint256 orderId, uint64 deliveredAt) external view returns (uint256) {
        Order storage o = _orders[orderId];
        return _penalty(o, _delayHours(o.deadline, deliveredAt));
    }

    // ------------------------------------------------------------ внутрішні

    /// @dev Перевіряє прогноз і споживає nonce. Повертає predictionId.
    function _verifyPrediction(OrderInput calldata input, Prediction calldata p, bytes calldata sig)
        private
        returns (bytes32 predictionId)
    {
        _checkPredictionWindow(p);
        bytes32 inputHash = _inputHash(input);
        _checkSignature(inputHash, p, sig);
        if (p.nonce != nonces[msg.sender]) revert InvalidNonce();
        nonces[msg.sender] = p.nonce + 1;
        predictionId = keccak256(abi.encode(msg.sender, p.nonce, inputHash));
    }

    function _checkPredictionWindow(Prediction calldata p) private view {
        if (p.riskBps > BPS) revert InvalidPrediction();
        if (block.timestamp > p.validUntil) revert PredictionExpired();
        if (p.validUntil > block.timestamp + _paramsByVersion[paramsVersion].predictionTtl) {
            revert InvalidPrediction();
        }
    }

    function _inputHash(OrderInput calldata input) private pure returns (bytes32) {
        return keccak256(abi.encode(input.carrier, input.receiver, input.basePrice, input.deadline, input.detailsHash));
    }

    function _checkSignature(bytes32 inputHash, Prediction calldata p, bytes calldata sig) private view {
        // Структура розбита на дві частини, щоб не впиратися в ліміт глибини стека.
        bytes32 structHash = keccak256(
            bytes.concat(
                abi.encode(PREDICTION_TYPEHASH, msg.sender, inputHash, p.riskBps, p.expectedDelayHours),
                abi.encode(p.modelHash, p.featuresHash, p.validUntil, p.nonce)
            )
        );
        bytes32 digest = _hashTypedDataV4(structHash);
        (address signer, ECDSA.RecoverError err, ) = ECDSA.tryRecover(digest, sig);
        if (err != ECDSA.RecoverError.NoError || signer != oracleSigner) revert BadSignature();
    }

    function _store(OrderInput calldata input, uint16 riskBps, bytes32 predictionId)
        private
        returns (uint256 orderId)
    {
        (uint256 price, uint256 deposit) = quote(riskBps, input.basePrice, input.carrier);
        orderId = ++nextOrderId;
        Order storage o = _orders[orderId];
        o.customer = msg.sender;
        o.deadline = input.deadline;
        o.paramsVersion = paramsVersion;
        o.carrier = input.carrier;
        o.riskBps = riskBps;
        o.receiver = input.receiver;
        o.arbiter = arbiter;
        o.price = price.toUint96();
        o.deposit = deposit.toUint96();
        o.predictionId = predictionId;
        o.detailsHash = input.detailsHash;
        _emitCreated(orderId, o);
    }

    function _emitCreated(uint256 orderId, Order storage o) private {
        emit OrderCreated(orderId, o.customer, o.carrier, o.receiver, o.price, o.deposit, o.riskBps, o.predictionId);
    }

    function _recordPrediction(bytes32 predictionId, uint256 orderId, Prediction calldata p) private {
        registry.recordPrediction(predictionId, orderId, p.riskBps, p.expectedDelayHours, p.modelHash, p.featuresHash);
    }

    /// @dev Єдиний шлях розрахунку для підтвердження отримання, таймауту й рішення арбітра.
    function _settle(uint256 orderId, uint64 deliveredAt, bool forceMajeure) private {
        Order storage o = _orders[orderId];
        uint32 delayHours;
        uint256 penalty;
        if (!forceMajeure) {
            delayHours = _delayHours(o.deadline, deliveredAt);
            penalty = _penalty(o, delayHours);
        }
        o.state = OrderState.Settled;
        if (penalty == 0) {
            vault.settleOnTime(orderId);
        } else {
            vault.settleLate(orderId, penalty);
        }
        _recordOutcome(o.predictionId, o.carrier, delayHours, forceMajeure);
        emit OrderSettled(orderId, delayHours, penalty);
    }

    /// @dev Спір без заявленої доставки, який ніхто не вирішив: повернення коштів без штрафу.
    function _settleUndelivered(uint256 orderId) private {
        Order storage o = _orders[orderId];
        o.state = OrderState.Settled;
        vault.refundAll(orderId);
        _recordOutcome(o.predictionId, o.carrier, 0, true);
        emit OrderSettled(orderId, 0, 0);
    }

    function _recordOutcome(bytes32 predictionId, address carrier, uint32 delayHours, bool forceMajeure) private {
        registry.recordOutcome(predictionId, carrier, delayHours, delayHours > 0, forceMajeure);
    }

    function _delayHours(uint64 deadline, uint64 deliveredAt) private pure returns (uint32) {
        if (deliveredAt <= deadline) return 0;
        return ((uint256(deliveredAt) - deadline + 3599) / 3600).toUint32();
    }

    function _penalty(Order storage o, uint32 delayHours) private view returns (uint256) {
        PricingParams memory pp = _paramsByVersion[o.paramsVersion];
        if (delayHours <= pp.graceHours) return 0;
        uint256 bps = uint256(delayHours - pp.graceHours) * pp.penaltyBpsPerHour;
        if (bps > pp.penaltyCapBps) bps = pp.penaltyCapBps;
        uint256 penalty = (uint256(o.price) * bps) / BPS;
        return penalty > o.deposit ? o.deposit : penalty;
    }

    function _checkBounds(PricingParams calldata p) private pure {
        if (p.premiumMaxBps > MAX_PREMIUM_BPS) revert ParamOutOfBounds();
        if (p.depositMinBps < MIN_DEPOSIT_BPS || p.depositMinBps > p.depositMaxBps || p.depositMaxBps > MAX_DEPOSIT_BPS) {
            revert ParamOutOfBounds();
        }
        if (p.graceHours > MAX_GRACE_HOURS) revert ParamOutOfBounds();
        if (p.penaltyBpsPerHour == 0 || p.penaltyBpsPerHour > MAX_PENALTY_BPS_PER_HOUR) revert ParamOutOfBounds();
        if (p.penaltyCapBps == 0 || p.penaltyCapBps > MAX_PENALTY_CAP_BPS) revert ParamOutOfBounds();
        if (p.fundingWindow < 1 hours || p.fundingWindow > 30 days) revert ParamOutOfBounds();
        if (p.confirmWindow < 1 hours || p.confirmWindow > 30 days) revert ParamOutOfBounds();
        if (p.toleranceHours > MAX_TOLERANCE_HOURS) revert ParamOutOfBounds();
        if (p.disputeTimeout < 1 days || p.disputeTimeout > 90 days) revert ParamOutOfBounds();
        if (p.predictionTtl < MIN_PREDICTION_TTL || p.predictionTtl > MAX_PREDICTION_TTL) revert ParamOutOfBounds();
    }
}

window.addEventListener("DOMContentLoaded", async () => {
    try {
        const ready = await initWeb3();

        if (!ready) return;

        // Восстановление привязок выполняется отдельно:
        // ошибка очереди не должна блокировать статистику и список заявок.
        try {
            await retryPendingLinks();
        } catch (recoveryError) {
            console.error(
                "Ошибка восстановления привязок черновиков:",
                recoveryError
            );
        }

        await Promise.all([
            loadPoolStats(),
            loadTargetDonationStats()
        ]);

        await loadAllRequests();

    } catch (err) {
        console.error(
            "Ошибка запуска главной страницы:",
            err
        );
    }
});


// =========================================================
// ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ
// =========================================================

/**
 * Проверка доступности контракта.
 */
function requireContract(instance, name) {
    if (!instance) {
        throw new Error(`${name} не инициализирован.`);
    }
}


/**
 * Проверка наличия метода в контракте.
 */
function requireMethod(instance, methodName, contractName) {
    requireContract(instance, contractName);

    if (typeof instance[methodName] !== "function") {
        throw new Error(
            `В ABI ${contractName} отсутствует функция ${methodName}().`
        );
    }
}


/**
 * Экранирование текста перед вставкой в HTML.
 */
function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, char => {
        const entities = {
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#039;"
        };

        return entities[char];
    });
}


/**
 * Проверка URL перед использованием в HTML.
 *
 * Разрешаются HTTP, HTTPS и относительные пути.
 */
function safeMediaUrl(value) {
    if (!value) return "";

    const url = String(value).trim();

    if (!url) return "";

    if (/^https?:\/\//i.test(url)) {
        return url;
    }

    if (
        url.startsWith("/") &&
        !url.startsWith("//")
    ) {
        return url;
    }

    return "";
}


/**
 * Получение статуса заявки.
 *
 * Новая модель RescueDAO:
 *
 * 0 — UnderReview
 * 1 — ChangesRequested
 * 2 — Approved
 * 3 — Rejected
 * 4 — Completed
 * 5 — Cancelled
 *
 * Голосование DAO отсутствует.
 */
function getRequestStatus(status) {
    const statusNum = Number(status);

    const statuses = {
        0: {
            text: "На проверке",
            cls: "badge-warning"
        },

        1: {
            text: "Требуются изменения",
            cls: "badge-warning"
        },

        2: {
            text: "Одобрена",
            cls: "badge-success"
        },

        3: {
            text: "Отклонена",
            cls: "badge-danger"
        },

        4: {
            text: "Завершена",
            cls: "badge-success"
        },

        5: {
            text: "Отменена",
            cls: "badge-gray"
        }
    };

    return statuses[statusNum] || {
        text: "Неизвестный статус",
        cls: "badge-gray"
    };
}


/**
 * Получение HTML-элемента.
 */
function getElement(id) {
    const element = document.getElementById(id);

    if (!element) {
        throw new Error(`Не найден HTML-элемент #${id}.`);
    }

    return element;
}


/**
 * Форматирование ETH.
 */
function formatEth(value) {
    return ethers.formatEther(value);
}


/**
 * Проверка подключения кошелька.
 */
function isWalletConnected() {
    return (
        typeof signer !== "undefined" &&
        signer &&
        typeof userAddress !== "undefined" &&
        userAddress
    );
}


/**
 * Проверка успешного выполнения транзакции.
 */
function checkTransactionReceipt(receipt, errorMessage) {
    if (!receipt || Number(receipt.status) !== 1) {
        throw new Error(errorMessage);
    }
}


/**
 * Вычисление хэша выбранного документа.
 */
async function calculateRequestHash(file) {
    if (!file) {
        throw new Error(
            "Для заявки нужен подтверждающий документ."
        );
    }

    const buffer = await file.arrayBuffer();

    return ethers.keccak256(
        new Uint8Array(buffer)
    );
}


/**
 * Извлекает requestId из события AidRequestCreated.
 */
function getCreatedRequestId(receipt) {
    if (!receipt || !Array.isArray(receipt.logs)) {
        return null;
    }

    for (const log of receipt.logs) {
        if (
            String(log.address).toLowerCase() !==
            String(DAO_ADDRESS).toLowerCase()
        ) {
            continue;
        }

        try {
            const parsed = contract.interface.parseLog({
                topics: log.topics,
                data: log.data
            });

            if (parsed && parsed.name === "AidRequestCreated") {
                const requestId = Number(
                    parsed.args.requestId ?? parsed.args[0]
                );

                if (
                    Number.isInteger(requestId) &&
                    requestId > 0
                ) {
                    return requestId;
                }
            }
        } catch (err) {
            console.warn(
                "Не удалось разобрать событие AidRequestCreated:",
                err
            );
        }
    }

    return null;
}


const PENDING_LINK_STORAGE_KEY =
    "rescuedao.pendingDraftLinks";

const CREATION_DIAGNOSTICS_KEY =
    "rescuedao.creationDiagnostics";


function recordCreationStage(stage, details = {}) {
    const entry = {
        stage,
        at: new Date().toISOString(),
        ...details
    };

    try {
        const raw =
            localStorage.getItem(CREATION_DIAGNOSTICS_KEY);

        const parsed = raw ? JSON.parse(raw) : [];
        const items = Array.isArray(parsed)
            ? parsed
            : [];

        items.push(entry);

        while (items.length > 20) {
            items.shift();
        }

        localStorage.setItem(
            CREATION_DIAGNOSTICS_KEY,
            JSON.stringify(items)
        );

    } catch (err) {
        console.warn(
            "Не удалось сохранить диагностику создания заявки:",
            err
        );
    }

    console.info(
        `[RescueDAO][create] ${stage}`,
        entry
    );

    return entry;
}


function setCreationStatus(message) {
    const status = document.getElementById(
        "reqEvidenceUploadStatus"
    );

    if (!status) return;

    status.textContent = message;
    status.className = "form-status";
}


function readPendingLinks() {
    const raw = localStorage.getItem(PENDING_LINK_STORAGE_KEY);

    if (!raw) return [];

    let parsed;

    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        console.error(
            "Очередь привязки черновиков содержит некорректный JSON.",
            err
        );
        throw new Error(
            "Не удалось прочитать очередь восстановления: данные localStorage повреждены. " +
            "Транзакция создания заявки не должна отправляться до исправления очереди."
        );
    }

    if (!Array.isArray(parsed)) {
        throw new Error(
            "Очередь восстановления имеет неверный формат: ожидался массив."
        );
    }

    return parsed;
}


function writePendingLinks(items) {
    if (!Array.isArray(items)) {
        throw new Error("Нельзя сохранить очередь восстановления: ожидался массив.");
    }

    const serialized = JSON.stringify(items);

    try {
        localStorage.setItem(PENDING_LINK_STORAGE_KEY, serialized);
    } catch (err) {
        console.error(
            "Не удалось сохранить очередь привязки черновиков:",
            err
        );
        throw new Error(
            "Браузер не смог сохранить данные для восстановления заявки в localStorage. " +
            "Возможно, хранилище переполнено или недоступно."
        );
    }

    // Проверяем не только отсутствие исключения, но и фактическую запись.
    const saved = localStorage.getItem(PENDING_LINK_STORAGE_KEY);

    if (saved !== serialized) {
        throw new Error(
            "Не удалось проверить сохранение очереди восстановления в localStorage."
        );
    }

    return true;
}


function rememberPendingLink(entry) {
    if (!entry?.draftId) {
        throw new Error(
            "Нельзя сохранить запись восстановления без draftId."
        );
    }

    const items = readPendingLinks().filter(
        item => item.draftId !== entry.draftId
    );

    items.push(entry);
    writePendingLinks(items);

    const savedEntry = readPendingLinks().find(
        item => item.draftId === entry.draftId
    );

    if (!savedEntry) {
        throw new Error(
            "Запись восстановления не найдена после сохранения в localStorage."
        );
    }

    return true;
}


function hasPendingLink(draftId) {
    return readPendingLinks().some(
        item => item.draftId === draftId
    );
}


function forgetPendingLink(draftId) {
    const remaining = readPendingLinks().filter(
        item => item.draftId !== draftId
    );

    writePendingLinks(remaining);

    if (hasPendingLink(draftId)) {
        throw new Error(
            "Не удалось удалить завершённую запись из очереди восстановления."
        );
    }

    return true;
}

async function linkDraftToRequest(entry) {
    if (!entry?.draftId || !entry?.requestId) {
        throw new Error(
            "Недостаточно данных для привязки черновика."
        );
    }

    if (!entry.chainKey) {
        throw new Error(
            "Не удалось определить chainKey сети. Привязка отложена до восстановления идентификатора цепочки."
        );
    }

    const response = await fetch(
        `${API_URL}/drafts/${encodeURIComponent(entry.draftId)}/link`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                requestId: String(entry.requestId),
                transactionHash: entry.transactionHash || null,
                chainKey: entry.chainKey
            })
        }
    );

    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(
            `Ошибка backend (${response.status}): ${errorText}`
        );
    }

    const result = await response.json();

    if (!result.success) {
        throw new Error(
            "Backend не подтвердил привязку черновика."
        );
    }

    const verifyResponse = await fetch(
        `${API_URL}/requests/${encodeURIComponent(entry.requestId)}` +
        `?chainKey=${encodeURIComponent(entry.chainKey)}`,
        { cache: "no-store" }
    );

    if (!verifyResponse.ok) {
        throw new Error(
            `GET-верификация привязки не выполнена (статус ${verifyResponse.status}).`
        );
    }

    const verifyPayload = await verifyResponse.json();
    const verifyData = verifyPayload.data || null;

    const photoIsRequired = Boolean(entry.photoUrl);

    if (
        !verifyData ||
        verifyData.metadataAvailable !== true ||
        String(verifyData.draftId) !== String(entry.draftId) ||
        !verifyData.docUrl ||
        !verifyData.animalName ||
        (photoIsRequired && !verifyData.photoUrl)
    ) {
        throw new Error(
            "Backend подтвердил запрос, но GET-проверка не подтвердила все ожидаемые метаданные заявки."
        );
    }

    recordCreationStage("link:verified", {
        draftId: entry.draftId,
        requestId: String(entry.requestId),
        photoUrl: verifyData.photoUrl || "",
        docUrl: verifyData.docUrl,
        animalName: verifyData.animalName
    });

    return result;
}

function sameAddress(a, b) {
    return (
        String(a || "").toLowerCase() ===
        String(b || "").toLowerCase()
    );
}


async function findBlockNearTimestamp(timestampSeconds) {
    if (!timestampSeconds) {
        return 0;
    }

    let low = 0;
    let high = await provider.getBlockNumber();

    while (low < high) {
        const mid = Math.floor((low + high) / 2);
        const block = await provider.getBlock(mid);

        if (!block) {
            break;
        }

        if (Number(block.timestamp) < timestampSeconds) {
            low = mid + 1;
        } else {
            high = mid;
        }
    }

    return Math.max(0, low - 10);
}


async function findTransactionHashForRequest(
    requestId,
    sender,
    createdAt
) {
    if (!provider || !contract) {
        return null;
    }

    const event = contract.interface.getEvent(
        "AidRequestCreated"
    );

    if (!event) {
        return null;
    }

    const topics = [
        event.topicHash,
        ethers.zeroPadValue(
            ethers.toBeHex(requestId),
            32
        ),
        ethers.zeroPadValue(sender, 32)
    ];

    const timestampSeconds = createdAt
        ? Math.floor(
            new Date(createdAt).getTime() / 1000
        )
        : 0;

    const latestBlock = await provider.getBlockNumber();

    const startBlock = await findBlockNearTimestamp(
        timestampSeconds
    );

    const searchEnd = Math.min(
        latestBlock,
        Math.max(startBlock + 3000, startBlock)
    );

    const CHUNK_SIZE = 1000;

    for (
        let fromBlock = startBlock;
        fromBlock <= searchEnd;
        fromBlock += CHUNK_SIZE
    ) {
        const toBlock = Math.min(
            fromBlock + CHUNK_SIZE - 1,
            searchEnd
        );

        try {
            const logs = await provider.getLogs({
                address: DAO_ADDRESS,
                topics,
                fromBlock,
                toBlock
            });

            const found = logs.find(log => {
                try {
                    const parsed = contract.interface.parseLog(log);

                    return (
                        parsed?.name === "AidRequestCreated" &&
                        Number(parsed.args.requestId) ===
                            Number(requestId) &&
                        sameAddress(parsed.args.requester, sender)
                    );
                } catch (err) {
                    return false;
                }
            });

            if (found) {
                return found.transactionHash;
            }

        } catch (err) {
            recordCreationStage(
                "recovery:log-search-error",
                {
                    requestId: String(requestId),
                    fromBlock,
                    toBlock,
                    error: String(err?.message || err)
                }
            );

            break;
        }
    }

    return null;
}


async function recoverPendingWithoutHash(entry) {
    if (!entry?.evidenceURI || !entry?.sender) {
        return null;
    }

    const count = Number(
        await daoViewContract.getRequestCount()
    );

    const matches = [];

    for (let id = count; id >= 1; id--) {
        try {
            const info =
                await daoViewContract.getAidRequestInfo(id);

            const evidenceURI =
                info.evidenceURI ?? info[2];

            const requester =
                info.requester ?? info[4];

            if (
                String(evidenceURI) ===
                    String(entry.evidenceURI) &&
                sameAddress(requester, entry.sender)
            ) {
                matches.push({
                    requestId: String(id),
                    requester
                });
            }

        } catch (err) {
            recordCreationStage(
                "recovery:request-read-error",
                {
                    requestId: String(id),
                    error: String(err?.message || err)
                }
            );
        }
    }

    if (matches.length !== 1) {
        recordCreationStage(
            "recovery:ambiguous-onchain-match",
            {
                draftId: entry.draftId,
                matches: matches.length
            }
        );

        return null;
    }

    const requestId = matches[0].requestId;

    const transactionHash =
        await findTransactionHashForRequest(
            requestId,
            entry.sender,
            entry.createdAt
        );

    return {
        requestId,
        transactionHash
    };
}


async function retryPendingLinks() {
    const items = readPendingLinks();

    if (items.length === 0) return;

    const currentChainKey = await getChainKey();

    if (!currentChainKey) {
        recordCreationStage("link:retry-skipped", {
            reason: "chain-key-unavailable"
        });

        return;
    }

    for (const entry of items) {
        if (!entry?.draftId) {
            continue;
        }

        let requestId = entry.requestId
            ? String(entry.requestId)
            : null;

        // Если транзакция была прервана до сохранения tx.hash,
        // ищем заявку on-chain строго по evidenceURI + sender.
        if (!requestId && !entry.transactionHash) {
            try {
                const recovered =
                    await recoverPendingWithoutHash(entry);

                if (recovered?.requestId) {
                    requestId = recovered.requestId;

                    entry.requestId = requestId;
                    entry.status = recovered.transactionHash
                        ? "recovered_onchain"
                        : "recovered_needs_tx_hash";

                    if (recovered.transactionHash) {
                        entry.transactionHash =
                            recovered.transactionHash;

                        entry.chainKey = currentChainKey;
                    }

                    rememberPendingLink(entry);

                    recordCreationStage(
                        "recovery:onchain-match",
                        {
                            draftId: entry.draftId,
                            requestId,
                            transactionHash:
                                entry.transactionHash || null,
                            transactionHashFound:
                                Boolean(
                                    entry.transactionHash
                                )
                        }
                    );
                }

            } catch (recoveryError) {
                recordCreationStage(
                    "recovery:onchain-error",
                    {
                        draftId: entry.draftId,
                        error: String(
                            recoveryError?.message ||
                            recoveryError
                        )
                    }
                );
            }
        }

        // Если у pending устаревший или отсутствующий chainKey,
        // попробуем подтвердить, что transactionHash относится
        // к текущей цепи, и обновим ключ. Receipt существует
        // только в текущей цепи, поэтому это безопасно.
        if (
            !entry.chainKey ||
            entry.chainKey !== currentChainKey
        ) {
            if (entry.transactionHash) {
                try {
                    const receipt =
                        await provider.getTransactionReceipt(
                            entry.transactionHash
                        );

                    const resolvedId =
                        getCreatedRequestId(receipt);

                    if (resolvedId) {
                        requestId = String(resolvedId);

                        entry.requestId = requestId;
                        entry.chainKey = currentChainKey;

                        rememberPendingLink(entry);
                    }

                } catch (err) {
                    recordCreationStage(
                        "link:retry-resolution-error",
                        {
                            draftId: entry.draftId,
                            transactionHash:
                                entry.transactionHash,
                            error: String(
                                err?.message || err
                            )
                        }
                    );
                }
            }

            if (
                !entry.chainKey ||
                entry.chainKey !== currentChainKey
            ) {
                recordCreationStage("link:retry-skipped", {
                    draftId: entry.draftId,
                    requestId,
                    reason: "chain-key-mismatch",
                    pendingChainKey: entry.chainKey || null,
                    currentChainKey
                });

                continue;
            }
        }

        if (!requestId && entry.transactionHash) {
            try {
                const receipt =
                    await provider.getTransactionReceipt(
                        entry.transactionHash
                    );

                const resolvedId =
                    getCreatedRequestId(receipt);

                if (resolvedId) {
                    requestId = String(resolvedId);

                    entry.requestId = requestId;

                    rememberPendingLink(entry);
                }

            } catch (err) {
                recordCreationStage(
                    "link:retry-resolution-error",
                    {
                        draftId: entry.draftId,
                        transactionHash:
                            entry.transactionHash,
                        error: String(
                            err?.message || err
                        )
                    }
                );
            }
        }

        if (!requestId) {
            recordCreationStage("link:retry-skipped", {
                draftId: entry.draftId,
                transactionHash:
                    entry.transactionHash || null,
                reason: "request-id-unresolved"
            });

            continue;
        }

        if (!entry.transactionHash) {
            recordCreationStage("recovery:needs-transaction-hash", {
                draftId: entry.draftId,
                requestId
            });

            continue;
        }

        try {
            await linkDraftToRequest({
                ...entry,
                requestId
            });

            forgetPendingLink(entry.draftId);

            recordCreationStage("link:retry-success", {
                draftId: entry.draftId,
                requestId
            });

            console.log(
                `Привязка черновика ${entry.draftId} восстановлена.`
            );

        } catch (err) {
            recordCreationStage("link:retry-error", {
                draftId: entry.draftId,
                requestId,
                error: String(err?.message || err)
            });

            console.warn(
                `Не удалось восстановить привязку черновика ${entry.draftId}:`,
                err
            );
        }
    }
}


function updateFileName(input, targetId) {
    const target = document.getElementById(targetId);

    if (!target) return;

    const file = input?.files?.[0];

    target.textContent = file
        ? file.name
        : "Файл не выбран";

    target.title = file ? file.name : "";
}


function clearFileInput(inputId, targetId) {
    const input = document.getElementById(inputId);

    if (input) {
        input.value = "";
    }

    const target = document.getElementById(targetId);

    if (target) {
        target.textContent = "Файл не выбран";
        target.title = "";
    }
}


/**
 * Проверка корректности положительной суммы.
 */
function isValidPositiveAmount(value) {
    if (!value || !String(value).trim()) {
        return false;
    }

    const number = Number(value);

    return (
        Number.isFinite(number) &&
        number > 0
    );
}


/**
 * Безопасное преобразование значения в BigInt.
 */
function toBigIntSafe(value) {
    try {
        return BigInt(value ?? 0);
    } catch {
        return 0n;
    }
}


/**
 * Расчёт процента финансирования.
 */
function calculateFundingPercent(collected, requested) {
    const collectedNumber = Number(formatEth(collected));
    const requestedNumber = Number(formatEth(requested));

    if (
        !Number.isFinite(collectedNumber) ||
        !Number.isFinite(requestedNumber) ||
        requestedNumber <= 0
    ) {
        return 0;
    }

    return Math.min(
        100,
        Math.max(
            0,
            (collectedNumber / requestedNumber) * 100
        )
    );
}


// =========================================================
// 1. СТАТИСТИКА ОБЩЕГО ФОНДА
// =========================================================

async function loadPoolStats() {
    try {
        requireContract(
            treasuryContract,
            "RescueTreasury"
        );

        requireMethod(
            treasuryContract,
            "totalDonated",
            "RescueTreasury"
        );

        requireMethod(
            treasuryContract,
            "totalReserved",
            "RescueTreasury"
        );

        requireMethod(
            treasuryContract,
            "totalSpent",
            "RescueTreasury"
        );

        requireMethod(
            treasuryContract,
            "getAvailableBalance",
            "RescueTreasury"
        );

        const [
            donated,
            reserved,
            spent,
            available
        ] = await Promise.all([
            treasuryContract.totalDonated(),
            treasuryContract.totalReserved(),
            treasuryContract.totalSpent(),
            treasuryContract.getAvailableBalance()
        ]);

        const donatedElement = document.getElementById(
            "statDonated"
        );

        const availableElement = document.getElementById(
            "statAvailable"
        );

        const reservedElement = document.getElementById(
            "statReserved"
        );

        const spentElement = document.getElementById(
            "statSpent"
        );

        if (donatedElement) {
            donatedElement.textContent =
                `${formatEth(donated)} ETH`;
        }

        if (availableElement) {
            availableElement.textContent =
                `${formatEth(available)} ETH`;
        }

        if (reservedElement) {
            reservedElement.textContent =
                `${formatEth(reserved)} ETH`;
        }

        if (spentElement) {
            spentElement.textContent =
                `${formatEth(spent)} ETH`;
        }

    } catch (err) {
        console.error(
            "Ошибка загрузки статистики фонда:",
            err
        );
    }
}


// =========================================================
// 2. СТАТИСТИКА ЦЕЛЕВЫХ ПОЖЕРТВОВАНИЙ
// =========================================================

async function loadTargetDonationStats() {
    const targetElement = document.getElementById(
        "statTargetDonated"
    );

    if (!targetElement) return;

    try {
        requireContract(
            treasuryContract,
            "RescueTreasury"
        );

        requireMethod(
            treasuryContract,
            "totalTargetDonations",
            "RescueTreasury"
        );

        const total =
            await treasuryContract.totalTargetDonations();

        targetElement.textContent =
            `${formatEth(total)} ETH`;

    } catch (err) {
        console.error(
            "Ошибка загрузки статистики целевых пожертвований:",
            err
        );

        targetElement.textContent =
            "Недоступно";
    }
}


// =========================================================
// 3. ПОЖЕРТВОВАНИЕ В ОБЩИЙ ФОНД
// =========================================================

async function donateToPool() {

    if (!isWalletConnected()) {
        alert("Сначала подключите MetaMask!");
        return;
    }

    try {
        requireMethod(
            contract,
            "donate",
            "RescueDAO"
        );
    } catch (err) {
        alert(err.message);
        return;
    }

    const amountInput = document.getElementById(
        "donateAmount"
    );

    if (!amountInput) {
        alert("Не найдено поле суммы пожертвования.");
        return;
    }

    const val = amountInput.value.trim();

    if (!isValidPositiveAmount(val)) {
        alert("Введите корректную сумму больше 0 ETH.");
        return;
    }

    try {
        const amountWei = ethers.parseEther(val);

        /*
         * Пожертвование отправляется в RescueDAO.
         * Контракт перенаправляет средства в RescueTreasury.
         */

        const tx = await contract.donate({
            value: amountWei
        });

        alert(
            "Пожертвование отправлено! " +
            "Ожидаем подтверждения транзакции..."
        );

        const receipt = await tx.wait();

        checkTransactionReceipt(
            receipt,
            "Транзакция пожертвования не подтверждена."
        );

        alert(
            "Спасибо! Средства зачислены в общий фонд RescueDAO."
        );

        amountInput.value = "";

        await Promise.all([
            loadPoolStats(),
            loadTargetDonationStats()
        ]);

    } catch (err) {
        console.error(
            "Ошибка пожертвования:",
            err
        );

        alert(
            "Ошибка пожертвования: " +
            getErrorMessage(err)
        );
    }
}


// =========================================================
// 4. СОЗДАНИЕ ЗАЯВКИ
// =========================================================


async function submitAidRequest(event) {

    // Не допускаем стандартную отправку HTML-формы,
    // которая может перезагрузить страницу во время асинхронного обработчика.
    if (event && typeof event.preventDefault === "function") {
        event.preventDefault();
    }

    if (!isWalletConnected()) {
        alert("Подключите MetaMask!");
        return;
    }

    try {
        requireMethod(
            contract,
            "createAidRequest",
            "RescueDAO"
        );
    } catch (err) {
        alert(err.message);
        return;
    }

    if (
        typeof userRoles === "undefined" ||
        !userRoles ||
        !userRoles.isMember
    ) {
        alert(
            "Создавать заявки могут только зарегистрированные участники DAO."
        );
        return;
    }

    const name = getElement("reqAnimalName").value.trim();
    const desc = getElement("reqDescription").value.trim();
    const amountEth = getElement("reqAmount").value.trim();

    const fileInput = document.getElementById("reqEvidenceFile");
    const photoInput = document.getElementById("reqPhotoFile");
    const evidenceFile = fileInput?.files?.[0];
    const photoFile = photoInput?.files?.[0];

    if (!name) {
        alert("Укажите имя животного.");
        return;
    }

    if (!desc) {
        alert("Укажите описание проблемы и лечения.");
        return;
    }

    if (!evidenceFile) {
        alert(
            "Для создания заявки нужен подтверждающий документ. " +
            "Контракт требует непустой URI и ненулевой хэш."
        );
        return;
    }

    if (!isValidPositiveAmount(amountEth)) {
        alert("Введите корректную сумму заявки.");
        return;
    }

    let draft = null;
    let pendingLink = null;
    let tx = null;
    let metadataLinked = false;
    let submissionStarted = false;

    try {
        // ШАГ 1. Начало создания заявки.
        recordCreationStage("draft:upload-start", {
            animalName: name,
            photoName: photoFile?.name || null,
            documentName: evidenceFile.name
        });

        setCreationStatus("Подготавливаем документы заявки...");

        // ШАГ 2. Вычисление хэша документа.
        const docHash = await calculateRequestHash(evidenceFile);

        if (!docHash || docHash === ethers.ZeroHash) {
            throw new Error("Не удалось сформировать хэш документа.");
        }

        // ШАГ 3. Подготовка суммы.
        const requestedAmount = ethers.parseEther(amountEth);

        // ШАГ 4. Загрузка черновика на backend.
        const draftFormData = new FormData();
        draftFormData.append("animalName", name);
        draftFormData.append("fullStory", desc);
        draftFormData.append("requestedAmount", amountEth);
        draftFormData.append("shelterName", "Приют-партнёр");

        if (photoFile) {
            draftFormData.append("photo", photoFile);
        }

        draftFormData.append("document", evidenceFile);

        const draftResponse = await fetch(
            `${API_URL}/drafts`,
            {
                method: "POST",
                body: draftFormData
            }
        );

        if (!draftResponse.ok) {
            const errorText = await draftResponse.text();
            throw new Error(
                `Ошибка backend (${draftResponse.status}): ${errorText}`
            );
        }

        const draftResult = await draftResponse.json();

        if (
            !draftResult.success ||
            !draftResult.draft ||
            !draftResult.draft.id ||
            !draftResult.draft.docUrl
        ) {
            throw new Error(
                "Backend не вернул данные загруженного документа."
            );
        }

        draft = draftResult.draft;

        recordCreationStage("draft:created", {
            draftId: draft.id,
            photoUrl: draft.photoUrl || "",
            docUrl: draft.docUrl || ""
        });

        setCreationStatus(
            "Черновик создан. Подтвердите транзакцию в MetaMask."
        );

        const evidenceURI = String(draft.docUrl);
        const uriField = document.getElementById("reqEvidenceUri");

        if (uriField) {
            uriField.value = evidenceURI;
        }

        // ШАГ 5. До отправки транзакции сохраняем данные,
        // необходимые для восстановления связи после перезагрузки.
        let preChainKey = null;

        try {
            preChainKey = await getChainKey();
        } catch (chainKeyBeforeTxError) {
            recordCreationStage("chain-key:pre-tx-error", {
                draftId: draft.id,
                error: String(
                    chainKeyBeforeTxError?.message || chainKeyBeforeTxError
                )
            });
        }

        if (!userAddress) {
            throw new Error(
                "Не удалось определить адрес отправителя кошелька. Транзакция не отправлена."
            );
        }

        pendingLink = {
            draftId: draft.id,
            animalName: name,
            evidenceURI,
            photoUrl: draft.photoUrl || "",
            docUrl: draft.docUrl || evidenceURI,
            chainKey: preChainKey,
            sender: userAddress,
            requestId: null,
            transactionHash: null,
            status: "sending",
            createdAt: new Date().toISOString()
        };

        // Критически важно: не отправляем транзакцию, пока
        // предварительная запись не сохранена и не прочитана обратно.
        const pendingPrepared = rememberPendingLink(pendingLink);

        recordCreationStage("pending:prepared", {
            draftId: draft.id,
            pendingStored: pendingPrepared,
            chainKeyPresent: Boolean(preChainKey),
            chainKeyLength: preChainKey ? preChainKey.length : 0,
            senderPresent: Boolean(userAddress)
        });

        if (!pendingPrepared) {
            throw new Error(
                "Не удалось проверить сохранение данных заявки. Транзакция не отправлена."
            );
        }

        beginAidSubmission();
        submissionStarted = true;

        // ШАГ 6. Отправка транзакции создания заявки.
        recordCreationStage("wallet:request-start", {
            draftId: draft.id,
            animalName: name,
            amount: amountEth
        });

        tx = await contract.createAidRequest(
            name,
            desc,
            evidenceURI,
            docHash,
            requestedAmount
        );

        if (!tx || !tx.hash) {
            throw new Error("Кошелёк не вернул хеш транзакции.");
        }

        // ШАГ 7. Сразу сохраняем transactionHash.
        pendingLink.transactionHash = tx.hash;
        pendingLink.status = "transaction_sent";

        const pendingStored = rememberPendingLink(pendingLink);

        recordCreationStage("wallet:tx-sent", {
            draftId: draft.id,
            txHash: tx.hash,
            pendingStored,
            chainKeyPresent: Boolean(pendingLink.chainKey),
            chainKeyLength: pendingLink.chainKey
                ? pendingLink.chainKey.length
                : 0
        });

        if (!pendingStored) {
            // Здесь транзакция уже отправлена. Не скрываем это:
            // предварительная запись без txHash всё ещё позволяет
            // попробовать найти on-chain заявку по evidenceURI + sender.
            recordCreationStage("pending:storage-failed", {
                draftId: draft.id,
                txHash: tx.hash
            });

            console.error(
                "Не удалось обновить pendingLink после отправки транзакции.",
                pendingLink
            );
        }

        // ШАГ 8. Уточняем chainKey, не прерывая ожидание receipt
        // при временной ошибке получения идентификатора сети.
        try {
            const currentChainKey = await getChainKey();

            if (currentChainKey) {
                pendingLink.chainKey = currentChainKey;
                rememberPendingLink(pendingLink);
            }

            recordCreationStage("chain-key:resolved", {
                draftId: draft.id,
                chainKeyPresent: Boolean(currentChainKey),
                chainKeyLength: currentChainKey
                    ? currentChainKey.length
                    : 0
            });

        } catch (chainKeyError) {
            recordCreationStage("chain-key:error", {
                draftId: draft.id,
                error: String(chainKeyError?.message || chainKeyError)
            });

            console.error("Ошибка получения chainKey:", chainKeyError);
        }

        // ШАГ 9. Ожидание подтверждения транзакции.
        setCreationStatus(
            "Транзакция отправлена. Ожидаем подтверждения..."
        );

        recordCreationStage("wallet:waiting-receipt", {
            draftId: draft.id,
            txHash: tx.hash
        });

        const receipt = await tx.wait();

        checkTransactionReceipt(
            receipt,
            "Транзакция создания заявки не подтверждена."
        );

        recordCreationStage("wallet:confirmed", {
            draftId: draft.id,
            txHash: receipt.hash,
            blockNumber: receipt.blockNumber,
            status: Number(receipt.status)
        });

        setCreationStatus(
            "Транзакция подтверждена. Определяем ID заявки..."
        );

        // ШАГ 10. Получение ID заявки из события контракта.
        const newId = getCreatedRequestId(receipt);

        pendingLink.requestId = newId ? String(newId) : null;
        pendingLink.status = newId
            ? "request_id_ready"
            : "request_id_missing";

        rememberPendingLink(pendingLink);

        recordCreationStage(
            newId ? "request-id:extracted" : "request-id:failed",
            {
                draftId: draft.id,
                requestId: newId,
                txHash: receipt.hash
            }
        );

        if (!newId) {
            setCreationStatus(
                "Транзакция подтверждена, но ID заявки не удалось определить. Данные сохранены."
            );

            alert(
                "Заявка создана в блокчейне, но ID не найден.\n\n" +
                `Draft ID: ${draft.id}\n` +
                `Транзакция: ${receipt.hash}\n\n` +
                "Связь сохранена для последующего восстановления."
            );

            return;
        }

        // ШАГ 11. Привязка черновика к заявке и GET-верификация.
        recordCreationStage("link:start", {
            draftId: draft.id,
            requestId: pendingLink.requestId,
            transactionHash: pendingLink.transactionHash
        });

        setCreationStatus(
            "Привязываем фотографии и документы к заявке..."
        );

        try {
            await linkDraftToRequest(pendingLink);

            // Удаляем pending только после успешной GET-верификации.
            forgetPendingLink(draft.id);
            metadataLinked = true;

            recordCreationStage("link:success", {
                draftId: draft.id,
                requestId: pendingLink.requestId
            });

            setCreationStatus(
                "Заявка создана и привязана к черновику."
            );

        } catch (linkErr) {
            recordCreationStage("link:error", {
                draftId: draft.id,
                requestId: pendingLink.requestId,
                error: String(linkErr?.message || linkErr)
            });

            console.error("Не удалось привязать черновик:", linkErr);

            setCreationStatus(
                "Заявка создана, но привязка не удалась. Повторим её при следующей загрузке страницы."
            );
        }

        // ШАГ 12. Обновление списка заявок.
        if (metadataLinked) {
            await loadAllRequests();

            recordCreationStage("list:refreshed", {
                draftId: draft.id,
                requestId: pendingLink.requestId
            });

            setCreationStatus(
                "Заявка успешно создана. Все материалы привязаны."
            );

            alert(
                `Заявка #${newId} успешно создана и отправлена на проверку!\n\n` +
                "Фотография и документы привязаны к заявке."
            );

            // Обновляем страницу только после подтверждения
            // пользователем итогового диалогового окна.
            endAidSubmission();
            window.location.reload();

        } else {
            alert(
                `Заявка #${newId} создана в блокчейне.\n\n` +
                "Не удалось завершить привязку метаданных.\n" +
                `Draft ID: ${draft.id}\n` +
                `Транзакция: ${receipt.hash}\n\n` +
                "Данные сохранены для повторной попытки."
            );
        }

    } catch (err) {
        recordCreationStage("creation:error", {
            draftId: draft?.id || null,
            txHash: tx?.hash || null,
            error: String(err?.message || err)
        });

        console.error("Ошибка создания заявки:", err);

        setCreationStatus(
            "Ошибка создания заявки: " + getErrorMessage(err)
        );

        alert(
            "Ошибка создания заявки: " +
            getErrorMessage(err) +
            (tx?.hash ? `\\n\\nХеш транзакции: ${tx.hash}` : "")
        );
    } finally {
        if (submissionStarted) {
            endAidSubmission();
        }
    }
}


// =========================================================
// 5. ЗАГРУЗКА ВСЕХ ЗАЯВОК
// =========================================================

async function loadAllRequests() {

    const grid = document.getElementById(
        "requestsGrid"
    );

    if (!grid) {
        console.error(
            "Не найден элемент requestsGrid."
        );

        return;
    }

    try {

        // -------------------------------------------------
        // Проверка RescueDAOView
        // -------------------------------------------------

        requireMethod(
            daoViewContract,
            "getRequestCount",
            "RescueDAOView"
        );

        requireMethod(
            daoViewContract,
            "getAidRequestInfo",
            "RescueDAOView"
        );

        requireMethod(
            daoViewContract,
            "getAidRequestStats",
            "RescueDAOView"
        );

        // -------------------------------------------------
        // Получение количества заявок
        // -------------------------------------------------

        const count = Number(
            await daoViewContract.getRequestCount()
        );

        if (!Number.isInteger(count) || count < 0) {
            throw new Error(
                "RescueDAOView вернул некорректное количество заявок."
            );
        }

        if (count === 0) {
            grid.innerHTML =
                "<p>Заявок пока нет. Создайте первую заявку выше!</p>";

            return;
        }

        grid.innerHTML = "";

        const currentChainKey = await getChainKey();

        // -------------------------------------------------
        // Отображение от новых заявок к старым
        // -------------------------------------------------

        for (let i = count; i >= 1; i--) {

            // ---------------------------------------------
            // Получение данных из RescueDAOView
            // ---------------------------------------------

            const [info, stats] = await Promise.all([
                daoViewContract.getAidRequestInfo(i),
                daoViewContract.getAidRequestStats(i)
            ]);

            // ---------------------------------------------
            // Получение дополнительных данных с backend
            // ---------------------------------------------

            let meta = {
                photoUrl: ""
            };

            try {
                const res = await fetch(
                    `${API_URL}/requests/${i}?chainKey=` +
                    encodeURIComponent(currentChainKey || ""),
                    { cache: "no-store" }
                );

                if (res.ok) {
                    const responseData =
                        await res.json();

                    meta =
                        responseData.data || responseData;
                }

            } catch (apiErr) {
                console.warn(
                    `Не удалось загрузить медиафайлы заявки #${i}:`,
                    apiErr
                );
            }

            // ---------------------------------------------
            // Подготовка изображения
            // ---------------------------------------------

            const safePhotoUrl = safeMediaUrl(
                meta.photoUrl
            );

            let imgTag = `
                <div class="home-photo-placeholder">
                    🐾
                </div>
            `;

            if (safePhotoUrl) {
                imgTag = `
                    <img
                        src="${escapeHtml(safePhotoUrl)}"
                        alt="${escapeHtml(info.animalName)}"
                        loading="lazy"
                        onload="if (this.nextElementSibling) this.nextElementSibling.style.display='none';"
                        onerror="this.style.display='none'; if (this.nextElementSibling) this.nextElementSibling.style.display='flex';"
                        style="
                            width:100%;
                            height:180px;
                            object-fit:cover;
                            border-radius:0.65rem;
                            margin-bottom:0.75rem;
                        "
                    >

                    <div
                        class="home-photo-placeholder"
                        style="display:none;"
                    >
                        🐾
                    </div>
                `;
            }

            // ---------------------------------------------
            // Подготовка статуса
            // ---------------------------------------------

            const statusObj = getRequestStatus(
                stats.status
            );

            const statusNum = Number(stats.status);

            // ---------------------------------------------
            // Форматирование числовых данных
            // ---------------------------------------------

            const reqEth = formatEth(
                stats.requestedAmount
            );

            const relEth = formatEth(
                stats.releasedAmount
            );

            const completedMilestones =
                stats.completedMilestones.toString();

            const milestoneCount =
                stats.milestoneCount.toString();

            // ---------------------------------------------
            // Получение целевых пожертвований
            // ---------------------------------------------

            /*
             * requestDonations:
             * общая сумма целевых пожертвований, поступивших
             * на заявку за всё время.
             *
             * getAvailableRequestDonations:
             * целевые средства, которые ещё доступны
             * для резервирования по этапам.
             *
             * После резервирования доступная сумма уменьшается,
             * но общая сумма пожертвований остаётся прежней.
             */

            let targetDonatedWei = 0n;

            let availableTargetWei = 0n;

            let targetFundingAvailable = false;

            let availableTargetFundingAvailable = false;

            try {
                requireContract(
                    treasuryContract,
                    "RescueTreasury"
                );

                if (
                    typeof treasuryContract.requestDonations === "function"
                ) {
                    targetDonatedWei =
                        toBigIntSafe(
                            await treasuryContract.requestDonations(i)
                        );

                    targetFundingAvailable = true;
                }

            } catch (targetErr) {
                console.warn(
                    `Не удалось получить общую сумму целевых пожертвований заявки #${i}:`,
                    targetErr
                );
            }

            try {
                if (
                    treasuryContract &&
                    typeof treasuryContract.getAvailableRequestDonations === "function"
                ) {
                    availableTargetWei =
                        toBigIntSafe(
                            await treasuryContract.getAvailableRequestDonations(i)
                        );

                    availableTargetFundingAvailable = true;
                }

            } catch (availableErr) {
                console.warn(
                    `Не удалось получить доступные целевые средства заявки #${i}:`,
                    availableErr
                );
            }

            // ---------------------------------------------
            // Расчёт прогресса целевого финансирования
            // ---------------------------------------------

            const targetFundingPercent =
                targetFundingAvailable
                    ? calculateFundingPercent(
                        targetDonatedWei,
                        stats.requestedAmount
                    )
                    : 0;

            // ---------------------------------------------
            // Формирование блока целевого финансирования
            // ---------------------------------------------

            let targetFundingHtml = "";

            if (
                targetFundingAvailable ||
                availableTargetFundingAvailable
            ) {

                let collectedHtml = "";

                if (targetFundingAvailable) {
                    collectedHtml = `
                        <div
                            class="row-between"
                            style="
                                gap:0.5rem;
                                margin-bottom:0.35rem;
                            "
                        >
                            <span>
                                Всего собрано адресно:
                            </span>

                            <strong style="color:var(--text-main);">
                                ${formatEth(targetDonatedWei)}
                                /
                                ${reqEth} ETH
                            </strong>
                        </div>

                        <div
                            role="progressbar"
                            aria-label="Прогресс целевого финансирования заявки"
                            aria-valuemin="0"
                            aria-valuemax="100"
                            aria-valuenow="${targetFundingPercent.toFixed(1)}"
                            style="
                                width:100%;
                                height:8px;
                                overflow:hidden;
                                background:#e2e8f0;
                                border-radius:999px;
                            "
                        >
                            <div
                                style="
                                    width:${targetFundingPercent.toFixed(2)}%;
                                    height:100%;
                                    background:var(--primary);
                                    border-radius:999px;
                                    transition:width 0.25s ease;
                                "
                            ></div>
                        </div>

                        <div
                            style="
                                font-size:0.78rem;
                                color:var(--text-muted);
                                margin-top:0.3rem;
                            "
                        >
                            Собрано:
                            ${targetFundingPercent.toFixed(1)}%
                            от запрошенной суммы
                        </div>
                    `;
                }

                let availableHtml = "";

                if (availableTargetFundingAvailable) {
                    availableHtml = `
                        <div
                            class="row-between"
                            style="
                                gap:0.5rem;
                                margin-top:0.55rem;
                            "
                        >
                            <span>
                                Доступно для резервирования:
                            </span>

                            <strong style="color:var(--text-main);">
                                ${formatEth(availableTargetWei)} ETH
                            </strong>
                        </div>
                    `;
                }

                targetFundingHtml = `
                    <div style="margin-top:0.85rem;">

                        ${collectedHtml}

                        ${availableHtml}

                    </div>
                `;

            } else {
                targetFundingHtml = `
                    <div
                        style="
                            margin-top:0.75rem;
                            font-size:0.82rem;
                            color:var(--text-muted);
                        "
                    >
                        Статистика целевых пожертвований временно недоступна.
                    </div>
                `;
            }

            // ---------------------------------------------
            // Дополнительное пояснение статуса
            // ---------------------------------------------

            let statusDescription = "";

            switch (statusNum) {

                // -----------------------------------------
                // 0 — UnderReview
                // -----------------------------------------

                case 0:
                    statusDescription = `
                        <div
                            style="
                                margin-top:0.75rem;
                                padding:0.65rem;
                                border-radius:0.5rem;
                                background:#fef3c7;
                                color:#92400e;
                                font-size:0.85rem;
                            "
                        >
                            Заявка находится на проверке администрацией DAO.
                            После проверки администратор сможет одобрить
                            и опубликовать её либо отклонить.
                        </div>
                    `;
                    break;

                // -----------------------------------------
                // 1 — ChangesRequested
                // -----------------------------------------

                case 1:
                    statusDescription = `
                        <div
                            style="
                                margin-top:0.75rem;
                                padding:0.65rem;
                                border-radius:0.5rem;
                                background:#fef3c7;
                                color:#92400e;
                                font-size:0.85rem;
                            "
                        >
                            Для заявки требуются изменения.
                            Заявитель может исправить данные и повторно
                            отправить заявку на проверку администрации.
                        </div>
                    `;
                    break;

                // -----------------------------------------
                // 2 — Approved
                // -----------------------------------------

                case 2:
                    statusDescription = `
                        <div
                            style="
                                margin-top:0.75rem;
                                padding:0.65rem;
                                border-radius:0.5rem;
                                background:#dcfce7;
                                color:#166534;
                                font-size:0.85rem;
                            "
                        >
                            Заявка одобрена и опубликована администрацией DAO.

                            Это означает, что для неё разрешено финансирование,
                            но не означает, что вся запрошенная сумма уже собрана.

                            Целевые пожертвования могут поступать напрямую
                            на эту заявку. Средства общего фонда также могут
                            использоваться для покрытия нехватки финансирования
                            отдельных этапов.

                            Выплаты производятся поэтапно после предоставления
                            подтверждающих материалов и одобрения не менее
                            двух из трёх валидаторов.
                        </div>
                    `;
                    break;

                // -----------------------------------------
                // 3 — Rejected
                // -----------------------------------------

                case 3:
                    statusDescription = `
                        <div
                            style="
                                margin-top:0.75rem;
                                padding:0.65rem;
                                border-radius:0.5rem;
                                background:#fee2e2;
                                color:#991b1b;
                                font-size:0.85rem;
                            "
                        >
                            Заявка отклонена администрацией DAO.
                            Финансирование по ней не осуществляется.
                        </div>
                    `;
                    break;

                // -----------------------------------------
                // 4 — Completed
                // -----------------------------------------

                case 4:
                    statusDescription = `
                        <div
                            style="
                                margin-top:0.75rem;
                                padding:0.65rem;
                                border-radius:0.5rem;
                                background:#dcfce7;
                                color:#166534;
                                font-size:0.85rem;
                            "
                        >
                            Все этапы заявки завершены.
                            Подтверждающие материалы проверены валидаторами,
                            а выплаты по предусмотренным этапам произведены.
                        </div>
                    `;
                    break;

                // -----------------------------------------
                // 5 — Cancelled
                // -----------------------------------------

                case 5:
                    statusDescription = `
                        <div
                            style="
                                margin-top:0.75rem;
                                padding:0.65rem;
                                border-radius:0.5rem;
                                background:#f1f5f9;
                                color:#475569;
                                font-size:0.85rem;
                            "
                        >
                            Заявка отменена.
                            Дальнейшее финансирование и выполнение её этапов
                            не осуществляется.
                        </div>
                    `;
                    break;
            }

            // ---------------------------------------------
            // Подготовка текста
            // ---------------------------------------------

            const animalName =
                escapeHtml(info.animalName);

            const description =
                escapeHtml(info.description);

            const statusText =
                escapeHtml(statusObj.text);

            const statusClass =
                escapeHtml(statusObj.cls);

            // ---------------------------------------------
            // Формирование карточки заявки
            // ---------------------------------------------

            const card = document.createElement("div");

            card.className = "card";

            card.innerHTML = `
                <div class="home-card-body">

                    ${imgTag}

                    <div
                        class="row-between"
                        style="margin-bottom:0.75rem;"
                    >

                        <strong style="font-size:1.2rem;">
                            #${i} · ${animalName}
                        </strong>

                        <span class="badge ${statusClass}">
                            ${statusText}
                        </span>

                    </div>

                    <p
                        class="home-card-description"
                        style="
                            font-size:0.92rem;
                            color:#334155;
                            margin-bottom:0.9rem;
                            white-space:pre-wrap;
                        "
                    >${description}</p>

                    <div
                        style="
                            font-size:0.85rem;
                            color:var(--text-muted);
                            display:flex;
                            flex-direction:column;
                            gap:0.25rem;
                        "
                    >

                        <div>
                            Запрошено:

                            <strong style="color:var(--text-main);">
                                ${reqEth} ETH
                            </strong>

                            (Выплачено: ${relEth} ETH)
                        </div>

                        ${targetFundingHtml}

                        <div style="margin-top:0.5rem;">
                            Этапов:

                            <strong>
                                ${completedMilestones}
                                из
                                ${milestoneCount}
                            </strong>
                        </div>

                    </div>

                    ${statusDescription}

                </div>

                <a
                    href="request.html?id=${i}"
                    class="btn btn-dark"
                    style="
                        width:100%;
                        margin-top:1rem;
                    "
                >
                    Открыть заявку / Паспорт
                </a>
            `;

            grid.appendChild(card);
        }

    } catch (err) {
        console.error(
            "Ошибка загрузки заявок:",
            err
        );

        grid.innerHTML = `
            <div class="box">

                <p style="color:var(--danger);">
                    Не удалось загрузить заявки из блокчейна.
                </p>

                <p
                    style="
                        font-size:0.85rem;
                        color:var(--text-muted);
                        margin-top:0.5rem;
                    "
                >
                    Проверьте адрес RescueDAOView, ABI контракта,
                    подключение к Geth и доступность RPC-узла.
                </p>

                <p
                    style="
                        font-size:0.8rem;
                        color:var(--text-muted);
                        margin-top:0.5rem;
                    "
                >
                    ${escapeHtml(getErrorMessage(err))}
                </p>

            </div>
        `;
    }
}
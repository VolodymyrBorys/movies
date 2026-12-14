# Movies — огляд системи: що зроблено, як і чому це працює

_Написано 2026-12-14 (сесія 44). Пояснювальний документ, а не джерело істини: код і `docs/progress/<topic>.md` — авторитет; тут посилання на них. Цифри — з вимірів, записаних у тих файлах (здебільшого прогони owner'а); гіпотези позначені явно._

Зміст: 1 Карта · 2 Функціонал і бізнес-логіка · 3 Шлях читання · 4 Шлях запису · 5 Outbox / CDC · 6 Live-оновлення · 7 PostgreSQL і репліки · 8 Redis · 9 RabbitMQ і worker · 10 RAG і агент · 11 Auth · 12 Observability · 13 Навантаження · 14 Kubernetes, edge, IaC, CI · 15 Таблиця відмов · 16 Що не перевірено

---

## 1. Карта системи

```
 Browser (Angular UI, web/)                k6 / CLI / MCP client
        │ HTTPS                                   │
        ▼                                         ▼
 Envoy Gateway (kind) ── TLS, timeouts per route class, retries only on reads, local rate limit
        │
        ▼
 API process ×N (src/server.ts) ──────────────┬───────────────▶ PostgreSQL primary (source of truth)
   Express 5, Zod, pino, prom-client, OTel     │                 PostgreSQL replica (streaming, reads)
   + cache-invalidation outbox handler         ├───────────────▶ Redis (cache, rate limiter, streams)
   + board SSE hub                             ├───────────────▶ Qdrant (vectors) / Ollama (embeddings, LLM)
                                               │
 Worker process (src/worker.ts) ───────────────┼───────────────▶ RabbitMQ (exchange movies.events)
   outbox relay, review consumer, document     │
   ingestion, retention / reconciliation loops └── same PG / Redis / Qdrant / Ollama

 Observability: Prometheus + Alertmanager + Grafana, OTel Collector → Tempo (traces),
                Elasticsearch (logs), exporters for PG / Redis / RabbitMQ / Envoy.
```

**Чому два процеси.** API відповідає користувачу і не повинна чекати брокера чи LLM. Усе повільне й ненадійне (публікація в RabbitMQ, генерація рецензій, індексація документів) живе у worker'і. API ніколи не підключається до брокера: вона лише пише намір у таблицю (outbox), а доставку робить worker (розділ 5).

**Принцип:** PostgreSQL — єдине джерело істини. Redis, Qdrant, RabbitMQ — похідні або транспорт; їх втрата не повинна втрачати дані, лише погіршувати швидкість/свіжість.

---

## 2. Функціонал і бізнес-логіка

### Фільми (`src/modules/movies/`, `src/routes/movies.ts`)

| Endpoint | Що робить | Хто |
| --- | --- | --- |
| `GET /v1/movies` | keyset-список `{id, title, status, version}` | публічно |
| `GET /v1/movies?status=…&sort=rank` | сторінка колонки дошки (board) | публічно |
| `GET /v1/movies/:id` | деталі, `ETag` = version | публічно |
| `POST /v1/movies` | створення | admin |
| `PATCH /v1/movies/:id` | зміна полів / статусу / позиції на дошці (`position: {aboveId, belowId}`) | admin |
| `DELETE /v1/movies/:id` | видалення | admin |

Бізнес-правила, які тримає система:

- **Статус** ∈ `draft | published | archived` (`MOVIE_STATUSES` = CHECK `movies_status_valid` у БД — інваріант двічі: у Zod і в БД).
- **Версія = ETag.** Кожен запис у `movies` інкрементує `version`. `PATCH` з `If-Match` → 412 при розбіжності. Це **optimistic concurrency**: два адміни, що редагують одну картку, не перезапишуть один одного мовчки (lost update). Чому не блокування: людина може тримати форму відкритою хвилинами — тримати row lock весь цей час неможливо.
- **Idempotency-Key** (P10.7) на POST/PATCH/DELETE: таблиця `idempotency_keys`, PK `(user_id, key)`. Ключ захоплюється **першим statement'ом тієї ж транзакції**, що робить запис, і результат 2xx зберігається до COMMIT. Повтор → той самий відповідь з `Idempotent-Replayed: true`; той самий ключ з іншим тілом → 422; паралельний дубль чекає ≤ `lock_timeout` → 503. Навіщо: клієнт, що не отримав відповідь (таймаут, обрив), не знає чи запис відбувся; повтор без ключа створив би дублікат. UI робить 2 автоматичні повтори з тим самим ключем.
- **Дошка (board, Jira-подібні колонки).** Колонка = статус, порядок = `rank numeric` (зростання = верх). Переміщення картки = одна зміна рядка: `rank` = середина між сусідами (`(a+b)*0.5`, точна арифметика `numeric`, без перенумерації). Сервер сам рахує rank з `aboveId/belowId` за поточними даними БД; неможлива позиція (сусіди вже не поруч) → 409 `POSITION_CONFLICT`, а не тихо неправильний порядок. Нова картка / зміна статусу → верх колонки (`-epoch`). Деталі й прийняті слабкості: `docs/progress/postgres.md` → "Board rank".

### Рецензії (асинхронно, P5)

`POST /v1/movies/:id/review` → у **одній транзакції**: рядок `review_jobs` + повідомлення `review.requested` у `message_outbox` → 202 з id job'а. Якщо для цієї версії фільму рецензія вже є → 200. Worker генерує текст (локальний Ollama `qwen3:8b` за замовчуванням) і пише результат у `review_jobs`. UI: `GET /v1/review-jobs/:id` (polling) або `GET /v1/review-events/:id` (SSE з живим текстом, розділ 6).

Чому асинхронно: генерація триває секунди–хвилини і може падати; синхронний HTTP-запит тримав би з'єднання, таймаутився на edge і повторювався б клієнтом (подвійна оплата/навантаження).

### RAG і агент (P7–P8, розділ 10)

`POST /v1/knowledge-base/search` (публічно), `POST /v1/rag/answer` (viewer+, rate-limited), `POST /v1/agent/ask` і `/ask/stream` (viewer+, агент з трьома read-only інструментами). MCP-сервер `npm run mcp` дає ті самі інструменти зовнішньому клієнту.

### UI (`web/`, P13)

Angular 22: список (keyset), деталі, редагування з `If-Match` і обробкою 412, дошка з drag & drop і живими оновленнями, екран рецензії, екран Ask (агент зі стрімінгом). У kind — nginx зі строгим CSP за Envoy.

---

## 3. Шлях читання (`GET /v1/movies`)

```
request → Zod (cursor, limit) → Redis: movies:list:version → key movies:v2:list:<version>:<cursor>:<limit>
   hit  → відповідь з кешу
   miss → PostgreSQL PRIMARY (keyset: WHERE (created_at, id) > cursor ORDER BY … LIMIT n) → SET з TTL → відповідь
   Redis недоступний → PostgreSQL REPLICA (сторінка не кешується) → відповідь
```

**Keyset pagination, а не OFFSET.** `OFFSET 500000` змушує PG прочитати і викинути 500 000 рядків; keyset (`(created_at, id) > (…)` по індексу `movies_created_at_id_asc_idx`) читає лише потрібну сторінку — сталий час на будь-якій глибині (1M рядків у seed). `id` як tie-breaker дає повний порядок; курсор зберігає мікросекунди (JS `Date` їх губить, тому дати форматуються в SQL).

**Кеш з version key, а не видалення ключів.** Будь-який запис фільму міняє одну сторінку невідомо де, тож інвалідувати конкретні ключі неможливо. Натомість ключ сторінки містить версію; запис → нова версія (`SET movies:list:version <uuid>`) → усі старі сторінки стають недосяжними і самі вмирають за TTL (≤ ~75 с). Одна операція інвалідує все.

**Чому кешована сторінка читається з primary, а не з репліки (P3.6).** Репліка відстає. Якщо закешувати застарілу сторінку з репліки, застарілість живе весь TTL — у drill'і список показував старі дані 71 с після успішного запису. Після зміни: 0 с. Репліка використовується лише коли кешу все одно немає (Redis down) — тоді вона знімає навантаження з primary, а застарілість обмежена лагом реплікації (мілісекунди), не TTL.

**`GET /v1/movies/:id` завжди з primary**: це read-after-write сторінка (після PATCH UI одразу читає деталі).

**Захист від "воскресіння" кешу (P4.5).** Redis після падіння відновлюється з RDB-snapshot зі старою версією і старими сторінками → список віддавав дані до запису 61 с. Рішення: на кожен `ready` (connect/reconnect) API ставить нову версію. Ціна — один miss на гарячий ключ при кожному reconnect.

**Без захисту від stampede — свідомо (P4.1/P4.2).** Виміряно: після інвалідації 0.07 дублікат-запитів у БД на ключ — дешевше, ніж складність locks/early refresh.

---

## 4. Шлях запису (`PATCH /v1/movies/:id`)

```
Envoy (rule default: 10 s, БЕЗ retries) → protect('admin'): Origin allow-list (CSRF) + session + role
→ Zod → PG.transaction:
     1. claim Idempotency-Key (якщо є)                       ← перший statement
     2. UPDATE movies SET …, version = version + 1 WHERE id = $1 [AND version = $If-Match]
     3. INSERT cache_invalidation_outbox (aggregate_id, …)   ← той самий COMMIT
     4. зберегти результат idempotency
   COMMIT
→ 200 + ETag
   ... ≤ ~1 с потім: outbox handler → нова версія list-кешу → XADD у board stream
```

- `lock_timeout = 500 ms` (P3.5): запит, що чекає чужий row lock, не висить до statement_timeout, а швидко отримує 503 `RESOURCE_LOCKED` + `Retry-After`. Причина: drill показав, що один довгий lock збирав чергу всіх запитів у пулі → пул вичерпаний → падає все API, а не лише цей рядок.
- Помилки БД мапляться типізовано (`fromDatabaseError`): відмова з'єднання → 503 з `Retry-After`, обрив → 503 без нього, statement timeout → 504. До P1.2 зупинений PG давав 500.
- **Чому на edge немає retries для записів (P10.6).** Доведено: Envoy повторив PATCH після таймауту → 3 коміти (додаток не скасовує запит при disconnect). Retries лише на GET; для записів безпечний повтор — тільки з Idempotency-Key.

---

## 5. Outbox — наша "change data capture"

### Проблема: dual write

Після запису в PG треба ще: інвалідувати кеш, повідомити брокер, оновити дошку в браузерах. Якщо робити це **після** COMMIT напряму — процес може впасти між COMMIT і викликом (подія втрачена назавжди). Якщо **до** COMMIT — транзакція може відкотитися, а подія вже пішла (фантомна подія, кеш інвалідовано даремно або, гірше, заповнений старими даними).

### Рішення: transactional outbox

Подія записується в таблицю **в тій самій транзакції**, що й зміна. Атомарність дає сам PG: або є і зміна, і подія, або нічого. Окремий процес читає таблицю й доставляє.

**Чесно про термін:** це не log-based CDC (Debezium читає WAL через logical replication slot). Outbox — "CDC на рівні застосунку". Порівняння:

| | Transactional outbox (у нас) | Log-based CDC (WAL / Debezium) |
| --- | --- | --- |
| Що ловить | лише події, які код явно записав | кожну зміну рядка, навіть з psql |
| Формат події | доменний (`review.requested`, snapshot картки) | сирий рядок до/після |
| Інфраструктура | таблиця + polling | replication slot, Kafka Connect / Debezium |
| Ризик | забули записати подію в коді | slot, що відстав, тримає WAL і заповнює диск |
| Затримка | інтервал polling (1 с) | ~мс |

Обрано outbox: доменні події, нуль нової інфраструктури, механізм видно і можна вивчити. (Ризик slot'а ми бачили окремо на фізичній репліці — алерт `PostgresReplicationSlotRetainingWal`.)

### Два outbox'и

| Таблиця | Хто пише | Хто читає | Куди доставляє |
| --- | --- | --- | --- |
| `cache_invalidation_outbox` | кожен запис фільму | handler **у кожному процесі API** (`src/workers/cache-invalidation.ts`) | Redis: нова версія list-кешу + `XADD movies:board:events` |
| `message_outbox` | review POST, ingestion CLI, reconciliation | relay **у worker'і** (`src/workers/outbox-relay.ts`) | RabbitMQ `movies.events` (topic) |

### Як працює claim (обидва; спрощено, повний SQL — `src/workers/cache-invalidation.ts`)

```sql
WITH candidates AS (
  SELECT id FROM cache_invalidation_outbox
  WHERE processed_at IS NULL AND available_at <= now() AND (lease вільний або прострочений)
  ORDER BY available_at, id       -- порядок часткового індексу: LIMIT зупиняє скан рано (P3.1b)
  FOR UPDATE SKIP LOCKED          -- кілька процесів беруть РІЗНІ рядки, ніхто не чекає
  LIMIT 25
)
UPDATE cache_invalidation_outbox SET locked_by = me, locked_until = now() + 30 s, attempts = attempts + 1
FROM candidates WHERE …  RETURNING …, now() - created_at AS lag_seconds   -- lease
```

- **`SKIP LOCKED`**: N процесів API паралельно розбирають чергу без конфліктів і без координатора.
- **Lease 30 с**: процес впав посеред обробки → через 30 с рядок знову доступний іншим. Звідси **at-least-once**: подія може обробитися двічі → кожен handler ідемпотентний (нова версія кешу двічі — нешкідливо; snapshot картки з `version` двічі — клієнт відкидає старіший/той самий).
- **Retry з exponential backoff + jitter**, потім **dead-letter** (`dead_lettered_at`) — подія, яку не можна обробити, не блокує чергу вічно; алерт `OutboxDeadLetters`.
- **Retention** (P3.1c): worker кожні 10 хв видаляє оброблені рядки старші 7 днів батчами по 1000 (`SKIP LOCKED`), dead-letter і pending не чіпає. Без цього таблиця росте назавжди, а claim-запит повільнішає.
- **Relay у брокер** (P5.3): publisher confirms (брокер підтвердив запис на диск) + `mandatory` (немає черги для routing key → повідомлення повертається, а не зникає). Тільки після confirm рядок позначається як опублікований.
- **Trace context через outbox** (P6.2): у рядок пишеться W3C `traceparent`, relay публікує в цьому контексті → в Tempo видно один trace: HTTP запит → outbox → брокер → worker, навіть через ретраї.

### Reconciliation (P5.4b) — страховка від втрати повідомлення

Повідомлення може зникнути вже після outbox (брокер dead-letter'нув, чергу видалили). Worker раз на 10 хв шукає `review_jobs`, що 15 хв не міняли стан, і заново кладе `review.requested` в outbox; після 3 спроб → `failed`. Тобто "правда" — стан у PG, а брокер лише транспорт, який можна повторити.

---

## 6. Live-оновлення (SSE через Redis Streams)

### Live board (B1–B6)

```
movie write ─(той самий tx)─▶ cache_invalidation_outbox ─(handler, poll 1 s)─▶ XADD movies:board:events
                                                         (snapshot картки + version, MAXLEN ~10000)
API pod: ОДИН блокуючий XREAD (окреме з'єднання) → hub у пам'яті → кожен відкритий SSE
UI: застосовує подію, якщо її version новіша за ту, що на екрані
```

Ключові рішення (детально `docs/progress/ui.md` → "Live board"):

- **Snapshot + version, а не дельта.** Доставка at-least-once і може переставлятись (кілька handler'ів, retries, resume) — snapshot ідемпотентний: застосувати двічі або не по порядку безпечно, клієнт просто відкидає старіше.
- **Чому не `LISTEN/NOTIFY` чи pub/sub після commit.** NOTIFY губиться, поки слухач відключений, і потребує PG-з'єднання на pod. Pub/sub після commit — та сама dual-write проблема. Stream зберігає історію → клієнт після обриву продовжує з `Last-Event-ID`.
- **Один reader на процес.** Навантаження на Redis не росте з кількістю глядачів. Окреме з'єднання: блокуючий XREAD на спільному клієнті зупинив би кеш і спрацював би 100 мс timeout.
- **Без дірки і без дубля при підключенні:** hub атомарно (синхронно) реєструє підписника і повертає свій курсор H; з'єднання дочитує `(Last-Event-ID, H]`, шле `ready`, далі лише живі події > H.
- **`reset`** (клієнт перезавантажує дошку), коли продовжити неможливо: потрібні записи вже обрізані (`trimmed`), stream втрачений (`ahead`), пропущено > 1000 (`too_far`), reader перепідключився до Redis (`redis_reconnect` — Redis міг втратити записи, та сама логіка, що P4.5).
- Сервер закриває stream через 120 с ±10 % (менше за 160 с Envoy; jitter розносить reconnect'и після rollout), heartbeat 15 с, ≤ 200 streams на процес, повільний клієнт (> 256 KiB непрочитаного) відрізається.

### Live review text

Worker пише токени рецензії в `reviews:stream:{jobId}` (best-effort, `MAXLEN ~2000`, `EXPIRE 1h`); `GET /v1/review-events/:id` віддає їх через SSE. **Кінець ("done") визначає PostgreSQL**, не stream: stream може втратити записи (Redis повний / впав), а стан job'а в PG — ні. UI при проблемах падає назад на polling.

---

## 7. PostgreSQL і репліки

- **Пули:** `PG.writeQuery`/`PG.transaction` → primary; `PG.readQuery` → репліка лише там, де лаг прийнятний. `application_name = <service>:<pool>` — видно в `pg_stat_activity`, хто тримає з'єднання.
- **Індекси, що доведені планами** (`docs/progress/postgres.md`): keyset `(created_at, id)` (P3.2/P3.3: замінено online через `CREATE/DROP INDEX CONCURRENTLY`), board `(status, rank, id)`, частковий індекс claim'у outbox (порядок claim'у підігнано під нього, P3.1b).
- **Ізоляція і аномалії** (P3.4, `postgres-concurrency.int.test.ts`): read-modify-write з 8 паралельними транзакціями без lock'а → 7 оновлень втрачено; `FOR UPDATE` → усі 8 (але в черзі на lock). Застосунок використовує compare-and-set по version: 8 писачів → 1×200 + 7×412, без lock'а на час "роздумів" клієнта. Write skew (інваріант через кілька рядків) READ COMMITTED не ловить узагалі; SERIALIZABLE → `40001` + обмежений retry усієї транзакції.
- **Міграції expand/contract** (`docs/practices.md`): нова колонка спочатку nullable + dual write → backfill батчами → індекс CONCURRENTLY → лише тоді NOT NULL. `CHECK … NOT VALID` + окремий `VALIDATE` (щоб не тримати ACCESS EXCLUSIVE під час сканування 1M рядків). Так зроблено `rank` на 1 000 009 рядках без простою. `lock_timeout=5s` у раннері міграцій: міграція, що не може взяти lock, падає, а не блокує весь трафік у черзі за собою.

### Репліки (P3.6)

- Фізична streaming-реплікація (primary → replica, slot). Що читаємо з репліки: лише некешовані сторінки списку при недоступному Redis (розділ 3).
- **Stale-read drill:** паузою replay на репліці отримали читання старих даних після запису → звідси правила "read-after-write з primary" і "кеш заповнюється з primary".
- **Алерти лише за байтами, не за часом** (P3.6f): `pg_replication_lag_seconds` бреше — на простої primary лаг "росте", хоча репліка актуальна (немає нових транзакцій, з якими порівнювати), і після наздоганяння показує старе значення. Тому: різниця LSN у байтах, "replay stall" = лаг > 0 **і** позиція replay не рухається, неактивний slot / slot, що тримає WAL. Доведено live drill'ом (`scripts/p3-replica-lag-drill.sh`).
- Readiness перевіряє primary і read target окремими одноз'єднувальними пулами — щоб вичерпаний робочий пул не робив pod "not ready" (інакше Kubernetes прибере всі pod'и під навантаженням саме тоді, коли вони потрібні; для цього є алерт `PgPoolWaiting`).

---

## 8. Redis

Один Redis — три ролі: кеш, rate limiter, streams (board + review).

- **`maxmemory-policy noeviction` (P4.4)** — бо eviction мовчки скидає bucket rate limiter'а (відсутній ключ = повний bucket; у drill'і ліміт "відновився" 2 → 9). З noeviction повний Redis відповідає `OOM` на записи → видно (`RedisRejectingWritesOOM`), limiter fail-closed.
- **Timeout 100 мс з `rejectInFlight: true` (P4.3).** Без нього node-redis таймаутив лише очікування відправки; зависший Redis (`CLIENT PAUSE`) тримав запити весь час паузи. Тепер кожен запит до зависшого Redis — один ~101 мс timeout → fallback на PG (перевірено під 1600 req/s, P2.2c).
- **Кеш fail-open, limiter fail-closed.** Падіння кешу = повільніше, але правильно. Падіння limiter'а на платних endpoint'ах (LLM) = 503, бо "пропустити все" коштує грошей/GPU.
- **Rate limiter (P7.5):** Lua token bucket, атомарно і "все-або-нічого" по кількох bucket'ах (per-user + global): запит не з'їдає токен з одного bucket'а, якщо інший відмовив. 429 + `Retry-After`.

---

## 9. RabbitMQ і worker (P5)

- Exchange `movies.events` (topic) → quorum-черги `reviews.generate`, `documents.ingest`.
- **Retry через TTL-черги** (затримка 10 с / 1 хв / 5 м) і **DLX → `*.dlq`**. Чому не `nack(requeue)`: миттєвий requeue крутить падаюче повідомлення в циклі і забиває consumer.
- **Prefetch** = скільки повідомлень одночасно в обробці: 1 для Ollama (одна GPU — паралельні генерації лише сповільнюють кожну і пошук), 4 для fake/Gemini. Виміряно: обмеження Ollama-конкуренції знизило p95 пошуку під час індексації 911 → 106 мс.
- **Graceful shutdown (P5.6):** SIGTERM → cancel consumer → до 25 с дочекатися поточних → abort → job звільняється з поверненою спробою (щоб rollout не "спалював" retries).
- Worker також: retention обох outbox'ів, видалення прострочених сесій та idempotency-ключів (`SKIP LOCKED`, батчі), reconciliation рецензій.

---

## 10. RAG і агент (P7–P8)

- **Pipeline:** embed питання (Ollama `nomic-embed-text`, 768-dim) → пошук у Qdrant (колекція на модель — вектори різних моделей несумісні) → обмежений контекст → генерація. Порожній контекст → відповідь без виклику LLM.
- **Безпека промпту:** знайдений текст — дані, не інструкції; весь недовірений текст проходить `neutralizeDelimiters` перед вставкою в `<context>`/`<question>`. Adversarial eval агента: ін'єкції відбиті 12/12.
- **Індексація через чергу (P7.4):** CLI → `message_outbox` → `documents.ingest`; ID точок Qdrant = uuid v5 від `documentId:chunkIndex` (детерміновано → повтор перезаписує ті самі точки, а не дублює); `version` vs `indexed_version` у таблиці `documents`.
- **Retrieval eval (P7.3):** заморожений корпус + golden set → обрано chunking 800/120 і `minScore` 0.65 (гіпотеза для nomic).
- **Агент:** `qwen3:8b`, три read-only інструменти, обмежений цикл (кроки, час), один автоматичний retry ідемпотентного інструмента, concurrency gate, SSE-стрімінг.
- **Gemini не викликається наживо** (рішення owner'а: платно, часті 503): код доходить до SDK і повертає stub. Для drill'ів — `RAG_ANSWER_GENERATOR=fault` (фейковий клієнт із затримками/503).

---

## 11. Auth (P12)

Власні server-side сесії в PG (`app_users`/`app_sessions`), не JWT: сесію можна миттєво відкликати (`users:disable`), а в БД лежить лише sha256 токена (витік БД ≠ витік сесій). Пароль: scrypt N=2^15 (~195 мс — дорого для перебору, прийнятно для входу). Cookie `__Host-sid` (Secure, HttpOnly, SameSite=Strict) + перевірка `Origin` на кожному state-changing запиті (CSRF). Ролі admin/viewer. Race "логін vs disable" закрито `FOR SHARE` на рядку користувача. Rate limit логіну per IP.

---

## 12. Observability

Три сигнали, зшиті одним ключем `trace_id`:

| Сигнал | Інструмент | Що дає |
| --- | --- | --- |
| Метрики | prom-client → Prometheus → Grafana, Alertmanager | RED по HTTP, кеш hit/miss, пули PG, outbox backlog/age, черги, RAG стадії, board events |
| Трейси | OpenTelemetry → Collector → Tempo | один trace API → outbox → брокер → worker; RAG стадії |
| Логи | pino → OTel → Elasticsearch | `trace_id`/`span_id` у кожному рядку → перехід з trace у логи обох процесів |

Принципи, що виникли з помилок:

- **Жодних ID/URL/user input як labels** (вибух кардинальності). Labelled counters створюються одразу з 0 — інакше `increase()` не бачить першу подію.
- **Алерти на симптом і на причину**, Alertmanager **inhibit**: причина (RedisDown, PostgresDown, OutboxBacklogTooOld) гасить похідні алерти, але **ніколи** не гасить симптоми користувача (HighErrorRatio, SLO burn) — бо джерело може бути хибним (бачили PostgresDown від неправильно налаштованого exporter'а при живій БД).
- **Watchdog + dead-man receiver** (P1.3): алерт, що горить завжди; тиша = зламаний ланцюжок алертингу.
- **SLO burn-rate** для списку і RAG answer (fast/slow вікна), а не пороги на кожну метрику.
- **Кожне правило має promtool-тест** (у CI), включно з негативними кейсами ("одноразовий сплеск НЕ стріляє").
- Span safety (P6.4): probes і `/metrics` не трасуються, bound values PG не пишуться, `npm run verify:trace` — e2e перевірка трейсу.

---

## 13. Навантаження (P2, `docs/perf/baseline.md`)

k6 сценарії на TypeScript; серверна сторона кожного прогону — `scripts/perf-window.ts` (Prometheus за вікно тесту).

| Сценарій | Результат |
| --- | --- |
| Кешований список 100 → 1600 req/s | зелений, без насичення |
| Холодний список (primary) до 1600 req/s | зелений, без "коліна" |
| Redis down → репліка, 800/1600 req/s | зелений |
| Зависший Redis 3–30 с під 1600 req/s | кожен запит один ~101 мс timeout, 0 неправильних відповідей, без другої хвилі |
| Повторюваність | p95 ±10 % у 3 прогонах; p99 гуляє ×1.5–1.7 |
| Rollout у kind під 100 req/s | 0 помилок з'єднання, 0 5xx |
| HPA 2–4 pod'и на CPU 50 % | масштабується (таймлайн не знятий) |

Урок про сам інструмент: 3000 VU k6 (копія setup-даних на кожен VU, 3.7 GB) свопнули ноутбук і дали фальшиві "зависання" — VU рахувати як rate × latency × 10–20. Межа насичення одного pod'а на одному ноутбуці не вимірювана (генератор і система ділять CPU).

---

## 14. Kubernetes, edge, IaC, CI (P9–P11)

- **Образ:** один для api/worker/migrate, base закріплений digest'ом, `USER 1000`, без npm/typescript у runtime; trivy-gate у CI (CRITICAL з фіксом = червоний).
- **kind:** migration Job має завершитись до rollout'у застосунку (`deploy.sh`); PDB, HPA; NetworkPolicy default-deny + явний egress на кожен порт кожного процесу.
- **Envoy Gateway:** TLS (cert-manager), HTTP → 301; таймаути за класами маршрутів (без явного `timeouts.request` Envoy різав на 15 с і ламав агента); retries лише на читання; local rate limit; canary з вагою і заголовком `x-canary` (захищений API-ключем); `/v1/metrics` закритий на edge.
- **IaC без хмари (P11):** OpenTofu, state у MinIO з lock'ом, AWS-емулятор Moto, ESO тягне secret з емульованого Secrets Manager; CI: plan на PR, на master — зашифрований plan → approval → apply того самого plan'а.
- **CI:** tsc, unit, integration (сервісні контейнери PG/Redis/RabbitMQ), promtool, kubeconform, образ + trivy, tofu validate/plan.

---

## 15. Таблиця відмов: що бачить користувач

| Що впало | Поведінка | Чому так |
| --- | --- | --- |
| Redis | список з репліки (повільніше), платні endpoint'и 503, live-дошка без подій → після повернення `reset` + перезавантаження | кеш fail-open, limiter fail-closed; події не губляться — вони в outbox |
| Redis завис | +~100 мс на запит, далі як "впав" | `rejectInFlight` |
| Redis відновився зі snapshot'а | нова версія кешу при reconnect, всі board streams → `reset` | snapshot міг втратити записи |
| PG primary | записи 503 з `Retry-After`, readiness 503 | PG — джерело істини, без нього писати нікуди |
| Репліка відстає | впливає лише на некешовані сторінки при Redis down | кеш і read-after-write — з primary |
| RabbitMQ | рецензії чекають в `message_outbox` (202 все одно повертається), після повернення доставляються | outbox розв'язує API і брокер |
| Worker | те саме + reconciliation підбере загублене | стан у PG |
| Процес API впав посеред outbox batch | інший процес бере події через 30 с (lease) | at-least-once + ідемпотентні handler'и |
| Клієнт не отримав відповідь на PATCH | повтор з тим самим Idempotency-Key → той самий результат, один коміт | idempotency в одній транзакції із записом |
| Два адміни редагують одне | другий отримує 412 | optimistic concurrency (version = ETag) |
| Ollama перевантажена | рецензії в черзі (prefetch 1), агент — concurrency gate / 503 | одна GPU |

---

## 16. Що не перевірено (на 2026-12-14)

- Live board: int tests B1–B5, `ng test`, два браузери в kind, Envoy rule B4, drills B7 (200–500 SSE, рестарт Redis, rollout з відкритими streams); нові алерти B6 наживо не бачили.
- Багато алертів ніколи не спрацьовували наживо — таблиця в `docs/progress/observability.md` → "seen firing live".
- Відкриті пункти кожної фази: `docs/learning/phases.md` → "Open at closure"; поточний список — `docs/learning/current-phase.md`.

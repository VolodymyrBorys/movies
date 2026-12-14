# Як запустити проєкт: що запускаєте ви, а що роблять скрипти

_Практичний гайд для щоденного старту на хості (2026-12-14). Перемикачі конфігурації, kind, таблиця «симптом → причина»: `docs/running.md`. Відео окремо й детально: `docs/video.md`. Якщо команда тут розходиться з `package.json` — правий `package.json`._

## 1. Три види «запуску»

| Вид | Приклади | Як живе |
| --- | --- | --- |
| **Сервіси-залежності** | PostgreSQL, Redis, RabbitMQ, Qdrant, Ollama, MinIO, стек спостережуваності | працюють у фоні постійно; запускаєте один раз (brew services / docker), далі не чіпаєте |
| **Процеси застосунку** | API, worker, UI | по одному терміналу на кожен; запускаєте щодня, зупиняєте `Ctrl-C` |
| **Разові скрипти** | міграції, створення користувача, генерація відео, налаштування MinIO, k6, drills | запускаєте, коли треба; відпрацювали — завершились |

**Програми на кшталт `ffmpeg`, `mc`, `psql`, `k6` — не сервіси**: це бінарники, встановлені через `brew install`. Їх ніхто не «стартує»: їх викликають скрипти (або ви вручну), вони роблять роботу й завершуються.

## 2. Сервіси-залежності (у фоні)

| Сервіс | Порт | Як запущено | Перевірка |
| --- | --- | --- | --- |
| PostgreSQL 17 (БД `nebula`, тести — `movies_test`) | 5432 | `brew services start postgresql@17` | `pg_isready` |
| Redis | 6379 | `brew services start redis` | `redis-cli ping` → `PONG` |
| RabbitMQ | 5672, UI 15672 | `brew services start rabbitmq` | `rabbitmq-diagnostics ping` |
| Qdrant | 6333 | власна команда старту власника (не записана в репо) | `curl -s localhost:6333/readyz` |
| Ollama (`qwen3:8b`, `nomic-embed-text`) | 11434 | `brew services start ollama` | `ollama list` |
| MinIO (відео, стан OpenTofu) + Moto | 9000 / 9001 консоль, 5050 | `docker compose -f infra/local/compose.yml --env-file infra/local/.env up -d` | `curl -s -o /dev/null -w '%{http_code}\n' localhost:9000/minio/health/live` → 200 |
| Prometheus, Grafana, Alertmanager, OTel Collector, Tempo (необов'язково) | 9090, 3001, 9093, 4318, 3200 | `npm run obs:up` (зупинити: `npm run obs:down`) | http://localhost:9090 |

Без чого що не працює — `docs/running.md` §2 «What needs what». Коротко: без PG не працює нічого; без Redis не працює логін (rate limit відмовляє); без RabbitMQ + worker не генеруються рецензії; без MinIO немає відео (решта API працює).

## 3. Щоденний старт (процеси застосунку)

Чотири термінали, усі з кореня репозиторію `~/software_bootcamp/node/labs/movies`:

```bash
# 0. (лише якщо в git з'явились нові міграції)
npm run migrate:up

# 1. API — :3000; сам перезапускається при зміні коду (--watch)
npm run dev

# 2. Worker — outbox relay, рецензії, інгест документів, прибирання; метрики :3002
#    БЕЗ --watch: після зміни коду worker-а перезапустіть вручну (Ctrl-C → знову)
npm run worker

# 3. UI — http://localhost:4200 (proxy /v1 → :3000, /movies-media → MinIO :9000)
cd web && npm start
```

Відкрийте http://localhost:4200 і залогіньтесь.

- Варіант зі збором трейсів і логів у стек спостережуваності: `npm run dev:otel` і `npm run worker:otel` замість `dev` / `worker` (потрібен `npm run obs:up`).
- **Правило одного worker-а:** якщо запущений kind-кластер, його worker теж забирає повідомлення з черг. Перед роботою на хості: `kubectl -n movies scale deploy movies-worker --replicas=0` (деталі — `docs/running.md` §1).
- `.env` змінили → перезапустіть API і worker (конфіг читається один раз на старті; `--watch` реагує на код, не на `.env`).

Зупинка: `Ctrl-C` у кожному терміналі. Сервіси з розділу 2 лишаються працювати.

## 4. Перше налаштування (один раз)

Порядок важливий: кожен крок спирається на попередні.

| # | Що | Команда | Що робить |
| --- | --- | --- | --- |
| 1 | Залежності Node | `npm ci` і `cd web && npm ci` | ставить пакети з lockfile |
| 2 | Сервіси | розділ 2 | |
| 3 | `.env` | вручну (імена змінних — `.env.example`) | `PG_*` обов'язкові; RAG, RabbitMQ, `MEDIA_*` — опційні розділи |
| 4 | Схема БД | `npm run migrate:up` | застосовує `migrations/` до primary |
| 5 | Тестові дані (необов'язково) | `psql -d nebula -v rows=1000000 -f scripts/seed-movies.sql` | 1 млн фільмів, ідемпотентно (rollback — у шапці файлу) |
| 6 | Користувач | `npm run users:create -- you@example.io --role admin` | пароль питає в терміналі, ніколи аргументом |
| 7 | Інструменти для відео | `brew install ffmpeg minio-mc` | лише бінарники |
| 8 | Тестове відео | `bash scripts/media/make-sample.sh` | `ffmpeg` → `.cache/media/sample-720p.mp4` |
| 9 | MinIO для відео | `bash scripts/media/setup-minio.sh` | bucket `movies-media`, users reader/writer з `.env`, заливка зразка, перевірки прав PASS/FAIL; можна запускати повторно |
| 10 | Документи для RAG (необов'язково) | `npm run ingest:documents -- <файл\|каталог>` | через outbox → worker → Qdrant; потрібен запущений worker |

## 5. Хто що запускає

**Ви запускаєте вручну:**
- сервіси (розділ 2) — один раз;
- `npm run dev`, `npm run worker`, `cd web && npm start` — щодня;
- разові скрипти нижче — коли треба.

**Запускається автоматично (вам нічого робити не треба):**

| Що | Хто запускає | Коли |
| --- | --- | --- |
| Outbox relay (`message_outbox` → RabbitMQ) | worker | постійно, поки worker працює |
| Споживачі черг `reviews.generate`, `documents.ingest` | worker | постійно (інгест — лише з `EMBEDDING_PROVIDER=ollama`) |
| Оголошення черги `media.transcode` (V2, без споживача до V3) | worker | на старті й після кожного перепідключення до RabbitMQ |
| Інвалідація кешу списку фільмів | worker | постійно |
| Retention outbox, прибирання сесій, ключів ідемпотентності, reconciliation рецензій, прибирання завислих завантажень відео | worker | одразу на старті, далі кожні 10 хв |
| Прибирання незавершених multipart-завантажень у MinIO | сам MinIO | кожні 6 год, старші за 24 год |
| Застосування міграцій до `movies_test` | `npm run test:integration` (globalSetup) | на кожен прогін тестів |
| `ffmpeg` | `make-sample.sh` (зараз); worker (з V3) | коли скрипт/worker його викликає |

**Разові скрипти (ви запускаєте, вони завершуються):**

| Скрипт | Навіщо | Пише в |
| --- | --- | --- |
| `npm run migrate:up` / `migrate:down` | схема БД | PostgreSQL (primary) |
| `npm run users:create\|set-password\|disable` | користувачі | PostgreSQL |
| `bash scripts/media/make-sample.sh` | тестове відео | файл `.cache/media/` |
| `bash scripts/media/setup-minio.sh` | bucket і користувачі MinIO | MinIO |
| `npm run ingest:documents -- <path>` | документи для RAG | PostgreSQL → (worker) → Qdrant |
| `npm run mcp` | MCP-сервер для Claude (stdio) | — |
| `npm run verify:trace` | e2e-перевірка трасування | тестові БД/Redis |
| `npm run k6:*` | навантажувальні тести | лише читає/пише через API; результати в `docs/perf/runs/` |
| `scripts/*-drill.sh` | drills (збої, PITR, Redis тощо) | **перед запуском прочитайте шапку скрипта** — частина зупиняє сервіси або пише в БД |

## 6. Тести

```bash
npx tsc -p .                  # типи (API)
npm test                      # unit + HTTP route-тести, без мережі
npm run test:integration      # справжні PG (movies_test) / Redis db 15 / RabbitMQ vhost movies_test — TRUNCATE таблиць!
cd web && npm test            # тести UI
cd web && npm run e2e         # Playwright: потрібні запущені API + worker + UI
```

## 7. Швидка перевірка, що все живе

```bash
curl -s localhost:3000/readyz                 # 200: API бачить PostgreSQL
curl -s localhost:3002/metrics | head -3      # worker відповідає
rabbitmq-diagnostics ping
curl -s -o /dev/null -w '%{http_code}\n' localhost:9000/minio/health/live   # 200: MinIO
```

У логах worker-а на старті має бути рядок `Worker started`.

## 8. kind (Kubernetes) замість хоста

Це окремий режим для вправ із rollout, HPA, TLS, canary. Той самий код, але **з образу**, а не з робочого дерева: нові зміни потрапляють у кластер лише після збірки образу й `deploy/k8s/deploy.sh`. Процедура — `docs/running.md` §4 і `docs/progress/kubernetes.md`. Не тримайте kind-worker і `npm run worker` увімкненими одночасно.

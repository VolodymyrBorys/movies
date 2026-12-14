# Відео: відтворення, прогрес перегляду, завантаження (фаза V)

_Пояснення для людей. Стан на 2026-12-14: V1 (відтворення), V1.6 (прогрес перегляду), V2 (завантаження) працюють на хості; kind (V1.5) і транскодування (V3) ще не зроблені. План і рішення: `docs/learning/current-phase.md`. Код — джерело правди._

## 1. Головна ідея

API **ніколи не пропускає через себе байти відео**. Він лише:

- **підписує короткоживучі URL** (SigV4 presigned) — для перегляду (GET) і для завантаження частин (PUT);
- **веде стан у PostgreSQL** — хто що дивиться (`playback_progress`), які файли завантажуються (`media_assets`);
- **пише події в outbox** (`video.uploaded`), щоб worker потім обробив файл (V3).

Байти ходять напряму між браузером і об'єктним сховищем (MinIO), але **через той самий origin**, що й UI (`/movies-media/…`), тому не потрібен CORS, а CSP лишається `'self'`.

```
                        JSON (підпис, стан)
 Браузер ───────────────────────────────────────▶ API (Node) ──▶ PostgreSQL
    │                                              │  (media_assets, playback_progress,
    │  байти відео (Range GET / PUT частин)        │   message_outbox)
    ▼                                              │
 dev proxy :4200  /movies-media/*                  │  S3-виклики (лише V2: create/list/
 (у kind — Envoy)                                  │   complete/abort/HEAD), без байтів
    │  Host: localhost:4200 без змін               ▼
    └──────────────────────────────────────────▶ MinIO :9000, bucket movies-media
                                                     samples/…   — зразок для перегляду
                                                     uploads/<id>/source — завантажені файли
```

## 2. Що де лежить

| Що | Де |
| --- | --- |
| Генерація тестового відео | `scripts/media/make-sample.sh` → `.cache/media/sample-720p.mp4` (у `.gitignore`) |
| Налаштування MinIO (bucket, users, перевірки прав) | `scripts/media/setup-minio.sh`, політики `scripts/media/media-reader-policy.json`, `media-writer-policy.json` |
| Конфіг API | `src/config/media.ts` (`MEDIA_*`) |
| Підпис URL перегляду | `src/modules/media/playback-url.ts` |
| Прогрес перегляду | `src/modules/media/progress.*`, міграція `1797276516843_playback_progress.sql` |
| Завантаження | `src/modules/media/upload*.ts`, `media-assets.repository.ts`, `src/routes/media-uploads.ts`, міграція `1797277908352_media_assets.sql` |
| Контракт події | `src/modules/media/media-messages.ts` (`video.uploaded`) |
| Черга для V3 | `src/messaging/topology.ts` (`media.transcode`) |
| Прибирання завислих uploads | `src/workers/media-upload-cleanup.ts` |
| UI | `web/src/app/features/movies/video-player.*`, `playback-lease.ts`, `watch-progress.ts`, `video-uploader.*`, `upload-runner.ts`; API-клієнти `web/src/app/core/api/movies-api.ts`, `media-uploads-api.ts` |
| Dev proxy | `web/proxy.conf.json` (`/movies-media` → `127.0.0.1:9000`, `changeOrigin: false`) |

## 3. Хто є хто в MinIO (найменші права)

Presigned URL несе **рівно права того ключа, яким його підписали**. Тому три окремі ідентичності:

| Ідентичність | Права | Хто використовує |
| --- | --- | --- |
| root (`infra/local/.env`) | усе | лише `setup-minio.sh` |
| reader `MEDIA_ACCESS_KEY_ID` | `s3:GetObject` на `movies-media/*` | API підписує URL перегляду |
| writer `MEDIA_WRITER_ACCESS_KEY_ID` | Put / AbortMultipart / ListParts / Get лише на `movies-media/uploads/*` | API: власні S3-виклики + підпис URL частин |

`setup-minio.sh` після налаштування сам перевіряє це: reader не може писати, видаляти, бачити список; writer не може писати поза `uploads/`, читати зразок, видаляти.

## 4. Конфігурація (`.env`)

```
# V1: перегляд
MEDIA_PUBLIC_ENDPOINT=http://localhost:4200      # origin, з якого БРАУЗЕР бере відео (не адреса MinIO!)
MEDIA_ACCESS_KEY_ID=movies-media-reader
MEDIA_SECRET_ACCESS_KEY=<≥16 символів>
# за замовчуванням: MEDIA_BUCKET=movies-media, MEDIA_SAMPLE_KEY=samples/sample-720p.mp4,
#                   MEDIA_URL_TTL_SECONDS=900 (30–3600), MEDIA_REGION=us-east-1

# V2: завантаження (усі три або жодної)
MEDIA_S3_ENDPOINT=http://127.0.0.1:9000          # куди ходить сам API
MEDIA_WRITER_ACCESS_KEY_ID=movies-media-writer   # ≠ reader
MEDIA_WRITER_SECRET_ACCESS_KEY=<≥16 символів>
```

- Немає жодної `MEDIA_*` → перегляд вимкнено (503 `MEDIA_NOT_CONFIGURED`), решта API працює.
- Немає трьох V2-змінних → завантаження вимкнено (503 `MEDIA_UPLOAD_NOT_CONFIGURED`), перегляд працює.
- Частково заданий розділ → API не стартує (fail-fast, у помилці лише назви змінних).
- Конфіг читається один раз при старті: після зміни — перезапуск API.

**Чому `MEDIA_PUBLIC_ENDPOINT` — це origin UI.** SigV4 підписує заголовок `Host`. Браузер іде на `localhost:4200`, proxy передає запит у MinIO **без зміни `Host`** (`changeOrigin: false`), і MinIO перевіряє підпис для того самого host. Якщо proxy перепише `Host` — кожен запит отримає 403.

## 5. Сценарій: перегляд (V1)

1. Користувач (viewer або admin) відкриває фільм і натискає **Watch**.
2. UI → `GET /v1/movies/:id/playback`. API перевіряє сесію, що фільм існує (primary), і **локально** підписує GET-URL на `MEDIA_PUBLIC_ENDPOINT/movies-media/samples/sample-720p.mp4` (до MinIO не звертається). Відповідь `{url, expiresAt, expiresInSeconds, contentType}` з `Cache-Control: no-store`.
3. `<video src=url>`: браузер сам робить Range-запити → proxy → MinIO → **206 Partial Content**. Перемотування = новий Range-запит із середини файлу.
4. У V1 усі фільми показують один і той самий зразок (V3 замінить на власні файли).

**Тестове відео** (`make-sample.sh`): 10 хв, 720p, H.264 + AAC, keyframe кожні 2 с, `+faststart` (індекс `moov` на початку — плеєр стартує з першого Range-запиту). На кадрі лічильник секунд — видно, куди потрапило перемотування.

**URL прострочився (V1-c, TTL 15 хв).**
- Браузер не показує HTTP-статус помилки відео (403 від MinIO виглядає як «мережева помилка»), тому прострочення визначається **за часом**: термін рахується від `expiresInSeconds` за годинником браузера з запасом 5 с (не від серверного `expiresAt` — годинник ноутбука може відставати).
- Помилка після закінчення терміну → новий `GET …/playback` → той самий `<video>` продовжує з `currentTime` (і грає далі, якщо грав).
- Помилка, коли URL ще дійсний → це справжня проблема (мережа, немає файлу, неправильний секрет) → повідомлення + кнопка **Retry** з тієї ж позиції. Не більше 2 оновлень поспіль без отриманих даних — без нескінченного циклу.

| Відповідь API | Коли |
| --- | --- |
| 200 | URL видано |
| 401 / 404 / 400 | немає сесії / фільму немає / неправильний id |
| 503 `MEDIA_NOT_CONFIGURED` | немає `MEDIA_*` |

| Відповідь MinIO на URL | Коли |
| --- | --- |
| 206 | Range-запит |
| 200 | запит без Range (увесь файл) |
| 403 `Request has expired` | минув TTL |
| 403 | змінений підпис, інший `Host`, запит без підпису |

## 6. Сценарій: прогрес перегляду (V1.6)

**Що бачить користувач:** поставив на паузу на 4:32, перезавантажив сторінку (або відкрив на іншому пристрої) → кнопка **Continue from 4:32** і поруч **Start over**. Подивився до кінця → наступного разу знову **Watch**.

**Як працює.**
- Таблиця `playback_progress`: один рядок на (user, movie), FK з каскадом на видалення фільму і користувача.
- `GET /v1/movies/:id/progress` → `{data: {positionSeconds, durationSeconds, updatedAt}}` або `{data: null}`.
- `PUT …/progress` (heartbeat) `{positionSeconds, durationSeconds, sessionId, seq}` → 204.
- `DELETE …/progress` → 204 (коли відео дограло до кінця).

**Коли UI шле heartbeat** (`ProgressReporter`):
- під час відтворення — не частіше ніж раз на 15 с;
- одразу — на паузу, перемотування, коли вкладка ховається, при закритті/перезавантаженні сторінки (`pagehide`) і при переході на іншу сторінку застосунку;
- запити з `keepalive`, тож доходять навіть після закриття сторінки;
- **звітування вмикається лише після того, як плеєр перемотав на збережену позицію** — інакше перший heartbeat записав би 0 поверх прогресу.

**Порядок записів.** Heartbeat-и можуть прийти не в тому порядку. Кожне відкриття плеєра має новий `sessionId`, а `seq` росте з кожним heartbeat. Сервер пише, лише якщо прийшла **інша сесія** або **більший `seq`**. Перемотування назад дозволене (`seq` росте, позиція менша). Годинник клієнта не порівнюється — інакше пристрій із годинником, що поспішає, блокував би інші. Обмеження: запізнілий heartbeat старої сесії може один раз перебити нову; наступний heartbeat нової сесії (≤15 с) виправить.

**Пропозиція продовжити** показується, якщо збережено ≥ 5 с і до кінця лишається > 15 с.

**Помилки heartbeat ігноруються** — відтворення від них не залежить; втрачається лише прогрес за той час. Rate limit на heartbeat свідомо немає: наш limiter при недоступному Redis відмовляє в запитах, і прогрес губився б разом із Redis.

## 7. Сценарій: завантаження (V2, лише admin)

**Що бачить admin:** блок **Upload video** на сторінці фільму → вибір файлу (MP4, MOV, WebM, до 2 GiB) → смуга прогресу «X / Y MiB — part N of M», кнопки **Pause**, **Resume**, **Cancel** → «Uploaded».

**Як працює (multipart upload).**

```
UI                              API                                  MinIO
 │ POST /v1/movies/:id/uploads   │                                     │
 │ {sizeBytes, contentType} ───▶ │ CreateMultipartUpload ────────────▶ │
 │                               │ INSERT media_assets (uploading)     │
 │ ◀── 201 {assetId, partSize=16 MiB, partCount}                       │
 │ GET /v1/media-uploads/:id ──▶ │ ListParts ────────────────────────▶ │  (що вже є — для докачки)
 │ POST …/part-urls [1..8] ────▶ │ підпис UploadPart URL (локально)    │
 │ PUT /movies-media/uploads/<id>/source?partNumber=N&uploadId=… ─────▶│  ×4 паралельно
 │ … решта частин …              │                                     │
 │ POST …/complete ────────────▶ │ ListParts → перевірка 1..N і розмірів
 │                               │ CompleteMultipartUpload ──────────▶ │
 │                               │ HEAD → розмір = заявлений?          │
 │                               │ BEGIN; status=uploaded; INSERT message_outbox(video.uploaded); COMMIT
 │ ◀── 200 {status: uploaded}    │                                     │
```

**Ключові правила.**
- **Один відкритий upload на фільм** (частковий унікальний індекс). Той самий файл (розмір + тип) → 200 і **той самий** upload (докачка); інший файл → 409 `UPLOAD_IN_PROGRESS` з кнопкою «Discard the other upload».
- **Частини перевіряє сервер** (`ListParts`), а не клієнт: усі номери 1..N, кожна частина 16 MiB, остання — залишок. Чого бракує — 409 `UPLOAD_INCOMPLETE {missingParts, badParts}`; UI дозавантажує їх один раз і знову викликає complete.
- **URL частини підписує `uploadId` і `partNumber`** — ним можна записати рівно одну частину одного upload, 15 хв.
- **Подія `video.uploaded` і статус `uploaded` — в одній транзакції**: подія існує тоді й лише тоді, коли статус змінився. Подвійний complete → одна подія.
- Подія чекає в черзі `media.transcode` (споживач з'явиться у V3). Черга оголошена worker-ом заздалегідь, бо relay публікує з `mandatory`: без черги повідомлення повернулось би як «нікуди доставити».

**Повтори й обриви (UI, `UploadRunner`).**
- Частина, що впала (мережа, 5xx, 429, 403 = прострочений URL), повторюється до 4 разів із backoff 1 / 2 / 4 с ± jitter; після 403 береться свіжий URL. PUT частини безпечно повторювати — він перезаписує ту саму частину.
- Після 4 невдалих спроб — помилка з кнопкою **Resume**.
- **Pause** обриває частини в польоті; **Resume** питає сервер, що вже збережено, і вантажить решту.
- **Перезавантаження сторінки:** браузер не пам'ятає файл, тому треба вибрати **той самий файл** ще раз → сервер поверне відкритий upload → продовження зі збережених частин. Закриття вкладки посеред завантаження попереджає `beforeunload`.
- **Cancel** → `DELETE /v1/media-uploads/:id` → AbortMultipartUpload у MinIO + статус `aborted`.

**Збої між MinIO і PostgreSQL (розподіленої транзакції немає).**

| Де впало | Що лишилось | Як сходиться |
| --- | --- | --- |
| Після CreateMultipartUpload, до INSERT | порожній upload у MinIO без рядка | MinIO сам прибирає незавершені uploads через 24 год (`stale_uploads_expiry`) |
| Після CompleteMultipartUpload, до COMMIT | об'єкт є, рядок `uploading` | наступний complete не знайде upload, зробить HEAD, побачить потрібний розмір → `uploaded` |
| Upload зник у MinIO (прострочений), об'єкта немає | рядок `uploading` | complete → `failed`, 409 `UPLOAD_LOST` («почніть знову») |
| Розмір об'єкта ≠ заявленому | — | `failed`, подія не пишеться |
| Ніхто не завершив 24 год | рядок `uploading` | worker (цикл retention, кожні 10 хв) → `aborted`; частини прибирає MinIO |

**Відповіді API.**

| Endpoint | Відповіді |
| --- | --- |
| `POST /v1/movies/:id/uploads` | 201 новий · 200 докачка · 409 `UPLOAD_IN_PROGRESS` · 404 фільму немає · 400 > 2 GiB / не відео |
| `GET /v1/media-uploads/:id` | 200 статус + збережені частини · 404 |
| `POST …/part-urls` | 200 до 50 URL · 400 частина поза файлом · 409 upload закритий |
| `POST …/complete` | 200 (і повторно) · 409 `UPLOAD_INCOMPLETE` / `UPLOAD_NOT_ACTIVE` / `UPLOAD_LOST` |
| `DELETE /v1/media-uploads/:id` | 204 (і повторно) · 409 вже завантажено |
| будь-який | 401 без сесії · 403 не admin або чужий `Origin` · 503 `MEDIA_STORAGE_UNAVAILABLE` + `Retry-After: 2` (MinIO не відповідає) · 503 `MEDIA_UPLOAD_NOT_CONFIGURED` |

## 8. Спостережуваність

| Метрика | Що показує |
| --- | --- |
| `http_requests_total{route=…}` | через API ідуть лише JSON-запити; маршрутів `movies-media` там немає |
| `playback_progress_writes_total{outcome=written\|stale\|not_found}` | heartbeat-и; частка `stale` = запізнілі/повторні запити |
| `media_uploads_total{event=started\|resumed\|completed\|aborted\|incomplete\|lost}` | життєвий цикл завантажень |
| `media_storage_request_duration_seconds{operation,outcome}` | власні виклики API до MinIO; `unavailable` = 503 клієнту, `error` = відповідь S3 на кшталт AccessDenied (помилка конфігурації) |
| `media_upload_cleanup_aborted_total`, `media_upload_cleanup_runs_total{outcome}` | прибирання завислих uploads у worker |

HOT-оновлення прогресу (heartbeat не змінює проіндексованих колонок):
```sql
SELECT n_tup_upd, n_tup_hot_upd FROM pg_stat_user_tables WHERE relname = 'playback_progress';
```

## 9. Як запустити з нуля (хост)

```
brew install ffmpeg minio-mc                       # mc з homebrew-core (tap minio/stable віддає 410)
docker compose -f infra/local/compose.yml --env-file infra/local/.env up -d minio
bash scripts/media/make-sample.sh                  # .cache/media/sample-720p.mp4
# .env: змінні з розділу 4
bash scripts/media/setup-minio.sh                  # bucket, reader, writer, завантаження зразка, PASS/FAIL
npm run migrate:up
npm run dev            # API :3000
npm run worker         # оголошує media.transcode, прибирання
cd web && npm start    # UI :4200 з proxy /v1 і /movies-media
```

`.cache/media/` — у корені репозиторію (прихований каталог; у діалозі вибору файлу macOS — `Cmd+Shift+.`).

## 10. Сценарії перевірки (drills)

### V1.4 — перегляд і прогрес (пройдено 2026-12-14)
1. Watch → `sample-720p.mp4` відповідає 206 з `Content-Range: bytes …/66058283`, `Server: MinIO`, `Host: localhost:4200`.
2. Перемотування на 7:00 → новий Range-запит, лічильник на кадрі ≈ 420.
3. `MEDIA_URL_TTL_SECONDS=30` + перезапуск API → пауза 40 с → перемотування → один 403, новий `GET …/playback`, продовження з тієї ж позиції.
4. Пауза на 4:30 → перезавантаження → «Continue from 4:30»; `PUT …/progress` → 204.
5. Дограти до кінця → `DELETE …/progress` → після перезавантаження знову «Watch».
6. Два вікна → після перезавантаження позиція з того вікна, де відтворення стартувало пізніше.
7. Через API — лише JSON-маршрути.

Перевірка без браузера (`curl`): `GET …/playback` під сесією, потім `curl -r 0-1023 "<url>"` → 206; змінений підпис → 403; URL без query → 403; через 35 с при TTL 30 → 403 `Request has expired`.

### V2.2 — велике завантаження (чекліст)
Тестовий файл ~1 GB (справжнє відео з шумом, CBR 8 Mbps, ~60 частин):
```
ffmpeg -hide_banner -y \
  -f lavfi -i "testsrc2=size=1920x1080:rate=30:duration=1000,noise=alls=30:allf=t" \
  -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=1000" \
  -c:v libx264 -preset veryfast -pix_fmt yuv420p -b:v 8M -minrate 8M -maxrate 8M -bufsize 16M \
  -g 60 -keyint_min 60 -sc_threshold 0 -c:a aac -b:a 128k -movflags +faststart \
  .cache/media/big-1080p.mp4
```
1. **Байти повз API:** через API ~10 JSON-запитів, через `/movies-media` ≈ 1 GB PUT-ів.
2. **Pause / Resume:** на ~30 % пауза — частини в польоті обриваються; Resume → `GET` статусу, продовження зі збережених частин.
3. **Перезавантаження:** на ~50 % перезавантажити, вибрати той самий файл → `POST …/uploads` 200 (не 201), старт із ~50 %.
4. **Інший файл** при відкритому upload → 409 і «Discard the other upload».
5. **Обрив мережі:** DevTools → Offline ~10 с → або повтори з backoff і продовження саме, або помилка з Resume.
6. **Cancel** → `DELETE` 204; у БД `aborted`, `upload_id` NULL; у MinIO немає `uploads/<id>/source`.
7. **Outbox:** кількість `video.uploaded` у `message_outbox` = кількість завершених uploads = повідомлення в `media.transcode`.
8. **Метрики:** `media_uploads_total` за подіями; `media_storage_request_duration_seconds_count` лише з `outcome="ok"`.

## 11. Що далі

- **V1.5 (kind, відкладено разом з live drills):** правило Envoy `/movies-media` → MinIO, Secret з `MEDIA_*`, NetworkPolicy (egress API на 9000), новий образ.
- **V3:** worker споживає `media.transcode`, `ffmpeg` → HLS 240/480/720p, детерміновані ключі, стан у `media_assets`, повтори, reconciliation, метрики; відтворення переходить зі зразка на власний файл фільму.
- **V4:** `hls.js` з адаптивним бітрейтом і QoE-метрики (старт, буферизація, перемикання якості).

## 12. Свідомі спрощення (LAB)

- Один спільний зразок для всіх фільмів до V3.
- Завантаження зразка в MinIO — під root; `mc admin user add` отримує секрет аргументом.
- Worker не викликає MinIO при прибиранні: покладається на `stale_uploads_expiry` самого MinIO.
- Запізнілий heartbeat старої сесії може один раз перебити нову.
- Немає rate limit на heartbeat (Envoy local rate limit і throttle на клієнті).
- `mc` з Homebrew позначений deprecated (буде вимкнений 2027-07-17); заміна — образ `minio-client` або `aws s3api`.

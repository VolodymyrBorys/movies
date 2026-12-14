# Бекап і відновлення PostgreSQL — покроковий гайд

_Написано 2026-12-14 (фаза C). Для локального кластера власника: PostgreSQL 17.12 (Homebrew), data directory `/opt/homebrew/var/postgresql@17`, primary :5432, репліки :5433/:5434. Механізм і заміри: `docs/progress/backup.md`._

> **Статус:** створення бекапу перевірено (C2), відновлення на момент часу перевірено обома шляхами (C3, 2026-12-14, `scripts/c3-pitr-drill.sh`): pgBackRest — RTO 3.2 с, нативний — 2.2 с, для ~1 GB кластера зі свіжим бекапом. Розділ 6 (повна втрата primary) не прогнаний.

## 0. Головні правила (прочитати перед будь-яким відновленням)

1. **Ніколи не відновлювати в `/opt/homebrew/var/postgresql@17`** і не на порт 5432. Відновлення завжди в окрему директорію на :5440. Заміна робочого кластера — розділ 6, лише при повній втраті primary.
2. **У відновленому кластері вимкнути архівування** (`archive_mode = off`). Інакше він після promote почне пушити свій WAL (новий timeline) у той самий репозиторій pgBackRest і засмітить архів продакшн-кластера.
3. **Репліка — не бекап.** `DROP TABLE` на primary за мілісекунди повторюється на :5433/:5434. Від помилок людей/коду рятує лише PITR.
4. Ціль відновлення беріть **трохи раніше** за аварію: PITR зупиняється за часом **коміту** транзакцій. Час "до аварії" краще записати заздалегідь (розділ 2.3).

## 1. Що в нас є

| Що | Де | Навіщо |
| --- | --- | --- |
| WAL-архів | репозиторій pgBackRest `~/software/postgresql/pgbackrest/archive/demo/` (gzip, ~×21 стиснення) | кожна зміна після бекапу; без нього бекап відновлюється лише на момент свого завершення |
| Бекапи pgBackRest | `~/software/postgresql/pgbackrest/backup/demo/` | основний спосіб (стиснення, перевірка, retention) |
| Нативні бекапи | `~/pg-backup/base-<дата>/` (`pg_basebackup`) | навчальні; не керуються retention — видаляти вручну |
| Конфіг pgBackRest | `~/software/postgresql/pgbackrest/pgbackrest.conf` (`export PGBACKREST_CONFIG=…`, alias `pgb="pgbackrest --stanza=demo"`) | stanza `demo`, `repo1-retention-full=2` |

Архівування вже працює постійно: `archive_command = pgbackrest … archive-push %p`, `archive_timeout = 60` → **RPO ≈ 1 хв** (на тихому кластері незаархівований хвіст WAL — не більше хвилини).

## 2. Зробити бекап ("снепшот")

### 2.1 pgBackRest (основний)

```bash
pgb --type=full backup      # повний: ~12 с, 976 MB БД → 194 MB у репо (C2)
pgb --type=diff backup      # різниця від останнього full
pgb --type=incr backup      # різниця від останнього будь-якого
pgb info                    # що є: мітки бекапів, діапазон WAL
```

- Онлайн: застосунок працює далі. `start-fast=y` у конфігу = негайний checkpoint (короткий сплеск I/O).
- Після кожного бекапу автоматично запускається `expire`: залишає 2 повні (`retention-full=2`) і WAL, потрібний найстаршому з них.
- **Не забувати:** бекапи за розкладом не налаштовані. Без них відновлення = найстаріший бекап + весь WAL після нього (довго; ланцюжок може мати розрив).

### 2.2 Нативний `pg_basebackup` (навчальний)

```bash
mkdir -p ~/pg-backup
pg_basebackup -p 5432 -D ~/pg-backup/base-$(date +%Y%m%dT%H%M) -Fp -X stream --checkpoint=fast --progress
pg_verifybackup ~/pg-backup/base-<дата>       # PG 17 перевіряє лише plain-формат (-Fp)
```

- `-Fp` (plain) — копія data directory як є: її можна перевірити `pg_verifybackup` і одразу запускати. `-Ft -z` (tar.gz) компактніше, але в PG 17 `pg_verifybackup` його не читає (в C2 це дало 2252 хибні помилки "присутній у маніфесті, але не на диску"; підтримка tar з'явилась у PG 18) — перевіряти після розпакування.
- `-X stream` кладе в бекап WAL, потрібний для його консистентності: бекап відновлюється навіть без архіву (але тоді лише на момент свого завершення, без PITR).
- ~1 GB на кожен plain-бекап. Retention немає — старі видаляти вручну.

### 2.3 Точка відновлення перед ризикованою дією

Перед міграцією, масовим UPDATE, ручною правкою в psql:

```sql
SELECT pg_create_restore_point('before-<що-роблю>-<дата>');
SELECT pg_switch_wal();   -- одразу закрити сегмент, щоб він пішов в архів (не чекати 60 с)
```

Тоді при відновленні ціль задається іменем (`recovery_target_name` / `--type=name`) — точніше за час.

### 2.4 Перевірка, що бекап живий

```bash
pgb verify    # цілісність бекапів і безперервність WAL у репо (C1: 17 с)
pgb check     # пише: примусовий pg_switch_wal і перевірка, що сегмент дійшов в архів
```

Справжня перевірка — лише відновлення (розділи 3–4). Бекап, з якого жодного разу не відновлювались, — не бекап.

## 3. Відновити на момент часу через pgBackRest (сценарій "щось видалили")

Мета: підняти **копію** кластера станом на T на :5440, витягнути з неї потрібні дані, повернути їх у робочу БД. Primary весь час працює.

```bash
# 1. Ціль і директорія (час — з таймзоною; трохи ДО аварії)
TARGET="2026-12-14 18:30:00+02"
RESTORE=$HOME/pg-restore/5440
mkdir -p "$RESTORE" && chmod 700 "$RESTORE"      # має бути порожньою

# 2. Відновлення файлів + налаштування recovery (pgBackRest сам пише restore_command і recovery.signal)
pgb restore --pg1-path="$RESTORE" --type=time --target="$TARGET" \
    --target-action=pause --archive-mode=off
#   --set=<мітка>   — конкретний бекап; без нього pgBackRest бере останній, що завершився до TARGET

# 3. Старт на іншому порту (postgresql.conf відновлено з primary — там 5432)
pg_ctl -D "$RESTORE" -o "-p 5440" -l "$RESTORE/restore.log" start

# 4. Дочекатись кінця replay
tail -f "$RESTORE/restore.log"
#   шукати: "recovery stopping before commit of transaction … time …"
#           "pausing at the end of recovery" / "recovery has paused"
psql -p 5440 -d postgres -c "SELECT pg_is_wal_replay_paused(), pg_last_xact_replay_timestamp();"
```

5. **Перевірити дані** на :5440 (read-only, поки на паузі):
   ```bash
   PGOPTIONS='-c lock_timeout=2s' psql -p 5440 -d nebula -c "SELECT count(*) FROM movies;"
   ```
   **Пастка (знайдена в C3, 2026-12-14):** відновлення зупиняється на першому **коміті** після цілі, але записи WAL *до* нього вже відтворені — зокрема блокування `AccessExclusiveLock`, яке бере `DROP`/`TRUNCATE`/`ALTER`. Поки пауза, процес `startup` тримає це блокування за транзакцію, що так і не закомітилась, і будь-яке читання цієї таблиці **чекає вічно** (без `lock_timeout` psql просто "висить"). Інші таблиці читаються нормально. Хто тримає: `SELECT relation::regclass, mode, granted, pid FROM pg_locks WHERE locktype = 'relation';`.
   Щоб прочитати саме цю таблицю — завершити відновлення (`SELECT pg_wal_replay_resume();` = promote: незакомічена транзакція відкочується, блокування знімається).
   Не той момент? Зупинити (`pg_ctl -D "$RESTORE" stop`), очистити директорію, повторити з іншим `TARGET`. Після promote ціль уже не змінити.

6. **Повернути втрачене в робочу БД** (приклад — таблиця):
   ```bash
   pg_dump -p 5440 -d nebula -t <таблиця> --data-only > /tmp/rescue.sql   # або без --data-only, якщо таблицю видалено
   # переглянути файл, потім:
   psql -p 5432 -d nebula -f /tmp/rescue.sql
   ```
   Для рядків — `COPY (SELECT … ) TO STDOUT` з :5440 і `COPY … FROM STDIN` у :5432, з перевіркою конфліктів за ключем. Застосунок у цей момент пише в :5432 — продумати, що робити з даними, які змінились після T. Ручна правка `movies` в psql **обходить outbox**:
   - кеш списку не інвалідується → застарілі сторінки до кінця TTL (≤ ~75 с); одразу: `redis-cli SET movies:list:version "$(uuidgen)"`;
   - відкриті дошки не отримають подію (live board) → оновляться лише при перезавантаженні;
   - перезаписуючи наявний рядок, підніміть `version` (`version = version + 1`): це ETag, інакше чийсь відкритий редактор збереже поверх відновлених даних без 412.

7. **Прибрати:**
   ```bash
   pg_ctl -D "$RESTORE" stop
   rm -rf "$RESTORE"
   ```

## 4. Те саме нативно (з `pg_basebackup` + WAL з архіву pgBackRest)

Показує, що робить `pgb restore` під капотом.

```bash
TARGET="2026-12-14 18:30:00+02"
BASE=~/pg-backup/base-<дата>          # plain-бекап (-Fp), зроблений ДО TARGET
RESTORE=$HOME/pg-restore/5440
CONF=$HOME/software/postgresql/pgbackrest/pgbackrest.conf

# 1. Копія бекапу (сам бекап не чіпаємо — він може знадобитися ще раз)
mkdir -p "$RESTORE" && chmod 700 "$RESTORE"
cp -R "$BASE"/. "$RESTORE"/
#   для tar-бекапу (-Ft -z): tar -xzf "$BASE/base.tar.gz" -C "$RESTORE"
#                            tar -xzf "$BASE/pg_wal.tar.gz" -C "$RESTORE/pg_wal"

# 2. Налаштування recovery (пізніші рядки postgresql.auto.conf перекривають попередні)
cat >> "$RESTORE/postgresql.auto.conf" <<EOF
# --- PITR restore $(date) ---
port = 5440
archive_mode = off
restore_command = 'pgbackrest --config=$CONF --stanza=demo --pg1-path=$RESTORE archive-get %f "%p"'
recovery_target_time = '$TARGET'
recovery_target_action = 'pause'
EOF
#   --config явно: сервер не бачить PGBACKREST_CONFIG з вашого shell.
#   --pg1-path = директорія відновлення, не primary.

# 3. Режим відновлення з архіву
touch "$RESTORE/recovery.signal"

# 4. Старт і далі — як у розділі 3, кроки 4–7
pg_ctl -D "$RESTORE" -l "$RESTORE/restore.log" start
```

Що відбувається: PG бачить `recovery.signal` → читає `backup_label` (з якого місця WAL почати) → просить сегменти через `restore_command` → програє їх по черзі → на першому коміті пізніше за `recovery_target_time` зупиняється і стає на паузу. `SELECT pg_wal_replay_resume();` на паузі = promote: кластер переходить на новий timeline і стає записуваним (уже незалежна копія).

Типові помилки:

| Повідомлення в лозі | Причина |
| --- | --- |
| `requested recovery stop point is before consistent recovery point` | TARGET раніше за кінець бекапу — взяти старіший бекап |
| `could not find WAL file …` / restore_command exit 1 | розрив в архіві або неправильний `--config`/`--stanza` у `restore_command` |
| `lock file "postmaster.pid" already exists` / порт зайнятий | інший процес на :5440 або не той `-p` |
| `recovery ended before configured recovery target was reached` | в архіві немає WAL до TARGET (TARGET у майбутньому або архівування відстало) |

## 5. Retention і місце

- pgBackRest сам видаляє старі бекапи й непотрібний WAL після кожного `backup` (`expire`). Поки повних бекапів менше двох — не видаляє нічого (так архів ріс з червня 2025).
- Перевірено 2026-12-14: третій full → `expire` прибрав бекап з червня 2025 і 18 місяців WAL за 0.5 с (архів 1.2 GB → 124 MB). **Вікно PITR = від початку найстарішого з двох повних бекапів** — що рідше full, то довше вікно і довший replay при відновленні.
- Нативні бекапи в `~/pg-backup/` — вручну. `pg_archivecleanup` до архіву pgBackRest **не застосовувати** — у нього своя структура; лише `pgb expire`.

## 6. Повна втрата primary (не drill — справжня аварія)

Лише коли `/opt/homebrew/var/postgresql@17` втрачено або зіпсовано і репліки теж не годяться:

1. `brew services stop postgresql@17`; переконатися, що процесу немає.
2. Перемістити (не видаляти) старий data directory: `mv /opt/homebrew/var/postgresql@17 /opt/homebrew/var/postgresql@17.broken-$(date +%s)`.
3. `pgb restore` (без `--pg1-path` — у штатне місце; `--type=time` / `--type=default` = до кінця архіву). Архівування **не** вимикати — це знову primary.
4. `brew services start postgresql@17`, перевірити лог; після promote — новий timeline.
5. **Репліки** :5433/:5434 після PITR на старий timeline не підходять → перестворити з нового primary (`pg_basebackup -R`), slots `nebula_replica1/2` створити знову.
6. Застосунок: Redis-кеш списку новий версії не знає → перезапуск API (нова версія кешу на reconnect, P4.5) або `SET movies:list:version` вручну; outbox-рядки, закомічені після TARGET, втрачено разом з даними — події не повторяться.

## 7. Відомі обмеження (LAB)

- Архів і бекапи на тому ж диску, що й дані: втрата диска = втрата всього. Offsite — C6 (MinIO як `repo2`).
- `cipher: none`: репозиторій — вся БД відкритим текстом.
- `data_checksums = off`: бекап не помітить сторінку, зіпсовану до бекапу.
- У data directory лежить чужа тека `repmgr/` (вихідники, `.o`-файли — 225 файлів): потрапляє в кожен бекап. Перенести за межі `postgresql@17` (рішення власника).

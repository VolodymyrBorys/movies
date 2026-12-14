#!/usr/bin/env bash
# P4.0 — Redis recon. READ-ONLY: INFO, CONFIG GET, CLIENT LIST, SCAN, GET of the version key,
# TTL, MEMORY USAGE, SLOWLOG GET, LATENCY LATEST. No SET/DEL/CONFIG SET/FLUSH.
# Cached values are never printed: keys are reduced to their prefix; slowlog shows command
# names and durations only (its arguments can contain cached JSON).
# Note: SCAN/TTL/MEMORY USAGE on a key may update its LRU/LFU access info — harmless while
# maxmemory = 0 (no eviction), slightly biases eviction otherwise.
#
# Run by the owner from the repo root:
#   bash scripts/p4-redis-recon.sh 2>&1 | tee docs/perf/runs/p4-0-redis-recon.txt
#
# Connection: REDIS_URL (default redis://127.0.0.1:6379, db from the URL — the app's default).
# Password: export REDISCLI_AUTH (read by redis-cli, never echoed). Integration tests use db 15:
# REDIS_URL=redis://127.0.0.1:6379/15.
#
# Hypotheses (written before the first run):
#   1. maxmemory 0 (Homebrew default) → no limit, no eviction; policy noeviction. Then P4.4's
#      eviction risk is latent locally but real on managed Redis (ElastiCache sets maxmemory,
#      default policy volatile-lru).
#   2. Persistence: RDB `save` on (default 3600 1 300 100 60 10000), AOF off → a restart
#      restores cache pages, the version key and rate-limit buckets from the last snapshot.
#   3. role master, 0 replicas.
#   4. Keys: one `movies:list:version` without TTL; `movies:v2:list:*` pages with TTL ≤ 75 s,
#      mostly of the current version; `rl:{…}` buckets only if a billable endpoint was hit in
#      the last minutes. Orphaned pages (older versions) only within ≤ 75 s after a write.
#   5. Clients: API + worker (node-redis; lib-name set if Redis ≥ 7.2) + redis_exporter.
set -uo pipefail

REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379}"
SAMPLE="${SAMPLE:-20}"

for bin in redis-cli perl; do
  command -v "$bin" >/dev/null || { echo "$bin not found" >&2; exit 1; }
done

rc() { redis-cli -u "$REDIS_URL" --no-auth-warning "$@" | tr -d '\r'; }

if [[ "$(rc PING 2>&1)" != "PONG" ]]; then
  echo "cannot PING $REDIS_URL (set REDISCLI_AUTH if a password is required)" >&2
  exit 1
fi

section() { echo; echo "=== $*"; }

# INFO <section> <field>... → only those fields, indented.
info() {
  local sec="$1"; shift
  local re; re="^($(IFS='|'; echo "$*")):"
  rc INFO "$sec" | grep -E "$re" | sed 's/^/  /'
}

echo "p4-redis-recon $(date -u +%Y-%m-%dT%H:%M:%SZ) url=${REDIS_URL##*@} (credentials not shown)"

section "server"
info server redis_version redis_mode os arch_bits uptime_in_seconds config_file executable io_threads_active

section "config (CONFIG GET; may be denied by ACL)"
for p in maxmemory maxmemory-policy maxmemory-samples \
         save appendonly appendfsync dir dbfilename \
         timeout tcp-keepalive maxclients hz lazyfree-lazy-eviction lazyfree-lazy-expire \
         enable-debug-command protected-mode bind port databases latency-monitor-threshold; do
  v="$(rc CONFIG GET "$p" 2>&1 | sed -n 2p)"
  printf '  %-28s %s\n' "$p" "${v:-<empty>}"
done

section "memory"
info memory used_memory_human used_memory_rss_human used_memory_peak_human used_memory_dataset_perc \
  maxmemory_human maxmemory_policy mem_fragmentation_ratio total_system_memory_human

section "persistence"
info persistence loading rdb_changes_since_last_save rdb_bgsave_in_progress \
  rdb_last_bgsave_status rdb_last_bgsave_time_sec aof_enabled aof_last_write_status
last_save="$(rc LASTSAVE)"
[[ "$last_save" =~ ^[0-9]+$ ]] && echo "  last RDB save: $(( $(date +%s) - last_save )) s ago"

section "replication"
info replication role connected_slaves master_failover_state

section "stats (cumulative since start)"
info stats total_connections_received total_commands_processed instantaneous_ops_per_sec \
  rejected_connections expired_keys evicted_keys keyspace_hits keyspace_misses
rc INFO stats | perl -ne '$h = $1 if /^keyspace_hits:(\d+)/; $m = $1 if /^keyspace_misses:(\d+)/;
  END { printf "  server-wide hit ratio: %.2f%% (every key read: version key, pages, limiter HMGET)\n",
        100 * $h / ($h + $m) if $h + $m > 0 }'

section "clients (CLIENT LIST grouped; addresses not shown)"
info clients connected_clients blocked_clients
rc CLIENT LIST | perl -ne '
  my %f = map { /^([^=]+)=(.*)$/ ? ($1, $2) : () } split / /;
  my $k = sprintf "lib=%s name=%s db=%s", $f{"lib-name"} || "-", $f{name} || "-", $f{db} // "?";
  $c{$k}++; END { printf "  %4d  %s\n", $c{$_}, $_ for sort keys %c }'

section "keyspace"
rc INFO keyspace | grep '^db' | sed 's/^/  /' || echo "  (empty)"

KEYS_FILE="$(mktemp "${TMPDIR:-/tmp}/p4-keys.XXXXXX")"
trap 'rm -f "$KEYS_FILE"' EXIT
rc --scan --count 1000 > "$KEYS_FILE"

section "key census (SCAN of this db: $(wc -l < "$KEYS_FILE" | tr -d ' ') keys)"
perl -ne 'chomp; my $p;
  if (/^rl:\{([^}]*)\}:(ip|global)/) { $p = "rl:{$1}:$2*" }
  elsif (/^movies:v2:list:/)         { $p = "movies:v2:list:*" }
  else { my @s = split /:/; $p = @s > 2 ? "$s[0]:$s[1]:*" : $_ }
  $c{$p}++; END { printf "  %7d  %s\n", $c{$_}, $_ for sort { $c{$b} <=> $c{$a} } keys %c }' "$KEYS_FILE"

section "movies:list:version"
VER="$(rc GET movies:list:version)"
echo "  value: ${VER:-<missing>}  ttl: $(rc TTL movies:list:version) (-1 = no TTL, -2 = missing)"

section "list pages by version (current vs orphaned)"
grep '^movies:v2:list:' "$KEYS_FILE" | CUR="$VER" perl -ne '
  $c{$1}++ if /:list:v([^:]+):/;
  END { print "  (none)\n" unless %c;
        printf "  %7d  v%s  %s\n", $c{$_}, $_, ($_ eq $ENV{CUR} ? "<- current" : "orphaned")
          for sort { $c{$b} <=> $c{$a} } keys %c }'

# Up to SAMPLE keys of a class: MEMORY USAGE and TTL (values never read).
sample_class() {
  local label="$1" pattern="$2" keys
  keys="$(grep -E "$pattern" "$KEYS_FILE" | head -n "$SAMPLE")"
  if [[ -z "$keys" ]]; then echo "  $label: none"; return; fi
  while IFS= read -r k; do
    echo "$(rc MEMORY USAGE "$k") $(rc TTL "$k")"
  done <<< "$keys" | LABEL="$label" perl -ne '
    my ($m, $t) = split; next unless $m =~ /^\d+$/;   # expired between SCAN and now
    $n++; $sum += $m; $max = $m if $m > $max;
    if ($t == -1) { $noexp++ } else { $tmin = $t if !defined $tmin || $t < $tmin; $tmax = $t if $t > $tmax }
    END { if (!$n) { print "  $ENV{LABEL}: sampled keys expired during the scan\n"; exit }
          printf "  %-20s n=%-3d mem avg %6d B, max %6d B; ttl %s s; without ttl %d\n",
            $ENV{LABEL}, $n, $sum / $n, $max, (defined $tmin ? "$tmin..$tmax" : "-"), $noexp }'
}

section "sampled keys (≤ $SAMPLE per class)"
sample_class "list pages" '^movies:v2:list:'
sample_class "rate-limit buckets" '^rl:\{'
sample_class "other" '^([^mr]|m[^o]|r[^l]|movies:[^v]|movies:v[^1])'

section "slowlog (last 5: id, age, duration, command name — arguments omitted)"
rc --json SLOWLOG GET 5 | perl -MJSON::PP -0777 -ne '
  my $e = eval { decode_json($_) } or do { print "  (cannot parse slowlog)\n"; exit };
  print "  (empty)\n" unless @$e;
  printf "  #%s  %ss ago  %d us  %s\n", $_->[0], time - $_->[1], $_->[2], uc($_->[3][0] // "?") for @$e'
echo "  slowlog-log-slower-than: $(rc CONFIG GET slowlog-log-slower-than | sed -n 2p) us"

section "latency monitor (LATENCY LATEST)"
out="$(rc LATENCY LATEST)"
echo "${out:-  (no events or monitor off)}" | sed 's/^\([^ ]\)/  \1/'

echo
echo "done"

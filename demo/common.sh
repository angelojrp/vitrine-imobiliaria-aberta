# Funções da preparação da imagem (prepare.sh) e do início do contêiner (start.sh).
# shellcheck shell=bash disable=SC2034
export PATH=/usr/lib/postgresql/18/bin:/usr/sbin:$PATH
PG=/dados/pg MY=/dados/mysql RUN=/tmp/demo LOGS=/tmp/demo/logs
DEMO=/opt/vitrine/demo
mkdir -p "$LOGS"
ulimit -n 4096 2>/dev/null || true

# PID de cada serviço, para saber qual parou.
declare -A PIDS=()

random_key() { head -c 32 /dev/urandom | base64 | tr -d '\n'; }

# start_service <nome> <comando...>: em segundo plano, com o log em $LOGS/<nome>.log.
start_service() {
  local name="$1"
  shift
  "$@" > "$LOGS/$name.log" 2>&1 &
  PIDS[$name]=$!
}

# O que ajuda a entender uma falha na máquina de quem avalia.
diagnose() {
  echo
  echo "O serviço \"$1\" parou ou não respondeu."
  echo "Máquina: $(uname -m) (imagem: $(dpkg --print-architecture)), $(nproc) CPUs," \
    "$(awk '/MemTotal/{t=$2} /MemAvailable/{a=$2} END{printf "%d MB de memória, %d MB livres", t/1024, a/1024}' /proc/meminfo)"
  local limit=/sys/fs/cgroup/memory.max
  if [ -r "$limit" ] && [ "$(cat "$limit")" != max ]; then
    echo "Limite do contêiner: $(($(cat "$limit") / 1048576)) MB," \
      "$(($(cat /sys/fs/cgroup/memory.current) / 1048576)) MB em uso," \
      "$(awk '/^oom_kill /{print $2}' /sys/fs/cgroup/memory.events) processo(s) encerrado(s) por falta de memória"
  fi
  echo "--- fim do log de $1"
  tail -n 40 "$LOGS/$1.log" || true
}

# wait_http <nome do serviço> <endereço>: até 4 minutos, ou até o processo parar.
wait_http() {
  node --input-type=module -e '
    const [url, pid] = process.argv.slice(1);
    const end = Date.now() + 240_000;
    const alive = () => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
    while (Date.now() < end && alive()) {
      if (await fetch(url).then((r) => r.ok, () => false)) process.exit(0);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    process.exit(1);
  ' "$2" "${PIDS[$1]}" || { diagnose "$1"; return 1; }
}

start_databases() {
  # Nenhum banco está rodando aqui: um arquivo de PID só sobra de uma parada forçada.
  rm -f "$PG/postmaster.pid"
  start_service postgres postgres -D "$PG" -c listen_addresses=127.0.0.1 \
    -c unix_socket_directories="$RUN" -c shared_buffers=64MB -c max_connections=40
  # Sem o teto do buffer pool, o MariaDB reserva 8 TB de endereços, e sob emulação o
  # processo é encerrado. O AIO nativo também não funciona em toda máquina.
  start_service mariadb mariadbd --no-defaults --datadir="$MY" --socket="$RUN/mysql.sock" \
    --pid-file="$RUN/mysql.pid" --bind-address=127.0.0.1 --port=3306 \
    --innodb-buffer-pool-size=64M --innodb-buffer-pool-size-max=64M \
    --innodb-use-native-aio=OFF --performance-schema=OFF --character-set-server=utf8mb4
  local _
  for _ in $(seq 720); do
    pg_isready -q -h 127.0.0.1 -U demo -d postgres \
      && mariadb-admin --no-defaults --socket="$RUN/mysql.sock" ping > /dev/null 2>&1 && return 0
    kill -0 "${PIDS[postgres]}" 2> /dev/null || { diagnose postgres; return 1; }
    kill -0 "${PIDS[mariadb]}" 2> /dev/null || { diagnose mariadb; return 1; }
    sleep 0.25
  done
  diagnose postgres
  diagnose mariadb
  return 1
}

# site_sql <número> <comando>
site_sql() { mariadb --no-defaults --socket="$RUN/mysql.sock" -udemo -pdemo "imobiliaria$1" -N -e "$2"; }

# Processo de uma imobiliária: porta 3000+N, banco e pasta de fotos próprios.
# NODE_ENV=development porque a Imobiliária Aberta exige https em produção.
run_site() {
  cd "/opt/sites/imobiliaria$1" || return 1
  exec env NODE_ENV=development HOST=0.0.0.0 PORT="300$1" BASE_URL="http://localhost:300$1" \
    AUTH_SECRET="$(random_key)" DATABASE_URL="mysql://demo:demo@127.0.0.1:3306/imobiliaria$1" \
    MEDIA_DIR="/dados/fotos$1" DEMO_MODE=true LOG_LEVEL=warn \
    UPDATE_CHECK_URL='' NEWS_FEED_URL='' STATS_URL='' \
    node --max-old-space-size=256 --import "$DEMO/local-only.ts" dist/server.js
}

start_sites() {
  local n
  for n in 1 2 3; do start_service "imobiliaria$n" run_site "$n"; done
  for n in 1 2 3; do wait_http "imobiliaria$n" "http://localhost:300$n/healthz" || return 1; done
}

# Variáveis da vitrine, com uma chave mestra nova a cada chamada.
vitrine_environment() {
  export NODE_ENV=production DATABASE_URL=postgres://demo@127.0.0.1:5432/vitrine \
    PUBLIC_URL=http://localhost:3000 PORT=3000 THEME_DIR="$DEMO/theme" \
    MEDIA_DIR=/dados/fotos-vitrine \
    FEED_ALLOW_PRIVATE=true FEED_READ_INTERVAL=1m ROBOTS_DISALLOW_ALL=true LOG_LEVEL=warn \
    MARKETPLACE_NAME="Vitrine de demonstração" FEED_KEY_ACTIVE=k1
  FEED_KEYS="k1:$(random_key)"
  export FEED_KEYS
}

run_web() {
  cd /opt/vitrine || return 1
  exec node --max-old-space-size=256 --import "$DEMO/local-only.ts" --import "$DEMO/operator.ts" dist/web.js
}

run_worker() {
  cd /opt/vitrine || return 1
  exec node --max-old-space-size=256 dist/worker.js
}

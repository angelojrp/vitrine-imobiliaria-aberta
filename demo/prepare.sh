#!/bin/bash
# Na construção da imagem: cria os bancos, carrega os imóveis e as fotos e conecta as
# três imobiliárias, com as fotos copiadas pela vitrine. A construção falha se alguma não
# conectar, não tiver ofertas ou tiver foto não copiada.
set -euo pipefail
. /opt/vitrine/demo/common.sh

initdb -D "$PG" -U demo --auth=trust --encoding=UTF8 --locale=C.UTF-8 > "$LOGS/initdb.log"
mariadb-install-db --no-defaults --datadir="$MY" --auth-root-authentication-method=normal \
  --skip-test-db > "$LOGS/install-db.log" 2>&1
start_databases

createdb -h 127.0.0.1 -U demo vitrine
for n in 1 2 3; do
  mkdir -p "/dados/fotos$n"
  echo "CREATE DATABASE imobiliaria$n CHARACTER SET utf8mb4;"
  for host in 127.0.0.1 localhost; do
    echo "GRANT ALL ON imobiliaria$n.* TO demo@'$host' IDENTIFIED BY 'demo';"
  done
done | mariadb --no-defaults --socket="$RUN/mysql.sock" -uroot

vitrine_environment
mkdir -p "$MEDIA_DIR"
(cd /opt/vitrine && node dist/cli.js migrate)
# Municípios fictícios: só nesta imagem e no piloto da busca por agentes.
psql -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U demo -f "$DEMO/municipalities.sql" vitrine

start_sites
node "$DEMO/connect.ts" || { for n in 1 2 3; do diagnose "imobiliaria$n"; done; exit 1; }

kill "${PIDS[imobiliaria1]}" "${PIDS[imobiliaria2]}" "${PIDS[imobiliaria3]}"
wait "${PIDS[imobiliaria1]}" "${PIDS[imobiliaria2]}" "${PIDS[imobiliaria3]}" || true
kill -INT "${PIDS[postgres]}"
kill -TERM "${PIDS[mariadb]}"
wait "${PIDS[postgres]}" "${PIDS[mariadb]}" || true
rm -rf "$RUN"

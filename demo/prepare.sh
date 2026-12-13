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
# Municípios fictícios, com códigos que o IBGE não usa: só nesta imagem.
psql -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U demo vitrine <<'SQL'
insert into states (code, abbr, name) values (59, 'EX', 'Estado Exemplo');
insert into municipalities (code, name, state, slug, name_key) values
  (5999999, 'Cidade Exemplo', 'EX', 'cidade-exemplo', 'cidade exemplo'),
  (5999998, 'Porto Modelo', 'EX', 'porto-modelo', 'porto modelo'),
  (5999997, 'Vila Fictícia', 'EX', 'vila-ficticia', 'vila ficticia');
SQL

start_sites
node "$DEMO/connect.ts" || { for n in 1 2 3; do diagnose "imobiliaria$n"; done; exit 1; }

kill "${PIDS[imobiliaria1]}" "${PIDS[imobiliaria2]}" "${PIDS[imobiliaria3]}"
wait "${PIDS[imobiliaria1]}" "${PIDS[imobiliaria2]}" "${PIDS[imobiliaria3]}" || true
kill -INT "${PIDS[postgres]}"
kill -TERM "${PIDS[mariadb]}"
wait "${PIDS[postgres]}" "${PIDS[mariadb]}" || true
rm -rf "$RUN"

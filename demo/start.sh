#!/bin/bash
# No início do contêiner: datas de hoje, chaves novas e os serviços, vigiados até o fim.
set -euo pipefail

# Os links, as fotos e os painéis sem senha só servem nesta máquina.
if [ "${PUBLIC_URL:-http://localhost:3000}" != "http://localhost:3000" ]; then
  echo "A demonstração só funciona em http://localhost:3000 e não aceita outro PUBLIC_URL." >&2
  echo "Os painéis abrem sem senha: ela não pode ser publicada. Para uma vitrine de verdade," >&2
  echo "use a imagem vitrine-imobiliaria-aberta." >&2
  exit 1
fi

READY=/tmp/demo-pronta
rm -f "$READY"
. /opt/vitrine/demo/common.sh

stop() {
  rm -f "$READY"
  # O PostgreSQL encerra na hora com INT; com TERM, espera as conexões.
  kill -INT "${PIDS[postgres]:-}" 2> /dev/null || true
  # shellcheck disable=SC2046
  kill $(jobs -p) 2> /dev/null || true
  wait || true
}
trap 'stop; exit 0' TERM INT

echo "Iniciando a demonstração..."
start_databases
# Marca vencida: cada imobiliária recarrega os dados ao iniciar, com as datas contadas de hoje.
for n in 1 2 3; do
  site_sql "$n" "update app_settings set value = '{}' where \`key\` = 'demo.restored'"
done
start_sites
vitrine_environment
node "$DEMO/connect.ts" || { stop; exit 1; }
start_service worker run_worker
start_service web run_web
wait_http web http://localhost:3000/healthz
touch "$READY"

cat <<'TEXT'

  Demonstração pronta. Imobiliárias, imóveis e imagens fictícios, só nesta máquina.

  Vitrine                   http://localhost:3000
  Painel do operador        http://localhost:3000/demonstracao/operador

  Imobiliária Exemplo       http://localhost:3001   painel: http://localhost:3001/demonstracao
  Litoral Modelo Imóveis    http://localhost:3002   painel: http://localhost:3002/demonstracao
  Serra Fictícia Imóveis    http://localhost:3003   painel: http://localhost:3003/demonstracao

  Mude um preço no painel de uma imobiliária: em cerca de 1 minuto ele muda na vitrine.
  Para sair, Ctrl+C. Nada fica guardado.

TEXT

# Todos os serviços ficam no ar até o fim: se um parar, mostra qual e por quê.
stopped=""
wait -n -p stopped || true
for name in "${!PIDS[@]}"; do
  if [ "${PIDS[$name]}" = "$stopped" ]; then diagnose "$name"; fi
done
stop
exit 1

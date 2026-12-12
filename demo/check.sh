#!/usr/bin/env bash
# Sobe a demonstração com 2 GB de memória e a confere (#108). Não publica portas: as
# conferências rodam dentro do contêiner. Uso: make demo demo-check
set -euo pipefail

IMAGE="${DEMO_IMAGE:-vitrine-imobiliaria-aberta-demo:dev}"
VITRINE_IMAGE="${VITRINE_IMAGE:-vitrine-imobiliaria-aberta:dev}"
name="vitrine-demo-check-$$"
trap 'docker rm -f "$name" > /dev/null 2>&1 || true' EXIT

fail() {
  echo "demo-check: $*" >&2
  docker logs "$name" 2>&1 | tail -n 80 >&2 || true
  exit 1
}

# Sobe um contêiner novo e espera ficar pronto.
start() {
  docker rm -f "$name" > /dev/null 2>&1 || true
  docker run -d --name "$name" --memory 2g --memory-swap 2g "$IMAGE" > /dev/null
  for _ in $(seq 180); do
    case "$(docker inspect -f '{{.State.Status}} {{.State.Health.Status}}' "$name")" in
      "running healthy") return 0 ;;
      exited*) break ;;
    esac
    sleep 1
  done
  fail "a demonstração não ficou pronta"
}

# Finais das chaves do feed, só para comparar duas execuções.
keys() {
  docker exec "$name" psql -h 127.0.0.1 -U demo vitrine -Atc \
    "select string_agg(key_last4, ' ' order by base_url) from site_connections"
}

start
docker exec "$name" node /opt/vitrine/demo/check.ts || fail "a conferência falhou"
first="$(keys)"
start
[ "$first" != "$(keys)" ] || fail "duas execuções com as mesmas chaves"
echo "chaves diferentes em duas execuções"

if refused="$(docker run --rm -e PUBLIC_URL=https://vitrine.example.com "$IMAGE" 2>&1)"; then
  fail "a imagem iniciou com um endereço público"
fi
grep -q "não pode ser publicada" <<< "$refused" || fail "recusa sem explicação: $refused"
echo "PUBLIC_URL pública recusada"

# Se um serviço para, o contêiner termina e mostra qual foi, a máquina e o log dele.
docker exec "$name" pkill -f dist/worker.js || fail "o worker não estava rodando"
docker wait "$name" > /dev/null
diagnosis="$(docker logs "$name" 2>&1)"
grep -q 'O serviço "worker" parou' <<< "$diagnosis" || fail "parada sem diagnóstico"
grep -q "MB de memória" <<< "$diagnosis" || fail "diagnóstico sem a memória"
echo "parada de um serviço mostrada com o diagnóstico"

if docker run --rm --entrypoint sh "$VITRINE_IMAGE" -c \
  'ls -d /app/demo /app/src 2> /dev/null || grep -rlE "demonstracao/operador|Cidade Exemplo" /app --exclude-dir=node_modules'; then
  fail "a imagem de produção tem partes da demonstração"
fi
echo "imagem de produção sem a demonstração"

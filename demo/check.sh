#!/usr/bin/env bash
# Sobe a demonstração com 2 GB de memória e a confere (#108). Não publica portas: as
# conferências rodam dentro do contêiner. No fim, mostra o tamanho, a memória e o tempo.
# Uso: make demo demo-check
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

# Do início do contêiner até o aviso de pronta, pelos horários do Docker.
seconds_to_ready() {
  local started ready
  started="$(docker inspect -f '{{.State.StartedAt}}' "$name")"
  ready="$(docker logs -t "$name" 2> /dev/null | awk '/Demonstração pronta/{print $1}')"
  # O date do contêiner, porque o do macOS não lê estes horários.
  docker exec "$name" sh -c 'echo $(($(date -d "$1" +%s) - $(date -d "$2" +%s)))' - "$ready" "$started"
}

# Memória em MB: o pico inclui o cache de disco, que o sistema devolve quando precisa. Um
# kernel sem memory.peak (antes do 5.19) ou sem cgroup v2 fica sem a medida, e não sem a conferência.
memory() {
  docker exec "$name" sh -c '
    cd /sys/fs/cgroup
    anon="$(awk "/^anon /{print int(\$2 / 1048576)}" memory.stat 2> /dev/null)"
    peak="$(awk "{print int(\$1 / 1048576)}" memory.peak 2> /dev/null)"
    echo "${anon:-?} MB dos processos, pico de ${peak:-?} MB com o cache de disco"
  '
}

start
seconds="$(seconds_to_ready)"
docker exec "$name" node /opt/vitrine/demo/check.ts || fail "a conferência falhou"
used="$(memory)"
machine="$(docker exec "$name" sh -c 'echo "$(uname -m), $(nproc) CPUs"')"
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

# Medidas de docs/avaliacao.md. O download é o tamanho comprimido, aproximado.
download="$(docker save "$IMAGE" | gzip -c | wc -c)"
disk="$(docker run --rm --user root --entrypoint du "$IMAGE" -sxm / | cut -f1)"
echo "medidas em $machine: pronta em ${seconds} s; $used;" \
  "download de $((download / 1000000)) MB; $disk MB em disco"

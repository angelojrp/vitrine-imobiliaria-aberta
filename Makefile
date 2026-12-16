# Fonte única dos comandos do projeto. O CI chama os mesmos alvos.
#
# Localmente, os comandos de Node.js rodam no contêiner `tools` (Node.js 24), e o
# host só precisa de docker, make e git. No CI, `RUN=` (vazio) roda direto no
# Node.js do job.

COMPOSE ?= docker compose -f compose.yaml -f compose.dev.yaml
RUN ?= $(COMPOSE) --profile tools run --rm tools

export HOST_UID := $(shell id -u)
export HOST_GID := $(shell id -g)

.DEFAULT_GOAL := help

.PHONY: help up down logs ps install lint format typecheck test build docs-check site-check check image adapter-image demo demo-check ibge db-generate clean

help: ## Lista os alvos
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-12s %s\n", $$1, $$2}'

# O Compose lê o .env; na primeira execução ele é criado a partir do .env.example,
# com uma chave mestra nova gerada na hora (FEED_KEYS, ADR-001 item 5).
.env:
	key="$$(head -c 32 /dev/urandom | base64 | tr -d '\n')" && \
	  sed -e "s|^FEED_KEYS=$$|FEED_KEYS=k1:$$key|" -e "s|^FEED_KEY_ACTIVE=$$|FEED_KEY_ACTIVE=k1|" \
	  .env.example > .env

# ── Ambiente local ──────────────────────────────────────────────────────────────

up: .env ## Sobe db, migrate, web e worker com a imagem do código local (http://localhost:3000)
	mkdir -p theme media
	$(COMPOSE) up -d --build --wait db web worker

down: ## Para o ambiente local (mantém o banco)
	$(COMPOSE) --profile tools down

logs: ## Acompanha os logs do ambiente local
	$(COMPOSE) logs -f

ps: ## Estado dos serviços
	$(COMPOSE) ps -a

# ── Qualidade ───────────────────────────────────────────────────────────────────

install: .env ## Reinstala as dependências (npm ci)
	$(RUN) npm ci

# Instala as dependências quando faltam ou quando o package-lock.json muda.
node_modules: package-lock.json | .env
	$(RUN) npm ci
	@touch node_modules

# O adaptador de referência tem as próprias dependências, fora da vitrine (ADR-017).
adapters/vrsync/node_modules: adapters/vrsync/package-lock.json | .env
	$(RUN) npm ci --prefix adapters/vrsync
	@touch adapters/vrsync/node_modules

lint: .env node_modules ## Lint e formatação (Biome)
	$(RUN) npm run lint

format: .env node_modules ## Corrige a formatação (Biome)
	$(RUN) npm run format

typecheck: .env node_modules adapters/vrsync/node_modules ## Verificação de tipos (tsc --noEmit)
	$(RUN) npm run typecheck

test: .env node_modules adapters/vrsync/node_modules ## Testes com cobertura contra PostgreSQL real (banco de testes separado)
	$(RUN) npm test

build: .env node_modules ## Compila para dist/
	$(RUN) npm run build

docs-check: .env node_modules ## Links relativos, âncoras, landing page e caminhos dos blueprints
	$(RUN) npm run docs-check

site-check: docs-check ## Confere a landing page (site/): links, contraste, CSP e textos
	$(RUN) npx vitest run test/site.test.ts

check: lint typecheck test docs-check ## Tudo o que o CI roda, menos a imagem

image: ## Constrói a imagem da aplicação
	docker build --target runtime -t vitrine-imobiliaria-aberta:dev .

adapter-image: ## Constrói a imagem do adaptador de referência do VRSync
	docker build -t vitrine-adaptador-vrsync:dev adapters/vrsync

# ── Demonstração ────────────────────────────────────────────────────────────────

demo: image ## Monta a imagem de demonstração, com três imobiliárias fictícias conectadas
	docker build -t vitrine-imobiliaria-aberta-demo:dev demo

demo-check: ## Sobe a imagem de demonstração e a confere (rode `make demo` antes)
	demo/check.sh

# ── Banco ───────────────────────────────────────────────────────────────────────

db-generate: .env node_modules ## Gera a migração SQL a partir do schema Drizzle (revise o SQL no PR)
	$(RUN) npx drizzle-kit generate

ibge: .env node_modules ## Atualiza data/ibge/ e gera a migração dos municípios (ADR-005)
	$(RUN) sh -c 'npx tsx scripts/ibge-localidades.ts baixar && \
	  npx drizzle-kit generate --custom --name ibge_localidades && \
	  npx tsx scripts/ibge-localidades.ts migracao "$$(ls drizzle/*_ibge_localidades.sql | sort | tail -n 1)"'

clean: ## Remove o ambiente local, inclusive o banco de desenvolvimento
	$(COMPOSE) --profile tools down -v

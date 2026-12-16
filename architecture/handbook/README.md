# Handbooks de codificação

Os **handbooks** são a versão prática do blueprint [`vitrine-regional`](../blueprint-vitrine-regional.yaml), voltada à etapa de codificação. Os documentos em [`../blueprint/`](../blueprint/) são a fonte normativa: regras, contratos e invariantes. Os handbooks traduzem essas regras em passos, checklists e "faça / não faça".

## Como usar (obrigatório)

> **Antes de codificar qualquer tarefa, leia o handbook do escopo correspondente.** Esta é uma regra do projeto. Veja o [`AGENTS.md`](../../AGENTS.md).

1. Identifique o escopo da tarefa: **backend**, **infra** ou **tema**.
2. Leia o handbook do escopo (tabela abaixo).
3. Consulte o blueprint YAML do escopo quando precisar de detalhe normativo.
4. Se a tarefa cruza escopos, leia o handbook de cada escopo afetado. A página da oferta, por exemplo, envolve o backend (modelo de visão, rota e SEO) e o tema (template).
5. Se a tarefa exige uma decisão que afeta outros componentes, registre um [ADR](../../docs/adr/README.md) antes de codificar.
6. Ao implementar uma seção `planned`, descreva o código real no blueprint e mude o status para `implemented` no mesmo PR.

## Escopos

| Escopo | Para quem | Handbook | Blueprint (normativo) |
| --- | --- | --- | --- |
| Backend | Quem mexe em `src/`, `templates/panel/`, `drizzle/` e `test/`: web, painel, worker, banco, busca, SEO e segurança | [handbook-backend.md](handbook-backend.md) | [blueprint-backend.yaml](../blueprint/blueprint-backend.yaml) |
| Infra | Quem mexe em `Dockerfile`, `compose*.yaml`, `Makefile`, `.github/`, `scripts/`, `demo/`, `site/` e no guia de operação | [handbook-infra.md](handbook-infra.md) | [blueprint-infra.yaml](../blueprint/blueprint-infra.yaml) |
| Tema | Quem mexe em `templates/public/`, `assets/` e `src/views/`, ou cria um tema para uma vitrine | [handbook-tema.md](handbook-tema.md) | [blueprint-tema.yaml](../blueprint/blueprint-tema.yaml) |

## Precedência

Em caso de conflito entre handbook e blueprint, **o blueprint YAML prevalece**. Se notar divergência, corrija o handbook ou abra uma issue. Quando um ADR muda uma regra, o blueprint e o handbook mudam no mesmo PR. Um blueprint que contradiz um ADR aceito é um erro: corrija o blueprint ou registre um ADR novo.

Os links e os caminhos citados serão conferidos pelo `docs-check`, que entra com o esqueleto (#3) e roda também no CI.

## Variáveis do projeto

- Node.js 24 LTS · TypeScript estrito · Fastify 5 · TypeBox · LiquidJS · Drizzle com postgres.js · PostgreSQL 18 (mínimo 17)
- ESM (`NodeNext`): imports relativos terminam em `.js`
- API do tema: versão 1.0 ([ADR-006](../../docs/adr/adr-006-contrato-do-tema.md))
- Papéis do painel: `admin` e `operator` ([ADR-002](../../docs/adr/adr-002-autenticacao-e-papeis-do-painel.md)); autenticação `local` (padrão) ou `oidc` ([ADR-007](../../docs/adr/adr-007-autenticacao-local-ou-oidc.md))
- Documentação em português do Brasil. Identificadores, banco e contratos em inglês. Caminhos públicos em português ([ADR-004](../../docs/adr/adr-004-urls-canonica-e-indexacao.md))

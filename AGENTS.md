# Orientações para trabalhar no repositório

Vale para contribuidores e agentes de código.

- Leia o [README](README.md) e o [ADR-001](docs/adr/adr-001-hospedagem-e-stack.md) antes de propor mudanças de escopo.
- Escreva a documentação em **português do Brasil**. Use **inglês** em identificadores de código, nomes de tabelas e colunas, contratos técnicos e campos dos modelos de visão, e documente o significado em português. Os caminhos públicos das páginas ficam em português ([ADR-004](docs/adr/adr-004-urls-canonica-e-indexacao.md)).
- Use **dados fictícios** nos exemplos e nos testes: domínios `example.com` ou `.test`, nomes e telefones inventados, chaves geradas na hora. Mantenha credenciais e dados pessoais fora do repositório.
- Não cite provedores de hospedagem pelo nome. Descreva requisitos (versões, recursos, limites).
- Commits e títulos de PR seguem `tipo(escopo opcional): descrição` (`feat`, `fix`, `docs`...).
- A vitrine depende só do **contrato público do feed v2** e do protocolo de marketplace v1, da Imobiliária Aberta **v0.11.0 ou superior** ([ADR-009](docs/adr/adr-009-leitura-pelo-feed-v2.md) e [ADR-011](docs/adr/adr-011-copia-local-das-fotos.md)). Não importe código do Imobiliária Aberta.

## Contexto de arquitetura: leia o handbook antes de codificar

A documentação de arquitetura tem três camadas:

- **ADRs** ([`docs/adr/`](docs/adr/README.md)) registram o **porquê** de cada decisão.
- **Blueprints** ([`architecture/`](architecture/blueprint-vitrine-regional.yaml)) trazem as **regras normativas** por escopo, em YAML.
- **Handbooks** ([`architecture/handbook/`](architecture/handbook/README.md)) traduzem os blueprints em **passos, checklists e "faça / não faça"**.

Regras:

1. **Antes de qualquer tarefa de código, identifique o escopo e leia o handbook correspondente:** [backend](architecture/handbook/handbook-backend.md), [infra](architecture/handbook/handbook-infra.md) ou [tema](architecture/handbook/handbook-tema.md). Se a tarefa cruza escopos, leia todos os afetados.
2. **Precedência:** em caso de conflito, o blueprint YAML prevalece sobre o handbook. Corrija o handbook quando notar divergência.
3. **Mesmo PR:** um ADR que muda uma regra atualiza o blueprint e o handbook afetados no mesmo PR. Uma decisão que afeta outros componentes vira ADR antes de entrar no blueprint ([modelo](docs/adr/_ADR-TEMPLATE.md)). Um ADR aceito não é reescrito: a mudança vira um ADR novo.
4. Ao implementar uma seção `planned` do blueprint, descreva o código real e mude o status para `implemented` no mesmo PR.
5. Toda mudança que envolva autenticação, painel, chaves do feed, leitura do feed, dados pessoais, renderização ou o tema segue o checklist de segurança do handbook do escopo: [backend](architecture/handbook/handbook-backend.md#10-checklist-de-segurança), [infra](architecture/handbook/handbook-infra.md#8-checklist-de-segurança) ou [tema](architecture/handbook/handbook-tema.md#7-checklist-de-segurança).
6. Mudar um modelo de visão ou um template público é mudar a **API do tema** ([ADR-006](docs/adr/adr-006-contrato-do-tema.md)): atualize o catálogo do blueprint de tema e a versão da API.

# Registros de decisão de arquitetura (ADRs)

Cada ADR registra uma decisão com contexto, decisão, alternativas consideradas e consequências. Um ADR aceito não é reescrito: uma mudança de rumo vira um ADR novo, que substitui o anterior.

| ADR | Decisão | Status |
| --- | --- | --- |
| [ADR-001](adr-001-hospedagem-e-stack.md) | Hospedagem e stack | Aceito |
| [ADR-002](adr-002-autenticacao-e-papeis-do-painel.md) | Autenticação e papéis do painel | Aceito |
| [ADR-003](adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md) | Retenção dos dados das ofertas e dos sites (detalha o item 3 do ADR-001) | Aceito |
| [ADR-004](adr-004-urls-canonica-e-indexacao.md) | URLs, canônica e indexação das páginas públicas | Aceito |
| [ADR-005](adr-005-municipios-pela-tabela-do-ibge.md) | Municípios pela tabela do IBGE (detalha os itens 3 e 7 do ADR-001) | Aceito |
| [ADR-006](adr-006-contrato-do-tema.md) | Contrato do tema (detalha o item 2 do ADR-001) | Aceito |
| [ADR-007](adr-007-autenticacao-local-ou-oidc.md) | Autenticação do painel: local ou OIDC (substitui a alternativa F do ADR-002) | Aceito |
| [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md) | Conexão dos sites pelo protocolo de marketplace v1 (ajusta os itens 4 a 6 do ADR-001, as permissões do ADR-002 e os itens 1 e 2 do ADR-003) | Aceito |
| [ADR-009](adr-009-leitura-pelo-feed-v2.md) | Leitura dos sites pelo feed v2 (ajusta os itens 3 e 4 do ADR-001, os itens 1 a 3 do ADR-003 e os itens 1 e 3 do ADR-008) | Aceito |
| [ADR-010](adr-010-sites-locais-por-http.md) | Sites locais por http num ambiente de avaliação (ajusta o item 6 do ADR-001, o item 1 do ADR-004 e os itens 1 e 9 do ADR-008) | Aceito |
| [ADR-011](adr-011-copia-local-das-fotos.md) | Cópia local das fotos das ofertas (substitui o item 8 do ADR-001 e ajusta os ADRs 003, 009 e 010) | Aceito |
| [ADR-012](adr-012-termo-de-adesao-no-painel.md) | Termo de adesão editado e publicado no painel (ajusta o item 2 do ADR-006, o item 3 do ADR-002 e o item 2 do ADR-008) | Aceito |
| [ADR-013](adr-013-publicacao-por-municipio.md) | Publicação das ofertas por município (ajusta os itens 3 e 6 do ADR-002, os itens 2 e 4 do ADR-004 e o item 7 do ADR-008) | Aceito |
| [ADR-014](adr-014-api-de-leitura.md) | API de leitura para os sistemas do operador (ajusta os itens 3 e 6 do ADR-002) | Aceito |
| [ADR-015](adr-015-busca-por-agentes-de-ia.md) | Busca de ofertas por agentes de IA (acrescenta uma capacidade opcional ao item 3 do ADR-008) | Aceito |
| [ADR-016](adr-016-cards-das-ofertas-na-conversa.md) | Cards das ofertas na conversa (acrescenta métodos ao item 2 do ADR-015) | Aceito |
| [ADR-017](adr-017-adaptadores-de-outros-formatos.md) | Adaptadores de outros formatos (ajusta o item 6 do ADR-001, os itens 3 e 6 do ADR-002, os itens 2, 5 e 6 do ADR-008, o item 4 do ADR-011 e o item 4 do ADR-015) | Aceito |

Para propor uma decisão, copie o [modelo](_ADR-TEMPLATE.md), use o próximo número livre e abra um PR.

## Relação com os blueprints e os handbooks

A documentação de arquitetura tem três camadas:

1. **ADRs** (esta pasta) registram **por que** cada decisão foi tomada e quais alternativas foram descartadas.
2. **Blueprints** ([`architecture/`](../../architecture/blueprint-vitrine-regional.yaml)) transformam as decisões em **regras normativas** por escopo (backend, infra e tema), em YAML. Cada documento de escopo lista em `decisions` os ADRs de onde vêm as regras.
3. **Handbooks** ([`architecture/handbook/`](../../architecture/handbook/README.md)) traduzem os blueprints em **passos, checklists e "faça / não faça"** para quem vai codificar.

Regras:

- Um ADR que **muda uma regra** atualiza o blueprint e o handbook afetados **no mesmo PR**.
- Uma decisão que afeta outros componentes vira ADR **antes** de entrar no blueprint. O detalhe de implementação que não muda uma decisão vai direto para o blueprint.
- Em conflito, o **blueprint prevalece sobre o handbook**. Um blueprint que contradiz um ADR aceito é um erro: corrija o blueprint ou registre um ADR novo.

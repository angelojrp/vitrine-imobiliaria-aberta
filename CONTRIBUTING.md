# Como contribuir

Obrigado por querer ajudar. A vitrine é um projeto **mantido pela comunidade**: não há garantia de suporte, de prazos nem de revisão imediata. Quem mantém o faz por conta própria, então seja paciente e objetivo.

Ao participar, você concorda com o [Código de Conduta](CODE_OF_CONDUCT.md). Vulnerabilidades seguem o [SECURITY.md](SECURITY.md), nunca uma issue pública.

## Antes de começar

- Leia o [README](README.md) e o [`AGENTS.md`](AGENTS.md).
- Para mexer em código, leia o handbook do escopo: [backend](architecture/handbook/handbook-backend.md), [infra](architecture/handbook/handbook-infra.md) ou [tema](architecture/handbook/handbook-tema.md).
- Procure as issues marcadas com `good first issue` (boas para quem chega agora) e `help wanted` (onde a ajuda é mais bem-vinda).

## Como propor mudanças

- **Correção pequena ou documentação:** abra o PR direto.
- **Funcionalidade, mudança de comportamento ou de escopo:** abra uma **issue antes** e espere o alinhamento. Evita trabalho perdido.
- **Decisão que afeta vários componentes** (stack, segurança, contrato do tema, dados): escreva um **ADR** a partir do [modelo](docs/adr/_ADR-TEMPLATE.md). Um ADR aceito não é reescrito: a mudança vira um ADR novo. Atualize no mesmo PR o blueprint e o handbook afetados.
- A vitrine depende só do **contrato público do feed v2** ([ADR-009](docs/adr/adr-009-leitura-pelo-feed-v2.md)). Não importe código do Imobiliária Aberta.

## Fluxo de branches

1. Faça um fork (ou, se for mantenedor, uma branch) a partir de `develop`.
2. Nomeie a branch com o tipo e o assunto, por exemplo `feat/busca-por-municipio` ou `docs/corrige-link`.
3. Abra o PR **para `develop`** (ou para a branch `wip/...` do épico, se a issue disser isso), usando o modelo de PR.
4. Mantenha o PR pequeno e focado, com a linha `Closes #N` quando resolver uma issue.

## Padrão de commits

Commits e títulos de PR seguem `tipo(escopo opcional): descrição`, com tipos como `feat`, `fix`, `docs`, `test`, `refactor`, `chore` e `ci`. Exemplos:

```
feat(busca): filtra ofertas por município
fix(worker): ignora feed com chave revogada
docs: corrige link do guia de desenvolvimento
```

O tipo define a próxima versão e o que entra no `CHANGELOG.md`: `feat` e `fix` aparecem nas notas, então escreva a descrição para quem opera a vitrine. Marque uma mudança incompatível com `!` (`feat(api)!: ...`) ou com o rodapé `BREAKING CHANGE:`. Não mude a versão no `package.json`: o mantenedor lança as versões pela `main`, no [PR de release](architecture/handbook/handbook-infra.md#como-sai-uma-release).

## Rodando os testes

Com Docker, `make` e `git`:

```sh
make up      # sobe o ambiente local
make check   # lint, tipos, testes com PostgreSQL e docs-check, como no CI
```

O passo a passo está no [guia de desenvolvimento](docs/desenvolvimento.md). O PR só é revisado com o CI verde.

## Regras do repositório

- Documentação em **português do Brasil**. Identificadores de código, tabelas, colunas e contratos técnicos em **inglês**.
- **Dados fictícios** em exemplos e testes: domínios `example.com` ou `.test`, nomes e telefones inventados. Nunca envie credenciais nem dados pessoais.
- Não cite provedores de hospedagem pelo nome: descreva requisitos.
- Mudou autenticação, painel, chaves do feed, dados pessoais, renderização ou o tema? Siga o checklist de segurança do handbook do escopo.
- Mudou um modelo de visão ou template público? É mudança na **API do tema** ([ADR-006](docs/adr/adr-006-contrato-do-tema.md)): atualize o catálogo e a versão.

## Expectativa de manutenção

Os mantenedores revisam quando podem. Um PR parado pode receber um lembrete educado depois de duas semanas. Contribuições fora do escopo do projeto podem ser recusadas, com o motivo explicado.

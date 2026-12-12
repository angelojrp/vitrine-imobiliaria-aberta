# Vitrine Imobiliária Aberta

Vitrine regional de imóveis para **desenvolvedores** que instalam, personalizam e mantêm sites feitos com o [Imobiliária Aberta](https://github.com/angelojrp/imobiliaria-aberta).

Com ela, você monta o portal imobiliário da sua cidade ou região, reunindo as ofertas dos corretores e imobiliárias que já usam o Imobiliária Aberta. Cada site continua sendo do corretor. A vitrine lê as ofertas que ele autorizou divulgar e leva o visitante de volta ao site ou ao WhatsApp dele.

> **Status:** em desenvolvimento. O esqueleto da aplicação existe (página inicial, worker, migrações e CI), o painel já tem contas, papéis e auditoria, os corretores conectam os sites pelo protocolo de marketplace com a moderação do operador, e o worker lê os feeds periodicamente: as ofertas aparecem na busca por texto, município, tipo e preço, cada uma com a sua página e o contato direto ao corretor, com metadados, sitemap e robots para os buscadores. O tema padrão e o painel seguem a identidade visual do Imobiliária Aberta, com paletas prontas para quem opera a vitrine. O CI publica a imagem da aplicação no GitHub Container Registry, mas ainda não há uma versão recomendada para produção: o guia de operação está no épico de operação e lançamento. A hospedagem e a stack estão definidas no [ADR-001](docs/adr/adr-001-hospedagem-e-stack.md): VPS com Docker Compose, Node.js com TypeScript, Fastify, PostgreSQL (também na busca) e um worker para a leitura dos feeds. Acompanhe as [issues](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues) e veja abaixo como contribuir.

## Para quem é

Para o desenvolvedor, a agência ou o profissional de TI que atende o mercado imobiliário da sua região e quer:

- **oferecer um serviço:** instalação, identidade visual, personalização, hospedagem, atualização e suporte do site Imobiliária Aberta para corretores e imobiliárias que não querem ou não conseguem fazer isso sozinhos;
- **ter uma vitrine própria** que mostra o seu trabalho e atrai clientes.

A vitrine não é um produto para o corretor instalar sozinho. Ela pressupõe alguém com conhecimento técnico para hospedar, configurar e manter.

## Por que ter uma vitrine

A vitrine regional é uma **ferramenta de captação de clientes** para o seu serviço:

- **Valor para quem você atende.** Além do site próprio, o corretor que contrata você aparece no portal da cidade, sem pagar por anúncio em portal grande.
- **Argumento de venda.** "Cadastre os imóveis uma vez no seu site e eles aparecem no portal da região" é uma proposta concreta para o corretor de cidade pequena, onde os grandes portais oferecem pouco.
- **Efeito de rede local.** Cada corretor que entra torna a vitrine mais útil para quem procura imóvel, e mais atraente para o próximo corretor.
- **Vitrine do seu trabalho.** O portal mostra, na prática, a qualidade do que você entrega.

O modelo de cobrança é seu: instalação, mensalidade de manutenção, personalização ou destaque na vitrine. O projeto não intermedeia nada disso.

## Como funciona

1. O corretor tem um site feito com o Imobiliária Aberta, instalado por ele ou por você.
2. Ele conecta o site à vitrine, pela página `/conectar` da vitrine ou pelo painel do próprio site, e **autoriza na instalação dele** (OAuth 2.0, pelo [protocolo de marketplace v1](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.10.0/docs/api/marketplace/README.md)). O site emite uma chave de somente leitura, que pode ser revogada a qualquer momento. O corretor não precisa de conta na vitrine, e o operador não recebe chave nenhuma.
3. O operador aprova a conexão no painel (o padrão é moderar), e o site passa a mostrar o status da aprovação. A vitrine lê o [feed de ofertas v2](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.10.0/docs/api/README.md) de cada site autorizado, guarda as ofertas e descarta as que saíram do feed. O site avisa o que mudou, e uma leitura completa periódica confere o resto ([ADR-009](docs/adr/adr-009-leitura-pelo-feed-v2.md)).
4. O visitante busca por município, tipo e preço. O contato **sempre** vai para o site ou o WhatsApp do corretor responsável pela oferta.

O corretor pode autorizar a sua vitrine e outros destinos ao mesmo tempo, como portais e marketplaces: a instalação guarda uma conexão e uma chave por marketplace. A vitrine exige a Imobiliária Aberta [**v0.10.0**](https://github.com/angelojrp/imobiliaria-aberta/releases/tag/v0.10.0) ou superior, a primeira com o feed v2. Escolher **quais ofertas** vão para cada destino é o [épico #325](https://github.com/angelojrp/imobiliaria-aberta/issues/325) do Imobiliária Aberta e não é pré-requisito: até lá, todos os destinos recebem as mesmas ofertas.

## Princípios

- **Depende só do contrato público do feed.** A vitrine não importa código do Imobiliária Aberta. Ela lê o feed versionado (feed v2, `/api/marketplace/v2/offers`), que só ganha campos opcionais dentro da mesma versão.
- **O site do corretor é a fonte de verdade.** Preço, disponibilidade e detalhes vêm do feed. A vitrine não edita ofertas.
- **Sem intermediação.** A vitrine não recebe propostas, não troca o contato do corretor e não cobra percentual de negócio.
- **Só ofertas autorizadas.** Nada de raspar sites ou portais. Sem conexão aprovada pelo operador, a oferta não aparece.
- **Escopo pequeno.** Cadastro dos sites autorizados, leitura dos feeds, busca, página da oferta e SEO básico. Personalização visual por tema.

## Hospedagem mínima suportada

A vitrine roda em **contêineres Docker num servidor Linux com processo persistente**: uma VPS, um servidor dedicado ou uma máquina virtual em nuvem. O processo persistente é necessário porque a leitura dos feeds é agendada e precisa rodar mesmo sem visitas.

| Recurso | Mínimo | Referência para vitrines grandes |
| --- | --- | --- |
| CPU | 2 vCPU | 4 vCPU |
| Memória | 4 GB | 8 GB |
| Disco | 40 GB SSD | 80 GB NVMe |
| Sistema | Linux x86_64 ou arm64, com Docker Engine 24+ e Docker Compose v2 | Distribuição com suporte de longo prazo |
| Rede | IPv4 público, portas 80 e 443 e domínio próprio | IPv6 também |

A instalação oficial usa o Docker Compose, com a aplicação, o worker de leitura dos feeds, o PostgreSQL e, opcionalmente, o Caddy para o HTTPS automático. Quem já tem um proxy reverso (Nginx, Traefik) pode usá-lo no lugar do Caddy.

A imagem fica em `ghcr.io/angelojrp/vitrine-imobiliaria-aberta`, para `linux/amd64` e `linux/arm64`. O `compose.yaml` usa a tag `latest`, que é a versão estável mais nova; em produção, fixe a versão com `VITRINE_IMAGE` no `.env`. A tag `develop` acompanha o desenvolvimento e serve só para testes. As tags estão no [handbook de infra](architecture/handbook/handbook-infra.md#6-publicação-de-versões).

**Fora do suporte:** hospedagem compartilhada, plataformas serverless e funções sob demanda. Plataformas de contêiner que mantêm processos persistentes podem funcionar, mas não são testadas pelo projeto.

**Por conta de quem opera:** o backup diário do banco e o da chave mestra que cifra as chaves do feed, guardado separado do backup do banco. Sem a chave mestra, os corretores precisam autorizar a conexão de novo.

Os motivos e as alternativas estão no [ADR-001](docs/adr/adr-001-hospedagem-e-stack.md).

## Responsabilidades de quem opera uma vitrine

- **Dados pessoais.** Quem opera a vitrine é o controlador dos dados que ela trata, como os contatos dos corretores e eventuais registros de acesso, e responde por eles perante a LGPD. O projeto traz [modelos de política de privacidade, de termo de adesão e de termos de uso](docs/modelos/README.md). Eles não são aconselhamento jurídico: peça a revisão de um profissional habilitado e adapte-os.
- **Termo com o corretor.** Antes de conectar o site, o corretor aceita o termo na página `/conectar`: declara que tem autorização do proprietário, informa o CRECI e confirma que tem direito sobre as fotos e os textos. A política de privacidade e o termo, com a versão, são publicados pelo [tema](docs/tema.md#5-política-de-privacidade-termo-de-adesão-e-conexão-dos-sites); sem eles, a conexão de sites fica indisponível.
- **Marca.** A sua vitrine tem nome próprio. Você pode dizer que ela é "feita com Imobiliária Aberta", mas não pode apresentá-la como site oficial do projeto.

## Arquitetura

A documentação de arquitetura tem três camadas:

- **[Decisões (ADRs)](docs/adr/README.md):** o porquê de cada escolha, como a [hospedagem e a stack](docs/adr/adr-001-hospedagem-e-stack.md), o [acesso ao painel](docs/adr/adr-002-autenticacao-e-papeis-do-painel.md) (com [login local ou por OIDC](docs/adr/adr-007-autenticacao-local-ou-oidc.md), como Keycloak ou Google), a [retenção dos dados](docs/adr/adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md), as [URLs e a indexação](docs/adr/adr-004-urls-canonica-e-indexacao.md), os [municípios](docs/adr/adr-005-municipios-pela-tabela-do-ibge.md) e o [contrato do tema](docs/adr/adr-006-contrato-do-tema.md).
- **[Blueprints](architecture/blueprint-vitrine-regional.yaml):** as regras normativas por escopo ([backend](architecture/blueprint/blueprint-backend.yaml), [infra](architecture/blueprint/blueprint-infra.yaml) e [tema](architecture/blueprint/blueprint-tema.yaml)).
- **[Handbooks](architecture/handbook/README.md):** passos, checklists e "faça / não faça" para quem vai codificar ou criar um tema.
- **[Como criar e manter um tema](docs/tema.md):** nome, logo, cores e textos da vitrine sem mudar o código-fonte.

Antes de contribuir com código, leia o [`AGENTS.md`](AGENTS.md) e o handbook do escopo da sua tarefa.

## Desenvolvimento

Com Docker, `make` e `git` instalados, um comando sobe o ambiente local:

```sh
make up        # banco, migrações, web e worker; a página inicial abre em http://localhost:3000
make check     # lint, tipos, testes com PostgreSQL e docs-check, como no CI
```

O passo a passo, os alvos do `Makefile` e as armadilhas conhecidas estão no [guia de desenvolvimento](docs/desenvolvimento.md).

## Dúvidas

Travou na instalação ou na operação? Pergunte no [GitHub Discussions](https://github.com/angelojrp/vitrine-imobiliaria-aberta/discussions), na categoria **Dúvidas de instalação e operação**. Se a sua vitrine já está no ar, conte na categoria **Mostre a sua vitrine**.

A ajuda é da comunidade, **sem prazo** nem garantia de resposta.

Para pedir ajuda, informe:

- o que você tentou fazer, o que esperava e o que aconteceu;
- os passos para reproduzir;
- a versão da imagem ou o commit;
- o sistema operacional e as versões do Docker Engine e do Docker Compose;
- se usa o Caddy do projeto ou outro proxy reverso;
- os trechos de log relevantes.

As mensagens são públicas. Antes de enviar, **remova chaves, senhas, tokens, o conteúdo do `.env` e dados pessoais**, também dos logs e das capturas de tela. Vulnerabilidades não vão para o Discussions: siga o [SECURITY.md](SECURITY.md).

## Manutenção

Este é um projeto **mantido pela comunidade**. O mantenedor do Imobiliária Aberta cuida do contrato do feed, mas não garante suporte, prazos nem evolução desta vitrine. Contribuições são bem-vindas: leia o [guia de contribuição](CONTRIBUTING.md), abra uma issue para propor mudanças, ou procure as marcadas como `good first issue`. Vulnerabilidades seguem o [SECURITY.md](SECURITY.md).

## Licença

[Apache-2.0](LICENSE).

# Vitrine Imobiliária Aberta

O portal de imóveis da sua cidade ou região, que reúne as ofertas dos corretores e imobiliárias que já usam o [Imobiliária Aberta](https://github.com/angelojrp/imobiliaria-aberta). É um projeto para **desenvolvedores**, agências e profissionais de TI que instalam, personalizam e mantêm esses sites.

Cada site continua sendo do corretor. A vitrine lê as ofertas que ele autorizou divulgar e leva o visitante de volta ao site ou ao WhatsApp dele.

Conheça o projeto em uma página: <https://angelojrp.github.io/vitrine-imobiliaria-aberta/>.

> **Versão inicial, em desenvolvimento.** Já dá para [experimentar](#experimentar), mas ainda não há versão recomendada para produção. Veja [o que funciona e o que falta](#status-e-limites).

**Para quem é:** para quem atende o mercado imobiliário da região e quer oferecer instalação, identidade visual, hospedagem e suporte do site Imobiliária Aberta, e ter uma vitrine própria que mostra esse trabalho. Não é um produto para o corretor instalar sozinho: ela pede alguém com conhecimento técnico para hospedar, configurar e manter.

**Por que ter uma:** o corretor que contrata você passa a aparecer no portal da cidade sem pagar anúncio em portal grande. Ele cadastra o imóvel uma vez, no próprio site, e cada corretor que entra torna a vitrine mais útil para o próximo. A cobrança é sua (instalação, manutenção, personalização ou destaque): o projeto não intermedeia nada.

## Como fica

As telas são da demonstração. Imobiliárias, pessoas, imóveis e imagens são fictícios.

**Busca**, com as ofertas de três imobiliárias:

![Página de busca da vitrine, com 19 imóveis encontrados e cartões com foto, preço, título, bairro, quartos e área](docs/imagens/busca.webp)

**Página da oferta**, com o contato direto com quem anuncia:

![Página de um sobrado fictício, com fotos, descrição, preço, nome do responsável e botões para chamar no WhatsApp ou ver no site do anunciante](docs/imagens/oferta.webp)

**No celular:**

<img src="docs/imagens/celular.webp" width="600" alt="Duas telas de celular: a busca com a primeira oferta em um cartão e a página da oferta com preço, fotos e o botão do WhatsApp fixo no rodapé">

**Painel do operador**, onde você aprova, suspende e acompanha os sites conectados:

![Painel da vitrine na lista de sites, com três sites aprovados, o anunciante, o número de ofertas e a última leitura de cada um](docs/imagens/painel.webp)

## Experimentar

Com o Docker instalado, um comando abre na sua máquina uma vitrine com três imobiliárias fictícias já conectadas:

```sh
docker run --rm --name vitrine-demo -p 127.0.0.1:3000-3003:3000-3003 ghcr.io/angelojrp/vitrine-imobiliaria-aberta-demo:latest
```

Espere a mensagem **Demonstração pronta** e abra <http://localhost:3000>. Pede 2 GB de memória, 2 GB de disco e as portas 3000 a 3003 livres. Os painéis abrem sem senha: não publique a demonstração na internet.

O [roteiro de avaliação](docs/avaliacao.md), de cerca de 10 minutos, mostra a busca, a oferta, a mudança de preço no site do corretor e a moderação.

## Instalar

A instalação usa o **Docker Compose** num servidor seu, com a aplicação, o worker que lê os sites, o PostgreSQL e, opcionalmente, o Caddy para o HTTPS automático. Quem já tem um proxy reverso (Nginx, Traefik) pode usá-lo no lugar do Caddy.

A imagem fica em `ghcr.io/angelojrp/vitrine-imobiliaria-aberta`, para `linux/amd64` e `linux/arm64`. O [`compose.yaml`](compose.yaml) e o [`.env.example`](.env.example) estão no repositório. As versões e as notas estão nas [releases](https://github.com/angelojrp/vitrine-imobiliaria-aberta/releases). A tag `latest`, que o `compose.yaml` usa, é a versão mais nova; em produção, fixe um número. A tag `develop` acompanha o desenvolvimento e serve só para testes. As tags estão no [handbook de infra](architecture/handbook/handbook-infra.md#6-publicação-de-versões).

O guia de instalação passo a passo ainda não foi publicado ([issue #11](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/11)).

### O que você precisa para começar

- **Um servidor** Linux com Docker, nos [requisitos mínimos](#custos-e-requisitos).
- **Um domínio** apontado para ele, com `https` público. Sem isso, nenhum site de corretor consegue se conectar.
- **Corretores ou imobiliárias** com um site Imobiliária Aberta [**v0.11.0**](https://github.com/angelojrp/imobiliaria-aberta/releases/tag/v0.11.0) ou superior, também em `https`, instalado por eles ou por você. Quem exporta VRSync entra por um [adaptador](docs/operacao/adaptadores.md). O projeto não traz corretores: a adesão é trabalho seu.
- **Política de privacidade e termo de adesão** publicados. O termo é editado e publicado no painel, que cuida da versão; a política fica no tema. Sem eles, a conexão de sites fica indisponível. Há [modelos](docs/modelos/README.md), que pedem revisão de um profissional habilitado.

## Personalizar

Nome, logo, cores e textos mudam por um **tema** na pasta `./theme`, sem mexer no código. O tema fica fora da imagem e sobrevive às atualizações. O tema padrão já vem com [paletas prontas](docs/tema.md#paletas-prontas), e dá para sobrescrever só os templates que você quiser. O passo a passo está em [Como criar e manter um tema](docs/tema.md).

## Como funciona

1. O corretor tem um site feito com o Imobiliária Aberta, instalado por ele ou por você.
2. Ele conecta o site à vitrine, pela página `/conectar` da vitrine ou pelo painel do próprio site, e **autoriza na instalação dele** (OAuth 2.0, pelo [protocolo de marketplace v1](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.11.0/docs/api/marketplace/README.md)). O site emite uma chave de somente leitura, que pode ser revogada a qualquer momento. O corretor não precisa de conta na vitrine, e o operador não recebe chave nenhuma.
3. O operador aprova a conexão no painel (o padrão é moderar), e o site passa a mostrar o status da aprovação. A vitrine lê o [feed de ofertas v2](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.11.0/docs/api/README.md) de cada site autorizado, guarda as ofertas e descarta as que saíram do feed. O site avisa o que mudou, e uma leitura completa periódica confere o resto ([ADR-009](docs/adr/adr-009-leitura-pelo-feed-v2.md)).
4. O visitante busca por município, tipo e preço. O contato **sempre** vai para o site ou o WhatsApp do corretor responsável pela oferta.

O corretor pode autorizar a sua vitrine e outros destinos ao mesmo tempo, como portais e marketplaces: a instalação guarda uma conexão e uma chave por marketplace. A vitrine pede a Imobiliária Aberta [**v0.11.0**](https://github.com/angelojrp/imobiliaria-aberta/releases/tag/v0.11.0) ou superior, a primeira que informa as versões reduzidas das fotos. Escolher **quais ofertas** vão para cada destino é o [épico #325](https://github.com/angelojrp/imobiliaria-aberta/issues/325) do Imobiliária Aberta e não é pré-requisito: até lá, todos os destinos recebem as mesmas ofertas.

### Princípios

- **Depende só do contrato público do feed.** A vitrine não importa código do Imobiliária Aberta. Ela lê o feed versionado (feed v2, `/api/marketplace/v2/offers`), que só ganha campos opcionais dentro da mesma versão.
- **O site do corretor é a fonte de verdade.** Preço, disponibilidade e detalhes vêm do feed. A vitrine não edita ofertas.
- **Sem intermediação.** A vitrine não recebe propostas, não troca o contato do corretor e não cobra percentual de negócio.
- **Só ofertas autorizadas.** Nada de raspar sites ou portais. Sem conexão aprovada pelo operador, a oferta não aparece.
- **Escopo pequeno.** Cadastro dos sites autorizados, leitura dos feeds, busca, página da oferta e SEO básico. Personalização visual por tema.

## Custos e requisitos

O software é livre e gratuito ([Apache-2.0](LICENSE)). Os custos são os seus: o servidor, o domínio e o seu tempo de operação.

A vitrine roda em **contêineres Docker num servidor Linux com processo persistente**: uma VPS, um servidor dedicado ou uma máquina virtual em nuvem. A leitura dos sites é agendada e precisa rodar mesmo sem visitas.

| Recurso | Mínimo | Referência para vitrines grandes |
| --- | --- | --- |
| CPU | 2 vCPU | 4 vCPU |
| Memória | 4 GB | 8 GB |
| Disco | 40 GB SSD | 120 GB NVMe |
| Sistema | Linux x86_64 ou arm64, com Docker Engine 24+ e Docker Compose v2 | Distribuição com suporte de longo prazo |
| Rede | IPv4 público, portas 80 e 443 e domínio próprio | IPv6 também |

**Fora do suporte:** hospedagem compartilhada, plataformas serverless e funções sob demanda. Plataformas de contêiner que mantêm processos persistentes podem funcionar, mas não são testadas pelo projeto.

**Volume:** o projeto foi dimensionado para uma cidade ou região, com estimativa de até 300 sites e 50 mil ofertas ativas. Esses números e o servidor mínimo **ainda não passaram por teste de carga** ([issue #18](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/18)).

## Responsabilidades de quem opera uma vitrine

- **Dados pessoais.** Quem opera a vitrine é o controlador dos dados que ela trata, como os contatos dos corretores e eventuais registros de acesso, e responde por eles perante a LGPD. O projeto traz [modelos de política de privacidade, de termo de adesão e de termos de uso](docs/modelos/README.md). Eles não são aconselhamento jurídico: peça a revisão de um profissional habilitado e adapte-os.
- **Termo com o corretor.** Antes de conectar o site, o corretor aceita o termo na página `/conectar`: declara que tem autorização do proprietário, informa o CRECI e confirma que tem direito sobre as fotos e os textos. O termo é publicado no painel, e a política de privacidade, pelo [tema](docs/tema.md#5-política-de-privacidade-termo-de-adesão-e-conexão-dos-sites); sem eles, a conexão de sites fica indisponível.
- **Marca.** A sua vitrine tem nome próprio. Você pode dizer que ela é "feita com Imobiliária Aberta", mas não pode apresentá-la como site oficial do projeto.
- **Backup.** Faça todo dia o backup do banco e guarde o da chave mestra, que cifra as chaves dos sites, separado dele. Sem a chave mestra, os corretores precisam autorizar a conexão de novo.
- **Servidor no ar.** Atualizações, segurança e suporte a quem você atende são seus.

## Status e limites

### O que funciona

- Conexão dos sites pelo próprio corretor, com autorização no site dele e aprovação sua.
- Leitura periódica das ofertas, com aviso de mudança enviado pelo site.
- Busca por texto, município, tipo e preço, e página de cada oferta com o contato direto.
- Metadados, sitemap e robots para os buscadores.
- Cópia local das fotos: a vitrine serve as próprias cópias, em tamanhos para cada tela, apaga as que saíram e mostra no painel o espaço ocupado ([guia](docs/operacao/fotos.md)).
- Busca por agentes de IA, desligada por padrão, com [guia para publicar o seu plugin](docs/operacao/publicar-plugin.md).
- Painel com contas, papéis, verificação em duas etapas e auditoria. A entrada é por senha ou por um provedor OIDC, como Keycloak ou Google.
- Publicação por município: você aprova o site agora e abre cada cidade quando houver ofertas suficientes, com as contagens no painel.
- Termo de adesão editado e publicado no painel, com versões e histórico do que cada site aceitou.
- Adaptadores para corretores que usam outro sistema, com um pronto para o VRSync ([guia](docs/operacao/adaptadores.md)).
- API de leitura opcional, protegida por chave, para levar os números por município e os sites conectados aos seus outros sistemas ([guia](docs/api/README.md)).
- Tema próprio, imagem para amd64 e arm64 e demonstração local.

### O que falta

- O guia de instalação e operação ([#11](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/11)).
- A validação do servidor mínimo e do volume ([#18](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/18)).

### O que esperar de uma versão inicial

- Antes da `1.0.0`, uma versão nova pode ser incompatível com a anterior. Fixe a versão com `VITRINE_IMAGE` no `.env` e faça backup antes de atualizar.
- Comece pequeno: teste com um ou dois corretores antes de oferecer o serviço.

### O que o projeto não oferece

- **Suporte garantido:** a ajuda é da comunidade, sem prazo.
- **Hospedagem:** o servidor e o domínio são seus.
- **Corretores ou ofertas:** quem leva os corretores à sua vitrine é você.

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

## Arquitetura

A documentação de arquitetura tem três camadas:

- **[Decisões (ADRs)](docs/adr/README.md):** o porquê de cada escolha, como a [hospedagem e a stack](docs/adr/adr-001-hospedagem-e-stack.md), o [acesso ao painel](docs/adr/adr-002-autenticacao-e-papeis-do-painel.md) (com [login local ou por OIDC](docs/adr/adr-007-autenticacao-local-ou-oidc.md), como Keycloak ou Google), a [retenção dos dados](docs/adr/adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md), as [URLs e a indexação](docs/adr/adr-004-urls-canonica-e-indexacao.md), os [municípios](docs/adr/adr-005-municipios-pela-tabela-do-ibge.md) e o [contrato do tema](docs/adr/adr-006-contrato-do-tema.md).
- **[Blueprints](architecture/blueprint-vitrine-regional.yaml):** as regras normativas por escopo ([backend](architecture/blueprint/blueprint-backend.yaml), [infra](architecture/blueprint/blueprint-infra.yaml) e [tema](architecture/blueprint/blueprint-tema.yaml)).
- **[Handbooks](architecture/handbook/README.md):** passos, checklists e "faça / não faça" para quem vai codificar ou criar um tema.
- **[Como escrever um adaptador](docs/adaptadores.md):** o que servir para a vitrine ler outro formato.
- **[Como criar e manter um tema](docs/tema.md):** nome, logo, cores e textos da vitrine sem mudar o código-fonte.

Antes de contribuir com código, leia o [`AGENTS.md`](AGENTS.md) e o handbook do escopo da sua tarefa.

## Desenvolvimento

Com Docker, `make` e `git` instalados, um comando sobe o ambiente local:

```sh
make up        # banco, migrações, web e worker; a página inicial abre em http://localhost:3000
make check     # lint, tipos, testes com PostgreSQL e docs-check, como no CI
```

O passo a passo, os alvos do `Makefile` e as armadilhas conhecidas estão no [guia de desenvolvimento](docs/desenvolvimento.md).

## Licença

[Apache-2.0](LICENSE). Os arquivos de terceiros da landing page estão no [NOTICE](NOTICE).

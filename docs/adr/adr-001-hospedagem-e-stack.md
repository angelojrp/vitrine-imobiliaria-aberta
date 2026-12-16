# ADR-001 — Hospedagem e stack

- **Status:** Aceito
- **Data:** 2026-12-09
- **Deciders:** angelojrp (dono do produto)
- **Escopo:** transversal
- **Relacionado:** issue [#2](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/2), épico [#13](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/13), [guia do feed v1](https://github.com/angelojrp/imobiliaria-aberta/blob/develop/docs/api/README.md), [ADR-002 do Imobiliária Aberta](https://github.com/angelojrp/imobiliaria-aberta/blob/develop/docs/adr/adr-002-stack-da-aplicacao.md). A conexão dos sites segue o [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md), que ajusta os itens 4, 5 e 6. A leitura passa a ser a do feed v2 pelo [ADR-009](adr-009-leitura-pelo-feed-v2.md), que ajusta os itens 3 e 4. O [ADR-011](adr-011-copia-local-das-fotos.md) substitui o item 8 (fotos) e ajusta os itens 1 e 9. O [ADR-017](adr-017-adaptadores-de-outros-formatos.md) acrescenta ao item 6 um segundo cliente, só para os adaptadores do operador.

---

## Contexto

O repositório ainda não tem código. Antes do esqueleto (#3), é preciso decidir onde a vitrine roda e com que tecnologia. As issues seguintes do épico (#4 a #11) dependem desta decisão.

As forças em jogo:

- **Tarefas agendadas.** A vitrine lê periodicamente o feed de cada site autorizado (#5). O agendador precisa rodar sem depender de visitas.
- **SEO.** As páginas de busca e de oferta chegam renderizadas no servidor e funcionam sem JavaScript (#6, #7, #8).
- **Público.** Quem instala é um desenvolvedor que já atende corretores com o Imobiliária Aberta. A stack deve ser comum no mercado e barata de manter.
- **Segurança.** As chaves do feed ficam cifradas em repouso, e a leitura dos feeds precisa de proteção contra SSRF (#4, #5).
- **Manutenção comunitária.** Poucas dependências, poucos serviços, atualização simples e boa cobertura de testes. O projeto não tem equipe dedicada.
- **Personalização visual.** Cada vitrine tem identidade própria, e o tema precisa sobreviver às atualizações sem fork (#9).
- **Ofertas com campos variáveis.** Desenvolvedores mantêm forks próprios do Imobiliária Aberta, que podem acrescentar campos ao feed. O corretor também cria campos adicionais por tipo de imóvel, publicados no feed com rótulo, valor e unidade. A vitrine precisa guardar esses dados sem conhecê-los de antemão e, quando fizer sentido, filtrar por eles.
- **Busca textual.** Além dos filtros por município, tipo e preço, o visitante procura por texto livre ("casa com piscina perto do centro"). O desenvolvedor decide na instalação se a vitrine oferece essa busca.

### O feed que a vitrine lê

O contrato público é o feed v1 do Imobiliária Aberta (`GET /api/marketplace/v1/offers`, Bearer). Hoje ele entrega **o feed completo numa resposta só**, responde `401` para chave revogada e `429` com `retry-after` acima de 60 consultas por minuto por chave. As fotos vêm pela URL pública do site do corretor. O MINOR da versão só acrescenta campos opcionais, e o cliente deve ignorar os campos que não conhece.

### Volume regional esperado

Uma vitrine de cidade ou região reúne de dezenas a poucas centenas de sites, cada um com dezenas a algumas centenas de ofertas. As escolhas deste ADR partem de uma estimativa de até **300 sites e 50 mil ofertas ativas**, ainda não validada com testes de carga. Com leitura a cada 30 minutos, 300 sites dão 10 leituras por minuto, carga baixa para qualquer servidor.

### Por que a hospedagem compartilhada não serve

A validação do Imobiliária Aberta em hospedagem compartilhada com Node.js gerenciado (ADR-002 daquele projeto) mostrou que o processo **é encerrado depois de cerca de 5 minutos sem requisições**. Sem visitas, nenhum agendador dentro da aplicação roda, e o cron da hospedagem, quando existe, tem intervalo e duração limitados e varia de plano para plano. Um agendador confiável exige processo persistente.

---

## Decisão

### 1. Hospedagem mínima suportada

A vitrine roda em **contêineres Docker num servidor Linux com processo persistente**: uma VPS, um servidor dedicado ou uma máquina virtual em nuvem.

| Recurso | Mínimo | Referência para vitrines grandes |
| --- | --- | --- |
| CPU | 2 vCPU | 4 vCPU |
| Memória | 4 GB | 8 GB |
| Disco | 40 GB SSD | 80 GB NVMe |
| Sistema | Linux x86_64 ou arm64 com Docker Engine 24+ e Docker Compose v2 | Distribuição com suporte de longo prazo |
| Rede | IPv4 público, portas 80 e 443, domínio próprio | IPv6 também |

Estimativa de memória, ainda sem medição em servidor real: aplicação web e worker com cerca de 150 MB cada, PostgreSQL com cerca de 1 GB (`shared_buffers` de 1 GB, ajustado no Compose), proxy com cerca de 50 MB e o sistema com cerca de 500 MB. O total fica perto de 2 GB, e o restante dos 4 GB serve de cache de disco para o banco.

No disco, o volume estimado deve ocupar poucos GB (banco, imagens Docker e logs). Os 40 GB do mínimo cobrem o crescimento, os backups locais antes de enviá-los para fora do servidor e a cópia temporária do banco durante uma atualização de versão do PostgreSQL.

Ficam **fora do suporte oficial**: hospedagem compartilhada, plataformas serverless e funções sob demanda. Plataformas de contêiner que mantêm processos persistentes (com um serviço web, um worker e um PostgreSQL) podem funcionar, mas não são testadas pelo projeto.

O backup diário do banco e da chave mestra (item 5) é responsabilidade do operador e entra no guia de operação (#11).

### 2. Linguagem, framework web e renderização

- **Node.js 24 LTS** dentro da imagem e **TypeScript estrito**. A troca de LTS acompanha o calendário do Node.js, com o CI verde.
- **Fastify** como framework HTTP, com rotas registradas explicitamente e schemas **TypeBox** de entrada e saída.
- **HTML renderizado no servidor** com **LiquidJS** como motor de templates, com escape de saída ligado por padrão (`outputEscape: "escape"`).
  - Os templates ficam em arquivos `.liquid` resolvidos por uma lista de diretórios: primeiro o diretório do tema (`THEME_DIR`), depois os templates embutidos. Um tema sobrescreve só os templates que quiser, sem fork.
  - Cada página monta um modelo de visão tipado em TypeScript antes de renderizar. O template nunca recebe o payload cru do feed. Os testes de renderização cobrem as páginas com campos `null`.
  - O Liquid não executa código arbitrário: um tema de terceiros não roda JavaScript no servidor.
  - Os templates do painel do operador são embutidos e não são sobrescritos pelo tema.
- **Sem framework de JavaScript no navegador.** As páginas públicas funcionam sem JavaScript. Melhorias progressivas, quando houver, são scripts pequenos sem build próprio.
- O tema, além dos templates, traz um arquivo de identidade (nome, cores, textos, contatos) e arquivos estáticos (logo, favicon, CSS). O formato detalhado é definido na #9.

Node.js, TypeScript, Fastify, Drizzle, Vitest e Biome são a mesma base do Imobiliária Aberta. O desenvolvedor que mantém sites do Imobiliária Aberta reaproveita o que já sabe. O banco é diferente (item 3), mas a vitrine não importa código do Imobiliária Aberta, então o dialeto do Drizzle não precisa coincidir.

### 3. Banco de dados, modelo das ofertas e migrações

- **PostgreSQL 17 ou superior.** O Compose oficial usa o PostgreSQL 18, com a versão fixada.
- Acesso pelo **Drizzle ORM** com o driver `postgres` (postgres.js), que não tem dependências.
- As extensões `unaccent` e `pg_trgm`, que acompanham o PostgreSQL e podem ser criadas pelo dono do banco, entram na primeira migração.

**Modelo das ofertas: colunas de consulta mais o payload em `jsonb`.**

| Coluna | Para quê |
| --- | --- |
| `site_id`, `offer_id` (do feed), `slug` | Identidade, URL da oferta e comparação a cada leitura. |
| `status`, `removed_at` | Oferta ativa, ou retirada (responde `410`). |
| `city_code`, `type`, `purpose`, `price_cents` | Filtros, páginas por município e por tipo e sitemap. |
| `availability_checked_at`, `source_updated_at` | Regra de disponibilidade e ordenação. |
| `payload_hash` | SHA-256 do payload: a leitura pula a gravação quando a oferta não mudou. |
| `feed_version`, `payload` (`jsonb`) | A oferta inteira, como veio do feed. |
| `search_vector`, `search_terms` | Busca textual (item 7). |

- O payload passa pela **validação do schema do feed v1** (TypeBox) antes de ser gravado. A validação confere os campos do contrato e **mantém os campos desconhecidos**, em vez de descartá-los. Assim, os campos acrescentados por forks e os campos adicionais do corretor ficam guardados e consultáveis, sem migração.
- Um campo do payload só vira coluna quando precisa de filtro ou de ordenação frequente. Os demais são consultados no `jsonb`, com índice GIN (`jsonb_path_ops`) quando o filtro for oferecido na página.
- Cada oferta tem um limite de tamanho (padrão de 256 KB). Uma oferta acima do limite é recusada e aparece no registro de erros do site.
- O `advertiser` de cada site fica em `jsonb` na tabela de sites, com a mesma validação.
- Fotos, características e responsável não têm tabelas próprias: ficam no payload.

**Migrações.**

- **Migrações versionadas em SQL**, geradas pelo Drizzle Kit, revisadas no PR e guardadas em `drizzle/`.
- As migrações rodam num **serviço de execução única** (`migrate`) do Compose, antes de a aplicação e o worker subirem (`depends_on` com `service_completed_successfully`). Nem a aplicação nem o worker aplicam migrações sozinhos, o que evita duas aplicações simultâneas.
- As migrações só avançam. Antes de atualizar a versão, o guia pede um backup do banco. Mudanças que quebram compatibilidade seguem o padrão expandir e depois contrair, em versões separadas, para que a imagem anterior ainda funcione com o banco migrado.
- A estrutura do banco é **igual em todas as instalações**, independentemente da configuração (item 7).

### 4. Agendador e fila da leitura dos feeds

- Um **worker** dedicado, da mesma imagem da aplicação, com outro comando de início (`node dist/worker.js`), roda como serviço próprio no Compose e reinicia sozinho (`restart: unless-stopped`).
- **A fila é a própria tabela de sites.** Cada site tem `next_read_at`, `lease_until` e o contador de falhas seguidas. A cada 15 segundos, o worker toma os sites vencidos com `SELECT ... FOR UPDATE SKIP LOCKED`, grava uma concessão (`lease_until`) e libera a transação antes de ler o feed. Uma concessão vencida volta para a fila, e um worker que caiu no meio da leitura não trava o site.
- O resultado de cada leitura é gravado numa transação por site: insere e atualiza as ofertas que mudaram (pelo `payload_hash`), retira as que saíram do feed e atualiza o registro da leitura.
- O intervalo de leitura é configurável (padrão de 30 minutos). O primeiro `next_read_at` de cada site recebe um deslocamento aleatório dentro do intervalo, o que distribui as leituras.
- Até **4 leituras simultâneas** (configurável), cada site lido por uma só leitura de cada vez. Um site por vez respeita com folga o limite de 60 consultas por minuto. O `retry-after` do `429` adia o `next_read_at` do site.
- Falhas temporárias (rede, `5xx`, `429`) adiam a próxima leitura com espera crescente e limitada, sem apagar ofertas. O `401` encerra a conexão do site e retira as ofertas ([ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md), item 6). As regras finas ficam na #5.
- O mesmo código atende o comando manual de leitura sob demanda (`node dist/cli.js read-site <id>`).
- Sem Redis e sem biblioteca de filas: o estado fica no banco, que já é obrigatório, e sobrevive a reinícios.

### 5. Cifragem das chaves do feed

- **Origem da chave** ([ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md)): a chave chega pelo `access_token` do OAuth, na troca do código, e não é digitada pelo operador. Ela é opaca (até 255 caracteres, sem conferir prefixo), e o `connection_token` que a vitrine gera é guardado só como SHA-256.
- **Algoritmo:** AES-256-GCM do `node:crypto`, com nonce aleatório de 96 bits por cifragem. O identificador do site entra como dado autenticado adicional (AAD), o que impede trocar a chave cifrada de um site pela de outro no banco.
- **Formato gravado:** `v1.<id-da-chave-mestra>.<nonce>.<texto-cifrado>.<tag>`, em base64url. O prefixo de versão permite trocar o algoritmo no futuro.
- Para exibição, o banco guarda à parte os quatro últimos caracteres da chave (o prefixo não é guardado: a chave é opaca, [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md)). A chave inteira nunca volta à tela nem aos logs.
- **Origem da chave mestra:** variável de ambiente `FEED_KEYS`, com uma ou mais chaves de 32 bytes em base64 identificadas por id (por exemplo, `k2:...,k1:...`), e `FEED_KEY_ACTIVE` com o id usado nas novas cifragens. A variante `FEED_KEYS_FILE` lê o mesmo conteúdo de um arquivo, para uso com secrets do Docker. A aplicação e o worker **recusam iniciar** sem chave válida.
- A chave mestra é gerada na instalação por um comando documentado (`node dist/cli.js generate-key`) e **nunca fica no banco nem no repositório**. O backup dela é separado do backup do banco: sem ela, as chaves do feed não podem ser decifradas, e os corretores precisam autorizar a conexão de novo.
- **Rotação:** o operador acrescenta uma chave nova a `FEED_KEYS`, aponta `FEED_KEY_ACTIVE` para ela, roda `node dist/cli.js reencrypt-keys`, que recifra todas as chaves do feed com a chave ativa, e depois retira a chave antiga. A rotação é recomendada quando a chave mestra pode ter vazado e ao trocar o operador da vitrine.
- O log (pino) **redige** o cabeçalho `authorization` e os campos com a chave do feed. Testes conferem que a chave não aparece em logs nem em respostas HTTP.

### 6. Leitura segura dos feeds (SSRF)

- Cliente HTTP do **undici** com um `Agent` próprio, cujo `connect.lookup` resolve o nome, **recusa endereços privados, de loopback, de link-local, CGNAT, multicast, reservados, ULA e IPv4 mapeado em IPv6** e conecta exatamente no IP validado. Validar e conectar no mesmo passo evita o ataque de troca de DNS entre a verificação e a conexão.
- A classificação dos endereços usa o `net.BlockList` do Node.js, sem dependência externa.
- Só `https:`, **sem seguir redirecionamentos**, porta 443 ou a da origem do site, tempo limite de conexão e de resposta e **limite de tamanho da resposta** (padrão de 20 MB, configurável).
- A chave vai só no cabeçalho `Authorization`, nunca na URL.
- O mesmo cliente seguro atende a busca dos metadados da instalação, a troca do código e a revogação da chave ([ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md), item 9).
- A liberação de endereços privados existe só para desenvolvimento e testes (`FEED_ALLOW_PRIVATE=true`), desligada por padrão, e gera um aviso no log de inicialização. [Nota do [ADR-010](adr-010-sites-locais-por-http.md): nesse modo, o `http` de um host local também é aceito.]

### 7. Busca

**A busca fica no PostgreSQL, sem serviço dedicado nesta fase.**

- **Filtros** por município (código IBGE), tipo, finalidade, faixa de preço e disponibilidade (`availability_checked_at` dentro do limite) usam as colunas de consulta, com índices compostos. Filtros por campos do payload, quando oferecidos, usam o índice GIN do `jsonb`.
- **Ordenação** por data de atualização e por preço e, com texto, por relevância. As listas longas usam paginação por chave de ordenação (keyset), para não degradar com `OFFSET` alto.
- **Busca textual em português:**
  - uma configuração de busca própria (`vitrine_pt`), copiada da `portuguese` com o dicionário `unaccent` antes do radical, que entende plurais e ignora acentos;
  - a coluna `search_vector` (`tsvector`) é calculada na gravação, com pesos: título (A), bairro e tipo (B), descrição e campos adicionais (C). O índice é GIN, e a consulta usa `websearch_to_tsquery`, que aceita aspas e exclusão como num buscador comum;
  - a coluna `search_terms` guarda título e bairro normalizados (minúsculas, sem acentos), com índice de trigramas (`pg_trgm`). Quando a busca textual não encontra nada, uma consulta por similaridade sugere resultados próximos, o que cobre erros de digitação como "apartameto";
  - as duas colunas são calculadas na gravação, e não como colunas geradas, porque a função `unaccent` não é imutável.
- **A busca textual é opcional.** A variável `SEARCH_TEXT_ENABLED` (padrão `true`) decide se a página de busca oferece o campo de texto. Desligada, a busca fica só com os filtros, o campo some do template (o modelo de visão informa o modo, e os temas respeitam) e uma URL com `q` redireciona com `301` para a mesma busca sem ele. O banco não muda com a opção: as colunas e os índices existem sempre, e ligar a busca depois funciona na hora, sem reprocessar nada. Os testes da busca rodam nos dois modos.
- Uma busca com texto livre recebe `noindex`, porque o texto gera URLs sem fim. Quem indexa são as páginas por município e por tipo (#8).
- **Quando reavaliar:** um serviço de busca dedicado (Meilisearch ou Typesense) será discutido em novo ADR se a vitrine passar de 200 mil ofertas ativas, se as consultas de busca passarem de 300 ms no percentil 95 com os índices ajustados, ou se a relevância e a tolerância a erros do PostgreSQL não bastarem para os visitantes. A busca fica num módulo próprio do código, o que facilita a troca, mas sem uma camada de abstração para um motor que ainda não existe.

### 8. Fotos

> **Substituído pelo [ADR-011](adr-011-copia-local-das-fotos.md):** a vitrine guarda a própria cópia das versões reduzidas das fotos.

A primeira versão **não faz cache nem redimensionamento**: a página da oferta carrega as fotos direto da URL pública do site do corretor, com `loading="lazy"` e dimensões declaradas quando o feed informar. Assim a vitrine não guarda arquivos de terceiros nem precisa de armazenamento para eles, e uma foto removida no site some também da vitrine. A consequência para a privacidade do visitante (o navegador dele acessa o site do corretor) entra no modelo de política de privacidade (#10). Cache ou proxy de imagens fica para um ADR futuro, se o desempenho exigir.

### 9. Empacotamento e distribuição

- Uma **imagem OCI única**, multiarquitetura (amd64 e arm64), publicada no GitHub Container Registry a cada versão, com tags semânticas (`1.2.3`, `1.2`, `1`). A imagem roda como usuário sem privilégios e contém só as dependências de execução.
- A mesma imagem roda os serviços `web`, `worker` e `migrate`, com comandos diferentes.
- **Docker Compose** é a forma oficial de instalação. Cada versão publica um `compose.yaml` e um `.env.example` com os serviços `web`, `worker`, `migrate` e `db` (PostgreSQL) e, num perfil opcional (`proxy`), o **Caddy** com HTTPS automático. Quem já tem proxy reverso (Nginx, Traefik) desliga o perfil e aponta para a porta da aplicação.
- O tema fica num diretório montado como volume (`./theme`), fora da imagem. Uma atualização troca a imagem e preserva o tema e o banco.
- **Atualizar** é trocar a tag da imagem e rodar `docker compose pull && docker compose up -d`. O serviço `migrate` aplica as migrações novas antes de a aplicação subir.
- **Backup** do banco com `pg_dump` em formato custom, e restauração com `pg_restore`. A troca de versão maior do PostgreSQL (por exemplo, da 18 para a 19) é feita por dump e restauração, com o roteiro no guia de operação.
- Instalar sem Docker (Node.js e PostgreSQL direto no servidor, com systemd) continua possível, porque a imagem só empacota a aplicação, mas não é documentado nem testado pelo projeto.

### 10. Ferramentas e dependências

- **Vitest** para testes, com `fastify.inject()` para as rotas, um feed simulado (`MockAgent` do undici) para a leitura e um PostgreSQL real no CI para as consultas, a busca e a fila.
- **Biome** para lint e formatação.
- **GitHub Actions** roda lint, verificação de tipos, testes com cobertura e build da imagem em cada PR para `develop`. Os módulos de cifragem, de proteção contra SSRF e de leitura do feed têm meta de cobertura própria no CI. Os números ficam na #3.
- Dependências de execução previstas: `fastify` e plugins oficiais (`@fastify/static`, `@fastify/formbody`, `@fastify/cookie`), TypeBox, `drizzle-orm`, `postgres`, `liquidjs` e `undici`. Uma dependência nova de execução precisa de justificativa no PR. Versões fixadas no `package-lock.json` e atualizadas por PR automático com o CI verde.
- Cifragem, hash de senha e classificação de endereços usam o `node:crypto` e o `node:net`, sem bibliotecas nativas.

---

## Alternativas consideradas

### Hospedagem

#### A — Hospedagem compartilhada com Node.js ou PHP — *rejeitada porque* o processo é encerrado sem visitas, e o cron, quando existe, tem intervalo e duração limitados e muda de plano para plano. A leitura dos feeds deixaria de ser confiável.

#### B — Serverless com agendador da nuvem — *rejeitada porque* prende a vitrine a um provedor, complica a cifragem e o controle de saída de rede e foge do público, que opera servidores comuns.

#### C — Kubernetes ou Helm — *rejeitada porque* é desproporcional para um portal regional num único servidor. Quem quiser pode montar a partir da mesma imagem.

### Linguagem e framework

#### D — PHP com Laravel — *rejeitada, apesar de* ser muito comum no Brasil e trazer agendador e fila prontos. O público já mantém sites do Imobiliária Aberta em Node.js e TypeScript, e uma segunda linguagem dobraria o custo de quem contribui com os dois projetos. Como a vitrine exige VPS, a vantagem do PHP na hospedagem compartilhada não conta.

#### E — Python com Django — *rejeitada porque* o painel administrativo pronto ajudaria pouco (o cadastro de sites é pequeno), e a mudança de ecossistema tem o mesmo custo da alternativa D.

#### F — Go — *rejeitada porque*, apesar do binário único e do baixo consumo, é menos comum entre os desenvolvedores do público, e o ganho de recursos não importa no volume regional.

#### G — Next.js, Astro ou outro framework de SSR com hidratação — *rejeitada porque* trazem mais dependências e convenções implícitas que mudam entre versões, e a vitrine não precisa de interatividade no navegador.

### Renderização

#### H — TSX com `@kitajs/html`, como no Imobiliária Aberta — *rejeitada porque* os templates são compilados com o código, e o tema não conseguiria sobrescrever um template sem fork (#9). Também exige um verificador próprio contra XSS, porque não escapa por padrão.

#### I — Eta ou EJS — *rejeitada porque* os templates executam JavaScript no servidor: um tema de terceiros instalado pelo operador rodaria código com acesso às chaves.

#### J — Nunjucks — *rejeitada porque* tem manutenção lenta e mais dependências, e não isola o template das funções da aplicação como o Liquid.

### Banco de dados e modelo das ofertas

#### K — MariaDB ou MySQL, como no Imobiliária Aberta — *rejeitada porque* o tipo JSON deles é texto validado, sem índice geral: filtrar pelos campos de forks ou pelos campos adicionais do corretor exigiria `JSON_TABLE` ou uma coluna gerada para cada campo. A busca textual (`FULLTEXT`) não tolera erros de digitação nem trata o português com radicais. A familiaridade do operador com o MariaDB pesa pouco, porque o banco vem pronto no Compose.

#### L — SQLite — *rejeitada porque* o worker e a aplicação rodam em contêineres separados que escrevem no mesmo arquivo, e as migrações com `ALTER TABLE` são limitadas. A economia de um contêiner não compensa.

#### M — Modelo totalmente relacional, com tabelas para fotos, características, responsável e campos adicionais — *rejeitada porque* acopla o banco ao contrato do feed: cada campo novo, de uma versão do contrato ou de um fork, exigiria migração. O `jsonb` com colunas só para o que é consultado mantém o banco pequeno.

#### N — Payload das ofertas em armazenamento de objetos (S3 ou MinIO) — *rejeitada porque* acrescenta um serviço com credenciais e backup próprios e uma leitura remota a cada visita à página da oferta. Banco e armazenamento não gravam numa mesma transação, e retirar os dados pessoais do responsável (LGPD) exigiria apagar também as versões e os backups do bucket. O volume estimado (menos de 500 MB) é pequeno para o banco.

### Agendador e fila

#### O — Cron do servidor chamando um comando — *rejeitada porque* depende de configuração fora do Compose, sobrepõe execuções quando uma leitura demora e não distribui os sites no intervalo.

#### P — BullMQ com Redis — *rejeitada porque* acrescenta um serviço e uma dependência para um volume de 10 leituras por minuto. O estado da fila no banco é suficiente.

#### Q — Agendador dentro do processo web — *rejeitada porque* reiniciar ou escalar a aplicação web interromperia ou duplicaria leituras. O worker separado isola as duas cargas.

### Cifragem

#### R — libsodium (`secretbox`) — *rejeitada porque* acrescenta dependência nativa, e o AES-256-GCM do `node:crypto` atende ao mesmo objetivo.

#### S — Cofre de segredos externo (Vault ou KMS da nuvem) — *rejeitada como padrão* porque exige um serviço que o operador típico não tem. O formato com id da chave mestra permite acrescentar esse caminho depois.

#### T — Só a cifragem do disco ou do banco em repouso — *rejeitada como solução única* porque não protege um dump nem um backup copiado. Pode ser usada junto, a critério do operador.

### Busca

#### U — Meilisearch ou Typesense — *adiada para vitrines de grande volume.* Ambos têm relevância e tolerância a erros melhores que o PostgreSQL, mas acrescentam um serviço, memória e a sincronização entre o banco e o índice. No volume estimado, o PostgreSQL deve atender. Se o critério do item 7 for atingido, o Meilisearch leva vantagem por guardar o índice em disco (o Typesense o mantém inteiro na memória) e pela licença MIT.

#### V — Elasticsearch ou OpenSearch — *rejeitada porque* rodam na JVM e pedem 2 GB ou mais de memória só para eles, além de exigir ajuste fino. São desproporcionais para o volume regional.

### Distribuição

#### W — Pacote npm com instalação direta e systemd — *rejeitada como forma oficial* porque cada servidor teria versões diferentes de Node.js e de banco, o que multiplica os casos de suporte numa comunidade sem equipe dedicada.

---

## Consequências

### Positivas

- O agendador roda sem depender de visitas, e a fila sobrevive a reinícios sem serviço extra.
- Páginas públicas renderizadas no servidor, sem JavaScript obrigatório, servem ao SEO e ao celular.
- O tema fica fora da imagem e sobrevive às atualizações. Um tema de terceiros não executa código no servidor.
- Campos novos do feed, de forks ou do corretor chegam à vitrine sem migração e podem ser filtrados no `jsonb`.
- Busca textual em português sem serviço extra, e o desenvolvedor decide se a oferece.
- Poucos serviços no Compose (web, worker, migrate, banco e, opcional, proxy) e poucas dependências de execução.
- Base de aplicação compartilhada com o Imobiliária Aberta (Node.js, TypeScript, Fastify, Drizzle, Vitest, Biome).
- A cifragem e a proteção contra SSRF usam só o Node.js, o que facilita a revisão de segurança.

### Negativas / trade-offs

- A vitrine **não roda em hospedagem compartilhada**. O operador precisa de uma VPS de pelo menos 2 vCPU e 4 GB e de alguma familiaridade com Docker. Isso é aceitável para o público, mas encarece a entrada em relação ao Imobiliária Aberta.
- O banco é diferente do Imobiliária Aberta. Quem mantém os dois projetos lida com MariaDB num e PostgreSQL no outro.
- Os templates em Liquid não são verificados pelo compilador do TypeScript. Os modelos de visão tipados e os testes de renderização compensam em parte.
- A fila feita no banco é código do projeto, que precisa de testes de concorrência. Uma biblioteca pronta traria isso de graça, ao custo de outro serviço.
- A busca textual do PostgreSQL tem relevância e tolerância a erros inferiores às de um motor dedicado.
- Os campos adicionais do corretor têm rótulos livres ("Piscina", "piscina aquecida"). Filtrar por eles entre corretores diferentes exige um mapa de equivalências, fora do escopo desta fase.
- Perder a chave mestra torna as chaves do feed ilegíveis: todos os corretores precisam autorizar a conexão de novo. O guia de operação trata o backup dela como obrigatório.
- Sem cache de fotos, a página da oferta depende da disponibilidade e da velocidade do site do corretor.

---

## Plano de execução

| Issue | O que segue deste ADR |
| --- | --- |
| [#3](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/3) | Esqueleto em Node.js, TypeScript, Fastify e LiquidJS; Compose com `web`, `worker`, `migrate` e `db` (PostgreSQL); Drizzle com as extensões `unaccent` e `pg_trgm`; Vitest, Biome e CI com PostgreSQL. |
| [#4](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/4) | Cifragem AES-256-GCM com `FEED_KEYS` e comandos `generate-key` e `reencrypt-keys`; cliente undici com proteção contra SSRF. |
| [#5](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/5) | Worker com a fila na tabela de sites e `SKIP LOCKED`; ofertas com colunas de consulta, payload em `jsonb` validado, `payload_hash` e colunas de busca calculadas na gravação. |
| [#6](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/6) | Busca no PostgreSQL com filtros, ordenação, paginação por chave e busca textual desligável por `SEARCH_TEXT_ENABLED`. |
| [#7](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/7) | Página da oferta montada a partir do payload; fotos carregadas do site do corretor, sem cache. |
| [#8](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/8) | `noindex` nas buscas com texto livre; páginas por município e por tipo e sitemap a partir das colunas de consulta. |
| [#9](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/9) | Tema em `THEME_DIR` com sobrescrita de templates Liquid, identidade e estáticos; templates respeitam o modo da busca textual. |
| [#10](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/10) | Política de privacidade menciona que as fotos vêm do site do corretor. |
| [#11](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/11) | Requisitos do item 1, instalação com Compose e Caddy, backup com `pg_dump` e da chave mestra, atualização por troca de tag, troca de versão maior do PostgreSQL. |

---

## Riscos

- **Requisitos e volume sem validação real.** Os requisitos de hospedagem e o volume de referência são estimativas, sem testes de carga. A validação da instalação numa VPS limpa (#11) confere o mínimo, e os números serão revistos quando houver medições de vitrines em uso.
- **Mudança do contrato do feed** (paginação, por exemplo). A leitura mantém campos desconhecidos e tem limite de tamanho. Se o feed passar a paginar, o worker lê as páginas em sequência no mesmo site, dentro do limite de consultas.
- **Payloads grandes ou malformados de forks.** A validação do schema v1 e o limite de tamanho por oferta recusam o que não serve, e o erro aparece no registro do site, sem derrubar a leitura dos demais.
- **Concorrência na fila.** Coberta por testes de integração com PostgreSQL real e dois workers simultâneos.
- **Drizzle ainda em 0.x.** Versões fixadas e atualizadas com o CI verde, como no Imobiliária Aberta.
- **Atualização de versão maior do PostgreSQL.** Exige dump e restauração, e um operador desatento pode subir uma imagem nova sobre o volume antigo. A versão maior é fixada no `compose.yaml` e só muda numa versão da vitrine com nota de atualização e roteiro no guia.
- **Qualidade da busca textual.** Se os visitantes não acharem o que procuram, o critério do item 7 leva a um novo ADR. Até lá, sinônimos simples ("apto" e "apartamento") podem entrar num dicionário de sinônimos da configuração `vitrine_pt`.
- **Tema com template antigo.** Um template sobrescrito pode deixar de receber melhorias ou correções do template embutido. As notas de versão listam os templates que mudaram, e o guia do tema orienta a sobrescrever o mínimo.

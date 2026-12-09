# ADR-005 — Municípios pela tabela do IBGE

- **Status:** Proposto
- **Data:** 2026-12-09
- **Deciders:** a confirmar na revisão do PR da issue #15
- **Escopo:** backend
- **Relacionado:** [ADR-001](adr-001-hospedagem-e-stack.md) (itens 3 e 7), [ADR-004](adr-004-urls-canonica-e-indexacao.md), issue [#15](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/15), issues [#5](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/5), [#6](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/6) e [#8](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/8)

---

## Contexto

O ADR-001 usa o código IBGE do município (`city_code`) para os filtros, as páginas por município e o sitemap. Ao comparar com o [contrato do feed v1](https://github.com/angelojrp/imobiliaria-aberta/blob/develop/docs/api/marketplace-feed-v1.openapi.json), aparecem três lacunas:

- `location.cityCode` **pode ser `null`** em cadastros antigos do site do corretor. Nesse caso, o município chega só como texto (`city`), e a UF (`state`) também pode ser `null`.
- O nome em `city` é **texto livre** de cada site: "Sao Paulo", "São Paulo" e "S. Paulo" seriam páginas diferentes.
- A #6 pede **nome e UF legíveis** no filtro, e o ADR-004 precisa de um **slug estável** por município para as URLs.

---

## Decisão

### 1. Tabela versionada no repositório

- As UFs e os municípios do IBGE ficam em CSV versionado em `data/ibge/`, com um `README.md` que registra a fonte (API de localidades do IBGE), a data de referência e a licença (dados públicos).
- Um script (`scripts/ibge-localidades.ts`) baixa os dados e gera a migração que carrega as tabelas `states` e `municipalities`. A atualização da tabela é um PR com o CSV e a migração novos.
- `municipalities` guarda `code` (chave), `name`, `state`, `slug` e `name_key`, que é o nome em minúsculas, sem acentos e sem pontuação, para comparar.
- O slug é o nome normalizado com hífens. Se dois municípios da mesma UF tiverem o mesmo slug, o slug recebe o código como sufixo. Uma vez publicado, o slug não muda. Se o IBGE mudar um nome, o slug antigo continua valendo e redireciona com `301`.

### 2. Resolução do município na gravação da oferta

A leitura do feed resolve `city_code` nesta ordem:

1. Se `cityCode` vier preenchido e existir na tabela, é usado.
2. Senão, a leitura procura `name_key` igual ao da `city` normalizada dentro da `state` informada.
3. Sem `state`, aceita o nome só se ele for único no país.
4. Se nada resolver, `city_code` fica `null`. A oferta aparece na busca geral, mas fica fora dos filtros e das páginas por município. A leitura registra um aviso no histórico do site, para que o operador peça ao corretor que corrija o cadastro.

Nas páginas, o nome e a UF exibidos são os da tabela. A `city` do payload só aparece quando o município não foi resolvido.

### 3. Lista de municípios da busca

O filtro da busca lista só os municípios que têm oferta visível, como pede a #6, numa consulta agrupada por `city_code` sobre as colunas de consulta, com cache que expira ao fim de cada ciclo de leitura.

---

## Alternativas consideradas

### A — Usar só o `cityCode` do feed e ignorar o texto — *rejeitada porque* as ofertas de cadastros antigos, sem código, sumiriam das páginas por município.

### B — Montar a lista de municípios a partir dos textos do feed — *rejeitada porque* grafias diferentes viram municípios diferentes, e o slug muda quando um corretor corrige a grafia.

### C — Consultar a API do IBGE em tempo de execução — *rejeitada porque* cria dependência de um serviço externo na leitura e na página, e a tabela muda raramente.

### D — Reaproveitar os dados do Imobiliária Aberta — *rejeitada porque* a vitrine não importa código nem dados do Imobiliária Aberta (README, princípios). O mesmo formato de CSV facilita a manutenção nos dois projetos.

---

## Consequências

### Positivas

- As URLs por município são estáveis e legíveis, independentemente da grafia de cada site.
- As ofertas de cadastros antigos ainda entram nas páginas por município quando o nome é reconhecido.
- Não há dependência externa em tempo de execução.

### Negativas / trade-offs

- A tabela (cerca de 5.570 municípios) precisa ser atualizada quando o IBGE cria ou renomeia municípios, o que é raro.
- Detalha o modelo do ADR-001 (item 3): `city_code` aceita `null`, e a coluna `state` entra nas colunas de consulta.

---

## Plano de execução

| Issue | O que segue deste ADR |
| --- | --- |
| [#3](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/3) | `data/ibge/`, o script e a migração com as tabelas `states` e `municipalities`. |
| [#5](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/5) | Resolução do município na gravação e aviso no histórico do site. |
| [#6](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/6) | Filtro com nome e UF da tabela, só com municípios que têm oferta visível. |
| [#8](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/8) | Slugs das páginas por município ([ADR-004](adr-004-urls-canonica-e-indexacao.md)). |

---

## Riscos

- **Nome ambíguo sem UF** (por exemplo, "Bom Jesus", que existe em vários estados). A regra 3 recusa o nome não único, e a oferta fica fora das páginas por município até o corretor corrigir o cadastro.

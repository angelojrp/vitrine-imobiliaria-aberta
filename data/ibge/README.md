# UFs e municípios do IBGE

Tabela usada para resolver o município das ofertas e montar as páginas por município ([ADR-005](../../docs/adr/adr-005-municipios-pela-tabela-do-ibge.md)).

| Arquivo | Colunas |
| --- | --- |
| `states.csv` | `code` (código IBGE da UF), `abbr` (sigla), `name` |
| `municipalities.csv` | `code` (código IBGE de 7 dígitos), `name`, `state` (sigla da UF), `slug`, `name_key` |

- **Fonte:** API de localidades do IBGE (`https://servicodados.ibge.gov.br/api/v1/localidades`), endpoints `estados` e `municipios?view=nivelado`.
- **Data de referência:** 2026-12-09 (27 UFs e 5.571 municípios).
- **Licença:** dados públicos do IBGE, de livre reprodução com citação da fonte.

`name_key` é o nome em minúsculas, sem acentos e sem pontuação. `slug` é o `name_key` com hífens; se dois municípios da mesma UF tiverem o mesmo slug, o slug recebe o código como sufixo. **Um slug publicado não muda**: ao atualizar a tabela, o script mantém o slug de cada código.

## Atualizar

```sh
make ibge
```

O alvo baixa os dados de novo, regrava os CSVs e gera uma migração nova em `drizzle/` com o upsert das tabelas `states` e `municipalities`. Revise a diferença dos CSVs e o SQL no PR. Não edite os CSVs nem a migração à mão.

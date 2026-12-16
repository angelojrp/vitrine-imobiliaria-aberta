# Modelos de documentos legais

Modelos para quem opera uma vitrine baseada neste projeto.

> **Aviso importante.** Estes documentos são **modelos**, não aconselhamento jurídico. Quem opera a vitrine é o controlador dos dados pessoais que ela trata e responde por eles perante a LGPD. **Peça a revisão de um profissional habilitado** (advogado) e adapte os textos à sua realidade antes de publicar ou de colher qualquer assinatura.

| Modelo | Para quem | Onde usar |
| --- | --- | --- |
| [Política de privacidade da vitrine](politica-de-privacidade.md) | Visitantes e titulares dos dados | Página pública da vitrine |
| [Termo de adesão do corretor ou imobiliária](termo-de-adesao.md) | Corretor ou imobiliária que divulga ofertas | Aceite na página `/conectar`, antes de conectar o site; publicado pelo painel (ou pelo tema), com versão |
| [Termos de uso para o visitante](termos-de-uso.md) | Quem navega na vitrine | Página pública da vitrine |

## Como publicar

A política de privacidade e o termo de adesão são exigidos para os corretores conectarem os sites em `/conectar` ([ADR-008](../adr/adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md)). Depois de preencher e revisar:

- **Termo de adesão, pelo painel (recomendado):** entre como admin, abra **Termo de adesão** e edite o rascunho, que já parte deste modelo. Ao publicar, a versão sobe sozinha e o `/conectar` passa a pedir o aceite dela ([ADR-012](../adr/adr-012-termo-de-adesao-no-painel.md)). O painel não publica um texto com campos entre colchetes.
- **Na própria vitrine:** converta o texto em HTML num template do tema: `templates/legal/privacy.liquid` (servido em `/privacidade`) e `templates/legal/adhesion-terms.liquid` (servido em `/termo-de-adesao`).
- **Num endereço próprio:** informe `legal.privacyUrl` e `legal.adhesionTermsUrl` no `theme.json`.

Com o termo no tema ou num endereço próprio, informe `legal.adhesionTermsVersion` e suba o valor sempre que o texto do termo mudar: cada conexão guarda a versão aceita. O passo a passo está em [Como criar e manter um tema](../tema.md#5-política-de-privacidade-termo-de-adesão-e-conexão-dos-sites).

O corretor que entra por um [adaptador](../operacao/adaptadores.md) não passa pelo `/conectar`: colha o aceite dele por escrito e inclua no termo por onde ele pede a saída, porque a chave não é emitida nem revogada no site dele.

O termo de adesão é aceito na tela, sem assinatura: os campos do aderente (`[NOME DO ADERENTE]` e os demais) podem virar um texto que diga que o aceite vale para o titular do site conectado, que autorizou a conexão no painel do próprio site.

## Busca por agentes de IA

A política de privacidade e o termo de adesão têm trechos opcionais, para quem liga a busca por agentes de IA (`AGENT_SEARCH_ENABLED=true`, [ADR-015](../adr/adr-015-busca-por-agentes-de-ia.md)). Antes de ligar, inclua o trecho da política no tema e o do termo numa versão nova: publique-a no painel ou, com o termo no tema, suba `legal.adhesionTermsVersion`. Quem não liga apaga os dois.

## Plugin para o ChatGPT

A pasta [`plugin/`](plugin/plugin.json) traz o manifesto, a ficha, os casos de teste e o servidor (`mcp.json`) para quem quer publicar o próprio plugin. O passo a passo e os campos estão em [Publicar o plugin da sua vitrine](../operacao/publicar-plugin.md).

## Campos a preencher

Todo campo a preencher aparece em maiúsculas, entre colchetes. Procure por `[` para achar todos.

| Campo | O que colocar |
| --- | --- |
| `[NOME DA VITRINE]` | Nome próprio da sua vitrine |
| `[ENDEREÇO DA VITRINE]` | Endereço (URL) público da vitrine |
| `[NOME DO OPERADOR]` | Pessoa física ou jurídica que opera a vitrine |
| `[CPF OU CNPJ DO OPERADOR]` | Documento do operador |
| `[ENDEREÇO DO OPERADOR]` | Endereço do operador |
| `[NOME DO ENCARREGADO]` | Encarregado pelo tratamento de dados pessoais |
| `[E-MAIL DO ENCARREGADO]` | Canal de contato do encarregado |
| `[CANAL DE CONTATO]` | Canal geral de contato da vitrine |
| `[REGIÃO ATENDIDA]` | Municípios ou região que a vitrine cobre |
| `[CIDADE E ESTADO DO FORO]` | Foro eleito |
| `[DATA DE VIGÊNCIA]` | Data de início da vigência |
| `[PRAZO DE RETENÇÃO DOS LOGS]` | Prazo de guarda dos registros de acesso do proxy |
| `[PRAZO DOS BACKUPS]` | Prazo de guarda dos backups |
| `[NOME DO ADERENTE]`, `[CPF OU CNPJ DO ADERENTE]`, `[CRECI DO ADERENTE]`, `[URL DO SITE DO ADERENTE]`, `[CONTATO DO ADERENTE]` | Dados do corretor ou da imobiliária, no termo de adesão |
| `[CANAL DE AVISO]` | Canal pelo qual você avisa o aderente de mudanças no termo |
| `[CIDADE]`, `[DATA]` | Local e data da assinatura do termo |

Os modelos dizem que a vitrine guarda cópias reduzidas das fotos ([ADR-011](../adr/adr-011-copia-local-das-fotos.md)). Isso só vale a partir da versão que serve as fotos da própria vitrine ([#80](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/80)): numa versão anterior, ajuste os trechos sobre fotos, que ainda vêm do site do corretor. Se você já publicou uma versão anterior, que dizia que as fotos vinham do site do corretor, revise os três textos ao atualizar a vitrine e suba a versão do termo.

Os modelos também avisam que os dados públicos do anunciante podem ser usados em outros sistemas do operador, pela [API de leitura](../api/README.md). Se o seu termo é anterior a esse aviso, publique uma versão nova antes de criar uma chave com acesso a conexões: quem já aceitou a antiga não leu o aviso.

Os prazos de retenção dos dados das ofertas seguem o [ADR-003](../adr/adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md). Se você mudar os padrões, ajuste os textos.

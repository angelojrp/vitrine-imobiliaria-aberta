# Fotos das ofertas: disco, limpeza e backup

A vitrine guarda a própria cópia das versões reduzidas das fotos e as serve aos visitantes ([ADR-011](../adr/adr-011-copia-local-das-fotos.md)). Este guia diz onde elas ficam, quanto ocupam e o que fazer com elas no backup. O guia completo de instalação e operação ainda não existe ([#11](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/11)).

## Onde ficam

| Item | No Compose |
| --- | --- |
| Pasta no servidor | `./media`, ao lado do `compose.yaml` |
| Caminho nos contêineres | `/media` (`MEDIA_DIR`), com escrita no `worker` e somente leitura no `web` |
| Dono | Usuário `node` da imagem (uid 1000); o serviço `media-init` acerta a pasta a cada subida |
| Nomes | `<uuid>-<largura>.jpg`, em subpastas pelos dois primeiros caracteres |

Os nomes não dizem de que oferta ou site é a foto. Essa ligação fica no banco, na tabela `offer_photos`. Não apague nem renomeie arquivos à mão: para tirar fotos do ar, use o painel.

Para guardar as fotos num disco separado, monte o disco em `./media` antes de subir a vitrine.

## Quanto ocupam

A vitrine copia duas ou três versões de cada foto (480, 800 e, na principal, 1200 px), até 20 fotos por oferta (`PHOTOS_MAX_PER_OFFER`).

| Ofertas ativas | Com 10 fotos cada | Com 20 fotos cada |
| --- | --- | --- |
| 1.000 | cerca de 1,3 GB | cerca de 2,5 GB |
| 5.000 | cerca de 6,5 GB | cerca de 12,5 GB |
| 50.000 | cerca de 65 GB | cerca de 125 GB |

São estimativas a partir de fotos de demonstração: o tamanho real depende das fotos de cada corretor.

O total tem um limite, `PHOTOS_MAX_BYTES`, de 20 GB por padrão, que cabe no servidor mínimo de 40 GB. Se aumentar o limite, tenha disco para ele e mais 20 GB para o sistema, o banco e os backups locais. Depois de mudar o `.env`, rode `docker compose up -d`.

## O que o painel mostra

- **Início:** o espaço ocupado, o limite e a última conferência.
- **Tela de cada site:** o espaço que as fotos dele ocupam, quantas foram copiadas e por que alguma não foi.

O início avisa a partir de 80% do limite. A cópia **para** quando o limite é atingido ou quando o disco tem menos de 2 GB livres. O que está no ar continua, mas as ofertas novas com foto não aparecem até haver espaço. Nesse caso, aumente o disco ou o limite, ou encerre a conexão de um site que ocupe demais.

## Quando as fotos são apagadas

| Situação | Fotos |
| --- | --- |
| Oferta retirada ou fora do feed | Somem das páginas na hora; o worker apaga os arquivos no ciclo seguinte (15 segundos) |
| Conexão recusada, encerrada ou removida | O mesmo, para todas as ofertas do site |
| Site sem leitura com sucesso há mais que `SITE_STALE_RETIRE_AFTER` | O mesmo, na limpeza de hora em hora |
| Conexão suspensa | Ficam guardadas, como as ofertas |

Com o worker parado, os arquivos só são apagados quando ele voltar.

Uma foto que precisa sair **com urgência** não sai só com a suspensão do site: quem já tem o endereço dela ainda a abre. Encerrar a conexão apaga o arquivo. O cache do navegador, ou de uma CDN sua, pode mantê-la por mais tempo: com CDN, limpe o cache dela.

## Conferência do disco

Ao iniciar e uma vez por dia, o worker confere a pasta com o banco:

- arquivo sem registro, com mais de 1 hora, é apagado;
- foto registrada sem arquivo volta à fila e é copiada de novo; a oferta que ficou sem nenhuma foto some até lá.

Para conferir agora, reinicie o worker com `docker compose restart worker`. O resultado vai para o log dele (`conferência das fotos executada`).

## Backup

O backup das fotos é **opcional**, porque elas se refazem a partir dos sites dos corretores.

- **Sem as fotos no backup.** Depois de restaurar o banco, deixe `./media` vazia e suba a vitrine. A conferência põe as fotos de novo na fila, e as ofertas com foto voltam aos poucos, conforme a cópia anda. Um site fora do ar só tem as fotos de volta quando voltar.
- **Com as fotos no backup.** Copie a pasta `./media` junto com o dump do banco, mantenha o mesmo prazo dele, **no máximo 30 dias** ([ADR-003](../adr/adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md)), e restaure os dois juntos. Restaure mantendo o dono dos arquivos, ou rode `sudo chown -R 1000:1000 media` em seguida.

Numa mudança de servidor, o mais rápido é copiar `./media` junto com o banco.

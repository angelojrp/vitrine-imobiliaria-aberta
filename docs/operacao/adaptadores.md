# Adaptadores: receber corretores que usam outro sistema

Um corretor sem o Imobiliária Aberta pode entrar na sua vitrine por um **adaptador**: um serviço que você instala ao lado dela e que converte o formato dele ([ADR-017](../adr/adr-017-adaptadores-de-outros-formatos.md)). O projeto traz um para o **VRSync**, o XML que muitos sistemas de imobiliária exportam para portais.

Se o corretor usa o Imobiliária Aberta, não use adaptador: ele conecta o site em `/conectar`, acompanha o status e recebe atualizações em minutos.

## Antes de começar: a autorização é sua responsabilidade

Em `/conectar`, o corretor autoriza no site dele e aceita o termo. Com um adaptador, **ninguém além de você confirma isso**. Antes de cadastrar:

- **Peça a autorização por escrito** e guarde o comprovante. Ter o endereço do XML não é autorização.
- **Faça o corretor aceitar o termo de adesão** em vigor. O [modelo](../modelos/termo-de-adesao.md) diz que a chave é emitida e revogada no site do corretor, o que não vale aqui: acrescente, com o seu advogado, por onde ele pede a saída.
- **Combine a saída.** O corretor não vê a conexão nem a desliga sozinho. Quando ele pedir, encerre a conexão no painel e desligue o adaptador.

## Instalar o do VRSync

Cada corretor tem o próprio contêiner. Você precisa do endereço do XML, do site do corretor (em `https`) e, se o XML não trouxer o endereço de cada anúncio, do formato dele no site.

1. Gere uma chave e guarde-a no `.env` da vitrine. Na mesma edição, libere o endereço do adaptador:

   ```sh
   echo "VRSYNC_FEED_KEY=$(openssl rand -hex 32)" >> .env
   ```

   ```sh
   ADAPTER_ORIGINS=http://adaptador-vrsync:8080
   ```

   A lista aceita mais de um, separados por vírgula: esquema, nome do serviço e porta, sem caminho.

2. Copie [`compose.example.yaml`](../../adapters/vrsync/compose.example.yaml) para `compose.override.yaml`, ao lado do `compose.yaml`, e troque os dados fictícios. As variáveis estão no [README do adaptador](../../adapters/vrsync/README.md).

3. Suba tudo e acompanhe a primeira carga:

   ```sh
   docker compose up -d --build
   docker compose logs -f adaptador-vrsync
   ```

   A primeira carga baixa todas as fotos e pode levar vários minutos. Espere `catálogo carregado`. O log diz também quantos anúncios ficaram de fora e por quê.

4. No painel, como admin, abra **Sites** e **Cadastrar um adaptador**. O endereço do feed aparece no log do adaptador, como `http://adaptador-vrsync:8080/feed/v2/offers`. Use a chave do passo 1.

5. Espere a primeira leitura, confira as ofertas recusadas no detalhe do site e aprove a conexão.

Não publique a porta do adaptador: só a vitrine precisa alcançá-lo.

## No dia a dia

| Situação | O que fazer |
| --- | --- |
| Uma mudança não apareceu | O adaptador relê o XML a cada hora, e a vitrine, a cada 4 horas. "Ler agora" adianta só a segunda parte |
| "a origem do adaptador não está em ADAPTER_ORIGINS" | Confira o `.env` e rode `docker compose up -d` |
| "o adaptador respondeu HTTP 503" | Ele está sem uma carga recente do XML. Veja o log dele. As ofertas continuam no ar |
| "o adaptador recusou a chave (HTTP 401)" | A conexão foi encerrada, e as ofertas, retiradas. Corrija a chave em **Alterar o adaptador** |
| Trocar a chave | Uma leitura com a chave velha encerra a conexão, então pare o adaptador (`docker compose stop adaptador-vrsync`), mude a chave no `.env`, altere-a no painel e só então suba o adaptador com `docker compose up -d` |
| O corretor passou a usar o Imobiliária Aberta | Ele conecta em `/conectar`, e a conexão passa a ser a do site. Depois, desligue o adaptador |
| O corretor saiu | Encerre a conexão no painel, pare o contêiner e apague o volume dele |

As ofertas de um adaptador não vão a agentes de IA. Só o corretor autoriza isso, conectando o próprio site.

## Outro formato

Escreva o seu adaptador com o [guia](../adaptadores.md). O cadastro no painel é o mesmo.

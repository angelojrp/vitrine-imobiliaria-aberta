# Avaliar a vitrine na sua máquina

Com um comando, você abre uma vitrine com ofertas de três imobiliárias fictícias já conectadas, o painel do operador e o painel de cada imobiliária. O roteiro leva cerca de 10 minutos.

Tudo é fictício: as imobiliárias, as pessoas, os municípios, os imóveis e as imagens. Nada fica guardado depois que você encerra.

> **Só para avaliar.** Os painéis abrem sem senha. Não publique a demonstração na internet nem na rede local: ela recusa pedidos que não cheguem por `localhost`.

## O que você precisa

- **Docker:** Docker Engine 24 ou superior no Linux, ou Docker Desktop no macOS e no Windows (com contêineres Linux, que é o padrão). Nada mais é instalado.
- **Processador:** Intel/AMD de 64 bits (amd64) ou ARM de 64 bits (arm64), como os Macs com Apple Silicon. O Docker baixa a imagem certa sozinho.
- **Memória:** 2 GB livres para o Docker.
- **Disco:** 2 GB livres.
- **Portas livres:** 3000, 3001, 3002 e 3003.

## Começar

Num terminal (no Windows, o PowerShell), rode numa linha só:

```sh
docker run --rm --name vitrine-demo -p 127.0.0.1:3000-3003:3000-3003 ghcr.io/angelojrp/vitrine-imobiliaria-aberta-demo:latest
```

Não precisa de conta nem de login. Na primeira vez, o Docker baixa a imagem. Espere a mensagem **Demonstração pronta**, que traz os endereços:

| Endereço | O que é | Painel, sem senha |
| --- | --- | --- |
| <http://localhost:3000> | A vitrine | <http://localhost:3000/demonstracao/operador> |
| <http://localhost:3001> | Imobiliária Exemplo, em Cidade Exemplo | <http://localhost:3001/demonstracao> |
| <http://localhost:3002> | Litoral Modelo Imóveis, em Porto Modelo | <http://localhost:3002/demonstracao> |
| <http://localhost:3003> | Serra Fictícia Imóveis, em Vila Fictícia | <http://localhost:3003/demonstracao> |

Deixe o terminal aberto enquanto avalia. Use as portas 3000 a 3003, porque os links apontam para elas.

## Roteiro

### 1. Buscar um imóvel

Você é o visitante, que procura um imóvel na região.

1. Abra <http://localhost:3000>.
2. Em **Município**, escolha **Vila Fictícia - EX** e clique em **Buscar**.

Aparecem 4 imóveis, todos da Serra Fictícia Imóveis. Em **Ver todos os imóveis**, na página inicial, são 19, das três imobiliárias.

### 2. Abrir uma oferta

1. Na busca, abra **Sobrado com quintal no Centro**, de R$ 420.000,00.
2. Veja quem anuncia em **Fale com o responsável**. O contato vai direto para a imobiliária: a vitrine não intermedeia.
3. Clique em **Ver no site do anunciante**. Abre o mesmo imóvel no site da Serra Fictícia Imóveis, em `localhost:3003`.

Não use o botão do WhatsApp: os números são fictícios.

### 3. Mudar um preço no site do corretor

Agora você é o corretor, que só mexe no próprio site.

1. Abra <http://localhost:3003/demonstracao> e clique em **Entrar como dono**.
2. No menu, abra **Imóveis** e depois **Sobrado com quintal no Centro**.
3. Abra **Preço e condições**, troque o **Preço (R$)** para `399.000,00` e clique em **Salvar oferta**.
4. Volte à oferta na vitrine e recarregue a página até o preço mudar. Leva até cerca de 1 minuto.

Na demonstração, a vitrine lê os sites a cada minuto. Numa instalação real, o site avisa a vitrine quando algo muda, e uma leitura completa periódica confere o resto.

### 4. Suspender e reativar um site

Por fim, você é o operador, que mantém a vitrine e decide quais sites aparecem.

1. Abra <http://localhost:3000/demonstracao/operador>. Você entra no painel da vitrine.
2. No menu, abra **Sites** e depois **localhost:3003**. A página mostra o estado da conexão e o histórico das leituras.
3. No fim da página, clique em **Suspender**.
4. Em outra aba, abra <http://localhost:3000/busca>. São 15 imóveis: os 4 da Serra Fictícia Imóveis saíram.
5. Volte ao painel e clique em **Reativar**. Recarregue a busca: os 19 voltaram, sem o corretor precisar fazer nada.

Use **Suspender**, e não **Encerrar a conexão**: encerrar apaga a chave do site, e na demonstração só dá para reconectar começando de novo.

## Encerrar e começar de novo

Para encerrar, tecle `Ctrl+C` no terminal ou, em outro terminal, rode `docker stop vitrine-demo`. Para começar de novo, com os dados originais, repita o comando do início.

Enquanto a demonstração roda, cada imobiliária também volta sozinha aos dados originais a cada 2 horas.

Para baixar uma versão mais nova ou apagar a imagem do disco:

```sh
docker pull ghcr.io/angelojrp/vitrine-imobiliaria-aberta-demo:latest
docker rmi ghcr.io/angelojrp/vitrine-imobiliaria-aberta-demo:latest
```

A demonstração é publicada a cada versão lançada. A tag `latest` é a mais nova, e um número, como `0.1.0`, avalia uma versão específica. Não use a tag `develop`: ela é anterior à primeira versão e não é mais atualizada.

## Se não iniciar

| O que aparece | O que fazer |
| --- | --- |
| `Cannot connect to the Docker daemon` ou `error during connect` | O Docker não está rodando. Abra o Docker Desktop ou inicie o serviço do Docker e tente de novo. |
| `port is already allocated` ou `address already in use` | Outro programa usa uma das portas 3000 a 3003. Encerre-o. Não troque as portas no comando. |
| `The container name "/vitrine-demo" is already in use` | A demonstração já está rodando em outro terminal. Encerre com `docker stop vitrine-demo`. |
| `manifest unknown` ou `not found` | A tag não existe. Confira o nome no comando. As versões estão nas [releases](https://github.com/angelojrp/vitrine-imobiliaria-aberta/releases). |
| `no matching manifest` | O processador ou o modo do Docker não é suportado. No Windows, troque o Docker Desktop para contêineres Linux. |
| `no space left on device` | Falta disco. Libere 2 GB. |
| `O serviço "..." parou ou não respondeu` | Veja na mensagem a linha **Limite do contêiner** ou **Máquina**. Se houver processos encerrados por falta de memória, ou menos de 2 GB livres, dê mais memória ao Docker (no Docker Desktop, em *Settings > Resources*). |
| A página não abre no navegador | Espere a mensagem **Demonstração pronta** e use `http://localhost:3000`, com `http` e sem o nome ou o IP da máquina. |

Se não resolver, pergunte no [GitHub Discussions](https://github.com/angelojrp/vitrine-imobiliaria-aberta/discussions). Conte o sistema operacional e o processador e cole tudo o que o terminal mostrou.

## Medidas

Feitas em 12/12/2026 pelo `make demo-check`, no CI, em máquinas Linux com 4 CPUs e o contêiner limitado a 2 GB de memória.

| | amd64 | arm64 |
| --- | --- | --- |
| Download | 317 MB | 313 MB |
| Espaço dos arquivos em disco | 1,2 GB | 1,2 GB |
| Memória dos processos | 909 MB | 911 MB |
| Pico de memória, com o cache de disco | 1,2 GB | 1,2 GB |
| Tempo até ficar pronta, sem contar o download | 7 s | 8 s |

Conforme a versão, o Docker também guarda a imagem comprimida, e o total chega a 1,6 GB. Numa máquina mais lenta, ou no Docker Desktop, a demonstração pode demorar mais para ficar pronta.

## O que é diferente de uma vitrine real

- **Os sites já vêm conectados.** Numa vitrine real, o corretor conecta o site em `/conectar` e autoriza no painel dele, e o operador aprova.
- **Os painéis pedem senha**, e o do operador também pede um código de uso único.
- **Vitrine e sites ficam em servidores separados**, cada um com o próprio endereço `https`.
- **Os dados ficam guardados**, com backup por sua conta.

Para entender o projeto e o que a instalação exige, volte ao [README](../README.md).

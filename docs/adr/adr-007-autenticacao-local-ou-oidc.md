# ADR-007 — Autenticação do painel: local ou OIDC

- **Status:** Aceito
- **Data:** 2026-12-09
- **Deciders:** angelojrp (dono do produto)
- **Escopo:** backend
- **Relacionado:** [ADR-002](adr-002-autenticacao-e-papeis-do-painel.md) (substitui a alternativa F e detalha os itens 1, 2 e 4), [ADR-001](adr-001-hospedagem-e-stack.md) (item 10), issue [#15](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/15), issues [#4](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/4) e [#11](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/11)

---

## Contexto

O [ADR-002](adr-002-autenticacao-e-papeis-do-painel.md) definiu a entrada no painel com senha e TOTP e rejeitou a autenticação delegada (alternativa F) por exigir um provedor externo em cada instalação. Na revisão, apareceram dois casos reais de quem opera vitrines:

- **Agências com um provedor de identidade próprio** (Keycloak ou outro IdP corporativo), que querem as contas e os papéis num só lugar e o desligamento centralizado de quem sai da equipe.
- **Equipes pequenas que já usam contas Google** (pessoais ou do Google Workspace) e preferem não ter mais uma senha.

O Google oferece hoje o botão e o One Tap pela biblioteca JavaScript dele (Google Identity Services, migrando para o FedCM), o fluxo OpenID Connect padrão pelo servidor e o Firebase Authentication / Identity Platform. O botão e o One Tap exigem um script de terceiro no painel, contra a CSP do blueprint. O Firebase guarda as contas num serviço de nuvem de um provedor, o que o ADR-001 rejeitou (alternativa B). O **fluxo OpenID Connect pelo servidor** atende o Google, o Keycloak e qualquer IdP compatível com o mesmo código.

O ADR-002 separou autenticação de autorização: permissões por rota, mapa de papéis no código, papel lido do banco a cada requisição e auditoria. Por isso, um modo OIDC muda só **como** a pessoa entra e **de onde** vem o papel.

---

## Decisão

### 1. Modo escolhido na instalação

- `AUTH_MODE=local|oidc`, com `local` como padrão. Os modos são **exclusivos**: no modo `oidc` não existe tela de senha, e no modo `local` não existe botão de IdP.
- O modo `local` é o do ADR-002, sem mudança.
- O modo `oidc` usa o **authorization code flow com PKCE (S256)**, `state` e `nonce`, pelo servidor, sem JavaScript do IdP na página. A configuração do IdP vem da descoberta (`/.well-known/openid-configuration`). A biblioteca é o `openid-client`, em JavaScript puro, que valida o emissor, o público, a expiração, o `nonce` e a assinatura do ID token pelo JWKS. Ela entra como dependência de execução, com esta justificativa (ADR-001, item 10).

Configuração do modo `oidc`:

| Variável | Uso |
| --- | --- |
| `OIDC_ISSUER` | Emissor (`https://` em produção) |
| `OIDC_CLIENT_ID` | Identificador do cliente no IdP |
| `OIDC_CLIENT_SECRET_FILE` ou `OIDC_CLIENT_SECRET` | Segredo do cliente, de preferência por arquivo (secrets do Docker) |
| `OIDC_SCOPES` | Padrão: `openid email profile` |
| `OIDC_LABEL` | Texto do botão, por exemplo "Entrar com Google" |
| `OIDC_ROLE_CLAIM` | Opcional. Caminho do claim com os papéis (por exemplo, `groups` ou `realm_access.roles`) |
| `OIDC_ROLE_ADMIN` / `OIDC_ROLE_OPERATOR` | Valores do claim que correspondem a `admin` e `operator` |
| `OIDC_ALLOWED_DOMAIN` | Opcional. Exige o claim `hd` com esse domínio (Google Workspace) |
| `OIDC_MFA` | `totp` (padrão) ou `idp` |

O endereço de retorno é sempre `PUBLIC_URL` + `/painel/oidc/retorno`, cadastrado no IdP.

### 2. Identidade e vínculo da conta

- A conta é identificada pelo par **emissor + `sub`** (`accounts.oidc_issuer` e `accounts.oidc_subject`, únicos em conjunto). **Nunca pelo e-mail.** O nome exibido vem de `name` ou `preferred_username`, e a vitrine não guarda o e-mail.
- **Com `OIDC_ROLE_CLAIM`** (IdP que entrega papéis, como o Keycloak):
  - a conta é criada no primeiro login, mas só se o claim mapear para `admin` ou `operator`;
  - o papel é sincronizado a cada login. Se o claim trouxer os dois valores, vale `admin`; se não trouxer nenhum, a entrada é recusada e auditada;
  - o painel não muda o papel dessas contas (o IdP manda), mas o admin ainda pode **bloquear** a conta na vitrine, e o bloqueio prevalece.
- **Sem `OIDC_ROLE_CLAIM`** (IdP que só autentica, como o Google):
  - o admin cria a conta no painel e escolhe o papel, como no ADR-002;
  - o link de ativação mostra "Vincular com <`OIDC_LABEL`>", que faz o fluxo OIDC e grava o emissor e o `sub` da pessoa;
  - um `sub` que não está vinculado a nenhuma conta é recusado e auditado. Não há cadastro automático.
- Com `OIDC_ALLOWED_DOMAIN`, um token sem o `hd` igual ao domínio é recusado, mesmo que a conta exista.

### 3. Segundo fator

- `OIDC_MFA=totp` (padrão): depois do IdP, a vitrine pede o próprio TOTP (ADR-002). A pessoa cadastra o TOTP na ativação ou, com `OIDC_ROLE_CLAIM`, no primeiro login. Com o Google pessoal, é a única forma de garantir o segundo fator.
- `OIDC_MFA=idp`: a vitrine não pede TOTP e confia no IdP. O log de inicialização avisa. O guia (#11) só recomenda essa opção com um IdP que exige MFA de todos, como um Keycloak com MFA obrigatório ou um Workspace com verificação em duas etapas obrigatória e `OIDC_ALLOWED_DOMAIN`.

### 4. Sessão e cookies

- Depois do IdP, a sessão é a mesma do ADR-002: cookie `__Host-`, `SameSite=Strict`, 1 hora sem uso ou 12 horas no total.
- O `state`, o `nonce` e o verificador PKCE ficam num cookie próprio, de curta duração (10 minutos), assinado com HMAC (chave derivada por HKDF com `info` = `vitrine/oidc/v1`) e `SameSite=Lax`, porque a volta do IdP é uma navegação de outro site.
- O retorno (`/painel/oidc/retorno`) grava a sessão e responde com uma página que navega para `/painel`, e não com um redirecionamento `302`. O navegador não envia um cookie `SameSite=Strict` na cadeia de redirecionamento que começou no IdP. Com o `302`, a pessoa pareceria não estar logada.
- Sair encerra a sessão na vitrine. A sessão no IdP continua: a vitrine não chama o logout do IdP.

### 5. Emergência e troca de modo

- No modo `oidc` não há senha. Se o IdP estiver fora do ar ou mal configurado, quem tem acesso ao servidor:
  1. põe `AUTH_MODE=local` e reinicia o `web`;
  2. roda `reset-access <usuario>`, que gera o link para definir a senha e o TOTP;
  3. depois do incidente, volta para `AUTH_MODE=oidc`.

  A troca de modo aparece no log de inicialização, e o `reset-access` entra na auditoria.
- `create-admin` funciona sem `OIDC_ROLE_CLAIM`: o link de ativação vincula o IdP. Com `OIDC_ROLE_CLAIM`, o comando é recusado, porque o papel vem do IdP.
- Passar de `local` para `oidc` numa vitrine em uso: as contas existentes só entram depois de vinculadas. Sem `OIDC_ROLE_CLAIM`, o admin gera um link de ativação para cada uma. Com `OIDC_ROLE_CLAIM`, as contas nascem no login, e as locais antigas devem ser bloqueadas. O guia (#11) traz o roteiro.
- A regra "o último admin ativo não pode ser bloqueado nem rebaixado" (ADR-002) vale para o que acontece na vitrine. Com `OIDC_ROLE_CLAIM`, o IdP pode tirar o papel de todos os admins. Nesse caso, a saída é a emergência acima.

### 6. O que não muda

Permissões por rota com negação por padrão, mapa de papéis no código, papel lido do banco a cada requisição, CSRF, limite de tentativas (que se aplica também a `/painel/oidc/*` e à etapa do TOTP) e auditoria seguem o ADR-002. A auditoria registra a entrada OIDC com o emissor e o `sub`, sem e-mail e sem tokens.

---

## Alternativas consideradas

### A — Botão do Google / One Tap pela biblioteca JavaScript do Google — *rejeitada porque* põe um script de terceiro na mesma origem do painel, contra a CSP `script-src 'self'`, e só atende o Google.

### B — Firebase Authentication / Identity Platform — *rejeitada porque* guarda as contas do painel num serviço de nuvem de um provedor (alternativa B do ADR-001) e exige um projeto no Google Cloud em cada instalação.

### C — Proxy autenticador na frente do painel, com a vitrine confiando num cabeçalho (`X-Forwarded-User`) — *rejeitada porque* qualquer caminho até o `web` que não passe pelo proxy vira acesso de admin. Um proxy autenticador continua possível como **camada extra**, sem substituir o login da vitrine.

### D — Modos `local` e `oidc` ao mesmo tempo — *rejeitada porque* mantém uma tela de senha que o IdP não controla, o que anula o desligamento centralizado. A emergência por troca de modo cobre a indisponibilidade do IdP.

### E — Identificar a conta pelo e-mail — *rejeitada porque* depende de o e-mail ser verificado e de não mudar de dono. O par emissor + `sub` é estável e não é reaproveitado.

### F — Exigir `mfa` no claim `amr` em vez do TOTP — *rejeitada como regra* porque o Google pode omitir o `amr` mesmo quando ele é pedido, e o Keycloak precisa ser configurado para enviá-lo. Pessoas legítimas ficariam sem entrar. Pode ser uma opção futura, em novo ADR.

### G — SAML — *rejeitada porque* o OIDC cobre os IdPs do público (Keycloak e Google), e o SAML exigiria outra biblioteca, com histórico de falhas de validação de assinatura.

---

## Consequências

### Positivas

- Agências com IdP desligam uma pessoa num só lugar. Equipes com Google entram sem mais uma senha.
- A autorização, a auditoria e as permissões são as mesmas nos dois modos.
- Sem script de terceiro no painel e sem dependência de um provedor de nuvem.
- O segundo fator continua garantido por padrão, mesmo com o Google pessoal.

### Negativas / trade-offs

- Uma dependência nova (`openid-client`) e mais variáveis de configuração.
- Com `OIDC_ROLE_CLAIM`, tirar o papel de alguém no IdP só vale no próximo login, até 12 horas depois. Para efeito imediato, o admin bloqueia a conta na vitrine.
- Sair da vitrine não encerra a sessão no IdP.
- A emergência depende de acesso ao servidor.
- Cada instalação no modo `oidc` precisa cadastrar um cliente no IdP (no Google, um cliente OAuth e a tela de consentimento).

---

## Plano de execução

| Issue | O que segue deste ADR |
| --- | --- |
| [#4](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/4) | `AUTH_MODE`, o fluxo OIDC com `openid-client`, o vínculo pela ativação, o papel por claim, `OIDC_MFA`, o cookie de estado e a página de retorno. Testes com um IdP simulado: `state`, `nonce` e emissor errados, `sub` desconhecido, claim sem papel, `hd` errado e os dois valores de `OIDC_MFA`. |
| [#11](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/11) | Roteiros de configuração com Keycloak e com Google, a troca de modo numa vitrine em uso e o procedimento de emergência. |

---

## Riscos

- **Configuração errada do IdP** (retorno, segredo, claim de papel). A página de entrada mostra um erro genérico, e o log registra o motivo sem segredos. O roteiro do guia traz os valores esperados.
- **IdP na rede interna** (Keycloak sem acesso público). A descoberta e a troca do código usam um cliente HTTP próprio, sem a proteção contra endereços privados da leitura dos feeds, porque o emissor é configurado pelo operador e não vem de terceiros. Em produção, o emissor precisa ser `https:`.
- **Descoberta indisponível na inicialização.** O `web` sobe mesmo assim e tenta de novo no login. A entrada fica indisponível até o IdP responder, e o procedimento de emergência continua valendo.

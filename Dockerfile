# Imagem única da vitrine: roda web, worker e migrate com comandos diferentes
# (ADR-001, item 9). Build em estágios; a imagem final tem só as dependências de
# execução e roda como usuário sem privilégios.
#
# A imagem serve para amd64 e arm64. `deps` e `build` rodam na arquitetura de quem
# constrói, porque o dist/ é JavaScript e vale para as duas; `prod-deps` roda na
# arquitetura de destino, para o npm escolher os pacotes dela.
ARG NODE_IMAGE=node:24.24.0-bookworm-slim

FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS deps
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false
# Dependências completas, para compilar.
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# Só dependências de execução.
FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY templates ./templates
COPY assets ./assets
COPY drizzle ./drizzle
# Modelo do termo de adesão, o ponto de partida do rascunho no painel (ADR-012).
COPY docs/modelos/termo-de-adesao.md ./docs/modelos/termo-de-adesao.md
USER node
EXPOSE 3000
CMD ["node", "dist/web.js"]

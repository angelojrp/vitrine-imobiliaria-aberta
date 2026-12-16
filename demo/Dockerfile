# syntax=docker/dockerfile:1
# Imagem de demonstração (#108): a vitrine e três imobiliárias fictícias já conectadas, num
# contêiner só. Serve para avaliar em localhost; os painéis abrem sem senha e nada fica
# guardado. Não use em produção.
#
# O contexto é esta pasta, e a base é a imagem de produção, sem mudanças:
#   make demo
# O CI monta cada arquitetura num runner dela, porque a montagem inicia os bancos.
ARG VITRINE_IMAGE=vitrine-imobiliaria-aberta:dev
# A imagem publicada e os dados de demonstração dela (que não vão na imagem), na mesma
# versão. Ao trocar, mude os três: a tag, o digest e o commit da tag.
ARG IMOBILIARIA_IMAGE=ghcr.io/angelojrp/imobiliaria-aberta:0.11.0@sha256:990172ca88af818b4d365fa2bcd45281c2f20120c73b99ad7e537583ee6e49f1
ARG IMOBILIARIA_COMMIT=086774f4261980e8782183b5f198affb56d40314

FROM ${IMOBILIARIA_IMAGE} AS imobiliaria

FROM ${VITRINE_IMAGE} AS build
ARG IMOBILIARIA_COMMIT
USER root
COPY --from=imobiliaria /app /opt/imobiliaria-aberta
ADD https://github.com/angelojrp/imobiliaria-aberta.git#${IMOBILIARIA_COMMIT}:demo /opt/pacote
COPY . /app/demo
# Os módulos de demo/ importam ../src/*.js, como no repositório: na imagem, src é o dist/.
RUN ln -s dist /app/src \
 && node /app/demo/build.ts /opt/imobiliaria-aberta /opt/pacote /opt/sites /app

FROM postgres:18-trixie
RUN apt-get update \
 && apt-get install -y --no-install-recommends mariadb-server tini \
 && rm -rf /var/lib/apt/lists/* /var/lib/mysql/* \
 && useradd -m -d /dados demo
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=imobiliaria /app /opt/imobiliaria-aberta
COPY --from=build /opt/sites /opt/sites
COPY --from=build /app /opt/vitrine
USER demo
ENV HOME=/dados
RUN /opt/vitrine/demo/prepare.sh
# A imagem de base declara um volume em PGDATA, que aqui não é usado.
ENV PGDATA=/dados/pg
EXPOSE 3000 3001 3002 3003
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=5s --timeout=3s --start-period=120s --retries=3 \
  CMD ["test", "-f", "/tmp/demo-pronta"]
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/opt/vitrine/demo/start.sh"]

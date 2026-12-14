FROM node:24-alpine
ARG ALPINE_MIRROR=default
RUN set -eu; \
    if [ "$ALPINE_MIRROR" = yandex ]; then \
      sed 's|https://dl-cdn.alpinelinux.org/alpine|https://mirror.yandex.ru/mirrors/alpine|g' /etc/apk/repositories > /tmp/office-repositories; \
    else cp /etc/apk/repositories /tmp/office-repositories; fi; \
    apk --repositories-file /tmp/office-repositories add --no-cache libreoffice-writer libreoffice-calc font-dejavu font-liberation; \
    rm /tmp/office-repositories
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
COPY server.mjs ./server.mjs
USER node
EXPOSE 3001
CMD ["node", "server.mjs"]

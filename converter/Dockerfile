FROM node:24-alpine
ARG ALPINE_MIRROR=default
RUN set -eu; \
    if [ "$ALPINE_MIRROR" = yandex ]; then \
      sed 's|https://dl-cdn.alpinelinux.org/alpine|https://mirror.yandex.ru/mirrors/alpine|g' /etc/apk/repositories > /tmp/office-repositories; \
    else cp /etc/apk/repositories /tmp/office-repositories; fi; \
    apk --repositories-file /tmp/office-repositories add --no-cache libreoffice-writer libreoffice-calc font-dejavu font-liberation; \
    rm /tmp/office-repositories
WORKDIR /app
COPY server.mjs ./server.mjs
USER node
EXPOSE 3001
CMD ["node", "server.mjs"]

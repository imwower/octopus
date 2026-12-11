FROM node:24-alpine

RUN apk add --no-cache git openssh-client ca-certificates

WORKDIR /opt/octopus
COPY server.mjs ./
COPY --chmod=0755 askpass ./
USER 1000:1000
EXPOSE 8789
CMD ["node", "/opt/octopus/server.mjs"]

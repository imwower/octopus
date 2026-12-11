FROM node:24-alpine AS build

WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY connectors/ssh/package.json connectors/ssh/server.mjs connectors/ssh/workspace.mjs ./connectors/ssh/
RUN corepack enable \
 && pnpm --filter octopus-connector-ssh deploy --legacy --prod --frozen-lockfile --ignore-scripts /opt/octopus

FROM node:24-alpine

WORKDIR /opt/octopus
COPY --from=build /opt/octopus ./
USER 1000:1000
EXPOSE 8790
CMD ["node", "/opt/octopus/server.mjs"]

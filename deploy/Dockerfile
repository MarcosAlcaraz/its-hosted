# The It's Hosted server. Build it from the root of the repository:
#   docker build -f deploy/Dockerfile -t its-hosted/server:dev .
FROM node:24-alpine AS build
WORKDIR /src
RUN npm install --global pnpm@12.30.1
COPY . .
# pnpm installs the root of the workspace too, which has the compiler.
RUN pnpm install --frozen-lockfile --filter @its-hosted/server... --filter @its-hosted/panel... \
  && pnpm --filter @its-hosted/server... --filter @its-hosted/panel... build \
  && pnpm --filter @its-hosted/server deploy --prod --legacy /app

FROM docker:29-cli AS docker

FROM node:24-alpine
# The server builds images with `docker buildx`. Both programs are static, so nothing else is needed.
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
COPY --from=build /app /app
# The server reads these files at its start and serves nothing else.
COPY --from=build /src/apps/panel/dist /app/panel
RUN chmod +x /app/dist/bin/admin.js && ln -s /app/dist/bin/admin.js /usr/local/bin/its-hosted-admin
ENV NODE_ENV=production
# It runs as root on purpose: it has the Docker socket, which gives the same rights anyway.
CMD ["node", "/app/dist/bin/server.js"]

# Multi-stage build: Node build -> Non-root Caddy serve
# Stage 1: Build
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html vite.config.ts tsconfig.json tsconfig.app.json tsconfig.node.json ./
COPY public ./public
COPY src ./src
ARG VITE_LOCAL_MODE="true"
ARG VITE_API_URL=""
ARG VITE_VAPID_PUBLIC_KEY=""
ENV VITE_LOCAL_MODE=${VITE_LOCAL_MODE}
ENV VITE_API_URL=${VITE_API_URL}
ENV VITE_VAPID_PUBLIC_KEY=${VITE_VAPID_PUBLIC_KEY}
RUN npm run build

# Stage 2: Serve with non-root Caddy (automatic TLS via Let's Encrypt)
FROM caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
RUN apk upgrade --no-cache \
 && addgroup -g 1000 -S caddy \
 && adduser -u 1000 -S -G caddy caddy \
 && mkdir -p /data /config /usr/share/caddy \
 && chown -R caddy:caddy /data /config
COPY docker/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/dist /usr/share/caddy
USER caddy
EXPOSE 8080
EXPOSE 8443
EXPOSE 8443/udp

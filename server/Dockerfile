# SquadVoice server image (Linux, amd64/arm64).
#
#   docker build -t squadvoice-server:0.1.0 .
#   docker run -d --name squadvoice --network host -v /srv/squadvoice:/data squadvoice-server:0.1.0
#
# All data (squadvoice.toml, database, certificate, admin token, logs) lives in
# /data. The container starts as root only to make /data owned by PUID:PGID
# (default 568:568, the "apps" user on TrueNAS SCALE), then runs the server as
# that user (see docker-entrypoint.sh).

FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
ARG VERSION=0.4.0
RUN CGO_ENABLED=0 go build -trimpath -tags timetzdata -ldflags "-s -w -X main.Version=${VERSION}" \
    -o /out/squadvoice-server ./cmd/squadvoice-server

FROM alpine:3.21
RUN apk add --no-cache su-exec \
    && addgroup -g 568 squadvoice && adduser -D -H -u 568 -G squadvoice squadvoice \
    && mkdir /data && chown 568:568 /data
COPY --from=build /out/squadvoice-server /usr/local/bin/squadvoice-server
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh && chmod +x /usr/local/bin/docker-entrypoint.sh
ENV PUID=568 PGID=568
WORKDIR /data
VOLUME /data
# Signaling (TLS WebSocket) and media (WebRTC, single UDP port).
EXPOSE 9988/tcp 9988/udp
STOPSIGNAL SIGTERM
ENTRYPOINT ["docker-entrypoint.sh"]

FROM golang:1.26-alpine AS builder

ARG VERSION=0.1.0
RUN apk add --no-cache protobuf

WORKDIR /src
COPY services/orchestrator/go.mod services/orchestrator/go.sum ./services/orchestrator/
COPY proto/ ./proto/
COPY services/orchestrator/scripts/ ./services/orchestrator/scripts/
WORKDIR /src/services/orchestrator
RUN go mod download \
    && sh scripts/gen-proto.sh

COPY services/orchestrator/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" -o /out/orchestrator ./cmd/orchestrator

FROM alpine:3.23
RUN apk add --no-cache ca-certificates
COPY --from=builder /out/orchestrator /usr/local/bin/orchestrator
EXPOSE 50051
ENTRYPOINT ["orchestrator"]

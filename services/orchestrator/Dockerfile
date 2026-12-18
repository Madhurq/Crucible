FROM golang:1.27-alpine AS builder

ARG VERSION=0.1.0
RUN apk add --no-cache protobuf

WORKDIR /src
COPY proto/ ./proto/
COPY services/orchestrator/go.mod services/orchestrator/go.sum ./services/orchestrator/
WORKDIR /src/services/orchestrator
RUN go mod download

COPY services/orchestrator/ ./
RUN sh scripts/gen-proto.sh \
    && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" -o /out/orchestrator ./cmd/orchestrator

FROM alpine:3.23
RUN apk add --no-cache ca-certificates
COPY --from=builder /out/orchestrator /usr/local/bin/orchestrator
EXPOSE 50051
ENTRYPOINT ["orchestrator"]

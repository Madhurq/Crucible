SHELL := /bin/sh
VERSION ?= 0.1.0

.PHONY: proto proto-local build test

# Regenerate Go gRPC stubs via Docker (no local protoc required).
proto:
	docker run --rm -v "$(CURDIR)/../..:/src" -w /src/services/orchestrator golang:1.27-alpine \
		sh -c "apk add --no-cache protobuf >/dev/null && sh scripts/gen-proto.sh"

# Same as `proto`, for hosts that already have protoc installed.
proto-local:
	sh scripts/gen-proto.sh

build:
	CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=$(VERSION)" -o bin/orchestrator ./cmd/orchestrator

test:
	go test ./...

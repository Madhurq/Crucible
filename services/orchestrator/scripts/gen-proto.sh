#!/bin/sh
# Generates Go protobuf/gRPC stubs from the shared repo-root proto/orchestrator.proto.
# Requires: protoc on PATH plus Go (plugins are installed from the go.mod tool pins).
set -eu

cd "$(dirname "$0")/.."
repo_root="$(cd ../.. && pwd)"
module="github.com/crucible/crucible/services/orchestrator"

mkdir -p bin gen
GOBIN="$PWD/bin" go install google.golang.org/protobuf/cmd/protoc-gen-go google.golang.org/grpc/cmd/protoc-gen-go-grpc

rm -rf gen/orchestratorpb
PATH="$PWD/bin:$PATH" protoc -I "$repo_root/proto" \
  --go_out=. --go_opt=module="$module" \
  --go-grpc_out=. --go-grpc_opt=module="$module" \
  "$repo_root/proto/orchestrator.proto"

FROM golang:1.27-alpine AS builder

WORKDIR /src
COPY targets/demo-api/go.mod ./
COPY targets/demo-api/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/demo-api .

FROM alpine:3.23
RUN adduser -D -H -u 10001 demo
COPY --from=builder /out/demo-api /usr/local/bin/demo-api
USER demo
EXPOSE 8080
ENTRYPOINT ["demo-api"]

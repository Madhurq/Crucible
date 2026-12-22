package main

import (
	"context"
	"testing"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestRecoverInterceptors(t *testing.T) {
	t.Run("unary", func(t *testing.T) {
		resp, err := recoverUnary(context.Background(), nil, &grpc.UnaryServerInfo{FullMethod: "test"}, func(context.Context, any) (any, error) {
			panic("test panic")
		})
		if resp != nil || status.Code(err) != codes.Internal {
			t.Fatalf("response = %v, error = %v", resp, err)
		}
	})
	t.Run("stream", func(t *testing.T) {
		err := recoverStream(nil, nil, &grpc.StreamServerInfo{FullMethod: "test"}, func(any, grpc.ServerStream) error {
			panic("test panic")
		})
		if status.Code(err) != codes.Internal {
			t.Fatalf("error = %v", err)
		}
	})
}

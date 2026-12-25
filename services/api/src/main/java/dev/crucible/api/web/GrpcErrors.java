package dev.crucible.api.web;

import io.grpc.Status;
import io.grpc.StatusRuntimeException;

public final class GrpcErrors {

    private GrpcErrors() {
    }

    public static String message(Throwable error) {
        Status status = error instanceof StatusRuntimeException statusError
                ? statusError.getStatus()
                : Status.fromThrowable(error);
        String code = status.getCode().name();
        String description = status.getDescription();
        return description == null || description.isBlank() ? code : code + ": " + description;
    }
}

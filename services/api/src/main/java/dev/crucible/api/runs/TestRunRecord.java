package dev.crucible.api.runs;

import java.time.Instant;
import java.util.UUID;

public record TestRunRecord(
        UUID id,
        String testType,
        String engine,
        String targetUrl,
        String configJson,
        String status,
        String summaryJson,
        String errorMessage,
        Instant createdAt,
        Instant startedAt,
        Instant finishedAt) {
}

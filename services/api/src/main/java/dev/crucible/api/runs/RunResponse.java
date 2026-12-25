package dev.crucible.api.runs;

import tools.jackson.databind.JsonNode;

public record RunResponse(
        String id,
        String testType,
        String engine,
        String targetUrl,
        JsonNode config,
        String status,
        JsonNode summary,
        String errorMessage,
        String createdAt,
        String startedAt,
        String finishedAt) {
}

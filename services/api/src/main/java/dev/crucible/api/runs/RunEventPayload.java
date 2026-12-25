package dev.crucible.api.runs;

import tools.jackson.databind.JsonNode;

public record RunEventPayload(
        String runId,
        String stage,
        String logLine,
        JsonNode summary,
        String errorMessage,
        String timestamp) {
}

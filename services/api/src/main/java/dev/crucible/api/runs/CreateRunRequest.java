package dev.crucible.api.runs;

import tools.jackson.databind.JsonNode;

public record CreateRunRequest(String testType, String engine, String targetUrl, JsonNode config) {
}

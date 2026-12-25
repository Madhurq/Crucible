package dev.crucible.api.runs;

public record RunCancelResponse(String id, boolean cancelled, String message) {
}

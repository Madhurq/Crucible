package dev.crucible.api.engines;

import java.util.List;

public record EngineResponse(String name, String defaultImage, List<String> supportedTestTypes) {
}

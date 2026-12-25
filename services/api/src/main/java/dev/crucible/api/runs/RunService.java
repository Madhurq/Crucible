package dev.crucible.api.runs;

import dev.crucible.api.engines.EngineCatalog;
import dev.crucible.api.engines.EngineResponse;
import dev.crucible.api.grpc.CancelRunRequest;
import dev.crucible.api.grpc.CancelRunResponse;
import dev.crucible.api.grpc.OrchestratorServiceGrpc;
import dev.crucible.api.web.ApiException;
import dev.crucible.api.web.GrpcErrors;
import io.grpc.StatusRuntimeException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

@Service
public class RunService {

    private static final Set<String> TEST_TYPES = Set.of("SMOKE", "LOAD", "STRESS", "SPIKE", "SOAK");
    private static final Set<String> TERMINAL_STATUSES = Set.of("COMPLETED", "FAILED", "CANCELLED");
    private static final int MAX_TARGET_URL_LENGTH = 2048;
    private static final int MAX_CONFIG_BYTES = 256 * 1024;
    private static final long ORCHESTRATOR_TIMEOUT_SECONDS = 3;

    private final TestRunRepository repository;
    private final EngineCatalog engineCatalog;
    private final OrchestratorServiceGrpc.OrchestratorServiceBlockingStub orchestrator;
    private final RunExecutionManager executionManager;
    private final ObjectMapper objectMapper;

    public RunService(
            TestRunRepository repository,
            EngineCatalog engineCatalog,
            OrchestratorServiceGrpc.OrchestratorServiceBlockingStub orchestrator,
            RunExecutionManager executionManager,
            ObjectMapper objectMapper) {
        this.repository = repository;
        this.engineCatalog = engineCatalog;
        this.orchestrator = orchestrator;
        this.executionManager = executionManager;
        this.objectMapper = objectMapper;
    }

    public RunResponse createRun(CreateRunRequest request) {
        if (request == null) {
            throw ApiException.badRequest("request body is required");
        }
        String testType = normalizeTestType(request.testType());
        String requestedEngine = normalizeEngine(request.engine());
        String targetUrl = validateTargetUrl(request.targetUrl());
        String configJson = validateConfig(request.config());

        EngineResponse engine = engineCatalog.listEngines().stream()
                .filter(candidate -> candidate.name().equalsIgnoreCase(requestedEngine))
                .findFirst()
                .orElseThrow(() -> ApiException.badRequest("unknown engine \"" + requestedEngine + "\""));
        boolean supported = engine.supportedTestTypes().stream().anyMatch(testType::equals);
        if (!supported) {
            throw ApiException.badRequest(
                    "engine \"" + engine.name() + "\" does not support test type \"" + testType + "\"");
        }

        TestRunRecord record = repository.insert(
                UUID.randomUUID(), testType, engine.name(), targetUrl, configJson);
        executionManager.start(
                record.id(), record.testType(), record.engine(), record.targetUrl(), record.configJson());
        return toResponse(record);
    }

    public List<RunResponse> listRuns() {
        return repository.findAll().stream().map(this::toResponse).toList();
    }

    public RunResponse getRun(UUID id) {
        return toResponse(requireRecord(id));
    }

    public RunCancelResponse cancelRun(UUID id) {
        TestRunRecord record = requireRecord(id);
        if (isTerminal(record.status())) {
            throw ApiException.conflict("run is not active");
        }

        CancelRunResponse response;
        try {
            response = orchestrator
                    .withDeadlineAfter(ORCHESTRATOR_TIMEOUT_SECONDS, TimeUnit.SECONDS)
                    .cancelRun(CancelRunRequest.newBuilder().setRunId(id.toString()).build());
        } catch (StatusRuntimeException ex) {
            throw ApiException.serviceUnavailable(
                    "orchestrator unavailable: " + GrpcErrors.message(ex), ex);
        }

        executionManager.cancelLocally(id);
        if (!response.getCancelled()) {
            TestRunRecord latest = repository.findById(id).orElse(record);
            if (isTerminal(latest.status())) {
                throw ApiException.conflict("run is not active");
            }
        }

        String message = response.getCancelled() && !response.getMessage().isBlank()
                ? response.getMessage()
                : "cancellation requested";
        return new RunCancelResponse(id.toString(), true, message);
    }

    RunResponse toResponse(TestRunRecord record) {
        return new RunResponse(
                record.id().toString(),
                record.testType(),
                record.engine(),
                record.targetUrl(),
                parseJson(record.configJson()),
                record.status(),
                parseJson(record.summaryJson()),
                record.errorMessage(),
                formatInstant(record.createdAt()),
                formatInstant(record.startedAt()),
                formatInstant(record.finishedAt()));
    }

    private TestRunRecord requireRecord(UUID id) {
        return repository.findById(id).orElseThrow(() -> ApiException.notFound("run not found"));
    }

    private static String normalizeTestType(String raw) {
        if (raw == null || raw.isBlank()) {
            throw ApiException.badRequest("testType is required");
        }
        String normalized = raw.trim().toUpperCase(Locale.ROOT);
        if (!TEST_TYPES.contains(normalized)) {
            throw ApiException.badRequest("testType must be one of SMOKE, LOAD, STRESS, SPIKE, SOAK");
        }
        return normalized;
    }

    private static String normalizeEngine(String raw) {
        if (raw == null || raw.isBlank()) {
            throw ApiException.badRequest("engine is required");
        }
        String normalized = raw.trim().toLowerCase(Locale.ROOT);
        if (normalized.length() > 32) {
            throw ApiException.badRequest("engine must be at most 32 characters");
        }
        return normalized;
    }

    private static String validateTargetUrl(String raw) {
        if (raw == null || raw.isBlank()) {
            throw ApiException.badRequest("targetUrl is required");
        }
        String trimmed = raw.trim();
        if (trimmed.length() > MAX_TARGET_URL_LENGTH) {
            throw ApiException.badRequest("targetUrl must be at most " + MAX_TARGET_URL_LENGTH + " characters");
        }
        for (int i = 0; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            if (c <= 0x20 || c == 0x7f) {
                throw ApiException.badRequest("targetUrl must not contain whitespace or control characters");
            }
        }
        URI uri;
        try {
            uri = URI.create(trimmed);
        } catch (IllegalArgumentException ex) {
            throw ApiException.badRequest("targetUrl is not a valid URL");
        }
        String scheme = uri.getScheme();
        if (!"http".equals(scheme) && !"https".equals(scheme)) {
            throw ApiException.badRequest("targetUrl must use http or https");
        }
        String authority = uri.getRawAuthority();
        if (authority == null || authority.isBlank()) {
            throw ApiException.badRequest("targetUrl must include a host");
        }
        return trimmed;
    }

    private String validateConfig(JsonNode config) {
        if (config == null || config.isNull()) {
            throw ApiException.badRequest("config is required");
        }
        if (!config.isObject()) {
            throw ApiException.badRequest("config must be a JSON object");
        }
        String serialized;
        try {
            serialized = objectMapper.writeValueAsString(config);
        } catch (Exception ex) {
            throw ApiException.badRequest("config is not valid JSON");
        }
        if (serialized.getBytes(StandardCharsets.UTF_8).length > MAX_CONFIG_BYTES) {
            throw ApiException.badRequest("config must be at most " + MAX_CONFIG_BYTES + " bytes");
        }
        return serialized;
    }

    private JsonNode parseJson(String json) {
        if (json == null || json.isBlank()) {
            return null;
        }
        try {
            return objectMapper.readTree(json);
        } catch (Exception ex) {
            return null;
        }
    }

    private static boolean isTerminal(String status) {
        return status != null && TERMINAL_STATUSES.contains(status);
    }

    private static String formatInstant(Instant instant) {
        return instant == null ? null : instant.toString();
    }
}

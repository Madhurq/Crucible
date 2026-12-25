package dev.crucible.api.runs;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import dev.crucible.api.engines.EngineCatalog;
import dev.crucible.api.engines.EngineResponse;
import dev.crucible.api.grpc.CancelRunRequest;
import dev.crucible.api.grpc.CancelRunResponse;
import dev.crucible.api.grpc.OrchestratorServiceGrpc;
import dev.crucible.api.web.ApiException;
import io.grpc.Status;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

class RunServiceTest {

    private static final JsonMapper MAPPER = JsonMapper.builder().build();

    private TestRunRepository repository;
    private EngineCatalog catalog;
    private OrchestratorServiceGrpc.OrchestratorServiceBlockingStub orchestrator;
    private RunExecutionManager executionManager;
    private RunService service;

    @BeforeEach
    void setUp() {
        repository = mock(TestRunRepository.class);
        catalog = mock(EngineCatalog.class);
        orchestrator = mock(OrchestratorServiceGrpc.OrchestratorServiceBlockingStub.class);
        executionManager = mock(RunExecutionManager.class);
        service = new RunService(repository, catalog, orchestrator, executionManager, MAPPER);
    }

    @Test
    void createRunValidatesAndStartsExecution() {
        when(catalog.listEngines()).thenReturn(List.of(
                new EngineResponse("hurl", "ghcr.io/orange-opensource/hurl:latest", List.of("SMOKE")),
                new EngineResponse("k6", "grafana/k6:2.4.0", List.of("LOAD", "STRESS", "SPIKE", "SOAK"))));
        UUID id = UUID.randomUUID();
        Instant created = Instant.parse("2026-01-02T03:04:05Z");
        TestRunRecord inserted = new TestRunRecord(
                id, "SMOKE", "hurl", "http://demo-api:8080",
                "{\"checks\":[{\"path\":\"/health\"}]}", "QUEUED",
                null, null, created, null, null);
        when(repository.insert(any(UUID.class), eq("SMOKE"), eq("hurl"),
                eq("http://demo-api:8080"), eq("{\"checks\":[{\"path\":\"/health\"}]}")))
                .thenReturn(inserted);

        JsonNode config = MAPPER.readTree("{\"checks\":[{\"path\":\"/health\"}]}");
        RunResponse response = service.createRun(
                new CreateRunRequest(" smoke ", " HURL ", " http://demo-api:8080 ", config));

        assertEquals(id.toString(), response.id());
        assertEquals("SMOKE", response.testType());
        assertEquals("hurl", response.engine());
        assertEquals("http://demo-api:8080", response.targetUrl());
        assertEquals("QUEUED", response.status());
        assertEquals("/health", response.config().get("checks").get(0).get("path").asString());
        assertNull(response.summary());
        assertEquals("2026-01-02T03:04:05Z", response.createdAt());
        assertNull(response.startedAt());
        assertNull(response.finishedAt());
        verify(executionManager).start(id, "SMOKE", "hurl", "http://demo-api:8080",
                "{\"checks\":[{\"path\":\"/health\"}]}");
    }

    @Test
    void createRunRejectsInvalidRequests() {
        when(catalog.listEngines()).thenReturn(List.of(
                new EngineResponse("hurl", "image", List.of("SMOKE")),
                new EngineResponse("k6", "image", List.of("LOAD"))));
        JsonNode validConfig = MAPPER.readTree("{\"checks\":[{\"path\":\"/health\"}]}");
        JsonNode hugeConfig = MAPPER.readTree("{\"value\":\"" + "x".repeat(300 * 1024) + "\"}");

        List<CreateRunRequest> invalid = List.of(
                new CreateRunRequest("", "hurl", "http://demo-api:8080", validConfig),
                new CreateRunRequest("BOGUS", "hurl", "http://demo-api:8080", validConfig),
                new CreateRunRequest("SMOKE", " ", "http://demo-api:8080", validConfig),
                new CreateRunRequest("SMOKE", "a".repeat(33), "http://demo-api:8080", validConfig),
                new CreateRunRequest("SMOKE", "hurl", "", validConfig),
                new CreateRunRequest("SMOKE", "hurl", "ftp://demo-api:8080", validConfig),
                new CreateRunRequest("SMOKE", "hurl", "http://", validConfig),
                new CreateRunRequest("SMOKE", "hurl", "http://demo-api:8080/a b", validConfig),
                new CreateRunRequest("SMOKE", "hurl", "http://demo-api:8080/a\nb", validConfig),
                new CreateRunRequest("SMOKE", "hurl", "http://demo-api:8080", null),
                new CreateRunRequest("SMOKE", "hurl", "http://demo-api:8080", MAPPER.readTree("[]")),
                new CreateRunRequest("SMOKE", "hurl", "http://demo-api:8080", MAPPER.readTree("\"x\"")),
                new CreateRunRequest("SMOKE", "hurl", "http://demo-api:8080", hugeConfig),
                new CreateRunRequest("SMOKE", "missing", "http://demo-api:8080", validConfig),
                new CreateRunRequest("LOAD", "hurl", "http://demo-api:8080", validConfig));

        for (CreateRunRequest request : invalid) {
            ApiException error = assertThrows(ApiException.class, () -> service.createRun(request));
            assertEquals(HttpStatus.BAD_REQUEST, error.status(), "request should fail validation: " + request);
        }
        verify(repository, never()).insert(any(), anyString(), anyString(), anyString(), anyString());
        verify(executionManager, never()).start(any(), anyString(), anyString(), anyString(), anyString());
        assertThrows(ApiException.class, () -> service.createRun(null));
    }

    @Test
    void createRunSurfacesCatalogOutage() {
        when(catalog.listEngines()).thenThrow(ApiException.serviceUnavailable("orchestrator unavailable: UNAVAILABLE"));
        JsonNode config = MAPPER.readTree("{\"checks\":[{\"path\":\"/health\"}]}");
        ApiException error = assertThrows(ApiException.class,
                () -> service.createRun(new CreateRunRequest("SMOKE", "hurl", "http://demo-api:8080", config)));
        assertEquals(HttpStatus.SERVICE_UNAVAILABLE, error.status());
        verify(repository, never()).insert(any(), anyString(), anyString(), anyString(), anyString());
    }

    @Test
    void listAndGetRunsReturnParsedJsonAndTimestamps() {
        UUID id = UUID.randomUUID();
        Instant created = Instant.parse("2026-01-02T03:04:05.123Z");
        Instant started = Instant.parse("2026-01-02T03:04:06Z");
        Instant finished = Instant.parse("2026-01-02T03:04:07Z");
        TestRunRecord record = new TestRunRecord(
                id, "LOAD", "k6", "http://demo-api:8080/fast", "{\"vus\":2,\"durationSeconds\":5}",
                "COMPLETED", "{\"passed\":true,\"totalRequests\":10}", null,
                created, started, finished);
        when(repository.findAll()).thenReturn(List.of(record));
        when(repository.findById(id)).thenReturn(Optional.of(record));

        List<RunResponse> runs = service.listRuns();
        assertEquals(1, runs.size());
        RunResponse run = runs.getFirst();
        assertEquals(id.toString(), run.id());
        assertEquals("LOAD", run.testType());
        assertEquals(2, run.config().get("vus").asInt());
        assertTrue(run.summary().get("passed").asBoolean());
        assertEquals(10, run.summary().get("totalRequests").asInt());
        assertEquals("2026-01-02T03:04:05.123Z", run.createdAt());
        assertEquals("2026-01-02T03:04:06Z", run.startedAt());
        assertEquals("2026-01-02T03:04:07Z", run.finishedAt());
        assertEquals(run.id(), service.getRun(id).id());
    }

    @Test
    void getUnknownRunIsNotFound() {
        UUID id = UUID.randomUUID();
        when(repository.findById(id)).thenReturn(Optional.empty());
        ApiException error = assertThrows(ApiException.class, () -> service.getRun(id));
        assertEquals(HttpStatus.NOT_FOUND, error.status());
    }

    @Test
    void cancelActiveRunRequestsOrchestratorAndLocalCancellation() {
        UUID id = UUID.randomUUID();
        TestRunRecord queued = record(id, "QUEUED");
        when(repository.findById(id)).thenReturn(Optional.of(queued));
        when(orchestrator.withDeadlineAfter(anyLong(), eq(TimeUnit.SECONDS))).thenReturn(orchestrator);
        when(orchestrator.cancelRun(any(CancelRunRequest.class))).thenReturn(
                CancelRunResponse.newBuilder().setCancelled(true).setMessage("cancellation requested").build());

        RunCancelResponse response = service.cancelRun(id);

        assertTrue(response.cancelled());
        assertEquals(id.toString(), response.id());
        assertEquals("cancellation requested", response.message());
        verify(executionManager).cancelLocally(id);
        verify(orchestrator).cancelRun(any(CancelRunRequest.class));
    }

    @Test
    void cancelFallsBackToLocalCancellationWhenOrchestratorHasNotRegisteredRunYet() {
        UUID id = UUID.randomUUID();
        TestRunRecord queued = record(id, "QUEUED");
        when(repository.findById(id)).thenReturn(Optional.of(queued));
        when(orchestrator.withDeadlineAfter(anyLong(), eq(TimeUnit.SECONDS))).thenReturn(orchestrator);
        when(orchestrator.cancelRun(any(CancelRunRequest.class))).thenReturn(
                CancelRunResponse.newBuilder().setCancelled(false).setMessage("run is not active").build());

        RunCancelResponse response = service.cancelRun(id);

        assertTrue(response.cancelled());
        assertEquals("cancellation requested", response.message());
        verify(executionManager).cancelLocally(id);
    }

    @Test
    void cancelRejectsTerminalOrMissingRuns() {
        UUID terminalId = UUID.randomUUID();
        when(repository.findById(terminalId)).thenReturn(Optional.of(record(terminalId, "COMPLETED")));
        ApiException terminalError = assertThrows(ApiException.class, () -> service.cancelRun(terminalId));
        assertEquals(HttpStatus.CONFLICT, terminalError.status());
        verifyNoInteractions(orchestrator);

        UUID missingId = UUID.randomUUID();
        when(repository.findById(missingId)).thenReturn(Optional.empty());
        ApiException missingError = assertThrows(ApiException.class, () -> service.cancelRun(missingId));
        assertEquals(HttpStatus.NOT_FOUND, missingError.status());
    }

    @Test
    void cancelReportsOrchestratorOutage() {
        UUID id = UUID.randomUUID();
        when(repository.findById(id)).thenReturn(Optional.of(record(id, "RUNNING")));
        when(orchestrator.withDeadlineAfter(anyLong(), eq(TimeUnit.SECONDS))).thenReturn(orchestrator);
        when(orchestrator.cancelRun(any(CancelRunRequest.class)))
                .thenThrow(Status.UNAVAILABLE.withDescription("down").asRuntimeException());

        ApiException error = assertThrows(ApiException.class, () -> service.cancelRun(id));
        assertEquals(HttpStatus.SERVICE_UNAVAILABLE, error.status());
        assertTrue(error.getMessage().contains("UNAVAILABLE: down"));
        assertFalse(error.getMessage().isBlank());
    }

    private static TestRunRecord record(UUID id, String status) {
        Instant now = Instant.parse("2026-01-02T03:04:05Z");
        return new TestRunRecord(
                id, "SMOKE", "hurl", "http://demo-api:8080",
                "{\"checks\":[{\"path\":\"/health\"}]}", status,
                null, null, now, null, null);
    }
}

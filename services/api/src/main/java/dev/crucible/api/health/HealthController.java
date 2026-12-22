package dev.crucible.api.health;

import dev.crucible.api.grpc.HealthRequest;
import dev.crucible.api.grpc.HealthResponse;
import dev.crucible.api.grpc.OrchestratorServiceGrpc;
import io.grpc.Status;
import io.grpc.StatusRuntimeException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api")
public class HealthController {

    private static final Logger log = LoggerFactory.getLogger(HealthController.class);
    private static final long ORCHESTRATOR_TIMEOUT_SECONDS = 3;

    private final JdbcTemplate jdbcTemplate;
    private final OrchestratorServiceGrpc.OrchestratorServiceBlockingStub orchestrator;

    public HealthController(JdbcTemplate jdbcTemplate,
            OrchestratorServiceGrpc.OrchestratorServiceBlockingStub orchestrator) {
        this.jdbcTemplate = jdbcTemplate;
        this.orchestrator = orchestrator;
    }

    @GetMapping("/health")
    public HealthReport health() {
        DatabaseHealth postgres;
        OrchestratorHealth orchestratorHealth;
        try (ExecutorService executor = Executors.newVirtualThreadPerTaskExecutor()) {
            CompletableFuture<DatabaseHealth> postgresFuture =
                    CompletableFuture.supplyAsync(this::checkPostgres, executor);
            CompletableFuture<OrchestratorHealth> orchestratorFuture =
                    CompletableFuture.supplyAsync(this::checkOrchestrator, executor);
            postgres = postgresFuture.join();
            orchestratorHealth = orchestratorFuture.join();
        }
        boolean healthy = "UP".equals(postgres.status())
                && "UP".equals(orchestratorHealth.status())
                && "UP".equals(orchestratorHealth.dockerStatus());
        return new HealthReport(healthy ? "UP" : "DEGRADED", "UP", postgres, orchestratorHealth);
    }

    private DatabaseHealth checkPostgres() {
        try {
            Integer result = jdbcTemplate.queryForObject("SELECT 1", Integer.class);
            if (Integer.valueOf(1).equals(result)) {
                return new DatabaseHealth("UP", null);
            }
            return new DatabaseHealth("DOWN", "Unexpected SELECT 1 result: " + result);
        } catch (RuntimeException ex) {
            log.debug("PostgreSQL health check failed", ex);
            return new DatabaseHealth("DOWN", message(ex));
        }
    }

    private OrchestratorHealth checkOrchestrator() {
        try {
            HealthResponse response = orchestrator
                    .withDeadlineAfter(ORCHESTRATOR_TIMEOUT_SECONDS, TimeUnit.SECONDS)
                    .checkEngineHealth(HealthRequest.getDefaultInstance());
            return new OrchestratorHealth(
                    "UP",
                    response.getHealthy() ? "UP" : "DOWN",
                    nullIfEmpty(response.getDockerVersion()),
                    response.getRunningContainers(),
                    nullIfEmpty(response.getOrchestratorVersion()),
                    nullIfEmpty(response.getErrorMessage()));
        } catch (RuntimeException ex) {
            log.debug("Orchestrator health check failed", ex);
            return new OrchestratorHealth("DOWN", "UNKNOWN", null, 0, null, message(ex));
        }
    }

    private static String nullIfEmpty(String value) {
        return value == null || value.isBlank() ? null : value;
    }

    private static String message(RuntimeException ex) {
        if (ex instanceof StatusRuntimeException statusEx) {
            Status status = statusEx.getStatus();
            String description = status.getDescription();
            return description == null ? status.getCode().name() : status.getCode().name() + ": " + description;
        }
        return ex.getMessage() == null ? ex.getClass().getSimpleName() : ex.getMessage();
    }

    public record HealthReport(String status, String api, DatabaseHealth postgres, OrchestratorHealth orchestrator) {
    }

    public record DatabaseHealth(String status, String error) {
    }

    public record OrchestratorHealth(
            String status,
            String dockerStatus,
            String dockerVersion,
            int runningContainers,
            String orchestratorVersion,
            String error) {
    }
}

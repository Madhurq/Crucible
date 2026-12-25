package dev.crucible.api.runs;

import dev.crucible.api.grpc.OrchestratorServiceGrpc;
import dev.crucible.api.grpc.RunEvent;
import dev.crucible.api.grpc.TestRunRequest;
import dev.crucible.api.web.GrpcErrors;
import io.grpc.Context;
import io.grpc.stub.StreamObserver;
import jakarta.annotation.PreDestroy;
import java.time.Instant;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * Runs one test run per Java 21 virtual thread. The gRPC server stream is
 * consumed asynchronously and processed in order by the virtual thread, which
 * persists transitions and fans events out to SSE subscribers.
 */
@Component
public class RunExecutionManager {

    private static final Logger log = LoggerFactory.getLogger(RunExecutionManager.class);
    private static final Set<String> TERMINAL_STAGES = Set.of("COMPLETED", "FAILED", "CANCELLED");

    private final OrchestratorServiceGrpc.OrchestratorServiceStub asyncStub;
    private final TestRunRepository repository;
    private final RunEventHub hub;
    private final ObjectMapper objectMapper;
    private final Map<UUID, ActiveRun> activeRuns = new ConcurrentHashMap<>();

    public RunExecutionManager(
            OrchestratorServiceGrpc.OrchestratorServiceStub asyncStub,
            TestRunRepository repository,
            RunEventHub hub,
            ObjectMapper objectMapper) {
        this.asyncStub = asyncStub;
        this.repository = repository;
        this.hub = hub;
        this.objectMapper = objectMapper;
    }

    public void start(UUID runId, String testType, String engine, String targetUrl, String configJson) {
        ActiveRun active = new ActiveRun();
        activeRuns.put(runId, active);
        hub.open(runId);
        try {
            Thread.ofVirtual()
                    .name("crucible-run-" + runId)
                    .start(() -> execute(runId, testType, engine, targetUrl, configJson, active));
        } catch (RuntimeException | Error ex) {
            activeRuns.remove(runId, active);
            finalizeRun(runId, "FAILED", "", "failed to start run worker: " + ex.getMessage());
            throw ex;
        }
    }

    public void cancelLocally(UUID runId) {
        ActiveRun active = activeRuns.get(runId);
        if (active != null) {
            active.requestCancel();
        }
    }

    @PreDestroy
    public void shutdown() {
        for (ActiveRun active : activeRuns.values()) {
            active.requestCancel();
        }
    }

    int activeRunCount() {
        return activeRuns.size();
    }

    private void execute(
            UUID runId,
            String testType,
            String engine,
            String targetUrl,
            String configJson,
            ActiveRun active) {
        Context.CancellableContext callContext = Context.current().withCancellation();
        try {
            if (active.isCancelRequested()) {
                finalizeRun(runId, "CANCELLED", "", "run cancelled");
                return;
            }
            BlockingQueue<StreamSignal> signals = new LinkedBlockingQueue<>();
            TestRunRequest request = TestRunRequest.newBuilder()
                    .setRunId(runId.toString())
                    .setTestType(testType)
                    .setEngine(engine)
                    .setTargetUrl(targetUrl)
                    .setConfigJson(configJson)
                    .build();
            StreamObserver<RunEvent> observer = new StreamObserver<>() {
                @Override
                public void onNext(RunEvent event) {
                    signals.add(new EventSignal(event));
                }

                @Override
                public void onError(Throwable error) {
                    signals.add(new ErrorSignal(error));
                }

                @Override
                public void onCompleted() {
                    signals.add(CompletedSignal.INSTANCE);
                }
            };

            active.attach(callContext);
            if (active.isCancelRequested()) {
                finalizeRun(runId, "CANCELLED", "", "run cancelled");
                return;
            }
            try {
                callContext.run(() -> asyncStub.startTestRun(request, observer));
            } catch (RuntimeException ex) {
                failRun(runId, active, ex);
                return;
            }

            while (true) {
                StreamSignal signal = signals.take();
                if (signal instanceof EventSignal eventSignal) {
                    RunEvent event = eventSignal.event();
                    String stage = event.getStage().trim().toUpperCase(Locale.ROOT);
                    if (TERMINAL_STAGES.contains(stage)) {
                        finalizeRun(runId, stage, event.getSummaryJson(), event.getErrorMessage());
                        return;
                    }
                    repository.markRunning(runId);
                    publish(runId, new RunEventPayload(
                            runId.toString(),
                            stage,
                            event.getLogLine(),
                            null,
                            null,
                            timestampOrNow(event.getTimestamp())));
                } else if (signal instanceof ErrorSignal errorSignal) {
                    failRun(runId, active, errorSignal.error());
                    return;
                } else if (signal instanceof CompletedSignal) {
                    if (active.isCancelRequested()) {
                        finalizeRun(runId, "CANCELLED", "", "run cancelled");
                    } else {
                        finalizeRun(runId, "FAILED", "", "orchestrator stream ended without a terminal event");
                    }
                    return;
                }
            }
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            boolean cancelled = active.isCancelRequested();
            finalizeRun(runId, cancelled ? "CANCELLED" : "FAILED", "", cancelled ? "run cancelled" : "run worker interrupted");
        } catch (RuntimeException ex) {
            log.warn("run {} failed unexpectedly", runId, ex);
            failRun(runId, active, ex);
        } finally {
            callContext.cancel(null);
            activeRuns.remove(runId, active);
        }
    }

    private void failRun(UUID runId, ActiveRun active, Throwable error) {
        if (active.isCancelRequested()) {
            finalizeRun(runId, "CANCELLED", "", "run cancelled");
            return;
        }
        finalizeRun(runId, "FAILED", "", "orchestrator error: " + GrpcErrors.message(error));
    }

    private void finalizeRun(UUID runId, String status, String summaryJson, String errorMessage) {
        String normalizedSummary = summaryJson == null || summaryJson.isBlank() ? null : summaryJson;
        String normalizedError = errorMessage == null || errorMessage.isBlank() ? null : errorMessage;
        JsonNode parsedSummary = parseJson(normalizedSummary);
        String persistedSummary = parsedSummary == null ? null : normalizedSummary;
        try {
            repository.finish(runId, status, persistedSummary, normalizedError);
        } catch (RuntimeException ex) {
            log.error("failed to persist terminal state {} for run {}", status, runId, ex);
        }
        publish(runId, new RunEventPayload(
                runId.toString(),
                status,
                "",
                parsedSummary,
                normalizedError,
                Instant.now().toString()));
    }

    private void publish(UUID runId, RunEventPayload payload) {
        try {
            hub.publish(runId, payload);
        } catch (RuntimeException ex) {
            log.warn("failed to publish event for run {}", runId, ex);
        }
    }

    private JsonNode parseJson(String json) {
        if (json == null || json.isBlank()) {
            return null;
        }
        try {
            return objectMapper.readTree(json);
        } catch (Exception ex) {
            log.warn("ignoring malformed summary JSON: {}", ex.getMessage());
            return null;
        }
    }

    private static String timestampOrNow(String timestamp) {
        return timestamp == null || timestamp.isBlank() ? Instant.now().toString() : timestamp;
    }

    private static final class ActiveRun {
        private final AtomicBoolean cancelRequested = new AtomicBoolean();
        private final AtomicReference<Context.CancellableContext> callContext = new AtomicReference<>();

        void attach(Context.CancellableContext context) {
            callContext.set(context);
            if (cancelRequested.get()) {
                context.cancel(null);
            }
        }

        void requestCancel() {
            cancelRequested.set(true);
            Context.CancellableContext context = callContext.get();
            if (context != null) {
                context.cancel(null);
            }
        }

        boolean isCancelRequested() {
            return cancelRequested.get();
        }
    }

    private sealed interface StreamSignal permits EventSignal, ErrorSignal, CompletedSignal {
    }

    private record EventSignal(RunEvent event) implements StreamSignal {
    }

    private record ErrorSignal(Throwable error) implements StreamSignal {
    }

    private static final class CompletedSignal implements StreamSignal {
        static final CompletedSignal INSTANCE = new CompletedSignal();
    }
}

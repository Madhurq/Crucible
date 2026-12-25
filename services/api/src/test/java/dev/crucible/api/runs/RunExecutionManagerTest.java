package dev.crucible.api.runs;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import dev.crucible.api.grpc.OrchestratorServiceGrpc;
import dev.crucible.api.grpc.RunEvent;
import dev.crucible.api.grpc.TestRunRequest;
import io.grpc.Status;
import io.grpc.stub.StreamObserver;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class RunExecutionManagerTest {

    private static final JsonMapper MAPPER = JsonMapper.builder().build();

    private OrchestratorServiceGrpc.OrchestratorServiceStub asyncStub;
    private TestRunRepository repository;
    private RunEventHub hub;
    private RunExecutionManager manager;

    @BeforeEach
    void setUp() {
        asyncStub = mock(OrchestratorServiceGrpc.OrchestratorServiceStub.class);
        repository = mock(TestRunRepository.class);
        hub = new RunEventHub();
        manager = new RunExecutionManager(asyncStub, repository, hub, MAPPER);
        when(repository.markRunning(any(UUID.class))).thenReturn(true);
        when(repository.finish(any(UUID.class), any(), any(), any())).thenReturn(true);
    }

    @Test
    @SuppressWarnings("unchecked")
    void streamsEventsPersistsTransitionsAndCompletes() throws Exception {
        UUID runId = UUID.randomUUID();
        String summary = "{\"passed\":true,\"totalRequests\":42}";
        AtomicReference<TestRunRequest> capturedRequest = new AtomicReference<>();
        doAnswer(invocation -> {
            capturedRequest.set(invocation.getArgument(0));
            StreamObserver<RunEvent> observer = invocation.getArgument(1);
            observer.onNext(RunEvent.newBuilder()
                    .setRunId(runId.toString()).setStage("PROVISIONING").setLogLine("provisioning hurl")
                    .setTimestamp("2026-01-01T00:00:01Z").build());
            observer.onNext(RunEvent.newBuilder()
                    .setRunId(runId.toString()).setStage("RUNNING").setLogLine("line 1").build());
            observer.onNext(RunEvent.newBuilder()
                    .setRunId(runId.toString()).setStage("RUNNING").setLogLine("line 2").build());
            observer.onNext(RunEvent.newBuilder()
                    .setRunId(runId.toString()).setStage("COMPLETED").setSummaryJson(summary).build());
            observer.onCompleted();
            return null;
        }).when(asyncStub).startTestRun(any(TestRunRequest.class), any(StreamObserver.class));

        RecordingSubscriber subscriber = subscribe(runId);
        manager.start(runId, "SMOKE", "hurl", "http://demo-api:8080", "{\"checks\":[{\"path\":\"/health\"}]}");
        assertTrue(subscriber.awaitTerminal(3));
        awaitNoActiveRuns();

        TestRunRequest request = capturedRequest.get();
        assertEquals(runId.toString(), request.getRunId());
        assertEquals("SMOKE", request.getTestType());
        assertEquals("hurl", request.getEngine());
        assertEquals("http://demo-api:8080", request.getTargetUrl());
        assertEquals("{\"checks\":[{\"path\":\"/health\"}]}", request.getConfigJson());

        assertEquals(List.of("PROVISIONING", "RUNNING", "RUNNING", "COMPLETED"), subscriber.stages());
        assertEquals("line 1", subscriber.events.get(1).logLine());
        assertEquals("2026-01-01T00:00:01Z", subscriber.events.getFirst().timestamp());
        RunEventPayload terminal = subscriber.events.getLast();
        assertEquals("", terminal.logLine());
        assertTrue(terminal.summary().get("passed").asBoolean());
        assertEquals(42, terminal.summary().get("totalRequests").asInt());
        assertNull(terminal.errorMessage());
        assertTrue(subscriber.completed);
        assertEquals(0, subscriber.errors);
        verify(repository, org.mockito.Mockito.times(3)).markRunning(runId);
        verify(repository).finish(eq(runId), eq("COMPLETED"), eq(summary), isNull());
    }

    @Test
    @SuppressWarnings("unchecked")
    void persistsFailedTerminalEventWithSummaryAndError() throws Exception {
        UUID runId = UUID.randomUUID();
        String summary = "{\"passed\":false,\"totalChecks\":1}";
        doAnswer(invocation -> {
            StreamObserver<RunEvent> observer = invocation.getArgument(1);
            observer.onNext(RunEvent.newBuilder().setStage("RUNNING").setLogLine("starting").build());
            observer.onNext(RunEvent.newBuilder()
                    .setStage("FAILED").setSummaryJson(summary).setErrorMessage("hurl exited with code 4").build());
            return null;
        }).when(asyncStub).startTestRun(any(TestRunRequest.class), any(StreamObserver.class));

        RecordingSubscriber subscriber = subscribe(runId);
        manager.start(runId, "SMOKE", "hurl", "http://demo-api:8080", "{}");
        assertTrue(subscriber.awaitTerminal(3));
        awaitNoActiveRuns();

        RunEventPayload terminal = subscriber.events.getLast();
        assertEquals("FAILED", terminal.stage());
        assertEquals("hurl exited with code 4", terminal.errorMessage());
        assertFalse(terminal.summary().get("passed").asBoolean());
        verify(repository).finish(runId, "FAILED", summary, "hurl exited with code 4");
    }

    @Test
    @SuppressWarnings("unchecked")
    void orchestratorErrorBeforeTerminalMarksRunFailed() throws Exception {
        UUID runId = UUID.randomUUID();
        doAnswer(invocation -> {
            StreamObserver<RunEvent> observer = invocation.getArgument(1);
            observer.onError(Status.UNAVAILABLE.withDescription("daemon offline").asRuntimeException());
            return null;
        }).when(asyncStub).startTestRun(any(TestRunRequest.class), any(StreamObserver.class));

        RecordingSubscriber subscriber = subscribe(runId);
        manager.start(runId, "LOAD", "k6", "http://demo-api:8080", "{\"vus\":1,\"durationSeconds\":1}");
        assertTrue(subscriber.awaitTerminal(3));
        awaitNoActiveRuns();

        RunEventPayload terminal = subscriber.events.getLast();
        assertEquals("FAILED", terminal.stage());
        assertEquals("orchestrator error: UNAVAILABLE: daemon offline", terminal.errorMessage());
        assertNull(terminal.summary());
        verify(repository, never()).markRunning(runId);
        verify(repository).finish(runId, "FAILED", null, "orchestrator error: UNAVAILABLE: daemon offline");
    }

    @Test
    @SuppressWarnings("unchecked")
    void completedStreamWithoutTerminalEventMarksRunFailed() throws Exception {
        UUID runId = UUID.randomUUID();
        doAnswer(invocation -> {
            StreamObserver<RunEvent> observer = invocation.getArgument(1);
            observer.onCompleted();
            return null;
        }).when(asyncStub).startTestRun(any(TestRunRequest.class), any(StreamObserver.class));

        RecordingSubscriber subscriber = subscribe(runId);
        manager.start(runId, "LOAD", "k6", "http://demo-api:8080", "{\"vus\":1,\"durationSeconds\":1}");
        assertTrue(subscriber.awaitTerminal(3));
        awaitNoActiveRuns();

        assertEquals("FAILED", subscriber.events.getLast().stage());
        assertEquals("orchestrator stream ended without a terminal event", subscriber.events.getLast().errorMessage());
        verify(repository).finish(runId, "FAILED", null, "orchestrator stream ended without a terminal event");
    }

    @Test
    @SuppressWarnings("unchecked")
    void cancelLocallyCancelsStreamAndReportsCancelled() throws Exception {
        UUID runId = UUID.randomUUID();
        CountDownLatch callStarted = new CountDownLatch(1);
        AtomicReference<StreamObserver<RunEvent>> observerRef = new AtomicReference<>();
        doAnswer(invocation -> {
            observerRef.set(invocation.getArgument(1));
            callStarted.countDown();
            return null;
        }).when(asyncStub).startTestRun(any(TestRunRequest.class), any(StreamObserver.class));

        RecordingSubscriber subscriber = subscribe(runId);
        manager.start(runId, "SMOKE", "hurl", "http://demo-api:8080", "{}");
        assertTrue(callStarted.await(3, TimeUnit.SECONDS), "stream call did not start");
        assertEquals(1, manager.activeRunCount());

        manager.cancelLocally(runId);
        observerRef.get().onError(Status.CANCELLED.withDescription("context cancelled").asRuntimeException());
        assertTrue(subscriber.awaitTerminal(3));
        awaitNoActiveRuns();

        RunEventPayload terminal = subscriber.events.getLast();
        assertEquals("CANCELLED", terminal.stage());
        assertEquals("run cancelled", terminal.errorMessage());
        assertTrue(subscriber.completed);
        verify(repository).finish(runId, "CANCELLED", null, "run cancelled");
        assertFalse(manager.activeRunCount() > 0);
    }

    @Test
    @SuppressWarnings("unchecked")
    void malformedSummaryIsDroppedButTerminalStageIsPreserved() throws Exception {
        UUID runId = UUID.randomUUID();
        doAnswer(invocation -> {
            StreamObserver<RunEvent> observer = invocation.getArgument(1);
            observer.onNext(RunEvent.newBuilder().setStage("COMPLETED").setSummaryJson("{not-json").build());
            return null;
        }).when(asyncStub).startTestRun(any(TestRunRequest.class), any(StreamObserver.class));

        RecordingSubscriber subscriber = subscribe(runId);
        manager.start(runId, "SMOKE", "hurl", "http://demo-api:8080", "{}");
        assertTrue(subscriber.awaitTerminal(3));
        awaitNoActiveRuns();

        RunEventPayload terminal = subscriber.events.getLast();
        assertEquals("COMPLETED", terminal.stage());
        assertNull(terminal.summary());
        verify(repository).finish(runId, "COMPLETED", null, null);
    }

    private RecordingSubscriber subscribe(UUID runId) {
        hub.open(runId);
        RecordingSubscriber subscriber = new RecordingSubscriber();
        assertTrue(hub.subscribe(runId, subscriber));
        return subscriber;
    }

    private void awaitNoActiveRuns() throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
        while (manager.activeRunCount() > 0) {
            if (System.nanoTime() > deadline) {
                throw new AssertionError("run did not unregister");
            }
            Thread.sleep(5);
        }
    }

    private static final class RecordingSubscriber implements RunEventHub.RunSubscriber {
        final List<RunEventPayload> events = new ArrayList<>();
        final CountDownLatch terminal = new CountDownLatch(1);
        boolean completed;
        int errors;

        @Override
        public synchronized void send(RunEventPayload payload) {
            events.add(payload);
        }

        @Override
        public void complete() {
            completed = true;
            terminal.countDown();
        }

        @Override
        public void completeWithError(Throwable error) {
            errors++;
            terminal.countDown();
        }

        boolean awaitTerminal(long seconds) throws InterruptedException {
            return terminal.await(seconds, TimeUnit.SECONDS);
        }

        synchronized List<String> stages() {
            return events.stream().map(RunEventPayload::stage).toList();
        }
    }
}

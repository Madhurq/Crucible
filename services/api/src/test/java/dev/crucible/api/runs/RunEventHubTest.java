package dev.crucible.api.runs;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class RunEventHubTest {

    private static final JsonMapper MAPPER = JsonMapper.builder().build();

    @Test
    void replaysBufferedEventsThenStreamsLiveEvents() {
        RunEventHub hub = new RunEventHub();
        UUID runId = UUID.randomUUID();
        hub.open(runId);
        hub.publish(runId, payload("PROVISIONING", "starting"));
        hub.publish(runId, payload("RUNNING", "line 1"));

        RecordingSubscriber subscriber = new RecordingSubscriber();
        assertTrue(hub.subscribe(runId, subscriber));
        assertEquals(List.of("PROVISIONING", "RUNNING"), stages(subscriber.events));

        hub.publish(runId, payload("RUNNING", "line 2"));
        hub.publish(runId, terminal("COMPLETED"));

        assertEquals(List.of("PROVISIONING", "RUNNING", "RUNNING", "COMPLETED"), stages(subscriber.events));
        assertEquals(List.of("starting", "line 1", "line 2", ""), subscriber.events.stream().map(RunEventPayload::logLine).toList());
        assertTrue(subscriber.completed);
        assertEquals(0, subscriber.errors);
        assertFalse(hub.subscribe(runId, new RecordingSubscriber()), "terminal runs must not accept subscribers");
    }

    @Test
    void unsubscribedSubscribersDoNotReceiveLiveEvents() {
        RunEventHub hub = new RunEventHub();
        UUID runId = UUID.randomUUID();
        hub.open(runId);
        RecordingSubscriber subscriber = new RecordingSubscriber();
        assertTrue(hub.subscribe(runId, subscriber));
        hub.unsubscribe(runId, subscriber);

        hub.publish(runId, payload("RUNNING", "line 1"));
        hub.publish(runId, terminal("COMPLETED"));

        assertTrue(subscriber.events.isEmpty());
        assertFalse(subscriber.completed);
    }

    @Test
    void failedSubscriberIsRemovedWithoutAffectingOthers() {
        RunEventHub hub = new RunEventHub();
        UUID runId = UUID.randomUUID();
        hub.open(runId);
        RecordingSubscriber healthy = new RecordingSubscriber();
        RecordingSubscriber broken = new RecordingSubscriber() {
            @Override
            public void send(RunEventPayload payload) {
                throw new IllegalStateException("client disconnected");
            }
        };
        assertTrue(hub.subscribe(runId, healthy));
        assertTrue(hub.subscribe(runId, broken));

        hub.publish(runId, payload("RUNNING", "line 1"));
        hub.publish(runId, terminal("FAILED"));

        assertEquals(List.of("RUNNING", "FAILED"), stages(healthy.events));
        assertTrue(healthy.completed);
        assertEquals(1, broken.errors);
        assertFalse(broken.completed);
    }

    @Test
    void subscribeToUnknownRunReturnsFalse() {
        RunEventHub hub = new RunEventHub();
        assertFalse(hub.subscribe(UUID.randomUUID(), new RecordingSubscriber()));
    }

    @Test
    void publishWithoutOpenStillCompletesAndClosesRun() {
        RunEventHub hub = new RunEventHub();
        UUID runId = UUID.randomUUID();
        hub.publish(runId, payload("RUNNING", "orphan line"));
        assertTrue(hub.subscribe(runId, new RecordingSubscriber()));

        hub.publish(runId, terminal("FAILED"));
        assertFalse(hub.subscribe(runId, new RecordingSubscriber()));
    }

    @Test
    void bufferIsCappedByDroppingOldestEvents() {
        RunEventHub hub = new RunEventHub();
        UUID runId = UUID.randomUUID();
        hub.open(runId);
        for (int i = 0; i < 2100; i++) {
            hub.publish(runId, payload("RUNNING", "log-" + i));
        }

        RecordingSubscriber subscriber = new RecordingSubscriber();
        assertTrue(hub.subscribe(runId, subscriber));
        assertEquals(2000, subscriber.events.size());
        assertEquals("log-100", subscriber.events.getFirst().logLine());
        assertEquals("log-2099", subscriber.events.getLast().logLine());
    }

    @Test
    void newerSubscriberGetsReplayOfEventsPublishedBeforeItJoined() {
        RunEventHub hub = new RunEventHub();
        UUID runId = UUID.randomUUID();
        hub.open(runId);
        RecordingSubscriber first = new RecordingSubscriber();
        assertTrue(hub.subscribe(runId, first));
        hub.publish(runId, payload("RUNNING", "early"));

        RecordingSubscriber late = new RecordingSubscriber();
        assertTrue(hub.subscribe(runId, late));
        hub.publish(runId, payload("RUNNING", "late"));

        assertEquals(List.of("early", "late"), first.events.stream().map(RunEventPayload::logLine).toList());
        assertEquals(List.of("early", "late"), late.events.stream().map(RunEventPayload::logLine).toList());
    }

    private static RunEventPayload payload(String stage, String logLine) {
        return new RunEventPayload(UUID.randomUUID().toString(), stage, logLine, null, null, "2026-01-01T00:00:00Z");
    }

    private static RunEventPayload terminal(String stage) {
        return new RunEventPayload(
                UUID.randomUUID().toString(),
                stage,
                "",
                MAPPER.readTree("{\"passed\":true}"),
                null,
                "2026-01-01T00:00:01Z");
    }

    private static List<String> stages(List<RunEventPayload> payloads) {
        return payloads.stream().map(RunEventPayload::stage).toList();
    }

    private static class RecordingSubscriber implements RunEventHub.RunSubscriber {
        final List<RunEventPayload> events = new ArrayList<>();
        boolean completed;
        int errors;

        @Override
        public void send(RunEventPayload payload) {
            events.add(payload);
        }

        @Override
        public void complete() {
            completed = true;
        }

        @Override
        public void completeWithError(Throwable error) {
            errors++;
        }
    }
}

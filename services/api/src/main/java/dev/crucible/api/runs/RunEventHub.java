package dev.crucible.api.runs;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.stereotype.Component;

/**
 * In-memory fan-out for active run events. Active runs buffer their events so a
 * late SSE subscriber can replay the current stage and logs before receiving
 * live updates. Terminal events complete all subscribers and release the buffer.
 */
@Component
public class RunEventHub {

    private static final int MAX_BUFFERED_EVENTS = 2000;
    private static final Set<String> TERMINAL_STAGES = Set.of("COMPLETED", "FAILED", "CANCELLED");

    private final ConcurrentHashMap<UUID, ActiveStream> active = new ConcurrentHashMap<>();

    public void open(UUID runId) {
        active.computeIfAbsent(runId, id -> new ActiveStream());
    }

    public boolean subscribe(UUID runId, RunSubscriber subscriber) {
        ActiveStream stream = active.get(runId);
        return stream != null && stream.subscribe(subscriber);
    }

    public void unsubscribe(UUID runId, RunSubscriber subscriber) {
        ActiveStream stream = active.get(runId);
        if (stream != null) {
            stream.unsubscribe(subscriber);
        }
    }

    public void publish(UUID runId, RunEventPayload payload) {
        ActiveStream stream = active.computeIfAbsent(runId, id -> new ActiveStream());
        if (stream.publish(payload)) {
            active.remove(runId, stream);
        }
    }

    public interface RunSubscriber {
        void send(RunEventPayload payload);

        void complete();

        void completeWithError(Throwable error);
    }

    private static final class ActiveStream {
        private final Object lock = new Object();
        private final List<RunEventPayload> buffer = new ArrayList<>();
        private final Set<RunSubscriber> subscribers = new LinkedHashSet<>();
        private boolean closed;

        boolean subscribe(RunSubscriber subscriber) {
            synchronized (lock) {
                if (closed) {
                    return false;
                }
                for (RunEventPayload payload : buffer) {
                    try {
                        subscriber.send(payload);
                    } catch (RuntimeException ex) {
                        completeWithErrorQuietly(subscriber, ex);
                        return true;
                    }
                }
                subscribers.add(subscriber);
                return true;
            }
        }

        void unsubscribe(RunSubscriber subscriber) {
            synchronized (lock) {
                subscribers.remove(subscriber);
            }
        }

        boolean publish(RunEventPayload payload) {
            boolean terminal = payload.stage() != null && TERMINAL_STAGES.contains(payload.stage());
            List<RunSubscriber> toComplete = null;
            synchronized (lock) {
                if (closed) {
                    return false;
                }
                bufferEvent(payload);
                var iterator = subscribers.iterator();
                while (iterator.hasNext()) {
                    RunSubscriber subscriber = iterator.next();
                    try {
                        subscriber.send(payload);
                    } catch (RuntimeException ex) {
                        iterator.remove();
                        completeWithErrorQuietly(subscriber, ex);
                    }
                }
                if (terminal) {
                    closed = true;
                    toComplete = new ArrayList<>(subscribers);
                    subscribers.clear();
                }
            }
            if (toComplete != null) {
                for (RunSubscriber subscriber : toComplete) {
                    completeQuietly(subscriber);
                }
            }
            return terminal;
        }

        private void bufferEvent(RunEventPayload payload) {
            if (buffer.size() >= MAX_BUFFERED_EVENTS) {
                for (int i = 0; i < buffer.size(); i++) {
                    RunEventPayload candidate = buffer.get(i);
                    boolean stageOnly = candidate.logLine() == null || candidate.logLine().isEmpty();
                    if (!stageOnly) {
                        buffer.remove(i);
                        break;
                    }
                }
                if (buffer.size() >= MAX_BUFFERED_EVENTS) {
                    buffer.removeFirst();
                }
            }
            buffer.add(payload);
        }

        private static void completeQuietly(RunSubscriber subscriber) {
            try {
                subscriber.complete();
            } catch (RuntimeException ignored) {
                // Subscriber connection is already gone.
            }
        }

        private static void completeWithErrorQuietly(RunSubscriber subscriber, Throwable error) {
            try {
                subscriber.completeWithError(error);
            } catch (RuntimeException ignored) {
                // Subscriber connection is already gone.
            }
        }
    }
}

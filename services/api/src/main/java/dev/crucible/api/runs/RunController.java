package dev.crucible.api.runs;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.URI;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;
import org.springframework.web.servlet.support.ServletUriComponentsBuilder;

@RestController
@RequestMapping("/api/runs")
public class RunController {

    private final RunService runService;
    private final RunEventHub hub;

    public RunController(RunService runService, RunEventHub hub) {
        this.runService = runService;
        this.hub = hub;
    }

    @GetMapping
    public List<RunResponse> listRuns() {
        return runService.listRuns();
    }

    @GetMapping("/{id}")
    public RunResponse getRun(@PathVariable UUID id) {
        return runService.getRun(id);
    }

    @PostMapping
    public ResponseEntity<RunResponse> createRun(@RequestBody CreateRunRequest request) {
        RunResponse created = runService.createRun(request);
        URI location = ServletUriComponentsBuilder.fromCurrentRequest()
                .path("/{id}")
                .buildAndExpand(created.id())
                .toUri();
        return ResponseEntity.accepted().location(location).body(created);
    }

    @PostMapping("/{id}/cancel")
    public RunCancelResponse cancelRun(@PathVariable UUID id) {
        return runService.cancelRun(id);
    }

    @GetMapping(value = "/{id}/stream", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter streamRun(@PathVariable UUID id) {
        RunResponse snapshot = runService.getRun(id);
        SseEmitter emitter = new SseEmitter(Long.MAX_VALUE);
        HubSubscriber subscriber = new HubSubscriber(id, emitter, hub);
        emitter.onCompletion(subscriber::close);
        emitter.onTimeout(subscriber::close);
        emitter.onError(error -> subscriber.close());

        if (hub.subscribe(id, subscriber)) {
            return emitter;
        }

        try {
            emitter.send(SseEmitter.event()
                    .name("run")
                    .data(snapshotPayload(snapshot), MediaType.APPLICATION_JSON));
            emitter.complete();
        } catch (IOException | RuntimeException ex) {
            emitter.completeWithError(ex);
        }
        return emitter;
    }

    private static RunEventPayload snapshotPayload(RunResponse run) {
        String timestamp = run.finishedAt() != null
                ? run.finishedAt()
                : run.startedAt() != null ? run.startedAt() : run.createdAt();
        return new RunEventPayload(
                run.id(),
                run.status(),
                "",
                run.summary(),
                run.errorMessage(),
                timestamp);
    }

    private static final class HubSubscriber implements RunEventHub.RunSubscriber {
        private final UUID runId;
        private final SseEmitter emitter;
        private final RunEventHub hub;
        private final AtomicBoolean closed = new AtomicBoolean();

        private HubSubscriber(UUID runId, SseEmitter emitter, RunEventHub hub) {
            this.runId = runId;
            this.emitter = emitter;
            this.hub = hub;
        }

        @Override
        public void send(RunEventPayload payload) {
            try {
                emitter.send(SseEmitter.event()
                        .name("run")
                        .data(payload, MediaType.APPLICATION_JSON));
            } catch (IOException ex) {
                throw new UncheckedIOException(ex);
            }
        }

        @Override
        public void complete() {
            emitter.complete();
        }

        @Override
        public void completeWithError(Throwable error) {
            emitter.completeWithError(error);
        }

        void close() {
            if (closed.compareAndSet(false, true)) {
                hub.unsubscribe(runId, this);
            }
        }
    }
}

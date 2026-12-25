package dev.crucible.api.runs;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.asyncDispatch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.request;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import dev.crucible.api.web.ApiException;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;
import org.hamcrest.Matchers;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.http.MediaType;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import tools.jackson.databind.json.JsonMapper;

@WebMvcTest(RunController.class)
class RunControllerTest {

    private static final JsonMapper MAPPER = JsonMapper.builder().build();

    @Autowired
    private MockMvc mvc;

    @MockitoBean
    private RunService runService;

    @MockitoBean
    private RunEventHub hub;

    @Test
    void createRunReturnsAcceptedWithLocation() throws Exception {
        UUID id = UUID.randomUUID();
        RunResponse response = new RunResponse(
                id.toString(), "SMOKE", "hurl", "http://demo-api:8080",
                MAPPER.readTree("{\"checks\":[{\"path\":\"/health\"}]}"),
                "QUEUED", null, null,
                "2026-01-02T03:04:05Z", null, null);
        when(runService.createRun(any(CreateRunRequest.class))).thenReturn(response);

        mvc.perform(post("/api/runs")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"testType":"SMOKE","engine":"hurl","targetUrl":"http://demo-api:8080",
                                 "config":{"checks":[{"path":"/health"}]}}
                                """))
                .andExpect(status().isAccepted())
                .andExpect(header().string("Location", Matchers.endsWith("/api/runs/" + id)))
                .andExpect(jsonPath("$.id").value(id.toString()))
                .andExpect(jsonPath("$.status").value("QUEUED"))
                .andExpect(jsonPath("$.config.checks[0].path").value("/health"));

        ArgumentCaptor<CreateRunRequest> captor = ArgumentCaptor.forClass(CreateRunRequest.class);
        verify(runService).createRun(captor.capture());
        CreateRunRequest request = captor.getValue();
        assertEquals("SMOKE", request.testType());
        assertEquals("hurl", request.engine());
        assertEquals("http://demo-api:8080", request.targetUrl());
        assertEquals("/health", request.config().get("checks").get(0).get("path").asString());
    }

    @Test
    void createRunRejectsMalformedJson() throws Exception {
        mvc.perform(post("/api/runs").contentType(MediaType.APPLICATION_JSON).content("{not-json"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error").value("invalid request body"));
    }

    @Test
    void createRunReturnsValidationErrorFromService() throws Exception {
        when(runService.createRun(any(CreateRunRequest.class)))
                .thenThrow(ApiException.badRequest("testType is required"));

        mvc.perform(post("/api/runs").contentType(MediaType.APPLICATION_JSON).content("{}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error").value("testType is required"));
    }

    @Test
    void listsAndGetsRuns() throws Exception {
        UUID id = UUID.randomUUID();
        RunResponse response = completedRun(id);
        when(runService.listRuns()).thenReturn(List.of(response));
        when(runService.getRun(id)).thenReturn(response);

        mvc.perform(get("/api/runs"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$[0].id").value(id.toString()))
                .andExpect(jsonPath("$[0].status").value("COMPLETED"))
                .andExpect(jsonPath("$[0].summary.passed").value(true));

        mvc.perform(get("/api/runs/{id}", id))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.engine").value("hurl"))
                .andExpect(jsonPath("$.summary.totalChecks").value(2));
    }

    @Test
    void returnsNotFoundForUnknownRun() throws Exception {
        UUID id = UUID.randomUUID();
        when(runService.getRun(id)).thenThrow(ApiException.notFound("run not found"));

        mvc.perform(get("/api/runs/{id}", id))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error").value("run not found"));
    }

    @Test
    void rejectsMalformedRunId() throws Exception {
        mvc.perform(get("/api/runs/not-a-uuid"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error").value("invalid id"));
    }

    @Test
    void cancelsRun() throws Exception {
        UUID id = UUID.randomUUID();
        when(runService.cancelRun(id)).thenReturn(new RunCancelResponse(id.toString(), true, "cancellation requested"));

        mvc.perform(post("/api/runs/{id}/cancel", id))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.id").value(id.toString()))
                .andExpect(jsonPath("$.cancelled").value(true))
                .andExpect(jsonPath("$.message").value("cancellation requested"));
    }

    @Test
    void cancelConflictReturnsErrorBody() throws Exception {
        UUID id = UUID.randomUUID();
        when(runService.cancelRun(id)).thenThrow(ApiException.conflict("run is not active"));

        mvc.perform(post("/api/runs/{id}/cancel", id))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error").value("run is not active"));
    }

    @Test
    void streamFallsBackToSnapshotWhenRunIsNoLongerActive() throws Exception {
        UUID id = UUID.randomUUID();
        RunResponse snapshot = completedRun(id);
        when(runService.getRun(id)).thenReturn(snapshot);
        when(hub.subscribe(eq(id), any(RunEventHub.RunSubscriber.class))).thenReturn(false);

        MvcResult result = mvc.perform(get("/api/runs/{id}/stream", id))
                .andExpect(request().asyncStarted())
                .andReturn();

        mvc.perform(asyncDispatch(result))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith(MediaType.TEXT_EVENT_STREAM))
                .andExpect(content().string(Matchers.containsString("event:run")))
                .andExpect(content().string(Matchers.containsString("\"stage\":\"COMPLETED\"")))
                .andExpect(content().string(Matchers.containsString("\"passed\":true")));
    }

    @Test
    void streamForwardsLiveEventsFromHub() throws Exception {
        UUID id = UUID.randomUUID();
        RunResponse running = new RunResponse(
                id.toString(), "SMOKE", "hurl", "http://demo-api:8080",
                MAPPER.readTree("{}"), "RUNNING", null, null,
                "2026-01-02T03:04:05Z", "2026-01-02T03:04:06Z", null);
        when(runService.getRun(id)).thenReturn(running);
        AtomicReference<RunEventHub.RunSubscriber> subscriberRef = new AtomicReference<>();
        when(hub.subscribe(eq(id), any(RunEventHub.RunSubscriber.class))).thenAnswer(invocation -> {
            subscriberRef.set(invocation.getArgument(1));
            return true;
        });

        MvcResult result = mvc.perform(get("/api/runs/{id}/stream", id))
                .andExpect(request().asyncStarted())
                .andReturn();
        RunEventHub.RunSubscriber subscriber = subscriberRef.get();
        assertNotNull(subscriber, "controller did not subscribe to the hub");

        subscriber.send(new RunEventPayload(
                id.toString(), "RUNNING", "GET http://demo-api:8080/health", null, null, "2026-01-02T03:04:06Z"));
        subscriber.send(new RunEventPayload(
                id.toString(), "COMPLETED", "", MAPPER.readTree("{\"passed\":true}"), null, "2026-01-02T03:04:07Z"));
        subscriber.complete();

        mvc.perform(asyncDispatch(result))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith(MediaType.TEXT_EVENT_STREAM))
                .andExpect(content().string(Matchers.containsString("GET http://demo-api:8080/health")))
                .andExpect(content().string(Matchers.containsString("\"summary\":{\"passed\":true}")))
                .andExpect(content().string(Matchers.containsString("\"stage\":\"COMPLETED\"")));
        verify(hub).unsubscribe(eq(id), any(RunEventHub.RunSubscriber.class));
    }

    @Test
    void streamReturnsNotFoundForUnknownRun() throws Exception {
        UUID id = UUID.randomUUID();
        when(runService.getRun(id)).thenThrow(ApiException.notFound("run not found"));

        mvc.perform(get("/api/runs/{id}/stream", id).accept(MediaType.TEXT_EVENT_STREAM))
                .andExpect(status().isNotFound())
                .andExpect(content().contentTypeCompatibleWith(MediaType.APPLICATION_JSON))
                .andExpect(jsonPath("$.error").value("run not found"));
    }

    private static RunResponse completedRun(UUID id) {
        return new RunResponse(
                id.toString(), "SMOKE", "hurl", "http://demo-api:8080",
                MAPPER.readTree("{\"checks\":[{\"path\":\"/health\"}]}"),
                "COMPLETED",
                MAPPER.readTree("{\"passed\":true,\"totalChecks\":2}"),
                null,
                "2026-01-02T03:04:05Z",
                "2026-01-02T03:04:06Z",
                "2026-01-02T03:04:07Z");
    }
}

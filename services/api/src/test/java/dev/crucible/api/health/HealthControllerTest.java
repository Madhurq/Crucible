package dev.crucible.api.health;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import dev.crucible.api.grpc.HealthRequest;
import dev.crucible.api.grpc.HealthResponse;
import dev.crucible.api.grpc.OrchestratorServiceGrpc.OrchestratorServiceBlockingStub;
import io.grpc.Status;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;

@WebMvcTest(HealthController.class)
class HealthControllerTest {
    @Autowired MockMvc mvc;
    @MockitoBean JdbcTemplate jdbc;
    @MockitoBean OrchestratorServiceBlockingStub orchestrator;

    private void healthyOrchestrator() {
        when(orchestrator.withDeadlineAfter(anyLong(), eq(TimeUnit.SECONDS))).thenReturn(orchestrator);
        when(orchestrator.checkEngineHealth(any(HealthRequest.class))).thenReturn(HealthResponse.newBuilder()
                .setHealthy(true).setDockerVersion("26.1").setRunningContainers(3)
                .setOrchestratorVersion("test").build());
    }

    @Test
    void allUp() throws Exception {
        when(jdbc.queryForObject("SELECT 1", Integer.class)).thenReturn(1);
        healthyOrchestrator();
        mvc.perform(get("/api/health")).andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("UP"))
                .andExpect(jsonPath("$.postgres.status").value("UP"))
                .andExpect(jsonPath("$.orchestrator.status").value("UP"))
                .andExpect(jsonPath("$.orchestrator.dockerStatus").value("UP"))
                .andExpect(jsonPath("$.orchestrator.dockerVersion").value("26.1"))
                .andExpect(jsonPath("$.orchestrator.runningContainers").value(3));
    }

    @Test
    void postgresDown() throws Exception {
        when(jdbc.queryForObject("SELECT 1", Integer.class)).thenThrow(new IllegalStateException("database down"));
        healthyOrchestrator();
        mvc.perform(get("/api/health")).andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("DEGRADED"))
                .andExpect(jsonPath("$.postgres.status").value("DOWN"))
                .andExpect(jsonPath("$.postgres.error").value("database down"))
                .andExpect(jsonPath("$.orchestrator.status").value("UP"));
    }

    @Test
    void grpcFailures() throws Exception {
        when(jdbc.queryForObject("SELECT 1", Integer.class)).thenReturn(1);
        when(orchestrator.withDeadlineAfter(anyLong(), eq(TimeUnit.SECONDS))).thenReturn(orchestrator);
        for (Status failure : new Status[] {Status.UNAVAILABLE, Status.DEADLINE_EXCEEDED}) {
            doThrow(failure.asRuntimeException()).when(orchestrator).checkEngineHealth(any(HealthRequest.class));
            mvc.perform(get("/api/health")).andExpect(status().isOk())
                    .andExpect(jsonPath("$.status").value("DEGRADED"))
                    .andExpect(jsonPath("$.postgres.status").value("UP"))
                    .andExpect(jsonPath("$.orchestrator.status").value("DOWN"))
                    .andExpect(jsonPath("$.orchestrator.dockerStatus").value("UNKNOWN"))
                    .andExpect(jsonPath("$.orchestrator.error").value(failure.getCode().name()));
        }
    }

    @Test
    void failingProbesRunConcurrently() throws Exception {
        CountDownLatch started = new CountDownLatch(2);
        when(jdbc.queryForObject("SELECT 1", Integer.class)).thenAnswer(invocation -> {
            started.countDown();
            if (!started.await(2, TimeUnit.SECONDS)) throw new AssertionError("probes ran sequentially");
            throw new IllegalStateException("database down");
        });
        when(orchestrator.withDeadlineAfter(anyLong(), eq(TimeUnit.SECONDS))).thenReturn(orchestrator);
        when(orchestrator.checkEngineHealth(any(HealthRequest.class))).thenAnswer(invocation -> {
            started.countDown();
            if (!started.await(2, TimeUnit.SECONDS)) throw new AssertionError("probes ran sequentially");
            throw Status.UNAVAILABLE.asRuntimeException();
        });
        mvc.perform(get("/api/health")).andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("DEGRADED"))
                .andExpect(jsonPath("$.postgres.status").value("DOWN"))
                .andExpect(jsonPath("$.orchestrator.status").value("DOWN"));
    }
}

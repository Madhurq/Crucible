package dev.crucible.api.engines;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import dev.crucible.api.grpc.EngineInfo;
import dev.crucible.api.grpc.ListEnginesRequest;
import dev.crucible.api.grpc.ListEnginesResponse;
import dev.crucible.api.grpc.OrchestratorServiceGrpc;
import dev.crucible.api.web.ApiException;
import io.grpc.Status;
import java.util.List;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;

class EngineCatalogTest {

    @Test
    void listsEnginesWithDeadline() {
        OrchestratorServiceGrpc.OrchestratorServiceBlockingStub stub =
                mock(OrchestratorServiceGrpc.OrchestratorServiceBlockingStub.class);
        when(stub.withDeadlineAfter(anyLong(), eq(TimeUnit.SECONDS))).thenReturn(stub);
        when(stub.listEngines(any(ListEnginesRequest.class))).thenReturn(ListEnginesResponse.newBuilder()
                .addEngines(EngineInfo.newBuilder()
                        .setName("hurl")
                        .setDefaultImage("ghcr.io/orange-opensource/hurl:latest")
                        .addSupportedTestTypes("SMOKE"))
                .addEngines(EngineInfo.newBuilder()
                        .setName("k6")
                        .setDefaultImage("grafana/k6:2.4.0")
                        .addAllSupportedTestTypes(List.of("LOAD", "STRESS", "SPIKE", "SOAK")))
                .build());

        List<EngineResponse> engines = new EngineCatalog(stub).listEngines();

        assertEquals(2, engines.size());
        assertEquals(new EngineResponse("hurl", "ghcr.io/orange-opensource/hurl:latest", List.of("SMOKE")),
                engines.getFirst());
        assertEquals(new EngineResponse("k6", "grafana/k6:2.4.0", List.of("LOAD", "STRESS", "SPIKE", "SOAK")),
                engines.get(1));
        verify(stub).withDeadlineAfter(3, TimeUnit.SECONDS);
    }

    @Test
    void mapsRpcFailureToServiceUnavailable() {
        OrchestratorServiceGrpc.OrchestratorServiceBlockingStub stub =
                mock(OrchestratorServiceGrpc.OrchestratorServiceBlockingStub.class);
        when(stub.withDeadlineAfter(anyLong(), eq(TimeUnit.SECONDS))).thenReturn(stub);
        when(stub.listEngines(any(ListEnginesRequest.class)))
                .thenThrow(Status.UNAVAILABLE.withDescription("no channel").asRuntimeException());

        ApiException error = assertThrows(ApiException.class, () -> new EngineCatalog(stub).listEngines());

        assertEquals(HttpStatus.SERVICE_UNAVAILABLE, error.status());
        assertTrue(error.getMessage().contains("orchestrator unavailable"));
        assertTrue(error.getMessage().contains("UNAVAILABLE: no channel"));
    }
}

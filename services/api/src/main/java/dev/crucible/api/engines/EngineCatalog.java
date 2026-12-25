package dev.crucible.api.engines;

import dev.crucible.api.grpc.ListEnginesRequest;
import dev.crucible.api.grpc.ListEnginesResponse;
import dev.crucible.api.grpc.OrchestratorServiceGrpc;
import dev.crucible.api.web.ApiException;
import dev.crucible.api.web.GrpcErrors;
import io.grpc.StatusRuntimeException;
import java.util.List;
import java.util.concurrent.TimeUnit;
import org.springframework.stereotype.Component;

@Component
public class EngineCatalog {

    private static final long TIMEOUT_SECONDS = 3;

    private final OrchestratorServiceGrpc.OrchestratorServiceBlockingStub orchestrator;

    public EngineCatalog(OrchestratorServiceGrpc.OrchestratorServiceBlockingStub orchestrator) {
        this.orchestrator = orchestrator;
    }

    public List<EngineResponse> listEngines() {
        try {
            ListEnginesResponse response = orchestrator
                    .withDeadlineAfter(TIMEOUT_SECONDS, TimeUnit.SECONDS)
                    .listEngines(ListEnginesRequest.getDefaultInstance());
            return response.getEnginesList().stream()
                    .map(engine -> new EngineResponse(
                            engine.getName(),
                            engine.getDefaultImage(),
                            List.copyOf(engine.getSupportedTestTypesList())))
                    .toList();
        } catch (StatusRuntimeException ex) {
            throw ApiException.serviceUnavailable("orchestrator unavailable: " + GrpcErrors.message(ex), ex);
        }
    }
}

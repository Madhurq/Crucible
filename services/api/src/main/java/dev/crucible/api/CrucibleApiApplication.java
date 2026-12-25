package dev.crucible.api;

import dev.crucible.api.grpc.OrchestratorServiceGrpc;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.grpc.client.ImportGrpcClients;

@SpringBootApplication
@ImportGrpcClients(
        target = "orchestrator",
        types = {
            OrchestratorServiceGrpc.OrchestratorServiceBlockingStub.class,
            OrchestratorServiceGrpc.OrchestratorServiceStub.class
        })
public class CrucibleApiApplication {

    public static void main(String[] args) {
        SpringApplication.run(CrucibleApiApplication.class, args);
    }
}

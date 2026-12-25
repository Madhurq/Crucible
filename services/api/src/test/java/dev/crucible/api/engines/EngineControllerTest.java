package dev.crucible.api.engines;

import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import dev.crucible.api.web.ApiException;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;

@WebMvcTest(EngineController.class)
class EngineControllerTest {

    @Autowired
    private MockMvc mvc;

    @MockitoBean
    private EngineCatalog catalog;

    @Test
    void returnsRegisteredEngines() throws Exception {
        when(catalog.listEngines()).thenReturn(List.of(
                new EngineResponse("hurl", "ghcr.io/orange-opensource/hurl:latest", List.of("SMOKE")),
                new EngineResponse("k6", "grafana/k6:2.4.0", List.of("LOAD", "STRESS", "SPIKE", "SOAK"))));

        mvc.perform(get("/api/engines"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.length()").value(2))
                .andExpect(jsonPath("$[0].name").value("hurl"))
                .andExpect(jsonPath("$[0].defaultImage").value("ghcr.io/orange-opensource/hurl:latest"))
                .andExpect(jsonPath("$[0].supportedTestTypes[0]").value("SMOKE"))
                .andExpect(jsonPath("$[1].name").value("k6"))
                .andExpect(jsonPath("$[1].supportedTestTypes[3]").value("SOAK"));
    }

    @Test
    void returnsServiceUnavailableWhenOrchestratorIsDown() throws Exception {
        when(catalog.listEngines())
                .thenThrow(ApiException.serviceUnavailable("orchestrator unavailable: UNAVAILABLE: io exception"));

        mvc.perform(get("/api/engines"))
                .andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.error").value("orchestrator unavailable: UNAVAILABLE: io exception"));
    }
}

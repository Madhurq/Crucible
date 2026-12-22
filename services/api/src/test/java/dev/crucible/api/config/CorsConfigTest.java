package dev.crucible.api.config;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.util.List;
import org.junit.jupiter.api.Test;
import org.springframework.web.cors.CorsConfiguration;
import org.springframework.web.servlet.config.annotation.CorsRegistry;

class CorsConfigTest {
    private static class Registry extends CorsRegistry {
        List<CorsConfiguration> configurations() {
            return getCorsConfigurations().values().stream().toList();
        }
    }

    @Test
    void trimsAndFiltersOrigins() {
        Registry registry = new Registry();
        new CorsConfig(" , http://localhost:5173 , , http://127.0.0.1:5173, ").addCorsMappings(registry);
        assertEquals(1, registry.configurations().size());
        assertEquals(List.of("http://localhost:5173", "http://127.0.0.1:5173"),
                registry.configurations().getFirst().getAllowedOrigins());
    }
}

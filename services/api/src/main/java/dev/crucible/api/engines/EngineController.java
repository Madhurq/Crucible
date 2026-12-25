package dev.crucible.api.engines;

import java.util.List;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api")
public class EngineController {

    private final EngineCatalog catalog;

    public EngineController(EngineCatalog catalog) {
        this.catalog = catalog;
    }

    @GetMapping("/engines")
    public List<EngineResponse> engines() {
        return catalog.listEngines();
    }
}

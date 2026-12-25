package dev.crucible.api.runs;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class TestRunRepository {

    private static final String COLUMNS = """
            id, test_type, engine, target_url, config_json, status, summary_json,
            error_message, created_at, started_at, finished_at
            """;

    private static final RowMapper<TestRunRecord> ROW_MAPPER = (rs, rowNum) -> mapRow(rs);

    private final JdbcClient jdbc;

    public TestRunRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public TestRunRecord insert(UUID id, String testType, String engine, String targetUrl, String configJson) {
        jdbc.sql("""
                INSERT INTO test_runs (id, test_type, engine, target_url, config_json, status)
                VALUES (:id, :testType, :engine, :targetUrl, CAST(:configJson AS jsonb), 'QUEUED')
                """)
                .param("id", id)
                .param("testType", testType)
                .param("engine", engine)
                .param("targetUrl", targetUrl)
                .param("configJson", configJson)
                .update();
        return findById(id).orElseThrow(() -> new IllegalStateException("inserted run not found: " + id));
    }

    public Optional<TestRunRecord> findById(UUID id) {
        return jdbc.sql("SELECT " + COLUMNS + " FROM test_runs WHERE id = :id")
                .param("id", id)
                .query(ROW_MAPPER)
                .optional();
    }

    public List<TestRunRecord> findAll() {
        return jdbc.sql("SELECT " + COLUMNS + " FROM test_runs ORDER BY created_at DESC, id DESC")
                .query(ROW_MAPPER)
                .list();
    }

    public boolean markRunning(UUID id) {
        int updated = jdbc.sql("""
                UPDATE test_runs
                SET status = 'RUNNING', started_at = COALESCE(started_at, NOW())
                WHERE id = :id AND status = 'QUEUED'
                """)
                .param("id", id)
                .update();
        return updated > 0;
    }

    public boolean finish(UUID id, String status, String summaryJson, String errorMessage) {
        int updated = jdbc.sql("""
                UPDATE test_runs
                SET status = :status,
                    summary_json = CASE WHEN :summaryJson = '' THEN NULL ELSE CAST(:summaryJson AS jsonb) END,
                    error_message = NULLIF(:errorMessage, ''),
                    finished_at = NOW()
                WHERE id = :id AND status IN ('QUEUED', 'RUNNING')
                """)
                .param("id", id)
                .param("status", status)
                .param("summaryJson", summaryJson == null ? "" : summaryJson)
                .param("errorMessage", errorMessage == null ? "" : errorMessage)
                .update();
        return updated > 0;
    }

    private static TestRunRecord mapRow(ResultSet rs) throws SQLException {
        return new TestRunRecord(
                rs.getObject("id", UUID.class),
                rs.getString("test_type"),
                rs.getString("engine"),
                rs.getString("target_url"),
                rs.getString("config_json"),
                rs.getString("status"),
                rs.getString("summary_json"),
                rs.getString("error_message"),
                instant(rs, "created_at"),
                instant(rs, "started_at"),
                instant(rs, "finished_at"));
    }

    private static Instant instant(ResultSet rs, String column) throws SQLException {
        OffsetDateTime value = rs.getObject(column, OffsetDateTime.class);
        return value == null ? null : value.toInstant();
    }
}

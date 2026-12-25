CREATE TABLE test_runs (
    id UUID PRIMARY KEY,
    test_type VARCHAR(24) NOT NULL,
    engine VARCHAR(32) NOT NULL,
    target_url TEXT NOT NULL,
    config_json JSONB NOT NULL,
    status VARCHAR(24) NOT NULL,
    summary_json JSONB,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ
);

CREATE INDEX idx_test_runs_created_at ON test_runs (created_at DESC);
CREATE INDEX idx_test_runs_status ON test_runs (status);

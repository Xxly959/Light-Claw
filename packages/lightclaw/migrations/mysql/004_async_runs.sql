CREATE TABLE IF NOT EXISTS session_runs (
	id CHAR(36) NOT NULL,
	session_id CHAR(36) NOT NULL,
	user_id VARCHAR(128) NOT NULL,
	request_id VARCHAR(128) NOT NULL,
	input_content MEDIUMTEXT NOT NULL,
	status ENUM('queued', 'running', 'completed', 'failed', 'aborted', 'interrupted') NOT NULL,
	owner_instance_id VARCHAR(128) NOT NULL,
	heartbeat_at DATETIME(3) NOT NULL,
	lease_expires_at DATETIME(3) NOT NULL,
	user_message_seq INT UNSIGNED DEFAULT NULL,
	assistant_message_seq INT UNSIGNED DEFAULT NULL,
	last_event_id INT UNSIGNED NOT NULL DEFAULT 0,
	stop_reason VARCHAR(64) DEFAULT NULL,
	error_code VARCHAR(64) DEFAULT NULL,
	error_message TEXT DEFAULT NULL,
	created_at DATETIME(3) NOT NULL,
	started_at DATETIME(3) DEFAULT NULL,
	completed_at DATETIME(3) DEFAULT NULL,
	updated_at DATETIME(3) NOT NULL,
	PRIMARY KEY (id),
	KEY idx_session_runs_session_created (session_id, created_at DESC),
	KEY idx_session_runs_user_created (user_id, created_at DESC),
	KEY idx_session_runs_status_lease (status, lease_expires_at),
	CONSTRAINT fk_session_runs_session
		FOREIGN KEY (session_id) REFERENCES sessions (id)
		ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS session_run_events (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	run_id CHAR(36) NOT NULL,
	event_id INT UNSIGNED NOT NULL,
	event_type ENUM('start', 'delta', 'tool', 'done', 'error') NOT NULL,
	payload_json MEDIUMTEXT NOT NULL,
	created_at DATETIME(3) NOT NULL,
	PRIMARY KEY (id),
	UNIQUE KEY uk_session_run_events_run_event (run_id, event_id),
	CONSTRAINT fk_session_run_events_run
		FOREIGN KEY (run_id) REFERENCES session_runs (id)
		ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

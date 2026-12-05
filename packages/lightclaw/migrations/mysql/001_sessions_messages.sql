CREATE TABLE IF NOT EXISTS sessions (
	id CHAR(36) NOT NULL,
	user_id VARCHAR(128) NOT NULL,
	title VARCHAR(255) NOT NULL DEFAULT '',
	model_provider VARCHAR(64) NOT NULL DEFAULT '',
	model_id VARCHAR(128) NOT NULL DEFAULT '',
	message_count INT UNSIGNED NOT NULL DEFAULT 0,
	total_input_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0,
	total_output_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0,
	total_cost_usd DECIMAL(12, 6) NOT NULL DEFAULT 0.000000,
	created_at DATETIME(3) NOT NULL,
	updated_at DATETIME(3) NOT NULL,
	PRIMARY KEY (id),
	KEY idx_sessions_user_updated (user_id, updated_at DESC, id DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS messages (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	session_id CHAR(36) NOT NULL,
	user_id VARCHAR(128) NOT NULL,
	seq INT UNSIGNED NOT NULL,
	role ENUM('user', 'assistant', 'system', 'tool') NOT NULL,
	content MEDIUMTEXT NOT NULL,
	request_id VARCHAR(64) DEFAULT NULL,
	model_id VARCHAR(128) DEFAULT NULL,
	input_tokens INT UNSIGNED NOT NULL DEFAULT 0,
	output_tokens INT UNSIGNED NOT NULL DEFAULT 0,
	cost_usd DECIMAL(12, 6) NOT NULL DEFAULT 0.000000,
	stop_reason VARCHAR(64) DEFAULT NULL,
	created_at DATETIME(3) NOT NULL,
	PRIMARY KEY (id),
	UNIQUE KEY uk_messages_session_seq (session_id, seq),
	CONSTRAINT fk_messages_session
		FOREIGN KEY (session_id) REFERENCES sessions (id)
		ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

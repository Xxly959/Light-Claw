CREATE TABLE IF NOT EXISTS idempotency_keys (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	user_id VARCHAR(128) NOT NULL,
	idempotency_key VARCHAR(128) NOT NULL,
	session_id CHAR(36) NOT NULL,
	request_hash CHAR(64) NOT NULL,
	status ENUM('in_progress', 'completed') NOT NULL,
	lease_owner VARCHAR(64) DEFAULT NULL,
	http_status SMALLINT UNSIGNED DEFAULT NULL,
	response_json MEDIUMTEXT DEFAULT NULL,
	lease_expires_at DATETIME(3) NOT NULL,
	expires_at DATETIME(3) NOT NULL,
	created_at DATETIME(3) NOT NULL,
	updated_at DATETIME(3) NOT NULL,
	PRIMARY KEY (id),
	UNIQUE KEY uk_idempotency_user_key (user_id, idempotency_key),
	KEY idx_idempotency_expires (expires_at),
	KEY idx_idempotency_status_lease (status, lease_expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

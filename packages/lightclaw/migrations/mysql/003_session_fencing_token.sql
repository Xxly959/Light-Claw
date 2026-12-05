ALTER TABLE sessions
	ADD COLUMN last_fencing_token BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER message_count;

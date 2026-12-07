ALTER TABLE agent_sessions ADD COLUMN context_usage_provider TEXT NULL;
ALTER TABLE agent_sessions ADD COLUMN context_usage_native_thread_id TEXT NULL;
ALTER TABLE agent_sessions ADD COLUMN context_usage_model TEXT NULL;
ALTER TABLE agent_sessions ADD COLUMN context_usage_reasoning_effort TEXT NULL;
ALTER TABLE agent_sessions ADD COLUMN context_usage_epoch INTEGER NULL;

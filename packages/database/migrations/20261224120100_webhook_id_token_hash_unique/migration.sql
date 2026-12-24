BEGIN;

-- Both columns are new and null everywhere. Each build reads its table once
-- while writes to it wait, as in 20261224110100.
CREATE UNIQUE INDEX "gitlab_instances_webhook_id_key" ON "gitlab_instances"("webhook_id");
CREATE UNIQUE INDEX "git_repos_autograde_token_hash_key" ON "git_repos"("autograde_token_hash");

COMMIT;
